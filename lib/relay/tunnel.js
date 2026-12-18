// 2026-12-19：限制模式一码一设备——握手带 x-dsh-device，中转按宿主实例自动绑定/换机拒绝；
// 注册回执的 blobUpload.ttlSeconds 归一成 blobTtlSeconds（没有就是 null）。
// 2026-12-18：限制模式准入——握手带 x-dsh-license、注册帧带 license，中转的拒绝原因翻成可执行提示。
// 2026-12-17：删掉旧配对帧消费端（onPairRequest / sendPairConfirm / case T.pairRequest），帧号常量保留供中转契约对齐。
// 2026-12-16：上游 HTTPS 为 opt-in，中转代理这条回源链路也按环境变量走；默认明文行为不变。
// 2026-12-08：畸形 httpRequest 帧（头名/头值带空格或 CRLF、path 带空格）不再同步抛穿帧解码器：按 id 回 httpError 并记日志。
// 2026-12-08：注册回执里的 tunnelAuth 映射成 tunnelGuard（enforced/open/unknown）；pairConfirm 不再带 token。
// 空心跳帧有独立且有界的队列余量，普通数据背压不关闭共享隧道。
// 注册取消与单调心跳保持原语义，blob逐片确认独立于HTTP/WS请求。
'use strict';
// 中转隧道把请求转给宿主 web 服务时，上游地址跟随宿主实际绑定地址（可能不是回环）。

/**
 * 出站隧道客户端 v2：连接 dsh-mobile-server 中转，把中转发来的 HTTP/WS 请求转发到
 * 本机 dsh web（宿主实际绑定的地址:<port>，默认回环）。协议 v2 见中转仓库 relay-core 的
 * `PROTOCOL.md`：二进制帧、body 流式转发（httpRequest + httpBody*）、应用层 ping/pong 心跳。
 *
 * 命中本地镜像快照的捷径里，响应体 gzip 是异步压的（见 `shared/http-util.js`）：必须先等压缩
 * 回来，再按 head → chunk → end 发帧，中间不做别的 await。
 *
 * 「等响应头」与「响应空转」同档 30s（量的是宿主**做出**响应的时间），理由见下方常量注释。
 */

const http = require('node:http');
const https = require('node:https');
const { performance } = require('node:perf_hooks');
const { BlobUpload } = require('./blob-upload.cjs');
const { WebSocket } = require('ws');
const { T, jsonFrame, encodeFrame, createFrameDecoder, parseJson, encodeClosePayload, decodeClosePayload } = require('./protocol.js');
const { isFreshRequest } = require('../shared/fresh-request');
const { encodeJsonBody } = require('../shared/http-util');
const { withViaHeader } = require('../shared/via-header');
const { outboundAgentFor } = require('./net-family.cjs');
const { webUpstreamOf, requestOptions, wsOptions, wsProtocolOf, protocolOf } = require('./upstream-tls.cjs');

// 上报给中转的插件版本：只有包自己的 package.json 这一个来源（与 lib/relay/status.js 同口径）。
// 中转靠它判「这台宿主是不是太旧」，见 relay-core 的 PROTOCOL.md 的 register 那行。
const { version: PLUGIN_VERSION } = require('../../package.json');

const HEARTBEAT_INTERVAL_MS = 15_000;
// 中转 60s 收不到 pong 就把这条隧道 terminate 掉（TUNNEL_PONG_TIMEOUT_MS）。宿主必须比它
// 先动或同时动：反过来就是「被踢的那一刻我们还以为连着」，那段时间手机发来的每个请求都要
// 白等一次响应头超时才见到失败。45s = 三拍 ping 都没回，迟到的 pong 与调度抖动还容得下。
const PONG_TIMEOUT_MS = 45_000;
const MAX_TUNNEL_BUFFERED_BYTES = 16 * 1024 * 1024;
// 仅空 PING/PONG 可用；仍进同一 FIFO，不绕过已入队数据。
const HEARTBEAT_BUFFER_ALLOWANCE_BYTES = 1024;
const TUNNEL_BUFFER_LOW_WATER_BYTES = MAX_TUNNEL_BUFFERED_BYTES / 2;
const HTTP_RESPONSE_CHUNK_BYTES = 256 * 1024;
const MAX_HTTP_RESPONSE_PENDING_BYTES = 8 * 1024 * 1024;
const MAX_TUNNEL_HTTP_RESPONSE_PENDING_BYTES = 32 * 1024 * 1024;
const HTTP_RESPONSE_PUMP_MS = 25;
const HTTP_RESPONSE_BACKPRESSURE_TIMEOUT_MS = 30_000;
const HTTP_RESPONSE_RELAY_PAUSE_TIMEOUT_MS = 30_000;
/**
 * 上游多久没吐响应头就认定这条请求死了。
 *
 * 与 `UPSTREAM_RESPONSE_IDLE_TIMEOUT_MS`、中转那边等隧道回头的默认 30s 取同一个数：三道闸
 * 量的是同一件事（这条上游还活着没有），其中一个比别的紧，紧的那个就成了真正的规格。
 *
 * 这个期限量的是**宿主把响应做出来**的时间，不是传多久 —— 插件大多是先拼完整个响应再回，
 * 所以它等于「一页历史折叠+取证要多久」。手机上整页历史是按长预算（60s）给的，宿主正忙
 * （Agent 在跑、机器满载）时一页越过 7s 并不奇怪；被掐掉之后 App 按 3s 起翻倍、封顶 30s
 * 自愈且没有次数上限，稳定越过 7s 的页面就是永远拉不下来。卡死检测慢到 30s 是这个取舍的
 * 代价，已经接受。
 */
