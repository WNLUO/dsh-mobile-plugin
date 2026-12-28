// 第一批远程电脑修复的回归断言：网卡集合两步变化只采纳一次、丢网只断连不探活、
// 换网后按通道各取一条候选（中转必进）、并发探测先成功者直接用于打开、固定挡位缺路按自动兜底、
// 多窗口最后一个退出才算关窗、壳进程异步失败按没打开处理、入口票未消费时重复签不换新。
// 2026-11-25：宽限之后崩的壳留一次性标记给清单轮询，正常关窗不留，前端据此补开浏览器。
// 2026-12-15：壳路由假控制器补远端首页探测，网关假体补 probe，覆盖启动前校验与启动后取标题。
// 2026-12-27：TUN 的 fe80 链路本地地址不参与网卡集合比较，轮换不触发换网。
// 2026-12-28：纯唤醒（网卡集合未变）保留 LAN/custom 等非隧道线路的 live 流，隧道与 lost 仍断开。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createNetworkMonitor, interfacesOf } = require('../lib/remote/network.cjs');
const { createRemoteRouter } = require('../lib/remote/router.cjs');
const { spawnFailed, launchShell, shellCrashed } = require('../lib/remote/shell.cjs');
const { createRemoteRoutes } = require('../lib/remote/routes.cjs');
const { createLocalGateway, OPEN_MS } = require('../lib/remote/local.cjs');

const result = () => ({ stream: new PassThrough(), host: { port: 5000, token: 'secret' } });
const error = (code = 'REMOTE_CONNECT') => Object.assign(new Error(code), { code });

function ifaces(...rows) {
  const out = {};
  for (const [name, address] of rows) {
    out[name] = [{ family: 'IPv4', address, netmask: '255.255.255.0', internal: false }];
  }
  return out;
}

function memoryStore() {
  const rows = new Map();
  return {
    rows,
    async list() { return [...rows.values()]; },
    async get(id) { return rows.get(id); },
    async put(binding) { rows.set(binding.id, structuredClone(binding)); return binding; },
    async delete(id) { rows.delete(id); },
    async update(id, fn) { const next = { ...rows.get(id), ...await fn(rows.get(id)) }; rows.set(id, next); return next; },
  };
}

/**
 * 控制器测试把网络监视、路由器工厂与本机网关换成假体：网络监视只留 onChange 供直接触发，
 * 路由器记录 networkChanged / probe 调用，网关记录 disconnect。其余依赖照真实现走。
 */
function injectControllerDeps(t) {
  const paths = {
    network: require.resolve('../lib/remote/network.cjs'),
    router: require.resolve('../lib/remote/router.cjs'),
    local: require.resolve('../lib/remote/local.cjs'),
    controller: require.resolve('../lib/remote/controller.cjs'),
  };
  const saved = {};
  for (const key of Object.keys(paths)) saved[key] = require.cache[paths[key]];
  const state = {
    network: null,
    routers: [],
    gateways: [],
    routerCalls: [],
    routerOpen: null,
    routerProbe: null,
    routerSnapshot: () => ({ route: null, routes: [], latencyMs: null }),
  };
  require.cache[paths.network] = { id: paths.network, filename: paths.network, loaded: true, exports: {
    createNetworkMonitor: (options) => { state.network = options; return { poll: async () => {}, close() {} }; },
  } };
  require.cache[paths.router] = { id: paths.router, filename: paths.router, loaded: true, exports: {
    createRemoteRouter: () => {
      const router = {
        open: state.routerOpen || (async () => { throw new Error('未配置 router.open'); }),
        // state.routerProbe 决定这一轮探测的结论：抛错 / 返回快照 / 返回带 inconclusive 的快照。
        probe: async () => { state.routerCalls.push({ router, method: 'probe' }); return state.routerProbe ? state.routerProbe() : undefined; },
        networkChanged: async () => { state.routerCalls.push({ router, method: 'networkChanged' }); return state.routerProbe ? state.routerProbe() : undefined; },
        snapshot: () => state.routerSnapshot(),
        refresh: async () => [],
        diagnose: async () => [],
        close() {},
        setMode() {},
        failure() {},
      };
      state.routers.push(router);
      return router;
    },
  } };
  require.cache[paths.local] = { id: paths.local, filename: paths.local, loaded: true, exports: {
    LEASE_MS: 60000,
    createLocalGateway: (options) => {
      const gateway = {
        options,
        disconnectCount: 0,
        start: async () => ({ url: 'http://127.0.0.1:1234/__dsh_remote_open?ticket=x', expiresAt: Date.now() + 60000 }),
        openLink: () => ({ url: 'http://127.0.0.1:1234/__dsh_remote_open?ticket=x', expiresAt: Date.now() + 60000 }),
        probe: async () => ({ ok: true, title: 'remote' }),
        renew: async (value) => ({ expiresAt: value }),
        attached: () => true,
        disconnect() { gateway.disconnectCount += 1; },
        close() {},
        checkExpiry() {},
        expiresAt: () => Date.now() + 60000,
      };
      state.gateways.push(gateway);
      return gateway;
    },
  } };
  delete require.cache[paths.controller];
  t.after(() => {
    for (const key of Object.keys(paths)) {
      if (saved[key]) require.cache[paths[key]] = saved[key]; else delete require.cache[paths[key]];
    }
  });
  return { createRemoteController: require('../lib/remote/controller.cjs').createRemoteController, state };
}

