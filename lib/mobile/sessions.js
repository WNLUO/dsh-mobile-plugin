// 归档视图先按共享登记给候选行，归属仍须由当前来源证实后才标 archived / 删空。
// 归档分页只数当前来源的行；缺归属的旧登记既不占页，也不能证明已经清空。
// 已知桌面来源的归档在重启后仍能核对；同代构建按发起顺序登记和回收。
// 指定 fresh 的子会话读由本次宿主重建和明确的父会话共同出具回执。
// 只在同一 Agent 的当前构建里确认具体会话的归档/删除；过期非空行也只能作旧副本。
// 2026-12-29：默认全量直读和有效投影可以证明空态，镜像和归档筛选不能替默认清单作证。
// 2026-12-29：桌面断线和不完整清单走失败回退，不能替换投影或触发隔离目录回收。
// 2026-12-29：会话概览接受并转发子代理的 durable 父地址（parentSessionId + mode），与消息历史同口径。
// 2026-12-19：投影命中加 30 秒可信窗口；超过就先回源重建，别的请求带旧 rev 也不会再被 unchanged 钉住。
// 2026-12-18：清单不再下发子会话行；新增 /session/children 按父会话取子会话（团队看板的数据源）。
// 2026-12-15：会话列表直接读后台镜像同一份全局投影，按设备只叠已读 / 提醒；删掉按设备缓存与条件短路层。
// 2026-12-11：全量重建失败、拿旧快照兜底时要标 stale —— 从前它和一份实时读长得一模一样，
// App 会把它当权威清单记下（syncedAt 前进、不再补拉），旧列表就再也换不回来。
// 失效前发起的列表构建不得回填缓存或登记条件刷新基准。
'use strict';

/**
 * 移动端会话 API 的会话列表与新建会话。
 *
 * 以前是一千九百多行的单体，现在拆成按域的文件（envelope / rpc / session-cache / session-send /
 * session-snapshot / session-stats / session-mirror / session-head 等），本文件继续转出子模块
 * 导出，lib/mobile 下 import 不用改；剩下的是列表与新建相关动作。
 *
 * 快慢取舍：宿主 sessions.list 每次要扫全部压缩日志（实测 0.85 秒），而侧栏 15 秒轮询多数轮次
 * 内容没变；插件只维护一份全局清单投影，靠 session/summary 帧就地更新，命中时连 workspace.list /
 * schedule.catalog 都不发，按设备只叠已读 / 提醒。冷启动、补不进的新会话、删除 / 归档与
 * fresh=1 退回全量重建。细节见 session-list-snapshot.js，行组装与全量共用 session-list-rows.js。
 */

const { sendJson, readJsonBody } = require('../shared/http-util');
const { isFreshRequest } = require('../shared/fresh-request');
const { deviceMetaFromHeaders } = require('../shared/device-headers.js');
const { unchangedListBody } = require('../shared/list-revision.js');
const { listTitle, deriveMessages, lastMessageOf, promptErrorObject, MODEL_UNAVAILABLE_ERROR } = require('./history-derive.js');
const { unwrap } = require('./envelope.js');
const { callSessions } = require('./rpc.js');
const {
  canonicalDeviceKey, sessionListProjectionOf, invalidateSessionList, deletedSessionIdsOf,
  sessionModelsStateOf, invalidateSessionModels, sendIdempotencyStateOf,
  invalidateSessionListSnapshot, dropSessionListCache,
} = require('./session-cache.js');
const { rememberSessionListProjection } = require('./session-list-snapshot.js');
const {
  SESSIONS_PREVIEW_LIMIT, completeSessionSummaries, globalRowsFromSummaries, applyDeviceOverlay, applyMirrorOverlay,
  previewCandidatesOf, fillCachedPreviews, bodyFromRows, buildDeviceListBody, withoutSubagentRows,
} = require('./session-list-rows.js');
const { resolveEventAttachments } = require('./attachments.js');
const { recordTurnFromHistory, applyReminderFields, applyGlobalTurnFields } = require('./completion.js');
const { lastTurnOf } = require('./session-last-turn.js');
const { eventSeqOf, buildMessagesSnapshot, handleMessages } = require('./session-snapshot.js');
const { buildStatsSnapshot, statsProjections } = require('./session-stats.js');
const { buildModelsSnapshot, handleModels, handleSelectModel } = require('./session-models.js');
const { buildSingleSessionMirror, buildMirrorWarmSnapshots } = require('./session-mirror.js');
const { promptOnce, handleSend, handleCommands, handleSessionRead, handleSessionAttachment, handleStop,
  handleRename, handleFork } = require('./session-send.js');
