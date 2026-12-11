// 会话清单在途合流的有界期限：宿主 list 永不 settle 时，超时摘除让后续重试重新发起。
'use strict';

/**
 * callSessions 的 list 合流把同一 ctx / 同一代次的并发请求折成一个 promise。
 *
 * 根因在桌面宿主 app.asar 的 session.list —— 它永不 settle 时，合流表里的那一项也永不
 * settle，后续每一发 list 都挂在同一个死 promise 上，镜像循环停住、手机读不到清单。
 * 这里钉住修复：合流项要有期限，超时按失败交给等待者、当场摘除，下一发能重新发起。
 *
 * 测试加载源码副本，把 15 秒常量换成 20 毫秒，让「永不 settle」在测试里真的等到超时。
 * 变异守卫直接改源码副本：去掉摘除 / 去掉期限后，同一条行为契约必须转红。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');

const RPC_FILE = path.join(__dirname, '../lib/mobile/rpc.js');
const TIMEOUT_LINE = 'const SESSION_LIST_RPC_TIMEOUT_MS = 15_000;';
const FAST_TIMEOUT_LINE = 'const SESSION_LIST_RPC_TIMEOUT_MS = 20;';
const CLEANUP_LINE = 'if (sessionListInFlight.get(ctx)?.promise === tracked) sessionListInFlight.delete(ctx);';
const DEADLINE_LINE = 'const bounded = withinSessionListDeadline(request);';

function loadRpc(mutator = (source) => source) {
  const source = fs.readFileSync(RPC_FILE, 'utf8');
  const rpc = new Module(RPC_FILE, module);
  rpc.filename = RPC_FILE;
  rpc.paths = Module._nodeModulePaths(path.dirname(RPC_FILE));
  rpc._compile(mutator(source), RPC_FILE);
  return { callSessions: rpc.exports.callSessions, source };
}

const fast = (mutate = (source) => source) => (source) => mutate(source.replace(TIMEOUT_LINE, FAST_TIMEOUT_LINE));

/** 守卫自己的守卫：契约若被改到挂住，也要在 1 秒内红掉，不让整套测试跟着悬住。 */
function within(promise, label) {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 未按期结束（1000ms）`)), 1000);
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

/**
 * 同一代次的两发 list 要先合流；永不 settle 的那一发超时后等待者按失败处理，
 * 且合流项被摘除 —— 下一发必须真的重新调宿主，而不是挂在死 promise 上。
 */
async function deadCoalescedItemContract(callSessions) {
  let calls = 0;
  const never = new Promise(() => {});
  const ctx = {
    apiProxy: {
      sessions: {
        list: async () => {
          calls += 1;
          return calls === 1 ? never : { result: { ok: true, value: { items: ['fresh'] } } };
        },
      },
    },
  };

  const first = callSessions(ctx, 'list', {});
  const second = callSessions(ctx, 'list', {});
  assert.equal(calls, 1, '同一代次的并发 list 要先合流，不能一发一调');
  assert.equal(second, first, '在途项仍要复用同一个 promise，这条守卫不许放宽');

  await assert.rejects(
    within(first, '合流项超时'),
    (error) => error instanceof Error && /^session\.list 超时（20ms）$/.test(error.message),
    '超时按既有失败语义抛错，文案带上期限值',
  );

  let retried;
  try {
    retried = await within(callSessions(ctx, 'list', {}), '超时后的重试');
  } catch (error) {
    assert.fail(`超时后重试仍挂在死 promise 上：${error && error.message}`);
  }
  assert.deepEqual(retried.result.value.items, ['fresh'], '重试要拿到新一发宿主结果');
  assert.equal(calls, 2, '超时后必须真的重新发起宿主 list');
}

test('宿主 list 永不 settle：合流项超时摘除，等待者失败，重试重新发起', async () => {
  const { callSessions } = loadRpc(fast());
  await deadCoalescedItemContract(callSessions);
});

test('宿主自身抛错与超时走同一失败路径：错误原样抛出且合流项释放', async () => {
  const { callSessions } = loadRpc(fast());
  let calls = 0;
  const boom = new Error('宿主 list 失败');
  const ctx = {
    apiProxy: {
      sessions: {
        list: async () => {
          calls += 1;
          if (calls === 1) throw boom;
          return { result: { ok: true, value: { items: ['ok'] } } };
        },
      },
    },
  };

  const first = callSessions(ctx, 'list', {});
  assert.equal(callSessions(ctx, 'list', {}), first, '失败前照旧先合流');
  await assert.rejects(first, (error) => error === boom, '宿主错误原样交给等待者，不包装');
  const retried = await within(callSessions(ctx, 'list', {}), '宿主失败后的重试');
  assert.deepEqual(retried.result.value.items, ['ok'], '重试拿到新一发宿主结果');
  assert.equal(calls, 2, '失败后合流项释放，下一发能重新发起');
});

test('期限常量固定 15 秒，只包住 list 合流这一处', () => {
  const { source } = loadRpc();
  assert.equal(source.split(TIMEOUT_LINE).length, 2, '期限常量必须唯一且为 15 秒');
  assert.equal(source.split(DEADLINE_LINE).length, 2, '期限只套在合流请求上，且只有一处');
  assert.match(source, /Promise\.race\(\[promise, guard\]\)/);
  assert.match(source, /clearTimeout\(timer\)/);
});

test('变异：去掉超时摘除，重试仍挂在死 promise，被同一契约转红', async () => {
  const { callSessions } = loadRpc(fast((source) => source.split(CLEANUP_LINE).join('void 0;')));
  await assert.rejects(deadCoalescedItemContract(callSessions), { code: 'ERR_ASSERTION' });
});

test('变异：去掉期限守卫，永不 settle 的合流项不再超时，被同一契约转红', async () => {
  const { callSessions } = loadRpc(fast((source) => source.replace(DEADLINE_LINE, 'const bounded = request;')));
  await assert.rejects(deadCoalescedItemContract(callSessions), { code: 'ERR_ASSERTION' });
});
