// 2026-12-13：公用中转保底线路守卫——休眠零隧道、文字请求端到端到本机 API、二进制/超限拒发、
// 1Mbps 按设备限流、一台设备一条、空闲断、状态形状、providerLines 队尾顺序。
// 2026-12-14：publicRelayFallback 显式关掉保底的守卫——不拉清单、不建隧道、清残留状态。
// 2026-12-23：反馈 6640:19928 —— 生产装配补传清单源的回归守卫（含变异证明）。
// 清单用临时 Ed25519 密钥签、公钥注入；隧道用真 ws/真 http 起本地端到端，不连真网、不上设备。
'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const test = require('node:test');

// 真 RelayTunnel 用 ws 库；守卫把 WS 传输换成假体，帧处理/HTTP 转发仍是真实现。
// 必须在 require 连接层之前替换，tunnel.js 在模块加载时就解构了 WebSocket。
const wsPath = require.resolve('ws');
const realWs = require('ws');
const wsInstances = [];
class FakeTunnelWs {
  constructor(url) {
    this.url = url;
    this.handlers = {};
    this.sent = [];
    this.readyState = 1;
    this.bufferedAmount = 0;
    wsInstances.push(this);
  }
  on(event, handler) { this.handlers[event] = handler; return this; }
  send(data) { this.sent.push(Buffer.from(data)); }
  close() { this.readyState = 3; if (this.handlers.close) this.handlers.close(1000, ''); }
  terminate() { this.close(); }
  emit(event, ...args) { if (this.handlers[event]) this.handlers[event](...args); }
  feed(frame) { if (this.handlers.message) this.handlers.message(frame, false); }
}
FakeTunnelWs.OPEN = 1;
Object.defineProperty(require.cache[wsPath], 'exports', {
  value: Object.assign({}, realWs, { WebSocket: FakeTunnelWs }), writable: true, configurable: true,
});

const { T, HEADER_LEN, encodeFrame, createFrameDecoder, parseJson } = require('../lib/relay/protocol.js');
const { createStatusView } = require('../lib/relay/status.js');
const { configOf, customRoutesOf, RemoteControlSettingsSchema } = require('../lib/relay/config-store.js');
const { providerLinesOf } = require('../lib/relay/provider-lines.cjs');
const {
  parseManifest, versionOf, signatureBytes, createManifestSource, DEFAULT_SOURCES, PLACEHOLDER,
} = require('../lib/public-relay/manifest.cjs');
const {
  createTokenBucket, createDeviceRateLimiter, RATE_LIMIT_BPS, BYTES_PER_SECOND, BUCKET_BYTES,
} = require('../lib/public-relay/rate-limit.cjs');
const {
  activeByDevice, tunnelUrlOf, isBinaryContentType, inboundAllowed, outboundAllowed, createConnectionManager,
} = require('../lib/public-relay/connection.cjs');
const { mountPublicRelay, dormantStatus, FIRST_CONNECT_FAILURES_BEFORE_REFRESH } = require('../lib/public-relay/wiring.cjs');

const tick = () => new Promise((resolve) => setImmediate(resolve));

/* ---------- 假体 ---------- */

const keypair = crypto.generateKeyPairSync('ed25519');
const testPublicKey = keypair.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64');

function signManifest(lines, updatedAt = '2026-12-13T00:00:00.000Z', key = keypair.privateKey) {
  const version = versionOf(lines, updatedAt);
  const signature = crypto.sign(null, signatureBytes(lines, updatedAt, version), key).toString('base64');
  return JSON.stringify({ schema: 1, version, updated_at: updatedAt, lines, signature });
}

function okResponse(text) {
  return { ok: true, status: 200, text: async () => text };
}

const line = (id, url = 'https://relay.example', enabled = true) => ({
  id, url, name: `名-${id}`, capabilities: ['text', 'image'], enabled,
});

/** 假隧道：只实现 RelayTunnel 被装配层用到的那几个口，帧处理由真守卫注入。 */
function fakeTunnels() {
  const tunnels = [];
  class FakeTunnel {
    constructor(opts) {
      this.opts = opts;
      this.stopped = false;
      this.sentFrames = [];
      this.handled = [];
      this.trySendEncodedFrame = (frame) => { this.sentFrames.push(Buffer.from(frame)); return 'sent'; };
      this.handleFrame = (frame) => { this.handled.push(frame); };
      this.start = async () => {};
      this.stop = () => { this.stopped = true; if (typeof this.opts.onClose === 'function') this.opts.onClose(1000, ''); };
      tunnels.push(this);
    }
  }
  return { FakeTunnel, tunnels };
}

function manualTimers() {
  const jobs = [];
  return {
    setTimer(fn, ms) { const job = { fn, ms }; jobs.push(job); return job; },
    clearTimer(job) { if (!job) return; const i = jobs.indexOf(job); if (i >= 0) jobs.splice(i, 1); },
    fireLast() { const job = jobs.pop(); if (job) job.fn(); },
    pending() { return jobs.slice(); },
  };
}

