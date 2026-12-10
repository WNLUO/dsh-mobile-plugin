// 2026-12-10：快隧道 runner 要拿到继承地址的撤址判据，换代没连上也能撤掉状态里的旧地址（反馈 3304:10144）。
// 2026-11-30：换代后助手 ready 但没落点不能算别的线路，兜底必须补起（反馈 1916:5190 问题1）。
// 2026-11-28：回环遮蔽判定落地后，已跑起来的兜底隧道要重指到专属入口（issue #45）。
// 2026-11-26：零讯旧地址被清掉后重新判定，兜底要顶上（此前那条死地址占了「有线路」名额）。
// Cloudflare 兜底隧道接线：地址只在真连上边缘后写回，停用 / 卸载 / 重启前先把过期地址撤掉。
'use strict';

/**
 * 地址这一格是「此刻真连得上」的声明，不是「以前有过地址」：留着一条死地址，总控会一直把它
 * 发给手机，手机拨过去就是 Cloudflare 1033。这里钉住四条：连上才写、撤回就清、停用就清、
 * 重启时先清掉上一次留下的那条（那条属于上一条隧道，这次进程还没连上之前一定是死的）。
 */

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { mountCloudflare, tailcatRouteReady, p2pRouteReady } = require('../lib/cloudflared/wiring.cjs');
const { createCloudflaredRunner } = require('../lib/cloudflared/runner.cjs');

const LIVE = 'https://brave-lamp-trycloudflare.trycloudflare.com';

function fakeRunner(initial = {}) {
  const listeners = { address: null, gone: null };
  let status = {
    available: true, enabled: true, running: false, starting: false, retrying: false,
    waitingForPort: false, url: '', error: '', pid: null, startedAt: 0, ...initial,
  };
  return {
    status: () => status,
    async start() { return status; },
    async stop() {
      status = { ...status, running: false, starting: false, url: '' };
      if (listeners.gone) listeners.gone();
      return status;
    },
    dispose() {
      if (listeners.gone) listeners.gone();
      return status;
    },
    shouldAutoStart: () => true,
    setAddressListener(fn) { listeners.address = fn; },
    setAddressGoneListener(fn) { listeners.gone = fn; },
    emitAddress(address) { return listeners.address ? listeners.address(address, () => true) : undefined; },
    emitGone() { return listeners.gone ? listeners.gone() : undefined; },
  };
}

function mountWith(runner, state) {
  const updates = [];
  const settings = {
    update: async (patch) => {
      updates.push(patch);
      if ('cloudflareUrl' in patch) state.cloudflareUrl = patch.cloudflareUrl;
    },
  };
  const api = mountCloudflare({
    mount: (_label, fn) => fn(),
    warn: () => {},
    state,
    settings,
    portOf: () => 49906,
    ctx: { get: () => ({ runner }), effect: (fn) => fn() },
    name: 'test',
  });
  return { api, updates };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

/** 注入回环判据的挂载：信号与「有没有别的公网线路」都由测试现给。 */
function mountGated(runner, state, { signals, route, beforeUpdate = () => {} }) {
  const updates = [];
  const settings = {
    update: async (patch) => {
      await beforeUpdate(patch);
      updates.push(patch);
      for (const [k, v] of Object.entries(patch)) state[k] = v;
    },
    watch: (fn) => { settings._watch = fn; return () => {}; },
  };
  const api = mountCloudflare({
    mount: (_label, fn) => fn(),
    warn: () => {},
    state,
    settings,
    portOf: () => 52831,
    signals: () => signals(),
    hasUsableRoute: () => route(),
    ctx: { get: () => ({ runner }), effect: (fn) => fn() },
    name: 'test',
  });
  return { api, updates };
}

for (const [initial, needsBypass] of [[true, true], [false, true], [true, false]]) {
  test(`禁用时 reconcile(initial=${initial}, bypass=${needsBypass}) 保留标记和手填地址，手动开启仍可用`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudflared-wiring-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    let downloads = 0;
    let spawns = 0;
    const runner = createCloudflaredRunner({
      root, portOf: () => 49906,
      ensureBin: async () => { downloads += 1; return { path: '/fake/cloudflared' }; },
      spawnImpl: () => { spawns += 1; return { pid: 4242, kill() {} }; },
    });
    t.after(() => runner.dispose());
    await runner.stop();
    const state = { cloudflareUrl: '', manualLanUrl: 'https://mine.example.com' };
    const { api, updates } = mountGated(runner, state, {
      signals: () => ({ needsBypass }), route: () => false,
    });
    await api.reconcile(initial);
    assert.equal(downloads, 0);
    assert.equal(spawns, 0);
    assert.equal(api.status().enabled, false);
    assert.equal(state.manualLanUrl, 'https://mine.example.com');
    assert.deepEqual(updates, []);

    await api.start();
    assert.equal(api.status().enabled, true);
    assert.equal(downloads, 1);
    assert.equal(spawns, 1);
    await api.stop();
    await api.reconcile();
    assert.equal(api.status().enabled, false);
    assert.equal(downloads, 1, '停用后的后续判定不能重新启用');
  });
}

