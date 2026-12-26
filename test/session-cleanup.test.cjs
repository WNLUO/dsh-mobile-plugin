// 会话清理覆盖 JSONL 启动删除与 SQLite 拒绝、留队及不解档。
// 2026-12-23：补目录名被 encodeSegment 转义时的归档孤儿修剪回归与变异证明。
'use strict';

/**
 * 会话清理的两半：agent 工具 `session_cleanup` 的删除分支只排队、不碰宿主归档集合；
 * 队里的日志与归档集合里那些日志已经没了的老 id 都只在宿主启动时处理一次。
 *
 * 移动端那条路由（/workspace/clear-archived）另有 test/archive-clean.test.cjs，两边共用
 * lib/session-cleanup.cjs 的同一份落地代码，所以两边都得钉住同一套口径。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { zstdCompressSync } = require('node:zlib');
const {
  cleanupSessions,
  pruneOrphanedArchivedSessions,
  pruneOrphanedArchivedSessionsOnce,
  deleteQueuedArchivedSessions,
  queueArchivedClearIds,
  readPendingArchivedClearIds,
} = require('../lib/session-cleanup.cjs');

/** 造一份宿主真会写出来的会话日志（0 代以外都带 `.vN`，压缩件带 `.zstd`）。 */
function writeSession(home, sessionId) {
  const directory = path.join(home, 'sessions', '--home-node--', sessionId);
  fs.mkdirSync(directory, { recursive: true });
  const header = Buffer.from(`${JSON.stringify({ id: sessionId, cwd: '/home/node' })}\n`);
  fs.writeFileSync(path.join(directory, 'session.v4.jsonl.zstd'), zstdCompressSync(header));
  return directory;
}