function mountHarness() {
  const { FakeTunnel, tunnels } = fakeTunnels();
  const timers = manualTimers();
  const updates = [];
  const fetches = [];
  let state = { instanceId: 'dev-1', relayUrl: '', relayUrls: [] };
  const settings = {
    update: async (patch) => { updates.push(patch); state = { ...state, ...patch }; },
  };
  const options = (extra = {}) => ({
    mount: (_name, factory) => factory(), warn: () => {}, settings, getState: () => state,
    ctx: { effect: (fn) => fn() }, name: 'test',
    TunnelImpl: FakeTunnel, upstreamPortOf: () => 3080,
    setTimer: timers.setTimer, clearTimer: timers.clearTimer,
    now: () => 1000, publicKey: testPublicKey,
    manifestSources: ['https://x.example/lines.json'],
    fetchImpl: async (url) => { fetches.push(url); return okResponse(signManifest([])); },
    ...extra,
  });
  return { mountPublicRelay, tunnels, timers, updates, fetches, options, getState: () => state };
}

function framesOf(ws) {
  const out = [];
  const push = createFrameDecoder((frame) => out.push(frame));
  for (const buf of ws.sent) push(buf);
  return out;
}

/* ---------- 清单：验签 / 休眠 / 多源 / 回退 ---------- */

test('清单验签：规范串逐字对齐；占位签名、篡改、坏 version 一律不用', () => {
  const lines = [line('r1')];
  const text = signManifest(lines);
  const parsed = parseManifest(text, testPublicKey);
  assert.deepEqual(parsed.lines, [{ id: 'r1', url: 'https://relay.example', name: '名-r1', capabilities: ['text'] }]);
  assert.equal(parseManifest(signManifest([line('r1'), line('r2', 'https://a.example', false)]), testPublicKey).lines.length, 1);
  const spki = keypair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  assert.equal(parseManifest(text, spki).lines.length, 1, '44 字节 SPKI 兼容');

  const doc = JSON.parse(text);
  assert.throws(() => parseManifest(JSON.stringify({ ...doc, signature: PLACEHOLDER }), testPublicKey));
  assert.throws(() => parseManifest(text.replace('relay.example', 'evil.example'), testPublicKey));
  assert.throws(() => parseManifest(JSON.stringify({ ...doc, version: 'bad' }), testPublicKey));
  assert.throws(() => parseManifest(JSON.stringify({ ...doc, schema: 2 }), testPublicKey));
  assert.deepEqual(parseManifest(signManifest([]), testPublicKey).lines, [], '空清单合法 = 休眠');
  // 全是 enabled:false 也是合法关停，必须返回空表，不能抛错——抛错会让多源拉取回退旧缓存，
  // 运营发了关停清单插件反而继续连着旧服务器。
  assert.deepEqual(parseManifest(signManifest([line('r1', 'https://a.example', false)]), testPublicKey).lines, [],
    '只有一个禁用项 = 休眠，不是坏表');
  const allOff = [line('r1', 'https://a.example', false), line('r2', 'https://b.example', false)];
  assert.deepEqual(parseManifest(signManifest(allOff), testPublicKey).lines, [], '全部禁用 = 休眠');
  // 有启用项却全被形状过滤掉仍是坏表，回退旧缓存（保护保底线路不被一张坏表关掉）。
  assert.throws(() => parseManifest(signManifest([{ ...line('r1'), url: 'ftp://bad.example' }]), testPublicKey));
});

test('清单源：多源取 updated_at 最新；全失败且从没成功过回内置空表', async () => {
  const old = signManifest([line('old')], '2026-01-01T00:00:00.000Z');
  const fresh = signManifest([line('new', 'https://new.example')], '2026-12-13T00:00:00.000Z');
  const calls = [];
  const source = createManifestSource({
    sources: ['https://a.example/l', 'https://b.example/l'],
    fetchImpl: async (url) => { calls.push(url); return okResponse(url.startsWith('https://a') ? old : fresh); },
    publicKey: testPublicKey,
  });
  const got = await source.load();
  assert.equal(got.lines[0].id, 'new', '取 updated_at 最新那份');
  assert.equal(got.source, 'https://b.example/l');
  assert.deepEqual(calls, ['https://a.example/l', 'https://b.example/l']);

  const fail = createManifestSource({
    sources: ['https://x.example/l'],
    fetchImpl: async () => ({ ok: false, status: 503 }),
    publicKey: testPublicKey,
  });
  const empty = await fail.load();
  assert.deepEqual(empty.lines, [], '拉不到回内置空表 → 休眠');
  assert.equal(empty.source, 'builtin');
});

test('五个默认源都在，且都是 https，已下线的总控域名不在其中', () => {
  assert.equal(DEFAULT_SOURCES.length, 5);
  assert.ok(DEFAULT_SOURCES.every((url) => url.startsWith('https://')));
  assert.ok(DEFAULT_SOURCES.every((url) => !url.includes('ai-hub.wnluo.com')));
});

/* ---------- 限流：1Mbps 按设备令牌桶 ---------- */

