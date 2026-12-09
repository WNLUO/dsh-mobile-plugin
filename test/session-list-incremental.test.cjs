// 摘要帧喂出的快照必须与同一批输入走全量重建逐字段一致；字段不够补行时老老实实退回全量。
'use strict';

/**
 * 会话清单增量快照的守卫。
 *
 * 三件事必须同时成立：
 *  1. 一串 `session/summary` 帧改过的快照，组装出的 items / revision 与「宿主已经变成
 *     同一批摘要之后重新全量重建」完全一致。这条钉的是「增量没有漏字段」——两份实现
 *     各写一遍行组装时最容易出现的就是标题、cwd、running 慢慢分叉。
 *  2. 摘要帧带来快照里没有的 sessionId（桌面刚建的新会话）时，字段齐全就只补那一行，
 *     宿主调用不增加；字段明显不全才整份失效，下一次 /sessions 再问宿主一次。
 *  3. 写操作（已读回执 / 改名 / 归档……）只让**下一发**读回源一次，第二发重新命中快照；
 *     删除 / 归档这种改变行集合的帧仍然整份失效。
 *
 * 测试直接驱动 `handleSessions` 与 `handleDeviceStream`，不转写实现。
 */

const { EventEmitter } = require('node:events');
const test = require('node:test');
const assert = require('node:assert/strict');
const { handleSessions, buildSessionsResponse, invalidateSessionList } = require('../lib/mobile/sessions.js');
const { handleDeviceStream } = require('../lib/mobile/events.js');
const { applySessionListEvent } = require('../lib/mobile/session-list-snapshot.js');
const { sessionListSnapshotOf } = require('../lib/mobile/session-cache.js');

/** 造一条与宿主 sessions.list 同形的摘要：标题在 projections.values.title 里。 */
function mkSession(sessionId, title, cwd, updatedAt, extra = {}) {
  return {
    sessionId,
    cwd,
    updatedAt,
    running: false,
    blank: false,
    projections: { values: { title } },
    ...extra,
  };
}

function makeCtx(items) {
  const state = { items, listCalls: 0, historyCalls: 0, pendingFrames: [] };
  const ctx = {
    state,
    // 宿主 schedule 服务缺失时列表只是少一只时钟，不该影响快照的正确性。
    get() { return null; },
    apiProxy: {
      sessions: {
        list: async () => {
          state.listCalls += 1;
          return { result: { ok: true, value: { items: state.items } } };
        },
        history: async () => {
          state.historyCalls += 1;
          return { result: { ok: true, value: { events: [] } } };
        },
      },
      workspace: {
        list: async () => ({
          result: {
            ok: true,
            value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] },
          },
        }),
      },
      events: {
        mux: async function* (request, signal) {
          for (const frame of state.pendingFrames) {
            if (signal.aborted) return;
            yield frame;
          }
        },
      },
    },
  };
  return ctx;
}

function makeReq(url = '', deviceKey = 'dev-a') {
  const req = new EventEmitter();
  req.url = url;
  req.headers = { 'x-dsh-device': deviceKey };
  return req;
}

function makeRes() {
  const res = {};
  res.chunks = [];
  res.writeHead = (status) => { res.status = status; };
  res.write = (chunk) => { res.chunks.push(String(chunk)); return true; };
  res.end = (payload) => {
    res.ended = true;
    const text = typeof payload === 'string'
      ? payload
      : (Buffer.isBuffer(payload) ? payload.toString('utf8') : '');
    if (text) res.body = JSON.parse(text);
  };
  res.on = () => {};
  res.once = () => {};
  res.off = () => {};
  return res;
}

async function readSessions(ctx, url = '', deviceKey = 'dev-a') {
  const res = makeRes();
  await handleSessions(ctx, makeReq(url, deviceKey), res);
  assert.equal(res.status, 200);
  return res.body;
}

/** 把一串摘要帧真正喂进设备级流（走 events.js 的同一条路径）。 */
async function feedSummaryFrames(ctx, frames) {
  const req = makeReq('/api/mobile/v1/events/stream');
  ctx.state.pendingFrames = frames.map((summary) => ({
    payload: { type: 'session/summary', sessionId: summary.sessionId, summary },
  }));
  const res = makeRes();
  await handleDeviceStream(ctx, req, res);
  return res;
}

