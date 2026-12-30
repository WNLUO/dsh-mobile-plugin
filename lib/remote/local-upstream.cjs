// 远程网页的加密上游：共享一条 keep-alive 池复用加密流，WebSocket 单独一条；仅宿主会话存内存。
// 2026-12-15：转发首字节加超时；隧道建好后上游只连不回时不能让桌面壳永久白屏，超时走 fail() 的 502 文案。
// 2026-12-15：对端 FIN 转成 EOF 帧后销毁半开流，避免 keep-alive 池复用死连接导致 502。
// 2026-12-15：新增首页探测，启动桌面壳前确认远端 / 返回非空 text/html，并读取页面标题。
// 2026-12-21：标题探测不再按固定 64KB 截断（DSH 0.3.0-rc.4 的大 head 会让标题落在后面被误判无题），
// 改成读到 head 结束（</head> 或 <body）就收工，上限放宽到 1MB 兜住没有 head 标记的页面。
// 2026-12-31：首字节超时从单一 10s 改成有界可配置分档（probe 短档、普通档、大资源档）；3s 下限 / 90s 硬顶防永久白屏。
'use strict';

const fs = require('node:fs');
const http = require('node:http');
const { relayStateFile } = require('../shared/paths.js');
const { upstreamHeaders, responseHeaders, rememberCookies } = require('./local-headers.cjs');

const FORWARD_TIMEOUT_MIN_MS = 3 * 1000;
const FORWARD_TIMEOUT_MAX_MS = 90 * 1000;
const FORWARD_TIMEOUT_DEFAULT_MS = 30 * 1000;
const LARGE_TIMEOUT_DEFAULT_MS = 60 * 1000;
// 首页探测起壳前跑，短档与 routes.cjs 的 TITLE_WAIT_MS（10s）协同，不把标题等待额度吃光。
const PROBE_TIMEOUT_DEFAULT_MS = 8 * 1000;
const PROBE_TIMEOUT_MAX_MS = 10 * 1000;
const TIMEOUT_SOURCES = {
  forward: { env: 'DSH_REMOTE_FORWARD_TIMEOUT_MS', key: 'remoteForwardTimeoutMs', fallback: FORWARD_TIMEOUT_DEFAULT_MS, max: FORWARD_TIMEOUT_MAX_MS },
  large: { env: 'DSH_REMOTE_LARGE_TIMEOUT_MS', key: 'remoteLargeTimeoutMs', fallback: LARGE_TIMEOUT_DEFAULT_MS, max: FORWARD_TIMEOUT_MAX_MS },
  probe: { env: 'DSH_REMOTE_PROBE_TIMEOUT_MS', key: 'remoteProbeTimeoutMs', fallback: PROBE_TIMEOUT_DEFAULT_MS, max: PROBE_TIMEOUT_MAX_MS },
};
const PROBE_BODY_LIMIT = 1024 * 1024;

function positiveMs(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const num = typeof value === 'string' && !value.trim() ? NaN : Number(value);
  return Number.isFinite(num) && num > 0 ? num : null;
}

/** 有限正数才采纳：低于下限夹到下限、超过硬顶夹到硬顶，非法值回落档位默认。 */
function clampTimeout(value, fallback, max = FORWARD_TIMEOUT_MAX_MS) {
  const num = positiveMs(value);
  if (num === null) return fallback;
  return Math.min(Math.max(num, FORWARD_TIMEOUT_MIN_MS), max);
}