test('限流口径：1Mbps=125000 字节/秒，容量 1 秒量，按字节消耗', () => {
  assert.equal(RATE_LIMIT_BPS, 1_000_000);
  assert.equal(BYTES_PER_SECOND, 125_000);
  assert.equal(BUCKET_BYTES, 125_000);
  let clock = 0;
  const bucket = createTokenBucket({ now: () => clock });
  assert.equal(bucket.take(125_000), true);
  assert.equal(bucket.take(1), false, '超额一条都不放');
  clock += 1000;
  assert.equal(bucket.take(125_000), true, '一秒后补满');
  assert.equal(bucket.status().availableBytes, 0);
});

test('按设备分桶：一台设备超额不影响另一台', () => {
  const limiter = createDeviceRateLimiter({ now: () => 0 });
  assert.equal(limiter.take('dev-1', 125_000), true);
  assert.equal(limiter.take('dev-1', 1), false);
  assert.equal(limiter.take('dev-2', 1), true);
});

/* ---------- 连接：休眠 / 派生 WSS / 文字闸 / 一台一条 / 空闲断 ---------- */

test('清单空时零隧道：不拨任何服务器、不写 relayUrl/relayUrls', async () => {
  const h = mountHarness();
  const facade = h.mountPublicRelay(h.options());
  await tick(); await tick();
  assert.equal(h.tunnels.length, 0, '空清单一条隧道都不起');
  assert.equal(facade.status().connected, false);
  assert.equal(h.getState().relayUrl, '');
  assert.deepEqual(h.getState().relayUrls, []);
  assert.ok(h.updates.every((u) => u.relayUrl === undefined && u.relayUrls === undefined));
});

test('连上后从 https 基址派生 wss://host/tunnel；upstream 指向本机移动 API；不复用自建实例', async () => {
  const h = mountHarness();
  h.mountPublicRelay(h.options({
    fetchImpl: async () => okResponse(signManifest([line('r1', 'https://relay.example:443/base')])),
  }));
  await tick(); await tick();
  assert.equal(h.tunnels.length, 1);
  const t = h.tunnels[0];
  assert.equal(t.opts.relayUrl, 'wss://relay.example:443/base/tunnel', '与 core.tunnelWsUrl 同口径，基址路径保留');
  assert.equal(t.opts.upstream, 'http://127.0.0.1:3080');
  assert.equal(t.registerSecret, '', '自建中转的注册密钥绝不带给公用中转');
  t.opts.onRegistered();
  const st = h.updates[h.updates.length - 1];
  assert.equal(st.publicRelayConnected, true);
  assert.equal(st.publicRelayUrl, 'https://relay.example:443/base');
  assert.equal(st.publicRelayId, 'r1');
  assert.deepEqual(st.publicRelayCapabilities, ['text']);
});

test('文字帧能进隧道转发；二进制请求、blob 上传、二进制响应一律拒并计数', () => {
  assert.equal(isBinaryContentType('image/png'), true);
  assert.equal(isBinaryContentType('application/json; charset=utf-8'), false);
  assert.equal(inboundAllowed({ type: T.blobPut, id: 1, payload: Buffer.from('x') }), false);
  assert.equal(inboundAllowed({ type: T.wsBinary, id: 1, payload: Buffer.from('x') }), false);
  assert.equal(outboundAllowed(encodeFrame(T.blobPut, 1, Buffer.from('x'))), false);
  assert.equal(outboundAllowed(encodeFrame(T.httpHead, 1, JSON.stringify({ status: 200, headers: { 'content-type': 'image/png' } }))), false);
  assert.equal(outboundAllowed(encodeFrame(T.httpHead, 1, JSON.stringify({ status: 200, headers: { 'content-type': 'application/json' } }))), true);

  const { FakeTunnel, tunnels } = fakeTunnels();
  const timers = manualTimers();
  const mgr = createConnectionManager({
    lines: [line('r1')], deviceIdOf: () => 'dev-bin', upstreamPortOf: () => 3080,
    TunnelImpl: FakeTunnel, setTimer: timers.setTimer, clearTimer: timers.clearTimer, now: () => 0,
  });
  mgr.start();
  const t = tunnels[0];
  t.opts.onRegistered();
  const textReq = encodeFrame(T.httpRequest, 1, JSON.stringify({ method: 'GET', path: '/api/mobile/v1/status', headers: {} }));
  mgr.feed({ type: T.httpRequest, id: 1, payload: textReq.subarray(HEADER_LEN) });
  assert.equal(t.handled.length, 1, '文字请求进隧道转发');
  const binaryReq = encodeFrame(T.httpRequest, 2, JSON.stringify({ method: 'POST', path: '/api/mobile/v1/upload', headers: { 'content-type': 'image/png' } }));
  mgr.feed({ type: T.httpRequest, id: 2, payload: binaryReq.subarray(HEADER_LEN) });
  mgr.feed({ type: T.blobPut, id: 3, payload: Buffer.from('big') });
  assert.equal(t.handled.length, 1, '二进制请求与上传帧都没进隧道');
  assert.equal(mgr.status().droppedBinary > 0, true);
  mgr.stop();
  activeByDevice.delete('dev-bin');
});

