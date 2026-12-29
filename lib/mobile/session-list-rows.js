// 归档视图按登记候选筛行，逐行的 archived 证明仍只认已核实归属的 removedSessionIds。
// 未证实的空归档不能借空数组的 every 判定拿到归档证明。
// 派单原轮的插入回执待确认也会更新摘要指纹，供手机从清单核对。
// 归档响应明确标出本次实际筛选的视图，空归档页也能与默认清单区分。
// 清单注明 Agent、是否包含子会话以及已明确归档或删除的编号；工作区元数据不能证明会话读全。
// 2026-12-29：只有已核验的默认整份清单向手机证明删空；旧 emptyConfirmed 单独不能证明桌面读成功。
// 2026-12-29：整份宿主清单通过完整性判定之后，才能用行的缺席确认归档、删除或空态。
// 2026-12-24：预览补全跳过子会话行；老 App 全量清单仍带这些行，但不为它们读历史（session.follow）。
// 2026-12-18：清单不再下发子会话行：侧栏从来不列它们，子会话只在打开父会话时按父取。
// 2026-12-18：完成态（上一轮成没成 / 结束时刻）回到指纹：只改完成态也必须让 `?rev=` 失效。
// 2026-12-17：清单 revision 只取稳定字段，流式预览 / 更新时间不再打散条件刷新。
// 2026-12-16：摘要带的 pendingCard 原样带到会话行，回前台/后台监控才能拿到桌面挂起卡。
// 2026-12-15：全局行只留设备无关字段，按设备的已读 / 提醒在响应时叠。
// 2026-12-29：列表降级回执与「这台手机要不要子会话行」一并住在这里，sessions.js 不再自己写一份。
// 会话行只在摘要与同一份缓存上下文上派生；投影路径与全量重建共用这一处，形状不会分叉。
'use strict';

/**
 * `GET /sessions` 的行组装：**一整份列表**与**事件流维护的快照**共用。
 *
 * 这个文件只回答「给定宿主摘要 + 同一轮取到的工作区/任务/隔离分支上下文，行长什么样」。
 * 它不调 `sessions.list`，也不读 history——预览补全仍由调用方决定（全量重建读日志，快照
 * 只取已有缓存）。把它单独拆出来，是为了让增量与全量在**同一个函数**里生成行，守卫可以
 * 直接比较两条路径的结果；两份实现各写一遍的话，字段迟早会分叉。
 *
 * 依赖方向：本文件 → history-derive / session-flags / completion / session-last-turn /
 * session-active / session-preview / session-cache / worktree-isolation，全部是叶子或薄层，
 * 不反向 require sessions.js。
 */

// 列表命中时也按当前 Agent 取对应的缓存预览。
const { listRevision } = require('../shared/list-revision.js');
const { deviceMetaFromHeaders } = require('../shared/device-headers.js');
const { listTitle } = require('./history-derive.js');
const { deviceTurnOf, applyGlobalTurnFields, observeRunningSummaries } = require('./completion.js');
const { lastTurnOf } = require('./session-last-turn.js');
const { deletedSessionIdsOf, sessionListProjectionOf, sessionPreviewStateOf } = require('./session-cache.js');
const { incompleteHostList, pendingInteractionOf } = require('./session-flags.js');
const { withActiveParents } = require('./session-active.js');
const { sessionListSource } = require('./agent-identity.js');

const SESSIONS_PREVIEW_LIMIT = 20;  // 仅为最近/运行中的会话补最后消息预览

/** 宿主清单读不全时的统一降级回执（不冒充空清单）。 */
function degradedSessionList() {
  return { status: 500, body: { ok: false, error: { code: 'host-session-list-degraded', message: '暂时无法读取宿主的完整会话清单' } } };
}

/**
 * 新 App 带 `X-Dsh-Child-Rows: 1` 自己按父会话取子会话；老 App 没有这个头，
 * 团队看板仍靠清单里的子会话行，缺省一律按「要子会话」处理，宁可多发也不让老版本少东西。
 */
function deviceWantsChildRows(req) {
  try {
    return deviceMetaFromHeaders(req).childRows !== true;
  } catch {
    return true;
  }
}

