// 2026-12-11：语音消息（/voice/note）的守卫——格式与时长上限、落盘、provider 选择、删会话连带清语音。
'use strict';

/**
 * 语音消息（`lib/mobile/voice/note.js`，契约 §8）的纯本地仿真测试。
 *
 * 钉住的是「这条路由和 `/voice/transcribe` 不一样的六件事」：
 *  - 音频落 `<DSH_HOME>/storages/mobile-plugin/voice-notes/<sessionId>/`，不进收件箱；
 *  - 坏 WAV / 超时长 / 超体积先拒，**磁盘上不留任何东西**；
 *  - 转写失败把刚落的那份收掉（会话里不许出现点开没声的文件）；
 *  - provider 先取 `defaultBatch`，空则跟随 `default`；
 *  - 一家可用都没有时按网关既有的 `voice-provider-missing` 报错，不静默换家；
 *  - 删会话（`deleteSessionData`）连带删语音目录，归档不在这条路上。
 *
 * 不联网：宿主那一层是假的 `ctx.speechToText`，配置与落盘都在临时 DSH_HOME 里。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const protocol = require('../lib/mobile/voice/protocol.js');
const note = require('../lib/mobile/voice/note.js');
const runtime = require('../lib/mobile/voice/runtime.js');
const sessionCleanup = require('../lib/session-cleanup.cjs');

const { VOICE_ERRORS } = protocol;

/** 每个用例一份临时 DSH_HOME：语音配置、词库、语音目录都落在里面。 */
function tempHome(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `dsh-voice-note-${label}-`));
}

/** 换掉 DSH_HOME，并在用例结束时还原（并行开发时别的守卫也在读 env）。 */
function useHome(t, label) {
  const home = tempHome(label);
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  runtime.resetForTests();
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    runtime.resetForTests();
    try { fs.rmSync(home, { recursive: true, force: true }); } catch { /* 已经没了 */ }
  });
  return home;
}

function pcmOf(seconds) {
  return Buffer.alloc(Math.round(protocol.BYTES_PER_SECOND * seconds));
}

function wavOf(seconds) {
  return protocol.buildWav(pcmOf(seconds));
}

/** 假的宿主语音服务：回一句固定文本，可选地抛错（验转写失败那条）。 */
function fakeSpeechService(options = {}) {
  return {
    async transcribe() {
      if (options.fail) throw new Error('上游挂了');
      return { text: options.text || '这是一段语音消息', lang: options.lang };
    },
  };
}

/** 只提供 `speechToText` 的假 ctx：网关据此判定 host 可用。 */
function ctxWithSpeech(service) {
  return { get: (name) => (name === 'speechToText' ? service : null) };
}

/** 假的请求：`readJsonBody` / `readRawBody` 只认 data/end 事件。 */
function fakeReq({ method = 'POST', url = '/', headers = {}, body = null } = {}) {
  const { EventEmitter } = require('node:events');
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = headers;
  req.destroy = () => {};
  process.nextTick(() => {
    if (Buffer.isBuffer(body) && body.length > 0) req.emit('data', body);
    req.emit('end');
  });
  return req;
}

function fakeRes() {
  return {
    status: null,
    body: null,
    writeHead(status) { this.status = status; },
    end(raw) { try { this.body = JSON.parse(raw.toString()); } catch { this.body = raw; } },
    req: { headers: {} },
  };
}

/** 走一次 /voice/note 的 JSON 主路。 */
async function postNote(ctx, payload) {
  const res = fakeRes();
  const body = Buffer.from(JSON.stringify(payload));
  await note.handleVoiceNote(
    ctx,
    fakeReq({ url: '/api/mobile/v1/voice/note', headers: { 'content-type': 'application/json' }, body }),
    res,
  );
  return res;
}

/** 语音目录下所有文件（递归），断言「落没落盘」用。 */
function filesUnder(dir) {
  const out = [];
  const visit = (current) => {
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) visit(full);
      else out.push(full);
    }
  };
  visit(dir);
  return out;
}

// ── 1. 上限与格式：先拒，且不留盘 ─────────────────────────────

test('语音消息：坏 WAV 回 400 voice-invalid-audio，磁盘上不留东西', async (t) => {
  const home = useHome(t, 'bad-wav');
  const res = await postNote(ctxWithSpeech(fakeSpeechService()), { audio: Buffer.from('not a wav at all').toString('base64') });
  assert.equal(res.status, 400);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.error.code, VOICE_ERRORS.INVALID_AUDIO);
  assert.deepEqual(filesUnder(path.join(home, 'storages', 'mobile-plugin', 'voice-notes')), []);
});

