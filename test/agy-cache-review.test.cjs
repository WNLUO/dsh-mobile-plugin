// 2026-12-14：agyTranslationEnabled 打开后的译文显示守卫（开关在本文件开头打开；关着的行为见 agy-translation-off）。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const LIB = path.resolve(__dirname, '../lib/mobile');
const agy = require(path.join(LIB, 'agy-translation.cjs'));
agy.configureTranslation({ enabled: () => true });
const { historyViaPage } = require(path.join(LIB, 'host-bridge/shims.js'));
const { deriveMessages } = require(path.join(LIB, 'history-derive.js'));
const translation = (seq, text = '最新译文', messageId = 'reply') => ({
  type: agy.TRANSLATION_EVENT, seq, data: { messageId, text },
});
const reply = (id = 'reply', seq = 3) => ({ type: 'assistant/message', seq, time: seq,
  data: { turn: 1, message: { id, role: 'assistant', content: [{ type: 'text', text: 'Original' }] } },
});
function evictText(id) {
  agy.noteTranslation(id, translation(5000));
  for (let i = 0; i < 500; i++) agy.noteTranslation(id, translation(6000 + i, '别条译文', 'other-' + i));
}
function host(events, recover, cursor = 7000) {
  const calls = [], follows = [];
  const ctx = { get: key => key === 'typertGateway' ? {
    stream: async function* (req) { follows.push(req); yield { type: 'snapshot', cursor }; },
    invoke: async req => {
      calls.push(req);
      if (calls.length === 1) return { records: events.map(event => ({ type: 'event', event })), hasMore: true };
      return recover(req.args.request);
    },
  } : null };
  return { ctx, calls, follows };
}
const restored = event => ({ records: [{ type: 'event', event }], hasMore: true });

test('R3 text eviction never admits seq4 after known seq5000', () => {
  const id = 'cache-review-text';
  evictText(id);
  const source = reply();
  const values = agy.noteTranslations(id, [source, translation(4, '旧译文')]);
  assert.equal(values.has('reply'), false);
  assert.equal(agy.translateEvent(id, source, values), source);
});

test('R4 an immediately evicted old item does not change revision or report a cache change', () => {
  const id = 'cache-review-revision';
  evictText(id);
  const version = agy.translationVersion(id);
  assert.equal(agy.noteTranslation(id, translation(4, '旧译文')), false);
  assert.equal(agy.translationVersion(id), version);
  assert.equal(agy.noteTranslation(id, translation(5000)), false);
  assert.equal(agy.translationVersion(id), version);
  assert.equal(agy.noteTranslation(id, translation(2, '旧页首次出现', 'older-unseen')), false);
  assert.equal(agy.translationVersion(id), version);
});

test('R3 history restores exact newest translation and preserves page bounds, cursor and subagent address', async () => {
  const id = 'cache-review-history';
  evictText(id);
  const events = [reply(), translation(4, '旧译文')], raw = structuredClone(events);
  const { ctx, calls, follows } = host(events, () => restored(translation(5000)));
  const result = await historyViaPage(ctx, { sessionId: id, beforeSeq: 5, maxMessages: 2, parentSessionId: 'parent', mode: 'one-shot' });
  assert.equal(result.result.ok, true);
  assert.match(deriveMessages(result.result.value.events, id).find(row => row.id === 'reply').text, /^最新译文/);
  assert.deepEqual(result.result.value.events, raw);
  assert.deepEqual(events, raw);
  assert.equal(result.result.value.cursor, 7000);
  assert.equal(result.result.value.hasMore, true);
  assert.equal(calls.length, 2);
  assert.equal(follows.length, 1);
  const address = { kind: 'subagent', parentSessionId: 'parent', childSessionId: id, mode: 'one-shot' };
  assert.deepEqual(follows[0].args.request.address, address);
  assert.equal(calls[0].args.request.beforeSeq, 5);
  assert.deepEqual(calls[1].args.request, { address, throughSeq: 5000, beforeSeq: 5001, maxMessages: 1 });
});

