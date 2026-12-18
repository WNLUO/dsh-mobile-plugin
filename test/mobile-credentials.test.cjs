// 2026-12-18：宿主凭据三条代理路由（describe / set / unset）恢复后的契约守卫。
'use strict';

/**
 * 移动端「宿主凭据」（API Key）三条路由：GET /credentials、POST /credentials/set、
 * POST /credentials/unset（见 `lib/mobile/credentials.js`）。
 *
 * 这一组的边界很小但必须钉住：
 *  1. **值只进不出**：set 只在请求里出现一次，回包与 describe 都不带 value。
 *  2. **宿主说了算**：能不能写（环境变量提供的引用回 writable:false）原样透传，
 *     set 被宿主拒时把宿主的错误码/原话带回去，不自己编。
 *  3. **垃圾不转发**：引用名按宿主的命名规则校验，畸形的直接 400。
 *
 * 驱动真实 handler、起真 http 服务，不是转写实现。运行：node --test test/mobile-credentials.test.cjs
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { readRouteTable } = require('./lib/wiring.cjs');
const {
  handleCredentialsDescribe,
  handleCredentialsSet,
  handleCredentialsUnset,
} = require('../lib/mobile/credentials.js');

/** 起一个只挂三条 handler 的真 http 服务；`vault` 是假宿主凭据库。 */
async function serve(options = {}) {
  const calls = [];
  const vault = new Map(Object.entries(options.seed || {}));
  const ctx = {
    apiProxy: {
      credentials: {
        describe: async (request) => {
          calls.push(request);
          const refs = Array.isArray(request.payload && request.payload.refs) ? request.payload.refs : [];
          const value = {};
          for (const ref of refs) {
            const hit = vault.get(ref);
            value[ref] = hit
              ? { configured: true, source: 'stored', writable: hit.writable !== false }
              : { configured: false, writable: true };
          }
          return { result: { ok: true, value } };
        },
        set: async (request) => {
          calls.push(request);
          if (options.setError) return { result: { ok: false, error: { code: 'credential-rejected', message: '宿主拒绝写入' } } };
          const { ref, value } = request.payload || {};
          vault.set(ref, { value, writable: true });
          return { result: { ok: true, value: { ok: true } } };
        },
        unset: async (request) => {
          calls.push(request);
          vault.delete(request.payload && request.payload.ref);
          return { result: { ok: true, value: { ok: true } } };
        },
      },
    },
  };

  const paths = {
    '/credentials': handleCredentialsDescribe,
    '/credentials/set': handleCredentialsSet,
    '/credentials/unset': handleCredentialsUnset,
  };
  const server = http.createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname.replace(/^\/api\/mobile\/v1/, '');
    const handler = paths[path];
    if (!handler) { res.writeHead(404); res.end(); return; }
    Promise.resolve(handler(ctx, req, res)).catch((error) => {
      if (res.headersSent || res.writableEnded) return;
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'internal', message: String(error && error.message) } }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}/api/mobile/v1`;
  return {
    calls,
    vault,
    get: async (path) => {
      const res = await fetch(`${base}${path}`);
      return { status: res.status, body: await res.json() };
    },
    post: async (path, body) => {
      const res = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('路由接线：三条端点挂在移动端路由表上，set / unset 只接 POST', () => {
  const table = readRouteTable();
  assert.ok(table.includes("route('/api/mobile/v1/credentials', credentialApi.handleCredentialsDescribe)"));
  assert.ok(table.includes("route('/api/mobile/v1/credentials/set', postOnly(credentialApi.handleCredentialsSet))"));
  assert.ok(table.includes("route('/api/mobile/v1/credentials/unset', postOnly(credentialApi.handleCredentialsUnset))"));
  assert.match(table, /require\(['"]\.\.\/mobile\/credentials/);
});

test('读取：只回 configured / writable，不带任何值', async () => {
  const server = await serve({ seed: { OFM_MY_GW_KEY: { value: 'sk-secret', writable: true } } });
  try {
    const { status, body } = await server.get('/credentials?refs=OFM_MY_GW_KEY,OFM_OTHER_KEY');
    assert.equal(status, 200);
    assert.deepEqual(body.credentials.OFM_MY_GW_KEY, { configured: true, source: 'stored', writable: true });
    assert.deepEqual(body.credentials.OFM_OTHER_KEY, { configured: false, writable: true });
    assert.equal(JSON.stringify(body).includes('sk-secret'), false, '响应里不能出现密钥值');
    assert.deepEqual(server.calls[0].payload.refs, ['OFM_MY_GW_KEY', 'OFM_OTHER_KEY']);
  } finally {
    await server.close();
  }
});

test('读取校验：畸形引用与超量都 400，不把垃圾转发给宿主', async () => {
  const server = await serve();
  try {
    for (const query of ['?refs=not%20a%20ref', '?refs=9BAD']) {
      const { status, body } = await server.get(`/credentials${query}`);
      assert.equal(status, 400, query);
      assert.equal(body.error.code, 'bad-request');
    }
    const many = Array.from({ length: 65 }, (_, index) => `REF_${index}`).join(',');
    const { status } = await server.get(`/credentials?refs=${many}`);
    assert.equal(status, 400);
    assert.equal(server.calls.length, 0, '校验不过时不该碰宿主');
  } finally {
    await server.close();
  }
});

test('写入：值原样转发、只回 ok，不回显', async () => {
  const server = await serve();
  try {
    const { status, body } = await server.post('/credentials/set', { ref: 'OFM_MY_GW_KEY', value: 'sk-new-key' });
    assert.equal(status, 200);
    assert.deepEqual(body, { ok: true });
    assert.deepEqual(server.calls[0].payload, { ref: 'OFM_MY_GW_KEY', value: 'sk-new-key' });

    // 空值与畸形引用一律 400，且不碰宿主。
    server.calls.length = 0;
    for (const broken of [{ ref: 'OFM_MY_GW_KEY', value: '' }, { ref: '', value: 'x' }, { ref: 'BAD REF', value: 'x' }]) {
      const bad = await server.post('/credentials/set', broken);
      assert.equal(bad.status, 400, JSON.stringify(broken));
    }
    assert.equal(server.calls.length, 0);
  } finally {
    await server.close();
  }
});

test('写入：宿主拒绝时把宿主的错误原样带回去', async () => {
  const server = await serve({ setError: true });
  try {
    const { status, body } = await server.post('/credentials/set', { ref: 'OFM_MY_GW_KEY', value: 'sk-new-key' });
    assert.equal(status, 400);
    assert.equal(body.error.code, 'credential-rejected');
    assert.equal(body.error.message, '宿主拒绝写入');
  } finally {
    await server.close();
  }
});

test('清除：引用名原样转发，没设过的也回 ok', async () => {
  const server = await serve({ seed: { OFM_MY_GW_KEY: { value: 'sk', writable: true } } });
  try {
    for (const ref of ['OFM_MY_GW_KEY', 'OFM_NEVER_SET']) {
      const { status, body } = await server.post('/credentials/unset', { ref });
      assert.equal(status, 200);
      assert.deepEqual(body, { ok: true });
    }
    assert.deepEqual(server.calls.map((call) => call.payload.ref), ['OFM_MY_GW_KEY', 'OFM_NEVER_SET']);
    assert.equal(server.vault.has('OFM_MY_GW_KEY'), false);

    const bad = await server.post('/credentials/unset', { ref: 'not a ref' });
    assert.equal(bad.status, 400);
  } finally {
    await server.close();
  }
});
