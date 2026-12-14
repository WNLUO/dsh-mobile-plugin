'use strict';

/**
 * 守卫：一轮的结局由 turn/end 的 reason.kind 决定；旧手机要的 completed / lastTurnError
 * 不再由每台设备的状态机维护，而是拿上一轮事实和设备已读水体现算。
 *
 * 钉住五件事：
 *   1. error 收尾不算完成，并留下失败信息；
 *   2. 失败提醒跨下一轮延续：下一轮还在跑或没跑完都保留，直到被读掉或下一次成功收尾；
 *   3. max-tokens / aborted 本身不算完成也不产生红点；
 *   4. 读过的那一轮不复活，之后结束的新一轮照样亮；
 *   5. 设备之间各自已读，事实只有一份。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 事实与已读都会落到 $DSH_HOME 的台账；不隔离的话上一轮跑过的同名会话会串进来。
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-completion-failure-'));
process.env.DSH_HOME = home;
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const {
  observeCompletionEvent, recordTurnFromHistory, reminderOf, observeRunningSummaries, backfillNeeded,
} = require('../lib/mobile/completion.js');
const { lastTurnOf, PROCESS_STARTED_AT } = require('../lib/mobile/session-last-turn.js');
const { markDeviceRead } = require('../lib/mobile/session-cache.js');

const AT = Math.max(Date.now(), PROCESS_STARTED_AT) + 100_000;

function turnEvents(turn, reason, at = AT) {
  return [
    { type: 'turn/start', seq: 1, time: at - 20, data: { turn } },
    { type: 'assistant/message', seq: 10, time: at - 10, data: { turn } },
    { type: 'turn/end', seq: 20, time: at, data: { turn, reason } },
  ];
}

function reminderAfter(ctx, deviceKey, sessionId, events, running = false) {
  recordTurnFromHistory(ctx, sessionId, events, running);
  return reminderOf(ctx, deviceKey, sessionId, lastTurnOf(ctx, sessionId), running);
}

test('turn/end kind=error：不算完成，并留下失败信息', () => {
  const ctx = {};
  const reminder = reminderAfter(ctx, 'phone', 's-error', turnEvents(7, {
    kind: 'error', error: { code: 'AUTH', message: '403: 用户额度不足' },
  }));
  assert.equal(reminder.completed, false);
  assert.deepEqual(reminder.lastTurnError, { turn: 7, code: 'AUTH', message: '403: 用户额度不足', at: AT });
});

test('失败提醒跨下一轮延续，直到下一次成功收尾', () => {
  const ctx = {};
  const failed = reminderAfter(ctx, 'phone', 's-carry', turnEvents(7, { kind: 'error', error: { code: 'AUTH' } }));
  assert.equal(failed.lastTurnError.code, 'AUTH');

  // 下一轮已经开跑但还没结束：事实仍是上一轮失败，红点不消失。
  const running = reminderOf(ctx, 'phone', 's-carry', lastTurnOf(ctx, 's-carry'), true);
  assert.equal(running.completed, false);
  assert.equal(running.lastTurnError.code, 'AUTH');

  const done = reminderAfter(ctx, 'phone', 's-carry', turnEvents(8, { kind: 'completed' }, AT + 1_000));
  assert.equal(done.completed, true);
  assert.equal(done.lastTurnError, undefined);
  assert.equal(lastTurnOf(ctx, 's-carry').turn, 8);
});

test('失败之后下一轮没跑完（max-tokens）：旧红点保留到读掉或下一次成功', () => {
  const ctx = {};
  reminderAfter(ctx, 'phone', 's-mixed', turnEvents(7, { kind: 'error', error: { code: 'AUTH' } }));
  const mixed = reminderAfter(ctx, 'phone', 's-mixed', turnEvents(9, { kind: 'max-tokens' }, AT + 1_000));
  assert.equal(mixed.completed, false);
  assert.equal(mixed.lastTurnError.code, 'AUTH');
});

test('max-tokens / aborted 本身不算完成，也不亮红点', () => {
  const ctx = {};
  for (const kind of ['max-tokens', 'aborted']) {
    const reminder = reminderAfter(ctx, 'phone', `s-${kind}`, turnEvents(7, { kind }));
    assert.equal(reminder.completed, false);
    assert.equal(reminder.lastTurnError, undefined);
  }
});

test('事件流直接确认短轮次，不依赖下一次列表重建', () => {
  const ctx = {};
  for (const event of turnEvents(11, { kind: 'completed' })) observeCompletionEvent(ctx, 's-fast', event);
  const fact = lastTurnOf(ctx, 's-fast');
  assert.equal(fact.turn, 11);
  assert.equal(reminderOf(ctx, 'phone', 's-fast', fact, false).completed, true);
});

test('设备之间各自已读：一台读过不吞另一台的提醒，失败也不会串设备', () => {
  const ctx = {};
  reminderAfter(ctx, 'phone-a', 's-scope', turnEvents(7, { kind: 'error', error: { code: 'AUTH' } }));
  const fact = lastTurnOf(ctx, 's-scope');
  assert.equal(reminderOf(ctx, 'phone-b', 's-scope', fact, false).lastTurnError.code, 'AUTH');
  assert.equal(reminderOf(ctx, 'phone-a', 's-scope', fact, false).lastTurnError.code, 'AUTH');

  markDeviceRead(ctx, 'phone-a', 's-scope', AT + 2_000);
  assert.equal(reminderOf(ctx, 'phone-a', 's-scope', fact, false).lastTurnError, undefined);
  assert.equal(reminderOf(ctx, 'phone-b', 's-scope', fact, false).lastTurnError.code, 'AUTH');
});

test('interrupted 的 assistant 仍不算完成', () => {
  const ctx = {};
  const events = turnEvents(3, { kind: 'completed' });
  events[1].data.interrupted = true;
  const reminder = reminderAfter(ctx, 'phone', 's-int', events);
  assert.equal(reminder.completed, false);
});

test('宿主没看见 running 的那一轮，只要结束在本进程之后，也要亮', () => {
  const ctx = {};
  const reminder = reminderAfter(ctx, 'phone', 's-missed', turnEvents(7, { kind: 'completed' }, AT + 5_000));
  assert.equal(reminder.completed, true);
});

test('冷启动不重播：本进程启动之前就结束的轮次不亮', () => {
  const ctx = {};
  const beforeStart = PROCESS_STARTED_AT - 5_000;
  const done = reminderAfter(ctx, 'phone', 's-old', turnEvents(7, { kind: 'completed' }, beforeStart));
  assert.equal(done.completed, false);
  const failed = reminderAfter(ctx, 'phone', 's-old-f', turnEvents(8, { kind: 'error' }, beforeStart));
  assert.equal(failed.lastTurnError, undefined);
});

test('读过的那一轮不会再亮回来，之后新跑完的一轮照样亮', () => {
  const ctx = {};
  const failed = reminderAfter(ctx, 'phone', 's-read', turnEvents(7, { kind: 'error', error: { code: 'AUTH' } }));
  assert.equal(failed.lastTurnError.code, 'AUTH');

  markDeviceRead(ctx, 'phone', 's-read', AT + 2_000);
  assert.equal(reminderOf(ctx, 'phone', 's-read', lastTurnOf(ctx, 's-read'), false).lastTurnError, undefined);

  // 同一份 history 再折一次（列表每轮都会折）：不能又亮回来。
  const again = reminderAfter(ctx, 'phone', 's-read', turnEvents(7, { kind: 'error', error: { code: 'AUTH' } }));
  assert.equal(again.lastTurnError, undefined);
  assert.equal(again.completed, false);

  const done = reminderAfter(ctx, 'phone', 's-read', turnEvents(9, { kind: 'completed' }, AT + 3_000));
  assert.equal(done.completed, true);
});


test('子集清单观察保留未出现会话的运行标记，转空闲后仍能补读', () => {
  const ctx = {};
  observeRunningSummaries(ctx, [
    { sessionId: 's-subset', running: true },
    { sessionId: 's-other', running: true },
  ]);
  observeRunningSummaries(ctx, [{ sessionId: 's-subset', running: false }], { prune: false });
  assert.equal(backfillNeeded(ctx, 's-subset'), true);
  assert.equal(backfillNeeded(ctx, 's-other'), false);
  // s-other 还在观察表里：后面的子集调用（也不含 s-subset）要能看见它转空闲并补读。
  observeRunningSummaries(ctx, [{ sessionId: 's-other', running: false }], { prune: false });
  assert.equal(backfillNeeded(ctx, 's-other'), true, '子集调用不能把未出现会话的运行标记清掉');
});
