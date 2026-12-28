// 投递回查 / 在途 / 兼容桥回落的按 ctx 状态也归并进发送幂等表，不许另起模块级 WeakMap。
// 同一失效代次也按构建的发起顺序登记，避免较早的读取晚到后重新获得清理权限。
// 桌面共享归档登记只提供编号，另存本插件亲自收到的逐项归档写入来源。
// 2026-12-16：交付文件统计按路径失效，同路径被重新取过后下一页要重新量。
// 2026-12-15：清单同步收成一份全局投影，按设备只留已读水位；提醒一律由上一轮事实现算。
// 清单变更会断开旧构建的合流引用，后续读取不能继续搭旧投影。
// 清单只有一份全局投影；写操作、删除、归档、fresh=1、补不进的新会话都让它失效，下一发重建。
// 会话缓存集中保存按 ctx 隔离的状态，持久化修订随服务身份换代。
'use strict';

/**
 * 会话侧的按 ctx 隔离状态：二十二张表，一个入口。
 *
 * 这些表此前全是 sessions.js 的模块级 WeakMap。它们之所以必须按 ctx 隔离，是因为
 * 它们的值属于**宿主进程状态**（某个会话正在跑、某个列表刚构建完、某条发送已经
 * 幂等过），不同宿主 / 测试上下文混在一起会互相污染。
 *
 * 抽出来是为了让「哪些东西是模块级可变状态」这件事有个明确的名字和位置。此前它们
 * 和会话 handler 混在一个 1400 行文件里，读代码时得先分清哪行是状态、哪行是逻辑。
 * 抽完之后形状很干净：**每个访问器都保证返回的是那个表里给 ctx（或 ctx+device）
 * 建好的那个 Map/状态对象，调用方拿到就能直接用，不需要再判空。**
 *
 * 依赖方向：session-cache.js 不依赖任何上层模块，是叶子。
 */

// Model responses are derived metadata only. They are never populated with credentials
// or provider secrets, and the key includes the requesting device and session.
const sessionModelsCache = new WeakMap();
const MAX_SESSION_MODEL_CACHE_ENTRIES = 256;

// 会话清单投影：一个 ctx 只有一份，保存「上一次全量重建拿到的宿主摘要 + 当时的工作区 /
// 定时任务 / 隔离分支上下文 + 与设备无关的行」。摘要帧只更新这一份，手机请求直接读它，
// 再按设备叠已读 / 提醒（见 lib/mobile/session-list-snapshot.js 与 session-list-rows.js）。
const sessionListProjectionCache = new WeakMap();
const deletedSessionState = new WeakMap();
/** 设备已读 / 最近成功 / 上一轮事故事实表的条目上限：按更新顺序保留最新的。 */
const MAX_SESSION_ALERT_ENTRIES = 512;
const mirrorHistoryCache = new WeakMap();
// Cache only the derived last-message preview. The full history stays outside
// the cache so repeated mobile list refreshes do not re-read/decompress logs.
const sessionPreviewCache = new WeakMap();
const sessionPreviewInFlight = new WeakMap();
// 上一次真正重读该会话 history 补预览的时间（运行中会话的节流用，见 sessions.js）。
const sessionPreviewClock = new WeakMap();
// 每台手机读到哪一刻：ctx → 设备 → 会话 → 时间。它是按设备唯一保留的提醒状态。
const deviceReadMarks = new WeakMap();
// 设备无关的「最近一次成功收尾时刻」：失败提醒跨下一轮保留，直到成功收尾把它压过。
const lastSuccessFacts = new WeakMap();
// 事实采集的临时状态：直播中那一轮、以及见过运行待补读历史的会话。与设备无关。
const completionCollectStates = new WeakMap();
// 「上一轮什么时候结束、成没成」——会话自己的事实，**不分设备**。
// 与设备已读水位的分工见 completion.js 的文件头：那个是「哪台手机还没看过」，
// 这个只回答「上一轮发生了什么」，所以它必须设备无关：镜像快照是全局一份、给所有设备读。
const lastTurnFacts = new WeakMap();
// Prevent duplicate prompt calls when a mobile request is retried after a timeout.
const sendIdempotency = new WeakMap();
// 写操作（新建/改名/归档/分叉）的 requestId 重放表：同一次写在换通道重投后不再执行第二遍。
// 与 sendIdempotency 分开是因为键与生命周期不同（那边按 sessionId+clientMessageId，
// 成功之后留到进程结束；这里是每次写各自的 requestId、只活在重投窗口里）。
const writeIdempotency = new WeakMap();

