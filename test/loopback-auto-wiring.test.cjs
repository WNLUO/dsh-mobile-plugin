// 2026-11-29：接线守卫：落盘恢复、判据记账、自动体检与线路重报共用一条路，各配变异证明。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const FILE = require.resolve('../lib/relay/loopback-auto-wiring.cjs');
const SOURCE = fs.readFileSync(FILE, 'utf8');
const { createLoopbackAutoWiring } = require(FILE);
const IMPL_FILE = path.join(__dirname, '../lib/impl.js');
const CONTROL_FILE = path.join(__dirname, '../lib/routes/control-plane.js');
const IMPL = fs.readFileSync(IMPL_FILE, 'utf8');
const CONTROL = fs.readFileSync(CONTROL_FILE, 'utf8');

function replaceOnce(source, before, after) {
  if (source.split(before).length !== 2) throw new Error(`mutation anchor must match once: ${before}`);
  return source.replace(before, after);
}

function loadMutated(mutate) {
  const loaded = { exports: {} };
  vm.runInNewContext(mutate(SOURCE), {
    module: loaded, exports: loaded.exports, require: createRequire(FILE),
    Date, Number, Object, JSON,
  }, { filename: FILE });
  return loaded.exports.createLoopbackAutoWiring;
}

function fake() {
  const noted = [];
  const saved = [];
  let snap = { state: '', reason: '', at: 0 };
  const guard = {
    noteLoopback(v) {
      noted.push(v);
      snap = v && (v.state === 'ok' || v.state === 'blocked')
        ? { state: v.state, reason: typeof v.reason === 'string' ? v.reason : '', at: Date.now() }
        : { state: '', reason: '', at: 0 };
      return { ...snap };
    },
    snapshot() { return { ...snap }; },
  };
  const core = { saveState(s) { saved.push(JSON.parse(JSON.stringify(s))); } };
  let applied;
  const deps = {
    state: { loopbackVerdict: { state: '', reason: '', at: 0 } },
    core, guard,
    status: () => ({ lan: { state: 'listening', port: 18787 } }),
    warn: () => {},
    probe: async () => ({ state: 'blocked', reason: '被抢' }),
    apply: v => { applied = v; },
    setTimer: () => ({}), clearTimer: () => {},
  };
  return { deps, noted, saved, appliedOf: () => applied };
}

test('开机按新鲜度恢复判据，陈旧判据清成没证据', () => {
  const fresh = fake();
  fresh.deps.state.loopbackVerdict = { state: 'ok', reason: '', at: Date.now() };
  createLoopbackAutoWiring(fresh.deps);
  assert.equal(fresh.noted.length, 1, '开机恢复要回填一次 guard');
  assert.deepEqual(fresh.noted[0], fresh.deps.state.loopbackVerdict);

  const stale = fake();
  stale.deps.state.loopbackVerdict = { state: 'blocked', reason: '被抢', at: 1 };
  createLoopbackAutoWiring(stale.deps);
  assert.deepEqual(stale.noted, [null], '陈旧判据要清成没证据');

  const missing = fake();
  createLoopbackAutoWiring(missing.deps);
  assert.deepEqual(missing.noted, [null], '没有落盘判据也要清空记忆');
});

test('note 只在结论变化时落盘，补丁只有一格，失败清证据', () => {
  const f = fake();
  const w = createLoopbackAutoWiring(f.deps);
  assert.equal(w.note({ state: 'blocked', reason: '被抢' }).state, 'blocked');
  assert.equal(f.saved.length, 1);
  assert.deepEqual(Object.keys(f.saved[0]), ['loopbackVerdict']);
  assert.equal(f.saved[0].loopbackVerdict.state, 'blocked');

  w.note({ state: 'blocked', reason: '被抢' });
  assert.equal(f.saved.length, 1, '同结论不重复写盘');
  w.note({ state: 'blocked', reason: '别的程序' });
  assert.equal(f.saved.length, 2, '原因变化也要落盘');
  w.note(null);
  assert.equal(f.saved.length, 3);
  assert.equal(f.saved[2].loopbackVerdict.state, '');
});

test('start 立即探测并把结论交给注入的 applier；stop 收尾', async () => {
  const f = fake();
  const w = createLoopbackAutoWiring(f.deps);
  w.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.appliedOf().state, 'blocked', '自动体检判据走控制面同一份 applier');
  w.stop();
});

