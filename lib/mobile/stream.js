// 转发会话事件并统一处理实时、合帧和回放写入的背压与取消。
// 设备级正文帧的取数钩子（bodyFrameFromEvent / runningSessionIdsOf / readBodyCatchUpPage）
// 在文件末尾：前两个是纯函数，第三个读一次会话历史，都不接进这条流。
'use strict';

/**
 * 响应声明心跳周期，首帧尚未到达也能按约定检测失活。
 * dsh-mobile 流式：SSE 转发目标会话的增量事件。
 *
 * 只转发目标会话的帧，每 15s 一行注释 + 一帧 `session/heartbeat`。心跳不能省：注释只是保活，
 * 「流被正常收尾」在 App 看来和「还开着」一样，需要一个自己数得到的活口；心跳不带 seq、不进缓存。
 *
 * 重连带 `Last-Event-ID: <sessionId>:<seq>`（或 `lastSeq`），先回放 `seq > lastSeq` 再接实时流
 * 并按 seq 去重，超窗的缺口让客户端拉权威快照；工作流卡开流时整份重发，回放漏掉的折回直播树。
 *
 * 失败必须经 logStream 留痕（守卫钉字面量），收尾一定给 `session/resync-required`；keepAlive
 * 要 unref。草稿增量 200ms 合并、填充窗口 250ms；过程明细不下发（见 `wire-cut.js`）；交付声明
 * 补 size / mtime 预算 400ms，超时发未补版本。
 */

const { sendJson } = require('../shared/http-util');
const e2ee = require('../shared/e2ee');
const { headerOf, wrapper, signedPath } = require('../shared/e2ee-request');
const { ACCEPT_ENC_HEADER, compressPlain } = require('../shared/e2ee-plain');
const {
  writeSse: sharedWriteSse,
  waitForDrain,
  ssePadding,
  shedWithoutSeq,
  flushFrameBatch,
} = require('../shared/sse-write.js');
const { resolveEventAttachments } = require('./sessions.js');
const { createTextImageBudget } = require('./local-images.js');
const { callSessions } = require('./rpc.js');
const { unwrap } = require('./envelope.js');
const { normalizeJobs } = require('./jobs.js');
const { recoverTranslations } = require('./host-bridge/shims.js');
const { TRANSLATION_EVENT, translationEnabled, validTranslation, noteTranslation, noteTranslations, translateEvent, carryTranslation } = require('./agy-translation.cjs');
const { cutEvent, cutAssistantEvent, createToolNameIndex } = require('./wire-cut.js');
const { createQuestionReplyTracker } = require('./question-reply.js');
const { createPresentedStats } = require('./presented-file-stats.js');
const { noteLiveEvent, drainLiveSteps, liveStepsOf, liveStepsTurnOf, liveTurnFactsOf, drainLiveTurnFacts, seedLiveTurnFacts, claimLiveWriter, releaseLiveWriter, attachLiveSteps, broadcastLiveSteps } = require('./live-steps.js');
// 2026-12-01：冷开一条正在跑的会话，内存直播副本丢了就从历史事件重建步骤快照。
const { readTurnEvents } = require('./session-changes.js');
const { foldTurnFacts, turnFactsSnapshot } = require('./turn-facts.js');
const { noteWorkflowEvent, abandonWorkflowLive, workflowRunsOf } = require('./workflow-live.js');
const approvals = require('./approvals.js');
const questions = require('./questions.js');
const streamRegistry = require('./stream-registry.js');
const { credentialsEntry } = require('../shared/credentials-entry.js');
const { viaChannel } = require('../shared/via-header');

// Android React Native's XHR may buffer tiny chunked responses until its
// internal progress threshold. Keep each window of records padded past that
// threshold so onprogress exposes them promptly; the padding is an SSE comment
// and is ignored by clients.
const SSE_FLUSH_PADDING_BYTES = 2048;
/**
 * 草稿增量的补齐窗口。
 *
 * **只对 `assistant/chunk` 生效**：一次流式回复每秒有几十条增量，每条都补 2048 字节
 * 等于把正文放大十几倍，而这些字节两条腿（宿主→中转、中转→手机）都是实打实要走的。
 * 按 120ms 一个窗口补齐，界面出字节奏不变（客户端本来就攒够一个阈值才渲染一次）。
 * 带 seq 的事件、审批卡、排队/任务帧、心跳照旧补满整份 —— 它们慢一拍就是「消息不落地」
 * 「卡不出现」。实现见 lib/shared/sse-write.js 的 takePadding。
 */
const SSE_PAD_MIN_INTERVAL_MS = 120;
const REPLAY_WINDOW = 3000; // 断线补偿回放的最大事件数

/**
 * 一次断线重放最多灌多少字节。
 *
 * `REPLAY_WINDOW` 按事件条数限量，挡不住「几百条事件、每个都带大附件」的会话：实测有
 * 一条会话单次重放 36MB，同一个游标被反复重放一天烧掉 450MB。到了这条线就不补了，
 * 改成让客户端去按页拉权威历史 —— 那条路一页两百条、实测几十 KB，便宜一个数量级。
 */
const REPLAY_MAX_BYTES = 512 * 1024;

/**
 * 缺口超过这个跨度就干脆不回放。
 *
 * 客户端落后得这么远时，把窗口整个灌过去再让它去拉历史，等于同一段内容走了两遍
 * （App 收到 resync 帧本来就会做一次全量 authoritative 拉取）。这个值远小于
 * `REPLAY_WINDOW`：只补「刚刚断线这几下」的缺口，剩下的交给分页历史。
 */
const REPLAY_MAX_GAP = 200;

/**
 * 草稿增量的合并窗口。
 *
 * 这条流的流量有一多半是「每来一个 token 写一帧」的固定成本：一帧正文三十来个字节，线上
 * 的 SSE 头 + 稳定 id + 加密信封要两三百字节。同一步里同一块的增量可以合并 —— 客户端就是
 * 按块序号累积、文本按拼接处理，所以攒一小段时间再发一次，内容一个字不少。
 *
 * 200ms 是一次渲染周期的一点几倍：再久，正文出字就会一跳一跳；攒到 DRAFT_FLUSH_BYTES
 * 提前发，避免一次写出去几千字节被 RN 的 XHR 一口吞下。
 */
const DRAFT_FLUSH_MS = 200;
const DRAFT_FLUSH_BYTES = 1024;
/**
 * 可合并的增量类型。
 *
 * 文本按块序号拼接；工具参数增量也在这里并，但它的参数正文不下发（见 wire-cut.js），并帧
 * 只为把「有工具开始了」那一串帧按规定窗口压成一条。别因为参数是空的就把这类帧整条丢掉：
 * App 靠它建流式工具块、靠 `id` 与 tool/result 的 callId 配对。
 */
const MERGEABLE_CHUNK_TYPES = new Set(['text-delta', 'tool-call-delta']);

/**
 * 草稿填充的窗口（覆盖 `SSE_PAD_MIN_INTERVAL_MS`，只给草稿用）。
 *
 * 填充的唯一理由是让安卓 RN 的 XHR 越过进度阈值尽快吐字节；它按窗口补，所以流量等于
 * 「2048 / 窗口」—— 120ms 就是 16KB/s 的底线，与正文多少无关。合并成 200ms 一帧之后，
 * 窗口放到 250ms：每帧本身就带一两百字节正文，补到 2048 仍是 4 拍/秒的出字节奏，
 * 底线降到 8KB/s。
 */
const DRAFT_PAD_INTERVAL_MS = 250;

/**
 * keepalive 节奏，同时也是 `session/heartbeat` 的间隔。
 *
 * 必须与 App 的 `STREAM_HEARTBEAT_MS` 一致（`app/src/services/viewmodels/stream-liveness.ts`，
 * 由 `test/stream-liveness.test.cjs` 的跨仓断言钉着）。
 */
const HEARTBEAT_MS = 15_000;

/** 每条流一个自增号，用来在同一会话的多条流之间认一个「写入者」（见 live-steps 的写入者一节）。 */
let liveWriterSeq = 0;

