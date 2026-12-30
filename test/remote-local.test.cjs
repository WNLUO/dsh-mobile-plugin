// 本地远程网页网关的真实 HTTP、流式上传、SSE 与 WebSocket 边界。
// 壳会话的专属标记只留在本机，页面脚本按会话分发，不进转发请求。
// 2026-11-24：本机端口跨打开稳定、静态资源按上游缓存头缓存都由这里钉住。
// 2026-12-15：上游只连不回时转发首字节超时回 502；首字节到了的慢响应不被误杀。
// 2026-12-15：远端首页探测只认非空 text/html 并带出标题，非网页 / 卡住都不认。
// 2026-12-29：用户拍板 5A：窗口仍在使用时自动续期，允许跨睡眠到期后复活；窗口全关/闲置仍按原语义到期。
// 2026-12-31：钉住首字节超时有界分档（选项/env/relay.json、下限 3s / 硬顶 90s、probe 短档 ≤10s）与 502/probe ok:false 收尾。
// 2026-12-31：变异 vm 上下文补 URL 等全局，先证未变异基线真绿，再证两条变异真转红。
'use strict';

const fs = require('node:fs');
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const vm = require('node:vm');
const { once } = require('node:events');
const { Duplex } = require('node:stream');
const { createRequire } = require('node:module');
const { WebSocket, WebSocketServer } = require('ws');
const { createLocalGateway, LEASE_MS, OPEN_MS } = require('../lib/remote/local.cjs');
const { preferredPortOf } = require('../lib/remote/local-port.cjs');
const {
  resolveTimeouts, clampTimeout, isLargeResource,
  FORWARD_TIMEOUT_MIN_MS, FORWARD_TIMEOUT_MAX_MS, FORWARD_TIMEOUT_DEFAULT_MS,
  LARGE_TIMEOUT_DEFAULT_MS, PROBE_TIMEOUT_DEFAULT_MS, PROBE_TIMEOUT_MAX_MS,
} = require('../lib/remote/local-upstream.cjs');

/** 变异用：按口径加载替换过源码的 local-upstream.cjs。 */
function upstreamFactory(mutate = (source) => source) {
  const file = require.resolve('../lib/remote/local-upstream.cjs');
  const module = { exports: {} };
  vm.runInNewContext(mutate(fs.readFileSync(file, 'utf8')), {
    module, exports: module.exports, require: createRequire(file),
    process, Buffer, URL, URLSearchParams, setTimeout, clearTimeout,
  });
  return module.exports;
}

function request(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers, agent: false }, (res) => {
      const parts = [];
      res.on('data', (part) => parts.push(part));
      res.once('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts).toString() }));
      res.once('error', reject);
    });
    req.once('error', reject);
    req.end(body);
  });
}

