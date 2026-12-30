// 2026-12-31：修生产装配断链——用 impl.js 原句构造宿主 pairingPayloadForHost 跑真实取码路径，去掉夹具手工补静态方法。
// 2026-12-31 需求变更（用户拍板默认精简）：无 ?include= 时宿主默认只出 relay,lan，无地址回退全量；
// 面板弹窗默认勾选与宿主对齐；相册扫码失败 11 语补可操作下一步。原「默认全选逐字一致」断言按新拍板改。
// 2026-12-21：刷新后把新出现的可用项并回勾选（手动取消的不动），并钉住面板这条接线。
// 2026-12-18：勾选扩到服务商 / Cloudflare；隧道 / P2P 都不再算配对入口。
// 2026-11-30：放大二维码的勾选回归：默认全选逐字不变、只留手填、全不选不出空码。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const {
  pairingPayload,
  pairingHasAddress,
  parsePairingInclude,
  filterPairingInclude,
  PAIRING_INCLUDE_KEYS,
  DEFAULT_PAIRING_INCLUDE,
} = require('../lib/relay/pairing-payload.cjs');
const { registerControlPlaneRoutes } = require('../lib/routes/control-plane.js');

const IMPL = path.join(__dirname, '..', 'lib', 'impl.js');
const CLI = path.join(__dirname, '..', 'lib', 'cli', 'pair.cjs');

/**
 * 按 impl.js 里生产装配的原句构造 `pairingPayloadForHost`，不另写一份、也不手工补静态方法。
 * impl.js 少挂一个静态方法，这里拿到的宿主包装就少一个，下面跑 /api/relay/pairing 当场转红。
 */
function hostPairingPayload(source = fs.readFileSync(IMPL, 'utf8')) {
  const at = source.indexOf('  const pairingPayloadForHost = Object.assign(');
  assert.ok(at >= 0, 'impl.js 找不到生产装配的 pairingPayloadForHost');
  const end = source.indexOf('\n  )', at);
  assert.ok(end > at, 'pairingPayloadForHost 构造结尾找不到');
  const snippet = source.slice(at, end + '\n  )'.length);
  const cloudflare = { status: () => ({}) };
  return new Function('pairingPayload', 'cloudflare', `${snippet}\nreturn pairingPayloadForHost;`)(pairingPayload, cloudflare);
}
const HOST_PAIRING_PAYLOAD = hostPairingPayload();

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

/** 只挂出码路由的轻量夹具：验证宿主默认出码口径，不碰真实网络与落盘。 */
function pairingRoutes(state, payloadForHost = HOST_PAIRING_PAYLOAD) {
  const table = new Map();
  registerControlPlaneRoutes({
    registerRoute: (route) => table.set(route.path, route.handler),
    localOnly: (_method, handler) => handler,
    sendJson: (res, status, body) => { res.status = status; res.body = body; },
    readJson: async (req) => req.body || {},
    settings: { update: async () => state },
    state,
    credentials: { listDevices: () => [], listHistory: () => [], listDevicesWithHistory: () => ({ devices: [], history: [] }) },
    status: () => ({}),
    pairingPayload: payloadForHost,
    lanPortInUse: () => PORT,
    getLanPortAdjusted: () => false,
    resolveLanPort: async () => PORT,
    syncSidecar: async () => {},
    sidecarToken: 'test',
  });
  return table;
}

const getPairing = async (state, query = '') => {
  const res = {};
  await pairingRoutes(state).get('/api/relay/pairing')(
    { method: 'GET', url: `/api/relay/pairing${query}` }, res);
  return res;
};
const decodedInvite = (res) => JSON.parse(new URL(res.body.text).searchParams.get('data'));

test('真实宿主包装跑通 /api/relay/pairing：默认精简、无地址回退与显式 include 全量真生效', async () => {
  const plain = await getPairing(stateOf());
  assert.equal(plain.status, 200, JSON.stringify(plain.body));
  assert.equal(decodedInvite(plain).ipv6Candidates, undefined, '生产包装默认不带 IPv6');
  assert.equal(decodedInvite(plain).directUrl, undefined, '生产包装默认不带手填直连');
  assert.ok(decodedInvite(plain).relayUrl, '生产包装默认带中转');

  const onlyProvider = {
    ...stateOf({ lanEnabled: false, manualLanUrl: '', manualIpv4Url: '' }),
    relayUrl: '', relayUrls: [], zeroNewsUrl: 'https://zero.example.com',
  };
  const fallback = await getPairing(onlyProvider);
  assert.equal(fallback.status, 200, JSON.stringify(fallback.body));
  assert.equal(decodedInvite(fallback).routes?.[0]?.url, 'https://zero.example.com',
    '默认精简无地址时，生产包装也要回退全量出码');

  const explicitAll = await getPairing(stateOf(), `?include=${PAIRING_INCLUDE_KEYS.join(',')}`);
  assert.equal(explicitAll.status, 200, JSON.stringify(explicitAll.body));
  assert.ok(decodedInvite(explicitAll).ipv6Candidates?.length > 0, '显式全选语义不变');
});