test('语音消息：超过 120 秒回 413 voice-too-long，磁盘上不留东西', async (t) => {
  const home = useHome(t, 'too-long');
  const res = await postNote(ctxWithSpeech(fakeSpeechService()), { audio: wavOf(protocol.DEFAULT_MAX_SECONDS + 1).toString('base64') });
  assert.equal(res.status, 413);
  assert.equal(res.body.error.code, VOICE_ERRORS.TOO_LONG);
  assert.deepEqual(filesUnder(path.join(home, 'storages', 'mobile-plugin', 'voice-notes')), []);
});

test('语音消息：超过 8 MiB 回 413 voice-too-large，磁盘上不留东西', async (t) => {
  const home = useHome(t, 'too-large');
  const oversized = Buffer.concat([wavOf(1), Buffer.alloc(protocol.DEFAULT_MAX_BYTES)]);
  const res = await postNote(ctxWithSpeech(fakeSpeechService()), { audio: oversized.toString('base64') });
  assert.equal(res.status, 413);
  assert.equal(res.body.error.code, VOICE_ERRORS.TOO_LARGE);
  assert.deepEqual(filesUnder(path.join(home, 'storages', 'mobile-plugin', 'voice-notes')), []);
});

// ── 2. 正常路径：落盘 + 回包 ────────────────────────────────

test('语音消息：正常路径落会话目录，回包字段齐全，文件字节与请求一致', async (t) => {
  const home = useHome(t, 'ok');
  const wav = wavOf(1.5);
  const res = await postNote(ctxWithSpeech(fakeSpeechService({ text: '明早九点开会' })), {
    audio: wav.toString('base64'),
    sessionId: 'sess_note-ok',
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  // 后处理（标点 / ITN）是网关那一层的事，这里只认「转写结果原样带回来」。
  assert.match(res.body.text, /明早九点开会/);
  assert.equal(res.body.provider, 'host');
  assert.equal(res.body.durationMs, 1500);
  assert.equal(res.body.bytes, wav.length);
  assert.match(res.body.voiceId, /^note-\d+-[a-z0-9]{6}$/);

  const dir = path.join(home, 'storages', 'mobile-plugin', 'voice-notes', 'sess_note-ok');
  assert.equal(res.body.path, path.join(dir, `${res.body.voiceId}.wav`));
  assert.equal(Buffer.compare(fs.readFileSync(res.body.path), wav), 0);
  // 只落一份：不留 .tmp，也不在收件箱那套目录里留第二份。
  assert.deepEqual(filesUnder(dir), [res.body.path]);
  assert.equal(fs.existsSync(path.join(home, 'mobile-inbox')), false);
});

test('语音消息：没带 sessionId 时落到 unfiled，不认的 id 也归到那里', async (t) => {
  const home = useHome(t, 'unfiled');
  const wav = wavOf(0.5);

  const first = await postNote(ctxWithSpeech(fakeSpeechService()), { audio: wav.toString('base64') });
  assert.equal(first.status, 200);
  assert.equal(note.cleanSessionId(''), 'unfiled');
  assert.equal(note.cleanSessionId('../../etc'), 'unfiled');
  assert.equal(note.cleanSessionId('sess_ok-1'), 'sess_ok-1');
  assert.ok(first.body.path.startsWith(path.join(home, 'storages', 'mobile-plugin', 'voice-notes', 'unfiled')));

  const second = await postNote(ctxWithSpeech(fakeSpeechService()), { audio: wav.toString('base64'), sessionId: '../escape' });
  assert.equal(second.status, 200);
  assert.ok(second.body.path.startsWith(path.join(home, 'storages', 'mobile-plugin', 'voice-notes', 'unfiled')));
});

test('语音消息：本机调试的裸 audio/wav 也收，落到 unfiled', async (t) => {
  const home = useHome(t, 'raw');
  const res = fakeRes();
  await note.handleVoiceNote(
    ctxWithSpeech(fakeSpeechService({ text: '裸字节这条路' })),
    fakeReq({ url: '/api/mobile/v1/voice/note', headers: { 'content-type': 'audio/wav' }, body: wavOf(0.4) }),
    res,
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.bytes, wavOf(0.4).length);
  assert.ok(res.body.path.startsWith(path.join(home, 'storages', 'mobile-plugin', 'voice-notes', 'unfiled')));
});

// ── 3. provider 选择与失败 ──────────────────────────────────

test('语音消息：交给网关的是「语音消息那一档」，body 显式点名才覆盖', () => {
  const options = note.transcribeOptions({ lang: 'zh', cwd: '/tmp/proj' });
  // mode 必须是 note：实时那一档会把「只有流式的 provider」也当默认，语音消息落到那家就报错。
  assert.equal(options.mode, 'note');
  assert.equal(options.lang, 'zh');
  assert.deepEqual(options.hints, { cwd: '/tmp/proj' });
  assert.equal(options.providerId, undefined);

  const explicit = note.transcribeOptions({ providerId: ' volc ', lang: '', cwd: '' });
  assert.equal(explicit.providerId, 'volc');
  assert.equal(explicit.lang, 'auto');
  assert.deepEqual(explicit.hints, {});
});

/** 写一份语音配置：只用到「默认项」这一格，provider 配置留空。 */
function writeSettings(home, patch) {
  const dir = path.join(home, 'storages', 'mobile-plugin');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'voice-settings.json'), JSON.stringify({
    version: 1,
    enabled: true,
    default: 'host',
    defaultBatch: '',
    providers: {},
    ...patch,
  }));
}

