// 设备级工作区与会话控制流并发接收，并在取消或结束消费时一并回收。
// 单会话 follow 仅按明确 activate 请求恢复 Agent；历史和被动订阅保持不激活。
// 2026-12-30：队列帧透传 user 消息的 source / clientMessageId，让 App 认出自己的乐观排队行。
'use strict';

/**
 * 正文订阅失效时结束会话流，取消旁路订阅，由客户端按水位自动续传。
 * 事件合成：旧设备级 `events.mux` 的帧流 ⇄ 0.2.0 拆开的三条流。
 *
 * 旧 mux 一次给出「这个设备正在发生的一切」，0.2.0 没有对应端点（事件已拆成
 * session/follow、session/control、workspace/follow），这里按 payload 里有没有 sessionId
 * 合成同形帧：带 sessionId → 该会话的 follow + job 整帧 + 投影整帧；不带 → 设备级的
 * 工作区基线 + 全局投影整帧。调用方（stream.js / events.js / lib/mirror/pusher.cjs）本来就
 * 按 frame.payload 里的 type 分发，形状对上了它们一行都不用改。
 */

const { gatewayOf, openStream, warn } = require('./transport.js');

const warnedUnavailableContexts = new WeakSet();

/**
 * Keep the compatibility SSE alive when a host has no streaming gateway. The
 * device stream also carries plugin-owned signals and heartbeats, so ending it
 * here would cause reconnect churn and disable that independent data path.
 */
async function* unavailableHostStream(ctx, signal) {
  const gateway = gatewayOf(ctx);
  if (gateway && typeof gateway.stream === 'function') return false;

  if (ctx && typeof ctx === 'object' && !warnedUnavailableContexts.has(ctx)) {
    warnedUnavailableContexts.add(ctx);
    warn(ctx, '宿主未提供 typertGateway.stream，跳过宿主事件并保持设备流空闲');
  }

  if (!signal || signal.aborted) return true;
  await new Promise((resolve) => {
    const finish = () => {
      signal.removeEventListener('abort', finish);
      resolve();
    };
    signal.addEventListener('abort', finish, { once: true });
    if (signal.aborted) finish();
  });
  return true;
}

// ── 事件合成 ──────────────────────────────────────────────────────────────

/** 把 payload.sessionId 取出来；没有就按设备级处理。 */
function sessionHint(request) {
  const payload = request && request.payload;
  const sessionId = payload && payload.sessionId;
  return typeof sessionId === 'string' && sessionId ? sessionId : null;
}

/**
 * 这条单会话流该按哪种地址订阅。
 *
 * 子会话必须换成 `{kind:'subagent'}` 的 durable 地址：宿主对 `origin === 'subagent'` 的会话
 * 拿普通地址一律回 agent-busy，subscribe 直接失败，表现是「子代理页面打得开，但内容永远
 * 不自己更新」。请求体里的 `parentSessionId` 就是「这是个子会话」的信号。
 */
function sessionAddress(payload) {
  const sessionId = payload && payload.sessionId;
  const parentSessionId = payload && payload.parentSessionId;
  if (typeof parentSessionId === 'string' && parentSessionId) {
    const mode = (payload && payload.mode) || 'continuable';
    if (mode === 'external') return null;
    return { kind: 'subagent', parentSessionId, childSessionId: sessionId, mode };
  }
  return { kind: 'session', sessionId };
}

/** 一条流跑不通不该拖垮其余流：这里把异常吃掉，只丢这一条源的帧。 */
async function* tolerate(frames, what, ctx) {
  try {
    for await (const frame of frames) yield frame;
  } catch (error) {
    warn(ctx, `${what} 事件流中断：${error && error.message ? error.message : String(error)}`);
  }
}

/** 正文 / 推理 / 工具参数的增量：同一块的连续 delta 在基线里可以合并成一帧。 */
const BASELINE_DELTA_TYPES = new Set(['text-delta', 'reasoning-delta', 'tool-call-delta']);

/**
 * 展开 follow 首帧里那条「正在跑的那一步已生成的内容」。
 *
 * 首帧的 `assistantStream.activeAttempt.stream` 是一份压缩过的增量记录（连续同块 delta 被
 * 压成一条记录多个成员），`nextIndex` 是展开后应有的成员数。中途进入会话的人只有这一份，
 * 宿主不会把已发过的实时帧补给他。
 *
 * 返回 `[{ time, chunk }]`；形状认不出就跳过那一条记录，绝不让整条流挂掉。
 */
