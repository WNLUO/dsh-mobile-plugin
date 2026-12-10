// 2026-12-10：快隧道没跑时残留的 trycloudflare 死地址不进码；命名隧道与正常运行照旧（反馈 3304:10144）。
// 2026-12-09：只有 mqtt lines 不算出码地址，http/tcp 线路仍算。
// 2026-12-09：二维码 routes 保留 mqtt，wss broker 不再混进 lanUrls 的直连候选。
// 2026-12-09：补 provision 缺失回归——MQTT 降级跳过，其它线路与整张配对码照常出。
// 2026-11-27：进码的服务商名字按二维码字节预算截短，完整名字仍在心跳与总控那份里。
// 配对二维码带上服务商线路：以后加服务商不用再改二维码（与心跳 / 总控同源）。
// 公用中转正式退役：码里不再塞内置地址，下面关于二维码兜底的旧断言不再成立。
// 2026-12-01：FRP 地址四种形态回归（裸 IPv6 规整 / 方括号 / http / IPv4）。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');

const { providerLinesOf } = require('../lib/relay/provider-lines.cjs');
const { pairingPayload, pairingHasAddress } = require('../lib/relay/pairing-payload.cjs');

const baseState = (extra = {}) => ({
  name: 'host',
  instanceId: 'a0c64d5c',
  pairingCode: '123456',
  pairingTicket: 'x'.repeat(43),
  relayUrl: '',
  lanEnabled: false,
  lanPort: 18787,
  ...extra,
});

test('providerLinesOf 把各家服务商折成同一份（http / tcp），空与重复丢掉', () => {
  const lines = providerLinesOf({
    zeroNewsUrl: 'https://zero.example.com/',
    jdxbUrl: 'nb.nblink.cc:15565',
    frpUrl: 'https://frp.example.com',
    customRoutes: [
      { url: 'https://zero.example.com', name: '重复', transport: 'http' },
      { url: 'host.example:9000', name: '自定义', transport: 'tcp' },
      { url: '   ', name: '空', transport: 'http' },
    ],
  });
  assert.deepEqual(lines, [
    { url: 'https://zero.example.com', name: 'ZeroNews', transport: 'http' },
    { url: 'nb.nblink.cc:15565', name: '节点小宝', transport: 'tcp' },
    { url: 'https://frp.example.com', name: 'FRP', transport: 'http' },
    { url: 'host.example:9000', name: '自定义', transport: 'tcp' },
  ]);
});

test('FRP 地址四种形态：裸 IPv6 规整成 [v6]:port 走 tcp，方括号 / http / IPv4 照旧', () => {
  const host = '2408:8220:2c12:3230:9c94:f830:bf82:2e83';
  const frpLine = (frpUrl) => providerLinesOf({ frpUrl }).find((row) => row.name === 'FRP');
  assert.deepEqual(frpLine(`${host}:15187`), { url: `[${host}]:15187`, name: 'FRP', transport: 'tcp' });
  assert.deepEqual(frpLine(`[${host}]:15187`), { url: `[${host}]:15187`, name: 'FRP', transport: 'tcp' });
  assert.deepEqual(frpLine(`http://[${host}]:15187`), { url: `http://[${host}]:15187`, name: 'FRP', transport: 'http' });
  assert.deepEqual(frpLine('1.2.3.4:8080'), { url: '1.2.3.4:8080', name: 'FRP', transport: 'tcp' });
});

test('没有服务商时二维码不多带 routes（老行为不回归）', () => {
  const { payload } = pairingPayload(baseState(), 18787);
  assert.equal(payload.routes, undefined);
});

