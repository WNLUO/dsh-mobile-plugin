// 本次改动：反馈 6618:19735 —— 生成设备 frpc 配置的 localPort 必须取插件实绑局域网端口（含变异证明）。
// 2026-12-17：给其他设备生成配置前必须真正确认服务器还在。
// 裸 TCP 会被本机代理接住假成功；改用私钥 SSH 握手，服务器释放后不再发出永远连不通的配置。
// 2026-12-18：探活失败按原因分流提示：超时先提本机出站 22 被拦，密钥失败仍报服务器侧。
// 2026-12-19：反馈 5553 —— 瞬时握手超时不再一次就判连不上：只对连接超时重探一次，其余失败照旧不重试。
// 2026-12-21：反馈 6113 —— 握手阶段连接被重置也归本机出站被拦，不误报服务器已释放。
// 2026-12-21：反馈 6115 —— 检测口只认设备实际端口，备用端口探测不再覆盖最后一次设备检测结论。
'use strict';

/**
 * 「我的网络 → 生成设备配置」的守卫。
 *
 * 现场：服务器退款、IP 释放后，本机代理把任意地址的 TCP connect 都接住，
 * 老实现只探 TCP 就以为服务器还活着，照样发了配置、还占了一个端口。
 * 这里把「SSH 登录失败就不发配置、不占端口」钉在真实 handler 行为上，变异掉就红。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-frpc-liveness-'));
process.env.DSH_HOME = HOME;

const ROOT = path.join(__dirname, '..');
const SOURCE = path.join(ROOT, 'lib', 'agent', 'setup-frpc.js');
const SETUP_FILE = path.join(HOME, 'mobile-setup-state.json');
const TOKEN_DIR = path.join(HOME, 'mobile-deploy-frp');
const TOKEN_FILE = path.join(TOKEN_DIR, 'frp-token');

fs.mkdirSync(TOKEN_DIR, { recursive: true });
fs.writeFileSync(TOKEN_FILE, 'a1b2c3d4\n');

function seedSetup(extra = {}) {
  fs.writeFileSync(SETUP_FILE, JSON.stringify({
    serverIp: '47.109.44.124',
    region: 'cn-chengdu',
    securityGroupId: 'sg-test',
    frpPorts: [7000, 51887],
    ...extra,
  }));
}

/** 把真实 handler 装进假路由表；sshResults 按顺序喂给每次 SSH 握手（单个结果表示每次都一样）。 */
async function handlerFrom(modulePath, sshResults, pause = async () => {}, onAuthorize = null, routePath = '/api/relay/agent/setup-frpc', lanPortInUse = () => 51887) {
  const { registerAgentFrpcRoutes } = await import(modulePath);
  const queue = Array.isArray(sshResults) ? [...sshResults] : [sshResults];
  const routes = new Map();
  registerAgentFrpcRoutes({
    registerRoute: (route) => routes.set(route.path, route.handler),
    localOnly: (_method, handler) => handler,
    readJson: async () => ({}),
    sendJson: (res, _status, payload) => { res.body = payload; },
    sshLogin: async () => (queue.length > 1 ? queue.shift() : queue[0]),
    authorize: async (region, securityGroupId, range) => {
      if (onAuthorize) onAuthorize(range);
      return { ok: true };
    },
    pause,
    lanPortInUse,
  });
  return routes.get(routePath);
}

async function handlerWith(sshResults, pause, onAuthorize, lanPortInUse) {
  return handlerFrom('../lib/agent/setup-frpc.js', sshResults, pause, onAuthorize, '/api/relay/agent/setup-frpc', lanPortInUse);
}

async function checkHandler(modulePath = '../lib/agent/setup-frpc.js') {
  return handlerFrom(modulePath, { ok: true }, async () => {}, null, '/api/relay/agent/setup-frpc-check');
}

async function checkProbe(port, extra = {}) {
  seedSetup({
    serverIp: '127.0.0.1',
    frpPorts: [7000, 51887, 51888],
    lastDeviceCheck: { at: 1700000000000, ok: true, detail: '已为另一台设备生成端口 51888', port: 51888 },
    ...extra,
  });
  const before = fs.readFileSync(SETUP_FILE, 'utf8');
  const handler = await checkHandler();
  const res = {};
  await handler({ method: 'GET', url: `/api/relay/agent/setup-frpc-check?port=${port}` }, res);
  return { body: res.body, before, after: fs.readFileSync(SETUP_FILE, 'utf8') };
}