async function fixture(t, home) {
  const state = { requests: [], auth: 0, failedPosts: 0, uploadChunks: 0, renewals: [], dials: 0, failRenew: false };
  const token = 'remote-launch-secret';
  const cookie = 'dsh_browser=version1-secret';
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    state.requests.push({ url: req.url, method: req.method, headers: req.headers });
    const url = new URL(req.url, 'http://host');
    if (url.pathname === '/connect' && url.searchParams.get('token') === token) {
      res.writeHead(302, { 'set-cookie': 'dsh_browser=version2-api-peer; Path=/', location: '/api/remote.mux' }); res.end(); return;
    }
    if (url.pathname === '/' && url.searchParams.get('token') === token) {
      state.auth += 1;
      res.writeHead(303, { 'set-cookie': `${cookie}; Path=/; HttpOnly`, location: './' }); res.end(); return;
    }
    if (req.headers.cookie !== cookie) { res.writeHead(401); res.end('browser cookie version1 required'); return; }
    if (url.pathname === '/upload') {
      let bytes = 0;
      req.on('data', (part) => { bytes += part.length; state.uploadChunks += 1; });
      req.on('end', () => { res.writeHead(200); res.end(String(bytes)); }); return;
    }
    if (url.pathname === '/fail') {
      state.failedPosts += 1;
      req.on('data', () => {});
      req.on('end', () => req.socket.destroy()); return;
    }
    if (url.pathname === '/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.flushHeaders(); res.write('data: ready\n\n'); return;
    }
    if (url.pathname === '/silent') {
      // 连上但不给响应头：模拟隧道已 prime 成功、上游卡住不回，用于首字节超时。
      req.resume(); return;
    }
    if (url.pathname === '/slow') {
      // 首字节早就到了，body 慢慢给：超时只管首字节，不能误杀长响应。
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.flushHeaders();
      setTimeout(() => res.end('slow body'), 300);
      return;
    }
    if (url.pathname === '/html') {
      const body = '<!doctype html><html><head><title>remote</title></head><body>remote body</body></html>';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(body) });
      res.write(body.slice(0, 25)); res.end(body.slice(25)); return;
    }
    if (url.pathname === '/assets/app.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'public, max-age=31536000, immutable' });
      res.end('console.log(1)'); return;
    }
    if (url.pathname === '/redirect') {
      res.writeHead(303, { location: `http://127.0.0.1:${server.address().port}/?token=${token}` }); res.end(); return;
    }
    if (url.pathname === '/' && home && (home.silent || (home.probeSilent && state.auth > 1))) { req.resume(); return; }
    res.writeHead(url.pathname.startsWith('/__remote') ? 404 : 200, {
      'set-cookie': `${cookie}; Path=/`, 'x-dsh-device-credential': 'hidden',
      ...(url.pathname === '/' && home ? home.headers || {} : {}),
    });
    res.end(url.pathname === '/' ? (home ? home.body : 'remote webpage') : 'ok');
  });
  server.on('connection', (socket) => { sockets.add(socket); socket.on('error', () => {}); socket.once('close', () => sockets.delete(socket)); });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    state.requests.push({ url: req.url, method: req.method, headers: req.headers });
    if (req.headers.cookie !== cookie) { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => ws.on('message', (data) => ws.send(data)));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { for (const ws of wss.clients) ws.terminate(); for (const socket of sockets) socket.destroy(); server.close(); });
  async function connect() {
    state.dials += 1;
    const socket = net.connect({ host: '127.0.0.1', port: server.address().port });
    await once(socket, 'connect');
    const stream = new Duplex({
      read() { socket.resume(); },
      write(chunk, encoding, callback) { socket.write(chunk, encoding, callback); },
      final(callback) { socket.end(callback); },
      destroy(error, callback) { socket.destroy(); callback(error); },
    });
    socket.on('data', (part) => { if (!stream.push(part)) socket.pause(); });
    socket.on('end', () => stream.push(null));
    socket.on('error', (error) => stream.destroy(error));
    socket.on('close', () => stream.destroy());
    stream.renew = async (expiresAt) => {
      state.renewals.push(expiresAt);
      if (state.failRenew) throw Object.assign(new Error('renew failed'), { code: 'REMOTE_CONNECT' });
      return expiresAt;
    };
    return { stream, host: { port: server.address().port, token } };
  }
  async function gateway(options = {}) {
    const local = createLocalGateway({ connect, ...options });
    t.after(() => local.close());
    const opened = await local.start();
    const origin = new URL(opened.url).origin;
    const bootstrap = await request(opened.url, { headers: {
      'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', referer: 'http://127.0.0.1:12345/',
    } });
    assert.equal(bootstrap.status, 303);
    assert.equal(bootstrap.headers.location, '/');
    return { local, opened, origin, cookie: bootstrap.headers['set-cookie'][0].split(';')[0] };
  }
  return { state, server, connect, gateway, token, cookie };
}

function headers(gateway, extra = {}) {
  return { cookie: gateway.cookie, origin: gateway.origin, 'sec-fetch-site': 'same-origin', ...extra };
}

