// 2026-11-28：语音流的帧级加密（协议 v2 的语音分支）——帧字节口径与 AAD 只在这里定义一次。
'use strict';

/**
 * 语音流两个方向逐帧封 / 解的那一层。
 *
 * `stream.js` 只做连接与流生命周期，这里只管字节：App 侧的实现是
 * `app/src/services/voice/frames.ts`，口径由两端的守卫对账（`test/voice-stream-e2ee.test.cjs`
 * 用 App 的真实现喂真帧）。
 *
 * 线上口径（契约 §2 里留的那条「后续项」，按 `v2|up|voice|<streamId>|<seq>` 另立）：
 *
 *  - `start` 帧带 `enc:"v2"` 才加密；之后的帧全部封，没有单帧开关；
 *  - 上行音频帧 `[4B 大端 seq][12B nonce][密文][16B tag]`（不套 base64），明文是 PCM，
 *    AAD = `v2|up|voice|<streamId>|<seq>`；
 *  - 上行控制帧（stop / cancel）封成 `{ t:"enc", id, seq, c }`，`c` 是
 *    base64url(nonce||密文||tag)，明文是原来的控制帧 JSON，
 *    AAD = `v2|up|voice|ctl|<streamId>|<seq>` —— 单开一支 `ctl`，是为了让「把一帧音频的
 *    密文当控制帧重放」在 AEAD 这一层就不成立；
 *  - 下行帧同形状，明文是 ready / partial / final / error，AAD = `v2|down|voice|<streamId>|<seq>`。
 *
 * 三个序号各自从 1 开始、每帧 +1，接收端只认「正好下一号」：重放与错序都拒。
 *
 * **明文仍然收**：`start` 没带 `enc` 的连接照旧走老帧（本机调试、老 App、守卫都在用这条）。
 * 明文不是线上降级口 —— App 只有在能力表声明了 `streamE2ee` 时才会加密。
 */

const e2ee = require('../../shared/e2ee.js');
const protocol = require('./protocol.js');

/** `start.enc` 的取值：协议 v2 的语音帧加密。 */
const ENC_VERSION = 'v2';
/** 音频帧头：seq 占 4 字节大端。 */
const SEQ_BYTES = protocol.FRAME_SEQ_BYTES;
/** 加密音频帧相对裸 PCM 多出来的字节：seq + nonce + tag。 */
const FRAME_OVERHEAD = SEQ_BYTES + e2ee.NONCE_BYTES + e2ee.TAG_BYTES;
/** 加密后的单帧上限：与明文帧同一张余量，只多出那点固定开销。 */
const MAX_SEALED_AUDIO_FRAME_BYTES = protocol.MAX_AUDIO_FRAME_BYTES + FRAME_OVERHEAD;

/** 上行音频帧的 AAD：`v2|up|voice|<streamId>|<seq>`。 */
const upAudioAad = (streamId, seq) => `v2|up|voice|${streamId}|${seq}`;
/** 上行控制帧的 AAD：与音频分开一支，防两种帧互相重放。 */
const upControlAad = (streamId, seq) => `v2|up|voice|ctl|${streamId}|${seq}`;
/** 下行帧的 AAD：`v2|down|voice|<streamId>|<seq>`。 */
const downAad = (streamId, seq) => `v2|down|voice|${streamId}|${seq}`;

/** 封一帧上行音频：`[4B seq][nonce||密文||tag]`（nonce 由 `e2ee.seal` 现取）。 */
function sealAudioFrame(key, streamId, seq, pcm) {
  const head = Buffer.alloc(SEQ_BYTES);
  head.writeUInt32BE(seq >>> 0, 0);
  return Buffer.concat([head, e2ee.seal(key, Buffer.from(pcm), upAudioAad(streamId, seq))]);
}

/**
 * 解一帧上行音频。认证不过 / 长度不对都回 `{ ok:false }`，不抛。
 *
 * @returns {{ ok: true, seq: number, pcm: Buffer } | { ok: false, code: string, message: string }}
 */
function openAudioFrame(key, streamId, frame) {
  const buf = Buffer.isBuffer(frame) ? frame : Buffer.from(frame || []);
  if (buf.length <= FRAME_OVERHEAD) {
    return { ok: false, code: protocol.VOICE_ERRORS.INVALID_AUDIO, message: '加密音频帧太短' };
  }
  if (buf.length > MAX_SEALED_AUDIO_FRAME_BYTES) {
    return { ok: false, code: protocol.VOICE_ERRORS.TOO_LARGE, message: '加密音频帧超过单帧上限' };
  }
  const seq = buf.readUInt32BE(0);
  let pcm;
  try {
    pcm = e2ee.open(key, buf.subarray(SEQ_BYTES), upAudioAad(streamId, seq));
  } catch {
    return { ok: false, code: protocol.VOICE_ERRORS.INVALID_AUDIO, message: '音频帧解不开（密钥或序号/AAD 不对）' };
  }
  if (pcm.length % protocol.BYTES_PER_SAMPLE !== 0) {
    return { ok: false, code: protocol.VOICE_ERRORS.INVALID_AUDIO, message: 'PCM 字节数不是采样宽度的整数倍' };
  }
  return { ok: true, seq, pcm };
}

