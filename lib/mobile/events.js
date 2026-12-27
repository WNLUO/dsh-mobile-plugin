// 2026-12-27：设备级失败日志也走 stream.js 的 describeError，宿主错误对象不再打成 [object Object]。
// 2026-12-26：设备级正文帧里的本机图片也改写成编号，会话没打开时暖缓存不能存字面路径。
// 2026-12-25：补缺口正文帧与实时帧共用同一份 eventId 去重，杜绝同一 seq 推两遍。
// 设备流承载 device/catalog-changed（命令 / 模型目录变了）。
// 落定消息以 session/body 帧带正文：不再只推 running，连上时按设备分开的正文水位补缺口
// （受帧数 / 字节 / 时长三道预算，超预算只发 device/session-activity 让手机按 afterSeq 自拉）。
// 会话/工作区变化帧顺带刷新本机画像，revision 真变才推 device/profile-changed。
/**
 * 设备级事件流（GET /api/mobile/v1/events/stream）：手机上侧栏那条 SSE。响应声明心跳周期；没有
 * Last-Event-ID 续传，连上时补当前 revision 与每个已跟踪会话的水位。
 *
 * 它只是「有东西变了」的信号，绝不是数据源，所以每条宿主帧都削到只剩「列表需要重拉」的部分。
 * 0.2.0 兼容桥只订阅 workspace/follow + session/control，插件因此自产四类帧：device/list-changed、
 * device/workspaces-changed、device/session-activity 与 device/heartbeat。
 *
 * 工作区清单单独一帧：device/list-changed 按会话 revision 去重，只改工作区不带新 revision，
 * 并进去等于被吞掉（桌面加工作区后手机一直不出现）。
 */
'use strict';

const streamRegistry = require('./stream-registry.js');
// 画像采集调度（refreshIfChanged 自带节流与 in-flight 合并；导出签名见契约 A 块）。
const deviceProfile = require('./device-profile.js');
const { createFrameSealer, bodyFrameFromEvent, readBodyCatchUpPage, describeError } = require('./stream.js');
const { resolveEventAttachments } = require('./sessions.js');
const { createTextImageBudget } = require('./local-images.js');
const { listSignal: sharedListSignal } = require('../shared/list-signal.js');
const { sessionSignal: sharedSessionSignal } = require('../shared/session-signal.js');
// 摘要帧不只转给手机：插件自己的全局会话清单投影也按它维护（见 session-list-snapshot.js）。
const { applySessionListEvent } = require('./session-list-snapshot.js');
const {
  statusSignal: sharedStatusSignal, REPLAY_WINDOW_MS: STATUS_REPLAY_WINDOW_MS, REPLAY_LIMIT: STATUS_REPLAY_LIMIT,
} = require('../shared/session-status-signal.js');
// 目录变更信号：宿主事件合并后的一条「哪几类变了」，见 catalog-signal.js。
const { catalogSignal } = require('./catalog-signal.js');
const { writeSse: sharedWriteSse, stableEventId: sharedEventId, waitForDrain } = require('../shared/sse-write.js');

const DEDUP_WINDOW = 2048;
/** 心跳帧间隔。App 用它判定「这条流真的还活着」，必须与 app 侧的 SIGNAL_HEARTBEAT_MS 一致。 */
const HEARTBEAT_MS = 15_000;
/** 线路现场「变了才推」的巡检间隔：比对归一化快照，值真的变了才发一帧。 */
const ROUTE_STATE_POLL_MS = 2_000;

/**
 * session/body 的出流量闸门。
 *
 * 设备流一对多：每条落定消息都无脑推一遍，长对话的流量就压在 relay 上，而这帧只给没打开会话的
 * 手机暖缓存，晚几百毫秒不影响观感。三道闸各挡一种情况：`BODY_PER_SESSION_MS`（同会话最小间隔，
 * 一轮一步几百毫秒正好一帧一步）、`BODY_MAX_BYTES`（单帧 16KB 以上不推，让手机按 afterSeq 拉）、
 * `BODY_MAX_PER_SEC`（整条连接每秒上限，挡多会话并发的高压）。
 *
 * 被挡掉的帧**不补发**：`device/session-activity` 的水位帧照常到达，App 一比水位就知道落后；正文帧是加速而不是唯一来源。
 */
