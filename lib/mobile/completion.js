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
const { pendingFailedTurns } = require('./recent-failures.js');

/** 直播中的那一轮：只记设备无关的当前轮与已落定的 assistant。 */
function observeCompletionEvent(ctx, sessionId, event) {
  const turn = event?.data?.turn;
  if (!ctx || !sessionId || !event || typeof turn !== 'number') return;
  const collect = completionCollectStateOf(ctx);
  if (event.type === 'turn/start') { collect.turns.set(sessionId, { turn, assistant: null }); return; }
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
  const ends = new Map(), assistants = new Map();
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
  recordLastTurn(ctx, sessionId, settleOutcome({ turn: latestTurn, end, assistant: assistants.get(latestTurn) }));
}

/** 这台手机算「还没看过」从哪一刻起：自己的水位、桌面读过的水位、本进程起点取最大。 */
function effectiveReadAt(ctx, deviceKey, sessionId, fact) {
  const device = deviceReadAtOf(ctx, deviceKey, sessionId);
  const shared = typeof fact?.readAt === 'number' ? fact.readAt : 0;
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

/**
 * 与设备无关的一轮视图：只用桌面读过的水位、最近成功时刻与本进程起点过滤失败账。
 * 镜像/全局快照给所有设备读，不能带任何一台设备的已读水位。
 */
function globalTurnOf(ctx, sessionId, fact) {
  if (!fact) return { lastTurn: undefined };
  const shared = typeof fact.readAt === 'number' ? fact.readAt : 0;
  const floor = Math.max(shared, PROCESS_STARTED_AT, lastSuccessAtOf(ctx, sessionId));
  const failedTurns = pendingFailedTurns(fact.failedTurns, floor);
  const lastTurn = { ...fact };
  if (failedTurns.length > 0) lastTurn.failedTurns = failedTurns;
  else delete lastTurn.failedTurns;
  return { lastTurn };
}

/** 把设备无关的上一轮事实写进行：镜像体不带 completed / lastTurnError。 */
function applyGlobalTurnFields(ctx, base, sessionId, fact) {
  const view = globalTurnOf(ctx, sessionId, fact);
  if (view.lastTurn) base.lastTurn = view.lastTurn;
  else delete base.lastTurn;
  delete base.completed;
  delete base.lastTurnError;
  return view;
}

/**
 * 按设备现算的一轮视图：list 与 monitor 共用同一个过滤函数。
 *
 * `failedTurns` 与 `lastTurnError` 都按「这台设备的有效已读水位 + 最近成功时刻 + 本进程起点」
 * 过滤；`completed` 只看这一轮是否未被这台设备读过。
 */
function deviceTurnOf(ctx, deviceKey, sessionId, fact, running = false) {
  if (!fact) return { lastTurn: undefined, completed: false, lastTurnError: undefined };
  const readAt = effectiveReadAt(ctx, deviceKey, sessionId, fact);
  const floor = Math.max(readAt, lastSuccessAtOf(ctx, sessionId));
  const failedTurns = pendingFailedTurns(fact.failedTurns, floor);
  const lastTurn = { ...fact };
  if (failedTurns.length > 0) lastTurn.failedTurns = failedTurns;
  else delete lastTurn.failedTurns;
  const completed = !running && fact.status === 'completed'
    && typeof fact.endedAt === 'number' && fact.endedAt > readAt;
  return { lastTurn, completed, lastTurnError: pendingFailureOf(ctx, sessionId, fact, readAt) };
}

/** 旧手机要的 completed / lastTurnError：由事实 + 这台手机的水体现算。 */
function reminderOf(ctx, deviceKey, sessionId, fact, running = false) {
  const view = deviceTurnOf(ctx, deviceKey, sessionId, fact, running);
  return { completed: view.completed, lastTurnError: view.lastTurnError };
}

/** 把现算的提醒（含按设备过滤后的 lastTurn）写进行对象；没有失败时删掉旧字段。 */
function applyReminderFields(ctx, deviceKey, base, sessionId, fact, running = false) {
  const view = deviceTurnOf(ctx, deviceKey, sessionId, fact, running);
  if (view.lastTurn) base.lastTurn = view.lastTurn;
  else delete base.lastTurn;
  base.completed = view.completed;
  if (view.lastTurnError) base.lastTurnError = view.lastTurnError;
  else delete base.lastTurnError;
  return view;
}

const { observeRunningSummaries, backfillNeeded, settleBackfill } = require('./completion-observe.js');

module.exports = {
  observeCompletionEvent,
  recordTurnFromHistory,
  globalTurnOf,
  applyGlobalTurnFields,
  deviceTurnOf,
  reminderOf,
  applyReminderFields,
  observeRunningSummaries,
  backfillNeeded,
  settleBackfill,
};