/** 未经筛选的宿主 session.list。不同宿主的旧协议对裸空数组有不同的约定。 */
function completeSessionSummaries(ctx, value) {
  const items = Array.isArray(value) ? value : value?.items;
  if (!Array.isArray(items) || incompleteHostList(value)
    || items.some(row => typeof row?.sessionId !== 'string' || !row.sessionId.trim())) return null;
  if (items.length || (value.complete === true && value.emptyConfirmed === true)) return items;

  // 旧桌面的登记表在适配器断线时也可能可读，它的时刻、指纹与归档编号不证明会话枚举成功。
  if (sessionListSource(ctx, value) !== 'dsh') return null;
  // 原生 DSH 的旧接口可只回数组或 {items:[]}。保留明确报读成功的兼容形状。
  return value.emptyConfirmed === false ? null : items;
}

/**
 * 清单内容指纹取「哪条会话、什么标题、在不在跑、属于哪里」这些稳定字段，加上**完成态**。
 *
 * lastMessage（流式预览每几秒换一次）与 updatedAt（每来一条消息就动）不进指纹：它们只是
 * 预览多几个字，不该让手机上那枚 `?rev=` 失效；把它们算进来时，一台有几百条会话的手机上，
 * 一轮对话中每两秒就有一发整份清单（实测 374KB）白传。
 *
 * 但 lastTurn / completed / lastTurnError 必须进：`?rev=` 的契约是「指纹一致 = 这份响应
 * 没变」，命中时回的是 `{unchanged:true}`、**不带 items**，App 收到就不再重铺任何一行。
 * 一轮跑完而 running 早已翻面（短回合、或列表已经读到过「停下」）时，这几格是这一轮唯一
 * 的完成证据 —— 把它们排除在指纹外，App 会一直被告知「没变」，侧栏停在「进行中」、超级岛
 * 也停在上一拍，只有另一条通道的完成提醒先弹出来。它们很小（一轮变一次），不带来流量问题。
 *
 * 同一份投影按不同设备派生时会叠不同的 completed / lastTurn；这几格与设备无关时取值稳定，
 * 镜像广播的那枚 revision 与 HTTP 清单回的那枚仍然一致，`?rev=` 照样命中。
 */
const REVISION_FIELDS = [
  'sessionId', 'title', 'running', 'unconfirmedPromptTurn', 'blank', 'cwd', 'agentPreset',
  'pinned', 'scheduled', 'worktree', 'origin', 'parentSessionId',
  'pendingInteraction', 'pendingCard',
  'lastTurn', 'completed', 'lastTurnError',
];

function stableRevisionItems(items) {
  return items.map((item) => {
    const row = {};
    if (!item || typeof item !== 'object') return row;
    for (const field of REVISION_FIELDS) {
      if (item[field] !== undefined) row[field] = item[field];
    }
    // 跑着的会话预览每几秒就换一句，拿它当指纹会让整份清单一直被判成「变了」。
    // 它跑到结束时 running 翻面本身就会换指纹，那时落定的预览随清单一起下发。
    if (item.running !== true && item.lastMessage !== undefined) row.lastMessage = item.lastMessage;
    return row;
  });
}

/**
 * 宿主摘要 → 与设备无关的整份列表行（未分页）。
 *
 * 只带全局字段：标题、运行态、上一轮事实、置顶 / 定时 / 分支。完成提醒与失败提醒属于
 * 哪台手机还没看过，留给 applyDeviceOverlay 在响应时按设备叠，不在全局投影里存。
 */
