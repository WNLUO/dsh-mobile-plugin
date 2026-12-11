// MQTT 保底线路：手机→插件只送一条很小的「唤醒/游标通知」，不再把完整移动 API 请求转发到本机。
// 通知带会话标识与消息序号（或变更游标），正文由 App 按序号从主通道补拉；QoS1 会重复，按业务 ID 近端去重。
// 2026-12-12：保底降级——去掉本机 HTTP 转发，wss 强制、保活≤60s、连不上只退避重试，不占手机配置口。
'use strict';

const { nextRestartDelay } = require('../shared/restart-backoff.cjs');
const { brokersOf } = require('./provision.cjs');
const {
  reqTopicOf, toBuffer, encodeString, encodeRemainingLength, connectPacket,
  pingreqPacket, disconnectPacket, parsePackets, connackOk, subackOk, publishOf,
} = require('./protocol.cjs');

const DEFAULT_RETRY_DELAYS = [1000, 2000, 4000, 8000, 16000, 30000];
const CONNECT_TIMEOUT_MS = 8000;
/** 保活 60 秒、30 秒一跳：NAT 空闲约 5 分钟，远小于它就不会被掐。硬上限也是 60。 */
const KEEPALIVE_SEC = 60;
const MAX_KEEPALIVE_SEC = 60;
/** 通知只要会话号 + 序号/游标，几 KB 足够；超了当坏包丢，绝不让正文混进保底线路。 */
const MAX_NOTICE_BYTES = 4096;
/** QoS1 必然重复：只记近端一小段窗口，不靠 QoS2 承诺跨重启恰好一次。 */
const DEDUP_WINDOW_MS = 2 * 60 * 1000;
const MAX_RECENT_NOTICES = 512;
const WAKEUP_QOS = 1;

/** wss 强制：ws:// 明文 WebSocket 和 tls:// 裸 TCP 都不许进连接流程（mqtt.js 5.17 的凭据泄露面）。 */
function isWssUrl(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!/^wss:\/\//i.test(raw)) return false;
  try { return Boolean(new URL(raw).hostname); } catch { return false; }
}

/** SUBSCRIBE（QoS1）：包 id 2 字节 + 每条 topic 后面跟一个 0x01 的 requested QoS。 */
function subscribeQos1Packet(packetId, topics) {
  const variable = Buffer.alloc(2);
  variable.writeUInt16BE(Number(packetId) || 1, 0);
  const payload = Buffer.concat((topics || []).map((topic) => Buffer.concat([encodeString(topic), Buffer.from([WAKEUP_QOS])])));
  const body = Buffer.concat([variable, payload]);
  return Buffer.concat([Buffer.from([0x82]), encodeRemainingLength(body.length), body]);
}

/** PUBACK（QoS1）：固定头 0x40 0x02 + 包 id。重复包也要回，broker 才会停止重投。 */
function pubackPacket(packetId) {
  const body = Buffer.alloc(2);
  body.writeUInt16BE(Number(packetId) & 0xffff, 0);
  return Buffer.concat([Buffer.from([0x40, 0x02]), body]);
}

/** QoS1 的 PUBLISH 载荷前面多两个字节包 id；QoS2 不接（保底线路不做跨重启恰好一次）。 */
function incomingPublishOf(packet) {
  const pub = publishOf(packet);
  if (!pub) return null;
  const qos = (packet.flags >> 1) & 0x03;
  if (qos === 0) return { topic: pub.topic, payload: pub.payload, packetId: 0 };
  if (qos === 1) {
    if (pub.payload.length < 2) return null;
    return { topic: pub.topic, payload: pub.payload.subarray(2), packetId: pub.payload.readUInt16BE(0) };
  }
  return null;
}

/**
 * 唤醒/游标通知：v=2，会话标识 + 消息序号（seq）或变更游标（cursor），不带正文。
 * 老客户端的完整请求（method/path/headers/body）在这里就被拒掉，绝不会流到本机。
 */
function decodeWakeup(bytes) {
  const raw = toBuffer(bytes);
  if (!raw.length || raw.length > MAX_NOTICE_BYTES) return null;
  let obj;
  try { obj = JSON.parse(raw.toString('utf8')); } catch { return null; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || obj.v !== 2) return null;
  const sessionId = typeof obj.sessionId === 'string' ? obj.sessionId.trim() : '';
  if (!sessionId) return null;
  if (obj.method !== undefined || obj.path !== undefined || obj.headers !== undefined || obj.body !== undefined) return null;
  const hasSeq = Number.isSafeInteger(obj.seq) && obj.seq >= 0;
  const hasCursor = typeof obj.cursor === 'string' && obj.cursor.length > 0 && obj.cursor.length <= 256;
  if (!hasSeq && !hasCursor) return null;
  return { sessionId, seq: hasSeq ? obj.seq : null, cursor: hasCursor ? obj.cursor : '' };
}

/** 业务 ID：同一会话同一序号/游标就是同一条，QoS1 重投直接认出来。 */
function wakeupKeyOf(notice) {
  return notice.seq !== null
    ? `${notice.sessionId}|seq:${notice.seq}`
    : `${notice.sessionId}|cursor:${notice.cursor}`;
}

/**
 * @param {object} options
 * @param {string[]} [options.brokers] 有序 wss broker 列表，非 wss 一律丢弃
 * @param {() => string} [options.instanceIdOf] 实例 id（topic 从它派生）
 * @param {(notice:object)=>void} [options.onWakeup] 去重后的一条新通知；正文补拉由接线层负责
 * @param {(st:object)=>void} [options.onStatus] 就绪状态变化（接线层写回状态）
 * @param {(message:string,...rest:any[])=>void} [options.warn]
 * @param {Function} [options.WebSocketImpl] WSS 构造器，缺省 ws
 * @param {Function} [options.setTimer] / [options.clearTimer] 定时器注入
 * @param {() => number} [options.now]
 * @param {() => number} [options.random]
 */
