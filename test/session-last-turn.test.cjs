// 原轮只有通用结束时，核对会话、监控、提醒与冷启动的同一笔事实。
'use strict';

/**
 * 守卫：列表行下发的 `lastTurn` 必须是**设备无关**的一轮事实。
 *
 * 起因（真机）：左侧栏的绿点 / 红点在同一台手机上时好时坏。那份「未读」是宿主按设备
 * 记的提醒，而列表还要喂镜像快照 —— 快照全局一份、给所有设备读，里面按设备算的结论
 * 永远是同一台假设备的，于是点开看过也不灭，绕过镜像的那次读又立刻变干净。
 *
 * 这里钉三件事：
 *   1. 行上要带 `lastTurn`（turn / endedAt / status），而且**与设备键无关**；
 *   2. 它不受已读水位影响：`/session/read` 之后事实照旧在，只是不再算「未读提醒」；
 *   3. 同一轮重复折叠时结束时刻只前进不后退。
 */

const test = require('node:test');
const { beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { buildSessionsResponse } = require('../lib/mobile/sessions.js');
const {
  lastTurnOf, settleOutcome, recordLastTurn, recordSessionRead, recordDeviceRead, PROCESS_STARTED_AT,
} = require('../lib/mobile/session-last-turn.js');
const readReceipt = require('../lib/read-receipt.cjs');
const { handleSessionRead } = require('../lib/mobile/sessions.js');
const { reminderOf } = require('../lib/mobile/completion.js');
const { monitorItem } = require('../lib/mobile/monitor.js');
const sessionCache = require('../lib/mobile/session-cache.js');
const { Readable } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// handleSessionRead 会往 $DSH_HOME 写已读回执：指到临时目录，别碰真实的家目录。
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-last-turn-'));
process.env.DSH_HOME = home;
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

let SID = 'session-last-turn';
let sidSeq = 0;
beforeEach(() => { SID = `session-last-turn-${++sidSeq}`; });

function makeCtx() {
  const current = { events: [], running: false, updatedAt: 0 };
  const ctx = {
    apiProxy: {
      sessions: {
        list: async () => ({
          result: {
            ok: true,
            value: {
              items: [{
                sessionId: SID, title: '会话', cwd: '/w', updatedAt: current.updatedAt,
                running: current.running, blank: false,
              }],
            },
          },
        }),
        history: async () => ({ result: { ok: true, value: { events: current.events } } }),
      },
      workspace: { list: async () => ({ result: { ok: true, value: { items: [], archivedSessionIds: [] } } }) },
    },
  };
  ctx.current = current;
  return ctx;
}

const BASE = PROCESS_STARTED_AT + 1;
const turnStart = (turn) => ({ event: { type: 'turn/start', seq: 1, time: BASE - 2, data: { turn } } });
const assistant = (turn, seq = 2) => ({
  event: { type: 'assistant/message', seq, time: BASE - 1, data: { turn, message: { role: 'assistant', content: [{ type: 'text', text: '…' }] } } },
});
const turnEnd = (turn, reason, at = BASE) => ({ event: { type: 'turn/end', seq: 3, time: at, data: { turn, reason } } });
const SUCCEEDED = [turnStart(7), assistant(7), turnEnd(7, { kind: 'completed' })];
const FAILED = [turnStart(8), assistant(8), turnEnd(8, { kind: 'error', error: { code: 'AUTH', message: '额度不足' } }, BASE + 22)];

async function step(ctx, events, { running, updatedAt }) {
  ctx.current.events = events;
  ctx.current.running = running;
  ctx.current.updatedAt = updatedAt;
  const response = await buildSessionsResponse(ctx, 'phone-a');
  assert.equal(response.status, 200);
  return response.body.items.find((item) => item.sessionId === SID);
}

function readReq(deviceHeader) {
  const req = Readable.from([Buffer.from(JSON.stringify({ sessionId: SID }))]);
  req.headers = deviceHeader ? { 'x-dsh-device': deviceHeader } : {};
  return req;
}
function makeRes() {
  const res = { status: null, body: null };
  res.writeHead = (status) => { res.status = status; };
  res.end = (payload) => { res.body = JSON.parse(payload); };
  return res;
}

test('成功收尾：行上带 lastTurn（turn / endedAt / status）', async () => {
  const ctx = makeCtx();
  await step(ctx, SUCCEEDED, { running: true, updatedAt: 10 });
  const row = await step(ctx, SUCCEEDED, { running: false, updatedAt: 11 });
  assert.deepEqual(row.lastTurn, { turn: 7, endedAt: BASE, status: 'completed' });
  assert.equal(row.completed, true, '这台设备没读过，提醒那一份照旧亮着');
});

test('失败收尾：事实里带错误码，行上同时有提醒的 lastTurnError', async () => {
  const ctx = makeCtx();
  await step(ctx, FAILED, { running: true, updatedAt: 20 });
  const row = await step(ctx, FAILED, { running: false, updatedAt: 21 });
  assert.equal(row.lastTurn.status, 'failed');
  assert.equal(row.lastTurn.code, 'AUTH');
  assert.equal(row.lastTurn.endedAt, BASE + 22);
  assert.equal(row.lastTurn.message, '额度不足');
});

test('有残答的通用结束在列表、监控和重启后都只算待核对，不触发完成或失败提醒', async () => {
  const ctx = makeCtx();
  const events = [turnStart(7), assistant(7), turnEnd(7, { kind: 'unconfirmed' })];
  await step(ctx, events, { running: true, updatedAt: 10 });
  const row = await step(ctx, events, { running: false, updatedAt: 11 });
  const expected = { turn: 7, endedAt: BASE, status: 'incomplete', endReason: 'unconfirmed' };
  assert.deepEqual(row.lastTurn, expected);
  assert.equal(row.completed, false);
  assert.equal(row.lastTurnError, undefined);
  assert.deepEqual(monitorItem(row, row.lastTurn, row).lastTurn, expected);
  assert.deepEqual(lastTurnOf({}, SID), expected);
});

test('升级后重放同一结束时刻可以给旧 incomplete 台账补回未知原因', () => {
  const old = { turn: 7, endedAt: BASE, status: 'incomplete' };
  readReceipt.recordTurn(SID, old);
  const ctx = {};
  const { observeCompletionEvent } = require('../lib/mobile/completion.js');
  const ended = turnEnd(7, { kind: 'unconfirmed' });
  for (const entry of [turnStart(7), assistant(7), ended, ended]) observeCompletionEvent(ctx, SID, entry.event);
  assert.deepEqual(lastTurnOf(ctx, SID), { ...old, endReason: 'unconfirmed' });
  assert.deepEqual(lastTurnOf({}, SID), { ...old, endReason: 'unconfirmed' });
});

test('换一台设备读同一份清单：lastTurn 一字不差（它跟谁在问无关）', async () => {
  const ctx = makeCtx();
  await step(ctx, SUCCEEDED, { running: true, updatedAt: 10 });
  await step(ctx, SUCCEEDED, { running: false, updatedAt: 11 });
  ctx.current.events = SUCCEEDED;
  const phoneA = (await buildSessionsResponse(ctx, 'phone-a')).body.items.find((i) => i.sessionId === SID);
  const phoneB = (await buildSessionsResponse(ctx, 'phone-b')).body.items.find((i) => i.sessionId === SID);
  assert.deepEqual(phoneA.lastTurn, phoneB.lastTurn);
});

test('已读之后：事实还在，只是不再算这台设备的未读提醒', async () => {
  const ctx = makeCtx();
  await step(ctx, SUCCEEDED, { running: true, updatedAt: 10 });
  const before = await step(ctx, SUCCEEDED, { running: false, updatedAt: 11 });
  assert.equal(before.completed, true);

  const res = makeRes();
  await handleSessionRead(ctx, readReq('phone-a'), res, 'legacy');
  assert.equal(res.status, 200);

  const after = await step(ctx, SUCCEEDED, { running: false, updatedAt: 11 });
  assert.equal(after.completed, false, '提醒被清掉了');
  assert.deepEqual(
    { turn: after.lastTurn.turn, endedAt: after.lastTurn.endedAt, status: after.lastTurn.status },
    { turn: before.lastTurn.turn, endedAt: before.lastTurn.endedAt, status: before.lastTurn.status },
    '事实不随已读消失 —— App 靠它自己算点',
  );
  assert.equal(after.lastTurn.readAt, undefined, '手机读只推进本机水位，不冒充桌面读过的全局水位');
});

test('同一轮重复折叠：结束时刻只前进不后退', () => {
  const ctx = {};
  recordLastTurn(ctx, SID, { turn: 3, endedAt: 100, status: 'completed' });
  recordLastTurn(ctx, SID, { turn: 3, endedAt: 100, status: 'completed' });
  assert.equal(lastTurnOf(ctx, SID).endedAt, 100);
  recordLastTurn(ctx, SID, { turn: 3, endedAt: 90, status: 'completed' });
  assert.equal(lastTurnOf(ctx, SID).endedAt, 100, '更早的结束时刻不许把水位往回拨');
  recordLastTurn(ctx, SID, { turn: 4, endedAt: 200, status: 'canceled' });
  assert.equal(lastTurnOf(ctx, SID).turn, 4);
});

// 真机报的那一步：桌面点开对话，绿点灭了，手机上等一两分钟都不灭。原因是「读过」只落在
// 按设备的提醒里，而镜像快照给所有设备读、进不了那本账 —— 现在补一条设备无关的已读水位，
// 由 App 与它自己那份一起取较大值。
test('桌面读过：设备无关水位进清单，行上带 readAt', async () => {
  const ctx = makeCtx();
  await step(ctx, SUCCEEDED, { running: true, updatedAt: 10 });
  const before = await step(ctx, SUCCEEDED, { running: false, updatedAt: 11 });
  assert.equal(before.lastTurn.readAt, undefined, '还没人读过');

  assert.equal(recordSessionRead(ctx, SID, 900), true);
  const after = await step(ctx, SUCCEEDED, { running: false, updatedAt: 11 });
  assert.equal(after.lastTurn.readAt, 900);
  assert.deepEqual(
    { turn: after.lastTurn.turn, endedAt: after.lastTurn.endedAt, status: after.lastTurn.status },
    { turn: before.lastTurn.turn, endedAt: before.lastTurn.endedAt, status: before.lastTurn.status },
    '其余事实一个字都不该变',
  );
});

test('已读水位只前进，且重复上报返回 false（不许每次都抬列表缓存）', () => {
  const ctx = {};
  recordLastTurn(ctx, SID, { turn: 2, endedAt: 100, status: 'completed' });
  assert.equal(recordSessionRead(ctx, SID, 500), true);
  assert.equal(recordSessionRead(ctx, SID, 500), false, '同一时刻重复上报不算前进');
  assert.equal(recordSessionRead(ctx, SID, 400), false, '更早的时刻不许回拨');
  assert.equal(lastTurnOf(ctx, SID).readAt, 500);
});

test('水位不吞新事实：读过之后又跑完一轮，readAt 留着、事实照样更新', () => {
  const ctx = {};
  recordLastTurn(ctx, SID, { turn: 2, endedAt: 100, status: 'completed' });
  recordSessionRead(ctx, SID, 500);
  recordLastTurn(ctx, SID, { turn: 3, endedAt: 900, status: 'completed' });
  const fact = lastTurnOf(ctx, SID);
  assert.equal(fact.turn, 3);
  assert.equal(fact.endedAt, 900);
  assert.equal(fact.readAt, 500, '换新事实时已读水位必须原样带上，否则刚读过的一轮会重新亮');
});

test('只有一个已读水位、没有轮次事实时不下发（重启后还没折过那轮）', () => {
  const ctx = {};
  recordSessionRead(ctx, SID, 500);
  assert.equal(lastTurnOf(ctx, SID), undefined);
});

// 真机报的那一步（2026-10-26）：桌面上那条已经是「已完成」，App 侧栏还挂着绿点，重启
// App 之后又回来。根因是这张事地表只活在进程里：宿主一重启，「桌面读过」就没了，列表
// 折出来的事实只剩结束时刻，App 按「没人读过」重算 → 又亮。盘上那本已读台账是唯一还记着
// 这件事的地方，所以得从这里补回来。
test('重启后从圆盘台账补回已读水位：上一轮读过的不再算未读', () => {
  const RESTORED = 'session-restored-from-receipts';
  const readAt = Date.now() - 3_600_000;
  readReceipt.recordAllRead(RESTORED, readAt);
  const ctx = {};
  recordLastTurn(ctx, RESTORED, { turn: 5, endedAt: readAt - 1000, status: 'completed' });
  assert.equal(lastTurnOf(ctx, RESTORED).readAt, readAt, '上一轮在读过之前结束，水位要从台账补回来');
  recordLastTurn(ctx, RESTORED, { turn: 5, endedAt: readAt - 1000, status: 'completed' });
  assert.equal(lastTurnOf(ctx, RESTORED).readAt, readAt, '重新折叠也要带着这份水位，不许退回没有');
});

// 读完之后才跑完的这一轮仍然该亮：补水位不能把新的一轮一起吞掉。
test('台账里的水位不会吞掉之后结束的那一轮', () => {
  const LATER = 'session-restored-then-new-turn';
  const readAt = Date.now() - 3_600_000;
  readReceipt.recordAllRead(LATER, readAt);
  const ctx = {};
  recordLastTurn(ctx, LATER, { turn: 6, endedAt: readAt + 5000, status: 'completed' });
  assert.equal(lastTurnOf(ctx, LATER).readAt, readAt);
  assert.ok(lastTurnOf(ctx, LATER).endedAt > readAt, '结束时刻晚于水位 ⇒ App 那边仍然算未读');
});

// 另一头：本进程内的读必须同时落进圆盘台账（桌面端绿点靠它清）。这条以前只在手机那条
// 路上单独写过，现在收在 recordSessionRead 里，两端一起有。
test('记一笔已读会同时写进圆盘台账（桌面端绿点靠它）', () => {
  const PERSISTED = 'session-read-persisted';
  assert.equal(readReceipt.readAtOf(PERSISTED), 0, '还没读过时台账里没有这一条');
  recordSessionRead({}, PERSISTED, Date.now());
  assert.ok(readReceipt.readAtOf(PERSISTED) > 0, '读过之后台账里必须留下水位');
});

// 宿主 0.3 起自己维护「读到第几轮」的已读水位，桌面绿点从它算。手机这边读完必须也去推
// 这一格，否则桌面那颗绿点不会灭 —— 以前清的只是渲染进程里的内存态。
const nextTick = () => new Promise((resolve) => setImmediate(resolve));

function ctxWithGateway(invoke) {
  return {
    get(name) {
      return name === 'typertGateway' ? { invoke } : undefined;
    },
  };
}

test('手机读过：把宿主的已读水位一起推进（0.3 起的 sessionStatus/mark）', async () => {
  const calls = [];
  const SESSION_ID = 'session-host-sync';
  const ctx = ctxWithGateway(async (request) => {
    calls.push(request);
  });
  assert.equal(recordDeviceRead(ctx, 'phone-a', SESSION_ID, 700), true);
  await nextTick();
  assert.equal(calls.length, 1, '一笔读只同步一次');
  assert.equal(`${calls[0].namespace}/${calls[0].method}`, 'sessionStatus/mark');
  assert.equal(calls[0].args.sessionId, SESSION_ID);
  assert.equal(calls[0].args.action.type, 'read');
  // 传大数让宿主自己夹到它记的 completedTurn：我们这边不必也存一份轮次表。
  assert.equal(typeof calls[0].args.action.throughTurn, 'number');
  assert.ok(calls[0].args.action.throughTurn >= 1);
});

test('水位没前进就不重复推宿主（每 2s 的重复上报不许打一次宿主）', async () => {
  const calls = [];
  const SESSION_ID = 'session-host-sync-repeat';
  const ctx = ctxWithGateway(async (request) => {
    calls.push(request);
  });
  recordDeviceRead(ctx, 'phone-a', SESSION_ID, 800);
  assert.equal(recordDeviceRead(ctx, 'phone-a', SESSION_ID, 800), false);
  assert.equal(recordDeviceRead(ctx, 'phone-a', SESSION_ID, 700), false);
  await nextTick();
  assert.equal(calls.length, 1);
});

test('老宿主没有 sessionStatus：读照样成功，报错吞在旁路里', async () => {
  const ctx = ctxWithGateway(async () => {
    throw Object.assign(new Error('no such service'), { code: 'gateway/invocation-unavailable' });
  });
  recordLastTurn(ctx, SID, { turn: 2, endedAt: 100, status: 'completed' });
  assert.equal(recordSessionRead(ctx, SID, 900), true);
  await nextTick();
  assert.equal(lastTurnOf(ctx, SID).readAt, 900, '同步失败不许影响本地水位');
});

test('settleOutcome：assistant 必须是本轮已落定的那条', () => {
  const end = { seq: 5, time: 50, data: { turn: 1, reason: { kind: 'completed' } } };
  assert.equal(settleOutcome({ turn: 1, end, assistant: { seq: 4, data: {} } }).status, 'completed');
  // assistant 落在 turn/end 之后：那是下一轮的开头，不能拿它冒充已完成。
  assert.equal(settleOutcome({ turn: 1, end, assistant: { seq: 9, data: {} } }).status, 'incomplete');
  assert.equal(settleOutcome({ turn: 1, end, assistant: { seq: 4, data: { interrupted: true } } }).status, 'incomplete');
});

// ── 上一轮事实要落盘（2026-11-10）──────────────────────────────
// 手机侧的离线补投判据要的是「这一轮什么时候结束的、成没成」。这张表按 ctx 隔离、进程一换
// 就空，不落盘的话电脑重启之后 `/monitor` 不再带 `lastTurn`，补投整段失效 —— 而「电脑和
// 手机一起重启」正是最常见的场景。这里钉住「折叠时落盘」与「新进程从盘上补回」两头。
test('折出一轮事实时同时落盘，换一个新 ctx（等于宿主重启）仍读得到', () => {
  const sessionId = 'session-restart';
  const ctx = {};
  recordLastTurn(ctx, sessionId, { turn: 5, endedAt: 9_000, status: 'completed' });
  assert.equal(lastTurnOf(ctx, sessionId).turn, 5, '本进程内直接读得到');

  // 新 ctx = 内存表是空的（宿主重启）：事实必须从盘上补回来。
  const freshCtx = {};
  const restored = lastTurnOf(freshCtx, sessionId);
  assert.equal(restored?.turn, 5, '重启后要能从圆盘台账补回上一轮事实');
  assert.equal(restored?.status, 'completed');
  assert.equal(restored?.endedAt, 9_000);
  assert.equal(readReceipt.turnOf(sessionId).turn, 5, '台账里也要有这一笔');
});


test('内存里只有已读水位时，仍合并盘上的上一轮事实', () => {
  const sid = 'session-merge-disk-turn';
  const readAt = Date.now() - 60_000;
  readReceipt.recordTurn(sid, { turn: 5, endedAt: readAt - 1000, status: 'completed', lastSuccessAt: readAt - 500 });
  const ctx = {};
  recordSessionRead(ctx, sid, readAt);
  assert.equal(sessionCache.lastTurnFactsOf(ctx).get(sid).turn, undefined, '内存里此刻只有 readAt');
  const fact = lastTurnOf(ctx, sid);
  assert.equal(fact.turn, 5, '内存条目缺 turn 时必须把盘上事实合并进来');
  assert.equal(fact.readAt, readAt, '内存里的已读水位不能丢');
  assert.ok(sessionCache.lastSuccessAtOf(ctx, sid) > 0, '恢复事实时最近成功时刻也要补回');
});

test('重启后恢复跨轮失败账与最近成功清失败', () => {
  const t1 = PROCESS_STARTED_AT + 1000;
  const t2 = t1 + 1000;
  const failedSid = 'session-restart-failed-carry';
  const ctxA = {};
  recordLastTurn(ctxA, failedSid, { turn: 1, endedAt: t1, status: 'failed', code: 'E1', message: '炸了' });
  recordLastTurn(ctxA, failedSid, { turn: 2, endedAt: t2, status: 'incomplete' });
  const ctxB = {};
  const restored = lastTurnOf(ctxB, failedSid);
  assert.equal(restored.turn, 2);
  assert.equal(restored.failedTurns[0].turn, 1, '重启后跨轮失败账仍在');
  assert.equal(reminderOf(ctxB, 'phone', failedSid, restored, false).lastTurnError.code, 'E1');

  const okSid = 'session-restart-success-clears';
  const ctxC = {};
  recordLastTurn(ctxC, okSid, { turn: 1, endedAt: t1, status: 'failed', code: 'E1' });
  recordLastTurn(ctxC, okSid, { turn: 2, endedAt: t2, status: 'completed' });
  const ctxD = {};
  const restoredOk = lastTurnOf(ctxD, okSid);
  assert.equal(restoredOk.turn, 2);
  assert.ok(sessionCache.lastSuccessAtOf(ctxD, okSid) >= t2, '最近成功时刻从盘上恢复');
  assert.equal(reminderOf(ctxD, 'phone', okSid, restoredOk, false).lastTurnError, undefined,
    '重启后最近成功仍能清掉更早的失败');
});

test('删除会话清掉设备已读 / 最近成功 / 上一轮事实，三张表都有上限', () => {
  const ctx = {};
  const sid = 'session-cleanup-alerts';
  sessionCache.markDeviceRead(ctx, 'phone-a', sid, 5000);
  sessionCache.markLastSuccess(ctx, sid, 6000);
  sessionCache.setLastTurnFact(ctx, sid, { turn: 1, endedAt: 6000, status: 'completed' });
  sessionCache.rememberDeletedSessionIds(ctx, [sid]);
  assert.equal(sessionCache.deviceReadAtOf(ctx, 'phone-a', sid), 0);
  assert.equal(sessionCache.lastSuccessAtOf(ctx, sid), 0);
  assert.equal(sessionCache.lastTurnFactsOf(ctx).has(sid), false);

  const capped = {};
  for (let i = 0; i < 600; i += 1) {
    sessionCache.markDeviceRead(capped, 'phone-a', `cap-device-${i}`, 1000 + i);
    sessionCache.markLastSuccess(capped, `cap-success-${i}`, 1000 + i);
    sessionCache.setLastTurnFact(capped, `cap-turn-${i}`, { turn: 1, endedAt: 1000 + i, status: 'completed' });
  }
  assert.equal(sessionCache.lastTurnFactsOf(capped).size, 512, '上一轮事实表有上限');
  assert.equal(sessionCache.deviceReadAtOf(capped, 'phone-a', 'cap-device-0'), 0, '最旧的设备已读被淘汰');
  assert.ok(sessionCache.deviceReadAtOf(capped, 'phone-a', 'cap-device-599') > 0);
  assert.equal(sessionCache.lastSuccessAtOf(capped, 'cap-success-0'), 0, '最旧的最近成功被淘汰');
  assert.ok(sessionCache.lastSuccessAtOf(capped, 'cap-success-599') > 0);
});