function request(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers, agent: false }, (res) => {
      const parts = [];
      res.on('data', (part) => parts.push(part));
      res.once('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts).toString() }));
      res.once('error', reject);
    });
    req.once('error', reject);
    req.end(body);
  });
}

async function invokeOpenShell(routes) {
  const req = new EventEmitter();
  Object.assign(req, {
    method: 'POST',
    url: '/api/relay/remote-computers/open-shell',
    socket: { remoteAddress: '127.0.0.1' },
    headers: {
      host: '127.0.0.1:1234', origin: 'http://127.0.0.1:1234',
      'content-type': 'application/json', 'sec-fetch-site': 'same-origin',
    },
  });
  req.setEncoding = () => {};
  const res = {
    status: 0, headers: {},
    setHeader(key, value) { this.headers[key] = value; },
    writeHead(status, headers) { this.status = status; Object.assign(this.headers, headers); },
    end(raw) { this.body = JSON.parse(raw); },
  };
  const work = routes.handler('/open-shell')(req, res);
  queueMicrotask(() => { req.emit('data', JSON.stringify({ id: 'A' })); req.emit('end'); });
  await work;
  return res;
}

function shellRoutes(launch, watchCalls) {
  const controller = {
    list: async () => [],
    open: async () => ({ url: 'http://127.0.0.1:4321/', expiresAt: 5000 }),
    probePage: async () => ({ ok: true, title: 'remote' }),
    watchWindow: () => { watchCalls.count += 1; },
  };
  const host = { mintInvite: async () => ({}), revoke() {} };
  const credentials = { listRemoteComputers: () => [], revokeDevice: () => 1 };
  return createRemoteRoutes({ controller, host, credentials, instanceId: 'A', now: () => 100, launch });
}

// ——— network.cjs ———

test('网卡集合两步变化只采纳一次：窗口内再变重置计时、合并成最终那份', async (t) => {
  let entries = ifaces(['en0', '192.168.1.2']);
  const events = [];
  const monitor = createNetworkMonitor({
    now: () => 1000,
    interfaces: () => entries,
    settleMs: 40,
    onChange: (change) => { events.push(change); },
    onTick: () => {},
  });
  t.after(() => monitor.close());
  entries = ifaces(['en0', '192.168.1.3']);
  const polling = monitor.poll();
  setTimeout(() => { entries = ifaces(['en0', '192.168.1.4']); }, 5);
  await polling;
  assert.deepEqual(events, [{ reason: 'network', lost: false }], '两步变化只产生一次采纳');
  await monitor.poll();
  assert.equal(events.length, 1, '采纳的是最终那份，再轮询不会把中间态当成新换网');
});

test('网卡集合窗口内变回原样不算换网：不采纳也不误报丢网', async (t) => {
  let entries = ifaces(['en0', '192.168.1.2']);
  const events = [];
  const monitor = createNetworkMonitor({
    now: () => 1000,
    interfaces: () => entries,
    settleMs: 40,
    onChange: (change) => { events.push(change); },
    onTick: () => {},
  });
  t.after(() => monitor.close());
  entries = ifaces(['en0', '192.168.1.3']);
  const polling = monitor.poll();
  setTimeout(() => { entries = ifaces(['en0', '192.168.1.2']); }, 5);
  await polling;
  assert.deepEqual(events, [], '变回原样一次都不采纳');
});

test('从有外网卡到全空给 lost:true', async (t) => {
  let entries = ifaces(['en0', '192.168.1.2']);
  const events = [];
  const monitor = createNetworkMonitor({
    now: () => 1000,
    interfaces: () => entries,
    settleMs: 10,
    onChange: (change) => { events.push(change); },
    onTick: () => {},
  });
  t.after(() => monitor.close());
  entries = {};
  await monitor.poll();
  assert.deepEqual(events, [{ reason: 'network', lost: true }]);
});