/**
 * 可回答的审批请求帧类型。宿主 apiProxy 的 `requestedFrame()` 发的是 mux 帧
 * `approval/requested`（`rpcId` 在帧级、`approvalId` 在 payload）；会话事件
 * `approval/asked` 只是同一件事的持久化形态，且**不带** rpcId。
 *
 * 两种形态都必须把帧级 rpcId 透给客户端：`/approval/respond` 的 rpcId 是宿主
 * `pendingApprovals` 表的键，用 approvalId 冒充它会被判 `not-pending` 并回 409
 * 「该审批已完成或不可回答」。旧实现只给 `approval/asked` 合入 rpcId，而宿主
 * 实际发的是 `approval/requested` —— 于是 App 拿到的审批帧永远没有 rpcId。
 */
const ANSWERABLE_APPROVAL_TYPES = new Set(['approval/requested', 'approval/asked']);

/**
 * 诊断日志。这条流过去把三处失败都静默吞掉（keepalive 写失败、mux 循环抛错、
 * res.end 失败），于是「preamble 之后既不产出也不终止」这种状态在宿主侧没有任何
 * 痕迹，只能靠 relay/nginx 侧反推。任何一条异常路径都必须留下可 grep 的行。
 */
function logStream(sessionId, message, error) {
  const detail = error instanceof Error ? (error.stack || error.message) : (error == null ? '' : String(error));
  try {
    process.stderr.write(`[dsh-mobile-plugin] session/stream ${sessionId} ${message}${detail ? `: ${detail}` : ''}\n`);
  } catch { /* ignore */ }
}

/**
 * 这一帧是不是「流式回复里的草稿增量」——唯一可以按窗口补齐的那一类。
 *
 * 判据与丢帧口径同源：没有 seq 的 `assistant/chunk` 是草稿，同一轮收尾的
 * `assistant/message` 带完整正文、重连回放也能补齐；所以把它按窗口补齐最坏只是慢一拍，
 * 而其它帧慢一拍就可能表现为「消息不落地」「审批卡不出现」。
 */
function isStreamDraft(payload) {
  if (!payload) return false;
  // 实时帧写的是内层事件（`{type:'assistant/chunk', data}`），回放路径偶尔仍带一层
  // `session/event` 外壳，两种形状都认。
  const type = payload.type === 'session/event' && payload.event ? payload.event.type : payload.type;
  return type === 'assistant/chunk';
}

/**
 * 这一轮的收尾是不是「被撇下」（用户中断 / 分叉）：那种轮次的工作流记录再也不会长，
 * 没写 run-end 的运行要就地落成被撇下（口径同历史的 `abandonedRunIds`）。
 */
function abandonedTurnEnd(event) {
  const reason = event && event.data && event.data.reason;
  const kind = reason && reason.kind;
  return kind === 'interrupted' || kind === 'forked';
}

/**
 * 写一条 SSE 记录（策略声明，实现见 `lib/shared/sse-write.js`）。
 *
 * 软水位只丢**没有 seq** 的增量（`assistant/chunk` 可丢，收尾的 `assistant/message` 带完整正文且
 * 有 seq，重连回放能补齐）；草稿增量与成批回放按 120ms 窗口补到 2048 字节以上，其余帧补满整份，
 * 让 RN 的 XHR 尽快吐出来。
 *
 * `options.burst` = 成批灌入（断线回放）：逐条补满分摊到一次重连就是几 MB 白字节（实测 903 帧回放
 * 共 2.06MB，约 1.85MB 是注释）；窗口仍保证每 120ms 至少一窗 2048 字节，且第一条记录总落在空窗口
 * 拿整份填充，重连后立刻出内容。实时流「带 seq 的帧补满整份」的理由在成批灌入里不成立，别抄到回放。
 * @returns `ok:false` 收尾，`shed:true` 该增量帧被丢、连接还活着，`needDrain:true` 先 await 一次 drain。
 */
function writeSse(res, payload, frame, options = {}) {
  // 两条路走窗口补齐：可丢弃的草稿增量，与成批灌入的回放（见上面 options.burst）。
  // 其余帧一律补满整份 —— 带 seq 的事件、审批卡、排队/任务帧、心跳是一次回复里真正
  // 要落地的东西，宁可多花 2KB 也不让它们卡在客户端的缓冲里等下一次写入。
  return sharedWriteSse(res, payload, {
    frame,
    ...(options.burst === true
      ? { paddingBytes: SSE_FLUSH_PADDING_BYTES, padEveryMs: SSE_PAD_MIN_INTERVAL_MS }
      : isStreamDraft(payload)
        // 草稿已经按 200ms 合并过，窗口放到 250ms：出字仍是 4 拍/秒，底线从 16KB/s 降到 8KB/s。
        ? { paddingBytes: SSE_FLUSH_PADDING_BYTES, padEveryMs: DRAFT_PAD_INTERVAL_MS }
        : { padding: ssePadding(SSE_FLUSH_PADDING_BYTES) }),
    // 审批帧没有 seq，按默认口径会在软水位上被丢掉（见上面那条策略）。但它是「人工决策
    // 的入口」不是草稿：丢一张，手机就再也看不到那张卡（软水位只在客户端跟不上时到，
    // 回放也不覆盖这一段）。它一次审批也就一两帧，不是撑爆写队列的那类帧。
    // 心跳同理必须保住：丢了它，App 会把一条健康的流判成死链（见 isLivenessHeartbeat）。
    shedWhenBuffered: (value) => !isApprovalPayload(value) && !isLivenessHeartbeat(value) && value?.type !== 'session/turn-facts' && shedWithoutSeq(value),
    // 协议 v2：每帧一条独立密文（§8.3(5)）。封装器由开流那一处给 —— 它才知道这条流的
    // 请求 ts / nonce 与帧序号（AAD 要绑这三样）。
    sealFrame: typeof options.sealFrame === 'function' ? options.sealFrame : null,
    batch: res.__dshFrameBatch === true,
    onBatchResult: res.__dshBatchResult,
  });
}

/**
 * 审批卡与它的结算帧，外加提问卡与它的结算帧：都是「人工决策的入口」，一次就一两帧，
 * 不是撑爆写队列的那类增量，按软水位丢掉就再也补不回来（回放不覆盖这一段）。
 */
function isApprovalPayload(payload) {
  const type = payload && payload.type;
  return type === 'approval/requested' || type === 'approval/resolved'
    || type === 'question/requested' || type === 'question/resolved';
}

/**
 * 这一帧是「App 用来数活口」的心跳，不是聊天内容。
 *
 * 它走和正文一样的 writeSse（所以同样受背压闸门管），但**必须**在软水位上被保住：
 * 心跳被丢掉就等于这条流没说话，App 会在 35s 后把一条完全健康的连接判死并重连 ——
 * 那是比「丢一张草稿」贵得多的代价。它一帧一百多字节，不是撑爆写队列的那类帧。
 *
 * 它不带 seq，所以**绝不能**推进 `lastDeliveredSeq`（那会让回放跳过一个真事件）。
 */
function isLivenessHeartbeat(payload) {
  return Boolean(payload) && payload.type === 'session/heartbeat';
}

/**
 * 解析断线续传位置：
 *  - `Last-Event-ID: <sessionId>:<seq>`（标准 SSE 头）；
 *  - 或查询参数 `lastSeq=<seq>`。
 * 返回安全非负整数 seq，缺失/非法返回 null。
 */
function parseResumeSeq(req, sessionId) {
  const header = req?.headers?.['last-event-id'];
  if (typeof header === 'string' && header) {
    // 只认 `<sessionId>:<seq>` 形式，防止别的 `id:` 误判。
    const m = /^(?:[^:]*):([0-9]+)$/.exec(header.trim());
    if (m && header.trim().slice(0,header.trim().lastIndexOf(':')) === sessionId) {
      const seq = Number(m[1]);
      if (Number.isSafeInteger(seq) && seq >= 0) return seq;
    }
  }
  const lastSeq = new URL(req.url, 'http://x').searchParams.get('lastSeq');
  if (lastSeq !== null && lastSeq !== '') {
    const seq = Number(lastSeq);
    if (Number.isSafeInteger(seq) && seq >= 0) return seq;
  }
  return null;
}

/**
 * GET /api/mobile/v1/session/stream?sessionId=…&lastSeq=…（token）：SSE 订阅宿主事件流，只转发目标会话的 `session/event` 帧。
 */