async function post(sshResults, pause, onAuthorize, extra = {}, lanPortInUse) {
  seedSetup(extra);
  const handler = await handlerWith(sshResults, pause, onAuthorize, lanPortInUse);
  const res = {};
  await handler({ method: 'POST', url: '/api/relay/agent/setup-frpc' }, res);
  return { body: res.body, state: JSON.parse(fs.readFileSync(SETUP_FILE, 'utf8')) };
}

test('服务器已释放（SSH 登不上）：不发配置、不占端口，报 server-unreachable', async () => {
  const { body, state } = await post({ ok: false, detail: 'Connection closed by 47.109.44.124 port 22' });
  assert.equal(body.ok, false);
  assert.equal(body.code, 'server-unreachable');
  assert.equal(body.content, undefined, '失败时绝不能发出配置文本');
  assert.match(body.error.message, /服务器已释放/);
  assert.deepEqual(state.frpPorts, [7000, 51887], '失败不能往状态里加端口');
  assert.equal(state.lastDeviceCheck.ok, false);
});

test('连不上是连接超时：先提本机出站 22 被拦，并能照着换网络/备用端口', async () => {
  const { body } = await post({ ok: false, detail: 'SSH 连接超时' });
  assert.equal(body.code, 'server-unreachable');
  assert.match(body.error.message, /本机网络拦了出站 22/);
  assert.match(body.error.message, /换网络/);
  assert.match(body.error.message, /备用端口/);
});

test('连不上是握手阶段连接被重置：按本机出站 22 被拦提示，不误报服务器已释放', async () => {
  const { body } = await post({ ok: false, detail: 'SSH 登录失败：kex_exchange_identification: read: Connection reset by peer' });
  assert.equal(body.code, 'server-unreachable');
  assert.match(body.error.message, /本机网络拦了出站 22/);
  assert.match(body.error.message, /换网络/);
  assert.match(body.error.message, /备用端口/);
  assert.doesNotMatch(body.error.message, /服务器已释放/);
});

test('连不上是密钥/主机密钥失败：仍报服务器侧，不提本机网络', async () => {
  const { body } = await post({ ok: false, detail: 'SSH 登录失败：Permission denied (publickey).' });
  assert.equal(body.code, 'server-unreachable');
  assert.match(body.error.message, /密钥/);
  assert.doesNotMatch(body.error.message, /本机网络|出站 22/);
});

test('首次握手瞬时超时、重探成功：配置照常生成，不推设备异常', async () => {
  let waited = 0;
  const { body, state } = await post(
    [{ ok: false, detail: 'SSH 连接超时' }, { ok: true }],
    async (ms) => { waited = ms; },
  );
  assert.equal(body.ok, true);
  assert.match(body.content, /remotePort = 51888/);
  assert.deepEqual(state.frpPorts, [7000, 51887, 51888]);
  assert.equal(state.lastDeviceCheck.ok, true);
  assert.equal(state.notice, undefined, '首次超时重探成功不能落异常通知');
  assert.ok(waited >= 2000 && waited <= 3000, `重探前应等两三秒，实际 ${waited}ms`);
});

test('两次握手都超时才报错：不发配置、不占端口，异常仍只落一条', async () => {
  const { body, state } = await post(
    [{ ok: false, detail: 'SSH 连接超时' }, { ok: false, detail: 'SSH 连接超时' }],
    async () => {},
  );
  assert.equal(body.ok, false);
  assert.equal(body.code, 'server-unreachable');
  assert.equal(body.content, undefined, '两次都失败时绝不能发出配置文本');
  assert.match(body.error.message, /本机网络拦了出站 22/);
  assert.deepEqual(state.frpPorts, [7000, 51887], '失败不能往状态里加端口');
  assert.match(String(state.notice), /设备接入/, '第二次仍失败才按原逻辑落异常通知');
});

test('认证失败不重试：第二次就算能登也不该发配置', async () => {
  const { body, state } = await post(
    [{ ok: false, detail: 'SSH 登录失败：Permission denied (publickey).' }, { ok: true }],
    async () => {},
  );
  assert.equal(body.code, 'server-unreachable');
  assert.equal(body.content, undefined);
  assert.deepEqual(state.frpPorts, [7000, 51887]);
});

