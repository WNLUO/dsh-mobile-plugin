// 长轮询先订阅信号再算视图，计算期间有变化也不丢唤醒；归档集合按当前 Agent 归属沿用。
// 手机按原轮识别已交给厂商但尚未取得插入回执的派单。
// 待处理提醒只读当前 Agent 的投影，按该 Agent 的归档证据筛选同号会话。
// 定向监控透传厂商未确认的结束原因，让派单观察保留原轮。
// 2026-12-26：带 sessionId 的长轮询只被自己那条 turn/end 唤醒，别让其它会话（含子代理）白唤醒。
// 2026-12-31：长轮询也听提问卡建卡/结算的交互信号，按 scopeSessionId 过滤。
// 2026-12-25：长轮询也听「一轮收尾」信号，turn/end 写完事实后立刻醒来重算。
// 2026-12-15：监控摘要改读全局会话清单投影，不再每次轮询直接取宿主清单。
// 任务通知监控条目携带精确工作区归属，供本地与 APNs 偏好按层级解析。
'use strict';

/**
 * GET /api/mobile/v1/monitor —— 安卓后台提醒服务专用的「状态位」视图（只读）。
 *
 * 那条前台服务活在 JS 之外，只能自己定时来问「这一轮跑完了 / 跑挂了 / 停下来等你回话」。
 * 它此前问完整清单，而清单为了画侧栏还捎着最后一条消息预览，后台每 8 秒白读 20 次 history。
 *
 * 这条只回监控需要的那几格，支持 `?rev=` 条件刷新（状态位没变就回 unchanged）与 `?wait=秒`
 * （条件不满足时先挂住，真变了才回），让安卓服务不必轮询。完成态仍以 completion 状态机为准，
 * 常态下不读 history，只有「跑过、不在跑、结局还没定」的那几条才读一次。
 *
 * 刻意不进 `/sessions`：那边一旦按调用方分叉视图，镜像推送与写后刷新都会受影响。
 */

const { sendJson } = require('../shared/http-util');
const { stableRevision, unchangedListBody } = require('../shared/list-revision.js');
const { listSignal } = require('../shared/list-signal.js');
const { sessionSignal } = require('../shared/session-signal.js');
const { interactionSignal } = require('../shared/interaction-signal.js');
const { listTitle } = require('./history-derive.js');
const {
  canonicalDeviceKey, deletedSessionIdsOf, sessionListProjectionOf,
} = require('./session-cache.js');
const { buildSessionsResponse } = require('./sessions.js');
const { sessionListSource } = require('./agent-identity.js');
const {
  deviceTurnOf, recordTurnFromHistory, observeRunningSummaries, backfillNeeded, settleBackfill,
} = require('./completion.js');
const { lastTurnOf } = require('./session-last-turn.js');
const { sessionPreviewFor } = require('./session-preview.js');
const { archivedSessionIdsForMonitor, pendingInteractionOf, pendingCardOf } = require('./session-flags.js');
const { withActiveParents } = require('./session-active.js');
const { workspaceIdOfRows, workspaceRows } = require('./workspace-id.js');

/**
 * 刚结束的轮次即使已经被电脑 / 另一台手机读过，也要给手机带一句摘要。
 *
 * `completed` 是按**这台手机**的已读水位算的：桌面先点开、水位前进之后，手机后台这一拍
 * 看到 `completed: false`，但它仍会按轮次前进弹一条完成提醒。没有 `lastMessage` 时正文
 * 只剩通用状态，与苹果推送（发送时现读摘要）对不上。只补刚结束的，避免给全量已读会话
 * 白读 history。
 */
const LAST_MESSAGE_RECENT_MS = 10 * 60 * 1000;

/**
 * 一条会话在监控视图里的那几格。
 *
 * 字段名与完整清单**逐字一致**（sessionId / title / running / completed / pendingInteraction /
 * lastTurnError），因为原生那边解析的是同一套字段：换名字就得同步改 Kotlin，而那段代码
 * 在 App 之外，改错一次是「后台永远不提醒」这种看不见的故障。
 *
 * 另有两个可选字段：`lastMessage` 只给可能要提醒的那几条（以及刚结束、别的设备先读过、
 * 这台手机仍要补提醒的那几条）带上一句「这一轮跑出了什么」，供原生完成提醒的横幅正文用；
 * `pendingCard` 是**等你处理的那张卡本身**（与实时流推的帧
 * 一字不差），只在那几条待处理的条目上带 —— 手机回前台时先问原生要它，就不必等流重新
 * 接上才有卡（见 `session-flags.js` 的 pendingCardOf）。拿不到都不出字段。
 */
