'use strict';

/**
 * 会话清单不下发子会话；子会话按父会话单独取（`GET /session/children`）。
 *
 * 背景：侧栏从来不列子会话（App 的 drawerGroups 跳 `origin === 'subagent'`），但清单此前
 * 照旧把它们整份发下来。一台电脑上子会话能占七八成，任何一个子代理开跑 / 收尾都会换掉
 * 清单指纹 → 手机每 15 秒就可能整份重发一次几 MB 的清单（网络报告里「会话列表」占九成
 * 以上流量）。现在清单只到主会话，子会话改在打开父会话时按父取。
 *
 * 钉四件事：
 *  1. 声明了能力的手机：清单响应里没有子会话行，别的行一个不少；
 *  2. 没声明的（老 App）：清单照旧带全部子会话 —— 它的团队看板就是读这一份；
 *     但不为子会话补预览（history → session.follow 会整份解压重建子会话日志）；
 *  3. 子会话的运行态变了**不换清单指纹**（否则整份重发又回来了）；
 *  4. 按父会话取的那一发只回这条会话自己直接的子会话，带运行态与标题。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSessionsResponse, handleSessions, handleSessionChildren } = require('../lib/mobile/sessions.js');
const { allDevicesCanSkipChildRows } = require('../lib/mirror/pusher.cjs');

const PARENT = 'session-parent';
const OTHER_PARENT = 'session-other-parent';
const CHILD_RUNNING = 'session-child-running';
const CHILD_DONE = 'session-child-done';
const CHILD_OF_OTHER = 'session-child-other';

function summary(sessionId, title, updatedAt, extra = {}) {
  return {
    sessionId,
    cwd: '/ws/a',
    updatedAt,
    running: false,
    blank: false,
    // 标题在摘要的投影里（listTitle 只认这一格）。
    projections: { values: { title } },
    ...extra,
  };
}

function makeCtx({ childRunning = true, childTitle = '在跑的子会话' } = {}) {
  const items = [
    summary(PARENT, '父会话', 3000),
    summary(OTHER_PARENT, '另一个父会话', 2500),
    // sessions.list 的摘要如实带着子会话的身份：origin + parentSessionId。
    summary(CHILD_RUNNING, childTitle, 2000, { running: childRunning, origin: 'subagent', parentSessionId: PARENT }),
    summary(CHILD_DONE, '跑完的子会话', 1500, { origin: 'subagent', parentSessionId: PARENT }),
    summary(CHILD_OF_OTHER, '别人家的子会话', 1000, { origin: 'subagent', parentSessionId: OTHER_PARENT }),
  ];
  return {
    apiProxy: {
      sessions: {
        list: async () => ({ result: { ok: true, value: { items } } }),
        history: async () => ({ result: { ok: true, value: { events: [] } } }),
      },
      workspace: {
        list: async () => ({ result: { ok: true, value: { items: [], archivedSessionIds: [] } } }),
      },
    },
  };
}

/** 跑一发 handler，拿回状态码与解析后的正文。 */
function callHandler(handler, ctx, url, headers = {}) {
  let status = 0;
  let body = null;
  return Promise.resolve(handler(ctx, { url, headers }, {
    writeHead(value) { status = value; },
    end(value) { body = JSON.parse(value); },
  })).then(() => ({ status, body }));
}

test('声明了能力的手机：清单只到主会话，主会话一个不少', async () => {
  const response = await buildSessionsResponse(makeCtx(), 'legacy', undefined, false, false, null, { includeSubagents: false });
  assert.equal(response.status, 200);
  const ids = response.body.items.map((item) => item.sessionId);
  assert.deepEqual(ids, [PARENT, OTHER_PARENT]);
  for (const item of response.body.items) {
    assert.equal(item.origin, undefined);
  }
});

test('老 App（没声明能力）照旧拿到全部子会话行', async () => {
  const response = await buildSessionsResponse(makeCtx());
  assert.equal(response.status, 200);
  const ids = response.body.items.map((item) => item.sessionId);
  assert.deepEqual(ids, [PARENT, OTHER_PARENT, CHILD_RUNNING, CHILD_DONE, CHILD_OF_OTHER]);
  assert.equal(response.body.items.filter((item) => item.origin === 'subagent').length, 3);
});

