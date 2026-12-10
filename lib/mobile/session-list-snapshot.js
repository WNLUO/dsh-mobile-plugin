// 摘要帧改快照里的已有行；带来新 sessionId 时字段齐全就补一行，字段不全才整份失效。
'use strict';

/**
 * 会话清单快照：把「每次列表都让宿主全量枚举」换成「按摘要帧维护一份，冷启动 / 对不上时
 * 才做一次全量」。
 *
 * 为什么值得：
 *  - 宿主 `sessions.list` 每次都要扫全部压缩日志，实测单发 0.85 秒；而侧栏 15 秒一轮询，
 *    绝大多数轮次内容根本没变。把这份枚举结果留在插件里，摘要帧到了只改对应那一行，
 *    `/sessions` 命中快照就能在几十毫秒内组装完。
 *  - 宿主本来就推 `session/summary`（见 events.js 的 listRelevantPayload），每一条会话
 *    摘要的变化已经在插件手里，只是此前原样转给手机、没有拿来维护清单。
 *
 * 快照里存什么：
 *  - `rawSummaries`：宿主 `sessions.list` 的原样 items（**不**是已经顶过 running 的那份）。
 *    子代理还在跑时父会话需要被顶成 running，重算时必须从原样摘要走 withActiveParents。
 *  - `aux`：同一轮取到的归档 / 置顶集合、活动定时任务、隔离工作树分支。快照路径复用它们，
 *    不再向宿主发 workspace.list / schedule.catalog。
 *  - `body`：上一份可以直接下发的响应体。摘要帧到达时用 `rawSummaries` 重新派生整份行，
 *    行组装只走 session-list-rows.js 的那一个函数，所以与全量重建逐字段同源。
 *
 * 失效分三档：
 *  - **只让下一发读回源一次**（不置 `valid=false`）：任何写操作走 invalidateSessionList。
 *    快照只比宿主旧了这一次写，回源成功就整份替换；期间别的读继续命中，最多旧一次写。
 *    但那段时间里**摘要帧不许重建**：它手上的 aux 是写之前的，重建出来的行会缺这次写，
 *    却盖着新的 `generatedAt`（见 applySessionListEvent 里 `bypassOnce` 那一支）。
 *  - **整份失效**（`valid=false`，下一次 /sessions 全量重建）：
 *    · 冷启动：从来没有快照。
 *    · 摘要帧指向快照里没有的 sessionId 且字段明显不全（缺 sessionId / updatedAt / cwd，
 *      补出来的行会与全量重建的形状对不上，宁可不猜）。
 *    · 帧说某条会话被删 / 归档 / 移出清单。
 *    · 客户端带 `fresh=1`。
 *    · 全量重建失败：保留旧 `body` 但标 `valid=false` / `possiblyStale=true`，下一次请求
 *      继续重试；期间宁可回上一份，也不能让一次宿主抖动把整个侧栏清空。
 *  - **兜底寿命**：`builtAt` 超过 5 分钟强制整份失效一次（见 sessions.js），覆盖老宿主
 *    不推摘要帧、快照永远停在冷启动那一份的情况。
 *
 * 新会话的摘要帧字段齐全时**只补那一行**，不再因为「快照里没有这个 id」把整份打回全量：
 * 桌面刚建出来的会话正是最容易在手机侧栏里找不到的那一类，而它的摘要帧和列表项同形。
 *
 * 明确不碰的：`lastMessage` 预览仍走 session-preview.js 的延迟折行；快照路径只取已经折好
 * 的缓存，绝不在这里读历史，否则又把重活塞回列表关键路径。
 */

const { listRevision } = require('../shared/list-revision.js');
const {
  sessionListSnapshotOf, sessionListSnapshotsOf, dropSessionListCache,
} = require('./session-cache.js');
const { buildCachedSnapshotBody } = require('./session-list-rows.js');

/** 帧说要删 / 归档时，默认视图无法只改一行就把这一行去掉，整份快照标记失效。 */
function frameRemovesRow(entry) {
  return Boolean(entry && typeof entry === 'object'
    && (entry.archived === true || entry.deleted === true || entry.removed === true
      || entry.status === 'archived' || entry.status === 'deleted'));
}