test('服务商线路进二维码：每条带 url / transport / name', () => {
  const { payload } = pairingPayload(baseState({
    zeroNewsUrl: 'https://zero.example.com',
    customRoutes: [{ url: 'host.example:9000', name: '自定义', transport: 'tcp' }],
    cloudflareUrl: 'https://cf.example.com',
  }), 18787);
  assert.ok(Array.isArray(payload.routes), '服务商线路要进 routes 一栏');
  assert.deepEqual(payload.routes.map((row) => `${row.transport}:${row.url}`), [
    'http:https://zero.example.com',
    'tcp:host.example:9000',
    'http:https://cf.example.com',
  ], '顺序即配置顺序，Cloudflare 补在最后');
  assert.equal(payload.routes[2].name, 'Cloudflare');
});

test('只有 Cloudflare 时也只靠它就能配对（码里带得动）', () => {
  const { payload } = pairingPayload(baseState({ cloudflareUrl: 'https://cf.example.com' }), 18787);
  assert.deepEqual(payload.routes, [{ url: 'https://cf.example.com', transport: 'http', name: 'Cloudflare' }]);
});

test('快隧道没在跑：上代残留的死地址不进码；命名隧道与正常运行照旧', () => {
  const DEAD = 'https://inherited-id.trycloudflare.com';
  const NAMED = 'https://my-fixed.example.com';

  // ① 隧道没跑 + 状态里残留旧地址：routes 与老包读的 lanUrls 都不带这条死链，也不据此出码。
  const deadState = baseState({ cloudflareUrl: DEAD });
  const dead = pairingPayload(deadState, 0, { cloudflareStatus: () => ({ running: false, url: '' }) }).payload;
  assert.equal(dead.routes, undefined, '进程没跑，残留的 trycloudflare 地址不写进 routes');
  assert.deepEqual(dead.lanUrls, [], '也不复制进 lanUrls 兼容副本');
  assert.equal(pairingHasAddress(dead), false, '只剩这条死地址时不能据此出码');
  assert.equal(deadState.cloudflareUrl, DEAD, '只改发进码的那一份，不动宿主配置');

  // ② 真在跑、状态里那条就是本轮地址：照常写入。
  const live = pairingPayload(baseState({ cloudflareUrl: DEAD }), 18787, {
    cloudflareStatus: () => ({ running: true, url: DEAD }),
  }).payload;
  assert.deepEqual(live.routes, [{ url: DEAD, transport: 'http', name: 'Cloudflare' }]);
  assert.ok(live.lanUrls.includes(DEAD));
  assert.equal(pairingHasAddress(live), true, '正常运行时 Cloudflare 仍算可用地址');

  // 进程在跑但手里的地址换了：状态里那条仍是上代残留，不写。
  const stale = pairingPayload(baseState({ cloudflareUrl: DEAD }), 18787, {
    cloudflareStatus: () => ({ running: true, url: 'https://new-id.trycloudflare.com' }),
  }).payload;
  assert.equal(stale.routes, undefined, '本轮地址与状态里那条不一致，旧地址不能进码');

  // 命名隧道是用户自己账号下的固定域名，不是快隧道残留，不能随判活被误伤。
  const named = pairingPayload(baseState({ cloudflareUrl: DEAD, cloudflareNamedUrl: NAMED }), 18787, {
    cloudflareStatus: () => ({ running: false, url: '' }),
  }).payload;
  assert.deepEqual(named.routes, [{ url: NAMED, transport: 'http', name: 'Cloudflare' }]);
});

test('服务商线路条数封顶（码太密扫不出来）', () => {
  const customRoutes = Array.from({ length: 12 }, (_, i) => ({ url: `https://line-${i}.example.com`, transport: 'http' }));
  const { payload } = pairingPayload(baseState({ customRoutes }), 18787);
  assert.equal(payload.routes.length, 8);
});

test('进码的服务商名字按二维码预算截短（名字只给人看，长名字会把码撑爆）', () => {
  const { payload } = pairingPayload(baseState({
    customRoutes: [{ url: 'https://line.example.com', name: '名'.repeat(80), transport: 'http' }],
  }), 18787);
  assert.equal(payload.routes[0].name.length, 40);
  assert.equal(providerLinesOf({ customRoutes: [{ url: 'https://line.example.com', name: '名'.repeat(80) }] })[0].name.length, 80,
    '完整名字照旧留在心跳 / 总控那份清单里，只截二维码这一份');
});

