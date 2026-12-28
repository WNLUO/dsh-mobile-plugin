// 两台手机带不同编号同时开始，或插件重开后重试，已有搭建会话只启动一次。
// 假体替换 ESM 导出走 require.cache（与本文件其它用例一致），不直接改只读的模块命名空间。
// 本次改动：手机网络搭建的套餐 / 权限回包 / 建会话交接回归——套餐预写不标已交接，权限失败项不能被信封 ok 吞掉。
// 假体写法照仓内用例：临时 DSH_HOME + 纯函数路由表（见 directory-path-spaces.test.cjs）。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { registerMobileRoutes } = require('../lib/routes/mobile-api.js');

function routes() {
  const result = [];
  registerMobileRoutes({
    registerRoute: (route) => result.push(route),
    registerUpgradeRoute() {},
    guarded: (handler) => handler,
    state: {},
    hostMetadata: () => ({}),
    getSidecarSnapshot: () => ({}),
    safeLanCandidates: () => [],
    safeIpv6Candidates: () => [],
    lanPortInUse: () => 0,
    preview: { handleUpgrade() {} },
    core: {},
    pairingApproval: null,
  });
  return result;
}

function handlerOf(table, pathname) {
  const route = table.find((row) => row.path === pathname);
  assert.ok(route, `路由表里没有 ${pathname}`);
  return route.handler;
}

async function request(handler, { method, body, url, headers, ctx }) {
  const res = {
    headersSent: false,
    writableEnded: false,
    writeHead(status) { this.status = status; },
    end(raw) { this.raw = String(raw); this.writableEnded = true; },
  };
  await handler(ctx || { logger: { warn() {} } }, { url, body, headers: headers || {}, method }, res);
  return { status: res.status, body: JSON.parse(res.raw) };
}

function mountHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-network-setup-handoff-'));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const stateFile = path.join(home, 'mobile-setup-state.json');
  return {
    writeState(value) { fs.writeFileSync(stateFile, JSON.stringify(value)); },
    readState() { return JSON.parse(fs.readFileSync(stateFile, 'utf8')); },
  };
}

test('network-plan：不带会话号只预写套餐，不动步数 / done / 已申请的实际带宽', async (t) => {
  const home = mountHome(t);
  home.writeState({
    step: 5, appStep: 4, done: true, instanceId: 'i-old', allocationId: 'eip-old',
    bandwidth: 77, notice: 'old', scope: 'cn', billing: 'prepaid', term: '5y', region: 'cn-chengdu',
  });
  const handler = handlerOf(routes(), '/api/mobile/v1/network-plan');
  const reply = await request(handler, {
    method: 'POST',
    body: { region: 'ap-southeast-1', scope: 'intl', billing: 'usage', term: '1y', bandwidth: 50 },
  });
  assert.equal(reply.status, 200);
  assert.equal(reply.body.ok, true);
  const state = home.readState();
  assert.equal(state.region, 'ap-southeast-1');
  assert.equal(state.scope, 'oversea');
  assert.equal(state.billing, 'payg');
  assert.equal(state.term, '1y');
  assert.equal(state.bandwidth, 77, 'EIP 已申请，不能拿手机旧值盖回实际带宽');
  assert.equal(state.step, 5);
  assert.equal(state.appStep, 4);
  assert.equal(state.done, true);
  assert.equal(state.sessionId, undefined);
  assert.equal(state.notice, 'old');
});

test('network-plan：带会话号才算交给 AI，写 step 8 / appStep 6 / sessionId 并清掉旧失败', async (t) => {
  const home = mountHome(t);
  home.writeState({ step: 6, appStep: 5, done: false, notice: 'old', noticeAt: 1 });
  const handler = handlerOf(routes(), '/api/mobile/v1/network-plan');
  const reply = await request(handler, {
    method: 'POST',
    body: {
      region: 'ap-southeast-1', scope: 'intl', billing: 'usage', term: '3y',
      bandwidth: 100, sessionId: 'session-1',
    },
  });
  assert.equal(reply.status, 200);
  const state = home.readState();
  assert.equal(state.scope, 'oversea');
  assert.equal(state.step, 8);
  assert.equal(state.appStep, 6);
  assert.equal(state.done, false);
  assert.equal(state.sessionId, 'session-1');
  assert.equal(state.notice, undefined);
});

