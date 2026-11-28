// OpenAI 适配器：整段走 /v1/audio/transcriptions（multipart），流式走 Realtime 转录会话
// （gpt-live-transcribe；官方建议先在服务端换 ephemeral token，也允许直接用 API key 连）。
'use strict';

const {
  CODES,
  VoiceError,
  httpJson,
  openWs,
  baseLang,
  cleanHotwords,
  cleanContext,
  safeLog,
  scrub,
  closeWs,
} = require('./_common');

const DEFAULT_BASE_URL = 'https://api.openai.com';
const DEFAULT_WS_URL = 'wss://api.openai.com';
const DEFAULT_BATCH_MODEL = 'gpt-transcribe';
const DEFAULT_STREAM_MODEL = 'gpt-live-transcribe';
const REALTIME_RATE = 24000; // Realtime 转录会话约定 24 kHz PCM16；网关送的是 16 kHz，适配器内部线性升采样。
const GATEWAY_RATE = 16000;

const LANGUAGES = [
  'en', 'zh', 'ja', 'ko', 'es', 'fr', 'de', 'it', 'pt', 'nl', 'ru',
  'ar', 'hi', 'pl', 'tr', 'uk', 'vi', 'th', 'id', 'sv', 'da', 'no',
  'fi', 'auto',
];

const CONFIG_FIELDS = [
  { key: 'apiKey', label: 'API Key', secret: true, required: true },
  {
    key: 'model',
    type: 'select',
    label: '整段模型',
    secret: false,
    required: false,
    default: DEFAULT_BATCH_MODEL,
    options: ['gpt-transcribe', 'gpt-4o-transcribe', 'gpt-4o-mini-transcribe', 'whisper-1'],
  },
  {
    key: 'streamingModel',
    type: 'select',
    label: '流式模型',
    secret: false,
    required: false,
    default: DEFAULT_STREAM_MODEL,
    options: ['gpt-live-transcribe', 'gpt-4o-transcribe'],
  },
  { key: 'ephemeral', type: 'boolean', label: '流式用 ephemeral token（官方建议开）', secret: false, required: false, default: true },
  { key: 'baseUrl', label: 'API 地址（可选）', secret: false, required: false, placeholder: DEFAULT_BASE_URL },
  { key: 'wsUrl', label: '流式地址（可选）', secret: false, required: false, placeholder: DEFAULT_WS_URL },
];

function trimSlash(value) {
  return String(value || '').replace(/\/+$/, '');
}

function keyOf(config) {
  return String((config && config.apiKey) || '').trim();
}

function baseUrlOf(config) {
  return trimSlash((config && config.baseUrl) || DEFAULT_BASE_URL);
}

function wsUrlOf(config) {
  return trimSlash((config && config.wsUrl) || DEFAULT_WS_URL);
}

function batchModelOf(config) {
  return String((config && config.model) || DEFAULT_BATCH_MODEL).trim();
}

function streamModelOf(config) {
  return String((config && config.streamingModel) || DEFAULT_STREAM_MODEL).trim();
}

function useEphemeral(config) {
  return !(config && String(config.ephemeral).toLowerCase() === 'false');
}

