// 火山引擎豆包大模型流式 ASR 适配器：双向 WebSocket + 二进制帧，热词走 corpus.context 直传。
// 只做流式（batch:false）；整段入口由网关用支持批量识别的 provider，不在这里硬凑。
'use strict';

const crypto = require('node:crypto');
const WebSocket = require('ws');

const DEFAULT_ENDPOINT = 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel';
const DEFAULT_RESOURCE_ID = 'volc.bigasr.sauc.duration';
const CONNECT_TIMEOUT_MS = 10_000;
const IDLE_TIMEOUT_MS = 15_000;
const FINISH_TIMEOUT_MS = 10_000;

// 帧头：协议版本 1、头长 1 字（4 字节）、消息类型、flags、序列化 JSON / 音频原样。
const MSG_FULL_CLIENT = 0x1;
const MSG_AUDIO_ONLY = 0x2;
const MSG_FULL_SERVER = 0x9;
const MSG_ERROR = 0xf;
const FLAG_LAST = 0x2;

const LANG_MAP = { zh: 'zh-CN', en: 'en-US', ja: 'ja-JP', ko: 'ko-KR', yue: 'yue-CN' };

const configFields = [
  { key: 'apiKey', label: 'API Key', secret: true, required: true },
  { key: 'resourceId', label: '资源 ID', secret: false, required: false, placeholder: DEFAULT_RESOURCE_ID },
  { key: 'endpoint', label: '服务地址（可选）', secret: false, required: false, placeholder: DEFAULT_ENDPOINT },
];