test('服务器还在（SSH 登得上）：正常发配置、端口往后顺延', async () => {
  const { body, state } = await post({ ok: true });
  assert.equal(body.ok, true);
  assert.match(body.content, /remotePort = 51888/);
  assert.match(body.content, /serverAddr = "47\.109\.44\.124"/);
  assert.deepEqual(state.frpPorts, [7000, 51887, 51888]);
  assert.equal(state.lastDeviceCheck.ok, true);
});

test('生成设备配置时始终按该设备端口放行，旧的 securityGroupOpen=true 也不再跳过放行', async () => {
  const ranges = [];
  const { body, state } = await post({ ok: true }, async () => {}, (range) => ranges.push(range), { securityGroupOpen: true });
  assert.equal(body.ok, true);
  assert.deepEqual(ranges, ['51888/51888'], '只放行这台设备实际用的端口，不再开全端口');
  assert.equal(body.warning, '', '重复放行按成功处理，不提示用户');
  assert.deepEqual(state.frpPorts, [7000, 51887, 51888]);
});

test('本机局域网入口端口漂移：设备配置的 localPort 跟实绑端口走，远程端口与安全组口径不变', async () => {
  const ranges = [];
  const { body, state } = await post({ ok: true }, async () => {}, (range) => ranges.push(range), {}, () => 51923);
  assert.equal(body.ok, true);
  assert.match(body.content, /localPort = 51923/, '数据面要转发到插件实际绑定的局域网入口');
  assert.match(body.content, /remotePort = 51888/, '服务器侧端口仍按既有顺延规则分配');
  assert.match(body.note, /51923/, '提示的监听端口要与配置一致');
  assert.deepEqual(ranges, ['51888/51888'], '安全组仍按设备远程端口放行');
  assert.deepEqual(state.frpPorts, [7000, 51887, 51888]);
});

test('局域网未监听或取值无效：localPort 退回默认 51887', async () => {
  for (const port of [0, null, 70000, 'oops']) {
    const { body } = await post({ ok: true }, async () => {}, null, {}, () => port);
    assert.equal(body.ok, true);
    assert.match(body.content, /localPort = 51887/);
    assert.match(body.note, /51887/);
  }
});

test('变异：把 localPort 改回写死 51887，守卫必须红', async () => {
  const source = fs.readFileSync(SOURCE, 'utf8');
  const marker = '`localPort = ${localPort}`,';
  const mutant = source.replace(marker, '`localPort = ${LOCAL_PORT}`,');
  assert.notEqual(mutant, source, '变异点必须存在，否则这条守卫是摆设');

  const copy = path.join(path.dirname(SOURCE), `__setup-frpc-localport-mutant-${process.pid}.cjs`);
  fs.writeFileSync(copy, mutant);
  try {
    seedSetup();
    const handler = await handlerFrom(
      `${copy}?t=${Date.now()}`,
      { ok: true },
      async () => {},
      null,
      '/api/relay/agent/setup-frpc',
      () => 51923,
    );
    const res = {};
    await handler({ method: 'POST', url: '/api/relay/agent/setup-frpc' }, res);
    assert.equal(res.body.ok, true);
    assert.match(res.body.content, /localPort = 51887/, '变异后仍写死 51887，说明守卫依赖实绑端口取值');
    assert.doesNotMatch(res.body.content, /localPort = 51923/);
  } finally {
    fs.rmSync(copy, { force: true });
  }
});

test('变异：把 SSH 判据改回裸 TCP，守卫必须红', async () => {
  const source = fs.readFileSync(SOURCE, 'utf8');
  const mutant = source.replace('let alive = await ssh(serverIp);', 'let alive = { ok: true };');
  assert.notEqual(mutant, source, '变异点必须存在，否则这条守卫是摆设');

  // 变异副本必须和源码同目录，相对 import 才解析得到；跑完立刻删掉，只清这一轮生成的文件。
  const copy = path.join(path.dirname(SOURCE), `__setup-frpc-mutant-${process.pid}.cjs`);
  fs.writeFileSync(copy, mutant);
  try {
    const { registerAgentFrpcRoutes } = await import(`${copy}?t=${Date.now()}`);
    const routes = new Map();
    registerAgentFrpcRoutes({
      registerRoute: (route) => routes.set(route.path, route.handler),
      localOnly: (_method, handler) => handler,
      readJson: async () => ({}),
      sendJson: (res, _status, payload) => { res.body = payload; },
      sshLogin: async () => ({ ok: false }),
    });
    seedSetup();
    const res = {};
    await routes.get('/api/relay/agent/setup-frpc')({ method: 'POST', url: '/api/relay/agent/setup-frpc' }, res);
    assert.equal(res.body.ok, true, '变异后 SSH 失败仍发了配置，说明守卫依赖的正是这道判据');
  } finally {
    fs.rmSync(copy, { force: true });
  }
});

