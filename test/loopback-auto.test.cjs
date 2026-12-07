// 2026-12-07：browser-disabled（宿主禁止浏览器访问）也算有效判据，不再被每轮清掉。
// 回环自动体检调度：只验调度与判据交接，假定时器 + 假时钟，外加变异证明。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const FILE = require.resolve('../lib/relay/loopback-auto.cjs');
const SOURCE = fs.readFileSync(FILE, 'utf8');

function load(text = SOURCE) {
  const mod = { exports: {} };
  vm.runInNewContext(text, {
    module: mod,
    exports: mod.exports,
    // 假定时器全部注入；真碰到宿主计时器就当场报错。
    setTimeout: () => { throw new Error('不应使用真实 setTimeout'); },
    clearTimeout: () => { throw new Error('不应使用真实 clearTimeout'); },
  }, { filename: FILE });
  assert.equal(typeof mod.exports.createAutoLoopbackProbe, 'function');
  return mod.exports.createAutoLoopbackProbe;
}

const create = load();

function fakeClock() {
  let now = 0;
  let seq = 0;
  const live = new Set();
  const ordered = () => [...live].sort((a, b) => a.at - b.at || a.id - b.id);
  return {
    now: () => now,
    setTimer(fn, ms) {
      const handle = { id: ++seq, fn, ms, at: now + ms };
      live.add(handle);
      return handle;
    },
    clearTimer(handle) { live.delete(handle); },
    list: () => ordered(),
    pending: () => live.size,
    fireNext() {
      const next = ordered()[0];
      assert.ok(next, '没有待触发的定时器');
      now = Math.max(now, next.at);
      live.delete(next);
      next.fn();
      return next;
    },
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const next = ordered().find((handle) => handle.at <= end);
        if (!next) break;
        now = next.at;
        live.delete(next);
        next.fn();
      }
      now = end;
    },
  };
}

function settle() {
  return new Promise((resolve) => setImmediate(resolve));
}

function boot(overrides = {}) {
  const { create: factory = create, ...depsOverrides } = overrides;
  const clock = fakeClock();
  const probeCalls = [];
  const applied = [];
  const warnings = [];
  const queued = [];

  const deps = {
    probe(port) {
      probeCalls.push(port);
      const next = queued.length ? queued.shift() : { state: 'ok' };
      if (next instanceof Error) return Promise.reject(next);
      if (typeof next === 'function') return next();
      return Promise.resolve(next);
    },
    apply(value) { applied.push(value); },
    status() { return { lan: { state: 'listening', port: 18787 } }; },
    warn(message) { warnings.push(message); },
    intervalMs: 30000,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  };
  const api = factory({ ...deps, ...depsOverrides });
  return { api, clock, probeCalls, applied, warnings, queued };
}

test('start 立刻拨一次回环并安排 30 秒复查；重复 start 幂等', async () => {
  const f = boot();
  f.api.start();
  assert.deepEqual(f.probeCalls, [18787], 'start 必须同步拨一次 health');
  assert.equal(f.clock.pending(), 1);
  assert.equal(f.clock.list()[0].ms, 30000);
  f.api.start();
  f.api.start();
  assert.deepEqual(f.probeCalls, [18787], '重复 start 不能重复探测');
  assert.equal(f.clock.pending(), 1, '重复 start 不能重复排定时器');
  await settle();
  assert.equal(f.applied.length, 1);
  assert.equal(f.applied[0].state, 'ok');
});

test('周期回调继续探测并续排；stop 清句柄后老回调也不再探测或续排', async () => {
  const f = boot();
  f.api.start();
  await settle();
  const first = f.clock.list()[0];
  f.clock.fireNext();
  assert.deepEqual(f.probeCalls, [18787, 18787]);
  assert.equal(f.clock.pending(), 1, '每次回调后要续排下一次');
  assert.notEqual(f.clock.list()[0], first);
  await settle();

  f.api.stop();
  assert.equal(f.clock.pending(), 0);
  first.fn(); // 已清掉的回调被强触发，也不能做事
  await settle();
  assert.deepEqual(f.probeCalls, [18787, 18787]);
  assert.equal(f.clock.pending(), 0, 'stop 后回调不能再排下一次');
  f.api.stop(); // 幂等
  assert.equal(f.clock.pending(), 0);
});

test('status 非 listening 或端口非法时不探测也不落判据', async () => {
  const cases = [
    { state: 'idle', port: 18787 },
    { state: 'listening', port: 80 },
    { state: 'listening', port: 65536 },
    { state: 'listening', port: 18787.5 },
    { state: 'listening' },
    {},
  ];
  for (const lan of cases) {
    const f = boot({ status: () => ({ lan }) });
    f.api.start();
    await settle();
    assert.deepEqual(f.probeCalls, [], `${JSON.stringify(lan)} 不该触发探测`);
    assert.deepEqual(f.applied, []);
  }
  const empty = boot({ status: () => ({}) });
  empty.api.start();
  await settle();
  assert.deepEqual(empty.probeCalls, []);
  assert.deepEqual(empty.applied, []);
});

