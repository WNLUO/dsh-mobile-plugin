// 2026-12-06：朗读接口——把要读的文本交给宿主 textToSpeech，收回 PCM 封成 WAV。
'use strict';

/**
 * 手机朗读：插件不自己做语音合成，只把文本转交给宿主已挂载的 `ctx.textToSpeech`。
 *
 * 为什么委托宿主、不在这里复制一套合成：官方 DSH 0.2.3 起把合成做成 `ctx.textToSpeech`
 * 服务（provider 注册制，`deepseek-tts` 走账号 / API Key，音色 stella / tide，24kHz 16bit
 * 单声道 PCM）。它已经处理了鉴权、计费、超时与失败分类，插件这边照抄一遍只会多维护一套、
 * 还容易和官方走出差异。用户那边装了官方朗读 bundle 才有这个服务；没装时如实回
 * `voice-provider-unavailable`，让 App 提示「先在电脑安装官方朗读插件」，不假装成功。
 *
 * 取服务的口子照抄 `voice/providers/host.js` 取 speechToText 的三段式：本 fiber 的 `ctx.get`、
 * 根上下文的 `get`、直接属性。本插件没声明 `textToSpeech` 的 inject（声明了会变成「宿主没装
 * 就永远起不来」），所以 cordis 会拒绝本 fiber 的 `ctx.get`，必须退到根上去取。三种取法
 * 都按「没有」处理，不抛。
 *
 * 一段文本最多读 SPEAK_MAX_CHARS 字：宿主 provider 的 maxCharacters 是 5000（一个汉字算 2），
 * 这里按字符数保守截到 2000，超了就请 App 分段，别把超长文本送过去让 provider 拒。
 *
 * 错误一律走 `protocol.voiceError(code, message)`，不抛裸 Error；消息只作为诊断，不进日志
 * 里的文本内容（合成的文本可能是用户的私密对话，日志只记失败分类）。
 */

const protocol = require('./protocol.js');
const { VOICE_ERRORS, voiceError } = protocol;

/** 一次朗读最多送多少字符给宿主；超了让 App 分段，不让 provider 直接拒。 */
const SPEAK_MAX_CHARS = 2000;

/** 宿主 TTS 输出的音频格式（deepseek-tts provider 的固定口径）。 */
const TTS_SAMPLE_RATE = 24000;
const TTS_BITS = 16;
const TTS_CHANNELS = 1;

/**
 * 取宿主的语音合成服务。三段式取法与 speechToText 一致，理由见文件头。
 * @param {object} ctx 插件 ctx
 * @returns {object|null}
 */
function hostSpeechService(ctx) {
  if (!ctx) return null;
  try {
    if (typeof ctx.get === 'function') {
      const service = ctx.get('textToSpeech');
      if (service) return service;
    }
  } catch { /* 本 fiber 没声明 inject，取不到是正常的 */ }
  try {
    const root = ctx.root;
    if (root && typeof root.get === 'function') {
      const service = root.get('textToSpeech');
      if (service) return service;
    }
  } catch { /* 根上也没有就是没装 */ }
  try {
    const direct = ctx.textToSpeech;
    return direct && typeof direct === 'object' ? direct : null;
  } catch {
    return null;
  }
}

/**
 * 把宿主 provider 的分类失败码映射到我们的协议码。宿主用的是自己的一套（sign-in-required /
 * rate-limited / quota-exceeded / service-unavailable / timeout / …），手机只认 VOICE_ERRORS。
 * 认不出的统一归 FAILED（上游失败），不猜别的。
 * @param {unknown} error
 * @returns {{ code: string, message: string }}
 */