const { handleSessionSearch } = require('./session-search.js');
const { handleAgentPresets } = require('./session-presets.js');
const { handleGoalAction } = require('./session-goal.js');
const { workspaceSessionFlags } = require('./session-flags.js');
const { sessionListSource } = require('./agent-identity.js');
const { desktopArchivedIds } = require('./desktop-archive.js');
// 行首时钟：这一条会话还有没有活动的自动化任务（一次任务目录查询喂满整份列表）。
const { activeScheduleSessions } = require('./session-schedule-mark.js');
// 预览（lastMessage 补全）与它自己的重读节流：只读日志、不发写，单列一个子模块。
const { HISTORY_FOR_ENRICH, sessionPreviewFor } = require('./session-preview.js');
// 正文水位探针：进对话前问「宿主日志到哪个水位了」，现读一小段日志尾巴（见该文件头）。
const { handleSessionHead } = require('./session-head.js');
// 新建会话（含 `isolate: true` 那条隔离工作目录的路）：建树 / 回滚 / 登记一整段单列，
// 见该文件头。sessions.js 只剩转出，拆分上限才不会在这里被顶爆。
const { handleNew } = require('./session-new.js');
// 隔离工作树的自动回收只消费已确认归档或删除的具体会话号。
const { sweepIsolationWorktrees } = require('./worktree-lifecycle.js');
// 会话行的只读工作树分支：一次读登记表喂满整份列表，别在渲染层逐会话查宿主。
const { registeredIsolations, registeredSessionId } = require('./worktree-isolation.js');

// 投影的兜底寿命：摘要帧只更新内容，不替宿主整份重建续期；但老宿主 / 某些极简 profile
// 不推这条帧时，投影就永远停在冷启动那一份。5 分钟按宿主重建时间做一次全量校正，
// 既不让「没有摘要帧」的宿主一直显示旧列表，也不会把每次轮询都变回宿主扫描。
const SESSION_LIST_SNAPSHOT_MAX_AGE_MS = 5 * 60 * 1000;

// 投影的「可信窗口」：命中投影回答前，先看它上次向宿主整份重建是多久以前。
//
// 为什么还要一条比 5 分钟更短的线：没有中继隧道、手机那条设备级 SSE 也没连时，镜像推送
// 调度器不会空转重建（见 lib/mirror/pusher.cjs 的 `if (!online && !listSignal.watching()) return;`），
// 投影这时只靠宿主 session/summary 事件前进。漏掉一帧，投影内容就一直停在旧版本，而 5 分钟
// 老化之前它仍算「有效」—— 手机带着旧 rev 来问会被直接回 unchanged，侧栏就再也换不回来。
// 30 秒是侧栏 15 秒轮询的两个周期：足够让偶发漏帧在下一次轮询前被一次回源纠正，又不会把
// 宿主全目录扫描（实测 0.85 秒）拉回成每轮都跑。5 分钟那条继续管「没有摘要帧的宿主」，
// 这条只管「摘要帧可能漏」。
const SESSION_LIST_PROJECTION_TRUST_MS = 30 * 1000;

const deriveDeviceListBody = buildDeviceListBody;

function degradedSessionList() {
  return { status: 500, body: { ok: false, error: { code: 'host-session-list-degraded', message: '暂时无法读取宿主的完整会话清单' } } };
}

/**
 * 这台手机要不要在整份清单里拿到子会话行。
 *
 * 新 App 每次请求都带能力头（`X-Dsh-Child-Rows: 1`）：它自己会按父会话取子会话，清单不必再发
 * （一台电脑上子会话能占七八成）。老 App 从不带这个头 —— 它的团队看板靠清单里的子会话行，
 * 所以照旧给全。缺省（不带/读不到）一律按「要子会话」处理，宁可多发也不让老版本少东西。
 */
function deviceWantsChildRows(req) {
  try {
    return deviceMetaFromHeaders(req).childRows !== true;
  } catch {
    return true;
  }
}

