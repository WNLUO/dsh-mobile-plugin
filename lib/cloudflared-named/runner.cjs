// 2026-12-27：反馈 8121:23927 —— 已注册后单条请求流被取消（手机断开 SSE）的 ERR 不写进 error，隧道保持可用；连接级 ERR 照旧记录。
// 2026-12-24：dispose 先解绑地址回调再停进程，换代卸载不撤本代地址（反馈 7065:21233）。
// Cloudflare 命名隧道的进程生命周期：起停、连通判定、崩溃退避、token 绝不进日志/状态。
// 与快速隧道 runner 分开：命名隧道跑 `tunnel <tunnel 层 flags> run --token`（无 --url），
// --no-autoupdate / --edge-ip-version 必须在 run 子命令之前，否则 cloudflared 立即报 flag not defined 退出。
// 公网地址来自我们配置的 hostname，不是 banner 正则；连通信号仍是日志里的 Registered tunnel connection。
// 非零退出或 stderr 报 Usage/flag 错时也写进 error（token 脱敏），面板不再空白。
// 2026-12-16：注册成功那一刻清掉连接阶段残留的 ERR，避免 running=true 还挂着旧红字；注册后的 ERR 仍照常记录。
// 2026-12-18：命名隧道是多连接（connIndex），按连接聚合判定；单条断开不撤地址，只有全部断开或整体信号才撤。
// 2026-12-18：reconfigure 自己拉起新一代（desired 仍为真时 start 会早退），退避序号只在显式 start 归零。
// 2026-12-19：连接超时（未注册）收掉子进程并按退避排一次重试；进程在但没注册时面板重连真的重来。
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { dshHome } = require('../shared/paths.js');
const { nextRestartDelay } = require('../shared/restart-backoff.cjs');
const { cloudflaredEdgeIpVersion } = require('../relay/net-family.cjs');