test('同址已经在 lanUrls 里的线路不重复写进 routes', () => {
  // 手填直连 = ZeroNews 地址（用户点过「从 ZeroNews 读取」）：二维码里只该出现一次。
  const { payload } = pairingPayload(baseState({
    lanEnabled: true,
    manualLanUrl: 'https://zero.example.com',
    zeroNewsUrl: 'https://zero.example.com',
  }), 18787);
  assert.ok(payload.lanUrls.includes('https://zero.example.com'));
  assert.equal(payload.routes, undefined, '同址已进 lanUrls，不再重复占字节');
});

test('pairingHasAddress：只配服务商线路也算有可用地址', () => {
  // 出码前那道判定以前只看中转和局域网，把只接一家服务商的机器挡在门外（二维码出不来）。
  const { payload } = pairingPayload(baseState({ zeroNewsUrl: 'https://zero.example.com' }), 18787);
  // 服务商线路进码后它自己就是老包能拨的地址：relayUrl 空、内置地址不再写，
  // 但 lanUrls 里有服务商地址，「服务商线路算可用地址」这条判据本身没变。
  assert.equal(payload.relayUrl, '', '配了服务商就不塞内置地址');
  assert.equal(payload.lanUrls.length, 1);
  assert.ok(payload.lanUrls.includes('https://zero.example.com'), '服务商 http 线路按直连进 lanUrls');
  assert.ok(payload.routes.length > 0);
  assert.equal(pairingHasAddress(payload), true, '服务商线路要算可用地址');

  const cfOnly = pairingPayload(baseState({ cloudflareUrl: 'https://cf.example.com' }), 18787).payload;
  assert.equal(cfOnly.relayUrl, '', '只有 Cloudflare 也不塞内置地址');
  assert.ok(cfOnly.lanUrls.includes('https://cf.example.com'));
  assert.equal(pairingHasAddress(cfOnly), true, '只有 Cloudflare 时也算');
});

test('老包可用的线路都写进 lanUrls：http 服务商进，tcp 服务商不进', () => {
  const { payload } = pairingPayload(baseState({
    zeroNewsUrl: 'https://zero.example.com',
    customRoutes: [{ url: 'host.example:9000', name: '自定义', transport: 'tcp' }],
  }), 18787);
  assert.deepEqual(payload.lanUrls, ['https://zero.example.com'], 'tcp 类不塞进 lanUrls，会被当 http 拨不通');
  assert.deepEqual(payload.routes.map((row) => `${row.transport}:${row.url}`), [
    'http:https://zero.example.com', 'tcp:host.example:9000',
  ]);
});

test('MQTT 线路在 routes 里保持 mqtt，wss broker 不进 lanUrls（真实 http 照旧进）', () => {
  // wss broker 只是 MQTT 送文字用的通道：App 侧只收 http/https 当拨号地址，写进 lanUrls
  // 会被静默丢弃，还白占二维码字节、扰乱候选顺序；mqtt 那档只走 routes。
  const mqttA = 'wss://broker-cn.emqx.io:8084/mqtt';
  const mqttB = 'wss://broker.hivemq.com:8884/mqtt';
  const { payload } = pairingPayload(baseState({
    zeroNewsUrl: 'https://zero.example.com',
    mqttLines: [{ url: mqttA }, { url: mqttB }],
  }), 18787);
  assert.deepEqual(payload.routes.map((row) => `${row.transport}:${row.url}`), [
    'http:https://zero.example.com', `mqtt:${mqttA}`, `mqtt:${mqttB}`,
  ], 'MQTT 两档都不能降格成 http，仍按配置顺序留在 routes');
  assert.deepEqual(payload.lanUrls, ['https://zero.example.com'], 'wss broker 不进直连候选，真实 http 线路照旧进（老包兼容）');
  assert.ok(payload.lanUrls.every((url) => !url.startsWith('wss://')));

  // lanPort 传 0 关掉本机 IPv6 候选，只留 mqtt 这一条；线路本身仍在 routes 供新版 App 显示。
  const mqttOnly = pairingPayload(baseState({ mqttLines: [{ url: mqttA }] }), 0).payload;
  assert.deepEqual(mqttOnly.lanUrls, []);
  assert.deepEqual(mqttOnly.routes.map((row) => `${row.transport}:${row.url}`), [`mqtt:${mqttA}`]);
  assert.equal(pairingHasAddress(mqttOnly), false, '扫码那一刻 mqtt 不是拨号候选，不能据此出码');
});