test('备份手填地址期间禁用，自动兜底不能清除新禁用标记', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudflared-wiring-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let downloads = 0;
  const runner = createCloudflaredRunner({
    root, portOf: () => 49906,
    ensureBin: async () => { downloads += 1; return { path: '/fake/cloudflared' }; },
    spawnImpl: () => ({ pid: 4242, kill() {} }),
  });
  t.after(() => runner.dispose());
  const state = { cloudflareUrl: '', manualLanUrl: 'https://mine.example.com' };
  const { api } = mountGated(runner, state, {
    signals: () => ({ needsBypass: true }), route: () => false,
    beforeUpdate: () => fs.writeFileSync(runner._paths.disabled, '1'),
  });
  await api.reconcile();
  assert.equal(downloads, 0);
  assert.equal(api.status().enabled, false);
  assert.equal(api.status().pid, null);
});

test('线路恢复后的自动停止保留启用状态，下次断线仍能兜底', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudflared-wiring-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let spawns = 0;
  const runner = createCloudflaredRunner({
    root, portOf: () => 49906,
    ensureBin: async () => ({ path: '/fake/cloudflared' }),
    spawnImpl: () => { spawns += 1; return { pid: 4242, kill() {} }; },
  });
  t.after(() => runner.dispose());
  let route = false;
  const state = { cloudflareUrl: '', manualLanUrl: 'https://mine.example.com' };
  const { api } = mountGated(runner, state, {
    signals: () => ({ needsBypass: true }), route: () => route,
  });
  await api.reconcile();
  assert.equal(spawns, 1);
  route = true;
  await api.reconcile();
  assert.equal(api.status().pid, null);
  assert.equal(api.status().enabled, true);
  assert.equal(state.manualLanUrl, 'https://mine.example.com');
  route = false;
  await api.reconcile();
  assert.equal(spawns, 2);
});

test('兜底：回环被遮蔽且无可用线路才起，先备份再收起手填地址', async () => {
  const state = { cloudflareUrl: '', manualLanUrl: 'https://mine.example.com', manualTcpUrl: '', manualIpv6Url: '', manualIpv4Url: '' };
  const runner = fakeRunner();
  const { api, updates } = mountGated(runner, state, { signals: () => ({ needsBypass: true }), route: () => false });
  await api.reconcile(true);
  // 备份那次把原值存进备份字段，紧接着一次把四个手填格清空。
  assert.deepEqual(updates[0], { cloudflareFallbackBackup: { manualLanUrl: 'https://mine.example.com', manualIpv6Url: '', manualIpv4Url: '', manualTcpUrl: '' } });
  assert.equal(state.manualLanUrl, '', '被遮蔽的入口要收起，别让手机继续拨过去');
});

test('兜底：自己拿到地址后不被当成「已有线路」而自停', async () => {
  const state = { cloudflareUrl: '', manualLanUrl: '', manualTcpUrl: '', manualIpv6Url: '', manualIpv4Url: '' };
  const runner = fakeRunner({ running: true });
  const stops = [];
  const realStop = runner.stop;
  runner.stop = async () => { stops.push(1); return realStop(); };
  const { api } = mountGated(runner, state, { signals: () => ({ needsBypass: true }), route: () => false });
  await api.reconcile(true);
  // 隧道真连上、地址写回状态：判「要不要再起一条」用的是「别的线路」，自己那条不算。
  state.cloudflareUrl = LIVE;
  await api.reconcile();
  assert.equal(stops.length, 0, '刚拿到地址就停掉自己会来回抖');
});

test('兜底：已有可用线路时不起第二条', async () => {
  const state = { cloudflareUrl: '', manualLanUrl: '', manualTcpUrl: '', manualIpv6Url: '', manualIpv4Url: '' };
  const runner = fakeRunner();
  const starts = [];
  runner.start = async () => { starts.push(1); return runner.status(); };
  const { api } = mountGated(runner, state, { signals: () => ({ needsBypass: true }), route: () => true });
  await api.reconcile(true);
  assert.equal(starts.length, 0, '已经有线路就不要重复起兜底');
});

