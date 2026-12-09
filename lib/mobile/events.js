// 2026-12-08：running 会话的落定消息以 session/body 轻量帧带到设备流，按 seq 去重、节流限量，
// 老客户端按未知 type 忽略；正文帧是暖缓存的加速，不替代 device/session-activity 的补拉兜底。
// 2026-11-26：会话/工作区变化帧顺带刷新本机画像，revision 真变才推 device/profile-changed。
// 清单事件同时识别 event.type 与 event.data.type；落定消息另以 session/body 帧带正文。
// 转发设备事件，并按已鉴权实例登记可吊销的 SSE 连接。
/**
 * 设备流响应声明心跳周期，供客户端检测首帧缺失。
 * 设备级事件流（GET /api/mobile/v1/events/stream）：手机上侧栏那条 SSE。
 *
 * 它只是「有东西变了」的信号，绝不是数据源，所以每条宿主帧都削到只剩「列表需要重拉」的
 * 部分。0.2.0 兼容桥只订阅 workspace/follow + session/control，会话状态变化会被丢掉；插件
 * 因此自产四类帧：device/list-changed、device/workspaces-changed、
 * device/session-activity 与 device/heartbeat，App 靠它们判断流还活着并决定是否降频兜底
 * 轮询。
 *
 * 工作区清单单独一帧而不是并进 device/list-changed：App 对后者按会话 revision 去重，
 * 一次只改工作区的变化不带新的会话 revision，并进去就等于被吞掉（桌面端加工作区后
 * 手机上一直不出现，只能等兜底轮询与宿主 5 分钟的旧指纹短路）。
 *
 * 这条流没有 Last-Event-ID 续传，所以连上时立刻补一帧当前 revision 与每个已跟踪会话的水位；
 * 补的是断流窗口，不是新变更。
 */
'use strict';

const streamRegistry = require('./stream-registry.js');
// 画像采集调度（refreshIfChanged 自带节流与 in-flight 合并；导出签名见契约 A 块）。
const deviceProfile = require('./device-profile.js');
const { createFrameSealer, bodyFrameFromEvent, runningSessionIdsOf } = require('./stream.js');
const { listSignal: sharedListSignal } = require('../shared/list-signal.js');
const { sessionSignal: sharedSessionSignal } = require('../shared/session-signal.js');
const { statusSignal: sharedStatusSignal } = require('../shared/session-status-signal.js');
const { writeSse: sharedWriteSse, stableEventId: sharedEventId, waitForDrain } = require('../shared/sse-write.js');

const DEDUP_WINDOW = 2048;
/** 心跳帧间隔。App 用它判定「这条流真的还活着」，必须与 app 侧的 SIGNAL_HEARTBEAT_MS 一致。 */
const HEARTBEAT_MS = 15_000;
/** 线路现场「变了才推」的巡检间隔：比对归一化快照，值真的变了才发一帧。 */
const ROUTE_STATE_POLL_MS = 2_000;

/**
 * session/body 的出流量闸门。
 *
 * 设备流是一对多：宿主的 follow 上正文只有一份，却要广播给每台配对手机。每条落定消息都无脑
 * 推一遍，一轮长对话就是「每步一条 × 单条几十字节到几十 KB × 手机数」全压在 relay 上，而这帧
 * 只给没打开那个会话的手机暖本地缓存，晚几百毫秒送到完全不影响观感。三道闸各挡一种情况：
 *  - BODY_PER_SESSION_MS：同一会话两次正文帧的最小间隔，一轮里一步几百毫秒，正好一帧一步；
 *  - BODY_MAX_BYTES：单帧超过这条线就不推，那种大消息让手机照旧按 afterSeq 拉权威快照，比把
 *    几十 KB 灌进每台手机便宜得多；
 *  - BODY_MAX_PER_SEC：整条连接每秒的正文帧上限，挡住「好几个会话同时在跑」叠出来的持续高压。
 *
 * 被闸门挡掉的帧**不补发**：这条流没有 Last-Event-ID 续传，但 device/session-activity 的水位
 * 帧照常到达，App 一比缓存水位就知道落后，会走 afterSeq 把缺口补齐。正文帧是加速，不是正文的
 * 唯一来源，所以宁可少推也不能让它把 relay 灌满、反过来拖慢心跳和清单帧。
 */