/** 顶层文档导航的请求头：网关据此才出过渡页。 */
const NAV = { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', accept: 'text/html,application/xhtml+xml' };

test('一次性入口清地址，v1浏览器认证和全部本机凭据隔离', async (t) => {
  const f = await fixture(t);
  const g = await f.gateway();
  assert.equal((await request(g.opened.url)).status, 403);
  const response = await request(`${g.origin}/`, { headers: headers(g, {
    cookie: `${g.cookie}; dsh_owner=B-owner-secret; dsh_lan=B-mobile-secret`,
    authorization: 'Bearer B-secret', 'x-dsh-device-credential': 'B-secret', 'x-dsh-via': 'local', 'x-forwarded-host': 'evil',
  }) });
  assert.equal(response.status, 200);
  assert.equal(response.body, 'remote webpage');
  assert.equal(response.headers['set-cookie'], undefined);
  assert.equal(response.headers['x-dsh-device-credential'], undefined);
  assert.equal(f.state.auth, 1);
  assert.equal(f.state.requests.some((entry) => entry.url.startsWith('/connect')), false);
  const forwarded = f.state.requests.findLast((entry) => entry.url === '/');
  assert.equal(forwarded.headers.cookie, f.cookie);
  assert.equal(forwarded.headers.authorization, undefined);
  assert.equal(forwarded.headers['x-dsh-device-credential'], undefined);
  assert.equal(forwarded.headers['x-dsh-via'], undefined);
  assert.equal(forwarded.headers['x-forwarded-host'], undefined);
  assert.equal(forwarded.headers.host, `127.0.0.1:${f.server.address().port}`);
  assert.equal(forwarded.headers.origin, `http://127.0.0.1:${f.server.address().port}`);
  const redirect = await request(`${g.origin}/redirect`, { headers: headers(g) });
  assert.equal(redirect.headers.location, `${g.origin}/`);
  assert.equal(JSON.stringify(redirect).includes(f.token), false);
});

test('精确Host、Origin与Fetch Metadata拒绝跨站，设备cookie不能串用', async (t) => {
  const f = await fixture(t);
  const a = await f.gateway();
  const b = await f.gateway();
  assert.notEqual(a.cookie.split('=')[0], b.cookie.split('=')[0]);
  const requests = [
    headers(a, { host: `attacker.local:${new URL(a.origin).port}` }),
    headers(a, { origin: 'https://attacker.invalid' }),
    headers(a, { origin: b.origin }),
    headers(a, { 'sec-fetch-site': 'cross-site' }),
  ];
  for (const value of requests) assert.equal((await request(`${a.origin}/`, { headers: value })).status, 403);
  assert.equal((await request(`${b.origin}/`, { headers: headers(b, { cookie: a.cookie }) })).status, 401);
  assert.equal(f.state.dials, 0);
  const allCookies = `${a.cookie}; ${b.cookie}; dsh_owner=shared-cookie`;
  assert.equal((await request(`${b.origin}/`, { headers: headers(b, { cookie: allCookies }) })).status, 200);
  assert.equal(f.state.requests.findLast((entry) => entry.url === '/').headers.cookie, f.cookie);
});

test('上传保持分块，POST失败只发一次，网页没有本地续期接口', async (t) => {
  const f = await fixture(t);
  const g = await f.gateway();
  const upload = new Promise((resolve, reject) => {
    const req = http.request(`${g.origin}/upload`, { method: 'POST', headers: headers(g), agent: false }, (res) => {
      const chunks = [];
      res.on('data', (part) => chunks.push(part));
      res.on('end', () => resolve(Buffer.concat(chunks).toString()));
    });
    req.on('error', reject);
    req.write(Buffer.alloc(128 * 1024, 1));
    setImmediate(() => { req.write(Buffer.alloc(128 * 1024, 2)); req.end(); });
  });
  assert.equal(await upload, String(256 * 1024));
  assert.ok(f.state.uploadChunks > 1);
  const failed = await request(`${g.origin}/fail`, { method: 'POST', headers: headers(g), body: 'mutate once' });
  assert.equal(failed.status, 502);
  assert.equal(f.state.failedPosts, 1);
  const before = g.local.expiresAt();
  assert.equal((await request(`${g.origin}/__remote/renew`, { method: 'POST', headers: headers(g) })).status, 404);
  assert.equal(g.local.expiresAt(), before);
});

test('上游连上却不回响应头时按超时回502，不让桌面壳永久白屏', async (t) => {
  const f = await fixture(t);
  const g = await f.gateway({ forwardTimeoutMs: 120 });
  const started = Date.now();
  const res = await request(`${g.origin}/silent`, { headers: headers(g) });
  assert.equal(res.status, 502);
  assert.match(res.body, /远程连接暂时不可用/);
  assert.ok(Date.now() - started < 3000, '超时后应立即回包，不能一直挂住');
});

test('首字节已到的慢响应不被转发超时误杀', async (t) => {
  const f = await fixture(t);
  const g = await f.gateway({ forwardTimeoutMs: 120 });
  const res = await request(`${g.origin}/slow`, { headers: headers(g) });
  assert.equal(res.status, 200);
  assert.equal(res.body, 'slow body');
});

/** 首字节超时配置/分档的契约，供正常实现与变异实现共用。 */
function timeoutContract(mod) {
  // 变异实现由 vm 加载，跨 realm 的对象原型不同；摊平到当前 realm 再深比。
  const plain = (value) => ({ ...value });
  assert.equal(mod.FORWARD_TIMEOUT_MIN_MS, 3000, '绝对下限 3s');
  assert.equal(mod.FORWARD_TIMEOUT_MAX_MS, 90000, '绝对硬顶 90s');
  assert.deepEqual(plain(mod.resolveTimeouts({ env: {}, relayConfig: {} })), {
    forward: mod.FORWARD_TIMEOUT_DEFAULT_MS,
    large: mod.LARGE_TIMEOUT_DEFAULT_MS,
    probe: mod.PROBE_TIMEOUT_DEFAULT_MS,
  }, '无配置走三档默认');
  assert.equal(mod.PROBE_TIMEOUT_MAX_MS, 10000, 'probe 短档不越过 routes.cjs 的 TITLE_WAIT_MS=10s');
  assert.deepEqual(plain(mod.resolveTimeouts({
    env: { DSH_REMOTE_FORWARD_TIMEOUT_MS: '45000', DSH_REMOTE_LARGE_TIMEOUT_MS: '120000', DSH_REMOTE_PROBE_TIMEOUT_MS: '99999' },
    relayConfig: { remoteForwardTimeoutMs: 20000 },
  })), { forward: 45000, large: mod.FORWARD_TIMEOUT_MAX_MS, probe: mod.PROBE_TIMEOUT_MAX_MS }, 'env 生效且超硬顶被夹住');
  assert.deepEqual(plain(mod.resolveTimeouts({
    timeouts: { forwardMs: 12345, largeMs: 1, probeMs: 'abc' },
    env: { DSH_REMOTE_FORWARD_TIMEOUT_MS: '50000' },
    relayConfig: { remoteForwardTimeoutMs: 60000, remoteLargeTimeoutMs: 50000 },
  })), { forward: 12345, large: mod.FORWARD_TIMEOUT_MIN_MS, probe: mod.PROBE_TIMEOUT_DEFAULT_MS }, '选项优先、低于下限夹住、非法值回落默认');
  assert.deepEqual(plain(mod.resolveTimeouts({
    env: {},
    relayConfig: { remoteForwardTimeoutMs: 0, remoteLargeTimeoutMs: -10, remoteProbeTimeoutMs: 'not-a-number' },
  })), { forward: mod.FORWARD_TIMEOUT_DEFAULT_MS, large: mod.LARGE_TIMEOUT_DEFAULT_MS, probe: mod.PROBE_TIMEOUT_DEFAULT_MS }, 'relay.json 非法值回落默认');
  assert.equal(mod.clampTimeout(Infinity, mod.FORWARD_TIMEOUT_DEFAULT_MS), mod.FORWARD_TIMEOUT_DEFAULT_MS);
  assert.equal(mod.clampTimeout(true, mod.FORWARD_TIMEOUT_DEFAULT_MS), mod.FORWARD_TIMEOUT_DEFAULT_MS);
  assert.equal(mod.isLargeResource({ headers: {}, url: '/download/agent.zip' }), true, '压缩包走大资源档');
  assert.equal(mod.isLargeResource({ headers: { accept: 'application/octet-stream' }, url: '/api/blob' }), true, '二进制下载走大资源档');
  assert.equal(mod.isLargeResource({ headers: {}, url: '/index.html' }), false, '普通页面走默认档');
}

test('首字节超时有界可配置分档：配置生效、超硬顶夹住、非法值回落默认', () => {
  timeoutContract({
    resolveTimeouts, clampTimeout, isLargeResource,
    FORWARD_TIMEOUT_MIN_MS, FORWARD_TIMEOUT_MAX_MS, FORWARD_TIMEOUT_DEFAULT_MS,
    LARGE_TIMEOUT_DEFAULT_MS, PROBE_TIMEOUT_DEFAULT_MS, PROBE_TIMEOUT_MAX_MS,
  });
  // vm 加载的未变异基线也必须真绿（URL 全局已注入，isLargeResource 不再吞错）。
  timeoutContract(upstreamFactory());
});

test('生产配置被夹到 3s 下限后，超时仍回 502、探测仍回 ok:false', async (t) => {
  const f = await fixture(t, { probeSilent: true });
  const g = await f.gateway({ timeouts: { forwardMs: 1, probeMs: 1 } });
  const started = Date.now();
  const res = await request(`${g.origin}/silent`, { headers: headers(g) });
  assert.equal(res.status, 502);
  assert.match(res.body, /远程连接暂时不可用/);
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 2500 && elapsed < 6000, `生产配置应夹到 3s 下限，实际 ${elapsed}ms`);
  assert.deepEqual(await g.local.probe(), { ok: false, title: '' });
});

