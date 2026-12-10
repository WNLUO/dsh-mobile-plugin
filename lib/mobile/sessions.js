// 2026-12-11：全量重建失败、拿旧快照兜底时要标 stale —— 从前它和一份实时读长得一模一样，
// App 会把它当权威清单记下（syncedAt 前进、不再补拉），旧列表就再也换不回来。
// 2026-12-05：会话列表每行带插件自建隔离工作树的分支（只读），详情页据此显示，不逐会话查宿主。
// 失效前发起的列表构建不得回填缓存或登记条件刷新基准。
'use strict';

/**
 * 移动端会话 API 的会话列表与新建会话。
 *
 * 这个文件一度是一千九百多行的单体，HTTP 路由、宿主 RPC、缓存、事件派生全混在一起；现在
 * 按域拆开：envelope（信封拆解）、rpc（窄接口封装）、session-cache（按 ctx 隔离的状态表）、
 * attachments、completion、session-models、session-search、session-send、session-snapshot、
 * session-stats、session-mirror、session-goal、session-presets、session-preview、session-head、
 * session-list-shortcut。
 *
 * 剩下的就是列表：GET /sessions（快照优先 + 10 秒缓存 + fresh 绕过 + 完成态确认 +
 * `?rev=` 条件刷新）、单会话摘要、正文水位探针、统计、新建会话、排队消息动作。本文件继续
 * 转出各子模块的导出，所以 lib/mobile 下的 import 路径一行都不用改。
 *
 * 列表的快慢取舍（2026-12-10）：宿主 sessions.list 每次都要扫全部压缩日志（实测 0.85 秒），
 * 而侧栏 15 秒轮询的绝大多数轮次内容没变。插件因此按设备维护一份清单快照，靠宿主本来就
 * 在推的 session/summary 帧就地更新；命中快照时连 workspace.list / schedule.catalog 都不发。
 * 冷启动、补不进来的新会话、删除 / 归档与 fresh=1 退回全量重建；写操作只让下一发读绕开
 * 快照一次，回源结果整份替换快照，别的读继续命中。细节与失效清单见
 * session-list-snapshot.js，行组装与全量共用 session-list-rows.js。
 */

const { sendJson, readJsonBody } = require('../shared/http-util');
const { isFreshRequest } = require('../shared/fresh-request');
const { unchangedListBody } = require('../shared/list-revision.js');
const { listSignal: sharedListSignal } = require('../shared/list-signal.js');
const { listShortcut, rememberListBuild } = require('./session-list-shortcut.js');
const { listTitle, deriveMessages, lastMessageOf, promptErrorObject, MODEL_UNAVAILABLE_ERROR } = require('./history-derive.js');
const { unwrap } = require('./envelope.js');
const { callSessions } = require('./rpc.js');
const {
  canonicalDeviceKey, sessionListResponseState, invalidateSessionList, dropSessionListCache, deletedSessionIdsOf,
  completionGenerationOf, bumpCompletionGeneration,
  completionStateOf, sessionModelsStateOf, invalidateSessionModels, sendIdempotencyStateOf,
  sessionListSnapshotOf, invalidateSessionListSnapshot,
} = require('./session-cache.js');
const { rememberSessionListSnapshot } = require('./session-list-snapshot.js');
const {
  SESSIONS_PREVIEW_LIMIT, rowsFromSummaries, previewCandidatesOf, fillCachedPreviews, bodyFromRows,
} = require('./session-list-rows.js');
const { resolveEventAttachments } = require('./attachments.js');
const { confirmCompletionFromHistory } = require('./completion.js');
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
// 行首时钟：这一条会话还有没有活动的自动化任务（一次任务目录查询喂满整份列表）。
const { activeScheduleSessions } = require('./session-schedule-mark.js');
// 预览（lastMessage 补全）与它自己的重读节流：只读日志、不发写，单列一个子模块。
const { HISTORY_FOR_ENRICH, sessionPreviewFor } = require('./session-preview.js');
// 正文水位探针：进对话前问「宿主日志到哪个水位了」，现读一小段日志尾巴（见该文件头）。
const { handleSessionHead } = require('./session-head.js');
// 新建会话（含 `isolate: true` 那条隔离工作目录的路）：建树 / 回滚 / 登记一整段单列，
// 见该文件头。sessions.js 只剩转出，拆分上限才不会在这里被顶爆。
const { handleNew } = require('./session-new.js');
// 隔离工作树的自动回收：会话归档 / 被删 / 从宿主清单消失时把树收掉（见该文件头）。
const { sweepIsolationWorktrees } = require('./worktree-lifecycle.js');
// 会话行的只读工作树分支：一次读登记表喂满整份列表，别在渲染层逐会话查宿主。
const { registeredIsolations } = require('./worktree-isolation.js');

