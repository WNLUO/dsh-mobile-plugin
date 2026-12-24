// 2026-12-25：打开入口只认宿主机本机回环 Host，外网域名/反代访问回 REMOTE_LOCAL_ONLY，不建网关不下发死链。
// 2026-12-16：钉住远程电脑管理口在宿主层声明 auth:anonymous，本机匿名可读、经代理转发仍拒。
'use strict';
// 除打开入口仅限宿主机本机回环外，管理动作不按来源拦截，只拒绝经中转 / 局域网代理转发来的请求；来访电脑清单与撤销响应不得包含密钥。
// 桌面壳入口带专属标记，普通浏览器入口保持原样；壳没起来时按原因码提示，原始 stderr 不外发。
// 2026-12-15：起壳前探测远端首页，起来后等标题；两处失败各带原因码回退浏览器。
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createRemoteRoutes, PREFIX, METHODS } = require('../lib/remote/routes.cjs');
const { REMOTE_ERROR_TEXT } = require('../lib/remote/controller.cjs');
async function invoke(routes, suffix, patch = {}) {
  const req = new EventEmitter();
  Object.assign(req, { method: suffix ? 'POST' : 'GET', url: '/api/relay/remote-computers' + suffix,
    socket: { remoteAddress: '127.0.0.1' }, headers: {
      host: '127.0.0.1:1234', origin: 'http://127.0.0.1:1234',
      'content-type': 'application/json', 'sec-fetch-site': 'same-origin',
    } }, patch);
  req.setEncoding = () => {};
  const res = { status: 0, headers: {}, setHeader(k, v) { this.headers[k] = v; },
    writeHead(status, headers) { this.status = status; Object.assign(this.headers, headers); },
    end(raw) { this.body = JSON.parse(raw); } };
  const work = routes.handler(suffix)(req, res);
  queueMicrotask(() => { req.emit('data', JSON.stringify(patch.body || {})); req.emit('end'); });
  await work;
  return res;
}
function setup() {
  const calls = [];
  const launches = [];
  const records = [{ deviceId: 'B', name: '出门电脑', createdAt: 1, remoteWeb: true, hash: 'hidden', deviceKey: 'private' },
    { deviceId: 'phone', name: '手机', createdAt: 1 }];
  // 挡位校验的真实判据在 router.setMode：这里照它实现（只有对方报来的通道可选），
  // 这样 `/mode` 的用例钉的是那条存在性校验，而不是假体缺方法抛错兜成 400。
  const selectable = ['auto', 'lan', 'ipv6', 'relay', 'tunnel', 'p2p'];
  const controller = { list: async () => [], open: async id => { calls.push(id); return { url: 'http://127.0.0.1:4321/', expiresAt: 5000 }; },
    probePage: async () => ({ ok: true, title: 'remote' }),
    diagnose: async id => { calls.push('diagnose:' + id); return [{ channel: 'lan', url: 'http://192.168.1.2:18787', ok: true, latencyMs: 5, errorCode: null }]; },
    setMode: async (id, mode) => { calls.push('mode:' + id + ':' + mode); if (!selectable.includes(mode)) throw Object.assign(new Error('这条线路当前不可用'), { code: 'bad-mode' }); },
    watchWindow: () => {} };
  const host = { mintInvite: async () => ({ invite: 'invite', expiresAt: 1000 }), revoke: id => calls.push('closed:' + id) };
  const credentials = { listRemoteComputers: () => records.filter(row => row.remoteWeb).map(row => ({ deviceId: row.deviceId, name: row.name, platform: '', lastSeenAt: 0, createdAt: row.createdAt })), revokeDevice: (instance, id) => { calls.push(instance + ':' + id); return 1; } };
  return { routes: createRemoteRoutes({ controller, host, credentials, instanceId: 'A', now: () => 100, launch: args => launches.push(args) }), calls, launches };
}
/** 起手就退出的壳进程，可带一段 stderr 尾部；没有参数时模拟没有 stderr 的占位子进程。 */
function crashedRoutes(stderrTail) {
  const child = new EventEmitter();
  child.exitCode = null;
  if (stderrTail !== undefined) child.shellStderrTail = stderrTail;
  setTimeout(() => { child.exitCode = 1; child.emit('exit', 1); }, 5);
  const controller = { list: async () => [], open: async () => ({ url: 'http://127.0.0.1:4321/', expiresAt: 5000 }), probePage: async () => ({ ok: true, title: 'remote' }), diagnose: async () => [], watchWindow: () => { throw new Error('不该记窗口'); } };
  const host = { mintInvite: async () => ({}), revoke: () => {} };
  const credentials = { listRemoteComputers: () => [], revokeDevice: () => 1 };
  return createRemoteRoutes({ controller, host, credentials, instanceId: 'A', now: () => 100, launch: () => child });
}
test('同源本机可查看来访电脑，结果不包含手机或凭据，能按设备撤销', async () => {
  const { routes, calls } = setup();
  const response = await invoke(routes, '');
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.authorizedComputers, [{ deviceId: 'B', name: '出门电脑', platform: '', lastSeenAt: 0, createdAt: 1 }]);
  const revoked = await invoke(routes, '/revoke', { body: { deviceId: 'B' } });
  assert.equal(revoked.body.revoked, 1);
  assert.deepEqual(calls, ['A:B', 'closed:B']);
});
test('管理口对宿主层声明匿名：本机匿名可读，经中转 / 局域网代理转发仍按 localOnly 拒绝', async () => {
  const { routes } = setup();
  const registered = [];
  routes.register(route => registered.push(route));
  const suffixes = Object.keys(METHODS);
  assert.equal(registered.length, suffixes.length);
  assert.deepEqual(registered.map(route => route.path).sort(), suffixes.map(suffix => PREFIX + suffix).sort());
  for (const route of registered) {
    assert.equal(route.kind, 'exact');
    assert.equal(route.auth, 'anonymous', `${route.path} 要在宿主层声明匿名，否则外部浏览器被登录网关挡成 401`);
  }
  // 用真正注册出去的那条列表 handler 走一遍，证明匿名放行的只是宿主登录网关，本机守卫没松。
  const list = { handler: () => registered.find(route => route.path === PREFIX).handler };
  const anonymous = await invoke(list, '', { headers: { host: '127.0.0.1:1234', 'content-type': 'application/json' } });
  assert.equal(anonymous.status, 200);
  assert.equal(anonymous.body.ok, true);
  const proxied = await invoke(list, '', { headers: { host: '127.0.0.1:1234', 'x-dsh-via': 'tunnel', 'content-type': 'application/json' } });
  assert.equal(proxied.status, 403);
  assert.equal(proxied.body.error.code, 'local_only');
});
test('经中转 / 局域网代理转发来的拒绝；本机回环放行打开，公网直连、局域网与跨站 Host 按打开来源判', async () => {
  const { routes, calls } = setup();
  for (const patch of [
    { headers: { host: '127.0.0.1:1234', 'x-dsh-via': 'tunnel', 'content-type': 'application/json' } },
    { headers: { host: '127.0.0.1:1234', 'x-dsh-instance': 'inst', 'content-type': 'application/json' } },
    { headers: { host: '127.0.0.1:1234', cookie: 'dsh_' + 'lan=tok', 'content-type': 'application/json' } },
  ]) assert.equal((await invoke(routes, '/open', { ...patch, body: { id: 'A' } })).status, 403);
  assert.deepEqual(calls, []);
  for (const host of ['127.0.0.1:1234', 'localhost:1234', 'localhost']) {
    assert.equal((await invoke(routes, '/open', { headers: { host, 'content-type': 'application/json' }, body: { id: 'A' } })).status, 200);
  }
  for (const patch of [
    { socket: { remoteAddress: '192.168.1.3' }, headers: { host: '192.168.1.3:3080', 'content-type': 'application/json' } },
    { socket: { remoteAddress: '203.0.113.5' }, headers: { host: 'panel.example.com', 'content-type': 'application/json' } },
    { headers: { host: 'evil.example', origin: 'http://evil.example', 'content-type': 'application/json' } },
  ]) assert.equal((await invoke(routes, '/open', { ...patch, body: { id: 'A' } })).status, 403);
  // 跨站 Origin 只要 Host 仍是本机回环就放行；本机 Host 也能起壳。
  assert.equal((await invoke(routes, '/open', { headers: { host: '127.0.0.1:1234', origin: 'http://127.0.0.1:5678', 'content-type': 'application/json' }, body: { id: 'A' } })).status, 200);
  assert.equal((await invoke(routes, '/open-shell', { headers: { host: 'localhost:1234', 'content-type': 'application/json' }, body: { id: 'A' } })).body.shellOpened, true);
  assert.deepEqual(calls, ['A', 'A', 'A', 'A', 'A']);
});

