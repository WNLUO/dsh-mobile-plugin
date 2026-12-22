'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { listDesktopSessions, readDesktopDialogue, withColdHistory, bindDesktopHistory } = require('../lib/host/codex-read-model.cjs');
const { handleMessages } = require('../lib/mobile/session-snapshot.js');

const ok = value => ({ result: { ok: true, value } });
const user = (id, text) => ({ id, type: 'userMessage', content: [{ type: 'text', text }] });
const answer = (id, text) => ({ id, type: 'agentMessage', phase: 'final_answer', text });
const turn = (id, ...items) => ({ id, startedAt: 4, itemsView: 'summary', items });
const transcript = [
  turn('one', user('u1', 'First question'), answer('a1', 'First answer')),
  turn('two', user('u2', 'Second question'), answer('a2', 'Second answer')),
];

function fakeOrigin(turns = transcript) {
  const calls = [];
  async function request(method, q) {
    calls.push(method);
    if (method === 'thread/list') {
      assert.equal(q.currentAccountOnly, true);
      assert.deepEqual(q.modelProviders, []);
      assert.equal(q.useStateDbOnly, true);
      assert.deepEqual(q.includedThreadIds, ['chat']);
      return { data: [{ id: 'chat' }], nextCursor: null };
    }
    assert.equal(method, 'thread/turns/list'); // no resume, attach, replay or write
    assert.equal(q.threadId, 'chat');
    assert.equal(q.sortDirection, 'asc');
    assert.equal(q.itemsView, 'summary');
    assert.equal(q.deferImages, true);
    const offset = Number(q.cursor || 0);
    return { data: turns.slice(offset, offset + 1), nextCursor: offset + 1 < turns.length ? String(offset + 1) : null };
  }
  return { request, calls };
}

test('catalog pages are scoped to the active account and all providers; overlapping IDs are emitted once', async () => {
  const seen = [];
  const list = await listDesktopSessions(async (method, p) => {
    assert.equal(method, 'thread/list'); seen.push(p.cursor);
    assert.equal(p.currentAccountOnly, true); assert.equal(p.useStateDbOnly, true);
    assert.equal(p.archived, false); assert.deepEqual(p.modelProviders, []);
    return p.cursor ? { data: [{ id: 'alpha' }, { id: 'beta' }, { id: 'hidden', threadSource: 'chatgpt_hidden' }], nextCursor: null }
      : { data: [{ id: 'alpha', preview: 'Synthetic heading' }, { id: 'omit', ephemeral: true }], nextCursor: 'next' };
  });
  assert.deepEqual(seen, [undefined, 'next']);
  assert.deepEqual(list.map(t => t.sessionId), ['alpha', 'beta']);
  assert.equal(list[0].title, 'Synthetic heading');
});

test('a cold desktop chat renders text through the actual mobile message handler; older rows remain pageable', async () => {
  const { request, calls } = fakeOrigin();
  const journal = async () => ok({ events: [], hasMore: false });
  const ctx = { apiProxy: { sessions: { history: journal } } };
  bindDesktopHistory(ctx, () => request);
  async function get(query) {
    let status, body;
    await handleMessages(ctx, { url: '/api/mobile/v1/session/messages?sessionId=chat&' + query },
      { writeHead(s) { status = s; }, end(s) { body = JSON.parse(s); } });
    assert.equal(status, 200); return body;
  }
  const first = await get('limit=2');
  assert.deepEqual(first.items.map(m => m.text), ['Second question', 'Second answer']);
  assert.equal(first.hasMore, true);
  const old = await get('limit=2&beforeSeq=' + first.oldestSeq);
  assert.deepEqual(old.items.map(m => m.text), ['First question', 'First answer']);
  assert.equal(old.hasMore, false);
  assert.deepEqual((await get('limit=2')).items.map(m => m.id), first.items.map(m => m.id));
  const thin = await get('thin=1&limit=2');
  assert.deepEqual(thin.items.map(m => m.id), first.items.map(m => m.id));
  assert.equal(thin.hasMore, true);
  const newer = await get('afterSeq=' + old.lastSeq);
  assert.deepEqual(newer.items.map(m => m.id), first.items.map(m => m.id));
  assert.ok(calls.length > 0);
});

