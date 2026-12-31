// 桌面切 Agent 后，普通监控须回源并保留新 Agent 的同号审批。
// 2026-12-26：补 0.3.x 兼容桥直接订 session/event 的 turn/end 用例（推送 + 收尾信号）。
// 2026-12-31：补提问卡建卡/结算唤醒长轮询与 scope 隔离的回归用例。
// 2026-12-25：补 turn/end 唤醒长轮询的用例，收尾信号按 turn + seq 幂等。
'use strict';

/**
 * 后台提醒的轻量视图（`/api/mobile/v1/monitor`）。
 *
 * 场景：安卓那条前台服务在 App 之外定时问「这一轮跑完了没有」。它此前问的是完整会话
 * 清单，而那份为画侧栏还要给最近的会话补「最后一条消息」预览 —— 预览是读 history，
 * 后台每 8 秒白读 20 次日志。这条视图只回状态位，且带 `?rev=`：稳态几十字节。
 *
 * 钉住的四件事：
 *   1. 回的形状里**没有**侧栏预览与排序用的字段（有就说明又走回了完整清单那条路）；
 *      只有「可能提醒」的那几条（含刚结束、已被别处读过的那几条）带一句可选的 `lastMessage`；
 *   2. 状态位变 → revision 变；没变 → `unchanged` 且不带 items；
 *   3. 稳态下**一次 history 都不读**；只有「刚跑完、结局还没定」的那条读一次；
 *   4. 归档的会话不进监控视图（否则会被为一条侧栏里根本没有的会话叫醒）。
 */

const { Readable } = require('node:stream');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 已读水位与上一轮事实都会落到 $DSH_HOME 的台账里：指到临时目录。不隔离的话，同一个进程里
// 前一条用例写的已读水位会串到后一条（`recordSessionRead` 之后 lastTurn 会带上 readAt），
// 也会往真实的家目录写东西。
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-monitor-'));
process.env.DSH_HOME = home;
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const { handleMonitor, turnEndedSignal } = require('../lib/mobile/monitor.js');
const { resetArchivedSessionIdsForTest } = require('../lib/mobile/session-flags.js');
const { recordLastTurn, recordSessionRead, lastTurnOf } = require('../lib/mobile/session-last-turn.js');
const { markDeviceRead, dropSessionListCache, sessionListProjectionOf } = require('../lib/mobile/session-cache.js');
const { applySessionListEvent } = require('../lib/mobile/session-list-snapshot.js');
const { rememberSessionPreview } = require('../lib/mobile/session-preview.js');
const { listSignal, createListSignal } = require('../lib/shared/list-signal.js');
const { sessionSignal, createSessionSignal } = require('../lib/shared/session-signal.js');
const { interactionSignal } = require('../lib/shared/interaction-signal.js');
const questions = require('../lib/mobile/questions.js');

const FUTURE = Date.now() + 100_000;
const FUTURE_1 = FUTURE + 1_000;
const FUTURE_2 = FUTURE + 2_000;

function makeReq(url, deviceKey) {
  const req = Readable.from([Buffer.from('{}')]);
  req.url = url;
  req.headers = deviceKey ? { 'x-dsh-device': deviceKey } : {};
  return req;
}

function makeRes() {
  const res = { status: null, body: null };
  res.writeHead = (status) => { res.status = status; };
  res.end = (payload) => { res.body = JSON.parse(payload); };
  return res;
}

/** 假宿主：清单与归档集合都是活对象，改它们等于宿主那边变了。 */
function makeCtx(items) {
  const state = {
    items,
    archivedSessionIds: [],
    listCalls: 0,
    historyCalls: 0,
    // 预览正文可改：用于钉「正文变了 revision 也要变」。
    historyRole: 'assistant',
    historyText: '这一轮跑完了，结果在这里。',
    historyFails: false,
    historyReason: { kind: 'completed' },
  };
  const ctx = {
    state,
    apiProxy: {
      sessions: {
        list: async () => {
          state.listCalls += 1;
          return { result: { ok: true, value: { items: state.items } } };
        },
        history: async () => {
          state.historyCalls += 1;
          if (state.historyFails) {
            return { result: { ok: false, error: { code: 'history-failed', message: '读不到历史' } } };
          }
          return {
            result: {
              ok: true,
              value: {
                events: [
                  { type: 'turn/start', seq: 1, time: FUTURE, data: { turn: 1 } },
                  {
                    type: 'assistant/message',
                    seq: 2,
                    time: FUTURE + 100,
                    data: {
                      turn: 1,
                      interrupted: false,
                      message: {
                        id: 'm1',
                        role: state.historyRole,
                        content: [{ type: 'text', text: state.historyText }],
                      },
                    },
                  },
                  { type: 'turn/end', seq: 3, time: FUTURE + 200, data: { turn: 1, reason: state.historyReason } },
                ],
              },
            },
          };
        },
      },
      workspace: {
        list: async () => ({ result: { ok: true, value: { items: [], archivedSessionIds: state.archivedSessionIds } } }),
      },
    },
  };
  return ctx;
}

function session(id, over = {}) {
  return {
    sessionId: id,
    running: false,
    blank: false,
    updatedAt: 1_000,
    projections: { values: { title: id } },
    ...over,
  };
}

async function get(ctx, url, deviceKey) {
  const res = makeRes();
  await handleMonitor(ctx, makeReq(url, deviceKey), res);
  assert.equal(res.status, 200, `${url} 应返回 200，实际 ${res.status}：${JSON.stringify(res.body)}`);
  return res.body;
}

async function waitUntil(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) return Boolean(predicate());
    await new Promise((resolve) => setImmediate(resolve));
  }
  return true;
}

/** 宿主摘要变了：模拟摘要帧 / 推送把全局清单投影失效，下一次监控读会重建它。 */
function hostSessionsChanged(ctx, items) {
  ctx.state.items = items;
  dropSessionListCache(ctx);
}

const URL_ = '/api/mobile/v1/monitor';

test('只回状态位：没有预览、没有 updatedAt、没有 cwd', async () => {
  const ctx = makeCtx([session('s1')]);
  const body = await get(ctx, URL_);
  assert.equal(body.ok, true);
  assert.equal(body.items.length, 1);
  const item = body.items[0];
  // `pendingCard` 恒在：原生靠这一格判「这台宿主认不认识待处理卡片」（见 monitor.js）。
  assert.deepEqual(Object.keys(item).sort(), ['completed', 'pendingCard', 'running', 'sessionId', 'title', 'workspaceId']);
  assert.equal(item.workspaceId, '', '工作区解析不到时给空串（Exact 匹配，不猜）');
  assert.equal(item.pendingCard, null, '没有挂起时显式 null，不是「不知道」');
  assert.equal(item.running, false);
  assert.equal(item.completed, false);
  // 完整清单那条路会为它读一次 history 补预览；监控视图常态下一次都不读。
  assert.equal(ctx.state.historyCalls, 0);
});

test('状态位没变 → unchanged 且不带 items', async () => {
  const ctx = makeCtx([session('s1'), session('s2', { running: true })]);
  const first = await get(ctx, URL_);
  assert.equal(typeof first.revision, 'string');
  assert.ok(first.revision.length > 0);
  const second = await get(ctx, `${URL_}?rev=${encodeURIComponent(first.revision)}`);
  assert.equal(second.unchanged, true);
  assert.equal(second.items, undefined);
  assert.equal(second.revision, first.revision);
});