test('兜底：线路恢复后停掉并原样还原手填地址', async () => {
  const state = {
    cloudflareUrl: '', manualLanUrl: '', manualTcpUrl: '', manualIpv6Url: '', manualIpv4Url: '',
    cloudflareFallbackBackup: { manualLanUrl: 'https://mine.example.com', manualIpv6Url: '', manualIpv4Url: '', manualTcpUrl: '' },
  };
  const runner = fakeRunner({ running: true, url: LIVE });
  let bypass = true;
  let hasRoute = false;
  const { api } = mountGated(runner, state, { signals: () => ({ needsBypass: bypass }), route: () => hasRoute });
  await api.reconcile(true);
  // 线路接上：不再需要绕开，兜底要停并把备份还原。
  bypass = false;
  hasRoute = true;
  await api.reconcile();
  assert.equal(state.manualLanUrl, 'https://mine.example.com', '还原用户原本手填的直连地址');
  assert.deepEqual(state.cloudflareFallbackBackup, { manualLanUrl: '', manualIpv6Url: '', manualIpv4Url: '', manualTcpUrl: '' });
});

test('兜底：零讯旧地址曾算作可用线路，被清掉后重新判定就起兜底顶上', async () => {
  const state = { cloudflareUrl: '', manualLanUrl: '', manualTcpUrl: '', manualIpv6Url: '', manualIpv4Url: '' };
  const runner = fakeRunner();
  const starts = [];
  runner.start = async () => { starts.push(1); return runner.status(); };
  // 旧零讯域名还在时 hasOtherRoute 为真，兜底不该起；地址清掉后重新判一次就要起。
  let hasRoute = true;
  const { api } = mountGated(runner, state, { signals: () => ({ needsBypass: true }), route: () => hasRoute });
  await api.reconcile(true);
  assert.equal(starts.length, 0, '死域名还挂在状态里时确实起不来（这正是要修的旧行为）');
  hasRoute = false;
  await api.reconcile();
  assert.equal(starts.length, 1, '失效地址清掉、不再算可用线路后兜底要顶上');
});

test('连上边缘后才把地址写回状态，撤回时清空', async () => {
  const state = { cloudflareUrl: '' };
  const runner = fakeRunner();
  const { updates } = mountWith(runner, state);
  await runner.emitAddress(LIVE);
  assert.deepEqual(updates, [{ cloudflareUrl: LIVE }]);
  await runner.emitGone();
  assert.equal(state.cloudflareUrl, '', '撤回要落到状态里，总控才会把这条 cf 线路摘掉');
  assert.deepEqual(updates.at(-1), { cloudflareUrl: '' });
});

test('停用开关会清掉地址，面板回包也不留旧地址', async () => {
  const state = { cloudflareUrl: LIVE };
  const runner = fakeRunner({ running: true, url: LIVE });
  const { api } = mountWith(runner, state);
  const st = await api.stop();
  assert.equal(st.running, false);
  assert.equal(state.cloudflareUrl, '', '关掉隧道就不能再让别人拿着这条地址拨');
});

test('重启 / 热重载：mount 时先撤掉上一次运行留下的那条地址', async () => {
  const state = { cloudflareUrl: 'https://old-one.trycloudflare.com' };
  const runner = fakeRunner();
  const { updates } = mountWith(runner, state);
  await settle();
  assert.deepEqual(updates, [{ cloudflareUrl: '' }], '上一条隧道已经不在，旧地址先撤掉，等这轮真连上再写');
});

test('宿主自带的 runner 已经连着就不误清当前地址', async () => {
  const state = { cloudflareUrl: LIVE };
  const runner = fakeRunner({ running: true, url: LIVE });
  const { updates } = mountWith(runner, state);
  await settle();
  assert.deepEqual(updates, [], '这条地址此刻真的能用，不能因为一次重载就撤掉');
});

test('回环遮蔽判定落地后，已跑起来的兜底隧道重指到专属入口', async () => {
  const state = { cloudflareUrl: '', manualLanUrl: '', manualTcpUrl: '', manualIpv6Url: '', manualIpv4Url: '' };
  // 隧道在回环判定出来之前就按 lanPort 起了（判定前 needsBypass 为假，走 initial 分支启动）。
  const runner = fakeRunner({ running: true, url: LIVE });
  const synced = [];
  runner.syncLocalPort = async () => { synced.push(1); return runner.status(); };
  let bypass = false;
  let hasRoute = false;
  const { api } = mountGated(runner, state, { signals: () => ({ needsBypass: bypass }), route: () => hasRoute });
  // 判定前：隧道已在跑，此时没有信号要绕开，reconcile 不该去动它的落点。
  await api.reconcile(true);
  assert.equal(synced.length, 0, '判定还没落地时不该重指');
  // 回环探针判定被遮蔽、专属入口就绪：needsBypass 变真，重新判定必须纠偏落点。
  bypass = true;
  await api.reconcile();
  assert.equal(synced.length, 1, '判定落地后已跑的隧道要重指，否则公网一直指到被占的旧端口');
  // 再次判定（端口没变）不该重复重起：syncLocalPort 幂等由 runner 保证，这里确认 reconcile 每次都去纠偏。
  await api.reconcile();
  assert.equal(synced.length, 2, '每次判定都做一次落点比对，重不重起交给 runner 幂等判断');
});

