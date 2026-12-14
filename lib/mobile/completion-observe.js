// 2026-12-15：运行观测只在权威全量清单上清理，子集调用保留未出现的条目。
'use strict';

/**
 * 观察哪些会话在跑：转空闲后若事实没前进就补读一次 history。
 *
 * 与 completion.js 的现算提醒分开：这里维护的是运行边沿与补读标记，属于进程内的采集状态。
 */

const { completionCollectStateOf } = require('./session-cache.js');
const { lastTurnOf } = require('./session-last-turn.js');

/** 记下这台宿主这轮见过哪些会话在跑；它们转空闲后若事实没前进，就补读一次 history。 */
function observeRunningSummaries(ctx, items, options = {}) {
  if (!ctx) return;
  const collect = completionCollectStateOf(ctx);
  const live = new Set();
  for (const summary of items || []) {
    if (!summary || typeof summary.sessionId !== 'string' || !summary.sessionId) continue;
    const id = summary.sessionId;
    live.add(id);
    const state = collect.running.get(id) || { running: false, factEndedAt: 0, needBackfill: false };
    if (summary.running) {
      if (!state.running) {
        state.running = true;
        state.factEndedAt = lastTurnOf(ctx, id)?.endedAt || 0;
      }
    } else if (state.running) {
      state.running = false;
      const fact = lastTurnOf(ctx, id);
      state.needBackfill = !fact || !(fact.endedAt > state.factEndedAt);
    }
    collect.running.set(id, state);
  }
  // 子集清单（归档筛选 / monitor）不能当作「其它会话都不在了」：只在权威全量清单上清理。
  if (options.prune !== false) for (const id of collect.running.keys()) if (!live.has(id)) collect.running.delete(id);
}

function backfillNeeded(ctx, sessionId) {
  const state = completionCollectStateOf(ctx).running.get(sessionId);
  return Boolean(state?.needBackfill);
}

function settleBackfill(ctx, sessionId) {
  const state = completionCollectStateOf(ctx).running.get(sessionId);
  if (state) state.needBackfill = false;
}

module.exports = { observeRunningSummaries, backfillNeeded, settleBackfill };
