// 读取会话正文水位，并透传当前响应连接的取消信号。
'use strict';

/**
 * 正文水位探针：`GET /api/mobile/v1/session/head?sessionId=…`。App 进对话前问一句，跟本机
 * 缓存水位比出「要不要重新拉历史」：几兆的正文换几十字节的答案。
 *
 * 答案必须来自**日志**，不能来自镜像：镜像按轮重建、落后于日志（实测差过 449 个 seq），而落后的
 * 答案与「真的没有新内容」一模一样 —— 手机把本机那份当最新铺上屏，又没有第二条路补回尾巴。
 * 代价是每进一次对话多读一小段日志尾巴（与列表补预览同一小窗口），换来「没变就零正文请求」。
 *
 * 子代理没有水位：子会话正文刻意不进镜像，日志也要走 durable 地址，所以回 `{seq:0, known:false}`。
 */

const { sendJson } = require('../shared/http-util');
const { envelopeValue } = require('./envelope.js');
const { callSessions } = require('./rpc.js');
const { NATIVE_AUTHORITY, readAuthoritativeHistory } = require('../host/codex-read-model.cjs');
const { requestSignal } = require('../shared/fresh-request');
const { deriveMessages } = require('./history-derive.js');

/**
 * 读日志尾巴时一次要多少事件。
 *
 * 只为认出「最后一条消息的 seq」：一轮里事件不密（turn/start、assistant/message、tool/call、
 * tool/result、step/end、usage 各一条），几十条足够把最后一条正文包进来。取 60 而不像列表
 * 预览那样取 10：预览要的是那一条文字，这里要的是水位，尾巴里一条消息都没折出来就只能答
 * 「不知道」，那样反而让手机白拉一整份历史。
 */
const HEAD_TAIL_EVENTS = 60;

/**
 * 现读一小段日志尾巴，算出**消息** seq（折叠出来的行里最大的那个）。
 *
 * 不能拿事件 seq：`turn/end` / `usage` 也会推高事件水位，拿它当答案会让手机每进一次对话都
 * 判「本机落后」而白拉一发。也不能把答案缓存一小会儿：要看的正是「刚跑完那一拍」。
 *
 * 读失败、尾巴里一条消息都没有时如实回 `known:false`（让 App 退回整份拉取）—— 宁可多拉一次，
 * 也不拿一个猜出来的水位当「本机就是最新」的依据。
 */
async function sessionMessageHead(ctx, sessionId, signal) {
  let resp;
  try {
    if (ctx[NATIVE_AUTHORITY] === true) {
      const page = await readAuthoritativeHistory(ctx, { sessionId, maxMessages: 1 }, signal);
      const seq = page.events[0]?.seq ?? 0;
      return { seq, known: seq > 0 };
    }
    resp = await callSessions(ctx, 'history', { sessionId, maxMessages: HEAD_TAIL_EVENTS }, 'mobile', signal);
  } catch {
    return { seq: 0, known: false };
  }
  const value = envelopeValue(resp);
  const events = value && Array.isArray(value.events) ? value.events : [];
  if (events.length === 0) return { seq: 0, known: false };
  let seq = 0;
  for (const item of deriveMessages(events, sessionId)) {
    const candidate = item && item.seq;
    if (Number.isSafeInteger(candidate) && candidate > seq) seq = candidate;
  }
  return seq > 0 ? { seq, known: true } : { seq: 0, known: false };
}

async function handleSessionHead(ctx, req, res) {
  const url = new URL(req.url, 'http://x');
  const sessionId = url.searchParams.get('sessionId');
  if (!sessionId) return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '缺少 sessionId' } });
  const parentSessionId = url.searchParams.get('parentSessionId');
  if (parentSessionId !== null && parentSessionId !== '') {
    return sendJson(res, 200, { ok: true, seq: 0, known: false });
  }
  const signal = requestSignal(res);
  const head = await sessionMessageHead(ctx, sessionId, signal);
  if (signal.aborted) return;
  sendJson(res, 200, { ok: true, seq: head.seq, known: head.known });
}

module.exports = { HEAD_TAIL_EVENTS, sessionMessageHead, handleSessionHead };
