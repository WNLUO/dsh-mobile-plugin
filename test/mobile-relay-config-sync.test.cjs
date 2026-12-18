// 2026-12-19：心跳与线路现场把「配置里那一组中转地址」单独报出来，清空才能同步到手机。
'use strict';

/**
 * 中转配置同步形状（宿主侧）：`/status` 与 `device/route-state` 快照都要带配置组。
 *
 * 为什么单列一格：运行线路（`relayUrl` / `relayUrls`）回答「此刻隧道连到哪」，清空中转后
 * 旧隧道还没断干净的那几秒它仍是老地址。手机只跟运行线路的话，清掉的中转会立刻被写回来。
 * 配置组（`relayConfigUrls`）回答「用户配了哪几条」，配合 `remoteEnabled` 才能表达
 * 「远程开着、但一条地址都没有」这个清空形状。
 *
 * 变更即推靠的是既有机制：`device/route-state` 每两秒比一次整份快照，配置组变了就推一帧，
 * 手机收到立刻补一发心跳。这里钉住两处都接上了这份来源。
 */

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');

/** 假 ServerResponse：只记账，够 `sendJson` 用。 */
function fakeRes() {
  const res = { status: 0, raw: '', headersSent: false };
  res.writeHead = (status) => { res.status = status; res.headersSent = true; };
  res.setHeader = () => {};
  res.write = () => true;
  res.end = (chunk) => { res.raw = String(chunk == null ? '' : chunk); res.writableEnded = true; };
  return res;
}

/** 装一次路由表，取心跳那条。候选与端口可注入，其余按「没配」给空。 */
function mountStatus(state, { lanPort = 0, lan = [], ipv6 = [] } = {}) {
  const { registerMobileRoutes } = require('../lib/routes/mobile-api.js');
  const routes = [];
  registerMobileRoutes({
    registerRoute: (route) => routes.push(route),
    registerUpgradeRoute: () => {},
    guarded: (handler) => handler,
    state,
    hostMetadata: () => ({}),
    getSidecarSnapshot: () => ({ tunnel: { state: 'connected', relayUrl: 'https://relay.example.com' } }),
    safeLanCandidates: () => lan,
    safeIpv6Candidates: () => ipv6,
    lanPortInUse: () => lanPort,
    preview: { handleUpgrade() {} },
    core: {},
    pairingApproval: null,
  });
  const route = routes.find((item) => item.path === '/api/mobile/v1/status');
  assert.ok(route, '没装出心跳 /api/mobile/v1/status');
  return route;
}

async function readStatus(state, options) {
  const res = fakeRes();
  await mountStatus(state, options).handler({}, {
    url: '/api/mobile/v1/status', method: 'GET', headers: {}, socket: { remoteAddress: '127.0.0.1' },
  }, res);
  assert.equal(res.status, 200);
  return JSON.parse(res.raw);
}

test('心跳把配置组与运行线路分开报', async () => {
  const state = {
    instanceId: 'x', enabled: true,
    relayUrl: 'https://relay.example.com',
    relayUrls: ['https://relay.example.com', 'https://spare.example.com'],
  };
  const body = await readStatus(state);
  assert.deepEqual(body.relayConfigUrls, ['https://relay.example.com', 'https://spare.example.com'],
    '配置组要报全的那一组');
  assert.deepEqual(body.relayUrls, ['https://relay.example.com'],
    '运行线路那一格仍只报当前隧道，老手机读法不变');
  assert.equal(body.relayUrl, 'https://relay.example.com');
  assert.equal(body.remoteEnabled, true);
});

test('清空后配置组是空数组，远程仍开着', async () => {
  const state = { instanceId: 'x', enabled: true, relayUrl: '', relayUrls: [] };
  const body = await readStatus(state);
  assert.deepEqual(body.relayConfigUrls, [], '显式空数组才是「清空」的形状，手机据此清本机那份');
  assert.equal(body.remoteEnabled, true, '远程关着是另一件事：地址要留着等它回来');
  // 这正是配置组必须单列的原因：清空后旧隧道还没断干净，运行线路仍报着老地址。
  assert.equal(body.relayUrl, 'https://relay.example.com', '运行线路可能还是旧隧道那条');
  assert.deepEqual(body.relayUrls, ['https://relay.example.com']);
});

test('线路现场快照也带配置组与远程开关（变更即推的既有机制）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'routes', 'mobile-api.js'), 'utf8');
  assert(/relayConfigUrls: relayCore\.relayAddressesOf\(state\)\.relayUrls/.test(src),
    '快照里也要有配置组，配置一改这条流才会推');
  assert(/remoteEnabled: Boolean\(state\.enabled\)/.test(src),
    '清空与「远程关着」要在快照里就能分开');
});

test('心跳带上局域网 / 直连 / IPv6 / TCP 的配置视图', async () => {
  const state = {
    instanceId: 'x', enabled: true, relayUrl: '', relayUrls: [],
    lanEnabled: true, preferredLanAddress: '', manualLanUrl: '', manualIpv4Url: '',
    manualIpv6Url: 'http://[fd00::9]:51887', manualTcpUrl: 'direct.example.com:51887',
  };
  const body = await readStatus(state, {
    lanPort: 51887,
    lan: ['http://192.168.1.5:51887'],
    ipv6: ['http://[fd00::5]:51887'],
  });
  assert.deepEqual(body.addressConfig.lan, ['http://192.168.1.5:51887'], '局域网候选来自网卡那一份');
  // 手填那条在候选里是 `{ url, interface: 'manual', ... }`（与 `/connection-info` 同一形状），
  // 手机侧要能认这两种形态。
  assert.deepEqual(
    body.addressConfig.ipv6.map((item) => (typeof item === 'string' ? item : item.url)),
    ['http://[fd00::5]:51887', 'http://[fd00::9]:51887'],
    '手填的 IPv6 缀在网卡候选后面当兜底',
  );
  assert.equal(body.addressConfig.direct, '', '没填直连就是空串（明确报过 = 手机可以清）');
  assert.equal(body.addressConfig.tcp, 'direct.example.com:51887', 'TCP 目标同一份口径');
});

test('局域网关掉：候选与直连都报空，手机据此清掉那两条', async () => {
  const state = {
    instanceId: 'x', enabled: true, relayUrl: '', relayUrls: [],
    lanEnabled: false, manualLanUrl: 'https://direct.example.com', manualTcpUrl: '',
  };
  const body = await readStatus(state, { lanPort: 51887, lan: ['http://192.168.1.5:51887'] });
  assert.deepEqual(body.addressConfig.lan, [], '局域网关着就不报候选');
  assert.equal(body.addressConfig.direct, '', '局域网关着时直连那条也不报，手机跟着清');
});

test('两条出口（心跳 / 连接信息）共用同一份候选构建', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'routes', 'mobile-api.js'), 'utf8');
  assert(/const addressConfigOf = \(\) => \{/.test(src), '候选构建只写一处');
  assert(/const addressConfig = addressConfigOf\(\)/.test(src), '心跳用同一份');
  assert(/addressConfig: addressConfigOf\(\)/.test(src), '线路快照也用同一份');
  assert(/const \{ lan: candidates, ipv6, direct: directUrl \} = addressConfigOf\(\)/.test(src),
    '连接信息同源，不再各拼一遍');
});
