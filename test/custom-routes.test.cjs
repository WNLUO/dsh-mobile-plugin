// 通用线路引擎（插件侧）：服务商清单的形状归一，以及心跳 /status 的下发契约。
'use strict';

/**
 * 总控下线后，线路清单只在电脑本机归一、经心跳 / 配对二维码下发；
 * 这里守住这两条仍在使用的路径。
 */

const assert = require('node:assert/strict');
const test = require('node:test');

const { customRoutesOf, configOf, RemoteControlSettingsSchema } = require('../lib/relay/config-store.js');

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
  assert(/customRoutes: providerLinesOf\(state\)/.test(src), '心跳响应的 customRoutes 走统一清单');
  const helper = fs.readFileSync(path.join(__dirname, '..', 'lib', 'relay', 'provider-lines.cjs'), 'utf8');
  assert(/zeroNewsUrl/.test(helper), '从 zeroNewsUrl 取 ZeroNews 线路');
  assert(/customRoutes/.test(helper), '用户自定义线路也在同一份清单里');
});
