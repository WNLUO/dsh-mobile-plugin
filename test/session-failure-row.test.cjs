'use strict';

/**
 * 失败会话在「列表行」上的最终形状：`completed:false` + `lastTurnError`。
 *
 * 这条链路跨两个模块 —— completion.js 折出 failure，sessions.js 把它下发。单测
 * completion.js 抓不到 sessions.js 里的**时序**问题：行对象是先构造的，history 折叠
 * （也就是 failure 真正被算出来的地方）在后面的预览循环里。所以必须在同一次响应里
 * 断言两者同时到位，否则会出现「completed 已是 false、红点却还缺着」的静默间隔。
 *
 * 注意：完成态挂在 ctx 上（session-cache 的 WeakMap），所以同一条会话的多次列表请求
 * 必须复用同一个 ctx，否则每次都是冷启动、wasRunning 永远置不上位。
 */

const test = require('node:test');
const { beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 事实与已读都会落到 $DSH_HOME 的台账；不隔离的话上一轮跑过的同名会话会串进来。
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-failure-row-'));
process.env.DSH_HOME = home;
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const { buildSessionsResponse } = require('../lib/mobile/sessions.js');
const { recordSessionRead } = require('../lib/mobile/session-last-turn.js');
const { markDeviceRead } = require('../lib/mobile/session-cache.js');

let SID = 'session-fail';
let sidSeq = 0;
beforeEach(() => { SID = `session-fail-${++sidSeq}`; });
const BASE = Date.now() + 100_000;

/** 造一个可反复喂快照的 ctx：list/history 读同一份 current。 */
function makeDriver() {
  const current = { events: [], running: false, updatedAt: 0 };
  const ctx = {
    apiProxy: {
      sessions: {
        list: async () => ({
          result: {
            ok: true,
            value: {
              items: [{
                sessionId: SID,
                title: '失败会话',
                cwd: '/w',
                updatedAt: current.updatedAt,
                running: current.running,
                blank: false,
              }],
            },
          },
        }),
        history: async () => ({ result: { ok: true, value: { events: current.events } } }),
      },
      workspace: { list: async () => ({ result: { ok: true, value: { items: [], archivedSessionIds: [] } } }) },
    },
  };
  const step = async function step(events, { running, updatedAt }, deviceKey = 'legacy') {
    current.events = events;
    current.running = running;
    current.updatedAt = updatedAt;
    const response = await buildSessionsResponse(ctx, deviceKey);
    assert.equal(response.status, 200);
    return response.body.items.find((item) => item.sessionId === SID);
  };
  step.ctx = ctx;
  return step;
}

const turnStart = (turn, at = BASE) => ({ event: { type: 'turn/start', seq: 1, time: at, data: { turn } } });
const assistant = (turn, seq = 2, at = BASE + 1) => ({
  event: { type: 'assistant/message', seq, time: at, data: { turn, message: { role: 'assistant', content: [{ type: 'text', text: '…' }] } } },
});
const turnEnd = (turn, reason, at = BASE + 2) => ({ event: { type: 'turn/end', seq: 3, time: at, data: { turn, reason } } });

const FAILED = [turnStart(7), assistant(7), turnEnd(7, { kind: 'error', error: { message: '403: 用户额度不足', code: 'AUTH' } })];
const SUCCEEDED = [turnStart(8, BASE + 20), assistant(8, 2, BASE + 21), turnEnd(8, { kind: 'completed' }, BASE + 22)];

test('失败轮：同一次响应里就带 completed:false + lastTurnError', async () => {
  const step = makeDriver();
  // 先建立 running 边沿（wasRunning 只在本次 Host 存活期间观察到的轮次才置位）。
  const runningRow = await step(FAILED, { running: true, updatedAt: 100 });
  assert.equal(runningRow.completed, false);
  assert.equal(runningRow.lastTurnError, undefined, '运行时还没有失败结论');
  // 再喂空闲快照：failure 是在这一次的 history 折叠里才算出来的。
  const idleRow = await step(FAILED, { running: false, updatedAt: 101 });
  assert.equal(idleRow.completed, false, '失败不能算完成');
  assert.equal(idleRow.running, false);
  assert.equal(idleRow.lastTurnError.turn, 7);
  assert.equal(idleRow.lastTurnError.code, 'AUTH');
  assert.equal(idleRow.lastTurnError.message, '403: 用户额度不足');
  assert.equal(idleRow.lastTurnError.at, BASE + 2);
});

test('失败之后跑成功一轮：红点被清掉，恢复 completed:true', async () => {
  const step = makeDriver();
  await step(FAILED, { running: true, updatedAt: 100 });             // 先建立 running 边沿
  await step(FAILED, { running: false, updatedAt: 101 });            // 再留下失败标记
  // 成功轮已经在跑：红点要一直挂着，直到这一轮真的成功收尾（失败必须被人看见）。
  const again = await step(SUCCEEDED, { running: true, updatedAt: 200 });
  assert.equal(again.completed, false);
  assert.equal(again.lastTurnError.turn, 7);
  const done = await step(SUCCEEDED, { running: false, updatedAt: 201 });
  assert.equal(done.completed, true);
  assert.equal(done.lastTurnError, undefined);
});

test('失败标记跨下一轮延续：失败后用户又发了一句话，红点还在', async () => {
  const step = makeDriver();
  await step(FAILED, { running: true, updatedAt: 100 });
  await step(FAILED, { running: false, updatedAt: 101 });
  // 新一轮已经开跑（running:true、有新的 turn/start），但用户还没看到红点。
  const nextTurn = [{ event: { type: 'turn/start', seq: 4, time: BASE + 40, data: { turn: 10 } } }];
  const row = await step(nextTurn, { running: true, updatedAt: 300 });
  assert.equal(row.running, true);
  assert.equal(row.lastTurnError.turn, 7, '红点必须等到被清掉为止，不能因为新轮开始就消失');
});

test('桌面读过之后同一轮不再挂着；之后真的跑完一轮照样亮', async () => {
  const step = makeDriver();
  await step(FAILED, { running: true, updatedAt: 100 });
  const failed = await step(FAILED, { running: false, updatedAt: 101 });
  assert.equal(failed.lastTurnError.turn, 7);

  // 桌面说「我读过了」：清所有设备维度上的提醒。
  recordSessionRead(step.ctx, SID, BASE + 10);
  const cleared = await step(FAILED, { running: false, updatedAt: 101 });
  assert.equal(cleared.lastTurnError, undefined, '读过的失败不许在下一次列表里复活');

  // 新一轮真的跑完了（结束时刻越过已读水位）：必须重新亮。
  const SUCCEEDED_LATER = [
    { event: { type: 'turn/start', seq: 1, time: BASE + 100, data: { turn: 12 } } },
    { event: { type: 'assistant/message', seq: 2, time: BASE + 101, data: { turn: 12, message: { role: 'assistant', content: [{ type: 'text', text: '…' }] } } } },
    { event: { type: 'turn/end', seq: 3, time: BASE + 102, data: { turn: 12, reason: { kind: 'completed' } } } },
  ];
  const done = await step(SUCCEEDED_LATER, { running: false, updatedAt: 300 });
  assert.equal(done.completed, true);
  assert.equal(done.lastTurnError, undefined);
});


test('列表下发的 failedTurns 与 lastTurnError 按设备已读 / 最近成功统一过滤', async () => {
  const step = makeDriver();
  await step(FAILED, { running: true, updatedAt: 100 });
  const failed = await step(FAILED, { running: false, updatedAt: 101 }, 'phone-a');
  assert.equal(failed.lastTurn.failedTurns[0].turn, 7);
  assert.equal(failed.lastTurnError.turn, 7);

  // 这台手机读过之后，同一份事实在这台的行上不再带失败账 / 红点；另一台照旧。
  markDeviceRead(step.ctx, 'phone-a', SID, BASE + 10);
  const read = await step(FAILED, { running: false, updatedAt: 101 }, 'phone-a');
  assert.equal(read.lastTurn.failedTurns, undefined, '按设备已读水位过滤 lastTurn.failedTurns');
  assert.equal(read.lastTurnError, undefined);
  const other = await step(FAILED, { running: false, updatedAt: 101 }, 'phone-b');
  assert.equal(other.lastTurn.failedTurns[0].turn, 7, '另一台没读过，失败账照旧下发');
  assert.equal(other.lastTurnError.turn, 7);

  // 下一轮成功收尾压过更早失败：两路口径都清掉，不再只清 lastTurnError。
  const done = await step(SUCCEEDED, { running: false, updatedAt: 201 }, 'phone-b');
  assert.equal(done.lastTurn.failedTurns, undefined, '最近成功时刻也过滤 lastTurn.failedTurns');
  assert.equal(done.lastTurnError, undefined);
});
