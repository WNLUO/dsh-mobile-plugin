// 2026-11-28：语音网关的线格式与错误码，手机与插件两侧只认这一份。
'use strict';

/**
 * 语音输入的协议层：采样口径、错误码与 HTTP 映射、PCM ↔ WAV 封装、流式帧解析。
 *
 * 这里全是**纯函数**，不碰网络、不碰磁盘、不碰宿主。理由：这些数字两边（App 的原生采集、
 * 插件的适配器与网关）都得用，散在几处迟早对不上；对不上的表现还很难查 —— 采样率差了
 * 一倍听上去只是「识别不准」，而字节数算错表现为「明明录了却说没声音」。
 *
 * 口径来自 `docs/voice-input-contract.md`：**16 kHz / 16-bit / 单声道**，100 ms 一包
 * （3200 字节 PCM）；整段入口收 WAV 原始字节。
 */

/** 采样率：三家适配器与宿主官方 ASR 的共同口径，不要在这里「按 provider 调」。 */
const SAMPLE_RATE = 16000;
/** 位深：16-bit，即每个采样 2 字节。 */
const BITS_PER_SAMPLE = 16;
/** 声道数：单声道。立体声会让字节数翻倍、时长算错。 */
const CHANNELS = 1;
const BYTES_PER_SAMPLE = BITS_PER_SAMPLE / 8;
const BYTES_PER_SECOND = SAMPLE_RATE * CHANNELS * BYTES_PER_SAMPLE;
/** 一包的时长与字节数：原生侧按 100 ms 切，3200 字节。 */
const FRAME_MS = 100;
const FRAME_BYTES = (BYTES_PER_SECOND * FRAME_MS) / 1000;
/** 流式二进制帧前 4 字节是 seq（大端 uint32），之后才是 PCM。 */
const FRAME_SEQ_BYTES = 4;
/** WAV 头：RIFF(12) + fmt(24) + data 头(8) = 44 字节的规范形态。 */
const WAV_HEADER_BYTES = 44;

/**
 * 单次请求的缺省上限。官方云端 ASR 的硬边界就是 120 秒 / 8 MiB，网关按它兜底；
 * 某个 provider 更小（比如 tencent 一句话识别 60 秒）时由适配器自己的 maxSeconds 再收一次。
 */
const DEFAULT_MAX_SECONDS = 120;
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
/** 流式单帧上限：100 ms 是 3200 字节，给 16 倍余量挡失控客户端，不是协议常量。 */
const MAX_AUDIO_FRAME_BYTES = 64 * 1024;
/** 整段入口读请求体时多给一点：WAV 头与分块补齐都在 maxBytes 之外。 */
const WAV_SLACK_BYTES = 4096;

/**
 * 统一错误码。前后端都只认这一张表，中文文案只做日志与兜底展示。
 *
 * 命名沿用契约：`voice-` 前缀 + 短横线，App 侧按码分支（比如 `voice-quota` 提示明天再来）。
 */
const VOICE_ERRORS = Object.freeze({
  DISABLED: 'voice-disabled',
  PROVIDER_MISSING: 'voice-provider-missing',
  PROVIDER_UNAVAILABLE: 'voice-provider-unavailable',
  INVALID_AUDIO: 'voice-invalid-audio',
  TOO_LONG: 'voice-too-long',
  TOO_LARGE: 'voice-too-large',
  QUOTA: 'voice-quota',
  RATE_LIMITED: 'voice-rate-limited',
  TIMEOUT: 'voice-timeout',
  FAILED: 'voice-failed',
});

/**
 * 错误码 → HTTP 状态。
 *
 * 契约给的是 400 / 401 / 413 / 429 / 503 / 502 这几个档：
 *  - 输入本身不对（WAV 坏了）→ 400；太大 / 太长 → 413（让客户端知道是体积问题，不是格式）；
 *  - 配额与限流 → 429；
 *  - 没开 / 没有可用 provider → 503（这是「这台电脑现在办不了」）；
 *  - provider 自己失败 / 超时 → 502（上游的锅，不是客户端的）。
 * 401 不在这张表里：它由移动端守卫在进 handler 之前就回掉了，业务层拿不到。
 */