test('插件端闸覆盖实际数据帧：令牌桶拒发时不转发、计数增加', () => {
  const { FakeTunnel, tunnels } = fakeTunnels();
  const timers = manualTimers();
  const mgr = createConnectionManager({
    lines: [line('r1')], deviceIdOf: () => 'dev-limit', upstreamPortOf: () => 3080,
    TunnelImpl: FakeTunnel, setTimer: timers.setTimer, clearTimer: timers.clearTimer, now: () => 0,
    rateLimiter: { take: () => false },
  });
  mgr.start();
  const t = tunnels[0];
  t.opts.onRegistered();
  const req = encodeFrame(T.httpRequest, 1, JSON.stringify({ method: 'GET', path: '/api/mobile/v1/status', headers: {} }));
  mgr.feed({ type: T.httpRequest, id: 1, payload: req.subarray(HEADER_LEN) });
  assert.equal(t.handled.length, 0, '超限的数据帧一条都不转发');
  assert.equal(mgr.status().droppedRate > 0, true);
  mgr.stop();
  activeByDevice.delete('dev-limit');
});

test('一台设备只留一条；收到帧续空闲计时；rebind 按新号重注册', () => {
  const { FakeTunnel, tunnels } = fakeTunnels();
  const timers = manualTimers();
  let device = 'dev-a';
  const mgr = createConnectionManager({
    lines: [line('r1'), line('r2', 'https://b.example')], deviceIdOf: () => device,
    upstreamPortOf: () => 3080, TunnelImpl: FakeTunnel,
    setTimer: timers.setTimer, clearTimer: timers.clearTimer, now: () => 0, idleMs: 5000,
  });
  mgr.start();
  const first = tunnels[0];
  first.opts.onRegistered();
  mgr.start();
  assert.equal(tunnels.length, 1, '一台设备恒一条');
  // 收到一帧就把空闲计时续上：旧的空闲 job 被清掉，新 job 重新排。
  const before = timers.pending().length;
  mgr.feed({ type: T.ping, id: 0, payload: Buffer.alloc(0) });
  assert.equal(timers.pending().length, before, '续计时，不多排也不少排');
  timers.fireLast();
  assert.equal(first.stopped, true);
  assert.equal(mgr.status().connected, false);
  assert.equal(mgr.status().phase, 'idle');
  device = 'dev-b';
  mgr.rebind();
  assert.equal(tunnels.length, 2);
  tunnels[1].opts.onRegistered();
  assert.equal(mgr.status().connected, true);
  assert.equal(tunnels[1].opts.instanceId, 'dev-b');
  mgr.stop();
  activeByDevice.delete('dev-b');
});

/* ---------- 拨号失败：单条清单也要自愈 ---------- */

/** 拨号可以失败也可以成功的假隧道；失败那发直接 reject，与真 RelayTunnel 的连接被拒同形。 */
function flakyTunnels(failures) {
  const tunnels = [];
  const state = { failures };
  class FlakyTunnel {
    constructor(opts) {
      this.opts = opts;
      this.stopped = false;
      this.sentFrames = [];
      this.handled = [];
      this.trySendEncodedFrame = (frame) => { this.sentFrames.push(Buffer.from(frame)); return 'sent'; };
      this.handleFrame = (frame) => { this.handled.push(frame); };
      this.start = async () => { if (state.failures > 0) { state.failures -= 1; throw new Error('ECONNREFUSED'); } };
      this.stop = () => { this.stopped = true; if (typeof this.opts.onClose === 'function') this.opts.onClose(1000, ''); };
      tunnels.push(this);
    }
  }
  return { FlakyTunnel, tunnels, state };
}

test('公用中转：单条清单首连就没成功也要排下一次拨号，按退避走不空转', async () => {
  const { FlakyTunnel, tunnels } = flakyTunnels(2);
  const timers = manualTimers();
  const mgr = createConnectionManager({
    lines: [line('r1')], deviceIdOf: () => 'dev-retry', upstreamPortOf: () => 3080,
    TunnelImpl: FlakyTunnel, setTimer: timers.setTimer, clearTimer: timers.clearTimer, now: () => 0,
  });
  mgr.start();
  await tick();
  assert.equal(tunnels.length, 1);
  assert.equal(mgr.status().phase, 'idle', '首连失败后先停在 idle');
  let pending = timers.pending();
  assert.equal(pending.length, 1, '一条清单首连失败也必须排下一次拨号，不能等到热重载');
  assert.equal(pending[0].ms, 1000, '第一档退避');

  // 第二发仍失败：退避升到 2000，而不是每秒重拨。
  timers.clearTimer(pending[0]);
  pending[0].fn();
  await tick();
  assert.equal(tunnels.length, 2, '到点要真的再拨一次');
  pending = timers.pending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].ms, 2000, '连续失败要升档');

  // 第三发连上：退避归零，之后再掉线仍从第一档起。
  timers.clearTimer(pending[0]);
  pending[0].fn();
  await tick();
  assert.equal(tunnels.length, 3);
  tunnels[2].opts.onRegistered();
  assert.equal(mgr.status().connected, true);
  tunnels[2].opts.onClose(1000, '');
  pending = timers.pending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].ms, 1000, '连上过之后，下一轮退避重新从第一档起');
  mgr.stop();
  assert.equal(timers.pending().length, 0, '主动停止要撤掉待触发的重拨');
  activeByDevice.delete('dev-retry');
});

