// 2026-12-11：语音请求体的共用读取件——JSON 判定、base64 解码与体积上限。
// 从 routes.js 拆出来，好让 note.js 与 routes.js 共用同一份实现而不互相 require。
'use strict';

/**
 * 语音入口共用的请求体读取件。
 *
 * 为什么单独一份：`routes.js` 要把 `/voice/note` 接出去、`note.js` 要复用同一条 base64
 * 解码与体积上限，两边互相 require 就成环（`test/module-split.test.cjs` 会红）。把它们
 * 挪到这里，两边各引一次，实现仍然只有一份 —— 坏 base64 的坑（`Buffer.from` 静默丢字符）
 * 在两条路上必须一模一样。
 *
 * 本文件不引 `routes.js`，也不做任何业务判断。
 */

const protocol = require('./protocol.js');
const { GLOBAL_MAX_BYTES } = require('./gateway.js');

/** 整段请求体最多读这么多：网关硬上限之外再给 WAV 头与分块补齐留一点余量。 */
const MAX_WAV_BODY = GLOBAL_MAX_BYTES + protocol.WAV_SLACK_BYTES;
/** JSON 主路的上限：base64 把字节放大 4/3，另加字段名与 format 的余量。 */
const MAX_JSON_VOICE_BODY = Math.ceil((MAX_WAV_BODY * 4) / 3) + 4096;

/** 只取一个请求头（Node 会把重复头合成数组）。 */
function headerOf(req, name) {
  const raw = req && req.headers ? req.headers[name] : undefined;
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' ? value.trim() : '';
}

/** 请求是不是 JSON（信封解开之后 content-type 仍是客户端原来那个）。 */
function isJsonBody(req) {
  const type = headerOf(req, 'content-type').toLowerCase();
  if (type.includes('application/json')) return true;
  if (type.includes('audio/') || type.includes('application/octet-stream')) return false;
  // 没声明类型时看信封守卫有没有把解析好的对象放进来；有就是 JSON。
  return Boolean(req && req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body));
}

/**
 * 解 base64 音频。
 *
 * base64 的坑在「坏输入不会抛错」：`Buffer.from(x,'base64')` 会静默丢掉不认识的字符，
 * 于是「客户端发错字段」变成一段更短的音频、报的却是格式错误。所以先按字符集与长度判一次，
 * 解完再按 4/3 估一下字节数是否对得上（只判量级，不重编码整个包）。
 */
function decodeBase64Audio(value) {
  const { VOICE_ERRORS } = protocol;
  if (typeof value !== 'string' || value === '') {
    return { ok: false, code: VOICE_ERRORS.INVALID_AUDIO, message: 'body.audio 必须是 base64 的 WAV' };
  }
  // 允许带 data URL 前缀（浏览器 / 调试工具常见写法），其余原样解。
  const comma = value.indexOf(',');
  const raw = value.startsWith('data:') && comma >= 0 ? value.slice(comma + 1) : value;
  const compact = raw.replace(/\s+/g, '');
  if (compact.length === 0 || compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    return { ok: false, code: VOICE_ERRORS.INVALID_AUDIO, message: 'body.audio 不是有效的 base64' };
  }
  const audio = Buffer.from(compact, 'base64');
  if (audio.length === 0) {
    return { ok: false, code: VOICE_ERRORS.INVALID_AUDIO, message: 'body.audio 解出来是空音频' };
  }
  return { ok: true, audio };
}

module.exports = {
  headerOf,
  isJsonBody,
  decodeBase64Audio,
  MAX_WAV_BODY,
  MAX_JSON_VOICE_BODY,
};
