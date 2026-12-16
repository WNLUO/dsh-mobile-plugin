// 2026-12-16：上游 HTTPS 为 opt-in，TLS 只用于插件到 DSH Web 的这一跳；默认明文行为不变。
// mux 握手遵守查看权限，连接归属随身份迁移并保留有界吊销回执。
'use strict';

/**
 * 对话页长连接（mux）：一条 WebSocket 上的双向多路复用服务（宿主侧）。
 *
 * 背景见 `docs/mux-long-connection-design.md`。App 握住一条持久 WS，把「发送」「实时事件」及其它
 * 文本类请求变成按 id 并行的逻辑流；宿主按 id 转成本地回环 HTTP 打到既有移动 API。处理器、鉴权、
 * E2EE、逐路由权限一行不动（仍由 `guarded` 判），mux 只负责「这条 WS 是否已配对设备」和按 id
 * 拆装；中转零改动，连不上仍走 HTTPS+SSE。
 *
 * 载体口径：只用**文本帧**（JSON 放 UTF-8 文本），二进制下载（文件、附件字节）仍走 HTTP；
 * `StringDecoder` 保证分块边界不劈开多字节字符；帧契约见设计文档 §11。
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { StringDecoder } = require('node:string_decoder');
const { WebSocketServer } = require('ws');
const { withViaHeader } = require('../shared/via-header');
const { webUpstreamOf, requestOptions } = require('../relay/upstream-tls.cjs');
const { resolvePermission, hasPermission } = require('./permissions');

const MOBILE_PATH = /^\/api\/mobile\/v1\/[a-zA-Z0-9/_-]+(?:\?[^\r\n#]*)?$/;

/**
 * 上游 Host 头要写的 authority：IPv6 字面量带方括号。
 *
 * `http.request` 按选项算出的 authority 是 `[::1]:<port>`，Host 头写成 `::1:<port>` 就对不上，
 * Node 26.9+ 在构造期直接抛（#99 同一类）。宿主绑 IPv6 地址时这条是必经之路。
 */
const authorityFor = (host, port) => (String(host).includes(':') && !String(host).startsWith('[')
  ? `[${host}]:${port}`
  : `${host}:${port}`);
const CONNECTION_HEADERS = new Set([
  'authorization', 'cookie', 'x-dsh-device-credential', 'x-dsh-device', 'x-dsh-instance',
  'x-dsh-device-name', 'x-dsh-device-model', 'x-dsh-platform', 'x-dsh-os-version',
  'x-dsh-app-version', 'x-dsh-package-id', 'x-dsh-build-number', 'x-dsh-channel',
]);

/** 单帧上限：与中转 `MAX_WS_MESSAGE_BYTES` / 宿主预览管道对齐（8 MiB）。 */
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;

/** 小响应内联进 resp 的上限（按 UTF-8 字节算）；超过就走 resp/chunk/end 老路径。 */
const INLINE_RESPONSE_MAX_BYTES = 8 * 1024;

/** 单连接并行逻辑流上限：够用且挡住失控。 */
const MAX_STREAMS_PER_CONNECTION = 64;
/** 宿主侧同时存在的 mux 连接上限。 */
const MAX_CONNECTIONS = 32;

/** 往手机方向的水位：缓冲超过高水位就把上游按住，落到低水位再放开。 */
const SEND_HIGH_WATER_BYTES = 4 * 1024 * 1024;
const SEND_LOW_WATER_BYTES = 1 * 1024 * 1024;
const SEND_RESUME_POLL_MS = 20;
const REVOKE_DRAIN_TIMEOUT_MS = 5000;
const HEARTBEAT_INTERVAL_MS = 15_000;
const PONG_TIMEOUT_MS = 45_000;

/** 上游拨号超时：只覆盖「还没拿到响应头」这一段，之后是长连接，不能有读超时。 */
const UPSTREAM_HEADER_TIMEOUT_MS = 30_000;

/** 不往上游转发的逐跳头（与隧道/预览同一口径）。 */
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length',
]);

function safeJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

/** 当前实现的鉴权提供给稳定外壳，旧 mux 也使用本代的查看权限判定。 */
function createMuxAuthorizer(authOutcome) {
  return (req) => {
    try {
      const outcome = authOutcome(req);
      if (!outcome.ok || !outcome.record) return false;
      if (!hasPermission(outcome.record, resolvePermission('/api/mobile/v1/mux', 'GET'))) return false;
      req.__dshRecord = outcome.record;
      return true;
    } catch { return false; }
  };
}

