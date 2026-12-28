// 终态取自点名轮的分页日志；步骤副本只补仍在进行的过程。
'use strict';

/**
 * 「运行时间线」：把**一轮**跑过的步骤折成 App 侧 `RunTimelineView`（整页时间线的数据）。
 *
 * 数据只有两个来源，都是已经存在的：还在跑的读 `live-steps.js` 的内存副本；落定的按 `turn` 翻到
 * 该轮的历史，用 `step-index` 同一批纯函数重算摘要与状态（与 `history-derive` 的
 * `turnProcess.steps` 同源同口径）。宿主从来没有「运行记录」后端，这一页是回看，不需要新存储；
 * 折叠全在这里，守卫可以在裸 Node 里直接加载真实现。
 *
 * 每一步带「在哪」的身份字段，与 `TurnProcessStep` 同一套（`kind` / `callId` / `seq` / `index` /
 * `resultSeq`），点开拿这组去 `/session/step` 回拉详情。口径是**读得到才带**：直播副本透传，历史
 * 侧由事件补（工具步 `seq` 取调用事件、`resultSeq` 取结果事件、思考步带块下标 `index`）；`kind`
 * 仍只有 `think` / `tool` 两档。
 *
 * 历史工具步另补 `durationMs` = 结果事件 `time` − 调用事件 `time`（两端数字且 ≥0 才写）；思考步
 * 没有可靠结束时刻、直播副本没有钟，都不补 —— 读不到就不写，绝不用「现在」凑。
 *
 * 两个字段刻意没有生产者：`screenshotUrl`（读屏截屏那套能力已整块下线，另造截屏链路是扩能力面）
 * 与 `tags`（同批下线）。App 类型保留这两格，将来真需要时再补生产者，这里**不产出**。
 */

const { sendJson } = require('../shared/http-util');
const { requestSignal } = require('../shared/fresh-request');
const { readTurnEvents, historyStatus } = require('./session-changes.js');
const { liveStepsOf, liveStepsTurnOf } = require('./live-steps.js');
const { buildToolResultMap, parseBlocks, userVisibleText } = require('./history-derive.js');
const { reasoningText, reasoningStepSummary, toolStepSummary, toolStepState } = require('./step-index.js');

/**
 * 回拉历史时一次读多少条事件。
 *
 * 电脑本地逐页读，直到找到目标轮起点或日志读完。手机只接收这一轮的摘要。
 */
const HISTORY_TURN_MAX_MESSAGES = 600;

/** App 侧认的那三档步骤类型里，宿主**真的会产**的只有两档（`say` 没有生产者，见文件头）。 */
const STEP_KIND = { think: 'think', tool: 'tool' };

/** App 侧认的四档步骤状态；宿主的词本来就是这四档，认不出的不写（页面按「没有就不画」处理）。 */
const STEP_STATE = new Set(['running', 'ok', 'error', 'stopped']);

/** 整次运行的结局，与 App 侧 `RunStatus` 同一套词。 */
const RUN_STATUS = new Set(['running', 'done', 'partial', 'failed', 'stopped', 'unconfirmed']);

/** 认不出的 `step.kind` 一律按工具步处理：宿主只会发 `think` / `tool` 两种，这是兜底不是映射。 */
function kindOfStep(step) {
  return STEP_KIND[step && step.kind] || 'tool';
}

/** 一步的主行：思考看摘要，工具看「摘要，没有摘要就用工具名」。 */
function titleOfStep(step, kind) {
  const summary = typeof step.summary === 'string' ? step.summary : '';
  if (summary !== '') return summary;
  if (kind === 'tool' && typeof step.name === 'string') return step.name;
  return '';
}

/** 身份字段只要安全整数，别把 `null` / 字符串 / 小数当 seq 透出去（App 拿它当游标用）。 */
function intField(value) {
  return Number.isSafeInteger(value) ? value : undefined;
}

