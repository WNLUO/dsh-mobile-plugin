// MQTT 保底线路的 WSS 运行器：连 broker、订阅请求 topic、把请求转发到本机移动 API、回响应。
// 代次保护 + 退避重连 + 逐个 broker 尝试都收在这里；WSS / HTTP / 定时器全部可注入，守卫不连真网。
'use strict';

const http = require('node:http');
const { nextRestartDelay } = require('../shared/restart-backoff.cjs');
const { brokersOf } = require('./provision.cjs');
const {
  reqTopicOf, respTopicOf, decodeRequest, responseEnvelope, toBuffer,
  connectPacket, subscribePacket, publishPacket, pingreqPacket, disconnectPacket,
  parsePackets, connackOk, subackOk, publishOf,
} = require('./protocol.cjs');

const DEFAULT_RETRY_DELAYS = [1000, 2000, 4000, 8000, 16000, 30000];
const CONNECT_TIMEOUT_MS = 8000;
const KEEPALIVE_SEC = 60;
/**
 * 单条消息的正文上限。公共 broker 单包一般 1MB 上下，正文还要 base64（涨三分之一），
 * 所以正文按 512KB 卡住；超了当场回一个小的 413，别把整包丢给 broker 断链、让手机干等超时。
 */
const MAX_BODY_BYTES = 512 * 1024;

/**
 * 默认的上游转发：裸 http 拨 127.0.0.1，不经过全局 fetch（那会在 NODE_USE_ENV_PROXY 下
 * 把回环地址送进代理）。头照原样透传、正文是解出来的字节；响应以 AsyncIterable 逐块交给
 * 调用方，SSE 才能按增量分片。
 */
function defaultUpstream({ port, method, path, headers, body }) {
  return new Promise((resolve, reject) => {
    let req;
    try {
      req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
        resolve({ status: res.statusCode || 502, headers: res.headers || {}, stream: res });
      });
    } catch (error) { reject(error); return; }
    req.on('error', reject);
    req.setTimeout(30_000, () => req.destroy(new Error('本机移动 API 响应超时')));
    req.end(Buffer.isBuffer(body) && body.length > 0 ? body : undefined);
  });
}

/**
 * @param {object} options
 * @param {string[]} [options.brokers] 有序 broker 列表，缺省用内置表
 * @param {() => string} [options.instanceIdOf] 实例 id（topic 从它派生）
 * @param {() => number} [options.portOf] 本机移动 API 端口
 * @param {Function} [options.WebSocketImpl] WSS 构造器，缺省 ws
 * @param {(opts:object)=>Promise<object>} [options.upstream] 本机 HTTP 转发假体
 * @param {(st:object)=>void} [options.onStatus] 就绪状态变化（接线层写回状态）
 * @param {(message:string,...rest:any[])=>void} [options.warn]
 * @param {Function} [options.setTimer] / [options.clearTimer] 定时器注入
 * @param {() => number} [options.now]
 * @param {() => number} [options.random]
 */