const UPSTREAM_HEADER_TIMEOUT_MS = 30_000;
const UPSTREAM_RESPONSE_IDLE_TIMEOUT_MS = 30_000;
// Keep reconnect storms from monopolizing the local Host HTTP server.
//
// 64 与局域网那条直连闸（lan-proxy 的 MAX_UPSTREAM_SSE_CONNECTIONS）取同一个数：两条路
// 通向的是同一个宿主、同一种资源。上限的作用是挡住失控重连，不是给正常多设备使用设配额
// —— 一台手机正常只占两条（会话流 + 设备级流）。
const MAX_UPSTREAM_SSE_CONNECTIONS = 64;
class RelayTunnel {
  /**
   * @param {object} opts `relayUrl` 为隧道 WSS 地址（含 /tunnel），`upstream` 是本地上游
   * @param {string} [opts.registerSecret] 优先于环境变量 `DSH_RELAY_REGISTER_SECRET`：桌面版从
   *   图标拉起时拿不到 shell 环境变量，密钥只能走 relay.json（0600）
   * @param {string} [opts.license] 中转控制台限制模式的激活码：随握手头 `x-dsh-license` 与
   *   注册帧一起带过去；空串 = 没填（开放模式照常连）
   * @param {string} [opts.pairingCode] 仅本进程自用（面板显示），不发往中转；`lanUrls` /
   *   `lanCandidates` 仅元数据，不参与连接
   * @param {object} opts.onRegistered / onClose / onLog 回调：注册成功、断开重连、日志
   */
  constructor(opts) {
    this.relayUrl = opts.relayUrl;
    this.instanceId = opts.instanceId;
    // 出站协议族策略：auto 时出站 WS 交给系统；ipv4-first / ipv4-only 时强制 IPv4 agent。
    this.ipVersionPolicy = opts.ipVersionPolicy;
    this.pairingCode = opts.pairingCode || '';
    this.name = opts.name || '';
    this.lanUrls = Array.isArray(opts.lanUrls) ? opts.lanUrls.slice() : [];
    this.lanCandidates = Array.isArray(opts.lanCandidates) ? opts.lanCandidates.slice() : [];
    this.upstream = new URL(opts.upstream);
    this.webUpstream = webUpstreamOf();
    if (this.webUpstream.enabled) this.upstream.protocol = protocolOf(this.webUpstream);
    // `URL.hostname` 对 IPv6 字面量保留方括号（如 `[::1]`），而 `http.request` 的 host 要裸地址。
    this.upstreamHost = this.upstream.hostname.replace(/^\[|\]$/g, '');
    // 注册密钥：relay.json 里的显式值优先，环境变量作为无头/命令行场景的兜底。
    this.registerSecret = typeof opts.registerSecret === 'string' && opts.registerSecret
      ? opts.registerSecret
      : (process.env.DSH_RELAY_REGISTER_SECRET || '');
    // 激活码：中转控制台「限制模式」的准入凭证（对偶于中转那边的 licenses 表）。中转在
    // **握手阶段**就从请求头判它，判不过直接回 401、连 ws 都不建，所以它必须跟着握手走；
    // 注册帧那份是给「连上之后被吊销」复核用的（见 PROTOCOL.md 的 register 那行）。
    this.license = typeof opts.license === 'string' ? opts.license.trim() : '';
    // 读取隔离：可选的本地快照读取回调，命中时直接回（不再连主进程）。
    this.readSnapshot = typeof opts.readSnapshot === 'function' ? opts.readSnapshot : null;
    this.onRegistered = opts.onRegistered || (() => {});
    this.onClose = opts.onClose || (() => {});
    this.onLog = opts.onLog || (() => {});
    this.ws = null;
    this.cancelRegistration = null;
    this.wsClients = new Map();  // relay 侧 ws id -> 上游 ws client
    this.reqClients = new Map(); // relay 侧 http id -> { req, res }
    this.sseClients = new Set();
    // Tombstones close races where an upstream callback is already queued when
    // Relay cancels the request. They are bounded because ids are monotonic.
    this.cancelledHttp = new Set();
    this.cancelledWs = new Set();
    this.hbTimer = null;
    this.httpPumpTimer = null;
    this.httpPumpCursor = 0;
    this.pendingHttpResponseBytes = 0;
    this.lastPong = 0;
    // 对端存不存镜像：注册回执里明确说了才改，没说（老中转）按「存」处理，行为与以前一字
    // 不差。纯转发节点（`MIRROR_CACHE=0`）收下整份镜像也只解析完丢掉，worker 据此只把
    // 摘要推上去（lib/sidecar-facade-worker.cjs 的 digestFrame）。
    this.relayMirror = true;
    // 中转有没有校验隧道注册密钥：注册回执 `tunnelAuth: 'secret'|'none'` 映射成三档；
    // 老中转不发这个字段就是 unknown，宿主行为不变，只把事实报出去。
    this.tunnelGuard = 'unknown';
    // 中转存 blob 的 TTL（秒）：注册回执 `blobUpload.ttlSeconds`，没有就是 null（老中转）。
    // 只报事实，怎么用由推 blob 的那一侧决定。
    this.blobTtlSeconds = null;
    // 中转在注册阶段拒绝时回的那条控制帧（`code`/`message`）。宿主据此把「版本过旧」和
    // 「连不上」分开：两件事的重连节奏差三个数量级（见 sidecar-facade-worker 的
    // OUTDATED_RETRY_MS），混在一起就会拿 5 秒退避一路撞门。
    this.lastControlError = null;
    this.lastCloseReason = '';
    // 清除所有授权的等待回调（一次一个）；由 requestRevokeAll 注入，revokeAllAck 触发。
    this._revokeAllAck = null;
    this.blobUpload = new BlobUpload(this);
  }

  log(...args) {
    this.onLog(`[relay ${this.instanceId}]`, ...args);
  }

  get connected() {
    return !!this.ws && this.ws.readyState === WebSocket.OPEN;
  }

  /**
   * 中转路上活着的上游 SSE 条数。自检台账（`/api/relay/status` 的 `selfCheck`）读它：
   * 局域网那条路有同名上限，两条路放一起才看得出「上游长流是不是只涨不落」。
   */
  get upstreamSseCount() {
    return this.sseClients.size;
  }