const RESTART_DELAYS_MS = [1000, 2000, 4000, 8000, 16000];
const CONNECT_TIMEOUT_MS = 40_000;
const CONNECTED_RE = /Registered tunnel connection/i;
const DISCONNECTED_RE = /Connection terminated|Unregistered tunnel connection|Lost connection with the edge/i;
// 已注册后单条请求流取消（手机断开 SSE / 长轮询）是常态，不是隧道故障，不能写进 error 一直挂到重启。
const REQUEST_STREAM_CANCELED_RE = /Request failed error="stream \d+ canceled by remote/i;
// 整体断开信号优先于单连接信号判断：Unregistered 里也含 Registered 子串，不能先落进已连接分支。
const WHOLE_DISCONNECT_RE = /Unregistered tunnel connection|Lost connection with the edge/i;
const CONN_INDEX_RE = /connIndex=(\d+)/i;
const USAGE_ERROR_RE = /Incorrect Usage|flag provided but not defined|flag needs an argument/i;
// QUIC 失败信号只在 ERR 行里认：成功注册的日志行也带 protocol=quic，不能拿它当回落信号。
const QUIC_FAILURE_RE = /\bquic\b|7844/i;
const ANSI_RE = /\u001b\[[0-9;]*m/g;

/** cloudflared 每条连接都带 connIndex；老日志没有时就返回 null，由调用方退回整体判定。 */
function connectionIndexOf(line) {
  const match = CONN_INDEX_RE.exec(String(line || ''));
  return match ? Number(match[1]) : null;
}

function describeSpawnFailure(err, binary) {
  const code = err && err.code ? String(err.code) : '';
  const raw = err && err.message ? err.message : String(err || '未知错误');
  const where = binary ? `（${binary}）` : '';
  if (code === 'UNKNOWN') return `系统拒绝运行 cloudflared${where}，请把它加入安全软件信任名单`;
  if (code === 'ENOEXEC') return `cloudflared${where} 与本机架构不符，请重新获取`;
  if (code === 'EFTYPE') return `cloudflared${where} 与本机系统版本或架构不符（例如 Win10 及以上才能运行），请换用与本机匹配的版本`;
  if (code === 'EACCES' || code === 'EPERM') return `系统不允许运行 cloudflared${where}，权限被拒`;
  if (code === 'ENOENT') return `找不到 cloudflared 可执行文件${where}`;
  return `启动 cloudflared 失败：${raw}`;
}

/** 非零退出或信号退出也要有明确原因，否则面板只看到 starting/retrying 却没有任何错误。 */
function describeProcessExit(code, signal, detail) {
  const how = Number.isInteger(code) && code !== 0 ? `退出码 ${code}` : `信号 ${signal}`;
  if (/\b429\b/.test(detail || '')) return `cloudflared 启动失败（${how}）：Cloudflare 频率限制（429），请稍后再试；${detail}`;
  if (QUIC_FAILURE_RE.test(detail || '')) return `cloudflared 启动失败（${how}）：QUIC 连不上边缘，多半是代理或公司网挡了 UDP 7844；${detail}`;
  return `cloudflared 启动失败（${how}）${detail ? `：${detail}` : ''}`;
}

/** 把一行日志收拾成人话；token 若被 cloudflared 原样打出来，先抹掉再往外送。 */
function cleanLogLine(line, secret) {
  let text = String(line || '').trim().replace(/^\S+\s+/, '').replace(/^ERR\s*/, '').trim();
  if (secret) text = text.split(secret).join('[redacted]');
  return text.length > 160 ? `${text.slice(0, 157)}…` : text;
}

function connectFailureText(reason, timeoutMs) {
  const seconds = Math.max(1, Math.round(timeoutMs / 1000));
  const detail = reason ? `；cloudflared 报：${reason}` : '';
  return `启动后 ${seconds} 秒还没连上 Cloudflare 边缘（常见原因是网络挡了 7844），仍在后台重试${detail}`;
}

/**
 * @param {object} options 依赖注入（测试用真实假体）
 * @param {() => string} options.tokenOf 隧道 token（每次启动现读，不缓存到状态）
 * @param {() => string} options.hostnameOf 公网域名（拼对外地址用）
 * @param {() => number} options.portOf 本机落点端口（只用于状态显示，命名隧道不靠它拨号）
 * @param {() => object} [options.ensureBin] 拿二进制（复用 provision.ensureBinary）
 * @param {(url: string) => void} [options.onAddress] 连上后报地址
 * @param {() => void} [options.onAddressGone] 地址该撤回时通知
 */
function createNamedRunner(options = {}) {
  const tokenOf = typeof options.tokenOf === 'function' ? options.tokenOf : () => '';
  const hostnameOf = typeof options.hostnameOf === 'function' ? options.hostnameOf : () => '';
  const portOf = typeof options.portOf === 'function' ? options.portOf : () => 0;
  const ensureBin = typeof options.ensureBin === 'function' ? options.ensureBin : async () => {
    const p = require('./provision.cjs');
    return p.ensureBinary();
  };
  const spawnImpl = typeof options.spawnImpl === 'function' ? options.spawnImpl : spawn;
  const fsImpl = options.fsImpl || fs;
  const setTimer = options.setTimerImpl || setTimeout;
  const clearTimer = options.clearTimerImpl || clearTimeout;
  const setConnectTimer = options.connectTimerImpl || setTimeout;
  const clearConnectTimer = options.clearConnectTimerImpl || clearTimeout;
  const ipVersionPolicyOf = typeof options.ipVersionPolicy === 'function' ? options.ipVersionPolicy : () => options.ipVersionPolicy;
  const connectTimeoutMs = Number(options.connectTimeoutMs) > 0 ? Number(options.connectTimeoutMs) : CONNECT_TIMEOUT_MS;
  let addressListener = typeof options.onAddress === 'function' ? options.onAddress : null;
  let goneListener = typeof options.onAddressGone === 'function' ? options.onAddressGone : null;

  let child = null;
  let binary = '';
  let error = '';
  let startedAt = 0;
  let registered = false;
  /** 已注册的 connIndex 集合：命名隧道会同时连多条，单条断开不能代表隧道不可用。 */
  const activeConnections = new Set();
  let publishedUrl = '';
  let lineBuf = '';
  let lastStderrLine = '';
  /** 本轮有没有看到 QUIC/7844 失败信号：连接超时时据此决定要不要回落一次 http2。 */
  let quicFailed = false;
  /** QUIC 失败只回落一次 http2，不在 quic/http2 之间来回切。 */
  let http2FallbackUsed = false;
  let desired = false;
  let generation = 0;
  let retryTimer = null;
  let connectTimer = null;
  let retries = 0;
  const exists = (p) => { try { return fsImpl.existsSync(p); } catch { return false; } };
  const urlOfHost = () => {
    const h = String(hostnameOf() || '').trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');
    return h ? `https://${h}` : '';
  };

  function clearConnectTimerNow() {
    if (connectTimer) { clearConnectTimer(connectTimer); connectTimer = null; }
  }
  function publishAddress() {
    const url = urlOfHost();
    if (url && url !== publishedUrl) {
      publishedUrl = url;
      if (addressListener) addressListener(url);
    }
  }
  function retractAddress() {
    if (publishedUrl && goneListener) goneListener(publishedUrl);
    publishedUrl = '';
  }
  function cleanup(gen) {
    if (gen !== generation) return;
    clearConnectTimerNow();
    registered = false;
    activeConnections.clear();
    retractAddress();
  }

  async function launch() {
    const gen = ++generation;
    // 退避序号不在每次拉起时清零：清零了 onExit 排的 1/2/4/8/16 秒与之后的固定档永远走不到，
    // 坏 token 会变成每秒一次的无限重启。只有显式 start()（从没开 → 开）才给一次新的机会。
    error = '';
    lastStderrLine = '';
    quicFailed = false;
    registered = false;
    activeConnections.clear();
    startedAt = Date.now();
    try {
      const resolved = await ensureBin({ ipVersionPolicy: ipVersionPolicyOf() });
      binary = typeof resolved === 'string' ? resolved : ((resolved && resolved.path) || '');
    } catch (err) {
      error = err && err.message ? err.message : String(err);
      return;
    }
    if (gen !== generation || !desired) return;

    const token = String(tokenOf() || '').trim();
    if (!token) {
      error = '缺少 Cloudflare 隧道 token，请在面板重新连接一次';
      return;
    }
    // 命名隧道：不传 --url，服务地址在 Cloudflare 后台 ingress 里；token 走命令行参数，
    // 绝不拼进任何对外状态或日志（cleanLogLine 会把原文里出现的 token 抹掉）。
    // --no-autoupdate 与 --edge-ip-version 是 tunnel 层选项，必须放在 run 子命令之前，
    // 放到 run 后面 urfave/cli 会当子命令参数解析，报 flag provided but not defined 立即退出。
    const args = ['tunnel', '--no-autoupdate'];
    const edge = cloudflaredEdgeIpVersion(ipVersionPolicyOf());
    if (edge) args.push('--edge-ip-version', edge);
    // QUIC 注册失败只回落一次 http2：tunnel 层 flag，和 --no-autoupdate 一样必须在 run 子命令之前。
    if (http2FallbackUsed) args.push('--protocol', 'http2');
    args.push('run', '--token', token);

    let proc;
    try {
      proc = spawnImpl(binary, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      error = describeSpawnFailure(err, binary);
      return;
    }
    child = proc;
    const onData = (chunk, fromStderr) => {
      if (gen !== generation) return;
      lineBuf += String(chunk || '');
      const lines = lineBuf.split(/\r?\n/);
      lineBuf = lines.pop() || '';
      for (const raw of lines) {
        const line = String(raw || '').replace(ANSI_RE, '');
        const connIndex = connectionIndexOf(line);
        if (WHOLE_DISCONNECT_RE.test(line)) {
          activeConnections.clear();
          registered = false;
          retractAddress();
        } else if (CONNECTED_RE.test(line)) {
          if (connIndex !== null) activeConnections.add(connIndex);
          if (!registered) {
            registered = true;
            clearConnectTimerNow();
            // 连上后清掉连接阶段误记的 ERR 红字；注册后才到的运行期 ERR 仍照常写 error。
            error = '';
            publishAddress();
          }
        } else if (DISCONNECTED_RE.test(line)) {
          // 有 index 且确实有在册连接时只删这一条；拿不到 index（老日志）才退回整体断开。
          if (connIndex !== null && activeConnections.size > 0) {
            activeConnections.delete(connIndex);
            if (activeConnections.size === 0) {
              registered = false;
              retractAddress();
            }
          } else {
            activeConnections.clear();
            registered = false;
            retractAddress();
          }
        } else {
          if (fromStderr && line.trim()) {
            lastStderrLine = cleanLogLine(line, token);
            if (!registered && /\bERR\b/i.test(line) && QUIC_FAILURE_RE.test(line)) quicFailed = true;
          }
          if (USAGE_ERROR_RE.test(line) || /\bERR\b/i.test(line)) {
            if (!(registered && REQUEST_STREAM_CANCELED_RE.test(line))) error = cleanLogLine(line, token);
          }
        }
      }
    };
    if (proc.stdout) proc.stdout.on('data', (chunk) => onData(chunk, false));
    if (proc.stderr) proc.stderr.on('data', (chunk) => onData(chunk, true));
    let gone = false;
    const onExit = (code, signal) => {
      if (gone) return;
      gone = true;
      if (child === proc) child = null;
      cleanup(gen);
      if (gen !== generation || !desired) return;
      if ((Number.isInteger(code) && code !== 0) || (typeof signal === 'string' && signal)) {
        error = describeProcessExit(code, signal, lastStderrLine);
      }
      const { ms } = nextRestartDelay(retries, { delays: RESTART_DELAYS_MS });
      retries += 1;
      retryTimer = setTimer(() => { retryTimer = null; void launch(); }, ms);
    };
    proc.on('error', (err) => {
      if (gen !== generation) return;
      error = describeSpawnFailure(err, binary);
      try { proc.kill(); } catch { /* 已经没了 */ }
    });
    proc.on('exit', onExit);
    proc.on('close', onExit);

    clearConnectTimerNow();
    connectTimer = setConnectTimer(() => {
      connectTimer = null;
      if (gen !== generation || !desired || registered) return;
      // QUIC 注册失败只回落一次 http2：下一轮带 --protocol http2，不在两种协议之间来回切。
      if (quicFailed && !http2FallbackUsed) http2FallbackUsed = true;
      restartAfterConnectTimeout(connectFailureText(error, connectTimeoutMs));
    }, connectTimeoutMs);
  }

  /**
   * 连接超时（进程起来了、却一直没注册）的收尾：收掉这条进程，按退避排一次重试。
   *
   * 不能只写一句 error 就放着不管：那个进程既没连上、也不会自己退出，退避重试永远排不上，
   * 而面板那张卡看到 running=false 会给一个「重新连接」—— 点下去又被「已经在跑」挡住，
   * 表现就是点了没反应，这条固定域名线路一直空着。收进程与排重试和 QUIC 回落走同一条路。
   */
  function restartAfterConnectTimeout(detail) {
    const proc = child;
    child = null;
    generation += 1;
    clearConnectTimerNow();
    registered = false;
    activeConnections.clear();
    retractAddress();
    error = detail;
    if (proc) { try { proc.kill(); } catch { /* 已经没了 */ } }
    const { ms } = nextRestartDelay(retries, { delays: RESTART_DELAYS_MS });
    retries += 1;
    retryTimer = setTimer(() => { retryTimer = null; void launch(); }, ms);
  }

  function stop() {
    generation += 1;
    desired = false;
    http2FallbackUsed = false;
    retries = 0;
    if (retryTimer) { clearTimer(retryTimer); retryTimer = null; }
    clearConnectTimerNow();
    const proc = child;
    child = null;
    retractAddress();
    registered = false;
    activeConnections.clear();
    if (proc) {
      try { proc.kill(); } catch { /* 已经没了 */ }
    }
  }

  function start() {
    // 真的在跑（注册上了）就别重复起。
    if (desired && child && registered) return Promise.resolve(status());
    // 「desired 还是真、进程却不在」是上一步（拉起失败 / 配置还没落全 / 连接超时收掉了）
    // 留下的空档；「进程在、却一直没注册」是卡在一次永远等不到的注册上。面板点「重新连接」
    // 对这两种都得真的重来一次，不能因为「已经在跑了」直接早退 —— 那样就是点了没反应。
    if (!desired) {
      desired = true;
      // 显式启动才给一次新的退避机会；自动重试沿用当前序号，退避才升得上去。
      retries = 0;
    }
    if (retryTimer) { clearTimer(retryTimer); retryTimer = null; }
    if (child) {
      const proc = child;
      child = null;
      generation += 1;
      clearConnectTimerNow();
      registered = false;
      activeConnections.clear();
      retractAddress();
      try { proc.kill(); } catch { /* 已经没了 */ }
      // 用户显式重连 = 一次新的机会，退避从第一档起，别接着上一轮的长间隔等。
      retries = 0;
    }
    void launch();
    return Promise.resolve(status());
  }

  /** 端口/域名变了要重启进程让新 token/配置生效（token 现读）。 */
  function reconfigure() {
    if (!desired) return Promise.resolve(status());
    const proc = child;
    child = null;
    generation += 1;
    if (retryTimer) { clearTimer(retryTimer); retryTimer = null; }
    clearConnectTimerNow();
    // 旧进程的注册作废：地址先撤，别让状态里 running=false 却还报着那个域名。
    registered = false;
    activeConnections.clear();
    retractAddress();
    if (proc) { try { proc.kill(); } catch { /* 忽略 */ } }
    // 这里 desired 仍为真，不能再调 start()：它会当成「已经在跑」直接早退，进程永远重建不出来。
    // 改配置算一次新的机会，退避序号归零后再拉起新一代。
    retries = 0;
    void launch();
    return Promise.resolve(status());
  }

  function status() {
    const url = urlOfHost();
    return {
      available: platformSupported(),
      running: Boolean(child && registered && desired),
      pid: child && child.pid ? child.pid : null,
      url: registered ? url : '',
      error,
      startedAt,
      starting: Boolean(desired && !child && !error),
      retrying: Boolean(desired && !registered && retries > 0),
      waitingForPort: false,
      enabled: desired,
      localPort: Number(portOf()) || 0,
    };
  }

  function platformSupported() {
    try { return require('./provision.cjs').platformId() !== null; } catch { return true; }
  }

  /** 换代卸载：先解绑对外地址回调，再停 desired / 清定时器 / 收子进程，旧闭环不再重拉也不撤本代地址。 */
  function dispose() {
    addressListener = null;
    goneListener = null;
    stop();
  }

  return { start, stop, reconfigure, status, dispose };
}

module.exports = { createNamedRunner, connectFailureText };