/** GET /api/mobile/v1/sessions（token） */
async function handleSessions(ctx, req, res) {
  const deviceKey = canonicalDeviceKey(req);
  const includeChildRows = deviceWantsChildRows(req);
  const now = Date.now();
  // 写操作之后的刷新带 ?fresh=1：跳过投影与在途构建，直接按最新状态重建。
  const wantFresh = isFreshRequest(req.url);
  // 「只看已归档」筛选带 ?archived=1（见 buildSessionsResponse 的 archivedOnly）：它返回的
  // 是同一批会话的**另一个子集**，不能与默认视图共用这份投影——否则 App 点完
  // 「筛选已归档会话」后，最长 10 秒内拿到的还是那份不含归档行的默认列表。
  // 与 fresh 的区别：它只绕开默认投影，不需要作废在途构建，也不 bump 朝代号（没有写入）。
  const url = new URL(req.url, 'http://x');
  const archivedOnly = url.searchParams.get('archived') === '1';
  // 条件刷新（?rev=<上次的 revision>）：内容没变就只回一句 unchanged，不带 items。
  // fresh=1（写后刷新必须拿到真数据）与 archived=1（归档子集不是同一份内容）一律不走。
  const rev = (url.searchParams.get('rev') || '').trim();
  const revEligible = !wantFresh && !archivedOnly;
  // 只有新客户端显式带分页参数时才切片；旧客户端不带参数仍拿到完整归档列表。
  const hasPaging = archivedOnly && (url.searchParams.has('offset') || url.searchParams.has('limit'));
  const parsedOffset = Number(url.searchParams.get('offset') ?? 0);
  const parsedLimit = Number(url.searchParams.get('limit') ?? 50);
  const page = hasPaging ? {
    offset: Number.isFinite(parsedOffset) ? Math.max(0, Math.floor(parsedOffset)) : 0,
    limit: Number.isFinite(parsedLimit) ? Math.max(1, Math.min(200, Math.floor(parsedLimit))) : 50,
  } : null;
  // 投影只覆盖默认视图的整份列表：归档子集是同一批会话的另一个子集，分页又只取一页，
  // 两者都不能拿默认视图的投影冒充。`fresh=1` 是写后刷新，必须让宿主重新说一遍。
  const snapshotEligible = !wantFresh && !archivedOnly && !page;
  // 失败兜底与「能不能命中快照」分开：fresh=1 必须回源，但回源失败时仍可用默认视图的旧
  // 快照顶一轮（归档子集 / 分页不是同一份内容，不能拿来冒充）。
  const snapshotFallback = !archivedOnly && !page;
  const projection = sessionListProjectionOf(ctx);
  if (projection.valid && projection.aux?.sessionSource !== sessionListSource(ctx)) dropSessionListCache(ctx);
  if (wantFresh) {
    // 顺手作废更早发起的构建：它们手里的数据是写入之前的，若在新结果之后才落地会把旧列表又写回缓存。
    // 写后刷新要求读出真数据；旧投影留着只作全量失败时的兜底，不能再被当权威清单下发。
    invalidateSessionListSnapshot(ctx);
  }
  // 条件刷新的转换点：拿到**最终要回的 body**之后才判，且只在上面那两条短路条件
  // （rev 缺失/为空、fresh=1、archived=1）都不成立时才认。unchanged 响应本身不写缓存、
  // 也不进在途构建的合流判定——它只是同一份内容的一句话说清。
  // `projectionUntrusted` 记的是「这次请求已经把投影判为过期」：那种情况下手机手里的 rev
  // 正是从一份没法确认的旧投影来的，即便重建结果恰好同指纹，也要把整份清单给出去。
  let projectionUntrusted = false;
  const respond = (status, body) => {
    const unchanged = status === 200 && !body.stale && revEligible && !projectionUntrusted ? unchangedListBody(body, rev) : null;
    return sendJson(res, status, unchanged || body);
  };
  // 拿旧投影兜底时**必须标 stale**：这份 body 是上一次成功构建的结果，不是宿主此刻的答案。
  // 和实时读长得一样的话，App 会把它当一次干净对账（syncedAt 前进、补拉停掉），此后
  // `?rev=` 又一直命中同一枚指纹 —— 侧栏就停在旧清单上再也换不回来（见 App 的 unconfirmed
  // 判据）。这里也不走 `respond` 的 unchanged 短路：几十字节的「没变」同样会把这层旧内容
  // 说成新鲜的。
  const respondStale = (body) => {
    // 手机可能握着更近的一份非空清单。旧客户端也不能收到“确认空”的失败回退。
    if (!body.items.length) {
      const failure = degradedSessionList();
      return sendJson(res, failure.status, failure.body);
    }
    return sendJson(res, 200, { ...body, stale: true, complete: undefined, removedSessionIds: undefined });
  };
  const staleFallbackBody = () => (projection.rows && projection.aux?.sessionSource === sessionListSource(ctx)
    ? deriveDeviceListBody(ctx, deviceKey, projection.rows, null, projection.contentChangedAt, includeChildRows)
    : null);

  // ── 投影命中：默认视图直接回插件自己维护的那一份 ──
  //
  // 这是这次改动的目的：宿主 sessions.list 要扫全部压缩日志（实测 0.85 秒），而侧栏
  // 15 秒轮询的绝大多数轮次内容没变。投影有效时连 workspace.list / schedule.catalog
  // 都不发，只按全局行 + 本设备已读提醒组装 response。投影失效（新会话补不进来 / 删除 /
  // 归档 / fresh=1 / 冷启动）才继续往下走全量重建。
  if (snapshotEligible) {
    // 被丢弃的摘要帧要求回源重建：哪怕投影看着还有效，也不能继续把旧内容当权威下发。
    if (projection.rebuildNeeded) {
      projection.valid = false;
      projection.possiblyStale = Boolean(projection.rows);
    }
    // 老化只看宿主整份重建的时刻：持续摘要帧只改内容，不能替宿主重建续期。
    if (projection.valid && now - projection.hostRebuiltAt > SESSION_LIST_SNAPSHOT_MAX_AGE_MS) {
      projection.valid = false;
      projection.possiblyStale = Boolean(projection.rows);
    }
    // 可信窗口：超过 30 秒没向宿主整份重建过，就不再拿它当权威答案（原因见常量处的说明）。
    // 判过期后仍旧保留旧行，重建失败时由下面的 stale 回退顶一轮。
    if (projection.valid && projection.rows
      && now - (projection.hostRebuiltAt || 0) > SESSION_LIST_PROJECTION_TRUST_MS) {
      projection.valid = false;
      projection.possiblyStale = true;
      projectionUntrusted = true;
    }
    if (projection.valid && projection.rows) {
      return respond(200, deriveDeviceListBody(ctx, deviceKey, projection.rows, null, projection.contentChangedAt, includeChildRows));
    }
    // 投影失效时不许再拿别的副本顶：那份同样是旧清单，会把「失效后立即重建」拖慢。
    if (projection.rows) projection.possiblyStale = true;
  }

  // 归一化中的全量重建：非 fresh 读搭同一份在飞构建，落地后再按自己的设备派生。
  if (!wantFresh && projection.buildPromise) {
    const inFlight = projection.buildPromise;
    const joinedBuild = projection.latestBuild;
    try {
      await inFlight;
    } catch (error) {
      if (snapshotFallback && projection.rows) {
        if (projection.buildPromise === inFlight && projection.latestBuild === joinedBuild) {
          projection.valid = false;
          projection.possiblyStale = true;
        }
        const fallback = staleFallbackBody();
        if (fallback) return respondStale(fallback);
      }
      throw error;
    }
    if (snapshotEligible && projection.valid && !projection.rebuildNeeded && projection.rows
      && projection.aux?.sessionSource === sessionListSource(ctx)) {
      return respond(200, deriveDeviceListBody(ctx, deviceKey, projection.rows, null, projection.contentChangedAt, includeChildRows));
    }
  }

  // 全量重建：读宿主清单并整份替换全局投影，再按请求设备派生响应。
  // 条件刷新（带 ?rev）沿用「先回列表、预览后补」：后台补齐预览后作废投影，下一发带旧
  // rev 的读就能拿到补好的预览，不把 20 条 history 的等待压在这条读上。
  const buildOptions = {
    includeSubagents: includeChildRows,
    ...(revEligible && rev ? {
      awaitPreviews: false,
      onPreviewsReady: () => dropSessionListCache(ctx, deviceKey),
    } : {}),
  };
  const promise = buildSessionsResponse(ctx, deviceKey, undefined, wantFresh, archivedOnly, page, buildOptions);
  const requestedBuild = projection.latestBuild;
  projection.buildPromise = promise;
  try {
    let response;
    try {
      response = await promise;
    } catch (error) {
      // 全量重建炸了：旧投影还能顶一轮，别让一次宿主抖动把侧栏清空。标记失效，
      // 下一次请求继续重试，成功后整份替换。
      if (snapshotFallback && projection.rows) {
        if (projection.buildPromise === promise && projection.latestBuild === requestedBuild) {
          projection.valid = false;
          projection.possiblyStale = true;
        }
        const fallback = staleFallbackBody();
        if (fallback) return respondStale(fallback);
      }
      throw error;
    }
    if (response.status !== 200 && snapshotFallback && projection.rows) {
      // 形状降级 / 宿主 RPC 报错时回上一份好清单：手机侧的侧栏不该因为一次坏响应变空。
      if (projection.buildPromise === promise && projection.latestBuild === requestedBuild) {
        projection.valid = false;
        projection.possiblyStale = true;
      }
      const fallback = staleFallbackBody();
      if (fallback) return respondStale(fallback);
    }
    return respond(response.status, response.body);
  } finally {
    if (projection.buildPromise === promise) projection.buildPromise = null;
  }
}

