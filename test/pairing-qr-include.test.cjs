// 2026-11-30：放大二维码的五类勾选回归：默认全选逐字不变、只留手填、全不选不出空码。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  pairingPayload,
  pairingHasAddress,
  parsePairingInclude,
  filterPairingInclude,
  PAIRING_INCLUDE_KEYS,
} = require('../lib/relay/pairing-payload.cjs');

const PORT = 18787;
const stateOf = (extra = {}) => ({
  name: 'host',
  instanceId: 'i1',
  pairingCode: '123456',
  pairingTicket: 'x'.repeat(43),
  enabled: true,
  relayUrl: 'https://relay.example.com',
  lanEnabled: true,
  lanPort: PORT,
  manualLanUrl: 'https://manual.example.com',
  manualIpv4Url: 'https://8.8.4.4',
  manualTcpUrl: 'tcp.example.com:9000',
  manualIpv6Url: 'http://[240e:338::998]:18787',
  ...extra,
});
const fresh = () => pairingPayload(stateOf(), PORT);

test('默认全选：参数缺失与五类全选生成的码逐字一致', () => {
  const plain = fresh();
  const all = fresh();
  filterPairingInclude(all.payload, PAIRING_INCLUDE_KEYS.join(','), stateOf());
  assert.equal(parsePairingInclude(null), null, '参数缺失就是全选');
  assert.equal(parsePairingInclude(PAIRING_INCLUDE_KEYS.join(',')), null, '五类全选等价于不过滤');
  assert.deepEqual(all.payload, plain.payload);
  assert.equal(all.text, plain.text);
});

test('只留手填：手填直连与手填 IPv4 保留，中转 / 自动发现 / IPv6 / TCP 全剔', () => {
  const { payload } = fresh();
  filterPairingInclude(payload, 'direct', stateOf());
  assert.equal(payload.relayUrl, undefined);
  assert.equal(payload.relayUrls, undefined);
  assert.equal(payload.ipv6Candidates, undefined);
  assert.equal(payload.tcpUrl, undefined);
  assert.equal(payload.directUrl, 'https://manual.example.com');
  assert.deepEqual(payload.lanUrls, ['https://manual.example.com', 'https://8.8.4.4']);
  assert.equal(pairingHasAddress(payload), true, '留手填也还是一张能配对的码');
});

test('只留自动发现：手填 / 中转 / IPv6 / TCP 桥都不进码', () => {
  const { payload } = fresh();
  filterPairingInclude(payload, 'lan', stateOf());
  assert.equal(payload.relayUrl, undefined);
  assert.equal(payload.directUrl, undefined);
  assert.equal(payload.tcpUrl, undefined);
  assert.equal(payload.ipv6Candidates, undefined);
  assert.ok(!payload.lanUrls.includes('https://manual.example.com'));
  assert.ok(!payload.lanUrls.includes('https://8.8.4.4'));
  assert.ok(!payload.lanUrls.includes('http://tcp.example.com:9000'));
});

test('全不选：削完没有任何地址，宿主不出空码；面板只提示不发请求', () => {
  const { payload } = fresh();
  filterPairingInclude(payload, '', stateOf());
  assert.deepEqual(payload.lanUrls, []);
  assert.equal(payload.relayUrl, undefined);
  assert.equal(payload.directUrl, undefined);
  assert.equal(payload.tcpUrl, undefined);
  assert.equal(payload.ipv6Candidates, undefined);
  assert.equal(pairingHasAddress(payload), false);

  const src = path.join(__dirname, '..', 'React', 'src');
  const card = fs.readFileSync(path.join(src, 'components', 'PairingCard.tsx'), 'utf8');
  assert.match(card, /if \(next\.length === 0\) return/, '空集合当场返回，不发取码请求');
  assert.match(card, /setQrInclude\(\[\.\.\.PAIRING_QR_KEYS\]\)/, '每次打开弹窗回到全选');
  assert.match(card, /panel\.pairing\.qrIncludeNone/, '空集合给提示');
});

test('服务商线路不在这五类里：routes 与它进 lanUrls 的那份兼容副本照旧', () => {
  const { payload } = pairingPayload(stateOf({ zeroNewsUrl: 'https://zero.example.com' }), PORT);
  filterPairingInclude(payload, 'tcp', stateOf({ zeroNewsUrl: 'https://zero.example.com' }));
  assert.deepEqual(payload.routes.map((row) => row.url), ['https://zero.example.com']);
  assert.ok(payload.lanUrls.includes('https://zero.example.com'));
  assert.equal(payload.tcpUrl, 'tcp.example.com:9000');
});

test('出码路由按 query 只过滤这一份 payload，取码那两行保持原样', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'routes', 'control-plane.js'), 'utf8');
  assert.match(src, /query\.get\('include'\)/);
  assert.match(src, /if \(include !== null\) pairingPayload\.filterInclude\(payload, include, source\)/);
  const snapshot = '    const source = previewUrl ? { ...state, relayUrl: previewUrl, relayUrls: [previewUrl] } : state\n    const { payload } = pairingPayload(source, lanPortInUse())\n';
  assert.ok(src.includes(snapshot), '票据复核的变异用例钉着这两行，不能改');
});

test('五类勾选与全不选提示在十一门语言里都齐', () => {
  const text = fs.readFileSync(
    path.join(__dirname, '..', 'React', 'src', 'lib', 'i18n', 'messages', 'panel.ts'), 'utf8');
  for (const suffix of ['Title', 'Relay', 'Lan', 'Direct', 'Ipv6', 'Tcp', 'None']) {
    const key = `panel.pairing.qrInclude${suffix}`;
    const count = (text.match(new RegExp(`'${key.replaceAll('.', '\\.')}':`, 'g')) ?? []).length;
    assert.equal(count, 11, `${key} 要十一门语言都有`);
  }
});
