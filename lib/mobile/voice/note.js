// 2026-12-11：加「语音消息」的电脑侧入口——整段 WAV 落会话目录、转写、按会话生命周期删除。
'use strict';

/**
 * 语音消息（voice note）：录完一段再发，落成会话里一条带音频的消息。
 *
 * 与 `/voice/transcribe` 的区别只有两点，其余全是同一条链路：
 *  1. **落盘**：音频进 `<DSH_HOME>/storages/mobile-plugin/voice-notes/<sessionId>/<voiceId>.wav`，
 *     不进收件箱（`mobile-inbox` 那套按 24 小时龄清，跟会话没有关系）；
 *  2. **跟着对话走**：会话被真正删除时（`session-cleanup.cjs` 的 `deleteSessionData`）连同这个
 *     目录一起删；归档不算删除，文件不动。口径见 `docs/voice-input-contract.md` §8.2。
 *
 * 转写一律交回网关（`gateway.transcribe`）：provider 选择、WAV 校验、限额、限流、词库与后处理
 * 都只有那一份实现，这里不另写一遍。这里多做的只有「先落盘、转写失败把文件收掉」——
 * 失败时磁盘上不留半份音频，免得会话里一条点开没声的空消息。
 *
 * 与 `routes.js` 是**互相引用**的关系（那边把这条路由接出去，这边复用它的 base64 解码与体积
 * 上限）：所以这里只在函数里 `require('./routes.js')`，不在文件顶部引 —— 顶部引会在
 * `routes.js` 还没跑完 `module.exports` 时拿到半份导出。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { sendJson, readJsonBody, readRawBody } = require('../../shared/http-util.js');
const { dshHome } = require('../../shared/paths.js');
const protocol = require('./protocol.js');
const { voiceGatewayFor, noteContext } = require('./runtime.js');
const { MODE_NOTE } = require('./providers/registry.js');
const { cwdOf } = require('../session-cwd.js');

const { VOICE_ERRORS, voiceError, httpStatusOf, errorPayload } = protocol;

/** 落点：语音配置与词库都在 `storages/mobile-plugin/` 下，音频也放这一支。 */
const NOTES_ROOT_NAMES = ['storages', 'mobile-plugin', 'voice-notes'];
/** 没带会话（本机调试 / 老 App）时的归属目录。 */
const UNFILED_SESSION = 'unfiled';
/** 会话 id 只认这套字符：它是目录名的一段，放开就是把 `../` 交给手机拼。 */
const SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** 随机后缀的字符表：小写字母 + 数字，6 位足够避开同一毫秒里的碰撞。 */
const RANDOM_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

function log(...args) {
  try { console.warn('[dsh-mobile-plugin] [voice-note]', ...args) } catch { /* 日志不反噬 */ }
}

/** 语音消息的落盘根目录。 */
function voiceNotesRoot() {
  return path.join(dshHome(), ...NOTES_ROOT_NAMES);
}

/** 一条会话的语音目录。`sessionId` 先收敛过，这里只做拼接。 */
function sessionNotesDir(sessionId) {
  return path.join(voiceNotesRoot(), cleanSessionId(sessionId));
}

/**
 * 会话 id 收敛成安全的目录名。
 *
 * 认不出来的（空、带斜杠、带点、超长）一律归到 `unfiled`：宁可让这条语音没有会话归属，
 * 也不能让一个手机传来的字符串决定写到磁盘哪里。
 */
function cleanSessionId(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  return SESSION_ID_RE.test(raw) ? raw : UNFILED_SESSION;
}

/** `note-<毫秒时间戳>-<6 位随机>`：按名字就能排序，同一毫秒内也不会互相覆盖。 */
function newVoiceId(nowMs = Date.now()) {
  const bytes = crypto.randomBytes(6);
  let suffix = '';
  for (let i = 0; i < 6; i += 1) suffix += RANDOM_ALPHABET[bytes[i] % RANDOM_ALPHABET.length];
  return `note-${Math.trunc(nowMs)}-${suffix}`;
}

/**
 * 交给网关的那一组入参：**语音消息那一档**（`mode: 'note'`）。
 *
 * 「用哪家 provider」不在这里算：`registry.defaultId(MODE_NOTE)` 已经按「先看语音消息那一格
 * `defaultBatch`、空则跟随实时那档、再不行挑第一家能整段的」排好了，而且知道哪家能整段 ——
 * 这里自己挑一遍只会挑出一家只支持流式的，识别时才报「不支持整段识别」。body 里显式点了
 * 名字才覆盖（那是面板 / 调试的用法，不是默认路）。
 */