test('状态位变了 → revision 变、照常回 items', async () => {
  const ctx = makeCtx([session('s1')]);
  const first = await get(ctx, URL_);
  hostSessionsChanged(ctx, [session('s1', { running: true })]);
  const second = await get(ctx, `${URL_}?rev=${encodeURIComponent(first.revision)}`);
  assert.notEqual(second.unchanged, true);
  assert.equal(second.items.length, 1);
  assert.equal(second.items[0].running, true);
  assert.notEqual(second.revision, first.revision);
});

test('刚跑完的那一条读一次 history 折出完成态，之后不再读', async () => {
  const ctx = makeCtx([session('s1', { running: true, updatedAt: 2_000 })]);
  const running = await get(ctx, URL_);
  assert.equal(running.items[0].running, true);
  assert.equal(ctx.state.historyCalls, 0, '有人正在跑的时候不该去读历史');

  // 宿主说它不在跑了，而完成态还没定 → 这一轮去读一次。
  hostSessionsChanged(ctx, [session('s1', { running: false, updatedAt: 3_000 })]);
  const done = await get(ctx, `${URL_}?rev=${encodeURIComponent(running.revision)}`);
  assert.equal(ctx.state.historyCalls, 1);
  assert.equal(done.items[0].completed, true);
  assert.notEqual(done.revision, running.revision);

  // 结局已定 → 回到零读取，且指纹不再变。
  const settled = await get(ctx, `${URL_}?rev=${encodeURIComponent(done.revision)}`);
  assert.equal(ctx.state.historyCalls, 1);
  assert.equal(settled.unchanged, true);
});

test('完成看上一轮事实：预览缓存命中（events 为空）也能报完成', async () => {
  // 真机根因（2026-10-25）：`state.completed` 只在「这次真读回 history」时才折得出来，
  // 而宿主的镜像推送每 500ms 就把同一份预览按新指纹写进缓存 —— 监控这一侧永远命中缓存、
  // 永远折不出来，后台一条完成提醒都不响。现在完成/失败改由上一轮事实（turn/end 当场
  // 记下）来算，这条路不经过预览缓存。
  const ctx = makeCtx([session('s1', { running: true, updatedAt: 2_000 })]);
  const running = await get(ctx, URL_);
  assert.equal(running.items[0].completed, false);

  hostSessionsChanged(ctx, [session('s1', { running: false, updatedAt: 3_000 })]);
  recordLastTurn(ctx, 's1', { turn: 1, endedAt: FUTURE, status: 'completed' });
  const done = await get(ctx, `${URL_}?rev=${encodeURIComponent(running.revision)}`);
  assert.equal(done.items[0].completed, true);
});

test('把上一轮事实透给原生（按轮次判完成用）', async () => {
  const ctx = makeCtx([session('s1', { running: false, updatedAt: 2_000 })]);
  recordLastTurn(ctx, 's1', { turn: 3, endedAt: FUTURE, status: 'completed' });
  const body = await get(ctx, URL_);
  assert.equal(body.items[0].lastTurn.turn, 3);
  assert.equal(body.items[0].lastTurn.status, 'completed');
});

test('把「这一轮读没读过」透给原生：桌面点开之后手机上的提醒要能自己消失', async () => {
  // 用户口径：在电脑上把那条对话点开看过了，手机上那条推送也该跟着消失。
  // 桌面点开只推进**与设备无关**的已读水位（`recordSessionRead`），不动这台设备的
  // `clearedAt` —— 所以后台提醒要撤掉「别人已经看过的这一轮」时，只能看这一格。
  const ctx = makeCtx([session('s1', { updatedAt: 2_000 })]);
  recordLastTurn(ctx, 's1', { turn: 3, endedAt: FUTURE, status: 'completed' });
  const before = await get(ctx, URL_);
  assert.equal(before.items[0].lastTurn.readAt, undefined, '没人读过时这一格不出现');
  recordSessionRead(ctx, 's1', FUTURE_1);
  // 水位进指纹：不进去的话手机那边条件刷新永远拿到 unchanged，这个变化永远送不到。
  const after = await get(ctx, `${URL_}?rev=${encodeURIComponent(before.revision)}`);
  assert.notEqual(after.unchanged, true);
  assert.equal(after.items[0].lastTurn.readAt, FUTURE_1);
});

test('可能提醒的那几条带 lastMessage，且形状只有 role/text', async () => {
  const ctx = makeCtx([
    session('done', { updatedAt: 2_000 }),
    session('failed', { updatedAt: 2_100 }),
    session('waiting', { updatedAt: 2_200, pendingInteraction: 'question' }),
  ]);
  recordLastTurn(ctx, 'done', { turn: 1, endedAt: FUTURE, status: 'completed' });
  recordLastTurn(ctx, 'failed', { turn: 1, endedAt: FUTURE, status: 'failed', code: 'turn-failed', message: '崩了' });
  const body = await get(ctx, URL_);
  const byId = new Map(body.items.map((item) => [item.sessionId, item]));
  assert.equal(byId.get('done').completed, true);
  assert.equal(byId.get('failed').lastTurnError.code, 'turn-failed');
  assert.equal(byId.get('waiting').pendingInteraction, 'question');
  for (const id of ['done', 'failed', 'waiting']) {
    assert.deepEqual(byId.get(id).lastMessage, {
      role: 'assistant',
      text: '这一轮跑完了，结果在这里。',
    });
    assert.equal(byId.get(id).lastMessage.at, undefined, '与 /sessions 的 lastMessage 不同：不带 at');
  }
});

test('普通在跑的条目不带 lastMessage，也不读 history', async () => {
  const ctx = makeCtx([session('s1', { running: true, updatedAt: 2_000 })]);
  const body = await get(ctx, URL_);
  assert.equal(body.items[0].running, true);
  assert.equal('lastMessage' in body.items[0], false);
  assert.equal(ctx.state.historyCalls, 0);
});

test('lastMessage 进 revision：状态位没变但正文变了，rev 也要变', async () => {
  const ctx = makeCtx([session('s1', { updatedAt: 2_000 })]);
  recordLastTurn(ctx, 's1', { turn: 1, endedAt: FUTURE, status: 'completed' });
  const first = await get(ctx, URL_);
  assert.equal(first.items[0].lastMessage.text, '这一轮跑完了，结果在这里。');

  ctx.state.historyText = '换了一句新结果。';
  hostSessionsChanged(ctx, [session('s1', { updatedAt: 3_000 })]);
  const second = await get(ctx, `${URL_}?rev=${encodeURIComponent(first.revision)}`);
  assert.notEqual(second.unchanged, true);
  assert.equal(second.items[0].lastMessage.text, '换了一句新结果。');
  assert.notEqual(second.revision, first.revision, '正文变了却没进指纹，手机不会被唤醒');
});

test('拿不到预览时整个 lastMessage 字段不出现', async () => {
  const ctx = makeCtx([session('s1', { updatedAt: 2_000 })]);
  recordLastTurn(ctx, 's1', { turn: 1, endedAt: FUTURE, status: 'completed' });
  ctx.state.historyFails = true;
  const body = await get(ctx, URL_);
  assert.equal(body.items[0].completed, true);
  assert.equal('lastMessage' in body.items[0], false);
  assert.equal(ctx.state.historyCalls, 1);
});