function withHome(run) {
  return async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-session-cleanup-'));
    const previousHome = process.env.DSH_HOME;
    process.env.DSH_HOME = home;
    try {
      await run(home);
    } finally {
      if (previousHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previousHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  };
}

function envelope(value) {
  return { result: { ok: true, value } };
}

/** cleanupSessions 的最小假 ctx：列表里有什么就选什么。 */
function cleanupCtx(sessionIds) {
  return {
    apiProxy: {
      sessions: { list: async () => envelope({ items: sessionIds.map((sessionId) => ({ sessionId })) }) },
      workspace: {
        list: async () => envelope({ archivedSessionIds: sessionIds }),
        archiveSession: async () => envelope({}),
        unarchiveSession: async () => envelope({}),
      },
    },
  };
}

test('archive 分支不受影响：归档仍然当场写回宿主', withHome(async (home) => {  writeSession(home, 'session-old');
  const ctx = cleanupCtx(['session-old']);
  const archived = [];
  ctx.apiProxy.workspace.archiveSession = async (request) => {
    archived.push(request.payload.sessionId);
    return envelope({});
  };

  const outcome = await cleanupSessions(ctx, { action: 'archive', olderThanMinutes: 0, sessionIds: ['session-old'] });

  assert.equal(outcome.archived, 1);
  assert.deepEqual(archived, ['session-old'], '归档是一次宿主写，与删磁盘无关，不许跟着改成排队');
}));

test('delete：只排队，进程里一条日志都不删、也不擦宿主归档集合', withHome(async (home) => {
  // 进程活着时删日志，宿主随时可能去打开一条已经不存在的文件 —— 那是未捕获的 ENOENT，
  // 宿主对未捕获异常零容忍，整个进程退出（2026-10-20 桌面端闪退就是这么来的）。
  const doomed = ['session-a', 'session-b'].map((id) => writeSession(home, id));
  const unarchived = [];
  const ctx = {
    apiProxy: {
      sessions: { list: async () => envelope({ items: [{ sessionId: 'session-a' }, { sessionId: 'session-b' }] }) },
      workspace: {
        list: async () => envelope({ archivedSessionIds: ['session-a', 'session-b'] }),
        archiveSession: async () => envelope({}),
        // 进程里擦归档集合 = 把桌面端快照里已经删掉的行放回正常列表。这里一次都不许调。
        unarchiveSession: async (request) => {
          unarchived.push(request.payload.sessionId);
          return envelope({});
        },
      },
    },
  };

  const outcome = await cleanupSessions(ctx, { action: 'delete', confirm: true, sessionIds: ['session-a', 'session-b'] });

  assert.equal(outcome.deleted, 2, '排进队列即视为这次要清掉的条数');
  assert.deepEqual(unarchived, [], '删日志就够；归档集合留到宿主启动时修剪');
  for (const directory of doomed) assert.equal(fs.existsSync(directory), true, '进程里不许删磁盘');
  assert.deepEqual(readPendingArchivedClearIds().sort(), ['session-a', 'session-b'], '两条都排进了待删队列');
}));

test('delete：删之前先把这批会话的用量采进统计账本', withHome(async () => {
  // 日志一没，那部分用量就永远读不出来了；手机那个「清理已归档」按钮一直有这一刀，
  // agent 这条删除路以前没有 —— 走它删掉的会话，上次采集之后的那一截增量就白丢。
  const statsLedger = require('../lib/mobile/stats-ledger.cjs');
  statsLedger.forgetLedger();
  try {
    const ctx = {
      apiProxy: {
        sessions: {
          list: async () => envelope({ items: [{ sessionId: 'session-a', cwd: '/home/node', updatedAt: Date.now() }] }),
          projections: async (request) => envelope({
            values: request.payload.sessionId === 'session-a'
              ? {
                tokenUsage: { uncachedInputTokens: 120, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 30 },
                sessionStats: { turns: 2, steps: 3, llmMs: 100, toolMs: 0 },
              }
              : {},
          }),
          // 事件流窗口：这一刀只关心「用量别丢」，日志里没有事件就全走 history（无日期）。
          history: async () => envelope({ events: [] }),
        },
        workspace: {
          list: async () => envelope({ archivedSessionIds: ['session-a'] }),
          archiveSession: async () => envelope({}),
        },
      },
    };

    const outcome = await cleanupSessions(ctx, { action: 'delete', confirm: true, sessionIds: ['session-a'] });
    assert.equal(outcome.deleted, 1);

    const book = statsLedger.readLedger();
    assert.equal(book.sessions['session-a'].billed.uncachedInputTokens, 120, '删除前的用量进了账本');
    assert.equal(book.sessions['session-a'].billed.turns, 2);
    // 决策：首采那笔（这条会话是第一次被采到）不进按天账 —— 它没有日期，只进累计与 history。
    // 以前记到「最后活动日」，安装 / 升级当天就是一根几十倍的尖柱。
    assert.equal(book.sessions['session-a'].history.outputTokens, 30, '历史那一格记着这 30');
    assert.equal(
      Object.values(book.days).reduce((sum, day) => sum + day.outputTokens, 0),
      0,
      '首采不写按天账，删除补采也一样',
    );
    assert.equal(
      statsLedger.summarize(book, 'all', Date.now()).kpi.outputTokens,
      30,
      'all 那档仍等于这条会话的累计',
    );
  } finally {
    statsLedger.forgetLedger();
  }
}));

test('启动删队列：真删日志之前先定向补采那批会话（入队到启动之间可能隔着一次重启）', withHome(async (home) => {
  // 入队那一刻的一刀补采发生在进程活着的时候，而日志要到下次启动才删。中间这段时间里
  // 会话完全可能继续被用，那一截用量只有删除这一刻才采得到 —— 漏了它，删完就永远丢了。
  writeSession(home, 'session-doomed');
  writeSession(home, 'session-untracked');
  queueArchivedClearIds(['session-doomed']);
  const statsLedger = require('../lib/mobile/stats-ledger.cjs');
  statsLedger.forgetLedger();
  const projectCalls = [];
  const ctx = {
    apiProxy: {
      sessions: {
        list: async () => envelope({
          items: [
            { sessionId: 'session-doomed', cwd: '/home/node', updatedAt: Date.now() },
            { sessionId: 'session-untracked', cwd: '/home/node', updatedAt: Date.now() },
          ],
        }),
        projections: async (request) => {
          projectCalls.push(request.payload.sessionId);
          return envelope({
            values: request.payload.sessionId === 'session-doomed'
              ? {
                tokenUsage: { uncachedInputTokens: 77, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 7 },
                sessionStats: { turns: 1, steps: 1, llmMs: 0, toolMs: 0 },
              }
              : {
                tokenUsage: { uncachedInputTokens: 999, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 99 },
                sessionStats: { turns: 1, steps: 1, llmMs: 0, toolMs: 0 },
              },
          });
        },
        // 日志里没有事件：这一刀只关心用量别丢，全走 history（无日期）。
        history: async () => envelope({ events: [] }),
      },
      workspace: { list: async () => envelope({ archivedSessionIds: [] }) },
    },
  };

  try {
    const sweep = await deleteQueuedArchivedSessions(undefined, ctx);
    assert.deepEqual(sweep.deleted, ['session-doomed']);
    assert.deepEqual(projectCalls, ['session-doomed'], '只采队里真有日志的那条，别为别的会话白花预算');
    const book = statsLedger.readLedger();
    assert.equal(book.sessions['session-doomed'].billed.uncachedInputTokens, 77, '删之前的最后一截进了账本');
    assert.equal(book.sessions['session-doomed'].lastText, '', '这一刀同样跳过预览：时间要花在数字上');
  } finally {
    statsLedger.forgetLedger();
  }
}));

test('启动删队列：没有宿主能力（ctx 缺失）时补采跳过，删除照做', withHome(async (home) => {
  const doomed = writeSession(home, 'session-doomed');
  queueArchivedClearIds(['session-doomed']);
  const sweep = await deleteQueuedArchivedSessions();
  assert.deepEqual(sweep.deleted, ['session-doomed']);
  assert.equal(fs.existsSync(doomed), false, '补采是旁路，它缺了不该挡住删除');
}));

test('启动删队列：Windows 上目录被宿主的锁文件占住（ENOTEMPTY）时，日志已删就算删成', withHome(async (home) => {
  const locked = writeSession(home, 'session-locked');
  const next = writeSession(home, 'session-next');
  queueArchivedClearIds(['session-locked', 'session-next']);
  const realRmSync = fs.rmSync;
  let injected = false;
  // 模拟 Windows：日志已经被 unlink 掉，目录里只剩宿主握着句柄的 session.lock
  // （delete-pending），rmdir 于是报 ENOTEMPTY —— 真机报错就是这个。
  fs.rmSync = (target, options) => {
    if (!injected && target === locked) {
      injected = true;
      fs.writeFileSync(path.join(locked, 'session.lock'), '');
      fs.unlinkSync(path.join(locked, 'session.v4.jsonl.zstd'));
      const error = new Error(`ENOTEMPTY: directory not empty, rmdir '${target}'`);
      error.code = 'ENOTEMPTY';
      throw error;
    }
    return realRmSync(target, options);
  };
  try {
    const sweep = await deleteQueuedArchivedSessions();
    assert.deepEqual(sweep.deleted.sort(), ['session-locked', 'session-next']);
    assert.deepEqual(sweep.kept, []);
    assert.equal(injected, true, '这条用例必须真的走到 ENOTEMPTY 分支');
    assert.equal(fs.existsSync(path.join(locked, 'session.v4.jsonl.zstd')), false, '日志已经删掉');
    assert.equal(fs.existsSync(next), false, '前一条的 ENOTEMPTY 不许连累后面的会话');
    assert.deepEqual(readPendingArchivedClearIds(), [], '删成的都出队');
  } finally {
    fs.rmSync = realRmSync;
  }
}));

test('启动删队列：目录删不掉且日志还在时，那个 id 留在队里等下次启动', withHome(async (home) => {
  const kept = writeSession(home, 'session-kept');
  queueArchivedClearIds(['session-kept']);
  const realRmSync = fs.rmSync;
  fs.rmSync = (target, options) => {
    if (target === kept) {
      const error = new Error(`ENOTEMPTY: directory not empty, rmdir '${target}'`);
      error.code = 'ENOTEMPTY';
      throw error;
    }
    return realRmSync(target, options);
  };
  const logs = [];
  try {
    const sweep = await deleteQueuedArchivedSessions((message) => logs.push(message));
    assert.deepEqual(sweep.deleted, [], '日志还在就不算删成');
    assert.deepEqual(sweep.kept, ['session-kept'], '删不掉的必须留在队里，下次启动再试');
    assert.deepEqual(readPendingArchivedClearIds(), ['session-kept']);
    assert.equal(fs.existsSync(path.join(kept, 'session.v4.jsonl.zstd')), true, '日志没删掉就是真失败');
    assert.equal(logs.length, 1);
    assert.match(logs[0], /删除会话 session-kept 失败/);
  } finally {
    fs.rmSync = realRmSync;
  }
}));

test('启动修剪：只擦日志已经不在磁盘上的 id，还在盘上的一个都不动', withHome(async (home) => {
  const alive = writeSession(home, 'session-alive');
  const unarchived = [];
  const ctx = {
    apiProxy: {
      workspace: {
        list: async () => envelope({ archivedSessionIds: ['session-alive', 'session-gone', 'session-never-logged'] }),
        unarchiveSession: async (request) => {
          unarchived.push(request.payload.sessionId);
          return envelope({});
        },
      },
    },
  };

  const pruned = await pruneOrphanedArchivedSessions(ctx);

  assert.equal(pruned, 2);
  assert.deepEqual([...unarchived].sort(), ['session-gone', 'session-never-logged'], '日志还在的归档会话不许被移出归档');
  assert.equal(fs.existsSync(alive), true);
}));

test('启动修剪：日志读不出来也算还在，不许把一条还有日志的会话移出归档', withHome(async (home) => {
  // 压缩件坏了、header 解析不出来时，删除路径会跳过它（日志还在），修剪也必须一样保守。
  const directory = path.join(home, 'sessions', '--home-node--', 'session-corrupt');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'session.v4.jsonl.zstd'), Buffer.from('not zstd at all'));
  const unarchived = [];
  const ctx = {
    apiProxy: {
      workspace: {
        list: async () => envelope({ archivedSessionIds: ['session-corrupt'] }),
        unarchiveSession: async (request) => {
          unarchived.push(request.payload.sessionId);
          return envelope({});
        },
      },
    },
  };

  assert.equal(await pruneOrphanedArchivedSessions(ctx), 0);
  assert.deepEqual(unarchived, []);
}));