test('公用中转：多台清单轮着试，一台都连不上也不把重试打成热循环', async () => {
  const { FlakyTunnel, tunnels } = flakyTunnels(99);
  const timers = manualTimers();
  const mgr = createConnectionManager({
    lines: [line('r1'), line('r2', 'https://b.example')], deviceIdOf: () => 'dev-rotate',
    upstreamPortOf: () => 3080, TunnelImpl: FlakyTunnel,
    setTimer: timers.setTimer, clearTimer: timers.clearTimer, now: () => 0,
  });
  mgr.start();
  await tick();
  assert.equal(tunnels.length, 1);
  assert.equal(tunnels[0].opts.relayUrl, 'wss://relay.example/tunnel');
  const first = timers.pending();
  assert.equal(first.length, 1);
  assert.ok(first[0].ms >= 1000, '换下一台也要等退避，不是立刻拨');
  timers.clearTimer(first[0]);
  first[0].fn();
  await tick();
  assert.equal(tunnels.length, 2, '到点换清单里下一台');
  assert.equal(tunnels[1].opts.relayUrl, 'wss://b.example/tunnel');
  mgr.stop();
  activeByDevice.delete('dev-rotate');
});

test('公用中转：空闲断是主动收线，不自己再拨回来', async () => {
  const { FakeTunnel, tunnels } = fakeTunnels();
  const timers = manualTimers();
  const mgr = createConnectionManager({
    lines: [line('r1')], deviceIdOf: () => 'dev-idle', upstreamPortOf: () => 3080,
    TunnelImpl: FakeTunnel, setTimer: timers.setTimer, clearTimer: timers.clearTimer, now: () => 0, idleMs: 5000,
  });
  mgr.start();
  tunnels[0].opts.onRegistered();
  const jobs = timers.pending();
  assert.equal(jobs.length, 1, '连上后只挂着空闲计时');
  timers.clearTimer(jobs[0]);
  jobs[0].fn();
  await tick();
  assert.equal(mgr.status().phase, 'idle');
  assert.equal(timers.pending().length, 0, '空闲断是按设计收线，不许排下一次拨号');
  mgr.stop();
  activeByDevice.delete('dev-idle');
});

/* ---------- 端到端：文字请求经 public 隧道到本机 API 并回包 ---------- */

test('端到端：一条文字请求经 public 隧道到本机 API，响应按帧回中转；二进制被拒', async () => {
  const hits = [];
  const api = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk.toString('utf8'); });
    req.on('end', () => {
      hits.push({ method: req.method, url: req.url, body });
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, path: req.url }));
    });
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  const apiPort = api.address().port;
  wsInstances.length = 0;

  const h = mountHarness();
  let facade;
  try {
    facade = h.mountPublicRelay(h.options({
      fetchImpl: async () => okResponse(signManifest([line('r1')])),
      upstreamPortOf: () => apiPort,
      TunnelImpl: undefined, // 真 RelayTunnel：帧处理/HTTP 转发都是真实现，只有 WS 传输换成假体
    }));
    for (let i = 0; i < 8; i += 1) await tick();
    assert.equal(wsInstances.length, 1, '真隧道拨了清单里的服务器');
    const socket = wsInstances[0];
    assert.equal(socket.url, 'wss://relay.example/tunnel');
    socket.emit('open');
    socket.feed(encodeFrame(T.registered, 0, JSON.stringify({ ok: true })));
    await tick();
    assert.equal(facade.status().connected, true);

    // 文字请求：httpRequest + 空 httpBody（body 结束）。
    socket.feed(encodeFrame(T.httpRequest, 7, JSON.stringify({
      method: 'GET', path: '/api/mobile/v1/status', headers: { accept: 'application/json' },
    })));
    socket.feed(encodeFrame(T.httpBody, 7, Buffer.alloc(0)));
    for (let i = 0; i < 25; i += 1) await tick();
    assert.equal(hits.length, 1, '文字请求真的到得了本机 API');
    assert.equal(hits[0].url, '/api/mobile/v1/status');
    const relayFrames = framesOf(socket);
    const kinds = relayFrames.filter((f) => f.id === 7).map((f) => f.type);
    assert.ok(kinds.includes(T.httpHead), '响应头回给中转');
    assert.ok(kinds.includes(T.httpChunk), '响应正文回给中转');
    assert.ok(kinds.includes(T.httpEnd), '响应结束回给中转');
    const chunk = relayFrames.find((f) => f.id === 7 && f.type === T.httpChunk);
    assert.equal(parseJson(chunk.payload).path, '/api/mobile/v1/status');

    // 二进制请求被拒：本机 API 不会再收到，只回一条错误帧。
    socket.feed(encodeFrame(T.httpRequest, 8, JSON.stringify({
      method: 'POST', path: '/api/mobile/v1/upload', headers: { 'content-type': 'image/png' },
    })));
    for (let i = 0; i < 10; i += 1) await tick();
    assert.equal(hits.length, 1, '二进制请求没进本机 API');
    assert.ok(framesOf(socket).some((f) => f.id === 8 && f.type === T.httpError), '回一条错误帧让手机知道被拒');
  } finally {
    if (facade) facade.stop();
    await new Promise((resolve) => api.close(resolve));
  }
});