function globalRowsFromSummaries(ctx, rawSummaries, aux, observe = true) {
  // 宿主只按主轮报 running：子代理还在跑时父会话会被报成 false。所有下发列表都要过这一层，
  // 快照路径也一样，否则增量更新过的父行会退回「已完成待读」。
  const activeSummaries = withActiveParents(rawSummaries);
  const deleted = aux.sessionSource === undefined || aux.sessionSource === 'dsh' ? deletedSessionIdsOf(ctx) : new Set();
  const archived = aux.archived instanceof Set ? aux.archived : new Set();
  const pinned = aux.pinned instanceof Set ? aux.pinned : new Set();
  const scheduled = aux.scheduled instanceof Set ? aux.scheduled : new Set();
  const isolationBranches = aux.isolationBranches instanceof Map ? aux.isolationBranches : new Map();
  const archivedOnly = aux.archivedOnly === true;
  const archiveProof = archivedOnly ? new Set(aux.removedSessionIds) : null;
  const candidates = archivedOnly && aux.archivedCandidates instanceof Set ? aux.archivedCandidates : archived;
  const allSummaries = activeSummaries.filter((item) => item && !deleted.has(item.sessionId)
    && (archivedOnly === candidates.has(item.sessionId)));
  // 只在默认视图的权威全量清单上清理运行观测；归档筛选是同一批会话的子集，子集调用保留
  // 未出现的条目，否则别的会话刚跑完就会失去补读机会。
  if (observe) observeRunningSummaries(ctx, activeSummaries, { prune: !archivedOnly && aux.complete === true });
  const rows = allSummaries.map((s) => {
    const fact = lastTurnOf(ctx, s.sessionId);
    // 待处理标记：判据与后台监控共用一份（见 session-flags.js），别再在这里写第二份。
    const pendingInteraction = pendingInteractionOf(s.sessionId, s);
    const base = {
      sessionId: s.sessionId,
      ...(archiveProof?.has(s.sessionId) ? { archived: true } : {}),
      title: listTitle(s),
      running: !!s.running,
      ...(s.unconfirmedPromptTurn > 0 ? { unconfirmedPromptTurn: s.unconfirmedPromptTurn } : {}),
      ...(pendingInteraction ? { pendingInteraction } : {}),
      ...(s.pendingCard && typeof s.pendingCard === 'object' && !Array.isArray(s.pendingCard)
        ? { pendingCard: s.pendingCard }
        : {}),
      // 上一轮的**设备无关事实**：这一轮什么时候结束、成没成。上面那两个（completed /
      // lastTurnError）是「这台设备还没看过」的提醒，而列表同时还要喂镜像快照 ——
      // 快照全局一份、给所有设备读，按设备算的提醒在里面永远是同一台假设备的结论。
      ...(fact ? { lastTurn: fact } : {}),
      blank: !!s.blank,
      cwd: s.cwd || null,
      // 会话定档的 Agent 预设（宿主 session.list 摘要里带，用来显示会话当前预设）。
      ...(typeof s.agentPreset === 'string' && s.agentPreset ? { agentPreset: s.agentPreset } : {}),
      // 置顶来自 workspace.list 的 pinnedSessionIds（宿主 session.list 摘要里没有这个字段），
      // 与归档同源同一份快照。App 侧栏据此把这条排到工作区最前、并在行尾画图钉标记。
      ...(pinned.has(s.sessionId) ? { pinned: true } : {}),
      // 这一条会话还排着活动的自动化任务：App 侧栏在行首画那只时钟（桌面
      // SessionScheduleMark 同口径）。只在真有任务时出现，旧 App 忽略未知字段。
      ...(scheduled.has(s.sessionId) ? { scheduled: true } : {}),
      // 插件自建隔离工作树的分支，只在真有值时出现；App 详情页据此显示，旧 App 忽略未知字段。
      ...(isolationBranches.has(s.sessionId) ? { worktree: { branch: isolationBranches.get(s.sessionId) } } : {}),
      updatedAt: s.updatedAt || 0,
      lastMessage: null,
      ...(s.origin === 'subagent' ? { origin: s.origin } : {}),
      ...(typeof s.parentSessionId === 'string' ? { parentSessionId: s.parentSessionId } : {}),
    };
    return { summary: s, base };
  });
  return { rows, allSummaries, activeSummaries };
}

/**
 * 全局行 → 这台设备的行：只叠「哪台手机还没看过这一轮」的完成 / 失败提醒。
 * 提醒不存状态：拿上一轮事实和这台手机的已读水体现算。
 */