// 工作区列表的条件刷新短路：上次构建留下的 revision / 生成时刻 / 当时的信号代号。
// 与 sessionListResponseCache 同一类东西（列表刚构建完的那份是谁），只是按工作区算。
const workspaceShortcutStates = new WeakMap();

// 输出 token 用满之后「这一轮已经替用户代发过『继续』」的记账（见 mobile/auto-continue.js）。
// 只用来挡事件流重连的重放；续了几次由会话历史数出来，不放这里。
const autoContinueTurns = new WeakMap();

// 直播过程副本：还没落盘的那一轮里，推理增量、工具参数增量与工具结果先在内存里留一份，
// 用户点开「正在读取文件」那一步时由 `/session/step` 就地答（见 mobile/live-steps.js）。
// 它属于宿主进程状态（这一轮跑到哪了），所以按 ctx 隔离，和上面那些表放在一起。
const liveStepTurns = new WeakMap();

// 同一会话上「谁在往直播副本里写」。同一条会话可能同时挂着不止一条流（同一个聊天页开了
// 两屏、或重连时旧连接还没断干净），只让一个写入者累加，否则每段推理会被接两遍（见
// live-steps.js 的文件头）。按 ctx 隔离的理由同上 —— 它是这一轮的进程状态。
const liveStepWriters = new WeakMap();

// 同一会话上开着的各条流的摘钩表：写入者把算好的清单增量广播给其余屏（见 live-steps.js
// 的 attachLiveSteps / broadcastLiveSteps）。
const liveStepSinks = new WeakMap();

// 直播中的工作流运行：这一轮收到的 `tool-workflow/*` 事件攒成一份、折成运行→阶段→成员
// （见 workflow-live.js）。与上面的直播过程副本同一类状态：属于宿主进程里「这一轮跑到哪」，
// 所以按 ctx 隔离、按会话分桶。
const workflowLiveStates = new WeakMap();

// 隔离工作树的自动回收节流（见 worktree-lifecycle.js）：上次跑的时刻与在途标记。
// 收尾那一发挂在会话列表刷新上，是热点路径 —— 每台宿主各一份，不能跨 ctx 串。
const isolationSweepStates = new WeakMap();

// 学习画像的变化检测节流（见 device-profile.js）：上次重算的时刻与在途那一次。
// 它挂在会话 / 工作区清单帧上，每台宿主各算各的 —— 串了就是「A 宿主算过，B 宿主这一轮直接跳过」。
const deviceProfileRefreshStates = new WeakMap();

// 交付声明补格的账（见 presented-file-stats.js）：这一台宿主上「`deriveMessages` 交回来的
// 数组 → 那次补齐的结果（可能还在飞）」。**下面那层按数组引用认**：派生缓存对同一份输入交回
// 的就是同一个数组，于是「同指纹第二次调用」连 stat 都不用发；换一份输入就是新数组，自然重算。
const presentedFileStats = new WeakMap();

// 交付声明补格的路径索引：ctx →（messages 数组 → 这批量过的「会话 + 路径」集合）。
// /session/file 真的取过某条路径之后，按这个索引把相关那几条补格账失效 —— 同路径被覆盖时，
// 下一批消息要重新量 size/mtime，而不是继续吃旧值。
const presentedFileStatsPaths = new WeakMap();

