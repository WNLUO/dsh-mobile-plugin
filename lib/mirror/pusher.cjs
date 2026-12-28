// 镜像有在飞正文或有效清单时，发送前仍核对实际 Agent，换源后重新读取两份清单。
// 2026-12-26：直接订阅 session/event 补 0.3.x 兼容桥的 turn/start + assistant/message + turn/end（完成事实 + 自动续跑 + 推送 + monitor 唤醒）。
// 2026-12-25：turn/end 写完完成事实后 bump 收尾信号，局域网 monitor 长轮询不再等 20s 超时。
// 2026-12-19：静置 blob 的续期节拍改按中转回执里的 TTL 现算（TTL/3 再退余量），读不到才退回 7 天；
// creds-only 回执带 miss 时清已推指纹、下一轮重推正文；隧道重连一并清 blob 已推账。
// 2026-12-15：镜像不再另存会话清单，推送时从全局投影现派生，离线镜像与手机列表同源。
// 2026-12-18：静置会话的历史 blob 按 TTL/3 补一轮 creds-only 续期，别让一周没人读的离线历史先过期。
// 2026-12-11：隧道重连后清掉「这一版已推过」的基准，强制重推当前清单 —— 中转重启 / 实例被清
// 之后内容没变就再也不推，手机会永远读到一份空或旧的镜像。
// 2026-12-09：冷轮转按摘要指纹复用上一份正文，没变就不再去宿主整份解压（正文/统计/模型都不问）。
// 2026-12-08：所有已配对设备都声明能解镜像信封时，sessions/workspaces 用历史密钥封一层再推；否则照旧明文。
// 2026-12-07：宿主清单请求加期限——宿主 RPC 卡住时后台队列忙标志不再永久占用、变更信号不再停发。
// 2026-12-07：工作区脏标记单独记，局域网（隧道没连）那一轮也重建工作区体并广播指纹 ——
// 之前只靠事件驱动的全量推送，命中 30 秒间隔时连重建都不做，手机那头永远等不到。
// 清单先独立落地，正文补推换挂最新清单且不阻塞后续清单轮次。
// blob后台轮次绑定effect代次，停止后不续发旧快照或记录迟到确认。
'use strict';

/**
 * 镜像推送调度器：把宿主的会话状态推到中转，手机端才看得到列表与消息。
 *
 * 三条不能丢的约束：隧道没连上就不构建快照（否则 503 刷屏，真故障被淹没）；空清单/空快照
 * 必须过守卫（没有 `emptyConfirmed` 的「没取到」不许推，否则手机侧整行消失且零报错）；
 * 镜像先推上去，再广播清单 revision（`announceSessionsRevision`），顺序反了手机会来取上一份镜像。
 *
 * 必须是 .cjs：包根声明 type=module，而 lib/mirror/ 没有自己的 `{"type":"commonjs"}`。
 */

const path = require('node:path');
const { sealHistoryBlob } = require('./history-blob.cjs');

const sessions = require('../mobile/sessions.js');
const workspaces = require('../mobile/workspaces.js');
const { createWorkspaceGuard, createSessionListGuard } = require('../shared/workspace-guard.js');
const { stableRevision } = require('../shared/list-revision.js');
const { dshHome } = require('../shared/paths.js');
const { listSignal: sharedListSignal } = require('../shared/list-signal.js');
const { sessionSignal: sharedSessionSignal } = require('../shared/session-signal.js');
const { statusSignal: sharedStatusSignal } = require('../shared/session-status-signal.js');
const { dropSessionListCache, deletedSessionIdsOf, sessionListProjectionOf } = require('../mobile/session-cache.js');
const { buildMirrorListBody } = require('../mobile/session-list-rows.js');
const { sessionListSource } = require('../mobile/agent-identity.js');
const { observeCompletionEvent } = require('../mobile/completion.js');
// 收尾信号住在 monitor（只有它消费）；这里只负责在完成事实写下去之后 bump 一下。
const { turnEndedSignal } = require('../mobile/monitor.js');
// 这条常驻的 mux 是插件里唯一「什么事件都收」的地方：会话摘要帧顺手维护全局清单投影，
// 不要求手机正连着设备流（见 session-list-snapshot.js 的文件头）。
const { applySessionListEvent } = require('../mobile/session-list-snapshot.js');
const { observeAutoContinue } = require('../mobile/auto-continue.js');
const { lastTurnOf } = require('../mobile/session-last-turn.js');
const { sessionIdOf } = require('../mobile/session-id.js');
const {
  FILE_MAX_PLAIN_BYTES,
  isBlobEligible,
  digestListOf,
  sessionUpdatedAt,
  messagesBlobFingerprint,
  buildMessagesBlobPut,
  collectFileBlobSources,
  statFileSource,
  fileBlobFingerprint,
  readFileSource,
  buildFileBlobPut,
} = require('./history-blob.cjs');

/** 后台循环每个 tick 补推一个冷会话，保证没人动的会话镜像也不长期不更新。 */
const HIGH_PRIORITY_WINDOW_MS = 5 * 60 * 1000;
const BG_TICK_INTERVAL_MS = 500;
/**
 * 每轮最多推几条历史 blob：正文 6 条、文件 2 条，合计 8。
 *
 * 一轮镜像 tick 里塞几百条 `blobPut` 会把隧道写满、把镜像自己的推送挤在后面，而 blob 是
 * 「离线兜底」，慢一轮没人看得出来。超出的留给下一轮：没记指纹的那几条一定还会重试。
 * 两档分开配额（见 pushHistoryBlobs）：共用一条计数器时，每轮都在变的那几个会话能把
 * 配额吃光，文件永远轮不到。
 */
const MAX_BLOB_MESSAGE_FRAMES_PER_ROUND = 6;
const MAX_BLOB_FILE_FRAMES_PER_ROUND = 2;
/** creds-only 更新的每批条数（`cipher` 空串，只改中转那份鉴权名单）。 */
const MAX_CREDS_ONLY_BATCH = 32;
/** 一条 `blobDelete` 帧最多带几个 key（中转对单帧体积也有上限）。 */
const MAX_DELETE_KEYS_PER_FRAME = 64;
/**
 * 中转历史 blob 的 TTL 默认值（只在回执里读不到时用）。
 *
 * 与 `server/relay/rust/src/config.rs` 的 `BLOB_TTL_SECONDS`（604800）和中转 README 写的是
 * 同一个数；中转把 TTL 调过之后，注册回执会带着 `blobUpload.ttlSeconds` 上来，不再用这个值。
 */
const BLOB_TTL_DEFAULT_MS = 7 * 24 * 60 * 60 * 1000;
/** 续期余量：TTL/3 再退这么多，给失败重试、限流和 500ms 轮次留出空间。 */
const BLOB_RENEW_MARGIN_MS = 60 * 60 * 1000;
/**
 * 静置 blob 的续期节拍：TTL 的 1/3。
 *
 * 中转按「最近一次访问」判过期，宿主重推（包括只换凭据那一轮）会把计时推到现在。但常规
 * 增量推只发内容变了的会话：静置会话的指纹永远不变，没人读它也不会被重推，连续运行超过
 * TTL 后就会先过期，手机离线再取只有 404。这里按 TTL 的 1/3 给「内容没变」的记录补一发
 * creds-only（`cipher` 空串，只改元数据），不重读正文、不动密文。
 *
 * 节拍里的 TTL 取中转注册回执的 `blobUpload.ttlSeconds`（见 `renewIntervalMsOf`）：中转把
 * TTL 调短时宿主跟着走，不会「续期晚于过期」。读不到回执（老中转 / 还没注册）才退回默认值。
 */
const BLOB_RENEW_INTERVAL_MS = Math.floor(BLOB_TTL_DEFAULT_MS / 3);

/**
 * 按中转的 TTL 算续期节拍：TTL/3 再退一段余量（余量取 TTL 的 1/10，最多 1 小时）。
 *
 * 退余量的理由：续期是一轮一轮发的（后台 tick 的 blob 配额、隧道抖动、失败重试都要时间），
 * 卡在正好 TTL/3 时一次连败就可能把下一次尝试拖过 TTL。留出来的这段比任何一轮都宽。
 */
function renewIntervalMsOf(ttlSeconds) {
  const seconds = Number(ttlSeconds);
  if (!Number.isFinite(seconds) || seconds <= 0) return BLOB_RENEW_INTERVAL_MS;
  const ttlMs = Math.floor(seconds * 1000);
  const margin = Math.min(Math.floor(ttlMs / 10), BLOB_RENEW_MARGIN_MS);
  return Math.max(1000, Math.floor(ttlMs / 3) - margin);
}
/** 每轮最多补几条续期：一条只有一帧元数据，限额只是不让一轮拖太久。 */
const MAX_BLOB_RENEWALS_PER_ROUND = 4;

/**
 * 没人看的时候，后台 tick 降到这个节拍。
 *
 * 500ms 是给「手机正在用」准备的：清单或工作区一变，半秒内就该看到。没人看时每 500ms
 * 整轮重建并推一次纯属空转。上限由 sidecar 的 15s 快照 TTL 卡着，取 5s（= TTL/3，
 * `test/mirror-tick-budget.test.cjs` 钉着这条比例）。
 */
const IDLE_TICK_INTERVAL_MS = 5_000;
/**
 * 多久没有手机请求就算「没人看」。
 *
 * 走中转的手机每个请求都会记一次 `mobile/activity.cjs` 的 `note()`；局域网直连的手机
 * 不走那道守卫所以记不到，那种情况另有 `listSignal.watching()` 兜着（有人订阅清单变化时
 * 它为真）。两个判据都不成立时才降频。
 */
const AUDIENCE_IDLE_MS = 30_000;
/**
 * 冷会话轮转的最小间隔（清单/工作区都没变时才生效）。
 *
 * 500ms 的 tick 不能省：清单与工作区的内容指纹就是这个节奏读宿主才发现的，App 侧
 * 「镜像正常最多旧 500ms」的新鲜度契约也押在它上面。
 *
 * 但 tick 里最贵的是轮转冷会话：合成 summary 让每轮指纹都不同，session-mirror 的缓存
 * 永不命中，每 500ms 真的去拉 200 条消息，而冷会话的正文按定义不会变。所以两个指纹都没变
 * 时轮转退到 5s 一次，只留「把冷会话正文补进镜像」这一个作用。5s 必须明显小于
 * `MIRROR_SNAPSHOT_TTL_MS`（15s），否则 sidecar 的镜像快照会被判过期。
 */
const BG_COLD_ROTATE_MIN_INTERVAL_MS = 5000;
/**
 * 清单重建的兜底窗：没有事件说「变了」时，最长隔这么久重新问一次宿主。
 *
 * 会话清单的构建是**全目录扫描**（列目录 + 每个会话开文件解压读头部）：1800 条会话、
 * 60 个项目目录的机器上单次一百多毫秒。旧实现不管变没变，每 500ms 都整份重建一遍 ——
 * 「内容没变就跳过」那道判重只能省掉推送，省不掉扫描本身。
 *
 * 而变没变，宿主的会话事件流本来就在说（turn/start、turn/end、session/title、
 * session/disposed、以及任何 host/* 帧）。所以现在只有三类时刻才真去重建：
 * ① 从没构建过；② 有事件帧报告过变化（`listDirty`）；③ 距上次构建超过这个窗。
 *
 * 取 5s 与冷会话轮转同一个窗口：事件覆盖不到的改动（例如只落了盘、没走会话事件的那类）
 * 最多旧 5 秒，仍远小于 sidecar 的镜像快照 TTL（15s），也不会让镜像被判过期。
 */
const BG_LIST_REBUILD_FALLBACK_MS = 5000;

/**
 * 宿主清单请求（会话 / 工作区）的最长等待。
 *
 * 这两条都是跨进程 RPC：宿主那一侧卡住时 `buildSessionsList` / `loadWorkspacesBody` 会永远
 * await 下去。它们持有 `listBuildInFlight` / `bgQueueBusy` / `sessionPushInFlight`，于是一个
 * 卡住的请求能让整条镜像调度停摆 —— 500ms tick 从此空转，`announceSessionsRevision` 再没人
 * 调用，手机收不到 `device/list-changed`，侧栏停在旧清单上；而 SSE 心跳是独立定时器照发，
 * 看着就像长连接没断、只是列表假死。
 *
 * 取 15 秒：正常全目录扫描百毫秒级，工作区体也就几十 KB，15 秒已经远超「慢」；比 sidecar
 * 的 5 秒推送超时宽，是因为宿主构建确实更重。超时按失败抛错，交给调用方已有的 catch 记账，
 * 下一 tick 重试；底层那次调用不取消（宿主 RPC 没有取消句柄），跑完结果自然丢掉。
 */