test('最后一句是用户说的就不带 lastMessage', async () => {
  const ctx = makeCtx([session('s1', { updatedAt: 2_000 })]);
  recordLastTurn(ctx, 's1', { turn: 1, endedAt: FUTURE, status: 'completed' });
  ctx.state.historyRole = 'user';
  const body = await get(ctx, URL_);
  assert.equal(body.items[0].completed, true);
  assert.equal('lastMessage' in body.items[0], false);
});

test('读过之后结束的那一轮不再算提醒（已读水位仍然生效）', async () => {
  const ctx = makeCtx([session('s1', { running: false, updatedAt: 2_000 })]);
  await get(ctx, URL_);
  // 这台设备在 6000 读过，而这一轮 5000 就结束了 —— 不该再亮。
  markDeviceRead(ctx, 'legacy', 's1', FUTURE_1);
  recordLastTurn(ctx, 's1', { turn: 1, endedAt: FUTURE, status: 'completed' });
  const body = await get(ctx, URL_);
  assert.equal(body.items[0].completed, false);
});

test('刚结束的轮次被电脑读过，仍带 lastMessage 给后台通知正文', async () => {
  // 用独立会话号：同一进程里的上一份台账可能还留着更晚的结束时刻，会把这一笔挡掉。
  const sid = 'read-recent';
  const ctx = makeCtx([session(sid, { running: false, updatedAt: 2_000 })]);
  const endedAt = Date.now() - 1_000;
  recordLastTurn(ctx, sid, { turn: 1, endedAt, status: 'completed' });
  // 桌面已经点开：这台手机的 completed 翻成 false，但轮次仍然要为它弹一条完成提醒。
  recordSessionRead(ctx, sid, Date.now());
  const body = await get(ctx, URL_);
  assert.equal(body.items[0].completed, false);
  assert.deepEqual(body.items[0].lastMessage, {
    role: 'assistant',
    text: '这一轮跑完了，结果在这里。',
  });
});

test('久远的已读完成不再补 lastMessage（不白读历史）', async () => {
  const sid = 'read-old';
  const ctx = makeCtx([session(sid, { running: false, updatedAt: 2_000 })]);
  const endedAt = Date.now() - 11 * 60 * 1000;
  recordLastTurn(ctx, sid, { turn: 1, endedAt, status: 'completed' });
  recordSessionRead(ctx, sid, Date.now());
  const body = await get(ctx, URL_);
  assert.equal(body.items[0].completed, false);
  assert.equal('lastMessage' in body.items[0], false);
});

test('子代理会话不进监控视图（后台不该为内部执行单元弹提醒）', async () => {
  const ctx = makeCtx([
    session('s1'),
    session('sub', { origin: 'subagent', running: true, updatedAt: 2_000 }),
  ]);
  const body = await get(ctx, URL_);
  assert.equal(body.items.length, 1);
  assert.equal(body.items[0].sessionId, 's1');
});

test('归档会话不进监控视图', async () => {
  const ctx = makeCtx([session('s1'), session('s2', { running: true })]);
  ctx.state.archivedSessionIds = ['s2'];
  const body = await get(ctx, URL_);
  assert.deepEqual(body.items.map((i) => i.sessionId), ['s1']);
});

test('普通监控在桌面切换 Agent 后重新读取，同号的归档不遮住新审批', async () => {
  const ctx = makeCtx([session('shared', { archived: true })]);
  let agent = 'a';
  ctx.currentAgentInfo = () => ({ id: agent });
  ctx.state.archivedSessionIds = ['shared'];
  assert.deepEqual((await get(ctx, URL_)).items, []);
  agent = 'b';
  const card = { type: 'approval/request', rpcId: 'approval-b', sessionId: 'shared' };
  ctx.state.items = [session('shared', { pendingInteraction: 'approval', pendingCard: card })];
  const next = await get(ctx, URL_);
  assert.equal(ctx.state.listCalls, 2);
  assert.deepEqual(next.items.map(item => item.sessionId), ['shared']);
  assert.equal(next.items[0].pendingInteraction, 'approval');
  assert.deepEqual(next.items[0].pendingCard, card);
});

/**
 * 读不到归档集合时**不能**当成「什么都没归档」。
 *
 * 这条视图的判据是「会话还在不在清单里」。按空集合画，已归档的会话会重新进清单 —— 原生
 * 刚因为它消失而清了基线，于是它成了「第一次见到」，只要那一轮结束在十分钟内就再响一遍。
 * 所以沿用上一次真正读到的归档集合。别改成回 5xx：那条 RPC 在 0.2.0 宿主要现开
 * `workspace.follow` 取首帧，失败率不低，每失败一拍就让后台提醒整条哑掉更糟。
 */
test('读不到归档集合时沿用上一次读到的那份（别让已归档会话重新进清单）', async () => {
  resetArchivedSessionIdsForTest();
  const ctx = makeCtx([session('s1'), session('s2')]);
  ctx.state.archivedSessionIds = ['s2'];
  const first = await get(ctx, URL_);
  assert.deepEqual(first.items.map((i) => i.sessionId), ['s1']);

  // 宿主那条 RPC 抖一下：集合读不到了。
  ctx.apiProxy.workspace.list = async () => { throw new Error('workspace.list exploded'); };
  const second = await get(ctx, URL_);
  assert.deepEqual(second.items.map((i) => i.sessionId), ['s1'],
    '读不到归档集合时把已归档的会话放回清单 = 后台再为它响一声');

  // 读回来之后跟着新的账走：取消归档的那条要重新出现。
  ctx.apiProxy.workspace.list = async () => ({ result: { ok: true, value: { items: [], archivedSessionIds: [] } } });
  const third = await get(ctx, URL_);
  assert.deepEqual(third.items.map((i) => i.sessionId).sort(), ['s1', 's2']);
  resetArchivedSessionIdsForTest();
});

test('一本归档账都没有（进程刚起来就问不到）时退回空集合，不凭空造提醒', async () => {
  resetArchivedSessionIdsForTest();
  const ctx = makeCtx([session('s1')]);
  ctx.apiProxy.workspace.list = async () => { throw new Error('workspace.list exploded'); };
  const body = await get(ctx, URL_);
  // 空集合只是「不知道」；首拍原生还没有基线，见到什么也只建基线、不提醒。
  assert.deepEqual(body.items.map((i) => i.sessionId), ['s1']);
  resetArchivedSessionIdsForTest();
});

test('归档集合以 Set 形态给过来也要认（否则那类宿主上归档过滤恒失效）', async () => {
  resetArchivedSessionIdsForTest();
  const ctx = makeCtx([session('s1'), session('s2')]);
  ctx.apiProxy.workspace.list = async () => ({
    result: { ok: true, value: { items: [], archivedSessionIds: new Set(['s2']), pinnedSessionIds: [] } },
  });
  const body = await get(ctx, URL_);
  assert.deepEqual(body.items.map((i) => i.sessionId), ['s1']);
  resetArchivedSessionIdsForTest();
});

test('清单顺序换过不算变化（指纹按 id 排过）', async () => {
  const ctx = makeCtx([session('b'), session('a')]);
  const first = await get(ctx, URL_);
  ctx.state.items = [session('a'), session('b')];
  const second = await get(ctx, `${URL_}?rev=${encodeURIComponent(first.revision)}`);
  assert.equal(second.unchanged, true, '宿主按 updatedAt 重排会让指纹每轮都变 —— 排序是必须的');
});

