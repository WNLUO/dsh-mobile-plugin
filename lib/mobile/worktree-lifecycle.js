// 只回收 legacy 登记的工作树；官方 Forge 工作树由宿主归档服务负责。
'use strict';

/**
 * 隔离工作树的自动回收：把「会话结束了」这件事翻译成「删掉它那棵树」。
 *
 * 为什么挂在会话列表刷新上：移动端没有「会话结束」端点 —— 归档、清理已归档、桌面端删掉、宿主自己
 * 回收，四条路都会让会话从宿主清单消失，但只有前两条经过插件。拿「这条会话还在不在宿主清单里」
 * 当唯一判据就都盖住了，而且判据只有一处，不随生命周期钩子增减漂。判据因此是两条，任一成立就收：
 * 进了归档集合（`archivedSessionIds`，归档是移动端唯一的「删除」语义），或已不在宿主会话清单里。
 *
 * 为什么是「顺手」而不是「必须」：列表刷新十几秒一次，回收跟着跑能省一个定时器；但**回收失败绝不能
 * 把列表打坏** —— 整段 fire-and-forget，错误吞掉只记日志。真正的兜底仍是手工 `git worktree prune`。
 * 加节流与在途锁：同一时刻只跑一次，两次至少隔 `SWEEP_INTERVAL_MS`，列表是热点路径，不能每条会话
 * 都碰盘。
 */

const { releaseForSessions, registeredIsolations } = require('./worktree-isolation.js');
// 节流状态按 ctx 隔离：这类模块级可变状态只许住在 session-cache.js（见 module-split 守卫）。
const { isolationSweepStateOf } = require('./session-cache.js');

/** 两次回收之间至少隔多久。太频繁就是在列表的热点路径上反复读盘。 */
const SWEEP_INTERVAL_MS = 60 * 1000;

/**
 * 按「这一轮还在的会话」收掉已经结束那些会话的树。
 *
 * @param {object} ctx 插件上下文
 * @param {{ liveSessionIds?: Iterable<string>, archivedSessionIds?: Iterable<string> }} alive
 *   `liveSessionIds`：宿主清单里还在的会话；`archivedSessionIds`：归档集合。
 *   两个都没给就什么都不做。
 * @param {{ force?: boolean, now?: number }} [options] `force` 跳过节流（测试用）。
 */
async function sweepIsolationWorktrees(ctx, alive = {}, options = {}) {
  const state = isolationSweepStateOf(ctx);
  const now = typeof options.now === 'number' ? options.now : Date.now();
  if (state.running) return null;
  if (!options.force && now - state.lastAt < SWEEP_INTERVAL_MS) return null;

  const live = new Set(alive && alive.liveSessionIds ? alive.liveSessionIds : []);
  const archived = new Set(alive && alive.archivedSessionIds ? alive.archivedSessionIds : []);
  // 两组都空 = 这一轮没拿到清单（宿主回了一份形状不对的东西）。那时不能把登记表里的树
  // 全判成孤儿 —— 「读不到」不等于「全没了」。
  if (live.size === 0 && archived.size === 0) return null;

  const dead = [];
  for (const [key, entry] of Object.entries(registeredIsolations())) {
    if (!key.startsWith('session:')) continue;
    if (entry && entry.owner && entry.owner !== 'legacy') continue;
    const sessionId = key.slice('session:'.length);
    if (entry && entry.keep === true) continue;
    if (archived.has(sessionId) || !live.has(sessionId)) dead.push(sessionId);
  }
  if (dead.length === 0) {
    state.lastAt = now;
    return { released: [], kept: [], failed: [] };
  }

  state.running = true;
  try {
    const result = await releaseForSessions(dead);
    state.lastAt = now;
    return result;
  } catch {
    return null;
  } finally {
    state.running = false;
  }
}

module.exports = { sweepIsolationWorktrees, SWEEP_INTERVAL_MS };