function timeoutOf(config, fallback) {
  const value = Number(config && config.timeoutMs);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function ready(config) {
  return Boolean(keyOf(config));
}

/** 整段：multipart 上传 WAV，模型直接返回 {text}。 */
async function transcribe({ config, audio, hints, signal, log } = {}) {
  const cfg = config || {};
  const key = keyOf(cfg);
  if (!key) throw new VoiceError(CODES.UNAVAILABLE, 'OpenAI 未配置 API Key');
  if (!audio || !audio.length) throw new VoiceError(CODES.INVALID_AUDIO, 'OpenAI 收到空音频');

  const model = batchModelOf(cfg);
  const lang = baseLang(hints && hints.lang);
  const hotwords = cleanHotwords(hints && hints.hotwords);
  const context = cleanContext(hints && hints.context, 200);
  const prompt = [...hotwords, context].filter(Boolean).join('，').slice(0, 400);

  const form = new FormData();
  form.append('file', new Blob([audio], { type: 'audio/wav' }), 'audio.wav');
  form.append('model', model);
  form.append('response_format', 'json');
  if (lang !== 'auto') form.append('language', lang);
  if (prompt) form.append('prompt', prompt);

  safeLog(log, `OpenAI 整段识别：model=${model} lang=${lang} hotwords=${hotwords.length}`);
  const res = await httpJson(`${baseUrlOf(cfg)}/v1/audio/transcriptions`, {
    headers: { authorization: `Bearer ${key}` },
    body: form,
    timeoutMs: timeoutOf(cfg, 60000),
    label: 'OpenAI 识别',
    secrets: [key],
    signal,
  });
  const text = String((res.json && res.json.text) || '').trim();
  if (!text) throw new VoiceError(CODES.INVALID_AUDIO, 'OpenAI 没有识别到语音内容');
  return { text };
}

/**
 * Realtime 转录会话：换 ephemeral token → 连 WS → session.update → append 音频 → commit → 收 completed。
 * 返回的 push 接收 16 kHz PCM16，内部升到 24 kHz 再发。
 */
function stream({ config, hints, signal, onPartial, onFinal, onError } = {}) {
  const cfg = config || {};
  const key = keyOf(cfg);
  const model = streamModelOf(cfg);
  const lang = baseLang(hints && hints.lang);
  const hotwords = cleanHotwords(hints && hints.hotwords);
  const context = cleanContext(hints && hints.context, 200);
  const partials = new Map();

  let ws = null;
  let finished = false;
  let cancelled = false;
  let failed = false;
  let completedCount = 0;

  function emitPartial(text) {
    if (cancelled || failed) return;
    const value = String(text || '').trim();
    if (!value) return;
    if (typeof onPartial === 'function') {
      try {
        onPartial(value);
      } catch {
        // 回调抛错不影响连接
      }
    }
  }

  function emitFinal(text) {
    if (cancelled || failed) return;
    const value = String(text || '').trim();
    if (!value) return;
    if (typeof onFinal === 'function') {
      try {
        onFinal(value);
      } catch {
        // 同上
      }
    }
  }

  function emitError(err) {
    if (cancelled || failed) return;
    failed = true;
    if (typeof onError === 'function') {
      try {
        onError(err);
      } catch {
        // 同上
      }
    }
  }

  function sessionPayload() {
    const transcription = { model };
    if (lang !== 'auto') transcription.language = lang;
    if (hotwords.length) transcription.prompt = [...hotwords, context].filter(Boolean).join('，').slice(0, 400);
    return {
      type: 'session.update',
      session: {
        type: 'transcription',
        audio: {
          input: {
            format: { type: 'audio/pcm', rate: REALTIME_RATE },
            transcription,
            // 转录会话不走服务端 VAD：由网关/端侧决定什么时候停，适配器收到 finish 再 commit。
            turn_detection: null,
          },
        },
      },
    };
  }

  async function mintEphemeralToken() {
    const res = await httpJson(`${baseUrlOf(cfg)}/v1/realtime/client_secrets`, {
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ session: sessionPayload().session }),
      timeoutMs: timeoutOf(cfg, 15000),
      label: 'OpenAI 换取临时令牌',
      secrets: [key],
      signal,
    });
    const body = res.json || {};
    const token = body.value || (body.client_secret && body.client_secret.value);
    if (!token) throw new VoiceError(CODES.UNAVAILABLE, 'OpenAI 没有返回临时令牌');
    return token;
  }

  function handleMessage(message) {
    const type = message.type;
    if (type === 'conversation.item.input_audio_transcription.delta') {
      const itemId = message.item_id || 'default';
      const next = `${partials.get(itemId) || ''}${message.delta || ''}`;
      partials.set(itemId, next);
      emitPartial(next);
      return;
    }
    if (type === 'conversation.item.input_audio_transcription.completed') {
      const itemId = message.item_id || 'default';
      partials.delete(itemId);
      completedCount += 1;
      emitFinal(message.transcript || '');
      return;
    }
    if (type === 'conversation.item.input_audio_transcription.failed') {
      const error = message.error || {};
      const mapped = /auth|permission|token/i.test(String(error.code || error.type || '')) ? CODES.UNAVAILABLE : CODES.FAILED;
      emitError(new VoiceError(mapped, `OpenAI 转录失败：${scrub(error.message || '未知错误', [key])}`));
      return;
    }
    if (type === 'error') {
      const error = message.error || {};
      const mapped = /auth|permission|token|invalid_api_key/i.test(String(error.code || error.type || '')) ? CODES.UNAVAILABLE : CODES.FAILED;
      emitError(new VoiceError(mapped, `OpenAI Realtime 错误：${scrub(error.message || '未知错误', [key])}`));
      return;
    }
    // session.created / session.updated / input_audio_buffer.committed 不需要处理
  }

  const readyPromise = (async () => {
    if (!key) throw new VoiceError(CODES.UNAVAILABLE, 'OpenAI 未配置 API Key');
    if (signal && signal.aborted) throw new VoiceError(CODES.CANCELLED, 'OpenAI 流式已取消', { cancelled: true });
    const token = useEphemeral(cfg) ? await mintEphemeralToken() : key;
    ws = await openWs(`${wsUrlOf(cfg)}/v1/realtime?intent=transcription`, {
      headers: { authorization: `Bearer ${token}` },
      signal,
      timeoutMs: timeoutOf(cfg, 15000),
      label: 'OpenAI 流式连接',
      secrets: [key, token],
    });
    if (signal) {
      // 契约要求 signal 能停掉已连上的会话；网关取消时还会再调一次 cancel()。
      const onAbort = () => {
        cancelled = true;
        finished = true;
        try {
          ws.terminate();
        } catch {
          // 已经断了
        }
      };
      signal.addEventListener('abort', onAbort, { once: true });
      ws.once('close', () => signal.removeEventListener('abort', onAbort));
    }
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let message = null;
      try {
        message = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }
      handleMessage(message);
    });
    ws.on('error', (err) => {
      emitError(new VoiceError(CODES.FAILED, `OpenAI 流式连接中断：${scrub(err && err.message, [key])}`));
    });
    ws.on('close', (code, reason) => {
      if (cancelled || failed || finished) return;
      const detail = scrub(reason ? reason.toString('utf8') : '', [key]);
      emitError(new VoiceError(CODES.UNAVAILABLE, `OpenAI 流式连接被关闭（${code}${detail ? `：${detail}` : ''}）`));
    });
    ws.send(JSON.stringify(sessionPayload()));
    return true;
  })();

  readyPromise.catch((err) => {
    if (cancelled) return;
    emitError(err instanceof VoiceError ? err : new VoiceError(CODES.FAILED, scrub(err && err.message, [key])));
  });

  return {
    ready: readyPromise,
    push(pcm) {
      if (cancelled || failed || finished) return;
      if (!pcm || !pcm.length) return;
      if (!ws || ws.readyState !== 1) return;
      const chunk = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm);
      const frame = upsamplePcm16(chunk, GATEWAY_RATE, REALTIME_RATE);
      ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: frame.toString('base64') }));
    },
    async finish() {
      if (finished) return;
      finished = true;
      try {
        await readyPromise;
      } catch {
        return;
      }
      if (!ws) return;
      const before = completedCount;
      try {
        ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
      } catch {
        return;
      }
      // 等最后一条完成事件；服务端不保证立刻回来，超时就收尾。
      const timeoutMs = timeoutOf(cfg, 8000);
      const startedAt = Date.now();
      while (Date.now() - startedAt < timeoutMs) {
        if (completedCount > before) break;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      await closeWs(ws);
    },
    async cancel() {
      if (cancelled) return;
      cancelled = true;
      finished = true;
      if (ws) {
        try {
          ws.terminate();
        } catch {
          // 已经断了
        }
      }
    },
    get socket() {
      return ws;
    },
  };
}