const BODY_PER_SESSION_MS = 200;
const BODY_MAX_BYTES = 16 * 1024;
const BODY_MAX_PER_SEC = 20;

/** 只有能收敛成一条消息的落定事件才进正文帧；逐 token 草稿没有 seq，不落本地缓存。 */
const BODY_MESSAGE_TYPES = new Set(['user/message', 'assistant/message']);

/**
 * 诊断日志。失败路径一条都不许静默：手机把兜底轮询降成 3 分钟，宿主日志里却查不到这条流是
 * 正常收尾、被客户端断开，还是循环抛错。会话级流早有 logStream，这里是它的设备级对偶。
 */
function logDeviceStream(message, error) {
  const detail = error instanceof Error ? (error.stack || error.message) : (error == null ? '' : String(error));
  try {
    process.stderr.write(`[dsh-mobile-plugin] device/stream ${message}${detail ? `: ${detail}` : ''}\n`);
  } catch { /* ignore */ }
}

/**
 * 写一条 SSE 记录（策略声明，实现见 `lib/shared/sse-write.js`）。
 *
 * 这条流的软水位一律 shed，而 shed 不能当成功：没有 Last-Event-ID 续传，丢了帧又继续读，
 * App 就会停在缺少那一次变更的状态。所以调用方看到 `shed` 必须立即断流，让客户端重连后
 * 走 `replayKnownSignals()` 全量补水位 —— 这比把帧堆在写缓冲里好。
 *
 * 返回值与会话流一致：`ok:false` 该收尾，`shed:true` 这条被丢掉（调用方必须断流），
 * `needDrain:true` 写进去了但底下已经写不动。
 */
function writeSse(res, payload, frame, sealFrame) {
  return sharedWriteSse(res, payload, {
    frame,
    namespace: 'device',
    // 协议 v2 的会话上这条流也逐帧封装：`App` 判定「这条会话是加密的」之后，收到一帧
    // 明文就当畸形帧计数，连着十帧就把整条流判死、退回 15 秒轮询。
    sealFrame: typeof sealFrame === 'function' ? sealFrame : null,
    shedWhenBuffered: () => true,
  });
}

async function* mergeHostAndMux(ctx, signal) {
  const sources = [];
  if (typeof ctx.apiProxy?.events?.mux === 'function') {
    sources.push(ctx.apiProxy.events.mux({ rpcId: 'mobile-device-stream', payload: {} }, signal)[Symbol.asyncIterator]());
  }
  if (typeof ctx.apiProxy?.events?.host === 'function') {
    sources.push(ctx.apiProxy.events.host({ rpcId: 'mobile-host-stream', payload: {} }, signal)[Symbol.asyncIterator]());
  }
  const pending = new Map(sources.map((source, index) => [index, source.next()]));
  while (pending.size > 0) {
    const result = await Promise.race([...pending.entries()].map(async ([index, promise]) => ({ index, step: await promise })));
    if (result.step.done) {
      pending.delete(result.index);
      continue;
    }
    pending.set(result.index, sources[result.index].next());
    yield result.step.value;
  }
}

/**
 * Trim a device-wide stream payload to the metadata the mobile session-list consumes.
 * `session/event` frames carry the full message content; forwarding them to every paired
 * phone floods the relay whenever a session is generating. Only the event identity and
 * inner type are needed. Other frame types are small and kept intact.
 */
function lightPayload(payload) {
  if (!payload || typeof payload !== 'object' || payload.type !== 'session/event') return payload;
  const ev = payload.event && typeof payload.event === 'object' ? payload.event : null;
  if (!ev) return payload;
  const innerType = ev.data && typeof ev.data === 'object' && typeof ev.data.type === 'string' ? ev.data.type : undefined;
  return {
    type: 'session/event',
    sessionId: payload.sessionId,
    event: {
      type: ev.type,
      seq: ev.seq,
      time: ev.time,
      ...(innerType ? { data: { type: innerType } } : {}),
    },
  };
}

// Only the event kinds the mobile session-list sidebar actually consumes are
// allowed through the device-wide stream. Message/tool/projection frames are
// irrelevant to the sidebar and are the bulk of the flood whenever any session
// is generating; they belong to the per-session /session/stream instead.
const LIST_EVENT_INNER = new Set(['turn/start', 'turn/end', 'session/title', 'session/disposed']);