/* ---------- 状态形状与线路顺序 ---------- */

test('状态 publicRelay 格与运行时五格形状一致；坏值按没连上兜底', () => {
  const deps = {
    state: {}, webServerPort: 1, getSidecarSnapshot: () => ({}), lanPortInUse: () => 1,
    getLanPortAdjusted: () => false, getSidecarState: () => '', getSidecarRestarts: () => 0,
    getSidecarRestartedAt: () => 0, getSidecarRestartError: () => '', getMirrorPush: () => ({}),
  };
  assert.deepEqual(createStatusView({ ...deps, getPublicRelay: () => ({ ...dormantStatus() }) })().publicRelay, dormantStatus());
  assert.equal(createStatusView(deps)().publicRelay, null, '没装这条线路的旧装配读到 null');

  const cfg = configOf({ publicRelayConnected: true, publicRelayUrl: 'https://r', publicRelayConnectedAt: 1000, publicRelayId: 'r1', publicRelayCapabilities: ['text', 'image'] });
  assert.equal(cfg.publicRelayConnected, true);
  assert.equal(cfg.publicRelayUrl, 'https://r');
  assert.equal(cfg.publicRelayConnectedAt, 1000);
  assert.equal(cfg.publicRelayId, 'r1');
  assert.deepEqual(cfg.publicRelayCapabilities, ['text']);
  const bad = configOf({ publicRelayConnected: 'yes', publicRelayConnectedAt: -1 });
  assert.equal(bad.publicRelayConnected, false);
  assert.equal(bad.publicRelayConnectedAt, 0);
  assert.deepEqual(bad.publicRelayCapabilities, []);
  const schema = RemoteControlSettingsSchema({ ...cfg, name: '' });
  assert.equal(schema.publicRelayConnected, true);
  assert.deepEqual(schema.publicRelayCapabilities, ['text']);
});

test('providerLines：public 排在队尾，空/没连上就不报', () => {
  const state = {
    zeroNewsUrl: 'https://zn.example', frpUrl: 'host.example:7000',
    customRoutes: [{ url: 'https://custom.example', name: '自建', transport: 'tcp' }],
    publicRelayConnected: true, publicRelayUrl: 'https://relay.example',
    publicRelayId: 'r1', publicRelayCapabilities: ['text'],
  };
  const lines = providerLinesOf(state);
  assert.deepEqual(lines.map((l) => l.transport), ['http', 'tcp', 'tcp', 'public']);
  assert.deepEqual(lines[lines.length - 1], {
    url: 'https://relay.example', name: '公用中转', transport: 'public', capabilities: ['text'],
  });
  const down = providerLinesOf({ ...state, publicRelayConnected: false });
  assert.ok(!down.some((l) => l.transport === 'public'));
  assert.equal(down[down.length - 1].transport, 'tcp');
});

test('customRoutes 归一与 schema 接纳 transport:public，不退化成 http', () => {
  const rows = customRoutesOf([{ url: 'https://r.example', name: '公用中转', transport: 'public' }]);
  assert.deepEqual(rows, [{ url: 'https://r.example', name: '公用中转', transport: 'public' }]);
  assert.equal(RemoteControlSettingsSchema({ customRoutes: rows, name: '' }).customRoutes[0].transport, 'public');
});

/* ---------- 装配：刷新 / 全断强拉 / 换号 ---------- */

test('装配：首启拉一次、定时循环刷新、全断强拉', async () => {
  const h = mountHarness();
  const facade = h.mountPublicRelay(h.options({
    fetchImpl: async (url) => { h.fetches.push(url); return okResponse(signManifest([line('r1')])); },
    refreshIntervalMs: 6 * 60 * 60 * 1000,
  }));
  await tick(); await tick();
  assert.equal(h.fetches.length, 1, '首启拉一次');
  assert.equal(h.tunnels.length, 1);
  h.tunnels[0].opts.onRegistered();
  await tick();
  const big = h.timers.pending().filter((j) => j.ms >= 6 * 60 * 60 * 1000);
  assert.ok(big.length >= 1, '排了 6h 刷新定时器');
  big[big.length - 1].fn();
  await tick(); await tick();
  assert.ok(h.timers.pending().some((j) => j.ms >= 6 * 60 * 60 * 1000), '定时器触发后再排下一次');
  assert.equal(h.fetches.length, 1, 'TTL 内内容没变不重拉');
  h.tunnels[0].opts.onClose(1000, '');
  await tick(); await tick();
  assert.ok(h.fetches.length >= 2, '全断那一刻强拉一次清单');
  assert.equal(facade.status().connected, false);
});