function classifyHostError(error) {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  const map = {
    'sign-in-required': VOICE_ERRORS.PROVIDER_UNAVAILABLE,
    'api-key-invalid': VOICE_ERRORS.PROVIDER_UNAVAILABLE,
    'service-unavailable': VOICE_ERRORS.PROVIDER_UNAVAILABLE,
    'text-rejected': VOICE_ERRORS.INVALID_AUDIO,
    'rate-limited': VOICE_ERRORS.RATE_LIMITED,
    'quota-exceeded': VOICE_ERRORS.QUOTA,
    timeout: VOICE_ERRORS.TIMEOUT,
  };
  return {
    code: map[code] || VOICE_ERRORS.FAILED,
    message: `宿主语音合成失败：${code || 'unknown'}`,
  };
}

/**
 * 服务在不在、现在能不能合成。
 *
 * @param {object} ctx
 * @returns {{ available: boolean, reason?: string, voices?: string[] }}
 */
function speakCapabilities(ctx) {
  const service = hostSpeechService(ctx);
  if (!service || typeof service.resolve !== 'function' || typeof service.synthesize !== 'function') {
    return { available: false, reason: '宿主未安装官方朗读插件' };
  }
  let voices = [];
  try {
    if (typeof service.snapshot === 'function') {
      const snap = service.snapshot();
      const provider = snap && (snap.provider || snap.selected);
      if (provider && Array.isArray(provider.voices)) voices = provider.voices.map((v) => (typeof v === 'string' ? v : v && v.id)).filter(Boolean);
    }
  } catch { /* 读不到音色清单不影响「能不能用」判断 */ }
  return { available: true, ...(voices.length ? { voices } : {}) };
}

/**
 * 合成一段文本，回 WAV（含 44 字节头）。纯逻辑，宿主服务通过 `service` 显式传入，测试可以造假。
 *
 * @param {object} options
 * @param {object} options.service 宿主 textToSpeech 服务
 * @param {string} options.text 要读的文本
 * @param {string} [options.voice] 音色 id
 * @param {AbortSignal} [options.signal] 取消
 * @param {(msg: string, ...rest: any[]) => void} [options.log]
 * @returns {Promise<Buffer>} 24kHz/16bit/mono 的 WAV
 */
async function synthesizeToWav({ service, text, voice, signal, log = () => {} }) {
  if (!service || typeof service.resolve !== 'function' || typeof service.synthesize !== 'function') {
    throw voiceError(VOICE_ERRORS.PROVIDER_UNAVAILABLE, '宿主未安装官方朗读插件');
  }
  if (typeof text !== 'string' || text.trim() === '') {
    throw voiceError(VOICE_ERRORS.INVALID_AUDIO, 'text 必须是非空字符串');
  }
  if (text.length > SPEAK_MAX_CHARS) {
    throw voiceError(VOICE_ERRORS.TOO_LONG, `文本超过 ${SPEAK_MAX_CHARS} 字，请分段朗读`);
  }

  let spec;
  try {
    spec = service.resolve(voice ? { text, voice } : { text });
  } catch (error) {
    const classified = classifyHostError(error);
    log('resolve failed:', classified.code);
    throw voiceError(classified.code, classified.message);
  }

  const chunks = [];
  try {
    const audio = service.synthesize(spec, signal);
    for await (const chunk of audio) {
      if (signal && signal.aborted) throw voiceError(VOICE_ERRORS.FAILED, '朗读已取消');
      if (!chunk) continue;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buf.length) chunks.push(buf);
    }
  } catch (error) {
    if (error && error.code && Object.values(VOICE_ERRORS).includes(error.code)) throw error;
    const classified = classifyHostError(error);
    log('synthesize failed:', classified.code);
    throw voiceError(classified.code, classified.message);
  }

  const pcm = Buffer.concat(chunks);
  if (!pcm.length) throw voiceError(VOICE_ERRORS.FAILED, '宿主没有返回音频');
  return protocol.buildWav(pcm, { sampleRate: TTS_SAMPLE_RATE, bits: TTS_BITS, channels: TTS_CHANNELS });
}

module.exports = {
  SPEAK_MAX_CHARS,
  TTS_SAMPLE_RATE,
  TTS_BITS,
  TTS_CHANNELS,
  hostSpeechService,
  classifyHostError,
  speakCapabilities,
  synthesizeToWav,
};