/**
 * 只有会话 / 工作区**清单**变化才动画像（recentTitles / workspaces）：
 * 清单变更走 session/summary，工作区变更走 host/workspace。
 * session/event 的 turn/title/disposed 是单会话的正文水位信号，清单 revision 本来就会跟着变，
 * 不在这里重复触发 —— 否则正文那种高频帧会把这条只推 revision 的信号一起带热。
 */
function isProfileRelevantPayload(payload) {
  if (!payload || typeof payload !== 'object') return false;
  return payload.type === 'host/workspace' || payload.type === 'session/summary';
}

function listRelevantPayload(rawPayload) {
  if (!rawPayload || typeof rawPayload !== 'object') return null;
  const type = rawPayload.type;
  if (type === 'session/summary' || type === 'session/queue' || type === 'session/subscribed') return rawPayload;
  if (type === 'question/requested' || type === 'question/resolved' || type === 'approval/requested' || type === 'approval/asked' || type === 'approval/decided' || type === 'approval/resolved') return rawPayload;
  if (typeof type === 'string' && type.startsWith('host/')) return rawPayload;
  if (type === 'session/event') {
    const ev = rawPayload.event && typeof rawPayload.event === 'object' ? rawPayload.event : null;
    const inner = ev && ev.data && typeof ev.data === 'object' ? ev.data.type : undefined;
    if (LIST_EVENT_INNER.has(ev && ev.type) || LIST_EVENT_INNER.has(inner)) return lightPayload(rawPayload);
    return null;
  }
  return null;
}

/**
 * Device-wide compatibility stream. The mux frame remains intact in `payload`;
 * the envelope only provides a stable event identity for future clients.
 */