test('宿主列表形状不对 → 5xx（别拿空清单清掉原生基线）', async () => {
  const ctx = makeCtx([]);
  ctx.apiProxy.sessions.list = async () => ({ result: { ok: true, value: {} } });
  const res = makeRes();
  await handleMonitor(ctx, makeReq(URL_), res);
  assert.equal(res.status, 500);
  assert.equal(res.body.ok, false);
});

/*
 * 挂起等待（`?wait=`）：安卓后台服务靠它实时拿到「这一轮跑完了」。
 *
 * 钉住三件事：状态位没变时这一发**不回**（否则就成了换地方的轮询）；有变化时**立刻**回，
 * 不用等满；没有 rev 时一律立刻回（那是「给我完整状态」，不是「等变化」）。
 */

test('带 wait 且状态位没变 → 挂到有变化才回，且立刻回', async () => {
  const ctx = makeCtx([session('s1')]);
  const first = await get(ctx, URL_);
  const url = `${URL_}?rev=${encodeURIComponent(first.revision)}&wait=10`;

  let resolved = false;
  const pending = get(ctx, url).then((body) => { resolved = true; return body; });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(resolved, false, '状态位没变，这一发不能被立刻回掉');

  hostSessionsChanged(ctx, [session('s1', { running: true })]);
  listSignal.bump(`test-${Date.now()}`);
  const body = await pending;
  assert.equal(body.unchanged, undefined);
  assert.equal(body.items[0].running, true);
});

test('会话水位涨了也能唤醒（正文变化不一定改清单）', async () => {
  const ctx = makeCtx([session('s1')]);
  const first = await get(ctx, URL_);
  const url = `${URL_}?rev=${encodeURIComponent(first.revision)}&wait=10`;

  let resolved = false;
  const pending = get(ctx, url).then((body) => { resolved = true; return body; });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(resolved, false);

  ctx.state.historyCalls = 0;
  sessionSignal.bump('s1', 7);
  const body = await pending;
  assert.equal(body.unchanged, true, '醒来先如实回一次，手机自己再挂');
});

test('带 sessionId 的长轮询只被自己那条 turn/end 唤醒', async () => {
  // 对话页对账只关心自己那条会话；别的会话（含子代理）收尾不该把它白叫起来重算一遍。
  // 两条都在跑：不走「空闲补读 history」那条慢路径，用例只测唤醒范围。
  const ctx = makeCtx([session('wake-a', { running: true, updatedAt: 2_000 }), session('wake-b', { running: true, updatedAt: 2_100 })]);
  turnEndedSignal.reset();
  const baseA = await get(ctx, `${URL_}?sessionId=wake-a`);
  const baseB = await get(ctx, `${URL_}?sessionId=wake-b`);
  let aDone = false;
  let bDone = false;
  /** 等到响应头写出去 = waitForChange 已经挂上，避免用例在订阅前就 bump。 */
  const waitingReq = (rev, over) => {
    const res = makeRes();
    let markReady = () => {};
    const ready = new Promise((resolve) => { markReady = resolve; });
    res.writeHead = (status) => { res.status = status; markReady(); };
    const req = makeReq(`${URL_}?sessionId=${over}&rev=${encodeURIComponent(rev)}&wait=20`);
    return { ready, promise: handleMonitor(ctx, req, res) };
  };
  const a = waitingReq(baseA.revision, 'wake-a');
  const b = waitingReq(baseB.revision, 'wake-b');
  const pendingA = a.promise.then((body) => { aDone = true; return body; });
  const pendingB = b.promise.then((body) => { bDone = true; return body; });
  try {
    await Promise.all([a.ready, b.ready]);
    assert.equal(aDone, false, '没变化时 A 应挂住');
    assert.equal(bDone, false, '没变化时 B 应挂住');

    turnEndedSignal.bump('wake-a', 1, 1);
    await pendingA;
    assert.equal(aDone, true, 'A 的收尾应唤醒 A');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(bDone, false, 'A 的收尾不许唤醒 scope B');

    turnEndedSignal.bump('wake-b', 1, 1);
    await pendingB;
    assert.equal(bDone, true, 'B 的收尾应唤醒 B');
  } finally {
    turnEndedSignal.reset();
  }
});

test('挂满就回，不留一个转不停的请求', async () => {
  const ctx = makeCtx([session('s1')]);
  const first = await get(ctx, URL_);
  const started = Date.now();
  const body = await get(ctx, `${URL_}?rev=${encodeURIComponent(first.revision)}&wait=0.05`);
  assert.equal(body.unchanged, true);
  assert.ok(Date.now() - started >= 40, '没到时间就回了说明根本没挂');
});

test('没有 rev 时不挂：那是「给我完整状态」', async () => {
  const ctx = makeCtx([session('s1')]);
  const started = Date.now();
  const body = await get(ctx, `${URL_}?wait=5`);
  assert.equal(body.items.length, 1);
  assert.ok(Date.now() - started < 1_000);
});

test('变化已经发生过的这一发不挂（rev 对不上就直接回新状态）', async () => {
  const ctx = makeCtx([session('s1')]);
  const first = await get(ctx, URL_);
  hostSessionsChanged(ctx, [session('s1', { running: true })]);
  const started = Date.now();
  const body = await get(ctx, `${URL_}?rev=${encodeURIComponent(first.revision)}&wait=5`);
  assert.equal(body.unchanged, undefined);
  assert.equal(body.items[0].running, true);
  assert.ok(Date.now() - started < 1_000);
});

/**
 * 回前台那张卡：`pendingCard` 必须跟着待处理的那条一起回。
 *
 * 真机现场：从后台滑回前台，侧栏已经显示「需要人工介入」，对话页里那张卡却没出来，
 * 得切一次会话才出现 —— 因为卡片在手机上只有一条来路：实时流重新接上时插件的补发。
 * 那次重连一旦落空（退避中、宿主把流收了、网络还没被采纳），卡就缺到下次重进对话。
 * 现在后台轮询顺手把卡本身带回去，回前台问原生取，纯本地、不必等网络。
 */
function installPendingQuestion(sessionId) {
  questions.resetForTest();
  const listeners = [];
  const ctx = {
    apiProxy: { respond: async () => ({ accepted: false }) },
    on(name, listener) { listeners.push({ name, listener }); return () => {}; },
  };
  questions.installQuestionBridge(ctx);
  const hook = listeners.find((entry) => entry.name === 'user-questions/request');
  // 阻塞式提问：钩子会一直等答案，这里刻意不 await 它。
  void hook.listener({
    questions: [{ id: 'q1', question: '用哪个端口？', options: [{ label: '8787' }] }],
    agent: { session: { id: sessionId } },
  }, () => new Promise(() => {}));
  return () => questions.resetForTest();
}

test('待处理的那条把卡片本身也带上（回前台不必等流重连）', async () => {
  const ctx = makeCtx([session('waiting', { updatedAt: 2_200 }), session('idle', { updatedAt: 2_100 })]);
  const cleanup = installPendingQuestion('waiting');
  try {
    const body = await get(ctx, URL_);
    const byId = new Map(body.items.map((item) => [item.sessionId, item]));
    assert.equal(byId.get('waiting').pendingInteraction, 'question');
    const card = byId.get('waiting').pendingCard;
    assert.equal(card.type, 'question/requested');
    assert.match(card.rpcId, /^m-/, '没有帧级 rpcId 的卡点了必然是 409');
    assert.equal(card.questions[0].id, 'q1');
    assert.equal(byId.get('idle').pendingCard, null, '没挂起的条目写 null：那是「看过了、没有」');

    // 卡进不进指纹：同一份内容必须仍算「没变」，否则原生每拍都被唤醒重推。
    const again = await get(ctx, `${URL_}?rev=${encodeURIComponent(body.revision)}`);
    assert.equal(again.unchanged, true);
  } finally {
    cleanup();
  }
});

