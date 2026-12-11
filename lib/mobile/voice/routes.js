// 2026-12-11：加 /voice/note（语音消息：整段落会话目录 + 转写，实现在 note.js）。
// 2026-12-06：加 /voice/speak 朗读接口（委托宿主 textToSpeech，回 WAV）与能力探测口。
// 2026-11-29：加 /voice/lexicon/learn 自动学习词库接口（把用户内容整理后写电脑侧）。
// 2026-11-28：语音网关的三条移动路由 + 面板配置口的接线（实现全在 voice/ 里，本文件只转 HTTP）。
'use strict';

/**
 * 语音入口的 HTTP / WS 网关层：
 *
 *  - `GET  /api/mobile/v1/voice/capabilities`：能力表（含 `limits`）；
 *  - `POST /api/mobile/v1/voice/transcribe`：整段。主路是 JSON（`{audio:<base64 WAV>, format, lang}`，
 *    因为 E2EE v2 信封只承载 JSON 字符串体）；本机调试也接受 `Content-Type: audio/wav` 的裸字节；
 *  - `WS   /api/mobile/v1/voice/stream`：流式升级路由（见 `stream.js`）；
 *  - `GET|POST /api/relay/voice/config`：插件面板的语音页（见 `panel-api.js`）。
 *
 * 本文件不做任何业务判断：参数从 query / header / body 取出来，交给网关；错误按契约映射成
 * HTTP 状态与 `{ ok:false, error:{ code, message } }`。手机只认 `code` 分支。
 */

const { sendJson, readJsonBody, readRawBody } = require('../../shared/http-util.js');
const protocol = require('./protocol.js');
const { voiceGatewayFor, noteContext } = require('./runtime.js');
const { GLOBAL_MAX_BYTES } = require('./gateway.js');
const { createVoiceStreamService } = require('./stream.js');
const panelApi = require('./panel-api.js');
const { lexiconStore } = require('./lexicon-store.js');
const lexiconModule = require('./lexicon.js');
const { cwdOf } = require('../session-cwd.js');
const speak = require('./speak.js');
const note = require('./note.js');
const { Readable } = require('node:stream');
const { chunksHeaders, pipeEncrypted } = require('../../shared/e2ee-chunks.js');

const { VOICE_ERRORS, voiceError, httpStatusOf, errorPayload } = protocol;

// 请求体的共通读取件（JSON 判定、base64 解码、体积上限）单独一份：note.js 也要用，
// 两边互相 require 就成环。这里只转引，实现见 `request-body.js`。
const {
  MAX_WAV_BODY,
  MAX_JSON_VOICE_BODY,
  headerOf,
  isJsonBody,
  decodeBase64Audio,
} = require('./request-body.js');
/** 已经扫过工作区术语的目录：每个目录一个进程只扫一次，避免每句听写都扫盘（性能）。 */
const minedCwds = new Set();

function log(...args) {
  try { console.warn('[dsh-mobile-plugin] [voice]', ...args) } catch { /* 日志不反噬 */ }
}

/** `format` 只能缺省或与协议口径一致；报了别的值就拒，别指望适配器替我们换算。 */
function formatErrorOf(format) {
  if (format === undefined || format === null) return null;
  if (typeof format !== 'object' || Array.isArray(format)) {
    return voiceError(VOICE_ERRORS.INVALID_AUDIO, 'format 必须是 { rate, bits, channels }');
  }
  const rate = Number(format.rate ?? protocol.SAMPLE_RATE);
  const bits = Number(format.bits ?? protocol.BITS_PER_SAMPLE);
  const channels = Number(format.channels ?? protocol.CHANNELS);
  if (rate !== protocol.SAMPLE_RATE || bits !== protocol.BITS_PER_SAMPLE || channels !== protocol.CHANNELS) {
    return voiceError(VOICE_ERRORS.INVALID_AUDIO, `音频格式必须是 ${protocol.SAMPLE_RATE} Hz / ${protocol.BITS_PER_SAMPLE}-bit / 单声道`);
  }
  return null;
}

