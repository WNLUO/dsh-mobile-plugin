// 自动回收只认同来源的逐会话回执；旧登记缺来源时，还须核对会话实际工作目录。
// 只回收 legacy 登记的工作树；官方 Forge 工作树由宿主归档服务负责。
'use strict';

/**
 * 隔离工作树的自动回收：把「会话结束了」这件事翻译成「删掉它那棵树」。
 *
 * 归档登记与插件已受理的删除队列都能点名具体会话。切换 Agent、漏页、只列父会话都可能使一条
 * 活跃会话从结果中消失；这些清单均不能证明目录可以回收。
 *
 * 为什么是「顺手」而不是「必须」：列表刷新十几秒一次，回收跟着跑能省一个定时器；但**回收失败绝不能
 * 把列表打坏** —— 整段 fire-and-forget，错误吞掉只记日志。真正的兜底仍是手工 `git worktree prune`。
 * 加节流与在途锁：同一时刻只跑一次，两次至少隔 `SWEEP_INTERVAL_MS`，列表是热点路径，不能每条会话
 * 都碰盘。
 */

const { releaseForSessions, registeredIsolations, registeredSessionId } = require('./worktree-isolation.js');
// 节流状态按 ctx 隔离：这类模块级可变状态只许住在 session-cache.js（见 module-split 守卫）。
const { isolationSweepStateOf } = require('./session-cache.js');

/** 两次回收之间至少隔多久。太频繁就是在列表的热点路径上反复读盘。 */
const SWEEP_INTERVAL_MS = 60 * 1000;

/**
 * 旧登记没有 Agent 身份。只有具体 ID 的回执和行里的工作目录都对得上，才可动这棵树。
 */
async function sweepIsolationWorktrees(ctx, evidence = {}, options = {}) {
  const state = isolationSweepStateOf(ctx);
  const now = typeof options.now === 'number' ? options.now : Date.now();
  if (state.running) return null;
  if (!options.force && now - state.lastAt < SWEEP_INTERVAL_MS) return null;

  if (!evidence.sessionSource || !Array.isArray(evidence.removedSessionIds) || !evidence.removedSessionIds.length) return null;
  const registered = registeredIsolations();
  const named = new Set(evidence.removedSessionIds);
  const registeredIds = new Set(Object.entries(registered).map(([key, entry]) => registeredSessionId(key, entry)));
  const dead = [...named].filter(id => registeredIds.has(id));
  if (!dead.length) return null;
  const summaries = evidence.summaries || [];
  const cwds = new Map(summaries.map(row => [row.sessionId, row.cwd]));
  const occupied = new Set(summaries.filter(row => !named.has(row.sessionId)).map(row => row.cwd));
  const belongs = (id, entry) => entry.sessionSource
    ? entry.sessionSource === evidence.sessionSource : Boolean(entry.cwd) && entry.cwd === cwds.get(id);
  const sameOwner = (id, entry, currentEntries) => {
    if (options.isCurrent?.() === false || !belongs(id, entry) || occupied.has(entry.cwd)) return false;
    return !Object.entries(currentEntries).some(([key, other]) => {
      const otherId = registeredSessionId(key, other);
      return otherId && other.cwd === entry.cwd && (other.keep || !named.has(otherId) || !belongs(otherId, other));
    });
  };

  state.running = true;
  try {
    const result = await releaseForSessions(dead, sameOwner);
    state.lastAt = now;
    return result;
  } catch {
    return null;
  } finally {
    state.running = false;
  }
}

module.exports = { sweepIsolationWorktrees, SWEEP_INTERVAL_MS };