function readRelayTimeoutConfig() {
  try {
    const raw = JSON.parse(fs.readFileSync(relayStateFile(), 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch { return {}; }
}

/** 优先级：选项 timeouts > 环境变量 > relay.json > 档位默认；所有生产输入都 clamp 到有界区间。 */
function resolveTimeouts({ timeouts, relayConfig = readRelayTimeoutConfig(), env = process.env } = {}) {
  const resolved = {};
  for (const [tier, source] of Object.entries(TIMEOUT_SOURCES)) {
    const option = timeouts && typeof timeouts === 'object' ? timeouts[`${tier}Ms`] : undefined;
    const raw = positiveMs(option) !== null ? option
      : (positiveMs(env[source.env]) !== null ? env[source.env]
        : (positiveMs(relayConfig[source.key]) !== null ? relayConfig[source.key] : undefined));
    resolved[tier] = clampTimeout(raw, source.fallback, source.max);
  }
  return resolved;
}

const LARGE_RESOURCE_PATH_RE = /\.(?:zip|tar|tgz|gz|bz2|xz|7z|rar|iso|dmg|exe|msi|pkg|deb|rpm|apk|qcow2|vhd|vhdx|ova|bin|img|mp4|mkv|mov|avi|webm|pdf|wasm|sqlite|db)$/i;
const LARGE_RESOURCE_ACCEPT_RE = /application\/octet-stream|application\/zip|application\/x-msdownload|video\/|audio\//i;
const LARGE_RESOURCE_DEST = new Set(['video', 'audio', 'font', 'download']);

/** 下载 / 音视频 / 镜像等大资源走更高一档首字节超时，普通页面与接口仍走默认档。 */
function isLargeResource(req) {
  const headers = req?.headers || {};
  if (LARGE_RESOURCE_DEST.has(String(headers['sec-fetch-dest'] || '').toLowerCase())) return true;
  if (LARGE_RESOURCE_ACCEPT_RE.test(String(headers.accept || ''))) return true;
  try { return LARGE_RESOURCE_PATH_RE.test(new URL(req?.url || '/', 'http://localhost').pathname); } catch { return false; }
}

/**
 * 头部是否已经读完。标题只可能在 head 里，见到 </head> 或 body 开头就不用再往下读：
 * 既不会被后面的大段正文拖住，也不会因为固定字节数截断而漏掉晚出现的标题。
 */
function probeHeadDone(body) {
  return body.includes('</head>') || /<body[\s>]/i.test(body);
}

function createUpstream({ connect, active, live, origin, expiresAt, noticeTransform, onError = () => {}, forwardTimeoutMs, timeouts, relayConfig, env }) {
  const limits = resolveTimeouts({ timeouts, relayConfig, env });
  // 仅用于测试注入的小值：生产配置一律走 limits 的有界分档。
  const injected = positiveMs(forwardTimeoutMs);
  const jar = new Map();
  let identity = '';
  let authenticating = null;
  let host = null;    // 当前远端的 port/token；一旦变化就作废旧池重建
  let agent = null;   // 共享 keep-alive 池，底层每条 socket 就是一条加密流
  let pending = null; // 首次连接先建好、待交给池子复用的加密流
  let ensuring = null;

  function resetPool() {
    if (pending) { const stream = pending; pending = null; stream.destroy(); }
    if (agent) { const pool = agent; agent = null; pool.destroy(); }
  }

  async function connection() {
    if (!active()) throw Object.assign(new Error('访问已结束'), { code: 'REMOTE_EXPIRED' });
    const before = expiresAt?.();
    const result = await connect();
    const next = result?.host;
    if (!result?.stream || !Number.isInteger(next?.port) || next.port < 1 || next.port > 65535 || typeof next.token !== 'string' || !next.token) {
      result?.stream?.destroy();
      throw new Error('远程网页握手无效');
    }
    if (!active()) { result.stream.destroy(); throw Object.assign(new Error('访问已结束'), { code: 'REMOTE_EXPIRED' }); }
    // 池子保活/复用时会调这些 net.Socket 方法；加密流没有，补空实现即可照常复用。
    const stream = result.stream;
    if (typeof stream.setKeepAlive !== 'function') stream.setKeepAlive = () => {};
    if (typeof stream.setTimeout !== 'function') stream.setTimeout = () => {};
    if (typeof stream.unref !== 'function') stream.unref = () => {};
    if (typeof stream.ref !== 'function') stream.ref = () => {};
    // 目标变了就不复用旧池，避免把上一台电脑的连接交给新会话。
    if (host && (host.port !== next.port || host.token !== next.token)) resetPool();
    host = next;
    live.add(result.stream);
    result.stream.once('close', () => live.delete(result.stream));
    result.stream.on('error', () => {});
    // 对端 FIN 把只读侧推到 EOF；allowHalfOpen 让写侧仍开着，流不会自己 close，
    // http.Agent 便把它当空闲流留在池里，下次请求复用这条已经收不到首字节的流 → 10s 超时 → 502。
    // 收到 end 就 destroy，Agent 才会收到 close 把它清出池，下次请求重新握手。
    stream.once('end', () => stream.destroy());
    if (expiresAt && before !== expiresAt() && typeof result.stream.renew === 'function') {
      await result.stream.renew(expiresAt());
      if (!active()) { result.stream.destroy(); throw Object.assign(new Error('访问已结束'), { code: 'REMOTE_EXPIRED' }); }
    }
    return result;
  }

  function ensureAgent() {
    if (agent) return agent;
    const pool = new http.Agent({ keepAlive: true, maxSockets: 6, maxFreeSockets: 2 });
    pool.createConnection = (_options, callback) => {
      if (pending) { const stream = pending; pending = null; callback(null, stream); return; }
      connection().then(({ stream }) => callback(null, stream), callback);
    };
    agent = pool;
    return agent;
  }

  // 首次请求前先建一条连接探出真实 host，并把它留作池里第一条流。
  async function ensureHost() {
    if (host) return host;
    if (!ensuring) {
      ensuring = connection()
        .then((result) => { pending = result.stream; return result.host; })
        .finally(() => { ensuring = null; });
    }
    return ensuring;
  }

  function request(target, options, receive) {
    return http.request({ hostname: '127.0.0.1', port: target.port, ...options, agent: ensureAgent() }, receive);
  }

  // WebSocket 升级要一条独占加密流，不能和普通请求共用 keep-alive 池。
  function dedicated(conn, options, receive) {
    const pool = new http.Agent({ keepAlive: false });
    pool.createConnection = (_options, callback) => { callback(null, conn.stream); return conn.stream; };
    const req = http.request({ hostname: '127.0.0.1', port: conn.host.port, ...options, agent: pool }, receive);
    req.once('close', () => pool.destroy());
    return req;
  }

  async function cookies() {
    const target = await ensureHost();
    const key = `${target.port}:${target.token}`;
    if (identity === key && jar.size) return target;
    if (authenticating) { await authenticating; if (identity === key && jar.size) return target; }
    authenticating = (async () => {
      jar.clear();
      await new Promise((resolve, reject) => {
        // 认证也走共享池，成功后的这条流直接留给后续页面请求复用。
        const req = request(target, {
          method: 'GET', path: `/?token=${encodeURIComponent(target.token)}`,
          headers: { host: `127.0.0.1:${target.port}`, accept: 'text/html' },
        }, (res) => {
          rememberCookies(jar, res.headers['set-cookie']);
          res.resume();
          if (res.statusCode >= 400 || !jar.size) reject(new Error('远程网页认证失败'));
          else { identity = key; resolve(); }
        });
        const timer = setTimeout(() => req.destroy(new Error('远程网页认证超时')), 8000);
        timer.unref?.();
        req.once('close', () => clearTimeout(timer));
        req.once('error', reject);
        req.end();
      });
    })();
    try { await authenticating; } catch (error) {
      // 认证失败往往意味着会话或连接已坏：整池作废，下次请求重新握手。
      resetPool(); host = null; identity = '';
      throw error;
    } finally { authenticating = null; }
    return target;
  }

  async function forward(req, res) {
    let target;
    let timer = null;
    let responded = false;
    let settled = false;
    const byteTimeout = injected ?? (isLargeResource(req) ? limits.large : limits.forward);
    try {
      target = await cookies();
      if (res.destroyed || !active()) return;
      const outgoing = upstreamHeaders(req.headers, target, jar);
      outgoing['accept-encoding'] = 'identity';
      const up = request(target, {
        method: req.method, path: req.url, headers: outgoing,
      }, (remote) => {
        clearTimeout(timer);
        timer = null;
        responded = true;
        rememberCookies(jar, remote.headers['set-cookie']);
        if (remote.statusCode === 401) { jar.clear(); identity = ''; }
        const output = responseHeaders(remote.headers, origin(), target);
        const main = req.method === 'GET' && (req.headers['sec-fetch-dest'] === 'document' || (!req.headers['sec-fetch-dest'] && String(req.headers.accept || '').includes('text/html')));
        const html = String(remote.headers['content-type'] || '').toLowerCase().startsWith('text/html');
        const plain = !remote.headers['content-encoding'] || remote.headers['content-encoding'] === 'identity';
        const notice = noticeTransform && main && html && plain ? noticeTransform() : null;
        // 提示脚本带壳标记与会话期限，缓存下来会串到别的窗口；静态资源仍用上游的缓存头。
        if (notice) { delete output['content-length']; delete output.etag; delete output['last-modified']; output['cache-control'] = 'no-store'; }
        output['referrer-policy'] = 'no-referrer';
        output['x-frame-options'] = 'SAMEORIGIN';
        res.writeHead(remote.statusCode, output);
        res.flushHeaders?.();
        remote.on('error', () => res.destroy());
        if (notice) { notice.on('error', () => res.destroy()); remote.pipe(notice).pipe(res); }
        else remote.pipe(res);
      });
      // 请求体发完才开始等上游首字节：上传的耗时不该算进超时；SSE 首字节一到就清掉，长连接不受影响。
      // 用 up 的 finish 而非 req 的 end：认证是异步的，req 的 end 可能早于这里已经发生。
      up.once('finish', () => {
        if (res.destroyed || responded || timer) return;
        timer = setTimeout(() => {
          timer = null;
          up.destroy();
          fail(Object.assign(new Error('转发首字节超时'), { code: 'REMOTE_TIMEOUT' }));
        }, byteTimeout);
        timer.unref?.();
      });
      up.once('error', (error) => { clearTimeout(timer); fail(error); });
      req.once('aborted', () => { clearTimeout(timer); up.destroy(); });
      res.once('close', () => { clearTimeout(timer); if (!res.writableEnded) up.destroy(); });
      req.pipe(up);
    } catch (error) { fail(error); }
    function fail(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      onError(error);
      if (res.destroyed) return;
      if (res.headersSent) { res.destroy(); return; }
      res.writeHead(error.code === 'REMOTE_EXPIRED' ? 410 : 502, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end(error.code === 'REMOTE_EXPIRED' ? '本次访问已到期，请在本机面板重新打开。' : '远程连接暂时不可用。');
    }
  }

  async function upgrade(req, socket, head) {
    let conn;
    try {
      const target = await cookies();
      conn = await connection();
      if (socket.destroyed || !active()) { conn.stream.destroy(); return; }
      const up = dedicated(conn, { method: req.method, path: req.url, headers: upstreamHeaders(req.headers, target, jar, true) });
      const drop = () => { socket.destroy(); conn.stream.destroy(); };
      up.once('error', (error) => { onError(error); drop(); });
      up.once('response', (remote) => { remote.resume(); drop(); });
      up.once('upgrade', (remote, stream, upstreamHead) => {
        rememberCookies(jar, remote.headers['set-cookie']);
        const headers = responseHeaders(remote.headers, origin(), target, true);
        const lines = [`HTTP/1.1 ${remote.statusCode} ${remote.statusMessage || 'Switching Protocols'}`];
        for (const [key, value] of Object.entries(headers)) {
          for (const item of Array.isArray(value) ? value : [value]) lines.push(`${key}: ${item}`);
        }
        socket.write(`${lines.join('\r\n')}\r\n\r\n`, 'latin1');
        if (upstreamHead.length) socket.write(upstreamHead);
        if (head.length) stream.write(head);
        stream.on('error', drop);
        socket.on('error', drop);
        socket.once('close', () => stream.destroy());
        stream.once('close', () => socket.destroy());
        socket.pipe(stream); stream.pipe(socket);
      });
      socket.once('close', () => up.destroy());
      up.end();
    } catch (error) { onError(error); conn?.stream.destroy(); socket.destroy(); }
  }

  // 是否已建立并认证好上游：过渡页据它决定要不要先出一屏内容。
  function isReady() { return Boolean(host) && Boolean(identity) && identity === `${host.port}:${host.token}`; }

  // 主动把首条加密流建好（认证也一并完成），供过渡页的就绪探测调用；失败原样抛出。
  async function prime() { await cookies(); }

  /**
   * 探测远端首页：认证后发一次 GET /，只认非空 text/html，并从有界的开头里取页面标题。
   * 复用转发池与登录 cookie，不消费本机一次性入口票；失败/超时都回 ok:false，不抛给调用方。
   */
  async function probe() {
    let target;
    try { target = await cookies(); } catch { return { ok: false, title: '' }; }
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const finish = (ok, title = '') => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok, title });
      };
      const headers = upstreamHeaders({}, target, jar);
      headers.accept = 'text/html';
      headers['accept-encoding'] = 'identity';
      let up;
      try {
        up = request(target, { method: 'GET', path: '/', headers }, (remote) => {
          clearTimeout(timer);
          timer = null;
          const html = String(remote.headers['content-type'] || '').toLowerCase().startsWith('text/html');
          const status = remote.statusCode || 0;
          let body = '';
          let extracted = false;
          remote.setEncoding('utf8');
          const extract = () => {
            if (extracted) return;
            extracted = true;
            if (!html || status >= 400 || !body.trim()) { finish(false); return; }
            const match = /<title(?:\s[^>]*)?>([\s\S]*?)<\/title>/i.exec(body);
            finish(true, match ? match[1].replace(/\s+/g, ' ').trim() : '');
          };
          remote.on('data', (chunk) => {
            body += chunk;
            if (probeHeadDone(body) || body.length >= PROBE_BODY_LIMIT) { remote.destroy(); extract(); }
          });
          remote.once('end', extract);
          remote.once('error', () => finish(false));
        });
      } catch {
        finish(false);
        return;
      }
      timer = setTimeout(() => { up.destroy(); finish(false); }, injected ?? limits.probe);
      timer.unref?.();
      up.once('error', () => finish(false));
      up.end();
    });
  }

  return { forward, upgrade, prime, probe, isReady, close() { jar.clear(); identity = ''; host = null; resetPool(); } };
}

module.exports = {
  createUpstream, probeHeadDone, PROBE_BODY_LIMIT,
  resolveTimeouts, clampTimeout, isLargeResource,
  FORWARD_TIMEOUT_MIN_MS, FORWARD_TIMEOUT_MAX_MS, FORWARD_TIMEOUT_DEFAULT_MS,
  LARGE_TIMEOUT_DEFAULT_MS, PROBE_TIMEOUT_DEFAULT_MS, PROBE_TIMEOUT_MAX_MS,
};
