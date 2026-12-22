'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { handleMessages } = require('../lib/mobile/session-snapshot');
const { sessionMessageHead } = require('../lib/mobile/session-head');
const { bindDesktopHistory } = require('../lib/host/codex-read-model.cjs');

const authority = Symbol.for('dsh-mobile-plugin.codex-desktop.native-authority-v1');
function fixture() {
  const ghost = { seq: 91, type: 'user/message', data: { role: 'user', id: 'ghost',
    content: [{ type: 'text', text: 'uncommitted' }] } };
  const ctx = { apiProxy: { sessions: { history: async () =>
    ({ result: { ok: true, value: { events: [ghost], hasMore: false } } }) } } };
  const items = [{ id: 'a', type: 'agentMessage', text: 'earlier answer' }];
  const transport = async (method, query) => {
    if (method === 'thread/list') {
      assert.equal(query.currentAccountOnly, true);
      assert.deepEqual(query.includedThreadIds, ['chat']);
      return { data: [{ id: 'chat' }] };
    }
    assert.equal(method, 'thread/turns/list');
    return { data: [{ id: 'turn', items }] };
  };
  bindDesktopHistory(ctx, () => transport);
  return { ctx, items };
}
async function get(ctx, query = '') {
  let body;
  await handleMessages(ctx, { url: '/?sessionId=chat&' + query },
    { writeHead(status) { assert.equal(status, 200); }, end(json) { body = JSON.parse(json); } });
  return body;
}

test('marked desktop ignores phantom journal row; snapshot, ACK and increment follow saved dialogue', async () => {
  const { ctx, items } = fixture();
  ctx[authority] = true;
  assert.deepEqual((await get(ctx)).items.map(m => m.text), ['earlier answer']);
  items.push({ id: 'u', type: 'userMessage', clientId: 'mobile-1', content: [{ type: 'text', text: 'saved' }] });
  const full = await get(ctx);
  assert.deepEqual(full.items.map(m => m.text), ['earlier answer', 'saved']);
  const delta = await get(ctx, 'afterSeq=1');
  assert.deepEqual(delta.items, full.items.slice(1));
  assert.equal(delta.items[0].clientMessageId, 'mobile-1');
  assert.equal(delta.lastSeq, 2);
  assert.deepEqual(await sessionMessageHead(ctx, 'chat'), { seq: 0, known: false });
  assert.equal((await get(ctx, 'afterSeq=91')).resyncRequired, true);
});

test('warm journal remains authoritative without explicit desktop opt-in', async () => {
  const { ctx } = fixture();
  assert.deepEqual((await get(ctx)).items.map(m => m.text), ['uncommitted']);
  assert.deepEqual(await sessionMessageHead(ctx, 'chat'), { seq: 91, known: true });
});