test('变异证明：拆掉 impl.js 的静态方法继承，真实宿主取码当场 TypeError', async () => {
  const impl = fs.readFileSync(IMPL, 'utf8');
  const broken = impl.replace('    pairingPayload,\n  )\n',
    "    { filterInclude: pairingPayload.filterInclude, parseInclude: pairingPayload.parseInclude },\n  )\n");
  assert.notEqual(broken, impl, '变异要真的命中 impl.js 的静态方法挂载');
  const brokenHandler = pairingRoutes(stateOf(), hostPairingPayload(broken)).get('/api/relay/pairing');
  await assert.rejects(
    () => brokenHandler({ method: 'GET', url: '/api/relay/pairing' }, {}),
    /pairingHasAddress is not a function/,
  );
  const restored = await getPairing(stateOf());
  assert.equal(restored.status, 200, '恢复原装配后真实宿主路径转绿');
});

test('默认精简（用户拍板推翻默认全选）：无 ?include= 只带 relay,lan；显式全选仍取全量', async () => {
  const state = stateOf();
  const plain = await getPairing(state);
  const explicitAll = await getPairing(state, `?include=${PAIRING_INCLUDE_KEYS.join(',')}`);
  assert.equal(plain.status, 200, JSON.stringify(plain.body));
  assert.equal(explicitAll.status, 200, JSON.stringify(explicitAll.body));
  assert.equal(DEFAULT_PAIRING_INCLUDE, 'relay,lan', '默认精简集合与面板勾选同源');
  // 低层 parsePairingInclude 的语义没变：缺参数/七档全选都等价于不过滤；
  // 默认精简是在出码路由层加的一层过滤，不污染 ?include= 的显式语义。
  assert.equal(parsePairingInclude(null), null);
  assert.equal(parsePairingInclude(PAIRING_INCLUDE_KEYS.join(',')), null);
  const minimal = decodedInvite(plain);
  const all = decodedInvite(explicitAll);
  assert.ok(minimal.relayUrl, '默认仍带中转');
  assert.equal(minimal.ipv6Candidates, undefined, '默认不带 IPv6');
  assert.equal(minimal.directUrl, undefined, '默认不带手填直连');
  assert.equal(minimal.tcpUrl, undefined, '默认不带 TCP');
  assert.notDeepEqual(minimal, all, '默认精简与显式全选不再逐字一致');
  assert.ok(plain.body.text.length < explicitAll.body.text.length, '精简默认字符数更少');
  const QRCode = require('qrcode');
  assert.ok(QRCode.create(plain.body.text, { errorCorrectionLevel: 'M' }).modules.size
    < QRCode.create(explicitAll.body.text, { errorCorrectionLevel: 'M' }).modules.size,
  '精简默认的 QR 模块数更低，相册/翻拍更容易认出');
});

