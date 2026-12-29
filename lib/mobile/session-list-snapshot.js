// 2026-12-30：整份 items 摘要帧按帧内集合替换投影，缺席的会话不再残留成旧清单。
// 切换 Agent 后先取该来源的清单，再接它的摘要。
// 2026-12-15：摘要帧只维护一份全局清单投影，不再按设备各存摘要与行。
// 摘要帧改全局清单投影里的已有行；带来新 sessionId 时字段齐全就补一行，字段不全才整份失效。
'use strict';

/**
 * 会话清单投影：一个 ctx 只有一份，摘要帧只更新这一份，手机请求直接读它。
 *
 * 宿主 `sessions.list` 每次都要扫全部压缩日志（实测单发 0.85 秒），而侧栏 15 秒一轮询，
 * 绝大多数轮次内容根本没变；宿主本来就推 `session/summary`（见 events.js 的
 * listRelevantPayload），摘要帧到了只改对应那一行，`/sessions` 命中投影就能几十毫秒组装完。
 *
 * 投影里存：`rawSummaries`（宿主原样 items，不是顶过 running 的那份，子代理在跑时父会话要
 * 重算）；`aux`（归档 / 置顶集合、活动定时任务、隔离工作树分支，快照路径不再发
 * workspace.list / schedule.catalog）；`rows`（与设备无关的全局行，按设备叠的已读 / 提醒
 * 在响应时现算，与全量重建逐字段同源）。
 *
 * 写操作 / 删除 / 归档 / 新 sessionId 字段不全（缺 sessionId / updatedAt / cwd）/
 * `fresh=1` 时整份失效；失效期间**摘要帧不许重建**（它手上的 aux 是写之前的），宁可回旧行
 * 并标 stale，也不能让宿主抖动清空侧栏；被丢弃的摘要帧会留下必须回源重建的标记。
 * `hostRebuiltAt` 是上次向宿主整份重建的时间（5 秒兜底与 5 分钟老化用）；`contentChangedAt`
 * 是最近一次内容变化的时间（列表响应的 generatedAt 用），持续摘要帧不能替宿主重建续期。
 *
 * 新会话摘要帧字段齐全时**只补那一行**：桌面刚建的会话正是最容易在手机侧栏里找不到的那类。
 * 明确不碰的：`lastMessage` 预览仍走 session-preview.js 的延迟折行，投影只取折好的缓存，
 * 绝不在这里读历史，否则又把重活塞回列表关键路径。
 */

const { sessionListProjectionOf, dropSessionListCache } = require('./session-cache.js');
const { globalRowsFromSummaries } = require('./session-list-rows.js');
const { sessionListSource } = require('./agent-identity.js');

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

/**
 * 摘要补丁里与设备无关的行字段：只覆盖 `lastTurn` 事实。
 *
 * `completed` / `lastTurnError` 是按设备的已读 / 提醒，不再进全局行；响应时由
 * session-list-rows.js 按调用方设备从 completion 状态现叠。
 */
function applyRowOverrides(rows, entry) {
  if (!Array.isArray(rows) || !entry) return false;
  const row = rows.find((item) => item && item.summary && item.summary.sessionId === entry.sessionId);
  if (!row) return false;
  if (!('lastTurn' in entry)) return false;
  if (entry.lastTurn) row.base.lastTurn = entry.lastTurn;
  else delete row.base.lastTurn;
  return true;
}

/**
 * 一帧 `session/summary` / 单会话删除事件 → 更新全局清单投影。
 *
 * 投影只有一份，摘要帧更新的是与设备无关的摘要和行；按设备的已读 / 提醒由响应时叠层
 * 决定，所以不会再出现一台手机的已读改掉另一台的行。`session/event` 的
 * `session/disposed` 是删除的明确信号，直接让投影失效。
 */
