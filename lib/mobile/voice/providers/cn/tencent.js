// 腾讯云实时语音识别适配器：整段走一句话识别（TC3-HMAC-SHA256），流式走 asr v2 WebSocket（签名参与 HMAC）。
// 热词表要事先在控制台建好并拿 hotword_id，适配器不替用户建表，因此 hotwords 标 false。
'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const WebSocket = require('ws');

const DEFAULT_ENDPOINT = 'https://asr.tencentcloudapi.com';
const DEFAULT_STREAM_ENDPOINT = 'wss://asr.cloud.tencent.com/asr/v2';
const API_VERSION = '2019-06-14';
const API_SERVICE = 'asr';
const CONNECT_TIMEOUT_MS = 10_000;
const IDLE_TIMEOUT_MS = 15_000;
const FINISH_TIMEOUT_MS = 10_000;
const BATCH_TIMEOUT_MS = 30_000;
const MAX_SECONDS = 60;
const MAX_BYTES = 3 * 1024 * 1024;

const ENGINE_MAP = { zh: '16k_zh', en: '16k_en', yue: '16k_yue', auto: '16k_zh' };

const configFields = [
  { key: 'secretId', label: 'SecretId', secret: false, required: true },
  { key: 'secretKey', label: 'SecretKey', secret: true, required: true },
  { key: 'appId', label: 'AppID（实时识别用）', secret: false, required: false },
  { key: 'region', label: '地域', secret: false, required: false, placeholder: 'ap-shanghai' },
  { key: 'engineModelType', label: '识别引擎（可选）', secret: false, required: false, placeholder: '16k_zh' },
  { key: 'endpoint', label: '一句话识别地址（可选）', secret: false, required: false, placeholder: DEFAULT_ENDPOINT },
  { key: 'streamEndpoint', label: '实时识别地址（可选）', secret: false, required: false, placeholder: DEFAULT_STREAM_ENDPOINT },
];