test('network-plan：带宽超过 200 明确拒绝，状态一格不动', async (t) => {
  const home = mountHome(t);
  home.writeState({ step: 5, appStep: 5, region: 'cn-chengdu' });
  const handler = handlerOf(routes(), '/api/mobile/v1/network-plan');
  const reply = await request(handler, {
    method: 'POST',
    body: { region: 'ap-southeast-1', scope: 'intl', billing: 'yearly', term: '5y', bandwidth: 500 },
  });
  assert.equal(reply.status, 400);
  assert.equal(reply.body.error.code, 'bad-bandwidth');
  assert.equal(home.readState().region, 'cn-chengdu');
  assert.equal(home.readState().step, 5);
});

test('network-permissions：有失败项仍回 ok:true，清单与失败码完整交给手机', async (t) => {
  mountHome(t);
  const mod = require('../lib/agent/setup-permissions.js');
  const original = mod.runAllChecks;
  mod.runAllChecks = async () => [
    { id: 'ecs', label: '云服务器 ECS', ok: true, detail: '' },
    { id: 'cdt', label: '云数据传输 CDT', ok: false, code: 'cdt-disabled', detail: '' },
  ];
  t.after(() => { mod.runAllChecks = original; });
  const handler = handlerOf(routes(), '/api/mobile/v1/network-permissions');
  const reply = await request(handler, { method: 'GET', url: '/api/mobile/v1/network-permissions?region=cn-chengdu' });
  assert.equal(reply.status, 200);
  assert.equal(reply.body.ok, true);
  assert.equal(reply.body.checks.length, 2);
  assert.equal(reply.body.checks[1].code, 'cdt-disabled');
});

test('network-launch：带套餐建会话成功后才写 step 8 / appStep 6 / sessionId', async (t) => {
  const home = mountHome(t);
  home.writeState({ step: 5, appStep: 5 });
  const diagPath = require.resolve('../lib/ai-diagnosis.js');
  require(diagPath);
  const cached = require.cache[diagPath];
  const original = cached.exports;
  cached.exports = { ...original, launchAiDiagnosis: async () => ({ ok: true, sessionId: 'session-9' }) };
  t.after(() => { cached.exports = original; });
  const handler = handlerOf(routes(), '/api/mobile/v1/network-launch');
  const reply = await request(handler, {
    method: 'POST',
    body: {
      workspaceId: 'w1', provider: 'p1', model: 'm1', prompt: 'hi',
      plan: { region: 'cn-hangzhou', scope: 'cn', billing: 'yearly', term: '5y', bandwidth: 100 },
    },
  });
  assert.equal(reply.status, 200);
  assert.equal(reply.body.sessionId, 'session-9');
  const state = home.readState();
  assert.equal(state.region, 'cn-hangzhou');
  assert.equal(state.step, 8);
  assert.equal(state.appStep, 6);
  assert.equal(state.done, false);
  assert.equal(state.sessionId, 'session-9');
});

test('network-launch：建会话失败时只留套餐参数，不能留下无对话的已交接状态', async (t) => {
  const home = mountHome(t);
  home.writeState({ step: 5, appStep: 5 });
  const diagPath = require.resolve('../lib/ai-diagnosis.js');
  require(diagPath);
  const cached = require.cache[diagPath];
  const original = cached.exports;
  cached.exports = {
    ...original,
    launchAiDiagnosis: async () => ({ ok: false, error: { code: 'internal', message: '没有模型' } }),
  };
  t.after(() => { cached.exports = original; });
  const handler = handlerOf(routes(), '/api/mobile/v1/network-launch');
  const reply = await request(handler, {
    method: 'POST',
    body: {
      workspaceId: 'w1', provider: 'p1', model: 'm1', prompt: 'hi',
      plan: { region: 'cn-hangzhou', scope: 'cn', billing: 'yearly', term: '5y', bandwidth: 100 },
    },
  });
  assert.equal(reply.status, 400);
  const state = home.readState();
  assert.equal(state.region, 'cn-hangzhou');
  assert.equal(state.step, 5);
  assert.equal(state.appStep, 5);
  assert.equal(state.sessionId, undefined);
});