test('非宿主机本机回环 Host 访问 /open 与 /open-shell 一律拒绝，不建网关、不下发死链、不起壳', async () => {
  const { routes, calls, launches } = setup();
  for (const host of ['panel.example.com', 'nas.example:5000', '192.168.1.3:3080', '127.0.0.1.evil:1234', 'localhost.evil:1234']) {
    for (const suffix of ['/open', '/open-shell']) {
      const res = await invoke(routes, suffix, { headers: { host, 'content-type': 'application/json' }, body: { id: 'A' } });
      assert.equal(res.status, 403, `${suffix} ${host}`);
      assert.equal(res.body.ok, false);
      assert.equal(res.body.error.code, 'REMOTE_LOCAL_ONLY');
      assert.equal(res.body.error.message, REMOTE_ERROR_TEXT.REMOTE_LOCAL_ONLY);
      assert.match(res.body.error.message, /本机面板/);
      assert.equal(res.body.url, undefined, '不得下发本机回环死链');
    }
  }
  assert.deepEqual(calls, [], '不得调用 controller.open，也不得创建网关');
  assert.deepEqual(launches, [], '不得拉起桌面壳');
});
test('桌面壳入口带专属标记，普通浏览器入口不变，回包仍是不带标记的原地址', async () => {
  const { routes, launches } = setup();
  const shell = await invoke(routes, '/open-shell', { body: { id: 'A' } });
  assert.equal(shell.status, 200);
  assert.equal(shell.body.url, 'http://127.0.0.1:4321/');
  assert.equal(shell.body.shellOpened, true);
  assert.equal(launches.length, 1);
  const opened = new URL(launches[0].url);
  assert.equal(opened.origin, 'http://127.0.0.1:4321');
  assert.equal(opened.searchParams.get('shell'), '1');
  const browser = await invoke(routes, '/open', { body: { id: 'A' } });
  assert.equal(browser.status, 200);
  assert.equal(browser.body.url, 'http://127.0.0.1:4321/');
  assert.equal(launches.length, 1);
});