/** 设备维度：同一个 ctx 下多台手机各自一份，缺省用 'legacy'（未带 x-dsh-device 的调用）。 */
function canonicalDeviceKey(req, fallback = 'legacy') {
  const value = req?.headers?.['x-dsh-device'];
  return typeof value === 'string' && value.trim() ? value.trim() : fallback;
}

function sessionModelsStateOf(ctx, deviceKey, sessionId) {
  let state = sessionModelsCache.get(ctx);
  if (!state) { state = new Map(); sessionModelsCache.set(ctx, state); }
  const key = `${deviceKey}\0${sessionId}`;
  let entry = state.get(key);
  if (!entry) {
    while (state.size >= MAX_SESSION_MODEL_CACHE_ENTRIES) state.delete(state.keys().next().value);
    entry = { value: null, fetchedAt: 0, promise: null };
  } else {
    // Treat accesses as recent so active sessions survive the bounded eviction.
    state.delete(key);
  }
  state.set(key, entry);
  return entry;
}

function invalidateSessionModels(ctx, req, sessionId) {
  const deviceKey = canonicalDeviceKey(req);
  const state = sessionModelsCache.get(ctx);
  state?.delete(`${deviceKey}\0${sessionId}`);
}

/**
 * 这台设备上**所有**会话的模型目录一起作废。
 *
 * 模型目录是设备级的（同一台宿主的渠道清单不随会话变），缓存却按 `设备 + 会话` 存。
 * 渠道增删之后只清一条的话，其余会话在 TTL 内继续回旧目录——症状是「刚加的渠道，
 * 在这个会话里有、换一个会话又没了」。
 */
function dropSessionModelsForDevice(ctx, req) {
  const deviceKey = canonicalDeviceKey(req);
  const state = sessionModelsCache.get(ctx);
  if (!state) return;
  const prefix = `${deviceKey}\0`;
  for (const key of [...state.keys()]) {
    if (key.startsWith(prefix)) state.delete(key);
  }
}

/**
 * 会话清单投影（一个 ctx 一份）。
 *
 * `rawSummaries` 保存的是宿主 `sessions.list` 的原样摘要（**没**经过 withActiveParents），
 * 这样子代理 running 变化时仍能按整张表重新顶起父会话，而不是只改被帧点到的那一行。
 * `aux` 是同一轮重建时取到的归档 / 置顶 / 定时任务 / 隔离分支，请求路径不再向宿主发这些
 * RPC；`rows` 是与设备无关的全局行，按设备叠的完成 / 失败提醒在响应时现算。
 * `valid=false` 时仍保留旧行，只作为全量重建失败时的兜底。
 *
 * `droppedAt` 是这份投影的「朝代」：失效 / 变更信号 / 写操作每次 +1，变更前发起的那次
 * 构建落地时能看出自己的数据已经过时。
 */
function sessionListProjectionOf(ctx) {
  let state = sessionListProjectionCache.get(ctx);
  if (!state) {
    state = {
      rawSummaries: null, aux: null, rows: null, archiveSources: new Map(),
      valid: false, possiblyStale: false,
      // hostRebuiltAt：上一次向宿主整份重建的时间；contentChangedAt：最近一次内容变化（全量
      // 重建或摘要帧补丁）的时间；summaryDropSeq 在摘要帧被丢弃时递增，rebuildNeeded 要求下一次
      // 回源重建；building 标记本进程正在向宿主取整份清单。
      hostRebuiltAt: 0, contentChangedAt: 0, summaryDropSeq: 0, rebuildNeeded: false, building: 0,
      // buildGeneration：投影被成功登记的代次；晚到的预览回调只作废自己那一代。
      droppedAt: 0, buildPromise: null, buildGeneration: 0, latestBuild: 0,
    };
    sessionListProjectionCache.set(ctx, state);
  }
  return state;
}

/**
 * 标记投影失效但保留旧行：全量重建失败时还能拿它顶一轮，不把侧栏清空。
 */
