/** 手机切模型：网关优先做会话级选择，只有旧宿主退回 agent.model.select；两条路都不写桌面默认，真失败仍明确报错。 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApiProxy } = require('../lib/mobile/host-bridge.js');
const { handleSelectModel } = require('../lib/mobile/session-models.js');
const { Readable } = require('node:stream');
const fs = require('node:fs');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const choice = { sessionId: 's', provider: 'p', model: 'B', reasoningEffort: 'high' };
// 3191 需求变更：旧 fake 把「不许 invoke 桌面选择」钉成约束，而探针恒假正是 bug。
// 现在默认模拟旧宿主（网关在、但没注册 session/selectModel → transport 收敛成 host-unavailable），
// 要测新宿主就传 gatewayInvoke 注入网关响应。
const legacyGateway = async () => { throw Object.assign(new Error('method-unavailable'), { code: 'method-unavailable' }); };
function runtime({ unavailable = false, resolveError, invalidConfig = false, agent, gatewayInvoke = legacyGateway } = {}) {
  const events = [];
  const gatewayCalls = [];
  const target = agent === undefined ? { model: { select: (selection) => events.push(['selected', selection]) } } : agent;
  const services = {
    sessionController: { resolveAgent: async (id) => { events.push(['resolve', id]); return resolveError ? { error: resolveError } : { agent: target }; } },
    llm: { listProviders: () => [{ id: 'p' }], listModels: async () => unavailable ? [] : [{ id: 'B' }],
      resolveCallConfig: async (selection) => { events.push(['validated', selection]); if (invalidConfig) throw Error('invalid effort'); } },
    agentDefaultModel: { saveSelection: () => { throw Error('must not save desktop default'); } },
    typertGateway: { invoke: async (call) => { gatewayCalls.push(call); return gatewayInvoke(call); } },
  };
  const ctx = { get: (key) => services[key], apiProxy: { sessions: { selectModel: () => { throw Error('legacy default-saving path must not run'); } } } };
  return { api: createApiProxy(ctx), ctx, events, gatewayCalls };
}
test('旧宿主退回后成功换模型只写会话，不调用电脑默认保存或桌面选择接口', async () => {
  const { api, events } = runtime();
  const out = await api.sessions.selectModel({ payload: choice });
  assert.equal(out.result.ok, true);
  assert.deepEqual(out.result.value.selected, { provider: 'p', model: 'B', reasoningEffort: 'high' });
  assert.deepEqual(events.map(([type]) => type), ['resolve', 'validated', 'selected']);
});
test('移动 HTTP 入口也不经过旧 apiProxy 的默认保存路径', async () => {
  const { ctx, events } = runtime();
  const req = Readable.from([Buffer.from(JSON.stringify(choice))]);
  req.headers = {};
  const res = { writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(String(body)); } };
  await handleSelectModel(ctx, req, res);
  assert.equal(res.status, 200);
  assert.equal(res.body.selected.model, 'B');
  assert.equal(events.at(-1)[0], 'selected');
});
test('变异证明：旧路径增加电脑默认保存会被原断言抓住', async () => {
  const file = require.resolve('../lib/mobile/host-bridge/session-model.js');
  const source = fs.readFileSync(file, 'utf8');
  const marker = 'agent.model.select(selected);';
  assert.ok(source.includes(marker));
  const mod = { exports: {} };
  vm.runInNewContext(source.replace(marker, `${marker}\nctx.get('agentDefaultModel').saveSelection(selected);`), { exports: mod.exports, module: mod, require: createRequire(file) });
  const { ctx } = runtime(); // 默认旧宿主 → 退回旧路径
  const out = await mod.exports.selectSessionModel(ctx, choice);
  assert.equal(out.result.ok, false);
});
test('变异证明：去掉网关优先逻辑，新宿主用例会转红', async () => {
  const file = require.resolve('../lib/mobile/host-bridge/session-model.js');
  const source = fs.readFileSync(file, 'utf8');
  const marker = "if (!failure || failure.code !== 'host-unavailable') return viaHost;";
  assert.ok(source.includes(marker));
  const mod = { exports: {} };
  vm.runInNewContext(source.replace(marker, 'if (false) return viaHost;'), { exports: mod.exports, module: mod, require: createRequire(file) });
  const { ctx } = runtime({ agent: {}, gatewayInvoke: async () => ({ selected: { provider: 'p', model: 'B' } }) });
  const out = await mod.exports.selectSessionModel(ctx, choice);
  assert.equal(out.result.ok, false); // 退回旧路径后 agent 无 model → host-unsupported
});
test('省略推理强度清除显式值，不继承电脑默认', async () => {
  const { api, events } = runtime();
  const { reasoningEffort, ...payload } = choice;
  await api.sessions.selectModel({ payload });
  assert.deepEqual(events.at(-1)[1], { provider: 'p', model: 'B' });
});
test('旧路径下目录不可用或配置无效时不改会话', async () => {
  for (const options of [{ unavailable: true }, { invalidConfig: true }]) {
    const { api, events } = runtime(options);
    const out = await api.sessions.selectModel({ payload: choice });
    assert.equal(out.result.ok, false);
    assert.equal(out.result.error.code, 'session/model-unavailable');
    assert.ok(!events.some(([type]) => type === 'selected'));
  }
});
test('沿用宿主的会话恢复和子代理限制，不旁路写日志', async () => {
  const error = { code: 'session/agent-busy', message: 'use subagent delivery for this child session' };
  const { api, events } = runtime({ resolveError: error });
  const out = await api.sessions.selectModel({ payload: choice });
  assert.equal(out.result.error.code, error.code);
  assert.equal(events.length, 1);
});
test('宿主服务晚于移动路由就绪时重取服务，成功切换会话', async () => {
  const { ctx, events } = runtime();
  const reads = new Map();
  const api = createApiProxy({ get(key) {
    const count = (reads.get(key) || 0) + 1;
    reads.set(key, count);
    return count === 1 ? undefined : ctx.get(key);
  } });
  const out = await api.sessions.selectModel({ payload: choice });
  assert.equal(out.result.ok, true);
  assert.deepEqual(events.map(([type]) => type), ['resolve', 'validated', 'selected']);
});
test('服务始终未就绪时提示重试，不误报需要升级宿主', async () => {
  const api = createApiProxy({ get: () => undefined });
  const out = await api.sessions.selectModel({ payload: choice });
  assert.equal(out.result.ok, false);
  assert.equal(out.result.error.code, 'host-unavailable');
  assert.equal(out.result.error.message, '宿主模型服务尚未就绪，请稍后重试');
});
// 需求变更（3191）：下面两条旧断言把「agent.model 缺失 → host-unsupported」当成规格，
// 但 0.2.1 起宿主正是不给 Agent 挂 model，于是它恒真、手机选完模型全被挡成 400。
// 新规格是网关优先：agent 无 model 时只要网关回 result.selected 就该成功。
test('网关可用时 agent 没有 model 也按会话级选择成功，不碰旧切换入口（3191）', async () => {
  for (const agent of [{}, { model: {} }]) {
    const selected = { provider: 'p', model: 'B', reasoningEffort: 'high' };
    const { api, events, gatewayCalls } = runtime({ agent, gatewayInvoke: async () => ({ selected }) });
    const out = await api.sessions.selectModel({ payload: choice });
    assert.equal(out.result.ok, true);
    assert.deepEqual(out.result.value.selected, selected);
    assert.equal(gatewayCalls.length, 1);
    assert.equal(gatewayCalls[0].namespace, 'session');
    assert.equal(gatewayCalls[0].method, 'selectModel');
    assert.deepEqual(gatewayCalls[0].args, { request: choice });
    assert.deepEqual(events, [], '网关路径不应触碰 agent.model.select / resolveAgent / 本地目录');
  }
});
test('网关回 host-unavailable 时退回旧路径，仍由 agent.model.select 落到会话', async () => {
  const { api, events, gatewayCalls } = runtime();
  const out = await api.sessions.selectModel({ payload: choice });
  assert.equal(out.result.ok, true);
  assert.deepEqual(events.map(([type]) => type), ['resolve', 'validated', 'selected']);
  assert.equal(gatewayCalls.length, 1);
});
test('网关回业务错误时如实失败，不退回旧路径也不伪装成功', async () => {
  const { api, events, gatewayCalls } = runtime({
    gatewayInvoke: async () => { throw Object.assign(new Error('model unavailable'), { code: 'session/model-unavailable' }); },
  });
  const out = await api.sessions.selectModel({ payload: choice });
  assert.equal(out.result.ok, false);
  assert.equal(out.result.error.code, 'session/model-unavailable');
  assert.deepEqual(events, [], '业务失败不能退回旧路径，更不能静默成功');
  assert.equal(gatewayCalls.length, 1);
});
test('旧宿主退回后没有会话查找入口时明确失败，不退回会改默认的接口', async () => {
  const base = runtime();
  const api = createApiProxy({ get: (key) => key === 'sessionController' ? {} : base.ctx.get(key) });
  const out = await api.sessions.selectModel({ payload: choice });
  assert.equal(out.result.ok, false);
  assert.equal(out.result.error.code, 'host-unsupported');
  assert.ok(out.result.error.message.includes('这台电脑的宿主不支持切换模型'));
});
test('旧宿主退回后 agent 缺少选择能力仍明确失败，不假装选择已生效（3159）', async () => {
  for (const agent of [{}, { model: {} }]) {
    const { api, events } = runtime({ agent });
    const out = await api.sessions.selectModel({ payload: choice });
    assert.equal(out.result.ok, false);
    assert.equal(out.result.error.code, 'host-unsupported');
    assert.ok(out.result.error.message.includes('这台电脑的宿主不支持切换模型'));
    assert.ok(!events.some(([type]) => type === 'selected'));
  }
});
test('HTTP 切模型入口：新宿主走网关回 200，旧宿主退回后无切换入口回 400', async () => {
  // 需求变更：App 只认 HTTP ok；网关可用时选模型成功就不能再按旧探针一律回 400。
  const host = runtime({ agent: {}, gatewayInvoke: async () => ({ selected: { provider: 'p', model: 'B' } }) });
  const hostReq = Readable.from([Buffer.from(JSON.stringify(choice))]);
  hostReq.headers = {};
  const hostRes = { writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(String(body)); } };
  await handleSelectModel(host.ctx, hostReq, hostRes);
  assert.equal(hostRes.status, 200);
  assert.equal(hostRes.body.selected.model, 'B');

  const contexts = [
    runtime({ agent: {} }).ctx, // 旧宿主：会话还没有可切换的模型
    (() => {
      const base = runtime();
      return { get: (key) => key === 'sessionController' ? {} : base.ctx.get(key) }; // 老宿主：没有 resolveAgent
    })(),
  ];
  for (const ctx of contexts) {
    const req = Readable.from([Buffer.from(JSON.stringify(choice))]);
    req.headers = {};
    const res = { writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(String(body)); } };
    await handleSelectModel(ctx, req, res);
    assert.equal(res.status, 400);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.error.code, 'host-unsupported');
    assert.ok(res.body.error.message.includes('这台电脑的宿主不支持切换模型'));
    assert.equal(Object.hasOwn(res.body, 'applied'), false);
  }
});
test('变异证明：HTTP 入口把退回旧路径后的 host-unsupported 静默放过会被断言抓住', async () => {
  const file = require.resolve('../lib/mobile/session-models.js');
  const source = fs.readFileSync(file, 'utf8');
  const marker = 'if (error) return sendJson(res, 400, { ok: false, error });';
  assert.ok(source.includes(marker));
  const mutated = source.replace(marker,
    "if (error.code === 'host-unsupported') return sendJson(res, 200, { ok: true, applied: false });\n  " + marker);
  const mod = { exports: {} };
  vm.runInNewContext(mutated, {
    exports: mod.exports, module: mod, require: createRequire(file),
    Buffer, URL, console, process, setTimeout, clearTimeout,
  });
  const req = Readable.from([Buffer.from(JSON.stringify(choice))]);
  req.headers = {};
  const res = { writeHead(status) { this.status = status; }, end(body) { this.body = JSON.parse(String(body)); } };
  await mod.exports.handleSelectModel(runtime({ agent: {} }).ctx, req, res); // 默认旧宿主 → 退回旧路径
  assert.throws(() => assert.equal(res.status, 400), { code: 'ERR_ASSERTION' });
});
