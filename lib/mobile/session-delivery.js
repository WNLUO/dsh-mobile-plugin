// 回查再认一份宿主落盘的「已收下」回执，覆盖正文还没写出来的那段窗口。
// 按投递标识回查历史，并随客户端断开取消宿主扫描。
'use strict';

/**
 * 「这一发到底进没进」：按 `clientMessageId` 回查会话正文。
 *
 * 手机端有一条**离线发件箱**：没网或电脑够不着时消息先留在手机上、等网回来自动重发，并沿用同一
 * 个 `clientMessageId`；插件侧按它去重（`promptOnceFor`）。但那份去重记录只在进程内存里 —— 插件
 * 重启过，或 App 在「宿主已经收下、还没等到回包」时被杀，手机就分不清重发是补上还是重复。
 *
 * 所以从**会话日志**里查（持久，重启也在）：查到就是进过了，App 划掉发件箱那一条；查不到才真的
 * 重发。这比拉一整段历史对账便宜，也比相信内存去重表稳。
 *
 * 只读、只听 token、只看最近这一窗，更早的不查（查不到按「没进」走重发，那一步仍有去重兜着）。
 * 不解析附件：只认「有没有这条 user 消息」，附件解析是这条端点唯一可能变贵的地方，刻意不走。
 */

const { sendJson } = require('../shared/http-util');
const { unwrap } = require('./envelope.js');
const { callSessions } = require('./rpc.js');
const { requestSignal } = require('../shared/fresh-request');
const { deriveMessages } = require('./history-derive.js');
const { DESKTOP_DELIVERY, deliveryError } = require('../host/codex-delivery.cjs');
const { wasHostAccepted } = require('./delivery-receipts.js');

/** 一次回查读多少条事件：发件箱的条目只可能出现在最近这几天。 */
const DELIVERY_HISTORY_WINDOW = 200;
/** 两个参数的长度上限（与 `clientMessageId` 的生成形状同一个量级）。 */
const PARAM_MAX = 200;

/**
 * GET /api/mobile/v1/session/delivery?sessionId=…&clientMessageId=…（token）
 * → { ok, delivered, seq? }
 *
 * 宿主没有这条会话（被删 / 换了机器）时回 404：那是「查不到」，不是「没送到」——
 * App 据此把发件箱里那条标成失败，而不是永远重试。
 */
async function handleSessionDelivery(ctx, req, res) {
  const url = new URL(req.url, 'http://x');
  const sessionId = (url.searchParams.get('sessionId') || '').trim();
  const clientMessageId = (url.searchParams.get('clientMessageId') || '').trim();
  if (!sessionId || !clientMessageId || sessionId.length > PARAM_MAX || clientMessageId.length > PARAM_MAX) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要 { sessionId, clientMessageId }' } });
  }
  const desktop = ctx[DESKTOP_DELIVERY];
  if (desktop) {
    try {
      const state = await desktop.status(sessionId, clientMessageId);
      // A native probe must never fall through to optimistic journal evidence.
      if (!state) return sendJson(res, 409, { ok: false, error: { code: 'delivery-unknown',
        message: 'Native delivery has not been confirmed.' } });
      return sendJson(res, 200, { ok: true, ...state });
    } catch (e) {
      const { status, error } = deliveryError(e);
      return sendJson(res, status, { ok: false, error });
    }
  }
  const signal = requestSignal(res);
  // 持久回执补上「宿主收下了、user/message 还没写出」那一段；内存表由查询函数一并看。
  const accepted = wasHostAccepted(ctx, `${sessionId}:${clientMessageId}`);
  const { value, error } = unwrap(await callSessions(ctx, 'history', { sessionId, maxMessages: DELIVERY_HISTORY_WINDOW }, 'mobile', signal));
  if (signal.aborted) return;
  if (!accepted && error) {
    const missing = error.code === 'session-not-found';
    return sendJson(res, missing ? 404 : 502, {
      ok: false,
      error: {
        code: typeof error.code === 'string' ? error.code : 'host-call-failed',
        message: typeof error.message === 'string' && error.message ? error.message : '读取会话历史失败',
      },
    });
  }
  const events = (value && Array.isArray(value.events)) ? value.events : [];
  const messages = deriveMessages(events);
  const hit = messages.find((message) => message.clientMessageId === clientMessageId);
  sendJson(res, 200, {
    ok: true,
    delivered: Boolean(hit) || accepted,
    ...(hit && typeof hit.seq === 'number' ? { seq: hit.seq } : {}),
  });
}

module.exports = { handleSessionDelivery, DELIVERY_HISTORY_WINDOW };