test('变异：去掉硬顶夹取或抬 probe 上限时，超时配置守卫必须红', () => {
  // 先证未变异基线真绿，再证两条变异真的由契约失败转红。
  timeoutContract(upstreamFactory());
  assert.throws(() => timeoutContract(upstreamFactory((source) => {
    const needle = 'return Math.min(Math.max(num, FORWARD_TIMEOUT_MIN_MS), max);';
    const found = source.includes(needle);
    assert.equal(found, true, '硬顶夹取变异点必须命中当前实现（found:true）');
    return source.replace(needle, 'return Math.max(num, FORWARD_TIMEOUT_MIN_MS);');
  })), assert.AssertionError);
  assert.throws(() => timeoutContract(upstreamFactory((source) => {
    const needle = 'const PROBE_TIMEOUT_MAX_MS = 10 * 1000;';
    const found = source.includes(needle);
    assert.equal(found, true, 'probe 上限变异点必须命中当前实现（found:true）');
    return source.replace(needle, 'const PROBE_TIMEOUT_MAX_MS = 90 * 1000;');
  })), assert.AssertionError);
});

test('远端首页探测只认非空 HTML，带出页面标题且不消耗一次性入口票', async (t) => {
  const html = '<!doctype html><html><head><title>远端电脑标题</title></head><body>hello</body></html>';
  const f = await fixture(t, { body: html, headers: { 'content-type': 'text/html; charset=utf-8' } });
  const local = createLocalGateway({ connect: f.connect });
  t.after(() => local.close());
  const opened = await local.start();
  const probed = await local.probe();
  assert.deepEqual(probed, { ok: true, title: '远端电脑标题' });
  assert.equal(f.state.auth, 1, '探测完成远端认证');
  const boot = await request(opened.url, { headers: {
    'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document',
  } });
  assert.equal(boot.status, 303, '探测没吃掉一次性入口票，壳仍能用它打开');
});