const VOICE_ERROR_HTTP = Object.freeze({
  [VOICE_ERRORS.DISABLED]: 503,
  [VOICE_ERRORS.PROVIDER_MISSING]: 503,
  [VOICE_ERRORS.PROVIDER_UNAVAILABLE]: 503,
  [VOICE_ERRORS.INVALID_AUDIO]: 400,
  [VOICE_ERRORS.TOO_LONG]: 413,
  [VOICE_ERRORS.TOO_LARGE]: 413,
  [VOICE_ERRORS.QUOTA]: 429,
  [VOICE_ERRORS.RATE_LIMITED]: 429,
  [VOICE_ERRORS.TIMEOUT]: 502,
  [VOICE_ERRORS.FAILED]: 502,
});

/** 客户端 → 插件的控制帧类型（JSON 文本帧）。 */
const CLIENT_FRAMES = Object.freeze({ START: 'start', STOP: 'stop', CANCEL: 'cancel' });
/** 插件 → 客户端的帧类型。`ready` 带 `streaming`，App 据此决定画不画部分结果。 */
const SERVER_FRAMES = Object.freeze({
  READY: 'ready',
  PARTIAL: 'partial',
  FINAL: 'final',
  ERROR: 'error',
});

/** 错误码对应的 HTTP 状态；不认识的码按 502（上游失败）处理，绝不回 200。 */
function httpStatusOf(code) {
  return VOICE_ERROR_HTTP[code] || 502;
}

/**
 * 造一个带 `code` 的错误。
 *
 * 适配器内部也用这一条抛错：网关只看 `code` 做映射，`message` 给人看。
 * **不许把配置（key / 密钥）塞进 message** —— 它会进日志、也可能原样回到手机。
 */
function voiceError(code, message, extra) {
  const error = new Error(message || '语音识别失败');
  error.code = Object.prototype.hasOwnProperty.call(VOICE_ERROR_HTTP, code) ? code : VOICE_ERRORS.FAILED;
  if (extra && typeof extra === 'object') {
    if (extra.cancelled === true) error.cancelled = true;
    if (extra.cause !== undefined) error.cause = extra.cause;
  }
  return error;
}

/** 这段 PCM 有多少毫秒。整段与流式算时长都走它，避免两边各除一次。 */
function durationMsOfBytes(dataBytes) {
  if (!Number.isFinite(dataBytes) || dataBytes <= 0) return 0;
  return Math.round((dataBytes / BYTES_PER_SECOND) * 1000);
}

/**
 * 把 16k/16bit/单声道 PCM 包成 WAV。
 *
 * 只支持这一种口径：参数可传，但传了别的值一律按协议口径写头 —— 网关不接 AAC / 立体声，
 * 假装支持只会在 provider 那边报一句看不懂的错误。采样率参数留着是为了测试与适配器
 * 明确对照，不是为了放开。
 *
 * @param {Buffer} pcm 裸 PCM 字节
 * @param {{ sampleRate?: number, channels?: number, bits?: number }} [options]
 * @returns {Buffer}
 */
function buildWav(pcm, options = {}) {
  const body = Buffer.isBuffer(pcm) ? pcm : Buffer.alloc(0);
  const sampleRate = options.sampleRate || SAMPLE_RATE;
  const channels = options.channels || CHANNELS;
  const bits = options.bits || BITS_PER_SAMPLE;
  const header = Buffer.alloc(WAV_HEADER_BYTES);
  const byteRate = sampleRate * channels * (bits / 8);
  const blockAlign = channels * (bits / 8);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + body.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16); // fmt 块长度
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bits, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(body.length, 40);
  return Buffer.concat([header, body]);
}

