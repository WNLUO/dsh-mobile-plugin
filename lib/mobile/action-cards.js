// 2026-12-04：官方操作卡应答的移动端入口——把用户对卡的一次决定经网关送到宿主。
'use strict';

/**
 * 移动端官方操作卡应答（`/api/mobile/v1/action-card/act`），经 typertGateway 调桌面同一个
 * `actionCards.act`；参数形状由宿主 descriptor 钉住（见 `dsh-action-cards`）。
 *
 * 三件刻意不做的事：**不翻译 verb**（多认一个动词就是多开一个能力口）、**不自己记账**（决定由
 * 宿主写进会话日志，不落本地账）、**不判断权限**（`enable` / `create` 由宿主 owner peer 判，
 * 移动端只按设备权限表挡，见 permissions.js）。
 *
 * 宿主原样返回 `{ status, decision?, reason? }`；网关自身错误单独包成 `{ ok:false, error }`。
 */

const { sendJson, readJsonBody } = require('../shared/http-util');
const { invoke, UNAVAILABLE: GATEWAY_UNAVAILABLE } = require('./host-bridge/transport.js');

const SESSION_MAX = 300;
const CALL_MAX = 300;
const VERB_MAX = 120;
const BODY_MAX = 8 * 1024;

/** 没有这个能力时的统一回包：与插件市场那几条同一句话。 */
const UNAVAILABLE = Object.freeze({
  code: 'action-card-unavailable',
  message: '这台电脑没有提供操作卡应答；请到电脑上的 DSH 里处理',
});

function text(value, max) {
  return typeof value === 'string' && value.trim() !== '' && value.length <= max ? value : undefined;
}

/** 宿主结果只收它认识的四种 status，避免把网关的任意对象当成成功记账。 */
function normalizeResult(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  if (value.status !== 'accepted' && value.status !== 'settled'
    && value.status !== 'refused' && value.status !== 'unconfirmed') return undefined;
  return {
    status: value.status,
    ...(value.status === 'settled' && value.decision && typeof value.decision === 'object' ? { decision: value.decision } : {}),
    ...(typeof value.reason === 'string' ? { reason: value.reason } : {}),
  };
}

/**
 * POST /api/mobile/v1/action-card/act
 * body: { sessionId, callId, verb, payload? }
 */
async function handleActionCardAct(ctx, req, res) {
  const body = await readJsonBody(req, BODY_MAX);
  const sessionId = text(body && body.sessionId, SESSION_MAX);
  const callId = text(body && body.callId, CALL_MAX);
  const verb = text(body && body.verb, VERB_MAX);
  if (!sessionId || !callId || !verb) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要 { sessionId, callId, verb }' } });
  }
  const payload = body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload) ? body.payload : undefined;
  const args = {
    agentId: sessionId,
    callId,
    verb,
    ...(payload !== undefined ? { payload } : {}),
  };
  const { value, error } = await invoke(ctx, 'actionCards', 'act', args);
  if (error) {
    const code = error.code === GATEWAY_UNAVAILABLE.code ? UNAVAILABLE.code : error.code;
    const message = error.code === GATEWAY_UNAVAILABLE.code ? UNAVAILABLE.message : error.message;
    return sendJson(res, 400, { ok: false, error: { code, message } });
  }
  const result = normalizeResult(value);
  if (!result) return sendJson(res, 400, { ok: false, error: { ...UNAVAILABLE, code: 'action-card-unexpected' } });
  sendJson(res, 200, { ok: true, accepted: true, result });
}

module.exports = { handleActionCardAct, UNAVAILABLE, normalizeResult };