  /**
   * 发送队列积压到上限时只丢这一帧，不断开隧道。
   *
   * 积压本身是「手机/中转读得慢」，不是隧道坏了；掐掉整条隧道会让所有设备一起掉线再等 5s
   * 重连。中转侧同名上限同样只丢弃这一帧、不断开隧道，两侧口径必须一致：丢一帧可以恢复，
   * 关一条隧道是全网断流。真正的「隧道已死」由心跳兜底：收不到 pong 才 terminate。
   */
  dropOverBudget(bytes, frameLength) {
    const total = bytes + frameLength;
    this.log(`发送队列积压 ${total} 字节，超过上限 ${MAX_TUNNEL_BUFFERED_BYTES}，丢弃该帧（隧道保持连接）`);
    return false;
  }
  trySendEncodedFrame(frame) {
    if (!this.connected) return 'unavailable';
    const buffered = Number(this.ws.bufferedAmount || 0);
    const emptyHeartbeat = frame.length === 9 && frame.readUInt32BE(1) === 0 && frame.readUInt32BE(5) === 0
      && (frame[0] === T.ping || frame[0] === T.pong);
    const limit = MAX_TUNNEL_BUFFERED_BYTES + (emptyHeartbeat ? HEARTBEAT_BUFFER_ALLOWANCE_BYTES : 0);
    if (buffered > limit || buffered + frame.length > limit) {
      this.dropOverBudget(buffered, frame.length);
      return 'backpressure';
    }
    try { this.ws.send(frame); return 'sent'; } catch { return 'error'; }
  }
  trySendFrame(type, id, payload) {
    try { return this.trySendEncodedFrame(encodeFrame(type, id, payload)); } catch { return 'error'; }
  }
  trySendJson(type, id, obj) {
    try { return this.trySendEncodedFrame(jsonFrame(type, id, obj)); } catch { return 'error'; }
  }
  pushBlob(frame) { return this.blobUpload.send(frame); }
  sendFrame(type, id, payload) { return this.trySendFrame(type, id, payload) === 'sent'; }
  sendJson(type, id, obj) { return this.trySendJson(type, id, obj) === 'sent'; }
  createHttpResponseEntry(req = null, res = null, isSse = false) {
    return {
      req, res, isSse, relayPaused: false, bufferPaused: false, pendingFrames: [], pendingResponseBytes: 0,
      pendingHttpPayloadBytes: 0, headerTimer: null, responseIdleTimer: null, backpressureTimer: null,
      relayPauseTimer: null, terminalQueued: false, done: false,
    };
  }
  armUpstreamHeaderTimeout(id, entry) {
    if (entry.headerTimer) clearTimeout(entry.headerTimer);
    entry.headerTimer = setTimeout(() => {
      entry.headerTimer = null;
      if (entry.done || entry.res || this.cancelledHttp.has(id)) return;
      this.log(`upstream response header timeout: id=${id}`);
      try { entry.req?.destroy(new Error('upstream response headers timeout')); } catch { /* ignore */ }
    }, UPSTREAM_HEADER_TIMEOUT_MS);
  }
  clearUpstreamResponseIdleTimeout(entry) {
    if (entry.responseIdleTimer) clearTimeout(entry.responseIdleTimer);
    entry.responseIdleTimer = null;
  }
  clearHttpRelayPauseTimeout(entry) {
    if (entry.relayPauseTimer) clearTimeout(entry.relayPauseTimer);
    entry.relayPauseTimer = null;
  }
  armHttpRelayPauseTimeout(id, entry) {
    if (!entry || entry.done || entry.relayPauseTimer) return;
    entry.relayPauseTimer = setTimeout(() => {
      entry.relayPauseTimer = null;
      if (entry.done || !entry.relayPaused) return;
      this.log(`HTTP relay pause timeout: id=${id}`);
      if (!this.queueHttpTerminalError(id, entry, 'client response backpressure timeout')) {
        this.finishHttpRequest(id, entry, true);
      }
    }, HTTP_RESPONSE_RELAY_PAUSE_TIMEOUT_MS);
  }
  armUpstreamResponseIdleTimeout(id, entry) {
    this.clearUpstreamResponseIdleTimeout(entry);
    if (entry.done || entry.terminalQueued || entry.isSse || !entry.res || entry.relayPaused || entry.bufferPaused) return;
    entry.responseIdleTimer = setTimeout(() => {
      entry.responseIdleTimer = null;
      if (entry.done || entry.relayPaused || entry.bufferPaused) return;
      this.log(`upstream response idle timeout: id=${id}`);
      this.queueHttpTerminalError(id, entry, 'upstream response idle timeout');
    }, UPSTREAM_RESPONSE_IDLE_TIMEOUT_MS);
  }
  finishHttpRequest(id, entry, destroy = false) {
    if (!entry || entry.done) return;
    entry.done = true;
    if (entry.headerTimer) clearTimeout(entry.headerTimer);
    entry.headerTimer = null;
    this.clearUpstreamResponseIdleTimeout(entry);
    this.clearHttpRelayPauseTimeout(entry);
    if (entry.backpressureTimer) clearTimeout(entry.backpressureTimer);
    entry.backpressureTimer = null;
    this.pendingHttpResponseBytes = Math.max(0, this.pendingHttpResponseBytes - (entry.pendingHttpPayloadBytes || 0));
    entry.pendingHttpPayloadBytes = 0;
    entry.pendingFrames = [];
    entry.pendingResponseBytes = 0;
    entry.bufferPaused = false;
    entry.relayPaused = false;
    this.sseClients.delete(id);
    if (this.reqClients.get(id) === entry) this.reqClients.delete(id);
    if (destroy) {
      try { entry.req?.destroy(); } catch { /* ignore */ }
      try { entry.res?.destroy(); } catch { /* ignore */ }
    }
    if (![...this.reqClients.values()].some((item) => item.pendingFrames?.length)) this.clearHttpPumpTimer();
  }
  clearHttpPumpTimer() {
    if (this.httpPumpTimer) clearTimeout(this.httpPumpTimer);
    this.httpPumpTimer = null;
  }
  queueHttpTerminalError(id, entry, message) {
    if (!entry || entry.done) return false;
    const queuedError = entry.pendingFrames.find((item) => item.type === T.httpError);
    if (entry.terminalQueued && !queuedError) return false;
    entry.terminalQueued = true;
    if (entry.headerTimer) clearTimeout(entry.headerTimer);
    entry.headerTimer = null;
    this.clearUpstreamResponseIdleTimeout(entry);
    this.clearHttpRelayPauseTimeout(entry);
    if (entry.backpressureTimer) clearTimeout(entry.backpressureTimer);
    entry.backpressureTimer = null;
    entry.relayPaused = false;
    entry.bufferPaused = false;
    this.pendingHttpResponseBytes = Math.max(0, this.pendingHttpResponseBytes - (entry.pendingHttpPayloadBytes || 0));
    entry.pendingHttpPayloadBytes = 0;
    try { entry.req?.destroy(); } catch { /* ignore */ }
    try { entry.res?.destroy(); } catch { /* ignore */ }
    if (queuedError) {
      entry.pendingFrames = [queuedError];
      entry.pendingResponseBytes = queuedError.size;
    } else {
      const frame = jsonFrame(T.httpError, id, { message });
      entry.pendingFrames = [{ type: T.httpError, frame, payload: null, offset: 0, size: frame.length, terminal: true }];
      entry.pendingResponseBytes = frame.length;
    }
    entry.backpressureTimer = setTimeout(() => {
      if (!entry.done && entry.pendingFrames.length) {
        this.log(`HTTP terminal error delivery timeout: id=${id}`);
        this.finishHttpRequest(id, entry, true);
      }
    }, HTTP_RESPONSE_BACKPRESSURE_TIMEOUT_MS);
    this.scheduleHttpResponsePump();
    return true;
  }
  queueHttpResponseFrame(id, entry, type, payload, asJson = false) {
    if (!entry || entry.done || entry.terminalQueued) return false;
    const terminal = type === T.httpEnd || type === T.httpError;
    const isChunk = type === T.httpChunk;
    let frame = null;
    let body = null;
    try {
      if (isChunk) body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
      else frame = asJson ? jsonFrame(type, id, payload) : encodeFrame(type, id, payload);
    } catch {
      this.finishHttpRequest(id, entry, true);
      return false;
    }
    const size = isChunk ? body.length : frame.length;
    const blobNeedsWindow = this.blobUpload.active?.waiting
      && Number(this.ws?.bufferedAmount || 0) + size > TUNNEL_BUFFER_LOW_WATER_BYTES - 128 * 1024;
    const mustQueue = (isChunk && body.length > HTTP_RESPONSE_CHUNK_BYTES) || blobNeedsWindow;
    if (!entry.pendingFrames.length && !mustQueue && !entry.relayPaused) {
      const result = isChunk ? this.trySendFrame(type, id, body) : this.trySendEncodedFrame(frame);
      if (result === 'sent') {
        if (type === T.httpEnd || type === T.httpError) this.finishHttpRequest(id, entry);
        return true;
      }
      if (result === 'error') {
        return this.queueHttpTerminalError(id, entry, 'relay failed to accept upstream response');
      }
      if (result !== 'backpressure') {
        this.finishHttpRequest(id, entry, true);
        return false;
      }
    }
    const nextRequestBytes = entry.pendingResponseBytes + size;
    const nextTunnelPayloadBytes = this.pendingHttpResponseBytes + (isChunk ? size : 0);
    if (nextRequestBytes > MAX_HTTP_RESPONSE_PENDING_BYTES) {
      this.log(`HTTP response buffer limit exceeded: id=${id} bytes=${nextRequestBytes}`);
      return this.queueHttpTerminalError(id, entry, 'upstream response backpressure limit exceeded');
    }
    if (nextTunnelPayloadBytes > MAX_TUNNEL_HTTP_RESPONSE_PENDING_BYTES) {
      this.log(`Tunnel HTTP response buffer limit exceeded: id=${id} bytes=${nextTunnelPayloadBytes}`);
      return this.queueHttpTerminalError(id, entry, 'tunnel response backpressure limit exceeded');
    }
    entry.pendingFrames.push({ type, frame, payload: body, offset: 0, size, terminal });
    if (terminal) entry.terminalQueued = true;
    entry.pendingResponseBytes += size;
    if (isChunk) {
      entry.pendingHttpPayloadBytes += size;
      this.pendingHttpResponseBytes += size;
    }
    entry.bufferPaused = true;
    this.clearUpstreamResponseIdleTimeout(entry);
    entry.res?.pause();
    if (!entry.backpressureTimer) {
      entry.backpressureTimer = setTimeout(() => {
        if (entry.done || !entry.pendingFrames.length) return;
        this.log(`HTTP response backpressure timeout: id=${id}`);
        if (!this.queueHttpTerminalError(id, entry, 'upstream response backpressure timeout')) {
          this.finishHttpRequest(id, entry, true);
        }
      }, HTTP_RESPONSE_BACKPRESSURE_TIMEOUT_MS);
    }
    this.scheduleHttpResponsePump();
    return true;
  }
  scheduleHttpResponsePump() {
    if (this.httpPumpTimer) return;
    this.httpPumpTimer = setTimeout(() => {
      this.httpPumpTimer = null;
      this.pumpHttpResponses();
    }, HTTP_RESPONSE_PUMP_MS);
  }
  pumpHttpResponses() {
    if (!this.connected) return this.clearHttpPumpTimer();
    const all = [...this.reqClients.entries()];
    const count = all.length;
    if (!count) return this.clearHttpPumpTimer();
    const start = this.httpPumpCursor % count;
    if (!all.some(([, entry]) => !entry.done && !entry.relayPaused && entry.pendingFrames?.length)) {
      return this.clearHttpPumpTimer();
    }
    if (Number(this.ws.bufferedAmount || 0) > TUNNEL_BUFFER_LOW_WATER_BYTES) return this.scheduleHttpResponsePump();
    for (let step = 0; step < count; step += 1) {
      const index = (start + step) % count;
      const [id, entry] = all[index];
      if (entry.done || entry.relayPaused || !entry.pendingFrames?.length) continue;
      // blob等发送时留一小片窗口；HTTP仍逐流轮转，blob一片发出后即恢复原预算。
      const ceiling = this.blobUpload.active?.waiting ? TUNNEL_BUFFER_LOW_WATER_BYTES - 128 * 1024 : MAX_TUNNEL_BUFFERED_BYTES;
      if (Number(this.ws.bufferedAmount || 0) + HTTP_RESPONSE_CHUNK_BYTES + 16 > ceiling) break;
      const item = entry.pendingFrames[0];
      let result;
      if (item.type === T.httpChunk) {
        const end = Math.min(item.offset + HTTP_RESPONSE_CHUNK_BYTES, item.payload.length);
        const chunk = item.payload.subarray(item.offset, end);
        result = this.trySendFrame(item.type, id, chunk);
        if (result === 'sent') {
          item.offset = end;
          entry.pendingResponseBytes -= chunk.length;
          entry.pendingHttpPayloadBytes -= chunk.length;
          this.pendingHttpResponseBytes = Math.max(0, this.pendingHttpResponseBytes - chunk.length);
          if (item.offset >= item.payload.length) entry.pendingFrames.shift();
        }
      } else {
        result = this.trySendEncodedFrame(item.frame);
        if (result === 'sent') {
          entry.pendingResponseBytes -= item.size;
          entry.pendingFrames.shift();
        }
      }
      if (result === 'backpressure') break;
      if (result === 'error' && item.type !== T.httpError) {
        this.queueHttpTerminalError(id, entry, 'relay failed to accept upstream response');
        this.httpPumpCursor = (index + 1) % count;
        continue;
      }
      if (result !== 'sent') {
        this.finishHttpRequest(id, entry, true);
        continue;
      }
      this.httpPumpCursor = (index + 1) % count;
      if (item.terminal && !entry.pendingFrames.length) {
        this.finishHttpRequest(id, entry);
        continue;
      }
      if (!entry.pendingFrames.length) {
        entry.bufferPaused = false;
        if (entry.backpressureTimer) clearTimeout(entry.backpressureTimer);
        entry.backpressureTimer = null;
        if (!entry.relayPaused) {
          entry.res?.resume();
          this.armUpstreamResponseIdleTimeout(id, entry);
        }
      }
    }
    if ([...this.reqClients.values()].some((entry) => !entry.done && !entry.relayPaused && entry.pendingFrames?.length)) {
      this.scheduleHttpResponsePump();
    } else {
      this.clearHttpPumpTimer();
    }
  }
  rememberCancelled(set, id) {
    set.add(id);
    while (set.size > 4096) set.delete(set.values().next().value);
  }

