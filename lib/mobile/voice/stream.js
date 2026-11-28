// 2026-11-28：语音流式入口（WebSocket 升级路由）——一条连接一个流会话，鉴权与 mux 同源。
'use strict';

/**
 * `/api/mobile/v1/voice/stream` 的 WebSocket 服务。
 *
 * 为什么不进 mux：mux 只承载 JSON 文本帧（见 `mobile/mux.js` 文件头），而语音每 100 ms 就是
 * 一包二进制 PCM；塞进文本通道要 base64（体积 +33%）、还会和对话请求抢同一条流。所以单开
 * 一条升级路由，鉴权照 mux 的做法在**握手之前**做完：
 *
 *  - 凭据、吊销、过期、权限位的判定全部复用 `mobile/auth.js` 与 `mobile/permissions.js`；
 *  - 拒绝时还在 HTTP 阶段，能干净地回 401/403 再关 socket，而不是给对端一条立断的 WS；
 *  - 连上之后所有权归这条连接：**一条连接最多一个在飞的流会话**，断开 / 取消统一释放，
 *    不挂模块级单例（否则两个人同时说话会互相串音频）。
 *
 * 帧契约见 `docs/voice-input-contract.md` §2。provider 不支持流式时网关内部降级，这里
 * 只是把 `ready.streaming=false` 如实告诉客户端、继续收 PCM、到 stop 才发 final。
 */

const { WebSocketServer } = require('ws');

const protocol = require('./protocol.js');
const { authOutcome } = require('../auth.js');
const { hasPermission, resolvePermission } = require('../permissions.js');
const { voiceGatewayFor } = require('./runtime.js');

const { CLIENT_FRAMES, SERVER_FRAMES, VOICE_ERRORS, voiceError } = protocol;

/** 单条连接同时只会有一个流会话；留两格是为了「cancel 之后立刻 start 新的」不被误伤。 */
const MAX_SESSIONS_PER_CONNECTION = 2;
/** 整台电脑同时最多几条语音流：够几个用户各说各的，又不至于把内存吃穿。 */
const MAX_CONCURRENT_SESSIONS = 16;
const HEARTBEAT_INTERVAL_MS = 15_000;
const PONG_TIMEOUT_MS = 45_000;
/** 单帧上限：100 ms 是 3200 字节，这里留足余量。 */
const WS_MAX_PAYLOAD = protocol.MAX_AUDIO_FRAME_BYTES + protocol.FRAME_SEQ_BYTES;
/** 会话超时余量：到 provider 上限之后再多给几秒，让「最后一句 final」有机会回来。 */
const TIMEOUT_GRACE_MS = 5_000;

function safeJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

/** 握手拒绝：还是 HTTP 阶段，能回一句状态码再关，不用等差一个 WS close 帧。 */
function reject(socket, status, reason) {
  const line = status === 401 ? '401 Unauthorized' : status === 403 ? '403 Forbidden' : '429 Too Many Requests';
  try { socket.write(`HTTP/1.1 ${line}\r\nconnection: close\r\ncontent-length: 0\r\nx-dsh-voice-reject: ${reason}\r\n\r\n`); } catch { /* 已断 */ }
  try { socket.destroy(); } catch { /* 已关 */ }
}

/**
 * 建流式服务。返回 `handleUpgrade(req, socket, head)`，由路由注册器挂到宿主 webServer。
 *
 * @param {{ log?: Function }} [options]
 */