test('network-launch：老客户端不带 plan 仍能建会话，不动步数', async (t) => {
  const home = mountHome(t);
  home.writeState({ step: 5, appStep: 5 });
  const diagPath = require.resolve('../lib/ai-diagnosis.js');
  require(diagPath);
  const cached = require.cache[diagPath];
  const original = cached.exports;
  cached.exports = { ...original, launchAiDiagnosis: async () => ({ ok: true, sessionId: 'session-old' }) };
  t.after(() => { cached.exports = original; });
  const handler = handlerOf(routes(), '/api/mobile/v1/network-launch');
  const reply = await request(handler, {
    method: 'POST',
    body: { workspaceId: 'w1', provider: 'p1', model: 'm1', prompt: 'hi' },
  });
  assert.equal(reply.status, 200);
  assert.equal(reply.body.sessionId, 'session-old');
  assert.equal(home.readState().step, 5);
  assert.equal(home.readState().appStep, 5);
  assert.equal(home.readState().sessionId, 'session-old');
  cached.exports = { ...original, launchAiDiagnosis: async () => { throw new Error('重复开工'); } };
  const retried = await request(handlerOf(routes(), '/api/mobile/v1/network-launch'), {
    method: 'POST', body: { workspaceId: 'w1', provider: 'p1', model: 'm1', prompt: 'hi' },
  });
  assert.equal(retried.body.sessionId, 'session-old');
});

test('network-launch：同一个 requestId 重投只建一条会话', async (t) => {
  const home = mountHome(t);
  home.writeState({ step: 5, appStep: 5 });
  const diagPath = require.resolve('../lib/ai-diagnosis.js');
  require(diagPath);
  const cached = require.cache[diagPath];
  const original = cached.exports;
  let calls = 0;
  cached.exports = {
    ...original,
    launchAiDiagnosis: async () => ({ ok: true, sessionId: `session-${++calls}` }),
  };
  t.after(() => { cached.exports = original; });
  const ctx = { logger: { warn() {} } };
  const handler = handlerOf(routes(), '/api/mobile/v1/network-launch');
  const body = {
    workspaceId: 'w1', provider: 'p1', model: 'm1', prompt: 'hi',
    plan: { region: 'cn-hangzhou', scope: 'cn', billing: 'yearly', term: '5y', bandwidth: 100 },
  };
  const headers = { 'x-dsh-request-id': 'launch-same-1' };
  const first = await request(handler, { method: 'POST', body, headers, ctx });
  const second = await request(handler, { method: 'POST', body, headers, ctx });
  assert.equal(first.status, 200);
  assert.equal(first.body.sessionId, 'session-1');
  assert.equal(second.body.sessionId, 'session-1');
  assert.equal(calls, 1);
  assert.equal(home.readState().sessionId, 'session-1');
});

test('network-launch：同一部署并发开始或跨插件重试，复用原会话和原套餐', async (t) => {
  const home = mountHome(t);
  home.writeState({ step: 5, appStep: 5 });
  const diagPath = require.resolve('../lib/ai-diagnosis.js');
  require(diagPath);
  const cached = require.cache[diagPath];
  const original = cached.exports;
  let release, ready, calls = 0;
  const started = new Promise(resolve => { ready = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  cached.exports = {
    ...original,
    launchAiDiagnosis: async () => { calls++; ready(); await gate; return { ok: true, sessionId: 'original' }; },
  };
  t.after(() => { cached.exports = original; });
  const handler = handlerOf(routes(), '/api/mobile/v1/network-launch');
  const body = { workspaceId: 'w', provider: 'p', model: 'm', prompt: 'start',
    plan: { region: 'cn-hangzhou', scope: 'cn', billing: 'yearly', term: '5y', bandwidth: 100 } };
  const send = (route, requestId, input) => request(route, { method: 'POST', body: input, headers: { 'x-dsh-request-id': requestId } });
  const first = send(handler, 'one', body);
  await started;
  const second = send(handler, 'two', { ...body, plan: { ...body.plan, bandwidth: 20 } });
  await new Promise(resolve => setImmediate(resolve));
  release();
  const replies = await Promise.all([first, second]);
  const restored = await send(handlerOf(routes(), '/api/mobile/v1/network-launch'), 'new-install', body);
  for (const reply of [...replies, restored]) { assert.equal(reply.status, 200); assert.equal(reply.body.sessionId, 'original'); }
  assert.equal(calls, 1);
  assert.equal(home.readState().bandwidth, 100);
});

test('搭建状态读不到时，预检与开始都报暂不可用', async (t) => {
  const home = mountHome(t);
  home.writeState({ configError: 'unavailable' });
  const table = routes();
  const read = await request(handlerOf(table, '/api/mobile/v1/network-setup'), { method: 'GET' });
  const write = await request(handlerOf(table, '/api/mobile/v1/network-launch'), { method: 'POST', body: { prompt: 'start' } });
  assert.equal(read.status, 503); assert.equal(write.status, 503);
  assert.deepEqual(home.readState(), { configError: 'unavailable' });
});