test('唤醒只报 reason:wake 且 loss:false，不进换网去抖', async (t) => {
  let clock = 1000;
  const entries = ifaces(['en0', '192.168.1.2']);
  const events = [];
  const monitor = createNetworkMonitor({
    now: () => clock,
    interfaces: () => entries,
    intervalMs: 100,
    settleMs: 5000,
    onChange: (change) => { events.push(change); },
    onTick: () => {},
  });
  t.after(() => monitor.close());
  clock += 100 * 3 + 1;
  const started = Date.now();
  await monitor.poll();
  assert.ok(Date.now() - started < 1000, '唤醒不被 5 秒的去抖窗口挡住');
  assert.deepEqual(events, [{ reason: 'wake', lost: false }]);
});

test('interfacesOf 忽略 TUN 的 fe80 链路本地地址，保留真实网卡与普通 IPv6', () => {
  const rows = interfacesOf(() => ({
    ...ifaces(['en0', '192.168.1.2']),
    singbox_tun: [
      { family: 'IPv6', address: 'FE80::1', netmask: 'ffff:ffff:ffff:ffff::', internal: false, scopeid: 3 },
      { family: 'IPv6', address: 'febf::2', netmask: 'ffff:ffff:ffff:ffff::', internal: false, scopeid: 4 },
    ],
    utun9: [{ family: 'IPv6', address: 'fd00::1', netmask: 'ffff:ffff:ffff:ffff::', internal: false, scopeid: 0 }],
  }));
  assert.ok(rows.includes('en0|IPv4|192.168.1.2|255.255.255.0|0'), '真实 IPv4 网卡仍在集合里');
  assert.ok(rows.includes('utun9|IPv6|fd00::1|ffff:ffff:ffff:ffff::|0'), '非链路本地 IPv6 仍参与比较');
  assert.ok(!rows.some((row) => /^singbox_tun\|/.test(row)), 'TUN 的 fe80 地址不进集合');
});

test('fe80 链路本地地址轮换不触发换网，真实 IPv4 变化仍触发 onChange', async (t) => {
  const events = [];
  const tun = (address) => ({
    singbox_tun: [{ family: 'IPv6', address, netmask: 'ffff:ffff:ffff:ffff::', internal: false, scopeid: 7 }],
  });
  let entries = { ...ifaces(['en0', '192.168.1.2']), ...tun('fe80::1') };
  const monitor = createNetworkMonitor({
    now: () => 1000,
    interfaces: () => entries,
    settleMs: 10,
    onChange: (change) => { events.push(change); },
    onTick: () => {},
  });
  t.after(() => monitor.close());
  entries = { ...ifaces(['en0', '192.168.1.2']), ...tun('fe80::2') };
  await monitor.poll();
  assert.deepEqual(events, [], 'fe80 轮换不触发 onChange');
  entries = { ...ifaces(['en0', '192.168.1.3']), ...tun('fe80::2') };
  await monitor.poll();
  assert.deepEqual(events, [{ reason: 'network', lost: false }], '真实 IPv4 变化仍触发换网');
});

// ——— router.cjs ———

test('换网后没有当前线路：候选按通道各取一条，中转必进探测队列', async () => {
  const probed = [];
  const routes = [
    { url: 'http://lan1.invalid', channel: 'lan' },
    { url: 'http://lan2.invalid', channel: 'lan' },
    { url: 'http://[::1]:5000', channel: 'ipv6' },
    { url: 'https://relay.invalid', channel: 'relay' },
  ];
  const router = createRemoteRouter({ binding: { id: 'A', routes }, transport: {
    async probeRemote(_binding, route) { probed.push(route.url); return 5; },
    async openRemoteStream() { return result(); },
  } });
  await router.probe();
  assert.ok(probed.includes('https://relay.invalid'), '中转必须进队列');
  assert.ok(probed.includes('http://lan1.invalid'));
  assert.equal(probed.length, 3, '只看三条候选，按通道各取一条');
  router.close();
});

test('单轮没探全不抛错也不判整台离线：返回 snapshot 留证据', async () => {
  const routes = Array.from({ length: 5 }, (_, index) => ({ url: `http://lan${index}.invalid`, channel: 'lan' }));
  let probed = 0;
  const router = createRemoteRouter({ binding: { id: 'A', routes }, transport: {
    async probeRemote() { probed += 1; throw error(); },
    async openRemoteStream() { return result(); },
  } });
  const snapshot = await router.probe();
  assert.equal(probed, 3, '这一轮只探三条，还有候选没试');
  assert.ok(snapshot && typeof snapshot === 'object', '没探全也要返回 snapshot');
  assert.equal(snapshot.route, null, '不把整台电脑判成离线');
  assert.equal(snapshot.routes.length, 5);
  assert.equal(snapshot.inconclusive, true, '结论不足必须带出去：resolve 不等于「连上了」');
  router.close();

  // 候选全部探完、确实全失败时仍按失败抛：那才是能下结论的轮次。
  const all = Array.from({ length: 2 }, (_, index) => ({ url: `http://lan${index}.invalid`, channel: 'lan' }));
  const whole = createRemoteRouter({ binding: { id: 'B', routes: all }, transport: {
    async probeRemote() { throw error(); },
    async openRemoteStream() { return result(); },
  } });
  await assert.rejects(whole.probe(), (err) => err.code === 'REMOTE_CONNECT');
  whole.close();

  // 成功的那一轮不带 inconclusive。
  const ok = createRemoteRouter({ binding: { id: 'C', routes: [{ url: 'http://lan.invalid', channel: 'lan' }] }, transport: {
    async probeRemote() { return 5; },
    async openRemoteStream() { return result(); },
  } });
  const snapshotOk = await ok.probe();
  assert.notEqual(snapshotOk.inconclusive, true, '探通了的轮次是能下结论的');
  ok.close();
});

