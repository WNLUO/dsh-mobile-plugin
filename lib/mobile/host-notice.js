'use strict';

// 2026-12-24：桌面核心网关回的是 {result:{ok,value}} 信封，补解这一层，手机才读得到宿主的提示。

// 2026-12-20：桌面端把「这台电脑上有一件事要用户点一下」交给手机时走这里：提示文字、按钮名与
// 动作 id 全都由宿主的 hostNotice 服务给，插件只负责搬运与收窄形状，不认识任何具体动作。

/**
 * 设备提示（`hostNotice`）的移动入口。
 *
 * 为什么要在插件里放这一层，而不是让 App 直接问桌面端：手机只认插件这一张路由表，
 * 桌面端把插件整包装在 core 里跑，宿主能力的唯一出口就是这里的 typertGateway。
 *
 * 两个动作：
 *  - `GET /api/mobile/v1/host-notice`：一条提示或 null；
 *  - `POST /api/mobile/v1/host-notice/action`：body `{noticeId, actionId}`，交给宿主的
 *    `hostNotice/act` 执行，回执行之后的新提示（通常就是 null）。
 *
 * **动作 id 是宿主的语义**：插件与 App 都不按 id 做分支，也不接受路径、命令一类的入参 ——
 * 这条边界和「手机侧不暴露 shell」是同一条。
 *
 * 宿主没有这个服务（老版本 / 普通 DSH 宿主）时，读操作回 `notice: null`：没有提示不等于
 * 故障，App 据此什么也不画；写操作回 501 说清这台电脑没提供这个能力。
 */

const { sendJson, readJsonBody } = require('../shared/http-util');
const { invoke, UNAVAILABLE: GATEWAY_UNAVAILABLE } = require('./host-bridge/transport');

const TONES = new Set(['info', 'warning', 'error']);

/** 与 App 侧同一套上限：超长的行会把手机上的浮窗撑坏，截断而不是整条丢掉。 */
const LIMITS = Object.freeze({
  id: 64,
  title: 160,
  body: 1200,
  label: 40,
  confirmTitle: 160,
  confirmBody: 600,
});

/** 请求体上限：两个 id，给 4KB 已经很宽。 */
const BODY_MAX = 4 * 1024;

function text(value, max) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

function normalizeConfirm(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = text(raw.title, LIMITS.confirmTitle);
  if (!title) return null;
  return {
    title,
    body: text(raw.body, LIMITS.confirmBody),
    confirmLabel: text(raw.confirmLabel, LIMITS.label),
    destructive: raw.destructive === true,
  };
}

function normalizeAction(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = text(raw.id, LIMITS.id);
  const label = text(raw.label, LIMITS.label);
  // 少任何一个，这颗按钮点下去都不知道该做什么：宁可只显示提示，不摆一颗假按钮。
  if (!id || !label) return null;
  return { id, label, confirm: normalizeConfirm(raw.confirm) };
}

function normalizeNotice(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = text(raw.title, LIMITS.title);
  if (!title) return null;
  return {
    id: text(raw.id, LIMITS.id),
    tone: TONES.has(raw.tone) ? raw.tone : 'info',
    title,
    body: text(raw.body, LIMITS.body),
    action: normalizeAction(raw.action),
  };
}

/** 宿主服务的业务值：约定是 `{notice}`，也接受直接给一条 notice（少一层壳不算错）。 */
function noticeOf(value) {
  if (value && typeof value === 'object' && 'notice' in value) return normalizeNotice(value.notice);
  return normalizeNotice(value);
}

/**
 * 桌面核心的 `typertGateway` 回的是 `{result:{ok,value}}` 信封（与 `mobile/plugins.js` 同口径），
 * 而传输层把 `gateway.invoke()` 的返回值当业务值本体直接透传。补解这一层，否则真实桌面上
 * 读提示永远解成 null、动作失败也被吞成成功。
 */
function unwrapGateway(value) {
  const result = value && typeof value === 'object' ? value.result : null;
  if (!result || typeof result !== 'object') return { value };
  if (result.ok === true) return { value: result.value };
  return { error: result.error && typeof result.error === 'object' ? result.error : { message: '' } };
}

function unavailableText() {
  return '这台电脑没有提供设备提示（宿主没有 hostNotice 服务）';
}

async function handleHostNotice(ctx, req, res) {
  if (req.method && req.method !== 'GET') {
    return sendJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: '这条要 GET' } });
  }
  const result = await invoke(ctx, 'hostNotice', 'current', {});
  if (result.error) {
    // 宿主根本没有这个服务：当成「没有提示」，App 不画，也不把这当成一次故障。
    if (result.error.code === GATEWAY_UNAVAILABLE.code) return sendJson(res, 200, { ok: true, notice: null });
    return sendJson(res, 502, { ok: false, error: { code: 'host-notice-failed', message: result.error.message || '读取设备提示失败' } });
  }
  const unwrapped = unwrapGateway(result.value);
  if (unwrapped.error) {
    return sendJson(res, 502, { ok: false, error: { code: 'host-notice-failed', message: unwrapped.error.message || '读取设备提示失败' } });
  }
  sendJson(res, 200, { ok: true, notice: noticeOf(unwrapped.value) });
}

async function handleHostNoticeAction(ctx, req, res) {
  if (req.method !== 'POST') {
    return sendJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: '这条要 POST' } });
  }
  const body = await readJsonBody(req, BODY_MAX);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '请求体必须是 JSON 对象' } });
  }
  const noticeId = text(body.noticeId, LIMITS.id);
  const actionId = text(body.actionId, LIMITS.id);
  if (!noticeId || !actionId) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'noticeId 与 actionId 都要给' } });
  }
  // 只把两个 id 转过去：插件不接受路径、命令或其它入参，动作怎么执行由宿主解释。
  const result = await invoke(ctx, 'hostNotice', 'act', { noticeId, actionId });
  if (result.error) {
    if (result.error.code === GATEWAY_UNAVAILABLE.code) {
      return sendJson(res, 501, { ok: false, error: { code: 'host-unsupported', message: unavailableText() } });
    }
    return sendJson(res, 502, {
      ok: false,
      error: { code: 'host-notice-action-failed', message: result.error.message || '这个动作没有执行成功' },
    });
  }
  const unwrapped = unwrapGateway(result.value);
  if (unwrapped.error) {
    return sendJson(res, 502, {
      ok: false,
      error: { code: 'host-notice-action-failed', message: unwrapped.error.message || '这个动作没有执行成功' },
    });
  }
  sendJson(res, 200, { ok: true, notice: noticeOf(unwrapped.value) });
}

module.exports = {
  handleHostNotice,
  handleHostNoticeAction,
  normalizeNotice,
  LIMITS,
};
