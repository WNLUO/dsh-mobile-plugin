// Deepgram 适配器：Nova-3 整段 + 流式（/v1/listen），Flux 只走流式（/v2/listen，TurnInfo 事件）。
// 鉴权头 Authorization: Token <key>；音频 16 kHz 线性 PCM 或整段 WAV，结果在适配器内解析成契约文本。
'use strict';

const {
  CODES,
  VoiceError,
  httpJson,
  openWs,
  baseLang,
  cleanHotwords,
  safeLog,
  scrub,
  closeWs,
  waitForClose,
} = require('./_common');

const DEFAULT_BASE_URL = 'https://api.deepgram.com';
const DEFAULT_WS_URL = 'wss://api.deepgram.com';
const DEFAULT_MODEL = 'nova-3';
const SAMPLE_RATE = 16000;

const LANGUAGES = [
  'en', 'zh', 'ja', 'ko', 'es', 'fr', 'de', 'it', 'pt', 'nl', 'hi',
  'ru', 'pl', 'tr', 'uk', 'id', 'vi', 'th', 'sv', 'da', 'no', 'fi',
  'auto',
];

const CONFIG_FIELDS = [
  { key: 'apiKey', label: 'API Key', secret: true, required: true },
  {
    key: 'model',
    type: 'select',
    label: '模型',
    secret: false,
    required: false,
    default: DEFAULT_MODEL,
    options: ['nova-3', 'nova-3-general', 'flux-general-multi', 'flux-general-en'],
  },
  { key: 'baseUrl', label: 'API 地址（可选）', secret: false, required: false, placeholder: DEFAULT_BASE_URL },
  { key: 'wsUrl', label: '流式地址（可选）', secret: false, required: false, placeholder: DEFAULT_WS_URL },
];

function trimSlash(value) {
  return String(value || '').replace(/\/+$/, '');
}

function keyOf(config) {
  return String((config && config.apiKey) || '').trim();
}

function modelOf(config) {
  return String((config && config.model) || DEFAULT_MODEL).trim();
}

function isFlux(model) {
  return /^flux/i.test(model);
}

function baseUrlOf(config) {
  return trimSlash((config && config.baseUrl) || DEFAULT_BASE_URL);
}

function wsUrlOf(config) {
  return trimSlash((config && config.wsUrl) || DEFAULT_WS_URL);
}

function ready(config) {
  return Boolean(keyOf(config));
}