  /**
   * 更新本地配对码值。
   *
   * **不发往中转**：`registrationPayload()` 里没有这个字段，中转也不读它，它只留作本进程
   * 内的值（面板显示）。
   */
  updatePairingCode(code) {
    this.pairingCode = code;
  }

  /**
   * 注册帧的载荷。连接建立时发一次，之后元信息变了再由 updateRegistration 重发。
   *
   * **不带配对码**：中转不读它，带上它等于把「谁能配这台机器」的一半凭证交给链路上的
   * 第三方。
   */
  registrationPayload() {
    return {
      instanceId: this.instanceId,
      name: this.name,
      // 中转用它判版本门槛（MIN_PLUGIN_VERSION）；老中转不读它，多一个字段没有影响。
      version: PLUGIN_VERSION,
      // 可选：与中转端 TUNNEL_REGISTER_SECRET 对应，防止他人抢注 instanceId。
      ...(this.registerSecret ? { secret: this.registerSecret } : {}),
      // 可选：限制模式的激活码，供控制台在注册帧这一轮复核（租期中途被吊销的那种）。
      // 没填就不带——把空串塞进去和缺席没有区别，中转取不到同样是空。
      ...(this.license ? { license: this.license } : {}),
      ...(this.lanUrls.length ? { lanUrls: this.lanUrls } : {}),
      ...(this.lanCandidates.length ? { lanCandidates: this.lanCandidates } : {}),
    };
  }