test('装配：全断强拉只在清单内容真变时重建连接', async () => {
  const h = mountHarness();
  let manifest = signManifest([line('r1')]);
  const facade = h.mountPublicRelay(h.options({
    fetchImpl: async (url) => { h.fetches.push(url); return okResponse(manifest); },
  }));
  await tick(); await tick();
  assert.equal(h.tunnels.length, 1);
  h.tunnels[0].opts.onRegistered();
  await tick();

  // 全断：绕过 TTL 真拉一次。内容没变就什么都不做 —— 管理器一拆一建，刚排好的退避重拨
  // 连同 status 里的计数一起没了，换不来任何新东西。
  h.tunnels[0].opts.onClose(1000, '');
  await tick(); await tick();
  assert.equal(h.fetches.length, 2, '全断那一刻绕 TTL 真拉一次（首启一次 + 强拉一次）');
  assert.equal(h.tunnels.length, 1, '清单内容没变时不许重建');
  assert.equal(h.tunnels[0].stopped, true);
  const retry = h.timers.pending().filter((job) => job.ms === 1000);
  assert.equal(retry.length, 1, '掉线后仍按退避排一次重拨');

  // 重拨上、注册成功；这一轮清单内容真的变了，再全断才该换线。
  retry[0].fn();
  await tick(); await tick();
  assert.equal(h.tunnels.length, 2);
  h.tunnels[1].opts.onRegistered();
  manifest = signManifest([line('r2', 'https://b.example')]);
  h.tunnels[1].opts.onClose(1000, '');
  await tick(); await tick(); await tick();
  assert.equal(h.tunnels.length, 3, '内容真变了才重建连接管理器');
  assert.equal(h.tunnels[2].opts.relayUrl, 'wss://b.example/tunnel', '换到清单里的新服务器');
  facade.stop();
});

test('装配：首次连接连续失败到阈值也强拉一次清单，内容真变了才换线', async () => {
  const { FlakyTunnel, tunnels } = flakyTunnels(99);
  const timers = manualTimers();
  const fetches = [];
  let state = { instanceId: 'dev-first', relayUrl: '', relayUrls: [] };
  const settings = { update: async (patch) => { state = { ...state, ...patch }; } };
  let manifest = signManifest([line('r1')]);
  const facade = mountPublicRelay({
    mount: (_name, factory) => factory(), warn: () => {}, settings, getState: () => state,
    ctx: { effect: (fn) => fn() }, name: 'test', TunnelImpl: FlakyTunnel,
    upstreamPortOf: () => 3080, setTimer: timers.setTimer, clearTimer: timers.clearTimer,
    now: () => 1000, publicKey: testPublicKey, manifestSources: ['https://x.example/lines.json'],
    fetchImpl: async (url) => { fetches.push(url); return okResponse(manifest); },
  });
  const fireNextDial = async () => {
    const jobs = timers.pending().filter((job) => job.ms < 60 * 60 * 1000);
    assert.equal(jobs.length, 1, '同刻只该挂着一个重拨');
    timers.clearTimer(jobs[0]);
    jobs[0].fn();
    await tick(); await tick();
  };
  await tick(); await tick();
  assert.equal(fetches.length, 1, '首启拉一次');
  assert.equal(tunnels.length, 1, '首连就发起了拨号');

  // 没到阈值前只按退避重拨，不绕 TTL 重拉。
  for (let i = 0; i < FIRST_CONNECT_FAILURES_BEFORE_REFRESH - 2; i += 1) await fireNextDial();
  assert.equal(tunnels.length, FIRST_CONNECT_FAILURES_BEFORE_REFRESH - 1, '阈值前每一发都只按退避重拨');
  assert.equal(fetches.length, 1, '没到阈值不许重拉清单');

  // 第 N 发仍失败：够数了，强拉一次；这份内容真的变了，于是重建并换到新服务器。
  manifest = signManifest([line('r2', 'https://b.example')]);
  await fireNextDial();
  assert.equal(fetches.length, 2, '首连连续失败到阈值要强拉一次清单');
  assert.equal(tunnels.length, FIRST_CONNECT_FAILURES_BEFORE_REFRESH + 1);
  assert.equal(tunnels[tunnels.length - 1].opts.relayUrl, 'wss://b.example/tunnel', '内容变了才重建并换线');
  facade.stop();
});

test('装配：换号 facade.rebind 先停后起，按新号重新注册', async () => {
  const h = mountHarness();
  const facade = h.mountPublicRelay(h.options({
    fetchImpl: async () => okResponse(signManifest([line('r1')])),
  }));
  await tick(); await tick();
  const first = h.tunnels[0];
  first.opts.onRegistered();
  assert.equal(first.opts.instanceId, 'dev-1');
  await h.options().settings.update({ instanceId: 'dev-2' });
  facade.rebind();
  const fresh = h.tunnels[1];
  assert.equal(first.stopped, true);
  assert.ok(fresh, 'rebind 断旧起新');
  fresh.opts.onRegistered();
  assert.equal(fresh.opts.instanceId, 'dev-2');
});

/* ---------- 开关：publicRelayFallback ---------- */

test('publicRelayFallback：缺省开、显式 false 关，坏值按开且被 schema 拒', () => {
  assert.equal(configOf({}).publicRelayFallback, true, '老配置与缺项按开');
  assert.equal(configOf({ publicRelayFallback: 'no' }).publicRelayFallback, true, '坏值按开');
  assert.equal(configOf({ publicRelayFallback: false }).publicRelayFallback, false, '只有显式 false 算关');
  assert.equal(RemoteControlSettingsSchema({ name: '' }).publicRelayFallback, true);
  assert.equal(RemoteControlSettingsSchema({ name: '', publicRelayFallback: false }).publicRelayFallback, false);
  assert.throws(() => RemoteControlSettingsSchema({ name: '', publicRelayFallback: 'no' }), '坏值不能冒充开关');
  assert.equal(require('../lib/relay/core.js').defaultState().publicRelayFallback, true);
});