function monitorItem(summary, turn, reminder, workspaceId = '') {
  const running = summary.running === true;
  const completed = reminder ? reminder.completed === true : false;
  const item = {
    sessionId: summary.sessionId,
    workspaceId: workspaceId || '',
    title: listTitle(summary),
    running,
    ...(summary.unconfirmedPromptTurn > 0 ? { unconfirmedPromptTurn: summary.unconfirmedPromptTurn } : {}),
    completed,
  };
  const pending = pendingInteractionOf(summary.sessionId, summary);
  if (pending) {
    item.pendingInteraction = pending;
    // 卡的内容跟着一起走：它在上面这个判据之外没有第二条路能到手机上（推送只在流接入时
    // 补发一次）。进指纹是名正言顺的 —— 换一道新题就是真的变了，原生那一拍该被唤醒。
    const card = pendingCardOf(summary.sessionId, summary);
    if (card) item.pendingCard = card;
  } else {
    // **显式写 null**：原生那头靠「这一格在不在」判「这台宿主认不认识它」，并据此决定
    // 要不要把「看过了、没有挂起」记成账。不在就永远是「不知道」，回前台也就永远撤不掉
    // 那张已经在电脑上答掉的旧卡。待处理但没有帧可给（0.1.x 摘要自带口径）时仍然不写，
    // 那格含义是「不知道」，不是「没有」。
    item.pendingCard = null;
  }
  const failure = reminder && reminder.lastTurnError ? reminder.lastTurnError : null;
  if (failure) item.lastTurnError = failure;
  // 上一轮事实整份透给原生（failedTurns 已按这台设备的有效已读水位、最近成功与进程起点
  // 过滤，与列表同源）：它按「轮次前进」判完成 / 失败，比 completed 翻面可靠。
  if (turn) {
    item.lastTurn = {
      turn: turn.turn,
      endedAt: turn.endedAt,
      status: turn.status,
      ...(turn.endReason === 'unconfirmed' ? { endReason: turn.endReason } : {}),
      // 这一轮是不是**已经有人读过了**（桌面 / 另一台手机 / 这台都算）：桌面读过的全局
      // 水位原样带上，后台弹出来之后靠它自己消失（见原生那条撤销）。
      ...(typeof turn.readAt === 'number' && turn.readAt > 0 ? { readAt: turn.readAt } : {}),
      ...(turn.status === 'failed' ? { code: turn.code ?? null, message: turn.message ?? null } : {}),
      ...(Array.isArray(turn.failedTurns) && turn.failedTurns.length > 0 ? { failedTurns: turn.failedTurns } : {}),
    };
  }
  return item;
}

/**
 * 状态位视图：一次宿主 list + 归档集合，**零次 history 读取**（除非有刚跑完还没定结局的）。
 *
 * 返回 `{ items, revision }`；宿主列表形状不对时返回 `{ degraded: true }`，宿主报错时返回
 * `{ error }` —— 两种都由调用方照 `/sessions` 的口径回，别在这里编一个空清单：空清单会被
 * 原生当成「所有会话都没了」，基线一清，下一轮就为所有正在跑的会话重新报一次完成。
 */
/**
 * @param {string|null} scopeSessionId 只回这一条会话（对话页对账用）；null = 整份视图（后台提醒用）。
 *
 * **收窄只发生在出 item 那一步**：完成态台账仍按整份清单推进 —— 见下面那句注释。
 */
