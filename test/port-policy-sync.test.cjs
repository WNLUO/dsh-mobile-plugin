// 2026-11-29：只有显式固定端口才锁；穿透与手填地址不再锁。
// 固定入口、原端口短暂重试与自动换号接线的行为及变异验证。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { lanPortLockReason } = require('../lib/relay/lan-port-policy.cjs');
const { bindLanEndpoint } = require('../lib/relay/lan-discovery.cjs');
const occupied = () => Object.assign(new Error('occupied'), { code: 'EADDRINUSE' });
function fixture(lockReason = '') {
  const attempts = []; const waited = []; const published = [];
  let failures = Infinity;
  return { attempts, waited, published, fail: count => { failures = count; }, args: {
    requestedPort: 18787, lockReason,
    wait: async delay => { waited.push(delay); },
    discovery: { publish: async port => { published.push(port); return true; }, stop: async () => {} },
    createProxy(port) { attempts.push(port); return {
      start: async () => { if (port && failures-- > 0) throw occupied(); },
      stop: async () => {}, port: () => port || 23456,
    }; },
  } };
}

test('只有显式勾了固定端口才锁；穿透、手填地址与普通中转都不锁', () => {
  assert.equal(lanPortLockReason({ lanPortFixed: true }), 'fixed');
  for (const key of ['manualLanUrl', 'manualIpv6Url', 'manualTcpUrl']) {
    assert.equal(lanPortLockReason({ [key]: 'fixed.example:18787' }), '');
  }
  assert.equal(lanPortLockReason({ relayUrl: 'https://relay.example' }), '');
});

test('固定开关与手机端口配置共用严格校验且默认不锁定', () => {
  const { configPatch, configView } = require('../lib/mobile/relay-control.js');
  const { configOf } = require('../lib/relay/config-store.js');
  assert.equal(configOf({}).lanPortFixed, false);
  assert.equal(configView({}).lanPortFixed, false);
  assert.deepEqual(configPatch({ lanPortFixed: true }).patch, { lanPortFixed: true });
  assert.equal(configPatch({ lanPortFixed: 'true' }).ok, false);
});

test('临时占用先重试同端口；仍占用就随机换号', async () => {
  const transient = fixture(); transient.fail(1);
  assert.equal((await bindLanEndpoint(transient.args)).port, 18787);
  assert.deepEqual(transient.attempts, [18787, 18787]);
  assert.deepEqual(transient.waited, [250]);
  const permanent = fixture();
  assert.equal((await bindLanEndpoint(permanent.args)).port, 23456);
  assert.deepEqual(permanent.attempts, [18787, 18787, 18787, 0]);
  assert.deepEqual(permanent.waited, [250, 750]);
  assert.deepEqual(permanent.published, [23456]);
});

async function assertFixed(bind) {
  const f = fixture('fixed');
  await assert.rejects(bind(f.args), /已开启固定端口/);
  assert.deepEqual(f.attempts, [18787, 18787, 18787]);
  assert.deepEqual(f.published, []);
}
test('显式固定端口时占用也不自动漂移', async () => { await assertFixed(bindLanEndpoint); });

test('变异：去掉固定入口保护会被同一断言拒绝', async () => {
  const file = path.join(__dirname, '../lib/relay/lan-discovery.cjs');
  const source = fs.readFileSync(file, 'utf8').replace('if (lockReason) throw', 'if (false && lockReason) throw');
  const loaded = { exports: {} };
  new Function('require', 'module', 'exports', source)(createRequire(file), loaded, loaded.exports);
  await assert.rejects(assertFixed(loaded.exports.bindLanEndpoint), { code: 'ERR_ASSERTION' });
});

// 三处默认端口口径共用这一个断言：正常测试传真模块，变异测试传改过源码的副本，
// 于是「任何一处改回老端口守卫就红」是同一条判据在验，不是各写一份。
function assertFreshDefault(core, store, control) {
  assert.equal(core.defaultState().lanPort, 51887)
  assert.equal(store.configOf({}).lanPort, 51887)
  assert.equal(control.configView({}).lanPort, 51887)
}
function loadMutated(rel, needle) {
  const file = path.join(__dirname, rel);
  const source = fs.readFileSync(file, 'utf8');
  assert.ok(source.includes(needle), `${rel} 里找不到待变异的写法：${needle}`);
  const loaded = { exports: {} };
  new Function('require', 'module', 'exports', source.replace(needle, needle.replace('18787', '51887')))(createRequire(file), loaded, loaded.exports);
  return loaded.exports;
}
test('新装默认端口在三处口径一致，且不是老默认 18787', () => {
  assertFreshDefault(require('../lib/relay/core.js'), require('../lib/relay/config-store.js'), require('../lib/mobile/relay-control.js'));
});

