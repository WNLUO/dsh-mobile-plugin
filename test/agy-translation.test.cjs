// 2026-12-14：agyTranslationEnabled 打开后的译文显示守卫（开关在本文件开头打开；关着的行为见 agy-translation-off）。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const LIB = path.resolve(__dirname, '../lib');
require(path.join(LIB, 'mobile/agy-translation.cjs')).configureTranslation({ enabled: () => true });
const { deriveMessages } = require(path.join(LIB, 'mobile/history-derive.js'));
const event = (type, seq, data) => ({ type, seq, time: seq, data });
const reply = (id = 'reply', seq = 3) => event('assistant/message', seq, { turn: 1, message: { id, role: 'assistant', content: [
  { type: 'text', text: 'Original <signature>literal</signature> ' },
  { type: 'reasoning', text: 'Existing thought' },
  { type: 'tool-call', id: 'call', name: 'read', arguments: '{}' },
  { type: 'text', text: 'reply' },
  { type: 'image', attachment: { attachmentId: 'image', mediaType: 'image/png' } },
] } });
const translation = (seq = 4, text = '译文', messageId = 'reply') => event('plugin:agy-link/translation', seq, { messageId, text });
const page = () => [event('user/message', 1, { id: 'user', role: 'user', content: [{ type: 'text', text: 'Question' }] }),
  event('turn/start', 2, { turn: 1 }), reply()];

test('history replaces reply, preserves existing process indices and leaves raw events untouched', () => {
  const events = [...page(), translation()];
  const raw = structuredClone(events);
  const rows = deriveMessages(events, 'agy-history-test');
  assert.match(rows.find(row => row.id === 'reply').text, /^译文\n\n✦ Gemini 译文/);
  assert.match(rows.find(row => row.id === 'reply').text, /「过程」/);
  assert.doesNotMatch(rows.find(row => row.id === 'reply').text, /未支持的内容块/);
  assert.deepEqual(events, raw);
  assert.equal(JSON.stringify(rows).includes('Original <signature>'), false);
  const steps = rows.find(row => row.id === 'user').turnProcess.steps;
  assert.equal(steps.find(step => step.summary === 'Existing thought').index, 1);
  assert.equal(steps.find(step => step.callId === 'call').seq, 3);
  assert.ok(steps.some(step => step.kind === 'think' && step.summary === '查看原文'));
  assert.equal(rows.find(row => row.id === 'reply').images[0].attachmentId, 'image');
});

const agy = require(path.join(LIB, 'mobile/agy-translation.cjs'));
const { EventEmitter } = require('node:events');
const { handleSessionStep } = require(path.join(LIB, 'mobile/session-step.js'));
const { handleStream } = require(path.join(LIB, 'mobile/stream.js'));
const { handleMessages, buildMessagesSnapshot } = require(path.join(LIB, 'mobile/session-snapshot.js'));
const { buildMirrorWarmSnapshots } = require(path.join(LIB, 'mobile/session-mirror.js'));
const { historyViaPage } = require(path.join(LIB, 'mobile/host-bridge/shims.js'));
const ok = value => ({ result: { ok: true, value } });

class Response extends EventEmitter {
  constructor() { super(); this.parts = []; this.writableLength = 0; this.writableEnded = false; this.destroyed = false; }
  writeHead(status, headers) { this.status = status; this.headers = headers; }
  setHeader() {}
  flushHeaders() {}
  flush() {}
  write(chunk) { this.parts.push(String(chunk)); return true; }
  end(chunk) { if (chunk) this.parts.push(String(chunk)); this.writableEnded = true; this.emit('finish'); }
  json() { return JSON.parse(this.parts.join('')); }
  frames() { return this.parts.join('').split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6))); }
}
function context(events, frames = [], sessionId = 'test') {
  return { apiProxy: {
    sessions: { history: async ({ payload }) => ok({ events: payload.beforeSeq == null ? events : events.filter(e => e.seq < payload.beforeSeq), hasMore: false }) },
    events: { mux: async function* () { for (const event of frames) yield { payload: { type: 'session/event', sessionId, event } }; } },
  } };
}
const request = (url) => ({ url, headers: {} });