test('R3 failed recovery returns the host error rather than the stale page', async () => {
  const id = 'cache-review-failure';
  evictText(id);
  const { ctx } = host([reply(), translation(4, '旧译文')], () => { throw Object.assign(new Error('host offline'), { code: 'host-offline' }); });
  const result = await historyViaPage(ctx, { sessionId: id, beforeSeq: 5 });
  assert.equal(result.result.ok, false);
  assert.equal(result.result.error.code, 'host-offline');
});

test('R3 a recovery must match both known seq and messageId', async () => {
  for (const [suffix, recovered] of [['seq', translation(4999)], ['id', translation(5000, '别条', 'other')]]) {
    const id = 'cache-review-mismatch-' + suffix;
    evictText(id);
    const { ctx } = host([reply(), translation(4, '旧译文')], () => restored(recovered));
    const result = await historyViaPage(ctx, { sessionId: id, beforeSeq: 5 });
    assert.equal(result.result.ok, false);
    assert.equal(result.result.error.code, 'translation-unavailable');
  }
});

test('R3 a page above 500 recovered replies keeps page-local text without expanding the body cache', async () => {
  const id = 'cache-review-wide';
  const events = Array.from({ length: 501 }, (_, i) => reply('wide-' + i, i + 1));
  for (let i = 0; i < 501; i++) agy.noteTranslation(id, translation(10000 + i, '最新-' + i, 'wide-' + i));
  for (let i = 0; i < 500; i++) agy.noteTranslation(id, translation(20000 + i, '较新别条', 'filler-' + i));
  const version = agy.translationVersion(id);
  const { ctx, calls } = host(events, request => restored(translation(request.throughSeq, '最新-' + (request.throughSeq - 10000), 'wide-' + (request.throughSeq - 10000))), 21000);
  const result = await historyViaPage(ctx, { sessionId: id, beforeSeq: 1000, maxMessages: 501 });
  assert.equal(result.result.ok, true);
  const values = agy.noteTranslations(id, result.result.value.events);
  for (let i = 0; i < 501; i++) assert.equal(values.get('wide-' + i)?.text, '最新-' + i);
  const rows = deriveMessages(result.result.value.events, id);
  assert.equal(rows.length, 501);
  assert.match(rows[0].text, /^最新-0/);
  assert.match(rows.at(-1).text, /^最新-500/);
  assert.equal(calls.length, 502);
  assert.equal(agy.noteTranslations(id, []).size, 500);
  assert.equal(agy.translationVersion(id), version);
  assert.equal(agy.translateEvent(id, reply('wide-0')).data.message.content[0].text, 'Original');
});

test('R3 newest-seq knowledge survives the 256-session body-cache eviction', async () => {
  const id = 'cache-review-session-eviction';
  agy.noteTranslation(id, translation(5000));
  for (let i = 0; i < 256; i++) agy.noteTranslation('cache-review-session-' + i, translation(100));
  assert.equal(agy.noteTranslations(id, []).size, 0);
  const { ctx, calls } = host([reply(), translation(4, '旧译文')], () => restored(translation(5000)));
  const result = await historyViaPage(ctx, { sessionId: id, beforeSeq: 5 });
  assert.equal(result.result.ok, true);
  assert.match(deriveMessages(result.result.value.events, id).find(row => row.id === 'reply').text, /^最新译文/);
  assert.equal(calls.length, 2);
});