test('显式关掉公用中转保底：不拉清单、不排定时器、不建隧道，门面报休眠', async () => {
  const h = mountHarness();
  const facade = h.mountPublicRelay(h.options({
    enabled: false,
    fetchImpl: async (url) => { h.fetches.push(url); return okResponse(signManifest([line('r1')])); },
  }));
  await tick(); await tick();
  assert.equal(h.fetches.length, 0, '清单一次都不拉');
  assert.equal(h.tunnels.length, 0, '一条隧道都不建');
  assert.equal(h.timers.pending().length, 0, '不排任何刷新定时器');
  assert.deepEqual(facade.status(), dormantStatus());
  assert.deepEqual(h.updates, [], '没有残留时不写配置');
});

test('显式关掉公用中转保底：停上一代、清掉残留的线路状态', async () => {
  const h = mountHarness();
  h.mountPublicRelay(h.options({ fetchImpl: async () => okResponse(signManifest([line('r1')])) }));
  await tick(); await tick();
  const first = h.tunnels[0];
  first.opts.onRegistered();
  await tick();
  assert.equal(h.getState().publicRelayConnected, true);

  const facade = h.mountPublicRelay(h.options({ enabled: false }));
  await tick();
  assert.equal(first.stopped, true, '上一代的隧道必须先停掉');
  const cleared = h.updates[h.updates.length - 1];
  assert.deepEqual(cleared, { publicRelayConnected: false, publicRelayUrl: '', publicRelayConnectedAt: 0, publicRelayId: '', publicRelayCapabilities: [] });
  assert.deepEqual(providerLinesOf(h.getState()).filter((l) => l.transport === 'public'), [], '心跳 / 配对不再带 public 候选');
  assert.deepEqual(facade.status(), dormantStatus());
});

test('装配层按 relay.json 的 publicRelayFallback 决定装不装公用中转', () => {
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'lib', 'impl.js'), 'utf8');
  assert.match(source, /mountPublicRelay\(\{ enabled: settings\.get\(\)\.publicRelayFallback !== false,/);
});

/** 从生产装配里取出真正交给 mountPublicRelay 的选项，只替测试注入传输/时钟/网络假体。 */
function productionRelayOptions(source, settings, state) {
  assert.match(source, /const\s*\{\s*DEFAULT_SOURCES\s*\}\s*=\s*require\(['"]\.\/public-relay\/manifest\.cjs['"]\)/,
    '生产装配应从 manifest.cjs 取既有清单源');
  const call = source.match(/const publicRelay = mountPublicRelay\((.+)\)\s*\n/);
  assert.ok(call, 'impl.js 里定位不到生产装配的 mountPublicRelay 调用');
  const { DEFAULT_SOURCES } = require('../lib/public-relay/manifest.cjs');
  const ctx = { effect: (fn) => fn(), webServer: { host: '127.0.0.1', port: 3080 } };
  return new Function(
    'settings', 'mount', 'warn', 'state', 'ctx', 'name', 'DEFAULT_SOURCES',
    `return ${call[1]}`,
  )(settings, (_name, factory) => factory(), () => {}, state, ctx, 'prod', DEFAULT_SOURCES);
}

async function verifyProductionManifestFetch(source) {
  const { DEFAULT_SOURCES } = require('../lib/public-relay/manifest.cjs');
  const { FakeTunnel, tunnels } = fakeTunnels();
  const timers = manualTimers();
  const fetches = [];
  let state = { instanceId: 'dev-prod', relayUrl: '', relayUrls: [] };
  const settings = {
    get: () => ({ publicRelayFallback: true }),
    update: async (patch) => { state = { ...state, ...patch }; },
  };
  const options = productionRelayOptions(source, settings, state);
  assert.deepEqual(options.manifestSources, DEFAULT_SOURCES, '生产装配必须按 wiring 契约传既有清单源');
  const facade = mountPublicRelay({
    ...options,
    publicKey: testPublicKey,
    TunnelImpl: FakeTunnel,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    now: () => 1000,
    fetchImpl: async (url) => { fetches.push(url); return okResponse(signManifest([line('r1')])); },
  });
  await tick(); await tick();
  assert.deepEqual(fetches, DEFAULT_SOURCES, '生产装配路径首启就真拉清单');
  assert.equal(tunnels.length, 1, '清单里有线路时，生产装配路径真建连接');
  facade.stop();
}

test('生产装配把清单源交给公用中转：首启真拉清单并建连接', async () => {
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'lib', 'impl.js'), 'utf8');
  await verifyProductionManifestFetch(source);
});

test('变异：生产装配漏传 manifestSources 会被上面的守卫拒绝', async () => {
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'lib', 'impl.js'), 'utf8');
  const mutated = source.replace('manifestSources: DEFAULT_SOURCES, ', '');
  assert.notEqual(mutated, source, '变异必须命中源码');
  await assert.rejects(() => verifyProductionManifestFetch(mutated), /生产装配必须按 wiring 契约传既有清单源/);
});
