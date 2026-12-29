// 2026-12-29：工作区元数据、换 Agent 与废弃非空构建均不得下发成员删除证据或回收工作树。
// 2026-12-29：只有通过核验的默认整空直读和有效投影能给新 App 完整性证明。
// 2026-12-29：用实际 HTTP 清单入口验证新旧桌面断线、缺页与最后一条归档/删除。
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
 *  4. 写后回源还在飞的那段窗口里，摘要帧重建出来的快照拿的是写之前的 aux（置顶 / 归档
 *     集合），不许把它下发给并发的那一发读 —— 那是「置顶亮起又自己弹回去」的形状。
 *
 * 测试直接驱动 `handleSessions` 与 `handleDeviceStream`，不转写实现。
 */

const { EventEmitter } = require('node:events');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-session-projection-'));
process.env.DSH_HOME = testHome;
test.after(() => fs.rmSync(testHome, { recursive: true, force: true }));
const { handleSessions, buildSessionsResponse, invalidateSessionList } = require('../lib/mobile/sessions.js');
const { handleDeviceStream } = require('../lib/mobile/events.js');
const { applySessionListEvent } = require('../lib/mobile/session-list-snapshot.js');
const { sessionListProjectionOf, isolationSweepStateOf } = require('../lib/mobile/session-cache.js');
const { bindSession, isolationOf } = require('../lib/mobile/worktree-isolation.js');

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

