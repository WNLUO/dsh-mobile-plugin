'use strict';
// 2026-12-17：旧凭据自动升级通道整体下线，路由保留一个回 404 的壳（mobile-api.js 仍 require 它）。
// 2026-12-18：presentedCredential 恢复 Authorization: Bearer 兜底，与 mobile/auth.js 同一份取法
//   （安卓/iOS 原生后台只带 Bearer，那枚就是同一枚 T1；查到之后仍判吊销 / 过期）。
// 2026-12-08：presentedCredential 只认独立头，Authorization 的 Bearer 兜底随旧客户端退场删除。

/**
 * 旧凭据原地升级路由 `POST /api/mobile/v1/device-credential/upgrade` 已下线。
 *
 * 版本覆盖确认后现网只剩 proto 2 的会话，没有需要「把无状态令牌换成设备主密钥」的老会话。
 * 升级逻辑（明文上行主密钥、按 keyId 判重、老记录不吊销、老记录缺省全权回包）整条删除；
 * 路由注册处在 `lib/routes/mobile-api.js`，它仍 require 本文件的 `handleCredentialUpgrade`，
 * 所以这里保留同名函数回 404 —— 老客户端把它当「老插件没有这条接口」静默跳过，不会崩在 require 上。
 */

const { sendJson } = require('../shared/http-util.js');

/**
 * 请求出示的设备凭据：独立头优先，没有再看 `Authorization: Bearer`。
 *
 * 与 `mobile/auth.js` 的 `presentedCredential` 保持同一份取法：安卓 / iOS 的原生后台服务
 * 手上只有一枚 Bearer，而那枚就是同一枚 T1。这里只决定从哪儿取，取到之后调用方照样查凭据库，
 * 吊销 / 过期 / 未知一个都不放过。
 */
function presentedCredential(req) {
  const headers = (req && req.headers) || {};
  const raw = headers['x-dsh-device-credential'];
  const header = Array.isArray(raw) ? raw[0] : raw;
  if (typeof header === 'string' && header.trim()) return header.trim();
  const match = /^Bearer\s+([^\s]+)$/.exec(String(headers.authorization || ''));
  return match ? match[1] : null;
}

/**
 * 升级路由已下线：回 404，与「老插件没有这条接口」同形状，老客户端据此静默跳过。
 *
 * @param {object} _req
 * @param {object} res
 */
async function handleCredentialUpgrade(_req, res) {
  return sendJson(res, 404, {
    ok: false,
    error: { code: 'not-found', message: '自动换证通道已下线，请重新扫码配对' },
  });
}

module.exports = { handleCredentialUpgrade, presentedCredential };