test('pairingHasAddress：只有 mqtt 不出码，任一 http/tcp 线路照旧出码', () => {
  const mqttUrl = 'wss://broker-cn.emqx.io:8084/mqtt';
  assert.equal(pairingHasAddress({
    routes: [{ transport: 'mqtt', url: mqttUrl }],
  }), false, 'mqtt 只送文字，扫码没有可拨地址');

  const withHttp = pairingPayload(baseState({
    zeroNewsUrl: 'https://zero.example.com',
    mqttLines: [{ url: mqttUrl }],
  }), 0).payload;
  assert.equal(pairingHasAddress(withHttp), true, '有 http 线路时照旧出码');

  const withTcp = pairingPayload(baseState({
    customRoutes: [{ url: 'host.example:9000', name: '自建', transport: 'tcp' }],
    mqttLines: [{ url: mqttUrl }],
  }), 0).payload;
  assert.equal(pairingHasAddress(withTcp), true, '有 tcp 线路时照旧出码');

  assert.equal(pairingHasAddress({ routes: [{ transport: 'http', url: 'https://a.example' }] }), true);
  assert.equal(pairingHasAddress({ routes: [{ transport: 'tcp', url: 'host:9000' }] }), true);
});

test('只配 tcp 类服务商线路：码里不再塞内置地址', () => {
  // iOS 老包没有原生转发模块时拨不了裸 TCP：二维码只带电脑自己配的线路，没有就是没有。
  const { payload } = pairingPayload(baseState({
    customRoutes: [{ url: 'host.example:9000', name: '自定义', transport: 'tcp' }],
  }), 18787);
  assert.equal(payload.relayUrl, '', 'tcp 服务商不算中转线路，不塞内置地址');
});

test('服务商地址同时是手填直连（同址被 routes 跳过）也不塞内置地址', () => {
  // 「从 ZeroNews 读取」会把同一地址写进手填直连：pairingRoutes 因同址已在 urls 而跳过它，
  // 但用户确实配了线路，码里只带自己配的线路。
  const { payload } = pairingPayload(baseState({
    lanEnabled: true,
    manualLanUrl: 'https://zero.example.com',
    zeroNewsUrl: 'https://zero.example.com',
  }), 18787);
  assert.ok(payload.lanUrls.includes('https://zero.example.com'));
  assert.equal(payload.routes, undefined, '同址不重复写进 routes');
  assert.equal(payload.relayUrl, '', '已配 http 服务商线路，不塞内置地址');
});

test('pairingHasAddress：裸载荷真的什么都没有时为假；公网 IPv6 单独算一条', () => {
  // 2026-11-29 需求变化：宿主侧拒公网 IPv6 配对的限制已删，二维码与心跳一直把 IPv6 当可用
  // 线路报给手机、App 也认它配对，唯独出码判据还拦着会让「只有 IPv6 的电脑」出不了码。
  // 于是从「IPv6 不算」改成「算」；全空 / null 依旧为假。
  assert.equal(pairingHasAddress({ lanUrls: [], relayUrl: '', ipv6Candidates: ['http://[240e::1]:18787'] }), true);
  assert.equal(pairingHasAddress({ lanUrls: [], relayUrl: '' }), false);
  assert.equal(pairingHasAddress(null), false);
});