function applyDeviceOverlay(ctx, deviceKey, rows) {
  const deviceRows = rows.map((row) => {
    const base = { ...row.base };
    // 上一轮事实与设备无关，现读一次再下发；failedTurns / lastTurnError 与 completed 都按
    // 这台设备的有效已读水位、最近成功时刻与本进程起点的同一份口径过滤。
    const fact = lastTurnOf(ctx, row.summary.sessionId);
    const view = deviceTurnOf(ctx, deviceKey, row.summary.sessionId, fact, row.summary.running === true);
    if (view.lastTurn) base.lastTurn = view.lastTurn;
    else delete base.lastTurn;
    base.completed = view.completed;
    if (view.lastTurnError) base.lastTurnError = view.lastTurnError;
    else delete base.lastTurnError;
    return { summary: row.summary, base };
  });
  return { rows: deviceRows };
}

/**
 * 全局行 → 镜像体的行：不带按设备算的 completed / lastTurnError，只保留设备无关事实与
 * 按「桌面已读水位 + 最近成功 + 本进程起点」过滤后的 failedTurns。
 */
function applyMirrorOverlay(ctx, rows) {
  const mirrorRows = rows.map((row) => {
    const base = { ...row.base };
    const fact = lastTurnOf(ctx, row.summary.sessionId);
    applyGlobalTurnFields(ctx, base, row.summary.sessionId, fact);
    return { summary: row.summary, base };
  });
  return { rows: mirrorRows };
}

/**
 * 宿主摘要 → 下发给某台手机的整份列表（未分页）。
 *
 * `aux` 是同一轮全量重建时取到的四样上下文（见 sessions.js 的 captureListAux）：归档 /
 * 置顶集合、活动定时任务的会话集合、隔离工作树分支表。快照路径复用它们，不再向宿主发
 * workspace.list / schedule.catalog，也不逐会话查工作树。
 *
 * @param {object} ctx
 * @param {string} deviceKey 完成态是设备维度的，必须按调用方设备算
 * @param {unknown[]} rawSummaries 宿主 sessions.list 的原样 items
 * @param {{archived: Set<string>, pinned: Set<string>, scheduled: Set<string>, isolationBranches: Map<string,string>, archivedOnly?: boolean}} aux
 */
function rowsFromSummaries(ctx, deviceKey, rawSummaries, aux) {
  const global = globalRowsFromSummaries(ctx, rawSummaries, aux);
  const device = applyDeviceOverlay(ctx, deviceKey, global.rows);
  return {
    rows: device.rows,
    allSummaries: global.allSummaries,
    activeSummaries: global.activeSummaries,
  };
}

/**
 * 预览子集：运行中优先、其次最近活跃；有分页时只为当前页补；子会话不补预览。
 *
 * 老 App 的清单仍照旧下发子会话行（团队看板入口），但为它们补 preview 会通过
 * `session.history` 触发宿主的 `session.follow`，把整份压缩子会话日志解压重建。
 * 过滤放在排序与取前 20 之前，别让子会话挤占主会话的预览名额。
 */
function previewCandidatesOf(rows, page = null) {
  const pageRows = page ? rows.slice(page.offset, page.offset + page.limit) : rows;
  return withoutSubagentRows(pageRows)
    .slice()
    .sort((a, b) =>
      (b.summary.running ? 1 : 0) - (a.summary.running ? 1 : 0)
      || (b.summary.updatedAt || 0) - (a.summary.updatedAt || 0))
    .slice(0, SESSIONS_PREVIEW_LIMIT);
}

/** 快照路径的预览：只取已有的 folded 缓存，绝不在这里读历史。 */
function fillCachedPreviews(ctx, candidates) {
  const cache = sessionPreviewStateOf(ctx, sessionListSource(ctx));
  for (const { base } of candidates) {
    base.lastMessage = cache.get(base.sessionId)?.lastMessage || null;
  }
}

/**
 * 清单响应里不出现子会话行。
 *
 * 侧栏一直不列子会话（App 的 `drawerGroups` 跳 `origin === 'subagent'`），但清单此前照旧
 * 把它们全发下来：一台电脑上子会话能占七八成，一轮对话里任何一个子代理开跑 / 收尾都会换掉
 * 内容指纹，于是每 15 秒就可能整份重发一次几 MB 的清单。子会话只在打开父会话时按父取
 * （`GET /session/children`），投影里仍然留着它们 —— 运行观测、隔离工作树回收、子会话
 * 自己的完成提醒都还要用。
 */