async function buildMonitorState(ctx, deviceKey, extraItems = null, scopeSessionId = null) {
  // 摘要读全局清单投影；冷启动 / 写后投影失效时才走同一重建入口问一次宿主。
  const projection = sessionListProjectionOf(ctx);
  const agentAtStart = sessionListSource(ctx);
  // 被丢弃的摘要帧要求回源重建：与 /sessions 同一判据，不能拿旧运行状态继续做提醒。
  if (!projection.valid || projection.rebuildNeeded || !Array.isArray(projection.rawSummaries)
    || !agentAtStart || projection.aux?.sessionSource !== agentAtStart) {
    const built = await buildSessionsResponse(ctx, deviceKey, undefined, false, false, null, {
      awaitPreviews: false, skipPreviews: true,
    });
    if (built.status !== 200) {
      if (built.status === 500 && built.body?.error?.code === 'host-session-list-degraded') return { degraded: true };
      return { error: built.body?.error || { code: 'monitor-failed', message: '监控视图构建失败' } };
    }
    if (built.body.stale || projection.aux?.sessionSource !== built.body.sessionSource) {
      return { degraded: true };
    }
  }
  const aux = projection.aux;
  // 这一份视图的判据是「来源与投影代次没变」，不是「缓存此刻还有效」：
  // 算视图期间宿主清了投影（有变化、下发会重建）不代表这几格数据不可下发，
  // 更不能回 500 degraded 让中转退回上一份好副本。只有 Agent 换代或摘要被丢弃
  // 要求回源时才作废旧视图。
  const current = () => Boolean(aux) && !projection.rebuildNeeded && projection.aux === aux
    && sessionListSource(ctx) === agentAtStart;
  const rawSummaries = Array.isArray(projection.rawSummaries) ? projection.rawSummaries : null;
  if (rawSummaries === null || !current()) return { degraded: true };
  // 与 /sessions 同一条判据：主轮跑完、子代理还在跑的那一段，宿主报的是不在跑。
  // 这里要顶起来，否则后台会在子代理还在干活时就弹「已完成」——而侧栏那一行（走上面的
  // /sessions）还是「进行中」，两处对同一时刻给出两种答案。顶起来必须在剔掉子会话**之前**
  // 做：子会话就是判据的原料。
  const summaries = withActiveParents(rawSummaries);

  const deleted = aux.sessionSource === 'dsh' ? deletedSessionIdsOf(ctx) : new Set();
  // 归档集合用「记住上一次真读到的那份」那个口径，不用列表那条 fail-open：
  // 这一条决定要不要在后台叫醒人，一次读不到就按「没归档」画会让已归档的会话重新进清单、
  // 被当成刚跑完再响一遍（见 session-flags.js 的 archivedSessionIdsForMonitor）。
  const archived = await archivedSessionIdsForMonitor(ctx);
  if (!current()) return { degraded: true };
  // 子代理会话不参与后台提醒：它们是主轮内部的执行单元，App 侧栏也不列；把它们算进来
  // 会在后台弹一堆「子代理跑完了」。
  const live = summaries.filter((s) => s && typeof s.sessionId === 'string' && s.sessionId
    && s.origin !== 'subagent'
    && !deleted.has(s.sessionId) && !archived.has(s.sessionId));

  // monitor 的清单按归档 / 子代理筛过，是子集：不能清理没出现在这里的运行观测。
  observeRunningSummaries(ctx, live, { prune: false });
  // 见过运行、转空闲后事实却没前进的那几条补读一次 history；事实只写一份，与设备无关。
  // 强制真实读一次：镜像可能已经把同一版本的预览写进缓存，缓存命中返回空 events 会让
  // 补读永远放弃，漏掉的完成 / 失败事实补不回来。
  const unsettled = live.filter((s) => !s.running && backfillNeeded(ctx, s.sessionId));
  if (unsettled.length > 0) {
    await Promise.all(unsettled.map(async (summary) => {
      try {
        const preview = await sessionPreviewFor(ctx, summary, { forceHistory: true });
        if (!preview.events.length) return;
        recordTurnFromHistory(ctx, summary.sessionId, preview.events, false);
        settleBackfill(ctx, summary.sessionId);
      } catch (error) {
        // 这一轮没读到就原样留着，下一轮仍会再试。
      }
    }));
  }

const workspaceRowsSnapshot = await workspaceRows(ctx);
const items = live.map((summary) => {
    const fact = lastTurnOf(ctx, summary.sessionId);
    const view = deviceTurnOf(ctx, deviceKey, summary.sessionId, fact, summary.running === true);
    return monitorItem(summary, view.lastTurn, view, workspaceIdOfRows(workspaceRowsSnapshot, summary));
  });
  // 可能要提醒的那几条补一句「这一轮跑出了什么」：只在完成 / 失败 / 待回话的条目上取，
  // 走 sessionPreviewFor 的缓存；常态（全在跑 / 全闲且已读）一条 history 都不读。
  // 必须在排序与算指纹**之前**补好，否则正文变了却算不出新 rev，手机不会被唤醒。
  const summariesById = new Map(live.map((s) => [s.sessionId, s]));
  const now = Date.now();
await Promise.all(items.map(async (item) => {
    const endedAt = item.lastTurn && typeof item.lastTurn.endedAt === 'number' ? item.lastTurn.endedAt : 0;
    const recentTurn = item.running !== true && endedAt > 0 && now - endedAt <= LAST_MESSAGE_RECENT_MS
      && (item.lastTurn.status === 'completed' || item.lastTurn.status === 'failed');
    if (item.completed !== true && !item.lastTurnError && !item.pendingInteraction && !recentTurn) return;
    const summary = summariesById.get(item.sessionId);
    if (!summary) return;
    try {
      const last = (await sessionPreviewFor(ctx, summary)).lastMessage;
      // 只有 assistant 的话值得进通知：用户自己说的在横幅里没有信息量。
      if (last && last.role === 'assistant' && typeof last.text === 'string' && last.text !== '') {
        item.lastMessage = { role: last.role, text: last.text.slice(0, 200) };
      }
    } catch {
      // 拿不到预览就整个字段不出，老 App 会忽略它。
    }
  }));
  // CLI 会话（`cli-*`）的监控条目由适配层按同一套字段给（见 mobile/cli/mobile.js 的
  // monitorItems）：它们是 ACP 子进程、不在宿主的会话清单里，但「在跑 / 刚完成 /
  // 等你审批」这三件事对后台提醒是一回事。注入成一个取值器，这里不认识 CLI 的任何细节。
  if (typeof extraItems === 'function') {
    try {
      const extra = extraItems();
      if (Array.isArray(extra) && extra.length > 0) items.push(...extra);
    } catch {
      // 适配层取不出来的话就当没有 CLI 会话：后台提醒照旧为宿主会话工作。
    }
  }
  // 按 id 排序后再算指纹：宿主是按 updatedAt 排的，聊一句话顺序就换，指纹会跟着每轮都变，
  // 条件刷新等于白做。监控视图不关心顺序。
  items.sort((a, b) => (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0));
  /**
   * 收窄到一条会话（`?sessionId=`，对话页对账用）。
   *
   * **只影响回什么，不影响台账**：上面那些按整份清单跑的（运行观察、未定结局的补读、指纹）
   * 一个字不动，收窄放在它之后，免得一次单条请求把别条会话的补读机会清掉。
   */
  const scoped = scopeSessionId ? items.filter((item) => item.sessionId === scopeSessionId) : items;
  if (!current()) return { degraded: true };
  return { items: scoped, revision: stableRevision(scoped) };
}