/**
 * 把一条 JSON 帧封成 `{ t:"enc", id, seq, c }`（上行的控制帧与下行的服务端帧同形）。
 *
 * `id` 与 `seq` 留在明处，收端解开之前就要用它们定位并拼 AAD —— 挪一格就解不开，所以这两格
 * 同样受认证保护。
 */
function sealEnvelopeFrame(key, streamId, seq, plain, aad) {
  const frame = typeof plain === 'string' ? plain : JSON.stringify(plain);
  return JSON.stringify({
    t: 'enc',
    id: String(streamId),
    seq,
    c: e2ee.b64url(e2ee.seal(key, Buffer.from(frame, 'utf8'), aad)),
  });
}

/**
 * 解一条 `{ t:"enc" }` 信封帧；AAD 由调用方按方向给。
 *
 * @returns {{ ok: true, id: string, seq: number, plain: string } | { ok: false, code: string, message: string }}
 */
function openEnvelopeFrame(key, text, aadOf) {
  let row;
  try {
    row = JSON.parse(String(text || ''));
  } catch {
    return { ok: false, code: protocol.VOICE_ERRORS.INVALID_AUDIO, message: '加密帧不是合法 JSON' };
  }
  if (!row || typeof row !== 'object' || row.t !== 'enc') {
    return { ok: false, code: protocol.VOICE_ERRORS.INVALID_AUDIO, message: '加密会话里收到了明文帧' };
  }
  const id = typeof row.id === 'string' ? row.id : '';
  const seq = typeof row.seq === 'number' && Number.isFinite(row.seq) ? Math.trunc(row.seq) : -1;
  const body = typeof row.c === 'string' ? row.c : '';
  if (!id || seq <= 0 || !body) {
    return { ok: false, code: protocol.VOICE_ERRORS.INVALID_AUDIO, message: '加密帧缺少 id / seq / c' };
  }
  let plain;
  try {
    plain = e2ee.open(key, e2ee.unb64url(body), aadOf(id, seq)).toString('utf8');
  } catch {
    return { ok: false, code: protocol.VOICE_ERRORS.INVALID_AUDIO, message: '加密帧解不开（密钥或 id/seq 不对）' };
  }
  return { ok: true, id, seq, plain };
}

/**
 * 一条流的封 / 解状态：上行音频、上行控制各一个序号，下行一个，都从 1 开始。
 *
 * 每条流一份，不挂模块级单例 —— 同一台电脑可能同时有好几条流，序号串台就变成「莫名丢帧」。
 *
 * @param {{ deviceKey: string, streamId: string }} options `deviceKey` 是凭据记录里的
 *   base64url 串（与 App 会话上那一格同源）。
 */
function createVoiceCipher(options) {
  const deviceKey = options && typeof options.deviceKey === 'string' ? options.deviceKey : '';
  if (!deviceKey) throw new Error('voice cipher: missing deviceKey');
  const streamId = String(options.streamId || '');
  if (!streamId) throw new Error('voice cipher: missing streamId');
  const keys = e2ee.deriveSessionKeys(Buffer.from(deviceKey, 'base64url'));
  let upAudioSeq = 0;
  let upControlSeq = 0;
  let downSeq = 0;
  return {
    streamId,
    get upAudioSeq() { return upAudioSeq; },
    get upControlSeq() { return upControlSeq; },
    get downSeq() { return downSeq; },
    /** 封一条下行 JSON 帧（序号自己加）。 */
    sealDownFrame(frame) {
      downSeq += 1;
      return sealEnvelopeFrame(keys.down, streamId, downSeq, frame, downAad(streamId, downSeq));
    },
    /** 解一帧上行音频；序号不是正好下一号就拒（重放 / 错序）。 */
    openUpAudio(frame) {
      const opened = openAudioFrame(keys.up, streamId, frame);
      if (!opened.ok) return opened;
      if (opened.seq !== upAudioSeq + 1) {
        return { ok: false, code: protocol.VOICE_ERRORS.INVALID_AUDIO, message: '音频帧序号不对（拒绝重放与错序）' };
      }
      upAudioSeq = opened.seq;
      return opened;
    },
    /** 解一条上行控制帧并校验序号；回明文帧对象。 */
    openUpControl(text) {
      const opened = openEnvelopeFrame(keys.up, text, upControlAad);
      if (!opened.ok) return opened;
      if (opened.id !== streamId || opened.seq !== upControlSeq + 1) {
        return { ok: false, code: protocol.VOICE_ERRORS.INVALID_AUDIO, message: '控制帧序号或流 id 不对（拒绝重放与错序）' };
      }
      let frame;
      try {
        frame = JSON.parse(opened.plain);
      } catch {
        return { ok: false, code: protocol.VOICE_ERRORS.INVALID_AUDIO, message: '控制帧明文不是合法 JSON' };
      }
      if (!frame || typeof frame !== 'object') {
        return { ok: false, code: protocol.VOICE_ERRORS.INVALID_AUDIO, message: '控制帧明文不是对象' };
      }
      upControlSeq = opened.seq;
      return { ok: true, frame };
    },
  };
}

module.exports = {
  ENC_VERSION,
  SEQ_BYTES,
  FRAME_OVERHEAD,
  MAX_SEALED_AUDIO_FRAME_BYTES,
  upAudioAad,
  upControlAad,
  downAad,
  sealAudioFrame,
  openAudioFrame,
  sealEnvelopeFrame,
  openEnvelopeFrame,
  createVoiceCipher,
};