test('摘要帧维护出的快照与全量重建逐字段一致，且命中快照不再调宿主 list', async () => {
  const ctx = makeCtx([
    mkSession('s-1', '旧标题', '/ws/a', 1000),
    mkSession('s-2', '第二条', '/ws/b', 2000),
  ]);
  const first = await readSessions(ctx);
  assert.equal(ctx.state.listCalls, 1);
  assert.ok(sessionListSnapshotOf(ctx, 'dev-a').valid, '第一次全量重建后快照应有效');

  await feedSummaryFrames(ctx, [
    { sessionId: 's-1', updatedAt: 3000, running: true, projections: { values: { title: '新标题' } } },
    { sessionId: 's-2', updatedAt: 3500, cwd: '/ws/c' },
  ]);

  // 宿主此刻的权威清单：同一批摘要已经落地。全量重建读的就是这一份。
  // 宿主列表按 updatedAt 倒序：s-2 被摘要帧顶到最前之后，全量重建也会把它排第一。
  ctx.state.items = [
    mkSession('s-2', '第二条', '/ws/c', 3500),
    mkSession('s-1', '新标题', '/ws/a', 3000, { running: true }),
  ];
  const full = await buildSessionsResponse(ctx, 'dev-a');

  const listCallsBefore = ctx.state.listCalls;
  const historyCallsBefore = ctx.state.historyCalls;
  const incremental = await readSessions(ctx);

  assert.equal(ctx.state.listCalls, listCallsBefore, '命中快照时不许再调宿主 sessions.list');
  assert.equal(ctx.state.historyCalls, historyCallsBefore, '命中快照时不许读历史补预览');
  assert.deepEqual(incremental.items, full.body.items, '增量组装的行必须与全量重建逐字段一致');
  assert.equal(incremental.revision, full.body.revision);
  assert.equal(incremental.emptyConfirmed, full.body.emptyConfirmed);
  assert.equal(incremental.hasMore, full.body.hasMore);
  assert.equal(first.items.length, 2);
});

test('摘要帧带来快照里没有的 sessionId 时只补那一行，宿主调用不增加', async () => {
  const ctx = makeCtx([mkSession('s-1', '旧标题', '/ws/a', 1000)]);
  await readSessions(ctx);
  assert.equal(ctx.state.listCalls, 1);

  // 宿主推来一条新会话的完整摘要（桌面刚建出来的那一种）：字段与列表项同形。
  applySessionListEvent(ctx, {
    type: 'session/summary',
    sessionId: 's-new',
    summary: {
      sessionId: 's-new', cwd: '/ws/a', updatedAt: 4000, running: false, blank: true,
      projections: { values: { title: '桌面上刚建的' } },
    },
  });
  assert.ok(sessionListSnapshotOf(ctx, 'dev-a').valid, '字段齐全的新会话不该让整份快照失效');

  const listCallsBefore = ctx.state.listCalls;
  const response = await readSessions(ctx);
  assert.equal(ctx.state.listCalls, listCallsBefore, '补一行不许再问宿主 sessions.list');
  assert.deepEqual(response.items.map((item) => item.sessionId), ['s-new', 's-1'],
    '补进来的行按 updatedAt 参与排序，与全量重建同序');

  // 宿主此刻的权威清单：同一批摘要已经落地。
  ctx.state.items = [
    mkSession('s-new', '桌面上刚建的', '/ws/a', 4000, { blank: true }),
    mkSession('s-1', '旧标题', '/ws/a', 1000),
  ];
  const full = await buildSessionsResponse(ctx, 'dev-a');
  assert.deepEqual(response.items, full.body.items, '补出来的行必须与全量重建逐字段一致');
  assert.equal(response.revision, full.body.revision);
});

test('新 sessionId 的摘要帧缺必需字段时退回全量，不猜一行', async () => {
  const ctx = makeCtx([mkSession('s-1', '旧标题', '/ws/a', 1000)]);
  await readSessions(ctx);
  assert.equal(ctx.state.listCalls, 1);

  // 只有 sessionId + 标题：这是一条改名 / 局部补丁，补出来的行缺 updatedAt 与 cwd，形状对不上。
  applySessionListEvent(ctx, {
    type: 'session/summary',
    sessionId: 's-new',
    summary: { sessionId: 's-new', projections: { values: { title: '只有标题' } } },
  });
  assert.equal(sessionListSnapshotOf(ctx, 'dev-a').valid, false, '字段不全的新会话必须让快照失效');

  ctx.state.items = [
    mkSession('s-1', '旧标题', '/ws/a', 1000),
    mkSession('s-new', '只有标题', '/ws/a', 4000),
  ];
  const response = await readSessions(ctx);
  assert.equal(ctx.state.listCalls, 2, '快照失效后必须重新全量枚举一次');
  assert.deepEqual(response.items.map((item) => item.sessionId), ['s-1', 's-new']);
});

