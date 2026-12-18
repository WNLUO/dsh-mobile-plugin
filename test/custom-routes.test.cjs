// 2026-12-18：心跳线路清单补命名隧道——手机侧导出与心跳 / 事件流两处一起钉住。
// 通用线路引擎（插件侧）：服务商清单的形状归一，以及心跳 /status 的下发契约。
'use strict';

/**
 * 总控下线后，线路清单只在电脑本机归一、经心跳 / 配对二维码下发；
 * 这里守住这两条仍在使用的路径。
 */

const assert = require('node:assert/strict');
const test = require('node:test');

const { customRoutesOf, configOf, RemoteControlSettingsSchema } = require('../lib/relay/config-store.js');
const { providerLinesOf, mobileProviderLines } = require('../lib/relay/provider-lines.cjs');

const bare = { lanEnabled: false, manualLanUrl: '', manualIpv6Url: '', manualTcpUrl: '', cloudflareUrl: '' };

test('customRoutesOf 归一形状并被 configOf / schema 接纳', () => {
  const rows = customRoutesOf([
    { url: 'https://a.example.com', name: '  名字  ', transport: 'tcp' },
    { url: 'https://a.example.com' },
    { url: '' },
    'not an object',
  ]);
  assert.deepEqual(rows, [{ url: 'https://a.example.com', name: '名字', transport: 'tcp' }]);
  const config = configOf({ ...bare, customRoutes: rows });
  assert.deepEqual(config.customRoutes, rows);
  assert.deepEqual(RemoteControlSettingsSchema({ ...config, name: '' }).customRoutes, rows);
  assert.equal(customRoutesOf(Array.from({ length: 20 }, (_, i) => ({ url: `https://${i}.example.com` }))).length, 16);
});

test('心跳 /status 也下发通用线路，手机端才能平时看到', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'routes', 'mobile-api.js'), 'utf8');
  assert(/customRoutes: mobileProviderLines\(state\)/.test(src), '心跳响应的 customRoutes 走手机侧清单');
  assert.equal((src.match(/customRoutes: mobileProviderLines\(state\)/g) || []).length, 2,
    '心跳与事件流快照两处都要走手机侧清单；漏一处，手机就只在下次心跳才看到命名隧道');
  assert.equal(/customRoutes: providerLinesOf\(state\)/.test(src), false, '别绕回不收命名隧道的那份');
  const helper = fs.readFileSync(path.join(__dirname, '..', 'lib', 'relay', 'provider-lines.cjs'), 'utf8');
  assert(/zeroNewsUrl/.test(helper), '从 zeroNewsUrl 取 ZeroNews 线路');
  assert(/customRoutes/.test(helper), '用户自定义线路也在同一份清单里');
});

test('手机侧清单补命名隧道，providerLinesOf 本身不变', () => {
  const named = 'https://fixed.example.com/';
  // 变异用例：把 mobileProviderLines 的实现改回 providerLinesOf，下面这条必红。
  assert.deepEqual(mobileProviderLines({ cloudflareNamedUrl: named }), [
    { url: 'https://fixed.example.com', name: 'Cloudflare 固定域名', transport: 'http' },
  ], '命名隧道要进手机侧清单，手机才学得到配对之后才配好的这条线路');
  assert.deepEqual(providerLinesOf({ cloudflareNamedUrl: named }), [],
    'providerLinesOf 不收 Cloudflare：快隧道那一格与远程桌面口径都不该因此改变');
});

test('命名隧道地址为空时不报，重复地址不重复画', () => {
  assert.deepEqual(mobileProviderLines({ cloudflareNamedUrl: '' }), []);
  assert.deepEqual(mobileProviderLines({}), []);
  assert.deepEqual(mobileProviderLines({ cloudflareNamedUrl: '   ' }), []);
  const dup = mobileProviderLines({
    zeroNewsUrl: 'https://fixed.example.com',
    cloudflareNamedUrl: 'https://fixed.example.com/',
  });
  assert.deepEqual(dup.map((row) => row.url), ['https://fixed.example.com'], '同一地址只报一次');
});

/** 假 ServerResponse：只记账，够 `sendJson` 用。 */
function fakeRes() {
  const res = { status: 0, raw: '', headersSent: false };
  res.writeHead = (status) => { res.status = status; res.headersSent = true; };
  res.setHeader = () => {};
  res.write = () => true;
  res.end = (chunk) => { res.raw = String(chunk == null ? '' : chunk); res.writableEnded = true; };
  return res;
}

/** 装一次路由表，取心跳那条；心跳回包里的 customRoutes 是手机学新线路的地方。 */
function mountStatus(state) {
  const { registerMobileRoutes } = require('../lib/routes/mobile-api.js');
  const routes = [];
  registerMobileRoutes({
    registerRoute: (route) => routes.push(route),
    registerUpgradeRoute: () => {},
    guarded: (handler) => handler,
    state,
    hostMetadata: () => ({}),
    getSidecarSnapshot: () => ({ tunnel: { state: 'connected', relayUrl: 'https://relay.example.com' } }),
    safeLanCandidates: () => [],
    safeIpv6Candidates: () => [],
    lanPortInUse: () => 0,
    preview: { handleUpgrade() {} },
    core: {},
    pairingApproval: null,
  });
  const route = routes.find((item) => item.path === '/api/mobile/v1/status');
  assert.ok(route, '没装出心跳 /api/mobile/v1/status');
  return route;
}

test('心跳 customRoutes：命名隧道非空时含这条，为空时不含', async () => {
  const named = 'https://fixed.example.com';
  const state = { instanceId: 'x', enabled: false, relayUrl: '', cloudflareNamedUrl: named };
  const res = fakeRes();
  await mountStatus(state).handler({}, { url: '/api/mobile/v1/status', method: 'GET', headers: {}, socket: { remoteAddress: '127.0.0.1' } }, res);
  assert.equal(res.status, 200);
  const body = JSON.parse(res.raw);
  assert.deepEqual(body.customRoutes, [
    { url: named, name: 'Cloudflare 固定域名', transport: 'http' },
  ], '已配对手机每轮心跳都要能学到命名隧道');

  const bare = fakeRes();
  await mountStatus({ ...state, cloudflareNamedUrl: '' }).handler({}, { url: '/api/mobile/v1/status', method: 'GET', headers: {}, socket: { remoteAddress: '127.0.0.1' } }, bare);
  assert.deepEqual(JSON.parse(bare.raw).customRoutes, [], '没配命名隧道就不报这条');
});