test('R3 page-local metadata can follow attachment clones and rejects a later superseded value', async () => {
  const id = 'cache-review-copy';
  evictText(id);
  const { ctx } = host([reply()], () => restored(translation(5000)));
  const result = await historyViaPage(ctx, { sessionId: id, beforeSeq: 5 });
  assert.equal(result.result.ok, true);
  const source = result.result.value.events[0];
  const clone = { ...source, data: { ...source.data, message: { ...source.data.message, content: [{ type: 'text', text: 'Resolved original' }] } } };
  assert.equal(agy.carryTranslation(source, clone), clone);
  assert.match(deriveMessages([clone], id)[0].text, /^最新译文/);
  agy.noteTranslation(id, translation(5500, '更新译文'));
  const version = agy.translationVersion(id);
  assert.ok(version > 0);
  const values = agy.noteTranslations(id, [clone]);
  assert.equal(values.has('reply'), false);
  assert.equal(agy.translateEvent(id, clone, values), clone);
});

test('R3 page-local fingerprint changes on recovery while body revision stays stable', async () => {
  const id = 'cache-review-page-version';
  evictText(id);
  const events = [reply()];
  const version = agy.translationVersion(id);
  const before = agy.pageTranslationVersion(events, agy.noteTranslations(id, events));
  const { ctx } = host(events, () => restored(translation(5000)));
  const result = await historyViaPage(ctx, { sessionId: id, beforeSeq: 5 });
  assert.equal(result.result.ok, true);
  const after = agy.pageTranslationVersion(result.result.value.events, agy.noteTranslations(id, result.result.value.events));
  assert.notEqual(before, after);
  assert.equal(after, '5000');
  assert.equal(agy.translationVersion(id), version);
});

test('R3 event metadata works through lookback concatenation and stream replay projection', async () => {
  const id = 'cache-review-lookback';
  evictText(id);
  const { ctx } = host([reply()], () => restored(translation(5000)));
  const result = await historyViaPage(ctx, { sessionId: id, beforeSeq: 5 });
  const event = result.result.value.events[0];
  const values = agy.noteTranslations(id, [translation(4, '旧译文')].concat([{ event }]));
  assert.equal(values.get('reply').seq, 5000);
  const resolved = { ...event, data: { ...event.data, message: { ...event.data.message } } };
  assert.match(agy.translateEvent(id, resolved, values).data.message.content[0].text, /^最新译文/);
});

const { EventEmitter } = require('node:events');
const { createApiProxy } = require(path.join(LIB, 'host-bridge.js'));
class Response extends EventEmitter {
  constructor() { super(); this.parts = []; this.writableLength = 0; this.writableEnded = false; this.destroyed = false; }
  writeHead(status) { this.status = status; }
  setHeader() {}
  flushHeaders() {}
  write(chunk) { this.parts.push(String(chunk)); return true; }
  end(chunk) { if (chunk) this.parts.push(String(chunk)); this.writableEnded = true; this.emit('finish'); }
  json() { return JSON.parse(this.parts.join('')); }
  frames() { return this.parts.join('').split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6))); }
}

// Force the real snapshot paths to handle the event copies an attachment resolver can return.
function cloningSnapshots() {
  const fs = require('node:fs'), vm = require('node:vm');
  const filename = path.join(LIB, 'session-snapshot.js');
  const localRequire = require('node:module').createRequire(filename), module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { module, exports: module.exports, URL,
    require: name => name === './attachments.js'
      ? { resolveEventAttachments: async (_ctx, _id, event) => structuredClone(event) }
      : localRequire(name),
  });
  return module.exports;
}

test('R3 actual paginated and mirror snapshots retain recovered text across attachment event copies', async () => {
  const snapshots = cloningSnapshots();
  for (const mode of ['pagination', 'mirror']) {
    const id = 'cache-review-snapshot-' + mode;
    evictText(id);
    const { ctx } = host([reply(), translation(4, '旧译文')], () => restored(translation(5000)));
    ctx.apiProxy = createApiProxy(ctx);
    let body;
    if (mode === 'pagination') {
      const res = new Response();
      await snapshots.handleMessages(ctx, { url: `/session/messages?sessionId=${id}&beforeSeq=5&limit=20` }, res);
      body = res.json();
    } else body = await snapshots.buildMessagesSnapshot(ctx, id, 20);
    assert.equal(body.ok, true);
    assert.match(body.items.find(row => row.id === 'reply').text, /^最新译文/);
  }
});