function transcribeOptions({ providerId, lang, cwd } = {}) {
  return {
    providerId: typeof providerId === 'string' && providerId.trim() ? providerId.trim() : undefined,
    lang: typeof lang === 'string' && lang.trim() ? lang.trim() : 'auto',
    hints: typeof cwd === 'string' && cwd ? { cwd } : {},
    mode: MODE_NOTE,
  };
}

/**
 * 读请求：JSON 主路（`{ audio, ... }`）或裸 `audio/wav`（本机调试）。
 *
 * 与 `/voice/transcribe` 共用 base64 解码与体积上限（`routes.js` 那份），不另写一套 ——
 * 坏 base64 的坑（`Buffer.from` 静默丢字符）在两边一模一样。
 */
async function readNoteBody(req) {
  const routes = require('./routes.js');
  if (!routes.isJsonBody(req)) {
    let raw;
    try {
      raw = await readRawBody(req, routes.MAX_WAV_BODY);
    } catch {
      raw = null;
    }
    if (raw === null) {
      const mb = Math.floor(protocol.DEFAULT_MAX_BYTES / 1024 / 1024);
      return { ok: false, error: voiceError(VOICE_ERRORS.TOO_LARGE, `音频超过上限（${mb} MiB）`) };
    }
    if (!Buffer.isBuffer(raw) || raw.length === 0) {
      return { ok: false, error: voiceError(VOICE_ERRORS.INVALID_AUDIO, '请求体里没有音频字节') };
    }
    return { ok: true, audio: raw, body: {} };
  }
  const body = await readJsonBody(req, routes.MAX_JSON_VOICE_BODY);
  if (body === null) {
    return { ok: false, error: voiceError(VOICE_ERRORS.TOO_LARGE, '请求体超过上限（或不是合法 JSON）') };
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: voiceError(VOICE_ERRORS.INVALID_AUDIO, 'body 必须是 JSON 对象') };
  }
  const decoded = routes.decodeBase64Audio(body.audio);
  if (!decoded.ok) return { ok: false, error: voiceError(decoded.code, decoded.message) };
  return { ok: true, audio: decoded.audio, body };
}

/**
 * 校验：体积 → 是不是 16k/16bit/单声道 PCM WAV → 时长。
 *
 * 时长上限先用协议常量（120 秒）筛一遍，provider 自己更小时由 `gateway.transcribe` 再收一次：
 * 那一步要看 provider 的 `maxSeconds`，这里不重复实现限额表。
 */
function validateNoteAudio(audio) {
  if (audio.length > protocol.DEFAULT_MAX_BYTES) {
    const mb = Math.floor(protocol.DEFAULT_MAX_BYTES / 1024 / 1024);
    return { ok: false, error: voiceError(VOICE_ERRORS.TOO_LARGE, `音频超过上限（${mb} MiB）`) };
  }
  const parsed = protocol.parseWav(audio);
  if (!parsed.ok) return { ok: false, error: voiceError(parsed.code, parsed.message) };
  if (parsed.durationMs > protocol.DEFAULT_MAX_SECONDS * 1000) {
    return { ok: false, error: voiceError(VOICE_ERRORS.TOO_LONG, `音频超过上限（${protocol.DEFAULT_MAX_SECONDS} 秒）`) };
  }
  return { ok: true, parsed };
}

/**
 * 落盘：先写 `<voiceId>.wav.tmp` 再 rename。
 *
 * rename 是原子的，所以磁盘上要么没有这份音频、要么是一份完整的：写一半的时候进程被结束，
 * 留下的只是一个 `.tmp`，不会变成会话里一条点开报错的语音。
 */
function writeNoteFile(sessionId, voiceId, bytes) {
  const dir = sessionNotesDir(sessionId);
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, `${voiceId}.wav`);
  const tmp = `${target}.tmp`;
  try {
    fs.writeFileSync(tmp, bytes, { mode: 0o644 });
    fs.renameSync(tmp, target);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 临时文件清不掉也不该把错误盖掉 */ }
    throw error;
  }
  return target;
}

/** 转写失败时把刚落的那份收掉：会话里不该留下一条「有音频、没文字也没人认领」的文件。 */
function removeNoteFile(file) {
  try { fs.rmSync(file, { force: true }); } catch { /* 收不掉就留着，按龄与删会话两条路仍会带走它 */ }
}