  /**
   * 握手时带的请求头。
   *
   * 激活码只走**头**不走查询串：查询串会进 nginx 的 access log，等于把码写进日志（中转侧
   * `ws.rs` 同一口径）。没填就整个不带：传一个空值过去只会让中转多判一次同样的拒绝。
   *
   * `x-dsh-device` 报的是**宿主实例**（instanceId），不是手机：限制模式下中转拿它把激活码
   * 绑到这台电脑。没绑过的码第一次注册会自动绑上；之后换了实例号（重装/清配置/换机）会被
   * 中转拒绝，得先在控制台把这串码的设备解绑，下一台才能绑。没填激活码时两个头都不带，
   * 开放模式的行为一个字节不变。
   */
  handshakeHeaders() {
    if (!this.license) return {};
    const headers = { 'x-dsh-license': this.license };
    if (this.instanceId) headers['x-dsh-device'] = this.instanceId;
    return headers;
  }

  /**
   * 在**现有连接上**重报一次注册信息（名字 / 局域网候选），不断连接。
   *
   * 中转那边同一个实例重复注册是幂等的（不会把自己顶掉），所以这条只是「更新名片」。
   * 拆隧道重建的代价是手机所有在途请求一起断——真机现场就是「切个网络，接下来几秒点
   * 什么都失败」。真正决定「连到哪台」的字段（实例、中转地址、注册密钥）不在这里更新，
   * 它们变了必须重建，由 worker 的 configure 判定。
   */
  updateRegistration(patch = {}) {
    if (typeof patch.pairingCode === 'string' && patch.pairingCode) this.pairingCode = patch.pairingCode;
    if (typeof patch.name === 'string') this.name = patch.name;
    if (Array.isArray(patch.lanUrls)) this.lanUrls = patch.lanUrls.slice();
    if (Array.isArray(patch.lanCandidates)) this.lanCandidates = patch.lanCandidates.slice();
    if (this.connected) this.sendJson(T.register, 0, this.registrationPayload());
  }

