// Speechmatics 适配器：整段走 Batch jobs REST（multipart + 轮询 + json-v2 转写稿），
// 流式走 Realtime v2 WebSocket（StartRecognition → 音频帧 → EndOfStream）。鉴权都是 Authorization: Bearer。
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

const DEFAULT_BASE_URL = 'https://asr.api.speechmatics.com';
const DEFAULT_WS_URL = 'wss://eu2.rt.speechmatics.com/v2';
const SAMPLE_RATE = 16000;

const LANGUAGES = [
  'en', 'zh', 'ja', 'ko', 'es', 'fr', 'de', 'it', 'pt', 'nl', 'hi',
  'ru', 'pl', 'tr', 'uk', 'vi', 'id', 'th', 'ar', 'he', 'fa', 'ur',
  'sv', 'da', 'no', 'fi', 'cs', 'el', 'hu', 'ro', 'sk', 'bg',
  'auto',
];

const CONFIG_FIELDS = [
  { key: 'apiKey', label: 'API Key', secret: true, required: true },
  { key: 'baseUrl', label: 'API 地址（可选）', secret: false, required: false, placeholder: DEFAULT_BASE_URL },
  { key: 'wsUrl', label: '流式地址（可选）', secret: false, required: false, placeholder: DEFAULT_WS_URL },
  {
    key: 'operatingPoint',
    type: 'select',
    label: '实时精度',
    secret: false,
    required: false,
    default: 'enhanced',
    options: ['enhanced', 'standard'],
  },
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

function operatingPointOf(config) {
  const value = String((config && config.operatingPoint) || 'enhanced').trim();
  return value === 'standard' ? 'standard' : 'enhanced';
}

function timeoutOf(config, fallback) {
  const value = Number(config && config.timeoutMs);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function ready(config) {
  return Boolean(keyOf(config));
}

const CJK = '[\\u3400-\\u9fff\\uf900-\\ufaff\\u3040-\\u30ff\\uac00-\\ud7af]';

/** json-v2 的 results 是词/标点序列：拉丁语按空格拼，中日韩之间不留空格，标点前不留空格。 */
function joinResults(results) {
  if (!Array.isArray(results)) return '';
  const parts = [];
  for (const item of results) {
    const alternative = (item && item.alternatives && item.alternatives[0]) || {};
    const content = String(alternative.content || '');
    if (content) parts.push(content);
  }
  let text = parts.join(' ');
  text = text.replace(new RegExp(`(${CJK})\\s+(${CJK})`, 'g'), '$1$2');
  text = text.replace(/\s+([.,!?;:，。！？；：、）】》”’])/g, '$1');
  text = text.replace(/([（【《“‘])\s+/g, '$1');
  return text.trim();
}

/** 整段：建 job → 轮询 → 取 json-v2 转写稿。 */
async function transcribe({ config, audio, hints, signal, log } = {}) {
  const cfg = config || {};
  const key = keyOf(cfg);
  if (!key) throw new VoiceError(CODES.UNAVAILABLE, 'Speechmatics 未配置 API Key');
  if (!audio || !audio.length) throw new VoiceError(CODES.INVALID_AUDIO, 'Speechmatics 收到空音频');

  const lang = baseLang(hints && hints.lang);
  const hotwords = cleanHotwords(hints && hints.hotwords);
  const jobConfig = {
    type: 'transcription',
    transcription_config: {
      language: lang,
      operating_point: operatingPointOf(cfg),
      enable_partials: false,
    },
  };
  if (hotwords.length) jobConfig.transcription_config.additional_vocab = hotwords.map((content) => ({ content }));

  const form = new FormData();
  form.append('config', JSON.stringify(jobConfig));
  form.append('data_file', new Blob([audio], { type: 'audio/wav' }), 'audio.wav');

  safeLog(log, `Speechmatics 整段识别：lang=${lang} hotwords=${hotwords.length} bytes=${audio.length}`);
  const created = await httpJson(`${baseUrlOf(cfg)}/v2/jobs`, {
    headers: { authorization: `Bearer ${key}` },
    body: form,
    timeoutMs: timeoutOf(cfg, 60000),
    label: 'Speechmatics 建立任务',
    secrets: [key],
    signal,
  });
  const jobId = created.json && created.json.id;
  if (!jobId) throw new VoiceError(CODES.FAILED, 'Speechmatics 没有返回任务 id');

  const timeoutMs = timeoutOf(cfg, 120000);
  const pollMs = Math.max(250, Math.min(5000, Number(cfg.pollMs) || 500));
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const res = await httpJson(`${baseUrlOf(cfg)}/v2/jobs/${encodeURIComponent(jobId)}`, {
      method: 'GET',
      headers: { authorization: `Bearer ${key}` },
      timeoutMs: 30000,
      label: 'Speechmatics 查询任务',
      secrets: [key],
      signal,
    });
    const body = res.json || {};
    const job = body.job || body;
    const status = String(job.status || '');
    if (status === 'done') {
      if (Array.isArray(job.errors) && job.errors.length) {
        throw new VoiceError(CODES.FAILED, `Speechmatics 任务失败：${scrub(job.errors[0].message || job.errors[0].type || '未知错误', [key])}`);
      }
      break;
    }
    if (status === 'rejected' || status === 'failed' || status === 'expired') {
      const detail = Array.isArray(job.errors) && job.errors.length ? job.errors[0].message || job.errors[0].type : status;
      throw new VoiceError(CODES.FAILED, `Speechmatics 任务失败：${scrub(detail, [key])}`);
    }
    if (Date.now() > deadline) throw new VoiceError(CODES.TIMEOUT, 'Speechmatics 任务超时');
    await backoff(pollMs, signal);
  }

  const transcript = await httpJson(`${baseUrlOf(cfg)}/v2/jobs/${encodeURIComponent(jobId)}/transcript?format=json-v2`, {
    method: 'GET',
    headers: { authorization: `Bearer ${key}` },
    timeoutMs: 30000,
    label: 'Speechmatics 取转写稿',
    secrets: [key],
    signal,
  });
  const text = joinResults(transcript.json && transcript.json.results);
  if (!text) throw new VoiceError(CODES.INVALID_AUDIO, 'Speechmatics 没有识别到语音内容');
  const detected = transcript.json && transcript.json.metadata && transcript.json.metadata.language;
  return { text, lang: detected ? baseLang(detected) : undefined };
}

/** 流式：Realtime v2；服务端只认 StartRecognition 之后的音频。 */
function stream({ config, hints, signal, onPartial, onFinal, onError } = {}) {
  const cfg = config || {};
  const key = keyOf(cfg);
  const lang = baseLang(hints && hints.lang);
  const hotwords = cleanHotwords(hints && hints.hotwords);

  let ws = null;
  let finished = false;
  let cancelled = false;
  let failed = false;
  let started = false;
  let ended = false;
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

  function startPayload() {
    const transcriptionConfig = {
      language: lang,
      operating_point: operatingPointOf(cfg),
      enable_partials: true,
      max_delay: 1.0,
      enable_entities: true,
    };
    if (hotwords.length) transcriptionConfig.additional_vocab = hotwords.map((content) => ({ content }));
    return {
      message: 'StartRecognition',
      audio_format: { type: 'raw', encoding: 'pcm_s16le', sample_rate: SAMPLE_RATE },
      transcription_config: transcriptionConfig,
    };
  }

  function handleMessage(message) {
    if (!message || typeof message !== 'object') return;
    switch (message.message) {
      case 'RecognitionStarted':
        started = true;
        // RecognitionStarted 之前收到的帧先在本地攒着，连上后一次补发。
        if (ws && ws.readyState === 1) {
          for (const chunk of pending.splice(0)) ws.send(chunk);
          pendingBytes = 0;
        }
        return;
      case 'AddPartialTranscript':
        emitPartial(joinResults(message.results));
        return;
      case 'AddTranscript':
        emitFinal(joinResults(message.results));
        return;
      case 'EndOfTranscript':
        ended = true;
        return;
      case 'Warning':
        return;
      case 'Error': {
        const type = String((message.type || (message.reason && message.reason.type) || ''));
        const mapped = /auth|key|forbidden|unauthor/i.test(type) ? CODES.UNAVAILABLE : CODES.FAILED;
        const detail = message.reason ? message.reason.description || message.reason.type : message.message;
        emitError(new VoiceError(mapped, `Speechmatics 流式错误：${scrub(detail || type || '未知错误', [key])}`));
        return;
      }
      default:
    }
  }

  const readyPromise = (async () => {
    if (!key) throw new VoiceError(CODES.UNAVAILABLE, 'Speechmatics 未配置 API Key');
    if (signal && signal.aborted) throw new VoiceError(CODES.CANCELLED, 'Speechmatics 流式已取消', { cancelled: true });
    ws = await openWs(wsUrlOf(cfg), {
      headers: { authorization: `Bearer ${key}` },
      signal,
      timeoutMs: timeoutOf(cfg, 15000),
      label: 'Speechmatics 流式连接',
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
      emitError(new VoiceError(CODES.FAILED, `Speechmatics 流式连接中断：${scrub(err && err.message, [key])}`));
    });
    ws.on('close', (code, reason) => {
      if (cancelled || failed || finished) return;
      const detail = scrub(reason ? reason.toString('utf8') : '', [key]);
      emitError(new VoiceError(CODES.UNAVAILABLE, `Speechmatics 流式连接被关闭（${code}${detail ? `：${detail}` : ''}）`));
    });
    ws.send(JSON.stringify(startPayload()));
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
      const chunk = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm);
      if (started && ws && ws.readyState === 1) {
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
        ws.send(JSON.stringify({ message: 'EndOfStream' }));
      } catch {
        return;
      }
      // 等服务端回 EndOfTranscript 再 CloseStream；超时就直接关。
      const timeoutMs = timeoutOf(cfg, 8000);
      const deadline = Date.now() + timeoutMs;
      while (!ended && Date.now() < deadline) {
        try {
          await backoff(50, signal);
        } catch {
          break; // 取消 / 超时：不再等 EndOfTranscript
        }
      }
      try {
        ws.send(JSON.stringify({ message: 'CloseStream' }));
      } catch {
        // 已经断了
      }
      await waitForClose(ws, 1000, signal);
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
  id: 'speechmatics',
  name: 'Speechmatics',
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
