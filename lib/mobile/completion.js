// 2026-12-15：提醒不再存按设备的状态机，改成事实加设备已读水体现算。
'use strict';

/**
 * 完成提醒现算：一轮什么时候结束、成没成来自设备无关的上一轮事实；某台手机算不算提醒，
 * 只看它自己的已读水位（以及本进程起点与桌面读过的全局水位）。不再维护按设备的完成 /
 * 失败状态机。
 *
 * 直播事件与 history 折叠只写事实，不碰任何设备状态；列表与监控在响应时用事实加水体现算。
 */

const {
  deviceReadAtOf, lastSuccessAtOf, completionCollectStateOf,
} = require('./session-cache.js');
const {
  settleOutcome, recordLastTurn, lastTurnOf, PROCESS_STARTED_AT,
} = require('./session-last-turn.js');

/** 直播中的那一轮：只记设备无关的当前轮与已落定的 assistant。 */
function observeCompletionEvent(ctx, sessionId, event) {
  const turn = event?.data?.turn;
  if (!ctx || !sessionId || !event || typeof turn !== 'number') return;
  const collect = completionCollectStateOf(ctx);
  if (event.type === 'turn/start') {
    collect.turns.set(sessionId, { turn, assistant: null });
    return;
  }
  if (event.type === 'assistant/message') {
    const state = collect.turns.get(sessionId);
    if (state && state.turn === turn) state.assistant = event;
    else collect.turns.set(sessionId, { turn, assistant: event });
    return;
  }
  if (event.type !== 'turn/end') return;
  const state = collect.turns.get(sessionId);
  const assistant = state && state.turn === turn ? state.assistant : null;
  collect.turns.delete(sessionId);
  const kind = event.data?.reason?.kind;
  // 没看见本轮 assistant 时不拿「完成」冒充结论，等 history 拿到整轮的结局再写事实。
  if (!assistant && (kind === undefined || kind === 'completed')) return;
  recordLastTurn(ctx, sessionId, settleOutcome({ turn, end: event, assistant }));
}

/** 从 history 最后一轮折出事实；只写事实，不写设备提醒。 */
function recordTurnFromHistory(ctx, sessionId, events, running) {
  if (!ctx || !sessionId || !Array.isArray(events)) return;
  let latestTurn;
  const ends = new Map();
  const assistants = new Map();
  for (const entry of events) {
    const event = entry?.event || entry;
    if (!event || !event.data || typeof event.data !== 'object') continue;
    const turn = event.data.turn;
    if (typeof turn !== 'number') continue;
    if (event.type === 'turn/start') latestTurn = turn;
    else if (event.type === 'assistant/message') {
      assistants.set(turn, event);
      if (latestTurn === undefined) latestTurn = turn;
    } else if (event.type === 'turn/end') {
      ends.set(turn, event);
      if (latestTurn === undefined) latestTurn = turn;
    }
  }
  if (latestTurn === undefined || running) return;
  const end = ends.get(latestTurn);
  if (!end) return;
  const outcome = settleOutcome({ turn: latestTurn, end, assistant: assistants.get(latestTurn) });
  recordLastTurn(ctx, sessionId, outcome);
}

/** 这台手机算「还没看过」从哪一刻起：自己的水位、桌面读过的水位、本进程起点取最大。 */
function effectiveReadAt(ctx, deviceKey, sessionId, fact) {
  const device = deviceReadAtOf(ctx, deviceKey, sessionId); const shared = typeof fact?.readAt === 'number' ? fact.readAt : 0;
  return Math.max(device, shared, PROCESS_STARTED_AT);
}

/** 还没被读掉、也没被之后的成功收尾压过的失败。 */
function pendingFailureOf(ctx, sessionId, fact, readAt) {
  if (!fact) return undefined;
  const floor = Math.max(readAt, lastSuccessAtOf(ctx, sessionId));
  const entries = Array.isArray(fact.failedTurns) ? fact.failedTurns.slice() : [];
  if (fact.status === 'failed' && typeof fact.endedAt === 'number') entries.push(fact);
  let latest;
  for (const entry of entries) {
    if (!entry || typeof entry.endedAt !== 'number' || entry.endedAt <= floor) continue;
    if (!latest || entry.endedAt > latest.endedAt
      || (entry.endedAt === latest.endedAt && (entry.turn || 0) > (latest.turn || 0))) latest = entry;
  }
  if (!latest) return undefined;
  return {
    turn: latest.turn,
    code: latest.code ?? null,
    message: latest.message ?? null,
    at: latest.endedAt,
  };
}

/** 旧手机要的 completed / lastTurnError：由事实 + 这台手机的水体现算。 */
function reminderOf(ctx, deviceKey, sessionId, fact, running = false) {
  if (!fact) return { completed: false, lastTurnError: undefined };
  const readAt = effectiveReadAt(ctx, deviceKey, sessionId, fact);
  const completed = !running && fact.status === 'completed'
    && typeof fact.endedAt === 'number' && fact.endedAt > readAt;
  return { completed, lastTurnError: pendingFailureOf(ctx, sessionId, fact, readAt) };
}

/** 把现算的提醒写进行对象；没有失败时删掉旧字段。 */
function applyReminderFields(ctx, deviceKey, base, sessionId, fact, running = false) {
  const reminder = reminderOf(ctx, deviceKey, sessionId, fact, running);
  base.completed = reminder.completed;
  if (reminder.lastTurnError) base.lastTurnError = reminder.lastTurnError;
  else delete base.lastTurnError;
  return reminder;
}

/** 记下这台宿主这轮见过哪些会话在跑；它们转空闲后若事实没前进，就补读一次 history。 */
function observeRunningSummaries(ctx, items) {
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
  for (const id of collect.running.keys()) if (!live.has(id)) collect.running.delete(id);
}

function backfillNeeded(ctx, sessionId) {
  const state = completionCollectStateOf(ctx).running.get(sessionId);
  return Boolean(state?.needBackfill);
}

function settleBackfill(ctx, sessionId) {
  const state = completionCollectStateOf(ctx).running.get(sessionId); if (state) state.needBackfill = false;
}

module.exports = {
  observeCompletionEvent,
  recordTurnFromHistory,
  reminderOf,
  applyReminderFields,
  observeRunningSummaries,
  backfillNeeded,
  settleBackfill,
};
