// 阿里云实时语音识别适配器：先用 AccessKeyId/Secret 走 CreateToken 现换 NLS 令牌，再连 NLS WebSocket。
// 令牌按 AccessKeyId + 地域缓存到过期前 60 秒；热词要预先在控制台建词表，所以 hotwords 标 false。
'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const https = require('node:https');
const WebSocket = require('ws');

const DEFAULT_TOKEN_ENDPOINT = 'https://nls-meta.cn-shanghai.aliyuncs.com/';
const DEFAULT_ENDPOINT = 'wss://nls-gateway-cn-shanghai.aliyuncs.com/ws/v1';
const TOKEN_API_VERSION = '2019-02-28';
const CONNECT_TIMEOUT_MS = 10_000;
const IDLE_TIMEOUT_MS = 15_000;
const FINISH_TIMEOUT_MS = 10_000;
const TOKEN_TIMEOUT_MS = 10_000;
const TOKEN_SAFETY_MS = 60_000;

// token 缓存只存在进程内：换 Key 或换地域会落到不同 key，不会串用。
const tokenCache = new Map();

const configFields = [
  { key: 'accessKeyId', label: 'AccessKeyId', secret: false, required: true },
  { key: 'accessKeySecret', label: 'AccessKeySecret', secret: true, required: true },
  { key: 'appKey', label: '项目 AppKey', secret: false, required: true },
  { key: 'region', label: '地域', secret: false, required: false, placeholder: 'cn-shanghai' },
  { key: 'tokenEndpoint', label: '令牌地址（可选）', secret: false, required: false, placeholder: DEFAULT_TOKEN_ENDPOINT },
  { key: 'endpoint', label: '识别地址（可选）', secret: false, required: false, placeholder: DEFAULT_ENDPOINT },
];