test('远端首页没有标题也仍认有页面，空内容与非网页都不认', async (t) => {
  const noTitle = await fixture(t, { body: '<!doctype html><html><body>body only</body></html>', headers: { 'content-type': 'text/html' } });
  const a = await noTitle.gateway();
  assert.deepEqual(await a.local.probe(), { ok: true, title: '' });

  const plain = await fixture(t);
  const b = await plain.gateway();
  assert.deepEqual(await b.local.probe(), { ok: false, title: '' }, '没有 text/html 头不算页面');

  const empty = await fixture(t, { body: '   ', headers: { 'content-type': 'text/html' } });
  const c = await empty.gateway();
  assert.deepEqual(await c.local.probe(), { ok: false, title: '' }, '空白 HTML 不算页面');
});

test('远端首页卡住时探测按转发超时回 ok:false，不挂住启动链路', async (t) => {
  const f = await fixture(t, { silent: true });
  const g = await f.gateway({ forwardTimeoutMs: 120 });
  const started = Date.now();
  assert.deepEqual(await g.local.probe(), { ok: false, title: '' });
  assert.ok(Date.now() - started < 3000, '超时后应立即回，不能拖住 open-shell');
});

test('WebSocket握手和字节双向透传，关闭立即断开', async (t) => {
  const f = await fixture(t);
  const g = await f.gateway();
  const ws = new WebSocket(`${g.origin.replace('http:', 'ws:')}/socket`, { headers: headers(g) });
  ws.on('error', () => {});
  await once(ws, 'open');
  ws.send('remote-message');
  const [message] = await once(ws, 'message');
  assert.equal(String(message), 'remote-message');
  const forwarded = f.state.requests.findLast((entry) => entry.url === '/socket');
  assert.equal(forwarded.headers.cookie, f.cookie);
  assert.equal(forwarded.headers.origin, `http://127.0.0.1:${f.server.address().port}`);
  const closed = once(ws, 'close');
  g.local.close(); await closed;
});

test('手动续期等待活跃流确认，不重开SSE；到期主动关闭且不能复活', async (t) => {
  const f = await fixture(t);
  let clock = Date.now();
  const g = await f.gateway({ expiresAt: clock + 1000, now: () => clock });
  const req = http.get(`${g.origin}/events`, { headers: headers(g), agent: false });
  req.on('error', () => {});
  const [res] = await once(req, 'response');
  res.on('error', () => {});
  const [data] = await once(res, 'data');
  assert.equal(String(data), 'data: ready\n\n');
  const dials = f.state.dials;
  clock += 500;
  const renewed = await g.local.renew(clock + LEASE_MS);
  assert.equal(renewed.expiresAt, clock + LEASE_MS);
  assert.ok(f.state.renewals.includes(renewed.expiresAt));
  clock += 1000;
  assert.equal(g.local.checkExpiry(), false);
  assert.equal(res.destroyed, false);
  assert.equal(f.state.dials, dials);
  const closed = new Promise((resolve) => res.once('close', resolve));
  clock = renewed.expiresAt;
  assert.equal(g.local.checkExpiry(), true);
  await closed;
  await assert.rejects(() => g.local.renew(clock + LEASE_MS), { code: 'REMOTE_EXPIRED' });
});

test('临期且窗口还在用才自动续期，闲置时不延长', async (t) => {
  const f = await fixture(t);
  let clock = Date.now();
  const g = await f.gateway({ expiresAt: clock + LEASE_MS, now: () => clock });
  clock = g.local.expiresAt() - 60_000;
  const before = g.local.expiresAt();
  assert.equal(await g.local.autoRenew(clock), false);
  assert.equal(g.local.expiresAt(), before);
  const ws = new WebSocket(`${g.origin.replace('http:', 'ws:')}/socket`, { headers: headers(g) });
  ws.on('error', () => {});
  await once(ws, 'open');
  assert.equal(await g.local.autoRenew(clock), true);
  assert.ok(g.local.expiresAt() > before);
  ws.terminate();
});