async function expectEncodedArchivedSessionKept(implementation = {
  pruneOrphanedArchivedSessions,
  pruneOrphanedArchivedSessionsOnce,
}) {
  await withHome(async (home) => {
    // 宿主 encodeSegment 把 id 里的 `@` 转成 `~0040` 写进目录名，header.id 仍是原始 id。
    const sessionId = 'session-bot@im.wechat';
    const directory = path.join(home, 'sessions', '--home-node--', 'session-bot~0040im.wechat');
    fs.mkdirSync(directory, { recursive: true });
    const header = Buffer.from(`${JSON.stringify({ id: sessionId, cwd: '/home/node' })}\n`);
    fs.writeFileSync(path.join(directory, 'session.v4.jsonl.zstd'), zstdCompressSync(header));
    const unarchived = [];
    const ctx = {
      apiProxy: {
        workspace: {
          list: async () => envelope({ archivedSessionIds: [sessionId] }),
          unarchiveSession: async (request) => {
            unarchived.push(request.payload.sessionId);
            return envelope({});
          },
        },
      },
    };

    delete globalThis[Symbol.for('dsh-mobile-plugin.archived-prune')];
    try {
      assert.equal(await implementation.pruneOrphanedArchivedSessions(ctx), 0, '编码目录名会话不能被算成孤儿');
      assert.deepEqual(unarchived, [], 'unarchiveSession 零调用');
      await implementation.pruneOrphanedArchivedSessionsOnce(ctx, () => {});
      assert.deepEqual(unarchived, [], '启动收尾同样不许擦掉仍有日志的编码目录名会话');
    } finally {
      delete globalThis[Symbol.for('dsh-mobile-plugin.archived-prune')];
    }
  })();
}