function expandBaselineStream(stream, limit) {
  const out = [];
  if (!Array.isArray(stream)) return out;
  const cap = Number.isSafeInteger(limit) && limit >= 0 ? limit : Number.POSITIVE_INFINITY;
  for (const record of stream) {
    if (out.length >= cap) break;
    if (!record || typeof record !== 'object') continue;
    if (record.type === 'chunk') {
      if (record.chunk && typeof record.chunk === 'object' && typeof record.chunk.index === 'number') {
        out.push({ time: Number.isSafeInteger(record.time) ? record.time : 0, chunk: record.chunk });
      }
      continue;
    }
    const members = record.type === 'tool-call-chunks' ? record.args : record.texts;
    if (!Array.isArray(members) || typeof record.index !== 'number') continue;
    const dt = Array.isArray(record.dt) ? record.dt : [];
    let time = Number.isSafeInteger(record.time0) ? record.time0 : 0;
    for (let i = 0; i < members.length && out.length < cap; i += 1) {
      if (i > 0 && Number.isSafeInteger(dt[i - 1])) time += dt[i - 1];
      if (record.type === 'text-chunks' && typeof members[i] === 'string') {
        out.push({ time, chunk: { type: 'text-delta', index: record.index, text: members[i] } });
      } else if (record.type === 'reasoning-chunks' && typeof members[i] === 'string') {
        out.push({ time, chunk: { type: 'reasoning-delta', index: record.index, text: members[i] } });
      } else if (record.type === 'tool-call-chunks') {
        out.push({
          time,
          chunk: {
            type: 'tool-call-delta',
            index: record.index,
            ...(typeof record.id === 'string' ? { id: record.id } : {}),
            ...(typeof record.name === 'string' ? { name: record.name } : {}),
            argumentsDelta: members[i],
          },
        });
      }
    }
  }
  return out;
}

/**
 * 同一块的连续增量合成一帧：一条 3k 字的回复展开后是几千帧，逐帧发给手机既占带宽
 * 又会在 App 的守门缓冲里被挤掉。App 的草稿本来就是按块累积文本，合并后观感一致。
 */
function coalesceBaselineStream(members) {
  const out = [];
  for (const member of members) {
    const chunk = member && member.chunk;
    if (!chunk || typeof chunk !== 'object') continue;
    const last = out[out.length - 1];
    const previous = last && last.chunk;
    if (
      previous && BASELINE_DELTA_TYPES.has(chunk.type) &&
      previous.type === chunk.type && previous.index === chunk.index
    ) {
      if (typeof chunk.text === 'string' && typeof previous.text === 'string') {
        last.chunk = { ...previous, text: previous.text + chunk.text };
        continue;
      }
      if (typeof chunk.argumentsDelta === 'string' && typeof previous.argumentsDelta === 'string') {
        last.chunk = { ...previous, argumentsDelta: previous.argumentsDelta + chunk.argumentsDelta };
        continue;
      }
    }
    out.push({ time: member.time, chunk });
  }
  return out;
}

/**
 * follow 流的一帧 → 0..n 个 mux 帧（事件原样转发；实时增量通知合成 assistant/chunk）。
 *
 * 0.2.0 把逐块流式增量从会话事件里拿了出去：每个 delta 只以 follow 流的 `assistant-stream`
 * 通知下发，而且要显式传 `assistantStream: true` 才发，事件流里只剩「一步落定」的
 * `assistant/message`。不订阅通知的话，正文与运行中明细都只能在一步结束时整块出现。
 *
 * 合成的 `assistant/chunk` 不带 seq：它没有持久化事件的身份，不该参与客户端的 seq 序门、
 * 去重与续传水位（App 对无 seq 帧一律放行），turn/step 由最近一次 start 通知补上。
 *
 * `state` 是这条流的记账（{ turn, step, streaming }），由调用方持有。首帧 snapshot 里那份
 * `assistantStream.activeAttempt` 不能丢：中途进入会话的人拿不到开跑之前的实时增量。
 */