/** 收尾信号最多按会话记多少条：与 session-signal 同量级，归档/一次性会话不会无限堆积。 */
const MAX_TURN_ENDED_TRACKED = 512;

/**
 * 「这一轮刚刚收尾」信号：完成事实已经写下去之后，由镜像事件链 bump 一下，`/monitor`
 * 的长轮询据此立刻重建状态。
 *
 * 为什么不能用 sessionSignal：那条是**消息**水位，App 会拿它当 `afterSeq` 去补正文；
 * `turn/end` 的事件 seq 比最后一条消息大，用它会把手机引到「所有消息之后」。所以另立一条
 * 只有本机 `/monitor` 消费的信号，语义是「这一轮结束了，来重算」。
 *
 * 按（会话, turn, seq）判重：同一条 turn/end 在断线回放里重放时不再唤醒；同一轮如果真出现
 * 两条不同 seq 的收尾帧，后一条仍会唤醒（那可能是内容补全）。
 */
function createTurnEndedSignal() {
  const listeners = new Set();
  /** sessionId -> { turn, seq, at }：最近一次广播出去的收尾。 */
  const seen = new Map();

  const trim = () => {
    while (seen.size > MAX_TURN_ENDED_TRACKED) {
      let oldestId = null;
      let oldestAt = Infinity;
      for (const [sessionId, record] of seen) {
        if (record.at < oldestAt) {
          oldestAt = record.at;
          oldestId = sessionId;
        }
      }
      if (oldestId === null) return;
      seen.delete(oldestId);
    }
  };

  return {
    /**
     * @param {string} sessionId
     * @param {number} turn
     * @param {number} seq 宿主事件 seq；缺失时只按 turn 判重
     * @returns {boolean} 是否真的广播了
     */
    bump(sessionId, turn, seq) {
      const id = typeof sessionId === 'string' ? sessionId : '';
      const turnValue = Number(turn);
      const seqValue = Number(seq);
      if (!id || !Number.isFinite(turnValue) || turnValue <= 0) return false;
      const previous = seen.get(id);
      if (previous && (turnValue < previous.turn
        || (turnValue === previous.turn && (!Number.isFinite(seqValue) || seqValue <= previous.seq)))) {
        return false;
      }
      const record = { turn: turnValue, seq: Number.isFinite(seqValue) ? seqValue : 0, at: Date.now() };
      seen.set(id, record);
      trim();
      for (const listener of [...listeners]) {
        try { listener({ sessionId: id, ...record }); } catch { /* 订阅者自己的异常不影响事件链 */ }
      }
      return true;
    },

    onBump(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        listeners.delete(listener);
      };
    },

    peek(sessionId) {
      const entry = seen.get(sessionId);
      return entry ? { ...entry } : null;
    },

    /** 测试用：清空状态。 */
    reset() {
      seen.clear();
    },
  };
}

