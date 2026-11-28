// Azure AI Speech 适配器：整段走短音频 REST（Ocp-Apim-Subscription-Key），
// 流式走连续识别 WebSocket（先 issueToken 换 Bearer，再按 Speech SDK 的 2 字节头 + 头字段 + PCM 帧发送）。
'use strict';

const { randomUUID } = require('node:crypto');

const {
  CODES,
  VoiceError,
  httpRequest,
  httpJson,
  openWs,
  baseLang,
  localeOf,
  safeLog,
  backoff,
  scrub,
  closeWs,
} = require('./_common');

const DEFAULT_REGION = 'eastasia';
const SAMPLE_RATE = 16000;

const LOCALES = {
  zh: 'zh-CN',
  en: 'en-US',
  ja: 'ja-JP',
  ko: 'ko-KR',
  es: 'es-ES',
  fr: 'fr-FR',
  de: 'de-DE',
  it: 'it-IT',
  pt: 'pt-BR',
  ru: 'ru-RU',
  ar: 'ar-SA',
  hi: 'hi-IN',
  nl: 'nl-NL',
  pl: 'pl-PL',
  tr: 'tr-TR',
  uk: 'uk-UA',
  vi: 'vi-VN',
  th: 'th-TH',
  id: 'id-ID',
  sv: 'sv-SE',
  da: 'da-DK',
  no: 'nb-NO',
  fi: 'fi-FI',
  cs: 'cs-CZ',
  el: 'el-GR',
  he: 'he-IL',
  hu: 'hu-HU',
  ro: 'ro-RO',
  sk: 'sk-SK',
  bg: 'bg-BG',
  ca: 'ca-ES',
  ms: 'ms-MY',
};

// 短音频整段接口必须指定语言；自动语种检测只在连续识别里按候选语言做，所以这里不写 'auto'。
const LANGUAGES = Object.keys(LOCALES);

const CONFIG_FIELDS = [
  { key: 'apiKey', label: '订阅密钥', secret: true, required: true },
  { key: 'region', label: '区域（如 eastasia / eastus）', secret: false, required: false, placeholder: DEFAULT_REGION },
  { key: 'baseUrl', label: '识别地址（可选）', secret: false, required: false, placeholder: '' },
  { key: 'tokenUrl', label: '令牌地址（可选）', secret: false, required: false, placeholder: '' },
  { key: 'wsUrl', label: '流式地址（可选）', secret: false, required: false, placeholder: '' },
  { key: 'lidLocales', label: '自动语种候选（逗号分隔，可选）', secret: false, required: false, placeholder: 'zh-CN,en-US,ja-JP' },
];

function keyOf(config) {
  return String((config && config.apiKey) || '').trim();
}

function regionOf(config) {
  return String((config && config.region) || DEFAULT_REGION).trim();
}

function trimSlash(value) {
  return String(value || '').replace(/\/+$/, '');
}

function baseUrlOf(config) {
  return trimSlash((config && config.baseUrl) || `https://${regionOf(config)}.stt.speech.microsoft.com`);
}

function tokenUrlOf(config) {
  return trimSlash((config && config.tokenUrl) || `https://${regionOf(config)}.api.cognitive.microsoft.com`);
}

function wsUrlOf(config) {
  return trimSlash((config && config.wsUrl) || `wss://${regionOf(config)}.stt.speech.microsoft.com`);
}