test('桌面壳进程起手就退出时回 shellOpened:false，让前端退回浏览器', async () => {
  const child = new EventEmitter();
  child.exitCode = null;
  setTimeout(() => { child.exitCode = 1; child.emit('exit', 1); }, 5);
  const controller = { list: async () => [], open: async () => ({ url: 'http://127.0.0.1:4321/', expiresAt: 5000 }), probePage: async () => ({ ok: true, title: 'remote' }), diagnose: async () => [], watchWindow: () => { throw new Error('不该记窗口'); } };
  const host = { mintInvite: async () => ({}), revoke: () => {} };
  const credentials = { listRemoteComputers: () => [], revokeDevice: () => 1 };
  const routes = createRemoteRoutes({ controller, host, credentials, instanceId: 'A', now: () => 100, launch: () => child });
  const response = await invoke(routes, '/open-shell', { body: { id: 'A' } });
  assert.equal(response.status, 200);
  assert.equal(response.body.shellOpened, false);
});

test('壳没起来时按 stderr 归类给原因码，原始 stderr 不外发', async () => {
  for (const [tail, reason] of [
    ['thread panic: ACCESS_DENIED (os error 5) at C:\\Users\\me\\AppData', 'shell-permission'],
    ['拒绝访问 dsh-mobile-shell.exe', 'shell-permission'],
    ['WebView2 0x800700AA resource busy', 'shell-webview'],
    ['some other crash', 'shell-generic'],
  ]) {
    const response = await invoke(crashedRoutes(tail), '/open-shell', { body: { id: 'A' } });
    assert.equal(response.status, 200);
    assert.equal(response.body.shellOpened, false);
    assert.equal(response.body.shellFailReason, reason);
    assert.doesNotMatch(JSON.stringify(response.body), /ACCESS_DENIED|os error 5|WebView2|0x800700AA|拒绝访问|AppData/);
  }
});

test('没有 stderr 的闪退子进程给通用原因码，既有占位 child 照旧判为起来', async () => {
  const response = await invoke(crashedRoutes(), '/open-shell', { body: { id: 'A' } });
  assert.equal(response.body.shellOpened, false);
  assert.equal(response.body.shellFailReason, 'shell-generic');
  const { routes, launches } = setup();
  const ok = await invoke(routes, '/open-shell', { body: { id: 'A' } });
  assert.equal(ok.body.shellOpened, true);
  assert.equal(launches.length, 1);
});

test('远端首页探测不过就不起壳，回 shell-no-page 让前端退回浏览器', async () => {
  const launches = [];
  const controller = { list: async () => [], open: async () => ({ url: 'http://127.0.0.1:4321/', expiresAt: 5000 }),
    probePage: async () => ({ ok: false, title: '' }), diagnose: async () => [],
    watchWindow: () => { throw new Error('不该记窗口'); } };
  const routes = createRemoteRoutes({ controller, host: { mintInvite: async () => ({}), revoke() {} },
    credentials: { listRemoteComputers: () => [], revokeDevice: () => 1 }, instanceId: 'A', now: () => 100,
    launch: (args) => launches.push(args) });
  const response = await invoke(routes, '/open-shell', { body: { id: 'A' } });
  assert.equal(response.status, 200);
  assert.equal(response.body.shellOpened, false);
  assert.equal(response.body.shellFailReason, 'shell-no-page');
  assert.equal(launches.length, 0, '探测不过不该拉起壳');
});