/**
 * 会话被删时连带清掉它的语音目录。
 *
 * 只认 `deleteSessionData`（真正删会话）这一条路：归档不动文件。清不掉不算失败 —— 删除会话
 * 本身不允许被这批附属文件挡住，与那个文件里「cache 清理是 best effort」同一口径。
 *
 * @param {Iterable<string>} sessionIds
 * @returns {number} 真的删掉的目录数（测试用；生产不看这个数）。
 */
function removeSessionVoiceNotes(sessionIds) {
  let removed = 0;
  const root = voiceNotesRoot();
  for (const id of sessionIds || []) {
    const sessionId = typeof id === 'string' ? id.trim() : '';
    if (!sessionId || !SESSION_ID_RE.test(sessionId)) continue;
    const dir = path.join(root, sessionId);
    // 只删确在这一支目录底下的东西：`unfiled` 跟着「删掉的会话」一起清没有意义。
    if (!dir.startsWith(`${root}${path.sep}`)) continue;
    try {
      if (!fs.existsSync(dir)) continue;
      fs.rmSync(dir, { recursive: true, force: true });
      removed += 1;
    } catch (error) {
      log(`清语音目录失败（不影响删会话）：${sessionId}`, error && error.message ? error.message : error);
    }
  }
  return removed;
}

/**
 * POST /api/mobile/v1/voice/note
 *
 * body（JSON 主路）：`{ audio: <base64 WAV>, durationMs?, sessionId?, provider?, lang? }`
 * 也接受裸 `audio/wav`（本机调试）。
 * → `{ ok, text, lang?, provider, durationMs, voiceId, path, bytes }`
 *
 * 顺序：读 → 校验 → 落盘 → 转写 → 回包；转写失败把文件收掉再回错。provider 交给网关注明
 * `mode: 'note'`：先取语音消息那格的 `defaultBatch`，空则跟随 `default`，再不行挑第一家能整段的
 * （那套判定在 `registry.defaultId`，这里不复制）。
 */
async function handleVoiceNote(ctx, req, res) {
  noteContext(ctx);
  const read = await readNoteBody(req);
  if (!read.ok) {
    return sendJson(res, httpStatusOf(read.error.code), { ok: false, error: errorPayload(read.error) });
  }
  const body = read.body && typeof read.body === 'object' ? read.body : {};
  const checked = validateNoteAudio(read.audio);
  if (!checked.ok) {
    return sendJson(res, httpStatusOf(checked.error.code), { ok: false, error: errorPayload(checked.error) });
  }
  let gateway;
  try {
    gateway = voiceGatewayFor(ctx);
  } catch {
    return sendJson(res, httpStatusOf(VOICE_ERRORS.FAILED), { ok: false, error: { code: VOICE_ERRORS.FAILED, message: '语音服务没起来' } });
  }

  const sessionId = cleanSessionId(body.sessionId);
  const explicit = typeof body.provider === 'string' ? body.provider.trim() : '';
  const lang = typeof body.lang === 'string' && body.lang.trim() ? body.lang.trim() : 'auto';

  // 词库素材：能拿到这个会话的工作区就带上（术语纠正 / 热词都从它来），拿不到就传空 ——
  // 不为了补上下文再去另找一份来源，`gateway.buildHints` 已经有「素材不足就只带学到的那层」。
  let cwd = '';
  if (sessionId !== UNFILED_SESSION) {
    try { cwd = await cwdOf(ctx, sessionId); } catch { cwd = ''; }
  }

  const voiceId = newVoiceId();
  let file;
  try {
    file = writeNoteFile(sessionId, voiceId, read.audio);
  } catch (error) {
    log('语音消息落盘失败', error && error.message ? error.message : error);
    return sendJson(res, httpStatusOf(VOICE_ERRORS.FAILED), {
      ok: false,
      error: { code: VOICE_ERRORS.FAILED, message: '语音消息没存下来' },
    });
  }

  let result;
  try {
    result = await gateway.transcribe({ audio: read.audio, ...transcribeOptions({ providerId: explicit, lang, cwd }) });
  } catch (error) {
    removeNoteFile(file);
    const payload = errorPayload(error);
    return sendJson(res, httpStatusOf(payload.code), { ok: false, error: payload });
  }

  return sendJson(res, 200, {
    ok: true,
    text: result.text,
    ...(result.lang ? { lang: result.lang } : {}),
    provider: result.provider,
    durationMs: result.durationMs,
    voiceId,
    path: file,
    bytes: read.audio.length,
  });
}

module.exports = {
  handleVoiceNote,
  voiceNotesRoot,
  sessionNotesDir,
  cleanSessionId,
  newVoiceId,
  removeSessionVoiceNotes,
  transcribeOptions,
};
