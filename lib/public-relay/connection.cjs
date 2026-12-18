// 2026-12-16：公用中转回源 URL 跟随上游 HTTPS opt-in；默认仍是 http。
// 2026-12-13：公用中转保底线路的连接层——按清单起独立隧道，转发文字请求到本机移动 API。
// 2026-12-18：拨号失败（含单条清单的首连）也按退避排下一次，别停在 idle 等到热重载。
// 2026-12-19：拨号失败上报给装配层（首连连续失败够数时绕过 TTL 强拉一次清单）。
// 复用 lib/relay/tunnel.js 的帧处理与转发能力（另起实例，不复用自建中转那条），从清单 https 基址
// 派生 wss://host/tunnel、注册 instanceId；空闲断、一台设备一条、清单多项逐个试。
// 这条线只送文字：二进制请求/响应整帧拒并计数；按设备 1Mbps 令牌桶覆盖收发两侧（服务端另有一道闸）。
// 绝不写 state.relayUrl/relayUrls，不复用自建隧道实例，不进用户配置。
'use strict';

const core = require('../relay/core.js');
const { RelayTunnel } = require('../relay/tunnel.js');
const { T, HEADER_LEN, jsonFrame } = require('../relay/protocol.js');
const { nextRestartDelay } = require('../shared/restart-backoff.cjs');
const { deviceLimiter } = require('./rate-limit.cjs');

/** 空闲多久断开：五分钟，远小于保活窗口，别让空连接长期挂着。 */
const DEFAULT_IDLE_MS = 5 * 60 * 1000;

/** 拨号失败后的重试节奏：与三条自带隧道同一张退避表，用尽后转固定长间隔继续试。 */
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16000];

/** 一台设备只留一条活动连接：模块级台账，换代/换号先摘旧的。 */
const activeByDevice = new Map();

/** 二进制大件的媒体类型：图片 / 视频 / 音频 / 文件 / 分片上传一律不走这条线。 */
const BINARY_CONTENT_TYPE = /^(image|video|audio)\/|application\/(octet-stream|pdf|zip|gzip|msword|vnd\.)|multipart\/form-data/i;
function isBinaryContentType(value) {
  return BINARY_CONTENT_TYPE.test(String(value || '').toLowerCase());
}

/** 清单里的 https 基址 → 隧道 WSS 地址，与自建中转同一口径（core.tunnelWsUrl）。 */
function tunnelUrlOf(value) {
  try { return core.tunnelWsUrl(value); } catch { return ''; }
}

const frameBytes = (frame) => HEADER_LEN + (frame && frame.payload ? frame.payload.length : 0);

/** 入站只放 HTTP 文字请求与必要的控制帧；上传/镜像/迁移/二进制 WS 一律不进。 */
function inboundAllowed(frame) {
  switch (frame.type) {
    case T.httpRequest: {
      let msg;
      try { msg = JSON.parse(frame.payload.toString('utf8')); } catch { return false; }
      return !isBinaryContentType(msg && msg.headers && msg.headers['content-type']);
    }
    case T.httpHead:
    case T.httpBody:
    case T.httpChunk:
    case T.httpEnd:
    case T.registered:
    case T.ping:
    case T.pong:
    case T.httpCancel:
    case T.httpPause:
    case T.httpResume:
    case T.httpError:
      return true;
    case T.blobPut:
    case T.blobDelete:
    case T.blobOffsetQuery:
    case T.wsBinary:
    case T.wsUpgrade:
      return false;
    default:
      return false;
  }
}

/** 出站同上：大件路径整类拒；响应头若是二进制媒体类型，响应体也不发。 */
function outboundAllowed(frame) {
  if (!Buffer.isBuffer(frame) || frame.length < HEADER_LEN) return true;
  const type = frame[0];
  if (type === T.blobPut || type === T.wsBinary || type === T.sync || type === T.migrate) return false;
  if (type === T.httpHead) {
    let msg;
    try { msg = JSON.parse(frame.subarray(HEADER_LEN).toString('utf8')); } catch { return true; }
    return !isBinaryContentType(msg && msg.headers && msg.headers['content-type']);
  }
  return true;
}

/**
 * @param {object} options
 * @param {object[]} options.lines 清单候选（一条 = 一台服务器），空表就不起任何隧道
 * @param {() => string} [options.deviceIdOf] 设备 id（换号后由 rebind 重来）
 * @param {() => number} [options.upstreamPortOf] 本机移动 API 端口（ctx.webServer.port）
 * @param {() => string} [options.upstreamHostOf] 本机移动 API 主机
 * @param {Function} [options.TunnelImpl] 隧道构造器（守卫注入假体），缺省 RelayTunnel
 * @param {Function} [options.setTimer] / [options.clearTimer] / [options.now]
 * @param {number} [options.idleMs] 空闲断开时长
 * @param {object} [options.rateLimiter] 按设备令牌桶，缺省模块级单例
 * @param {(st:object)=>void} [options.onStatus]
 * @param {Function} [options.warn]
 */
