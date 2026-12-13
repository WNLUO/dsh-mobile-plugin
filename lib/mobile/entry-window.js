'use strict';

/**
 * 入口窗口的取数参数（`GET /session/messages?thin=1`，只管不带 beforeSeq / afterSeq 的一次性窗口）。
 *
 * 宿主 paginate 的 `turnWindow` 给 `minMessages` / `minTurns` 两个下限，它跨过这么多消息与
 * turn/start 后停在**一轮的开头**；按条数硬切会切在长回合中间，把用户自己那句话挤出去。
 *
 * `maxMessages` 量的是消息条数（含过程步），必须大于一轮最多步数，否则又回到按条数切。2000
 * 来自本机 1420 个真实回合：最长一轮 576 条、超 500 的 3 个、超 200 的 18 个；它只是上界。
 *
 * `minTurns` 取 1，**不是 6**：进对话要的是尾部这一屏，不是六轮上下文；取 6 时一轮 40 步的
 * 会话会撑到一百多条，手机要铺十几屏。窗口大小是这条链的总闸。
 */
const ENTRY_THIN_MAX_MESSAGES = 2000;
const ENTRY_THIN_MIN_TURNS = 1;

/** 把入口窗口的取数参数写进宿主请求体（就地修改并返回，调用方只关心副作用）。 */
function entryWindowPayload(payload, limit) {
  payload.maxMessages = ENTRY_THIN_MAX_MESSAGES;
  payload.turnWindow = {
    minMessages: Math.min(Math.max(limit, 1), ENTRY_THIN_MAX_MESSAGES),
    minTurns: ENTRY_THIN_MIN_TURNS,
  };
  return payload;
}

module.exports = { entryWindowPayload, ENTRY_THIN_MAX_MESSAGES, ENTRY_THIN_MIN_TURNS };
