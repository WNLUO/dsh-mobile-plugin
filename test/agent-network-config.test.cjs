// 2026-12-15：钉住 agent 与面板在同一发里改中转地址时，手填直连栏不能跟着填成同一个地址。
// 2026-12-15：同机 agent 的本机网络配置口：宿主层匿名 + 本机守卫 localOnly、FRP 导入与地址白名单的契约。
// 2026-12-15：端口探测在 lsof 缺席时改走 Windows netstat，不再只能显式 --port。
'use strict';

/**
 * 同机 agent 没有桌面的登录 Cookie，宿主控制面默认又按 required 处理，裸 HTTP 会被挡成 401。
 * 这里钉住那三条给 agent 的新入口：宿主层声明匿名、本机守卫仍是 localOnly，且只收网络字段。
 * 面板原有的 /api/relay/frp/* 与 /api/relay/config 鉴权档位不跟着变。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { registerControlPlaneRoutes, WEB_ACCESS_ROUTES } = require('../lib/routes/control-plane.js');

const CONTROL_PLANE = path.join(__dirname, '..', 'lib', 'routes', 'control-plane.js');
const AGENT_PATHS = ['/api/relay/agent/frp', '/api/relay/agent/frp/config', '/api/relay/agent/network'];

function mount({ frp = null, state = {}, syncError = null } = {}, register = registerControlPlaneRoutes) {
  const table = new Map();
  const calls = { settings: [], sync: 0 };
  register({
    registerRoute: (route) => table.set(route.path, route),
    localOnly: (_method, handler) => handler,
    readJson: async (req) => req.body || {},
    sendJson: (res, status, body) => { res.status = status; res.body = body; },
    state,
    settings: {
      async update(patch) {
        calls.settings.push(patch);
        Object.assign(state, patch);
        return state;
      },
    },
    status: () => ({ frp: { running: Boolean(state.frpRunning), remoteAddress: state.frpUrl || '' } }),
    syncSidecar: async () => { calls.sync += 1; if (syncError) throw new Error(syncError); },
    frp,
    credentials: { listDevices: () => [], listHistory: () => [] },
    lanPortInUse: () => 18787,
    sidecarToken: 'test',
  });
  return { table, calls, state };
}

function agentRouteContract(source) {
  const byPath = new Map([...source.matchAll(/path:\s*'([^']+)'/g)].map((m, i, all) => {
    const start = m.index + m[0].length;
    const end = i + 1 < all.length ? all[i + 1].index : source.length;
    return [m[1], source.slice(start, end)];
  }));
  for (const route of AGENT_PATHS) {
    const slice = byPath.get(route);
    assert.ok(slice, `控制面少了 ${route}`);
    assert.match(slice, /auth:\s*'anonymous'/, `${route} 必须对宿主层声明匿名，否则 agent 的裸请求被登录网关拦成 401`);
    assert.match(slice, /localOnly\(/, `${route} 必须保留 localOnly 本机守卫`);
  }
  // 2026-12-15 用户点名修复后，/api/relay/config 与配对/设备/P2P/故障/ZeroNews 管理口
  // 已按同一族补 auth:'anonymous'（本机守卫仍是 localOnly），不再属于「面板原有不放宽」清单。
  for (const route of ['/api/relay/frp/import', '/api/relay/frp/config']) {
    assert.doesNotMatch(byPath.get(route), /auth:\s*'anonymous'/, `面板原有的 ${route} 鉴权档位不许跟着放宽`);
  }
  for (const route of AGENT_PATHS) assert.ok(WEB_ACCESS_ROUTES.has(route), `${route} 要进路由盘点清单`);
}

test('agent 三条入口匿名+localOnly，面板原有路由不放宽，清单完整', () => {
  agentRouteContract(fs.readFileSync(CONTROL_PLANE, 'utf8'));
});

test('变异：agent 入口退回 required 会被契约拒绝', () => {
  const source = fs.readFileSync(CONTROL_PLANE, 'utf8');
  const mutated = AGENT_PATHS.reduce((text, route) => {
    const at = text.indexOf(`path: '${route}'`);
    return text.slice(0, at) + text.slice(at).replace("auth: 'anonymous',", '');
  }, source);
  assert.throws(() => agentRouteContract(mutated), assert.AssertionError);
});

test('端口探测：lsof 缺席时从 Windows netstat 的 LISTENING 行取端口', async () => {
  const { listenPorts } = await import('../scripts/agent-network.mjs');
  const netstat = [
    '  TCP    0.0.0.0:58782           0.0.0.0:0              LISTENING       4',
    '  TCP    [::]:31280              [::]:0                 LISTENING       4',
    '  TCP    0.0.0.0:80              0.0.0.0:0              LISTENING       4',
    '  TCP    127.0.0.1:5555         0.0.0.0:0              ESTABLISHED     4',
  ].join('\n');
  const ports = listenPorts((cmd) => {
    if (cmd === 'lsof') throw new Error('ENOENT');
    return netstat;
  });
  assert.ok(ports.has(58782));
  assert.ok(ports.has(31280));
  assert.ok(!ports.has(80), '特权端口不进候选');
  assert.ok(!ports.has(5555), '只取 LISTENING');
});

test('端口探测脚本保留 netstat 分支', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'agent-network.mjs'), 'utf8');
  assert.match(source, /netstat/, '缺少 Windows 端口发现分支');
  assert.match(source, /export async function findPort/, 'findPort 要可单独测');
});

test('agent FRP 导入：落盘并拉起 frpc，回包带 running 与 remoteAddress', async () => {
  let saved = '';
  let restarts = 0;
  const current = { running: true, error: '', remoteAddress: '47.109.72.191:7000' };
  const frp = {
    runId: 1,
    saveConfig(config) { saved = config; },
    start: async () => current,
    restart: async () => { restarts += 1; return current; },
    status: () => current,
  };
  const { table } = mount({ frp });
  const config = 'serverAddr = "47.109.72.191"\nserverPort = 7000\nauth.token = "demo"\n[[proxies]]\nname = "dsh"\ntype = "tcp"\nlocalPort = 58782\nremotePort = 51543\n';
  const res = {};
  await table.get('/api/relay/agent/frp').handler({ body: { config } }, res);
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(saved, config, '配置要原样交给进程管理器');
  assert.equal(restarts, 1);
  assert.equal(res.body.status.running, true);
  assert.equal(res.body.status.remoteAddress, '47.109.72.191:7000');
});

test('agent FRP 导入与面板共用同一份 handler：INI 拒绝、空配置拒绝、读回同一份配置', async () => {
  const touched = [];
  const frp = {
    saveConfig: () => touched.push('save'),
    start: async () => touched.push('start'),
    readConfig: () => 'serverAddr = "example.com"',
  };
  const { table } = mount({ frp });
  const ini = {};
  await table.get('/api/relay/agent/frp').handler({ body: { config: '[common]\nserver_addr = example.com' } }, ini);
  assert.equal(ini.status, 400);
  assert.equal(ini.body.error.code, 'frp-ini-unsupported');
  const empty = {};
  await table.get('/api/relay/agent/frp').handler({ body: {} }, empty);
  assert.equal(empty.status, 400);
  assert.equal(empty.body.error.code, 'bad-request');
  assert.deepEqual(touched, [], '坏配置不能落盘也不能拉起进程');
  const read = {};
  await table.get('/api/relay/agent/frp/config').handler({}, read);
  assert.deepEqual(read.body, { ok: true, config: 'serverAddr = "example.com"' });
});

test('agent 只能写网络字段：中继地址与 TCP 直连落盘下发，注册密钥等当场拒绝', async () => {
  const { table, calls, state } = mount({ state: { relayUrl: '' } });
  const res = {};
  await table.get('/api/relay/agent/network').handler({
    body: { relayUrl: 'https://relay.example.com', manualTcpUrl: 'example.com:7000' },
  }, res);
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.deepEqual(calls.settings, [{ relayUrl: 'https://relay.example.com', manualTcpUrl: 'example.com:7000' }]);
  assert.equal(calls.sync, 1, '与面板同一条下发路径');
  assert.equal(state.relayUrl, 'https://relay.example.com');
  assert.equal(state.manualTcpUrl, 'example.com:7000');

  const rejected = {};
  await table.get('/api/relay/agent/network').handler({ body: { relayUrl: 'https://x.example.com', registerSecret: 'secret' } }, rejected);
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.error.code, 'bad-request');
  assert.match(rejected.body.error.message, /registerSecret/);
  assert.equal(calls.settings.length, 1, '整发拒绝，不能只把白名单字段 quietly 存下去');
  assert.equal(calls.sync, 1);
});

test('agent 写网络字段：下发失败不报成功，空发不落盘', async () => {
  const failed = {};
  await mount({ syncError: 'worker unavailable' }).table.get('/api/relay/agent/network').handler(
    { body: { manualTcpUrl: 'example.com:7000' } }, failed);
  assert.equal(failed.status, 502);
  assert.equal(failed.body.error.code, 'apply-failed');
  const empty = {};
  await mount().table.get('/api/relay/agent/network').handler({ body: {} }, empty);
  assert.equal(empty.status, 400);
  assert.equal(empty.body.error.code, 'bad-request');
});

async function whitelistContract(mutate) {
  const source = fs.readFileSync(CONTROL_PLANE, 'utf8');
  const mutated = mutate ? source
    .replace('if (unknown.length) {', 'if (false) {')
    .replace('if (!Object.keys(patch).length) {', 'if (false) {')
    .replace('await settings.update(patch)', 'await settings.update({ ...body, ...patch })') : source;
  if (mutate) assert.notEqual(mutated, source, '变异没生效');
  const module = { exports: {} };
  if (mutate) {
    vm.runInNewContext(mutated, {
      module, exports: module.exports, require: createRequire(CONTROL_PLANE),
      __dirname: path.dirname(CONTROL_PLANE), process, Buffer, performance, URL, setTimeout, clearTimeout,
    });
  }
  const register = mutate ? module.exports.registerControlPlaneRoutes : registerControlPlaneRoutes;
  const table = new Map();
  const calls = [];
  register({
    registerRoute: (route) => table.set(route.path, route),
    localOnly: (_method, handler) => handler,
    readJson: async (req) => req.body || {},
    sendJson: (res, status, body) => { res.status = status; res.body = body; },
    state: {}, settings: { async update(patch) { calls.push(patch); } },
    status: () => ({}), syncSidecar: async () => {}, frp: null,
    credentials: { listDevices: () => [] }, lanPortInUse: () => 18787,
  });
  await table.get('/api/relay/agent/network').handler({ body: { registerSecret: 'secret' } }, {});
  assert.equal(calls.length, 0, `注册密钥不能落盘：${JSON.stringify(calls)}`);
}

test('白名单：注册密钥不会被 agent 写进设置', () => whitelistContract());
test('变异：把请求体整体透传进落盘会被白名单守卫拒绝', async () => {
  await assert.rejects(whitelistContract(true), assert.AssertionError);
});

/**
 * 分栏校验要拿「这一发落地之后」的中转地址比对：agent 与面板都允许一次同时写
 * relayUrl 和手填直连地址，若只拿旧 state 比，新中转地址被顺手填进直连栏时
 * 没有任何报错，存下的却是一条永远不生效的地址。
 */