test('native reads do not disclose an unmatched ID, or demote errors to a successful empty history', async () => {
  let calls = 0;
  await assert.rejects(readDesktopDialogue(async m => {
    calls++; assert.equal(m, 'thread/list'); return { data: [{ id: 'other' }], nextCursor: null };
  }, { sessionId: 'chat' }), { code: 'session-not-found' });
  assert.equal(calls, 1);
  const bad = async (m) => m === 'thread/list' ? { data: [{ id: 'chat' }] } : { data: null };
  await assert.rejects(readDesktopDialogue(bad, { sessionId: 'chat' }), { code: 'host-unavailable' });
  await assert.rejects(listDesktopSessions(async () => ({ data: [], nextCursor: 'repeat' })), { code: 'host-unavailable' });
});

test('only visible dialogue is projected; tools, private phases and hidden answers never become chat messages', async () => {
  const { request } = fakeOrigin([turn('one', user('u', 'Visible question'),
    { type: 'reasoning', id: 'r', content: ['omit this'] },
    { type: 'functionCallOutput', id: 'tool', output: 'omit this' },
    { ...answer('comment', 'omit this'), phase: 'commentary' },
    { ...answer('hidden', 'omit this'), moderation: { display: { mode: 'hide' } } },
    { type: 'userMessage', id: 'file', content: [{ type: 'localImage', path: 'not-opened' }] },
    answer('a', 'Visible answer'))]);
  const { events } = await readDesktopDialogue(request, { sessionId: 'chat' });
  assert.deepEqual(events.map(e => e.type), ['user/message', 'assistant/message']);
  assert.doesNotMatch(JSON.stringify(events), /omit this|not-opened/);
});

test('warm journals, subagent addresses and local errors keep their semantics', async () => {
  const unexpected = () => assert.fail('native history must not be requested');
  const empty = ok({ events: [], hasMore: false }), warm = ok({ events: [{ seq: 8 }], hasMore: false });
  const older = withColdHistory(async p => p.payload.beforeSeq ? empty : warm, unexpected);
  assert.deepEqual(await older({ payload: { sessionId: 'chat', beforeSeq: 3 } }), empty);
  assert.deepEqual(await older({ payload: { sessionId: 'chat' } }), warm);
  const error = { result: { ok: false, error: { code: 'session-not-found' } } };
  assert.equal(await withColdHistory(async () => error, unexpected)({ payload: { sessionId: 'chat' } }), error);
  assert.equal(await withColdHistory(async () => empty, unexpected)({ payload: { sessionId: 'chat', mode: 'one-shot', parentSessionId: 'parent' } }), empty);
});

test('the hook is scoped to one host and drops an in-flight result after an agent switch', async () => {
  const { READ_COLD } = require('../lib/host/codex-read-model.cjs');
  const target = {};
  const origin = fakeOrigin();
  let active = async (...args) => {
    const page = await origin.request(...args);
    if (args[0] === 'thread/turns/list') active = null;
    return page;
  };
  bindDesktopHistory(target, () => active);
  await assert.rejects(target[READ_COLD]({ sessionId: 'chat' }), { code: 'host-unavailable' });
  assert.equal(target[READ_COLD], undefined);
  assert.equal({}[READ_COLD], undefined);
});

test('item IDs reused by older Codex turns remain distinct mobile rows', async () => {
  const { request } = fakeOrigin([turn('one', user('item-0', 'Question A')),
    turn('two', user('item-0', 'Question B'))]);
  const { events } = await readDesktopDialogue(request, { sessionId: 'chat' });
  assert.equal(new Set(events.map(e => e.data.id)).size, 2);
});

test('desktop model selection is an indexed metadata read, not a resume or a history replay', async () => {
  const { readDesktopModelSelection } = require('../lib/host/codex-read-model.cjs');
  let requests = 0;
  const choose = (rows) => readDesktopModelSelection(async (method, q) => {
    requests++;
    assert.equal(method, 'thread/list');
    assert.deepEqual(q.includedThreadIds, ['chat']);
    assert.equal(q.currentAccountOnly, true);
    assert.equal(q.useStateDbOnly, true);
    return { data: rows };
  }, 'chat');
  assert.deepEqual(await choose([{ id: 'chat', model: 'fixture-model', reasoningEffort: 'medium',
    preview: 'not part of selection' }]), { model: 'fixture-model', reasoningEffort: 'medium' });
  await assert.rejects(choose([{ id: 'other' }]), { code: 'session-not-found' });
  assert.equal(requests, 2);
});