const SESSION_LIST_CACHE_MS = 10000;  // 会话列表增料缓存（降低手机轮询对桌面的冲击）
// 快照的兜底寿命：宿主正常会推 session/summary，摘要帧一到 builtAt 就前移；但老宿主 /
// 某些极简 profile 不推这条帧时，快照就永远停在冷启动那一份。5 分钟做一次全量校正，
// 既不让「没有摘要帧」的宿主一直显示旧列表，也不会把每次轮询都变回宿主扫描。
const SESSION_LIST_SNAPSHOT_MAX_AGE_MS = 5 * 60 * 1000;

/** GET /api/mobile/v1/sessions（token） */
async function handleSessions(ctx, req, res) {
  const deviceKey = canonicalDeviceKey(req);
  let generation = completionGenerationOf(ctx, deviceKey);
  const cache = sessionListResponseState(ctx, deviceKey);
  const now = Date.now();
  // 写操作之后的刷新带 ?fresh=1：跳过这层 10s 缓存、在途构建与宿主 list 的合流，直接按最新状态重建。
  const wantFresh = isFreshRequest(req.url);
  // 「只看已归档」筛选带 ?archived=1（见 buildSessionsResponse 的 archivedOnly）：它返回的
  // 是同一批会话的**另一个子集**，不能与默认视图共用这份 10 秒缓存——否则 App 点完
  // 「筛选已归档会话」后，最长 10 秒内拿到的还是那份不含归档行的默认列表。
  // 与 fresh 的区别：它只绕开这层缓存，不需要作废在途构建，也不 bump 朝代号（没有写入）。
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
  const bypassCache = wantFresh || archivedOnly;
  // 快照只覆盖默认视图的整份列表：归档子集是同一批会话的另一个子集，分页又只取一页，
  // 两者都不能拿默认视图的快照冒充。`fresh=1` 是写后刷新，必须让宿主重新说一遍。
  const snapshotEligible = !wantFresh && !archivedOnly && !page;
  // 失败兜底与「能不能命中快照」分开：fresh=1 必须回源，但回源失败时仍可用默认视图的旧
  // 快照顶一轮（归档子集 / 分页不是同一份内容，不能拿来冒充）。
  const snapshotFallback = !archivedOnly && !page;
  const snapshot = sessionListSnapshotOf(ctx, deviceKey);
  if (wantFresh) {
    // 顺手作废更早发起的构建：它们手里的数据是写入之前的，若在新结果之后才落地会把旧列表又写回缓存。
    cache.value = null;
    cache.updatedAt = 0;
    generation = bumpCompletionGeneration(ctx, deviceKey);
    // 写后刷新要求读出真数据；旧快照留着只作全量失败时的兜底，不能再被当权威清单下发。
    invalidateSessionListSnapshot(ctx, deviceKey);
  }
  // ── 写操作之后的一次性绕行 ──
  //
  // 写操作（已读回执 / 改名 / 归档 / 置顶 / 发消息）只在快照上记一个「下一发读回源」的
  // 标记，不把 valid 置假：这一发按最新状态重建并整份替换快照，期间别的读照常命中快照
  // （它最多旧这一次写）。标记只认默认视图的整份列表，归档子集 / 分页不消耗它 ——
  // 否则真正的下一发默认读反而要等再下一次才看到写后的数据。
  let bypassSnapshot = false;
  if (snapshotEligible && snapshot.bypassOnce) {
    snapshot.bypassOnce = false;
    bypassSnapshot = true;
    if (snapshot.body) snapshot.possiblyStale = true;
  }
  // 条件刷新的转换点：拿到**最终要回的 body**之后才判，且只在上面那两条短路条件
  // （rev 缺失/为空、fresh=1、archived=1）都不成立时才认。unchanged 响应本身不写缓存、
  // 也不进在途构建的合流判定——它只是同一份内容的一句话说清。
  const respond = (status, body) => {
    const unchanged = status === 200 && revEligible ? unchangedListBody(body, rev) : null;
    return sendJson(res, status, unchanged || body);
  };
  // 拿旧快照兜底时**必须标 stale**：这份 body 是上一次成功构建的结果，不是宿主此刻的答案。
  // 和实时读长得一样的话，App 会把它当一次干净对账（syncedAt 前进、补拉停掉），此后
  // `?rev=` 又一直命中同一枚指纹 —— 侧栏就停在旧清单上再也换不回来（见 App 的 unconfirmed
  // 判据）。这里也不走 `respond` 的 unchanged 短路：几十字节的「没变」同样会把这层旧内容
  // 说成新鲜的。
  const respondStale = (body) => sendJson(res, 200, { ...body, stale: true });

  // ── 快照命中：默认视图直接回插件自己维护的那份 ──
  //
  // 这是这次改动的目的：宿主 sessions.list 要扫全部压缩日志（实测 0.85 秒），而侧栏
  // 15 秒轮询的绝大多数轮次内容没变。快照有效时连 workspace.list / schedule.catalog
  // 都不发，只按缓存行组装 response。快照失效（新会话补不进来 / 删除 / 归档 / fresh=1 /
  // 冷启动）才继续往下走全量重建；写操作只是让这一发绕开一次（见上面的 bypassSnapshot）。
  if (snapshotEligible) {
    if (snapshot.valid && now - snapshot.builtAt > SESSION_LIST_SNAPSHOT_MAX_AGE_MS) {
      snapshot.valid = false;
      snapshot.possiblyStale = Boolean(snapshot.body);
    }
    if (snapshot.valid && !bypassSnapshot && snapshot.body) return respond(200, snapshot.body);
    // 快照失效时不许再拿 10 秒缓存顶：缓存里那份同样是旧清单，会把「失效后立即重建」
    // 拖成「最多再旧 10 秒」。
    if (snapshot.body) snapshot.possiblyStale = true;
  }
  const skipCache = bypassSnapshot || bypassCache || (snapshotEligible && !snapshot.valid);

  // ── 构建前短路（`rev` 命中且清单确实没变）──
  //
  // 手机 15 秒问一次，而「构建这份列表」要几百毫秒（读宿主列表 + 折预览 + 算 revision）。
  // 大多数轮次清单根本没变，答案就是几十字节的 `unchanged` —— 那就没必要先把它建出来。
  // 判据三样一起看，缺一不可：
  //   ① 客户端手上的 revision 与上次构建出来的完全相同；
  //   ② 清单变更信号没有涨过（镜像推送调度器每 500ms 比一次内容哈希，见 list-signal）；
  //   ③ 这台设备的完成态代号没变（completed / 失败态按设备算，信号里看不出来）。
  // 只在**真有观众**（设备级 SSE 或轮询订阅着）时才信任信号：没有观众时推送调度器会
  // 停止空转构建，信号不再前进，那时宁可老实重建。
  if (!skipCache && rev && sharedListSignal.watching()) {
    const short = listShortcut(cache, rev, generation);
    if (short) return respond(200, short);
  }

  if (!skipCache && cache.value && now - cache.updatedAt < SESSION_LIST_CACHE_MS) {
    return respond(200, cache.value);
  }

  if (!skipCache && cache.promise) {
    try {
      const response = await cache.promise;
      return respond(response.status, response.body);
    } catch (error) {
      if (snapshotFallback && snapshot.body) {
        snapshot.valid = false;
        snapshot.possiblyStale = true;
        return respondStale(snapshot.body);
      }
      throw error;
    }
  }

  // 变更信号（镜像推送调度器先看见清单变了）会调 dropSessionListCache 丢掉这层缓存，
  // 但「丢掉」挡不住**已经在飞**的那次构建：它手里是变更之前的数据，落地后会在缓存里
  // 再活 10 秒。用缓存自带的朝代号兜住（见 session-cache.js 的 dropSessionListCache）。
  const epoch = cache.droppedAt || 0;
  const buildOptions = revEligible && rev ? {
    awaitPreviews: false,
    onPreviewsReady: () => dropSessionListCache(ctx, deviceKey),
  } : {};
  // 全量构建顺手把「宿主原样摘要 + 同一轮取到的工作区/任务/隔离上下文」交出来，
  // 供快照整份替换。deferPreviews 的那条路（rev 命中但清单变了）先回一份预览未补全的
  // body，不能拿它当快照，否则下一次快照响应会少掉后来才折出来的 lastMessage。
  let builtSnapshotData = null;
  if (snapshotEligible && !buildOptions.awaitPreviews) {
    buildOptions.onSnapshotData = (data) => { builtSnapshotData = data; };
  }
  const promise = buildSessionsResponse(ctx, deviceKey, generation, wantFresh, archivedOnly, page, buildOptions);
  cache.promise = promise;
  try {
    let response;
    try {
      response = await promise;
    } catch (error) {
      // 全量重建炸了：旧快照还能顶一轮，别让一次宿主抖动把侧栏清空。标记失效，
      // 下一次请求继续重试，成功后整份替换。
      if (snapshotFallback && snapshot.body) {
        snapshot.valid = false;
        snapshot.possiblyStale = true;
        return respondStale(snapshot.body);
      }
      throw error;
    }
    if (response.status === 200 && completionGenerationOf(ctx, deviceKey) === generation
      && (cache.droppedAt || 0) === epoch) {
      // 含「运行中」行的清单不进 10 秒缓存：这些行的 completed / lastTurnError 要等预览
      // 把 turn/end 折出来才定稿，缓存会把「刚失败 / 刚跑完」的那一份多留一整个轮询
      // 周期。15 秒轮询本来就跨过 10 秒窗口，这层缓存的收益只体现在突发刷新上。
      const hasRunning = Array.isArray(response.body && response.body.items)
        && response.body.items.some((item) => item && item.running);
      if (!hasRunning && !archivedOnly) {
        cache.value = response.body;
        cache.updatedAt = Date.now();
      }
      if (!archivedOnly) rememberListBuild(cache, response.body, generation);
      if (snapshotEligible && builtSnapshotData) {
        rememberSessionListSnapshot(ctx, deviceKey, builtSnapshotData.rawSummaries, builtSnapshotData.aux, response.body);
      }
    }
    if (response.status !== 200 && snapshotFallback && snapshot.body) {
      // 形状降级 / 宿主 RPC 报错时回上一份好清单：手机侧的侧栏不该因为一次坏响应变空。
      snapshot.valid = false;
      snapshot.possiblyStale = true;
      return respondStale(snapshot.body);
    }
    return respond(response.status, response.body);
  } finally {
    if (cache.promise === promise) cache.promise = null;
  }
}