function voiceError(code, message, extra) {
  const err = new Error(message);
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

function buildFrame(messageType, flags, serialization, payload) {
  const header = Buffer.from([0x11, (messageType << 4) | flags, (serialization << 4) | 0x00, 0x00]);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(payload.length, 0);
  return Buffer.concat([header, size, payload]);
}

// 服务端错误帧：4 字节错误码 + 4 字节消息长度 + 消息正文。
function parseErrorFrame(buf, headerSize) {
  if (buf.length < headerSize + 8) return { type: 'error', code: -1, message: '' };
  const code = buf.readUInt32BE(headerSize);
  const len = buf.readUInt32BE(headerSize + 4);
  const start = headerSize + 8;
  return { type: 'error', code, message: buf.subarray(start, start + len).toString('utf8') };
}

function parseServerFrame(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  const headerSize = (buf[0] & 0x0f) * 4;
  const messageType = (buf[1] >> 4) & 0x0f;
  const flags = buf[1] & 0x0f;
  if (buf.length < headerSize + 4) return null;
  if (messageType === MSG_ERROR) return parseErrorFrame(buf, headerSize);
  // 服务端的帧比客户端多一个 4 字节 sequence：`[header][sequence][size][payload]`。
  // 少跳这 4 字节就会把 sequence 当成 payload 长度，读到半截 JSON 或整段解不出来 —— 表现是
  // 会话连上、音频也发完了，但终稿永远是空字符串（真实账号联调时就是这么卡住的）。
  if (buf.length < headerSize + 8) return null;
  const sequence = buf.readUInt32BE(headerSize);
  const size = buf.readUInt32BE(headerSize + 4);
  const payload = buf.subarray(headerSize + 8, headerSize + 8 + size);
  return { type: messageType === MSG_FULL_SERVER ? 'result' : 'unknown', flags, sequence, payload };
}

// 火山错误码：45000001 参数、45000002 静音/空音频、45000081 并发/限流、45000151 鉴权。
function mapErrorCode(code, message) {
  const raw = String(message || '');
  if (code === 45000081 || code === 45000101) return 'voice-rate-limited';
  if (code === 45000002) return 'voice-invalid-audio';
  if (code === 45000151 || code === 45000005) return 'voice-provider-unavailable';
  if (code === 45000003) return 'voice-timeout';
  if (/quota|余额|配额|限流|超过|并发/i.test(raw)) return 'voice-quota';
  if (/timeout|超时/i.test(raw)) return 'voice-timeout';
  return 'voice-failed';
}

function configReady(config) {
  return Boolean(config && typeof config.apiKey === 'string' && config.apiKey.trim());
}

function pickLang(lang) {
  const key = String(lang || '').toLowerCase();
  return LANG_MAP[key] || '';
}

// 热词/上下文共用 corpus.context：火山要的是 JSON 字符串，内容取 context 优先、否则逗号拼热词。
function buildCorpus(hints) {
  const h = hints && typeof hints === 'object' ? hints : {};
  const hotwords = Array.isArray(h.hotwords) ? h.hotwords.filter((w) => typeof w === 'string' && w.trim()) : [];
  const context = typeof h.context === 'string' ? h.context.trim() : '';
  const body = [context, hotwords.join(',')].filter(Boolean).join(',').slice(0, 5000);
  return body ? JSON.stringify({ context: body }) : '';
}

module.exports = {
  id: 'volc',
  name: '火山引擎豆包',
  kind: 'cn',
  batch: false,
  streaming: true,
  languages: ['zh', 'en', 'ja', 'ko', 'auto'],
  hotwords: true,
  maxSeconds: 300,
  maxBytes: 8 * 1024 * 1024,
  configFields,

  ready(config) {
    return configReady(config);
  },

  async transcribe({ config } = {}) {
    if (!configReady(config)) throw voiceError('voice-provider-unavailable', '火山引擎未配置 API Key');
    throw voiceError('voice-provider-unavailable', '火山引擎豆包只提供流式识别，请走流式入口');
  },

  stream({ config, hints, signal, onPartial, onFinal, onError } = {}) {
    const cfg = config && typeof config === 'object' ? config : {};
    const h = hints && typeof hints === 'object' ? hints : {};
    const emitPartial = typeof onPartial === 'function' ? onPartial : () => {};
    const emitFinal = typeof onFinal === 'function' ? onFinal : () => {};
    const emitError = typeof onError === 'function' ? onError : () => {};

    const noop = { push() {}, finish() {}, cancel() {} };

    if (!configReady(cfg)) {
      queueMicrotask(() => emitError(voiceError('voice-provider-unavailable', '火山引擎未配置 API Key')));
      return noop;
    }
    if (signal && signal.aborted) {
      queueMicrotask(() => emitError(voiceError('voice-failed', '已取消', { cancelled: true })));
      return noop;
    }

    const apiKey = cfg.apiKey.trim();
    const endpoint = String(cfg.endpoint || '').trim() || DEFAULT_ENDPOINT;
    const resourceId = String(cfg.resourceId || '').trim() || DEFAULT_RESOURCE_ID;
    const lang = pickLang(h.lang);
    const corpus = buildCorpus(h);

    const requestJson = {
      user: { uid: 'dsh-mobile' },
      audio: { format: 'pcm', codec: 'raw', rate: 16000, bits: 16, channel: 1 },
      request: {
        model_name: 'bigmodel',
        enable_punc: true,
        enable_itn: true,
        show_utterances: true,
        end_window_size: 800,
      },
    };
    if (lang) requestJson.audio.language = lang;
    if (corpus) requestJson.request.corpus = { context: corpus };

    let socket = null;
    let opened = false;
    let settled = false;
    let finishRequested = false;
    let lastText = '';
    let resultLang = '';
    const pendingAudio = [];
    let idleTimer = null;
    let finishTimer = null;

    const connectTimer = setTimeout(() => {
      fail(voiceError('voice-timeout', '连接火山引擎超时'));
    }, CONNECT_TIMEOUT_MS);

    function clearTimers() {
      clearTimeout(connectTimer);
      clearTimeout(idleTimer);
      clearTimeout(finishTimer);
      idleTimer = null;
      finishTimer = null;
    }

    function closeSocket() {
      if (!socket) return;
      try { socket.removeAllListeners(); } catch {}
      try { socket.close(); } catch {}
      try { socket.terminate(); } catch {}
      socket = null;
    }

    function detachAbort() {
      if (signal) signal.removeEventListener('abort', onAbort);
    }

    function fail(err) {
      if (settled) return;
      settled = true;
      clearTimers();
      detachAbort();
      closeSocket();
      emitError(err);
    }

    function succeed() {
      if (settled) return;
      settled = true;
      clearTimers();
      detachAbort();
      closeSocket();
      const langOut = resultLang || (typeof h.lang === 'string' && h.lang !== 'auto' ? h.lang : undefined);
      emitFinal(lastText, langOut ? { lang: langOut } : undefined);
    }

    function armIdle() {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => fail(voiceError('voice-timeout', '火山引擎长时间没有返回结果')), IDLE_TIMEOUT_MS);
    }

    function sendFrame(frame) {
      if (!socket || socket.readyState !== WebSocket.OPEN) return;
      socket.send(frame);
    }

    function onAbort() {
      if (settled) return;
      settled = true;
      clearTimers();
      closeSocket();
      emitError(voiceError('voice-failed', '已取消', { cancelled: true }));
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    function handleServerFrame(buf) {
      const frame = parseServerFrame(buf);
      if (!frame) return;
      if (frame.type === 'error') {
        fail(voiceError(mapErrorCode(frame.code, frame.message), `火山引擎返回错误 ${frame.code}`));
        return;
      }
      if (frame.type !== 'result') return;
      let data = null;
      try { data = JSON.parse(frame.payload.toString('utf8')); } catch { return; }
      const result = data && data.result ? data.result : {};
      if (typeof result.text === 'string') lastText = result.text;
      if (typeof result.language === 'string' && result.language) resultLang = result.language;
      const isFinal = (frame.flags & FLAG_LAST) === FLAG_LAST || data.sequence === -1 || data.is_final === true;
      if (isFinal) {
        succeed();
        return;
      }
      if (lastText) {
        try { emitPartial(lastText); } catch {}
      }
      armIdle();
    }

    try {
      socket = new WebSocket(endpoint, {
        handshakeTimeout: CONNECT_TIMEOUT_MS,
        headers: {
          'X-Api-Key': apiKey,
          'X-Api-Resource-Id': resourceId,
          'X-Api-Request-Id': crypto.randomUUID(),
          'X-Api-Sequence': '-1',
        },
      });
    } catch {
      clearTimers();
      detachAbort();
      queueMicrotask(() => fail(voiceError('voice-provider-unavailable', '火山引擎地址不可用')));
      return noop;
    }

    socket.on('open', () => {
      opened = true;
      clearTimeout(connectTimer);
      const payload = Buffer.from(JSON.stringify(requestJson), 'utf8');
      sendFrame(buildFrame(MSG_FULL_CLIENT, 0x0, 0x1, payload));
      for (const pcm of pendingAudio) sendFrame(buildFrame(MSG_AUDIO_ONLY, 0x0, 0x0, pcm));
      pendingAudio.length = 0;
      if (finishRequested) {
        sendFrame(buildFrame(MSG_AUDIO_ONLY, FLAG_LAST, 0x0, Buffer.alloc(0)));
      }
      armIdle();
    });

    socket.on('message', (data) => {
      if (settled) return;
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      armIdle();
      handleServerFrame(buf);
    });

    socket.on('error', () => {
      fail(voiceError('voice-provider-unavailable', '火山引擎连接失败：检查 API Key 是否有效、资源 ID 是否与开通的产品一致（1.0 是 volc.bigasr.sauc.duration，2.0 是 volc.seedasr.sauc.duration）'));
    });

    socket.on('close', () => {
      if (settled) return;
      if (finishRequested) succeed();
      else fail(voiceError('voice-provider-unavailable', '火山引擎连接被关闭：检查 API Key 与资源 ID 是否匹配开通的产品'));
    });

    return {
      push(pcmBuf, _seq) {
        if (settled || !pcmBuf || !pcmBuf.length) return;
        const pcm = Buffer.isBuffer(pcmBuf) ? pcmBuf : Buffer.from(pcmBuf);
        if (!opened) {
          pendingAudio.push(pcm);
          return;
        }
        sendFrame(buildFrame(MSG_AUDIO_ONLY, 0x0, 0x0, pcm));
      },
      finish() {
        if (settled || finishRequested) return;
        finishRequested = true;
        if (!opened) return;
        sendFrame(buildFrame(MSG_AUDIO_ONLY, FLAG_LAST, 0x0, Buffer.alloc(0)));
        clearTimeout(idleTimer);
        finishTimer = setTimeout(() => succeed(), FINISH_TIMEOUT_MS);
      },
      cancel() {
        if (settled) return;
        settled = true;
        clearTimers();
        detachAbort();
        closeSocket();
      },
    };
  },
};