/**
 * `{ key, step }` → App 侧的一步。
 *
 * `id` 直接用宿主的 `key`（直播侧是 `tool:<callId>` / `think:<序号>`，历史侧由这里按位置补），
 * 它在一轮内稳定，正好当列表 key。`durationMs` / `at` 是**读得到才带**：直播副本里没有时刻，
 * 历史事件里有 `time`；读不到就不写，绝不用「现在」或「这一轮起点」凑一个出来。
 *
 * 身份字段（`callId` / `seq` / `index` / `resultSeq`）同理只透传：`entry.step` 里本来带着的
 * 那几个照原样带出去，这里既不补也不猜（`durationMs` 也一样 —— 直播副本没有钟，算不出来）。
 */
function stepOfEntry(entry) {
  const step = entry && entry.step ? entry.step : {};
  const kind = kindOfStep(step);
  const callId = typeof step.callId === 'string' && step.callId !== '' ? step.callId : undefined;
  const seq = intField(step.seq);
  const index = intField(step.index);
  const resultSeq = intField(step.resultSeq);
  return {
    id: String(entry.key),
    kind,
    title: titleOfStep(step, kind),
    ...(kind === 'tool' && typeof step.name === 'string' && step.name !== '' ? { tool: step.name } : {}),
    ...(callId ? { callId } : {}),
    ...(seq !== undefined ? { seq } : {}),
    ...(index !== undefined ? { index } : {}),
    ...(resultSeq !== undefined ? { resultSeq } : {}),
    ...(STEP_STATE.has(step.state) ? { state: step.state } : {}),
    ...(typeof step.durationMs === 'number' && Number.isFinite(step.durationMs) && step.durationMs >= 0
      ? { durationMs: step.durationMs } : {}),
    ...(typeof step.at === 'number' && Number.isFinite(step.at) ? { at: step.at } : {}),
  };
}

/**
 * 折成 App 侧的一次运行视图。
 *
 * @param {{ sessionId: string, turn?: number|null, entries: {key: string, step: object}[],
 *   title?: string, startedAt?: number, endedAt?: number, outcome?: string }} input
 * @returns {{ id: string, title: string, status: string, startedAt?: number, endedAt?: number, steps: object[] }}
 */
function buildRunTimeline(input) {
  const { sessionId, turn = null, entries = [], title = '', startedAt, endedAt, outcome } = input || {};
  const steps = entries.map(stepOfEntry);
  const status = RUN_STATUS.has(outcome) ? outcome : 'done';
  return {
    id: `${sessionId}:${turn === null || turn === undefined ? 'latest' : turn}`,
    title: typeof title === 'string' ? title : '',
    status,
    ...(typeof startedAt === 'number' && Number.isFinite(startedAt) ? { startedAt } : {}),
    // 旧手机把 endedAt 当作可结账凭据。未确认原因的原始日志时刻单独给回看页。
    ...(Number.isFinite(endedAt) ? (status === 'unconfirmed' ? { recordedEndAt: endedAt } : { endedAt }) : {}),
    steps,
  };
}

/**
 * 直播副本 → 运行视图。
 *
 * 这份副本里没有起止时刻（`live-steps` 只管这一轮的步骤，不管钟），所以 `startedAt` /
 * `endedAt` 不带上。相邻工具之间也会全是已收口的步骤，只有 turn/end 能证明整轮收尾。
 */
function runTimelineFromLiveSteps({ sessionId, turn = null, entries = [] }) {
  return buildRunTimeline({ sessionId, turn, entries, outcome: 'running' });
}

/** 一条事件属于哪一轮（没有轮号的一律不算）。 */
function turnOfEvent(event) {
  const turn = event && event.data && event.data.turn;
  return typeof turn === 'number' ? turn : undefined;
}

/**
 * 把这一轮的助手消息折成 `{ key, step }`（与直播副本同一形状，摘要与状态取 `step-index`）。
 *
 * 与 `history-derive` 的 `collectSteps` 同一套判据：空推理块不算一步（点开一行什么都没有
 * 没有意义）；工具步的状态由结果事件反推（没有结果就是还在跑）。
 */