function invalidateSessionListSnapshot(ctx) {
  const state = sessionListProjectionOf(ctx);
  state.droppedAt = (state.droppedAt || 0) + 1;
  state.valid = false;
  state.possiblyStale = Boolean(state.rows);
  state.buildPromise = null;
}

function sessionCleanupStateOf(ctx) {
  let state = deletedSessionState.get(ctx);
  if (!state) {
    state = { deleted: new Set(), persistenceRevision: null };
    deletedSessionState.set(ctx, state);
  }
  return state;
}

/**
 * 会话存储观测状态：修订只在同一持久化服务身份内比较。
 *
 * `replaced` 记「这个宿主进程里换过一次服务身份」。换过之后，账本里那条跨进程的版本号
 * 就不能单独作数了 —— 另一个后端可能恰好给出同一个版本号 —— 要等新身份自己读过一轮、
 * 把进程内这份凭据建起来（见 stats-collect 的 `revisionMatches`）。
 */
function sessionPersistenceRevisionStateOf(ctx, identity) {
  const state = sessionCleanupStateOf(ctx);
  const current = state.persistenceRevision;
  if (!current) {
    state.persistenceRevision = { identity, sessions: new Map(), replaced: false };
  } else if (current.identity !== identity) {
    state.persistenceRevision = { identity, sessions: new Map(), replaced: true };
  }
  return state.persistenceRevision;
}

function statsIsolationStateOf(ctx) {
  const state = sessionCleanupStateOf(ctx);
  return state.statsIsolation || (state.statsIsolation = { hasClients: null, projections: new Map() });
}

/** 删掉某条会话的设备已读 / 最近成功 / 上一轮事实与运行观测，避免这些表只增不减。 */
function forgetSessionAlerts(ctx, sessionId) {
  const byDevice = deviceReadMarks.get(ctx);
  if (byDevice) for (const marks of byDevice.values()) marks.delete(sessionId);
  lastSuccessFacts.get(ctx)?.delete(sessionId);
  lastTurnFacts.get(ctx)?.delete(sessionId);
  const collect = completionCollectStates.get(ctx);
  collect?.running.delete(sessionId);
  collect?.turns.delete(sessionId);
}

function rememberDeletedSessionIds(ctx, sessionIds) {
  const state = sessionCleanupStateOf(ctx);
  for (const sessionId of sessionIds) {
    if (typeof sessionId !== 'string' || !sessionId) continue;
    state.deleted.add(sessionId);
    forgetSessionAlerts(ctx, sessionId);
  }
}

function deletedSessionIdsOf(ctx) {
  return sessionCleanupStateOf(ctx).deleted;
}

/** 换 Agent 时同一 ctx 和会话号都可能复用，预览、在途读取和镜像正文须一起换来源。 */
function listCacheForSource(table, ctx, source) {
  let entry = table.get(ctx);
  if (!entry || (source !== undefined && entry.source !== source)) {
    entry = { source: source ?? 'dsh', cache: new Map() };
    table.set(ctx, entry);
  }
  return entry.cache;
}
const sessionPreviewStateOf = (ctx, source) => listCacheForSource(sessionPreviewCache, ctx, source);
const sessionPreviewInFlightStateOf = (ctx, source) => listCacheForSource(sessionPreviewInFlight, ctx, source);
const sessionPreviewClockOf = (ctx, source) => listCacheForSource(sessionPreviewClock, ctx, source);
const mirrorHistoryStateOf = (ctx, source) => listCacheForSource(mirrorHistoryCache, ctx, source);

function deviceReadMarksOf(ctx, deviceKey = 'legacy') {
  let byDevice = deviceReadMarks.get(ctx);
  if (!byDevice) {
    byDevice = new Map();
    deviceReadMarks.set(ctx, byDevice);
  }
  let marks = byDevice.get(deviceKey);
  if (!marks) {
    marks = new Map();
    byDevice.set(deviceKey, marks);
  }
  return marks;
}