/**
 * GET /api/mobile/v1/session/children?sessionId=…（token）
 *
 * 一条会话**直接**派出去的子会话（子代理）行。这份数据以前混在整份清单里下发，而侧栏
 * 从来不列子会话；电脑上子会话又占大头，任何一个子代理开跑 / 收尾都会换掉清单指纹，
 * 于是整份重发。现在清单不带它们，只有打开这条对话时才按父会话取这一小份：
 * 团队看板要靠它知道「有谁、谁在跑、上一轮成没成、叫什么」。
 *
 * 行从清单投影里筛（同一份宿主摘要，不为子会话单独扫一遍日志）。投影还没建过（冷启动）
 * 或已经换了来源时借一次全量重建；取不到当前来源的行就按暂时不可读处理。
 */
async function handleSessionChildren(ctx, req, res) {
  const sessionId = (new URL(req.url, 'http://x').searchParams.get('sessionId') || '').trim();
  if (!sessionId) return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '缺少 sessionId' } });
  const deviceKey = canonicalDeviceKey(req);
  const projection = sessionListProjectionOf(ctx);
  const fresh = isFreshRequest(req.url);
  const currentRows = () => projection.valid && !projection.rebuildNeeded && Array.isArray(projection.rows)
    && projection.aux?.sessionSource === sessionListSource(ctx);
  if (fresh) invalidateSessionListSnapshot(ctx);
  if (!currentRows()) {
    const epoch = projection.droppedAt;
    const generation = projection.buildGeneration;
    let result;
    try {
      result = await buildSessionsResponse(ctx, deviceKey, undefined, fresh, false, null, { skipPreviews: fresh });
    } catch { /* 下方统一返回读失败 */ }
    // 不能拿本次失败后碰巧出现的另一份投影给停止操作作证。
    if (!currentRows() || (fresh && (result?.status !== 200 || result.body.stale || !result.body.sessionSource
      || projection.droppedAt !== epoch || projection.buildGeneration !== generation + 1))) {
      const failure = degradedSessionList();
      return sendJson(res, failure.status, failure.body);
    }
  }
  const children = (projection.rows || []).filter((row) => row && row.base
    && row.base.origin === 'subagent' && row.base.parentSessionId === sessionId);
  if (fresh && children.some(row => typeof row.summary?.running !== 'boolean')) {
    const failure = degradedSessionList();
    return sendJson(res, failure.status, failure.body);
  }
  const { rows } = applyDeviceOverlay(ctx, deviceKey, children);
  // 不要预览：看板只用标题 / 运行态 / 上一轮结果，为它读历史是白花。
  const { body } = bodyFromRows(rows, null, Date.now());
  sendJson(res, 200, { ok: true, items: body.items, generatedAt: body.generatedAt, sessionSource: projection.aux.sessionSource,
    parentSessionId: sessionId, ...(fresh ? { hostVerified: true } : {}) });
}