/**
 * 提问卡建卡 / 结算（`questions.js`）既不改清单也不涨正文水位，原有三条总线都不会响，
 * 安卓后台的 20 秒长轮询只能干等。这里沿用 503-510 挂起姿势，真装提问桥、真走
 * handleQuestionRespond，钉住建卡与结算都立刻唤醒；另有两条会话的 scope 隔离。
 */
function waitingMonitor(ctx, rev, scopeSessionId = null) {
  const res = makeRes();
  let markReady = () => {};
  const ready = new Promise((resolve) => { markReady = resolve; });
  res.writeHead = (status) => { res.status = status; markReady(); };
  const scope = scopeSessionId ? '&sessionId=' + scopeSessionId : '';
  const req = makeReq(`${URL_}?rev=${encodeURIComponent(rev)}&wait=20${scope}`);
  return { ready, promise: handleMonitor(ctx, req, res).then(() => res.body) };
}

test('提问卡建卡立刻唤醒 monitor 长轮询', async () => {
  const ctx = makeCtx([session('ask-create', { updatedAt: 2_200 })]);
  const base = await get(ctx, URL_);
  const w = waitingMonitor(ctx, base.revision);
  let done = false;
  const pending = w.promise.then((body) => { done = true; return body; });
  let cleanup = () => {};
  try {
    await w.ready;
    assert.equal(done, false, '建卡前没变化，这一发应挂住');
    const started = Date.now();
    cleanup = installPendingQuestion('ask-create');
    const body = await pending;
    assert.equal(done, true, '建卡应立刻唤醒长轮询，不必等满 20 秒');
    assert.ok(Date.now() - started < 2_000, '建卡唤醒必须及时，不能靠 20 秒超时蒙混');
    const item = body.items.find((entry) => entry.sessionId === 'ask-create');
    assert.equal(item.pendingInteraction, 'question', '醒来带回刚建好的卡');
    assert.match(item.pendingCard.rpcId, /^m-/);
  } finally {
    cleanup();
    interactionSignal.reset();
  }
});

test('真 handleQuestionRespond 结算立刻唤醒 monitor 长轮询', async () => {
  const ctx = makeCtx([session('ask-settle', { updatedAt: 2_200 })]);
  const cleanup = installPendingQuestion('ask-settle');
  try {
    const withCard = await get(ctx, URL_);
    const card = withCard.items.find((entry) => entry.sessionId === 'ask-settle').pendingCard;
    assert.ok(card, '先有挂起的卡才能谈结算唤醒');
    const w = waitingMonitor(ctx, withCard.revision);
    let done = false;
    const pending = w.promise.then((body) => { done = true; return body; });
    await w.ready;
    assert.equal(done, false, '结算前没变化，这一发应挂住');

    const req = makeReq('');
    req.body = {
      rpcId: card.rpcId,
      sessionId: 'ask-settle',
      answer: { answers: [{ id: 'q1', selected: ['8787'] }] },
    };
    const respondRes = makeRes();
    const started = Date.now();
    await questions.handleQuestionRespond({ apiProxy: { respond: async () => ({ accepted: false }) } }, req, respondRes);
    assert.equal(respondRes.body.accepted, true, '真回答已被结算');

    const body = await pending;
    assert.equal(done, true, '结算应立刻唤醒长轮询，不必等满 20 秒');
    assert.ok(Date.now() - started < 2_000, '结算唤醒必须及时，不能靠 20 秒超时蒙混');
    const item = body.items.find((entry) => entry.sessionId === 'ask-settle');
    assert.equal(item.pendingCard, null, '醒来带回卡已收掉');
  } finally {
    cleanup();
    interactionSignal.reset();
  }
});

test('交互信号唤醒按 sessionId 隔离两条会话', async () => {
  const ctx = makeCtx([session('scope-a', { running: true, updatedAt: 2_000 }), session('scope-b', { running: true, updatedAt: 2_100 })]);
  const baseA = await get(ctx, `${URL_}?sessionId=scope-a`);
  const baseB = await get(ctx, `${URL_}?sessionId=scope-b`);
  const a = waitingMonitor(ctx, baseA.revision, 'scope-a');
  const b = waitingMonitor(ctx, baseB.revision, 'scope-b');
  let aDone = false;
  let bDone = false;
  const pendingA = a.promise.then((body) => { aDone = true; return body; });
  const pendingB = b.promise.then((body) => { bDone = true; return body; });
  try {
    await Promise.all([a.ready, b.ready]);
    interactionSignal.bump('scope-a');
    await pendingA;
    assert.equal(aDone, true, 'A 的交互应唤醒 A');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(bDone, false, 'A 的交互不许唤醒 scope B');

    interactionSignal.bump('scope-b');
    await pendingB;
    assert.equal(bDone, true, 'B 的交互应唤醒 B');
  } finally {
    interactionSignal.reset();
  }
});

/**
 * 桌面连接器在摘要里把标记和卡一起给：`pendingInteraction` 是它算的，`pendingCard` 是实时流
 * 推的那一帧（一字不差）。从前只要摘要带了标记，`pendingCardOf` 就一律回 undefined，桌面模式
 * 下 `/monitor` 只说「有待处理」却没有卡可给，App 回前台反而把上一张卡撤掉。
 */
test('摘要自带 pendingInteraction + pendingCard 时原样带回宿主的卡', async () => {
  const hostCard = {
    type: 'question/requested',
    rpcId: 'host-frame-1',
    sessionId: 'desktop-waiting',
    questions: [{ id: 'q1', question: '用哪个端口？', options: [{ label: '8787' }] }],
  };
  const ctx = makeCtx([session('desktop-waiting', {
    updatedAt: 2_200,
    pendingInteraction: 'question',
    pendingCard: hostCard,
  })]);
  // 同一会话上还挂着一张本进程的桥卡：以宿主给的那张为准，不能换成桥自己拼的帧。
  const cleanup = installPendingQuestion('desktop-waiting');
  try {
    const body = await get(ctx, URL_);
    const item = body.items[0];
    assert.equal(item.pendingInteraction, 'question');
    assert.deepEqual(item.pendingCard, hostCard);

    // 宿主给的卡同样进指纹：同一份内容必须仍算「没变」。
    const again = await get(ctx, `${URL_}?rev=${encodeURIComponent(body.revision)}`);
    assert.equal(again.unchanged, true);
  } finally {
    cleanup();
  }
});

test('只有 pendingInteraction、没有卡时不出 pendingCard（缺字段＝不知道）', async () => {
  const ctx = makeCtx([session('desktop-pending', { updatedAt: 2_300, pendingInteraction: 'plan-review' })]);
  const body = await get(ctx, URL_);
  const item = body.items[0];
  assert.equal(item.pendingInteraction, 'plan-review');
  assert.equal('pendingCard' in item, false, '没有卡就不出字段，别编一张，也别写成「没有」');
});

