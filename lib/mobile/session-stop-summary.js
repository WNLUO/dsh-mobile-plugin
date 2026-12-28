// 点名某轮的停止交代沿原轮日志分页，避免把其它轮的动作转述给本机任务。
// 从直播或历史折出停止摘要，历史读取随响应连接取消。
'use strict';

/**
 * 停止交代的出口：`GET /api/mobile/v1/session/stop-summary?sessionId=…[&turn=N]`。
 *
 * 用户点停止后，手机上那一轮不该只剩「已停止」三个字。这条路由把**这一轮跑过的步骤**折成一句句
 * 看得懂的话（做了什么 / 看到了什么 / 没做完什么 / 对外发出几次），交给 App 的 `StopSummaryCard`。
 *
 * 最近一轮沿用直播优先的旧入口。点名时按原始事件的轮号分页取步骤，和运行时间线共用
 * 同一口径；完成核对后确无步骤才回空交代，电脑暂时不可读仍允许调用方重试。
 */

const { sendJson } = require('../shared/http-util');
const { unwrap } = require('./envelope.js');
const { callSessions } = require('./rpc.js');
const { requestSignal } = require('../shared/fresh-request');
const { liveStepsOf, liveStepsTurnOf } = require('./live-steps.js');
const { readTurnEvents, historyStatus } = require('./session-changes.js');
const { stepsFromEvents } = require('./run-timeline.js');
const { deriveMessages } = require('./history-derive.js');
const { summarize } = require('./stop-summary.js');

/** 回落到历史时取多少条事件：够覆盖最近一轮的步骤与开场消息即可。 */
const HISTORY_WINDOW = 200;

/** 历史里最近一轮的过程清单（`turnProcess.steps` 挂在开轮那条消息上）。 */
function lastTurnSteps(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const item = messages[index];
    const steps = item && item.turnProcess && Array.isArray(item.turnProcess.steps)
      ? item.turnProcess.steps
      : null;
    if (steps && steps.length > 0) return steps;
  }
  return [];
}

/**
 * 历史里**指定那一轮**的过程清单（判据见文件头）。
 *
 * 锚点是这一轮收口那条结构行（`turn-aborted` / `turn-error` / `max-tokens`，id 都是
 * `turn-<轮号>`，带这一轮收口的 `seq`）：它不在窗口里就说明这一轮已经翻出去了，回空。
 * 有了它的 `seq`，再挑 `startSeq` 最大且更早的那份 `turnProcess` —— 那就是开启这一轮的消息。
 */
function turnSteps(messages, turn) {
  const endId = `turn-${turn}`;
  let endSeq = null;
  for (const item of messages) {
    if (!item || item.id !== endId) continue;
    if (typeof item.seq !== 'number') continue;
    endSeq = item.seq;
    break;
  }
  if (endSeq === null) return [];
  let best = null;
  for (const item of messages) {
    const process = item && item.turnProcess;
    if (!process || !Array.isArray(process.steps) || process.steps.length === 0) continue;
    const startSeq = typeof process.startSeq === 'number' ? process.startSeq : item.seq;
    if (typeof startSeq !== 'number' || startSeq >= endSeq) continue;
    if (best === null || startSeq > best.startSeq) best = { startSeq, steps: process.steps };
  }
  return best === null ? [] : best.steps;
}

/** 非负整数查询参数（与 `/session/step`、`/session/run-timeline` 同一套口径）。 */
function intParam(url, name) {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === '') return null;
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

/** GET /api/mobile/v1/session/stop-summary?sessionId=…[&turn=N]（token） */
async function handleStopSummary(ctx, req, res) {
  const url = new URL(req.url, 'http://x');
  const sessionId = url.searchParams.get('sessionId');
  if (!sessionId) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '缺少 sessionId' } });
  }
  const turn = intParam(url, 'turn');
  const live = liveStepsOf(ctx, sessionId);
  if (turn === null && live.length > 0) return sendJson(res, 200, { ok: true, summary: summarize(live), source: 'live' });
  const signal = requestSignal(res);
  let steps = [];
  try {
    if (turn !== null) {
      const history = await readTurnEvents(ctx, sessionId, turn, {}, signal, Infinity);
      if (signal.aborted) return;
      if (history.truncated) return sendJson(res, 503, { ok: false, error: { code: 'host-unavailable' } });
      steps = stepsFromEvents(history.events, turn);
      if (!steps.length && liveStepsTurnOf(ctx, sessionId, true) === turn &&
          !history.events.some((event) => event.type === 'turn/end' && event.data?.turn === turn)) {
        steps = live;
      }
      return sendJson(res, 200, { ok: true, summary: summarize(steps), source: steps === live ? 'live' : 'history' });
    }
    const { value, error } = unwrap(await callSessions(ctx, 'history', { sessionId, maxMessages: HISTORY_WINDOW }, 'mobile', signal));
    if (signal.aborted) return;
    if (!error) {
      const events = (value && Array.isArray(value.events)) ? value.events : [];
      const messages = deriveMessages(events, sessionId);
      steps = lastTurnSteps(messages);
    }
  } catch (error) {
    if (signal.aborted) return;
    if (turn !== null) {
      const code = error?.code || 'host-call-failed';
      return sendJson(res, historyStatus(error), { ok: false, error: { code } });
    }
    // 读不到历史就当没有可交代的东西：卡不出，不把它变成一次报错。
  }
  if (signal.aborted) return;
  return sendJson(res, 200, { ok: true, summary: summarize(steps), source: 'history' });
}

module.exports = { handleStopSummary, HISTORY_WINDOW, lastTurnSteps, turnSteps };