async function buildSessionsResponse(ctx, deviceKey = 'legacy', _generation = undefined, fresh = false, archivedOnly = false, page = null, buildOptions = {}) {
  const projection = sessionListProjectionOf(ctx);
  const epoch = projection.droppedAt || 0;
  const agentAtStart = sessionListSource(ctx);
  let source = agentAtStart;
  const buildsProjection = !archivedOnly && !page;
  const build = buildsProjection ? ++projection.latestBuild : projection.latestBuild;
  const currentRead = () => build === projection.latestBuild && (projection.droppedAt || 0) === epoch && agentAtStart === sessionListSource(ctx);
  const mirrorShape = buildOptions.mirror === true;
  const dropSeqAtStart = projection.summaryDropSeq || 0;
  if (buildsProjection) projection.building = (projection.building || 0) + 1;
  let rawSummaries, archived, pinned, scheduled, aux, global, rows, generatedAt, registeredGeneration = null;
  try {
    const { value, error } = unwrap(await callSessions(ctx, 'list', {}, 'mobile', undefined, { fresh }));
    if (error) {
      return { status: error.code === 'host-session-list-degraded' ? 500 : 400, body: { ok: false, error } };
    }
    // 形状不对 = 没取到，不是「你一个会话都没有」。旧实现 `(value.items || [])` 把
    // 任何缺 items 的响应变成 200 空列表：下游（App 提交、镜像推送、中转响应缓存）
    // 都会把它当权威数据，把好的会话清单整个覆盖掉。
    // 用 500 而不是 400：中转对 >=500 的小响应会退回上一份好副本（stale:true），
    // 手机上因此表现为「短暂用旧列表」而不是「列表清空」。
    if (sessionListSource(ctx) !== agentAtStart) return degradedSessionList();
    source = sessionListSource(ctx, value);
    rawSummaries = completeSessionSummaries(ctx, value);
    if (rawSummaries === null) return degradedSessionList();
    // 归档会话在这里剔除，与桌面端侧边栏行为一致：宿主 sessions.list 自己不过滤归档，
    // 「哪些会话已归档」只存在于 workspaceRegistry.archivedSessionIds（见 workspaceSessionFlags）。
    // 清理时已删日志的 ID 也要压住：宿主 list 或 workspace.list 的短暂旧快照不能让它们复活。
    const flags = await workspaceSessionFlags(ctx);
    pinned = flags.pinned;
    const archivedKnown = flags.known || Array.isArray(value.archivedSessionIds);
    archived = !flags.known && Array.isArray(value.archivedSessionIds)
      ? new Set(value.archivedSessionIds.filter(id => typeof id === 'string'))
      : flags.archived;
    if (archivedOnly && (!source || !archivedKnown)) return degradedSessionList();
    // 行首那只时钟的判据：这一条会话还有没有活动的自动化任务（见 session-schedule-mark.js）。
    // 与置顶 / 归档同一个位置取，一次目录查询喂满整份列表，别在渲染层逐行发请求。
    scheduled = await activeScheduleSessions(ctx);
    // 插件自建隔离工作树的分支：一次读登记表、按 sessionId 建表，整份列表共用。只认真有分支的
    // 记录（老登记可能没有），`reuse:` 等非会话键不算。官方 Forge 工作树不进这张表，App 进
    // 详情页时自己读那一次状态，列表这里不为它逐会话发请求。
    const isolationBranches = new Map();
    for (const [key, entry] of Object.entries(registeredIsolations())) {
      const id = registeredSessionId(key, entry);
      if (!id || typeof entry?.branch !== 'string' || !entry.branch || (entry.sessionSource && entry.sessionSource !== source)) continue;
      isolationBranches.set(id, entry.branch);
    }
    // 桌面的工作区登记跨 Agent，桌面会话归属沿用这次实际读取的来源。删除队列属于原生 DSH 的日志存储。
    const deleted = source === 'dsh' ? deletedSessionIdsOf(ctx) : [];
    // 桌面登记表跨 Agent。适配器行自己的归档状态或本 Agent 的逐项归档写回执，才能确认归属。
    const archivedHere = source === 'dsh' ? archived : desktopArchivedIds(ctx, source, archived, rawSummaries);
    const removedSessionIds = source ? [...new Set([...archivedHere, ...deleted])].sort() : [];
    // 筛选必须早于预览和切片。同号旧登记若无法核实，不能把筛完的空页当作已清空。
    const ambiguousArchive = archivedOnly && source !== 'dsh' && [...archived].some(id => !archivedHere.has(id));
    // 归档视图先按工作区共享登记筛出候选行（未证实归属时仍可展示，但不标 archived、不证明删空）；
    // 默认视图与后台提醒只认本来源已证实的 archivedHere，避免旧 Agent 的同号归档遮住新会话。
    const archivedCandidates = archivedOnly ? new Set([...archivedHere, ...archived]) : archivedHere;
    aux = { archived: archivedHere, archivedCandidates, pinned, scheduled, isolationBranches, archivedOnly, sessionSource: source, agentAtStart, removedSessionIds,
      complete: source === 'dsh' || (Boolean(source) && value.complete === true && !ambiguousArchive) };
    // 全局行只认这一轮的全量结果：宿主原样摘要 + 同一轮取到的上下文。归档子集 / 分页不是
    // 默认视图的整份清单，不能拿来替换全局投影。
    global = globalRowsFromSummaries(ctx, rawSummaries, aux, currentRead());
    rows = mirrorShape
      ? applyMirrorOverlay(ctx, global.rows).rows
      : applyDeviceOverlay(ctx, deviceKey, global.rows).rows;
    // 声明了能力的手机不再拿子会话行（侧栏不列，团队看板按父会话取，见 handleSessionChildren）；
    // 老 App 照旧拿全 —— 它的看板就是读这一份。投影里两种情况都留着子会话。
    if (buildOptions.includeSubagents === false) rows = withoutSubagentRows(rows);
    // 列表响应的 generatedAt 与投影的 contentChangedAt 同源：数据什么时候变的就说什么时候。
    generatedAt = Date.now();
    if (sessionListSource(ctx) !== agentAtStart) return degradedSessionList();
    // 只要构建期间没有新的写 / 失效（朝代没变），就把全局投影整份换掉。
    if (buildsProjection && build === projection.latestBuild && (projection.droppedAt || 0) === epoch) {
      registeredGeneration = rememberSessionListProjection(ctx, rawSummaries, aux, global.rows, { contentChangedAt: generatedAt, dropSeqAtStart }) ?? null;
    }
  } finally {
    if (buildsProjection) projection.building = Math.max(0, (projection.building || 1) - 1);
  }
  // 有分页时只为当前页补预览，避免每翻一页都给不可见会话重复读历史。
  // 预览子集：运行中优先（完成边沿确认不能缺），其次最近活跃；数量受
  // SESSIONS_PREVIEW_LIMIT 限制，避免会话多时每次列表请求都全量读历史日志。
  if (buildOptions.skipPreviews !== true) {
    const previewCandidates = previewCandidatesOf(rows, page);
    const deferPreviews = buildOptions.awaitPreviews === false;
    if (deferPreviews) fillCachedPreviews(ctx, previewCandidates);
    const previewsBefore = deferPreviews ? JSON.stringify(previewCandidates.map(({ base }) => base)) : '';
    const previews = Promise.all(previewCandidates.map(async ({ summary: s, base: listed }) => {
      // 先发清单时只在副本里补预览，不能修改已经返回且算过 revision 的那份行。
      const base = deferPreviews ? { ...listed } : listed;
      try {
        const preview = await sessionPreviewFor(ctx, s);
        const events = preview.events;
        if (currentRead()) recordTurnFromHistory(ctx, s.sessionId, events, !!s.running);
        // 事实通常在这一步才第一次算出来；提醒（含按设备过滤的 lastTurn）随之现算。
        const foldedFact = lastTurnOf(ctx, s.sessionId);
        if (mirrorShape) applyGlobalTurnFields(ctx, base, s.sessionId, foldedFact);
        else applyReminderFields(ctx, deviceKey, base, s.sessionId, foldedFact, !!s.running);
        base.lastMessage = preview.lastMessage;
      } catch {
        // 预览失败不影响标题与行数据。
      }
      return base;
    }));
    if (deferPreviews) {
      void previews.then((completed) => {
        if (previewsBefore === JSON.stringify(completed)) return;
        // 只有投影仍是本次构建登记的那一份、且其间没被失效，才作废；旧构建晚到的预览
        // 不得把之后新建的投影与在飞构建一起丢掉。
        if (registeredGeneration === null || projection.buildGeneration !== registeredGeneration) return;
        if (build !== projection.latestBuild || (projection.droppedAt || 0) !== epoch) return;
        buildOptions.onPreviewsReady?.();
      }).catch(() => {});
    } else await previews;
  }
  const isCurrent = () => currentRead()
    && (!buildsProjection || (registeredGeneration === projection.buildGeneration
      && projection.valid && !projection.rebuildNeeded && projection.rows === global.rows));
  const obsolete = !isCurrent();
  if (obsolete && (!rows.length || mirrorShape || archivedOnly)) return degradedSessionList();
  const response = bodyFromRows(rows, page, generatedAt, aux, buildOptions.includeSubagents !== false,
    buildsProjection && !mirrorShape && !obsolete);
  if (obsolete) response.body.stale = true;
  else if (buildsProjection && aux.removedSessionIds.length) {
    void sweepIsolationWorktrees(ctx, { sessionSource: source, removedSessionIds: aux.removedSessionIds, summaries: rawSummaries }, { isCurrent });
  }
  return response;
}