test('离线期间跑坏过的那几轮随 lastTurn 下发（失败→未完成仍保留，读过或成功后清掉）', async () => {
  // 2026-12-15 需求变更：统一按设备已读水位 + 最近成功时刻 + 本进程起点过滤；失败→未完成
  // 之间跨轮保留，遇到下一次成功收尾或读过就清掉（旧断言把成功后的失败账也留下，已改口径）。
  // 事实表只留最新一轮，所以失败另记一笔失败账（recent-failures.js），随 lastTurn 下发。
  // 用独立的会话 id：同一个进程里前面的用例会写下已读水位，共用 s1 会把它串过来。
  const sid = 's-backlog';
  const ctx = makeCtx([session(sid, { updatedAt: 2_000 })]);
  // 这个假宿主的 history 永远回第 1 轮「完成」—— 这里要钉的是「失败账跟着事实一起下发」，
  // 所以让 history 读不到（真实里那几条读不到时同样走这条）。
  ctx.state.historyFails = true;
  recordLastTurn(ctx, sid, { turn: 1, endedAt: FUTURE, status: 'failed', code: 'E1', message: '炸了' });
  recordLastTurn(ctx, sid, { turn: 2, endedAt: FUTURE_1, status: 'incomplete' });
  const body = await get(ctx, URL_);
  assert.equal(body.items[0].lastTurn.status, 'incomplete', '最新一轮照旧是未完成');
  assert.deepEqual(
    body.items[0].lastTurn.failedTurns.map((item) => item.turn),
    [1],
    '未完成不算成功收尾，中间那次失败要一起带上',
  );
  assert.equal(body.items[0].lastTurn.failedTurns[0].code, 'E1');

  // 读过之后不再带：那一轮已经有人看过了。
  recordSessionRead(ctx, sid, FUTURE_2);
  const after = await get(ctx, URL_);
  assert.equal(after.items[0].lastTurn.failedTurns, undefined, '读过的那几轮不该再补');
});

test('按会话收窄：只回那一条，台账照旧按整份清单推进', async () => {
  // 对话页「这张卡还在不在」的对账只关心自己那一条（`?sessionId=`）：整台电脑的会话状态
  // 为了一格卡搬一遍不划算。但**完成态台账不许被这次收窄影响** —— 收窄放在状态机之后。
  const ctx = makeCtx([
    session('scope-a', { running: true, updatedAt: 2_000 }),
    session('other-b', { running: true, updatedAt: 2_100 }),
  ]);
  const full = await get(ctx, URL_);
  assert.equal(full.items.length, 2);

  const scoped = await get(ctx, `${URL_}?sessionId=scope-a`);
  assert.deepEqual(scoped.items.map((item) => item.sessionId), ['scope-a']);
  assert.notEqual(scoped.revision, full.revision, '收窄之后指纹只代表这一条');

  // 另一条会话离开清单：整份视图照旧按它推进台账（不因为一次收窄的请求被清掉）。
  ctx.state.items = [session('scope-a', { running: true, updatedAt: 2_000 })];
  const after = await get(ctx, `${URL_}?sessionId=scope-a`);
  assert.deepEqual(after.items.map((item) => item.sessionId), ['scope-a']);

  // 收窄到一条不存在的会话：回空列表而不是 404（「这条不在了」由调用方按清单判）。
  const gone = await get(ctx, `${URL_}?sessionId=not-there`);
  assert.deepEqual(gone.items, []);
});


test('最近成功收尾清掉更早的失败账：failedTurns 与 lastTurnError 一起消失', async () => {
  const sid = 's-success-clears';
  const ctx = makeCtx([session(sid, { updatedAt: 2_000 })]);
  ctx.state.historyFails = true;
  recordLastTurn(ctx, sid, { turn: 1, endedAt: FUTURE, status: 'failed', code: 'E1', message: '炸了' });
  assert.equal((await get(ctx, URL_)).items[0].lastTurnError.code, 'E1');
  recordLastTurn(ctx, sid, { turn: 2, endedAt: FUTURE_2, status: 'completed' });
  const body = await get(ctx, URL_);
  assert.equal(body.items[0].lastTurn.failedTurns, undefined, '成功收尾压过更早的失败');
  assert.equal(body.items[0].lastTurnError, undefined);
});

test('monitor 按请求设备的已读水位判定：这台读过的那一轮另一台仍提醒', async () => {
  const sid = 's-device-scope';
  const ctx = makeCtx([session(sid, { updatedAt: 2_000 })]);
  recordLastTurn(ctx, sid, { turn: 3, endedAt: FUTURE, status: 'completed' });
  const before = await get(ctx, URL_, 'phone-a');
  assert.equal(before.items[0].completed, true);
  markDeviceRead(ctx, 'phone-a', sid, FUTURE_1);
  const phoneA = await get(ctx, `${URL_}?rev=${encodeURIComponent(before.revision)}`, 'phone-a');
  assert.equal(phoneA.items[0].completed, false, '这台手机读过了，不再提醒');
  const phoneB = await get(ctx, URL_, 'phone-b');
  assert.equal(phoneB.items[0].completed, true, '另一台手机没读过，照旧提醒');

  // 失败账同样按设备水位过滤：一台读过不吞另一台的失败提醒。
  const fSid = 's-device-scope-failed';
  hostSessionsChanged(ctx, [session(fSid, { updatedAt: 2_000 }), ...ctx.state.items]);
  recordLastTurn(ctx, fSid, { turn: 4, endedAt: FUTURE_1, status: 'failed', code: 'E2', message: '又炸了' });
  markDeviceRead(ctx, 'phone-a', fSid, FUTURE_2);
  const failedA = await get(ctx, URL_, 'phone-a');
  const rowA = failedA.items.find((item) => item.sessionId === fSid);
  assert.equal(rowA.lastTurnError, undefined);
  assert.equal(rowA.lastTurn.failedTurns, undefined);
  const failedB = await get(ctx, URL_, 'phone-b');
  const rowB = failedB.items.find((item) => item.sessionId === fSid);
  assert.equal(rowB.lastTurnError.code, 'E2');
  assert.deepEqual(rowB.lastTurn.failedTurns.map((item) => item.turn), [4]);
});

test('镜像喂过预览缓存后，monitor 仍强制真实读历史补出完成事实', async () => {
  const sid = 's-mirror-preview';
  const ctx = makeCtx([session(sid, { running: true, updatedAt: 2_000 })]);
  const running = await get(ctx, URL_);
  assert.equal(running.items[0].completed, false);
  assert.equal(ctx.state.historyCalls, 0);
  // 镜像已经为同一摘要版本喂过预览正文：普通 sessionPreviewFor 会命中缓存返回空 events。
  const idle = session(sid, { running: false, updatedAt: 3_000 });
  rememberSessionPreview(ctx, idle, [{ role: 'assistant', text: '镜像里的最后一句', time: 1 }]);
  hostSessionsChanged(ctx, [idle]);
  const done = await get(ctx, `${URL_}?rev=${encodeURIComponent(running.revision)}`);
  assert.equal(ctx.state.historyCalls, 1, 'monitor 补读必须绕过预览缓存真实读一次历史');
  assert.equal(done.items[0].completed, true, '漏掉的完成事实必须补回来');
});

test('镜像喂过预览缓存后，monitor 仍强制真实读历史补出失败事实', async () => {
  const sid = 's-mirror-preview-failed';
  const ctx = makeCtx([session(sid, { running: true, updatedAt: 2_000 })]);
  await get(ctx, URL_);
  ctx.state.historyReason = { kind: 'error', error: { code: 'AUTH', message: '额度不足' } };
  const idle = session(sid, { running: false, updatedAt: 3_000 });
  rememberSessionPreview(ctx, idle, [{ role: 'assistant', text: '上一轮的预览', time: 1 }]);
  hostSessionsChanged(ctx, [idle]);
  const done = await get(ctx, URL_);
  assert.equal(ctx.state.historyCalls, 1);
  assert.equal(done.items[0].lastTurnError.code, 'AUTH');
  assert.equal(done.items[0].lastTurn.failedTurns[0].code, 'AUTH');
});