  /**
   * 请求中转清空本实例全部设备授权（清除所有授权）。
   * resolve 于收到 revokeAllAck，reject 于未连接 / 超时。
   * @param {number} [timeoutMs] 等待回执的毫秒数，默认 10s
   */
  requestRevokeAll(timeoutMs = 10_000) {
    if (!this.connected) return Promise.reject(new Error('tunnel not connected'));
    if (this._revokeAllAck) return Promise.reject(new Error('revoke-all already in flight'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._revokeAllAck = null;
        reject(new Error('revoke-all timeout'));
      }, timeoutMs);
      this._revokeAllAck = (result) => {
        clearTimeout(timer);
        this._revokeAllAck = null;
        resolve(result || {});
      };
      this.sendJson(T.revokeAll, 0, { at: Date.now() });
    });
  }

  /** 建立连接并注册；resolve 于收到 registered，reject 于连接/注册失败 */
  start() {
    // 每条新连接都从「对端存镜像」重新判定：能走到推送的那一步一定已经收到过回执，
    // 而回执缺这个字段的老中转本来就该按「存」处理。
    this.relayMirror = true;
    this.tunnelGuard = 'unknown';
    this.blobTtlSeconds = null;
    this.lastControlError = null;
    this.lastCloseReason = '';
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, arg) => {
        if (!settled) {
          settled = true;
          this.cancelRegistration = null;
          fn(arg);
        }
      };
      // 中转侧是 tokio-tungstenite 手写的 101，从不回 `sec-websocket-extensions`，
      // 所以 permessage-deflate 一次都没协商成功过；开着只会让人以为隧道压过。
      // 真省字节靠的是响应体的 gzip（见 lib/shared/http-util.js）。
      const wsAgent = outboundAgentFor(this.ipVersionPolicy, /^wss:/i.test(this.relayUrl));
      const handshake = this.handshakeHeaders();
      const wsOptions = {};
      if (wsAgent) wsOptions.agent = wsAgent;
      if (Object.keys(handshake).length) wsOptions.headers = handshake;
      const ws = new WebSocket(this.relayUrl, wsOptions);
      this.ws = ws;
      const timer = setTimeout(() => {
        done(reject, new Error('注册超时'));
        try { ws.terminate(); } catch { /* ignore */ }
      }, 8000);
      this.cancelRegistration = () => {
        clearTimeout(timer);
        const error = new Error('隧道注册已取消');
        error.code = 'relay_cancelled';
        done(reject, error);
      };

      const push = createFrameDecoder((frame) => {
        if (this.ws !== ws) return;
        if (frame.type === T.registered) {
          if (settled) return;
          // 回执里带 `mirror`：对端说不存镜像，就只推摘要（凭据 + 两个 revision），正文不推。
          // 老中转回的是空载荷，`parseJson` 给空对象，于是判定为「存」——与以前完全一样。
          const registered = parseJson(frame.payload);
          this.relayMirror = registered.mirror !== false;
          this.tunnelGuard = registered.tunnelAuth === 'secret'
            ? 'enforced'
            : (registered.tunnelAuth === 'none' ? 'open' : 'unknown');
          // blob 的 TTL 跟着回执走：老中转发的是空载荷/旧字段，`Number(undefined)` 是 NaN，
          // 这里落 null，调用方按自己的默认值处理。
          const blobTtl = Number(registered.blobUpload?.ttlSeconds);
          this.blobTtlSeconds = Number.isFinite(blobTtl) && blobTtl > 0 ? blobTtl : null;
          this.blobUpload.configure(registered.blobUpload);
          clearTimeout(timer);
          done(resolve);
          this.onRegistered();
          return;
        }
        this.handleFrame(frame);
      });

      ws.on('open', () => {
        if (this.ws !== ws) return;
        this.sendJson(T.register, 0, this.registrationPayload());
      });
      // 中转的限制模式在**握手阶段**就拒：它回一条 401 + 一小段 JSON（`{"ok":false,"error":"<原因>"}`）。
      // 裸 ws 客户端只看到一句 `Unexpected server response: 401`，分不出是「没填激活码」「码不对」
      // 还是中间网关要认证 —— 而那三种的下一步动作完全不同。原因就在这段正文里，读出来才算「回状态」。
      ws.on('unexpected-response', (_request, response) => {
        if (this.ws !== ws) return;
        const status = Number(response.statusCode) || 0;
        const chunks = [];
        let size = 0;
        response.on('data', (chunk) => {
          if (size >= 4096) return;
          chunks.push(chunk);
          size += chunk.length;
        });
        response.on('error', () => {});
        response.on('end', () => {
          if (this.ws !== ws) return;
          const reason = admissionReasonOf(Buffer.concat(chunks).toString('utf8'));
          const admission = admissionOf(reason);
          if (admission) this.lastControlError = { code: admission.code, message: admission.hint, reason };
          if (reason) this.log(`中转拒绝握手（HTTP ${status}）：${reason}`);
          clearTimeout(timer);
          const error = new Error(admission
            ? admission.hint
            : `隧道握手被中转拒绝（HTTP ${status}）${reason ? `：${reason}` : ''}`);
          error.httpStatus = status;
          if (admission) { error.code = admission.code; error.pluginMessage = reason; }
          done(reject, error);
          try { ws.terminate(); } catch { /* ignore */ }
        });
      });
      ws.on('message', (data, isBinary) => push(Buffer.isBuffer(data) ? data : Buffer.from(data)));
      ws.on('close', (code, reason) => {
        clearTimeout(timer);
        if (this.ws !== ws) { done(reject, new Error(`隧道关闭: ${code} ${reason}`)); return; }
        this.stopHeartbeat();
        this.blobUpload.close();
        this.log(`tunnel closed: ${code} ${reason}`);
        this.ws = null;
        this.clearHttpPumpTimer();
        for (const [, client] of this.wsClients) {
          try { client.terminate(); } catch { /* ignore */ }
        }
        this.wsClients.clear();
        for (const [id, entry] of this.reqClients) this.finishHttpRequest(id, entry, true);
        this.reqClients.clear();
        this.sseClients.clear();
        this.cancelledHttp.clear();
        this.cancelledWs.clear();
        const closeReason = this.lastCloseReason || String(reason || '');
        this.onClose(code, closeReason);
        // wsError(id=0) 已把中转拒绝的原话收进 lastControlError：close 的 reason 为空时把它补进
        // error 文本，否则状态里只剩裸 1006，准入判定拿不到「为什么被拒」。只有真收到带 code 的
        // 控制帧才补，普通 1006 / 网络断开不会被误判成注册密钥问题。
        const controlMessage = this.lastControlError && typeof this.lastControlError.code === 'string'
          ? String(this.lastControlError.message || '') : '';
        const closed = new Error(`隧道关闭: ${code} ${closeReason || controlMessage}`);
        // 中转在关掉之前说过原因（比如「插件太旧」）就把它挂到 error 上：调用方要按 code
        // 分流重连节奏，别把「被拒」当成「网络不好」按 5 秒退避一路撞下去。
        if (this.lastControlError && typeof this.lastControlError.code === 'string') {
          closed.code = this.lastControlError.code;
          closed.pluginMessage = this.lastControlError.message || '';
          closed.retryAfterMs = Number(this.lastControlError.retryAfterMs) || 0;
        }
        done(reject, closed);
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        done(reject, err);
      });

      this.startHeartbeat();
    });
  }

  stop() {
    this.blobUpload.close();
    this.cancelRegistration?.();
    this.stopHeartbeat();
    this.clearHttpPumpTimer();
    for (const [, client] of this.wsClients) {
      try { client.terminate(); } catch { /* ignore */ }
    }
    this.wsClients.clear();
    for (const [id, entry] of this.reqClients) this.finishHttpRequest(id, entry, true);
    this.reqClients.clear();
    this.sseClients.clear();
    this.cancelledHttp.clear();
    this.cancelledWs.clear();
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      try { ws.terminate(); } catch { /* ignore */ }
    }
  }

  // ── 心跳 ──────────────────────────────────────────────────────────
  startHeartbeat() {
    this.stopHeartbeat();
    this.lastPong = performance.now();
    this.hbTimer = setInterval(() => {
      if (!this.connected) return;
      if (performance.now() - this.lastPong > PONG_TIMEOUT_MS) {
        this.lastCloseReason = '心跳超时，未收到中转回应';
        this.log('心跳超时，断开隧道');
        try { this.ws.terminate(); } catch { /* ignore */ }
        return;
      }
      this.sendFrame(T.ping, 0, Buffer.alloc(0));
    }, HEARTBEAT_INTERVAL_MS);
    // 与 mux 的心跳定时器同一口径：不因这条定时器把宿主进程吊着不退出。
    if (this.hbTimer && typeof this.hbTimer.unref === 'function') this.hbTimer.unref();
  }
  stopHeartbeat() {
    if (this.hbTimer) {
      clearInterval(this.hbTimer);
      this.hbTimer = null;
    }
  }

  // ── 帧分发 ────────────────────────────────────────────────────────
  handleFrame(frame) {
    const { type, id, payload } = frame;
    if (type === T.blobPut && id !== 0) {
      this.blobUpload.onAck(id, parseJson(payload));
      return;
    }
    // id=0 的 wsError 是中转在断开之前给的一句话（现在还只用于「注册被拒」）：先记下来，
    // 等随后的 close 回调把它带进 start() 的 reject，调用方按 `code` 分流。
    if (type === T.wsError && id === 0) {
      const control = parseJson(payload);
      // 注册帧那一轮的准入拒绝（典型：连上之后码被吊销）只带一句 message、不带 code ——
      // 中转只给密钥 / 版本 / 实例号三种拒绝编号。按原文补上机器可读的 code，宿主才能把
      // 「码不对」和「网络断了」分开；中转自己给了 code 的（那三种）原样保留。
      const admission = admissionOf(admissionReasonOf(control && control.message));
      this.lastControlError = admission && typeof control.code !== 'string'
        ? { ...control, code: admission.code, message: admission.hint, reason: control.message }
        : control;
      return;
    }
    switch (type) {
      case T.httpRequest: {
        const msg = parseJson(payload);
        this.cancelledHttp.delete(id);
        const isSse = String(msg.headers?.accept || '').toLowerCase().includes('text/event-stream');
        const entry = this.createHttpResponseEntry(null, null, isSse);
        this.reqClients.set(id, entry);
        if (isSse && this.sseClients.size >= MAX_UPSTREAM_SSE_CONNECTIONS) {
          // 留一行日志：这条 429 的正文是空的，手机侧只会看到「连不上」，事后没法反推是被
          // 本地这道闸挡的，还是中转那边挡的（两边上限同名同数）。
          this.log(`上游长流已达上限 ${MAX_UPSTREAM_SSE_CONNECTIONS}，拒绝 ${msg.path}`);
          this.queueHttpResponseFrame(id, entry, T.httpHead, { status: 429, headers: { 'content-type': 'text/plain; charset=utf-8', 'retry-after': '2' } }, true);
          this.queueHttpResponseFrame(id, entry, T.httpEnd, Buffer.alloc(0));
          return;
        }
        if (isSse) this.sseClients.add(id);
        // 读取隔离：命中本地快照时也走有界发送队列，避免快照响应在缓冲高水位时丢帧。
        // 例外：带 ?fresh=1 的写后刷新必须回源（判定与实测见 lib/shared/fresh-request.js）。
        if (this.readSnapshot && !isFreshRequest(msg.path) && (msg.method === 'GET' || msg.method === undefined)) {
          const body = this.readSnapshot({ method: msg.method, path: msg.path, headers: msg.headers });
          if (body && body.ok) {
            // 这条捷径回的是列表 / 工作区 / 消息 / 统计这几条最重的读取，压缩的收益全在这儿。
            // 压缩是异步的（见 shared/http-util.js），所以这三帧要等到 gzip 回来再发：
            // 先发头、后补 body 的话，中间的 await 会让同一请求的帧顺序错开。
            const send = async () => {
              let encoded;
              try {
                encoded = await encodeJsonBody(JSON.stringify(body), msg.headers?.['accept-encoding']);
              } catch {
                return;
              }
              // 压缩这一路的时间里那条请求可能已经被取消（手机断开 / 中转取消）：
              // 再往 entry 里塞帧只是白占队列，而且 entry 早被清掉了。
              if (!this.reqClients.has(id) || entry.done || entry.terminalQueued) return;
              this.queueHttpResponseFrame(id, entry, T.httpHead, {
                status: 200,
                headers: {
                  'content-type': 'application/json; charset=utf-8',
                  'cache-control': 'no-store',
                  vary: 'accept-encoding',
                  ...(encoded.gzip ? { 'content-encoding': 'gzip' } : {}),
                },
              }, true);
              this.queueHttpResponseFrame(id, entry, T.httpChunk, encoded.body);
              this.queueHttpResponseFrame(id, entry, T.httpEnd, Buffer.alloc(0));
            };
            void send();
            return;
          }
        }
        let req;
        try {
          req = (this.webUpstream.enabled ? https.request : http.request)(
            {
              host: this.upstreamHost,
              port: this.upstream.port,
              method: msg.method,
              path: msg.path,
              headers: withViaHeader(msg.headers, 'relay', this.upstream.host),
              ...requestOptions(this.webUpstream, this.upstreamHost),
            },
            (res) => {
              entry.res = res;
              if (entry.headerTimer) clearTimeout(entry.headerTimer);
              entry.headerTimer = null;
              if (this.cancelledHttp.has(id)) return this.finishHttpRequest(id, entry, true);
              this.queueHttpResponseFrame(id, entry, T.httpHead, { status: res.statusCode, headers: res.headers }, true);
              if (entry.relayPaused || entry.bufferPaused) res.pause();
              else this.armUpstreamResponseIdleTimeout(id, entry);
              res.on('data', (chunk) => {
                if (!this.cancelledHttp.has(id)) {
                  this.armUpstreamResponseIdleTimeout(id, entry);
                  this.queueHttpResponseFrame(id, entry, T.httpChunk, chunk);
                }
              });
              res.on('end', () => {
                this.clearUpstreamResponseIdleTimeout(entry);
                const cancelled = this.cancelledHttp.has(id);
                if (!cancelled) this.queueHttpResponseFrame(id, entry, T.httpEnd, Buffer.alloc(0));
                else this.finishHttpRequest(id, entry);
                if (cancelled) this.cancelledHttp.delete(id);
              });
              res.on('error', (err) => {
                this.clearUpstreamResponseIdleTimeout(entry);
                const cancelled = this.cancelledHttp.has(id);
                if (!cancelled) this.queueHttpResponseFrame(id, entry, T.httpError, { message: err.message }, true);
                else this.finishHttpRequest(id, entry);
                if (cancelled) this.cancelledHttp.delete(id);
              });
            },
          );
        } catch (err) {
          // 头名/头值带空格或 CR/LF、path 带空格都会让 http.request 同步抛。
          // 与 forwardWs 同形：记可读原因、按 id 回一条错误帧，别让异常冒到帧解码器外面。
          const reason = String((err && err.message) || err);
          this.log(`畸形 httpRequest 帧：id=${id} ${reason}`);
          this.finishHttpRequest(id, entry);
          if (!this.cancelledHttp.has(id)) this.sendJson(T.httpError, id, { message: `畸形 httpRequest 帧：${reason}` });
          break;
        }
        entry.req = req;
        this.reqClients.set(id, entry);
        req.on('error', (err) => {
          if (entry.headerTimer) clearTimeout(entry.headerTimer);
          entry.headerTimer = null;
          const cancelled = this.cancelledHttp.has(id);
          if (!cancelled) this.queueHttpResponseFrame(id, entry, T.httpError, { message: err.message }, true);
          else this.finishHttpRequest(id, entry);
          if (cancelled && !entry.res) this.cancelledHttp.delete(id);
        });
        break;
      }
      case T.httpBody: {
        const entry = this.reqClients.get(id);
        if (!entry || this.cancelledHttp.has(id)) break;
        if (payload.length === 0) {
          try {
            entry.req.end();
            this.armUpstreamHeaderTimeout(id, entry);
          } catch { /* ignore */ }
        } else {
          try { entry.req.write(payload); } catch { /* ignore */ }
        }
        break;
      }
      case T.httpCancel: {
        const entry = this.reqClients.get(id);
        this.rememberCancelled(this.cancelledHttp, id);
        if (entry) this.finishHttpRequest(id, entry, true);
        else this.sseClients.delete(id);
        break;
      }
      case T.httpPause: {
        const entry = this.reqClients.get(id);
        if (entry) {
          if (!entry.relayPaused) {
            entry.relayPaused = true;
            this.armHttpRelayPauseTimeout(id, entry);
          }
          this.clearUpstreamResponseIdleTimeout(entry);
          entry.res?.pause();
        }
        break;
      }
      case T.httpResume: {
        const entry = this.reqClients.get(id);
        if (entry) {
          entry.relayPaused = false;
          this.clearHttpRelayPauseTimeout(entry);
          if (!entry.bufferPaused) {
            entry.res?.resume();
            this.armUpstreamResponseIdleTimeout(id, entry);
          }
          if (entry.pendingFrames?.length) this.scheduleHttpResponsePump();
        }
        break;
      }
      case T.wsUpgrade: {
        const msg = parseJson(payload);
        this.cancelledWs.delete(id);
        this.forwardWs(id, msg.path, msg.headers);
        break;
      }
      case T.wsText:
      case T.wsBinary: {
        const client = this.wsClients.get(id);
        if (!this.cancelledWs.has(id) && client && client.readyState === WebSocket.OPEN) {
          client.send(payload, { binary: type === T.wsBinary });
        }
        break;
      }
      case T.wsClose: {
        const client = this.wsClients.get(id);
        this.rememberCancelled(this.cancelledWs, id);
        this.wsClients.delete(id);
        if (client) {
          const { code, reason } = decodeClosePayload(payload);
          try { client.close(code, reason); } catch { /* ignore */ }
        }
        break;
      }
      case T.ping:
        this.sendFrame(T.pong, 0, Buffer.alloc(0));
        break;
      case T.pong:
        this.lastPong = performance.now();
        break;
      case T.revokeAllAck: {
        const msg = parseJson(payload);
        if (this._revokeAllAck) this._revokeAllAck(msg);
        break;
      }
      default:
        break;
    }
  }

  /** 把手机发来的 WS 升级请求桥接到本地上游 WS */
  forwardWs(id, path, headers) {
    const url = `${wsProtocolOf(this.webUpstream)}//${this.upstream.host}${path}`;
    let client;
    try {
      client = new WebSocket(url, {
        headers: withViaHeader(headers, 'relay', this.upstream.host),
        ...wsOptions(this.webUpstream, this.upstreamHost),
      });
    } catch (err) {
      if (!this.cancelledWs.has(id)) this.sendJson(T.wsError, id, { message: err.message });
      return;
    }
    this.wsClients.set(id, client);
    client.on('open', () => {
      if (this.cancelledWs.has(id)) return client.close();
      this.sendFrame(T.wsOpen, id, Buffer.alloc(0));
    });
    client.on('message', (data, isBinary) => {
      if (!this.cancelledWs.has(id)) this.sendFrame(isBinary ? T.wsBinary : T.wsText, id, data);
    });
    client.on('close', (code, reason) => {
      this.wsClients.delete(id);
      if (!this.cancelledWs.has(id)) this.sendFrame(T.wsClose, id, encodeClosePayload(code, reason));
    });
    client.on('error', (err) => {
      if (!this.cancelledWs.has(id)) this.sendJson(T.wsError, id, { message: err.message });
      this.wsClients.delete(id);
    });
  }
}