/** GET /api/mobile/v1/session?sessionId=…[&parentSessionId=…&mode=…]（token） */
async function handleSession(ctx, req, res) {
  const url = new URL(req.url, 'http://x');
  const sessionId = url.searchParams.get('sessionId');
  if (!sessionId) return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '缺少 sessionId' } });
  // 子代理会话只能用带父会话的 durable 地址读历史（见 session-snapshot.js 的 handleMessages）；
  // 两个参数须同时给、mode 须合法，否则宿主会按 agent-busy 拒掉整个概览请求。
  const parentSessionId = url.searchParams.get('parentSessionId');
  const mode = url.searchParams.get('mode');
  const hasSubagentAddress = parentSessionId !== null || mode !== null;
  if (hasSubagentAddress && (
    typeof parentSessionId !== 'string' || !parentSessionId.trim()
    || (mode !== 'one-shot' && mode !== 'continuable')
  )) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '子代理概览需要 parentSessionId 和有效 mode' } });
  }
  const historyPayload = hasSubagentAddress
    ? { sessionId, maxMessages: HISTORY_FOR_ENRICH, parentSessionId, mode }
    : { sessionId, maxMessages: HISTORY_FOR_ENRICH };
  const { value, error } = unwrap(await callSessions(ctx, 'history', historyPayload));
  if (error) return sendJson(res, 400, { ok: false, error });
  const events = (value && value.events) || [];
  const messages = deriveMessages(events);
  const last = lastMessageOf(messages);
  // 标题与 cwd 从会话列表摘要取（标题用 title 投影，与桌面端一致；
  // history 的 30 条窗口可能截掉标题事件，不能作为标题来源）。
  // blank / agentPreset 同源：App 据此决定 Agent 预设芯片是「可切」还是「已锁死」。
  let cwd = null;
  let title = '';
  let blank = false;
  let agentPreset;
  try {
    const list = unwrap(await callSessions(ctx, 'list', {}));
    const s = (list.value && list.value.items || []).find((x) => x.sessionId === sessionId);
    if (s) {
      if (typeof s.cwd === 'string' && s.cwd) cwd = s.cwd;
      title = listTitle(s);
      blank = !!s.blank;
      if (typeof s.agentPreset === 'string' && s.agentPreset) agentPreset = s.agentPreset;
    }
  } catch { /* cwd/title/blank/agentPreset 可选 */ }
  sendJson(res, 200, {
    ok: true,
    session: {
      sessionId,
      cwd,
      title,
      blank,
      ...(agentPreset === undefined ? {} : { agentPreset }),
      lastSeq: events.length ? (eventSeqOf(events[events.length - 1]) ?? 0) : 0,
      lastMessage: last ? { role: last.role, text: last.text.slice(0, 200), at: last.time } : null,
    },
  });
}