const BODY_PER_SESSION_MS = 200;
const BODY_MAX_BYTES = 16 * 1024;
const BODY_MAX_PER_SEC = 20;

/** 只有能收敛成一条消息的落定事件才进正文帧；逐 token 草稿没有 seq，不落本地缓存。 */
const BODY_MESSAGE_TYPES = new Set(['user/message', 'assistant/message']);

/**
 * 连上时补缺口的三道预算（每条连接一份）。触发源：手机（重新）连上设备流的那一刻。
 *
 * 补的是「断连期间已经落定、但这条路没送到」的消息：线重连不会重发会话事件，App 停在首页
 * 时那些会话也不会被点开。做到哪算哪，防止一次连上就往 relay 灌几百条：
 *  - BODY_CATCHUP_MAX_FRAMES：所有会话合计最多补多少帧；
 *  - BODY_CATCHUP_MAX_BYTES：合计最多补多少字节（单帧仍受 BODY_MAX_BYTES 管）；
 *  - BODY_CATCHUP_BUDGET_MS：读历史 + 写帧的总时长，到点立即收手。
 *
 * 超预算的出口不是继续补，而是对那个会话发一帧 `device/session-activity`（水位 = 这页最新
 * seq）：App 收到后按自己的缓存水位带 afterSeq 去拉权威快照，那条路有分页与去重，比在
 * 这里逐条灌便宜也更完整。三项预算都不碰心跳与清单帧 —— 补发是独立任务，不挡 15s 心跳。
 */
const BODY_CATCHUP_MAX_FRAMES = 32;
const BODY_CATCHUP_MAX_BYTES = 64 * 1024;
const BODY_CATCHUP_BUDGET_MS = 2_000;

/** 跟踪集合的会话数上限：只留最近见过的这些，长跑插件不会把这条连接的表撑大。 */
const TRACKED_MAX = 512;

/** 每台设备记住的水位条数上限（与 session-signal 的 MAX_TRACKED 同量级）。 */
const BODY_WATERMARK_MAX = 256;

/**
 * 诊断日志。失败路径一条都不许静默：手机把兜底轮询降成 3 分钟，宿主日志里却查不到这条流是
 * 正常收尾、被客户端断开，还是循环抛错。会话级流早有 logStream，这里是它的设备级对偶。
 */
function logDeviceStream(message, error) {
  const detail = describeError(error);
  try {
    process.stderr.write(`[dsh-mobile-plugin] device/stream ${message}${detail ? `: ${detail}` : ''}\n`);
  } catch { /* ignore */ }
}

/**
 * 「这台设备的正文送到哪了」：deviceId → (sessionId → seq)。
 *
 * 按设备分而不是全局一份：两台配对手机各自可能在不同时间在线，全局水位会让晚连上那台
 * 永远补不到它漏掉的区间。进程重启后这张表是空的，此时 afterSeq 从 0 起补 —— 补的是
 * 历史窗口里那一段落定消息，手机按自己的缓存水位去重。
 *
 * 只在帧真的写出去之后才前移，被闸门挡掉的帧不算送到（下次连上还补）。
 */
const bodyWatermarksByDevice = new Map();

function bodyWatermarksOf(deviceId) {
  const key = typeof deviceId === 'string' && deviceId ? deviceId : '';
  let map = bodyWatermarksByDevice.get(key);
  if (!map) { map = new Map(); bodyWatermarksByDevice.set(key, map); }
  return map;
}