function createConnectionManager(options = {}) {
  const lines = Array.isArray(options.lines) ? options.lines : [];
  const deviceIdOf = typeof options.deviceIdOf === 'function' ? options.deviceIdOf : () => '';
  const upstreamPortOf = typeof options.upstreamPortOf === 'function' ? options.upstreamPortOf : () => 0;
  const upstreamHostOf = typeof options.upstreamHostOf === 'function' ? options.upstreamHostOf : () => '127.0.0.1';
  const TunnelImpl = typeof options.TunnelImpl === 'function' ? options.TunnelImpl : RelayTunnel;
  const setTimer = typeof options.setTimer === 'function' ? options.setTimer : (fn, ms) => setTimeout(fn, ms);
  const clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer : (t) => clearTimeout(t);
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const idleMs = Number(options.idleMs) > 0 ? Number(options.idleMs) : DEFAULT_IDLE_MS;
  const onStatus = typeof options.onStatus === 'function' ? options.onStatus : () => {};
  /** 这一轮拨号落空（含首连）：装配层据此数「首连连续失败」，够数就强拉一次清单。 */
  const onDialFailed = typeof options.onDialFailed === 'function' ? options.onDialFailed : () => {};
  const warn = typeof options.warn === 'function' ? options.warn : () => {};
  const limiter = options.rateLimiter || deviceLimiter;

  let tunnel = null;
  let desired = false;
  let idleTimer = null;
  let retryTimer = null;
  /** 连续拨号失败的档位：注册成功、显式 start 或换代时归零。 */
  let retries = 0;
  let generation = 0;
  let cursor = 0; // 清单里下一个要试的候选，断线往下走，不反复拨坏的那台
  let phase = 'off'; // off | connecting | connected | idle
  let connectedAt = 0;
  let registrations = 0;
  let sentBytes = 0;
  let receivedBytes = 0;
  let droppedBinary = 0;
  let droppedRate = 0;

  function status() {
    const line = tunnel ? tunnel._publicLine : null;
    return {
      phase,
      connected: phase === 'connected' && Boolean(tunnel),
      // 上报给手机的是清单里的 https 基址，不是插件注册的 WSS 隧道地址。
      url: line ? line.url : '',
      id: line ? line.id : '',
      capabilities: line && Array.isArray(line.capabilities) ? line.capabilities.slice() : [],
      connectedAt,
      candidates: lines.length,
      registrations,
      sentBytes,
      receivedBytes,
      droppedBinary,
      droppedRate,
    };
  }

  const emit = () => { try { onStatus(status()); } catch (error) { warn('公用中转状态回写失败：%s', error && error.message ? error.message : error); } };

  function clearIdle() { if (idleTimer !== null) { clearTimer(idleTimer); idleTimer = null; } }
  function clearRetry() { if (retryTimer !== null) { clearTimer(retryTimer); retryTimer = null; } }
  function armIdle() {
    clearIdle();
    if (!tunnel) return;
    idleTimer = setTimer(() => { idleTimer = null; drop('idle'); }, idleMs);
  }

  function drop(reason) {
    generation += 1;
    clearIdle();
    clearRetry();
    const old = tunnel;
    tunnel = null;
    connectedAt = 0;
    if (old) { try { old.stop(); } catch { /* 已断 */ } }
    const id = deviceIdOf();
    if (activeByDevice.get(id) === manager) activeByDevice.delete(id);
    phase = reason === 'stop' ? 'off' : 'idle';
    emit();
    // 拨号失败 / 掉线就排下一次：清单里多台就换下一台，只有一台就重拨它自己 —— 第一次就没
    // 连上时同样要排，否则保底线路一直停在 idle，等到下一次热重载才回来。按退避来，
    // 别在服务器正挂着的时候把重试打成热循环。
    if (reason !== 'closed' || !desired || !lines.length) return;
    // 先让装配层知道这一发落空了（它在数首连连续失败），再排下一次。
    try { onDialFailed(); } catch (error) { warn('公用中转拨号失败回调出错：%s', error && error.message ? error.message : error); }
    if (lines.length > 1) cursor = (cursor + 1) % lines.length;
    const { ms } = nextRestartDelay(retries, { delays: RETRY_DELAYS_MS });
    retries += 1;
    const gen = generation;
    retryTimer = setTimer(() => { retryTimer = null; if (gen === generation && desired) open(cursor, gen); }, ms);
  }

  /** 在 RelayTunnel 的帧处理外面套两道闸：只送文字、按设备 1Mbps；收到/发出帧都续空闲计时。 */
  function attachGates(t, id, originalSend, originalHandle) {
    t.trySendEncodedFrame = (frame) => {
      if (!outboundAllowed(frame)) { droppedBinary += frame.length; emit(); return 'error'; }
      if (!limiter.take(id, frame.length)) { droppedRate += frame.length; emit(); return 'backpressure'; }
      armIdle();
      const result = originalSend(frame);
      if (result === 'sent') sentBytes += frame.length;
      return result;
    };
    t.handleFrame = (frame) => {
      armIdle();
      const bytes = frameBytes(frame);
      if (!inboundAllowed(frame)) {
        droppedBinary += bytes;
        try { originalSend(jsonFrame(T.httpError, frame.id, { message: 'binary payload not allowed on public relay' })); } catch { /* 断开中 */ }
        emit();
        return;
      }
      if (!limiter.take(id, bytes)) {
        droppedRate += bytes;
        try { originalSend(jsonFrame(T.httpError, frame.id, { message: 'public relay rate limited' })); } catch { /* 断开中 */ }
        emit();
        return;
      }
      receivedBytes += bytes;
      originalHandle(frame);
    };
  }

  function open(index, gen) {
    if (gen !== generation || !desired) return false;
    const line = lines[index];
    if (!line) return false;
    const relayUrl = tunnelUrlOf(line.url);
    if (!relayUrl) { warn('公用中转地址不合法：%s', String(line.url)); return false; }
    const id = deviceIdOf();
    const previous = activeByDevice.get(id);
    if (previous && previous !== manager) previous.drop('replaced');
    activeByDevice.set(id, manager);

    const host = String(upstreamHostOf() || '127.0.0.1');
    const port = Number(upstreamPortOf()) || 0;
    const scheme = String(process.env.DSH_WEB_UPSTREAM_SCHEME || '').trim().toLowerCase() === 'https' ? 'https' : 'http';
    const t = new TunnelImpl({
      relayUrl,
      instanceId: id,
      name: '公用中转',
      upstream: `${scheme}://${host.includes(':') ? `[${host}]` : host}:${port}`,
      ipVersionPolicy: typeof options.ipVersionPolicy === 'string' ? options.ipVersionPolicy : 'auto',
      onRegistered: () => {
        if (gen !== generation || tunnel !== t) return;
        phase = 'connected';
        connectedAt = now();
        // 注册成功就是一次新的连接：退避序号归零，下次掉线仍从第一档起。
        retries = 0;
        registrations += 1;
        armIdle();
        emit();
      },
      onClose: () => { if (gen === generation && tunnel === t) drop('closed'); },
      onLog: () => {},
    });
    t._publicLine = line;
    // 绝不把自建中转的注册密钥带到公用中转上（构造器会回退到环境变量，这里显式抹掉）。
    t.registerSecret = '';
    const originalSend = t.trySendEncodedFrame.bind(t);
    const originalHandleFrame = t.handleFrame.bind(t);
    attachGates(t, id, originalSend, originalHandleFrame);
    tunnel = t;
    phase = 'connecting';
    void Promise.resolve(t.start()).catch((error) => {
      if (gen === generation && tunnel === t) {
        warn('连公用中转 %s 失败：%s', relayUrl, error && error.message ? error.message : error);
        drop('closed');
      }
    });
    armIdle();
    emit();
    return true;
  }

  const manager = {
    start() {
      if (desired && tunnel) return status();
      if (!lines.length) { phase = 'off'; emit(); return status(); } // 清单空：什么都不做
      // 显式启动（含清单换代后的重起）给一次新的退避机会。
      if (!desired) retries = 0;
      desired = true;
      clearRetry();
      const gen = ++generation;
      if (tunnel) { try { tunnel.stop(); } catch { /* 忽略 */ } tunnel = null; }
      open(cursor, gen);
      return status();
    },
    stop() { desired = false; drop('stop'); return status(); },
    /** 换号后重来：断旧隧道，按新设备 id 重新注册。 */
    rebind() { this.stop(); cursor = 0; return this.start(); },
    reconcile() { if (tunnel || !lines.length) return status(); return this.start(); },
    drop,
    status,
    /** 把中转下发的一帧喂进隧道（守卫/测试用的入口；生产由 ws.on('message') 调它）。 */
    feed: (frame) => { if (tunnel) tunnel.handleFrame(frame); },
  };
  return manager;
}

module.exports = {
  DEFAULT_IDLE_MS, activeByDevice, tunnelUrlOf, isBinaryContentType,
  inboundAllowed, outboundAllowed, createConnectionManager,
};
