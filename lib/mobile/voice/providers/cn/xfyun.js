// 讯飞实时语音转写（RTASR 标准版）适配器：WebSocket + appid/ts(秒)/signa 签名，二进制 PCM 帧上送。
// 签名在插件侧完成（Base64(HmacSHA1(MD5(appid+ts), apiKey))），手机和面板都拿不到 apiKey。
'use strict';

const crypto = require('node:crypto');
const WebSocket = require('ws');

const DEFAULT_ENDPOINT = 'wss://rtasr.xfyun.cn/v1/ws';
const END_MARKER = Buffer.from('{"end": true}');
const CONNECT_TIMEOUT_MS = 10_000;
const IDLE_TIMEOUT_MS = 15_000;
const FINISH_TIMEOUT_MS = 10_000;

const LANG_MAP = { zh: 'cn', en: 'en' };

const configFields = [
  { key: 'appId', label: 'AppID', secret: false, required: true },
  { key: 'apiKey', label: 'APIKey', secret: true, required: true },
  { key: 'endpoint', label: '服务地址（可选）', secret: false, required: false, placeholder: DEFAULT_ENDPOINT },
];

function voiceError(code, message, extra) {
  const err = new Error(message);
  err.code = code;
  if (extra) Object.assign(err, extra);
  return err;
}

function md5Hex(text) {
  return crypto.createHash('md5').update(text, 'utf8').digest('hex');
}

// signa = Base64(HmacSHA1(key = apiKey, message = MD5(appid + ts) 的十六进制串))
function signaOf(appId, apiKey, ts) {
  const digest = md5Hex(String(appId) + String(ts));
  return crypto.createHmac('sha1', apiKey).update(digest, 'utf8').digest('base64');
}

function mapErrorCode(code, desc) {
  const text = `${code} ${desc || ''}`;
  if (/限流|并发|频繁|too many|rate/i.test(text)) return 'voice-rate-limited';
  if (/配额|余额|额度|超量|quota/i.test(text)) return 'voice-quota';
  if (/超时|timeout/i.test(text)) return 'voice-timeout';
  if (/签名|鉴权|授权|未授权|appid|unauthorized|auth/i.test(text)) return 'voice-provider-unavailable';
  if (/音频|格式|audio|invalid/i.test(text)) return 'voice-invalid-audio';
  return 'voice-failed';
}

function configReady(config) {
  return Boolean(
    config
    && typeof config.appId === 'string' && config.appId.trim()
    && typeof config.apiKey === 'string' && config.apiKey.trim(),
  );
}

// 官方逐句结构：cn.st.rt[].ws[].cw[].w，rt 是一句、ws 是一字。
function sentenceText(rt) {
  const words = rt && Array.isArray(rt.ws) ? rt.ws : [];
  return words.map((ws) => (ws && Array.isArray(ws.cw)
    ? ws.cw.map((cw) => (cw && typeof cw.w === 'string' ? cw.w : '')).join('')
    : '')).join('');
}

// 讯飞 RTASR 标准版结果：data 是 JSON 字符串，解析后取 cn.st.rt[]；st.type=0 为定稿、1 为中间结果。
function readResultPayload(raw) {
  let data = raw;
  if (typeof raw === 'string') {
    try { data = JSON.parse(raw); } catch { return null; }
  }
  if (!data || typeof data !== 'object') return null;
  const st = data.cn && data.cn.st;
  if (!st || typeof st !== 'object') return null;
  const rt = Array.isArray(st.rt) ? st.rt : [];
  const text = rt.map(sentenceText).join('');
  return { text, definite: st.type === '0' || st.type === 0 };
}