test('启动修剪：目录名被 encodeSegment 转义的归档会话不许误判成孤儿', () => expectEncodedArchivedSessionKept());

test('启动修剪：擦不动的不算修剪成功', withHome(async () => {
  const ctx = {
    apiProxy: {
      workspace: {
        list: async () => envelope({ archivedSessionIds: ['session-gone'] }),
        unarchiveSession: async () => ({ result: { ok: false, error: { code: 'gateway/unavailable', message: '宿主不在' } } }),
      },
    },
  };

  assert.equal(await pruneOrphanedArchivedSessions(ctx), 0);
}));

test('启动修剪：本次刚删掉日志的 id 这一轮不擦，留到下一次启动', withHome(async (home) => {
  // 桌面端的会话列表是「启动快照 + 增量」，宿主启动和删日志是并发的：快照可能先把这些行
  // 带走。这一轮就擦集合的话，宿主一广播「归档变了」，它们又会被放回正常列表。
  const doomed = writeSession(home, 'session-doomed');
  queueArchivedClearIds(['session-doomed']);
  const unarchived = [];
  const ctx = {
    apiProxy: {
      workspace: {
        list: async () => envelope({ archivedSessionIds: ['session-doomed', 'session-old-orphan'] }),
        unarchiveSession: async (request) => {
          unarchived.push(request.payload.sessionId);
          return envelope({});
        },
      },
    },
  };

  const sweep = await deleteQueuedArchivedSessions(undefined, ctx);
  assert.deepEqual(sweep.deleted, ['session-doomed'], '这次启动先把日志删掉');
  assert.equal(fs.existsSync(doomed), false);

  assert.equal(await pruneOrphanedArchivedSessions(ctx, sweep.deleted), 1, '这一轮只擦启动前就已经没有日志的 id');
  assert.deepEqual(unarchived, ['session-old-orphan'], '刚删掉的那条这次不许放出来');

  // 下一次启动：它已经「启动前就没有日志」，这时才擦，任何新快照里都不会再有这一行。
  await pruneOrphanedArchivedSessions(ctx);
  assert.ok(unarchived.includes('session-doomed'), '下一次启动才擦掉这次刚删的那条');
}));