test('老 App 全量清单带子会话行，但预览不为子会话读 history', async () => {
  const historyCalls = [];
  const ctx = makeCtx();
  ctx.apiProxy.sessions.history = async (request) => {
    historyCalls.push({ method: request.method, sessionId: request.payload && request.payload.sessionId });
    return { result: { ok: true, value: { events: [] } } };
  };
  const { status, body } = await callHandler(handleSessions, ctx, '/api/mobile/v1/sessions', {});
  assert.equal(status, 200);
  assert.equal(body.items.length, 5);
  assert.equal(body.items.filter((item) => item.origin === 'subagent').length, 3);
  assert.deepEqual(historyCalls.map((call) => call.sessionId).sort(), [OTHER_PARENT, PARENT]);
  assert.ok(historyCalls.every((call) => call.method === 'session.history'));
  for (const item of body.items.filter((x) => x.origin === 'subagent')) {
    assert.equal(item.lastMessage, null);
  }
});

test('带能力头的请求走瘦清单，不带的照旧', async () => {
  const slim = await callHandler(handleSessions, makeCtx(), '/api/mobile/v1/sessions', { 'x-dsh-child-rows': '1' });
  assert.equal(slim.status, 200);
  assert.deepEqual(slim.body.items.map((item) => item.sessionId), [PARENT, OTHER_PARENT]);

  const full = await callHandler(handleSessions, makeCtx(), '/api/mobile/v1/sessions', {});
  assert.equal(full.status, 200);
  assert.equal(full.body.items.length, 5);
});

test('镜像清单瘦身只在所有已配对设备都声明过时才成立', () => {
  assert.equal(allDevicesCanSkipChildRows([{ childRows: true }, { childRows: true }]), true);
  assert.equal(allDevicesCanSkipChildRows([{ childRows: true }, { mirrorEnv: true }]), false);
  assert.equal(allDevicesCanSkipChildRows([]), false);
  assert.equal(allDevicesCanSkipChildRows(null), false);
});

test('子会话自己的标题 / 更新时间变了不换清单指纹', async () => {
  // 父会话的 running 会跟着子会话翻面（侧栏要显示「在跑」），那是真变化；
  // 但子会话自己的行内状态不该再让整份清单重发。
  const before = await buildSessionsResponse(makeCtx({ childRunning: false, childTitle: '改名前' }), 'legacy', undefined, false, false, null, { includeSubagents: false });
  const after = await buildSessionsResponse(makeCtx({ childRunning: false, childTitle: '改名后' }), 'legacy', undefined, false, false, null, { includeSubagents: false });
  assert.equal(before.body.revision, after.body.revision);
});

test('按父会话取回它直接的子会话，带运行态与标题', async () => {
  const ctx = makeCtx();
  // 先按真实顺序走一发清单，让投影建起来（冷启动那一步由 handler 自己补，这里不重复测）。
  await buildSessionsResponse(ctx);
  const { status, body } = await callHandler(handleSessionChildren, ctx, `/api/mobile/v1/session/children?sessionId=${PARENT}`);
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  const byId = new Map(body.items.map((item) => [item.sessionId, item]));
  assert.deepEqual([...byId.keys()].sort(), [CHILD_DONE, CHILD_RUNNING]);
  assert.equal(byId.get(CHILD_RUNNING).running, true);
  assert.equal(byId.get(CHILD_DONE).running, false);
  assert.equal(byId.get(CHILD_RUNNING).title, '在跑的子会话');
  assert.equal(byId.get(CHILD_RUNNING).origin, 'subagent');
  assert.equal(byId.get(CHILD_RUNNING).parentSessionId, PARENT);
});

test('按父会话取不到子会话时回空列表（不是报错）', async () => {
  const ctx = makeCtx();
  await buildSessionsResponse(ctx);
  const { status, body } = await callHandler(handleSessionChildren, ctx, '/api/mobile/v1/session/children?sessionId=session-nobody');
  assert.equal(status, 200);
  assert.deepEqual(body.items, []);
});

test('缺 sessionId 的按父取数是 400', async () => {
  const { status, body } = await callHandler(handleSessionChildren, makeCtx(), '/api/mobile/v1/session/children');
  assert.equal(status, 400);
  assert.equal(body.ok, false);
});