test('固定挡位那条路不存在时按自动兜底，不抛没有可用的远程线路', async () => {
  const relay = { url: 'https://relay.invalid', channel: 'relay' };
  const dialed = [];
  const router = createRemoteRouter({ binding: { id: 'A', mode: 'lan', routes: [relay] }, transport: {
    async probeRemote() { return 5; },
    async openRemoteStream(_binding, route) { dialed.push(route.url); return result(); },
  } });
  const connection = await router.open();
  assert.deepEqual(dialed, [relay.url], '兜底用现存的中转线路');
  assert.equal(connection.route.channel, 'relay', 'open 返回值带实际选中的 route');
  connection.stream.destroy();
  router.close();
});

test('换网后 open 对候选并发各发一发，先成功者直接用于打开', async () => {
  const lan = { url: 'http://lan.invalid', channel: 'lan' };
  const relay = { url: 'https://relay.invalid', channel: 'relay' };
  const probed = [];
  const dialed = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const router = createRemoteRouter({ binding: { id: 'A', routes: [lan, relay] }, transport: {
    async probeRemote(_binding, route) {
      inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
      probed.push(route.url);
      if (route.channel === 'relay') { inFlight -= 1; return 5; }
      await new Promise((resolve) => { setTimeout(resolve, 30); });
      inFlight -= 1;
      return 50;
    },
    async openRemoteStream(_binding, route) { dialed.push(route.url); return result(); },
  } });
  const connection = await router.open();
  assert.deepEqual(probed, [lan.url, relay.url], '两条候选各探一发');
  assert.equal(maxInFlight, 2, '候选并发探测');
  assert.deepEqual(dialed, [relay.url], '先成功的那条直接拿去打开');
  assert.equal(connection.route.url, relay.url);
  connection.stream.destroy();
  router.close();
});

test('open 成功返回值带 route 字段', async () => {
  const route = { url: 'http://lan.invalid', channel: 'lan' };
  const router = createRemoteRouter({ binding: { id: 'A', routes: [route] }, transport: {
    async probeRemote() { return 5; },
    async openRemoteStream() { return result(); },
  } });
  const connection = await router.open();
  assert.deepEqual(connection.route, route);
  assert.ok(connection.stream);
  connection.stream.destroy();
  router.close();
});

// ——— controller.cjs ———

test('多窗口：第一个退出仍 attached，最后一个退出才回到未打开', async (t) => {
  const { createRemoteController } = injectControllerDeps(t);
  const transport = { pairComputer: async () => ({ id: 'A', instanceId: 'A', name: '电脑A', routes: [] }) };
  const controller = createRemoteController({ store: memoryStore(), transport, name: '本机' });
  t.after(() => controller.close());
  await controller.add('invite');
  const first = new EventEmitter(); first.exitCode = null;
  const second = new EventEmitter(); second.exitCode = null;
  controller.watchWindow('A', first);
  controller.watchWindow('A', second);
  first.emit('exit', 0, null);
  assert.equal((await controller.list())[0].attached, true, '还有窗口在就仍算打开');
  second.emit('exit', 0, null);
  assert.equal((await controller.list())[0].attached, false, '最后一个退出才回到未打开');
  const third = new EventEmitter(); third.exitCode = null;
  controller.watchWindow('A', third);
  assert.equal((await controller.list())[0].attached, true, '重新拉起窗口后又算打开');
});

test('壳晚崩：最后一个窗口异常退出留下一次性标记，正常关窗不留', async (t) => {
  const { createRemoteController } = injectControllerDeps(t);
  const transport = { pairComputer: async () => ({ id: 'A', instanceId: 'A', name: '电脑A', routes: [] }) };
  const controller = createRemoteController({ store: memoryStore(), transport, name: '本机' });
  t.after(() => controller.close());
  await controller.add('invite');

  const normal = new EventEmitter(); normal.exitCode = null;
  controller.watchWindow('A', normal);
  normal.emit('exit', 0, null);
  const afterClose = (await controller.list())[0];
  assert.equal(afterClose.attached, false);
  assert.equal(afterClose.shellCrashed, false, '用户主动关窗不算崩');

  const crash = new EventEmitter(); crash.exitCode = null;
  controller.watchWindow('A', crash);
  crash.emit('exit', 0xC0000409, null);
  const first = (await controller.list())[0];
  assert.equal(first.shellCrashed, true, 'Windows 异常退出码要带出来');
  assert.equal(first.attached, false);
  const second = (await controller.list())[0];
  assert.equal(second.shellCrashed, false, '标记一次性消费，后续轮询不重复弹浏览器');
});

