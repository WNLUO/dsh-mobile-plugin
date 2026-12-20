// 2026-12-21：刷新后把新出现的可用项并回勾选（手动取消的不动），并钉住面板这条接线。
// 2026-12-18：勾选扩到服务商 / Cloudflare；隧道 / P2P 都不再算配对入口。
// 2026-11-30：放大二维码的勾选回归：默认全选逐字不变、只留手填、全不选不出空码。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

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
  assert.match(card, /const keys = availableKeys\.length \? availableKeys : \[\.\.\.PAIRING_QR_KEYS\]/, '每次打开弹窗回到当前可用的全部');
  assert.match(card, /setQrPreviewError\(errorText\(err\)\)/, '取码失败保留勾选并把原因摆出来，不静默退回全选');
  assert.match(card, /panel\.pairing\.qrIncludeNone/, '空集合给提示');
});

test('服务商归 provider、Cloudflare 归 cloudflare：勾选能分别裁，兼容副本一起走', () => {
  const state = stateOf({ zeroNewsUrl: 'https://zero.example.com', cloudflareUrl: 'https://cf.example.com' });
  const full = pairingPayload(state, PORT).payload;
  assert.deepEqual(full.routes.map((row) => row.url), ['https://zero.example.com', 'https://cf.example.com']);

  const onlyProvider = pairingPayload(state, PORT).payload;
  filterPairingInclude(onlyProvider, 'provider', state);
  assert.deepEqual(onlyProvider.routes.map((row) => row.url), ['https://zero.example.com']);
  assert.ok(onlyProvider.lanUrls.includes('https://zero.example.com'), '勾中的服务商保留兼容副本');
  assert.ok(!onlyProvider.lanUrls.includes('https://cf.example.com'), '没勾的 Cloudflare 兼容副本也要剔掉');

  const onlyCf = pairingPayload(state, PORT).payload;
  filterPairingInclude(onlyCf, 'cloudflare', state);
  assert.deepEqual(onlyCf.routes.map((row) => row.url), ['https://cf.example.com']);
  assert.ok(onlyCf.lanUrls.includes('https://cf.example.com'));
  assert.ok(!onlyCf.lanUrls.includes('https://zero.example.com'));

  // 只勾 TCP：服务商和 Cloudflare 都不在码里，勾中的 TCP 仍在。
  const onlyTcp = pairingPayload(state, PORT).payload;
  filterPairingInclude(onlyTcp, 'tcp', state);
  assert.equal(onlyTcp.routes, undefined);
  assert.ok(!onlyTcp.lanUrls.includes('https://zero.example.com'));
  assert.ok(!onlyTcp.lanUrls.includes('https://cf.example.com'));
  assert.equal(onlyTcp.tcpUrl, 'tcp.example.com:9000');
});

test('只勾局域网但机器没有局域网地址：不出码，不再靠隧道 / P2P 撑出一张假码', () => {
  const state = stateOf({ lanEnabled: false, manualLanUrl: '', manualIpv4Url: '', zeroNewsUrl: '', cloudflareUrl: '' });
  const { payload } = pairingPayload(state, 0);
  filterPairingInclude(payload, 'lan', state);
  assert.equal(payload.relayUrl, undefined);
  assert.equal(payload.ipv6Candidates, undefined);
  assert.deepEqual(payload.lanUrls, []);
  assert.equal(pairingHasAddress(payload), false);
});

test('出码路由按 query 只过滤这一份 payload，取码那两行保持原样', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'routes', 'control-plane.js'), 'utf8');
  assert.match(src, /query\.get\('include'\)/);
  assert.match(src, /if \(include !== null\) pairingPayload\.filterInclude\(payload, include, source\)/);
  const snapshot = '    const source = previewUrl ? { ...state, relayUrl: previewUrl, relayUrls: [previewUrl] } : state\n    const { payload } = pairingPayload(source, lanPortInUse())\n';
  assert.ok(src.includes(snapshot), '票据复核的变异用例钉着这两行，不能改');
});

test('勾选与空态提示在十一门语言里都齐', () => {
  const text = fs.readFileSync(
    path.join(__dirname, '..', 'React', 'src', 'lib', 'i18n', 'messages', 'panel.ts'), 'utf8');
  for (const suffix of ['Title', 'Relay', 'Lan', 'Direct', 'Ipv6', 'Tcp', 'Provider', 'Cloudflare', 'None', 'Empty', 'Summary']) {
    const key = `panel.pairing.qrInclude${suffix}`;
    const count = (text.match(new RegExp(`'${key.replaceAll('.', '\\.')}':`, 'g')) ?? []).length;
    assert.equal(count, 11, `${key} 要十一门语言都有`);
  }
});

test('刷新 / 可用项变化：新出现的项并进勾选，手动取消的不动', async () => {
  const { mergeAppearedQrKeys } = await import(
    pathToFileURL(path.join(__dirname, '..', 'React', 'src', 'lib', 'pairing-include.ts')).href
  );
  // 打开弹窗时 available 是这四项，勾选等于它；用户随后手动取消了 lan。
  const opened = ['relay', 'lan', 'direct', 'ipv6'];
  const afterCancel = ['relay', 'direct', 'ipv6'];
  // 用户新填了 TCP 直连：刷新时宿主重取地址库，available 多出 tcp。
  const available = ['relay', 'lan', 'direct', 'ipv6', 'tcp'];

  assert.deepEqual(mergeAppearedQrKeys(afterCancel, opened, available), ['relay', 'direct', 'ipv6', 'tcp'],
    '新出现的 TCP 并进勾选');
  assert.ok(!mergeAppearedQrKeys(afterCancel, opened, available).includes('lan'),
    '手动取消过的 lan 留在 offered 里，不能被补回来');
  assert.deepEqual(mergeAppearedQrKeys(opened, opened, available), [...opened, 'tcp'],
    '没手动改动时同样只补新项，不整份重开');
  assert.equal(mergeAppearedQrKeys(afterCancel, available, available), null, '没有新项就不多发一次取码');

  // 接线：弹窗必须真的在可用项变化后走这条合并，否则源码改了界面还是旧集合。
  const src = path.join(__dirname, '..', 'React', 'src');
  const card = fs.readFileSync(path.join(src, 'components', 'PairingCard.tsx'), 'utf8');
  assert.match(card, /mergeAppearedQrKeys\(qrIncludeRef\.current, qrOfferedRef\.current, availableKeys\)/,
    '渲染后的 effect 要把新出现的项并进勾选');
  assert.match(card, /qrOfferedRef\.current = keys/, '打开弹窗时记下当时提供了哪些项');
  const consoleSrc = fs.readFileSync(path.join(src, 'Console.tsx'), 'utf8');
  assert.match(consoleSrc, /apiGet<PairingInfo>\('\/api\/relay\/pairing'\),\s*loadAddresses\(\)/,
    '刷新二维码要与重取配对信息同拍重取地址库');
});