test('回环判据是运行时字段：有默认值，但不进手机配置投影与补丁口', () => {
  const core = require('../lib/relay/core.js');
  const { configOf } = require('../lib/relay/config-store.js');
  const { configView, configPatch } = require('../lib/mobile/relay-control.js');
  assert.deepEqual(core.defaultState().loopbackVerdict, { state: '', reason: '', at: 0 });
  assert.equal(Object.hasOwn(configOf(core.defaultState()), 'loopbackVerdict'), false);
  assert.equal(Object.hasOwn(configView(core.defaultState()), 'loopbackVerdict'), false);
  const forced = configPatch({ loopbackVerdict: { state: 'blocked' } }).patch;
  assert.ok(!forced || !Object.hasOwn(forced, 'loopbackVerdict'), '手机配置口不接受这一格');
});

test('变异：任一处默认值改回 18787，同一条断言必须转红', () => {
  const realCore = require('../lib/relay/core.js');
  const realStore = require('../lib/relay/config-store.js');
  const realControl = require('../lib/mobile/relay-control.js');
  assert.throws(() => assertFreshDefault(loadMutated('../lib/relay/core.js', 'lanPort: 18787'), realStore, realControl), { code: 'ERR_ASSERTION' });
  assert.throws(() => assertFreshDefault(realCore, loadMutated('../lib/relay/config-store.js', 'default(18787)'), realControl), { code: 'ERR_ASSERTION' });
  assert.throws(() => assertFreshDefault(realCore, realStore, loadMutated('../lib/mobile/relay-control.js', 'state.lanPort : 18787')), { code: 'ERR_ASSERTION' });
  // 三处真模块仍守着新默认，证明变异只发生在内存副本里。
  assertFreshDefault(realCore, realStore, realControl);
});

test('固定开关进配置但不重建健康监听，实际监听状态驱动总控与穿透', () => {
  const impl = fs.readFileSync(path.join(__dirname, '../lib/impl.js'), 'utf8');
  const worker = fs.readFileSync(path.join(__dirname, '../lib/sidecar-facade-worker.cjs'), 'utf8');
  // 监听状态变化时才同步：总控报地址、frp 与 cloudflare 各自同步端口。旧断言钉的是单行
  // 写法，Cloudflare 接入后 syncNetwork 变为多行且多了 cloudflare 一路，这里按现状重钉。
  // 2026-11-25：专属入口实绑端口也要在这一拍落盘（notify:false 只写盘），所以 onLanState
  // 不再是单行；判据仍是「监听状态驱动同步」，新增的那一格由下面的变异证明钉住。
  const ingressWrite = /onLanState = lan => \{[\s\S]*?lanPorts\.apply\(lan\)[\s\S]*?tunnelIngressPort: ingress[\s\S]*?syncNetwork\(\)\s*\}/;
  assert.match(impl, ingressWrite);
  // 变异：把落盘那一格抹掉，同一条守卫必须转红。
  assert.equal(ingressWrite.test(impl.replace('tunnelIngressPort: ingress', 'tunnelIngressPort: 0')), false);
  assert.match(impl, /syncNetwork = \(\) => \{[\s\S]*?control\.sync\(\)[\s\S]*?frpRunner\.syncLocalPort\?\.\(\)[\s\S]*?cloudflare\.syncLocalPort\?\.\(\)/);
  assert.match(impl, /zeroNews\.reconcile\?\.\(\)/);
  // 端口真换了才叫 ZeroNews 重判；10 秒健康轮询每拍都走 syncNetwork，不能每拍跑一遍 CLI。
  assert.match(impl, /lastNetworkPort = lanPortInUse\(\)/);
  assert.match(impl, /port !== lastNetworkPort/);
  assert.match(impl, /lanPortLockReason: portLock\(\)/);
  assert.match(worker, /lockReason: config\.lanPortLockReason/);
  const signature = worker.slice(worker.indexOf('function lanSignature'), worker.indexOf('function monitorSignature'));
  assert.doesNotMatch(signature, /lanPortLockReason/);
});