/**
 * 一条不在快照里的摘要能否直接补成一行。
 *
 * 判据是**行组装真正离不开的字段**：`sessionId` 定身份、`updatedAt` 定排序与「谁更新」、
 * `cwd` 定会话归属（没它就不知道这一行该落在哪个工作区、点进去该开哪个目录）。三者缺一
 * 说明这帧只是某条会话的局部补丁（比如只带了 title 的改名帧），按它补出来的行会和全量
 * 重建的形状对不上 —— 那种情况不猜，整份失效，让宿主老实说一遍。
 *
 * 标题不在必需项里：列表本来就有「没有 title 投影就用 cwd 目录名」的兜底（listTitle），
 * 缺标题不会让行失真。`blank` / `running` / `agentPreset` 这类同样有缺省值。
 */
function summaryEntryComplete(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (typeof entry.sessionId !== 'string' || !entry.sessionId) return false;
  if (!Number.isFinite(entry.updatedAt)) return false;
  return typeof entry.cwd === 'string' && entry.cwd !== '';
}

/**
 * 把一帧摘要补丁并进宿主摘要。
 *
 * 帧可能是宿主原样摘要（标题在 `projections.values.title`），也可能是已经拍平的补丁
 * （顶层 `title`）。两种都认；不认识的字段原样保留，别让一次补丁把没提到的字段清掉。
 */
function mergeSummaryEntry(summary, entry, full = false) {
  // `items` 是整份快照，没带的投影就该消失；单会话 `summary` 才是补丁，没提的字段沿用旧值。
  const next = full ? { ...entry } : { ...summary, ...entry };
  const previous = !full && summary && typeof summary.projections === 'object' ? summary.projections : {};
  const previousValues = previous.values && typeof previous.values === 'object' ? previous.values : {};
  if (entry.projections && typeof entry.projections === 'object') {
    const values = entry.projections.values && typeof entry.projections.values === 'object'
      ? entry.projections.values
      : {};
    next.projections = { ...previous, ...entry.projections, values: { ...previousValues, ...values } };
  }
  // 拍平补丁的 title 折算成宿主投影，listTitle 只认 projections.values.title。
  if (typeof entry.title === 'string' && !(entry.projections && entry.projections.values
    && typeof entry.projections.values.title === 'string')) {
    next.projections = { ...(next.projections || previous), values: { ...previousValues, title: entry.title } };
  }
  return next;
}

/** 摘要补丁里 App 行上的完成态字段：行组装从 completion 状态取，这里按帧显式覆盖。 */
function applyRowOverrides(body, entry) {
  if (!body || !Array.isArray(body.items) || !entry) return false;
  const row = body.items.find((item) => item && item.sessionId === entry.sessionId);
  if (!row) return false;
  let changed = false;
  if (typeof entry.completed === 'boolean') { row.completed = entry.completed; changed = true; }
  if ('lastTurnError' in entry) {
    if (entry.lastTurnError) row.lastTurnError = entry.lastTurnError;
    else delete row.lastTurnError;
    changed = true;
  }
  if ('lastTurn' in entry) {
    if (entry.lastTurn) row.lastTurn = entry.lastTurn;
    else delete row.lastTurn;
    changed = true;
  }
  return changed;
}

/**
 * 一帧 `session/summary` / 单会话删除事件 → 更新所有设备的快照。
 *
 * 逐桶判断，不做「一份快照喂所有设备」：完成态与归档视图按设备分家，混用会让一台手机
 * 的已读把另一台的行改掉。`session/event` 的 `session/disposed` 是删除的明确信号，
 * 直接让快照失效。
 */
