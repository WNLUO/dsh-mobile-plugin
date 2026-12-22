'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { listDesktopSessions } = require('../lib/host/codex-read-model.cjs');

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