function* followFramePayloads(frame, sessionId, state) {
  if (!frame) return;
  if (frame.type === 'snapshot') {
    const opening = frame.assistantStream && frame.assistantStream.activeAttempt;
    if (!opening || !Number.isSafeInteger(opening.turn) || !Number.isSafeInteger(opening.step)) return;
    // 这条流后面收到的实时增量要靠这两个值带上作用域（App 按「本轮·本步」分家草稿），
    // 中途进来的客户端收不到 start 通知，基线是唯一来源。
    state.turn = opening.turn;
    state.step = opening.step;
    state.streaming = true;
    for (const member of coalesceBaselineStream(expandBaselineStream(opening.stream, opening.nextIndex))) {
      yield {
        payload: {
          type: 'session/event',
          sessionId,
          event: {
            type: 'assistant/chunk',
            time: Number.isSafeInteger(member.time) ? member.time : Date.now(),
            data: { turn: state.turn, step: state.step, chunk: member.chunk },
          },
        },
      };
    }
    return;
  }
  if (frame.type === 'event') {
    if (!frame.event) return;
    // 增量只交付一次：宿主若同时把 chunk 也当成事件发，以通知为准（通知先到）。
    if (state.streaming && frame.event.type === 'assistant/chunk') return;
    yield { payload: { type: 'session/event', sessionId, event: frame.event } };
    return;
  }
  const notice = frame.type === 'assistant-stream' ? frame.frame : null;
  if (!notice) return;
  if (notice.type === 'start') {
    if (Number.isSafeInteger(notice.turn)) state.turn = notice.turn;
    if (Number.isSafeInteger(notice.step)) state.step = notice.step;
    return;
  }
  if (notice.type !== 'chunk' || !notice.chunk || typeof notice.chunk !== 'object') return;
  // 块序号在通知帧上，chunk 自己也带一份；自己没带就补上（App 侧按 chunk.index 拼草稿）。
  const chunk = typeof notice.chunk.index === 'number' || typeof notice.index !== 'number'
    ? notice.chunk
    : { ...notice.chunk, index: notice.index };
  state.streaming = true;
  yield {
    payload: {
      type: 'session/event',
      sessionId,
      event: {
        type: 'assistant/chunk',
        time: Number.isFinite(notice.time) ? notice.time : Date.now(),
        data: { turn: state.turn, step: state.step, chunk },
      },
    },
  };
}

/** 后台任务整帧。宿主 job/list 是流，首帧即全量 rows，之后按变化推。 */
async function* sessionJobFrames(ctx, sessionId, signal) {
  const frames = await openStream(ctx, 'job', 'list', { request: { sessionId } }, signal);
  for await (const frame of tolerate(frames, `job/${sessionId}`, ctx)) {
    if (!frame || frame.type !== 'rows') continue;
    yield { payload: { type: 'session/jobs', sessionId, jobs: Array.isArray(frame.jobs) ? frame.jobs : [] } };
  }
}

/**
 * 投影整帧（排队条、计划条、目标条、模型选择等全量快照）。
 *
 * 宿主 session.control 是设备级投影流：首帧 baseline 一次性给出
 * { projections: { [sessionId]: { asOfSeq, values } } }，之后是 live 变化帧。
 * live 帧有两种形状：0.2.0 及更早是「一 key 一帧」的
 * { type:'projection', sessionId, key, value, seq }，0.2.2-alpha.2 起改成「一个 committed
 * event 一帧」的 { type:'projection', sessionId, seq, changes:[{ key, val }] } —— 同一次
 * 事件改掉的键全在这一帧里、共用一个 seq。两种都得认，否则宿主管家升上去之后投影会停在
 * 首帧：排队条、计划条、模型选择、上下文统计一起不动。
 *
 * 对外仍是整帧（幂等全量），这里保持整帧语义 —— 更新帧就带上累积后的 values 重发。
 */