// 2026-12-29 用户拍板 5A：窗口仍在使用时自动续期，允许跨睡眠到期后复活。
// 旧断言（无窗口/闲置仍到期、临期才续）保持原样，不放宽。
test('窗口进程还活着时跨过到期自动续期，网关不关闭且仍可用', async (t) => {
  const f = await fixture(t);
  let clock = Date.now();
  let windowActive = true;
  const expired = [];
  const renewed = [];
  const g = await f.gateway({
    expiresAt: clock + 1000, now: () => clock, windowActive: () => windowActive,
    onExpire: () => expired.push(clock), onRenew: (deadline) => renewed.push(deadline),
  });
  const req = http.get(`${g.origin}/events`, { headers: headers(g), agent: false });
  req.on('error', () => {});
  const [res] = await once(req, 'response');
  res.on('error', () => {});
  await once(res, 'data');
  const before = g.local.expiresAt();
  // 合盖睡眠跨过 deadline：唤醒后定时器先看到已过期，但桌面窗口进程还在。
  clock = before + 30 * 60 * 1000;
  assert.equal(g.local.checkExpiry(), false, '窗口还开着不能直接置为到期');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(g.local.expiresAt(), clock + LEASE_MS, '旧 deadline 被更新为新的租期');
  assert.ok(g.local.expiresAt() > before);
  assert.deepEqual(renewed, [g.local.expiresAt()], 'onRenew 同步新期限');
  assert.deepEqual(expired, [], '网关没有被关闭');
  assert.ok(f.state.renewals.includes(g.local.expiresAt()), '活跃流也收到续期');
  assert.equal(res.destroyed, false, '已建立的流没有被关闭');
  const response = await request(`${g.origin}/`, { headers: headers(g) });
  assert.equal(response.status, 200);
  assert.equal(response.body, 'remote webpage');
  // 窗口关闭后，新租期到期仍按原语义关闭，不能复活。
  windowActive = false;
  const closed = new Promise((resolve) => res.once('close', resolve));
  clock = g.local.expiresAt();
  assert.equal(g.local.checkExpiry(), true);
  await closed;
  assert.equal(expired.length, 1);
  await assert.rejects(() => g.local.renew(clock + LEASE_MS), { code: 'REMOTE_EXPIRED' });
});

test('窗口还开着但离到期还远不续期，窗口关闭后到期仍关闭', async (t) => {
  const f = await fixture(t);
  let clock = Date.now();
  let windowActive = true;
  const g = await f.gateway({ expiresAt: clock + LEASE_MS, now: () => clock, windowActive: () => windowActive });
  const before = g.local.expiresAt();
  clock = before - 30 * 60 * 1000;
  assert.equal(await g.local.autoRenew(clock), false, '窗口开着也不能无条件永久续期');
  assert.equal(g.local.expiresAt(), before);
  windowActive = false;
  clock = before;
  assert.equal(g.local.checkExpiry(), true, '窗口关闭后到期仍关闭');
  await assert.rejects(() => g.local.renew(clock + LEASE_MS), { code: 'REMOTE_EXPIRED' });
});

test('窗口还开着但续期失败时关闭并通知到期，不假称成功也不重试死循环', async (t) => {
  const f = await fixture(t);
  let clock = Date.now();
  const expired = [];
  const renewed = [];
  const g = await f.gateway({
    expiresAt: clock + 1000, now: () => clock, windowActive: () => true,
    onExpire: () => expired.push(clock), onRenew: (deadline) => renewed.push(deadline),
  });
  const req = http.get(`${g.origin}/events`, { headers: headers(g), agent: false });
  req.on('error', () => {});
  const [res] = await once(req, 'response');
  res.on('error', () => {});
  await once(res, 'data');
  f.state.failRenew = true;
  const before = g.local.expiresAt();
  clock = before + 30 * 60 * 1000;
  const closed = new Promise((resolve) => res.once('close', resolve));
  assert.equal(g.local.checkExpiry(), false, '先不直接关闭，交给续期尝试');
  await closed;
  assert.equal(g.local.expiresAt(), before, '续期失败不能更新期限');
  assert.deepEqual(renewed, [], '续期失败不能回调 onRenew 假称成功');
  assert.equal(expired.length, 1, '失败后只通知一次到期');
  assert.equal(g.local.checkExpiry(), false, '关闭后不再重复到期');
  await assert.rejects(() => g.local.renew(clock + LEASE_MS), { code: 'REMOTE_EXPIRED' });
  assert.equal(f.state.renewals.length, 1, '只尝试一次，不进入重试死循环');
});

test('窗口进程还活着时临期自动续期，即使当前没有活跃流', async (t) => {
  const f = await fixture(t);
  let clock = Date.now();
  const g = await f.gateway({ expiresAt: clock + LEASE_MS, now: () => clock, windowActive: () => true });
  clock = g.local.expiresAt() - 60_000;
  const before = g.local.expiresAt();
  assert.equal(await g.local.autoRenew(clock), true);
  assert.ok(g.local.expiresAt() > before);
});

test('attached 反映桌面窗口是否连着：刚有请求算连着，断开超过宽限即置否', async (t) => {
  const f = await fixture(t);
  let clock = Date.now();
  const g = await f.gateway({ now: () => clock });
  assert.equal(g.local.attached(), true);
  clock += 60_000;
  assert.equal(g.local.attached(), false);
  const ws = new WebSocket(`${g.origin.replace('http:', 'ws:')}/socket`, { headers: headers(g) });
  ws.on('error', () => {});
  await once(ws, 'open');
  assert.equal(g.local.attached(), true);
  ws.terminate();
});

