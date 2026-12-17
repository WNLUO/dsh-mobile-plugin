// 2026-12-17：需求变更——旧凭据自动升级通道收口，整条升级逻辑删除、路由保留回 404 的壳。
// 原升级行为断言整体替换为「路由已下线」断言（收口清单第 4 项，对应 legacy 第 1、8 项）。
'use strict';

/**
 * 旧凭据原地升级路由（`POST /api/mobile/v1/device-credential/upgrade`）的下线规格。
 *
 * 版本覆盖确认后现网只剩 proto 2 会话，这条「把无状态令牌换成设备主密钥」的路不再有人用。
 * `lib/routes/mobile-api.js` 仍 require 并注册它，所以实现留一个回 404 的壳；老客户端按
 * 「老插件没有这条接口」静默跳过，不再有签发动作。这里钉两件事：路由确实已下线、出示凭据
 * 的解析不再带 Bearer 兜底。
 *
 * 运行：node --test test/credential-upgrade.test.cjs
 */

const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');

const { handleCredentialUpgrade, presentedCredential } = require(path.join(__dirname, '..', 'lib', 'mobile', 'credential-upgrade.js'));

function fakeRes() {
  return {
    status: 0,
    body: null,
    writeHead(status) { this.status = status; },
    setHeader() {},
    end(raw) {
      if (this.status === 0) this.status = 200;
      try { this.body = JSON.parse(raw); } catch { this.body = raw; }
    },
  };
}

test('升级通道已下线：路由回 404，不再签发任何新凭据', async () => {
  const res = fakeRes();
  const req = {
    headers: { 'x-dsh-device-credential': 'old-hmac-token', authorization: 'Bearer old-hmac-token' },
    method: 'POST',
    url: '/api/mobile/v1/device-credential/upgrade',
  };
  // store 可以是空壳：下线的路由根本不会碰它。
  await handleCredentialUpgrade(req, res, { instanceId: 'testupgrade1', store: {} });

  assert.equal(res.status, 404);
  assert.equal(res.body.ok, false);
  assert.equal(res.body.error.code, 'not-found');
});

test('presentedCredential 只认独立头，不再从 Authorization Bearer 取兜底', () => {
  const withBoth = { headers: { 'x-dsh-device-credential': 't1-token', authorization: 'Bearer other-token' } };
  assert.equal(presentedCredential(withBoth), 't1-token');

  // 旧客户端只带一枚 Bearer 的形状现在取不到凭据。
  assert.equal(presentedCredential({ headers: { authorization: 'Bearer only-bearer' } }), null);
});