test('R3 actual derived cache replaces an unhydrated result when only page-local recovery changes', async () => {
  const id = 'cache-review-derived-recovery', events = [reply()];
  evictText(id);
  const version = agy.translationVersion(id);
  const before = deriveMessages(events, id);
  assert.equal(before[0].text, 'Original');
  const { ctx } = host(events, () => restored(translation(5000)));
  const response = await historyViaPage(ctx, { sessionId: id, beforeSeq: 5 });
  const after = deriveMessages(response.result.value.events, id);
  assert.equal(agy.translationVersion(id), version);
  assert.notEqual(after, before);
  assert.match(after[0].text, /^最新译文/);
  assert.equal(before[0].text, 'Original');
  assert.equal(deriveMessages(response.result.value.events, id), after);
});

test('R4 repeatedly reading the same old page preserves the derived cache reference', async () => {
  const id = 'cache-review-derived-stable';
  evictText(id);
  const version = agy.translationVersion(id);
  const events = [reply(), translation(4, '旧译文')];
  const bodies = [];
  for (let i = 0; i < 2; i++) {
    const { ctx } = host(events, () => restored(translation(5000)));
    const response = await historyViaPage(ctx, { sessionId: id, beforeSeq: 5 });
    bodies.push(deriveMessages(response.result.value.events, id));
  }
  assert.equal(agy.translationVersion(id), version);
  assert.equal(bodies[0], bodies[1]);
  assert.match(bodies[1][0].text, /^最新译文/);
});

test('R3 real live handler recovers an evicted translation before projecting the assistant', async () => {
  const id = 'cache-review-live';
  evictText(id);
  const calls = [];
  const ctx = { get: key => key === 'typertGateway' ? { invoke: async req => { calls.push(req); return restored(translation(5000)); } } : null,
    apiProxy: { events: { mux: async function* () { yield { payload: { type: 'session/event', sessionId: id, event: reply() } }; } } },
  };
  const res = new Response();
  await require(path.join(LIB, 'stream.js')).handleStream(ctx, { url: '/session/stream?sessionId=' + id, headers: {} }, res);
  const frames = res.frames(), projected = frames.find(frame => frame.type === 'assistant/message');
  assert.match(projected?.data.message.content[0].text || '', /^最新译文/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].args.request.throughSeq, 5000);
  assert.ok(frames.some(frame => frame.type === 'session/resync-required' && !frame.final));
});

test('R3 a warm mirror cannot reuse its old original after body-session eviction', async () => {
  const id = 'cache-review-mirror-session-eviction';
  const gateway = {
    stream: async function* () { yield { type: 'snapshot', cursor: 7000 }; },
    invoke: async req => req.args.request.beforeSeq === 5001
      ? restored(translation(5000)) : { records: [{ type: 'event', event: reply() }], hasMore: false },
  };
  const ctx = { get: key => key === 'typertGateway' ? gateway : null };
  ctx.apiProxy = createApiProxy(ctx);
  const { buildMirrorWarmSnapshots } = require(path.join(LIB, 'session-mirror.js'));
  const summaries = [{ sessionId: id, updatedAt: 1 }];
  const before = await buildMirrorWarmSnapshots(ctx, summaries, null, { limit: 20 });
  assert.equal(before[id].items[0].text, 'Original');
  agy.noteTranslation(id, translation(5000));
  for (let i = 0; i < 256; i++) agy.noteTranslation('cache-review-mirror-other-' + i, translation(100));
  assert.equal(agy.noteTranslations(id, []).size, 0);
  const after = await buildMirrorWarmSnapshots(ctx, summaries, null, { limit: 20 });
  assert.match(after[id].items[0].text, /^最新译文/);
});