function createMqttRunner(options = {}) {
  const brokers = brokersOf(options.brokers);
  const instanceIdOf = typeof options.instanceIdOf === 'function' ? options.instanceIdOf : () => '';
  const portOf = typeof options.portOf === 'function' ? options.portOf : () => 0;
  const upstream = typeof options.upstream === 'function' ? options.upstream : defaultUpstream;
  const onStatus = typeof options.onStatus === 'function' ? options.onStatus : () => {};
  const warn = typeof options.warn === 'function' ? options.warn : () => {};
  const setTimer = typeof options.setTimer === 'function' ? options.setTimer : (fn, ms) => setTimeout(fn, ms);
  const clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer : (t) => clearTimeout(t);
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const random = typeof options.random === 'function' ? options.random : Math.random;
  const delays = Array.isArray(options.retryDelays) && options.retryDelays.length ? options.retryDelays : DEFAULT_RETRY_DELAYS;
  const connectTimeoutMs = Number(options.connectTimeoutMs) > 0 ? Number(options.connectTimeoutMs) : CONNECT_TIMEOUT_MS;
  const keepaliveSec = Number(options.keepaliveSec) > 0 ? Number(options.keepaliveSec) : KEEPALIVE_SEC;
  const wsCtor = (() => {
    if (typeof options.WebSocketImpl === 'function') return options.WebSocketImpl;
    try { return require('ws'); } catch { return globalThis.WebSocket; }
  })();

  let generation = 0;
  let desired = false;
  let phase = 'off'; // off | connecting | connected | error
  let session = null; // { ws, url, gen }
  let currentUrl = '';
  let connectedAt = 0;
  let error = '';
  let retries = 0;
  let requestCount = 0;
  // 转发耗时：从收到请求到上游回应写完（不含发布到 broker 的那一程）。
  // 真机上排查「延迟大」时，这一格能区分是 broker 慢还是本机移动 API 慢。
  let lastForwardMs = 0;
  let totalForwardMs = 0;
  let lastPath = '';
  let slowest = null; // { path, ms, at }

  let retryTimer = null;
  let pingTimer = null;

  function status() {
    return {
      phase,
      running: phase === 'connected',
      ready: phase === 'connected' && Boolean(session),
      brokerUrl: phase === 'connected' ? currentUrl : '',
      connectedAt: phase === 'connected' ? connectedAt : 0,
      error,
      retrying: retryTimer !== null,
      attempt: retries,
      requestCount,
      lastForwardMs: Math.round(lastForwardMs),
      avgForwardMs: requestCount > 0 ? Math.round(totalForwardMs / requestCount) : 0,
      totalForwardMs: Math.round(totalForwardMs),
      lastPath,
      slowest,
      brokers: brokers.slice(),
    };
  }

  const emitStatus = () => { try { onStatus(status()); } catch (error) { warn('MQTT 状态回写失败：%s', error && error.message ? error.message : error); } };

  function clientId() {
    const id = String(instanceIdOf() || '').replace(/[^a-zA-Z0-9]/g, '') || 'unknown';
    return `dsh-${id}-${Math.floor(random() * 0xffffffff).toString(16)}`;
  }

  function stopPing() { if (pingTimer !== null) { clearTimer(pingTimer); pingTimer = null; } }
  function startPing() {
    stopPing();
    pingTimer = setTimer(() => {
      pingTimer = null;
      const active = session;
      if (!active) return;
      try { active.ws.send(pingreqPacket()); } catch { /* 断线交给 close 处理 */ }
      startPing();
    }, Math.max(1000, keepaliveSec * 500));
  }

  /** 连接只认一台 broker：CONNACK 通过再 SUBSCRIBE，SUBACK 通过才算就绪。 */
  function openSession(url, gen) {
    return new Promise((resolve) => {
      let ws = null;
      let raw = Buffer.alloc(0);
      let stage = 'connect'; // connect | subscribe | ready | dead
      let timer = null;
      // 这条连接用哪个 instanceId 定死：reqTopic 订阅与 respTopic 回包必须同一个号。
      // 否则换号瞬间 instanceId 已变、手机还听旧号，回包发到新 topic 就永远没人收。
      const boundInstanceId = String(instanceIdOf() || '');
      const reqTopic = reqTopicOf(boundInstanceId);
      const boundRespTopic = respTopicOf(boundInstanceId);

      const finish = (ok) => {
        if (stage === 'dead' || stage === 'ready') return;
        stage = ok ? 'ready' : 'dead';
        if (timer !== null) { clearTimer(timer); timer = null; }
        if (!ok) {
          try { ws.close(); } catch { /* 还没开就关，忽略 */ }
          try { if (ws.terminate) ws.terminate(); } catch { /* 忽略 */ }
          resolve(false);
          return;
        }
        session = { ws, url, gen, respTopic: boundRespTopic };
        currentUrl = url;
        connectedAt = now();
        phase = 'connected';
        error = '';
        retries = 0;
        startPing();
        emitStatus();
        resolve(true);
      };

      const drop = (reason) => {
        if (gen !== generation || stage !== 'ready') return;
        stage = 'dead';
        stopPing();
        if (session && session.ws === ws) {
          session = null;
          currentUrl = '';
          phase = 'error';
          error = reason;
          emitStatus();
        }
        // 断线即作废这一代：在途请求的 SSE 循环靠它立刻退出，不再空读上游、不再攒没人收的包。
        generation += 1;
        scheduleRetry(generation);
      };

      // 第二个参数必须是 'mqtt' 子协议：EMQX 的 WSS 端点靠 Sec-WebSocket-Protocol: mqtt 判定这是
      // MQTT over WebSocket，少了它握手直接回 HTTP 400（ws 全局构造器与 ws 库都认这个位置）。
      // ws 库的额外选项走第三个参数；全局 WebSocket 不收第三参，传了也被忽略。
      try { ws = new wsCtor(url, 'mqtt', { perMessageDeflate: false }); }
      catch (err) { warn('连 MQTT broker %s 失败：%s', url, err && err.message ? err.message : err); resolve(false); return; }
      timer = setTimer(() => { finish(false); }, connectTimeoutMs);

      ws.onopen = () => {
        if (gen !== generation || stage !== 'connect') return;
        try { ws.send(connectPacket(clientId(), keepaliveSec)); } catch { finish(false); }
      };
      ws.onmessage = (event) => {
        if (gen !== generation || stage === 'dead') return;
        raw = Buffer.concat([raw, toBuffer(event && event.data)]);
        const parsed = parsePackets(raw);
        raw = parsed.rest;
        for (const packet of parsed.packets) {
          if (stage === 'connect' && packet.type === 2) {
            if (!connackOk(packet)) { finish(false); return; }
            stage = 'subscribe';
            try { ws.send(subscribePacket(1, [reqTopic])); } catch { finish(false); }
          } else if (stage === 'subscribe' && packet.type === 9) {
            if (!subackOk(packet)) { finish(false); return; }
            finish(true);
          } else if (stage === 'ready' && packet.type === 3) {
            const pub = publishOf(packet);
            if (pub && pub.topic === reqTopic) void handleRequest(pub.payload);
          }
          // PINGRESP (type 13) 不用处理：WS 自己会报断线。
        }
      };
      ws.onclose = () => { if (stage === 'ready') drop('broker 连接断开'); else finish(false); };
      ws.onerror = () => { /* 交给 close 或连接超时收口，不在 error 里重复结束 */ };
    });
  }

  function scheduleRetry(gen) {
    if (gen !== generation || retryTimer !== null || !desired) return;
    const { ms } = nextRestartDelay(retries, { delays, random });
    retries += 1;
    retryTimer = setTimer(() => {
      retryTimer = null;
      if (gen !== generation || !desired) return;
      void connectSequence(gen);
    }, ms);
  }

  /** 逐个 broker 试，第一个连上的就是当前线路；全断时清空并排下一轮退避。 */
  async function connectSequence(gen) {
    if (gen !== generation || phase === 'connected') return status();
    phase = 'connecting';
    emitStatus();
    for (const url of brokers) {
      if (gen !== generation) return status();
      const ok = await openSession(url, gen);
      if (gen !== generation) return status();
      if (ok) return status();
    }
    if (gen !== generation) return status();
    phase = 'error';
    currentUrl = '';
    error = '所有 MQTT broker 都连不上';
    emitStatus();
    scheduleRetry(gen);
    return status();
  }

  function publish(payload) {
    const active = session;
    if (!active || generation !== active.gen) return false;
    // 用这条连接建立时定死的 respTopic，不按当前 instanceId 现算——换号窗口里现算会把回包
    // 发到手机还没切过去的新 topic，那条在途请求必然超时。
    try { active.ws.send(publishPacket(active.respTopic, payload)); return true; }
    catch { return false; }
  }

  /** 超限一律回一个小的 413：正文是纯文本，手机能直接显示，broker 也不会被撑断。 */
  function tooLarge(id, what) {
    return responseEnvelope({
      id, status: 413,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      body: Buffer.from(`${what}超过 MQTT 线路单包上限`),
      seq: 0, final: true,
    });
  }

  /** 一个请求一条独立闭包：id 跟着走到底，SSE 按增量发多条、seq 递增，互不串。 */
  async function handleRequest(bytes) {
    const envelope = decodeRequest(bytes);
    if (!envelope) return;
    requestCount += 1;
    const startedAt = now();
    const gen = generation;
    if (envelope.body.length > MAX_BODY_BYTES) {
      publish(tooLarge(envelope.id, '请求体'));
      return;
    }
    try {
      const result = await upstream({
        port: portOf(), method: envelope.method, path: envelope.path,
        headers: envelope.headers, body: envelope.body,
      });
      if (gen !== generation) return;
      const headers = result.headers || {};
      const isSse = /text\/event-stream/i.test(String(headers['content-type'] || ''));
      if (isSse) {
        let seq = 0;
        for await (const chunk of result.stream || []) {
          if (gen !== generation) return;
          const buf = toBuffer(chunk);
          if (!buf.length) continue;
          if (buf.length > MAX_BODY_BYTES) { publish(tooLarge(envelope.id, '响应分片')); return; }
          // 发不出去说明连接已经断了：立刻收掉上游，别让这条流在宿主那边一直读下去。
          if (!publish(responseEnvelope({ id: envelope.id, status: result.status, headers, body: buf, seq, final: false }))) return;
          seq += 1;
        }
        if (gen !== generation) return;
        publish(responseEnvelope({ id: envelope.id, status: result.status, headers, body: Buffer.alloc(0), seq, final: true }));
        return;
      }
      const source = result.stream || (result.body ? [result.body] : []);
      let body = Buffer.alloc(0);
      for await (const chunk of source) {
        body = Buffer.concat([body, toBuffer(chunk)]);
        if (body.length > MAX_BODY_BYTES) { publish(tooLarge(envelope.id, '响应')); return; }
      }
      if (gen !== generation) return;
      lastForwardMs = now() - startedAt;
      totalForwardMs += lastForwardMs;
      lastPath = envelope.path;
      if (!slowest || lastForwardMs > slowest.ms) slowest = { path: envelope.path, ms: Math.round(lastForwardMs), at: Math.round(now()) };
      publish(responseEnvelope({ id: envelope.id, status: result.status, headers, body, seq: 0, final: true }));
    } catch (err) {
      if (gen !== generation) return;
      publish(responseEnvelope({
        id: envelope.id, status: 502,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
        body: Buffer.from(String(err && err.message ? err.message : err)),
        seq: 0, final: true,
      }));
    }
  }

  function start() {
    if (desired && (phase === 'connecting' || phase === 'connected')) return status();
    desired = true;
    const gen = ++generation;
    if (retryTimer !== null) { clearTimer(retryTimer); retryTimer = null; }
    stopPing();
    if (session) {
      try { session.ws.send(disconnectPacket()); } catch { /* 忽略 */ }
      try { session.ws.close(); } catch { /* 忽略 */ }
      session = null;
    }
    currentUrl = '';
    connectedAt = 0;
    error = '';
    retries = 0;
    void connectSequence(gen);
    return status();
  }

  function stop() {
    generation += 1;
    desired = false;
    if (retryTimer !== null) { clearTimer(retryTimer); retryTimer = null; }
    stopPing();
    if (session) {
      try { session.ws.send(disconnectPacket()); } catch { /* 忽略 */ }
      try { session.ws.close(); } catch { /* 忽略 */ }
      session = null;
    }
    currentUrl = '';
    connectedAt = 0;
    error = '';
    retries = 0;
    phase = 'off';
    emitStatus();
    return status();
  }

  /** 入口判据翻转 / 换号后叫一次：没连着就重来，连着不动，不打断在途请求。 */
  function reconcile() {
    if (phase === 'connected' || phase === 'connecting') return status();
    return start();
  }

  return { start, stop, status, reconcile, publish, _internals: { handleRequest } };
}

module.exports = { createMqttRunner, defaultUpstream, CONNECT_TIMEOUT_MS, KEEPALIVE_SEC, MAX_BODY_BYTES };