/**
 * 造这条流的帧封装器（§8.3(5)）：AAD 绑「路径 + 请求的 ts/nonce + 帧序号」，前三个把帧钉死在这
 * 条流上（别的流、上一次连接都塞不进来），帧序号再挡住「把上一段流的帧插到这一段里」，顺带让
 * 客户端能发现丢帧。帧序号从 1 起、宿主自己数、不进明文。
 *
 * 逐帧也先压再封（`x-dsh-accept-enc` 带 `g` 时）：带完整正文的 `assistant/message` 常常几十 KB、
 * 中文草稿也压得很动，而每帧压一次的开销远小于省下的字节；小于 1KB 的帧不压，信封逐字节不变。
 */
function createFrameSealer(req) {
  const opened = req && req.__dshE2ee;
  if (!opened || !opened.keys || !opened.req) return null;
  const { keys, req: request } = opened;
  const path = signedPath(req);
  const acceptEnc = headerOf(req, ACCEPT_ENC_HEADER);
  let seq = 0;
  return (payload) => {
    seq += 1;
    const { payload: plain, z } = compressPlain(Buffer.from(JSON.stringify(payload), 'utf8'), acceptEnc);
    const sealed = e2ee.seal(keys.down, plain, e2ee.sseAad(path, request.ts, request.nonce, seq));
    return wrapper(sealed, z);
  };
}

/** 草稿增量的合并键：同一步、同一块、同一类型才可并。 */
function chunkKeyOf(event) {
  const data = event && event.data;
  const chunk = data && data.chunk;
  if (!chunk || typeof chunk.index !== 'number') return null;
  return `${data.turn}:${data.step}:${chunk.index}:${chunk.type}`;
}

/**
 * 把后到的增量并进已经攒着的那一帧。
 *
 * 只并「客户端按块序号累积」的两类：文本（拼接 `text`）与工具参数（正文不下发，并只为省帧）。
 * 其余类型（block-start/end、协议 v2 的其它通知）一律不并 —— 它们带着语义边界，
 * 合并等于把边界抹掉。
 */
function mergeDraft(into, from) {
  const a = into && into.data && into.data.chunk;
  const b = from && from.data && from.data.chunk;
  if (!a || !b || a.type !== b.type) return null;
  if (a.type === 'text-delta') {
    if (typeof a.text !== 'string' || typeof b.text !== 'string') return null;
    return { ...into, time: from.time, data: { ...into.data, chunk: { ...a, text: a.text + b.text } } };
  }
  if (a.type === 'tool-call-delta') {
    // 参数正文已经被 wire-cut.js 那条规则丢掉了，这一帧只剩身份字段，带上后一帧的时间即可。
    return { ...into, time: from.time, data: { ...into.data, chunk: a } };
  }
  return null;
}

/**
 * 草稿缓冲区：把 200ms 内的同类增量并成一帧再写出去。
 *
 * 两条必须守住的语义：
 *  - **顺序**：任何非草稿帧写之前都要 `flushAll()`，否则「攒着的正文」会跑到收尾的
 *    `assistant/message` 后面，界面先把整段画好、又把草稿补一遍；
 *  - **不丢**：收尾（正常结束 / 客户端断开 / 硬水位）都要先把攒着的写完，再 res.end。
 *    合并出来的帧仍然是「可丢的草稿」（没有 seq），软水位照旧能 shed 它。
 */
function createDraftBuffer({ push }) {
  const pending = [];
  const byKey = new Map();
  let timer = null;
  let running = null;
  let closed = false;

  const bufferedBytes = () => pending.reduce((sum, item) => sum + item.bytes, 0);
  const stopTimer = () => { if (timer) { clearTimeout(timer); timer = null; } };

  const drain = async () => {
    stopTimer();
    while (pending.length && !closed) {
      const item = pending.shift();
      if (item.key !== null) byKey.delete(item.key);
      if (await push(item.event, item.frame) === 'closed') {
        closed = true;
        pending.length = 0;
        byKey.clear();
      }
    }
  };

  const schedule = () => {
    if (timer || running || !pending.length || closed) return;
    timer = setTimeout(() => { timer = null; void flush(); }, DRAFT_FLUSH_MS);
    if (typeof timer.unref === 'function') timer.unref();
  };

  function flush() {
    if (running) return running;
    running = drain().finally(() => {
      running = null;
      if (pending.length && !closed) schedule();
    });
    return running;
  }

  /** 把攒着的全部写完（写的过程中新攒进来的也写掉），供「非草稿帧要出去」时调用。 */
  const flushAll = async () => {
    while (!closed && (pending.length || running)) await flush();
  };

  const accept = (event, frame) => {
    const key = chunkKeyOf(event);
    const existing = key === null ? null : byKey.get(key);
    if (existing) {
      const merged = mergeDraft(existing.event, event);
      if (merged) {
        existing.event = merged;
        existing.frame = frame;
        existing.bytes = Buffer.byteLength(JSON.stringify(merged), 'utf8');
        return Promise.resolve();
      }
    }
    const item = { key, event, frame, bytes: Buffer.byteLength(JSON.stringify(event), 'utf8') };
    pending.push(item);
    if (key !== null) byKey.set(key, item);
    if (bufferedBytes() >= DRAFT_FLUSH_BYTES) return flush();
    schedule();
    return Promise.resolve();
  };

  return { accept, flush, flushAll, isClosed: () => closed };
}