function createMqttRunner(options = {}) {
  const brokers = brokersOf(options.brokers).filter(isWssUrl);
  const instanceIdOf = typeof options.instanceIdOf === 'function' ? options.instanceIdOf : () => '';
  const onWakeup = typeof options.onWakeup === 'function' ? options.onWakeup : () => {};
  const onStatus = typeof options.onStatus === 'function' ? options.onStatus : () => {};
  const warn = typeof options.warn === 'function' ? options.warn : () => {};
  const setTimer = typeof options.setTimer === 'function' ? options.setTimer : (fn, ms) => setTimeout(fn, ms);
  const clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer : (t) => clearTimeout(t);
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const random = typeof options.random === 'function' ? options.random : Math.random;
  const delays = Array.isArray(options.retryDelays) && options.retryDelays.length ? options.retryDelays : DEFAULT_RETRY_DELAYS;
  const connectTimeoutMs = Number(options.connectTimeoutMs) > 0 ? Number(options.connectTimeoutMs) : CONNECT_TIMEOUT_MS;
  const keepaliveSec = Math.min(MAX_KEEPALIVE_SEC, Number(options.keepaliveSec) > 0 ? Number(options.keepaliveSec) : KEEPALIVE_SEC);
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
  let notificationCount = 0;
  let duplicateCount = 0;
  let lastWakeupAt = 0;
  let lastSessionId = '';
  let lastSeq = null;
  let lastCursor = '';
  /** 近端去重：业务 ID → 收到时刻；只留一个时间窗和上限，重启后重新计数。 */
  let recentNotices = new Map();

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
      notificationCount,
      duplicateCount,
      lastWakeupAt,
      lastSessionId,
      lastSeq,
      lastCursor,
      keepaliveSec,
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

  /** 去重后交给接线层；重复包只记数，不再回调，避免 App 被 QoS1 重投反复唤醒。 */
  function acceptNotice(notice) {
    const key = wakeupKeyOf(notice);
    const at = now();
    for (const [k, seenAt] of recentNotices) {
      if (at - seenAt > DEDUP_WINDOW_MS) recentNotices.delete(k);
    }
    if (recentNotices.has(key)) {
      duplicateCount += 1;
      return false;
    }
    recentNotices.set(key, at);
    if (recentNotices.size > MAX_RECENT_NOTICES) {
      const oldest = recentNotices.keys().next().value;
      if (oldest !== undefined) recentNotices.delete(oldest);
    }
    notificationCount += 1;
    lastWakeupAt = at;
    lastSessionId = notice.sessionId;
    lastSeq = notice.seq;
    lastCursor = notice.cursor;
    emitStatus();
    try { onWakeup({ ...notice, at }); }
    catch (error) { warn('MQTT 唤醒回调失败：%s', error && error.message ? error.message : error); }
    return true;
  }

  /** @returns {boolean} 是不是一条新通知（重复/坏包为 false） */
  function handleNotification(bytes) {
    const notice = decodeWakeup(bytes);
    if (!notice) return false;
    return acceptNotice(notice);
  }

  /** 连接只认一台 wss broker：CONNACK 通过再 SUBSCRIBE，SUBACK 通过才算就绪。 */
  function openSession(url, gen) {
    return new Promise((resolve) => {
      if (!isWssUrl(url)) { resolve(false); return; }
      let ws = null;
      let raw = Buffer.alloc(0);
      let stage = 'connect'; // connect | subscribe | ready | dead
      let timer = null;
      // 这条连接用哪个 instanceId 定死：订阅 topic 与重连后的 generation 必须同一号。
      const boundInstanceId = String(instanceIdOf() || '');
      const reqTopic = reqTopicOf(boundInstanceId);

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
        session = { ws, url, gen };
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
        generation += 1;
        scheduleRetry(generation);
      };

      // 第二个参数必须是 'mqtt' 子协议：EMQX 的 WSS 端点靠它判定 MQTT over WebSocket。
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
            try { ws.send(subscribeQos1Packet(1, [reqTopic])); } catch { finish(false); }
          } else if (stage === 'subscribe' && packet.type === 9) {
            if (!subackOk(packet)) { finish(false); return; }
            finish(true);
          } else if (stage === 'ready' && packet.type === 3) {
            const pub = incomingPublishOf(packet);
            if (pub && pub.topic === reqTopic) {
              if (pub.packetId) { try { ws.send(pubackPacket(pub.packetId)); } catch { /* 断线交给 close */ } }
              void handleNotification(pub.payload);
            }
          }
          // PUBACK / PINGRESP 不用处理：这里只订阅、不发布，WS 自己会报断线。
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

  /** 入口判据翻转 / 换号后叫一次：没连着就重来，连着不动。 */
  function reconcile() {
    if (phase === 'connected' || phase === 'connecting') return status();
    return start();
  }

  return { start, stop, status, reconcile, _internals: { handleNotification, decodeWakeup, wakeupKeyOf } };
}

module.exports = {
  createMqttRunner, isWssUrl, decodeWakeup, wakeupKeyOf,
  subscribeQos1Packet, pubackPacket, incomingPublishOf,
  CONNECT_TIMEOUT_MS, KEEPALIVE_SEC, MAX_KEEPALIVE_SEC, MAX_NOTICE_BYTES,
};