function deviceReadAtOf(ctx, deviceKey, sessionId) {
  const value = deviceReadMarks.get(ctx)?.get(deviceKey)?.get(sessionId);
  return typeof value === 'number' && value > 0 ? value : 0;
}

/** 设进地图并挪到末尾；超过上限时淘汰最旧的条目。 */
function setBounded(map, key, value) {
  map.delete(key);
  map.set(key, value);
  while (map.size > MAX_SESSION_ALERT_ENTRIES) map.delete(map.keys().next().value);
}

/** 这台手机把这条会话读到 `at`。只前进不后退，返回水位是否真的前进。 */
function markDeviceRead(ctx, deviceKey, sessionId, at = Date.now()) {
  if (!ctx || typeof sessionId !== 'string' || !sessionId) return false;
  const marks = deviceReadMarksOf(ctx, deviceKey);
  const current = marks.get(sessionId) || 0;
  if (current >= at) return false;
  setBounded(marks, sessionId, at);
  return true;
}

function lastSuccessAtOf(ctx, sessionId) {
  const value = lastSuccessFacts.get(ctx)?.get(sessionId);
  return typeof value === 'number' && value > 0 ? value : 0;
}

function markLastSuccess(ctx, sessionId, at) {
  if (!ctx || typeof sessionId !== 'string' || !sessionId || typeof at !== 'number' || !(at > 0)) return;
  let bySession = lastSuccessFacts.get(ctx);
  if (!bySession) { bySession = new Map(); lastSuccessFacts.set(ctx, bySession); }
  if (at > (bySession.get(sessionId) || 0)) setBounded(bySession, sessionId, at);
}

function completionCollectStateOf(ctx) {
  let state = completionCollectStates.get(ctx);
  if (!state) {
    state = { turns: new Map(), running: new Map() };
    completionCollectStates.set(ctx, state);
  }
  return state;
}

/**
 * 会话「上一轮结局」的设备无关台账：`sessionId → { turn, endedAt, kind, error }`。
 *
 * 它存在的理由是**镜像快照要给所有设备读**：快照是全局一份，没法按「现在是谁在问」
 * 去算「你看过没有」。所以列表只带这一份事实（这一轮什么时候结束的、成没成），
 * 「读过没有」由 App 自己按设备存的水位去比。详见 completion.js 的文件头。
 */
function lastTurnFactsOf(ctx) {
  let facts = lastTurnFacts.get(ctx);
  if (!facts) { facts = new Map(); lastTurnFacts.set(ctx, facts); }
  return facts;
}

/** 写入一条上一轮事实（带条目上限；读路径请走 session-last-turn 的 lastTurnOf）。 */
function setLastTurnFact(ctx, sessionId, fact) {
  const facts = lastTurnFactsOf(ctx);
  setBounded(facts, sessionId, fact);
  return fact;
}

/**
 * 工作区列表短路的记忆体：客户端 rev、上次生成时刻、当时的信号 revision、上次构建时刻。
 * 与其它表同样按 ctx 隔离 —— 不同宿主的工作区快照互不相干。
 */
function workspaceShortcutStateOf(ctx) {
  let state = workspaceShortcutStates.get(ctx);
  if (!state) {
    state = { lastRevision: '', lastGeneratedAt: 0, lastSignalRevision: '', lastBuiltAt: 0 };
    workspaceShortcutStates.set(ctx, state);
  }
  return state;
}

const environmentUpdateQueues = new WeakMap();
/** 按 ctx + 工作区隔离的环境串行写队列，避免整份资源覆盖互相盖掉。 */
function environmentUpdateQueueOf(ctx, key) {
  let byKey = environmentUpdateQueues.get(ctx);
  if (!byKey) {
    byKey = new Map();
    environmentUpdateQueues.set(ctx, byKey);
  }
  return byKey;
}

/**
 * 「这一轮已经替用户代发过『继续』」的记账：sessionId → 轮次。
 *
 * 只挡事件流重连的重放（同一轮会到两条 `turn/end`），不做次数上限 —— 次数由会话历史里
 * 连续的代发消息数出来，见 `mobile/auto-continue.js` 的文件头。
 */