module.exports = {
  id: 'xfyun',
  name: '讯飞实时语音转写',
  kind: 'cn',
  batch: false,
  streaming: true,
  languages: ['zh', 'en'],
  hotwords: true,
  maxSeconds: 300,
  maxBytes: 8 * 1024 * 1024,
  configFields,

  ready(config) {
    return configReady(config);
  },

  async transcribe({ config } = {}) {
    if (!configReady(config)) throw voiceError('voice-provider-unavailable', '讯飞未配置 AppID / APIKey');
    throw voiceError('voice-provider-unavailable', '讯飞实时语音转写只提供流式识别，请走流式入口');
  },

  stream({ config, hints, signal, onPartial, onFinal, onError } = {}) {
    const cfg = config && typeof config === 'object' ? config : {};
    const h = hints && typeof hints === 'object' ? hints : {};
    const emitPartial = typeof onPartial === 'function' ? onPartial : () => {};
    const emitFinal = typeof onFinal === 'function' ? onFinal : () => {};
    const emitError = typeof onError === 'function' ? onError : () => {};
    const noop = { push() {}, finish() {}, cancel() {} };

    if (!configReady(cfg)) {
      queueMicrotask(() => emitError(voiceError('voice-provider-unavailable', '讯飞未配置 AppID / APIKey')));
      return noop;
    }
    if (signal && signal.aborted) {
      queueMicrotask(() => emitError(voiceError('voice-failed', '已取消', { cancelled: true })));
      return noop;
    }

    const appId = cfg.appId.trim();
    const apiKey = cfg.apiKey.trim();
    const endpoint = String(cfg.endpoint || '').trim() || DEFAULT_ENDPOINT;
    const langKey = String(h.lang || 'zh').toLowerCase();
    const lang = LANG_MAP[langKey] || LANG_MAP.zh;

    const ts = String(Math.floor(Date.now() / 1000));
    const params = new URLSearchParams({
      appid: appId,
      ts,
      signa: signaOf(appId, apiKey, ts),
      lang,
      roleType: '0',
    });
    const hotwords = Array.isArray(h.hotwords)
      ? h.hotwords.filter((w) => typeof w === 'string' && w.trim()).slice(0, 100)
      : [];
    if (hotwords.length) params.set('hotwd', hotwords.join(','));
    const url = `${endpoint}${endpoint.includes('?') ? '&' : '?'}${params.toString()}`;

    let socket = null;
    let opened = false;
    let settled = false;
    let finishRequested = false;
    let finalText = '';
    let current = '';
    const pendingAudio = [];
    let idleTimer = null;
    let finishTimer = null;

    const connectTimer = setTimeout(() => fail(voiceError('voice-timeout', '连接讯飞超时')), CONNECT_TIMEOUT_MS);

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
      const text = (finalText + current).trim();
      const langOut = langKey === 'zh' ? 'zh' : langKey === 'en' ? 'en' : undefined;
      emitFinal(text, langOut ? { lang: langOut } : undefined);
    }

    function armIdle() {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => fail(voiceError('voice-timeout', '讯飞长时间没有返回结果')), IDLE_TIMEOUT_MS);
    }

    function sendBinary(payload) {
      if (!socket || socket.readyState !== WebSocket.OPEN) return;
      socket.send(payload);
    }

    function sendAudio(pcm) {
      sendBinary(pcm);
    }

    function onAbort() {
      if (settled) return;
      settled = true;
      clearTimers();
      closeSocket();
      emitError(voiceError('voice-failed', '已取消', { cancelled: true }));
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    function handleMessage(raw) {
      let msg = null;
      try { msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8')); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.action === 'error') {
        const code = msg.code == null ? '' : String(msg.code);
        fail(voiceError(mapErrorCode(code, msg.desc), `讯飞返回错误 ${code}`));
        return;
      }
      if (msg.action !== 'result') return;
      const parsed = readResultPayload(msg.data);
      if (!parsed) return;
      current = parsed.text;
      if (parsed.definite) {
        finalText += parsed.text;
        current = '';
        try { emitPartial(finalText); } catch {}
      } else if (current) {
        try { emitPartial(finalText + current); } catch {}
      }
      armIdle();
    }

    try {
      socket = new WebSocket(url, { handshakeTimeout: CONNECT_TIMEOUT_MS });
    } catch {
      clearTimers();
      detachAbort();
      queueMicrotask(() => fail(voiceError('voice-provider-unavailable', '讯飞地址不可用')));
      return noop;
    }

    socket.on('open', () => {
      opened = true;
      clearTimeout(connectTimer);
      for (const pcm of pendingAudio) sendAudio(pcm);
      pendingAudio.length = 0;
      if (finishRequested) sendBinary(END_MARKER);
      armIdle();
    });

    socket.on('message', (data) => {
      if (settled) return;
      armIdle();
      handleMessage(data);
    });

    socket.on('error', () => {
      fail(voiceError('voice-provider-unavailable', '讯飞连接失败'));
    });

    socket.on('close', () => {
      if (settled) return;
      if (finishRequested) succeed();
      else fail(voiceError('voice-provider-unavailable', '讯飞连接被关闭'));
    });

    return {
      push(pcmBuf, _seq) {
        if (settled || !pcmBuf || !pcmBuf.length) return;
        const pcm = Buffer.isBuffer(pcmBuf) ? pcmBuf : Buffer.from(pcmBuf);
        if (!opened) {
          pendingAudio.push(pcm);
          return;
        }
        sendAudio(pcm);
      },
      finish() {
        if (settled || finishRequested) return;
        finishRequested = true;
        if (!opened) return;
        sendBinary(END_MARKER);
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