test('网变只断已有流，保留入口会话和期限供新WS重连', async (t) => {
  const f = await fixture(t);
  const g = await f.gateway();
  const first = new WebSocket(`${g.origin.replace('http:', 'ws:')}/socket`, { headers: headers(g) });
  first.on('error', () => {}); await once(first, 'open');
  const expiresAt = g.local.expiresAt();
  const closed = once(first, 'close');
  g.local.disconnect(); await closed;
  assert.equal(g.local.expiresAt(), expiresAt);
  const second = new WebSocket(`${g.origin.replace('http:', 'ws:')}/socket`, { headers: headers(g) });
  second.on('error', () => {}); await once(second, 'open');
  const reply = once(second, 'message'); second.send('after-network');
  assert.equal(String((await reply)[0]), 'after-network'); second.terminate();
});

test('主文档流式注入只读租期脚本，续期状态实时且不增加远程请求', async (t) => {
  const f = await fixture(t);
  const g = await f.gateway();
  const html = await request(`${g.origin}/html`, { headers: headers(g, { accept: 'text/html', 'sec-fetch-dest': 'document' }) });
  assert.equal(html.headers['content-length'], undefined);
  assert.equal(html.headers['x-frame-options'], 'SAMEORIGIN');
  assert.match(html.body, /<head><script src="\/__dsh_remote_notice.js" defer><\/script><title>/);
  assert.equal(f.state.requests.findLast((entry) => entry.url === '/html').headers['accept-encoding'], 'identity');
  const dials = f.state.dials;
  const status = await request(`${g.origin}/__dsh_remote_status`, { headers: headers(g) });
  assert.equal(JSON.parse(status.body).expiresAt, g.local.expiresAt());
  assert.equal(status.headers['cache-control'], 'no-store');
  const script = await request(`${g.origin}/__dsh_remote_notice.js`, { headers: headers(g) });
  assert.match(script.body, /__dsh_remote_status/);
  assert.equal(script.body.includes(f.token), false);
  assert.equal((await request(`${g.origin}/__dsh_remote_status`)).status, 401);
  assert.equal((await request(`${g.origin}/__dsh_remote_status`, { method: 'POST', headers: headers(g) })).status, 405);
  assert.equal(f.state.dials, dials);
});

test('打开凭据一分钟失效', async (t) => {
  const f = await fixture(t);
  let clock = Date.now();
  const local = createLocalGateway({ connect: f.connect, now: () => clock });
  t.after(() => local.close());
  const opened = await local.start();
  clock += OPEN_MS;
  assert.equal((await request(opened.url)).status, 403);
  assert.equal(f.state.dials, 0);
});

test('同一页面多个顺序请求复用同一条加密流，不重复握手', async (t) => {
  const f = await fixture(t);
  const g = await f.gateway();
  const first = await request(`${g.origin}/first`, { headers: headers(g) });
  assert.equal(first.status, 200);
  const dials = f.state.dials;
  assert.equal(dials, 1, '首个请求只握手一次');
  assert.equal(f.state.auth, 1);
  for (let i = 0; i < 4; i += 1) {
    const response = await request(`${g.origin}/page-${i}`, { headers: headers(g) });
    assert.equal(response.status, 200);
    assert.equal(response.body, 'ok');
  }
  assert.equal(f.state.dials, dials, '顺序请求应复用同一加密流，不再逐个握手');
  assert.equal(f.state.auth, 1, '同一会话只认证一次');
});