async function buildSessionsResponse(ctx, deviceKey = 'legacy', generation = completionGenerationOf(ctx, deviceKey), fresh = false, archivedOnly = false, page = null, buildOptions = {}) {
  const { value, error } = unwrap(await callSessions(ctx, 'list', {}, 'mobile', undefined, { fresh }));
  if (error) return { status: 400, body: { ok: false, error } };
  // 形状不对 = 没取到，不是「你一个会话都没有」。旧实现 `(value.items || [])` 把
  // 任何缺 items 的响应变成 200 空列表：下游（App 提交、镜像推送、中转响应缓存）
  // 都会把它当权威数据，把好的会话清单整个覆盖掉。
  // 用 500 而不是 400：中转对 >=500 的小响应会退回上一份好副本（stale:true），
  // 手机上因此表现为「短暂用旧列表」而不是「列表清空」。
  const rawSummaries = Array.isArray(value) ? value : (value && Array.isArray(value.items) ? value.items : null);
  if (rawSummaries === null) {
    return {
      status: 500,
      body: {
        ok: false,
        error: { code: 'host-session-list-degraded', message: '宿主会话列表形状异常：响应里没有 items 数组' },
      },
    };
  }
  // 归档会话在这里剔除，与桌面端侧边栏行为一致：宿主 sessions.list 自己不过滤归档，
  // 「哪些会话已归档」只存在于 workspaceRegistry.archivedSessionIds（见 workspaceSessionFlags）。
  // 清理时已删日志的 ID 也要压住：宿主 list 或 workspace.list 的短暂旧快照不能让它们复活。
  const { archived, pinned } = await workspaceSessionFlags(ctx);
  // 行首那只时钟的判据：这一条会话还有没有活动的自动化任务（见 session-schedule-mark.js）。
  // 与置顶 / 归档同一个位置取，一次目录查询喂满整份列表，别在渲染层逐行发请求。
  const scheduled = await activeScheduleSessions(ctx);
  // 插件自建隔离工作树的分支：一次读登记表、按 sessionId 建表，整份列表共用。只认真有分支的
  // 记录（老登记可能没有），`reuse:` 等非会话键不算。官方 Forge 工作树不进这张表，App 进
  // 详情页时自己读那一次状态，列表这里不为它逐会话发请求。
  const isolationBranches = new Map();
  for (const [key, entry] of Object.entries(registeredIsolations())) {
    if (!key.startsWith('session:') || typeof entry?.branch !== 'string' || !entry.branch) continue;
    isolationBranches.set(key.slice('session:'.length), entry.branch);
  }
  const aux = { archived, pinned, scheduled, isolationBranches, archivedOnly };
  // 行组装与快照共用同一份实现（见 session-list-rows.js）：增量与全量的字段形状不会分叉。
  const { rows, activeSummaries, completionStates } = rowsFromSummaries(ctx, deviceKey, rawSummaries, aux);
  // 快照整份替换只认这一轮的全量结果：宿主原样摘要 + 同一轮取到的上下文。
  if (typeof buildOptions.onSnapshotData === 'function') {
    buildOptions.onSnapshotData({ rawSummaries, aux });
  }
  // 隔离工作树的回收（见 worktree-lifecycle.js）：拿这一轮宿主清单 + 归档集合当「谁还活着」
  // 的判据，把已经结束那些会话的树收掉。fire-and-forget —— 列表刷新是热点路径，删树失败
  // 不能把这一发列表打坏；它自己有节流与在途锁。
  void sweepIsolationWorktrees(ctx, {
    liveSessionIds: activeSummaries.filter((item) => item && typeof item.sessionId === 'string').map((item) => item.sessionId),
    archivedSessionIds: archived,
  });
  // 有分页时只为当前页补预览，避免每翻一页都给不可见会话重复读历史。
  // 预览子集：运行中优先（完成边沿确认不能缺），其次最近活跃；数量受
  // SESSIONS_PREVIEW_LIMIT 限制，避免会话多时每次列表请求都全量读历史日志。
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
      const completionState = completionStates.get(s.sessionId);
      if (completionGenerationOf(ctx, deviceKey) === generation) {
        confirmCompletionFromHistory(completionState, events, !!s.running, ctx, s.sessionId);
      }
      // Only expose completion after the matching turn/end and final
      // assistant/message are both present in the same history snapshot.
      base.completed = !!completionState?.completed;
      // 失败标记同样只在这一步之后才知道（上面构造行时它还是上一份快照的值）。
      // 必须在这里同步一次：否则「失败被折出来的那一次响应」里 completed 已经是
      // false、lastTurnError 却还缺着，侧栏会出现一个什么都不显示的间隔（既不是进行中、
      // 也没有红点），要等下一轮轮询才亮 —— 那正是这个补丁要消灭的「静默」。
      if (completionState?.failure) base.lastTurnError = completionState.failure;
      else delete base.lastTurnError;
      // 事实那一格同理：它通常在这一步才第一次算出来。
      const foldedFact = lastTurnOf(ctx, s.sessionId);
      if (foldedFact) base.lastTurn = foldedFact;
      else delete base.lastTurn;
      base.lastMessage = preview.lastMessage;
    } catch {
      // 预览失败不影响标题与行数据。
    }
    return base;
  }));
  if (deferPreviews) {
    void previews.then((completed) => {
      if (previewsBefore !== JSON.stringify(completed)) buildOptions.onPreviewsReady?.();
    }).catch(() => {});
  } else await previews;
  return bodyFromRows(rows, page);
}

/** GET /api/mobile/v1/session?sessionId=…（token） */
async function handleSession(ctx, req, res) {
  const sessionId = new URL(req.url, 'http://x').searchParams.get('sessionId');
  if (!sessionId) return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '缺少 sessionId' } });
  const { value, error } = unwrap(await callSessions(ctx, 'history', { sessionId, maxMessages: HISTORY_FOR_ENRICH }));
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
  completionStateOf,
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