test('变异：去掉首次超时后的重探，守卫必须红', async () => {
  const source = fs.readFileSync(SOURCE, 'utf8');
  const mutant = source.replace(
    /if \(!alive\.ok && isHandshakeTimeout\(alive\.detail\)\) \{[\s\S]*?\n        \}/,
    '',
  );
  assert.notEqual(mutant, source, '变异点必须存在，否则这条守卫是摆设');

  const copy = path.join(path.dirname(SOURCE), `__setup-frpc-retry-mutant-${process.pid}.cjs`);
  fs.writeFileSync(copy, mutant);
  try {
    seedSetup();
    const handler = await handlerFrom(
      `${copy}?t=${Date.now()}`,
      [{ ok: false, detail: 'SSH 连接超时' }, { ok: true }],
    );
    const res = {};
    await handler({ method: 'POST', url: '/api/relay/agent/setup-frpc' }, res);
    assert.equal(res.body.ok, false, '去掉重探后首次超时仍发配置，说明守卫依赖的正是这次重探');
    assert.equal(res.body.code, 'server-unreachable');
  } finally {
    fs.rmSync(copy, { force: true });
  }
});

test('备用端口探测失败：照常回探测结果，不覆盖最后一次设备检测结论', async () => {
  const { body, before, after } = await checkProbe(63999);
  assert.equal(body.ok, true);
  assert.equal(body.reachable, false);
  assert.match(body.detail, /端口 63999 连不上/);
  assert.equal(after, before, '未使用端口的探测结果不能写回状态');
  assert.equal(JSON.parse(after).lastDeviceCheck.ok, true);
});

test('设备实际端口探测失败：仍把最后一次设备检测记为失败', async () => {
  const { body, before, after } = await checkProbe(51888);
  assert.equal(body.ok, true);
  assert.equal(body.reachable, false);
  assert.notEqual(after, before, '设备实际端口的探测结果仍要落状态');
  const last = JSON.parse(after).lastDeviceCheck;
  assert.equal(last.ok, false);
  assert.equal(last.port, 51888);
});

test('变异：去掉设备端口守卫，备用端口探测会覆盖结论，守卫必须红', async () => {
  const source = fs.readFileSync(SOURCE, 'utf8');
  const marker = 'const isDevicePort = ports.includes(port) || (Number.isInteger(lastPort) && lastPort === port);';
  const mutant = source.replace(marker, 'const isDevicePort = true;');
  assert.notEqual(mutant, source, '变异点必须存在，否则这条守卫是摆设');

  const copy = path.join(path.dirname(SOURCE), `__setup-frpc-check-mutant-${process.pid}.cjs`);
  fs.writeFileSync(copy, mutant);
  try {
    seedSetup({
      serverIp: '127.0.0.1',
      frpPorts: [7000, 51887, 51888],
      lastDeviceCheck: { at: 1700000000000, ok: true, detail: '已为另一台设备生成端口 51888', port: 51888 },
    });
    const before = fs.readFileSync(SETUP_FILE, 'utf8');
    const handler = await checkHandler(`${copy}?t=${Date.now()}`);
    const res = {};
    await handler({ method: 'GET', url: '/api/relay/agent/setup-frpc-check?port=63999' }, res);
    const after = fs.readFileSync(SETUP_FILE, 'utf8');
    assert.notEqual(after, before, '去掉守卫后备用端口探测仍写了状态，说明守卫正是这道判据');
    assert.equal(JSON.parse(after).lastDeviceCheck.ok, false);
  } finally {
    fs.rmSync(copy, { force: true });
  }
});