/** 16 kHz → 24 kHz 线性插值；Realtime 转录会话只收 24 kHz PCM16。 */
function upsamplePcm16(input, fromRate, toRate) {
  if (fromRate === toRate) return input;
  const inSamples = Math.floor(input.length / 2);
  if (inSamples === 0) return Buffer.alloc(0);
  const outSamples = Math.max(1, Math.round((inSamples * toRate) / fromRate));
  const out = Buffer.alloc(outSamples * 2);
  const ratio = fromRate / toRate;
  for (let i = 0; i < outSamples; i += 1) {
    const pos = i * ratio;
    const i0 = Math.min(inSamples - 1, Math.floor(pos));
    const i1 = Math.min(inSamples - 1, i0 + 1);
    const frac = pos - Math.floor(pos);
    const s0 = input.readInt16LE(i0 * 2);
    const s1 = input.readInt16LE(i1 * 2);
    const value = Math.max(-32768, Math.min(32767, Math.round(s0 + (s1 - s0) * frac)));
    out.writeInt16LE(value, i * 2);
  }
  return out;
}

module.exports = {
  id: 'openai',
  name: 'OpenAI',
  kind: 'intl',
  batch: true,
  streaming: true,
  languages: LANGUAGES,
  hotwords: true,
  maxSeconds: 600,
  maxBytes: 25 * 1024 * 1024,
  configFields: CONFIG_FIELDS,
  ready,
  transcribe,
  stream,
};
