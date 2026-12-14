// 2026-12-14：pairingAllowedUrls 守卫：缺省逐字不变；配了之后二维码只带允许的直连地址，
// 中转 / 服务商线路 / IPv6 / TCP / 隧道 / 点对点都不进码，没有允许的地址就出不了码。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  pairingPayload,
  pairingText,
  pairingHasAddress,
  restrictPairingPayload,
  pairingAllowlistOf,
} = require('../lib/relay/pairing-payload.cjs');
const { configOf, RemoteControlSettingsSchema } = require('../lib/relay/config-store.js');
const { defaultState } = require('../lib/relay/core.js');

const PORT = 18787;
const ALLOWED = 'http://100.64.0.10:18787';
const stateOf = (extra = {}) => ({
  name: 'host',
  instanceId: 'i1',
  pairingCode: '123456',
  pairingTicket: 'x'.repeat(43),
  enabled: true,
  relayUrl: 'https://relay.example.com',
  lanEnabled: true,
  lanPort: PORT,
  manualLanUrl: ALLOWED,
  manualTcpUrl: 'tcp.example.com:9000',
  manualIpv6Url: 'http://[240e:338::998]:18787',
  zeroNewsUrl: 'https://zero.example.com',
  ...extra,
});
const decode = (text) => JSON.parse(decodeURIComponent(text.slice('dshpair://v1?data='.length)));

test('缺省不限制：空表 / 缺项 / 坏值生成的码与没有这个功能时逐字一致', () => {
  assert.deepEqual(defaultState().pairingAllowedUrls, []);
  assert.deepEqual(RemoteControlSettingsSchema({ name: '' }).pairingAllowedUrls, []);
  const plain = pairingPayload(stateOf(), PORT);
  for (const extra of [{ pairingAllowedUrls: [] }, { pairingAllowedUrls: 'nope' }, { pairingAllowedUrls: ['  ', 7] }]) {
    assert.equal(pairingAllowlistOf(stateOf(extra)), null);
    const same = pairingPayload(stateOf(extra), PORT);
    assert.deepEqual(same.payload, plain.payload);
    assert.equal(same.text, plain.text);
  }
  assert.ok(plain.payload.relayUrl, '缺省照旧带中转');
  assert.ok(plain.payload.routes.length > 0, '缺省照旧带服务商线路');
});

test('限制模式：只留允许的直连地址，其余线路全剔', () => {
  const state = stateOf({ pairingAllowedUrls: [`${ALLOWED}/`] });
  const { payload, text } = pairingPayload(state, PORT);
  assert.deepEqual(Object.keys(payload).sort(),
    ['code', 'directUrl', 'instanceId', 'ipv6Candidates', 'lanUrls', 'name', 'proto', 'relayUrl', 'ticket', 'type', 'version']);
  assert.equal(payload.relayUrl, '');
  assert.deepEqual(payload.lanUrls, [ALLOWED]);
  assert.equal(payload.directUrl, ALLOWED);
  assert.deepEqual(payload.ipv6Candidates, []);
  assert.equal(payload.code, '123456');
  assert.equal(payload.ticket, 'x'.repeat(43));
  assert.deepEqual(decode(text), payload, '二维码原文就是削过的那份');
  assert.equal(pairingHasAddress(payload), true);
});

test('限制模式：后补的隧道 / 点对点再削一次；没有允许的地址就出不了码', () => {
  const state = stateOf({ pairingAllowedUrls: [ALLOWED] });
  const { payload } = pairingPayload(state, PORT);
  payload.tailcat = { version: 1, address: 'node.example', port: 1, key: 'k', proof: 'p', expiresAt: 1 };
  payload.p2p = { version: 1, peerKey: 'pk', port: 2 };
  restrictPairingPayload(payload, state);
  assert.equal(payload.tailcat, undefined);
  assert.equal(payload.p2p, undefined);
  assert.equal(decode(pairingText(payload)).lanUrls[0], ALLOWED);

  const other = stateOf({ pairingAllowedUrls: ['http://100.64.0.99:18787'] });
  const none = pairingPayload(other, PORT).payload;
  assert.deepEqual(none.lanUrls, []);
  assert.equal(none.directUrl, undefined);
  none.tailcat = { version: 1 };
  restrictPairingPayload(none, other);
  assert.equal(pairingHasAddress(none), false, '只剩隧道也不出码');

  const lanOff = pairingPayload(stateOf({ pairingAllowedUrls: [ALLOWED], lanEnabled: false }), PORT).payload;
  assert.deepEqual(lanOff.lanUrls, [], '局域网监听关掉时手填直连也不进码');
});

test('pairingAllowedUrls 进 configOf 投影，写回流程不会冲掉；坏值被 schema 拒', () => {
  assert.deepEqual(configOf(stateOf({ pairingAllowedUrls: [ALLOWED] })).pairingAllowedUrls, [ALLOWED]);
  assert.deepEqual(configOf({}).pairingAllowedUrls, []);
  assert.throws(() => RemoteControlSettingsSchema({ name: '', pairingAllowedUrls: [1] }));
});

test('出码路由在补完隧道 / 点对点之后、拼 text 之前收窄', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'routes', 'control-plane.js'), 'utf8');
  const restrict = src.indexOf('restrictPairingPayload(payload, source)');
  assert.ok(restrict > src.indexOf('payload.p2p = {'));
  assert.ok(restrict < src.indexOf('const text = pairingText(payload)'));
});