/**
 * 中转准入拒绝的原文 → 机器可读的 code + 人话。
 *
 * 原文出自中转 `console/mod.rs` 的 `check_admission`（握手与注册两处判的是同一件事）。
 * 那边只回一句英文短语、没有编号，编号是宿主这一侧补的：虚的「连不上」和「先填激活码」
 * 差着一次填码，得分开。文案改了就漏判，所以只认词干不认整句。
 */
const ADMISSION_REJECTIONS = [
  {
    pattern: /requires a license code/i,
    code: 'license_required',
    hint: '中转开了限制模式，这台宿主还没填激活码：到「网络配置 → 自建中转」点「激活码」填上中转面板给的那串码，保存后会自动重连。',
  },
  {
    pattern: /invalid license code/i,
    code: 'license_invalid',
    hint: '中转不认这串激活码（抄错或已失效都这么回）：到「网络配置 → 自建中转」点「激活码」核对重填。',
  },
  {
    pattern: /license revoked/i,
    code: 'license_revoked',
    hint: '这串激活码已被中转吊销：在中转面板上恢复它，或换一个有效码重填。',
  },
  {
    pattern: /bound to another device/i,
    code: 'license_device_bound',
    hint: '这串激活码已经绑在另一台电脑上：到中转面板「激活码 → 看设备」里解绑那台，再让这台重新连接。',
  },
  {
    pattern: /device not bound/i,
    code: 'license_device_unbound',
    // 新版中转遇到没绑过的码会自动绑，不会再回这句；能收到它说明对面还是旧版中转
    // （它拿 x-dsh-device 去 devices 表查，没绑过就拒）。旧版面板也没有绑定入口，
    // 所以这里唯一可执行的动作是升级中转。
    hint: '这台中转还是旧版，不会自动绑定激活码：先把中转升级到新版，升级后这台第一次连接就会自动绑上。',
  },
];

function admissionOf(reason) {
  const text = String(reason || '');
  return text ? ADMISSION_REJECTIONS.find((item) => item.pattern.test(text)) || null : null;
}

/**
 * 拒绝原文。注册帧的 wsError 里直接就是那句话；握手 401 的正文是 `{"ok":false,"error":"…"}`，
 * 从 `error` 取。网关回的 HTML 一类拿不出原因就退回空串，别拿页面源码去猜。
 */
function admissionReasonOf(payload) {
  const text = String(payload || '').trim();
  if (!text) return '';
  if (!text.startsWith('{')) return text;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed.error === 'string' ? parsed.error : '';
  } catch {
    return '';
  }
}

module.exports = { RelayTunnel, HEARTBEAT_INTERVAL_MS, PONG_TIMEOUT_MS, ADMISSION_REJECTIONS, admissionOf, admissionReasonOf };
