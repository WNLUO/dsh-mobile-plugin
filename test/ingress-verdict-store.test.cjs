// 2026-12-07：判据状态加 browser-disabled，落盘白名单与新鲜度断言跟着覆盖。
// 2026-11-29：回环判据落盘守卫：形状只认 ok / blocked，新鲜度按十分钟算。
// 2026-11-29：两处变异证明钉住 TTL 上限与状态白名单，改坏实现必须转红。
'use strict';

/**
 * 除了正常取值，这里逐条把源码改坏一遍（mutation）再跑同一组断言：
 * 断言必须在变异版上失败，否则说明它没钉住真正的行为。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');

const STORE = require.resolve('../lib/relay/ingress-verdict-store.cjs');
const store = require(STORE);

function replaceOnce(source, before, after) {
  if (source.split(before).length !== 2) throw new Error(`mutation anchor must match once: ${before}`);
  return source.replace(before, after);
}

/** 用改过的源码另装一份模块，与通过 require 拿到的那份互不干扰。 */
function loadMutated(mutate) {
  const loaded = { exports: {} };
  vm.runInNewContext(mutate(fs.readFileSync(STORE, 'utf8')), {
    module: loaded, exports: loaded.exports, Number, Boolean, Array, Object,
  }, { filename: STORE });
  return loaded.exports;
}

test('normalize 只认 ok / blocked / browser-disabled 的普通对象，形状坏了返回 null', () => {
  assert.equal(store.FIELD, 'loopbackVerdict');
  for (const state of ['ok', 'blocked', 'browser-disabled']) {
    const raw = { state, reason: '回环被别的程序占用', at: 12345 };
    const out = store.normalize(raw);
    assert.deepEqual(out, { state, reason: '回环被别的程序占用', at: 12345 });
    assert.notStrictEqual(out, raw, '返回对象不能与入参共用引用');
  }
  for (const bad of [null, undefined, [], 'ok', 42, {},
    { state: 'unknown' }, { state: 'made-up' }, { state: 1 }, { state: '' }]) {
    assert.equal(store.normalize(bad), null, `${JSON.stringify(bad)} 不是合法判据`);
  }
  assert.deepEqual(store.normalize({ state: 'ok', reason: 7, at: 9 }),
    { state: 'ok', reason: '', at: 9 }, 'reason 非字符串归空');
  assert.deepEqual(store.normalize({ state: 'ok', reason: null, at: 9 }),
    { state: 'ok', reason: '', at: 9 });
  for (const badAt of [0, -1, 1.5, '100', NaN, Infinity, undefined, null]) {
    assert.deepEqual(store.normalize({ state: 'blocked', at: badAt }),
      { state: 'blocked', reason: '', at: 0 }, `at=${String(badAt)} 归零`);
  }
  const raw = { state: 'ok', reason: '原始', at: 5 };
  const out = store.normalize(raw);
  raw.reason = '被改过';
  raw.at = 999;
  assert.deepEqual(out, { state: 'ok', reason: '原始', at: 5 }, '改入参不污染结果');
});

test('fresh 只认十分钟内的证据，多一毫秒就陈旧', () => {
  const at = 1000000;
  assert.equal(store.fresh({ state: 'ok', at }, at), true);
  assert.equal(store.fresh({ state: 'blocked', at }, at + store.FRESH_MS - 1), true);
  assert.equal(store.fresh({ state: 'ok', at }, at + store.FRESH_MS), true, '正好 FRESH_MS 算新鲜');
  assert.equal(store.fresh({ state: 'ok', at }, at + store.FRESH_MS + 1), false, '多一毫秒算陈旧');
  assert.equal(store.fresh({ state: 'browser-disabled', at }, at), true, '宿主禁止访问也是有效判据');
  assert.equal(store.fresh({ state: 'ok', at: 0 }, at), false, 'at=0 没有时间戳不算新鲜');
  assert.equal(store.fresh({ state: 'ok', at }, at - 1), false, 'now 早于 at 不算新鲜');
  for (const badNow of [NaN, Infinity, -Infinity, undefined, null, '1000000']) {
    assert.equal(store.fresh({ state: 'ok', at }, badNow), false, `now=${String(badNow)} 不可用`);
  }
  for (const badState of ['unknown', 'made-up', 1, undefined, null]) {
    assert.equal(store.fresh({ state: badState, at }, at), false, `${String(badState)} 不是可用状态`);
  }
  assert.equal(store.fresh(null, at), false);
});