test('壳晚崩：还有窗口开着就不算整台崩，最后一个异常退出才算', async (t) => {
  const { createRemoteController } = injectControllerDeps(t);
  const transport = { pairComputer: async () => ({ id: 'A', instanceId: 'A', name: '电脑A', routes: [] }) };
  const controller = createRemoteController({ store: memoryStore(), transport, name: '本机' });
  t.after(() => controller.close());
  await controller.add('invite');
  const first = new EventEmitter(); first.exitCode = null;
  const last = new EventEmitter(); last.exitCode = null;
  controller.watchWindow('A', first);
  controller.watchWindow('A', last);
  first.emit('exit', 0xC0000409, null);
  assert.equal((await controller.list())[0].shellCrashed, false, '还有窗口时不补开浏览器');
  last.emit('exit', 0xC0000409, null);
  assert.equal((await controller.list())[0].shellCrashed, true);
});

test('换网 lost:true 只断开已打开设备的连接，不改状态也不探活', async (t) => {
  const { createRemoteController, state } = injectControllerDeps(t);
  let n = 0;
  const transport = { pairComputer: async () => { n += 1; const id = n === 1 ? 'A' : 'B'; return { id, instanceId: id, name: `电脑${id}`, routes: [] }; } };
  const controller = createRemoteController({ store: memoryStore(), transport, name: '本机' });
  t.after(() => controller.close());
  await controller.add('invite');
  await controller.add('invite');
  await controller.open('A');
  await new Promise(setImmediate);
  assert.equal(state.gateways.length, 1, '只有打开过的 A 有网关');
  const gatewayA = state.gateways[0];
  const before = (await controller.list()).map((row) => row.state);
  const callsBefore = state.routerCalls.length;
  await state.network.onChange({ reason: 'network', lost: true });
  assert.equal(gatewayA.disconnectCount, 1, '只断开已打开设备的连接');
  assert.equal(state.routerCalls.length, callsBefore, '丢网不重选线路也不探活');
  assert.deepEqual((await controller.list()).map((row) => row.state), before, '丢网不改状态');
});

test('丢网后的心跳不再对着空网探活、不把状态改成离线', async (t) => {
  const { createRemoteController, state } = injectControllerDeps(t);
  const transport = { pairComputer: async () => ({ id: 'A', instanceId: 'A', name: '电脑A', routes: [] }) };
  const controller = createRemoteController({ store: memoryStore(), transport, name: '本机' });
  t.after(() => controller.close());
  await controller.add('invite');
  await controller.open('A');
  await new Promise(setImmediate);
  await state.network.onChange({ reason: 'network', lost: true });
  const callsBefore = state.routerCalls.length;
  const before = (await controller.list()).map((row) => row.state);
  // 推进超过一个心跳周期再触发 onTick：真实链路里它每 30 秒来一次。
  await state.network.onTick(Date.now() + 60_000);
  await new Promise(setImmediate);
  assert.equal(state.routerCalls.length, callsBefore, '丢网后心跳不得调用 probe');
  assert.deepEqual((await controller.list()).map((row) => row.state), before, '丢网后心跳不得把状态改成离线');
});

test('心跳：这一轮没探全（inconclusive）不算连上，也不清掉最后一条报错', async (t) => {
  const { createRemoteController, state } = injectControllerDeps(t);
  const transport = { pairComputer: async () => ({ id: 'A', instanceId: 'A', name: '电脑A', routes: [{ url: 'http://lan.invalid', channel: 'lan' }] }) };
  const controller = createRemoteController({ store: memoryStore(), transport, name: '本机' });
  t.after(() => controller.close());
  await controller.add('invite');
  await controller.open('A');
  await new Promise(setImmediate);

  // 先造一个「连接失败」的现场：报错与离线状态都要被后人看见。
  state.routerProbe = () => { throw error('REMOTE_CONNECT'); };
  await controller.probe('A');
  const failed = (await controller.list())[0];
  assert.equal(failed.state, 'offline');
  assert.equal(failed.lastErrorCode, 'REMOTE_CONNECT');

  // 这一轮只探了一部分候选、一次都没成功：既不是连上也不是离线，状态必须原样。
  state.routerProbe = () => ({ route: null, routes: [], inconclusive: true });
  await state.network.onTick(Date.now() + 60_000);
  await new Promise(setImmediate);
  const afterIncomplete = (await controller.list())[0];
  assert.equal(afterIncomplete.state, 'offline', '没探全不许判成已连接');
  assert.equal(afterIncomplete.lastErrorCode, 'REMOTE_CONNECT', '没探全不许擦掉最后一条能行动的报错');

  // 真探通的那一轮才翻成已连接并清错误。
  state.routerProbe = () => ({ route: null, routes: [] });
  await state.network.onTick(Date.now() + 120_000);
  await new Promise(setImmediate);
  const healed = (await controller.list())[0];
  assert.equal(healed.state, 'connected');
  assert.equal(healed.lastError || '', '', '探通之后才清掉旧报错');
});