/**
 * 读整段请求：JSON 主路（契约 §2）或裸 WAV（本机调试）。
 * 回 `{ ok:true, audio, lang }` 或 `{ ok:false, error }`。
 */
async function readTranscribeBody(req, queryLang) {
  if (!isJsonBody(req)) {
    let raw;
    try {
      raw = await readRawBody(req, MAX_WAV_BODY);
    } catch {
      raw = null;
    }
    if (raw === null) {
      return { ok: false, error: voiceError(VOICE_ERRORS.TOO_LARGE, `音频超过上限（${Math.floor(GLOBAL_MAX_BYTES / 1024 / 1024)} MiB）`) };
    }
    if (!Buffer.isBuffer(raw) || raw.length === 0) {
      return { ok: false, error: voiceError(VOICE_ERRORS.INVALID_AUDIO, '请求体里没有音频字节') };
    }
    return { ok: true, audio: raw, lang: queryLang };
  }
  const body = await readJsonBody(req, MAX_JSON_VOICE_BODY);
  if (body === null) {
    // readJsonBody 回 null 可能是超限，也可能是非法 JSON：两种都按体积 / 格式回一句能定位的。
    return { ok: false, error: voiceError(VOICE_ERRORS.TOO_LARGE, '请求体超过上限（或不是合法 JSON）') };
  }
  const decoded = decodeBase64Audio(body && body.audio);
  if (!decoded.ok) return { ok: false, error: voiceError(decoded.code, decoded.message) };
  const formatError = formatErrorOf(body && body.format);
  if (formatError) return { ok: false, error: formatError };
  const lang = typeof body?.lang === 'string' && body.lang.trim() ? body.lang.trim() : queryLang;
  return { ok: true, audio: decoded.audio, lang };
}

/**
 * GET /voice/capabilities
 * → { ok, enabled, providers:[…], default, features, lang, limits }
 */
async function handleCapabilities(ctx, _req, res) {
  noteContext(ctx);
  let gateway;
  try {
    gateway = voiceGatewayFor(ctx);
  } catch (error) {
    return sendJson(res, 500, { ok: false, error: { code: VOICE_ERRORS.FAILED, message: '语音服务没起来' } });
  }
  return sendJson(res, 200, gateway.capabilities());
}

/**
 * GET /api/mobile/v1/voice/speak-capabilities
 * → { ok, available, voices?, reason? }：宿主是否装了朗读插件。App 据此画不画朗读按钮。
 */
async function handleSpeakCapabilities(ctx, _req, res) {
  noteContext(ctx);
  try {
    return sendJson(res, 200, { ok: true, ...speak.speakCapabilities(ctx) });
  } catch {
    return sendJson(res, 200, { ok: true, available: false, reason: '朗读能力探测失败' });
  }
}

/**
 * POST /api/mobile/v1/voice/speak  body: { text, voice? } → WAV（24kHz/16bit/mono）。
 *
 * 文本是 JSON（信封自动解），音频按请求有没有 v2 信封决定明文 / 分块密文，口径与
 * session-log 的导出一致。宿主没装朗读插件 / 合成失败都回结构化错误，不回半截音频。
 */