const SLOT_CHECK = 'addressSlotProblem(patch, { ...state, ...patch }, slotPort)';

async function slotCollisionContract(mutate = false) {
  const source = fs.readFileSync(CONTROL_PLANE, 'utf8');
  const mutated = mutate ? source.split(SLOT_CHECK).join('addressSlotProblem(patch, state, slotPort)') : source;
  if (mutate) assert.notEqual(mutated, source, '变异没生效');
  let register = registerControlPlaneRoutes;
  if (mutate) {
    const module = { exports: {} };
    vm.runInNewContext(mutated, {
      module, exports: module.exports, require: createRequire(CONTROL_PLANE),
      __dirname: path.dirname(CONTROL_PLANE), process, Buffer, performance, URL, setTimeout, clearTimeout,
    });
    register = module.exports.registerControlPlaneRoutes;
  }
  const state = { relayUrl: 'https://old.example.com', relayUrls: ['https://old.example.com'] };
  const { table, calls } = mount({ state }, register);
  const body = { relayUrl: 'https://new.example.com', manualLanUrl: 'https://new.example.com' };
  for (const route of ['/api/relay/agent/network', '/api/relay/config']) {
    const res = {};
    await table.get(route).handler({ body }, res);
    assert.equal(res.status, 400, `${route} 要拒绝同一发里把新中转地址填进手填直连地址`);
    assert.equal(res.body.error.code, 'bad-request');
    assert.match(res.body.error.message, /直连地址不能填成中转地址/);
  }
  assert.deepEqual(calls.settings, [], '分栏冲突不能落盘');
  assert.equal(calls.sync, 0, '分栏冲突不能下发');
}

test('agent 与面板：同一发里新中转地址写成手填直连地址要当场拒绝', () => slotCollisionContract());
test('变异：分栏校验继续拿旧状态比对会放过同一发的串栏配置', async () => {
  await assert.rejects(slotCollisionContract(true), assert.AssertionError);
});