/**
 * GET /api/mobile/v1/session/stats?sessionId=…（token）
 * 透传宿主 session.history 尾页的 projections（tokenUsage / sessionStats /
 * contextPressure / contextBreakdown），供移动端渲染上下文占用圆环与统计行。
 */
async function handleStats(ctx, req, res) {
  const url = new URL(req.url, 'http://x');
  const sessionId = url.searchParams.get('sessionId');
  if (!sessionId) return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '缺少 sessionId' } });
  const stats = await statsProjections(ctx, sessionId);
  if (!stats.ok) return sendJson(res, 400, { ok: false, error: stats.error });
  sendJson(res, 200, { ok: true, projections: stats.projections });
}

/**
 * POST /api/mobile/v1/session/queue/update（token）{ sessionId, itemId, action }
 * 排队消息条动作透传：edit(content) / remove / steer（插话发送，仅运行中）。
 * action: { kind:'edit', content:[{type:'text',text}] } | { kind:'remove' } | { kind:'steer' }。
 */
async function handleQueueUpdate(ctx, req, res) {
  const body = await readJsonBody(req, 256 * 1024);
  const sessionId = body && typeof body.sessionId === 'string' ? body.sessionId : '';
  const itemId = body && typeof body.itemId === 'string' ? body.itemId : '';
  const action = body && body.action;
  if (!sessionId || !itemId || !action || typeof action.kind !== 'string') {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要 { sessionId, itemId, action }' } });
  }
  const { value, error } = unwrap(await callSessions(ctx, 'updateQueue', { sessionId, itemId, action }));
  if (error) return sendJson(res, 400, { ok: false, error });
  sendJson(res, 200, { ok: true, ...(value || {}) });
}