async function handleStream(ctx, req, res) {
  const url = new URL(req.url, 'http://x');
  const sessionId = url.searchParams.get('sessionId');
  if (!sessionId) return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '缺少 sessionId' } });
  // 子会话地址：App 打开子会话的流时带上父会话与模式（见 app/src/sse.ts 的
  // openSessionStream 传参）。缺这两个字段就是普通会话，与历史那条同一套判定。
  // 合帧：只有 App 在流地址上带 `frameBatch=1` 才启用（老 App 不带，行为一字不变）。
  // 合帧把一串 `assistant/chunk` 并成一帧，省掉逐帧的加密、写套接字与客户端逐帧解析。
  const frameBatch = url.searchParams.get('frameBatch') === '1';
  const parentSessionId = url.searchParams.get('parentSessionId');
  const mode = url.searchParams.get('mode');
  const streamAddress = typeof parentSessionId === 'string' && parentSessionId
    ? { sessionId, parentSessionId, ...(mode === 'one-shot' || mode === 'continuable' ? { mode } : {}) }
    : { sessionId };
  // 协议 v2：这条流要逐帧封装。`req.__dshE2ee` 由 `createGuarded` 在解封请求时挂上。
  // **要在 writeHead 之前算**：`X-Dsh-Proto: 2` 只能在头发出去之前声明，写过头再
  // `setHeader` 是无效的（Node 会静默忽略），客户端就永远不知道帧是信封。
  const sealFrame = createFrameSealer(req);
  // 这条连接要不要合帧：`writeSse` 是文件级函数，挂在响应对象上比穿一串参数稳。
  if (frameBatch) res.__dshFrameBatch = true;
  const head = {
    'content-type': 'text/event-stream; charset=utf-8',
    'x-dsh-heartbeat-ms': String(HEARTBEAT_MS),
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    'content-encoding': 'identity',
    ...(sealFrame ? { 'x-dsh-proto': '2' } : {}),
  };
  try {
    res.writeHead(200, head);
  } catch (error) { logStream(sessionId, 'writeHead failed', error); return; }
  res.write(': connected\n\n');
  const ac = new AbortController();
  let batchDrain = null;
  res.__dshBatchResult = (sent) => {
    if (!sent.ok) { ac.abort(); try { res.end(); } catch { /* 已关闭 */ } return; }
    if (sent.needDrain && !batchDrain) {
      batchDrain = res.__dshBatchDrain = waitForDrain(res, ac.signal).then((drained) => {
        batchDrain = res.__dshBatchDrain = null;
        if (!drained) { ac.abort(); try { res.end(); } catch { /* 已关闭 */ } }
        return drained;
      });
    }
  };
  // 按设备登记这条流：吊销时宿主主动断它（§3.3）。没有这一步，被踢的手机还能继续
  // 收消息，直到它自己重连 —— 「单台吊销」就只生效了一半。
  const untrack = streamRegistry.track(req.__dshRecord && req.__dshRecord.deviceId, res, req.__dshRecord?.instanceId);
  // 与设备级流同一口径：单独记「是不是响应先关的」，收尾日志里才分得清谁先动的手。
  let clientClosed = false;
  res.on('close', () => { clientClosed = true; untrack(); ac.abort(); });
  // 与设备级流（mobile/events.js）对齐：写坏掉的连接不该让 'error' 在 res 上无人接住
  // 而变成未捕获异常，那时 aborted 仍是 false，收尾分支会以为客户端还在、白写一帧 resync。
  res.on('error', () => { clientClosed = true; ac.abort(); });

  const keepAlive = setInterval(() => {
    // 开着流但没轮询的会话也要算「在线」（§3.4）：只靠请求命中来记「最近连接」的话，
    // 一条长对话流开着、列表不轮询，面板上那台设备会被误判成离线。
    if (req.__dshRecord) {
      try { credentialsEntry().touch(req.__dshRecord, { channel: viaChannel(req) }); } catch { /* 记账失败不影响流 */ }
    }
    try {
      res.write(': keepalive\n\n');
    } catch (error) {
      // 写失败 = 客户端已经不在了。旧实现把它吞掉，interval 继续空转，连接既不
      // 产出也不终止；这里立刻收尾，别把它留在 relay 的 pending 里等超时。
      logStream(sessionId, 'keepalive write failed', error);
      clearInterval(keepAlive);
      ac.abort();
      try { res.end(); } catch { /* ignore */ }
      return;
    }
    // 注释行客户端看不见，所以每一拍再补一帧数据心跳：App 靠「最近真的收到过帧」判断
    // 这条流还在说话（见 app 侧 services/viewmodels/stream-liveness.ts）。写不出去同样
    // 说明客户端已经不在，按上面那条路径收尾。
    if (!writeSse(res, { type: 'session/heartbeat', sessionId, at: Date.now() }, null, { sealFrame }).ok) {
      logStream(sessionId, 'heartbeat write failed', null);
      clearInterval(keepAlive);
      ac.abort();
      try { res.end(); } catch { /* ignore */ }
    }
  }, HEARTBEAT_MS);
  // 定时器不该拖住进程退出：宿主/worker 关停时若这条 SSE 还挂着，事件循环会被它按在
  // 15s 一拍上，收尾要等到下一次 tick 才发生（lib/sidecar-facade-worker.cjs 的
  // shutdown 就是这么做的）。测试里的 setInterval 桩没有 unref，所以先判类型。
  if (keepAlive && typeof keepAlive.unref === 'function') keepAlive.unref();

  // 审批卡由审批桥在帧循环之外推进这条连接：宿主那半条通道（`approval/request` 钩子）
  // 跟 mux 帧流没关系，见 mobile/approvals.js。接入时它会把仍然可作答的卡补发一遍。
  const detachApprovals = approvals.attachSession(sessionId, (frame) => {
    writeSse(res, frame, { payload: frame }, { sealFrame });
  });
  // 提问卡同理（见 mobile/questions.js）：`user-questions/request` 钩子与 mux 帧流无关。
  const detachQuestions = questions.attachSession(sessionId, (frame) => {
    writeSse(res, frame, { payload: frame }, { sealFrame });
  });

  const resumeSeq = parseResumeSeq(req, sessionId);
  // 已交付的 seq 水位：从续传位置开始，重连时先回放、后接入实时流，并用它去重。
  let lastDeliveredSeq = resumeSeq != null ? resumeSeq : 0;
  // 「客户端已经走了」与「mux 循环正常结束」必须分开：前者不必再回写 resync，
  // 后者必须回写，否则客户端会把一次静默断流当成正常状态一直等下去。
  let clientGone = false;
  let loopEnded = false;
  // 本机路径图片的内联预算：**一条流共用一份**，与历史那一页共用一份同口径。
  // 此前实时帧是每帧一预算，一条消息里几张截图就能把几百 KB 到几 MB 的 base64 推过去。
  const imageBudget = createTextImageBudget();
  // 过程明细的减法（wire-cut.js）与它要的工具名索引：整条流共用一份，回放与实时帧都往里吸。
  const toolNames = createToolNameIndex();
  // 问答派生：`ask_user_question` 的调用与结果在减法之前先过一遍，折出「问 + 答」行推给手机
  // （见 question-reply.js）。回放与实时帧共用同一份，断线续传也能把这一行补回来。
  const questionReplies = createQuestionReplyTracker();
  /**
   * 跑着那一轮的过程清单一发（`session/live-steps`）。
   *
   * `full: true` = 「到此刻为止跑过哪几步」的全量快照（开流那一刻补发：中途进一条正在跑的
   * 会话、断线重连都靠它）；`full: false` = 一次增量（新的一步，或某一步的状态变了），App
   * 按 `key` 替换。**不带 seq**：它不是会话事件，不参与序门与水位（口径同 `session/queue`）。
   * 一行摘要由电脑算好 —— 推理全文与工具参数都不上线路（见 wire-cut.js）。
   */
  const writeLiveSteps = (steps, full, frameArg, turn) => {
    if (!Array.isArray(steps)) return;
    writeSse(res, { type: 'session/live-steps', sessionId, full, turn: typeof turn === 'number' ? turn : null, steps }, frameArg, { sealFrame });
  };

  // 同一会话的每一条流都在这张表里：写入者算出增量后广播一份，只读的那几条也就能跟着更新
  // 「过程 · 已跑 N 步」（见 live-steps 的广播一节）。这条流自己那份由写入者就地写，不重复。
  const liveSink = (frame) => {
    writeSse(res, frame, null, { sealFrame });
  };
  const detachLiveSteps = attachLiveSteps(ctx, sessionId, liveSink);

  // 交付声明（`deliverables/presented`）那一帧补 size/mtime：宿主追加这条事件时只带
  // `{turn, callId, files:[{path, description?}]}`，而手机要画「1.2 MB · 今天 14:32」。
  // **一条流一份**（同一帧重发不重复 stat），见 presented-file-stats.js。
  const presentedStats = createPresentedStats(ctx, sessionId);

  // 同一会话只认一个写入者：这条流先认领写入权，认不到就当只读（另一条流已经在往直播副本里
  // 写）。多开一屏 / 重连时旧连接还没断干净，都会让同一段推理被接两遍（见 live-steps 的
  // 写入者）。认领在开流时做，收尾时释放，让下一个连进来的流接棒。
  const liveWriterId = `stream-${++liveWriterSeq}`;
  claimLiveWriter(ctx, sessionId, liveWriterId);

  const nativeTail = req.__dshRecord?.deviceId && !parentSessionId && !mode &&
    ctx[Symbol.for('dsh-mobile-plugin.codex-desktop.live-tail-v1')];
  let releaseDesktopTail;
  try {
    // **先开实时流、再回放**：之前是先 replay 再 mux，两步之间的 follow 还没订阅，
    // 这段时间发生的事件既不在 replay 快照里、也不在实时流里，只能等下一次重连补。
    // 现在先让 mux 把 follow 订阅建立起来（第一帧在 `firstFrame` 里等着，尚未消费），
    // 再回放 history；回放与 follow 的重叠由 `seq <= lastDeliveredSeq` 去重。
    // 注意：payload 里带 sessionId（0.2.0 兼容桥据此收窄成单会话 follow + 投影 + 任务）。
    const frames = ctx.apiProxy.events.mux({ rpcId: 'mobile-stream', payload: streamAddress }, ac.signal);
    const frameIterator = frames[Symbol.asyncIterator]();
    // 立刻踢一脚让上游订阅开始；回放期间不消费，事件由 follow 连续读入并在这里排队。
    let firstFrame = frameIterator.next();
    firstFrame.catch(() => { /* 错误在下面统一收口，这里只避免回放期间未处理的 rejection */ });

    // 断线续传：回放 history 中 seq > resumeSeq 的事件（收敛状态）。
    if (!nativeTail && resumeSeq != null && resumeSeq > 0) {
      const replay = await replaySince(ctx, sessionId, resumeSeq, res, ac.signal, (seq) => { lastDeliveredSeq = Math.max(lastDeliveredSeq, seq); }, streamAddress, sealFrame, imageBudget, toolNames, presentedStats, liveWriterId, questionReplies);
      if (replay.gap && !ac.signal.aborted) {
        const value = { type: 'session/resync-required', sessionId, resumeSeq, oldestSeq: replay.oldestSeq };
        // 旧实现在这里直接 `return`：既不清 keepAlive 也不 end，漏出一条永不收尾的连接。
        if (!writeSse(res, value, { payload: value }, { sealFrame }).ok) clientGone = true;
      }
    } else if (!nativeTail) {
      // 中途第一次开流也要恢复本轮事实；follow 已订阅，后续事件仍按顺序从队列消费。
      try {
        const initial = await readTurnEvents(ctx, sessionId, null, streamAddress, ac.signal, 3);
        seedLiveTurnFacts(ctx, sessionId, initial.events, liveWriterId);
        // 同一次读到的事件顺手把工作流树补一遍：直播那份只收「经过开着的流」的事件，冷开一
        // 条会话时它可能只剩半棵（成员的收尾都没见到），下面那份开流快照也就还是旧的。
        // 这一窗从本轮 `turn/start` 起，折完落定的正是这一轮的运行。
        for (const event of initial.events || []) {
          if (typeof event.type === 'string' && event.type.startsWith('tool-workflow/')) noteWorkflowEvent(ctx, sessionId, event);
        }
        // 2026-12-01 用户报「中途进入正在跑的对话看不到过程入口」：插件进程重启过、或这一轮
        // 的事件没经过开着的流时，直播副本是空的，开流那份快照也就什么都不发。这里把本轮历史
        // 事件喂回直播逻辑重建（同一套 key / 摘要口径，后续增量才不会把同一步算两遍）。只在
        // 副本确实为空时做 —— 副本在说明这一轮一直在被别的流接着，不该用历史覆盖它的实时态。
        if (liveStepsOf(ctx, sessionId).length === 0) {
          for (const event of initial.events || []) noteLiveEvent(ctx, sessionId, event, liveWriterId);
        }
      } catch (error) { logStream(sessionId, 'turn facts initial read failed', error); }
    }
    const openingFacts = liveTurnFactsOf(ctx, sessionId);
    if (!clientGone && openingFacts) {
      writeSse(res, { type: 'session/turn-facts', sessionId, ...openingFacts }, null, { sealFrame });
    }

    // 开流先补一份过程清单：这条流从此刻起只发「变化的那几步」，之前跑过的那些靠这份快照
    // 铺出来（中途进会话 / 重连都走这里）。**一步都没有时就一个字都不发** —— 空快照只在
    // 告诉手机「你手上那份作废」，而那种情况由新的一轮开始时清（App 侧 `resetLiveSteps`）。
    const openingTurn = liveStepsTurnOf(ctx, sessionId);
    const opening = liveStepsOf(ctx, sessionId);
    if (!clientGone && opening.length > 0) writeLiveSteps(opening, true, null, openingTurn);
    // 工作流那张卡的状态不在这份过程清单里：它由 `session/workflow-runs` 单独推，平时只在
    // 有工作流事件时才发一帧。手机去别的会话那段时间的帧没人接，回来只补聊天正文的话，
    // 这张卡就一直停在上一次推送那一刻（「成员都跑完了，卡还写着运行中」）。开流时把此刻
    // 的整棵树整份重发一遍，手机手上那份旧的随之作废。
    const openingWorkflowRuns = workflowRunsOf(ctx, sessionId);
    if (!clientGone && openingWorkflowRuns.length > 0) {
      writeSse(res, { type: 'session/workflow-runs', sessionId, runs: openingWorkflowRuns }, null, { sealFrame });
    }

    if (!clientGone) {
      // 写一帧并把三种结果统一收口：丢增量、需要等 drain、该收尾。
      // 「需要等 drain」这一步是这次 OOM 的正解 —— 写不动就停手，等底层消化完再继续，
      // 而不是把帧继续往内存里塞。
      const push = async (payload, frameArg) => {
        if ((batchDrain && !(await batchDrain)) || ac.signal.aborted) return 'closed';
        const sent = writeSse(res, payload, frameArg, { sealFrame });
        if (sent.shed) return 'shed';
        if (!sent.ok) return 'closed';
        if (sent.needDrain) {
          const drained = await waitForDrain(res, ac.signal);
          if (!drained) { logStream(sessionId, 'drain timeout', null); return 'closed'; }
        }
        return 'sent';
      };
      // 草稿合并 + 整条流共用一份内联图片预算（见上面两组常量与 `createDraftBuffer` 的注释）。
      const drafts = createDraftBuffer({ push });
      /**
       * 非草稿帧写之前先把攒着的草稿写出去：草稿是按发生顺序攒的，晚写一步就会变成
       * 「收尾的 assistant/message 先到、被并过的正文后到」，界面上同一段话画两遍。
       */
      const pushOrdered = async (payload, frameArg) => { await drafts.flushAll(); return push(payload, frameArg); };
      if (nativeTail) {
        let cursor=resumeSeq ?? 0, opening=true;
        releaseDesktopTail=nativeTail.session(sessionId, ac.signal, async (id,head,events,current)=>{
          if (opening && cursor>head) cursor=0; // old host-journal cursor, not a native position
          if (events.length && events[0].seq>cursor+1) {
            // The missing rows predate our replay window. Ask the stock client
            // for an authoritative entry page rather than silently skipping them.
            const gap={type:'session/resync-required',sessionId:id,resumeSeq:cursor,oldestSeq:events[0].seq};
            if (await pushOrdered(gap,{payload:gap})==='closed') { ac.abort();return false; }
          }
          opening=false;
          let wrote=false;
          for (const event of events) {
            if (!current() || ac.signal.aborted) break;
            if (event.seq<=cursor) continue;
            const payload={type:'session/event',sessionId:id,event};
            const sent=writeSse(res,event,{payload},{burst:true,sealFrame});
            if (!sent.ok || sent.shed) { ac.abort();break; }
            lastDeliveredSeq=cursor=event.seq; wrote=true;
            if (sent.needDrain && !(await waitForDrain(res,ac.signal))) { ac.abort();break; }
          }
          return wrote;
        }, req.__dshRecord.deviceId);
      }
      for (;;) {
        const step = firstFrame ? await firstFrame : await frameIterator.next();
        firstFrame = null;
        if (step.done) break;
        const frame = step.value;
        let p = frame.payload;
        if (!p || p.sessionId !== sessionId) continue;
        if (nativeTail && p.type==='session/event' && p.event) {
          // Native rows own ordinary text and the replay cursor. Preserve
          // other live UI signals without importing host-journal positions.
          const e=p.event, blocks=(e.data?.message ?? e.data)?.content;
          if ((e.type==='user/message' || e.type==='assistant/message') &&
              Array.isArray(blocks) && blocks.every(b=>b?.type==='text')) continue;
          if (e.seq!=null) { const {seq,...unsequenced}=e; p={...p,event:unsequenced}; }
        }
        // 增量事件保持原 wire：data 仍是原事件 JSON，SSE 元数据独立于 data。
        if (p.type === 'session/event') {
          const seq = p.event && Number.isFinite(p.event.seq) ? p.event.seq : null;
          // 回放已覆盖该 seq（回放与实时交界处）→ 跳过，避免重复交付。
          if (seq !== null && seq <= lastDeliveredSeq) continue;
          if (p.event?.type === TRANSLATION_EVENT && translationEnabled()) {
            noteTranslation(sessionId, p.event);
            if (validTranslation(p.event) && await pushOrdered({ type: 'session/resync-required', sessionId, oldestSeq: 0 }, null) === 'closed') {
              clientGone = true; break;
            }
            if (seq !== null) lastDeliveredSeq = seq;
            continue;
          }
          // 引用模式：图片只下发 attachmentId，不取字节（见 attachments.js）。
          // 预算按**整条流**共享：本机路径的图片内联（local-images.js）此前是每帧一份，
          // 一条消息里几张截图就能把几百 KB 到几 MB 的 base64 推进去。
          let source = p.event;
          if (source?.type === 'assistant/message' && translationEnabled()) {
            const address = streamAddress.parentSessionId
              ? { kind: 'subagent', parentSessionId: streamAddress.parentSessionId, childSessionId: sessionId, mode: streamAddress.mode || 'continuable' }
              : { kind: 'session', sessionId };
            const recovered = await recoverTranslations(ctx, sessionId, [source], address, ac.signal);
            if (recovered.error) throw recovered.error;
            source = recovered.value[0];
          }
          let event = carryTranslation(source, await resolveEventAttachments(ctx, sessionId, source, { referencesOnly: true, budget: imageBudget }));
          // 过程副本：推理正文与工具参数不上线路，但用户点开「正在读取文件」那一步时要
          // 就地答得出来（落盘之前宿主的历史里还没有这一份，见 live-steps.js）。
          noteLiveEvent(ctx, sessionId, event, liveWriterId);
          // 问答派生要在 `cutEvent` 之前：工具参数与结果正文都不上线路，只能在电脑侧折成
          // 一条 `question-reply` 行推给手机（见 question-reply.js）。
          {
            const replyItem = questionReplies.note(event);
            if (replyItem) {
              const value = { type: 'session/question-reply', sessionId, item: replyItem };
              if (await pushOrdered(value, null) === 'closed') { clientGone = true; break; }
            }
          }
          const facts = event.type === 'turn/start' ? null : drainLiveTurnFacts(ctx, sessionId, liveWriterId);
          if (facts) {
            const value = { type: 'session/turn-facts', sessionId, ...facts };
            broadcastLiveSteps(ctx, sessionId, value, liveSink);
            if (await pushOrdered(value, null) === 'closed') { clientGone = true; break; }
          }
          // 直播中的工作流：整棵树重算后按帧推给手机（形状见 workflow-live.js）。
          // 只在真有变化时发 —— 四条事件里 `agent-end` 一帧就够整棵树换一次。
          const workflowRuns = noteWorkflowEvent(ctx, sessionId, event);
          if (workflowRuns !== null) {
            const value = { type: 'session/workflow-runs', sessionId, runs: workflowRuns };
            if (await pushOrdered(value, null) === 'closed') { clientGone = true; break; }
          }
          // 这一轮被中断 / 分叉收尾：没写 run-end 的运行再也不会长，就地落成「被撇下」再推一帧，
          // 别让卡片停在运行中干等（口径同历史的 `abandonedRunIds`，见 workflow-live.js）。
          if (event.type === 'turn/end' && abandonedTurnEnd(event)) {
            const abandoned = abandonWorkflowLive(ctx, sessionId);
            if (abandoned !== null) {
              const value = { type: 'session/workflow-runs', sessionId, runs: abandoned };
              if (await pushOrdered(value, null) === 'closed') { clientGone = true; break; }
            }
          }
          // 过程清单的增量：这一步刚开、或某一步的状态变了，把变化的那几行发出去。
          // 排在事件本身之前发顺序不影响判断（清单是「到此刻为止」的旁白，不是内容）。
          // 带上这一轮的行号：App 按轮隔离，换轮就整份换掉（漏掉 turn/start 也不会串轮）。
          const liveTurn = liveStepsTurnOf(ctx, sessionId);
          for (const changed of drainLiveSteps(ctx, sessionId, liveWriterId)) {
            const value = { type: 'session/live-steps', sessionId, full: false, turn: liveTurn, steps: [changed] };
            // 同一会话别的屏也要跟着更新；这条流自己那份就地写（不重复发两遍）。
            broadcastLiveSteps(ctx, sessionId, value, liveSink);
            if (await pushOrdered(value, null) === 'closed') { clientGone = true; break; }
          }
          if (clientGone) break;
          // 先吸工具名再减：结果自己不带工具名，正文留不留取决于它（见 wire-cut.js）。
          toolNames.absorb(event);
          const projected = translateEvent(sessionId, event);
          const needsOriginalRefresh = projected !== event;
          event = cutEvent(projected, toolNames);
          // 整条不上线路的事件（`tool/call`、参数被砍空之后的工具增量帧）：见 wire-cut.js。
          if (!event) continue;
          // 交付声明那一帧顺带补上文件的 size / mtime（见 presented-file-stats.js）。
          // 两件事都刻意做在前面：①**先把攒着的草稿放掉**再量文件 —— 这一帧本来就该排在
          // 收尾正文之后，量一下要花时间，不能让前面已经攒好的那几段字陪着等；②这一帧的
          // stat 预算只有 400ms，超时直接发未补的版本 —— 弱网 + 长任务下，帧顺序比那两格
          // 字重要得多，绝不能 await 到磁盘答应为止。
          if (event.type === 'deliverables/presented') {
            await drafts.flushAll();
            if (drafts.isClosed()) { clientGone = true; break; }
            event = await presentedStats.enrich(event);
          }
          const chunk = event.data && event.data.chunk;
          if (seq !== null || !chunk || typeof chunk.type !== 'string') {
            // 持久事件（或不是增量的会话事件）：先把攒着的草稿写掉，再按原样写这一帧。
            const result = await pushOrdered(event, { ...frame, payload: { ...p, event } });
            if (result === 'shed') continue;
            if (result === 'closed') { clientGone = true; break; }
            if (seq !== null) lastDeliveredSeq = seq;
            if (needsOriginalRefresh && await pushOrdered({ type: 'session/resync-required', sessionId, oldestSeq: 0 }, null) === 'closed') {
              clientGone = true; break;
            }
            if (event.type === 'turn/start') {
              const startedFacts = drainLiveTurnFacts(ctx, sessionId, liveWriterId);
              if (startedFacts) {
                const value = { type: 'session/turn-facts', sessionId, ...startedFacts };
                broadcastLiveSteps(ctx, sessionId, value, liveSink);
                if (await pushOrdered(value, null) === 'closed') { clientGone = true; break; }
              }
            }
          } else if (chunk.type === 'reasoning-delta') {
            // 推理不出本机：整帧丢掉（不新增帧类型，也就不动 App 的帧裁决）。
            continue;
          } else if (MERGEABLE_CHUNK_TYPES.has(chunk.type)) {
            // 被 shed 的只可能是没有 seq 的增量（见 writeSse 的软水位闸）；它不推进水位，
            // 同一轮收尾的 assistant/message 会把完整正文补上。
            await drafts.accept(event, { ...frame, payload: { ...p, event } });
            if (drafts.isClosed()) { clientGone = true; break; }
          } else {
            // 块边界这类带语义的增量不合并，直接写（但要排在攒着的草稿后面）。
            if (await pushOrdered(event, { ...frame, payload: { ...p, event } }) === 'closed') { clientGone = true; break; }
          }
        } else if (p.type === 'session/queue' || p.type === 'session/projection') {
          // 队列/投影整帧转发；不假定存在可重放的宿主 API。
          const result = await pushOrdered(p, frame);
          if (result === 'shed') continue;
          if (result === 'closed') { clientGone = true; break; }
        } else if (p.type === 'session/jobs') {
          // 后台任务整帧（桌面端会话头部任务面板的数据源）。宿主只在任务有变化时发，
          // 且**空数组也要转发** —— 那是「任务都结束了」的唯一信号，丢掉它就永远清不掉。
          const value = { type: 'session/jobs', sessionId, jobs: normalizeJobs(p.jobs) };
          if (await pushOrdered(value, frame) === 'closed') { clientGone = true; break; }
        } else if (p.type === 'question/requested') {
          // 问题是可回答的 mux server-request，而非 session/event；保留 rpcId 供回答关联。
          const value = { ...p, rpcId: frame.rpcId };
          if (await pushOrdered(value, { ...frame, payload: value }) === 'closed') { clientGone = true; break; }
        } else if (p.type === 'question/resolved' || p.type === 'approval/requested' || p.type === 'approval/asked' || p.type === 'approval/decided' || p.type === 'approval/resolved') {
          // Approval frames are server requests/resolutions, not session/event frames;
          // forward the rpcId and approval identity so the mobile client can answer safely.
          const value = ANSWERABLE_APPROVAL_TYPES.has(p.type) && frame.rpcId ? { ...p, rpcId: frame.rpcId } : p;
          if (await pushOrdered(value, { ...frame, payload: value }) === 'closed') { clientGone = true; break; }
        }
      }
      // 收尾也要把攒着的草稿写完：它们是正常结束前最后那一两百毫秒的正文。
      await drafts.flushAll();
      if (drafts.isClosed()) clientGone = true;
      if (!clientGone) loopEnded = true;
    }
  } catch (error) {
    // 旧实现是 `catch { }`：mux 循环一旦抛错（底层 /api/events.mux 的 HTTP SSE 连接
    // 中断、返回非异步可迭代、signal abort），连接就永远停在 preamble 之后 ——
    // 客户端无限期静默挂起，relay 侧条目也一直挂着，两边都查不出原因。
    logStream(sessionId, 'mux loop threw', error);
  }
  releaseDesktopTail?.();
  clearInterval(keepAlive);
  detachApprovals();
  detachQuestions();
  // 摘钩 + 让位：这条流走了，下一个连进来的流接棒写直播副本。
  detachLiveSteps();
  releaseLiveWriter(ctx, sessionId, liveWriterId);
  try {
    if (!res.writableEnded) {
      // 明确告诉客户端「流到此为止，请带 lastSeq 重连」：它会走已验证可用的 replay
      // 路径补上缺口，而不是把静默断流当成正常状态。
      if (!nativeTail && !ac.signal.aborted && !clientGone) {
        // 收尾帧之前先把攒着的增量放出去：resync-required 自己会触发 flush，这一行是为了
        // 客户端已经走了那条分支不至于把最后几帧留在缓冲里。
        flushFrameBatch(res);
        writeSse(res, { type: 'session/resync-required', sessionId, oldestSeq: lastDeliveredSeq + 1, final: true }, null, { sealFrame });
      }
      res.end();
      logStream(sessionId, `stream closed (loopEnded=${loopEnded}, aborted=${ac.signal.aborted}, clientGone=${clientGone}, clientClosed=${clientClosed}, deliveredSeq=${lastDeliveredSeq})`, null);
    }
  } catch (error) {
    // 旧实现把 end 失败也吞了 —— 这正是「relay 永远收不到 httpEnd」的直接原因。
    logStream(sessionId, 'stream end failed', error);
  }
}