test('只有桌面壳会话拿到 Mac 排版脚本，壳标记与本机凭据都不外送', async (t) => {
  const f = await fixture(t);
  const g = await f.gateway({ platform: 'darwin' });
  const plain = await request(`${g.origin}/__dsh_remote_notice.js`, { headers: headers(g) });
  assert.equal(plain.status, 200);
  assert.match(plain.body, /__dsh_remote_status/);
  assert.doesNotMatch(plain.body, /data-tauri-drag-region|data-dshm-shell|dataset\.platform/);

  const link = g.local.openLink();
  const shellUrl = new URL(link.url);
  shellUrl.searchParams.set('shell', '1');
  const boot = await request(shellUrl.href, { headers: {
    'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document',
  } });
  assert.equal(boot.status, 303);
  const cookies = boot.headers['set-cookie'];
  assert.equal(cookies.length, 2);
  const sessionCookie = cookies[0].split(';')[0];
  const shellCookie = cookies[1].split(';')[0];
  assert.equal(sessionCookie, g.cookie);

  const script = await request(`${g.origin}/__dsh_remote_notice.js`, {
    headers: headers(g, { cookie: `${sessionCookie}; ${shellCookie}` }),
  });
  assert.match(script.body, /data-tauri-drag-region/);
  assert.match(script.body, /body\.dataset\.platform = 'darwin'/);
  assert.match(script.body, /data-dshm-shell/);
  // 快捷键桥只在 dataset 对象上挂自有属性，让 JS 读到精确平台；不写真实 HTML 属性，
  // 官方 CSS 的 [data-platform] 选择器一概不命中，排版保持网页版。
  assert.doesNotMatch(script.body, /documentElement\.setAttribute\(['"]data-platform|root\.setAttribute\(['"]data-platform/);
  assert.equal(script.body.includes(f.token), false);

  const page = await request(`${g.origin}/`, {
    headers: headers(g, { cookie: `${sessionCookie}; ${shellCookie}` }),
  });
  assert.equal(page.status, 200);
  assert.equal(f.state.requests.findLast((entry) => entry.url === '/').headers.cookie, f.cookie);
});

test('顶层文档先给过渡页，隧道建好后才跳真实页面，内部标记不外送', async (t) => {
  const f = await fixture(t);
  const g = await f.gateway();
  const loading = await request(`${g.origin}/`, { headers: headers(g, NAV) });
  assert.equal(loading.status, 200);
  assert.match(loading.headers['content-type'], /text\/html/);
  assert.match(loading.body, /__dsh_remote_ready/);
  assert.match(loading.body, /正在连接远程电脑|Connecting to the remote computer/);
  assert.equal(f.state.dials, 0, '过渡页本身不触发握手');

  const ready = await request(`${g.origin}/__dsh_remote_ready`, { headers: headers(g) });
  assert.equal(ready.status, 200);
  assert.equal(JSON.parse(ready.body).ok, true);
  assert.equal(f.state.dials, 1, '就绪探测建立首条加密流');

  const page = await request(`${g.origin}/?__dsh_ready=1`, { headers: headers(g, NAV) });
  assert.equal(page.status, 200);
  assert.equal(page.body, 'remote webpage');
  assert.equal(f.state.requests.findLast((entry) => entry.url === '/').url, '/', '__dsh_ready 不转给远端');
  assert.equal(f.state.dials, 1, '复用已建好的流，不重复握手');

  const again = await request(`${g.origin}/`, { headers: headers(g, NAV) });
  assert.equal(again.status, 200);
  assert.equal(again.body, 'remote webpage', '已就绪后直接透传，不再给过渡页');
});

test('就绪探测失败如实回错误码，只读且需要本机入口会话', async (t) => {
  const f = await fixture(t);
  const g = await f.gateway({ connect: async () => { throw Object.assign(new Error('no route'), { code: 'REMOTE_CONNECT' }); } });
  const ready = await request(`${g.origin}/__dsh_remote_ready`, { headers: headers(g) });
  assert.equal(ready.status, 200);
  assert.deepEqual(JSON.parse(ready.body), { ok: false, code: 'REMOTE_CONNECT' });
  assert.equal((await request(`${g.origin}/__dsh_remote_ready`, { method: 'POST', headers: headers(g) })).status, 405);
  assert.equal((await request(`${g.origin}/__dsh_remote_ready`)).status, 401);
});

async function freePort() {
  const server = net.createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test('同一绑定每次打开从同一端口起，被占才顺延，空出来后回到原号', async (t) => {
  const key = 'remote-computer-A';
  const derived = preferredPortOf(key);
  assert.equal(preferredPortOf(key), derived);
  assert.ok(derived >= 49152 && derived <= 65535);
  assert.notEqual(preferredPortOf('remote-computer-B'), derived);

  const f = await fixture(t);
  const base = await freePort();
  const first = await f.gateway({ preferredPort: base });
  assert.equal(new URL(first.origin).port, String(base));
  const second = await f.gateway({ preferredPort: base });
  assert.notEqual(new URL(second.origin).port, String(base));
  first.local.close();
  await new Promise((resolve) => setTimeout(resolve, 50));
  const third = await f.gateway({ preferredPort: base });
  assert.equal(new URL(third.origin).port, String(base));
});

test('静态资源按上游缓存头缓存，注入提示的文档和只读入口不缓存', async (t) => {
  const f = await fixture(t);
  const g = await f.gateway();
  const ready = await request(`${g.origin}/__dsh_remote_ready`, { headers: headers(g) });
  assert.equal(JSON.parse(ready.body).ok, true);

  const asset = await request(`${g.origin}/assets/app.js`, { headers: headers(g, { 'sec-fetch-dest': 'script' }) });
  assert.equal(asset.status, 200);
  assert.equal(asset.headers['cache-control'], 'public, max-age=31536000, immutable');

  const doc = await request(`${g.origin}/html`, { headers: headers(g, NAV) });
  assert.equal(doc.status, 200);
  assert.match(doc.body, /__dsh_remote_notice\.js/);
  assert.equal(doc.headers['cache-control'], 'no-store');
  assert.equal(doc.headers.etag, undefined);

  const status = await request(`${g.origin}/__dsh_remote_status`, { headers: headers(g) });
  assert.equal(status.headers['cache-control'], 'no-store');
});