// 2026-12-15：摘要帧在重建中丢弃会置 rebuildNeeded；monitor 不能只认 valid，否则会拿旧运行
// 状态 / 旧事实继续做提醒。它必须和 /sessions 一样回源重建。
test('投影留着 rebuildNeeded 时 monitor 也回源重建，不拿旧运行状态做提醒', async () => {
  const ctx = makeCtx([session('s-rebuild', { running: true, updatedAt: 2_000 })]);
  const first = await get(ctx, URL_);
  assert.equal(first.items[0].running, true);
  assert.equal(ctx.state.listCalls, 1);

  const projection = sessionListProjectionOf(ctx);
  // 模拟摘要帧在宿主清单重建在飞时到达：帧被丢弃，留下必须回源的标记。
  projection.building = 1;
  applySessionListEvent(ctx, {
    type: 'session/summary',
    summary: { sessionId: 's-rebuild', updatedAt: 3_000, running: false, projections: { values: { title: 's-rebuild' } } },
  });
  projection.building = 0;
  assert.equal(projection.rebuildNeeded, true);

  // 宿主此刻的真实清单已经不在跑；只有回源重建才能看到。
  ctx.state.items = [session('s-rebuild', { running: false, updatedAt: 3_000 })];
  const body = await get(ctx, URL_);
  assert.equal(ctx.state.listCalls, 2, 'rebuildNeeded 必须触发回源重建');
  assert.equal(body.items[0].running, false);
  assert.equal(body.items[0].completed, true);
});

/**
 * 局域网-only（隧道没连）时，`turn/end` 写完完成事实必须直接唤醒 `/monitor` 的长轮询。
 *
 * 真机现场：失败 / 中断 / 没落定助手消息的收尾不涨正文水位，旧的 20 秒挂起只能等超时；
 * 用户看到推送或列表已经变了，后台提醒却慢半拍。这里跑真 pusher：喂一帧 turn/end，长轮询
 * 必须在 2 秒内回来，并且带回刚写下的失败事实。同一 turn/end 重放不许再唤醒。
 */
test('turn/end 写完完成事实就唤醒 monitor 长轮询，重放幂等', async () => {
  const { createMirrorPusher } = require('../lib/mirror/pusher.cjs');
  turnEndedSignal.reset();
  const sid = 's-turn-end-wake';
  const state = { items: [session(sid)], listCalls: 0 };
  const queue = [];
  const waiters = new Set();
  const wake = () => { for (const resolve of [...waiters]) resolve(); waiters.clear(); };
  const mux = async function* (_request, signal) {
    for (;;) {
      if (signal?.aborted) return;
      if (queue.length === 0) {
        await new Promise((resolve) => {
          waiters.add(resolve);
          if (signal) signal.addEventListener('abort', resolve, { once: true });
        });
        continue;
      }
      if (signal?.aborted) return;
      yield queue.shift();
    }
  };
  const passthrough = (overrides) => new Proxy(overrides, {
    get(target, prop) {
      if (prop in target || typeof prop !== 'string') return target[prop];
      return async () => ({ result: { ok: true, value: {} } });
    },
  });
  const ctx = {
    apiProxy: {
      sessions: passthrough({
        list: async () => {
          state.listCalls += 1;
          return { result: { ok: true, value: { items: state.items } } };
        },
        history: async () => ({ result: { ok: true, value: { events: [] } } }),
        projections: async () => ({ result: { ok: true, value: { values: {} } } }),
      }),
      workspace: passthrough({
        list: async () => ({ result: { ok: true, value: { items: [], archivedSessionIds: [] } } }),
      }),
      events: { mux },
    },
  };
  // pusher 自己的 list/session 信号用独立实例：本用例只允许 turnEndedSignal 把 monitor 叫醒。
  const pusherListSignal = createListSignal();
  // 局域网有读者：pusher 才会在无隧道时构建清单（见 runPushMirror 的第一道门）。
  const unwatch = pusherListSignal.watch();
  const pusher = createMirrorPusher({
    ctx,
    tunnelConnected: () => false,
    getSidecar: () => ({ pushSync: async () => {} }),
    listSignal: pusherListSignal,
    sessionSignal: createSessionSignal(),
  });
  const stop = pusher.start();
  try {
    assert.equal(await waitUntil(() => state.listCalls >= 1), true, '启动首推没跑起来，后面的唤醒就不成立');
    const baseline = await get(ctx, URL_);
    assert.equal(baseline.items[0].completed, false);

    let resolved = false;
    const pending = get(ctx, `${URL_}?rev=${encodeURIComponent(baseline.revision)}&wait=20`)
      .then((body) => { resolved = true; return body; });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(resolved, false, '状态位没变，长轮询应挂住');

    // 普通落定消息只走正文水位（本用例注入了独立 sessionSignal），不该触发收尾信号。
    queue.push({
      payload: {
        type: 'session/event',
        sessionId: sid,
        event: {
          type: 'assistant/message',
          seq: 6,
          time: FUTURE + 400,
          data: { turn: 1, message: { id: 'm-wake', role: 'assistant', content: [{ type: 'text', text: '跑完了' }] } },
        },
      },
    });
    wake();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(resolved, false, 'assistant/message 不该把 monitor 提前叫醒（收尾事实还没写）');
    assert.equal(turnEndedSignal.peek(sid), null, '普通消息不进收尾信号');

    const started = Date.now();
    queue.push({
      payload: {
        type: 'session/event',
        sessionId: sid,
        event: {
          type: 'turn/end',
          seq: 7,
          time: FUTURE + 500,
          data: { turn: 1, reason: { kind: 'error', error: { code: 'E-WAKE', message: '炸了' } } },
        },
      },
    });
    wake();
    const body = await pending;
    const elapsed = Date.now() - started;
    assert.notEqual(body.unchanged, true, 'turn/end 之后不能还回 unchanged');
    assert.equal(body.items[0].lastTurnError.code, 'E-WAKE');
    assert.ok(elapsed < 2_000, `turn/end 应立刻唤醒，实际等了 ${elapsed}ms`);

    assert.equal(turnEndedSignal.bump(sid, 1, 7), false, '同一条 turn/end 重放不再唤醒');
  } finally {
    unwatch();
    stop();
    queue.length = 0;
    wake();
    await new Promise((resolve) => setImmediate(resolve));
    turnEndedSignal.reset();
  }
});

/**
 * 0.3.x 的兼容桥不产出带 `.event` 的设备级 mux 帧，`turn/end` 只能从宿主直接派发的
 * `session/event` 上收到。这里用真实兼容桥的形状（`ctx.on('session/event', …)`）驱动一次，
 * 断言完成推送与收尾信号都走了；同一条从两路同时到也只处理一次。
 */