test('启动收尾：本次删掉的 id 不在同一次启动里擦归档集合', withHome(async (home) => {
  delete globalThis[Symbol.for('dsh-mobile-plugin.archived-prune')];
  const doomed = writeSession(home, 'session-doomed');
  queueArchivedClearIds(['session-doomed']);
  const unarchived = [];
  const logs = [];
  const ctx = {
    apiProxy: {
      workspace: {
        list: async () => envelope({ archivedSessionIds: ['session-doomed'] }),
        unarchiveSession: async (request) => {
          unarchived.push(request.payload.sessionId);
          return envelope({});
        },
      },
    },
  };
  try {
    await pruneOrphanedArchivedSessionsOnce(ctx, (message) => logs.push(message));
    assert.equal(fs.existsSync(doomed), false, '日志这次就删掉');
    assert.deepEqual(unarchived, [], '刚删掉的 id 这一轮不许擦归档集合');
    assert.ok(logs.some((line) => /deleted 1 session logs/.test(line)));
  } finally {
    delete globalThis[Symbol.for('dsh-mobile-plugin.archived-prune')];
  }
}));

test('启动收尾：队里的日志先删掉，宿主的 workspace 还没就绪就重试，整轮只跑一次', withHome(async (home) => {
  // 代际热替换会重跑 apply，但桌面端那份会话列表快照挂在同一个宿主进程上：这份「进程里
  // 不许动磁盘、不许擦归档集合」的约束必须按进程而不是按代来守。
  const doomed = writeSession(home, 'session-doomed');
  queueArchivedClearIds(['session-doomed']);
  let listCalls = 0;
  const logs = [];
  const ctx = {
    apiProxy: {
      workspace: {
        list: async () => {
          listCalls += 1;
          throw new Error('宿主不在');
        },
      },
    },
  };

  await pruneOrphanedArchivedSessionsOnce(ctx, (message) => logs.push(message));
  const callsAfterFirst = listCalls;
  await pruneOrphanedArchivedSessionsOnce(ctx, (message) => logs.push(message));

  // 日志先删掉了：这一步不依赖宿主，也不该被后面的失败连坐。
  assert.equal(fs.existsSync(doomed), false);
  assert.deepEqual(readPendingArchivedClearIds(), [], '删成的已经出队');
  // 0.2.x 的 workspace.list 是 workspace.follow 的首帧，刚启动时常常还没开出来：
  // 失败要重试几次，不能像以前那样一次失败就把这一轮收尾整个丢掉。
  assert.ok(callsAfterFirst > 1, `workspace.list 失败后应重试，实际只调了 ${callsAfterFirst} 次`);
  assert.equal(listCalls, callsAfterFirst, '第二次调用整轮不再跑（每进程一次）');
  assert.equal(logs.length, 2, '一行删队列、一行修剪最终失败');
  assert.match(logs[1], /宿主不在/);
}));

test('delete：主会话被删时连带它派出的子代理会话（含多层）一起入队', withHome(async (home) => {
  // 列表不显示子会话，所以主会话一旦永久删除，它们再没有任何入口；不级联就会变成孤儿。
  for (const id of ['session-parent', 'session-child', 'session-grandchild', 'session-unrelated']) {
    writeSession(home, id);
  }
  const ctx = {
    apiProxy: {
      sessions: {
        list: async () => envelope({ items: [
          { sessionId: 'session-parent' },
          { sessionId: 'session-child', origin: 'subagent', parentSessionId: 'session-parent' },
          { sessionId: 'session-grandchild', origin: 'subagent', parentSessionId: 'session-child' },
          { sessionId: 'session-unrelated', origin: 'subagent', parentSessionId: 'session-elsewhere' },
        ] }),
      },
      workspace: {
        list: async () => envelope({ archivedSessionIds: ['session-parent'] }),
        archiveSession: async () => envelope({}),
      },
    },
  };

  const outcome = await cleanupSessions(ctx, { action: 'delete', confirm: true, sessionIds: ['session-parent'] });

  assert.equal(outcome.deleted, 3, '回执报的是这次排进队列的条数');
  assert.deepEqual(
    readPendingArchivedClearIds().sort(),
    ['session-child', 'session-grandchild', 'session-parent'],
    '子会话与孙会话都跟着主会话入队，不相干的子代理不动',
  );
  assert.deepEqual(outcome.sessionIds.sort(), ['session-child', 'session-grandchild', 'session-parent']);
}));