function makeCtx(items, options = {}) {
  const state = {
    items,
    listCalls: 0,
    historyCalls: 0,
    pendingFrames: [],
    /** 宿主当下的置顶名单：写操作改的就是这一份。 */
    pinned: Array.isArray(options.pinned) ? [...options.pinned] : [],
    /** 挂住宿主枚举用（实测一次 0.85 秒）：`{ promise }`，只卡住接下来那一发。 */
    holdList: null,
  };
  const ctx = {
    state,
    // 宿主 schedule 服务缺失时列表只是少一只时钟，不该影响快照的正确性。
    get() { return null; },
    apiProxy: {
      sessions: {
        list: async () => {
          state.listCalls += 1;
          const hold = state.holdList;
          if (hold) { state.holdList = null; await hold.promise; }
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
            value: { items: [], archivedSessionIds: [], pinnedSessionIds: [...state.pinned] },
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
  assert.ok(sessionListProjectionOf(ctx).valid, '第一次全量重建后投影应有效');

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
  assert.ok(sessionListProjectionOf(ctx).valid, '字段齐全的新会话不该让整份投影失效');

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
  assert.equal(sessionListProjectionOf(ctx).valid, false, '字段不全的新会话必须让投影失效');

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
  assert.equal(sessionListProjectionOf(ctx).valid, false,
    '写操作必须让全局投影失效，下一发读回源重建');

  const afterWrite = await readSessions(ctx);
  assert.equal(ctx.state.listCalls, 2, '写后的第一发读必须回源');
  assert.equal(afterWrite.items[0].title, '写后新标题', '回源结果要能立刻看到写后的数据');
  assert.notEqual(afterWrite.revision, before.revision);
  assert.ok(sessionListProjectionOf(ctx).valid, '回源成功后投影应重新有效');

  const listCallsAfterRebuild = ctx.state.listCalls;
  const hit = await readSessions(ctx);
  assert.equal(ctx.state.listCalls, listCallsAfterRebuild, '写后第二发读必须重新命中快照');
  assert.equal(hit.items[0].title, '写后新标题');
});

test('全局投影两台设备共用，写后两台都要重建', async () => {
  const ctx = makeCtx([mkSession('s-1', '旧标题', '/ws/a', 1000)]);
  await readSessions(ctx, '/api/mobile/v1/sessions', 'dev-a');
  await readSessions(ctx, '/api/mobile/v1/sessions', 'dev-b');
  assert.equal(ctx.state.listCalls, 1, '第二台设备直接读全局投影，不再各自冷启动全量');

  ctx.state.items = [mkSession('s-1', '写后新标题', '/ws/a', 2000)];
  invalidateSessionList(ctx);

  const devA = await readSessions(ctx, '/api/mobile/v1/sessions', 'dev-a');
  assert.equal(ctx.state.listCalls, 2, '写后第一发读回源重建全局投影');
  assert.equal(devA.items[0].title, '写后新标题');
  const devB = await readSessions(ctx, '/api/mobile/v1/sessions', 'dev-b');
  assert.equal(ctx.state.listCalls, 2, '另一台设备直接命中重建后的同一份投影');
  assert.equal(devB.items[0].title, '写后新标题');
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
    assert.equal(sessionListProjectionOf(ctx).valid, false,
      `${JSON.stringify(patch)} 必须让整份投影失效`);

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

/**
 * 写操作之后的那段窗口：回源那一发要等宿主枚举（实测 0.85 秒），期间落进来的并发读
 * 不许把**写之前**那份清单当答案下发。
 *
 * 真机形状（2026-12-10 用户录屏）：手机侧栏按图钉置顶某条会话，图钉亮起约 0.7 秒后又
 * 自己变回空心，那条会话从列表最前掉回原位、同时重新出现在「关注会话」区，整块列表被
 * 顶动一行多。原因就在这段窗口：写操作只让**下一发**读绕开快照，而绕开的那一发正在飞；
 * 同一时刻来的 `session/summary` 帧会拿**写之前**的 `aux`（置顶 / 归档集合）重建一份
 * 快照，且这份快照被盖上新的 `generatedAt`，于是并发的第二发读直接命中它 —— 宿主那边
 * 已经置顶、发给手机的却是置顶之前的行。同一份 `aux` 里别的置顶会话不受影响，所以只有
 * 刚按的那一条在回弹。
 */
test('写后回源还在飞时，并发的那一发读不许拿到写之前的置顶', async () => {
  const ctx = makeCtx([
    mkSession('s-2', '刚置顶的', '/ws/a', 2000),
    mkSession('s-1', '早就置顶的', '/ws/a', 1000),
  ], { pinned: ['s-1'] });
  const before = await readSessions(ctx);
  assert.equal(before.items.find((item) => item.sessionId === 's-2').pinned, undefined,
    '写之前 s-2 还没置顶');

  // 用户在手机上按了图钉：宿主写进去了，插件记下「下一发读回源」。
  ctx.state.pinned = ['s-2', 's-1'];
  invalidateSessionList(ctx, 'dev-a');

  // 宿主紧接着推来一帧摘要（跑完一轮、改标题都会来）。它只能拿写之前的 `aux` 重建。
  applySessionListEvent(ctx, {
    type: 'session/summary',
    sessionId: 's-2',
    summary: { sessionId: 's-2', updatedAt: 2600, running: true, projections: { values: { title: '刚置顶的' } } },
  });

  // 回源那一发挂住宿主枚举（0.85 秒的那种慢），模拟 App 写后刷新还在路上。
  let release;
  ctx.state.holdList = { promise: new Promise((resolve) => { release = resolve; }) };
  const rebuilding = readSessions(ctx);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ctx.state.holdList, null, '回源那一发必须已经卡在宿主枚举上');

  // 断言失败时也要放行，别把整个用例挂死：30 毫秒后让宿主枚举落地（真实是 0.85 秒）。
  const releaseLater = setTimeout(() => release(), 30);
  // 这期间抽屉 / 轮询 / 已读回执带进来的另一发读：它拿不到「新数据」，但绝不能拿到旧答案。
  const concurrent = await readSessions(ctx);
  await rebuilding;
  clearTimeout(releaseLater);
  ctx.state.holdList = null;

  assert.equal(concurrent.items.find((item) => item.sessionId === 's-2').pinned, true,
    '写后并发的那一发读不许把写之前的清单下发（真机表现：图钉亮起又自己弹回去）');
  assert.equal(concurrent.items.find((item) => item.sessionId === 's-1').pinned, true,
    '写之前就置顶的那条不受影响 —— 真机上只有刚按的那一条在回弹，正是这份旧 aux 的形状');
});

test('全量重建失败时回上一份快照，别把侧栏清空', async () => {
  const ctx = makeCtx([mkSession('s-1', '旧标题', '/ws/a', 1000)]);
  const before = await readSessions(ctx);
  // 形状降级（没有 items）走 buildSessionsResponse 的 500 分支，但 handler 应当拿旧快照兜底。
  ctx.apiProxy.sessions.list = async () => ({ result: { ok: true, value: {} } });
  const after = await readSessions(ctx, '/api/mobile/v1/sessions?fresh=1');
  assert.deepEqual(after.items, before.items);
  // 2026-12-11：兜底那份必须标 stale。否则 App 会把一次失败当成干净对账（syncedAt 前进、
  // 补拉停掉），此后 ?rev= 又一直命中同一枚指纹 —— 侧栏停在旧清单上再也换不回来。
  assert.equal(after.stale, true, '旧快照兜底必须标 stale，App 才会继续补拉');
  assert.equal(sessionListProjectionOf(ctx).valid, false, '失败后投影仍是失效状态，下次继续重试');

  // 带 rev 的读也不能被「几十字节的 unchanged」洗成新鲜的：那同样是这份旧内容。
  const viaRev = await readSessions(ctx, `/api/mobile/v1/sessions?rev=${encodeURIComponent(before.revision)}`);
  assert.equal(viaRev.unchanged, undefined, '兜底不进 unchanged 短路');
  assert.equal(viaRev.stale, true);
  assert.deepEqual(viaRev.items, before.items);
});

test('新旧桌面：读失败、只有半页、缺身份都回旧清单，真正归档和删空仍可同步', async () => {
  const row = mkSession('active', '保留聊天', '/ws/a', 1000);
  const ctx = makeCtx([row]);
  ctx.get = name => name === 'currentAgentInfo' ? () => ({ id: 'a' }) : name === 'desktopHistory' ? {} : null;
  let archived = ['older'];
  ctx.apiProxy.workspace.list = async () => ({ result: { ok: true, value: { items: [], archivedSessionIds: archived } } });
  const before = await readSessions(ctx);
  const good = value => ({ result: { ok: true, value } });
  const fresh = '/api/mobile/v1/sessions?fresh=1';
  for (const reply of [
    good({ items: [] }), // 旧桌面断线专用的裸空包；另一份归档清单此时仍可读。
    good({ items: [], emptyConfirmed: true }),
    good({ items: [], emptyConfirmed: true, complete: true, partial: true }),
    good({ items: [], revision: 'incomplete' }),
    good({ items: [], generatedAt: 123, revision: 'registry', archivedSessionIds: [], emptyConfirmed: false }),
    good({ items: [], generatedAt: 124, revision: 'registry', archivedSessionIds: ['older'], emptyConfirmed: true }),
    good({ items: [mkSession('other', '半页', '/ws/b', 2000)], hasMore: true }),
    good({ items: [row, {}] }),
    { result: { ok: false, error: { code: 'host-session-list-degraded', message: '暂不可读取' } } },
  ]) {
    ctx.apiProxy.sessions.list = async () => reply;
    isolationSweepStateOf(ctx).lastAt = 0;
    const fallback = await readSessions(ctx, fresh);
    assert.deepEqual(fallback.items, before.items);
    assert.equal(fallback.revision, before.revision);
    assert.equal(fallback.stale, true);
    assert.equal(fallback.complete, undefined);
    assert.equal(fallback.removedSessionIds, undefined);
    assert.equal(sessionListProjectionOf(ctx).valid, false);
    // 没有旧清单（或异步镜像构建）时，上游必须收到失败，不能缓存空。
    const built = await buildSessionsResponse(ctx);
    assert.equal(built.status, 500);
    assert.equal(built.body.items, undefined);
    assert.equal(isolationSweepStateOf(ctx).lastAt, 0, '失败读连工作树回收节流的账也不能推进');
  }
  archived = ['older', 'active'];
  ctx.apiProxy.sessions.list = async () => good({ items: [row], emptyConfirmed: false });
  const archivedView = await readSessions(ctx, '/api/mobile/v1/sessions?archived=1');
  assert.deepEqual(archivedView.items.map(item => item.sessionId), ['active']);
  assert.equal(archivedView.complete, undefined);
  assert.equal(archivedView.archived, undefined, '旧共享登记中同名行的归属尚未得到确认');
  assert.equal(archivedView.items[0].archived, undefined);
  const unproved = await readSessions(ctx, fresh);
  assert.equal(unproved.removedSessionIds, undefined);
  assert.deepEqual(unproved.items.map(item => item.sessionId), ['active']);
  ctx.apiProxy.sessions.list = async () => good({ items: [{ ...row, archived: true }] });
  const proved = await readSessions(ctx, '/api/mobile/v1/sessions?archived=1');
  assert.equal(proved.archived, true);
  assert.equal(proved.items[0].archived, true);
  const emptyPage = await readSessions(ctx, '/api/mobile/v1/sessions?archived=1&offset=1&limit=1');
  assert.deepEqual(emptyPage.items, []);
  assert.equal(emptyPage.complete, undefined);
  const defaultView = await readSessions(ctx, fresh);
  assert.deepEqual(defaultView.items, []);
  assert.equal(defaultView.emptyConfirmed, false);
  assert.equal(defaultView.complete, undefined);
  assert.equal(defaultView.sessionSource, 'desktop:a');
  assert.deepEqual(defaultView.removedSessionIds, ['active'], '跨 Agent 的工作区登记只可点名由真实来源证实归档的行');
  const generation = sessionListProjectionOf(ctx).buildGeneration;
  assert.deepEqual((await readSessions(ctx)).removedSessionIds, ['active']);
  assert.equal(sessionListProjectionOf(ctx).buildGeneration, generation, '投影命中使用同一份已核验清单');
  const mirror = await buildSessionsResponse(ctx, 'legacy', undefined, false, false, null, { mirror: true });
  assert.deepEqual(mirror.body.items, []);
  assert.equal(mirror.body.complete, undefined);
  assert.equal(mirror.body.removedSessionIds, undefined);
  assert.equal(defaultView.stale, undefined);
  ctx.apiProxy.sessions.list = async () => good({ items: [], emptyConfirmed: true, complete: true });
  isolationSweepStateOf(ctx).lastAt = 0;
  const empty = await readSessions(ctx, fresh);
  assert.deepEqual(empty.items, []);
  assert.equal(empty.emptyConfirmed, true);
  assert.equal(empty.complete, true);
  assert.equal(empty.stale, undefined);
  assert.equal(empty.removedSessionIds, undefined);
  assert.equal(isolationSweepStateOf(ctx).lastAt, 0, '该视图确认为空也不能凭缺席回收工作树');
  ctx.apiProxy.sessions.list = async () => good({ items: [] });
  const failedWithEmptyCache = makeRes();
  await handleSessions(ctx, makeReq(fresh), failedWithEmptyCache);
  assert.equal(failedWithEmptyCache.status, 500, '旧缓存恰好为空也不能替这次失败确认删空');
  assert.equal(failedWithEmptyCache.body.items, undefined);
});

test('Agent 换代后，即使两边行内容相同也要回当前来源，不能复用旧指纹', async () => {
  const ctx = makeCtx([mkSession('same', '同名', '/ws', 100)]);
  let agent = 'a';
  ctx.get = name => name === 'currentAgentInfo' ? () => ({ id: agent }) : null;
  const before = await readSessions(ctx);
  agent = 'b';
  const after = await readSessions(ctx, '/api/mobile/v1/sessions?rev=' + before.revision);
  assert.equal(before.sessionSource, 'desktop:a');
  assert.equal(after.sessionSource, 'desktop:b');
  assert.notEqual(after.revision, before.revision);
  assert.equal(after.items[0].sessionId, 'same');
});

test('两家 Agent 在同一投影代次交错读取，各自使用自己的宿主 RPC', async () => {
  const ctx = makeCtx([]);
  let agent = 'a', release;
  const held = new Promise(resolve => { release = resolve; });
  ctx.get = name => name === 'currentAgentInfo' ? () => ({ id: agent }) : null;
  const calls = [];
  ctx.apiProxy.sessions.list = async () => {
    const owner = agent;
    calls.push(owner);
    if (owner === 'a') await held;
    return { result: { ok: true, value: { items: [mkSession(owner, owner, '/ws', 100)] } } };
  };
  const old = buildSessionsResponse(ctx);
  agent = 'b';
  const fresh = buildSessionsResponse(ctx);
  release();
  const [before, after] = await Promise.all([old, fresh]);
  assert.deepEqual(calls, ['a', 'b']);
  assert.equal(before.status, 500);
  assert.equal(after.body.sessionSource, 'desktop:b');
  assert.deepEqual(after.body.items.map(row => row.sessionId), ['b']);
});

test('没有身份服务的老桌面仍不可拿工作区元数据确认会话归属或删空', async () => {
  const ctx = makeCtx([]);
  const value = { revision: 'workspace', generatedAt: 88, archivedSessionIds: ['x'], emptyConfirmed: true, items: [] };
  ctx.apiProxy.sessions.list = async () => ({ result: { ok: true, value } });
  assert.equal((await buildSessionsResponse(ctx)).status, 500);
  value.items = [mkSession('x', '仍在的会话', '/ws', 100)];
  const observation = await buildSessionsResponse(ctx);
  assert.equal(observation.body.items[0].sessionId, 'x');
  assert.equal(observation.body.sessionSource, '');
  assert.equal(observation.body.removedSessionIds, undefined);
});

test('默认空清单尚在重建时收到新会话，旧构建不能宣称已经删空', async () => {
  const ctx = makeCtx([]);
  let release;
  ctx.state.holdList = { promise: new Promise(resolve => { release = resolve; }) };
  const res = makeRes();
  const reading = handleSessions(ctx, makeReq('/api/mobile/v1/sessions?fresh=1'), res);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ctx.state.holdList, null);
  applySessionListEvent(ctx, { type: 'session/summary', summary: mkSession('arrived', '新聊天', '/ws', 100) });
  release();
  await reading;
  assert.equal(res.status, 500);
  assert.equal(res.body.complete, undefined);
  assert.equal(res.body.emptyConfirmed, undefined);
});

test('过期的归档集合不能关闭对话，桌面同份清单自带的归档信息仍可生效', async () => {
  const row = mkSession('active', '聊天', '/ws/a', 1000);
  const ctx = makeCtx([row]);
  ctx.apiProxy.workspace.list = async () => ({ result: { ok: true, value: { archivedSessionIds: ['active'], stale: true } } });
  assert.deepEqual((await readSessions(ctx)).items.map(item => item.sessionId), ['active']);
  assert.equal((await buildSessionsResponse(ctx, 'legacy', undefined, true, true)).status, 500);
  ctx.apiProxy.sessions.list = async () => ({ result: { ok: true, value: { items: [row], archivedSessionIds: ['active'] } } });
  assert.equal((await readSessions(ctx, '?fresh=1')).emptyConfirmed, true);
});

// 2026-12-15：摘要帧在投影失效 / 正在重建时被丢弃要留回源重建标记；生成的列表响应用
// 投影的内容变化时间（generatedAt），5 分钟老化看宿主整份重建时间，不能被告摘要帧续期。
test('投影重建在飞时到达的摘要帧会留下回源重建标记，重建完成后下一读再问宿主', async () => {
  const ctx = makeCtx([mkSession('s-1', '旧标题', '/ws/a', 1000)]);
  await readSessions(ctx);
  assert.equal(ctx.state.listCalls, 1);

  ctx.state.items = [mkSession('s-1', '写后标题', '/ws/a', 2000)];
  const archived = 'late-archive';
  bindSession(archived, { sessionSource: 'dsh', repoRoot: testHome, cwd: path.join(testHome, 'missing-worktree') });
  ctx.apiProxy.workspace.list = async () => ({ result: { ok: true, value: { items: [], archivedSessionIds: [archived] } } });
  let release;
  ctx.state.holdList = { promise: new Promise((resolve) => { release = resolve; }) };
  const rebuilding = readSessions(ctx, '/api/mobile/v1/sessions?fresh=1');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ctx.state.holdList, null, 'fresh 回源应已卡在宿主枚举上');
  assert.ok(sessionListProjectionOf(ctx).buildPromise, 'fresh 读在飞时投影应有在途构建');

  // 摘要帧在宿主整份清单还在飞的时候到达：无法安全并进投影，必须留下重建标记。
  applySessionListEvent(ctx, {
    type: 'session/summary',
    summary: { sessionId: 's-1', updatedAt: 3000, running: true, projections: { values: { title: '摘要帧标题' } } },
  });
  assert.equal(sessionListProjectionOf(ctx).rebuildNeeded, true, '被丢弃的摘要帧必须留下必须回源重建的标记');

  release();
  const first = await rebuilding;
  assert.equal(first.items[0].title, '写后标题');
  assert.equal(first.stale, true);
  assert.equal(first.removedSessionIds, undefined);
  assert.ok(isolationOf(archived), '作废的非空构建不能连旧目录登记也提前清掉');
  assert.equal(sessionListProjectionOf(ctx).valid, true);
  assert.equal(sessionListProjectionOf(ctx).rebuildNeeded, true, '重建期间丢帧，重建落地后仍要再回源');

  ctx.state.items = [mkSession('s-1', '摘要帧标题', '/ws/a', 3000, { running: true })];
  const next = await readSessions(ctx);
  assert.equal(ctx.state.listCalls, 3, '下一读必须回源，不能继续拿丢帧后的旧投影');
  assert.equal(next.items[0].title, '摘要帧标题');
  assert.deepEqual(next.removedSessionIds, [archived]);
  assert.equal(isolationOf(archived), null, '当前同源构建取得真实回执后才释放对应登记');
});

test('投影派生响应的 generatedAt 是内容变化时间：未变化不变，摘要帧更新后前进', async () => {
  const ctx = makeCtx([mkSession('s-1', '旧标题', '/ws/a', 1000)]);
  const realNow = Date.now;
  let clock = 1_000_000_000_000;
  Date.now = () => clock;
  try {
    const first = await readSessions(ctx);
    clock += 5_000;
    const second = await readSessions(ctx);
    assert.equal(second.generatedAt, first.generatedAt, '未变化时 generatedAt 不许每次请求都取 Date.now()');

    clock += 1_000;
    applySessionListEvent(ctx, {
      type: 'session/summary',
      summary: { sessionId: 's-1', updatedAt: 2000, running: true, projections: { values: { title: '摘要帧改的' } } },
    });
    const third = await readSessions(ctx);
    assert.equal(third.generatedAt, clock, '摘要帧更新后 generatedAt 前进到内容变化时刻');
    assert.ok(third.generatedAt > first.generatedAt);
  } finally { Date.now = realNow; }
});

// 2026-12-19：需求变更为「投影 30 秒可信窗口」——摘要帧维护的投影最多撑 30 秒，超过就回源
// 整份重建，避免漏帧时手机带旧 rev 被 unchanged 钉住；5 分钟老化改为约束重建后的新投影。
test('摘要帧最多撑 30 秒可信窗口，过期回源重建；5 分钟老化按重建时刻另算', async () => {
  const ctx = makeCtx([mkSession('s-1', '旧标题', '/ws/a', 1000)]);
  const realNow = Date.now;
  let clock = 1_000_000_000_000;
  Date.now = () => clock;
  try {
    await readSessions(ctx);
    assert.equal(ctx.state.listCalls, 1);
    clock += 29_000;
    applySessionListEvent(ctx, {
      type: 'session/summary',
      summary: { sessionId: 's-1', updatedAt: 2000, running: true, projections: { values: { title: '摘要帧标题' } } },
    });
    const hit = await readSessions(ctx);
    assert.equal(ctx.state.listCalls, 1, '30 秒内摘要帧维护的投影仍可命中');
    assert.equal(hit.items[0].title, '摘要帧标题');
    clock += 2_000;
    await readSessions(ctx);
    assert.equal(ctx.state.listCalls, 2, '超过 30 秒可信窗口，漏帧投影必须回源整份重建');
    clock += 5 * 60 * 1000 + 1;
    await readSessions(ctx);
    assert.equal(ctx.state.listCalls, 3, '重建后的投影继续守 5 分钟老化');
  } finally { Date.now = realNow; }
});

// 2026-12-30：整份 items 摘要帧按帧内集合替换投影，缺席行不许赖着；空整份帧作废投影。
test('整份 items 摘要帧替换投影，缺席的旧会话不再残留；空整帧强制回源', async () => {
  const ctx = makeCtx([mkSession('old-1', '旧会话', '/ws/a', 1000), mkSession('old-2', '另一条', '/ws/a', 900)]);
  const first = await readSessions(ctx);
  assert.equal(first.items.length, 2);
  const projection = sessionListProjectionOf(ctx);
  assert.equal(projection.valid, true);

  applySessionListEvent(ctx, {
    type: 'session/summary',
    items: [mkSession('new-1', '新会话', '/ws/a', 3000)],
  });
  assert.deepEqual(projection.rawSummaries.map((row) => row.sessionId), ['new-1'], '整份帧里缺席的旧行必须清掉');
  assert.equal(projection.rows.length, 1);
  assert.equal(projection.valid, true);
  const second = await readSessions(ctx);
  assert.equal(ctx.state.listCalls, 1, '整份帧仍然命中投影，不必每次回源');
  assert.deepEqual(second.items.map((row) => row.sessionId), ['new-1']);

  // 变异：把 fullList 起手改回 projection.rawSummaries，上面那条缺席行断言立刻红。
  applySessionListEvent(ctx, { type: 'session/summary', items: [] });
  assert.equal(projection.valid, false, '空整份帧必须让投影失效，不能留着上一份旧清单');
});

// 2026-12-15：等待最多 20 条消息预览期间，投影已经有效、宿主清单也已取完（building 归零），
// 只有 buildPromise 还在。此间到达的摘要帧必须能并进投影，不能被当成「重建中」丢掉并置
// rebuildNeeded，否则下一次读又全量回源、预览永远补不上。
test('等待预览期间到达的摘要帧并进投影，不置回源标记，下一次读仍命中投影', async () => {
  const ctx = makeCtx([mkSession('s-1', '旧标题', '/ws/a', 1000)]);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  ctx.apiProxy.sessions.history = async () => {
    await gate;
    return { result: { ok: true, value: { events: [] } } };
  };
  const pending = readSessions(ctx);
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => setImmediate(resolve));
  const projection = sessionListProjectionOf(ctx);
  assert.equal(ctx.state.listCalls, 1);
  assert.ok(projection.valid, '宿主清单一取到投影就有效');
  assert.equal(projection.building, 0, '宿主清单已取完，building 归零');
  assert.ok(projection.buildPromise, '读列表还在等预览，buildPromise 仍在');

  for (const [updatedAt, title] of [[2000, '摘要帧一'], [2500, '摘要帧二']]) {
    applySessionListEvent(ctx, {
      type: 'session/summary',
      summary: { sessionId: 's-1', updatedAt, running: true, projections: { values: { title } } },
    });
    assert.equal(projection.rebuildNeeded, false, '等待预览期间丢帧会逼下一次读全量回源');
    assert.equal(projection.rows[0].base.title, title, '摘要帧要能正常并进投影');
  }
  release();
  await pending;

  const next = await readSessions(ctx);
  assert.equal(ctx.state.listCalls, 1, '下一次读必须命中投影，不再全量回源');
  assert.equal(next.items[0].title, '摘要帧二');
});