function timeoutOf(config, fallback) {
  const value = Number(config && config.timeoutMs);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function ready(config) {
  return Boolean(keyOf(config));
}

function localeFor(lang) {
  const value = String(lang || '').trim();
  if (!value || baseLang(value) === 'auto') return 'auto';
  // 允许直接写 zh-CN 这类完整语言码。
  if (/^[a-z]{2}-[A-Z]{2}$/.test(value)) return value;
  return localeOf(value, LOCALES);
}

/** 整段：短音频 REST，返回 RecognitionStatus + DisplayText。 */
async function transcribe({ config, audio, hints, signal, log } = {}) {
  const cfg = config || {};
  const key = keyOf(cfg);
  if (!key) throw new VoiceError(CODES.UNAVAILABLE, 'Azure 未配置订阅密钥');
  if (!audio || !audio.length) throw new VoiceError(CODES.INVALID_AUDIO, 'Azure 收到空音频');
  const locale = localeFor(hints && hints.lang);
  if (locale === 'auto') {
    throw new VoiceError(CODES.UNAVAILABLE, 'Azure 整段识别必须指定语言（短音频接口不支持自动语种检测）');
  }

  const params = new URLSearchParams({ language: locale, format: 'detailed' });
  safeLog(log, `Azure 整段识别：locale=${locale} bytes=${audio.length}`);
  const res = await httpJson(`${baseUrlOf(cfg)}/speech/recognition/conversation/cognitiveservices/v1?${params.toString()}`, {
    headers: {
      'Ocp-Apim-Subscription-Key': key,
      'content-type': 'audio/wav; codec=audio/wav; samplerate=16000',
      accept: 'application/json',
    },
    body: audio,
    timeoutMs: timeoutOf(cfg, 60000),
    label: 'Azure 识别',
    secrets: [key],
    signal,
  });

  const body = res.json || {};
  const status = String(body.RecognitionStatus || '');
  if (status === 'Success') {
    const best = (body.NBest && body.NBest[0]) || {};
    const text = String(body.DisplayText || best.Display || '').trim();
    if (!text) throw new VoiceError(CODES.INVALID_AUDIO, 'Azure 没有识别到语音内容');
    return { text };
  }
  if (status === 'NoMatch' || status === 'InitialSilenceTimeout' || status === 'BabbleTimeout') {
    throw new VoiceError(CODES.INVALID_AUDIO, `Azure 未识别到有效语音（${status}）`);
  }
  if (status === 'Error' || status === 'ServiceTimeout') {
    throw new VoiceError(status === 'ServiceTimeout' ? CODES.TIMEOUT : CODES.FAILED, `Azure 识别失败（${status}）`);
  }
  throw new VoiceError(CODES.FAILED, `Azure 识别返回未知状态（${status || '空'}）`);
}

/** 连续识别：issueToken → WS → speech.config → Path:audio 帧 → Path:turn.end。 */
function stream({ config, hints, signal, onPartial, onFinal, onError } = {}) {
  const cfg = config || {};
  const key = keyOf(cfg);
  const locale = localeFor(hints && hints.lang);
  const requestId = randomUUID();
  const lidLocales = lidCandidates(cfg);

  let ws = null;
  let finished = false;
  let cancelled = false;
  let failed = false;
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

  async function fetchToken() {
    const res = await httpRequest(`${tokenUrlOf(cfg)}/sts/v1.0/issueToken`, {
      headers: { 'Ocp-Apim-Subscription-Key': key },
      timeoutMs: timeoutOf(cfg, 15000),
      label: 'Azure 换取令牌',
      secrets: [key],
      signal,
    });
    if (res.status < 200 || res.status >= 300) {
      const detail = scrub(res.text || '', [key]);
      const code = res.status === 401 || res.status === 403 ? CODES.UNAVAILABLE : res.status === 429 ? CODES.RATE_LIMITED : CODES.FAILED;
      throw new VoiceError(code, `Azure 换取令牌失败（HTTP ${res.status}${detail ? `：${detail}` : ''}）`);
    }
    const token = String(res.text || '').trim();
    if (!token) throw new VoiceError(CODES.UNAVAILABLE, 'Azure 没有返回访问令牌');
    return token;
  }

  function speechConfig() {
    if (locale !== 'auto' || !lidLocales.length) return null;
    return {
      context: {
        system: {
          languageIdentification: {
            candidateLocales: lidLocales,
            mode: 'DetectContinuous',
          },
        },
      },
    };
  }

  function parseTextFrame(raw) {
    const index = raw.indexOf('\r\n\r\n');
    const headerText = index >= 0 ? raw.slice(0, index) : raw;
    const body = index >= 0 ? raw.slice(index + 4) : '';
    const headers = {};
    for (const line of headerText.split('\r\n')) {
      const at = line.indexOf(':');
      if (at <= 0) continue;
      headers[line.slice(0, at).trim()] = line.slice(at + 1).trim();
    }
    let json = null;
    if (body) {
      try {
        json = JSON.parse(body);
      } catch {
        json = null;
      }
    }
    return { path: headers.Path || headers.path || '', json };
  }

  function handleText(raw) {
    const { path, json } = parseTextFrame(raw);
    if (path === 'speech.hypothesis') {
      emitPartial(json && json.DisplayText);
      return;
    }
    if (path === 'speech.phrase') {
      if (!json) return;
      const status = String(json.RecognitionStatus || '');
      if (status === 'Success') {
        const best = (json.NBest && json.NBest[0]) || {};
        emitFinal(json.DisplayText || best.Display || '');
      } else if (status === 'Error') {
        emitError(new VoiceError(CODES.FAILED, `Azure 流式识别失败：${scrub(json.DisplayText || '未知错误', [key])}`));
      }
      return;
    }
    if (path === 'speech.config') return;
    if (path === 'turn.end') {
      ended = true;
      return;
    }
  }

  const readyPromise = (async () => {
    if (!key) throw new VoiceError(CODES.UNAVAILABLE, 'Azure 未配置订阅密钥');
    if (signal && signal.aborted) throw new VoiceError(CODES.CANCELLED, 'Azure 流式已取消', { cancelled: true });
    const token = await fetchToken();
    if (locale === 'auto' && !lidLocales.length) {
      throw new VoiceError(CODES.UNAVAILABLE, 'Azure 自动语种检测需要配置候选语言（lidLocales）');
    }
    const params = new URLSearchParams(locale === 'auto' ? {} : { language: locale });
    ws = await openWs(`${wsUrlOf(cfg)}/speech/recognition/conversation/cognitiveservices/v1?${params.toString()}`, {
      headers: {
        authorization: `Bearer ${token}`,
        'x-timestamp': new Date().toISOString(),
        'x-requestid': requestId,
      },
      signal,
      timeoutMs: timeoutOf(cfg, 15000),
      label: 'Azure 流式连接',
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
      handleText(data.toString('utf8'));
    });
    ws.on('error', (err) => {
      emitError(new VoiceError(CODES.FAILED, `Azure 流式连接中断：${scrub(err && err.message, [key])}`));
    });
    ws.on('close', (code, reason) => {
      if (cancelled || failed || finished) return;
      const detail = scrub(reason ? reason.toString('utf8') : '', [key]);
      emitError(new VoiceError(CODES.UNAVAILABLE, `Azure 流式连接被关闭（${code}${detail ? `：${detail}` : ''}）`));
    });

    const configMessage = speechConfig();
    if (configMessage) sendText(ws, requestId, 'speech.config', JSON.stringify(configMessage));
    for (const chunk of pending.splice(0)) ws.send(chunk);
    pendingBytes = 0;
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
      const frame = azureBinaryFrame('audio', requestId, chunk);
      if (ws && ws.readyState === 1) {
        ws.send(frame);
        return;
      }
      if (pendingBytes + frame.length > PENDING_LIMIT) return;
      pending.push(frame);
      pendingBytes += frame.length;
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
        ws.send(azureTextFrame('turn.end', requestId, ''));
      } catch {
        return;
      }
      // 服务端回 turn.end 表示这一轮音频处理完了，客户端接着主动关连接（Speech SDK 也是这个顺序）。
      const deadline = Date.now() + timeoutOf(cfg, 1500);
      while (!ended && Date.now() < deadline) {
        await backoff(25, signal).catch(() => {});
      }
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

/** 候选语言：配置 lidLocales（逗号分隔，可写 zh-CN 或 zh）→ 默认中英日韩等常用集合。 */
function lidCandidates(config) {
  const raw = String((config && config.lidLocales) || '').trim();
  if (raw) {
    return raw
      .split(',')
      .map((item) => localeFor(item.trim()))
      .filter((item) => item && item !== 'auto');
  }
  return ['zh-CN', 'en-US', 'ja-JP', 'ko-KR', 'es-ES', 'fr-FR', 'de-DE'];
}

function sendText(ws, requestId, path, body) {
  ws.send(azureTextFrame(path, requestId, body));
}

/** 文本帧：Path/X-RequestId 等头按 CRLF 拼，空行后是 JSON 正文。 */
function azureTextFrame(path, requestId, body) {
  const headers = ['Path:' + path, 'X-RequestId:' + requestId, 'Content-Type:application/json; charset=utf-8'].join('\r\n');
  return `${headers}\r\n\r\n${body || ''}`;
}

/** 二进制帧：2 字节大端头长度 + 头字段（Path/X-RequestId CRLF）+ PCM。 */
function azureBinaryFrame(path, requestId, payload) {
  const headerBytes = Buffer.from(`Path:${path}\r\nX-RequestId:${requestId}\r\n`, 'utf8');
  const length = Buffer.alloc(2);
  length.writeUInt16BE(headerBytes.length, 0);
  return Buffer.concat([length, headerBytes, payload]);
}

module.exports = {
  id: 'azure',
  name: 'Azure AI Speech',
  kind: 'intl',
  batch: true,
  streaming: true,
  languages: LANGUAGES,
  hotwords: false,
  maxSeconds: 60,
  maxBytes: 10 * 1024 * 1024,
  configFields: CONFIG_FIELDS,
  ready,
  transcribe,
  stream,
};