test('变异：去掉开机恢复，guard 不回填', () => {
  assert.throws(() => {
    const mutant = loadMutated(src => replaceOnce(src,
      'verdictStore.restore(state, guard.noteLoopback, Date.now());', ''));
    const f = fake();
    f.deps.state.loopbackVerdict = { state: 'ok', reason: '', at: Date.now() };
    mutant(f.deps);
    assert.equal(f.noted.length, 1, '恢复接线必须存在');
  }, assert.AssertionError, '抹掉恢复后守卫必须转红');
});

test('变异：note 改成每次都写盘，重复 note 的断言转红', () => {
  assert.throws(() => {
    const mutant = loadMutated(src => replaceOnce(src,
      'if (saved.state !== snap.state || saved.reason !== snap.reason) {', 'if (true) {'));
    const f = fake();
    const w = mutant(f.deps);
    w.note({ state: 'blocked', reason: '被抢' });
    w.note({ state: 'blocked', reason: '被抢' });
    assert.equal(f.saved.length, 1, '同结论不该重复写盘');
  }, assert.AssertionError, '去掉去重后守卫必须转红');
});

test('装配层只接线：恢复/记账/自动体检/重报共用同一处', () => {
  assert.match(IMPL, /createLoopbackAutoWiring\(\{/, '装配层把判据接线交出去');
  assert.match(IMPL, /noteLoopbackVerdict: loopbackAuto\.note/, '所有判据入口共用一份记账');
  assert.match(IMPL, /onVerdictApplierReady: fn => \{ verdictApplier = fn \}/, 'applier 由控制面交出');
  assert.match(IMPL, /loopbackAuto\.onLan\(lan\)/, '局域网状态变化触发即时体检');
  assert.match(IMPL, /loopbackAuto\.start\(\)/, '开机启动自动体检');
  assert.match(IMPL, /loopbackAuto\.stop\(\)/, '卸载时停掉定时器');
  assert.match(IMPL, /onIngressVerdictChanged: \(\) => \{[\s\S]*?syncNetwork\(\)/,
    '判据变了先重报，再让各线路按新落点同步');
  assert.match(IMPL, /cloudflareNamed\.syncLocalPort\?\.\(\)/, '命名隧道判据翻转后原地改落点');
  assert.match(CONTROL, /onVerdictApplierReady\(applyLoopbackVerdict\)/, '控制面把 applier 交出');
});

test('变异：抹掉任一接线，装配守卫必须转红', () => {
  const cases = [
    [IMPL_FILE, IMPL, 'noteLoopbackVerdict: loopbackAuto.note', 'noteLoopbackVerdict: ingressGuard.noteLoopback'],
    [IMPL_FILE, IMPL, 'loopbackAuto.onLan(lan)', 'void 0'],
    [IMPL_FILE, IMPL, 'loopbackAuto.start()', 'void 0'],
    [IMPL_FILE, IMPL, 'void cloudflareNamed.syncLocalPort?.().catch(warn)', 'void 0'],
    [CONTROL_FILE, CONTROL, 'onVerdictApplierReady(applyLoopbackVerdict)', 'void 0'],
  ];
  const assertWiring = (impl, control) => {
    assert.match(impl, /noteLoopbackVerdict: loopbackAuto\.note/);
    assert.match(impl, /loopbackAuto\.onLan\(lan\)/);
    assert.match(impl, /loopbackAuto\.start\(\)/);
    assert.match(impl, /cloudflareNamed\.syncLocalPort\?\.\(\)/);
    assert.match(control, /onVerdictApplierReady\(applyLoopbackVerdict\)/);
  };
  assert.doesNotThrow(() => assertWiring(IMPL, CONTROL), '真源码必须通过');
  for (const [file, source, before, after] of cases) {
    assert.ok(source.includes(before), `${file} 找不到变异点 ${before}`);
    const mutated = replaceOnce(source, before, after);
    const impl = file === IMPL_FILE ? mutated : IMPL;
    const control = file === CONTROL_FILE ? mutated : CONTROL;
    assert.throws(() => assertWiring(impl, control), assert.AssertionError, `抹掉 ${before} 必须转红`);
  }
});