/** 真实 status() 的形状：助手就绪但没连手机（tailcat 允许 ready 事件带空 address）。 */
const TAILCAT_IDLE = {
  available: true, enabled: true, running: true, ready: true,
  address: '', paired: 0, error: '', targetPort: 48941,
};
const P2P_IDLE = {
  available: true, enabled: true, ready: true, started: true,
  url: '', path: 'unknown', active: false, detail: '', candidates: [], peers: [], error: '',
};

test('别的线路判据：助手就绪但没拿到落点不算线路，真有地址才算', () => {
  assert.equal(tailcatRouteReady(TAILCAT_IDLE), false, 'ready 但 address 空：助手在跑，手机拨不进来');
  assert.equal(tailcatRouteReady({ ...TAILCAT_IDLE, paired: 2 }), false, '登记过手机也不是此刻连着的线路');
  assert.equal(tailcatRouteReady({ ...TAILCAT_IDLE, address: 'tc-abcdefg' }), true, '真有落点仍算别的线路');
  assert.equal(tailcatRouteReady({ ...TAILCAT_IDLE, ready: false, address: 'tc-abcdefg' }), false, '助手没就绪，旧地址不算');
  assert.equal(tailcatRouteReady(null), false);

  assert.equal(p2pRouteReady(P2P_IDLE), false, 'ready 但 url 空：隧道还没和手机会合');
  assert.equal(p2pRouteReady({ ...P2P_IDLE, active: true }), true, '真在转发仍算别的线路');
  assert.equal(p2pRouteReady({ ...P2P_IDLE, url: 'http://10.99.0.1:48950' }), true, '拿到隧道地址仍算别的线路');
  assert.equal(p2pRouteReady({ ...P2P_IDLE, url: 'http://10.99.0.1:48950', ready: false }), false);
  // 反馈 2277:6579：path=failed（nat-blocked）时 url 可能是 TUN 本地地址，看着非空但手机拨不进来，
  // 和「没拿到落点」一样是退化态，不能挡住兜底自动起步。active 为真也不信 failed。
  assert.equal(p2pRouteReady({ ...P2P_IDLE, path: 'failed', url: 'http://10.99.0.1:48950' }), false, '打洞失败的 TUN 地址不算别的线路');
  assert.equal(p2pRouteReady({ ...P2P_IDLE, path: 'failed', active: true }), false, 'path=failed 即便在转发也不算线路');
  assert.equal(p2pRouteReady({ ...P2P_IDLE, path: 'punching', url: 'http://10.99.0.1:48950' }), true, '打洞进行中仍算进行态，不按终态失败排除');
  assert.equal(p2pRouteReady(null), false);
});

test('换代重判：tailcat 退化态要补起兜底，真有地址时不起第二条', async () => {
  const reconcileAfterSwap = (tailcatStatus) => {
    const state = { cloudflareUrl: '', manualLanUrl: '', manualTcpUrl: '', manualIpv6Url: '', manualIpv4Url: '' };
    const runner = fakeRunner();
    const starts = [];
    runner.start = async () => { starts.push(1); return runner.status(); };
    // 装配层把 hasOtherRoute 交给兜底；这里按真实 tailcat.status() 形状喂同一份判据。
    const { api } = mountGated(runner, state, {
      signals: () => ({ needsBypass: false }),
      route: () => tailcatRouteReady(tailcatStatus),
    });
    return { api, starts };
  };

  const idle = reconcileAfterSwap(TAILCAT_IDLE);
  await idle.api.reconcile(true);
  assert.equal(idle.starts.length, 1, '旧代 runner 被清理后，助手就绪但没手机的退化态必须补起兜底');

  const live = reconcileAfterSwap({ ...TAILCAT_IDLE, address: 'tc-abcdefg', paired: 1 });
  await live.api.reconcile(true);
  assert.equal(live.starts.length, 0, 'tailcat 真有地址仍是别的线路，不重复起兜底');
});

test('快隧道 runner 拿到继承地址的撤址判据（换代没连上也能撤掉旧地址）', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'cloudflared', 'wiring.cjs'), 'utf8');
  assert.match(source, /hasStaleAddress:\s*\(\)\s*=>\s*typeof state\.cloudflareUrl/);
});

test('装配层接的是收窄后的判据，不再按 ready 裸判', () => {
  const impl = fs.readFileSync(path.join(__dirname, '..', 'lib', 'impl.js'), 'utf8');
  assert.match(impl, /tailcatRouteReady\(tailcat\?\.status\?\.\(\)\)/);
  assert.match(impl, /p2pRouteReady\(p2p\?\.status\?\.\(\)\)/);
  assert.doesNotMatch(impl, /tailcat\?\.status\?\.\(\)\?\.ready === true/);
});