test('写操作只让下一发读回源，第二发重新命中快照', async () => {
  const ctx = makeCtx([mkSession('s-1', '旧标题', '/ws/a', 1000)]);
  const before = await readSessions(ctx);
  assert.equal(ctx.state.listCalls, 1);

  // 写操作（已读回执 / 改名 / 置顶……同一条 invalidateSessionList）之后宿主那一份变了。
  ctx.state.items = [mkSession('s-1', '写后新标题', '/ws/a', 2000)];
  invalidateSessionList(ctx);
  assert.ok(sessionListSnapshotOf(ctx, 'dev-a').valid,
    '写操作不该把整份快照标成失效：那会让之后几秒的每一发读都去全量重建');

  const afterWrite = await readSessions(ctx);
  assert.equal(ctx.state.listCalls, 2, '写后的第一发读必须回源');
  assert.equal(afterWrite.items[0].title, '写后新标题', '回源结果要能立刻看到写后的数据');
  assert.notEqual(afterWrite.revision, before.revision);
  assert.ok(sessionListSnapshotOf(ctx, 'dev-a').valid, '回源成功后快照应重新有效');

  const listCallsAfterRebuild = ctx.state.listCalls;
  const hit = await readSessions(ctx);
  assert.equal(ctx.state.listCalls, listCallsAfterRebuild, '写后第二发读必须重新命中快照');
  assert.equal(hit.items[0].title, '写后新标题');
});

test('写操作期间别的设备的读不受影响，继续命中自己的快照', async () => {
  const ctx = makeCtx([mkSession('s-1', '旧标题', '/ws/a', 1000)]);
  await readSessions(ctx, '/api/mobile/v1/sessions', 'dev-a');
  await readSessions(ctx, '/api/mobile/v1/sessions', 'dev-b');
  assert.equal(ctx.state.listCalls, 2, '两台设备各有一次冷启动全量');

  ctx.state.items = [mkSession('s-1', '写后新标题', '/ws/a', 2000)];
  invalidateSessionList(ctx, 'dev-a');

  // dev-b 的读没有义务跟着回源：它最多旧这一次写，下一帧摘要 / 下一轮重建会补上。
  const devB = await readSessions(ctx, '/api/mobile/v1/sessions', 'dev-b');
  assert.equal(ctx.state.listCalls, 2, '写操作只影响目标设备的那一发读');
  assert.equal(devB.items[0].title, '旧标题');
});

test('帧说某条会话被删除 / 归档时整份失效，不在快照里硬删一行', async () => {
  for (const patch of [{ archived: true }, { deleted: true }, { status: 'archived' }]) {
    const ctx = makeCtx([mkSession('s-1', '旧标题', '/ws/a', 1000)]);
    await readSessions(ctx);
    assert.equal(ctx.state.listCalls, 1);
    applySessionListEvent(ctx, {
      type: 'session/summary',
      sessionId: 's-1',
      summary: { sessionId: 's-1', ...patch },
    });
    assert.equal(sessionListSnapshotOf(ctx, 'dev-a').valid, false,
      `${JSON.stringify(patch)} 必须让整份快照失效`);

    ctx.state.items = [];
    const response = await readSessions(ctx);
    assert.equal(ctx.state.listCalls, 2, '失效后必须重新全量枚举一次');
    assert.deepEqual(response.items, []);
  }
});

test('客户端显式 fresh=1 跳过快照，直接回源重建', async () => {
  const ctx = makeCtx([mkSession('s-1', '旧标题', '/ws/a', 1000)]);
  await readSessions(ctx);
  ctx.state.items = [mkSession('s-1', '写后新标题', '/ws/a', 2000)];
  const response = await readSessions(ctx, '/api/mobile/v1/sessions?fresh=1');
  assert.equal(ctx.state.listCalls, 2);
  assert.equal(response.items[0].title, '写后新标题');
});

test('全量重建失败时回上一份快照，别把侧栏清空', async () => {
  const ctx = makeCtx([mkSession('s-1', '旧标题', '/ws/a', 1000)]);
  const before = await readSessions(ctx);
  // 形状降级（没有 items）走 buildSessionsResponse 的 500 分支，但 handler 应当拿旧快照兜底。
  ctx.apiProxy.sessions.list = async () => ({ result: { ok: true, value: {} } });
  const after = await readSessions(ctx, '/api/mobile/v1/sessions?fresh=1');
  assert.deepEqual(after.items, before.items);
  assert.equal(sessionListSnapshotOf(ctx, 'dev-a').valid, false, '失败后快照仍是失效状态，下次继续重试');
});