async function handleDeviceStream(ctx, req, res, extra = {}) {
  // 协议 v2：与 /session/stream 一样逐帧封装，头必须在 writeHead 之前声明。
  const sealFrame = createFrameSealer(req);
  try {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'x-dsh-heartbeat-ms': String(HEARTBEAT_MS),
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      // 与会话流同一口径：禁掉中间层缓冲与压缩，心跳帧才能按时到达，App 不会误杀健康流。
      'x-accel-buffering': 'no',
      'content-encoding': 'identity',
      ...(sealFrame ? { 'x-dsh-proto': '2' } : {}),
    });
  } catch { return; }

  res.write(': connected\n\n');
  const ac = new AbortController();
  // 按设备登记这条流：吊销时宿主主动断它（§3.3）。设备级流同样是「开着就一直收」。
  const untrack = streamRegistry.track(req.__dshRecord && req.__dshRecord.deviceId, res, req.__dshRecord?.instanceId);
  // 听**响应**的关闭，不是请求的：`req` 那条 'close' 在 IncomingMessage 上表示「入站请求已经
  // 读完」，一次普通 GET 走完就会触发，而这条 SSE 连接此刻还好好的 —— 听它会当场把自己掐掉。
  // 真正的「手机那头走了」落在 `res` 上；与 `/session/stream` 同一个口径。
  res.on('close', () => { untrack(); ac.abort(); });
  // 写坏掉的连接不该把宿主整条流拖住，也不该让 'error' 在 res 上无人接住而变成未捕获异常。
  // （守卫 on 的存在是为了那些只实现 writeHead/write/end 的最小假体。）
  if (typeof res.on === 'function') res.on('error', () => ac.abort());
  /** 这条连接上真正写出去的帧数，只用于收尾日志（诊断「连着却一帧不发」）。 */
  let framesSent = 0;
  const writeFrame = (devicePayload) => {
    const result = writeSse(res, {
      type: 'device/event',
      version: 1,
      payload: devicePayload,
    }, null, sealFrame);
    if (!result.ok) return false;
    // shed 不是成功：不能继续读，否则这一帧代表的变更永远补不回来。
    if (result.shed) return false;
    framesSent += 1;
    // 这几处调用点都是同步回调（信号总线、心跳），没法在这里 await；写不动就如实回报，
    // 由调用方 abort —— 这条流本来就是「断了重连、靠补发收敛」的语义。开场那一批补发
    // 不走这里，走下面的 `writeFrameAwaiting`：那批是一口气几十上百帧，必然会撞上写缓冲。
    return !result.needDrain;
  };
  /**
   * 补发快照专用：写一帧，写不动就等缓冲吐出去再接着写。
   *
   * 与 `writeFrame` 只差一件事：`needDrain` 不是失败，是「慢」。开场补发是每台被跟踪的
   * 会话各一帧的水位快照，会话多的机器一上来就超出一条连接的写缓冲（Node 的高水位默认
   * 16KB），把它当失败就等于**每次连上补完就自己掐掉**，手机重连再补一遍，永远建立不起来；
   * 顺带连「积压到软水位才 shed」那道闸都轮不到。会话流（`stream.js`）的 live 循环就是
   * 等 drain 再继续，这里照同一套来。
   *
   * @returns {Promise<boolean>} 这一帧写成功（或等到了 drain）→ true；该收尾 → false。
   */
  const writeFrameAwaiting = async (devicePayload) => {
    const result = writeSse(res, {
      type: 'device/event',
      version: 1,
      payload: devicePayload,
    }, null, sealFrame);
    if (!result.ok) return false;
    // shed 不是成功：不能继续读，否则这一帧代表的变更永远补不回来。
    if (result.shed) return false;
    framesSent += 1;
    if (result.needDrain && !(await waitForDrain(res, ac.signal))) return false;
    return true;
  };
  /**
   * 自产的「清单变了」帧：镜像推送调度器每 500ms 比一次清单内容哈希，变了就推给手机。
   *
   * 设备级流此前只有宿主事件这一个来源，而 0.2.0 兼容桥的订阅里没有 session/projection，
   * 会话状态变化会被丢掉，手机于是「连着却收不到任何变化」。
   *
   * 走直订而不是塞进 mergeHostAndMux：那是个无限流，混进去之后「宿主事件流结束」就不再等于
   * 「这条 SSE 该收尾」。watch() 让推送调度器知道有人在听，收尾时必须注销。
   */
  const releaseSignal = sharedListSignal.watch();
  const unsubscribeSignal = sharedListSignal.onBump((event) => {
    if (ac.signal.aborted) return;
    if (!writeFrame({ type: 'device/list-changed', revision: event.revision, at: event.at })) ac.abort();
  });
  /**
   * 自产的「工作区清单变了」帧，与上面那条会话清单信号分开。
   *
   * 分开的理由：App 收 `device/list-changed` 时按会话 revision 去重，一次只改工作区的
   * 变化根本不带新的会话 revision，共用一帧会被当成重复直接吞掉。桌面端新增 / 改名 /
   * 删除工作区都走这一条，手机收到按自己的 workspaces revision 判断要不要重拉。
   */
  const unsubscribeWorkspaces = sharedListSignal.onWorkspaceBump((event) => {
    if (ac.signal.aborted) return;
    if (!writeFrame({ type: 'device/workspaces-changed', revision: event.revision, at: event.at })) ac.abort();
  });
  /**
   * 自产的「某个会话的正文水位涨了」帧，与「清单变了」是两条独立的通知。
   *
   * 清单信号只说列表内容变了；而正文在会话缓存里，没有这条帧时只有打开着那个会话的手机才
   * 会实时收到正文，没打开的会话要等点进去才拉 —— 这正是「点开对话要等一会儿才看到内容」
   * 的来源。
   *
   * 水位由镜像调度器算出后广播，说的是「本机正文到哪了」，不是「中转镜像里有到哪了」，与
   * 镜像是否真的推成功解耦。同样必须直订 + 收尾注销。
   */
  const unsubscribeActivity = sharedSessionSignal.onBump((event) => {
    if (ac.signal.aborted) return;
    if (!writeFrame({ type: 'device/session-activity', sessionId: event.sessionId, seq: event.seq, at: event.at })) ac.abort();
  });
  /**
   * 自产的「这一行状态变了」帧：运行中 / 已完成 / 失败 / 等你。
   *
   * 为什么单独一条而不并进 list-changed：那条只给一个清单 revision，手机得再拉一次清单才
   * 知道哪一行变了，而清单带条件刷新、有缓存，慢一拍是常态 —— 侧栏停在「进行中」或
   * 「已完成」的根因就在这里。状态按行推，收到就改那一行，不依赖清单。
   */
  const unsubscribeStatus = sharedStatusSignal.onChange((event) => {
    if (ac.signal.aborted) return;
    if (!writeFrame({ type: 'device/session-state', sessionId: event.sessionId, state: event.status, at: event.at })) ac.abort();
  });
  /**
   * 连上就先补一帧「当前状态」。
   *
   * 这条流没有 Last-Event-ID 续传，断流窗口里发生的清单变更与正文水位必须在重连后补上，
   * 否则手机 state 是空的，而兜底轮询已经因为「流活着」被降到 3 分钟。
   *
   * 只读两条信号总线已经广播过的最近值，既不 bump 也不前移基准，所以不会制造新变更；
   * App 对同 revision / 同水位幂等，重连补发不会引发重复刷新。
   */
  const replayKnownSignals = async () => {
    const list = sharedListSignal.snapshot();
    if (list && list.revision) {
      if (!await writeFrameAwaiting({ type: 'device/list-changed', revision: list.revision, at: list.at || Date.now() })) return false;
    }
    const workspaces = sharedListSignal.workspaceSnapshot();
    if (workspaces && workspaces.revision) {
      if (!await writeFrameAwaiting({ type: 'device/workspaces-changed', revision: workspaces.revision, at: workspaces.at || Date.now() })) return false;
    }
    for (const entry of sharedStatusSignal.snapshot()) {
      if (!await writeFrameAwaiting({
        type: 'device/session-state', sessionId: entry.sessionId, state: entry.status, at: Date.now(),
      })) return false;
    }
    for (const [sessionId, seq] of Object.entries(sharedSessionSignal.snapshot())) {
      if (!(seq > 0)) continue;
      if (!await writeFrameAwaiting({ type: 'device/session-activity', sessionId, seq, at: Date.now() })) return false;
    }
    return true;
  };
  // 补发失败说明连接真的已经不可写（writeSse 只在 res.write 抛错时返回 false），此时
  // 继续跑 mux 循环只会一路失败；abort 掉让它走正常收尾。写缓冲满了不算失败，见
  // `writeFrameAwaiting`。
  if (!await replayKnownSignals()) ac.abort();
  const keepAlive = setInterval(() => {
    try { res.write(': keepalive\n\n'); } catch { ac.abort(); return; }
    // 心跳必须是**数据帧**：注释帧 App 看不见，而 App 只有「最近真的收到过帧」才敢把
    // 兜底轮询降到 3 分钟（见 app/src/services/viewmodels/signal-liveness.ts）。
    if (!writeFrame({ type: 'device/heartbeat', at: Date.now() })) ac.abort();
  }, HEARTBEAT_MS);
  // 定时器不该拖住进程退出（同 lib/sidecar-facade-worker.cjs 的 shutdown）。测试里的
  // setInterval 桩没有 unref，先判类型。
  if (keepAlive && typeof keepAlive.unref === 'function') keepAlive.unref();
  // 变化即推：电脑自己握着的线路现场（中转地址 / P2P / Cloudflare / 第三方线路清单）变了，
  // 就在这条已经挂着的流上发一帧 device/route-state，手机收到立刻补拉一次状态，不必等 30 秒心跳。
  // 快照只取**稳定字段**（去掉每拍都在涨的 connectingForMs、candidates 明细等），否则会变成每拍都推。
  const getRouteState = extra && typeof extra.getRouteState === 'function' ? extra.getRouteState : null;
  let lastRouteJson = null;
  const routeTimer = getRouteState ? setInterval(() => {
    if (ac.signal.aborted) return;
    let snapshot; let json;
    try { snapshot = getRouteState(); json = JSON.stringify(snapshot); } catch { return; }
    if (json === lastRouteJson) return;
    lastRouteJson = json;
    if (!writeFrame({ type: 'device/route-state', state: snapshot, at: Date.now() })) ac.abort();
  }, ROUTE_STATE_POLL_MS) : null;
  if (routeTimer && typeof routeTimer.unref === 'function') routeTimer.unref();
  // 连上先补一帧当前现场，手机据此对齐（与本条流其它补发同口径）。
  if (getRouteState) {
    try {
      const snapshot = getRouteState();
      lastRouteJson = JSON.stringify(snapshot);
      if (!writeFrame({ type: 'device/route-state', state: snapshot, at: Date.now() })) ac.abort();
    } catch { /* 取不到就不补 */ }
  }
  const seenEventIds = new Set();
  const seenEventOrder = [];
  /**
   * running 会话集合：来自会话摘要（整份 items 或单会话 summary.running 补丁），判据复用
   * stream.js 的 runningSessionIdsOf，不另写一套 `running === true` 比较。
   *
   * 摘要帧可能迟到，为使中途连进来的流也能立刻推正文，turn/start、turn/end 与正文事件本身
   * 也更新同一集合 —— follow 上真在落 user/message、assistant/message，就是这条会话正在跑的
   * 直接证据。只有落在集合里的会话才发正文帧。
   */
  const runningSessionIds = new Set();
  const noteRunningSummaries = (rawPayload) => {
    if (!rawPayload || rawPayload.type !== 'session/summary') return;
    if (Array.isArray(rawPayload.items)) {
      runningSessionIds.clear();
      for (const id of runningSessionIdsOf(rawPayload.items)) runningSessionIds.add(id);
      return;
    }
    const sessionId = rawPayload.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) return;
    const summary = rawPayload.summary && typeof rawPayload.summary === 'object' ? rawPayload.summary : null;
    if (!summary || typeof summary.running !== 'boolean') return;
    if (summary.running) runningSessionIds.add(sessionId);
    else runningSessionIds.delete(sessionId);
  };
  const noteRunningEvent = (rawPayload) => {
    if (!rawPayload || rawPayload.type !== 'session/event') return;
    const sessionId = rawPayload.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) return;
    const kind = rawPayload.event && rawPayload.event.type;
    if (kind === 'turn/start' || BODY_MESSAGE_TYPES.has(kind)) runningSessionIds.add(sessionId);
    else if (kind === 'turn/end') runningSessionIds.delete(sessionId);
  };
  /** 正文帧节流：按会话间隔 + 整条连接每秒配额 + 单帧字节上限，见上面三道闸的注释。 */
  const lastBodyAt = new Map();
  let bodyWindowAt = 0;
  let bodyWindowCount = 0;
  const allowBodyFrame = (frame, sessionId, now) => {
    if (now - (lastBodyAt.get(sessionId) || 0) < BODY_PER_SESSION_MS) return false;
    if (now - bodyWindowAt >= 1000) { bodyWindowAt = now; bodyWindowCount = 0; }
    if (bodyWindowCount >= BODY_MAX_PER_SEC) return false;
    if (Buffer.byteLength(JSON.stringify(frame), 'utf8') > BODY_MAX_BYTES) return false;
    lastBodyAt.set(sessionId, now);
    bodyWindowCount += 1;
    return true;
  };
  // 「客户端走了」与「循环正常结束」必须分开：前者不该再写日志说流被关，后者要留痕，
  // 否则「连着却一帧不发」在宿主日志里查不出是哪种。
  let clientGone = false;
  let loopEnded = false;
  try {
    for await (const frame of mergeHostAndMux(ctx, ac.signal)) {
      const rawPayload = frame && frame.payload;
      if (!rawPayload || typeof rawPayload !== 'object') continue;
      // running 要先于去重更新：同一份摘要重放不该把已经记下的 running 状态弄丢。
      noteRunningSummaries(rawPayload);
      let bodyFrame = null;
      if (rawPayload.type === 'session/event') {
        const ev = rawPayload.event;
        noteRunningEvent(rawPayload);
        if (ev && BODY_MESSAGE_TYPES.has(ev.type)) {
          const seed = bodyFrameFromEvent(rawPayload);
          // sessionId/seq/ts 全由现成钩子取；delta 按与 App 对齐的口径换成完整事件信封 ——
          // App 拿它直接喂 messageFromEvent（要 ev.type 判消息类型、ev.seq 做水位）。
          if (seed) bodyFrame = { ...seed, delta: ev };
        }
      }
      // Keep only the lightweight session-list signals; drop message/tool/
      // projection frames that flood every paired phone during active sessions.
      const payload = listRelevantPayload(rawPayload);
      // 既不出清单帧也不出正文帧的宿主事件（逐 token 增量、工具明细等）照旧整条丢掉，
      // 也照旧不进去重窗口 —— 不能让它们把 DEDUP_WINDOW 里的真信号挤出去。
      if (!payload && !bodyFrame) continue;
      const eventId = sharedEventId(rawPayload, frame, 'device');
      if (eventId) {
        if (seenEventIds.has(eventId)) continue;
        seenEventIds.add(eventId);
        seenEventOrder.push(eventId);
        if (seenEventOrder.length > DEDUP_WINDOW) {
          const evicted = seenEventOrder.shift();
          if (evicted) seenEventIds.delete(evicted);
        }
      }
      if (bodyFrame) {
        const bodySessionId = typeof bodyFrame.sessionId === 'string' ? bodyFrame.sessionId : '';
        if (runningSessionIds.has(bodySessionId) && allowBodyFrame(bodyFrame, bodySessionId, Date.now())) {
          // 与四条既有自产帧同一条路：device/event 信封 + writeSse + sealFrame，eventId 也复用
          // 上面那份去重键。App 按 payload.type === 'session/body' 识别，老客户端安静忽略。
          const sent = writeSse(res, {
            type: 'device/event',
            version: 1,
            eventId,
            sessionId: bodySessionId,
            payload: bodyFrame,
          }, null, sealFrame);
          // 正文帧只是暖缓存的加速：写坏才算客户端走了；shed / needDrain 都不掐断流 —— 缺口
          // 由 device/session-activity + afterSeq 兜底，不能为了暖缓存把心跳和清单帧一起赔进去。
          if (!sent.ok) { clientGone = true; break; }
          if (sent.needDrain && !(await waitForDrain(res, ac.signal))) { clientGone = true; break; }
          framesSent += 1;
        }
      }
      if (!payload) continue;
      const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : undefined;
      const envelope = {
        type: 'device/event',
        version: 1,
        eventId,
        sessionId,
        rpcId: typeof frame.rpcId === 'string' ? frame.rpcId : undefined,
        payload,
      };
      // Keep the existing device/event JSON envelope unchanged; SSE metadata is additive.
      const sent = writeSse(res, envelope, frame, sealFrame);
      if (sent.shed) { clientGone = true; break; }
      if (!sent.ok) { clientGone = true; break; }
      // 写不动就等一次 drain 再接着读：这条循环本来就是 async，等一等比断掉重连便宜得多
      // （重连要补发整份快照，手机那边还要重拉一遍清单与正文）。等不到（超时或流被中断）
      // 才收尾。
      if (sent.needDrain && !(await waitForDrain(res, ac.signal))) { clientGone = true; break; }
      framesSent += 1;
      // 画像信号：refreshIfChanged 自带最小间隔与 in-flight 合并，返回 true 才是 revision 真变。
      // 只推 type / revision / at 三个字段，不推画像内容；现有去重窗口与心跳都不改。
      if (isProfileRelevantPayload(payload)) {
        let changed = false;
        try { changed = await deviceProfile.refreshIfChanged(ctx); } catch { /* 采集失败不掐断 SSE */ }
        if (changed && !ac.signal.aborted) {
          let revision = '';
          try { revision = (deviceProfile.load() || {}).revision || ''; } catch { /* 读不到回空 revision */ }
          if (!writeFrame({ type: 'device/profile-changed', revision, at: Date.now() })) ac.abort();
        }
      }
    }
    if (!clientGone) loopEnded = true;
  } catch (error) {
    // 旧实现是裸 catch：mux 循环一旦抛错（底层 HTTP SSE 中断、返回非异步可迭代、
    // signal abort），这条流就停在 preamble 之后既不产出也不终止，宿主侧查不出原因。
    logDeviceStream('mux loop threw', error);
  }
  clearInterval(keepAlive);
  if (routeTimer) clearInterval(routeTimer);
  unsubscribeSignal();
  unsubscribeWorkspaces();
  unsubscribeActivity();
  unsubscribeStatus();
  releaseSignal();
  try {
    if (!res.writableEnded) {
      res.end();
      logDeviceStream(`stream closed (loopEnded=${loopEnded}, aborted=${ac.signal.aborted}, clientGone=${clientGone}, frames=${framesSent})`, null);
    }
  } catch (error) {
    logDeviceStream('stream end failed', error);
  }
}

module.exports = { handleDeviceStream, listRelevantPayload, lightPayload, HEARTBEAT_MS };