function withoutSubagentRows(rows) {
  return rows.filter((row) => row && row.base && row.base.origin !== 'subagent');
}

/** 行 → 列表响应体；revision 始终按未分页的整份 items 算，与全量重建同口径。 */
function bodyFromRows(rows, page = null, generatedAt = Date.now(), aux = null, includeChildren = true, direct = false) {
  const allItems = rows.map((r) => r.base);
  const items = page ? allItems.slice(page.offset, page.offset + page.limit) : allItems;
  const scope = aux ? { sessionSource: aux.sessionSource, includesChildren: includeChildren } : null;
  const fingerprint = stableRevisionItems(allItems);
  if (scope) fingerprint.push({ ...scope, removedSessionIds: aux.removedSessionIds, complete: aux.complete });
  return {
    status: 200,
    body: {
      ok: true,
      items,
      ...(aux?.archivedOnly === true && (items.length || aux.complete) && items.every(item => item.archived === true)
        ? { archived: true } : {}),
      hasMore: page ? page.offset + items.length < allItems.length : false,
      // 数据新鲜度：App 把这两个字段连同快照一起存下来，就能把「这份数据是谁在什么
      // 时候给的」显示给用户，而不是只给一个「刚刚同步过」的客户端时间。revision 是
      // 内容指纹（跨插件重启稳定），App 也用它判断一次变更信号是否真的带来了新内容。
      generatedAt,
      revision: listRevision(fingerprint),
      ...scope,
      emptyConfirmed: allItems.length === 0 && (!aux || aux.complete === true),
      ...(direct && aux?.complete && !page && allItems.length === 0 ? { complete: true } : {}),
      ...(direct && aux?.removedSessionIds?.length ? { removedSessionIds: aux.removedSessionIds } : {}),
    },
  };
}

/**
 * 从全局投影行派生某台手机的响应体：只叠已读 / 提醒与已折好的预览。
 *
 * `includeSubagents` 默认 true，**只在这台手机声明了「能按父会话单独取子会话」时才关掉**：
 * 老 App 的团队看板就是靠清单里的子会话行活的，清单不给它，那台手机的子代理就没了入口。
 */
function buildDeviceListBody(ctx, deviceKey, globalRows, page = null, generatedAt = Date.now(), includeSubagents = true) {
  const visible = includeSubagents ? globalRows : withoutSubagentRows(globalRows);
  const { rows } = applyDeviceOverlay(ctx, deviceKey, visible);
  fillCachedPreviews(ctx, previewCandidatesOf(rows, page));
  return bodyFromRows(rows, page, generatedAt, sessionListProjectionOf(ctx).aux, includeSubagents, true).body;
}

/**
 * 从全局投影行派生镜像体（设备无关形状）：HTTP 直连不用它。
 *
 * 镜像只有一份、所有手机共用，所以这里同样得看「有没有还没声明能力的手机」：还有老 App
 * 在的一天，镜像就照旧带子会话行（老 App 的团队看板靠它）；全都声明了才瘦身。
 */
function buildMirrorListBody(ctx, globalRows, page = null, generatedAt = Date.now(), includeSubagents = true) {
  const visible = includeSubagents ? globalRows : withoutSubagentRows(globalRows);
  const { rows } = applyMirrorOverlay(ctx, visible);
  fillCachedPreviews(ctx, previewCandidatesOf(rows, page));
  return bodyFromRows(rows, page, generatedAt, sessionListProjectionOf(ctx).aux, includeSubagents).body;
}

module.exports = {
  SESSIONS_PREVIEW_LIMIT,
  degradedSessionList,
  deviceWantsChildRows,
  completeSessionSummaries,
  globalRowsFromSummaries,
  applyDeviceOverlay,
  applyMirrorOverlay,
  rowsFromSummaries,
  previewCandidatesOf,
  fillCachedPreviews,
  bodyFromRows,
  withoutSubagentRows,
  buildDeviceListBody,
  buildMirrorListBody,
};
