// 0.4 多目录工作区：手机把目录加入已有工作区的真实路由守卫。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const { registerMobileRoutes } = require('../lib/routes/mobile-api.js');
const { createApiProxy } = require('../lib/mobile/host-bridge.js');

function routes() {
  const result = [];
  registerMobileRoutes({ registerRoute: (route) => result.push(route), registerUpgradeRoute() {},
    guarded: (handler) => handler, state: {}, hostMetadata: () => ({}), getSidecarSnapshot: () => ({}),
    safeLanCandidates: () => [], safeIpv6Candidates: () => [], lanPortInUse: () => 0,
    preview: { handleUpgrade() {} }, core: {}, pairingApproval: null });
  return result;
}

async function request(handler, ctx, url, body) {
  const res = { headersSent: false, writableEnded: false, writeHead(status) { this.status = status; },
    end(raw) { this.raw = String(raw); this.writableEnded = true; } };
  await handler(ctx, { url, body, headers: {}, method: body ? 'POST' : 'GET' }, res);
  return { status: res.status, body: JSON.parse(res.raw) };
}

function makeCtx(baseline) {
  const calls = [];
  let current = baseline;
  const ctx = {
    calls,
    logger: { warn() {} },
    get(key) {
      if (key !== 'typertGateway') return undefined;
      return {
        async invoke({ namespace, method, args }) {
          calls.push({ namespace, method, args });
          if (namespace === 'workspace' && method === 'updateEnvironment') {
            current = {
              ...current,
              environments: current.environments.map((env) => env.environmentId === args.request.environmentId
                ? { ...env, resources: args.request.resources } : env),
            };
            return { workspace: { workspaceId: 'w1', path: args.request.resources[0].path } };
          }
          throw new Error(`Unexpected gateway call: ${namespace}.${method}`);
        },
        async stream() { return Readable.from([{ type: 'baseline', value: current }]); },
      };
    },
  };
  ctx.apiProxy = createApiProxy(ctx);
  return ctx;
}

function baselineOf(mainPath, multi = true) {
  return {
    items: [{
      workspaceId: 'w1',
      ...(multi ? { defaultEnvironmentId: 'e1' } : {}),
      path: mainPath,
      title: '项目',
      sessionIds: [],
      createdAt: '',
      updatedAt: '',
    }],
    ...(multi ? { environments: [{ environmentId: 'e1', resources: [{ kind: 'dir', path: mainPath }] }] } : {}),
    archivedSessionIds: [],
    pinnedSessionIds: [],
  };
}

test('0.4 多目录：把允许区内的目录加入工作区，主目录仍排第一', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-wsdir-'));
  const extra = path.join(root, 'extra');
  fs.mkdirSync(extra);
  const ctx = makeCtx(baselineOf(root));
  const handler = routes().find((row) => row.path === '/api/mobile/v1/workspace/add-directory').handler;

  const res = await request(handler, ctx, '/', { workspaceId: 'w1', path: extra });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const call = ctx.calls.find((item) => item.method === 'updateEnvironment');
  assert.ok(call, '没有走宿主 workspace/updateEnvironment');
  assert.equal(call.args.request.environmentId, 'e1');
  assert.deepEqual(call.args.request.resources, [
    { kind: 'dir', path: root },
    { kind: 'dir', path: extra },
  ]);
  assert.deepEqual(res.body.directories, [root, extra]);
});

test('重复加入同一个目录幂等，不重复追加', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-wsdir-'));
  const ctx = makeCtx({
    ...baselineOf(root),
    environments: [{ environmentId: 'e1', resources: [{ kind: 'dir', path: root }, { kind: 'dir', path: path.join(root, 'extra') }] }],
  });
  const handler = routes().find((row) => row.path === '/api/mobile/v1/workspace/add-directory').handler;
  const res = await request(handler, ctx, '/', { workspaceId: 'w1', path: path.join(root, 'extra') });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.directories, [root, path.join(root, 'extra')]);
});

test('末尾带空格的目录原样加入，不把现有或新目录的路径 trim 掉', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-wsdir-'));
  const root = `${base} `;
  fs.mkdirSync(root);
  const spaced = `${path.join(root, 'extra ')} `;
  fs.mkdirSync(spaced);
  const ctx = makeCtx(baselineOf(root));
  const handler = routes().find((row) => row.path === '/api/mobile/v1/workspace/add-directory').handler;

  const res = await request(handler, ctx, '/', { workspaceId: 'w1', path: spaced });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const call = ctx.calls.find((item) => item.method === 'updateEnvironment');
  assert.deepEqual(call.args.request.resources, [
    { kind: 'dir', path: root },
    { kind: 'dir', path: spaced },
  ]);
});

test('允许区外的目录不许加入工作区', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-wsdir-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-wsoutside-'));
  const ctx = makeCtx(baselineOf(root));
  const handler = routes().find((row) => row.path === '/api/mobile/v1/workspace/add-directory').handler;

  const res = await request(handler, ctx, '/', { workspaceId: 'w1', path: outside });
  assert.equal(res.status, 403, JSON.stringify(res.body));
  assert.equal(res.body.error.code, 'outside-allowed');
  assert.equal(ctx.calls.some((item) => item.method === 'updateEnvironment'), false);
});

test('老宿主没有工作区环境时明确报不支持，不误打新接口', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-wsdir-'));
  const ctx = makeCtx(baselineOf(root, false));
  const handler = routes().find((row) => row.path === '/api/mobile/v1/workspace/add-directory').handler;

  const res = await request(handler, ctx, '/', { workspaceId: 'w1', path: root });
  assert.equal(res.status, 400, JSON.stringify(res.body));
  assert.equal(res.body.error.code, 'workspace/environment-unsupported');
  assert.equal(ctx.calls.some((item) => item.method === 'updateEnvironment'), false);
});

test('并发加入两个目录不互相覆盖（串行并在锁内重读清单）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-wsdir-'));
  const a = path.join(root, 'a');
  const b = path.join(root, 'b');
  fs.mkdirSync(a);
  fs.mkdirSync(b);
  const ctx = makeCtx(baselineOf(root));
  const handler = routes().find((row) => row.path === '/api/mobile/v1/workspace/add-directory').handler;

  const results = await Promise.all([
    request(handler, ctx, '/', { workspaceId: 'w1', path: a }),
    request(handler, ctx, '/', { workspaceId: 'w1', path: b }),
  ]);
  assert.deepEqual(results.map((res) => res.status), [200, 200], JSON.stringify(results));
  const updates = ctx.calls.filter((item) => item.method === 'updateEnvironment');
  assert.equal(updates.length, 2);
  const finalPaths = updates[updates.length - 1].args.request.resources.map((r) => r.path);
  assert.equal(finalPaths[0], root, '主目录必须始终在第一项');
  assert.ok(finalPaths.includes(a) && finalPaths.includes(b), `并发加入丢了一个目录：${finalPaths.join(', ')}`);
});

test('已加入的并列目录也进入允许区，可继续加入它的子目录', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-wsdir-'));
  const sibling = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-wssibling-'));
  const child = path.join(sibling, 'child');
  fs.mkdirSync(child);
  const baseline = baselineOf(root);
  baseline.environments[0].resources.push({ kind: 'dir', path: sibling });
  const ctx = makeCtx(baseline);
  const handler = routes().find((row) => row.path === '/api/mobile/v1/workspace/add-directory').handler;

  const res = await request(handler, ctx, '/', { workspaceId: 'w1', path: child });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const call = ctx.calls.find((item) => item.method === 'updateEnvironment');
  assert.deepEqual(call.args.request.resources.map((r) => r.path), [root, sibling, child]);
});