function autoContinueTurnsOf(ctx) {
  let turns = autoContinueTurns.get(ctx);
  if (!turns) {
    turns = new Map();
    autoContinueTurns.set(ctx, turns);
  }
  return turns;
}

/**
 * 隔离工作树回收的节流状态：`{ lastAt, running }`。
 *
 * 与其它访问器同一口径 —— 保证返回的一定是给这个 ctx 建好的那个对象，调用方拿到直接用。
 */
function isolationSweepStateOf(ctx) {
  let state = isolationSweepStates.get(ctx);
  if (!state) {
    state = { lastAt: 0, running: false };
    isolationSweepStates.set(ctx, state);
  }
  return state;
}

/**
 * 学习画像变化检测的节流状态：`{ lastAt, inFlight }`。
 *
 * 与其它访问器同一口径 —— 保证返回的一定是给这个 ctx 建好的那个对象，调用方拿到直接用。
 */
function deviceProfileRefreshStateOf(ctx) {
  let state = deviceProfileRefreshStates.get(ctx);
  if (!state) {
    state = { lastAt: 0, inFlight: null };
    deviceProfileRefreshStates.set(ctx, state);
  }
  return state;
}

/**
 * 交付声明补格的账：这一台宿主上「`deriveMessages` 交回来的数组 → 那次补齐的结果
 * （可能还在飞的 promise）」。
 *
 * 桶内键是**数组引用**而不是会话 id：派生缓存对同一份输入交回的就是同一个数组，于是同一
 * 指纹的第二次调用直接命中，一次 stat 都不再发；换一份输入本来就是新数组，自然重算。
 * 桶有上限（派生缓存每个会话也只留几条版本），删掉的是最旧的那一条。
 */
const PRESENTED_STATS_MAX_ENTRIES = 128;

function presentedFileStatsOf(ctx, messages) {
  const bucket = presentedFileStats.get(ctx);
  if (!bucket) return undefined;
  const hit = bucket.get(messages);
  if (hit === undefined) return undefined;
  // 读到就挪到末尾：按使用序淘汰，别把正在看的那条会话挤掉。
  bucket.delete(messages);
  bucket.set(messages, hit);
  return hit;
}

/** 记下这一次补齐（`pending` 是在飞的 promise 或已算好的结果）。 */
function rememberPresentedFileStats(ctx, messages, pending) {
  let bucket = presentedFileStats.get(ctx);
  if (!bucket) {
    bucket = new Map();
    presentedFileStats.set(ctx, bucket);
  }
  bucket.delete(messages);
  bucket.set(messages, pending);
  while (bucket.size > PRESENTED_STATS_MAX_ENTRIES) bucket.delete(bucket.keys().next().value);
  return pending;
}

/** 忘掉一次补齐（超时 / 失败 / 同路径已被重新取过：下一发要能再量一次）。 */
function forgetPresentedFileStats(ctx, messages) {
  const bucket = presentedFileStats.get(ctx);
  if (bucket) bucket.delete(messages);
  const paths = presentedFileStatsPaths.get(ctx);
  if (paths) paths.delete(messages);
}

/** 记下这批补齐量过哪些路径，供 /session/file 取字节后精确失效。 */
function rememberPresentedFileStatsPaths(ctx, sessionId, messages, paths) {
  let bucket = presentedFileStatsPaths.get(ctx);
  if (!bucket) {
    bucket = new Map();
    presentedFileStatsPaths.set(ctx, bucket);
  }
  bucket.set(messages, new Set(paths.map((filePath) => `${sessionId}\\u0000${filePath}`)));
}