test('空配置不再往码里塞内置地址，也不写回宿主配置', () => {
  const state = baseState();
  const { payload } = pairingPayload(state, 18787);
  assert.equal(payload.relayUrl, '', '什么都没配就没有中转地址');
  assert.equal(payload.relayUrls, undefined, '空配置不写数组，省码点');
  assert.equal(state.relayUrl, '', '只改发进码的那一份，state 不动');
  assert.equal(state.relayUrls, undefined, '宿主配置这一格没被写过');

  // 宿主已配自建时，自建照旧排在前面；废弃的内置地址由读盘/落盘清理，不在这里兜底。
  const own = pairingPayload(baseState({ relayUrl: 'https://own.example', relayUrls: ['https://own.example'] }), 18787).payload;
  assert.equal(own.relayUrl, 'https://own.example');
  assert.equal(own.relayUrls, undefined, '单条自建不写数组');
  assert.equal(own.relayUrls?.[0] ?? own.relayUrl, own.relayUrl, '首项恒等于 relayUrl');
});

/** 临时让 provision.cjs 加载失败（模拟回滚/裁剪包里没有 lib/mqtt），同步跑完立即还原。 */
function withoutProvision(fn) {
  const provisionPath = require.resolve('../lib/mqtt/provision.cjs');
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    let resolved;
    try { resolved = Module._resolveFilename(request, parent, isMain); } catch { return originalLoad.call(this, request, parent, isMain); }
    if (resolved === provisionPath) {
      const error = new Error("Cannot find module '../mqtt/provision.cjs'");
      error.code = 'MODULE_NOT_FOUND';
      throw error;
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return fn();
  } finally {
    Module._load = originalLoad;
  }
}

test('provision 模块缺失：MQTT 那条跳过，其它线路照常返回，整张配对码不炸', () => {
  const state = baseState({
    zeroNewsUrl: 'https://zero.example.com',
    jdxbUrl: 'nb.nblink.cc:15565',
    frpUrl: 'https://frp.example.com',
    customRoutes: [{ url: 'host.example:9000', name: '自定义', transport: 'tcp' }],
    mqttConnected: true,
    mqttUrl: 'wss://broker-cn.emqx.io:8084/mqtt',
    mqttLines: [{ url: 'wss://broker-cn.emqx.io:8084/mqtt' }],
  });
  withoutProvision(() => {
    const lines = providerLinesOf(state);
    assert.deepEqual(lines.map((row) => `${row.transport}:${row.url}`), [
      'http:https://zero.example.com',
      'tcp:nb.nblink.cc:15565',
      'http:https://frp.example.com',
      'tcp:host.example:9000',
    ], 'MQTT 整条跳过，已收集的线路一条不少');
    assert.ok(lines.every((row) => row.transport !== 'mqtt'), '缺失 provision 时不报 MQTT 线路');
    const { payload } = pairingPayload(state, 18787);
    assert.deepEqual(payload.routes.map((row) => `${row.transport}:${row.url}`), [
      'http:https://zero.example.com',
      'tcp:nb.nblink.cc:15565',
      'http:https://frp.example.com',
      'tcp:host.example:9000',
    ], '出码链路也活着，不再回 400/500 空码');
  });
});

test('provision 可用时 MQTT 线路仍按 labelOf 命名', () => {
  const lines = providerLinesOf({
    mqttConnected: true,
    mqttUrl: 'wss://broker-cn.emqx.io:8084/mqtt',
    mqttLines: [{ url: 'wss://broker.hivemq.com:8884/mqtt' }],
  });
  assert.deepEqual(lines, [
    { url: 'wss://broker.hivemq.com:8884/mqtt', name: 'MQTT HiveMQ', transport: 'mqtt' },
  ], '成功路径仍用 provision 的 labelOf，命名不变');
});