function voiceError(code, message, extra) {
  const err = new Error(message);
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

function configReady(config) {
  return Boolean(
    config
    && typeof config.accessKeyId === 'string' && config.accessKeyId.trim()
    && typeof config.accessKeySecret === 'string' && config.accessKeySecret.trim()
    && typeof config.appKey === 'string' && config.appKey.trim(),
  );
}

function percentEncode(value) {
  return encodeURIComponent(String(value))
    .replace(/\+/g, '%20')
    .replace(/\*/g, '%2A')
    .replace(/%7E/g, '~');
}

// RPC 风格签名：参数按字典序拼接后 percentEncode，再用 "secret&" 做 HMAC-SHA1。
function rpcSignature(params, accessKeySecret) {
  const canonical = Object.keys(params)
    .sort()
    .map((k) => `${percentEncode(k)}=${percentEncode(params[k])}`)
    .join('&');
  const stringToSign = `GET&${percentEncode('/')}&${percentEncode(canonical)}`;
  const signature = crypto.createHmac('sha1', `${accessKeySecret}&`).update(stringToSign, 'utf8').digest('base64');
  return { canonical, signature };
}

function mapAliyunError(status, text) {
  if (status === 401 || status === 403) return 'voice-provider-unavailable';
  if (status === 429) return 'voice-rate-limited';
  if (/InvalidAccessKey|SignatureDoesNotMatch|Forbidden/i.test(text)) return 'voice-provider-unavailable';
  if (/quota|limit|exceed/i.test(text)) return 'voice-quota';
  if (/Throttling|限流|流量/i.test(text)) return 'voice-rate-limited';
  return 'voice-failed';
}

function mapTaskStatus(status, text) {
  if (status === 401 || status === 403) return 'voice-provider-unavailable';
  if (status === 429) return 'voice-rate-limited';
  if (status >= 500) return 'voice-failed';
  if (/quota|limit|exceed/i.test(text || '')) return 'voice-quota';
  if (/token|auth|forbidden/i.test(text || '')) return 'voice-provider-unavailable';
  if (status === 400) return 'voice-invalid-audio';
  return 'voice-failed';
}

function requestHttp(urlString, { headers, body, signal, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let url = null;
    try { url = new URL(urlString); } catch { reject(voiceError('voice-provider-unavailable', '令牌地址不可用')); return; }
    const mod = url.protocol === 'https:' ? https : http;
    const payload = Buffer.from(body || '', 'utf8');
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
    req.on('error', () => finish(reject, voiceError('voice-provider-unavailable', '阿里云连接失败')));
    const timer = setTimeout(() => {
      req.destroy();
      finish(reject, voiceError('voice-timeout', '阿里云请求超时'));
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

function tokenCacheKey(cfg) {
  return `${cfg.accessKeyId.trim()}|${String(cfg.region || '').trim() || 'cn-shanghai'}`;
}

async function fetchToken(cfg, { signal } = {}) {
  const accessKeyId = cfg.accessKeyId.trim();
  const region = String(cfg.region || '').trim() || 'cn-shanghai';
  const cacheKey = tokenCacheKey(cfg);
  const cached = tokenCache.get(cacheKey);
  if (cached && cached.expire - TOKEN_SAFETY_MS > Date.now()) return cached.id;

  const params = {
    AccessKeyId: accessKeyId,
    Action: 'CreateToken',
    Format: 'JSON',
    RegionId: region,
    SignatureMethod: 'HMAC-SHA1',
    SignatureNonce: crypto.randomUUID(),
    SignatureVersion: '1.0',
    Timestamp: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    Version: TOKEN_API_VERSION,
  };
  const { canonical, signature } = rpcSignature(params, cfg.accessKeySecret.trim());
  const body = `${canonical}&Signature=${percentEncode(signature)}`;
  const endpoint = String(cfg.tokenEndpoint || '').trim() || DEFAULT_TOKEN_ENDPOINT;

  const res = await requestHttp(endpoint, {
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
    signal,
    timeoutMs: TOKEN_TIMEOUT_MS,
  });
  let data = null;
  try { data = JSON.parse(res.body); } catch { data = null; }
  const token = data && data.Token ? data.Token : null;
  if (res.status >= 400 || !token || !token.Id) {
    const code = data && data.Code ? data.Code : '';
    throw voiceError(mapAliyunError(res.status, `${code} ${(data && data.Message) || ''}`), `阿里云令牌获取失败 ${res.status}${code ? ` ${code}` : ''}`);
  }
  const expire = Number(token.ExpireTime) || 0;
  const expireMs = expire > 10_000_000_000 ? expire : expire * 1000;
  tokenCache.set(cacheKey, { id: token.Id, expire: expireMs });
  return token.Id;
}

module.exports = {
  id: 'aliyun',
  name: '阿里云实时语音识别',
  kind: 'cn',
  batch: false,
  streaming: true,
  languages: ['zh', 'en'],
  hotwords: false,
  maxSeconds: 300,
  maxBytes: 8 * 1024 * 1024,
  configFields,

  ready(config) {
    return configReady(config);
  },

  async transcribe({ config } = {}) {
    if (!configReady(config)) throw voiceError('voice-provider-unavailable', '阿里云未配置 AccessKey / AppKey');
    throw voiceError('voice-provider-unavailable', '阿里云实时语音识别只提供流式识别，请走流式入口');
  },

  stream({ config, hints, signal, onPartial, onFinal, onError } = {}) {
    const cfg = config && typeof config === 'object' ? config : {};
    const h = hints && typeof hints === 'object' ? hints : {};
    const emitPartial = typeof onPartial === 'function' ? onPartial : () => {};
    const emitFinal = typeof onFinal === 'function' ? onFinal : () => {};
    const emitError = typeof onError === 'function' ? onError : () => {};
    const noop = { push() {}, finish() {}, cancel() {} };

    if (!configReady(cfg)) {
      queueMicrotask(() => emitError(voiceError('voice-provider-unavailable', '阿里云未配置 AccessKey / AppKey')));
      return noop;
    }
    if (signal && signal.aborted) {
      queueMicrotask(() => emitError(voiceError('voice-failed', '已取消', { cancelled: true })));
      return noop;
    }

    const appKey = cfg.appKey.trim();
    const langKey = String(h.lang || 'auto').toLowerCase();
    const endpoint = String(cfg.endpoint || '').trim() || DEFAULT_ENDPOINT;

    let socket = null;
    let opened = false;
    let settled = false;
    let finishRequested = false;
    let lastText = '';
    let finalPart = '';
    const pendingAudio = [];
    let idleTimer = null;
    let finishTimer = null;
    let tokenRequest = null;

    const connectTimer = setTimeout(() => fail(voiceError('voice-timeout', '连接阿里云超时')), CONNECT_TIMEOUT_MS);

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
      const langOut = langKey === 'zh' || langKey === 'en' ? langKey : undefined;
      emitFinal(lastText.trim(), langOut ? { lang: langOut } : undefined);
    }

    function armIdle() {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => fail(voiceError('voice-timeout', '阿里云长时间没有返回结果')), IDLE_TIMEOUT_MS);
    }

    function onAbort() {
      if (settled) return;
      settled = true;
      clearTimers();
      closeSocket();
      emitError(voiceError('voice-failed', '已取消', { cancelled: true }));
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    function stopTask() {
      if (!socket || socket.readyState !== WebSocket.OPEN) return;
      socket.send(JSON.stringify({ header: { message_id: crypto.randomUUID(), task: 'stop' } }));
    }

    function handleMessage(raw) {
      let msg = null;
      try { msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8')); } catch { return; }
      const header = msg && msg.header ? msg.header : null;
      if (!header) return;
      const payload = msg.payload && typeof msg.payload === 'object' ? msg.payload : {};
      const name = header.name || '';
      const status = Number(header.status) || 0;
      if (name === 'TaskFailed' || (status && status !== 20_000_000)) {
        const code = mapTaskStatus(status, `${header.status_text || ''}`);
        // 服务端拒了令牌（过期/吊销）就把它从缓存里摘掉，下一轮重新现换。
        if (code === 'voice-provider-unavailable') tokenCache.delete(tokenCacheKey(cfg));
        fail(voiceError(code, `阿里云识别失败 ${status}`));
        return;
      }
      if (name === 'RecognitionResultChanged') {
        if (typeof payload.output === 'string' && payload.output) {
          if (payload.sentence_end === true) {
            finalPart += payload.output;
            lastText = finalPart;
          } else {
            lastText = finalPart + payload.output;
          }
          try { emitPartial(lastText); } catch {}
        }
        armIdle();
        return;
      }
      if (name === 'RecognitionCompleted') {
        if (typeof payload.output === 'string' && payload.output) lastText = payload.output;
        succeed();
        return;
      }
      armIdle();
    }

    function startSocket(token) {
      if (settled) return;
      const sep = endpoint.includes('?') ? '&' : '?';
      const url = `${endpoint}${sep}token=${encodeURIComponent(token)}`;
      try {
        socket = new WebSocket(url, { handshakeTimeout: CONNECT_TIMEOUT_MS });
      } catch {
        fail(voiceError('voice-provider-unavailable', '阿里云识别地址不可用'));
        return;
      }
      socket.on('open', () => {
        opened = true;
        clearTimeout(connectTimer);
        socket.send(JSON.stringify({
          header: {
            appkey: appKey,
            message_id: crypto.randomUUID(),
            task: 'start',
            format: 'pcm',
            sample_rate: 16000,
            enable_intermediate_result: true,
            enable_punctuation_prediction: true,
            enable_inverse_text_normalization: true,
          },
        }));
        for (const pcm of pendingAudio) socket.send(pcm);
        pendingAudio.length = 0;
        if (finishRequested) stopTask();
        armIdle();
      });
      socket.on('message', (data) => {
        if (settled) return;
        armIdle();
        handleMessage(data);
      });
      socket.on('error', () => fail(voiceError('voice-provider-unavailable', '阿里云识别连接失败')));
      socket.on('close', () => {
        if (settled) return;
        if (finishRequested) succeed();
        else fail(voiceError('voice-provider-unavailable', '阿里云识别连接被关闭'));
      });
    }

    tokenRequest = fetchToken(cfg, { signal });
    tokenRequest.then((token) => {
      if (settled) return;
      startSocket(token);
    }).catch((err) => {
      if (settled) return;
      fail(err);
    });

    return {
      push(pcmBuf, _seq) {
        if (settled || !pcmBuf || !pcmBuf.length) return;
        const pcm = Buffer.isBuffer(pcmBuf) ? pcmBuf : Buffer.from(pcmBuf);
        if (!opened) {
          pendingAudio.push(pcm);
          return;
        }
        if (socket && socket.readyState === WebSocket.OPEN) socket.send(pcm);
      },
      finish() {
        if (settled || finishRequested) return;
        finishRequested = true;
        if (!opened) return;
        stopTask();
        clearTimeout(idleTimer);
        finishTimer = setTimeout(() => succeed(), FINISH_TIMEOUT_MS);
      },
      cancel() {
        if (settled) return;
        settled = true;
        clearTimers();
        detachAbort();
        if (tokenRequest && typeof tokenRequest.catch === 'function') tokenRequest.catch(() => {});
        closeSocket();
      },
    };
  },
};