test('换网非 lost 让所有绑定（含没打开过的）都重选线路', async (t) => {
  const { createRemoteController, state } = injectControllerDeps(t);
  let n = 0;
  const transport = { pairComputer: async () => { n += 1; const id = n === 1 ? 'A' : 'B'; return { id, instanceId: id, name: `电脑${id}`, routes: [] }; } };
  const controller = createRemoteController({ store: memoryStore(), transport, name: '本机' });
  t.after(() => controller.close());
  await controller.add('invite');
  await controller.add('invite');
  await controller.open('A');
  await state.network.onChange({ reason: 'network', lost: false });
  const changed = state.routerCalls.filter((call) => call.method === 'networkChanged');
  assert.equal(changed.length, 2, '打开过和没打开过的绑定都走 networkChanged');
  assert.equal(state.gateways[0].disconnectCount, 1, '已打开设备先断开旧连接');
});

test('纯唤醒（网卡未变）保留非隧道线路的 live 流，仍刷新全部绑定候选', async (t) => {
  const { createRemoteController, state } = injectControllerDeps(t);
  const channels = ['lan', 'ipv6', 'relay', 'tcp', 'custom'];
  const ids = ['A', 'B', 'C', 'D', 'E', 'F'];
  let n = 0;
  const transport = {
    pairComputer: async () => {
      const index = n;
      n += 1;
      const channel = channels[index] || 'lan';
      return { id: ids[index], instanceId: ids[index], name: `电脑${ids[index]}`, routes: [{ url: `http://${channel}.invalid`, channel }] };
    },
  };
  const controller = createRemoteController({ store: memoryStore(), transport, name: '本机' });
  t.after(() => controller.close());
  for (const id of ids) await controller.add('invite');
  const live = [];
  for (let index = 0; index < channels.length; index += 1) {
    const channel = channels[index];
    const stream = new PassThrough();
    live.push(stream);
    state.routerOpen = async () => ({ stream, host: { port: 1, token: 'x' }, route: { url: `http://${channel}.invalid`, channel } });
    await controller.open(ids[index]);
    await state.gateways[index].options.connect();
  }
  const before = (await controller.list()).map((row) => ({ id: row.id, state: row.state, channel: row.channel }));
  const callsBefore = state.routerCalls.length;
  await state.network.onChange({ reason: 'wake', lost: false });
  for (const gateway of state.gateways) assert.equal(gateway.disconnectCount, 0, '非隧道活跃线路不主动断开');
  assert.ok(live.every((stream) => !stream.destroyed), '正在用的 live 流没有被销毁');
  const changed = state.routerCalls.slice(callsBefore).filter((call) => call.method === 'networkChanged');
  assert.equal(changed.length, ids.length, '打开过和没打开过的绑定都仍走 networkChanged');
  assert.deepEqual((await controller.list()).map((row) => ({ id: row.id, state: row.state, channel: row.channel })), before, '唤醒不把已连接状态误改 offline');
});

test('纯唤醒仍按原逻辑断开活跃隧道线路（tunnel/p2p/cloudflare）', async (t) => {
  const { createRemoteController, state } = injectControllerDeps(t);
  const channels = ['tunnel', 'p2p', 'cloudflare'];
  const ids = ['A', 'B', 'C'];
  let n = 0;
  const transport = {
    pairComputer: async () => {
      const index = n;
      n += 1;
      const channel = channels[index];
      return { id: ids[index], instanceId: ids[index], name: `电脑${ids[index]}`, routes: [{ url: `http://${channel}.invalid`, channel }] };
    },
  };
  const controller = createRemoteController({ store: memoryStore(), transport, name: '本机' });
  t.after(() => controller.close());
  for (const id of ids) await controller.add('invite');
  for (let index = 0; index < channels.length; index += 1) {
    const channel = channels[index];
    state.routerOpen = async () => ({ stream: new PassThrough(), host: { port: 1, token: 'x' }, route: { url: `http://${channel}.invalid`, channel } });
    await controller.open(ids[index]);
    await state.gateways[index].options.connect();
  }
  const callsBefore = state.routerCalls.length;
  await state.network.onChange({ reason: 'wake', lost: false });
  for (let index = 0; index < channels.length; index += 1) {
    assert.equal(state.gateways[index].disconnectCount, 1, `${channels[index]} 活跃线路仍断开重拨`);
  }
  const changed = state.routerCalls.slice(callsBefore).filter((call) => call.method === 'networkChanged');
  assert.equal(changed.length, ids.length, '隧道线路也仍刷新候选');
});