/**
 * 从会话 history 回放 seq > sinceSeq 的事件（升序），逐个经附件解析后写 SSE。
 * 通过 onDelivered(seq) 回报已交付的最大 seq，供上层去重。
 */
async function replaySince(ctx, sessionId, sinceSeq, res, signal, onDelivered, address, sealFrame = null, imageBudget = null, toolNames = null, presentedStats = null, liveWriterId, questionReplies = null) {
  try {
    // 子会话的重放也要带父会话（同 historyAddress 的口径），否则宿主回 agent-busy，
    // 这条断线续传静默退化成「后面缺一段」。
    const { value, error } = unwrap(await callSessions(ctx, 'history', {
      sessionId,
      maxMessages: REPLAY_WINDOW,
      ...(address && address.parentSessionId ? { parentSessionId: address.parentSessionId, mode: address.mode || 'continuable' } : {}),
    }, 'mobile', signal));
    if (error) throw error;
    const events = (value && Array.isArray(value.events)) ? value.events : [];
    const translations = noteTranslations(sessionId, events);
    seedLiveTurnFacts(ctx, sessionId, events, liveWriterId);
    const seqs = events
      .map((entry) => (entry?.event || entry)?.seq)
      .filter((seq) => Number.isSafeInteger(seq) && seq >= 0);
    const oldestSeq = seqs.length ? Math.min(...seqs) : null;
    // hasMore means the retained history starts before this page. If its first
    // sequence is more than one past the cursor, replay cannot be contiguous.
    const gap = Boolean(value && value.hasMore === true && (oldestSeq === null || oldestSeq - sinceSeq > 1));
    const candidates = events
      .filter((entry) => {
        const e = entry?.event || entry;
        return e && Number.isFinite(e.seq) && e.seq > sinceSeq;
      })
      .sort((a, b) => ((a?.event || a).seq) - ((b?.event || b).seq));
    // 落后太远就别在流里补了：这一段客户端本来就要靠权威历史重拉一遍，再从流里灌一遍
    // 是同一份内容走两趟。空回放 + 报缺口，让 App 走分页历史那条便宜的路。
    const farBehind = Boolean(candidates.length) && (candidates[candidates.length - 1].event || candidates[candidates.length - 1]).seq - sinceSeq > REPLAY_MAX_GAP;
    if (gap || farBehind) {
      logStream(sessionId, `replay skipped (gap=${gap} farBehind=${farBehind} cursor=${sinceSeq} newest=${(candidates[candidates.length - 1]?.event || candidates[candidates.length - 1])?.seq})`, null);
      return { gap: true, oldestSeq: oldestSeq ?? sinceSeq + 1 };
    }
    let written = 0;
    // 回放涉及的每一轮都补完整轻量快照，旧轮不会被当前直播桶覆盖。
    const replayFacts = foldTurnFacts(events);
    const replayTurns = new Set(candidates.map((entry) => (entry.event || entry).data?.turn).filter((turn) => typeof turn === 'number'));
    // 回放戴着与实时流同一副眼镜：这一段里同样有推理、工具参数与工具结果正文（见 wire-cut.js）。
    // 工具名先从整窗吸一遍 —— 窗口里那条 `tool/call` 可能排在游标之前、不在候选里。
    if (toolNames) toolNames.absorbAll(events);
    for (const entry of candidates) {
      if (res.__dshBatchDrain && !(await res.__dshBatchDrain)) return { gap: true, oldestSeq };
      if (signal.aborted) return { gap: true, oldestSeq };
      const e = entry?.event || entry;
      if (e.type === TRANSLATION_EVENT && translationEnabled()) {
        if (!validTranslation(e)) { onDelivered(e.seq); continue; }
        const sent = writeSse(res, { type: 'session/resync-required', sessionId, oldestSeq: 0 }, null, { burst: true, sealFrame });
        if (!sent.ok || (sent.needDrain && !(await waitForDrain(res, signal)))) break;
        onDelivered(e.seq);
        continue;
      }
      // 工作流事件在这里也走一遍折树：直播那份树只收「经过某条开着的流」的事件，手机不在
      // 那几分钟里的事件它根本没见到，不补的话开流那份快照同样是旧的。回放本来就是把这些
      // 漏掉的事件重走一遍，顺手折回去最省事（turn/start 的重置也照直播的口径生效）。
      if (typeof e.type === 'string' && e.type.startsWith('tool-workflow/')) noteWorkflowEvent(ctx, sessionId, e);
      const resolved = await resolveEventAttachments(ctx, sessionId, e, { referencesOnly: true });
      // 问答派生要在减之前喂原始事件（参数与结果正文不上线路，见 question-reply.js）。
      const replyItem = questionReplies ? questionReplies.note(resolved) : null;
      let event = cutEvent(translateEvent(sessionId, resolved, translations), toolNames);
      // 回放与直播同一副眼镜：整条不上线路的事件这里也跳过（见 wire-cut.js）。
      if (!event) continue;
      // 回放出来的交付声明也要补 size / mtime，否则断线重连补上的那几张卡第二行是空的。
      if (presentedStats && event.type === 'deliverables/presented') event = await presentedStats.enrich(event);
      // Keep replay data identical to live SSE data: the client reducer consumes
      // the event's own type (turn/start, assistant/message, etc.).
      const payload = { type: 'session/event', sessionId, event };
      // 成批灌入：这一节几百条连着写，逐条补满 2048 字节注释等于给一次重连凭空加几 MB
      // （见 writeSse 的 options.burst）。
      const sent = writeSse(res, event, { payload }, { burst: true, sealFrame });
      if (!sent.ok) break;
      written += (sent.bytes ?? 0);
      // 回放是「一次性灌几千条」，最容易把写队列撑爆：写不动就在这里等，别一口气塞完。
      if (sent.needDrain && !(await waitForDrain(res, signal))) break;
      if (Number.isFinite(event.seq)) onDelivered(event.seq);
      // 这一事件折出的问答行单独补一帧：手机端把它并进消息列表（同 id 幂等去重）。
      if (replyItem) {
        const value = { type: 'session/question-reply', sessionId, item: replyItem };
        const replySent = writeSse(res, value, { payload: value }, { burst: true, sealFrame });
        if (!replySent.ok) break;
        written += (replySent.bytes ?? 0);
        if (replySent.needDrain && !(await waitForDrain(res, signal))) break;
      }
      // 字节到顶也一样：剩下的交给分页历史，别再灌。**但必须把缺口报出去** —— 只发前缀
      // 而不说话，客户端会以为这一段就是全部，接着实时流往下走（它只按 seq 去重、不查跳跃），
      // 缺掉的那一截永远不会被补。与 `gap` 同一个出口，上层据此发 resync。
      if (written >= REPLAY_MAX_BYTES) {
        logStream(sessionId, `replay truncated at ${written}B (cursor=${sinceSeq})`, null);
        return { gap: true, oldestSeq: oldestSeq ?? sinceSeq + 1 };
      }
    }
    for (const turn of replayTurns) {
      const facts = replayFacts.get(turn);
      if (!facts || signal.aborted) continue;
      const value = { type: 'session/turn-facts', sessionId, turn, ...turnFactsSnapshot(facts) };
      const sent = writeSse(res, value, null, { burst: true, sealFrame });
      if (!sent.ok || (sent.needDrain && !(await waitForDrain(res, signal)))) return { gap: true, oldestSeq };
    }
    return { gap, oldestSeq };
  } catch (error) { /* 回放尽力而为：不阻塞实时流，但**要报缺口** —— 读 history 失败意味着
      这一段事件我们一条都没补上，如实说「需要 resync」比静默接上实时流安全。 */
    logStream(sessionId, 'replay failed', error);
    return { gap: true, oldestSeq: sinceSeq + 1 };
  }
}