const turnEndedSignal = createTurnEndedSignal();

/** 一次挂起的上限。手机侧每次挂 20 秒，再长没有意义：断线重连比占着一条连接便宜。 */
const WAIT_MAX_MS = 25_000;

/**
 * 挂在「有东西变了」的信号上，最多等 timeoutMs。
 *
 * 四条总线会唤醒它：清单变了（list-signal）、某个会话的正文水位涨了（session-signal）、
 * 一轮刚收尾（本文件的 turnEndedSignal），以及提问卡建卡/结算（interaction-signal）。
 * 前两条覆盖列表与正文变化；第三条专管「跑挂 / 中断 / 没落定助手消息」的收尾 —— 那几种
 * 情况正文水位不涨，而监控要的是完成事实本身；第四条管提问交互，既不改清单也不涨正文
 * 水位。四条都是模块级单例，生产端各自在推送/提问链上，不需要认识这条请求。
 *
 * `scopeSessionId` 收窄第三、第四条：带了它的对话页对账只关心自己那条会话的收尾与提问；
 * 列表监控（scope 为空）仍被任意一条唤醒。
 *
 * 为什么用总线而不是自己轮着算一遍：这里的等待必须是**事件驱动**的，自己定时重算就成了
 * 换了个地方的轮询，而这条接口存在的全部理由就是让手机不必轮询。
 */
function waitForChange(timeoutMs, res, scopeSessionId) {
  let cancel = () => {};
  const promise = new Promise((resolve) => {
    let settled = false;
    let releaseList = () => {};
    let releaseSession = () => {};
    let releaseTurnEnded = () => {};
    let releaseInteraction = () => {};
    const timer = setTimeout(() => finish(), timeoutMs);
    function finish() {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      releaseList();
      releaseSession();
      releaseTurnEnded();
      releaseInteraction();
      resolve();
    }
    cancel = finish;
    releaseList = listSignal.onBump(finish);
    releaseSession = sessionSignal.onBump(finish);
    releaseTurnEnded = turnEndedSignal.onBump((event) => {
      if (!scopeSessionId || (event && event.sessionId === scopeSessionId)) finish();
    });
    releaseInteraction = interactionSignal.onBump((event) => {
      if (!scopeSessionId || (event && event.sessionId === scopeSessionId)) finish();
    });
    // 手机切网 / 进程被杀时连接会断，没必要再替它挂满整个窗口。
    if (res && typeof res.once === 'function') res.once('close', finish);
  });
  return { promise, cancel };
}