test('纯唤醒带 lost:true 仍断开 LAN/custom 且不重选', async (t) => {
  const { createRemoteController, state } = injectControllerDeps(t);
  const channels = ['lan', 'custom'];
  const ids = ['A', 'B'];
  let n = 0;
  const transport = {
    pairComputer: async () => {
      const index = n;
      n += 1;
      const channel = channels[index];
      return { id: ids[index], instanceId: ids[index], name: `电脑${ids[index]}`, routes: [{ url: `http://${channel}.invalid`, channel }] };
    },
  };
  const controller = createRemoteController({ store: memoryStore(), transport, name: '本机' });
  t.after(() => controller.close());
  for (const id of ids) await controller.add('invite');
  for (let index = 0; index < channels.length; index += 1) {
    const channel = channels[index];
    state.routerOpen = async () => ({ stream: new PassThrough(), host: { port: 1, token: 'x' }, route: { url: `http://${channel}.invalid`, channel } });
    await controller.open(ids[index]);
    await state.gateways[index].options.connect();
  }
  const before = (await controller.list()).map((row) => row.state);
  const callsBefore = state.routerCalls.length;
  await state.network.onChange({ reason: 'wake', lost: true });
  for (const gateway of state.gateways) assert.equal(gateway.disconnectCount, 1, 'lost:true 仍按丢网逻辑断开');
  assert.equal(state.routerCalls.length, callsBefore, 'lost:true 不重选线路也不探活');
  assert.deepEqual((await controller.list()).map((row) => row.state), before, 'lost:true 不改状态');
});

test('换网非 lost 活跃 LAN 仍断开旧连接（唤醒保留只限纯唤醒）', async (t) => {
  const { createRemoteController, state } = injectControllerDeps(t);
  const transport = { pairComputer: async () => ({ id: 'A', instanceId: 'A', name: '电脑A', routes: [{ url: 'http://lan.invalid', channel: 'lan' }] }) };
  const controller = createRemoteController({ store: memoryStore(), transport, name: '本机' });
  t.after(() => controller.close());
  await controller.add('invite');
  state.routerOpen = async () => ({ stream: new PassThrough(), host: { port: 1, token: 'x' }, route: { url: 'http://lan.invalid', channel: 'lan' } });
  await controller.open('A');
  await state.gateways[0].options.connect();
  await state.network.onChange({ reason: 'network', lost: false });
  assert.equal(state.gateways[0].disconnectCount, 1, '真正换网仍断开 LAN 旧连接');
  assert.equal(state.routerCalls.filter((call) => call.method === 'networkChanged').length, 1, '换网仍刷新候选');
});

test('connect 回调把实际在用线路记下来，行展示优先用它', async (t) => {
  const { createRemoteController, state } = injectControllerDeps(t);
  const lan = { url: 'http://lan.invalid', channel: 'lan' };
  const relay = { url: 'https://relay.invalid', channel: 'relay' };
  state.routerOpen = async () => ({ stream: new PassThrough(), host: { port: 1, token: 'x' }, route: relay });
  state.routerSnapshot = () => ({ route: lan, routes: [lan], latencyMs: 5 });
  const transport = { pairComputer: async () => ({ id: 'A', instanceId: 'A', name: '电脑A', routes: [lan, relay] }) };
  const controller = createRemoteController({ store: memoryStore(), transport, name: '本机' });
  t.after(() => controller.close());
  await controller.add('invite');
  await controller.open('A');
  await state.gateways[0].options.connect();
  const row = (await controller.list())[0];
  assert.equal(row.url, relay.url, '行展示用实际在用的线路，而不是探测选中的那条');
  assert.equal(row.channel, 'relay');
});

// ——— shell.cjs / routes.cjs ———

const LOCAL_URL = 'http://127.0.0.1:49152/?ticket=once';
const BINARY = '/fake/dsh-mobile-shell';

test('spawn 没有 pid 时 spawnFailed 为真', () => {
  const child = { on() {}, unref() {} };
  launchShell({ url: LOCAL_URL }, { resolve: () => BINARY, spawn: () => child });
  assert.equal(spawnFailed(child), true);
});

test('spawn 收到 error 事件时 spawnFailed 为真', () => {
  const child = new EventEmitter();
  child.pid = 4242;
  child.unref = () => {};
  launchShell({ url: LOCAL_URL }, { resolve: () => BINARY, spawn: () => child });
  child.emit('error', new Error('ENOENT'));
  assert.equal(spawnFailed(child), true);
});