function voiceError(code, message, extra) {
  const err = new Error(message);
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

// TC3-HMAC-SHA256：canonicalRequest → stringToSign → 派生签名密钥逐级 HMAC。
function tc3Authorization({ secretId, secretKey, host, payload, timestamp }) {
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const canonicalHeaders = `content-type:application/json; charset=utf-8\nhost:${host}\n`;
  const signedHeaders = 'content-type;host';
  const canonicalRequest = ['POST', '/', '', canonicalHeaders, signedHeaders, sha256Hex(payload)].join('\n');
  const credentialScope = `${date}/${API_SERVICE}/tc3_request`;
  const stringToSign = ['TC3-HMAC-SHA256', String(timestamp), credentialScope, sha256Hex(canonicalRequest)].join('\n');
  const kDate = hmac(`TC3${secretKey}`, date);
  const kService = hmac(kDate, API_SERVICE);
  const kSigning = hmac(kService, 'tc3_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  return `TC3-HMAC-SHA256 Credential=${secretId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
}

// 实时识别签名：Base64(HmacSHA1(secretKey, host + path + ? + 参数按字典序拼接))。
function streamSignature(secretKey, hostAndPath, params) {
  const query = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('&');
  return crypto.createHmac('sha1', secretKey).update(`${hostAndPath}?${query}`, 'utf8').digest('base64');
}

function mapErrorCode(code, message) {
  const text = `${code} ${message || ''}`;
  if (/AuthFailure|鉴权|签名|SecretId|未授权/i.test(text)) return 'voice-provider-unavailable';
  if (/RequestLimitExceeded|LimitExceeded|限流|频率/i.test(text)) return 'voice-rate-limited';
  if (/ResourceUnavailable|ResourceInsufficient|配额|欠费|余额/i.test(text)) return 'voice-quota';
  if (/RequestTimeout|InternalError|超时/i.test(text)) return 'voice-timeout';
  if (/InvalidParameter|Audio|音频|格式/i.test(text)) return 'voice-invalid-audio';
  return 'voice-failed';
}

function mapWsCode(code, message) {
  if (code === 4002 || code === 4001 || code === 4006) return 'voice-provider-unavailable';
  if (code === 4004) return 'voice-rate-limited';
  if (code === 4005) return 'voice-quota';
  if (code === 4003) return 'voice-timeout';
  return mapErrorCode(code, message);
}

function postJson(urlString, headers, body, { signal, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let url = null;
    try { url = new URL(urlString); } catch { reject(voiceError('voice-provider-unavailable', '识别地址不可用')); return; }
    const mod = url.protocol === 'https:' ? https : http;
    const payload = Buffer.from(body, 'utf8');
    const reqHeaders = { ...headers, 'content-length': payload.length };
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(value);
    };
    const req = mod.request({
      method: 'POST',
      hostname: url.hostname,
      port: url.port || undefined,
      path: `${url.pathname}${url.search}`,
      headers: reqHeaders,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => finish(resolve, { status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', () => finish(reject, voiceError('voice-provider-unavailable', '腾讯云连接失败')));
    const timer = setTimeout(() => {
      req.destroy();
      finish(reject, voiceError('voice-timeout', '腾讯云识别超时'));
    }, timeoutMs);
    const onAbort = () => {
      req.destroy();
      finish(reject, voiceError('voice-failed', '已取消', { cancelled: true }));
    };
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    req.end(payload);
  });
}

function configReady(config) {
  return Boolean(
    config
    && typeof config.secretId === 'string' && config.secretId.trim()
    && typeof config.secretKey === 'string' && config.secretKey.trim(),
  );
}

function pickEngine(config, hints) {
  const langKey = String((hints && hints.lang) || 'auto').toLowerCase();
  return String(config.engineModelType || '').trim() || ENGINE_MAP[langKey] || ENGINE_MAP.auto;
}

module.exports = {
  id: 'tencent',
  name: '腾讯云实时语音识别',
  kind: 'cn',
  batch: true,
  streaming: true,
  languages: ['zh', 'en', 'yue', 'auto'],
  hotwords: false,
  maxSeconds: MAX_SECONDS,
  maxBytes: MAX_BYTES,
  configFields,

  ready(config) {
    return configReady(config);
  },

  async transcribe({ config, audio, hints, signal } = {}) {
    const cfg = config && typeof config === 'object' ? config : {};
    if (!configReady(cfg)) throw voiceError('voice-provider-unavailable', '腾讯云未配置 SecretId / SecretKey');
    if (!audio || !audio.length) throw voiceError('voice-invalid-audio', '音频为空');
    if (audio.length > MAX_BYTES) throw voiceError('voice-too-large', '音频超过一句话识别上限');
    if (signal && signal.aborted) throw voiceError('voice-failed', '已取消', { cancelled: true });

    const endpoint = String(cfg.endpoint || '').trim() || DEFAULT_ENDPOINT;
    let host = '';
    try { host = new URL(endpoint).host; } catch { throw voiceError('voice-provider-unavailable', '腾讯云一句话识别地址不可用'); }
    const timestamp = Math.floor(Date.now() / 1000);
    const body = JSON.stringify({
      EngSerViceType: pickEngine(cfg, hints),
      SourceType: 1,
      VoiceFormat: 'wav',
      Data: audio.toString('base64'),
      WordInfo: 0,
    });
    const headers = {
      'content-type': 'application/json; charset=utf-8',
      host,
      authorization: tc3Authorization({ secretId: cfg.secretId.trim(), secretKey: cfg.secretKey.trim(), host, payload: body, timestamp }),
      'x-tc-action': 'SentenceRecognition',
      'x-tc-version': API_VERSION,
      'x-tc-timestamp': String(timestamp),
      'x-tc-region': String(cfg.region || '').trim() || 'ap-shanghai',
    };

    const res = await postJson(endpoint, headers, body, { signal, timeoutMs: BATCH_TIMEOUT_MS });
    let data = null;
    try { data = JSON.parse(res.body); } catch { data = null; }
    const response = data && data.Response ? data.Response : null;
    if (!response) throw voiceError('voice-provider-unavailable', '腾讯云返回无法解析');
    if (response.Error) {
      const code = response.Error.Code || '';
      throw voiceError(mapErrorCode(code, response.Error.Message), `腾讯云识别失败 ${code}`);
    }
    if (typeof response.Result !== 'string') throw voiceError('voice-failed', '腾讯云返回缺少识别结果');
    const langKey = String((hints && hints.lang) || '').toLowerCase();
    return {
      text: response.Result,
      lang: langKey && langKey !== 'auto' && ENGINE_MAP[langKey] ? langKey : undefined,
    };
  },

  stream({ config, hints, signal, onPartial, onFinal, onError } = {}) {
    const cfg = config && typeof config === 'object' ? config : {};
    const h = hints && typeof hints === 'object' ? hints : {};
    const emitPartial = typeof onPartial === 'function' ? onPartial : () => {};
    const emitFinal = typeof onFinal === 'function' ? onFinal : () => {};
    const emitError = typeof onError === 'function' ? onError : () => {};
    const noop = { push() {}, finish() {}, cancel() {} };

    if (!configReady(cfg)) {
      queueMicrotask(() => emitError(voiceError('voice-provider-unavailable', '腾讯云未配置 SecretId / SecretKey')));
      return noop;
    }
    if (signal && signal.aborted) {
      queueMicrotask(() => emitError(voiceError('voice-failed', '已取消', { cancelled: true })));
      return noop;
    }

    const secretId = cfg.secretId.trim();
    const secretKey = cfg.secretKey.trim();
    const endpoint = String(cfg.streamEndpoint || '').trim() || DEFAULT_STREAM_ENDPOINT;
    const appId = String(cfg.appId || '').trim();
    if (!appId) {
      queueMicrotask(() => emitError(voiceError('voice-provider-unavailable', '腾讯云实时识别需要 AppID')));
      return noop;
    }

    let parsedEndpoint = null;
    try { parsedEndpoint = new URL(endpoint); } catch {
      queueMicrotask(() => emitError(voiceError('voice-provider-unavailable', '腾讯云实时识别地址不可用')));
      return noop;
    }
    const path = `${parsedEndpoint.pathname.replace(/\/$/, '')}/${appId}`;
    const hostAndPath = `${parsedEndpoint.hostname}${path}`;
    const timestamp = Math.floor(Date.now() / 1000);
    const params = {
      engine_model_type: pickEngine(cfg, h),
      expire_time: String(timestamp + 86_400),
      needvad: '1',
      nonce: String(crypto.randomInt(1_000_000_000, 2_147_483_647)),
      secretid: secretId,
      timestamp: String(timestamp),
      voice_format: '1',
    };
    params.signature = streamSignature(secretKey, hostAndPath, params);
    const query = Object.keys(params).sort().map((k) => `${k}=${encodeURIComponent(params[k])}`).join('&');
    const url = `${parsedEndpoint.protocol}//${parsedEndpoint.host}${path}?${query}`;

    let socket = null;
    let opened = false;
    let settled = false;
    let finishRequested = false;
    let finalText = '';
    const pendingAudio = [];
    let idleTimer = null;
    let finishTimer = null;

    const connectTimer = setTimeout(() => fail(voiceError('voice-timeout', '连接腾讯云超时')), CONNECT_TIMEOUT_MS);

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
      const langKey = String(h.lang || '').toLowerCase();
      const langOut = langKey && langKey !== 'auto' ? langKey : undefined;
      emitFinal(finalText.trim(), langOut ? { lang: langOut } : undefined);
    }

    function armIdle() {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => fail(voiceError('voice-timeout', '腾讯云长时间没有返回结果')), IDLE_TIMEOUT_MS);
    }

    function onAbort() {
      if (settled) return;
      settled = true;
      clearTimers();
      closeSocket();
      emitError(voiceError('voice-failed', '已取消', { cancelled: true }));
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    function sendBinary(pcm) {
      if (!socket || socket.readyState !== WebSocket.OPEN) return;
      socket.send(pcm);
    }

    function handleMessage(raw) {
      let msg = null;
      try { msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8')); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.code && msg.code !== 0) {
        fail(voiceError(mapWsCode(msg.code, msg.message), `腾讯云实时识别失败 ${msg.code}`));
        return;
      }
      const result = msg.result && typeof msg.result === 'object' ? msg.result : null;
      if (result && typeof result.voice_text_str === 'string' && result.voice_text_str) {
        finalText += result.voice_text_str;
        try { emitPartial(finalText); } catch {}
      }
      if (msg.final === 1 || msg.final === true) {
        succeed();
        return;
      }
      armIdle();
    }

    try {
      socket = new WebSocket(url, { handshakeTimeout: CONNECT_TIMEOUT_MS });
    } catch {
      clearTimers();
      detachAbort();
      queueMicrotask(() => fail(voiceError('voice-provider-unavailable', '腾讯云实时识别地址不可用')));
      return noop;
    }

    socket.on('open', () => {
      opened = true;
      clearTimeout(connectTimer);
      for (const pcm of pendingAudio) sendBinary(pcm);
      pendingAudio.length = 0;
      if (finishRequested) socket.send(JSON.stringify({ type: 'end' }));
      armIdle();
    });

    socket.on('message', (data) => {
      if (settled) return;
      armIdle();
      handleMessage(data);
    });

    socket.on('error', () => {
      fail(voiceError('voice-provider-unavailable', '腾讯云实时识别连接失败'));
    });

    socket.on('close', () => {
      if (settled) return;
      if (finishRequested) succeed();
      else fail(voiceError('voice-provider-unavailable', '腾讯云实时识别连接被关闭'));
    });

    return {
      push(pcmBuf, _seq) {
        if (settled || !pcmBuf || !pcmBuf.length) return;
        const pcm = Buffer.isBuffer(pcmBuf) ? pcmBuf : Buffer.from(pcmBuf);
        if (!opened) {
          pendingAudio.push(pcm);
          return;
        }
        sendBinary(pcm);
      },
      finish() {
        if (settled || finishRequested) return;
        finishRequested = true;
        if (!opened) return;
        if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'end' }));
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