/** 一个字节串看起来像不像 WAV（只看魔数，深校验用 `parseWav`）。 */
function isWav(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 12
    && buf.toString('ascii', 0, 4) === 'RIFF'
    && buf.toString('ascii', 8, 12) === 'WAVE';
}

/**
 * 校验并拆开一段 WAV，回 PCM 与时长。
 *
 * 逐块走（不假设 fmt 一定在 data 前面）：手机侧以后可能带 LIST / fact 块，硬认 44 字节头
 * 会在那种文件上误判。任何一处不对都回 `{ ok:false, code:'voice-invalid-audio' }`，
 * 不抛错 —— 这条的调用方是 HTTP / WS 入口，它要的是一句能给手机看的原因。
 *
 * @param {Buffer} buf
 * @returns {{ ok: true, pcm: Buffer, dataBytes: number, durationMs: number, sampleRate: number, channels: number, bits: number }
 *          | { ok: false, code: string, message: string }}
 */
function parseWav(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < WAV_HEADER_BYTES) {
    return { ok: false, code: VOICE_ERRORS.INVALID_AUDIO, message: '不是有效的 WAV：文件太短' };
  }
  if (!isWav(buf)) {
    return { ok: false, code: VOICE_ERRORS.INVALID_AUDIO, message: '不是有效的 WAV：魔数不对' };
  }
  let fmt = null;
  let data = null;
  let offset = 12;
  while (offset + 8 <= buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    // 块声明的长度超过实际字节 = 文件被截断。不猜「剩下的都算」，那样会把残包送去识别。
    if (size > buf.length - bodyStart) {
      return { ok: false, code: VOICE_ERRORS.INVALID_AUDIO, message: `不是有效的 WAV：${id} 块被截断` };
    }
    if (id === 'fmt ' && !fmt) {
      if (size < 16) return { ok: false, code: VOICE_ERRORS.INVALID_AUDIO, message: '不是有效的 WAV：fmt 块太短' };
      fmt = {
        format: buf.readUInt16LE(bodyStart),
        channels: buf.readUInt16LE(bodyStart + 2),
        sampleRate: buf.readUInt32LE(bodyStart + 4),
        bits: buf.readUInt16LE(bodyStart + 14),
      };
    } else if (id === 'data' && !data) {
      data = { start: bodyStart, size };
    }
    // 块按偶数对齐：奇数长度后面有一个补齐字节。
    offset = bodyStart + size + (size % 2);
  }
  if (!fmt) return { ok: false, code: VOICE_ERRORS.INVALID_AUDIO, message: '不是有效的 WAV：没有 fmt 块' };
  if (!data) return { ok: false, code: VOICE_ERRORS.INVALID_AUDIO, message: '不是有效的 WAV：没有 data 块' };
  if (fmt.format !== 1) {
    return { ok: false, code: VOICE_ERRORS.INVALID_AUDIO, message: '只接受 PCM WAV（不支持压缩编码）' };
  }
  if (fmt.channels !== CHANNELS) {
    return { ok: false, code: VOICE_ERRORS.INVALID_AUDIO, message: `只接受单声道（收到 ${fmt.channels} 声道）` };
  }
  if (fmt.sampleRate !== SAMPLE_RATE) {
    return { ok: false, code: VOICE_ERRORS.INVALID_AUDIO, message: `只接受 ${SAMPLE_RATE} Hz（收到 ${fmt.sampleRate} Hz）` };
  }
  if (fmt.bits !== BITS_PER_SAMPLE) {
    return { ok: false, code: VOICE_ERRORS.INVALID_AUDIO, message: `只接受 ${BITS_PER_SAMPLE}-bit（收到 ${fmt.bits}-bit）` };
  }
  if (data.size === 0) {
    return { ok: false, code: VOICE_ERRORS.INVALID_AUDIO, message: '音频是空的' };
  }
  if (data.size % BYTES_PER_SAMPLE !== 0) {
    return { ok: false, code: VOICE_ERRORS.INVALID_AUDIO, message: 'PCM 字节数不是采样宽度的整数倍' };
  }
  return {
    ok: true,
    pcm: buf.subarray(data.start, data.start + data.size),
    dataBytes: data.size,
    durationMs: durationMsOfBytes(data.size),
    sampleRate: fmt.sampleRate,
    channels: fmt.channels,
    bits: fmt.bits,
  };
}