function stepsFromEvents(events, turn) {
  const turnEvents = events.filter((item) => {
    const actual = turnOfEvent(item?.event || item);
    return actual === undefined || actual === turn;
  });
  const toolResults = buildToolResultMap(turnEvents);
  // 结果事件的时刻：`buildToolResultMap` 只为「按需取详情」留了 `seq`，算耗时还差一个钟，
  // 同一批事件再扫一遍拿 `time`（不新增依赖，也不改那张表的用途）。
  const toolResultTime = new Map();
  for (const item of turnEvents) {
    const event = item && item.event ? item.event : item;
    if (!event || event.type !== 'tool/result') continue;
    const source = event.data && event.data.message && event.data.message.source;
    if (!source || typeof source.callId !== 'string') continue;
    if (typeof event.time === 'number' && event.time >= 0) toolResultTime.set(source.callId, event.time);
  }
  const entries = [];
  for (const item of events) {
    const event = item && item.event ? item.event : item;
    if (!event || event.type !== 'assistant/message') continue;
    if (turnOfEvent(event) !== turn) continue;
    const message = event.data && event.data.message;
    const content = message && Array.isArray(message.content) ? message.content : [];
    content.forEach((block, index) => {
      if (!block || typeof block !== 'object') return;
      if (block.type === 'reasoning') {
        const text = reasoningText(block.text);
        // 只剩签名块的那一段等于没有推理，不算一步。
        if (text.trim() === '') return;
        entries.push({
          key: `think:${event.seq}:${index}`,
          step: {
            kind: 'think',
            ...(Number.isSafeInteger(event.seq) ? { seq: event.seq } : {}),
            index,
            summary: reasoningStepSummary(text),
            state: 'ok',
            ...(typeof event.time === 'number' ? { at: event.time } : {}),
          },
        });
        return;
      }
      if (block.type !== 'tool-call') return;
      const callId = block.id != null ? String(block.id) : '';
      const result = callId ? toolResults.get(callId) : undefined;
      const rawArgs = typeof block.arguments === 'string'
        ? block.arguments
        : (block.arguments != null ? JSON.stringify(block.arguments) : '');
      // 耗时只在两端都有可信时刻时才算（`stepOfEntry` 会再挡掉负数）；`result` 在就是跑完了，
      // 否则还在跑，没有结束时刻。
      const endTime = callId ? toolResultTime.get(callId) : undefined;
      const durationMs = typeof event.time === 'number' && event.time >= 0
        && typeof endTime === 'number' && endTime >= 0
        ? endTime - event.time : undefined;
      entries.push({
        key: callId ? `tool:${callId}` : `tool:${event.seq}:${index}`,
        step: {
          kind: 'tool',
          ...(callId ? { callId } : {}),
          ...(typeof block.name === 'string' && block.name !== '' ? { name: block.name } : {}),
          ...(Number.isSafeInteger(event.seq) ? { seq: event.seq } : {}),
          ...(result && Number.isSafeInteger(result.seq) ? { resultSeq: result.seq } : {}),
          summary: toolStepSummary(block.name, rawArgs),
          state: toolStepState(result),
          ...(durationMs !== undefined ? { durationMs } : {}),
          ...(typeof event.time === 'number' ? { at: event.time } : {}),
        },
      });
    });
  }
  return entries;
}

/**
 * 这一轮的元信息：起止时刻、结局、标题（用户那句话）。
 *
 * 结局按 `turn/end` 的 `reason.kind` 分：`error` → 失败、`aborted` → 已停止、`max-tokens` →
 * 部分完成，`unconfirmed` → 已结束、原因待核对。没有 `turn/end` 就是还在跑。
 */
