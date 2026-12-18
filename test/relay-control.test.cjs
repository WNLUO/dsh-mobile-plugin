// 2026-12-18：删掉改配置的两条 save 路由的用例（App 没有改中转地址的入口，插件也不再开写入口）。
// 假响应改用 this 写入，覆盖 EventEmitter 包裹后断言读不到响应体的情况。
// 验证移动中转配置、有界身份代测与代理诊断，并保留吊销响应收尾。
'use strict';

/**
 * 手机端读「这台设备的中转与连接配置」并做它的动作（重连 / 换码 / 吊销 / 重启 / 自检）——
 * 驱动真实现，不转写。配置本身只读：改中转地址只走电脑面板，手机这一侧没有写入口。
 *
 * 容易写错、而错了又很难在手机上发现的地方：
 *
 *  1. **配置投影不能回显注册密钥**：只报「设没设」。手机这边多回一格就等于多开一条
 *     「读出来抄走」的路。
 *  2. **会掐断隧道的动作必须「先回包再动手」**：响应发不出去时，任何「返回结果」的设计都是
 *     假的。所以这里断言「handler 返回时，副作用还没发生」。
 *  3. **吊销全部要真的吊销三处**：中转授权、本机 `dshc_` 凭据、`lanSecret` 与配对码。只做
 *     一处都会留下还能用的旧凭据。
 *  4. **端口自检那两档特殊答案**：宿主自己的网页端口不能当直连端口；它自己正在监听的那个
 *     端口 `canListen` 必然失败，但那是「自己的」，不是「被占用」。
 */

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/**
 * 数据目录必须先改到临时目录，再 `require` 实现。
 *
 * `relay-control.js` 在模块求值时就通过 `relay/core.js` 算出状态文件路径；它调用的
 * `core.saveState(state)` 写的是**那个**路径。不隔离的话，跑一次这组测试就会把开发机
 * 真实的 `relay.json`（实例号 / `lanSecret` / 中转地址 / 配对码）换成下面的夹具，
 * 之后所有已配对手机一律 401 —— 2026-10-24 现场就是这么把两台设备连不上的。
 */
const DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-relay-control-'));
process.env.DSH_HOME = DSH_HOME;

const {
  createRelayControlHandlers,
  configView,
  AFTER_RESPONSE_MS,
} = require('../lib/mobile/relay-control.js');

/** 假响应：收下 sendJson 写出来的东西（一个对象既是 res 也是断言入口）。 */
function fakeRes() {
  const res = {
    status: 0,
    body: null,
    raw: '',
    // 用 `this` 而不是闭包里的 `res`：本文件有一个用例把 fakeRes() 的结果 Object.assign 到
    // EventEmitter（为了 emit('finish') 模拟 mux 排空），闭包会写到原始对象、断言看不到响应。
    writeHead(status) { this.status = status; },
    end(chunk) { this.raw = String(chunk); this.body = JSON.parse(this.raw); },
  };
  return res;
}

function fakeReq(body) {
  return { method: 'POST', [Symbol.asyncIterator]: undefined, on() {}, read: () => null, ...(body === undefined ? {} : { __body: body }) };
}

/** readJsonBody 从 req 读；这里造一个最小的可读流。 */
function reqWith(body) {
  const { Readable } = require('node:stream');
  const stream = Readable.from([JSON.stringify(body)]);
  stream.method = 'POST';
  return stream;
}

function baseState(over = {}) {
  return {
    enabled: true,
    relayUrl: 'https://relay.example.com',
    name: '我的 Mac',
    lanEnabled: true,
    lanPort: 18787,
    pairingPolicy: 'code',
    preferredLanAddress: '',
    registerSecret: 'shh-secret',
    instanceId: 'i1',
    lanSecret: 'old-secret',
    pairingCode: '123456',
    ...over,
  };
}