/** 某个路径的字节被取走之后，把量过这条路径的那几条补格账清掉。 */
function forgetPresentedFileStatsForPath(ctx, sessionId, filePath) {
  const bucket = presentedFileStatsPaths.get(ctx);
  if (!bucket) return;
  const wanted = `${sessionId}\\u0000${filePath}`;
  const stale = [];
  for (const [messages, paths] of bucket) {
    if (paths.has(wanted)) stale.push(messages);
  }
  for (const messages of stale) forgetPresentedFileStats(ctx, messages);
}

function sendIdempotencyStateOf(ctx) {
  let state = sendIdempotency.get(ctx);
  if (!state) {
    state = new Map();
    sendIdempotency.set(ctx, state);
  }
  return state;
}

// 投递回查游标 / 旧入口在途编号 / 兼容桥回落索引都挂在发送幂等表的符号键下：
// 键为 symbol，不与字符串投递号相撞；状态仍只按 ctx 隔离，不新增模块级 WeakMap。
const DELIVERY_STATE_KEY = Symbol('delivery-state');
function deliveryStateOf(ctx) {
  let delivery = sendIdempotencyStateOf(ctx).get(DELIVERY_STATE_KEY);
  if (!delivery) {
    delivery = { scans: new Map(), pending: new Set(), fallbacks: new Map() };
    sendIdempotencyStateOf(ctx).set(DELIVERY_STATE_KEY, delivery);
  }
  return delivery;
}

function deliveryScansOf(ctx) { return deliveryStateOf(ctx).scans; }
function deliveryPendingOf(ctx) { return deliveryStateOf(ctx).pending; }
function deliveryFallbacksOf(ctx) { return deliveryStateOf(ctx).fallbacks; }

/**
 * 同一个投递 id 在一次会话里只真正跑一次：成功之后记录留到进程结束，失败立刻释放。
 *
 * 要防「请求超时、但那一发其实已经交给宿主了」这一档：App 会拿同一个 clientMessageId 再发一次
 * （内核重试或用户手点），第二次必须拿到第一次的结果，而不是让模型 / 子代理把同一句话再说一遍。
 *
 * **失败不占位**：`run` 回的信封不是成功（如 model-unavailable / agent-busy）就当场删记录 ——
 * 一次瞬时错误不能被固化成「这个 id 永远只回这一句错」；`run` 抛错（传输层失败）也删，否则活的
 * 路径只剩用户重开 App。key：主会话 `sessionId:clientMessageId`，子代理额外加前缀。
 */
function promptOnceFor(ctx, key, run, onAccepted) {
  const state = sendIdempotencyStateOf(ctx);
  const existing = state.get(key);
  if (existing) return existing.promise;

  const promise = Promise.resolve().then(run);
  const record = { promise, accepted: false };
  state.set(key, record);
  const release = () => { if (state.get(key) === record) state.delete(key); };
  promise.then(
    (response) => {
      // 留下的这条记录就是「这一发已经交给宿主了」的回执；宿主明确拒绝（信封 ok 不为真）
      // 就当场释放 —— 一次业务错误不能被固化成「这个 id 永远只回这一句」。这里只看收没
      // 收下，不拆错误信封（拆信封在 envelope.js，这里只认信封的 ok）。
      const accepted = Boolean(response && response.result && response.result.ok === true);
      if (!accepted) {
        release();
        return;
      }
      record.accepted = true;
      // 回包前把「已收下」写进持久记录：重启后 delivery 回查还能认出这一发。
      if (typeof onAccepted === 'function') onAccepted(key);
    },
    release,
  );
  return promise;
}

/** 写操作幂等表（实现在 mobile/idempotency.js，这里只保证按 ctx 隔离）。 */
function writeIdempotencyStateOf(ctx) {
  let state = writeIdempotency.get(ctx);
  if (!state) {
    state = new Map();
    writeIdempotency.set(ctx, state);
  }
  return state;
}

/**
 * 写操作之后：让全局清单投影失效，并断开在飞构建。
 *
 * 投影只有一份，所以全局写（改名 / 归档 / 置顶 / 新建……）之后下一发读必须重建；期间读到的
 * 旧行只作为重建失败时的 stale 兜底。按设备的提醒由事实与水体现算，不需要另抬代次。
 */