test('壳起来了但限时内拿不到标题就关掉它，回 shell-no-title', async () => {
  const killed = [];
  const child = { kill: () => killed.push(true) }; // 没有 once：存活判定按起来处理
  let probes = 0;
  const controller = { list: async () => [], open: async () => ({ url: 'http://127.0.0.1:4321/', expiresAt: 5000 }),
    probePage: async () => { probes += 1; return { ok: true, title: '' }; }, diagnose: async () => [],
    watchWindow: () => { throw new Error('不该记窗口'); } };
  const routes = createRemoteRoutes({ controller, host: { mintInvite: async () => ({}), revoke() {} },
    credentials: { listRemoteComputers: () => [], revokeDevice: () => 1 }, instanceId: 'A', now: () => 100,
    launch: () => child, titleWaitMs: 40, titlePollMs: 10 });
  const response = await invoke(routes, '/open-shell', { body: { id: 'A' } });
  assert.equal(response.body.shellOpened, false);
  assert.equal(response.body.shellFailReason, 'shell-no-title');
  assert.equal(killed.length, 1, '拿不到标题要把刚拉起的壳关掉');
  assert.ok(probes >= 2, '限时内要反复探测，不是只探一次就判死');
});

test('启动前没标题、限时内后来探测到标题，仍算壳打开成功', async () => {
  let probes = 0;
  let watched = 0;
  const child = { kill: () => { throw new Error('拿到标题不该关壳'); } };
  const controller = { list: async () => [], open: async () => ({ url: 'http://127.0.0.1:4321/', expiresAt: 5000 }),
    probePage: async () => { probes += 1; return { ok: true, title: probes >= 2 ? 'remote' : '' }; }, diagnose: async () => [],
    watchWindow: () => { watched += 1; } };
  const routes = createRemoteRoutes({ controller, host: { mintInvite: async () => ({}), revoke() {} },
    credentials: { listRemoteComputers: () => [], revokeDevice: () => 1 }, instanceId: 'A', now: () => 100,
    launch: () => child, titleWaitMs: 1000, titlePollMs: 5 });
  const response = await invoke(routes, '/open-shell', { body: { id: 'A' } });
  assert.equal(response.body.shellOpened, true);
  assert.equal(response.body.shellFailReason, undefined);
  assert.equal(probes, 2, '拿到标题就停止探测');
  assert.equal(watched, 1, '成功的壳照旧记为窗口');
});

test('GET不能触发续期，表单不能触发打开，错误不反射凭据', async () => {
  const { routes } = setup();
  assert.equal((await invoke(routes, '/renew', { method: 'GET' })).status, 405);
  assert.equal((await invoke(routes, '/open', { headers: { host: '127.0.0.1:1234', 'content-type': 'text/plain' } })).status, 415);
  const failed = await invoke(routes, '/open', { body: { id: '../secret-token' } });
  assert.equal(failed.status, 400);
  assert.doesNotMatch(JSON.stringify(failed.body), /secret-token/);
});

test('线路检测只接受POST且返回逐线路结果，id校验与其它路由一致', async () => {
  const { routes, calls } = setup();
  const res = await invoke(routes, '/diagnose', { body: { id: 'A' } });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.routes[0].channel, 'lan');
  assert.deepEqual(calls, ['diagnose:A']);
  assert.equal((await invoke(routes, '/diagnose', { method: 'GET' })).status, 405);
  assert.equal((await invoke(routes, '/diagnose', { body: { id: '../secret-token' } })).status, 400);
});

test('挡位存在性由控制器校验：只有对方确实报来的通道可选，其余给具体提示', async () => {
  const { routes, calls } = setup();
  const bad = await invoke(routes, '/mode', { body: { id: 'A', mode: 'direct' } });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.ok, false);
  assert.equal(bad.body.error.code, 'bad-mode');
  assert.equal(bad.body.error.message, '线路挡位不正确，请重新选择');
  const good = await invoke(routes, '/mode', { body: { id: 'A', mode: 'lan' } });
  assert.equal(good.status, 200);
  assert.equal(good.body.ok, true);
  assert.deepEqual(calls, ['mode:A:direct', 'mode:A:lan']);
});

test('协议版本不兼容单独返回 REMOTE_VERSION 文案', async () => {
  const controller = { list: async () => [], diagnose: async () => { throw Object.assign(new Error('Remote'), { code: 'REMOTE_VERSION' }); } };
  const routes = createRemoteRoutes({ controller, host: { mintInvite: async () => ({}), revoke() {} },
    credentials: { listRemoteComputers: () => [], revokeDevice() {} }, instanceId: 'A' });
  const res = await invoke(routes, '/diagnose', { body: { id: 'A' } });
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'REMOTE_VERSION');
  assert.equal(res.body.error.message, '对方插件版本不兼容，请升级到支持远程电脑的版本');
});
