// 厂商只确认已结束时，保留日志时刻和未知原因，旧手机沿用无完成提醒的 incomplete。
// 2026-12-15：最近成功收尾时刻随事实记下；手机已读只推进自己的水位。
'use strict';

/**
 * 「上一轮怎么结束的」——会话自己的**设备无关事实**。
 *
 * 与 completion.js 的分工：那边拿「哪台手机读到哪」的水位加上事实现算提醒，这里是「这一轮
 * 什么时候结束、成没成」。列表要喂镜像快照，而快照全局一份、给所有设备读，按设备算的结论
 * 在里面永远是同一台假设备的，所以这里只放事实，「看过没有」由 App 按本机水位自己算。
 *
 * 同一笔读还要告诉宿主（0.3 起它自己维护已读水位，见 `syncHostRead`）。
 */

const {
  lastTurnFactsOf, setLastTurnFact, lastSuccessAtOf, markDeviceRead, markLastSuccess,
} = require('./session-cache.js');
const { mergeFailedTurn } = require('./recent-failures.js');
const readReceipts = require('../read-receipt.cjs');
const { invoke } = require('./host-bridge/transport.js');

/**
 * 本进程的起点：只有它**之前**留下的已读水位才需要从盘上补回来（见 `lastTurnOf`）。
 * 本进程内的读一律由 `recordSessionRead` 当场写进内存那张表，不必再查盘。
 */
const PROCESS_STARTED_AT = Date.now();

/**
 * 一轮的结局：纯计算，不碰水位、不碰设备。
 *
 * 两条既有铁律照旧：error 收尾不算完成（并带失败信息）；成功那句 assistant 必须是本轮
 * 已落定的那条（`seq <= end.seq` 且没被打断），不能拿上一轮的冒充。
 */
function settleOutcome({ turn, end, assistant }) {
  const endedAt = typeof end.time === 'number' ? end.time : 0;
  const reason = end.data ? end.data.reason : undefined;
  const kind = reason && typeof reason.kind === 'string' ? reason.kind : undefined;
  if (kind === 'unconfirmed') return { turn, endedAt, status: 'incomplete', endReason: kind };
  // 本轮以错误收尾：宿主不会再补一条最终消息，但它刚刚追加过 turn/end —— 「assistant
  // 早于 turn/end 就算完成」那条规则会把这种轮次判成「已完成待读」，侧栏于是把一次失败
  // 显示成绿点。失败是宿主列表摘要里没有的信息，只能在这里折出来交给 App。
  if (kind === 'error') {
    const error = reason && reason.error && typeof reason.error === 'object' ? reason.error : {};
    return {
      turn,
      endedAt,
      status: 'failed',
      code: typeof error.code === 'string' ? error.code : null,
      message: typeof error.message === 'string' ? error.message : null,
    };
  }
  // max-tokens / aborted 等：这一轮没跑完，同样不能报完成；但它没有错误码可显示，
  // 所以只清完成标记，不产生红点。
  if (kind !== undefined && kind !== 'completed') return { turn, endedAt, status: 'incomplete' };
  const settled = Boolean(assistant) && assistant.seq <= end.seq && assistant.data.interrupted !== true;
  return { turn, endedAt, status: settled ? 'completed' : 'incomplete' };
}

/**
 * 记下「上一轮事实」：只前进不后退。
 *
 * 同一轮会被折叠多次（列表缓存命中、多台设备各自构建清单、事件流与 history 两条路），
 * 结束时刻往回拨会让 App 侧刚清掉的点重新亮起来，所以更旧的一律丢弃。
 */
function recordLastTurn(ctx, sessionId, outcome) {
  if (!ctx || !sessionId || !outcome) return;
  // 从 lastTurnOf 取旧事实：内存里可能只留着一个 readAt（桌面先读），盘上的轮次事实要合并进来。
  const previous = lastTurnOf(ctx, sessionId);
  if (!readReceipts.acceptsTurnFact(previous, outcome)) return;
  const next = {
    turn: outcome.turn, endedAt: outcome.endedAt, status: outcome.status,
    ...(outcome.endReason === 'unconfirmed' ? { endReason: outcome.endReason } : {}),
    ...(outcome.status === 'failed' ? { code: outcome.code, message: outcome.message } : {}),
    // 已读水位是**另一件事**的产物（任何一端读过都会推进），换新的事实时必须原样带上。
    ...(previous && typeof previous.readAt === 'number' ? { readAt: previous.readAt } : {}),
    // 最近失败过的那几轮（见 recent-failures.js）：完成可以折叠成一条，失败不能。
    ...(Array.isArray(previous?.failedTurns) && previous.failedTurns.length > 0
      ? { failedTurns: mergeFailedTurn(previous.failedTurns, outcome) }
      : outcome.status === 'failed' ? { failedTurns: mergeFailedTurn(null, outcome) } : {}),
  };
  setLastTurnFact(ctx, sessionId, next);
  if (outcome.status === 'completed') markLastSuccess(ctx, sessionId, outcome.endedAt);
  // 事实、跨轮失败账与最近成功时刻一起落盘：这些状态随进程消失，重启后要能补回来。
  const lastSuccessAt = outcome.status === 'completed' ? Math.max(lastSuccessAtOf(ctx, sessionId), outcome.endedAt) : lastSuccessAtOf(ctx, sessionId);
  try {
    readReceipts.recordTurn(sessionId, lastSuccessAt > 0 ? { ...next, lastSuccessAt } : next);
  } catch { /* 台账是旁路 */ }
}