test('latest seq wins across pages, cache version replaces derived result without mutating it', () => {
  const events = page(), sessionId = 'agy-cache-test';
  const before = deriveMessages(events, sessionId);
  agy.noteTranslation(sessionId, translation(100, '最新'));
  const after = deriveMessages(events, sessionId);
  assert.notEqual(before, after);
  assert.match(before.find(row => row.id === 'reply').text, /^Original/);
  assert.match(after.find(row => row.id === 'reply').text, /^最新/);
  const version = agy.translationVersion(sessionId);
  agy.noteTranslations(sessionId, [{ event: translation(4, '旧版') }]);
  assert.equal(agy.translationVersion(sessionId), version);
  assert.equal(deriveMessages(events, sessionId), after);
  assert.match(deriveMessages(events, 'agy-other-session').find(row => row.id === 'reply').text, /^Original/);
  assert.match(deriveMessages([...events, translation(5, '无会话缓存')]).find(row => row.id === 'reply').text, /^无会话缓存/);
});

test('cache caps entries and sessions; whole page retains translations above 500 and invalid events do nothing', () => {
  const sessionId = 'agy-cap-test';
  for (const invalid of [translation(-1), translation(0.5), translation(5, ''), translation(5, '  '), translation(5, 'x', ''), { ...translation(), seq: undefined }]) {
    assert.equal(agy.noteTranslation(sessionId, invalid), false);
  }
  const events = Array.from({ length: agy.MAX_PER_SESSION + 1 }, (_, i) => translation(i + 10, '译' + i, 'm' + i));
  const current = agy.noteTranslations(sessionId, events.reverse());
  assert.equal(current.size, 501);
  assert.match(agy.translateEvent(sessionId, reply('m0'), current).data.message.content[0].text, /^译0/);
  assert.equal(agy.translateEvent(sessionId, reply('m0')).data.message.content[0].text, reply().data.message.content[0].text);
  assert.match(agy.translateEvent(sessionId, reply('m500')).data.message.content[0].text, /^译500/);
  for (let i = 0; i < agy.MAX_SESSIONS; i++) agy.noteTranslation('agy-bucket-' + i, translation(i + 1));
  assert.equal(agy.noteTranslations(sessionId, []).size, 0);
});

test('no translation keeps original event and projection; translated projection preserves all real indices', () => {
  const source = reply(), snapshot = structuredClone(source);
  assert.equal(agy.translateEvent('agy-none', source), source);
  assert.equal(agy.noteTranslations('agy-none', [source]).size, 0);
  agy.noteTranslation('agy-blocks', translation());
  const projected = agy.translateEvent('agy-blocks', source);
  assert.deepEqual(source, snapshot);
  assert.equal(projected.data.message.content[1], source.data.message.content[1]);
  assert.equal(projected.data.message.content[2], source.data.message.content[2]);
  assert.equal(projected.data.message.content[4], source.data.message.content[4]);
  assert.equal(projected.data.message.content[3], null);
  assert.equal(projected.data.message.content.at(-1).text, 'Original <signature>literal</signature> reply');
});

test('history bridge prescans full page and keeps raw content for original detail', async () => {
  const events = [...page(), translation(50, '桥接译文')];
  const requests = [];
  const ctx = { get: key => key === 'typertGateway' ? {
    stream: async function* () { yield { type: 'snapshot', cursor: 50 }; },
    invoke: async req => { requests.push(req); return { records: events.map(event => ({ type: 'event', event })), hasMore: true }; },
  } : null };
  const response = await historyViaPage(ctx, { sessionId: 'agy-bridge', beforeSeq: 51, maxMessages: 20 });
  assert.deepEqual(response.result.value.events, events);
  assert.equal(requests[0].args.request.beforeSeq, 51);
  assert.match(deriveMessages(page(), 'agy-bridge').find(row => row.id === 'reply').text, /^桥接译文/);
});

test('original and existing reasoning/tool details read exact raw positions including subagent address', async () => {
  const events = page(), ctx = context(events);
  let lastPayload;
  const read = ctx.apiProxy.sessions.history;
  ctx.apiProxy.sessions.history = (...args) => { lastPayload = args[0].payload; return read(...args); };
  for (const [kind, extra, expected] of [
    ['think', 'index=' + agy.ORIGINAL_INDEX, 'Original <signature>literal</signature> reply'],
    ['think', 'index=1', 'Existing thought'],
    ['tool', 'callId=call', undefined],
  ]) {
    const res = new Response();
    await handleSessionStep(ctx, request(`/session/step?sessionId=agy-detail&kind=${kind}&seq=3&${extra}&parentSessionId=parent&mode=one-shot`), res);
    assert.equal(res.status, 200);
    if (expected) assert.equal(res.json().step.text, expected);
    else assert.equal(res.json().step.argsRaw, '{}');
    assert.equal(lastPayload.parentSessionId, 'parent');
    assert.equal(lastPayload.mode, 'one-shot');
  }
  const missing = new Response();
  await handleSessionStep(ctx, request(`/session/step?sessionId=agy-detail&kind=think&seq=99&index=${agy.ORIGINAL_INDEX}`), missing);
  assert.equal(missing.status, 404);
});