/**
 * 造一个流式二进制帧（4 字节大端 seq + PCM）。测试与客户端仿真用，网关自己不造这种帧。
 * seq 按 uint32 回绕，超出范围时取模 —— 它是排序/丢包提示，不是安全字段。
 */
function encodeAudioFrame(seq, pcm) {
  const body = Buffer.isBuffer(pcm) ? pcm : Buffer.alloc(0);
  const head = Buffer.alloc(FRAME_SEQ_BYTES);
  head.writeUInt32BE(Number.isFinite(seq) ? Math.abs(Math.trunc(seq)) >>> 0 : 0, 0);
  return Buffer.concat([head, body]);
}

/**
 * 拆一个流式二进制帧。
 *
 * seq 只用于日志与丢弃提示（乱序不等于坏帧，适配器那边按到达顺序送）；真正要判死的是
 * 「帧太短 / PCM 字节数不是 2 的倍数 / 超过单帧上限」。
 *
 * @param {Buffer} buf
 * @returns {{ ok: true, seq: number, pcm: Buffer } | { ok: false, code: string, message: string }}
 */
function parseAudioFrame(buf) {
  if (!Buffer.isBuffer(buf) || buf.length <= FRAME_SEQ_BYTES) {
    return { ok: false, code: VOICE_ERRORS.INVALID_AUDIO, message: '音频帧太短（至少要 4 字节 seq + 一段 PCM）' };
  }
  if (buf.length > MAX_AUDIO_FRAME_BYTES + FRAME_SEQ_BYTES) {
    return { ok: false, code: VOICE_ERRORS.TOO_LARGE, message: '音频帧超过单帧上限' };
  }
  const pcm = buf.subarray(FRAME_SEQ_BYTES);
  if (pcm.length % BYTES_PER_SAMPLE !== 0) {
    return { ok: false, code: VOICE_ERRORS.INVALID_AUDIO, message: 'PCM 字节数不是采样宽度的整数倍' };
  }
  return { ok: true, seq: buf.readUInt32BE(0), pcm: Buffer.from(pcm) };
}

/** 把错误映射成给手机的错误帧 / JSON。`message` 保留原因，`code` 保证可分支。 */
function errorPayload(error) {
  const code = error && typeof error.code === 'string' && VOICE_ERROR_HTTP[error.code]
    ? error.code
    : VOICE_ERRORS.FAILED;
  const message = error && typeof error.message === 'string' && error.message ? error.message : '语音识别失败';
  return { code, message };
}

module.exports = {
  SAMPLE_RATE,
  BITS_PER_SAMPLE,
  CHANNELS,
  BYTES_PER_SAMPLE,
  BYTES_PER_SECOND,
  FRAME_MS,
  FRAME_BYTES,
  FRAME_SEQ_BYTES,
  WAV_HEADER_BYTES,
  DEFAULT_MAX_SECONDS,
  DEFAULT_MAX_BYTES,
  MAX_AUDIO_FRAME_BYTES,
  WAV_SLACK_BYTES,
  VOICE_ERRORS,
  VOICE_ERROR_HTTP,
  CLIENT_FRAMES,
  SERVER_FRAMES,
  httpStatusOf,
  voiceError,
  durationMsOfBytes,
  buildWav,
  isWav,
  parseWav,
  encodeAudioFrame,
  parseAudioFrame,
  errorPayload,
};