/**
 * 建一个 mux 服务。
 *
 * @param {object} opts
 * @param {{host?:string, port:number, agent?:import('node:http').Agent}} opts.upstream 本地移动 API 地址（一般 `127.0.0.1:<webPort>`）。
 * @param {(req: import('node:http').IncomingMessage) => boolean} opts.authorize 握手鉴权。
 * @param {(msg: string) => void} [opts.onLog]
 */
function createMuxService(opts = {}) {
  const upstreamHost = opts.upstream && opts.upstream.host ? opts.upstream.host : '127.0.0.1';
  const upstreamPort = opts.upstream ? Number(opts.upstream.port) : 0;
  const webUpstream = webUpstreamOf();
  const upstreamRequest = webUpstream.enabled ? require('node:https').request : http.request;
  const upstreamAgent = webUpstream.enabled
    ? new (require('node:https').Agent)(requestOptions(webUpstream, upstreamHost))
    : (opts.upstream && opts.upstream.agent);
  const authorize = typeof opts.authorize === 'function' ? opts.authorize : () => false;
  const onLog = typeof opts.onLog === 'function' ? opts.onLog : () => {};

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES });
  let connectionCount = 0;
  const deviceConnections = new Map();

  /**
   * 宿主 webServer 的升级处理器（`ctx.webServer.registerUpgrade`）。
   *
   * 鉴权与拒绝必须发生在 `handleUpgrade` **之前**：那时 socket 还是普通 HTTP 连接，能干净地回
   * 一个 401 关掉；握手之后再拒就只是给对端一条立断的 WS。
   */
  function handleUpgrade(req, socket, head) {
    let allowed = false;
    try { allowed = authorize(req) === true; } catch { allowed = false; }
    if (!allowed) {
      try { socket.write('HTTP/1.1 401 Unauthorized\r\nconnection: close\r\ncontent-length: 0\r\n\r\n'); } catch { /* 已断 */ }
      try { socket.destroy(); } catch { /* ignore */ }
      return;
    }
    const need = resolvePermission('/api/mobile/v1/mux', 'GET');
    if (need === 'unknown' || (need && !hasPermission(req.__dshRecord, need))) {
      try { socket.write('HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n'); } catch { /* 已断 */ }
      try { socket.destroy(); } catch { /* 已关闭 */ }
      return;
    }
    if (connectionCount >= MAX_CONNECTIONS) {
      try { socket.write('HTTP/1.1 503 Service Unavailable\r\nconnection: close\r\ncontent-length: 0\r\n\r\n'); } catch { /* ignore */ }
      try { socket.destroy(); } catch { /* ignore */ }
      return;
    }
    const trustedHeaders = {};
    for (const [name, value] of Object.entries(req.headers || {})) {
      const key = name.toLowerCase();
      if (CONNECTION_HEADERS.has(key)) trustedHeaders[key] = value;
    }
    wss.handleUpgrade(req, socket, head, (ws) => openConnection(ws, req, trustedHeaders));
  }

  function openConnection(ws, upgradeReq, trustedHeaders) {
    connectionCount += 1;
    const identity = { deviceId: upgradeReq.__dshRecord?.deviceId || '', instanceId: upgradeReq.__dshRecord?.instanceId || '' };
    deviceConnections.set(ws, identity);
    /** id → 一条在飞的本地请求。 */
    const streams = new Map();
    let closed = false;
    let revoking = false;
    let gracefulId = null;
    let closeTimer = null;
    let drainPoll = null;
    let finishDrain = null;
    let lastPong = performance.now();
    let heartbeatTimer = null;

    const send = (obj, callback) => {
      if (closed || ws.readyState !== 1 /* OPEN */) { callback?.(new Error('mux closed')); return; }
      try { ws.send(JSON.stringify(obj), callback); } catch (error) { callback?.(error); }
    };
    const closeAfterDrain = () => {
      if (closed) return;
      if (ws.bufferedAmount > 0) { drainPoll = setTimeout(closeAfterDrain, SEND_RESUME_POLL_MS); return; }
      try { ws.close(1000, 'device revoked'); } catch { ws.terminate(); }
    };
    const fail = (id, message) => send({ t: 'err', id, message: String(message || 'error') });
    /** 一条流最后一帧发出后再释放槽位；撤销中的那条流等排空完才关闭。 */
    const finishStream = (id, entry, finalFrame) => send(finalFrame, (error) => {
      if (streams.get(id) === entry) streams.delete(id);
      if (revoking && gracefulId === id) {
        if (error) ws.terminate();
        else closeAfterDrain();
      }
    });

    const releaseUpstreamSocket = (entry) => {
      if (entry.activeUpstreamSocket && entry.onUpstreamSocketClose) entry.activeUpstreamSocket.off('close', entry.onUpstreamSocketClose);
      entry.activeUpstreamSocket = null;
      entry.onUpstreamSocketClose = null;
    };

    const clearHeaderTimer = (entry) => {
      clearTimeout(entry.headerTimer);
      entry.headerTimer = null;
    };

    /** 收掉一条逻辑流：销毁上游请求、释放槽位。 */
    const dropStream = (id, reason) => {
      const entry = streams.get(id);
      if (!entry) return;
      streams.delete(id);
      clearHeaderTimer(entry);
      if (entry.resumeTimer) clearTimeout(entry.resumeTimer);
      releaseUpstreamSocket(entry);
      try { if (!entry.responseEnded) entry.req?.destroy(); } catch { /* ignore */ }
      if (reason) fail(id, reason);
    };

    const scheduleResume = (entry, res, id) => {
      if (entry.resumeTimer) return;
      entry.resumeTimer = setTimeout(() => {
        entry.resumeTimer = null;
        if (closed || streams.get(id) !== entry) return;
        if (ws.bufferedAmount > SEND_LOW_WATER_BYTES) { scheduleResume(entry, res, id); return; }
        entry.paused = false;
        try { res.resume(); } catch { /* ignore */ }
      }, SEND_RESUME_POLL_MS);
    };

    const startRequest = (frame) => {
      const id = frame.id;
      if (typeof id !== 'number' || revoking) return;
      if (streams.has(id)) { fail(id, 'duplicate id'); return; }
      if (streams.size >= MAX_STREAMS_PER_CONNECTION) { fail(id, 'too many streams'); return; }
      const method = String(frame.method || 'GET').toUpperCase();
      const path = typeof frame.path === 'string' ? frame.path : '';
      if (!MOBILE_PATH.test(path)) { fail(id, 'mobile API path required'); return; }
      const forwarded = {};
      if (frame.headers && typeof frame.headers === 'object') {
        for (const [k, v] of Object.entries(frame.headers)) {
          if (!k || HOP_BY_HOP.has(k.toLowerCase()) || CONNECTION_HEADERS.has(k.toLowerCase())) continue;
          forwarded[k.toLowerCase()] = v;
        }
      }
      const headers = withViaHeader({ ...forwarded, ...trustedHeaders }, 'mux', authorityFor(upstreamHost, upstreamPort));
      // 正文由 end 标记或 bodyEnd 结束，所有方法都交给 Node 分块，GET/HEAD 也不能退化成裸字节追加。
      headers['transfer-encoding'] = 'chunked';
      // 只有新帧才内联响应：老 App 靠 end 帧收尾，宿主必须继续发它，两种版本可混跑。
      const entry = { inlineEligible: frame.end === true, requestEnded: false, req: null, res: null, activeUpstreamSocket: null, onUpstreamSocketClose: null, responseEnded: false, paused: false, resumeTimer: null, headerTimer: null, decoder: new StringDecoder('utf8'), inlineText: null };
      streams.set(id, entry);
      const headerTimer = setTimeout(() => {
        if (entry.headerTimer === headerTimer && !closed && streams.get(id) === entry && !entry.res) dropStream(id, 'upstream header timeout');
      }, UPSTREAM_HEADER_TIMEOUT_MS);
      entry.headerTimer = headerTimer;
      headerTimer.unref?.();

      let req;
      try {
        req = upstreamRequest({ host: upstreamHost, port: upstreamPort, method, path, headers, ...(upstreamAgent ? { agent: upstreamAgent } : {}), ...requestOptions(webUpstream, upstreamHost) }, (res) => {
          clearHeaderTimer(entry);
          if (closed || streams.get(id) !== entry) { res.destroy(); return; }
          entry.res = res;
          const respHeaders = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (!k || HOP_BY_HOP.has(k.toLowerCase()) || k.toLowerCase() === 'content-length') continue;
            respHeaders[k] = v;
          }
          const status = res.statusCode || 200;
          const declared = Number(res.headers['content-length']);
          // 老请求或已知大响应直接走老路径；其余先攒到上限或结束，小响应便只需一条 resp。
          if (!entry.inlineEligible || (Number.isInteger(declared) && declared > INLINE_RESPONSE_MAX_BYTES)) send({ t: 'resp', id, status, headers: respHeaders });
          else entry.inlineText = '';
          res.on('data', (buf) => {
            if (closed || streams.get(id) !== entry) return;
            // dec.write 只吐出完整字符，残缺的多字节尾巴自己留着，等下一块补上。
            const text = entry.decoder.write(buf);
            if (text) {
              if (entry.inlineText !== null) {
                entry.inlineText += text;
                if (Buffer.byteLength(entry.inlineText, 'utf8') > INLINE_RESPONSE_MAX_BYTES) {
                  const buffered = entry.inlineText;
                  entry.inlineText = null;
                  send({ t: 'resp', id, status, headers: respHeaders });
                  send({ t: 'chunk', id, text: buffered });
                }
              } else {
                send({ t: 'chunk', id, text });
              }
            }
            if (!entry.paused && ws.bufferedAmount > SEND_HIGH_WATER_BYTES) {
              entry.paused = true;
              res.pause();
              scheduleResume(entry, res, id);
            }
          });
          res.on('end', () => {
            if (streams.get(id) !== entry) return;
            entry.responseEnded = true;
            releaseUpstreamSocket(entry);
            entry.req = null;
            const rest = entry.decoder.end();
            if (entry.inlineText !== null) {
              const text = entry.inlineText + (rest || '');
              if (Buffer.byteLength(text, 'utf8') <= INLINE_RESPONSE_MAX_BYTES) {
                // 一条 resp 带完整正文，隐含结束，不再发 end。
                finishStream(id, entry, { t: 'resp', id, status, headers: respHeaders, text });
              } else {
                send({ t: 'resp', id, status, headers: respHeaders });
                finishStream(id, entry, { t: 'chunk', id, text });
              }
            } else {
              if (rest) send({ t: 'chunk', id, text: rest });
              finishStream(id, entry, { t: 'end', id });
            }
          });
          res.on('error', () => { if (streams.get(id) === entry) dropStream(id, 'upstream response error'); });
        });
      } catch (error) {
        dropStream(id, error && error.message ? error.message : 'upstream request failed');
        return;
      }
      entry.req = req;
      req.on('socket', (socket) => {
        if (closed || streams.get(id) !== entry || entry.responseEnded || req.destroyed || socket.destroyed) return;
        releaseUpstreamSocket(entry);
        entry.activeUpstreamSocket = socket;
        entry.onUpstreamSocketClose = () => releaseUpstreamSocket(entry);
        socket.once('close', entry.onUpstreamSocketClose);
      });
      req.on('error', (error) => { if (streams.get(id) === entry) dropStream(id, error && error.message ? error.message : 'upstream error'); });
      if (frame.body !== undefined && frame.body !== null) {
        if (typeof frame.body !== 'string') { dropStream(id, 'bad body'); return; }
        try { req.write(Buffer.from(frame.body, 'utf8')); } catch { /* error 会收 */ }
      }
      if (frame.end === true) {
        // 结束标记内联在 req 里就立刻收体；新 App 随后仍发 bodyEnd，那里幂等忽略。
        entry.requestEnded = true;
        try { req.end(); } catch { /* error 会收 */ }
      }
    };

    const onFrame = (frame) => {
      if (!frame || typeof frame !== 'object') return;
      if (revoking && (frame.id !== gracefulId || !['body', 'bodyEnd'].includes(frame.t))) return;
      switch (frame.t) {
        case 'req': startRequest(frame); break;
        case 'body': {
          const entry = streams.get(frame.id);
          if (!entry || !entry.req) return;
          if (typeof frame.text !== 'string') { fail(frame.id, 'bad body'); return; }
          try { entry.req.write(Buffer.from(frame.text, 'utf8')); } catch { /* ignore */ }
          break;
        }
        case 'bodyEnd': {
          const entry = streams.get(frame.id);
          // req.end 已收体时，新 App 随后到达的 bodyEnd 幂等忽略，不能二次 end 或报错。
          if (entry && !entry.requestEnded && entry.req) {
            entry.requestEnded = true;
            try { entry.req.end(); } catch { /* ignore */ }
          }
          break;
        }
        case 'cancel': dropStream(frame.id); break;
        case 'ping': send({ t: 'pong', ...(typeof frame.at === 'number' ? { at: frame.at } : {}) }); break;
        default: break; // 未知帧忽略（前向兼容）
      }
    };

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
      clearTimeout(closeTimer);
      clearTimeout(drainPoll);
      finishDrain?.();
      deviceConnections.delete(ws);
      connectionCount -= 1;
      for (const entry of streams.values()) {
        clearHeaderTimer(entry);
        if (entry.resumeTimer) clearTimeout(entry.resumeTimer);
        releaseUpstreamSocket(entry);
        try { entry.req && entry.req.destroy(); } catch { /* ignore */ }
      }
      streams.clear();
    };

    heartbeatTimer = setInterval(() => {
      if (closed || revoking) return;
      if (ws.readyState !== 1 || performance.now() - lastPong >= PONG_TIMEOUT_MS) {
        cleanup();
        try { ws.terminate(); } catch { /* 已关闭 */ }
        return;
      }
      try { ws.ping(); } catch {
        cleanup();
        try { ws.terminate(); } catch { /* 已关闭 */ }
      }
    }, HEARTBEAT_INTERVAL_MS);
    heartbeatTimer.unref?.();
    ws.on('pong', () => { if (!closed) lastPong = performance.now(); });

    identity.revoke = (response) => {
      const socket = response?.socket;
      const owner = socket && !socket.destroyed && [...streams].find(([, entry]) => {
        const upstream = entry.activeUpstreamSocket;
        return !entry.responseEnded && entry.req && !entry.req.destroyed && upstream && !upstream.destroyed
          && upstream.localPort === socket.remotePort && upstream.remotePort === socket.localPort;
      });
      if (!owner) { ws.terminate(); return; }
      revoking = true;
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
      clearHeaderTimer(owner[1]);
      gracefulId = owner[0];
      response.__dshMuxDrained = new Promise(resolve => { finishDrain = resolve; });
      closeTimer = setTimeout(() => { try { ws.terminate(); } catch { /* 已关闭 */ } }, REVOKE_DRAIN_TIMEOUT_MS);
      closeTimer.unref?.();
      for (const id of [...streams.keys()]) if (id !== gracefulId) dropStream(id);
    };

    ws.on('message', (data, isBinary) => {
      if (closed || isBinary) return; // 契约只走 JSON 文本帧
      const frame = safeJson(data.toString('utf8'));
      if (!frame) { onLog('mux: bad json frame'); return; }
      onFrame(frame);
    });
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  }

  const dropConnections = (deviceId, instanceId, response) => {
    let count = 0;
    for (const [ws, identity] of deviceConnections) {
      if (instanceId !== undefined && identity.instanceId !== String(instanceId || '')) continue;
      if (deviceId !== undefined && identity.deviceId !== deviceId) continue;
      deviceConnections.delete(ws);
      if (ws.readyState === 3) continue;
      count += 1;
      try { identity.revoke(response); } catch { ws.terminate(); }
    }
    return count;
  };
  const reassignInstance = (fromInstanceId, toInstanceId) => {
    const from = String(fromInstanceId || '');
    const to = String(toInstanceId || '');
    for (const identity of deviceConnections.values()) {
      if (identity.instanceId === from) identity.instanceId = to;
    }
  };
  const dropDevice = (deviceId, instanceId, response) => dropConnections(deviceId, instanceId, response);
  const dropAll = (instanceId, response) => dropConnections(undefined, instanceId, response);
  // 「现在有没有手机连着」：自动更新据此决定「有人在用就先停」。`connectionCount` 是上面那条
  // 连接计数变量，这里只读它、不改。
  const activeConnectionCount = () => connectionCount;
  const connectedDeviceIds = () => [...new Set([...deviceConnections.values()].map((identity) => identity.deviceId).filter(Boolean))];
  return { handleUpgrade, dropDevice, dropAll, reassignInstance, connectionCount: activeConnectionCount, connectedDeviceIds, MAX_MESSAGE_BYTES };
}

/** mux 主链路「实现指纹」：外壳按它决定提交时是否换服务。 */
function muxFingerprint() {
  const hash = crypto.createHash('sha256');
  for (const rel of ['mux.js', 'permissions.js', '../shared/via-header.js']) {
    try { hash.update(fs.readFileSync(path.join(__dirname, rel))); } catch { hash.update(rel); }
  }
  return hash.digest('hex').slice(0, 16);
}

module.exports = { createMuxService, createMuxAuthorizer, muxFingerprint, MAX_MESSAGE_BYTES, INLINE_RESPONSE_MAX_BYTES, MAX_STREAMS_PER_CONNECTION, MAX_CONNECTIONS, REVOKE_DRAIN_TIMEOUT_MS };