test('0.3.x 兼容桥：直接订 session/event 也能在 turn/end 推送并唤醒 monitor', async () => {
  const { createMirrorPusher } = require('../lib/mirror/pusher.cjs');
  turnEndedSignal.reset();
  const sid = 's-turn-end-direct';
  const listeners = new Map();
  const ctx = {
    on(name, listener, options) {
      const list = listeners.get(name) || [];
      list.push({ listener, options });
      listeners.set(name, list);
      return () => {
        const index = list.findIndex((entry) => entry.listener === listener);
        if (index >= 0) list.splice(index, 1);
      };
    },
    apiProxy: { events: { mux: async function* () {} } },
  };
  const notified = [];
  const pusher = createMirrorPusher({
    ctx,
    tunnelConnected: () => false,
    getSidecar: () => ({ pushSync: async () => {} }),
    listSignal: createListSignal(),
    sessionSignal: createSessionSignal(),
    notifyTurnEnded: async (sessionId, fact, title) => { notified.push({ sessionId, fact, title }); },
  });
  const event = {
    type: 'turn/end',
    seq: 11,
    time: FUTURE + 100,
    data: { turn: 1, reason: { kind: 'error', error: { code: 'E-DIRECT', message: '炸了' } } },
  };
  const fireDirect = () => {
    for (const { listener } of listeners.get('session/event') || []) listener({ id: sid }, event);
  };
  const stop = pusher.start();
  try {
    const [registration] = listeners.get('session/event') || [];
    assert.ok(registration, '兼容桥不产 mux 事件，镜像必须直接订 session/event');
    assert.equal(registration.options && registration.options.global, true, '宿主事件要按 global 订');

    fireDirect();
    fireDirect(); // mux 与直接订阅同时到同一条 turn/end
    assert.equal(await waitUntil(() => notified.length >= 1), true, 'turn/end 没有交给推送出口');
    assert.equal(notified.length, 1, '同一条 turn/end 只处理一次');
    assert.equal(notified[0].sessionId, sid);
    assert.equal(notified[0].fact.turn, 1);
    assert.equal(notified[0].fact.status, 'failed');
    const seen = turnEndedSignal.peek(sid);
    assert.equal(seen && seen.turn, 1, 'turn/end 要 bump 收尾信号，/monitor 才能被叫醒');
    assert.equal(seen && seen.seq, 11);
  } finally {
    stop();
    assert.equal((listeners.get('session/event') || []).length, 0, 'cleanup 要退订直接订阅');
    turnEndedSignal.reset();
  }
});

/**
 * 兼容桥不产 mux 事件时，完成事实需要本轮的 turn/start 与 assistant/message 一起喂进来；
 * 只补 turn/end 会让 lastTurnOf 拿到空或上一轮。这里按真实顺序只走直接订阅驱动一整轮。
 */
test('0.3.x 兼容桥：直接订阅补齐 turn/start 与 assistant/message，完成事实不丢', async () => {
  const { createMirrorPusher } = require('../lib/mirror/pusher.cjs');
  turnEndedSignal.reset();
  const sid = 's-turn-end-direct-complete';
  const listeners = new Map();
  const ctx = {
    on(name, listener, options) {
      const list = listeners.get(name) || [];
      list.push({ listener, options });
      listeners.set(name, list);
      return () => {
        const index = list.findIndex((entry) => entry.listener === listener);
        if (index >= 0) list.splice(index, 1);
      };
    },
    apiProxy: { events: { mux: async function* () {} } },
  };
  const notified = [];
  const pusher = createMirrorPusher({
    ctx,
    tunnelConnected: () => false,
    getSidecar: () => ({ pushSync: async () => {} }),
    listSignal: createListSignal(),
    sessionSignal: createSessionSignal(),
    notifyTurnEnded: async (sessionId, fact, title) => { notified.push({ sessionId, fact, title }); },
  });
  const stop = pusher.start();
  const fire = (event) => {
    for (const { listener } of listeners.get('session/event') || []) listener({ id: sid }, event);
  };
  try {
    fire({ type: 'turn/start', seq: 9, time: FUTURE, data: { turn: 1 } });
    fire({
      type: 'assistant/message',
      seq: 10,
      time: FUTURE + 50,
      data: {
        turn: 1,
        message: { id: 'm-direct', role: 'assistant', content: [{ type: 'text', text: '跑完了' }] },
      },
    });
    fire({ type: 'turn/end', seq: 11, time: FUTURE + 100, data: { turn: 1, reason: { kind: 'completed' } } });

    assert.equal(await waitUntil(() => notified.length >= 1), true, '完整一轮的 turn/end 没有交给推送出口');
    const fact = lastTurnOf(ctx, sid);
    assert.equal(fact && fact.turn, 1, '完成事实必须来自本轮，不能为空或上一轮');
    assert.equal(fact && fact.status, 'completed', '有本轮 assistant 时完成事实应为 completed');
    assert.equal(notified.length, 1);
    assert.equal(notified[0].fact.turn, 1);
    assert.equal(notified[0].fact.status, 'completed');

    fire({ type: 'turn/end', seq: 11, time: FUTURE + 100, data: { turn: 1, reason: { kind: 'completed' } } });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(notified.length, 1, '同一条 turn/end 重放不许再通知');
  } finally {
    stop();
    turnEndedSignal.reset();
  }
});

/**
 * max-tokens 截断后的「继续」原先只挂在 mux 分支；兼容桥不产 mux 事件时这条路径是哑的。
 * 现在它随共享 handleTurnEnd 一起走直接订阅，重放（同 turn 再喂一次）也只续一次。
 */
test('0.3.x 兼容桥：直接订阅下 turn/end 也触发 max-tokens 自动续跑，重放只续一次', async () => {
  const { createMirrorPusher } = require('../lib/mirror/pusher.cjs');
  turnEndedSignal.reset();
  const sid = 's-direct-auto-continue';
  const listeners = new Map();
  const prompts = [];
  const ctx = {
    on(name, listener, options) {
      const list = listeners.get(name) || [];
      list.push({ listener, options });
      listeners.set(name, list);
      return () => {
        const index = list.findIndex((entry) => entry.listener === listener);
        if (index >= 0) list.splice(index, 1);
      };
    },
    apiProxy: {
      events: { mux: async function* () {} },
      sessions: {
        history: async () => ({
          result: {
            ok: true,
            value: {
              events: [{
                type: 'user/message',
                data: { source: { kind: 'user', rpcId: 'mobile:direct-auto' }, content: [] },
              }],
            },
          },
        }),
        prompt: async (request) => { prompts.push(request); return { result: { ok: true, value: {} } }; },
      },
    },
  };
  const pusher = createMirrorPusher({
    ctx,
    tunnelConnected: () => false,
    getSidecar: () => ({ pushSync: async () => {} }),
    listSignal: createListSignal(),
    sessionSignal: createSessionSignal(),
    notifyTurnEnded: async () => {},
  });
  const stop = pusher.start();
  const fire = (event) => {
    for (const { listener } of listeners.get('session/event') || []) listener({ id: sid }, event);
  };
  try {
    const end = {
      type: 'turn/end',
      seq: 21,
      time: FUTURE,
      data: { turn: 2, reason: { kind: 'max-tokens' } },
    };
    fire(end);
    assert.equal(await waitUntil(() => prompts.length >= 1), true, 'max-tokens 的 turn/end 没有代发「继续」');
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].payload.content[0].text, '继续');

    fire(end); // 同一事件重放（mux / 直接订阅两路同到）
    fire({ ...end, seq: 22 }); // 同一轮换 seq 再来一条，也不能续第二次
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(prompts.length, 1, '同一轮的自动续跑只许发一次');
  } finally {
    stop();
    turnEndedSignal.reset();
  }
});