test('ok / blocked / browser-disabled 原样交给 apply；unknown / 空值 / 异常一律 apply(null)', async () => {
  for (const verdict of [{ state: 'ok', reason: 'healthy' }, { state: 'blocked', reason: 'shadowed' }, { state: 'browser-disabled', reason: 'host denies' }]) {
    const f = boot();
    f.queued.push(verdict);
    f.api.start();
    await settle();
    assert.equal(f.applied.length, 1);
    assert.equal(f.applied[0], verdict, '原 verdict 要原样透传');
    assert.deepEqual(f.warnings, []);
  }
  for (const bad of [{ state: 'unknown' }, null, undefined, { state: 'other' }, 42]) {
    const f = boot();
    f.queued.push(bad);
    f.api.start();
    await settle();
    assert.deepEqual(f.applied, [null], '探测失败不能留下证据');
    assert.deepEqual(f.warnings, []);
  }
  const thrown = boot();
  thrown.queued.push(new Error('health timeout'));
  thrown.api.start();
  await settle();
  assert.deepEqual(thrown.applied, [null]);
  assert.equal(thrown.warnings.length, 1);
  assert.match(thrown.warnings[0], /health timeout/);
});

test('inFlight 期间重复 tick 不并发探测，结束后下一拍照常', async () => {
  const f = boot();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  f.queued.push(() => gate);
  f.api.start();
  assert.deepEqual(f.probeCalls, [18787]);
  await settle();
  assert.equal(f.applied.length, 0, '第一次探测尚未回来');

  f.clock.fireNext(); // 周期复查撞上 inFlight
  f.api.onLan({ state: 'listening', port: 20000 }); // onLan 也撞上 inFlight
  await settle();
  assert.deepEqual(f.probeCalls, [18787], 'inFlight 必须跳过，不能并发');

  release({ state: 'blocked' });
  await settle();
  assert.equal(f.applied.length, 1);
  assert.equal(f.applied[0].state, 'blocked');

  f.clock.fireNext();
  await settle();
  assert.deepEqual(f.probeCalls, [18787, 18787], '上次结束后下一拍照常探测');
});

test('onLan 首次生效、键不变不做事、stop 后无效', async () => {
  const f = boot();
  f.api.onLan({ state: 'listening', port: 18787 }); // 未 start
  assert.deepEqual(f.probeCalls, []);
  f.api.start();
  await settle();
  assert.deepEqual(f.probeCalls, [18787]);

  f.api.onLan({ state: 'listening', port: 18787 }); // 初始键为 null，首次放行
  await settle();
  assert.deepEqual(f.probeCalls, [18787, 18787]);

  f.api.onLan({ state: 'listening', port: 18787 });
  await settle();
  assert.equal(f.probeCalls.length, 2, '键没变不能重复探测');

  f.api.onLan({ state: 'listening', port: 20000 }); // 键变了
  await settle();
  assert.equal(f.probeCalls.length, 3);

  f.api.stop();
  f.api.onLan({ state: 'listening', port: 21000 });
  await settle();
  assert.equal(f.probeCalls.length, 3, 'stop 后 onLan 无效');
});

test('周期复查捕捉后期才被占的端口，只更新注入的判据', async () => {
  const f = boot();
  f.queued.push({ state: 'ok' }, { state: 'blocked', reason: 'shadowed' });
  f.api.start();
  await settle();
  assert.equal(f.applied[0].state, 'ok');
  f.clock.advance(30000);
  await settle();
  assert.equal(f.applied[1].state, 'blocked', '后期被占要由低频复查抓到');
  assert.deepEqual(f.probeCalls, [18787, 18787]);
  assert.equal(f.clock.pending(), 1);
});

// 同一组行为断言：正常版必须绿，变异版必须红。
function exerciseGate(factory) {
  const f = boot({
    create: factory,
    status: () => ({ lan: { state: 'idle', port: 18787 } }),
  });
  f.api.start();
  assert.deepEqual(f.probeCalls, [], '非 listening 不该拨回环');
  assert.deepEqual(f.applied, []);
}

async function exerciseUnknown(factory) {
  const f = boot({ create: factory });
  f.queued.push({ state: 'unknown' });
  f.api.start();
  await settle();
  assert.deepEqual(f.applied, [null], 'unknown 不能被当成证据');
}

test('变异基准：真实源码同时通过 listening 门禁与 unknown 清证据', async () => {
  exerciseGate(create);
  await exerciseUnknown(create);
});

test('变异证明①：去掉 listening 门禁，同一非监听断言转红', () => {
  const before = "if (lan.state !== 'listening') return;";
  assert.ok(SOURCE.includes(before), '变异点必须命中源码的 listening 门禁');
  const mutant = load(SOURCE.replace(before, 'if (false) return;'));
  assert.throws(() => exerciseGate(mutant), { name: 'AssertionError' });
});

test('变异证明②：unknown 改成交给 apply，同一失败断言转红', async () => {
  const before = 'apply(verdict && (verdict.state === \'ok\' || verdict.state === \'blocked\' || verdict.state === \'browser-disabled\') ? verdict : null);';
  assert.ok(SOURCE.includes(before), '变异点必须命中源码的 verdict 落点');
  const mutant = load(SOURCE.replace(before, 'apply(verdict);'));
  await assert.rejects(exerciseUnknown(mutant), { name: 'AssertionError' });
});