function projectionState() {
  const values = new Map();   // sessionId -> { asOfSeq, values }
  return {
    applyBaseline(baseline) {
      const projections = baseline && typeof baseline === 'object' ? baseline.projections : null;
      if (!projections || typeof projections !== 'object') return [];
      const touched = [];
      for (const [sessionId, entry] of Object.entries(projections)) {
        const next = {
          asOfSeq: Number.isSafeInteger(entry && entry.asOfSeq) ? entry.asOfSeq : 0,
          values: (entry && entry.values && typeof entry.values === 'object') ? entry.values : {},
        };
        values.set(sessionId, next);
        touched.push(sessionId);
      }
      return touched;
    },
    /**
     * 一帧 live 变化 → 累积后的整帧。
     *
     * 新形状一次带多个 change，按 `changes` 顺序全部应用（后来的同名键覆盖前面的）；
     * 旧形状只有单个 key/value。认不出的帧不抛错也不动 values —— 这条流后面还接着
     * baseline 和别的会话，一帧脏数据不该把整条投影流打断。
     */
    applyUpdate(update) {
      if (!update || typeof update !== 'object') return [];
      const sessionId = update.sessionId;
      if (typeof sessionId !== 'string' || !sessionId) return [];
      const changes = [];
      if (Array.isArray(update.changes)) {
        for (const change of update.changes) {
          if (!change || typeof change !== 'object') continue;
          if (typeof change.key !== 'string' || !change.key) continue;
          changes.push([change.key, change.val]);
        }
      } else if (typeof update.key === 'string' && update.key) {
        changes.push([update.key, update.value]);
      }
      if (changes.length === 0 && !Number.isSafeInteger(update.seq)) return [];
      const current = values.get(sessionId) || { asOfSeq: 0, values: {} };
      let nextValues = current.values;
      for (const [key, val] of changes) nextValues = { ...nextValues, [key]: val };
      current.values = nextValues;
      // seq 是「造成这批变化的那个 committed event」的序号；一帧里多个 change 共用它。
      if (Number.isSafeInteger(update.seq)) current.asOfSeq = update.seq;
      values.set(sessionId, current);
      return [sessionId];
    },
    snapshot(sessionId) {
      return values.get(sessionId) || null;
    },
    /** 全量快照的平表（sessionId → values），只读用途：投影基线要一次看全部会话。 */
    all() {
      return new Map(values);
    },
  };
}

/**
 * 宿主投影 `inbox` → 移动端 `session/queue` 帧的平铺 items。
 *
 * 形状差是唯一的坑：宿主 inbox 是按键分组对象（`next-turn` / `next-step`），移动端帧要数组；
 * 原样转发时 App 的 `Array.isArray` 失败、整帧被静默丢弃，排队条一次都不显示。
 *
 * `next-turn` → `placement: 'queued'`（排队条只认这个值），`next-step` → `'steering'`（回执）；
 * `message.id` 用宿主行自己的 id，App 靠它与正文去重。
 *
 * 投递身份也要原样带上：手机发出去的消息，宿主会把 requestId 记在 `source.rpcId`
 * （`mobile:<clientMessageId>`），App 靠它把队列行认给自己那条「已排队」的乐观行。只给
 * `{id, content}` 的话，排队条会同时画宿主那行和本机占位那行，同一句话变两条。
 *
 * **只摊平用户本人说的话**：宿主把系统注入也当 user 行塞进 inbox（来源 `source.kind`），
 * 摊平前先按 `fromUser` 滤掉，免得注入以「我发出去的气泡」出现；缺 source 的老宿主按用户处理。
 */
function queueItems(inbox, ctx) {
  const items = [];
  let dropped = 0;
  /** 这一行是不是用户本人发的（缺 source 视为用户，对齐 history-derive 的口径）。 */
  const fromUser = (message) => {
    const source = message && typeof message === 'object' ? message.source : null;
    if (!source || typeof source !== 'object') return true;
    return source.kind === undefined || source.kind === 'user';
  };
  /**
   * 摊平一组待发行。`placement` 只标语义：`queued` 进排队条，`steering` 只是回执。
   * 没有 id 的行丢弃并计数（理由见下面的注释）。
   */
  const absorb = (rows, placement) => {
    if (!Array.isArray(rows)) return;
    for (const message of rows) {
      if (!message || typeof message !== 'object') continue;
      if (!fromUser(message)) continue;
      const id = typeof message.id === 'string' && message.id ? message.id : '';
      if (!id) { dropped += 1; continue; } // 没有 id 的行没法被 session.updateQueue 定位，别发出去
      const body = { id, content: message.content };
      // 正文与队列共用同一份投递回执（`mobile:` 前缀的 rpcId / 显式 clientMessageId）。
      if (message.source !== undefined) body.source = message.source;
      if (typeof message.clientMessageId === 'string' && message.clientMessageId) body.clientMessageId = message.clientMessageId;
      items.push({ id, placement, message: body });
    }
  };
  if (inbox && typeof inbox === 'object') {
    absorb(inbox['next-turn'], 'queued');
    absorb(inbox['next-step'], 'steering');
  }
  // 丢弃必须留痕：旧实现是裸 continue，手机上少一条待发消息而宿主侧一行日志都没有，
  // 只能靠人对着桌面端数气泡。凭空造 id 更糟——App 的 session.updateQueue 按 id 定位，
  // 假 id 会让「已落定」和「待发」两条记录对不上。
  if (dropped > 0) warn(ctx, `session/queue 丢了 ${dropped} 条没有 id 的待发行（App 无法定位，手机上会少这几条）`);
  return items;
}