/** 算一次监控视图，把「宿主出错 / 形状异常」也收成一个可下发的响应。 */
async function buildMonitorView(ctx, deviceKey, extraItems = null, scopeSessionId = null) {
  let built;
  try {
    built = await buildMonitorState(ctx, deviceKey, extraItems, scopeSessionId);
  } catch (error) {
    return {
      status: 500,
      body: { ok: false, error: { code: 'monitor-failed', message: (error && error.message) || '监控视图构建失败' } },
    };
  }
  if (built.error) return { status: 400, body: { ok: false, error: built.error } };
  if (built.degraded) {
    // 与 /sessions 同一个码：中转见到 5xx 会退回上一份好副本，手机那侧因此是「没收到新东西」
    // 而不是「一台会话都没有」。
    return {
      status: 500,
      body: { ok: false, error: { code: 'host-session-list-degraded', message: '宿主会话列表形状异常：响应里没有 items 数组' } },
    };
  }
  return { status: 200, body: { ok: true, generatedAt: Date.now(), revision: built.revision, items: built.items } };
}

/**
 * GET /api/mobile/v1/monitor?rev=…[&wait=秒]（token）
 *
 * `wait` 是实时那条路：带上它，且状态位与 `rev` 一字不差时，这次请求**先不回**，
 * 挂到有变化（或挂满）才回。安卓那条前台服务在后台就挂着它，于是「一轮跑完」到
 * 「手机响」只差一次本地网络往返，不再等下一拍轮询。
 *
 * 只挂一次：醒来之后不管变没变都如实回（变没变由 revision 说了算），由手机自己决定
 * 要不要再挂。这样这里没有循环、没有重试，断线也不会在宿主侧留下一个转不停的请求。
 *
 * `sessionId` 是可选的收窄：对话页「这张卡还在不在」的对账只关心自己那一条，带上它就只回
 * 这一条（台账照旧按整份清单推进，见 buildMonitorState）。
 */
async function handleMonitor(ctx, req, res, extraItems = null) {
  const deviceKey = canonicalDeviceKey(req);
  const url = new URL(req.url, 'http://x');
  const rev = (url.searchParams.get('rev') || '').trim();
  const waitSeconds = Number(url.searchParams.get('wait') || 0) || 0;
  // 只回这一条会话（见 buildMonitorState 的同名参数）：对话页对账只要自己那一格，
  // 不必为了一格卡把整台电脑的会话状态搬一遍。
  const scopeSessionId = (url.searchParams.get('sessionId') || '').trim() || null;
  // 没有 rev 就不挂：那不是「确认一下有没有变」，而是「给我一份完整状态」，立刻回。
  const waitMs = rev ? Math.max(0, Math.min(WAIT_MAX_MS, Math.round(waitSeconds * 1000))) : 0;

  // 订阅先于第一次算视图：算的过程里宿主变了，唤醒也不能丢，否则这一发白挂满整个窗口。
  const watcher = waitMs > 0 ? waitForChange(waitMs, res, scopeSessionId) : null;
  let first;
  try {
    first = await buildMonitorView(ctx, deviceKey, extraItems, scopeSessionId);
  } catch (error) {
    watcher?.cancel();
    throw error;
  }
  if (first.status !== 200) {
    watcher?.cancel();
    return sendJson(res, first.status, first.body);
  }
  const unchanged = unchangedListBody(first.body, rev);
  if (!unchanged || waitMs <= 0) {
    watcher?.cancel();
    return sendJson(res, 200, unchanged || first.body);
  }

  // 头必须在挂起**之前**发出去。走中转那条路上，「等响应头」与「响应空转」是同档的 30 秒
  // （lib/relay/tunnel.js 的 UPSTREAM_HEADER_TIMEOUT_MS / UPSTREAM_RESPONSE_IDLE_TIMEOUT_MS）：
  // 先发头再等，这段等待算的是空转，20 秒的挂起正好在它之内。不先发头，手机收到的是一次
  // 网络错误，而不是一次「没变化」。
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', vary: 'accept-encoding' });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
  await watcher.promise;
  // 手机在这段时间里断了（切网 / 进程被杀）：别为一个没人收的响应再算一遍。
  if (res.destroyed || res.writableEnded) return;
  const again = await buildMonitorView(ctx, deviceKey, extraItems, scopeSessionId);
  const body = again.status === 200 ? (unchangedListBody(again.body, rev) || again.body) : again.body;
  // 头已经出去了，不能再走 sendJson（它会再写一次头）：这里只补正文。
  try { res.end(JSON.stringify(body)); } catch { /* 连接已断开 */ }
}

module.exports = {
  handleMonitor, buildMonitorState, monitorItem,
  createTurnEndedSignal, turnEndedSignal, MAX_TURN_ENDED_TRACKED,
};