/**
 * 设备级正文帧的取数钩子（供 events.js 用，不接进本文件那条会话流）。
 *
 * 会话流里「正文增量」的确切落点（见上面 `p.type === 'session/event'` 分支、chunkKeyOf
 * 与 mergeDraft）：宿主帧是 `{type:'session/event', sessionId, event}`，正文在 `event.data`
 * （assistant/chunk 是 `event.data.chunk`，user/message、assistant/message、turn 事件是
 * `event.data` 本身），事件序号是 `event.seq`（写 SSE 时正是用 `p.event.seq` 推进水位），
 * 时刻是 `event.time`。这里按同一批字段路径取数，delta 是整个 `event` 信封
 * （`{type, seq, time, data}`，是 data 的超集）：app 端解析落定消息要读 type/seq/time，
 * 裸 data 区分不了草稿 chunk 与落定消息。落定的 `assistant/message` 要先过一遍减法
 * （`wire-cut.js` 的 `cutAssistantEvent`）：回放底料与模型原始回执在这条线路上同样没人读。
 * 合成草稿没有 seq（见 event-synthesis.js），取不到序号就不产帧。
 */
const BODY_EVENT_TYPES = new Set(['assistant/chunk', 'assistant/message', 'user/message', 'turn/start', 'turn/end']);