function noteBodyDelivered(deviceId, sessionId, seq) {
  if (typeof sessionId !== 'string' || !sessionId) return;
  if (!Number.isSafeInteger(seq) || seq <= 0) return;
  const map = bodyWatermarksOf(deviceId);
  if ((map.get(sessionId) || 0) >= seq) return;
  map.set(sessionId, seq);
  while (map.size > BODY_WATERMARK_MAX) {
    const oldest = map.keys().next().value;
    if (oldest === undefined || oldest === sessionId) break;
    map.delete(oldest);
  }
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
  // 手机那头先走还是我们这边先收：`aborted` 一项把两种都算了进去，收尾日志分不出来；
  // 这里单独记一笔「是不是响应先关的」，排障时一眼能分清是谁先动的手。
  let clientClosed = false;
  // 按设备登记这条流：吊销时宿主主动断它（§3.3）。设备级流同样是「开着就一直收」。
  const untrack = streamRegistry.track(req.__dshRecord && req.__dshRecord.deviceId, res, req.__dshRecord?.instanceId);
  // 听**响应**的关闭，不是请求的：`req` 那条 'close' 在 IncomingMessage 上表示「入站请求已经
  // 读完」，一次普通 GET 走完就会触发，而这条 SSE 连接此刻还好好的 —— 听它会当场把自己掐掉。
  // 真正的「手机那头走了」落在 `res` 上；与 `/session/stream` 同一个口径。
  res.on('close', () => { clientClosed = true; untrack(); ac.abort(); });
  // 写坏掉的连接不该把宿主整条流拖住，也不该让 'error' 在 res 上无人接住而变成未捕获异常。
  // （守卫 on 的存在是为了那些只实现 writeHead/write/end 的最小假体。）
  if (typeof res.on === 'function') res.on('error', () => { clientClosed = true; ac.abort(); });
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
   * 自产的「目录变了」帧：命令注册表 / 可选模型 / 权限预设这类**低频**目录。
   *
   * 手机端把这几份按天缓存，平时只在用户主动点开面板时才回源；电脑上真变了之后，缓存会
   * 一直新着、菜单也就一直是旧的。这条帧只说明「哪几类变了」，不带内容 —— 手机收到把对应
   * 缓存标记过期，正开着的面板顺手重拉一次，其余等下次要用时再拉。
   *
   * 信号由 `mobile/catalog-signal.js` 从宿主事件合并而来（一秒内最多一帧），没有轮询；
   * `watch()` 让它在没有手机连着时不排定时器。
   */
  const releaseCatalog = catalogSignal.watch();
  const unsubscribeCatalog = catalogSignal.onBump((event) => {
    if (ac.signal.aborted) return;
    if (!writeFrame({ type: 'device/catalog-changed', kinds: event.kinds, at: event.at })) ac.abort();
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
    // 只补最近变过的那一段：一份上万条的清单若逐条补发，重连就要打上万帧（真机实测 5768 帧、
    // 峰值约 1300 帧/秒），把手机 JS 打满。更早的状态由清单自己带 —— 清单一到手，行就按它重画。
    // `recent()` 是新在前，补发按时间正序发、并保留变化自己的宿主时刻：拿 Date.now() 冒充补发
    // 时刻会让几分钟前的旧 running:true 变成「刚刚确认」，压掉已经收尾的清单，两侧一起卡在进行中。
    for (const entry of sharedStatusSignal.recent({
      windowMs: STATUS_REPLAY_WINDOW_MS, limit: STATUS_REPLAY_LIMIT,
    }).reverse()) {
      if (!await writeFrameAwaiting({
        type: 'device/session-state', sessionId: entry.sessionId, state: entry.status, at: entry.at,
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
  const noteSeenEventId = (eventId) => {
    if (!eventId || seenEventIds.has(eventId)) return false;
    seenEventIds.add(eventId);
    seenEventOrder.push(eventId);
    if (seenEventOrder.length > DEDUP_WINDOW) {
      const evicted = seenEventOrder.shift();
      if (evicted) seenEventIds.delete(evicted);
    }
    return true;
  };
  /**
   * 已跟踪会话集合：清单里的会话都算，不再要求 `running === true` —— 会话跑完（turn/end）之后
   * 才落定或才被手机看见的消息同样要送，这正是「电脑上早就跑完的会话，手机停在首页收不到」
   * 的缺口。
   *
   * 三个来源：接上时信号总线里已有水位的会话（清单还在、正文有更新的那些）、会话摘要
   * （整份 items 或单会话补丁，不看 running）、以及事件本身 —— follow 上真在落
   * turn/start、user/message、assistant/message，就是这条会话被跟踪的直接证据（摘要帧可能
   * 迟到，不能让它决定第一条消息丢不丢）。只有 `session/disposed` 会把会话移出集合。
   */
  const trackedSessionIds = new Set();
  // 设备流覆盖多个会话：工作区目录按会话记，避免相对图片每条消息都查一次 sessions.list。
  const bodyImageCwds = new Map();
  for (const sessionId of Object.keys(sharedSessionSignal.snapshot())) trackedSessionIds.add(sessionId);
  const trackSession = (sessionId) => {
    if (typeof sessionId !== 'string' || !sessionId) return;
    if (trackedSessionIds.has(sessionId)) return;
    trackedSessionIds.add(sessionId);
    while (trackedSessionIds.size > TRACKED_MAX) {
      const oldest = trackedSessionIds.values().next().value;
      if (oldest === undefined || oldest === sessionId) break;
      trackedSessionIds.delete(oldest);
      bodyImageCwds.delete(oldest);
    }
  };
  const noteTrackedSummaries = (rawPayload) => {
    if (!rawPayload || rawPayload.type !== 'session/summary') return;
    if (Array.isArray(rawPayload.items)) {
      for (const item of rawPayload.items) {
        if (item && typeof item.sessionId === 'string') trackSession(item.sessionId);
      }
      return;
    }
    if (typeof rawPayload.sessionId === 'string') trackSession(rawPayload.sessionId);
  };
  const noteTrackedEvent = (rawPayload) => {
    if (!rawPayload || rawPayload.type !== 'session/event') return;
    const sessionId = rawPayload.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) return;
    const kind = rawPayload.event && rawPayload.event.type;
    if (kind === 'session/disposed') {
      trackedSessionIds.delete(sessionId);
      bodyImageCwds.delete(sessionId);
    }
    else if (kind === 'turn/start' || BODY_MESSAGE_TYPES.has(kind)) trackSession(sessionId);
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
  /**
   * 连上就补一段正文缺口。
   *
   * 触发源：这条设备流刚建立（重连也算）。补的范围是每个已跟踪会话「本机记的水位之后」
   * 的那一页落定消息，水位按设备分开记（见 `bodyWatermarksOf`）。
   *
   * 独立任务、不 await 在主循环前面：补发要读历史（可能慢），而这条流的心跳、清单帧、
   * 审批 / 提问帧一个都不能等它。它自己受三道预算管（帧数 / 字节 / 时长，见
   * `BODY_CATCHUP_*`），到点由 `catchUpAc` 中断；被预算截断的会话发一帧
   * `device/session-activity`（本页最新 seq），手机上按 afterSeq 走权威快照补齐。
   *
   * 单帧仍按实时帧的 BODY_MAX_BYTES 上限处理：太大的消息不灌进流里，交给 afterSeq。
   */
  const deviceId = req.__dshRecord && req.__dshRecord.deviceId;
  const bodyWatermarks = bodyWatermarksOf(deviceId);
  // 没有历史接口就无从补（最小假体、被裁过的宿主）：静默跳过，afterSeq 那条路照旧。
  const historyReadable = Boolean(ctx && ctx.apiProxy && ctx.apiProxy.sessions
    && typeof ctx.apiProxy.sessions.history === 'function');
  const catchUpAc = new AbortController();
  const abortCatchUp = () => { try { catchUpAc.abort(); } catch { /* 已中止 */ } };
  ac.signal.addEventListener('abort', abortCatchUp, { once: true });
  // 开场补水位已经失败时 ac 是中止过的，补缺口就别再起一轮读历史。
  if (ac.signal.aborted) abortCatchUp();
  const catchUpTimer = setTimeout(abortCatchUp, BODY_CATCHUP_BUDGET_MS);
  if (catchUpTimer && typeof catchUpTimer.unref === 'function') catchUpTimer.unref();
  let catchUpFrames = 0;
  let catchUpBytes = 0;
  /** 这一帧告诉 App「这个会话还有更多」：水位涨了它就按 afterSeq 去拉，不依赖新帧类型。 */
  const signalBodyMore = (sessionId, newestSeq) => {
    const delivered = bodyWatermarks.get(sessionId) || 0;
    const seq = Math.max(Number(newestSeq) || 0, sharedSessionSignal.peek(sessionId) || 0);
    if (!(seq > delivered)) return;
    if (!writeFrame({ type: 'device/session-activity', sessionId, seq, at: Date.now() })) ac.abort();
  };
  const writeCatchUpBody = async (sessionId, frame) => {
    const envelope = {
      type: 'device/event',
      version: 1,
      eventId: `${sessionId}:${frame.seq}`,
      sessionId,
      payload: frame,
    };
    // 实时循环可能已经写入同一 eventId：写之前再查一次，避免同一条消息因补缺口与实时交界推两遍。
    if (seenEventIds.has(envelope.eventId)) return 0;
    const bytes = Buffer.byteLength(JSON.stringify(envelope), 'utf8');
    const sent = writeSse(res, envelope, null, sealFrame);
    if (!sent.ok) return null;
    noteSeenEventId(envelope.eventId);
    if (sent.needDrain && !(await waitForDrain(res, catchUpAc.signal))) return null;
    framesSent += 1;
    noteBodyDelivered(deviceId, sessionId, frame.seq);
    return bytes;
  };
  const catchUpBodyFrames = async () => {
    if (!historyReadable) return;
    const deadline = Date.now() + BODY_CATCHUP_BUDGET_MS;
    const tracked = Object.keys(sharedSessionSignal.snapshot());
    for (const sessionId of tracked) {
      if (catchUpAc.signal.aborted) return;
      if (catchUpFrames >= BODY_CATCHUP_MAX_FRAMES || catchUpBytes >= BODY_CATCHUP_MAX_BYTES) return;
      const afterSeq = bodyWatermarks.get(sessionId) || 0;
      // 水位已经追平这条会话已知的最新一条：没有缺口可补，连历史都不必读。
      const knownSeq = sharedSessionSignal.peek(sessionId) || 0;
      if (knownSeq > 0 && knownSeq <= afterSeq) continue;
      let page;
      try {
        page = await readBodyCatchUpPage(ctx, sessionId, afterSeq, catchUpAc.signal);
      } catch (error) {
        // 单个会话读不到历史不该影响别的会话，更不该影响这条流；App 还有 afterSeq 那条路。
        if (!catchUpAc.signal.aborted) logDeviceStream(`body catch-up failed (${sessionId})`, error);
        continue;
      }
      if (catchUpAc.signal.aborted) return;
      // 这一页和本机水位之间断了一截：整页都不发，免得把水位推过缺口、留下永远补不回的洞。
      // 只发一帧水位信号，手机按 afterSeq 把整段（含这一页）一次拉齐。
      if (page.gapBefore) {
        signalBodyMore(sessionId, page.newestSeq);
        continue;
      }
      let truncated = false;
      for (const frame of page.frames) {
        if (catchUpAc.signal.aborted) return;
        if (catchUpFrames >= BODY_CATCHUP_MAX_FRAMES
          || catchUpBytes >= BODY_CATCHUP_MAX_BYTES
          || Date.now() >= deadline) {
          truncated = true;
          break;
        }
        if (Buffer.byteLength(JSON.stringify(frame), 'utf8') > BODY_MAX_BYTES) {
          // 单帧超限与实时帧同一个取舍：这种大消息让手机照旧按 afterSeq 拉权威快照。
          truncated = true;
          continue;
        }
        const bytes = await writeCatchUpBody(sessionId, frame);
        if (bytes === null) return;
        catchUpFrames += 1;
        catchUpBytes += bytes;
      }
      if (truncated) signalBodyMore(sessionId, page.newestSeq);
    }
  };
  const catchUpDone = catchUpBodyFrames().catch((error) => {
    if (!catchUpAc.signal.aborted) logDeviceStream('body catch-up threw', error);
  });
  // 「客户端走了」与「循环正常结束」必须分开：前者不该再写日志说流被关，后者要留痕，
  // 否则「连着却一帧不发」在宿主日志里查不出是哪种。
  let clientGone = false;
  let loopEnded = false;
  try {
    for await (const frame of mergeHostAndMux(ctx, ac.signal)) {
      const rawPayload = frame && frame.payload;
      if (!rawPayload || typeof rawPayload !== 'object') continue;
      // 清单快照先吃这一帧：它不依赖去重窗口，重复补发不会改变结果；对不上的帧会把快照
      // 标失效，下一次 /sessions 退回全量。放在转发之前，手机收帧与本地维护同一时刻发生。
      applySessionListEvent(ctx, rawPayload);
      // 跟踪集合要先于去重更新：同一份摘要重放不该把已经记下的会话弄丢。
      noteTrackedSummaries(rawPayload);
      let bodyFrame = null;
      if (rawPayload.type === 'session/event') {
        const ev = rawPayload.event;
        noteTrackedEvent(rawPayload);
        if (ev && BODY_MESSAGE_TYPES.has(ev.type)) {
          const bodySessionId = typeof rawPayload.sessionId === 'string' ? rawPayload.sessionId : '';
          const imageBudget = createTextImageBudget();
          if (bodyImageCwds.has(bodySessionId)) imageBudget.cwd = bodyImageCwds.get(bodySessionId);
          const resolvedEvent = await resolveEventAttachments(ctx, bodySessionId, ev, { referencesOnly: true, budget: imageBudget });
          if (bodySessionId && imageBudget.cwd !== undefined) bodyImageCwds.set(bodySessionId, imageBudget.cwd);
          const seed = bodyFrameFromEvent({ ...rawPayload, event: resolvedEvent });
          // sessionId/seq/ts 全由现成钩子取；delta 按与 App 对齐的口径换成完整事件信封 ——
          // App 拿它直接喂 messageFromEvent（要 ev.type 判消息类型、ev.seq 做水位）。
          if (seed) bodyFrame = { ...seed, delta: resolvedEvent };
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
        if (!noteSeenEventId(eventId)) continue;
      }
      if (bodyFrame) {
        const bodySessionId = typeof bodyFrame.sessionId === 'string' ? bodyFrame.sessionId : '';
        if (trackedSessionIds.has(bodySessionId) && allowBodyFrame(bodyFrame, bodySessionId, Date.now())) {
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
          // 只有真写出去的帧才前移水位：被节流 / 带宽闸挡掉的那些，下次连上还要补。
          noteBodyDelivered(deviceId, bodySessionId, bodyFrame.seq);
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
  // 补缺口任务可能还停在读历史那一半：先掐掉它的预算计时与信号，写出去的帧由 writeSse
  // 自己按 res.writableEnded 收口，不在这里等一次可能很慢的历史读取。
  clearTimeout(catchUpTimer);
  ac.signal.removeEventListener('abort', abortCatchUp);
  abortCatchUp();
  void catchUpDone;
  unsubscribeSignal();
  unsubscribeWorkspaces();
  unsubscribeActivity();
  unsubscribeStatus();
  unsubscribeCatalog();
  releaseCatalog();
  releaseSignal();
  try {
    if (!res.writableEnded) {
      res.end();
      logDeviceStream(`stream closed (loopEnded=${loopEnded}, aborted=${ac.signal.aborted}, clientGone=${clientGone}, clientClosed=${clientClosed}, frames=${framesSent})`, null);
    }
  } catch (error) {
    logDeviceStream('stream end failed', error);
  }
}

module.exports = { handleDeviceStream, listRelevantPayload, lightPayload, HEARTBEAT_MS };