async function handleSpeak(ctx, req, res) {
  noteContext(ctx);
  let body;
  try {
    body = (await readJsonBody(req, 64 * 1024)) || {};
  } catch {
    return sendJson(res, 400, { ok: false, error: { code: VOICE_ERRORS.INVALID_AUDIO, message: 'body 必须是 JSON' } });
  }
  const text = body && body.text;
  const voice = body && typeof body.voice === 'string' ? body.voice : undefined;
  const service = speak.hostSpeechService(ctx);
  if (!service) {
    return sendJson(res, 503, { ok: false, error: { code: VOICE_ERRORS.PROVIDER_UNAVAILABLE, message: '宿主未安装官方朗读插件' } });
  }
  const ac = new AbortController();
  res.on('close', () => ac.abort());
  let wav;
  try {
    wav = await speak.synthesizeToWav({ service, text, voice, signal: ac.signal, log });
  } catch (error) {
    if (ac.signal.aborted) return;
    const code = error && error.code && Object.values(VOICE_ERRORS).includes(error.code) ? error.code : VOICE_ERRORS.FAILED;
    const message = error && typeof error.message === 'string' ? error.message : '朗读失败';
    return sendJson(res, protocol.httpStatusOf(code), { ok: false, error: { code, message } });
  }

  const opened = req && req.__dshE2ee;
  if (opened && opened.keys && opened.req) {
    res.writeHead(200, chunksHeaders({ 'x-dsh-content-type': 'audio/wav' }));
    await pipeEncrypted(req, res, Readable.from([wav]));
    return;
  }
  res.writeHead(200, {
    'content-type': 'audio/wav',
    'content-length': String(wav.length),
    'cache-control': 'no-store',
    'content-encoding': 'identity',
  });
  res.end(wav);
}

/**
 * POST /voice/transcribe?lang=auto|zh|…（body: WAV 字节，header: x-dsh-voice-provider 可选）
 * → { ok, text, lang?, provider, durationMs, corrected }
 */
async function handleTranscribe(ctx, req, res) {
  noteContext(ctx);
  const url = new URL(req && req.url ? req.url : '/', 'http://x');
  const providerId = headerOf(req, 'x-dsh-voice-provider') || (url.searchParams.get('provider') || '').trim();
  const queryLang = (url.searchParams.get('lang') || 'auto').trim() || 'auto';
  const read = await readTranscribeBody(req, queryLang);
  if (!read.ok) {
    return sendJson(res, httpStatusOf(read.error.code), { ok: false, error: errorPayload(read.error) });
  }
  let gateway;
  try {
    gateway = voiceGatewayFor(ctx);
  } catch {
    return sendJson(res, httpStatusOf(VOICE_ERRORS.FAILED), { ok: false, error: { code: VOICE_ERRORS.FAILED, message: '语音服务没起来' } });
  }
  try {
    const result = await gateway.transcribe({
      audio: read.audio,
      providerId: providerId || undefined,
      lang: read.lang,
      // HTTP 入口不接词库素材：契约里 body 只有 lang，热词 / 上下文留给流式 start 帧。
      hints: {},
      signal: undefined,
    });
    return sendJson(res, 200, { ok: true, ...result });
  } catch (error) {
    const payload = errorPayload(error);
    return sendJson(res, httpStatusOf(payload.code), { ok: false, error: payload });
  }
}

/**
 * POST /voice/lexicon/learn —— 自动学习词库。
 *
 * body：`{ messages?: string[], hotwords?: string[], corrections?: [{ heard, corrected }] }`。
 * `messages` 是用户实际说/发出去的内容，这里用 lexicon 的同一套关键词规则整理成热词（不搬原句、
 * 有上限）；`corrections` 是明确的「听错 → 改对」映射，优先级最高。全部写在电脑侧，不外传整份。
 * → `{ ok, hotwords, corrections }`（回条数，不回原文）。
 */