/**
 * 把这一笔读同步给宿主的已读水位。
 *
 * 宿主 0.3 起把「哪个会话读到第几轮」收进自己的 `sessionStatus` 服务，桌面那颗绿点改从它算
 * （0.2.x 那份在渲染进程内存里）。客户端半边那套「瞬时占一下主视图再放开」动的是旧的内存态，
 * 对这份新水位不起作用 —— 不补这一发，手机上读完，桌面绿点不会灭。
 *
 * `throughTurn` 传一个大数：宿主取 `min(throughTurn, completedTurn)`，所以「读到此刻为止」
 * 不必我们这边也存一份轮次表（插件重启后它还是空的）。老宿主没有这个服务，网关回
 * host-unavailable，吞掉即可 —— 那一代由客户端半边照旧清内存态。
 */
function syncHostRead(ctx, sessionId) {
  invoke(ctx, 'sessionStatus', 'mark', {
    sessionId,
    action: { type: 'read', throughTurn: Number.MAX_SAFE_INTEGER },
  }).catch(() => { /* 旁路：宿主没有这个服务，或者网关还没就绪 */ });
}

/**
 * 只记已读回执、并同步宿主水位；不碰设备无关的提醒水位。
 */
function recordReadReceipt(ctx, sessionId, value) {
  let changed = false;
  try { changed = readReceipts.recordRead(sessionId, value).changed; } catch { /* 台账是旁路 */ }
  if (changed) syncHostRead(ctx, sessionId);
  return changed;
}

/**
 * 记下「这条会话在某一刻被读过了」——**桌面读，不分设备**。
 *
 * 两端的读都要走到这里：手机点开（`/session/read`）与桌面点开（`/api/relay/desktop-read`）。
 * 列表要喂镜像快照，快照全局一份、没法按设备算「你看过没有」，所以只有这个与设备无关的
 * 水位能进下行清单。只前进不后退：回拨会让已经看过的点重新亮。返回值是「水位真的前进了
 * 没有」——调用方据此决定要不要作废列表缓存（重复上报不许每次都抬）。
 */
function recordSessionRead(ctx, sessionId, at = Date.now()) {
  if (!ctx || typeof sessionId !== 'string' || !sessionId) return false;
  const value = typeof at === 'number' && Number.isFinite(at) && at > 0 ? at : Date.now();
  const facts = lastTurnFactsOf(ctx);
  const previous = facts.get(sessionId) || {};
  const current = typeof previous.readAt === 'number' ? previous.readAt : 0;
  let receiptChanged = false;
  try { receiptChanged = readReceipts.recordAllRead(sessionId, value); } catch { /* 台账是旁路 */ }
  if (receiptChanged) syncHostRead(ctx, sessionId);
  if (current >= value) return false;
  setLastTurnFact(ctx, sessionId, { ...previous, readAt: value });
  return true;
}

/**
 * 手机读过：只推进这台手机自己的水位，同时照旧留桌面回执（桌面绿点仍要灭）。
 * 别的手机不跟着清；要全清是桌面读那一笔。
 */
function recordDeviceRead(ctx, deviceKey, sessionId, at = Date.now()) {
  if (!ctx || typeof sessionId !== 'string' || !sessionId) return false;
  const value = typeof at === 'number' && Number.isFinite(at) && at > 0 ? at : Date.now();
  recordReadReceipt(ctx, sessionId, value);
  return markDeviceRead(ctx, deviceKey, sessionId, value);
}

/**
 * 某个会话的上一轮事实（没有就返回 undefined）。
 *
 * 只回带 `turn` 的那些：表里也可能只存着一个已读水位（读过、但插件重启后还没折过
 * 那一轮的结局），那不是「上一轮发生了什么」，不该下发给 App。
 *
 * 进程刚起来时那张表是空的：事实与已读水位都在盘上那本台账里，都要补回来 —— 不补的话
 * App 会按「没人读过」重算，电脑重启后 `/monitor` 也不再带 `lastTurn`。
 */
function lastTurnOf(ctx, sessionId) {
  const facts = lastTurnFactsOf(ctx);
  let fact = facts.get(sessionId);
  // 只在内存条目缺 turn 时合并盘上事实：桌面先读会写下只有 readAt 的条目，不能把它当成
  // 「已经有事实」而永远丢掉盘上的轮次与失败账。
  if (!fact || typeof fact.turn !== 'number') {
    const saved = readReceipts.turnOf(sessionId);
    if (saved) {
      const { lastSuccessAt, ...savedFact } = saved;
      if (typeof lastSuccessAt === 'number' && lastSuccessAt > 0) markLastSuccess(ctx, sessionId, lastSuccessAt);
      const merged = fact ? { ...savedFact, ...fact, readAt: Math.max(fact.readAt || 0, savedFact.readAt || 0) } : savedFact;
      fact = setLastTurnFact(ctx, sessionId, merged);
    }
  }
  if (!fact || typeof fact.turn !== 'number') return undefined;
  const restored = readReceipts.allReadAtOf(sessionId);
  const current = typeof fact.readAt === 'number' ? fact.readAt : 0;
  if (!(restored > 0 && restored < PROCESS_STARTED_AT) || current >= restored) return fact;
  return setLastTurnFact(ctx, sessionId, { ...fact, readAt: restored });
}

module.exports = {
  settleOutcome, recordLastTurn, recordSessionRead, recordDeviceRead, lastTurnOf, PROCESS_STARTED_AT,
};