function createVoiceStreamService(options = {}) {
  const log = typeof options.log === 'function' ? options.log : () => {};
  const wss = new WebSocketServer({ noServer: true, maxPayload: WS_MAX_PAYLOAD });
  let activeSessions = 0;
  let connections = 0;
  /** 当前活着的连接（含它属于哪台设备），设备吊销时按设备号断掉。 */
  const liveConnections = new Set();

  /** 逐路由权限：与 guarded 同一个判定口径（这里没有信封，但凭据与权限位一样查）。 */
  function authorize(req) {
    let outcome;
    try {
      outcome = authOutcome(req);
    } catch {
      return { ok: false, status: 401, reason: 'unauthorized' };
    }
    if (!outcome.ok) return { ok: false, status: 401, reason: outcome.reason || 'unauthorized' };
    if (outcome.record) req.__dshRecord = outcome.record;
    const need = resolvePermission('/api/mobile/v1/voice/stream', 'GET');
    if (need === 'unknown') return { ok: false, status: 403, reason: 'permission-unclassified' };
    if (need && !hasPermission(req.__dshRecord, need)) return { ok: false, status: 403, reason: 'permission-denied' };
    return { ok: true };
  }

  /**
   * 升级处理器：宿主按 `(req, socket, head)` 调，**拿不到插件 ctx**。
   *
   * 流式会话要问宿主（host 适配器的 `ctx.speechToText`）。第四参数是给未来「装配层把 ctx 递进来」
   * 留的口子；现在装配层传不进来，走 `runtime.js` 记下的这一代 ctx（App 开麦前必先调
   * `/voice/capabilities`，正常时序下一定有值）。一条连接从 start 到 final 问的是同一代宿主。
   */
  function handleUpgrade(req, socket, head, ctx) {
    const verdict = authorize(req);
    if (verdict.ok !== true) {
      reject(socket, verdict.status, verdict.reason);
      return;
    }
    if (connections >= MAX_CONCURRENT_SESSIONS * 2) {
      reject(socket, 429, 'too-many-connections');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => open(ws, req, ctx));
  }

  function open(ws, req, ctx) {
    connections += 1;
    /** 这条连接属于哪台设备：吊销凭据时要能就地断开（见 dropDevice）。 */
    const owner = {
      deviceId: String((req && req.__dshRecord && req.__dshRecord.deviceId) || ''),
      instanceId: String((req && req.__dshRecord && req.__dshRecord.instanceId) || ''),
      close: null,
    };
    liveConnections.add(owner);
    /** 本连接的流会话表：id → 会话句柄。断开时逐条 cancel（会话归连接所有）。 */
    const sessions = new Map();
    let closed = false;
    /** 二进制音频没有 id：一条连接同一时刻只认一条「当前流」，到 stop/cancel/final 才换。 */
    let currentId = null;
    let lastPong = Date.now();
    let heartbeat = null;

    const send = (frame) => {
      if (closed || ws.readyState !== 1 /* OPEN */) return;
      try { ws.send(JSON.stringify(frame)); } catch { /* 对端已断 */ }
    };
    const sendError = (id, error) => {
      const payload = protocol.errorPayload(error);
      send({ t: SERVER_FRAMES.ERROR, id: id ?? null, code: payload.code, message: payload.message });
    };

    const dropSession = (id, { quiet = false } = {}) => {
      const entry = sessions.get(id);
      if (!entry) return;
      sessions.delete(id);
      clearTimeout(entry.timer);
      activeSessions = Math.max(0, activeSessions - 1);
      if (!quiet) {
        try { entry.session.cancel(); } catch { /* ignore */ }
      }
      return entry;
    };

    /** 开一条流会话：provider 与限额由网关判，这里只做帧层的事情。 */
    const startSession = (frame) => {
      const id = frame && (typeof frame.id === 'string' || typeof frame.id === 'number') ? frame.id : null;
      if (id === null) { sendError(null, voiceError(VOICE_ERRORS.FAILED, 'start 帧缺 id')); return; }
      if (sessions.has(id)) { sendError(id, voiceError(VOICE_ERRORS.FAILED, '这个 id 的流已经开始了')); return; }
      if (sessions.size >= MAX_SESSIONS_PER_CONNECTION) { sendError(id, voiceError(VOICE_ERRORS.RATE_LIMITED, '这条连接上同时只能有一条语音流')); return; }
      if (activeSessions >= MAX_CONCURRENT_SESSIONS) { sendError(id, voiceError(VOICE_ERRORS.RATE_LIMITED, '这台电脑同时在识别的语音流太多了')); return; }
      // 格式必须与协议口径一致：客户端报了别的值就直接拒，省得后面算时长 / 降级时全都错。
      const format = frame.format && typeof frame.format === 'object' ? frame.format : {};
      const rate = Number(format.rate || protocol.SAMPLE_RATE);
      const bits = Number(format.bits || protocol.BITS_PER_SAMPLE);
      const channels = Number(format.channels || protocol.CHANNELS);
      if (rate !== protocol.SAMPLE_RATE || bits !== protocol.BITS_PER_SAMPLE || channels !== protocol.CHANNELS) {
        sendError(id, voiceError(VOICE_ERRORS.INVALID_AUDIO, `音频格式必须是 ${protocol.SAMPLE_RATE} Hz / ${protocol.BITS_PER_SAMPLE}-bit / 单声道`));
        return;
      }

      let gateway;
      try {
        gateway = voiceGatewayFor(ctx);
      } catch (error) {
        sendError(id, protocol.voiceError(VOICE_ERRORS.FAILED, error && error.message ? error.message : '语音服务没起来'));
        return;
      }

      let session;
      try {
        session = gateway.openStream({
          providerId: typeof frame.provider === 'string' ? frame.provider : undefined,
          lang: typeof frame.lang === 'string' ? frame.lang : 'auto',
          hints: frame.hints && typeof frame.hints === 'object' ? frame.hints : {},
          onReady: (info) => send({ t: SERVER_FRAMES.READY, id, provider: info.provider, streaming: info.streaming === true }),
          onPartial: (text) => send({ t: SERVER_FRAMES.PARTIAL, id, text }),
          onFinal: (result) => {
            const entry = sessions.get(id);
            if (closed || !entry || entry.session !== session) return;
            clearTimeout(entry.timer);
            sessions.delete(id);
            if (currentId === id) currentId = null;
            activeSessions = Math.max(0, activeSessions - 1);
            send({
              t: SERVER_FRAMES.FINAL,
              id,
              text: result.text,
              ...(result.lang ? { lang: result.lang } : {}),
              provider: result.provider,
              durationMs: result.durationMs,
              corrected: result.corrected === true,
            });
          },
          onError: (error) => {
            if (closed || sessions.get(id)?.session !== session) return;
            // 取消后的 voice-failed 是收尾信号，不对客户端报错。
            if (error && error.cancelled === true) return;
            sendError(id, error);
            if (currentId === id) currentId = null;
            dropSession(id, { quiet: true });
          },
        });
      } catch (error) {
        sendError(id, error);
        return;
      }

      const entry = { session, timer: null };
      sessions.set(id, entry);
      currentId = id;
      activeSessions += 1;
      // 兜底超时：网关按收到的 PCM 判时长，但如果客户端一直不发也不 stop，连接会永远挂着。
      entry.timer = setTimeout(() => {
        if (closed || sessions.get(id) !== entry) return;
        sendError(id, voiceError(VOICE_ERRORS.TOO_LONG, `音频超过上限（${session.limits.maxSeconds} 秒）`));
        dropSession(id);
      }, session.limits.maxSeconds * 1000 + TIMEOUT_GRACE_MS);
      entry.timer.unref?.();
    };

    const onFrame = (frame) => {
      switch (frame.t) {
        case CLIENT_FRAMES.START:
          startSession(frame);
          break;
        case CLIENT_FRAMES.STOP: {
          const id = frame.id;
          const entry = sessions.get(id);
          if (!entry) return;
          // finish 之后由网关的 onFinal / onError 收尾；这里不动表，避免 final 被当成孤儿会话。
          void entry.session.finish();
          break;
        }
        case CLIENT_FRAMES.CANCEL: {
          const entry = sessions.get(frame.id);
          if (!entry) return;
          clearTimeout(entry.timer);
          try { entry.session.cancel(); } catch { /* ignore */ }
          sessions.delete(frame.id);
          if (currentId === frame.id) currentId = null;
          activeSessions = Math.max(0, activeSessions - 1);
          break;
        }
        default:
          break; // 未知帧忽略（前向兼容）
      }
    };

    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      for (const [, entry] of sessions) {
        clearTimeout(entry.timer);
        activeSessions = Math.max(0, activeSessions - 1);
        try { entry.session.cancel(); } catch { /* ignore */ }
      }
      sessions.clear();
      connections = Math.max(0, connections - 1);
      liveConnections.delete(owner);
    };

    // 吊销凭据时就地断开这条连接：会话跟着 cleanup 一起取消。
    owner.close = (reason) => {
      cleanup();
      try { ws.close(1000, reason || 'device revoked'); } catch { try { ws.terminate(); } catch { /* 已关 */ } }
    };

    heartbeat = setInterval(() => {
      if (closed) return;
      if (ws.readyState !== 1 || Date.now() - lastPong >= PONG_TIMEOUT_MS) {
        cleanup();
        try { ws.terminate(); } catch { /* 已关 */ }
        return;
      }
      try { ws.ping(); } catch {
        cleanup();
        try { ws.terminate(); } catch { /* 已关 */ }
      }
    }, HEARTBEAT_INTERVAL_MS);
    heartbeat.unref?.();
    ws.on('pong', () => { lastPong = Date.now(); });

    ws.on('message', (data, isBinary) => {
      if (closed) return;
      if (isBinary) {
        // 二进制帧只放音频；当前没有进行中的会话就丢掉（可能是 cancel 之后在途的一包）。
        if (currentId === null) return;
        const entry = sessions.get(currentId);
        if (!entry) { currentId = null; return; }
        const parsed = protocol.parseAudioFrame(Buffer.isBuffer(data) ? data : Buffer.from(data));
        if (!parsed.ok) {
          sendError(null, protocol.voiceError(parsed.code, parsed.message));
          return;
        }
        entry.session.push(parsed.pcm, parsed.seq);
        return;
      }
      const frame = safeJson(Buffer.isBuffer(data) ? data.toString('utf8') : String(data));
      if (!frame || typeof frame !== 'object') { log('语音流：收到坏 JSON 帧'); return; }
      try { onFrame(frame); } catch (error) { sendError(frame.id ?? null, error); }
    });
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  }

  /** 断开某台设备的全部语音流；返回断掉的连接数。 */
  function dropDevice(deviceId, instanceId) {
    let dropped = 0;
    for (const owner of liveConnections) {
      if (deviceId && owner.deviceId !== deviceId) continue;
      if (instanceId && owner.instanceId && owner.instanceId !== instanceId) continue;
      if (!owner.close) continue;
      owner.close('device revoked');
      dropped += 1;
    }
    return dropped;
  }

  /** 断开全部语音流（换身份 / 全量清理）；返回断掉的连接数。 */
  function dropAll(instanceId) {
    return dropDevice('', instanceId);
  }

  return {
    handleUpgrade,
    dropDevice,
    dropAll,
    MAX_CONCURRENT_SESSIONS,
    MAX_SESSIONS_PER_CONNECTION,
    WS_MAX_PAYLOAD,
    /** 当前连接数（测试与诊断用）。 */
    connectionCount: () => connections,
    activeSessionCount: () => activeSessions,
  };
}

module.exports = { createVoiceStreamService, WS_MAX_PAYLOAD, MAX_CONCURRENT_SESSIONS };