function applySessionListEvent(ctx, rawPayload) {
  if (!ctx || !rawPayload || typeof rawPayload !== 'object') return;
  if (rawPayload.type === 'session/event') {
    const inner = rawPayload.event && rawPayload.event.type;
    const nested = rawPayload.event && rawPayload.event.data && rawPayload.event.data.type;
    if (inner === 'session/disposed' || nested === 'session/disposed') {
      // 顺带抬高投影朝代号：在飞的旧构建落地时不能把删除前的投影又登记成有效。
      dropSessionListCache(ctx);
    }
    return;
  }
  if (rawPayload.type !== 'session/summary') return;
  const fullList = Array.isArray(rawPayload.items);
  const entries = fullList
    ? rawPayload.items
    : (rawPayload.summary && typeof rawPayload.summary === 'object' ? [rawPayload.summary] : []);
  // 整份 items 帧是宿主给出的完整清单：空帧也意味着此刻一条会话都不该留。
  // 早退会让上一份投影一直挂在侧栏，旧缓存又被写回磁盘。
  if (entries.length === 0) {
    if (fullList) dropSessionListCache(ctx);
    return;
  }
  const projection = sessionListProjectionOf(ctx);
  if (projection.valid && projection.aux?.sessionSource !== sessionListSource(ctx)) {
    dropSessionListCache(ctx);
    return;
  }
  // 投影失效、或正在向宿主要整份清单（building > 0）时，这一帧无法安全并进投影：留下回源
  // 重建标记，下一次请求 / 后台 tick 必须重新问宿主。仅等待消息预览（buildPromise 还在、
  // building 已归零）不算重建中：投影已经有效，帧照常并进去，不能被反复丢掉。
  if (!projection.valid || !Array.isArray(projection.rawSummaries) || !projection.aux
    || (projection.building || 0) > 0) {
    projection.rebuildNeeded = true;
    projection.summaryDropSeq = (projection.summaryDropSeq || 0) + 1;
    return;
  }
  // 整份帧以帧内集合为准：缺席的行就是宿主已经不再列出的会话，只有单条 summary
  // 补丁才沿用旧投影做增量合并。否则删掉 / 归档的会话会一直赖在投影里。
  let next = fullList ? [] : projection.rawSummaries;
  let invalid = false;
  const overrides = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const sessionId = typeof entry.sessionId === 'string' ? entry.sessionId : '';
    if (!sessionId) { invalid = true; break; }
    if (frameRemovesRow(entry)) { invalid = true; break; }
    const index = next.findIndex((item) => item && item.sessionId === sessionId);
    // 投影里没有这条会话 = 桌面刚建出来的新会话。字段够齐就补一行；不够齐说明这帧只是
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
  // 这一帧已经无法只在投影里改一行：整份作废，并断掉在飞的旧构建，下一次 /sessions 一定
  // 重新问宿主，而不是搭上一份变更前的列表。
  if (invalid) { dropSessionListCache(ctx); return; }
  // 宿主 sessions.list 按 updatedAt 倒序给行；摘要帧只改了一行的时间时，投影也要跟着
  // 重排，否则增量与全量的顺序会分叉（侧栏顺序就是它们的第一眼差异）。
  next = next.slice().sort((a, b) => (b && b.updatedAt || 0) - (a && a.updatedAt || 0));
  const { rows } = globalRowsFromSummaries(ctx, next, projection.aux);
  for (const entry of overrides) applyRowOverrides(rows, entry);
  projection.rawSummaries = next;
  projection.rows = rows;
  projection.valid = true;
  projection.possiblyStale = false;
  projection.contentChangedAt = Date.now();
}

/**
 * 全量重建成功后，用宿主回的那一份把全局投影整个换掉。
 *
 * `contentChangedAt` 由调用方给本次构建的时刻（与列表响应的 generatedAt 同源）；构建期间
 * 若又有摘要帧因为在途而丢弃（summaryDropSeq 前进了），重建完成后仍保留 rebuildNeeded。
 */
function rememberSessionListProjection(ctx, rawSummaries, aux, rows, options = {}) {
  if (!Array.isArray(rawSummaries) || !aux || !Array.isArray(rows)) return;
  const state = sessionListProjectionOf(ctx);
  const now = Date.now();
  // 每次成功登记都是一份新的投影：晚到的预览回调靠这枚代次认出「自己登记的那份还在不在」。
  state.buildGeneration = (state.buildGeneration || 0) + 1;
  // 拷一份顶层对象：宿主可能复用自己那份 items 数组，投影不能跟着它悄悄变。
  state.rawSummaries = rawSummaries.map((item) => (item && typeof item === 'object' ? { ...item } : item));
  state.aux = aux;
  state.rows = rows;
  state.valid = true;
  state.possiblyStale = false;
  state.hostRebuiltAt = now;
  state.contentChangedAt = typeof options.contentChangedAt === 'number' ? options.contentChangedAt : now;
  const droppedDuringBuild = (state.summaryDropSeq || 0) !== (options.dropSeqAtStart ?? state.summaryDropSeq ?? 0);
  state.rebuildNeeded = droppedDuringBuild;
  return state.buildGeneration;
}

module.exports = {
  mergeSummaryEntry,
  summaryEntryComplete,
  applySessionListEvent,
  applyRowOverrides,
  rememberSessionListProjection,
};
