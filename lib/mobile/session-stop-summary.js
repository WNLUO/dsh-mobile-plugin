// 从直播或历史折出停止摘要，历史读取随响应连接取消。
'use strict';

/**
 * 停止交代的出口：`GET /api/mobile/v1/session/stop-summary?sessionId=…[&turn=N]`。
 *
 * 用户点停止后，手机上那一轮不该只剩「已停止」三个字。这条路由把**这一轮跑过的步骤**折成一句句
 * 看得懂的话（做了什么 / 看到了什么 / 没做完什么 / 对外发出几次），交给 App 的 `StopSummaryCard`。
 *
 * 先内存后历史：还在跑（或刚停下）的轮在宿主直播副本里（`live-steps.js`），已落定的轮按
 * `turnProcess.steps` 从历史折出来；折叠只有一份纯函数（`stop-summary.js`）。**按轮次答**：
 * 不带 `turn` 是最近一轮（先直播后历史）；带 `turn` 只要那一轮，直播副本只有在它自己就是那一
 * 轮时才算数；找不到回**空交代**（不是报错）。
 *
 * 不能用消息上的 turn 号找那一轮：历史派生的普通消息（user / assistant / wake）**不带 turn
 * 号**，`history-derive.js` 只拿 `data.turn` 归并清单与交付声明，没写回 `item.turn`；而
 * `turnProcess.steps` 挂在开轮消息上。改用锚点：收口结构行 id 是 `turn-<轮号>`（`turn-aborted`
 * 同形），开轮消息的 `turnProcess.startSeq` 就是它的 `seq`；取「`startSeq` 最大、且小于收口行
 * `seq`」的 `turnProcess` 即这一轮过程。只读、只算展示结构、不碰 shell / 文件；取不到就回空交代。
 */

const { sendJson } = require('../shared/http-util');
const { unwrap } = require('./envelope.js');
const { callSessions } = require('./rpc.js');
const { requestSignal } = require('../shared/fresh-request');
const { liveStepsOf, liveStepsTurnOf } = require('./live-steps.js');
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
  if (live.length > 0) {
    // 直播副本只代表**当前这一轮**：点名了别的轮就老老实实走历史。
    const liveTurn = liveStepsTurnOf(ctx, sessionId);
    if (turn === null || liveTurn === null || liveTurn === turn) {
      return sendJson(res, 200, { ok: true, summary: summarize(live), source: 'live' });
    }
  }
  const signal = requestSignal(res);
  let steps = [];
  try {
    const { value, error } = unwrap(await callSessions(ctx, 'history', { sessionId, maxMessages: HISTORY_WINDOW }, 'mobile', signal));
    if (signal.aborted) return;
    if (!error) {
      const events = (value && Array.isArray(value.events)) ? value.events : [];
      const messages = deriveMessages(events, sessionId);
      steps = turn === null ? lastTurnSteps(messages) : turnSteps(messages, turn);
    }
  } catch {
    // 读不到历史就当没有可交代的东西：卡不出，不把它变成一次报错。
  }
  if (signal.aborted) return;
  return sendJson(res, 200, { ok: true, summary: summarize(steps), source: 'history' });
}

module.exports = { handleStopSummary, HISTORY_WINDOW, lastTurnSteps, turnSteps };
