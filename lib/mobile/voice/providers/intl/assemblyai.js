// AssemblyAI 适配器：整段走 REST（upload → transcript → 轮询），流式走 Universal-Streaming（/v3/ws）。
// 鉴权：Authorization 头直接放 API key（没有 Bearer 前缀）。流式结果是 Turn 事件，end_of_turn 才是终稿。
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
  backoff,
  closeWs,
  waitForClose,
} = require('./_common');

const DEFAULT_BASE_URL = 'https://api.assemblyai.com';
const DEFAULT_STREAM_URL = 'wss://streaming.assemblyai.com/v3/ws';
const DEFAULT_MODEL = 'universal-streaming-english';
const SAMPLE_RATE = 16000;

const LANGUAGES = [
  'en', 'es', 'fr', 'de', 'it', 'pt', 'nl', 'hi', 'ja', 'zh', 'ko',
  'ru', 'pl', 'tr', 'uk', 'vi', 'id', 'th', 'ar', 'he', 'fa', 'ur',
  'auto',
];

const CONFIG_FIELDS = [
  { key: 'apiKey', label: 'API Key', secret: true, required: true },
  {
    key: 'model',
    type: 'select',
    label: '流式模型',
    secret: false,
    required: false,
    default: DEFAULT_MODEL,
    options: ['universal-streaming-english', 'universal-streaming-multilingual', 'assemblyai-stt-3-7-realtime-agent'],
  },
  { key: 'baseUrl', label: 'API 地址（可选）', secret: false, required: false, placeholder: DEFAULT_BASE_URL },
  { key: 'streamUrl', label: '流式地址（可选）', secret: false, required: false, placeholder: DEFAULT_STREAM_URL },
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

function baseUrlOf(config) {
  return trimSlash((config && config.baseUrl) || DEFAULT_BASE_URL);
}

function streamUrlOf(config) {
  return trimSlash((config && config.streamUrl) || DEFAULT_STREAM_URL);
}

function timeoutOf(config, fallback) {
  const value = Number(config && config.timeoutMs);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function ready(config) {
  return Boolean(keyOf(config));
}

/** 上传 + 建任务 + 轮询；AssemblyAI 的整段是异步任务接口。 */
async function transcribe({ config, audio, hints, signal, log } = {}) {
  const cfg = config || {};
  const key = keyOf(cfg);
  if (!key) throw new VoiceError(CODES.UNAVAILABLE, 'AssemblyAI 未配置 API Key');
  if (!audio || !audio.length) throw new VoiceError(CODES.INVALID_AUDIO, 'AssemblyAI 收到空音频');

  const lang = baseLang(hints && hints.lang);
  const hotwords = cleanHotwords(hints && hints.hotwords);
  const timeoutMs = timeoutOf(cfg, 90000);

  safeLog(log, `AssemblyAI 整段识别：lang=${lang} hotwords=${hotwords.length} bytes=${audio.length}`);
  const upload = await httpJson(`${baseUrlOf(cfg)}/v2/upload`, {
    headers: { authorization: key, 'content-type': 'application/octet-stream' },
    body: audio,
    timeoutMs: Math.min(timeoutMs, 60000),
    label: 'AssemblyAI 音频上传',
    secrets: [key],
    signal,
  });
  const uploadUrl = upload.json && upload.json.upload_url;
  if (!uploadUrl) throw new VoiceError(CODES.FAILED, 'AssemblyAI 上传没有返回音频地址');

  const payload = {
    audio_url: uploadUrl,
    punctuate: true,
    format_text: true,
  };
  if (lang === 'auto') payload.language_detection = true;
  else payload.language_code = lang;
  if (hotwords.length) payload.keyterms_prompt = hotwords;

  const created = await httpJson(`${baseUrlOf(cfg)}/v2/transcript`, {
    headers: { authorization: key, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    timeoutMs: 30000,
    label: 'AssemblyAI 建立识别任务',
    secrets: [key],
    signal,
  });
  const transcriptId = created.json && created.json.id;
  if (!transcriptId) throw new VoiceError(CODES.FAILED, 'AssemblyAI 没有返回任务 id');

  const deadline = Date.now() + timeoutMs;
  const pollMs = Math.max(200, Math.min(5000, Number(cfg.pollMs) || 500));
  for (;;) {
    const res = await httpJson(`${baseUrlOf(cfg)}/v2/transcript/${encodeURIComponent(transcriptId)}`, {
      method: 'GET',
      headers: { authorization: key },
      timeoutMs: 30000,
      label: 'AssemblyAI 查询识别结果',
      secrets: [key],
      signal,
    });
    const body = res.json || {};
    if (body.status === 'completed') {
      const text = String(body.text || '').trim();
      if (!text) throw new VoiceError(CODES.INVALID_AUDIO, 'AssemblyAI 没有识别到语音内容');
      const durationMs = Number.isFinite(Number(body.audio_duration)) ? Math.round(Number(body.audio_duration) * 1000) : undefined;
      return { text, lang: body.language_code ? baseLang(body.language_code) : undefined, durationMs };
    }
    if (body.status === 'error') {
      throw new VoiceError(CODES.FAILED, `AssemblyAI 识别失败：${scrub(body.error || '未知错误', [key])}`);
    }
    if (Date.now() > deadline) throw new VoiceError(CODES.TIMEOUT, 'AssemblyAI 识别超时');
    await backoff(pollMs, signal);
  }
}

/** 流式：Universal-Streaming V3；Begin/Turn/SpeechStarted/Termination。 */
function stream({ config, hints, signal, onPartial, onFinal, onError } = {}) {
  const cfg = config || {};
  const key = keyOf(cfg);
  const model = modelOf(cfg);
  const lang = baseLang(hints && hints.lang);
  const hotwords = cleanHotwords(hints && hints.hotwords, { max: 30 });

  let ws = null;
  let finished = false;
  let cancelled = false;
  let failed = false;
  let terminated = false;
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

  function buildStreamUrl() {
    const params = new URLSearchParams();
    params.set('sample_rate', String(SAMPLE_RATE));
    params.set('encoding', 'pcm_s16le');
    params.set('speech_model', model);
    params.set('format_turns', 'true');
    if (lang !== 'auto') params.set('language_code', lang);
    // 热词通过 keyterms_prompt 连接参数传；多语言流式模型才吃英文以外的词。
    if (hotwords.length) params.set('keyterms_prompt', hotwords.join(','));
    return `${streamUrlOf(cfg)}?${params.toString()}`;
  }

  function handleMessage(message) {
    const type = message.type;
    if (type === 'Turn') {
      const text = message.transcript || '';
      if (message.end_of_turn) emitFinal(text);
      else emitPartial(text);
      return;
    }
    if (type === 'Error') {
      const code = Number(message.error_code) || 0;
      const mapped = code >= 4000 ? CODES.UNAVAILABLE : CODES.FAILED;
      emitError(new VoiceError(mapped, `AssemblyAI 流式错误（${code}）：${scrub(message.error || '未知错误', [key])}`));
      return;
    }
    if (type === 'Termination') {
      terminated = true;
      return;
    }
    // Begin / SpeechStarted / Heartbeat 不需要处理
  }

  const readyPromise = (async () => {
    if (!key) throw new VoiceError(CODES.UNAVAILABLE, 'AssemblyAI 未配置 API Key');
    if (signal && signal.aborted) throw new VoiceError(CODES.CANCELLED, 'AssemblyAI 流式已取消', { cancelled: true });
    ws = await openWs(buildStreamUrl(), {
      headers: { authorization: key },
      signal,
      timeoutMs: timeoutOf(cfg, 15000),
      label: 'AssemblyAI 流式连接',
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
      handleMessage(message);
    });
    ws.on('error', (err) => {
      emitError(new VoiceError(CODES.FAILED, `AssemblyAI 流式连接中断：${scrub(err && err.message, [key])}`));
    });
    ws.on('close', (code, reason) => {
      if (canceledOrDone()) return;
      if (terminated) return;
      const detail = scrub(reason ? reason.toString('utf8') : '', [key]);
      emitError(new VoiceError(CODES.UNAVAILABLE, `AssemblyAI 流式连接被关闭（${code}${detail ? `：${detail}` : ''}）`));
    });
    for (const chunk of pending.splice(0)) ws.send(chunk);
    pendingBytes = 0;
    return true;
  })();

  function canceledOrDone() {
    return cancelled || failed || finished;
  }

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
      if (pendingBytes + chunk.length > PENDING_LIMIT) return;
      pending.push(chunk);
      pendingBytes += chunk.length;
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
      try {
        ws.send(JSON.stringify({ type: 'Terminate' }));
      } catch {
        return;
      }
      // Terminate 之后还要继续读，直到 Termination，否则最后一段终稿会丢。
      await waitForClose(ws, timeoutOf(cfg, 8000), signal);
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
    get socket() {
      return ws;
    },
  };
}

module.exports = {
  id: 'assemblyai',
  name: 'AssemblyAI',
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