test('有 pid 且没有 error 时 spawnFailed 为假', () => {
  assert.equal(spawnFailed({ pid: 4242, on() {}, unref() {} }), false);
});

test('退出原因按退出码与信号区分：正常关窗不算崩，异常退出和致命信号才算', () => {
  assert.equal(shellCrashed(0, null), false, '正常关窗');
  assert.equal(shellCrashed(null, null), false, '没有退出信息不能凭空判崩');
  assert.equal(shellCrashed(0, 'SIGTERM'), false, '用户主动结束不算崩');
  assert.equal(shellCrashed(1, null), true, '非 0 退出码算异常');
  assert.equal(shellCrashed(0xC0000409, null), true, 'Windows 栈缓冲溢出');
  assert.equal(shellCrashed(0xC0000005, null), true, 'Windows 访问违规');
  assert.equal(shellCrashed(-1073740791, null), true, '带符号写法也是 0xC0000409');
  assert.equal(shellCrashed(null, 'SIGSEGV'), true, '致命信号算崩');
  assert.equal(shellCrashed(null, 'SIGABRT'), true);
});

test('壳没有 pid 时按没打开处理，回 shellOpened:false 且不记窗口', async () => {
  const watchCalls = { count: 0 };
  const launch = () => {
    const child = new EventEmitter();
    child.pid = undefined;
    child.exitCode = null;
    child.unref = () => {};
    return child;
  };
  const routes = shellRoutes(launch, watchCalls);
  const res = await invokeOpenShell(routes);
  assert.equal(res.status, 200);
  assert.equal(res.body.shellOpened, false);
  assert.equal(watchCalls.count, 0, '没起来的壳不该记成窗口');
});

test('壳收到 error 事件时按没打开处理，回 shellOpened:false 且不记窗口', async () => {
  const watchCalls = { count: 0 };
  const launch = () => {
    const child = new EventEmitter();
    child.pid = 4242;
    child.exitCode = null;
    child.unref = () => {};
    setTimeout(() => child.emit('error', new Error('ENOENT')), 0);
    return child;
  };
  const routes = shellRoutes(launch, watchCalls);
  const res = await invokeOpenShell(routes);
  assert.equal(res.status, 200);
  assert.equal(res.body.shellOpened, false);
  assert.equal(watchCalls.count, 0);
});

test('端到端：宽限后已回 shellOpened:true，之后才崩仍经清单一次带给面板', async (t) => {
  const { createRemoteController } = injectControllerDeps(t);
  const transport = { pairComputer: async () => ({ id: 'A', instanceId: 'A', name: '电脑A', routes: [] }) };
  const controller = createRemoteController({ store: memoryStore(), transport, name: '本机' });
  t.after(() => controller.close());
  await controller.add('invite');
  const child = new EventEmitter();
  child.pid = 4242; child.exitCode = null; child.signalCode = null; child.unref = () => {};
  const host = { mintInvite: async () => ({}), revoke() {} };
  const credentials = { listRemoteComputers: () => [], revokeDevice: () => 1 };
  const routes = createRemoteRoutes({ controller, host, credentials, instanceId: 'A', now: () => 100, launch: () => child });

  const opened = await invokeOpenShell(routes);
  assert.equal(opened.body.shellOpened, true, '熬过宽限先回 true，响应此刻已经发出');

  child.emit('exit', 0xC0000409, null);
  const req = new EventEmitter();
  Object.assign(req, { method: 'GET', url: '/api/relay/remote-computers',
    socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:1234' } });
  req.setEncoding = () => {};
  const res = { status: 0, headers: {}, setHeader() {}, writeHead(status) { this.status = status; },
    end(raw) { this.body = JSON.parse(raw); } };
  await routes.handler('')(req, res);
  assert.equal(res.status, 200);
  assert.equal(res.body.devices[0].shellCrashed, true, '晚崩不能丢在已经发出的响应之后');
  assert.equal(res.body.devices[0].attached, false);
});

// ——— local.cjs ———

test('openLink 保留未消费的 ticket，消费或过期后才换新', async (t) => {
  let clock = 1000;
  const local = createLocalGateway({
    connect: async () => ({ stream: new PassThrough(), host: { port: 1, token: 'x' } }),
    now: () => clock,
  });
  t.after(() => local.close());
  await local.start();
  const first = local.openLink();
  const second = local.openLink();
  assert.equal(first.url, second.url, '未消费时连签两次拿到同一个 ticket');
  const url = new URL(first.url);
  const consumed = await request(first.url, { headers: {
    host: url.host, 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document',
  } });
  assert.equal(consumed.status, 303, '入口票被消费');
  const third = local.openLink();
  assert.notEqual(third.url, first.url, '旧票消费后才换新');
  clock += OPEN_MS;
  const fourth = local.openLink();
  assert.notEqual(fourth.url, third.url, '旧票过期后才换新');
});