function turnMetaOf(events, turn) {
  const toolResults = buildToolResultMap(events);
  let startedAt;
  let endedAt;
  let outcome = 'running';
  let title = '';
  for (const item of events) {
    const event = item && item.event ? item.event : item;
    if (!event || turnOfEvent(event) !== turn) continue;
    if (event.type === 'turn/start' && typeof event.time === 'number') startedAt = event.time;
    if (event.type === 'user/message') {
      const content = event.data && Array.isArray(event.data.content) ? event.data.content : [];
      // 轮标题取的是「用户说了什么」：用 `userVisibleText` 而不是裸 `blocksToText` —— 老消息里
      // 留下的照片说明行（现在不再发，哨兵见 `app/src/services/viewmodels/photo-caption.ts`）
      // 混进标题就是时间线上一行「[照片 …]」，而用户其实什么都没写。
      const text = userVisibleText(parseBlocks(content, toolResults)).trim();
      if (text !== '' && title === '') title = text.length > 120 ? `${text.slice(0, 119)}…` : text;
    }
    if (event.type === 'turn/end') {
      if (typeof event.time === 'number') endedAt = event.time;
      const reason = event.data && event.data.reason;
      const kind = reason && typeof reason.kind === 'string' ? reason.kind : '';
      outcome = kind === 'unconfirmed' ? 'unconfirmed'
        : kind === 'error' ? 'failed'
        : kind === 'aborted' ? 'stopped'
          : kind === 'max-tokens' ? 'partial'
            : 'done';
    }
  }
  return { startedAt, endedAt, outcome, title };
}

/** 事件里出现过的最后一轮（调用方没点名轮次时用它）。 */
function latestTurnOf(events) {
  let latest = null;
  for (const item of events) {
    const event = item && item.event ? item.event : item;
    const turn = turnOfEvent(event);
    if (turn !== undefined) latest = turn;
  }
  return latest;
}

/**
 * 历史事件 → 运行视图；这一轮在窗口里一条事件都没有时返回 null（由调用方回 404）。
 */
function runTimelineFromEvents(events, { sessionId, turn = null }) {
  const target = typeof turn === 'number' ? turn : latestTurnOf(events);
  if (target === null) return null;
  const entries = stepsFromEvents(events, target);
  const meta = turnMetaOf(events, target);
  // 窗口里既没有这一轮的步、也没有它的起止：说明这一轮已经在窗口之外了，别回一份空壳。
  if (entries.length === 0 && meta.startedAt === undefined && meta.outcome === 'running') return null;
  return buildRunTimeline({ sessionId, turn: target, entries, ...meta });
}

function intParam(url, name) {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === '') return null;
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * `GET /api/mobile/v1/session/run-timeline?sessionId=…&turn=…`（token）。
 *
 * 只读：先核对原轮历史。直播链可能已经断过，连工具仍在运行的副本都不能挡住日志中的结束事实。
 */
async function handleRunTimeline(ctx, req, res) {
  const url = new URL(req.url, 'http://x');
  const sessionId = url.searchParams.get('sessionId');
  if (!sessionId) return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '缺少 sessionId' } });
  const turn = intParam(url, 'turn');

  const signal = requestSignal(res);
  let run;
  try {
    const history = await readTurnEvents(ctx, sessionId, turn, {}, signal, Infinity, HISTORY_TURN_MAX_MESSAGES);
    if (signal.aborted) return;
    if (history.truncated) throw Object.assign(new Error('原轮日志分页未完成'), { code: 'host-unavailable' });
    run = runTimelineFromEvents(history.events, { sessionId, turn: history.turn });
    const liveTurn = liveStepsTurnOf(ctx, sessionId, true);
    const same = liveTurn !== null && liveTurn === history.turn;
    const newer = turn === null && liveTurn !== null && (history.turn === null || liveTurn > history.turn);
    if ((same && (!run || run.status === 'running')) || newer) {
      const entries = liveStepsOf(ctx, sessionId);
      if (entries.length) run = runTimelineFromLiveSteps({ sessionId, turn: liveTurn, entries });
    }
  } catch (error) {
    if (signal.aborted) return;
    return sendJson(res, historyStatus(error), {
      ok: false,
      error: {
        code: typeof error?.code === 'string' ? error.code : 'host-call-failed',
        message: error?.message || '取这一轮的过程失败',
      },
    });
  }
  if (!run) {
    return sendJson(res, 404, {
      ok: false,
      error: { code: 'run-not-found', message: '这一轮的过程已经不在电脑上了' },
    });
  }
  return sendJson(res, 200, { ok: true, run });
}

module.exports = {
  HISTORY_TURN_MAX_MESSAGES,
  buildRunTimeline,
  stepOfEntry,
  stepsFromEvents,
  turnMetaOf,
  latestTurnOf,
  runTimelineFromLiveSteps,
  runTimelineFromEvents,
  handleRunTimeline,
};