test('history pagination and single mirror snapshot share translated body and original process', async () => {
  const events = [...page(), translation(30, '分页镜像译文')];
  const ctx = context(events), res = new Response();
  await handleMessages(ctx, request('/session/messages?sessionId=agy-page&beforeSeq=31&limit=20'), res);
  assert.equal(res.status, 200);
  const history = res.json();
  const snapshot = await buildMessagesSnapshot(ctx, 'agy-page', 20);
  for (const result of [history, snapshot]) {
    assert.equal(result.ok, true);
    assert.match(result.items.find(row => row.id === 'reply').text, /^分页镜像译文/);
    assert.ok(result.items.find(row => row.id === 'user').turnProcess.steps.some(step => step.index === agy.ORIGINAL_INDEX));
  }
});

test('warm mirror cache invalidates on translation even when host summary timestamp stays the same', async () => {
  const ctx = context(page());
  const options = { limit: 20, maxSessions: 1 };
  const summaries = [{ sessionId: 'agy-mirror-cache', updatedAt: 123, running: false }];
  const before = await buildMirrorWarmSnapshots(ctx, summaries, null, options);
  agy.noteTranslation('agy-mirror-cache', translation(100, '镜像新译文'));
  const after = await buildMirrorWarmSnapshots(ctx, summaries, null, options);
  assert.match(before['agy-mirror-cache'].items.find(row => row.id === 'reply').text, /^Original/);
  assert.match(after['agy-mirror-cache'].items.find(row => row.id === 'reply').text, /^镜像新译文/);
});

async function streamFrames(sessionId, live, history = [], lastSeq) {
  const ctx = context(history, live, sessionId), res = new Response();
  await handleStream(ctx, request('/session/stream?sessionId=' + sessionId + (lastSeq == null ? '' : '&lastSeq=' + lastSeq)), res);
  return { frames: res.frames(), ctx };
}

test('live translation triggers resync without resending an old assistant seq or leaking translation payload', async () => {
  const sessionId = 'agy-live';
  const { frames } = await streamFrames(sessionId, [reply(), translation(4), event('turn/end', 5, { turn: 1 })]);
  assert.equal(frames.filter(frame => frame.type === 'assistant/message').length, 1);
  assert.equal(frames.some(frame => frame.type === agy.TRANSLATION_EVENT), false);
  assert.ok(frames.some(frame => frame.type === 'session/resync-required' && frame.oldestSeq === 0 && !frame.final));
  const snapshot = deriveMessages(page(), sessionId);
  assert.match(snapshot.find(row => row.id === 'reply').text, /^译文/);
  assert.ok(snapshot.find(row => row.id === 'user').turnProcess.steps.some(step => step.index === agy.ORIGINAL_INDEX));
});

test('replay prescans later translation, emits translated reply once and resyncs for older replies', async () => {
  const events = [...page(), translation(4, '回放译文')];
  const { frames } = await streamFrames('agy-replay', [], events, 2);
  const replies = frames.filter(frame => frame.type === 'assistant/message');
  assert.equal(replies.length, 1);
  assert.match(replies[0].data.message.content[0].text, /^回放译文/);
  assert.equal(replies[0].data.message.content.some(block => block === null || block.type === 'reasoning'), false);
  assert.equal(frames.some(frame => frame.type === agy.TRANSLATION_EVENT), false);
  assert.ok(frames.some(frame => frame.type === 'session/resync-required' && frame.oldestSeq === 0));
  const old = await streamFrames('agy-replay-old', [], events, 3);
  assert.equal(old.frames.some(frame => frame.type === 'assistant/message'), false);
  assert.ok(old.frames.some(frame => frame.type === 'session/resync-required' && frame.oldestSeq === 0));
});

test('translation already cached is projected live and untranslatable sessions emit no extra refresh', async () => {
  agy.noteTranslation('agy-pretranslated', translation(10, '先译后投影'));
  const translated = await streamFrames('agy-pretranslated', [reply()]);
  assert.match(translated.frames.find(frame => frame.type === 'assistant/message').data.message.content[0].text, /^先译后投影/);
  assert.ok(translated.frames.some(frame => frame.type === 'session/resync-required' && !frame.final), 'cached translation also refreshes the original process entry');
  const plain = await streamFrames('agy-plain', [reply()]);
  assert.deepEqual(plain.frames.filter(frame => frame.type === 'assistant/message')[0].data.message.content,
    reply().data.message.content.filter(block => block.type !== 'reasoning').map(block => block.type === 'tool-call' ? { type: 'tool-call', id: block.id, name: block.name } : block));
  assert.equal(plain.frames.some(frame => frame.type === 'session/resync-required' && !frame.final), false);
});

