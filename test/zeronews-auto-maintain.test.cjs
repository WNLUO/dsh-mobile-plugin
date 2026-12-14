// 2026-12-14：zeroNewsAutoMaintain 守卫：缺省照旧自动维护；显式 false 时不 set-local、沿用已有隧道
// 端口、失配不触发兜底、入口判据翻转不重连、不预下载 / 换代客户端。
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { mountZeroNews } = require('../lib/zeronews/wiring.cjs');
const { createZeroNewsRunner } = require('../lib/zeronews/runner.cjs');
const { configOf, RemoteControlSettingsSchema } = require('../lib/relay/config-store.js');
const { defaultState } = require('../lib/relay/core.js');

function mismatchRunner(autoRepoint) {
  const calls = [];
  let spawned = false;
  const fetchImpl = async (url) => {
    const key = url.replace(/^https?:\/\/[^/]+/, '');
    if (key === '/healthz') return { ok: true, json: async () => ({ ok: true }) };
    if (key !== '/api/v1/endpoints') return { ok: false };
    return { ok: true, json: async () => ({ data: [{ type: 'HTTPS', domain: 'old.example.com', status: 'active', local_port: 18787, tunnel_id: 'tid-1' }] }) };
  };
  const runImpl = async (_bin, args) => {
    calls.push(args.join(' '));
    if (args[0] === 'status') return { code: 0, stdout: JSON.stringify({ login: true, connected: spawned }), stderr: '' };
    if (args[0] === 'tunnel') return { code: 0, stdout: '{"ok":true}', stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: '/x' }), portOf: () => 28787,
    fetchImpl, runImpl, spawnImpl: () => { spawned = true; return { on() {}, unref() {} }; }, sleepImpl: () => Promise.resolve(),
    ...(autoRepoint ? { autoRepoint } : {}),
  });
  return { runner, calls };
}

function mount(state, extra = {}) {
  let runnerOpts = null;
  const runner = {
    start: async () => ({ phase: 'off' }),
    stop: () => ({ phase: 'off' }),
    status: () => ({ phase: 'connected', url: 'https://x.example', tunnelLocalPort: 41081 }),
    binaryPath: () => '/x/zeronews',
    ...(extra.runner || {}),
  };
  let cleanup = null;
  const facade = mountZeroNews({
    mount: (_name, run) => run(),
    settings: { update: async () => {} },
    getState: () => state,
    warn: () => {},
    ctx: { effect: (fn) => { cleanup = fn(); return () => {}; } },
    name: 'test',
    portOf: () => 49697,
    retryBaseMs: 5,
    runnerFactory: (opts) => { runnerOpts = opts; return runner; },
    ensure: async () => ({ ok: true, path: '/x' }),
    ...extra.options,
  });
  return { facade, runnerOpts, cleanup: () => cleanup && cleanup() };
}

test('zeroNewsAutoMaintain：缺省开、显式 false 关，坏值被 schema 拒', () => {
  assert.equal(defaultState().zeroNewsAutoMaintain, true);
  assert.equal(configOf({}).zeroNewsAutoMaintain, true, '老配置按开');
  assert.equal(configOf({ zeroNewsAutoMaintain: 'no' }).zeroNewsAutoMaintain, true, '坏值按开');
  assert.equal(configOf({ zeroNewsAutoMaintain: false }).zeroNewsAutoMaintain, false);
  assert.equal(RemoteControlSettingsSchema({ name: '' }).zeroNewsAutoMaintain, true);
  assert.throws(() => RemoteControlSettingsSchema({ name: '', zeroNewsAutoMaintain: 'no' }));
});

test('runner：缺省照旧 set-local；autoRepoint 为假时不动云端隧道，按失配报给用户', async () => {
  const auto = mismatchRunner();
  assert.equal((await auto.runner.start()).phase, 'connected');
  assert.ok(auto.calls.some((c) => c.startsWith('tunnel tid-1 set-local')), '缺省行为不变');

  const manual = mismatchRunner(() => false);
  const s = await manual.runner.start();
  assert.equal(s.phase, 'error');
  assert.equal(s.errorReason, 'port-mismatch');
  assert.equal(s.retryable, false);
  assert.match(s.error, /已关闭自动改落点.*28787.*18787/);
  assert.ok(!manual.calls.some((c) => c.includes('set-local')), '一次 set-local 都不跑');
  assert.ok(!manual.calls.some((c) => c.startsWith('add ')), '也不新建隧道');
});

test('落点端口：关掉自动维护时已有隧道沿用自己的端口，没有隧道才用首选值', () => {
  const on = mount({ zeroNewsEnabled: false });
  assert.equal(on.runnerOpts.portOf(), 49697, '缺省按判据给的新落点');
  assert.equal(on.runnerOpts.autoRepoint(), true);
  on.cleanup();
  const off = mount({ zeroNewsEnabled: false, zeroNewsAutoMaintain: false });
  assert.equal(off.runnerOpts.portOf(), 41081, '沿用在用隧道的落点');
  assert.equal(off.runnerOpts.autoRepoint(), false);
  off.cleanup();
  const fresh = mount({ zeroNewsEnabled: false, zeroNewsAutoMaintain: false },
    { runner: { status: () => ({ phase: 'off', tunnelLocalPort: 0 }) } });
  assert.equal(fresh.runnerOpts.portOf(), 49697, '还没有隧道时照旧用首选值');
  fresh.cleanup();
});

test('关掉自动维护：失配不触发兜底重判，入口判据翻转不重连', async () => {
  let stale = 0;
  let starts = 0;
  const failed = { phase: 'error', errorReason: 'port-mismatch', retryable: false };
  const state = { zeroNewsEnabled: true, zeroNewsUrl: 'https://stale.example.com', zeroNewsAutoMaintain: false };
  const env = mount(state, {
    runner: { start: async () => { starts++; return failed; }, status: () => failed },
    options: { onRouteStale: () => { stale += 1; } },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const before = starts;
  await env.facade.reconcile();
  assert.equal(starts, before, '入口判据翻转时不重连');
  await env.facade.start();
  assert.equal(stale, 0, '失配只清地址，不叫兜底');
  env.cleanup();
});

test('关掉自动维护：面板读快照时不查新版、不预下载、不换代客户端', async () => {
  for (const [autoMaintain, expectCheck] of [[undefined, true], [false, false]]) {
    const updaterCalls = [];
    const state = { zeroNewsEnabled: false, ...(autoMaintain === false ? { zeroNewsAutoMaintain: false } : {}) };
    const env = mount(state, {
      options: {
        accountFactory: () => ({ read: async () => ({ ok: true, client: {} }) }),
        updaterFactory: () => ({
          desiredVersion: '9.9.9',
          stagedVersion: async () => { updaterCalls.push('stagedVersion'); return null; },
          versionOf: async () => { updaterCalls.push('versionOf'); return '1.0.0'; },
          stage: async () => { updaterCalls.push('stage'); return { ok: true }; },
        }),
      },
    });
    await env.facade.account();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(updaterCalls.length > 0, expectCheck, `zeroNewsAutoMaintain=${autoMaintain}`);
    env.cleanup();
  }
});