function timeoutOf(config, fallback) {
  const value = Number(config && config.timeoutMs);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** 整段：POST /v1/listen，返回 results.channels[0].alternatives[0].transcript。 */
async function transcribe({ config, audio, hints, signal, log } = {}) {
  const cfg = config || {};
  const key = keyOf(cfg);
  if (!key) throw new VoiceError(CODES.UNAVAILABLE, 'Deepgram 未配置 API Key');
  if (!audio || !audio.length) throw new VoiceError(CODES.INVALID_AUDIO, 'Deepgram 收到空音频');
  const model = modelOf(cfg);
  // Flux 是会话式流式模型，只挂在 /v2/listen 上；整段请换 Nova。
  if (isFlux(model)) {
    throw new VoiceError(CODES.UNAVAILABLE, `Deepgram ${model} 只支持流式，整段识别请把模型改为 nova-3`);
  }

  const lang = baseLang(hints && hints.lang);
  const params = new URLSearchParams();
  params.set('model', model);
  params.set('smart_format', 'true');
  params.set('punctuate', 'true');
  if (lang === 'auto') {
    // 预录音频用 detect_language，不能再同时塞 language（两者互斥）
    params.set('detect_language', 'true');
  } else {
    params.set('language', lang);
  }
  const hotwords = cleanHotwords(hints && hints.hotwords);
  const keytermParam = /^nova-3/i.test(model) ? 'keyterm' : 'keywords';
  for (const word of hotwords) params.append(keytermParam, word);

  safeLog(log, `Deepgram 整段识别：model=${model} lang=${lang} hotwords=${hotwords.length}`);
  const res = await httpJson(`${baseUrlOf(cfg)}/v1/listen?${params.toString()}`, {
    headers: { Authorization: `Token ${key}`, 'Content-Type': 'audio/wav' },
    body: audio,
    timeoutMs: timeoutOf(cfg, 60000),
    label: 'Deepgram 识别',
    secrets: [key],
    signal,
  });

  const channels = (res.json && res.json.results && res.json.results.channels) || [];
  const alternative = (channels[0] && channels[0].alternatives && channels[0].alternatives[0]) || {};
  const text = String(alternative.transcript || '').trim();
  if (!text) throw new VoiceError(CODES.INVALID_AUDIO, 'Deepgram 没有识别到语音内容');
  const detected = channels[0] && channels[0].detected_language;
  const durationSeconds = Number(res.json && res.json.metadata && res.json.metadata.duration);
  return {
    text,
    lang: detected ? baseLang(detected) : undefined,
    durationMs: Number.isFinite(durationSeconds) && durationSeconds > 0 ? Math.round(durationSeconds * 1000) : undefined,
  };
}

/** 流式：Nova 走 /v1/listen + CloseStream；Flux 走 /v2/listen + TurnInfo。 */
function stream({ config, hints, signal, onPartial, onFinal, onError } = {}) {
  const cfg = config || {};
  const key = keyOf(cfg);
  const model = modelOf(cfg);
  const flux = isFlux(model);
  const lang = baseLang(hints && hints.lang);
  const hotwords = cleanHotwords(hints && hints.hotwords);

  let ws = null;
  let finished = false;
  let cancelled = false;
  let failed = false;
  const pending = [];
  let pendingBytes = 0;
  const PENDING_LIMIT = 4 * 1024 * 1024;

  function emitPartial(text) {
    if (cancelled || failed) return;
    const value = String(text || '').trim();
    if (!value) return;
    if (typeof onPartial === 'function') {
      try {
        onPartial(value);
      } catch {
        // 回调抛错不能影响连接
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

  function buildStreamUrl() {
    const params = new URLSearchParams();
    params.set('encoding', 'linear16');
    params.set('sample_rate', String(SAMPLE_RATE));
    params.set('channels', '1');
    params.set('model', model);
    if (flux) {
      // Flux 用 keyterm + language_hint；只有多语模型认 language_hint。
      for (const word of hotwords) params.append('keyterm', word);
      if (lang !== 'auto' && /multi/i.test(model)) params.append('language_hint', lang);
    } else {
      params.set('interim_results', 'true');
      params.set('punctuate', 'true');
      params.set('smart_format', 'true');
      params.set('language', lang === 'auto' ? 'multi' : lang);
      // Nova-3 的热词参数是 keyterm，旧的 keywords 参数在 nova-3 上已不生效。
      for (const word of hotwords) params.append('keyterm', word);
    }
    const path = flux ? '/v2/listen' : '/v1/listen';
    return `${wsUrlOf(cfg)}${path}?${params.toString()}`;
  }

  function handleNova(message) {
    const type = message.type;
    if (type === 'Results' || (type === undefined && message.is_final !== undefined)) {
      const channel = message.channel || (message.channels && message.channels[0]) || {};
      const alternative = (channel.alternatives && channel.alternatives[0]) || {};
      const text = alternative.transcript || '';
      if (message.is_final || message.speech_final) emitFinal(text);
      else emitPartial(text);
      return;
    }
    if (type === 'Error') {
      const detail = scrub((message.description || message.message || message.reason || '未知错误'), [key]);
      emitError(new VoiceError(CODES.FAILED, `Deepgram 流式错误：${detail}`));
      return;
    }
    if (type === 'Metadata' && message.metadata && message.metadata.request_id) {
      safeLog(null, `Deepgram 流式请求 ${message.metadata.request_id}`);
    }
  }

  function handleFlux(message) {
    const type = message.type;
    if (type === 'TurnInfo') {
      const text = message.transcript || '';
      if (message.event === 'EndOfTurn') emitFinal(text);
      else if (message.event === 'Update' || message.event === 'StartOfTurn' || message.event === 'TurnResumed') emitPartial(text);
      // EagerEndOfTurn 只是可能结束，按部分结果处理（不上屏定稿）
      else if (message.event === 'EagerEndOfTurn') emitPartial(text);
      return;
    }
    if (type === 'Error') {
      const code = String(message.code || '');
      const mapped = /UNAUTH|FORBIDDEN|ACCESS/i.test(code) ? CODES.UNAVAILABLE : CODES.FAILED;
      emitError(new VoiceError(mapped, `Deepgram Flux 错误：${scrub(message.description || code || '未知错误', [key])}`));
      return;
    }
    if (type === 'ConfigureFailure') {
      emitError(new VoiceError(CODES.UNAVAILABLE, `Deepgram Flux 配置被拒绝：${scrub(message.description || message.code || '', [key])}`));
      return;
    }
  }

  const readyPromise = (async () => {
    if (!key) throw new VoiceError(CODES.UNAVAILABLE, 'Deepgram 未配置 API Key');
    if (signal && signal.aborted) throw new VoiceError(CODES.CANCELLED, 'Deepgram 流式已取消', { cancelled: true });
    const url = buildStreamUrl();
    ws = await openWs(url, {
      headers: { Authorization: `Token ${key}` },
      signal,
      timeoutMs: timeoutOf(cfg, 15000),
      label: 'Deepgram 流式连接',
      secrets: [key],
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
      if (flux) handleFlux(message);
      else handleNova(message);
    });
    ws.on('error', (err) => {
      emitError(new VoiceError(CODES.FAILED, `Deepgram 流式连接中断：${scrub(err && err.message, [key])}`));
    });
    ws.on('close', (code, reason) => {
      if (finished || cancelled || failed) return;
      const detail = scrub(reason ? reason.toString('utf8') : '', [key]);
      emitError(new VoiceError(CODES.UNAVAILABLE, `Deepgram 流式连接被关闭（${code}${detail ? `：${detail}` : ''}）`));
    });
    for (const chunk of pending.splice(0)) ws.send(chunk);
    pendingBytes = 0;
    return true;
  })();

  // readyPromise 的错误交给 onError 收口；push/finish 仍可安全调用。
  readyPromise.catch((err) => {
    if (cancelled) return;
    emitError(err instanceof VoiceError ? err : new VoiceError(CODES.FAILED, scrub(err && err.message, [key])));
  });

  return {
    ready: readyPromise,
    push(pcm) {
      if (cancelled || failed || finished) return;
      if (!pcm || !pcm.length) return;
      const chunk = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm);
      if (ws && ws.readyState === 1) {
        ws.send(chunk);
        return;
      }
      if (pendingBytes + chunk.length > PENDING_LIMIT) return; // 连不上就别无限攒内存
      pending.push(chunk);
      pendingBytes += chunk.length;
    },
    async finish() {
      if (finished) return;
      finished = true;
      try {
        await readyPromise;
      } catch {
        return; // 连接没建起来，错误已经发过
      }
      if (!ws) return;
      try {
        ws.send(JSON.stringify({ type: 'CloseStream' }));
      } catch {
        // 连接已断
      }
      await waitForClose(ws, timeoutOf(cfg, 5000), signal);
      await closeWs(ws);
    },
    async cancel() {
      if (cancelled) return;
      cancelled = true;
      finished = true;
      pending.length = 0;
      if (ws) {
        try {
          ws.terminate();
        } catch {
          // 已经断了
        }
      }
    },
    /** 测试与网关都用不到，仅排障时看连接状态。 */
    get socket() {
      return ws;
    },
  };
}

module.exports = {
  id: 'deepgram',
  name: 'Deepgram',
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