test('patchOf 只产出一个运行时字段，空判据每次都是新对象', () => {
  const verdict = { state: 'blocked', reason: '被抢', at: 12345 };
  const patch = store.patchOf(verdict);
  assert.deepEqual(Object.keys(patch), [store.FIELD], '补丁只有一个键');
  assert.deepEqual(patch[store.FIELD], verdict);
  assert.deepEqual(store.patchOf({ state: 'made-up', at: 1 }),
    { loopbackVerdict: { state: '', reason: '', at: 0 } }, '坏判据写空形状');
  assert.deepEqual(store.EMPTY, { state: '', reason: '', at: 0 });

  const emptyPatch = store.patchOf(null);
  emptyPatch[store.FIELD].state = 'polluted';
  assert.deepEqual(store.patchOf(null)[store.FIELD], { state: '', reason: '', at: 0 },
    '调用方改了不能污染下一次');
  assert.deepEqual(store.EMPTY, { state: '', reason: '', at: 0 });
  assert.notStrictEqual(store.EMPTY, store.EMPTY, 'EMPTY 每次读也是新对象');
});

test('restore 只回填新鲜判据，陈旧、缺失与 note 缺省都不出错', () => {
  const at = 1000000;
  const verdict = { state: 'blocked', reason: '被抢', at };
  const noted = [];
  const got = store.restore({ [store.FIELD]: verdict }, v => noted.push(v), at + 1000);
  assert.deepEqual(got, verdict);
  assert.equal(noted.length, 1);
  assert.strictEqual(noted[0], got, 'note 收到的是返回的同一份判据');

  const stale = [];
  assert.equal(store.restore({ [store.FIELD]: verdict }, v => stale.push(v), at + store.FRESH_MS + 1), null);
  assert.deepEqual(stale, [null], '陈旧判据要把记忆清掉');

  const missing = [];
  assert.equal(store.restore({}, v => missing.push(v), at), null);
  assert.equal(store.restore(null, v => missing.push(v), at), null);
  assert.equal(store.restore({ [store.FIELD]: { state: 'unknown', at } }, v => missing.push(v), at), null);
  assert.deepEqual(missing, [null, null, null]);

  assert.doesNotThrow(() => store.restore({ [store.FIELD]: verdict }, undefined, at));
  assert.equal(store.restore({ [store.FIELD]: verdict }, undefined, at).state, 'blocked');
  assert.equal(store.restore({}, undefined, at), null);
  assert.equal(store.restore({}, null, at), null);
});

test('变异证明一：去掉 TTL 上限，陈旧判据被当成新鲜，同一断言转红', () => {
  const at = 1000000;
  assert.throws(() => {
    const mutated = loadMutated(src => replaceOnce(src,
      'return now - verdict.at <= FRESH_MS;', 'return true;'));
    assert.equal(mutated.fresh({ state: 'ok', at }, at + mutated.FRESH_MS + 1), false,
      '刚过期的判据必须算陈旧');
  }, assert.AssertionError, 'TTL 上限被拿掉后断言必须失败');
});

test('变异证明二：状态白名单放宽成布尔真值，伪造状态混进来，同一断言转红', () => {
  assert.throws(() => {
    const mutated = loadMutated(src => replaceOnce(src,
      "if (raw.state !== 'ok' && raw.state !== 'blocked' && raw.state !== 'browser-disabled') return null;",
      'if (!Boolean(raw.state)) return null;'));
    assert.equal(mutated.normalize({ state: 'made-up', reason: '', at: 1 }), null,
      '伪造状态必须拒绝');
  }, assert.AssertionError, '放宽状态白名单后断言必须失败');
});