async function handleLexiconLearn(ctx, req, res) {
  noteContext(ctx);
  let body;
  try {
    body = await readJsonBody(req, 64 * 1024);
  } catch {
    return sendJson(res, 400, { ok: false, error: { code: VOICE_ERRORS.INVALID_AUDIO, message: 'body 读不出来' } });
  }
  const messages = Array.isArray(body && body.messages)
    ? body.messages.filter((item) => typeof item === 'string' && item.trim()).slice(0, 8)
    : [];
  const corrections = Array.isArray(body && body.corrections)
    ? body.corrections.filter((pair) => pair && typeof pair.heard === 'string' && typeof pair.corrected === 'string').slice(0, 50)
    : [];
  const explicit = Array.isArray(body && body.hotwords)
    ? body.hotwords.filter((word) => typeof word === 'string' && word.trim()).slice(0, 50)
    : [];
  let mined = [];
  if (messages.length && lexiconModule && typeof lexiconModule.buildLexicon === 'function') {
    try {
      const built = lexiconModule.buildLexicon({ sessionMessages: messages });
      if (built && Array.isArray(built.hotwords)) mined = built.hotwords;
    } catch { /* 整理失败就当没学到新词，不影响识别 */ }
  }
  // 工作区术语：带 sessionId 时取会话的工作区，扫一遍（每个目录一个进程只扫一次，避开每句话扫盘）。
  const sessionId = typeof body === 'object' && body && typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
  if (sessionId && lexiconModule && typeof lexiconModule.buildLexicon === 'function') {
    try {
      const cwd = await cwdOf(ctx, sessionId);
      if (cwd && !minedCwds.has(cwd)) {
        minedCwds.add(cwd);
        const built = lexiconModule.buildLexicon({ cwd });
        if (built && Array.isArray(built.hotwords)) mined = mined.concat(built.hotwords);
      }
    } catch { /* 工作区术语扫不出来不影响已学到的词 */ }
  }
  try {
    const store = lexiconStore();
    store.learn({ hotwords: explicit.concat(mined), corrections });
    const snap = store.snapshot();
    return sendJson(res, 200, { ok: true, hotwords: snap.hotwords.length, corrections: snap.corrections.length });
  } catch {
    return sendJson(res, 500, { ok: false, error: { code: VOICE_ERRORS.FAILED, message: '词库没存下来' } });
  }
}

/** WebSocket 升级（鉴权在服务里做，拒绝发生在握手之前）。 */
let streamService = null;
function handleStreamUpgrade(req, socket, head, ctx) {
  if (!streamService) streamService = createVoiceStreamService({ log });
  return streamService.handleUpgrade(req, socket, head, ctx);
}

/**
 * 断开某台设备的语音流（凭据吊销 / 全量清理时由装配层调用）。
 *
 * 语音流和 SSE、mux 一样是「只有连接、没有请求」的长连接：吊销凭据时如果不主动断，
 * 那条连接会带着已经作废的身份一直读下去。返回断掉的连接数，和另外两路一起汇总。
 */
function dropVoiceDeviceStreams(deviceId, instanceId) {
  if (!streamService) return 0;
  return deviceId ? streamService.dropDevice(deviceId, instanceId) : streamService.dropAll(instanceId);
}

/** 测试用：换掉 / 读当前流服务实例。 */
function voiceStreamService() {
  return streamService;
}

/**
 * POST /voice/note —— 语音消息：整段落会话目录 + 转写（实现见 `note.js`）。
 *
 * 单独一条路由、不并进 `/voice/transcribe`：那一份契约是「音频只中转、不落盘」，而语音消息
 * 恰恰要落盘、还要跟着会话一起删。两个语义分开放，任何一边改口径都不牵动另一边。
 */
async function handleVoiceNote(ctx, req, res) {
  return note.handleVoiceNote(ctx, req, res);
}

/** 面板「语音」页（本机来源限制在 panel-api 里）。 */
async function handlePanelConfig(ctx, req, res) {
  return panelApi.handleVoicePanelConfig(ctx, req, res);
}


module.exports = {
  handleCapabilities,
  handleSpeakCapabilities,
  handleSpeak,
  handleTranscribe,
  handleVoiceNote,
  handleLexiconLearn,
  decodeBase64Audio,
  isJsonBody,
  readTranscribeBody,
  handleStreamUpgrade,
  dropVoiceDeviceStreams,
  voiceStreamService,
  handlePanelConfig,
  MAX_WAV_BODY,
  MAX_JSON_VOICE_BODY,
  /** 只给测试：换一个流服务实例 / 读当前实例。 */
  _streamService: () => streamService,
  _setStreamServiceForTests: (service) => { streamService = service; },
};