function makeDeps(over = {}) {
  const state = over.state || baseState();
  const calls = { update: [], sync: 0, restart: 0, revokeLocal: 0, saveState: 0, resolvePort: 0 };
  const deps = {
    state,
    settings: {
      // 真实 store 的 notify 会触发装配层那个订阅者（落盘 + 重配 sidecar）。这里用 sync 计数
      // 代表「推下去了」，才能真正断言「响应之前一次都没推」。
      notify() { calls.sync += 1; },
      async update(patch, options = {}) {
        calls.update.push(patch);
        Object.assign(state, patch);
        if (options.notify !== false) calls.sync += 1;
        return state;
      },
    },
    syncSidecar: async () => { calls.sync += 1; },
    restartSidecar: async () => { calls.restart += 1; },
    status: () => ({
      localPort: 3080,
      lan: { state: 'listening', port: state.lanPort },
      tunnel: { state: 'connected', error: null },
    }),
    resolveLanPort: async () => { calls.resolvePort += 1; return state.lanPort; },
    lanPortInUse: () => state.lanPort,
    getLanPortAdjusted: () => false,
    getSidecar: () => ({ request: async () => ({ revoked: 2 }) }),
    credentials: { revokeAllByInstance: () => { calls.revokeLocal += 1; return 1; } },
    activeGuard: () => ({
      faults: () => [{ at: 1, kind: 'unhandledRejection', message: '第一行\n第二行是堆栈', fatal: false }],
      stats: () => ({ total: 1, consecutive: 0, lastAt: 1, fatal: false }),
    }),
    probeUrls: async (urls) => urls.map((url) => ({ url, ms: url.includes('good') ? 12 : null })),
    ...over.deps,
  };
  return { deps, state, calls };
}

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

test('配置投影：注册密钥只报设没设，不回值', () => {
  const view = configView(baseState());
  assert.equal(view.registerSecretSet, true);
  assert.equal(Object.prototype.hasOwnProperty.call(view, 'registerSecret'), false, '配置投影里不许出现 registerSecret 本身');
  assert.equal(configView(baseState({ registerSecret: '' })).registerSecretSet, false);
  // 两个手填地址都要回显给手机（空串 = 没填）：手机上这两条是只读展示。
  assert.equal(view.manualLanUrl, '');
  assert.equal(view.manualIpv6Url, '');
  assert.equal(configView(baseState({ manualIpv6Url: 'http://[240e::1]:18787' })).manualIpv6Url, 'http://[240e::1]:18787');
});

test('读配置：一次给全配置与地址候选', async () => {
  const { deps, state } = makeDeps({ state: baseState({ manualIpv6Url: 'http://[2001:4860:4860::8888]:18787' }) });
  const handlers = createRelayControlHandlers(deps);
  const res = fakeRes();
  await handlers.handleRelayConfig({}, {}, res);
  const body = res.body;
  assert.equal(body.ok, true);
  assert.equal(body.config.relayUrl, state.relayUrl);
  assert.equal(body.config.name, state.name);
  assert.equal(body.addresses.port, state.lanPort);
  assert.ok(Array.isArray(body.addresses.lan), '局域网候选要有一份');
  assert.ok(Array.isArray(body.addresses.ipv6), 'IPv6 候选要有一份');
  // 手填的 IPv6 直连地址单列一格回显，同时缀进同一份 `ipv6` 候选的最后（只追加、不删网卡候选）。
  assert.equal(body.addresses.manualIpv6, 'http://[2001:4860:4860::8888]:18787');
  const lastV6 = body.addresses.ipv6[body.addresses.ipv6.length - 1];
  assert.equal(lastV6.interface, 'manual', '手填那条要排最后当兜底');
  assert.equal(lastV6.url, 'http://[2001:4860:4860::8888]:18787');
});