// 下面这一组从 session-cache.js 转出：它们此前是本文件的模块级 WeakMap 访问器，
// 而 sessions.js 是 mobile/ 下被引用最多的模块（测试与其它 handler 都从这里取）。
// 换实现不改路径。

// 下面这一组从各子模块转出：它们此前全是 sessions.js 的实现，而 sessions.js 是
// mobile/ 下被引用最多的模块（其它 handler 与测试都从这里取）。换实现不改路径。

module.exports = {
  // 本文件自己的
  buildSessionsResponse,
  SESSIONS_PREVIEW_LIMIT,
  handleSessions,
  handleSession,
  handleSessionChildren,
  handleSessionHead,
  handleStats,
  handleNew,
  handleQueueUpdate,
  // 子模块转出
  unwrap,
  callSessions,
  promptOnce,
  promptErrorObject,
  MODEL_UNAVAILABLE_ERROR,
  buildMessagesSnapshot,
  buildStatsSnapshot,
  buildSingleSessionMirror,
  buildMirrorWarmSnapshots,
  buildModelsSnapshot,
  resolveEventAttachments,
  // 状态表访问器（实现在 session-cache.js / rpc.js）
  sendIdempotencyStateOf,
  sessionModelsStateOf,
  invalidateSessionModels,
  invalidateSessionList,
  // 纯派生（实现在 history-derive.js）
  listTitle,
  deriveMessages,
  // handler
  handleMessages,
  handleSend,
  handleCommands,
  handleSessionRead,
  handleSessionAttachment,
  handleStop,
  handleRename,
  handleFork,
  handleModels,
  handleSelectModel,
  handleSessionSearch,
  handleAgentPresets,
  handleGoalAction,
};