test('启动清扫：父会话已经不在的子代理入队删除，父还在的不动', withHome(async (home) => {
  delete globalThis[Symbol.for('dsh-mobile-plugin.archived-prune')];
  const orphan = writeSession(home, 'session-orphan');
  const liveChild = writeSession(home, 'session-live-child');
  const liveParent = writeSession(home, 'session-live-parent');
  // 清单里没列、但盘上还有目录的父会话：宁可不清，也不能靠一份不完整的清单删数据。
  writeSession(home, 'session-unlisted-parent');
  const logs = [];
  const ctx = {
    apiProxy: {
      sessions: {
        list: async () => envelope({ items: [
          { sessionId: 'session-live-parent', updatedAt: Date.now() - 60 * 60 * 1000 },
          { sessionId: 'session-live-child', origin: 'subagent', parentSessionId: 'session-live-parent', updatedAt: Date.now() - 60 * 60 * 1000 },
          { sessionId: 'session-orphan', origin: 'subagent', parentSessionId: 'session-gone', updatedAt: Date.now() - 60 * 60 * 1000 },
          // 宿主清单漏了父会话、但盘上目录还在：不许当成孤儿。
          { sessionId: 'session-missing-parent-child', origin: 'subagent', parentSessionId: 'session-unlisted-parent', updatedAt: Date.now() - 60 * 60 * 1000 },
        ] }),
      },
      workspace: {
        list: async () => envelope({ archivedSessionIds: [] }),
        unarchiveSession: async () => envelope({}),
      },
    },
  };
  try {
    await pruneOrphanedArchivedSessionsOnce(ctx, (message) => logs.push(message));

    assert.equal(fs.existsSync(orphan), false, '父会话已不存在的子代理这次启动就删掉');
    assert.equal(fs.existsSync(liveChild), true, '父会话还在的子代理一条都不许动');
    assert.equal(fs.existsSync(liveParent), true);
    assert.deepEqual(readPendingArchivedClearIds(), [], '删成的不留在队里');
    assert.ok(logs.some((line) => /subagent orphans: queued 1 session logs/.test(line)));
  } finally {
    delete globalThis[Symbol.for('dsh-mobile-plugin.archived-prune')];
  }
}));

test('启动清扫：会话清单还没挂好时重试，不把「拿不到」当成没有孤儿', withHome(async (home) => {
  delete globalThis[Symbol.for('dsh-mobile-plugin.archived-prune')];
  const orphan = writeSession(home, 'session-orphan');
  let calls = 0;
  const ctx = {
    apiProxy: {
      sessions: {
        list: async () => {
          calls += 1;
          if (calls === 1) throw new Error('服务还没就绪');
          return envelope({ items: [
            { sessionId: 'session-orphan', origin: 'subagent', parentSessionId: 'session-gone', updatedAt: Date.now() - 60 * 60 * 1000 },
          ] });
        },
      },
      workspace: {
        list: async () => envelope({ archivedSessionIds: [] }),
        unarchiveSession: async () => envelope({}),
      },
    },
  };
  try {
    await pruneOrphanedArchivedSessionsOnce(ctx, () => {});

    assert.ok(calls >= 2, '第一次拿不到清单要重试，不能直接跳过这一轮');
    assert.equal(fs.existsSync(orphan), false, '重试拿到清单后照样把孤儿删掉');
  } finally {
    delete globalThis[Symbol.for('dsh-mobile-plugin.archived-prune')];
  }
}));

function sqliteCtx(sessionIds) {
  const ctx = cleanupCtx(sessionIds);
  ctx.sessionPersistence = {
    identity: Symbol('sessionPersistence'),
    list: async () => sessionIds.map((id) => ({ header: { id }, formatStatus: 'current', revision: 'head:5', eventCount: 5 })),
    stat: async (id) => ({ header: { id }, formatStatus: 'current', revision: 'head:5', eventCount: 5 }),
  };
  return ctx;
}

test('SQLite删除工具明确拒绝，归档动作仍可用且不新增队列', withHome(async (home) => {
  const directory = writeSession(home, 's1');
  const ctx = sqliteCtx(['s1']);
  await assert.rejects(() => cleanupSessions(ctx, { action: 'delete', confirm: true, sessionIds: ['s1'] }), /SQLite.*删除会话 API/);
  assert.deepEqual(readPendingArchivedClearIds(), []);
  assert.equal(fs.existsSync(directory), true);
  assert.equal((await cleanupSessions(ctx, { action: 'archive', sessionIds: ['s1'] })).archived, 1);
}));