test('配置只读：POST 到 /relay/config 也改不了配置（手机没有写入口）', async () => {
  // 改中转地址只走电脑面板；手机这一侧没有那个输入框，两条 save 路由就没有调用方，已随之删掉。
  // 这条钉住「删干净了」：handler 里不留存配置那一支，POST 退化成读一次，一个字段都不落盘。
  const { deps, calls, state } = makeDeps();
  const handlers = createRelayControlHandlers(deps);
  assert.deepEqual(Object.keys(handlers).filter((key) => /save|config/i.test(key)), ['handleRelayConfig'],
    '只剩只读那条，存配置的 handler 已随两条 save 路由一起删掉');
  const res = fakeRes();
  await handlers.handleRelayConfig({}, reqWith({ relayUrl: 'https://posted.example.com', relayUrls: ['https://posted.example.com'] }), res);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.config.relayUrl, 'https://relay.example.com', 'POST 只回读，不写配置');
  assert.equal(state.relayUrl, 'https://relay.example.com');
  assert.equal(calls.update.length, 0, '一个字段都不许落盘');
});

test('总开关：关掉遥控先回包再推配置', async () => {
  const { deps, calls, state } = makeDeps();
  const handlers = createRelayControlHandlers(deps);
  const res = fakeRes();
  await handlers.handleRelayToggle({}, reqWith({ enabled: false }), res);
  assert.equal(res.body.config.enabled, false);
  assert.equal(state.enabled, false);
  assert.equal(calls.sync, 0);
  await wait(AFTER_RESPONSE_MS + 60);
  assert.equal(calls.sync, 1);
});

test('重新生成配对码：码换了、票据也换了（只换一个等于没换）', async () => {
  const { deps, state } = makeDeps();
  const before = state.pairingCode;
  const handlers = createRelayControlHandlers(deps);
  const res = fakeRes();
  await handlers.handleRelayRegenerate({}, {}, res);
  assert.equal(res.body.ok, true);
  assert.equal(typeof res.body.pairingCode, 'string');
  assert.equal(state.pairingCode, res.body.pairingCode);
  assert.notEqual(state.pairingCode, before, '换码应该是真的换了一个');
});

test('吊销全部：要带 confirm，且三处都吊销', async () => {
  const { deps, calls, state } = makeDeps();
  const handlers = createRelayControlHandlers(deps);
  const res = fakeRes();
  await handlers.handleRelayRevokeAll({}, reqWith({}), res);
  assert.equal(res.status, 400, '没带 confirm 必须拒');

  const ok = fakeRes();
  await handlers.handleRelayRevokeAll({}, reqWith({ confirm: true }), ok);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.started, true);
  assert.equal(calls.revokeLocal, 1, '凭据及时失效，回执承载连接由mux有界排空后关闭');
  await wait(AFTER_RESPONSE_MS + 120);
  assert.equal(calls.revokeLocal, 1, '本机凭据要吊销');
  assert.notEqual(state.lanSecret, 'old-secret', 'lanSecret 必须轮换，否则旧的局域网凭据还能用');
  assert.equal(typeof state.pairingCode, 'string');
});

test('重启后台服务：没有这个能力时回 409，不假装已经开始', async () => {
  const { deps } = makeDeps({ deps: { restartSidecar: null } });
  const handlers = createRelayControlHandlers(deps);
  const res = fakeRes();
  await handlers.handleRelayRestartSidecar({}, {}, res);
  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, 'restart-unavailable');
});

test('端口自检：自己的网页端口、自己正在监听的端口、被占用，三档分开', async () => {
  const { deps } = makeDeps();
  const handlers = createRelayControlHandlers(deps);

  const webPort = fakeRes();
  await handlers.handleRelayCheckPort({}, reqWith({ port: 3080 }), webPort);
  assert.equal(webPort.body.reason, 'host-web-port');

  const ours = fakeRes();
  await handlers.handleRelayCheckPort({}, reqWith({ port: 18787 }), ours);
  assert.equal(ours.body.ours, true);
  assert.equal(ours.body.available, true);

  const bad = fakeRes();
  await handlers.handleRelayCheckPort({}, reqWith({ port: 10 }), bad);
  assert.equal(bad.body.reason, 'out-of-range');
});