async function* projectionFrames(ctx, sessionId, signal) {
  const frames = await openStream(ctx, 'session', 'control', {}, signal);
  const state = projectionState();
  for await (const frame of tolerate(frames, 'session/control', ctx)) {
    if (!frame) continue;
    let touched = [];
    if (frame.type === 'baseline') touched = state.applyBaseline(frame.value);
    else if (frame.type === 'projection') touched = state.applyUpdate(frame);
    for (const id of touched) {
      if (sessionId && id !== sessionId) continue;
      const current = state.snapshot(id);
      yield { payload: { type: 'session/projection', sessionId: id, seq: current.asOfSeq, values: current.values } };
      // 排队条按旧约定走独立的 session/queue 整帧（移动端 QueueDock 读这个类型），
      // 宿主侧的对应投影是 inbox。
      if (current.values && current.values.inbox !== undefined) {
        yield { payload: { type: 'session/queue', sessionId: id, items: queueItems(current.values.inbox, ctx) } };
      }
    }
  }
}

/** 设备级：工作区基线与全局投影并发接收，长流互不等待结束。 */
async function* deviceFrames(ctx, signal) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const sources = [];
  try {
    const childSignal = controller.signal;
    const workspace = openStream(ctx, 'workspace', 'follow', {}, childSignal);
    sources.push((async function* () {
      const frames = await workspace;
      for await (const frame of tolerate(frames, 'workspace/follow', ctx)) {
        if (!frame) continue;
        // 0.4 的 environment / environmentRemoved 等增量也要抬工作区的脏标记，
        // 否则镜像只能等 5 秒兜底重建。type 放在展开之后，避免帧内 type 覆盖掉
        // host/workspace 被镜像推送按前缀滤掉。
        yield {
          payload: {
            ...(frame.value && typeof frame.value === 'object' ? frame.value : { change: frame }),
            type: 'host/workspace',
          },
        };
      }
    })());
    sources.push(projectionFrames(ctx, null, childSignal));
    const read = index => sources[index].next().then(step => ({ index, step }), error => ({ index, error }));
    const pending = new Map(sources.map((_, index) => [index, read(index)]));
    while (pending.size > 0) {
      const winner = await Promise.race(pending.values());
      if (winner.error) {
        warn(ctx, `设备事件流中断：${winner.error.message || String(winner.error)}`);
        pending.delete(winner.index);
      } else if (winner.step.done) {
        pending.delete(winner.index);
      } else {
        pending.set(winner.index, read(winner.index));
        yield winner.step.value;
      }
    }
  } finally {
    controller.abort();
    signal?.removeEventListener('abort', abort);
    for (const source of sources) void source.return().catch(() => {});
  }
}