async function expectSqliteQueueKept(implementation = { deleteQueuedArchivedSessions, pruneOrphanedArchivedSessions }) {
  await withHome(async (home) => {
    const directory = writeSession(home, 'retained');
    queueArchivedClearIds(['retained', 'sqlite-only']);
    const ctx = sqliteCtx(['retained', 'sqlite-only']);
    const unarchived = [];
    ctx.apiProxy.workspace.unarchiveSession = async (request) => { unarchived.push(request.payload.sessionId); return envelope({}); };
    const result = await implementation.deleteQueuedArchivedSessions(undefined, ctx);
    assert.deepEqual(result.deleted, [], 'SQLite队列不能假报删除');
    assert.deepEqual(result.kept, ['retained', 'sqlite-only'], '没有JSONL的SQLite条目同样保留');
    assert.deepEqual(readPendingArchivedClearIds(), ['retained', 'sqlite-only']);
    assert.equal(fs.existsSync(directory), true, '迁移保留源不能被当作真存储删掉');
    assert.equal(await implementation.pruneOrphanedArchivedSessions(ctx), 0, 'SQLite跳过孤儿修剪');
    assert.deepEqual(unarchived, [], '不能凭没有JSONL就解除SQLite归档');
  })();
}

test('SQLite启动清理：旧JSONL与纯SQLite会话都留队，不擦归档', () => expectSqliteQueueKept());

test('JSONL补采首次导入SQLite：启动删除前再次核对，队列和源文件保留', withHome(async (home) => {
  const directory = writeSession(home, 's1');
  const ctx = cleanupCtx(['s1']);
  let migrated = false;
  const snapshot = () => migrated
    ? { header: { id: 's1' }, formatStatus: 'current', revision: 'head:0', eventCount: 0 }
    : { header: { id: 's1' }, revision: 'log:1', location: { kind: 'jsonl', path: path.join(directory, 'session.v4.jsonl.zstd') } };
  ctx.sessionPersistence = { identity: Symbol('sessionPersistence'), list: async () => [snapshot()], stat: async () => snapshot() };
  ctx.apiProxy.sessions.history = async () => { migrated = true; return envelope({ events: [] }); };
  ctx.apiProxy.sessions.projections = async () => envelope({ values: {} });
  queueArchivedClearIds(['s1']);
  const ledger = require('../lib/mobile/stats-ledger.cjs');
  ledger.forgetLedger();
  try {
    const result = await deleteQueuedArchivedSessions(undefined, ctx);
    assert.equal(migrated, true);
    assert.deepEqual(result, { deleted: [], kept: ['s1'] });
    assert.equal(fs.existsSync(directory), true);
  } finally { ledger.forgetLedger(); }
}));

function cleanupMutant(changes) {
  const file = require.resolve('../lib/session-cleanup.cjs');
  let source = fs.readFileSync(file, 'utf8');
  for (const [from, to] of changes) {
    assert.ok(source.includes(from), '变异必须命中当前实现');
    source = source.replace(from, to);
  }
  const mutant = new Module(file, module);
  mutant.filename = file;
  mutant.paths = Module._nodeModulePaths(path.dirname(file));
  mutant._compile(source, file);
  return mutant.exports;
}

test('权威JSONL服务：日志照删、不存在的会话照出队；非默认根不解档', withHome(async (home) => {
  const directory = writeSession(home, 's1');
  const ctx = cleanupCtx(['s1', 'gone']);
  const entries = [{ header: { id: 's1' }, revision: 'log:1', location: { kind: 'jsonl', path: path.join(directory, 'session.v4.jsonl.zstd') } }];
  ctx.sessionPersistence = { identity: Symbol('sessionPersistence'), list: async () => entries, stat: async (id) => entries.find((entry) => entry.header.id === id) };
  queueArchivedClearIds(['s1', 'gone']);
  assert.deepEqual(await deleteQueuedArchivedSessions(undefined, ctx), { deleted: ['s1', 'gone'], kept: [] });
  assert.equal(fs.existsSync(directory), false);
  const unarchived = [];
  entries[0].location.path = path.join(home, 'other-root', 's1', 'session.v4.jsonl.zstd');
  ctx.apiProxy.workspace.unarchiveSession = async (request) => { unarchived.push(request.payload.sessionId); return envelope({}); };
  assert.equal(await pruneOrphanedArchivedSessions(ctx), 0);
  assert.deepEqual(unarchived, [], '默认根没有日志不能证明其他根会话是孤儿');
}));

test('权威路由缺行故障：已有队列保留，不按不存在处理', withHome(async (home) => {
  const directory = writeSession(home, 's1');
  queueArchivedClearIds(['s1']);
  const ctx = cleanupCtx(['s1']);
  const snapshot = { header: { id: 's1' }, revision: 'log:1', location: { kind: 'jsonl', path: path.join(directory, 'session.v4.jsonl.zstd') } };
  ctx.sessionPersistence = { list: async () => [snapshot], stat: async () => { throw Object.assign(new Error('SQLite routing row missing'), { name: 'SessionPersistenceNotFoundError' }); } };
  assert.deepEqual(await deleteQueuedArchivedSessions(undefined, ctx), { deleted: [], kept: ['s1'] });
  assert.deepEqual(readPendingArchivedClearIds(), ['s1']);
  assert.equal(fs.existsSync(directory), true);
}));