function applySessionListEvent(ctx, rawPayload) {
  if (!ctx || !rawPayload || typeof rawPayload !== 'object') return;
  if (rawPayload.type === 'session/event') {
    const inner = rawPayload.event && rawPayload.event.type;
    const nested = rawPayload.event && rawPayload.event.data && rawPayload.event.data.type;
    if (inner === 'session/disposed' || nested === 'session/disposed') {
      // 顺带抬高缓存朝代号：在飞的旧构建落地时不能把删除前的快照又登记成有效。
      dropSessionListCache(ctx);
    }
    return;
  }
  if (rawPayload.type !== 'session/summary') return;
  const fullList = Array.isArray(rawPayload.items);
  const entries = fullList
    ? rawPayload.items
    : (rawPayload.summary && typeof rawPayload.summary === 'object' ? [rawPayload.summary] : []);
  if (entries.length === 0) return;
  let invalidated = false;
  for (const [deviceKey, state] of sessionListSnapshotsOf(ctx)) {
    if (!state.valid || !Array.isArray(state.rawSummaries) || !state.aux) continue;
    // 写操作（置顶 / 归档 / 改名……）之后、回源那一发还没落地：这一份的 `aux` 一定是**写
    // 之前**的（置顶与归档集合都装在它里面）。照它重建出来的行会缺掉这次写，却被盖上新的
    // `generatedAt`，于是并发落进来的那一发读会把这份「刚做出来的旧列表」当成权威清单 ——
    // 真机上的形状就是图钉亮起 0.7 秒又自己掉回去、行从列表最前掉回原位。
    // 这一帧不重建，把整份标成不可下发；等回源那一发把 `aux` 换成写之后的那一份。
    if (state.bypassOnce) {
      state.valid = false;
      state.possiblyStale = Boolean(state.body);
      continue;
    }
    let next = state.rawSummaries;
    let invalid = false;
    const overrides = [];
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const sessionId = typeof entry.sessionId === 'string' ? entry.sessionId : '';
      if (!sessionId) { invalid = true; break; }
      if (frameRemovesRow(entry)) { invalid = true; break; }
      const index = next.findIndex((item) => item && item.sessionId === sessionId);
      // 快照里没有这条会话 = 桌面刚建出来的新会话。字段够齐就补一行；不够齐说明这帧只是
      // 局部补丁，不猜，退回全量（见 summaryEntryComplete）。
      if (index < 0) {
        if (!summaryEntryComplete(entry)) { invalid = true; break; }
        next = next.concat([mergeSummaryEntry(undefined, entry, fullList)]);
        overrides.push(entry);
        continue;
      }
      const copy = next.slice();
      copy[index] = mergeSummaryEntry(next[index], entry, fullList);
      next = copy;
      overrides.push(entry);
    }
    if (invalid) {
      invalidated = true;
      break;
    }
    // 宿主 sessions.list 按 updatedAt 倒序给行；摘要帧只改了一行的时间时，快照也要跟着
    // 重排，否则增量与全量的顺序会分叉（侧栏顺序就是它们的第一眼差异）。
    next = next.slice().sort((a, b) => (b && b.updatedAt || 0) - (a && a.updatedAt || 0));
    state.rawSummaries = next;
    const body = buildCachedSnapshotBody(ctx, deviceKey, next, state.aux);
    let overridden = false;
    for (const entry of overrides) overridden = applyRowOverrides(body.body, entry) || overridden;
    if (overridden) body.body.revision = listRevision(body.body.items);
    state.body = body.body;
    state.valid = true;
    state.possiblyStale = false;
    state.builtAt = Date.now();
  }
  // 这一帧已经无法只在快照里改一行：整份快照作废，并断掉在飞的旧构建（抬高 droppedAt），
  // 下一次 /sessions 一定重新问宿主，而不是搭上一份变更前的列表。
  if (invalidated) dropSessionListCache(ctx);
}

/** 全量重建成功后，用宿主回的那一份把快照整个换掉。 */
function rememberSessionListSnapshot(ctx, deviceKey, rawSummaries, aux, body) {
  if (!Array.isArray(rawSummaries) || !aux || !body) return;
  const state = sessionListSnapshotOf(ctx, deviceKey);
  // 拷一份顶层对象：宿主可能复用自己那份 items 数组，快照不能跟着它悄悄变。
  state.rawSummaries = rawSummaries.map((item) => (item && typeof item === 'object' ? { ...item } : item));
  state.aux = aux;
  state.body = body;
  state.valid = true;
  state.possiblyStale = false;
  // 这一份是写之后（或寿命到期）回源拿回来的，之前记下的「下一发绕开」已被它兑现。
  state.bypassOnce = false;
  state.builtAt = Date.now();
}

module.exports = {
  mergeSummaryEntry,
  summaryEntryComplete,
  applySessionListEvent,
  rememberSessionListSnapshot,
};
