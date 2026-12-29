// 2026-12-29：会话概览补 durable 父地址，子代理不再被宿主按 agent-busy 拒掉。
// 2026-12-29：补普通会话与非法父地址的回归及变异证明。
'use strict';

/**
 * GET /api/mobile/v1/session 的回归：普通会话不带父地址；子代理必须带
 * parentSessionId + 有效 mode，宿主才会按 durable 地址给历史并让概览拿到 cwd。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const { handleSession } = require('../lib/mobile/sessions.js');
const { HISTORY_FOR_ENRICH } = require('../lib/mobile/session-preview.js');

const ROUTE = '/api/mobile/v1/session';
const okValue = (value) => ({ result: { ok: true, value } });
const errValue = (error) => ({ result: { ok: false, error } });
const PARENT = 'parent-1';
const CHILD = 'child-1';

async function serve({ handler = handleSession } = {}) {
  const calls = [];
  const ctx = {
    apiProxy: {
      sessions: {
        history: async (request) => {
          calls.push(request);
          const { sessionId, parentSessionId, mode } = request.payload;
          // 复刻宿主 validateAddress：子会话没带对 durable 父地址就回 agent-busy。
          if (sessionId === CHILD && (parentSessionId !== PARENT || (mode !== 'one-shot' && mode !== 'continuable'))) {
            return errValue({ code: 'agent-busy', message: 'subagent Sessions require their durable parent address' });
          }
          return okValue({ events: [], hasMore: false });
        },
        list: async () => okValue({ items: [
          { sessionId: PARENT, cwd: '/ws/parent', projections: { values: { title: '父会话' } }, blank: false },
          { sessionId: CHILD, origin: 'subagent', parentSessionId: PARENT, cwd: '/ws/child', projections: { values: { title: '子会话' } }, blank: false, agentPreset: 'code' },
        ] }),
      },
    },
  };
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(ctx, req, res)).catch((error) => {
      if (res.headersSent || res.writableEnded) return;
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'internal', message: String(error) } }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    calls,
    url: (query = '') => `http://127.0.0.1:${port}${ROUTE}${query}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('普通会话概览不带父地址，cwd/title 仍从列表摘要取', async () => {
  const host = await serve();
  try {
    const response = await fetch(host.url(`?sessionId=${PARENT}`));
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.session.cwd, '/ws/parent');
    assert.equal(body.session.title, '父会话');
    assert.equal(host.calls.length, 1);
    assert.deepEqual(host.calls[0].payload, { sessionId: PARENT, maxMessages: HISTORY_FOR_ENRICH });
  } finally { await host.close(); }
});

for (const mode of ['continuable', 'one-shot']) {
  test(`子代理概览带 parentSessionId + mode=${mode} 时拿到 cwd/agentPreset`, async () => {
    const host = await serve();
    try {
      const response = await fetch(host.url(`?sessionId=${CHILD}&parentSessionId=${PARENT}&mode=${mode}`));
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.ok, true);
      assert.equal(body.session.cwd, '/ws/child');
      assert.equal(body.session.title, '子会话');
      assert.equal(body.session.agentPreset, 'code');
      assert.equal(host.calls.length, 1);
      assert.equal(host.calls[0].payload.sessionId, CHILD);
      assert.equal(host.calls[0].payload.parentSessionId, PARENT);
      assert.equal(host.calls[0].payload.mode, mode);
    } finally { await host.close(); }
  });
}

test('缺一半或非法父地址在本地 400，与消息历史同口径', async () => {
  const host = await serve();
  try {
    for (const query of [
      `?sessionId=${CHILD}&parentSessionId=${PARENT}`,
      `?sessionId=${CHILD}&mode=continuable`,
      `?sessionId=${CHILD}&parentSessionId=&mode=continuable`,
      `?sessionId=${CHILD}&parentSessionId=%20%20&mode=continuable`,
      `?sessionId=${CHILD}&parentSessionId=${PARENT}&mode=unknown`,
    ]) {
      const response = await fetch(host.url(query));
      assert.equal(response.status, 400, query);
      const body = await response.json();
      assert.equal(body.ok, false);
      assert.equal(body.error.code, 'bad-request');
    }
    assert.equal(host.calls.length, 0, '非法父地址不得打宿主');
  } finally { await host.close(); }
});

test('变异：去掉 handleSession 的父地址转发，子代理概览回到 agent-busy 400', async () => {
  const filename = require.resolve('../lib/mobile/sessions.js');
  const source = await fs.readFile(filename, 'utf8');
  const changed = source.replace(
    '? { sessionId, maxMessages: HISTORY_FOR_ENRICH, parentSessionId, mode }\n    : { sessionId, maxMessages: HISTORY_FOR_ENRICH };',
    '? { sessionId, maxMessages: HISTORY_FOR_ENRICH }\n    : { sessionId, maxMessages: HISTORY_FOR_ENRICH };',
  );
  assert.notEqual(changed, source, '变异点必须命中');
  const compiled = { exports: {} };
  vm.runInNewContext(changed, { module: compiled, exports: compiled.exports, require: createRequire(filename), URL, AbortController });
  const host = await serve({ handler: compiled.exports.handleSession });
  try {
    const response = await fetch(host.url(`?sessionId=${CHILD}&parentSessionId=${PARENT}&mode=continuable`));
    const body = await response.json();
    assert.throws(() => {
      assert.equal(response.status, 200);
      assert.equal(body.error?.code, 'agent-busy');
    });
  } finally { await host.close(); }
});