function invalidateSessionList(ctx, deviceKey) {
  const state = sessionListProjectionOf(ctx);
  state.droppedAt = (state.droppedAt || 0) + 1;
  state.valid = false;
  state.possiblyStale = Boolean(state.rows);
  state.buildPromise = null;
}

/**
 * 丢弃会话清单投影，但不抬 completion generation。
 *
 * 用于「宿主的清单内容变了，镜像推送调度器先看见了」：每 500ms 就发生一次，不必因此
 * 重建投影之外的状态。
 * 给了 revision（推送成功后广播）时只断在飞构建、保留已经更新好的那份投影；没给 revision 的
 * 老调用方（删除 / 归档帧）按失效处理。
 */
function dropSessionListCache(ctx, deviceKey, revision) {
  const state = sessionListProjectionOf(ctx);
  state.droppedAt = (state.droppedAt || 0) + 1;
  if (revision) return;
  state.valid = false;
  state.possiblyStale = Boolean(state.rows);
  state.buildPromise = null;
}

/** 直播过程副本的容器：`ctx → Map<sessionId, turn>`，换一轮就地覆盖（见 live-steps.js）。 */
function liveStepTurnOf(ctx) {
  let state = liveStepTurns.get(ctx);
  if (!state) {
    state = new Map();
    liveStepTurns.set(ctx, state);
  }
  return state;
}

/** 直播副本的写入者登记表：`ctx → Map<sessionId, writerId>`（见 live-steps.js）。 */
function liveStepWriterOf(ctx) {
  let state = liveStepWriters.get(ctx);
  if (!state) {
    state = new Map();
    liveStepWriters.set(ctx, state);
  }
  return state;
}

/** 同一会话上各条流的清单接收器：`ctx → Map<sessionId, Set<sink>>`（见 live-steps.js）。 */
function liveStepSinkOf(ctx) {
  let state = liveStepSinks.get(ctx);
  if (!state) {
    state = new Map();
    liveStepSinks.set(ctx, state);
  }
  return state;
}

/** 直播中的工作流运行：`ctx → Map<sessionId, { entries, runs }>`（见 workflow-live.js）。 */
function workflowLiveOf(ctx) {
  let state = workflowLiveStates.get(ctx);
  if (!state) {
    state = new Map();
    workflowLiveStates.set(ctx, state);
  }
  return state;
}

module.exports = {
  canonicalDeviceKey,
  liveStepTurnOf,
  liveStepWriterOf,
  liveStepSinkOf,
  workflowLiveOf,
  sessionModelsStateOf,
  invalidateSessionModels,
  dropSessionModelsForDevice,
  sessionListProjectionOf,
  invalidateSessionListSnapshot,
  invalidateSessionList,
  rememberDeletedSessionIds,
  deletedSessionIdsOf,
  sessionPersistenceRevisionStateOf,
  statsIsolationStateOf,
  dropSessionListCache,
  sessionPreviewStateOf,
  sessionPreviewInFlightStateOf,
  sessionPreviewClockOf,
  mirrorHistoryStateOf,
  deviceReadAtOf,
  markDeviceRead,
  lastSuccessAtOf,
  markLastSuccess,
  completionCollectStateOf,
  lastTurnFactsOf,
  setLastTurnFact,
  workspaceShortcutStateOf,
  autoContinueTurnsOf,
  isolationSweepStateOf,
  deviceProfileRefreshStateOf,
  presentedFileStatsOf,
  rememberPresentedFileStats,
  forgetPresentedFileStats,
  rememberPresentedFileStatsPaths,
  forgetPresentedFileStatsForPath,
  sendIdempotencyStateOf,
  deliveryScansOf,
  deliveryPendingOf,
  deliveryFallbacksOf,
  promptOnceFor,
  writeIdempotencyStateOf,
  environmentUpdateQueueOf,
};