test('变异证明：移除SQLite队列保护会被假删除断言抓住', async () => {
  const mutant = cleanupMutant([
    ['await assertSessionCleanupSupported(ctx, queued)', 'await Promise.resolve()'],
    ['await assertSessionCleanupStillJsonl(ctx, queued)', 'await Promise.resolve()'],
  ]);
  await assert.rejects(() => expectSqliteQueueKept(mutant), (error) => error instanceof assert.AssertionError
    && error.message.includes('SQLite队列不能假报删除'));
});

test('变异证明：移除SQLite孤儿保护会被不解档断言抓住', async () => {
  const mutant = cleanupMutant([['try { await assertSessionCleanupSupported(ctx, archived) } catch { return 0 }', '']]);
  await assert.rejects(() => expectSqliteQueueKept(mutant), (error) => error instanceof assert.AssertionError
    && error.message.includes('SQLite跳过孤儿修剪'));
});

test('变异证明：去掉未命中日志的 header 兜底会被转义目录名用例抓住', async () => {
  const mutant = cleanupMutant([['if (header && typeof header.id === \'string\') orphans.delete(header.id)', '']]);
  await assert.rejects(() => expectEncodedArchivedSessionKept(mutant), (error) => error instanceof assert.AssertionError
    && error.message.includes('编码目录名会话不能被算成孤儿'));
});

function regressionCtx(items, archivedSessionIds) {
  return { apiProxy: {
    sessions: { list: async () => envelope({ items }) },
    workspace: {
      list: async () => envelope({ archivedSessionIds }),
      archiveSession: async () => envelope({}),
      unarchiveSession: async () => envelope({}),
    },
  } };
}
test('指定 ID 删除也必须已归档', withHome(async () => {
  const ctx = regressionCtx([{ sessionId: 'a', cwd: '/p', updatedAt: 0 }], []);
  const result = await cleanupSessions(ctx, { action: 'delete', confirm: true, sessionIds: ['a'] });
  assert.equal(result.deleted, 0);
  assert.deepEqual(readPendingArchivedClearIds(), []);
}));
test('指定 ID 已归档才删除', withHome(async () => {
  const ctx = regressionCtx([{ sessionId: 'a', cwd: '/p', updatedAt: Date.now() }], ['a']);
  const result = await cleanupSessions(ctx, { action: 'delete', confirm: true, sessionIds: ['a'] });
  assert.equal(result.deleted, 1);
  assert.deepEqual(readPendingArchivedClearIds(), ['a']);
}));
test('空 sessionIds 不变成批量删除', withHome(async () => {
  const ctx = regressionCtx([{ sessionId: 'a', cwd: '/p', updatedAt: 0 }], ['a']);
  const result = await cleanupSessions(ctx, { action: 'delete', confirm: true, sessionIds: [] });
  assert.equal(result.deleted, 0);
  assert.deepEqual(readPendingArchivedClearIds(), []);
}));
test('跨项目删除必须指定 cwd', withHome(async () => {
  const items = [{ sessionId: 'a', cwd: '/p1', updatedAt: 0 }, { sessionId: 'b', cwd: '/p2', updatedAt: 0 }];
  await assert.rejects(() => cleanupSessions(regressionCtx(items, ['a', 'b']), { action: 'delete', confirm: true, sessionIds: ['a', 'b'] }), /跨多个项目/);
  const result = await cleanupSessions(regressionCtx(items, ['a', 'b']), { action: 'delete', confirm: true, sessionIds: ['a', 'b'], cwd: '/p1' });
  assert.equal(result.deleted, 1);
  assert.deepEqual(readPendingArchivedClearIds(), ['a']);
}));
test('未知 action 直接拒绝', withHome(async () => {
  const ctx = regressionCtx([{ sessionId: 'a', cwd: '/p', updatedAt: 0 }], ['a']);
  await assert.rejects(() => cleanupSessions(ctx, { action: 'purge', confirm: true, sessionIds: ['a'] }), /action/);
}));
test('delete 没有 confirm 直接拒绝且空列表归档不批量', withHome(async () => {
  const ctx = regressionCtx([{ sessionId: 'a', cwd: '/p', updatedAt: 0 }], ['a']);
  await assert.rejects(() => cleanupSessions(ctx, { action: 'delete', sessionIds: ['a'] }), /confirm/);
  const result = await cleanupSessions(ctx, { action: 'archive', sessionIds: [] });
  assert.equal(result.archived, 0);
}));