/**
 * 把一条宿主 session/event mux 载荷转成设备级正文帧 `session/body`。
 *
 * 纯函数：只读入参、不改动它、不碰任何流状态。认不出、无序号、无正文时返回 null，
 * 让调用方直接跳过（与 events.js 的 lightPayload / listRelevantPayload 同一口径）。
 *
 * @param {unknown} rawPayload `session/event` mux 帧的 payload
 * @returns {{type:'session/body', sessionId: unknown, seq: number, ts: number|null, delta: object} | null}
 */
function bodyFrameFromEvent(rawPayload) {
  if (!rawPayload || typeof rawPayload !== 'object' || rawPayload.type !== 'session/event') return null;
  const ev = rawPayload.event && typeof rawPayload.event === 'object' ? rawPayload.event : null;
  if (!ev || !BODY_EVENT_TYPES.has(ev.type)) return null;
  const seq = ev.seq;
  // 没有会话事件序号就没法进序门与去重；合成草稿正是这种，直接跳过。
  if (!Number.isSafeInteger(seq) || seq < 0) return null;
  const kept = ev.type === 'assistant/message' ? cutAssistantEvent(ev) : ev;
  const delta = kept.data && typeof kept.data === 'object' ? kept : null;
  if (!delta) return null;
  return {
    type: 'session/body',
    sessionId: rawPayload.sessionId,
    seq,
    ts: Number.isFinite(ev.time) ? ev.time : null,
    delta,
  };
}

