// 只有查完原地址、水位和同一宿主切面后，才能返回带覆盖凭据的未送达。
// 子会话用原父地址回查；历史缺页或形状不完整时保留投递未知。
// 按投递标识回查历史，并随客户端断开取消宿主扫描。
'use strict';

/**
 * 「这一发到底进没进」：按 `clientMessageId` 回查会话正文。
 *
 * 离线发件箱沿用首投编号。宿主受理回执或原日志的精确命中可以结清；
 * 完整覆盖首投水位后才允许重发，其余情况等待下一次回查。
 *
 * 每个请求限定页数，后续回查从上次的游标继续。
 * 不解析附件：只认「有没有这条 user 消息」，附件解析是这条端点唯一可能变贵的地方，刻意不走。
 */

const { sendJson } = require('../shared/http-util');
const { requestSignal } = require('../shared/fresh-request');
const { lookupDelivery, DELIVERY_HISTORY_WINDOW } = require('./delivery-history.js');

/** 两个参数的长度上限（与 `clientMessageId` 的生成形状同一个量级）。 */
const PARAM_MAX = 200;

/**
 * GET /api/mobile/v1/session/delivery?sessionId=…&clientMessageId=…（token）
 * → { ok, delivered, seq?, coverage? }；404 和 409 都保留原条目。
 */
async function handleSessionDelivery(ctx, req, res) {
  const url = new URL(req.url, 'http://x');
  const sessionId = (url.searchParams.get('sessionId') || '').trim();
  const clientMessageId = (url.searchParams.get('clientMessageId') || '').trim();
  const parentSessionId = (url.searchParams.get('parentSessionId') || '').trim();
  const rawSeq = url.searchParams.get('afterSeq');
  const afterSeq = rawSeq === null ? null : Number(rawSeq);
  if (!sessionId || !clientMessageId || sessionId.length > PARAM_MAX || clientMessageId.length > PARAM_MAX
    || parentSessionId.length > PARAM_MAX || (rawSeq !== null && (!/^\d+$/.test(rawSeq) || !Number.isSafeInteger(afterSeq)))) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要 { sessionId, clientMessageId }' } });
  }
  const signal = requestSignal(res);
  res.setHeader?.('cache-control', 'no-store');
  const result = await lookupDelivery(ctx, { sessionId, parentSessionId, clientMessageId, afterSeq }, signal);
  if (signal.aborted) return;
  if (result.error) {
    const { error } = result;
    const missing = ['session-not-found', 'session/not-found', 'subagent-not-found', 'subagent/not-found'].includes(error.code);
    return sendJson(res, error.code === 'delivery-unknown' ? 409 : missing ? 404 : 502, {
      ok: false,
      error: {
        code: typeof error.code === 'string' ? error.code : 'host-call-failed',
        message: typeof error.message === 'string' && error.message ? error.message : '读取会话历史失败',
      },
    });
  }
  return sendJson(res, 200, { ok: true, ...result });
}

module.exports = { handleSessionDelivery, DELIVERY_HISTORY_WINDOW };