/** 旧 `events.mux`：设备级帧流，带 sessionId 时收窄成单会话视角。 */
function muxFrames(ctx, request, signal) {
  const sessionId = sessionHint(request);
  const payload = request && request.payload;
  return (async function* run() {
    if (!sessionId) {
      if (yield* unavailableHostStream(ctx, signal)) return;
      yield* deviceFrames(ctx, signal);
      // **设备级这一支不能跟着宿主那几条流一起结束**：这条 SSE 还捎带着插件自己产的
      // 清单变更、正文水位与 15s 心跳（由 `handleDeviceStream` 直接写这条连接）。
      // 迭代器一返回，SSE 立刻收尾，手机端只会看到「连几秒就断」：信号永远不「活着」，
      // 兜底轮询降不下去，每次重连还要重放一遍水位。
      // 单会话那一支不适用 —— 会话结束了就该收尾。
      if (!signal || signal.aborted) return;
      await new Promise((resolve) => {
        signal.addEventListener('abort', resolve, { once: true });
        if (signal.aborted) resolve();
      });
      return;
    }
    const address = sessionAddress(payload);
    if (!address) throw Object.assign(new Error('外部执行没有本地子会话流'), { code: 'subagent/not-resumable' });
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const sources = [];
    try {
      const childSignal = controller.signal;
      const control = openStream(ctx, 'session', 'control', {}, childSignal);
      const follow = openStream(ctx, 'session', 'follow', {
        request: { address, maxMessages: 1, assistantStream: true, ...(payload && payload.activate === true && address.kind === 'session' ? { activate: true } : {}) },
      }, childSignal);
      const opening = [['control', control], ['follow', follow]];
      if (address.kind === 'session') opening.push(['jobs', openStream(ctx, 'job', 'list', { request: { sessionId } }, childSignal)]);
      const projections = projectionState();
      const followState = { turn: null, step: null, streaming: false };
      // 旁路可单独失败；正文是会话流的必要来源，报错和正常收尾都必须交回重连链。
      for (const [source, promise] of opening) {
        sources.push((async function* wrap() {
          const iterable = await promise;
          for await (const frame of source === 'follow' ? iterable : tolerate(iterable, source, ctx)) {
            if (source === 'follow') yield* followFramePayloads(frame, sessionId, followState);
            else if (frame && frame.type === 'rows') {
              yield { payload: { type: 'session/jobs', sessionId, jobs: Array.isArray(frame.jobs) ? frame.jobs : [] } };
            } else if (frame && frame.type === 'baseline') yield* applyBaseline(frame, projections, sessionId, ctx);
            else if (frame && frame.type === 'projection') yield* applyUpdate(frame, projections, sessionId, ctx);
          }
        })());
      }
      const read = index => sources[index].next().then(step => ({ index, step }), error => ({ index, error }));
      const pending = new Map(sources.map((_, index) => [index, read(index)]));
      while (pending.size > 0) {
        const winner = await Promise.race(pending.values());
        if (winner.error) {
          // 本机 abort 触发的取消（客户端断开、吊销、写坏连接）按正常收尾返回，不是故障。
          if (childSignal.aborted) return;
          if (opening[winner.index][0] === 'follow') throw winner.error;
          warn(ctx, `事件流中断：${winner.error.message || String(winner.error)}`);
          pending.delete(winner.index);
        } else if (winner.step.done) {
          if (opening[winner.index][0] === 'follow') return;
          pending.delete(winner.index);
        } else {
          pending.set(winner.index, read(winner.index));
          yield winner.step.value;
        }
      }
    } finally {
      controller.abort();
      signal?.removeEventListener('abort', abort);
      for (const source of sources) void source.return().catch(() => {});
    }
  })();
}

// 单会话视角下的投影合并：整条 mux 生命周期共用一个 state，否则增量帧会把
// baseline 里的 values 冲掉（移动端把 session/projection 当整帧消费）。
function applyBaseline(frame, state, sessionId, ctx) {
  return projectionFramesFrom(ctx, frame, sessionId, state);
}

function applyUpdate(frame, state, sessionId, ctx) {
  return projectionFramesFrom(ctx, frame, sessionId, state);
}

async function* projectionFramesFrom(ctx, frame, sessionId, state) {
  const touched = frame.type === 'baseline' ? state.applyBaseline(frame.value) : state.applyUpdate(frame);
  for (const id of touched) {
    if (id !== sessionId) continue;
    const current = state.snapshot(id);
    yield { payload: { type: 'session/projection', sessionId: id, seq: current.asOfSeq, values: current.values } };
    if (current.values && current.values.inbox !== undefined) {
      yield { payload: { type: 'session/queue', sessionId: id, items: queueItems(current.values.inbox, ctx) } };
    }
  }
}

module.exports = { muxFrames };