/**
 * 会话摘要数组 → 正在运行的会话 id 集合（供 events.js 判断某条正文帧是不是来自 running 会话）。
 *
 * 判据与 monitor.js / sessions.js / session-active.js 同源：`running === true`。
 * 纯函数：不改动入参数组；形状不对时回空集合（非 running 会话自然不在集合里）。
 *
 * @param {unknown} items 宿主 session.list（或 session/summary）的 items
 * @returns {Set<string>}
 */
function runningSessionIdsOf(items) {
  const running = new Set();
  if (!Array.isArray(items)) return running;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.running !== true) continue;
    if (typeof item.sessionId === 'string' && item.sessionId) running.add(item.sessionId);
  }
  return running;
}

/**
 * 设备流连上时补缺口用的历史窗口：一个会话一次最多读多少条事件。
 *
 * 补发本身另有帧数 / 字节 / 时长三道预算（见 events.js），这一条只决定「一页读多大」。
 * 取值与 `REPLAY_MAX_GAP` 同一量级：只覆盖刚断线这一段的落定消息，读多了既慢又用不上。
 */
const BODY_CATCHUP_PAGE = 40;

/** 补缺口只补「落定消息」：草稿增量没有正文缓存语义，turn 事件也不是消息。 */
const BODY_SETTLED_TYPES = new Set(['user/message', 'assistant/message']);

/**
 * 读某个会话最近一段事件，折成设备流补缺口用的 `session/body` 帧。
 *
 * 取数走与断线回放同一条 `sessions.history`（`maxMessages` 为单位，返回**最新一页**），`frames` 是
 * 这一页内 seq > afterSeq 的落定消息（升序），`newestSeq` 是这一页任何事件的最大 seq，供「补不完」
 * 时发水位信号让手机按 afterSeq 自己拉。`gapBefore` 表示这一页与 afterSeq 之间断了一截（最早一条
 * 的 seq 比 afterSeq+1 还大）：这时只补这一页会**跨过**没送到的消息，必须整页不发、让手机自己拉，
 * 会话很长或断线很久时走的正是这条路。
 *
 * 失败时抛错，由调用方决定跳过还是收手；这里不吞异常、不做预算判断（见 events.js）。
 */
async function readBodyCatchUpPage(ctx, sessionId, afterSeq, signal, maxMessages = BODY_CATCHUP_PAGE) {
  const { value, error } = unwrap(await callSessions(ctx, 'history', {
    sessionId,
    maxMessages,
  }, 'device-body', signal));
  if (error) throw error;
  const events = value && Array.isArray(value.events) ? value.events : [];
  const frames = [];
  let newestSeq = 0;
  let oldestSeq = null;
  for (const entry of events) {
    const event = entry && entry.event ? entry.event : entry;
    if (!event || typeof event !== 'object') continue;
    if (Number.isFinite(event.seq)) {
      if (oldestSeq === null || event.seq < oldestSeq) oldestSeq = event.seq;
      if (event.seq > newestSeq) newestSeq = event.seq;
    }
    if (!BODY_SETTLED_TYPES.has(event.type)) continue;
    const frame = bodyFrameFromEvent({ type: 'session/event', sessionId, event });
    if (!frame || frame.seq <= afterSeq) continue;
    frames.push(frame);
  }
  frames.sort((a, b) => a.seq - b.seq);
  const gapBefore = oldestSeq !== null && oldestSeq > afterSeq + 1;
  return { frames, newestSeq, gapBefore };
}

module.exports = {
  handleStream,
  parseResumeSeq,
  createFrameSealer,
  bodyFrameFromEvent,
  runningSessionIdsOf,
  readBodyCatchUpPage,
  BODY_CATCHUP_PAGE,
};