test('默认精简无地址时回退全量：只配服务商或 IPv6 的机器照样能出码', async () => {
  const onlyProvider = {
    ...stateOf({ lanEnabled: false, manualLanUrl: '', manualIpv4Url: '', relayUrl: 'https://relay.example.com' }),
    relayUrl: '', relayUrls: [], zeroNewsUrl: 'https://zero.example.com',
  };
  const providerRes = await getPairing(onlyProvider);
  assert.equal(providerRes.status, 200, JSON.stringify(providerRes.body));
  assert.equal(decodedInvite(providerRes).routes?.[0]?.url, 'https://zero.example.com',
    '默认精简里没地址时回退全量，服务商线路仍进码');

  const onlyIpv6 = {
    ...stateOf({ lanEnabled: false, manualLanUrl: '', manualIpv4Url: '' }),
    relayUrl: '', relayUrls: [],
  };
  const ipv6Res = await getPairing(onlyIpv6);
  assert.equal(ipv6Res.status, 200, JSON.stringify(ipv6Res.body));
  assert.ok(decodedInvite(ipv6Res).ipv6Candidates?.length > 0, '只有公网 IPv6 时也回退全量出码');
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
  // 2026-12-31 需求变更（用户拍板默认精简）：弹窗默认勾选从「当前可用全部」改为 relay,lan，
  // 与宿主默认 include 一致（两档都没地址时按宿主回退口径用全部可用档）。
  assert.match(card, /const keys = availableKeys\.length \? availableKeys : \[\.\.\.PAIRING_QR_KEYS\]/, 'offer 仍记当前可用的全部');
  assert.match(card, /DEFAULT_PAIRING_QR_KEYS\.filter\(\(key\) => keys\.includes\(key\) && available\[key\]\)/, '默认勾选精简到 relay,lan');
  assert.match(card, /const checked = preferred\.length \? preferred : keys/, '精简档没地址时按宿主口径回退');
  assert.match(card, /setQrPreviewError\(errorText\(err\)\)/, '取码失败保留勾选并把原因摆出来，不静默退回全选');
  assert.match(card, /panel\.pairing\.qrIncludeNone/, '空集合给提示');
  const api = fs.readFileSync(path.join(src, 'lib', 'api.ts'), 'utf8');
  assert.match(api, /DEFAULT_PAIRING_QR_KEYS[^=]*= \['relay', 'lan'\]/, '默认勾选集合与宿主 DEFAULT_PAIRING_INCLUDE 同源');
  const html = fs.readFileSync(path.join(__dirname, '..', 'lib', 'panel', 'index.html'), 'utf8');
  assert.match(html, /\[`relay`,`lan`\]/, '面板产物未同步：默认勾选还是旧的当前可用全部');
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

test('出码路由按 query 只过滤这一份 payload，取码那两行保持原样，默认精简分支跟在其后', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'routes', 'control-plane.js'), 'utf8');
  assert.match(src, /query\.get\('include'\)/);
  assert.match(src, /if \(include !== null\) pairingPayload\.filterInclude\(payload, include, source\)/);
  const snapshot = '    const source = previewUrl ? { ...state, relayUrl: previewUrl, relayUrls: [previewUrl] } : state\n    const { payload } = pairingPayload(source, lanPortInUse())\n';
  assert.ok(src.includes(snapshot), '票据复核的变异用例钉着这两行，不能改');
  assert.match(src, /pairingPayload\.filterInclude\(payload, pairingPayload\.DEFAULT_PAIRING_INCLUDE, source\)/,
    '无 ?include= 时按默认精简集合过滤');
  assert.match(src, /if \(!pairingPayload\.pairingHasAddress\(payload\)\) \{\s*const full = pairingPayload\(source, lanPortInUse\(\)\)\.payload\s*Object\.assign\(payload, full\)/,
    '精简集合一条地址都没有时回退全量');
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

test('终端打码同步默认精简、无地址回退全量，显式 --include 保留覆盖能力', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pair-include-'));
  const state = stateOf();
  fs.writeFileSync(path.join(home, 'relay.json'), JSON.stringify(state, null, 2));
  const run = (args = []) => spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    env: { ...process.env, DSH_HOME: home },
  });
  const minimalSvg = path.join(home, 'minimal.svg');
  const allSvg = path.join(home, 'all.svg');
  const minimal = run(['--svg', minimalSvg]);
  const all = run(['--svg', allSvg, '--include', PAIRING_INCLUDE_KEYS.join(',')]);
  assert.equal(minimal.status, 0, minimal.stderr);
  assert.equal(all.status, 0, all.stderr);
  const svgModules = (file) => Number(fs.readFileSync(file, 'utf8').match(/viewBox="0 0 (\d+) \d+"/)[1]);
  assert.ok(svgModules(minimalSvg) < svgModules(allSvg),
    '终端默认精简码模块数比显式全选更少（画的是过滤后的 payload）');

  const onlyLan = run(['--include=lan']);
  assert.equal(onlyLan.status, 0, onlyLan.stderr);
  assert.match(onlyLan.stdout, /中转地址：（没配）/, '显式 --include=lan 裁掉中转，覆盖默认口径');
  const none = run(['--include=none']);
  assert.equal(none.status, 1);
  assert.match(none.stderr, /没有可用的中转、直连或服务商线路地址/, '显式参数不触发无地址回退');

  const providerHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pair-include-provider-'));
  fs.writeFileSync(path.join(providerHome, 'relay.json'), JSON.stringify({
    ...state, relayUrl: '', relayUrls: [], lanEnabled: false,
    manualLanUrl: '', manualIpv4Url: '', manualIpv6Url: '',
    zeroNewsUrl: 'https://zero.example.com',
  }, null, 2));
  const fallback = spawnSync(process.execPath, [CLI], {
    encoding: 'utf8',
    env: { ...process.env, DSH_HOME: providerHome },
  });
  assert.equal(fallback.status, 0, fallback.stderr);
  assert.match(fallback.stdout, /https:\/\/zero\.example\.com/, '只配服务商时终端默认码也回退全量出码');
});