const HOST_LIST_BUILD_TIMEOUT_MS = 15_000;

/**
 * 给一条宿主清单请求套上期限。超时抛错走既有失败路径；底层 promise 不取消、结果丢弃。
 * 写法照 `lib/mobile/presented-file-stats.js` 的 `statWithinBudget`（Promise.race + unref 定时器）。
 */
function withinHostListDeadline(promise, label) {
  let timer = null;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时（${HOST_LIST_BUILD_TIMEOUT_MS}ms）`)), HOST_LIST_BUILD_TIMEOUT_MS);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, guard]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}
/**
 * 全量补推（隧道连上那一次、主机级事件帧）之间的最小间隔。
 *
 * 隧道抖动时「连上」这个边沿会每几秒来一次，每次都要把「正在跑 / 5 分钟内动过」的会话
 * 整批重建一遍（`reuseCache: false`）。窗口内不再重来：这段时间里真变的东西由事件驱动的
 * 立即推送与 500ms 的后台 tick 各自补，全量补推只是「刚连上时把可能漏掉的补齐」。
 */
const MIRROR_FULL_PUSH_MIN_INTERVAL_MS = 30_000;
const MAX_CONCURRENT_SESSION_BUILDS = 2;
const MAX_CONSECUTIVE_EVENT_BUILDS = 3;
/** 隧道没连时短路记账的那句话。属于「本次没推成」的瞬时理由，可被陈旧清除。 */
const TUNNEL_OFFLINE_ERROR = '隧道未连接，镜像未推送';

/**
 * 面板陈旧文案的判据：所有「本次未推送 / 未推送」都是瞬时结果（隧道断、快照守卫挡下），
 * 不是推送真失败。真失败（push timeout、pushSync 抛错等）原话里没有这四个字，照常保留。
 */
const isTransientPushError = (error) => typeof error === 'string' && error.includes('未推送');

/**
 * 所有已配对设备都声明「能按父会话单独取子会话」→ 镜像清单可以不带子会话行。
 *
 * 镜像只有一份、所有手机共用，所以判据必须是「最老的那台也会」：还有老 App 在，镜像就照旧
 * 带子会话行 —— 它的团队看板只认这一份。零设备也算不能省（没人声明过）。
 */
function allDevicesCanSkipChildRows(devices) {
  return Array.isArray(devices) && devices.length > 0
    && devices.every((device) => device && device.childRows === true)
}

/** 所有已配对设备都声明能解镜像信封（零设备也算不能封）。 */
function allDevicesCanDecodeMirror(devices) {
  return Array.isArray(devices) && devices.length > 0
    && devices.every((device) => device && device.mirrorEnv === true)
}

/**
 * 把 `sessions` / `workspaces` 按历史 blob 信封封一层（只在所有已配对设备都能解、且有 HK 时）。
 *
 * 外层保持 `{ok, revision, generatedAt, env}`：中转只读这三个元字段，`env` 是
 * `{v:1,z:0,n,c}` 的 JSON 串（与 `app/src/services/viewmodels/history-blob.ts` 同口径）。
 * AAD 逐字为 `dsh-history-v1|sessions|<instanceId>` / `dsh-history-v1|workspaces|<instanceId>`。
 * 条件不满足时原样返回——没 HK、有老设备、零设备都继续推明文，老用户行为不变。
 */
function sealMirrorPayload(payload, ctxInfo) {
  if (!ctxInfo || ctxInfo.eligible !== true) return payload
  const hk = ctxInfo.historyKey || ''
  const instanceId = typeof ctxInfo.instanceId === 'string' ? ctxInfo.instanceId : ''
  if (!hk || !instanceId) return payload
  const sealList = (value, scope) => {
    if (!value || typeof value !== 'object' || value.ok !== true) return value
    const { ok, revision, generatedAt, ...inner } = value
    let env
    try { env = sealHistoryBlob(hk, scope, instanceId, inner) } catch { return value }
    return { ok, ...(revision ? { revision } : {}), ...(Number.isFinite(generatedAt) ? { generatedAt } : {}), env }
  }
  return {
    ...payload,
    sessions: sealList(payload.sessions, 'sessions'),
    workspaces: sealList(payload.workspaces, 'workspaces'),
  }
}

function createMirrorPusher(deps) {
  const {
    ctx, tunnelConnected, getSidecar, listSignal = sharedListSignal, sessionSignal = sharedSessionSignal,
    statusSignal = sharedStatusSignal,
  } = deps;
  // 完成提醒的推送出口。不传就完全不推——装配层没接出口时不该在这里崩。
  // 标题从镜像清单现查（noteMirrorList 维护缓存）。
  const notifyTurnEnded = typeof deps.notifyTurnEnded === 'function' ? deps.notifyTurnEnded : null;
  const titleCache = new Map();
  const sessionTitleOf = (sessionId) => titleCache.get(sessionId) || '';
  /**
   * 「手机最近来过没有」的取值器（`mobile/activity.cjs` 的 `snapshot` 形态）。
   *
   * 不传就按「有人在看」处理、维持原来 500ms 的节拍：降频是个优化，不是契约，
   * 别让一处漏接线的装配把镜像悄悄降成 5s 一份。
   */
  const lastMobileAt = typeof deps.lastMobileAt === 'function' ? deps.lastMobileAt : null;
  /**
   * 本实例签发过、仍然有效的设备凭据摘要（凭据库 activeDigests 的形态）。
   *
   * 中转加了离线镜像缓存后，桌面还没上线时也要能判断「来读这份缓存的人是不是配对过的
   * 手机」，而它手上只有手机发来的 `dshc_` 原文 —— 摘要随镜像给上去，它才能自己算 sha256
   * 比对。不传就按「一份都没有」处理：镜像照推，只是中转认不出任何缓存读者。
   */
  const credentialDigests = typeof deps.credentialDigests === 'function' ? deps.credentialDigests : () => [];
  /**
   * 实例历史密钥（HK）的取值器（`relay/core.js` 的 `ensureHistoryKey` 形态）。
   *
   * 不传就当作「没有 HK」：这时一条 blob 都不推，转发行为与加这个功能之前一字不差。
   * **绝不在这里生成密钥** —— 生成/落盘是 `relay.json` 单一真源的事（core.ensureHistoryKey），
   * 推送路径只读不写，免得一次镜像 tick 顺手改了配置。
   */
  const getHistoryKey = typeof deps.getHistoryKey === 'function' ? deps.getHistoryKey : () => '';
  /**
   * 中转历史 blob 的 TTL（秒），由注册回执的 `blobUpload.ttlSeconds` 经侧车状态交上来。
   *
   * 读不到（老中转、还没注册、侧车那格还没接上）返回 null，按默认 7 天算。每轮现读：
   * 换线或中转改了 TTL 之后，下一轮续期节拍就跟着变。
   */
  const blobTtlSecondsOf = typeof deps.blobTtlSeconds === 'function' ? deps.blobTtlSeconds : () => null;
  /** 静置 blob 的续期节拍，测试缝；默认按中转 TTL 现算（见 `renewIntervalMsOf`）。 */
  const blobRenewIntervalMs = () => {
    if (Number.isFinite(deps.blobRenewIntervalMs) && deps.blobRenewIntervalMs >= 0) return deps.blobRenewIntervalMs;
    let ttlSeconds = null;
    try { ttlSeconds = blobTtlSecondsOf(); } catch { ttlSeconds = null; }
    return renewIntervalMsOf(ttlSeconds);
  };
  /**
   * 推给中转的那一帧要不要封清单。
   *
   * 判据全在这里：装配层只交「已配对设备清单」与「当前实例号」两个取值器，其余（全部设备都
   * 声明能解、有没有历史密钥）在这里判。不传取值器、零设备、任一老设备、没有 HK —— 都继续
   * 推明文，老用户行为不变。
   */
  const mirrorDevices = typeof deps.mirrorDevices === 'function' ? deps.mirrorDevices : null;
  /** 镜像清单能不能瘦身（所有已配对设备都声明过能单独取子会话）。读不到就当不能。 */
  const mirrorCanSkipChildRows = () => {
    if (!mirrorDevices) return false;
    try { return allDevicesCanSkipChildRows(mirrorDevices() || []) } catch { return false }
  };
  const instanceIdOf = typeof deps.instanceId === 'function' ? deps.instanceId : () => '';
  const envelopeForPush = () => {
    if (!mirrorDevices) return null
    try {
      const devices = mirrorDevices() || []
      if (!allDevicesCanDecodeMirror(devices)) return null
      let historyKey = ''
      try { historyKey = getHistoryKey() || '' } catch { historyKey = '' }
      // **不在推送路径生成 HK**：没有就是没有，继续推明文（老宿主行为不变）。HK 由配对 /
      // `/history-key` 惰性生成并落盘，镜像只读它。
      const instanceId = String(instanceIdOf() || '')
      return historyKey && instanceId ? { eligible: true, historyKey, instanceId } : null
    } catch { return null }
  };
  const hasAudience = () => {
    if (listSignal.watching()) return true;
    if (!lastMobileAt) return true;
    const at = Number(lastMobileAt()?.lastMobileAt) || 0;
    return at > 0 && Date.now() - at <= AUDIENCE_IDLE_MS;
  };

  /**
   * 0.3.x 的兼容桥把宿主的 `session/event` 直接派发，不再产出带 `.event` 的设备级 mux 帧：
   * 只走下面 mux 那条路时，turn/start、assistant/message 与 turn/end 全都收不到，完成事实
   * 也就永远折不出来。这里补一份直接订阅，只认这三类；清单与正文仍由 mux 分支处理。
   *
   * 同一条 turn/end 可能从两路同时到：按（会话, turn, seq）只处理一次。Map 的插入序就是
   * 淘汰序，只留最近这一小段，不让长驻进程无限涨。
   */
  const MAX_TURN_END_SEEN = 512;
  const seenTurnEnds = new Map();
  const markTurnEndSeen = (sessionId, event) => {
    const key = `${sessionId}\n${event?.data?.turn}\n${event?.seq}`;
    if (seenTurnEnds.has(key)) return false;
    seenTurnEnds.set(key, Date.now());
    while (seenTurnEnds.size > MAX_TURN_END_SEEN) seenTurnEnds.delete(seenTurnEnds.keys().next().value);
    return true;
  };
  /**
   * 一条 turn/end 的共享处理：写完成事实 → 唤醒 /monitor → 代发「继续」→ 交给 iOS 推送。
   * mux 与直接订阅都走这里，去重只在这一处做。
   */
  const handleTurnEnd = (sessionId, event) => {
    if (!sessionId || !event || event.type !== 'turn/end') return false;
    if (!markTurnEndSeen(sessionId, event)) return false;
    observeCompletionEvent(ctx, sessionId, event);
    turnEndedSignal.bump(sessionId, event.data?.turn, event.seq);
    // 手机发起的轮被输出 token 上限截断时代发一句「继续」（见 mobile/auto-continue.js）。
    // 两路同到已在上面按事件去重；它自己再按 turn 兜一层，重复喂不会续两次。
    void observeAutoContinue(ctx, sessionId, event);
    if (notifyTurnEnded) {
      const fact = lastTurnOf(ctx, sessionId);
      if (fact) void notifyTurnEnded(sessionId, fact, sessionTitleOf(sessionId));
    }
    return true;
  };

  // 移动镜像推送状态（供诊断/状态面板观测：最近推送时间 + 结果）
  let mirrorPushAt = 0
  let mirrorPushOk = null
  let mirrorPushError = null
  // 「这一轮真推送成功过没有」：只在真正推上去（error 为空）时置位；
  // 断线/快照守卫这类「本次没推成」和判重跳过都不动它，pushSync 真失败才清回 false。
  // 面板陈旧清除用它做闸门——确认过镜像真的推得动，才把「未推送」旧文案投影掉。
  let mirrorRealPushOk = false
  // 镜像推送状态的唯一记账点。/api/relay/status 的 mirror 字段是运维与 App
  // 诊断「镜像是否还在更新」的唯一抓手，任何一条推送路径漏记都会让它撒谎：
  // 要么「明明在推、pushedAt 却不动」，要么「快照构建失败却毫无信号」。
  const recordMirrorPush = (ok, error) => {
    mirrorPushAt = Date.now()
    mirrorPushOk = ok
    mirrorPushError = error || null
    // 只有真正推上去（error 为空）才算「真推送成功」；判重跳过（带「内容未变」文字）不算。
    if (ok === true && !error) mirrorRealPushOk = true
    else if (ok === false && !isTransientPushError(error)) mirrorRealPushOk = false
  }

  // 「正文没读上来，但清单照推了」的诊断出口。**刻意不写 ok/pushedAt**：这两者是
  // 「镜像还在不在更新」的判据，一次成功推送（清单已落地）不该被一条正文缺失翻成
  // 失败——0.1.51 真机上正是这么表现成「mirror.ok 长期 false、镜像其实在更新」的，
  // 反过来也让人误判成「镜像死了」。只留最近一条原因供 stderr 与状态诊断引用。
  let mirrorBodySkipCount = 0
  let mirrorBodySkipReason = null
  const recordMirrorPushSkipped = (reason) => {
    mirrorBodySkipCount += 1
    mirrorBodySkipReason = reason || null
  }

  // 内容未变的重复推送判重。
  //
  // 后台 500ms tick 每轮都会完整构建 sessions + workspaces（还带一个冷会话的消息
  // 快照），而多数 tick 的内容与上一份**语义相同**：推过去只会让 sidecar 落盘、中转
  // 更新镜像、手机再解一遍同样的 JSON。指纹取语义内容（清单 revision + 每个会话的
  // 消息水位/条数 + 统计投影 + 模型 revision），不含 `at` 之类的时间戳，所以「同一份
  // 数据」永远得到同一个指纹。只记成功推送的指纹：失败的那次必须能在下一 tick 重试。
  let lastPushedFingerprint = null;
  // 上一次推上去的摘要清单（判重键见 credsKeyOf）。**刻意不并进 pushFingerprint**：那是与
  // 中转共享的载荷指纹，收的是镜像内容；摘要另立一份，撤销一台设备后哪怕清单一个字都没变，
  // 新摘要也能在一个 tick 内传导过去（否则被撤销的手机还能继续读离线镜像）。
  let lastPushedCreds = null;
  /** 摘要清单的判重键：条数、顺序、过期时间任一变化都算新内容。 */
  const credsKeyOf = (creds) => creds.map((entry) => (entry.expiresAt ? `${entry.hash}@${entry.expiresAt}` : entry.hash)).join(',');
  // 「中转镜像里那份清单 / 工作区是哪一版」——同样只记真的推出去（或被判重跳过）的那一版，
  // 供 processBgQueue 的门判断这一轮有没有必要重建再推一份。判据必须是 revision 而不是
  // pushFingerprint：后者含轮转会话的消息水位与统计投影，每轮都不同。
  let lastPushedListRevision = '';
  let lastPushedWorkspacesRevision = '';
  /**
   * 上一轮看到的隧道状态（null = 还没看过）。
   *
   * 只服务一件事：断过再连上时把「这一版已经推过了」的判重基准清掉。中转重启 / 实例被清
   * 之后那边的镜像是空的，而插件内存里的基准还在，内容不变就再也不会推 —— 手机读到的
   * 是一份永远不会更新的镜像。重连后重推一次是幂等的。
   */
  let lastTunnelOnline = null;
  let listBuildEpoch = 0;
  let latestLists = null;
  let mirrorSendEpoch = 0;
  let mirrorSettledEpoch = 0;
  let listPushInFlight = null;
  const pushFingerprint = (payload) => {
    const parts = [
      `s:${payload.sessions && payload.sessions.revision ? payload.sessions.revision : ''}`,
      `w:${payload.workspaces && payload.workspaces.revision ? payload.workspaces.revision : ''}`,
      `a:${payload.activeSessionId || ''}`,
    ];
    for (const id of Object.keys(payload.messages || {}).sort()) {
      const m = payload.messages[id];
      const lastSeq = m && Number.isFinite(m.lastSeq) ? m.lastSeq : -1;
      const count = m && Array.isArray(m.items) ? m.items.length : -1;
      parts.push(`m:${id}:${lastSeq}:${count}`);
    }
    for (const id of Object.keys(payload.stats || {}).sort()) {
      const s = payload.stats[id];
      parts.push(`t:${id}:${stableRevision(s && s.projections)}`);
    }
    for (const id of Object.keys(payload.models || {}).sort()) {
      const d = payload.models[id];
      parts.push(`d:${id}:${d && d.revision !== undefined ? d.revision : ''}`);
    }
    return parts.join('|');
  };

  // 「清单内容变了，手机该刷新了」的唯一广播点。
  //
  // 判据只看清单自己的 revision，不能复用 pushFingerprint：指纹里还有本轮轮转推送的冷
  // 会话（消息水位 / 统计投影），每 tick 都在变，拿它当变更信号会变成每 500ms 一次的
  // 假变更。revision 是清单内容的哈希（lib/shared/list-revision.js），App 快照里存的
  // 也是同一个值，语义上就是「这份列表换了」。
  let lastSignalRevision = '';
  const sessionsRevisionOf = (body) => (body && typeof body.revision === 'string' ? body.revision : '');
  /**
   * 工作区清单的内容指纹也进信号总线。
   *
   * 不这么做，「`/workspaces` 的构建前短路」就没有可信的变更判据 —— 手机只能每 15 秒
   * 让宿主把整份工作区（含归档会话 id 列表，几十 KB）重建一遍。这里只报指纹（幂等），
   * 推送照旧按原来的指纹判重。
   */
  const observeWorkspaces = (body) => {
    if (body && typeof body.revision === 'string' && body.revision) listSignal.bumpWorkspaces(body.revision);
    return body;
  };
  const announceSessionsRevision = (revision) => {
    if (!revision || revision === lastSignalRevision) return false;
    // 只在真正广播时才前移基准：构建失败、守卫拦下、推送失败这些路径都不该消耗掉
    // 一次变更（否则手机要等到下一次内容变化，可能就是一分钟后）。
    lastSignalRevision = revision;
    // 手机上「我刚在桌面做的动作」也必须立刻可见：让下一发读用的清单投影失效。
    // 用 drop 而不是 invalidate：后者会抬 completion generation，而清单 revision 在
    // 生成期每 500ms 就变一次；清单内容变了只断在飞构建，不必另抬状态代次。
    dropSessionListCache(ctx, undefined, revision);
    listSignal.bump(revision);
    return true;
  };

  /**
   * 快照里「真正装上的消息」的最大 seq。
   *
   * 刻意不用快照自身的 `lastSeq`：那是**事件**水位（turn/end、usage 之类都会推高它），
   * 而 App 的会话缓存水位与 `afterSeq` 的语义都是**消息** seq（见
   * dsh-mobile-plugin/lib/mobile/session-snapshot.js 的 eventSeqOf 过滤，以及
   * app/src/services/conversation-cache.ts 的 cacheWatermark）。用事件水位当通知值，
   * 手机每收到一帧都会判「缓存落后」而白拉一次。
   */
  const messageWatermarkOf = (body) => {
    const items = body && Array.isArray(body.items) ? body.items : null;
    if (!items) return 0;
    let watermark = 0;
    for (const item of items) {
      const seq = Number(item && item.seq);
      if (Number.isFinite(seq) && seq > watermark) watermark = seq;
    }
    return watermark;
  };

  /**
   * 「这些会话的正文又长了」的唯一广播点。
   *
   * 广播的不是「镜像里有新正文」，而是「本机这份会话的正文到了这个水位」——手机拿水位和
   * 自己的缓存一比就知道该不该增量拉。所以它与「镜像有没有推成功」是两件事：隧道断开或
   * 纯局域网模式下推送会短路，广播绑在成功分支里就一帧水位都发不出去，非打开会话只能靠
   * 60s 兜底轮询。内容没变时补一次广播是幂等的，sessionSignal 保证水位不变或更低时不发。
   */
  const announceSessionActivity = (messages) => {
    if (!messages || typeof messages !== 'object') return;
    for (const [sessionId, body] of Object.entries(messages)) {
      const watermark = messageWatermarkOf(body);
      if (watermark > 0) sessionSignal.bump(sessionId, watermark);
    }
  };

  /**
   * 历史 blob 的本地账：**只记真的推成功的那一份**。
   *
   * 失败的那条不记指纹，下一轮还会重试；记了就等于把它永久判成「内容没变」。HK 换过
   * （吊销全部时会轮换）也整份清空，下一轮按新钥重封重推。
   */
  const pushedMessageBlobs = new Map(); // sessionId -> { fingerprint }
  const pushedFileBlobs = new Map();    // fileKey  -> { fingerprint, sessionId, skipped? }
  let blobHistoryKey = null;
  let blobCredsKey = null;
  // 同一条失败只记一次日志：每轮刷同一行会把真故障淹掉。成功之后清掉，下次真再坏还能报一次。
  const blobLogOnce = new Set();
  const errorText = (error) => (error instanceof Error ? error.message : String(error));
  const blobLog = (tag, message) => {
    if (blobLogOnce.has(tag)) return;
    blobLogOnce.add(tag);
    process.stderr.write(`[dsh-mobile-plugin] history blob ${tag}: ${message}\n`);
  };
  const blobLogClear = (tag) => { blobLogOnce.delete(tag); };

  /**
   * blob 引擎的几段能力是不是都在：`history-blob.cjs` 今天只导出信封与候选那几样，正文 / 文件
   * 的辅助函数（`digestListOf`、`messagesBlobFingerprint`、`buildMessagesBlobPut` 等）在那边还没
   * 实现，照写的样子调用会拿到 `undefined`、第一发就抛 TypeError 被外层单行诊断吞掉，每个 tick
   * 白跑一趟 —— 所以先问能力在不在：缺哪段跳过哪段，一轮只留一行诊断。
   *
   * **文件那条路现在就是没有生产者**（decisions 里 d2838e82）：`canFiles` 恒假是**设计如此**，不该
   * 每轮报「实现尚未就绪」—— 真机日志里那句话会让人去查一个不存在的提交。正文那条才是真的缺了
   * 就得说话的那一条。
   */
  const hasFns = (...fns) => fns.every((fn) => typeof fn === 'function');

  /** 文件 blob 的生产者是否存在。存在才需要在诊断里提「文件」那一段。 */
  const hasFileBlobProducer = () => typeof FILE_MAX_PLAIN_BYTES === 'number'
    && hasFns(collectFileBlobSources, statFileSource, fileBlobFingerprint, readFileSource, buildFileBlobPut);

  /**
   * 缺能力时统一给一句人能照做的话。
   *
   * 只打变量名（`digestListOf is not a function`）读的人既不知道哪条路坏了、也不知道是不是
   * 自己该去修 —— 但这条路的实情是「镜像侧那半边还没实现」，不是设备 / 网络 / 凭据的问题。
   * 所以这句要直接说清 skip 了哪两段、以及它意味着什么，一轮只记一次（`blobLog` 自带去重）。
   */
  const noteBlobGaps = (canMessages, canFiles) => {
    const skipped = [!canMessages ? '正文' : '', !canFiles ? '文件' : ''].filter(Boolean);
    if (skipped.length === 0) return;
    // 「文件」那一段是已知没有生产者（设计如此），单独说，别混进「实现尚未就绪」里——
    // 混在一起会让人以为整个 blob 推送都哑了，去查一个跟它无关的提交。
    blobLog(
      'impl-missing',
      canMessages
        ? `文件 blob 这一版没有生产者（见 decisions 里 d2838e82 那条），文件 scope 整段不推：离线时附件不可取，在线路径不受影响`
        : `镜像侧的历史 blob 实现尚未就绪（mirror/history-blob.cjs 未提供 digestListOf 等导出），${skipped.join(' / ')} blob 整段跳过：离线时这部分内容拿不到，在线路径不受影响`,
    );
  };

  /**
   * 会话真的被删掉之后，把中转上它的 blob 一起删掉。
   *
   * 判据用本进程那本「已删会话」账（`deletedSessionIdsOf`）：移动端唯一的删除语义是
   * 「清理所有已归档」，那条路在排进待删队列的同时就把 id 记进了这本账（见
   * archive-clean.js），宿主下次启动删日志时也会记。**不用「清单里没有」当判据**：
   * 归档中的会话本来就不在默认清单里，而它日志还在、取消归档后手机还要能离线读；
   * 宿主降级读偶尔漏几行也不该把离线正文删掉。工作区快照也不再下发归档集合
   * （见 workspaces.js 的说明），拿不到的东西不能当门。
   *
   * `scope=file` 的 key 按当初记账的归属会话一起删。
   */
  const deleteRemovedSessionBlobs = async (sidecar, isCurrent) => {
    if (typeof sidecar.deleteBlobs !== 'function') return;
    const deleted = deletedSessionIdsOf(ctx);
    if (!deleted || deleted.size === 0) return;
    const goneMessages = [...pushedMessageBlobs.keys()].filter((key) => deleted.has(key));
    if (goneMessages.length === 0) return;
    const goneSet = new Set(goneMessages);
    const goneFiles = [...pushedFileBlobs.entries()]
      .filter(([, rec]) => rec && goneSet.has(rec.sessionId))
      .map(([key]) => key);
    for (let i = 0; i < goneMessages.length; i += MAX_DELETE_KEYS_PER_FRAME) {
      if (!isCurrent()) return;
      const keys = goneMessages.slice(i, i + MAX_DELETE_KEYS_PER_FRAME);
      try {
        await sidecar.deleteBlobs({ scope: 'messages', keys });
        if (!isCurrent()) return;
        for (const key of keys) pushedMessageBlobs.delete(key);
        blobLogClear(`delete:messages:${keys[0]}`);
      } catch (error) {
        if (!isCurrent()) return;
        blobLog(`delete:messages:${keys[0]}`, errorText(error));
      }
    }
    for (let i = 0; i < goneFiles.length; i += MAX_DELETE_KEYS_PER_FRAME) {
      if (!isCurrent()) return;
      const keys = goneFiles.slice(i, i + MAX_DELETE_KEYS_PER_FRAME);
      try {
        await sidecar.deleteBlobs({ scope: 'file', keys });
        if (!isCurrent()) return;
        for (const key of keys) pushedFileBlobs.delete(key);
        blobLogClear(`delete:file:${keys[0]}`);
      } catch (error) {
        if (!isCurrent()) return;
        blobLog(`delete:file:${keys[0]}`, errorText(error));
      }
    }
  };

  /**
   * 把本次镜像里该进 blob 的内容封好，经同一条隧道发 `blobPut`；真的被删掉的会话发
   * `blobDelete`。
   *
   * 与镜像推送绑定但**互不拖累**：没有 HK、没有 `pushBlob` 通道、或某一条发送失败，都只留
   * 一行诊断，绝不影响已经成功的镜像推送。
   *
   * 每轮的顺序与限流：删除 → creds-only → 正文 → 文件，逐条串行；正文最多
   * `MAX_BLOB_MESSAGE_FRAMES_PER_ROUND` 条、文件最多 `MAX_BLOB_FILE_FRAMES_PER_ROUND` 条，
   * 超出的下一轮再推。
   */
  let blobRoundRunning = false;
  let blobStopped = false;
  let blobGeneration = 0;
  let nextBlobRound = null;
  const scheduleHistoryBlobs = (payload, creds) => {
    if (blobStopped) return;
    // 只保留最新一份待办，不让慢上行阻塞镜像tick、revision广播或堆积快照。
    nextBlobRound = { payload, creds, generation: blobGeneration };
    if (blobRoundRunning) return;
    blobRoundRunning = true;
    const run = async () => {
      try {
        while (!blobStopped && nextBlobRound) {
          const round = nextBlobRound;
          nextBlobRound = null;
          await pushHistoryBlobs(round.payload, round.creds, round.generation);
          await new Promise(resolve => setImmediate(resolve));
        }
      } finally { blobRoundRunning = false; }
    };
    void run();
  };
  const pushHistoryBlobs = async (payload, creds, generation) => {
    // blob 是加法：它自己炸了不许把一次已经成功的镜像推送翻成失败（调用方会把异常记成
    // 推送失败）。所以整趟兜一层，失败只留一行诊断。
    try {
      await pushHistoryBlobsUnlocked(payload, creds, generation);
    } catch (error) {
      blobLog('round', errorText(error));
    }
  };

  /**
   * 静置 blob 的续期：内容没变、离上次「让中转推到现在」超过续期节拍的那几条，补一发
   * creds-only，把中转那条记录的 updated_at 推到现在。
   *
   * `cipher` 空串在中转那边只换元数据（与设备集合变化时那一轮同一条路径），不重读正文、
   * 不重传密文；每条最多每 TTL/3 续一次，与 500ms 的镜像轮次无关。budget 只是让一轮别太久。
   */
  const renewIdleBlobs = async (sidecar, digestList, isCurrent) => {
    const now = Date.now();
    const interval = blobRenewIntervalMs();
    const due = (record) => record && now - (record.renewedAt || 0) >= interval;
    const targets = [];
    for (const [key, record] of pushedMessageBlobs) {
      if (due(record)) targets.push({ scope: 'messages', key, record });
    }
    for (const [key, record] of pushedFileBlobs) {
      // 超限跳过的文件从没推上去过，中转那边没有它，续期只会撞一条注定被拒的帧。
      if (!record || record.skipped || !due(record)) continue;
      targets.push({ scope: 'file', key, record });
    }
    let budget = MAX_BLOB_RENEWALS_PER_ROUND;
    for (const target of targets) {
      if (!isCurrent() || budget <= 0) return;
      try {
        const result = await sidecar.pushBlob({ scope: target.scope, key: target.key, creds: digestList, cipher: '' });
        if (!isCurrent()) return;
        if (result && result.ok === false) {
          // 回执说这条已经不在了（TTL 收了 / 中转重启过）：只记 renewedAt 是自欺，清掉已推
          // 指纹让正文那一段在下一轮重新看见它，否则这本账会把「中转根本没有」当成「已经推过」。
          if (result.miss === true) {
            if (target.scope === 'messages') pushedMessageBlobs.delete(target.key);
            else pushedFileBlobs.delete(target.key);
            blobLog(`miss:${target.scope}:${target.key}`, '中转上这条已经不在了，下一轮重推正文');
          } else {
            // 中转没确认（队列满之类）：blob 可能还在，别清账，下一轮再续。
            blobLog(`renew-failed:${target.scope}:${target.key}`, '中转未确认这次续期，下一轮重试');
          }
          budget -= 1;
          continue;
        }
        target.record.renewedAt = Date.now();
        budget -= 1;
        blobLogClear(`renew:${target.scope}:${target.key}`);
      } catch (error) {
        if (!isCurrent()) return;
        blobLog(`renew:${target.scope}:${target.key}`, errorText(error));
      }
    }
  };

  const pushHistoryBlobsUnlocked = async (payload, creds, generation) => {
    const isCurrent = () => !blobStopped && generation === blobGeneration;
    if (!isCurrent()) return;
    let hk = '';
    try { hk = getHistoryKey() || ''; } catch { hk = ''; }
    if (!hk) return;
    const sidecar = getSidecar();
    if (!sidecar || typeof sidecar.pushBlob !== 'function') return;
    // 凭据摘要是三条路（creds-only / 正文 / 文件）都要用的那一份，它不在这段就整轮没得做。
    const canDigests = hasFns(digestListOf);
    // 两条路各自判能力：缺一段只跳一段，另一段照推（见上面 hasFns 的说明）。
    const canMessages = canDigests && hasFns(sessionUpdatedAt, messagesBlobFingerprint, buildMessagesBlobPut);
    const canFiles = canDigests && typeof FILE_MAX_PLAIN_BYTES === 'number'
      && hasFns(collectFileBlobSources, statFileSource, fileBlobFingerprint, readFileSource, buildFileBlobPut);
    noteBlobGaps(canMessages, canFiles);
    // 凭据摘要都拿不到时，creds-only 与后面两段全都没法跑 —— 一个字节都不发，直接收工。
    if (!canDigests) return;
    const digestList = digestListOf(creds);

    // HK 换了：中转上的旧密文当场作废，本地「已推」账一起清掉，下一轮按新钥重封重推。
    // 不清的话这些会话会被指纹判成「内容没变」，新钥永远推不上去。
    if (blobHistoryKey !== null && hk !== blobHistoryKey) {
      pushedMessageBlobs.clear();
      pushedFileBlobs.clear();
      blobCredsKey = null;
      blobLogOnce.clear();
    }
    blobHistoryKey = hk;

    await deleteRemovedSessionBlobs(sidecar, isCurrent);
    if (!isCurrent()) return;

    // 一台设备凭据都没有（还没配对过 / 刚吊销完）：推上去也没人能拉，中转那边还要求 creds
    // 非空。删除已经在上面做过了，剩下的不发，省得每轮撞一条注定被拒的帧。
    if (digestList.length === 0) return;

    // 设备集合变了（新配对 / 吊销）：对本实例已有 blob 发一轮 creds-only（`cipher` 空串），
    // 让中转那份鉴权名单立刻跟上，不必等各会话下次重推正文。
    const credsKey = digestList.join(',');
    if (credsKey !== blobCredsKey) {
      const targets = [
        ...[...pushedMessageBlobs.entries()].map(([key, record]) => ({ scope: 'messages', key, record })),
        // 超限跳过的文件从没推上去过，中转那边没有它，别拿 creds 去撞一个不存在的 key。
        ...[...pushedFileBlobs.entries()].filter(([, rec]) => rec && !rec.skipped).map(([key, record]) => ({ scope: 'file', key, record })),
      ];
      let allOk = true;
      for (let i = 0; i < targets.length; i += MAX_CREDS_ONLY_BATCH) {
        const batch = targets.slice(i, i + MAX_CREDS_ONLY_BATCH);
        for (const target of batch) {
          if (!isCurrent()) return;
          try {
            const result = await sidecar.pushBlob({ scope: target.scope, key: target.key, creds: digestList, cipher: '' });
            if (!isCurrent()) return;
            if (result && result.ok === false) {
              // 这条在中转那边已经不在了：清掉已推指纹，正文那一段会在下一轮重推。
              if (result.miss === true) {
                if (target.scope === 'messages') pushedMessageBlobs.delete(target.key);
                else pushedFileBlobs.delete(target.key);
                blobLog(`miss:${target.scope}:${target.key}`, '中转上这条已经不在了，下一轮重推正文');
              } else {
                allOk = false; // 没确认就不前移基准，下一轮重来（否则被撤设备一直留在中转名单里）。
                blobLog(`creds:${target.scope}:${target.key}`, '中转未确认这次凭据更新');
              }
              continue;
            }
            // 中转收到空 cipher 也会把这一条的计时推到现在（同一份「最近访问」TTL）。
            if (target.record) target.record.renewedAt = Date.now();
          } catch (error) {
            if (!isCurrent()) return;
            allOk = false; blobLog(`creds:${target.scope}:${target.key}`, errorText(error));
          }
        }
        if (!allOk) break; // 下一轮再来，别在这一轮把 stderr 刷满
      }
      // 只有整批都成功了才前移基准：失败那次下一轮必须重来（否则被撤设备一直留在中转名单里）。
      if (allOk) blobCredsKey = credsKey;
    }

    // 正文与文件各自一份配额。不共用一条计数器：共用的话，一个每轮都在变的会话就能把
    // 整条配额吃光，文件永远轮不到（饥饿）。
    let messageBudget = MAX_BLOB_MESSAGE_FRAMES_PER_ROUND;
    let fileBudget = MAX_BLOB_FILE_FRAMES_PER_ROUND;
    const messages = payload && payload.messages && typeof payload.messages === 'object' ? payload.messages : {};
    for (const [sessionId, body] of Object.entries(messages)) {
      if (!isCurrent()) return;
      if (messageBudget <= 0) break;
      if (!canMessages) break;
      if (!isBlobEligible(body)) continue;
      const updatedAt = sessionUpdatedAt(payload, sessionId);
      const fingerprint = messagesBlobFingerprint(sessionId, body, updatedAt);
      const previous = pushedMessageBlobs.get(sessionId);
      if (previous && previous.fingerprint === fingerprint) continue;
      let frame;
      try { frame = buildMessagesBlobPut(hk, sessionId, body, updatedAt, digestList); }
      catch (error) { blobLog(`build:messages:${sessionId}`, errorText(error)); continue; }
      try {
        await sidecar.pushBlob(frame);
        if (!isCurrent()) return;
        pushedMessageBlobs.set(sessionId, { fingerprint, renewedAt: Date.now() });
        blobLogClear(`put:messages:${sessionId}`);
        messageBudget -= 1;
      } catch (error) {
        if (!isCurrent()) return;
        blobLog(`put:messages:${sessionId}`, errorText(error));
      }
    }

    // 文件 blob：消息里引用到的附件 / 交付文件，读原始字节，≤2MB 才推。超过的不推、
    // 只记一行（离线时该文件照旧不可用，App 侧另有可见区分）。
    //
    // 这一段今天在 `history-blob.cjs` 里没有生产者（见 decisions 里 d2838e82 那条：文件 scope
    // 「今天没有」），所以 `canFiles` 为假时整段不跑 —— 不跑不等于没写，真接上了这里自己就通。
    for (const source of (canFiles ? collectFileBlobSources(payload) : [])) {
      if (!isCurrent()) return;
      if (fileBudget <= 0) break;
      const stat = statFileSource(source);
      if (!stat) continue;
      const fingerprint = fileBlobFingerprint(source.key, stat);
      const previous = pushedFileBlobs.get(source.key);
      if (previous && previous.fingerprint === fingerprint) continue;
      if (stat.size > FILE_MAX_PLAIN_BYTES) {
        // 记下这一版：免得每轮重新 stat 一遍、也免得日志刷屏。文件变了指纹就变，会自动重试。
        pushedFileBlobs.set(source.key, { fingerprint, sessionId: source.sessionId, skipped: true });
        blobLog(`file-too-large:${source.key}`, `${stat.size} bytes`);
        continue;
      }
      const bytes = readFileSource(source);
      if (!bytes) { blobLog(`file-unreadable:${source.key}`, 'bytes unavailable'); continue; }
      let frame;
      try { frame = buildFileBlobPut(hk, source, bytes, digestList); }
      catch (error) { blobLog(`build:file:${source.key}`, errorText(error)); continue; }
      try {
        await sidecar.pushBlob(frame);
        if (!isCurrent()) return;
        pushedFileBlobs.set(source.key, { fingerprint, sessionId: source.sessionId, renewedAt: Date.now() });
        blobLogClear(`put:file:${source.key}`);
        blobLogClear(`file-too-large:${source.key}`);
        fileBudget -= 1;
      } catch (error) {
        if (!isCurrent()) return;
        blobLog(`put:file:${source.key}`, errorText(error));
      }
    }

    await renewIdleBlobs(sidecar, digestList, isCurrent);
  };

  // 镜像推送的唯一出口：所有 pushSync 都必须经此，保证状态与真实推送一致。
  const pushMirrorPayload = async (payload) => {
    // 正文可能等过构建槽；发送时只携带此刻最新的一对清单，不能把旧清单随正文写回镜像。
    const currentSessions = currentSessionsBody();
    if (payload.sessions && (!currentSessions || payload.sessions.sessionSource !== currentSessions.sessionSource
      || latestLists?.source !== sessionListSource(ctx))) return false;
    if (latestLists) {
      payload = { ...payload, ...latestLists.payload, ...(currentSessions ? { sessions: currentSessions } : {}) };
    }
    const lists = {
      sessions: payload.sessions,
      workspaces: payload.workspaces,
    };
    // 每一次推上去的清单都顺手记一下规模（含短路那两条路径：手机侧栏看的就是这份清单）。
    noteMirrorList(payload && payload.sessions);
    if (!tunnelConnected()) {
      recordMirrorPush(false, TUNNEL_OFFLINE_ERROR);
      // 没推成镜像，但「正文长到哪儿了」这件事仍然要说给手机听（见 announceSessionActivity）。
      announceSessionActivity(payload.messages);
      return false
    }
    const listRevision = sessionsRevisionOf(payload.sessions);
    const workspacesRevision = payload.workspaces && typeof payload.workspaces.revision === 'string'
      ? payload.workspaces.revision
      : '';
    // 摘要只在这一处塞进载荷：这里是唯一出口，三条推送路径（事件、整批、后台 tick）自然
    // 都带上，谁也不必记得自己补。放在隧道判定之后 —— 断线时这份清单没有任何去处，
    // 白读一趟凭据库。
    payload.creds = credentialDigests();
    const credsKey = credsKeyOf(payload.creds);
    const fingerprint = pushFingerprint(payload);
    if (fingerprint === lastPushedFingerprint && credsKey === lastPushedCreds) {
      // 跳过不等于故障：内容与上一份逐字段相同。但 pushedAt 必须继续走，它是运维与
      // App 诊断「镜像是否还在更新」的唯一抓手，停在这里会让它看起来像镜像死了。
      recordMirrorPush(true, '内容未变，跳过重复推送');
      lastPushedListRevision = listRevision;
      lastPushedWorkspacesRevision = workspacesRevision;
      lastPushedCreds = credsKey;
      announceSessionsRevision(sessionsRevisionOf(payload.sessions));
      observeWorkspaces(payload.workspaces);
      announceSessionActivity(payload.messages);
      // 镜像判重跳过时**仍然过一遍 blob**：blob 自己有指纹判重（推成功才记账），所以这里
      // 通常一条都不发；但上一轮 blob 推送失败、或设备集合刚变过，就得靠这一趟补上 ——
      // 否则镜像内容不变的那些轮次里，失败的 blob 永远等不到重试。
      scheduleHistoryBlobs(payload, payload.creds);
      return false;
    }
    const sendEpoch = ++mirrorSendEpoch;
    try {
      await getSidecar().pushSync(sealMirrorPayload(payload, envelopeForPush()))
    } catch (error) {
      recordMirrorPush(false, error instanceof Error ? error.message : String(error))
      throw error
    }
    // 并行 HTTP 的确认顺序不代表发送顺序；旧确认不能倒推清单、指纹或变更信号。
    if (sendEpoch < mirrorSettledEpoch || (lists.sessions && (
      sessionsRevisionOf(lists.sessions) !== sessionsRevisionOf(currentSessionsBody())
      || (lists.workspaces && lists.workspaces.revision !== latestLists?.payload.workspaces.revision)
    ))) {
      // 正文已推成功，水位仍须到达；只保留当前清单中的会话，免得迟到确认复活已归档水位。
      const currentList = currentSessionsBody();
      const currentIds = new Set(((currentList && currentList.items) || []).map(item => String(item.sessionId)));
      announceSessionActivity(Object.fromEntries(Object.entries(payload.messages || {}).filter(([id]) => currentIds.has(id))));
      return false;
    }
    mirrorSettledEpoch = sendEpoch;
    lastPushedFingerprint = fingerprint;
    lastPushedCreds = credsKey;
    recordMirrorPush(true, null)
    // 镜像已落地之后再推历史 blob：同一份载荷、同一批凭据摘要。失败不影响上面这次成功。
    scheduleHistoryBlobs(payload, payload.creds);
    // 基准只在真的推进去（或被判重跳过）之后才前移：推送失败必须能在下一轮重试，
    // 否则「清单变了」会被一次失败吃掉，中转镜像永远停在旧版（见 processBgQueue 的门）。
    lastPushedListRevision = listRevision;
    lastPushedWorkspacesRevision = workspacesRevision;
    // 推送成功之后才广播：sidecar 把 payload 写进隧道就回 202，中转稍后才装进
    // inst.mirror，而信号帧走的是同一条隧道 —— 先推后广播，手机上紧跟信号的那次读取
    // 才不会读到还没来得及更新的旧镜像。
    announceSessionsRevision(sessionsRevisionOf(payload.sessions));
    // 上面刻意保留内联形式（而不是传局部 listRevision）：`app/scripts/test-session-activity.js`
    // 的跨仓契约按字面钉住「广播的 revision 必须由 payload.sessions 现算」，改写会让它红。
    // 与清单信号同一个「先推后广播」的顺序要求：手机收到这条帧后会立刻带 afterSeq 去
    // /session/messages 增量拉，中转那边必须已经有这份正文（走同一条隧道，只有先推后
    // 广播才能保证）。
    announceSessionActivity(payload.messages);
  }

  // 基准落盘：插件随桌面 harness 频繁重启，基准只在内存里的话，重启后的第一份快照
  // 正好撞上桌面刚起来的忙乱期（最可能出空的那一段）就会畅通无阻。
  const workspaceGuard = createWorkspaceGuard({
    persistPath: path.join(dshHome(), 'mobile-empty-workspaces.json'),
  })
  const guardWorkspaces = (workspacesBody) => workspaceGuard.check(workspacesBody)
  // 会话列表同样要守：它才是侧边栏的主体内容，宿主降级读一旦回空，App 立刻只剩
  // 设备行（真机现象）。此前只有工作区一侧有防线。
  const sessionListGuard = createSessionListGuard({
    persistPath: path.join(dshHome(), 'mobile-empty-sessions.json'),
  })
  const guardSessions = (sessionsResponse) => {
    if (!sessionsResponse || sessionsResponse.status !== 200) return 'sessions 响应不可用，本次未推送'
    return sessionListGuard.check(sessionsResponse.body)
  }

  const isHighPriority = (s) => s && (s.running || (s.updatedAt && Date.now() - s.updatedAt < HIGH_PRIORITY_WINDOW_MS));

  /**
   * 镜像清单本身的规模（自检台账用）：会话总数、其中活跃的、其中子会话。
   *
   * 这是插件侧能诚实报出的那部分规模：宿主内存里挂着多少会话、正文占多少，插件看不到。
   * 只在真拿到清单时更新，拿不到时保留上一次读数，与「清单突然变成 0」区分开。
   */
  let mirrorListSessions = 0;
  let mirrorListActiveSessions = 0;
  let mirrorListSubagents = 0;
  let mirrorListAt = 0;
  const noteMirrorList = (sessionsBody) => {
    const items = sessionsBody && Array.isArray(sessionsBody.items) ? sessionsBody.items : null;
    if (!items) return;
    mirrorListSessions = items.length;
    mirrorListActiveSessions = items.filter(isHighPriority).length;
    mirrorListSubagents = items.filter((s) => s && s.origin === 'subagent').length;
    mirrorListAt = Date.now();
    // 标题缓存：推送帧的标题从这里现查（列表本来就带 title，白拿）。
    titleCache.clear();
    for (const item of items) {
      if (item && typeof item.sessionId === 'string' && typeof item.title === 'string' && item.title.trim()) {
        titleCache.set(item.sessionId, item.title.trim());
      }
    }
  };

  // Every session snapshot fans out to three Host RPCs. Bound the number of sessions
  // being built globally; event work gets priority, but batch/cold work gets one slot
  // after at most three consecutive event jobs to prevent starvation.
  const sessionBuildQueues = { event: [], batch: [], cold: [] };
  let activeSessionBuilds = 0;
  let consecutiveEventBuilds = 0;
  let lastBackgroundBuildPriority = 'cold';
  const takeNextSessionBuild = () => {
    const { event, batch, cold } = sessionBuildQueues;
    if (event.length && (consecutiveEventBuilds < MAX_CONSECUTIVE_EVENT_BUILDS || (!batch.length && !cold.length))) {
      consecutiveEventBuilds += 1;
      return event.shift();
    }
    if (batch.length || cold.length) {
      consecutiveEventBuilds = 0;
      const priority = batch.length && (!cold.length || lastBackgroundBuildPriority === 'cold') ? 'batch' : 'cold';
      lastBackgroundBuildPriority = priority;
      return sessionBuildQueues[priority].shift();
    }
    if (event.length) {
      consecutiveEventBuilds = 1;
      return event.shift();
    }
    return null;
  };
  const drainSessionBuildQueue = () => {
    while (activeSessionBuilds < MAX_CONCURRENT_SESSION_BUILDS) {
      const job = takeNextSessionBuild();
      if (!job) return;
      activeSessionBuilds += 1;
      Promise.resolve().then(job.run).then(job.resolve, job.reject).finally(() => {
        activeSessionBuilds -= 1;
        drainSessionBuildQueue();
      });
    }
  };
  const withSessionBuildSlot = (priority, run) => new Promise((resolve, reject) => {
    const queue = Object.hasOwn(sessionBuildQueues, priority) ? sessionBuildQueues[priority] : sessionBuildQueues.event;
    queue.push({ run, resolve, reject });
    drainSessionBuildQueue();
  });

  /**
   * 构建一个会话的镜像数据（正文快照 + 统计投影 + 模型列表）。
   *
   * `summary` 必须是清单里的那一行（或它的 Promise）：`session-mirror.js` 的后台缓存指纹
   * 就是 `updatedAt:running|idle:limit`，硬塞 `Date.now()` 会让 2 分钟 TTL 永不命中。
   * `running` 如实取清单值，高优先判定用的就是它。传 Promise 是为了与清单构建并行。
   *
   * `reuseCache` 默认 true，但事件驱动路径必须传 false：缓存只认「updatedAt 抬了」这一种
   * 变化，新消息落盘而摘要未变时会把上一份正文当成这一份发出去（`noCache` 既不读也不写缓存）。
   *
   * `ignoreAge` 给冷轮转用：它一圈要十几分钟，超过镜像缓存的 2 分钟 TTL，按期限判鲜等于
   * 每圈把整个会话库重新整份解压一遍（宿主每次 history 都是整份日志解压 + 逐行 parse）。
   * 冷会话的改动一定会抬摘要的 updatedAt，指纹本身就是可信判据。
   */
  const buildSessionDataUnlocked = async (sessionId, summaryOrPromise, { reuseCache = true, ignoreAge = false } = {}) => {
    const summary = summaryOrPromise && typeof summaryOrPromise.then === 'function'
      ? await summaryOrPromise
      : summaryOrPromise;
    // 清单里没有这一行（比如事件先到、清单还没刷出来）时退回 Date.now()：这个值只参与
    // 缓存指纹，不影响正文内容本身。
    const updatedAt = (summary && summary.updatedAt) || Date.now();
    /**
     * 子会话的正文刻意不建：普通历史接口读子会话会被宿主按 durable parent address 拒掉
     * （`agent-busy: subagent Sessions require their durable parent address`），而手机打开
     * 子代理读的是专用通道（见 lib/mobile/subagents.js），这份正文本来就用不到。
     *
     * 提前认出清单行上的 `origin === 'subagent'` 就不发那次请求，且 skipReason 留空：它不是
     * 失败，不该进 `skippedBodies`。清单行、stats、models 照旧构建，载荷形状与「正文缺席」
     * 那条路径一致。
     */
    if (summary && summary.origin === 'subagent') {
      const [stats, models] = await Promise.all([
        sessions.buildStatsSnapshot(ctx, sessionId),
        sessions.buildModelsSnapshot(ctx, sessionId),
      ]);
      return {
        messages: null,
        skipReason: null,
        stats: stats?.ok ? stats : null,
        models: models?.ok ? models : null,
      };
    }
    const messages = await sessions.buildMirrorWarmSnapshots(
      ctx,
      [{
        sessionId, updatedAt,
        running: Boolean(summary && summary.running),
        blank: Boolean(summary && summary.blank),
      }],
      sessionId,
      // 事件驱动路径必须**绕开缓存**（noCache），而不是塞一个假 updatedAt 去撞指纹：
      // 指纹是 `updatedAt:running:limit`，同一个毫秒里的两次推送指纹完全相同，照样会
      // 命中上一份正文（test/device-session-activity.test.cjs 真红过这一次）。
      { maxSessions: 1, limit: 200, noCache: !reuseCache, ignoreAge },
    );
    const msg = messages?.[sessionId];
    // 正文直接来自缓存（`_builtCount === 0`）= 这个会话的内容一个字没变。统计投影与模型目录
    // 这时也问不出新东西，而宿主每次 projections 对冷会话同样要整份日志解压一次 —— 冷轮转
    // 这一帧只补推正文，统计/模型等它真的变了再说。
    const fromCache = ignoreAge && messages?._builtCount === 0 && msg?.ok;
    const [stats, models] = fromCache
      ? [null, null]
      : await Promise.all([
        sessions.buildStatsSnapshot(ctx, sessionId),
        sessions.buildModelsSnapshot(ctx, sessionId),
      ]);
    // 读不到这个会话的消息快照**不是致命错误**：正文是镜像里的一个槽位，缺了它最坏是
    // 「这个会话的正文不新鲜」，而整轮抛错会把整份清单/工作区一起挡在门外、连同
    // `device/list-changed` 广播一起丢掉，手机侧表现为「列表停在几分钟前」。
    // 0.1.51 把它改成抛错之后，只要清单里有任何一个会话读不到（真机上长期有：活跃/
    // 子会话在生成期读不到历史），后台 tick 就被失败重试占满、镜像彻底不更新。
    // 失败原因随 `messages._errors` 带出来，状态接口与诊断不再只有一句「snapshot missing」。
    return {
      messages: msg?.ok ? msg : null,
      // 记一笔不推上去的原因，只为诊断与水位广播（见 pushSessionNow 的 skipped 处理）。
      skipReason: msg?.ok
        ? null
        : `session message snapshot unavailable for ${sessionId}: ${messages?._errors?.[sessionId] || 'unknown'}`,
      stats: stats?.ok ? stats : null,
      models: models?.ok ? models : null,
    };
  };
  const buildSessionData = (sessionId, summaryOrPromise, { priority = 'event', ...options } = {}) =>
    withSessionBuildSlot(priority, () => buildSessionDataUnlocked(sessionId, summaryOrPromise, options));

  // ── 失败会话的定向重试 ────────────────────────────────────────────────
  //
  // 为什么需要：pushSessionNow 的失败路径过去只记 stderr，而冷轮转又明确跳过所有高优先
  // 会话（下面的 `isHighPriority(s)` 分支），于是「正在生成的会话推送失败」没有任何补推
  // 途径 —— 它要等到自己变冷（超过 5 分钟没动）再排队等轮转，而轮转每个 5s 窗口只有一个
  // 名额，队列长了就是分钟级。叠加 sidecar-facade 的 5s 超时且零重试，一次抖动就能让
  // 某个会话的镜像停在旧版。
  //
  // 用「到期时间 + 现有 500ms tick」而不是 setTimeout：少一个要 unref 的定时器，退避精度
  // 到 tick 粒度完全够用，也天然随 effect 清理一起停。失败次数放在 Map 里（而不是闭包
  // 变量）是为了让测试与诊断能直接观察到「重试了几次」。
  const sessionPushFailures = new Map();
  const RETRY_BASE_DELAY_MS = 2000;
  const RETRY_MAX_DELAY_MS = 30000;
  const noteSessionPushFailure = (sessionId, error) => {
    const previous = sessionPushFailures.get(sessionId);
    const attempts = (previous ? previous.attempts : 0) + 1;
    const delay = Math.min(RETRY_BASE_DELAY_MS * 2 ** (attempts - 1), RETRY_MAX_DELAY_MS);
    sessionPushFailures.set(sessionId, {
      attempts,
      dueAt: Date.now() + delay,
      lastError: error instanceof Error ? error.message : String(error),
    });
  };
  const clearSessionPushFailure = (sessionId) => { sessionPushFailures.delete(sessionId); };
  /** 到期该重试的会话 id（按到期时间升序）。 */
  const dueRetries = (now) => [...sessionPushFailures.entries()]
    .filter(([, entry]) => entry.dueAt <= now)
    .sort((a, b) => a[1].dueAt - b[1].dueAt)
    .map(([sessionId]) => sessionId);

  const retainSessionSignals = (sessionsBody) => {
    if (typeof sessionSignal.retain !== 'function') return;
    const items = sessionsBody?.body?.items;
    if (!Array.isArray(items)) return;
    sessionSignal.retain(items.map((item) => String(item?.sessionId || '')).filter(Boolean));
  };

  const pushSessionNow = async (sessionId, priority = 'event') => {
    if (!tunnelConnected()) return;
    try {
      // 清单已由摘要帧维护在全局投影里，事件推送不再每帧整份重建列表与工作区。
      // 投影还没建起来（冷启动、写后失效、摘要帧迟迟不来）才回源一次；旧宿主不推
      // 摘要帧时由后台 tick 的 5 秒兜底重建，事件本身不必每一帧都扫目录。
      let sessionsBody = currentSessionsResponse();
      let workspacesBody = latestLists?.source === sessionListSource(ctx) ? cachedWorkspacesBody : null;
      let rebuilt = false;
      if (!sessionsBody || !workspacesBody) {
        const [nextSessions, nextWorkspaces] = await Promise.all([
          sessionsBody || buildSessionsList(),
          workspacesBody || withinHostListDeadline(workspaces.buildWorkspacesBody(ctx), '宿主工作区清单'),
        ]);
        sessionsBody = nextSessions;
        workspacesBody = nextWorkspaces;
        rebuilt = true;
      }
      const wsBlocked = guardWorkspaces(workspacesBody) || guardSessions(sessionsBody)
      if (!(sessionsBody?.status === 200) || wsBlocked) {
        const reason = wsBlocked || 'sessions 快照不可用，本次未推送';
        recordMirrorPush(false, reason);
        noteSessionPushFailure(sessionId, new Error(reason));
        return;
      }
      if (rebuilt) rememberLists(sessionsBody, workspacesBody, ++listBuildEpoch);
      await pushListSnapshot();
      const summary = sessionItemsOf(sessionsBody).find((s) => String(s.sessionId) === String(sessionId));
      const data = await buildSessionData(sessionId, summary, { reuseCache: false, priority });
      // 慢正文期间清单可能失效或工作区变了：真正发送前按当前投影与当前工作区缓存重新取。
      // 取不到（投影已失效）或这条会话已经不在当前清单里，就放弃本轮，后续 tick / 事件重试；
      // 绝不能把构建前取到的旧 sessions / workspaces 写回镜像，让已删会话短暂复活。
      const latestSessions = currentSessionsResponse();
      const latestWorkspaces = cachedWorkspacesBody;
      if (!latestSessions || !latestWorkspaces || latestSessions.body.sessionSource !== sessionsBody.body.sessionSource) return;
      if (!sessionItemsOf(latestSessions).some((s) => String(s.sessionId) === String(sessionId))) return;
      await pushMirrorPayload({
        kind: 'sync', at: Date.now(),
        activeSessionId: sessionId,
        sessions: latestSessions.body,
        workspaces: latestWorkspaces,
        messages: data.messages ? { [sessionId]: data.messages } : {},
        stats: data.stats ? { [sessionId]: data.stats } : {},
        models: data.models ? { [sessionId]: data.models } : {},
      });
      // 没抛错就算这一次过关：内容已推上去、或判重跳过、或隧道没连（局域网模式本来就不推）。
      // 正文读不到（data.skipReason 非空）也走这里：**清单照推**，不带那个会话的正文。
      // 这不算失败，所以不进退避账本——进了的话，一个永久读不到的会话会每 30s 占掉
      // 一次 tick 的额度，把冷轮转和清单推送一起饿死（0.1.51 的真机故障）。
      clearSessionPushFailure(sessionId);
      if (data.skipReason) {
        recordMirrorPushSkipped(data.skipReason);
        process.stderr.write(`[dsh-mobile-plugin] mirror body skipped: ${data.skipReason}\n`);
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      recordMirrorPush(false, message);
      noteSessionPushFailure(sessionId, e);
      process.stderr.write(`[dsh-mobile-plugin] mirror push failed for session ${sessionId}: ${message}\n`);
    }
  };

  // 按会话单飞。同一会话同一时刻只允许一次立即推送在途；在途期间再来事件只置一次待推
  // 标记，等这次推送结束后补推一次。没有它，一轮生成里的几百条事件会叠成几百次
  // 「五份全量快照构建 + 一次 sidecar 推送」，把宿主和 sidecar 一起拖垮。
  const sessionPushInFlight = new Map();
  const sessionPushQueued = new Set();
  const pushSessionImmediately = (sessionId) => {
    if (!tunnelConnected()) return;
    const running = sessionPushInFlight.get(sessionId);
    if (running) { sessionPushQueued.add(sessionId); return running; }
    const task = pushSessionNow(sessionId).finally(() => {
      sessionPushInFlight.delete(sessionId);
      if (sessionPushQueued.delete(sessionId)) void pushSessionImmediately(sessionId);
    });
    sessionPushInFlight.set(sessionId, task);
    return task;
  };

  /**
   * 全量补推的单飞门与最小间隔。
   *
   * 调用它的有两处：隧道连上的边沿（impl.js 的 `onTunnelUp`）与主机级事件帧。前者在隧道
   * 抖动时会连着触发 —— 真实现场（issue #12）里 `tunnel closed: 1006` 每 1~5 秒一条，
   * 于是每连上就整批重建「正在跑 / 5 分钟内动过」的全部会话，而这条批处理显式不复用缓存。
   * 宿主越忙隧道越容易断，断了再连又是一轮，这就是那个能把几核占满的正反馈。
   *
   * 合流办法与 pushSessionImmediately 同形：在途期间只置一个待补标记，结束后补一次；
   * 外加一个最小间隔，窗口内连补推标记也不置。丢不掉东西 —— 离线期间真正错过的是会话
   * 正文与清单，前者走事件驱动那条立即推送、后者走 500ms 的后台 tick，各自都会补上。
   */
  let fullPushInFlight = null;
  let fullPushQueued = false;
  let fullPushAt = 0;
  const pushMirror = (sessionIds) => {
    // 带会话清单的调用是「事件驱动的一次定点补推」，不是全量：不参与合流，照旧立刻跑。
    if (sessionIds) return runPushMirror(sessionIds);
    const now = Date.now();
    if (now - fullPushAt < MIRROR_FULL_PUSH_MIN_INTERVAL_MS) return Promise.resolve();
    if (fullPushInFlight) { fullPushQueued = true; return fullPushInFlight; }
    const task = runPushMirror(undefined).finally(() => {
      fullPushInFlight = null;
      if (fullPushQueued) { fullPushQueued = false; void pushMirror(); }
    });
    fullPushAt = now;
    fullPushInFlight = task;
    return task;
  };

  const runPushMirror = async (sessionIds) => {
    if (!tunnelConnected() && !listSignal.watching()) return;
    // 失败时要知道是哪几个会话没推上去（catch 里逐个记一笔，交给 tick 定向补推）。
    let attempted = [];
    try {
      const epoch = ++listBuildEpoch;
      const [sessionsBody, workspacesBody] = await Promise.all([
        buildSessionsList(),
        withinHostListDeadline(workspaces.buildWorkspacesBody(ctx), '宿主工作区清单'),
      ]);
      const wsBlocked = guardWorkspaces(workspacesBody) || guardSessions(sessionsBody)
      if (!(sessionsBody?.status === 200) || wsBlocked) {
        recordMirrorPush(false, wsBlocked || 'sessions 快照不可用，本次未推送')
        return
      }
      rememberLists(sessionsBody, workspacesBody, epoch);
      const list = sessionsBody.body.items || [];
      const highPrio = sessionIds
        ? list.filter(s => sessionIds.includes(String(s.sessionId)))
        : list.filter(isHighPriority);
      attempted = highPrio;
      await pushListSnapshot();
      if (!tunnelConnected()) return;
      const allMessages = {}; const allStats = {}; const allModels = {};
      await Promise.all(highPrio.map(async (s) => {
        const id = String(s.sessionId);
        // 整批高优先会话：host/* 帧或隧道刚连上（补推全量），内容同样可能刚变 —— 不复用缓存。
        const d = await buildSessionData(id, s, { reuseCache: false, priority: 'batch' });
        if (d.messages) allMessages[id] = d.messages;
        if (d.stats) allStats[id] = d.stats;
        if (d.models) allModels[id] = d.models;
        // 正文缺席在批量路径同样要留诊断：否则「整批里某个会话读不到」只表现为镜像里少一份
        // 正文，状态接口一句都看不到（这正是真机上查不出原因的那一类静默）。
        if (d.skipReason) recordMirrorPushSkipped(d.skipReason);
      }));
      const activeId = list.find(s => s.running)?.sessionId || null;
      await pushMirrorPayload({
        kind: 'sync', at: Date.now(),
        activeSessionId: activeId,
        sessions: sessionsBody.body,
        workspaces: workspacesBody,
        messages: allMessages, stats: allStats, models: allModels,
      });
      for (const s of highPrio) clearSessionPushFailure(String(s.sessionId));
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      recordMirrorPush(false, message);
      // 整批失败归因不到单个会话，但这一批确实都没推上去：逐个记一笔，让 500ms tick 的
      // 定向重试把它们（包括高优先会话）一个个补推，而不是等它们变冷再排队。
      for (const s of attempted) noteSessionPushFailure(String(s.sessionId), e);
      process.stderr.write(`[dsh-mobile-plugin] mirror push failed: ${message}\n`);
    }
  };

  // 主动镜像：事件驱动。会话事件一律立即推（见下方 mux 循环）；后台循环每个 tick 再补推一个
  // 冷会话（从 bgQueuePos 起轮转），保证没人动的会话镜像也不会长期不更新。
  let bgQueuePos = 0;
  let bgQueueBusy = false;
  // 上一次真的跑过冷会话轮转的时刻（见 BG_COLD_ROTATE_MIN_INTERVAL_MS）。
  let lastColdRotateAt = 0;
  // 上一轮后台扫描真正跑起来的时刻（见 IDLE_TICK_INTERVAL_MS 的降频）。
  let lastBgScanAt = 0;
  // 工作区体与构建时刻（见 BG_LIST_REBUILD_FALLBACK_MS）。会话清单本身只认全局投影
  // （session-cache.js），这里不再另存一份。
  let cachedWorkspacesBody = null;
  let cachedWorkspacesAt = 0;
  // 「宿主那边可能变了」：由事件流置起，成功重建清单后清掉。它把「每 500ms 盲目重扫」
  // 换成「事件说变了才重扫」，而兜底窗保证即使漏了事件也不会长期停在旧数据上。
  let listDirty = false;
  /**
   * 工作区清单脏标记，与 `listDirty` 分开记。
   *
   * 合并成一个会丢事：工作区变化不改变会话清单，而 `pushMirror` 那条事件驱动路径有
   * 30 秒全量间隔，命中时直接返回、连重建都不做 —— 桌面端刚加的工作区于是既没有新
   * 指纹可推，手机那边的条件刷新还会被宿主按旧指纹回一句「没变」。
   */
  let workspaceDirty = false;
  let listBuildInFlight = null;
  const buildSessionsList = async () => {
    while (listBuildInFlight) {
      const pending = listBuildInFlight;
      const body = await pending;
      if (listBuildInFlight && listBuildInFlight !== pending) continue;
      if (!listDirty) return body;
    }
    listDirty = false;
    const task = withinHostListDeadline(
      sessions.buildSessionsResponse(ctx, 'legacy', undefined, false, false, null, {
        awaitPreviews: false,
        mirror: true,
        includeSubagents: !mirrorCanSkipChildRows(),
        onPreviewsReady: () => { listDirty = true; },
      }),
      '宿主会话清单',
    );
    listBuildInFlight = task;
    try { return await task; }
    finally { if (listBuildInFlight === task) listBuildInFlight = null; }
  };

  const sessionItemsOf = (body) => (body && body.body && Array.isArray(body.body.items) ? body.body.items : []);
  /**
   * 当前全局清单投影派生出的镜像响应（设备无关形状：不带按设备的 completed / lastTurnError，
   * 给所有设备读的离线镜像用）。不另存清单副本：推之前现从投影派生，保证镜像与手机列表同源。
   */
  const currentSessionsResponse = () => {
    const projection = sessionListProjectionOf(ctx);
    if (!projection.valid || projection.rebuildNeeded || !Array.isArray(projection.rows)
      || projection.aux?.agentAtStart !== sessionListSource(ctx)) return null;
    return { status: 200, body: buildMirrorListBody(ctx, projection.rows, null, projection.contentChangedAt, !mirrorCanSkipChildRows()) };
  };
  const currentSessionsBody = () => {
    const response = currentSessionsResponse();
    return response ? response.body : null;
  };

  /**
   * 清单落地时同步「每行状态」，变化才广播（见 shared/session-status-signal.js）。
   *
   * 只在这一次真的带回 items 时同步：unchanged / 被按住的旧副本那一侧带的是上一份快照或
   * 什么都不带，拿它去 sync 会把状态当成「全变了」重推一遍。空清单（用户真的清空了）带
   * 一个空数组，那是要同步的。
   */
  const syncSessionStatuses = (sessionsBody) => {
    const items = sessionsBody && sessionsBody.body && Array.isArray(sessionsBody.body.items)
      ? sessionsBody.body.items
      : null;
    if (items) statusSignal.sync(items);
  };

  /** 记下一份新构建出来的清单（只记成功的；「没取到」绝不能被后续轮次当成权威数据）。 */
  const rememberLists = (sessionsBody, workspacesBody, epoch, rebuilt = { sessions: true, workspaces: true }) => {
    if (latestLists && epoch < latestLists.epoch) return;
    const projection = sessionListProjectionOf(ctx);
    const source = sessionListSource(ctx);
    if (!projection.valid || projection.rebuildNeeded || projection.aux?.agentAtStart !== source
      || sessionsBody.body.sessionSource !== projection.aux.sessionSource) return;
    latestLists = { epoch, source, payload: {
      workspaces: workspacesBody,
      activeSessionId: sessionItemsOf(sessionsBody).find(s => s.running)?.sessionId || null,
    } };
    cachedWorkspacesBody = workspacesBody;
    if (rebuilt.workspaces) { cachedWorkspacesAt = Date.now(); workspaceDirty = false; }
    retainSessionSignals(sessionsBody);
    syncSessionStatuses(sessionsBody);
  };

  // 同一份清单只独立推一次；正文载荷另有指纹，不会把每个会话事件变成额外清单推送。
  const pushListSnapshot = async () => {
    const payload = latestLists?.payload;
    if (!payload) return;
    const sessionsBody = currentSessionsBody();
    if (!sessionsBody) return;
    const revision = sessionsRevisionOf(sessionsBody);
    if (!tunnelConnected()) { announceSessionsRevision(revision); observeWorkspaces(payload.workspaces); return; }
    const workspaceRevision = payload.workspaces.revision || '';
    const credsKey = credsKeyOf(credentialDigests());
    const key = `${revision}|${workspaceRevision}|${credsKey}`;
    if (revision === lastPushedListRevision && workspaceRevision === lastPushedWorkspacesRevision
      && credsKey === lastPushedCreds) return;
    if (listPushInFlight?.key === key) return listPushInFlight.task;
    const task = pushMirrorPayload({
      kind: 'sync', at: Date.now(), ...payload, sessions: sessionsBody, messages: {}, stats: {}, models: {},
    });
    listPushInFlight = { key, task };
    try { await task; }
    finally { if (listPushInFlight?.task === task) listPushInFlight = null; }
    // 与会话侧同一个「先推后广播」顺序：镜像落地之后再抬工作区信号，
    // 手机紧跟 signal 带 rev 来取时，中转里已经是这份新快照。
    observeWorkspaces(payload.workspaces);
  };

  /**
   * 工作区体：与清单同一套「脏了才重建」的口径。
   *
   * 复用缓存照旧返回，工作区信号在 pushListSnapshot 推送成功之后统一抬。
   * 守卫失败不覆盖旧缓存。
   */
  const loadWorkspacesBody = async (stale) => {
    if (!stale && cachedWorkspacesBody) return cachedWorkspacesBody;
    return withinHostListDeadline(workspaces.buildWorkspacesBody(ctx), '宿主工作区清单');
  };

  let bgBodyBusy = false;
  const processBgBodies = async (listChanged) => {
    if (bgBodyBusy) return;
    bgBodyBusy = true;
    try {
      const currentSessions = currentSessionsBody();
      const list = sessionItemsOf(currentSessions ? { body: currentSessions } : null);
      if (!list.length) return;
      const now = Date.now();
      const hasPendingRetry = sessionPushFailures.size > 0;
      if (hasPendingRetry) {
        const known = new Set(list.map(s => String(s.sessionId)));
        for (const id of [...sessionPushFailures.keys()]) if (!known.has(id)) sessionPushFailures.delete(id);
      }
      const retryId = dueRetries(now).find(id => list.some(s => String(s.sessionId) === id));
      if (retryId) await pushSessionNow(retryId, 'batch');
      const coldRotateDue = now - lastColdRotateAt >= BG_COLD_ROTATE_MIN_INTERVAL_MS;
      if (!listChanged && !coldRotateDue) return;
      lastColdRotateAt = now;
      if (bgQueuePos >= list.length) bgQueuePos = 0;
      for (let i = 0; i < list.length; i++) {
        const idx = (bgQueuePos + i) % list.length;
        const s = list[idx];
        const candidateId = s ? String(s.sessionId) : '';
        if (!s || sessionPushFailures.has(candidateId) || isHighPriority(s)) continue;
        const id = candidateId;
        const lists = { ...latestLists.payload, sessions: currentSessions };
        try {
          const data = await buildSessionData(id, s, { priority: 'cold', ignoreAge: true });
          await pushMirrorPayload({
            kind: 'sync', at: Date.now(), ...lists,
            messages: data.messages ? { [id]: data.messages } : {},
            stats: data.stats ? { [id]: data.stats } : {},
            models: data.models ? { [id]: data.models } : {},
          });
          if (data.skipReason) recordMirrorPushSkipped(data.skipReason);
        } catch (error) {
          noteSessionPushFailure(id, error);
          const message = error instanceof Error ? error.message : String(error);
          process.stderr.write(`[dsh-mobile-plugin] cold mirror push failed for session ${id}: ${message}\n`);
        }
        bgQueuePos = (idx + 1) % list.length;
        break;
      }
    } finally { bgBodyBusy = false; }
  };

  const processBgQueue = async () => {
    if (bgQueueBusy) return;
    // 隧道状态每拍都看一眼（包括下面会早退的那些拍）：断线再连上必须能被认出来。
    const online = tunnelConnected();
    if (online && lastTunnelOnline === false) {
      // 重连不算「内容变了」，但中转那边可能已经没有这份镜像了：判重基准一并清掉，
      // 这一轮必须重推一次当前清单与工作区，再广播一次 revision。
      lastPushedFingerprint = null;
      lastPushedListRevision = '';
      lastPushedWorkspacesRevision = '';
      lastPushedCreds = null;
      lastSignalRevision = '';
      // blob 那本「已推」账一起清：中转重启 / 实例被清之后那边一条 blob 都不剩，而内容指纹
      // 没变就不会重推正文，手机离线读历史会一直是 404。清掉之后每轮 6 条慢慢补齐。
      pushedMessageBlobs.clear();
      pushedFileBlobs.clear();
      blobCredsKey = null;
    }
    lastTunnelOnline = online;
    // 降频：没人看的时候不必每 500ms 重建一轮清单。判据用「手机最近有没有请求」，
    // 而不是「隧道连没连上」—— 隧道连着但人没在用，一样是空转。
    if (!hasAudience() && lastBgScanAt && Date.now() - lastBgScanAt < IDLE_TICK_INTERVAL_MS) return;
    lastBgScanAt = Date.now();
    // 隧道未连接时这个 500ms 的 tick 只在**有人听**的时候才有意义：构建出来的快照没有
    // 任何去处（pushMirrorPayload 会短路），但「清单变了」这件事仍然要说给手机听 ——
    // 走局域网的手机是直接读本进程的，不需要中转镜像。没有观众就保留原来的空转早退，
    // 省掉构建开销，也避免每 tick 记一次推送失败。
    if (!online && !listSignal.watching()) return;
    bgQueueBusy = true;
    try {
      const now = Date.now();
      // 清单重建判据（见 BG_LIST_REBUILD_FALLBACK_MS）：构建会话清单是**全目录扫描**，
      // 旧实现每 500ms 无条件重扫一遍，而「内容没变就跳过」那道判重只能省掉推送、省不掉
      // 扫描。变没变宿主的会话事件流本来就在说，所以这里只在三种时刻真去问宿主：
      // 从没构建过、有事件报告过变化（listDirty）、或距上次构建超过兜底窗。
      const projection = sessionListProjectionOf(ctx);
      const listStale = !projection.valid || !Array.isArray(projection.rows) || listDirty
        || projection.aux?.agentAtStart !== sessionListSource(ctx)
        || projection.rebuildNeeded
        || now - (projection.hostRebuiltAt || 0) >= BG_LIST_REBUILD_FALLBACK_MS;
      const epoch = listStale ? ++listBuildEpoch : latestLists?.epoch || listBuildEpoch;
      let sessionsBody;
      if (listStale) {
        sessionsBody = await buildSessionsList();
        // 空列表此前只是静默 return，看不出是「真的没会话」还是「没取到」；这里让守卫
        // 判定并记录理由，别再无声无息。
        const sessionsBlocked = guardSessions(sessionsBody);
        if (sessionsBlocked) {
          // 「没取到」不能进缓存：留着上一份好快照，下一 tick 重试重建。
          listDirty = true;
          if (online) recordMirrorPush(false, sessionsBlocked);
          return;
        }
      } else {
        sessionsBody = currentSessionsResponse();
        if (!sessionsBody) {
          listDirty = true;
          return;
        }
      }
      retainSessionSignals(sessionsBody);
      // 清单内容版本（lib/shared/list-revision.js 的哈希）：既是广播判据，也是下面
      // 「中转镜像里那一版是不是这份」的比对基准 —— 全函数只算这一次。
      const revision = sessionsRevisionOf(sessionsBody && sessionsBody.body);
      // 工作区体也是一份重活（含几十 KB 的归档会话 id 列表），判据与清单同一套：清单刚
      // 重建过、宿主报过工作区变化、或过了兜底窗才重问宿主，否则复用上一份。
      const workspacesStale = workspaceDirty || listStale || !cachedWorkspacesBody
        || now - cachedWorkspacesAt >= BG_LIST_REBUILD_FALLBACK_MS;
      if (!online) {
        // 离线：只广播「清单变了」，不推送也不记推送状态（否则会变成每 tick 一条假故障）。
        //
        // 工作区体照样重建一次：手机走局域网直连本进程时，这条信号是它唯一的工作区
        // 变更来源 —— 镜像不推，事件驱动的全量推送又会被最小间隔挡掉，不在这里重建
        // 就等于「桌面端加了工作区，手机一直没有」。
        if (workspacesStale) {
          const lanWorkspaces = await loadWorkspacesBody(true);
          if (!guardWorkspaces(lanWorkspaces)) {
            workspaceDirty = false;
            cachedWorkspacesBody = lanWorkspaces;
            cachedWorkspacesAt = Date.now();
            observeWorkspaces(lanWorkspaces);
          }
        }
        announceSessionsRevision(revision);
        return;
      }
      const workspacesBody = await loadWorkspacesBody(workspacesStale);
      if (workspacesStale) workspaceDirty = false;
      const wsBlocked = guardWorkspaces(workspacesBody);
      if (wsBlocked) { recordMirrorPush(false, wsBlocked); return; }
      const listChanged = revision !== lastPushedListRevision
        || workspacesBody.revision !== lastPushedWorkspacesRevision;
      rememberLists(sessionsBody, workspacesBody, epoch, { sessions: listStale, workspaces: workspacesStale });
      // 清单先独立落地。冷正文与到期重试不持有 bgQueueBusy，后续 tick 仍能推进新清单。
      await pushListSnapshot();
      if (!tunnelConnected()) return;
      void processBgBodies(listChanged);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      recordMirrorPush(false, message);
      process.stderr.write(`[dsh-mobile-plugin] bg queue: ${message}\n`);
    } finally {
      bgQueueBusy = false;
    }
  };

  /** 返回 effect 的清理函数，交给 index.js 用 ctx.effect 挂载（与原有形状一致）。 */
  const start = () => {
    const generation = ++blobGeneration;
    blobStopped = false;
    let disposed = false;
    // 0.3.x 兼容桥不产出带 `.event` 的设备级 mux 帧：直接订宿主事件补完成事实与 turn/end。
    // ctx.on 在测试假体 / 老宿主上可能不存在，缺了就只走 mux。
    const offSessionEvent = typeof ctx.on === 'function'
      ? ctx.on('session/event', (session, event) => {
          if (disposed || !event) return;
          const type = event.type;
          if (type !== 'turn/end' && type !== 'turn/start' && type !== 'assistant/message') return;
          const sessionId = sessionIdOf(session);
          if (!sessionId) return;
          // turn/end 由共享处理负责 observe + bump + notify；前两类只喂完成事实。
          if (type === 'turn/end') handleTurnEnd(sessionId, event);
          else observeCompletionEvent(ctx, sessionId, event);
        }, { global: true })
      : null;
    const ac = new AbortController();
    void (async () => {
      try {
        for await (const frame of ctx.apiProxy.events.mux({ rpcId: 'dsh-mirror-sync', payload: {} }, ac.signal)) {
          if (disposed) break;
          // 帧类型必须**先看 payload 再看顶层**。
          //
          // 0.2.0 的兼容桥（lib/mobile/host-bridge/*）把三类流合成旧 `events.mux` 时，产出的
          // 帧形状是 `{ payload: { type, sessionId, … } }` —— 顶层没有 type。旧实现只读
          // `frame?.type`，于是每一帧都在下面这行被 continue 丢掉：事件驱动的「变化即推」
          // 整条通道是哑的，镜像只剩 500ms 的冷轮转在推，而它每个 5s 窗口只补一个**冷**会话、
          // 明确跳过刚动过的会话（isHighPriority）⇒ 用户刚发过消息的那个会话永远轮不到，
          // 真机表现为「桌面发一条、手机列表要等好几秒甚至更久」。
          // 顶层 type 保留兼容（测试与将来恢复真 apiProxy 时形状可能不同）。
          const p = frame?.payload;
          applySessionListEvent(ctx, p || frame);
          const type = typeof frame?.type === 'string' ? frame.type : (p && typeof p.type === 'string' ? p.type : '');
          if (!type.startsWith('session/') && !type.startsWith('host/')) continue;
          if (type.startsWith('host/')) {
            listDirty = true;
            // 工作区的增删改名走的是 host/workspace* 那一组帧：单独记一笔，别只靠会话
            // 清单的脏标记顺带（见 workspaceDirty 的说明）。
            if (type.startsWith('host/workspace')) workspaceDirty = true;
            void pushMirror();
            continue;
          }
          // 摘要帧已经就地更新了全局投影，清单由 500ms tick 按 revision 推上去；
          // 它不带正文，不再为它单独触发一次正文构建。
          if (type === 'session/summary') continue;
          // session/event 事件本身就是变更发生，按高优先级立即推送
          const sessionId = frame?.sessionId || p?.sessionId;
          if (!sessionId) { listDirty = true; void pushMirror(); continue; }
          // assistant/chunk 是逐块流式增量，一轮生成里可达上千条。镜像只需要粗粒度状态：
          // 同一轮收尾时的 assistant/message 会把完整消息带进来，手机侧的实时文本由
          // session/stream 的 SSE 负责。不跳的话每条增量都要重建五份全量快照并推一次
          // sidecar，形成推送风暴（配合 pushSessionImmediately 的单飞才有稳定上界）。
          if (p?.event?.type === 'turn/end') {
            // 与直接订阅共用：完成事实、收尾信号、自动续跑与 iOS 推送只在这一处做。
            handleTurnEnd(sessionId, p.event);
          } else {
            observeCompletionEvent(ctx, sessionId, p?.event);
          }
          if (p?.event?.type === 'assistant/chunk') continue;
          // LAN readers see already persisted message events without rebuilding a mirror.
          const event = (p || frame)?.event;
          if (!tunnelConnected() && ['assistant/message', 'user/message', 'tool/result'].includes(event?.type)) {
            sessionSignal.bump(sessionId, event.seq);
          }
          // 会话已被删除 / 归档：投影已由 applySessionListEvent 失效，后台 tick 会重建空清单。
          // 不要再去宿主读它的正文并广播水位，否则已删会话会在重连回放里复活。
          if (event?.type === 'session/disposed' || event?.data?.type === 'session/disposed') {
            // 顶层 type、payload 里带 event 的兼容帧不一定被 applySessionListEvent 认出来。
            dropSessionListCache(ctx);
            continue;
          }
          // session/event 的清单行变化由摘要帧维护：事件本身不再标脏去重扫目录，
          // 旧宿主不推摘要帧时靠后台 tick 的 5 秒兜底重建。非 event 的 session/* 帧
          //（如 session/projection）仍按清单变化的信号处理。
          if (!event) listDirty = true;
          void pushSessionImmediately(sessionId);
        }
      } catch { /* stream ended */ }
    })();
    const bgTimer = setInterval(() => { if (!disposed) void processBgQueue(); }, BG_TICK_INTERVAL_MS);
    // 定时器不该拖住进程退出（同 lib/sidecar-facade-worker.cjs 的 shutdown）。清理函数里
    // 已经 clearInterval，unref 是给「宿主进程要退出、effect 清理还没轮到」的那一瞬间兜底。
    if (bgTimer && typeof bgTimer.unref === 'function') bgTimer.unref();
    void pushMirror();
    return () => {
      disposed = true;
      if (generation === blobGeneration) { blobStopped = true; blobGeneration += 1; nextBlobRound = null; }
      try { if (typeof offSessionEvent === 'function') offSessionEvent(); } catch { /* ignore */ }
      ac.abort(); clearInterval(bgTimer);
    };
  };

  /**
   * 把「上次推送的记账」投影成面板该显示的当前状态。
   *
   * 「隧道未连接」是断线那一刻记下的结果，它不会自动撤销：隧道恢复后 onTunnelUp 的补推
   * 可能被 30 秒全量间隔挡掉，面板于是挂着一句已经不成立的故障，还让人一键反馈假问题。
   * 只清这一条、只在隧道确实已连时清——别的错误是真故障，必须原样保留。
   * 内部记账（pushedAt / ok / error）不动：它仍是「上次尝试」的忠实记录。
   */
  const mirrorPushView = () => {
    // 断线那一刻的「未推送」是瞬时结果：隧道恢复后补推可能被 30 秒全量间隔挡掉，面板于是挂着
    // 一句已经不成立的故障、还让人一键反馈假问题。「本次未推送」那一族（sessions/工作区快照
    // 不可用、sessions 响应不可用）同理——它们都不是真故障，下一次真推上去就该消失。
    // 只在「隧道已连 + 最近一次真推送成功过」时把这些瞬时旧文案投影掉；pushSync 真失败
    // （timeout / throws）原样保留。内部记账 pushedAt/ok/error 不动，仍是上次尝试的忠实记录。
    const stale = tunnelConnected() && mirrorRealPushOk && isTransientPushError(mirrorPushError)
    return {
      pushedAt: mirrorPushAt, ok: stale ? null : mirrorPushOk, error: stale ? null : mirrorPushError,
      skippedBodies: mirrorBodySkipCount, skipReason: mirrorBodySkipReason,
      listSessions: mirrorListSessions,
      listActiveSessions: mirrorListActiveSessions,
      listSubagents: mirrorListSubagents,
      listAt: mirrorListAt,
    }
  };

  return {
    start,
    pushMirror,
    pushSessionImmediately,
    /** 会话名（取不到就空串）：装配层拿它当系统通知的标题。 */
    sessionTitleOf,
    getMirrorPush: mirrorPushView,
    /** 失败会话的定向重试账（诊断 + 守卫用）：失败几次、下次什么时候补推。 */
    getPushFailures: () => [...sessionPushFailures.entries()].map(([sessionId, entry]) => ({
      sessionId, attempts: entry.attempts, dueAt: entry.dueAt, error: entry.lastError,
    })),
  };
}

module.exports = {
  createMirrorPusher,
  allDevicesCanDecodeMirror,
  allDevicesCanSkipChildRows,
  sealMirrorPayload,
  BLOB_TTL_DEFAULT_MS,
  BLOB_RENEW_INTERVAL_MS,
  renewIntervalMsOf,
};