test('测速：只测配置里登记过的中转候选、最多 8 条，不把宿主当任意地址探测器', async () => {
  const seen = [];
  const { deps } = makeDeps({ deps: { probeUrls: async (urls) => { seen.push(...urls); return urls.map((url) => ({ url, ms: 5 })); } } });
  const handlers = createRelayControlHandlers(deps);
  const urls = [
    'https://relay.example.com',           // 配置里那条 → 测
    'https://relay.example.com/',          // 同 host 带斜杠 → 测
    'ftp://relay.example.com',             // 非 http(s) → 丢
    'http://192.168.1.5:8080',             // 私网地址不在配置里 → 丢（内网扫描）
    'http://127.0.0.1:18787',              // 回环不在配置里 → 丢
    'https://evil.example.com',            // 其它域名 → 丢
    ...Array.from({ length: 10 }, (_, i) => `https://relay.example.com/${i}`), // 上限 8
  ];
  const res = fakeRes();
  await handlers.handleRelayProbe({}, reqWith({ urls }), res);
  assert.ok(seen.length <= 8, `最多测 8 条，实际 ${seen.length}`);
  assert.ok(seen.every((url) => /^https?:\/\//.test(url)), '只许 http(s)');
  assert.ok(seen.every((url) => new URL(url).host === 'relay.example.com'), '只测配置里登记过的中转 host');
});

test('手机代测复用严格身份探测，不追重定向且拒绝门户成功页', async (t) => {
  const http = require('node:http');
  const sockets = new Set();
  const paths = [];
  const server = http.createServer((req, res) => {
    paths.push(req.url);
    const body = req.url.startsWith('/valid/') ? { ok: true, service: 'dsh-mobile-relay' } : { ok: true, service: 'portal' };
    res.writeHead(req.url.startsWith('/redirect/') ? 302 : 200, { 'content-type': 'application/json', location: '/valid/api/mobile/v1/health' });
    res.end(JSON.stringify(body));
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const { deps } = makeDeps({ state: baseState({ relayUrl: url, relayUrls: [url] }), deps: { probeUrls: null } });
  const res = fakeRes();
  await createRelayControlHandlers(deps).handleRelayProbe({}, reqWith({ urls: [`${url}/valid`, `${url}/portal`, `${url}/redirect`] }), res);
  assert.equal(typeof res.body.results[0].ms, 'number');
  assert.equal(res.body.results[1].ms, null);
  assert.equal(res.body.results[2].ms, null);
  assert.deepEqual(paths.sort(), ['/valid/api/mobile/v1/health', '/portal/api/mobile/v1/health', '/redirect/api/mobile/v1/health'].sort());
});

test('代理提示接到现有诊断错误，只有配置证据时说明直连限制且不含代理值', async () => {
  const prior = process.env.HTTPS_PROXY;
  process.env.HTTPS_PROXY = 'http://name:{{PASSWORD_orcf3uws}}@private-proxy.example:8080';
  try {
    const { deps } = makeDeps({ deps: { status: () => ({ tunnel: { state: 'error', error: '注册超时' } }) } });
    const res = fakeRes();
    await createRelayControlHandlers(deps).handleRelayDiagnostics({}, {}, res);
    assert.match(res.body.tunnel.error, /HTTPS_PROXY/);
    assert.match(res.body.tunnel.error, /只支持直连出网/);
    assert.doesNotMatch(res.raw, /password|private-proxy|name:/);
  } finally {
    if (prior === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = prior;
  }
});

test('诊断：重建失败的台账报得出来（手机「运行状态」读的就是这一格）', async () => {
  const applyLedger = require('../lib/relay/apply-ledger.cjs');
  applyLedger.reset();
  applyLedger.recordFailure(new Error('sidecar facade request failed: 503 (注册超时)\n    at 堆栈第二行'), 'https://relay2.example.com');
  const { deps } = makeDeps();
  const handlers = createRelayControlHandlers(deps);
  const res = fakeRes();
  await handlers.handleRelayDiagnostics({}, {}, res);

  const apply = res.body.apply;
  assert.ok(apply && apply.lastFailure, '失败台账必须在诊断里，否则「保存成功然后掉线」永远查不出来');
  assert.equal(apply.lastFailure.message, 'sidecar facade request failed: 503 (注册超时)', '只留第一行，不搬堆栈');
  assert.equal(apply.lastFailure.target, 'https://relay2.example.com', '要能说出当时切的是哪个地址');
  assert.equal(typeof apply.lastFailure.at, 'number', '要带时间');
  assert.equal(apply.okAt, null, '还没成功过');

  applyLedger.recordSuccess();
  const ok = fakeRes();
  await handlers.handleRelayDiagnostics({}, {}, ok);
  assert.equal(typeof ok.body.apply.okAt, 'number', '之后成功过要看得出来');
  applyLedger.reset();
});

test('诊断：故障只搬最近几条、只留第一行（不搬堆栈）', async () => {
  const { deps } = makeDeps();
  const handlers = createRelayControlHandlers(deps);
  const res = fakeRes();
  await handlers.handleRelayDiagnostics({}, {}, res);
  const body = res.body;
  assert.equal(body.ok, true);
  assert.equal(body.faults.installed, true);
  assert.equal(body.faults.faults.length, 1);
  assert.equal(body.faults.faults[0].message, '第一行', '堆栈第二行不许出现在手机上');
  assert.equal(body.port.inUse, 18787);
});

test('诊断：插件版本 / 后台服务 / 镜像推送都报得出来，而密钥一格都不出现', async () => {
  const { deps } = makeDeps({
    deps: {
      status: () => ({
        enabled: true,
        localPort: 3080,
        appVersion: '0.4.4',
        platform: 'darwin',
        arch: 'arm64',
        osVersion: '23.6.0',
        instanceId: 'i1',
        pairingCode: '123456',
        registerSecret: 'shh-secret',
        lan: { state: 'listening', port: 18787 },
        tunnel: { state: 'connected', error: null },
        sidecar: { state: 'running', restarts: 2, restartedAt: 900, restartError: null },
        mirror: { pushedAt: 700, ok: false, error: 'push timeout' },
      }),
    },
  });
  const handlers = createRelayControlHandlers(deps);
  const res = fakeRes();
  await handlers.handleRelayDiagnostics({}, {}, res);
  const body = res.body;
  assert.equal(body.host.plugin, '0.4.4', '报障第一句就要问插件版本');
  assert.equal(body.host.webPort, 3080);
  assert.equal(body.relay.enabled, true);
  assert.equal(body.sidecar.state, 'running');
  assert.equal(body.sidecar.restarts, 2, '后台服务重启过几回要看得见');
  assert.equal(body.sidecar.restartError, null);
  assert.equal(body.mirror.ok, false);
  assert.equal(body.mirror.error, 'push timeout', '镜像推不动的原因要原样带出来');
  // 这条是底线：诊断面板会被用户复制给别人，密钥类字段一个都不许进响应。
  const raw = JSON.stringify(body);
  for (const secret of ['shh-secret', 'old-secret', '123456', 'i1']) {
    assert.equal(raw.includes(secret), false, `诊断响应里不许出现 ${secret}`);
  }
});

test('装配没接上时统一回 503，不是 500 代码错误', async () => {
  // 需要 relay.json 真值的那八条：没接线时回「这台没这个能力」，而不是让 handler 去读
  // undefined 被守卫兜成 500 internal（那种错在手机上跟「代码坏了」长得一样）。
  const needWiring = [
    'handleRelayConfig', 'handleRelayToggle', 'handleRelayRegenerate',
    'handleRelayRevokeAll', 'handleRelayReconnect', 'handleRelayRestartSidecar', 'handleRelayDiagnostics',
  ];
  const handlers = createRelayControlHandlers({});
  for (const name of needWiring) {
    const res = fakeRes();
    await handlers[name]({}, reqWith({ confirm: true, enabled: true, port: 18787 }), res);
    assert.equal(res.status, 503, `${name} 没接线时应该回 503`);
  }
  // 端口自检与测速不依赖 relay.json 的写入口，没接线也照常能答（只读、且自己会判形状）。
  const port = fakeRes();
  await handlers.handleRelayCheckPort({}, reqWith({ port: 10 }), port);
  assert.equal(port.body.reason, 'out-of-range');
});


test('凭据及时失效，回执承载连接有界排空后才重配sidecar', async () => {
  const { EventEmitter } = require('node:events');
  const order = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const { deps } = makeDeps({ deps: {
    credentials: {
      listDevices: () => { order.push('list'); return [{ deviceId: 'phone' }]; },
      revokeAllByInstance: () => { order.push('revoke'); return 1; },
    },
    dropDeviceStreams: (deviceId, res) => { order.push(`drop:${deviceId}`); res.__dshMuxDrained = gate; return 2; },
    dropAllDeviceStreams: () => { order.push('drop-all'); return 1; },
    getSidecar: () => ({ request: async () => { order.push('relay'); return { revoked: 1 }; } }),
  } });
  const handlers = createRelayControlHandlers(deps);
  const res = Object.assign(new EventEmitter(), fakeRes());
  await handlers.handleRelayRevokeAll({}, reqWith({ confirm: true }), res);
  assert.equal(res.body.started, true);
  assert.deepEqual(order, ['list', 'revoke', 'drop:phone', 'drop-all']);
  res.emit('finish');
  await Promise.resolve();
  assert.equal(order.includes('relay'), false, '本地finish不等于mux回执已排空');
  release();
  await wait(10);
  assert.equal(order.at(-1), 'relay');
});

test('吊销全部授权也撤掉总控的推送登记：回包之后按设备各撤一次', async (t) => {
  const { EventEmitter } = require('node:events');
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    posts.push({ url, ...init, payload: JSON.parse(init.body) });
    return { ok: true };
  });
  t.mock.method(console, 'warn', () => {});
  const { deps } = makeDeps({
    // 总控入口由配置给（内置地址已下线）：没有它就没有可撤的推送登记。
    state: baseState({ controlToken: 'control-token', controlUrl: 'https://control.example/findme' }),
    deps: {
      credentials: {
        // 同一台手机重复列出来也只撤一次。
        listDevices: () => [{ deviceId: 'phone-a' }, { deviceId: 'phone-b' }, { deviceId: 'phone-a' }],
        revokeAllByInstance: () => 2,
      },
    },
  });
  const handlers = createRelayControlHandlers(deps);
  const res = Object.assign(new EventEmitter(), fakeRes());
  await handlers.handleRelayRevokeAll({}, reqWith({ confirm: true }), res);
  assert.equal(res.body.started, true, '先回包（这一发会把请求方自己也踢掉）');
  assert.equal(posts.length, 0, '回包那一刻还没发撤销');
  res.emit('finish');
  await wait(10);
  assert.deepEqual(posts.map((post) => post.payload.deviceId).sort(), ['phone-a', 'phone-b'],
    '每台被吊销的手机各撤一次');
  for (const post of posts) {
    assert.match(post.url, /\/push\/token\/delete$/);
    assert.equal(post.method, 'POST');
    assert.equal(post.headers.authorization, 'Bearer control-token', '撤销用宿主那枚写令牌');
    assert.equal(post.headers['x-dsh-instance'], 'i1');
  }
});