test('语音消息：defaultBatch 为空时跟随 default，指定了就按它走', async (t) => {
  const home = useHome(t, 'defaults');
  writeSettings(home, { default: 'host', defaultBatch: '' });
  const wav = wavOf(0.3);

  const fallback = await postNote(ctxWithSpeech(fakeSpeechService()), { audio: wav.toString('base64') });
  assert.equal(fallback.status, 200);
  assert.equal(fallback.body.provider, 'host');

  runtime.resetForTests();
  writeSettings(home, { default: 'host', defaultBatch: 'host' });
  const explicitBatch = await postNote(ctxWithSpeech(fakeSpeechService()), { audio: wav.toString('base64') });
  assert.equal(explicitBatch.status, 200);
  assert.equal(explicitBatch.body.provider, 'host');
});

test('语音消息：一家可用都没有时报 voice-provider-missing，且不落盘', async (t) => {
  const home = useHome(t, 'no-provider');
  // 空 ctx：宿主没装语音包；临时 DSH_HOME 里也没有任何厂商 key。
  const res = await postNote({}, { audio: wavOf(0.5).toString('base64') });
  assert.equal(res.status, 503);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.error.code, VOICE_ERRORS.PROVIDER_MISSING);
  assert.deepEqual(filesUnder(path.join(home, 'storages', 'mobile-plugin', 'voice-notes')), []);
});

test('语音消息：转写失败回 502 并把刚落的那份收掉', async (t) => {
  const home = useHome(t, 'fail');
  const res = await postNote(ctxWithSpeech(fakeSpeechService({ fail: true })), {
    audio: wavOf(1).toString('base64'),
    sessionId: 'sess_note-fail',
  });
  assert.equal(res.status, 502);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.error.code, VOICE_ERRORS.FAILED);
  assert.deepEqual(filesUnder(path.join(home, 'storages', 'mobile-plugin', 'voice-notes')), []);
});

// ── 4. 生命周期：删会话连带删语音目录 ─────────────────────────

test('语音消息：删会话时语音目录一起删掉；不认识的 id 不碰', async (t) => {
  const home = useHome(t, 'cleanup');
  const root = path.join(home, 'storages', 'mobile-plugin', 'voice-notes');
  for (const id of ['sess_a', 'sess_b']) {
    fs.mkdirSync(path.join(root, id), { recursive: true });
    fs.writeFileSync(path.join(root, id, 'note-1-abcdef.wav'), 'x');
  }
  assert.equal(note.removeSessionVoiceNotes(['sess_a']), 1);
  assert.equal(fs.existsSync(path.join(root, 'sess_a')), false);
  assert.equal(fs.existsSync(path.join(root, 'sess_b')), true);

  // 路径穿越形态的 id 一律跳过，不能借这个口子删到别处。
  assert.equal(note.removeSessionVoiceNotes(['../storages']), 0);
});

test('语音消息：deleteSessionData 删掉日志目录的同时清掉这条会话的语音', async (t) => {
  const home = useHome(t, 'session-cleanup');
  const sessionDir = path.join(home, 'sessions', 'proj', 'sess_gone');
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'session.jsonl'), `${JSON.stringify({ id: 'sess_gone' })}\n`);

  const voiceDir = path.join(home, 'storages', 'mobile-plugin', 'voice-notes', 'sess_gone');
  fs.mkdirSync(voiceDir, { recursive: true });
  fs.writeFileSync(path.join(voiceDir, 'note-1-abcdef.wav'), 'x');

  const removed = await sessionCleanup.deleteSessionData(['sess_gone']);
  assert.deepEqual(removed, ['sess_gone']);
  assert.equal(fs.existsSync(sessionDir), false);
  assert.equal(fs.existsSync(voiceDir), false);
});