test('every open stream refreshes even when another stream or history cached this translation first', async () => {
  const id = 'agy-multiple-streams';
  agy.noteTranslation(id, translation());
  for (let i = 0; i < 2; i++) {
    const { frames } = await streamFrames(id, [translation(), translation()]);
    assert.equal(frames.filter(frame => frame.type === 'session/resync-required' && !frame.final).length, 1);
  }
});

test('multiple translated replies keep distinct seq details and original text follows existing detail size cap', async () => {
  const first = reply('first', 3), second = reply('second', 4);
  second.data.message.content = [{ type: 'text', text: 'B'.repeat(200001) }];
  const events = [...page().slice(0, 2), first, second, translation(5, '一', 'first'), translation(6, '二', 'second')];
  const rows = deriveMessages(events, 'agy-multiple-replies');
  const originals = rows.find(row => row.id === 'user').turnProcess.steps.filter(step => step.index === agy.ORIGINAL_INDEX);
  assert.deepEqual(originals.map(step => step.seq), [3, 4]);
  const ctx = context(events), res = new Response();
  await handleSessionStep(ctx, request(`/session/step?sessionId=agy-multiple-replies&kind=think&seq=4&index=${agy.ORIGINAL_INDEX}`), res);
  assert.equal(res.status, 200);
  assert.equal(res.json().step.text, 'B'.repeat(200000));
  assert.equal(res.json().step.truncated, true);
});

// Independent review R1: an old App may ignore SSE resync and rely on incremental HTTP reads.
test('R1 afterSeq returns translated old reply and original process before advancing the cursor', async () => {
  const events = [...page(), event('turn/end', 4, { turn: 1, reason: { kind: 'completed' } }), translation(5, '增量新译文')];
  const ctx = context(events), res = new Response();
  await handleMessages(ctx, request('/session/messages?sessionId=agy-review-incremental&afterSeq=4'), res);
  const body = res.json();
  assert.equal(res.status, 200);
  assert.match(body.items.find(row => row.id === 'reply')?.text || '', /^增量新译文/);
  assert.ok(body.items.some(row => row.turnProcess?.steps.some(step => step.index === agy.ORIGINAL_INDEX && step.seq === 3)));
  assert.equal(body.lastSeq, 5);
  const next = new Response();
  await handleMessages(ctx, request('/session/messages?sessionId=agy-review-incremental&afterSeq=5'), next);
  assert.deepEqual(next.json().items, []);
});

test('R1 missing translation target requires an authoritative snapshot without advancing the cursor', async () => {
  const res = new Response();
  await handleMessages(context([translation(5)]), request('/session/messages?sessionId=agy-review-missing&afterSeq=4'), res);
  assert.equal(res.json().resyncRequired, true);
  assert.equal(res.json().lastSeq, 4);
});

test('R2 split history page keeps an original process entry on a visible assistant carrier', async () => {
  const id = 'agy-review-split';
  agy.noteTranslation(id, translation(5, '切页译文'));
  const ctx = context(page()), res = new Response();
  await handleMessages(ctx, request(`/session/messages?sessionId=${id}&beforeSeq=4&limit=1`), res);
  const body = res.json();
  assert.equal(body.items.length, 1);
  assert.match(body.items[0].text, /^切页译文/);
  const step = body.items[0].turnProcess?.steps.find(step => step.index === agy.ORIGINAL_INDEX);
  assert.ok(step, 'reply-only page still exposes the original');
  assert.equal(step.seq, 3);
  const detail = new Response();
  await handleSessionStep(ctx, request(`/session/step?sessionId=${id}&kind=think&seq=${step.seq}&index=${step.index}`), detail);
  assert.equal(detail.json().step.text, 'Original <signature>literal</signature> reply');
  assert.equal(body.items[0].turnProcess.steps.find(step => step.summary === 'Existing thought').index, 1);
});

test('R2 truncated mirror and turnless translated reply both keep clickable original steps', async () => {
  const id = 'agy-review-cropped-mirror';
  agy.noteTranslation(id, translation(5));
  const snapshot = await buildMessagesSnapshot(context(page()), id, 1);
  assert.equal(snapshot.items.length, 1);
  assert.ok(snapshot.items[0].turnProcess?.steps.some(step => step.index === agy.ORIGINAL_INDEX));
  const oldReply = reply();
  delete oldReply.data.turn;
  const rows = deriveMessages([oldReply], id);
  assert.ok(rows[0].turnProcess?.steps.some(step => step.index === agy.ORIGINAL_INDEX && step.seq === 3));
});
