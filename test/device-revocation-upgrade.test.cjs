// 2026-12-03：新增自助解绑界线用例——旧凭据撤销不误伤重配后新签的同设备凭据。
// 2026-11-30：需求变为不接老权限缺省——fixture 显式发放全权，空权限设备仍在 mux 握手阶段被拒。
// 真实升级连接覆盖连续换号后的吊销、回执排空与实例隔离。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const { WebSocket } = require('ws');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-revoke-upgrade-'));
process.env.DSH_HOME = home;
process.env.DEVICE_CREDENTIALS_FILE = path.join(home, 'credentials.json');
const store = require('../lib/shared/credentials-entry').credentialsEntry();
const core = require('../lib/relay/core');
const { createMuxService, REVOKE_DRAIN_TIMEOUT_MS } = require('../lib/mobile/mux');
const { permissionsForTier } = require('../lib/mobile/permissions');
const { createPreviewService } = require('../lib/relay/preview');
const { registerMobileRoutes } = require('../lib/routes/mobile-api');
const { registerControlPlaneRoutes } = require('../lib/routes/control-plane');
const routing = require('../lib/http/routing');
const guard = require('../lib/mobile/guarded');
const { sendJson, readJsonBody } = require('../lib/shared/http-util');
const registry = require('../lib/mobile/stream-registry');

const waitFor = async (predicate, timeoutMs = 3000) => {
  const end = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > end) throw new Error('等待吊销连接超时');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

async function fixture(upstreamAgent, services = {}) {
  registry.reset();
  const instanceId = `revoke-${Math.random().toString(36).slice(2)}`;
  const otherId = `${instanceId}-other`;
  const state = { ...core.defaultState(), instanceId, enabled: true };
  const full = { permissions: permissionsForTier('full') };
  const first = store.issue(instanceId, { deviceId: 'same-phone' }, '', undefined, full);
  const second = store.issue(instanceId, { deviceId: 'another-phone' }, '', undefined, full);
  const other = store.issue(otherId, { deviceId: 'same-phone' }, '', undefined, full);
  const tokens = new Map([[first.credential, instanceId], [second.credential, instanceId], [other.credential, otherId]]);
  const auth = (req) => {
    const token = /^Bearer\s+(.+)$/.exec(req.headers.authorization || '')?.[1];
    if (token === 'legacy') return { ok: true };
    const scope = tokens.get(token);
    const record = scope ? store.lookup(token, scope) : null;
    return record && !record.revokedAt ? { ok: true, record } : { ok: false };
  };
  const routes = new Map();
  const upgrades = new Map();
  const upstream = http.createServer((req, res) => {
    const handler = routes.get(new URL(req.url, 'http://x').pathname);
    if (!handler) { res.writeHead(404); res.end(); return; }
    Promise.resolve(handler(req, res)).catch((error) => { if (!res.writableEnded) sendJson(res, 500, { error: error.message }); });
  });
  const port = await listen(upstream);
  const mux = (services.createMuxService || createMuxService)({ upstream: { port, agent: upstreamAgent }, authorize: (req) => {
    const result = auth(req); req.__dshRecord = result.record; return Boolean(result.ok && result.record);
  } });
  const preview = (services.createPreviewService || createPreviewService)({ authorized: (req) => {
    const result = auth(req); req.__dshRecord = result.record; req.__dshInstanceId = instanceId; return result.ok;
  }, protectedPorts: () => new Set(), ownWebPort: () => port });
  const closedCounts = [];
  const drop = (deviceId, res) => {
    const closed = registry.drop(deviceId, instanceId) + preview.dropDevice(deviceId, instanceId) + mux.dropDevice(deviceId, instanceId, res);
    closedCounts.push(closed);
    return closed;
  };
  const dropAll = (res) => {
    const closed = registry.dropAll(instanceId) + preview.dropAll(instanceId) + mux.dropAll(instanceId, res);
    closedCounts.push(closed);
    return closed;
  };
  const relayControl = { state, settings: {}, credentials: store, syncSidecar: async () => {}, status: () => ({}),
    getSidecar: () => ({ request: async () => ({ revoked: 0 }) }), dropDeviceStreams: drop, dropAllDeviceStreams: dropAll };
  registerMobileRoutes({
    registerRoute: (route) => routes.set(route.path, route.handler), registerUpgradeRoute: (route) => upgrades.set(route.path, route.handler),
    guarded: guard.createGuarded({}, auth), state, credentials: store, hostMetadata: () => ({}),
    getSidecarSnapshot: () => ({}), safeLanCandidates: () => [], safeIpv6Candidates: () => [], lanPortInUse: () => 0,
    core, pairingApproval: null, preview, mux, relayControl, dropDeviceStreams: drop, dropAllDeviceStreams: dropAll,
  });
  registerControlPlaneRoutes({
    registerRoute: (route) => routes.set(route.path, route.handler), localOnly: routing.localOnly, trustedLocalUi: routing.trustedLocalUi,
    readJson: async (req) => (await readJsonBody(req)) || {}, sendJson, state, credentials: store, settings: {}, status: () => ({}),
    syncSidecar: async () => {}, getSidecar: () => ({ request: async () => ({ revoked: 0 }) }),
    lanPortInUse: () => 0, dropDeviceStreams: drop, dropAllDeviceStreams: dropAll,
  });
  const muxSockets = new Map();
  upstream.on('upgrade', (req, socket, head) => {
    const pathname = new URL(req.url, 'http://x').pathname;
    if (pathname.endsWith('/mux')) muxSockets.set(req.headers.authorization, socket);
    upgrades.get(pathname)?.(req, socket, head);
  });
  const clients = [];
  const open = async (kind, credential) => {
    const suffix = kind === 'mux' ? '/mux' : `/preview?port=${port}&host=127.0.0.1`;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/mobile/v1${suffix}`, { headers: { authorization: `Bearer ${credential}` } });
    clients.push(ws);
    const frames = [];
    if (kind === 'mux') ws.on('message', (data) => frames.push(JSON.parse(data.toString())));
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    const socket = muxSockets.get(`Bearer ${credential}`);
    return { ws, frames, socket: () => socket };
  };
  const request = async (url, body = {}, credential) => {
    const response = await fetch(`http://127.0.0.1:${port}${url}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(credential ? { authorization: `Bearer ${credential}` } : {}) }, body: JSON.stringify(body) });
    assert.equal(response.status, 200);
    return response.json();
  };
  const fakeSse = () => {
    const stream = new EventEmitter();
    stream.end = () => { stream.writableEnded = true; };
    stream.destroy = () => { stream.destroyed = true; stream.emit('close'); };
    stream.once('close', registry.track('same-phone', stream, instanceId));
    return stream;
  };
  return { instanceId, otherId, first, second, other, state, mux, preview, closedCounts, open, request, fakeSse, routes,
    close: async () => {
      for (const client of clients) client.terminate();
      preview.close(); mux.dropAll(); registry.reset();
      upstream.closeAllConnections?.(); await new Promise((resolve) => upstream.close(resolve));
    },
  };
}

test('自助解绑经真实mux收到完整回执，随后关闭同设备preview/mux且不伤另一实例', async () => {
  const f = await fixture();
  const phone = await f.open('mux', f.first.credential);
  const preview = await f.open('preview', f.first.credential);
  const other = await f.open('mux', f.other.credential);
  const sse = f.fakeSse();
  try {
    phone.ws.send(JSON.stringify({ t: 'req', id: 1, method: 'POST', path: '/api/mobile/v1/device-credential/revoke' }));
    phone.ws.send(JSON.stringify({ t: 'bodyEnd', id: 1 }));
    await waitFor(() => phone.frames.some((frame) => frame.t === 'end' && frame.id === 1));
    const body = JSON.parse(phone.frames.filter((frame) => frame.t === 'chunk').map((frame) => frame.text).join(''));
    assert.equal(body.revoked, true);
    assert.ok(phone.frames.some(frame => frame.t === 'end' && frame.id === 1), '解绑回执须先于承载mux关闭');
    await waitFor(() => phone.ws.readyState === WebSocket.CLOSED && preview.ws.readyState === WebSocket.CLOSED);
    assert.equal(sse.destroyed, true);
    assert.equal(f.closedCounts[0], 3, 'SSE、preview、mux各计一次');
    assert.equal(other.ws.readyState, WebSocket.OPEN);
    assert.equal(store.lookup(f.other.credential, f.otherId).revokedAt, undefined);
  } finally { await f.close(); }
});

// 2026-12-03：同一台删完立刻重配时，迟到的旧撤销只收旧绑定；新凭据必须还能查到且仍然有效。
test('自助解绑只作废旧凭据及更早的绑定，重配后新签的同设备凭据仍有效', async () => {
  const f = await fixture();
  // 在出示的那枚之后又签一枚。直接把签发时刻拨开，避免两次 issue 落在同一毫秒让界线失去意义。
  const fresh = store.issue(f.instanceId, { deviceId: 'same-phone' }, '', undefined, { permissions: permissionsForTier('full') });
  const hashOf = (issued) => crypto.createHash('sha256').update(issued.credential).digest('hex');
  const credentialFile = process.env.DEVICE_CREDENTIALS_FILE;
  const records = JSON.parse(fs.readFileSync(credentialFile, 'utf8'));
  const oldAt = records.find((r) => r.hash === hashOf(f.first)).createdAt;
  records.find((r) => r.hash === hashOf(fresh)).createdAt = oldAt + 1000;
  fs.writeFileSync(credentialFile, JSON.stringify(records, null, 2));
  store.refresh();
  try {
    assert.equal(store.lookup(fresh.credential, f.instanceId).createdAt, oldAt + 1000);
    const body = await f.request('/api/mobile/v1/device-credential/revoke', {}, f.first.credential);
    assert.equal(body.ok, true);
    assert.equal(body.revoked, true);
    assert.equal(body.count, 1, '回执 count 只算旧的那条，重配后的新凭据不算');
    assert.ok(store.lookup(f.first.credential, f.instanceId).revokedAt, '出示的旧凭据已吊销');
    assert.equal(store.lookup(fresh.credential, f.instanceId).revokedAt, undefined, '新签的没被这次迟到撤销带走');
    assert.ok(store.find(fresh.credential, f.instanceId), '新凭据仍然有效');
    assert.ok(store.find(f.second.credential, f.instanceId), '另一台设备不受影响');
    assert.equal(store.lookup(f.other.credential, f.otherId).revokedAt, undefined, '另一实例不受影响');
  } finally { await f.close(); }
});

for (const url of ['/api/relay/revoke-all', '/api/mobile/v1/relay/revoke-all']) {
  test(`${url}真实路由回执后关闭本实例全部升级连接，覆盖无记录legacy预览`, async () => {
    const f = await fixture();
    const mux = await f.open('mux', f.first.credential);
    const preview = await f.open('preview', f.second.credential);
    const legacy = await f.open('preview', 'legacy');
    const other = await f.open('mux', f.other.credential);
    const sse = f.fakeSse();
    try {
      const body = await f.request(url, { confirm: true }, f.first.credential);
      assert.equal(body.ok, true);
      await waitFor(() => [mux, preview, legacy].every((client) => client.ws.readyState === WebSocket.CLOSED));
      assert.equal(sse.destroyed, true);
      assert.equal(f.closedCounts.reduce((sum, count) => sum + count, 0), 4);
      assert.equal(other.ws.readyState, WebSocket.OPEN);
      assert.ok(store.lookup(f.first.credential, f.instanceId).revokedAt);
      assert.equal(store.lookup(f.other.credential, f.otherId).revokedAt, undefined);
    } finally { await f.close(); }
  });
}

test('单设备管理路由返回数字closed且不重复计算mux', async () => {
  const f = await fixture();
  const mux = await f.open('mux', f.first.credential);
  const preview = await f.open('preview', f.first.credential);
  f.fakeSse();
  try {
    const body = await f.request('/api/mobile/v1/paired-devices/revoke', { deviceId: 'same-phone' }, f.second.credential);
    assert.equal(body.closed, 3);
    assert.equal(typeof body.closed, 'number');
    await waitFor(() => mux.ws.readyState === WebSocket.CLOSED && preview.ws.readyState === WebSocket.CLOSED);
    const again = await f.request('/api/relay/devices/revoke', { deviceId: 'same-phone' });
    assert.equal(again.closed, 0);
  } finally { await f.close(); }
});


test('单台管理接口指定自己时，真实mux先收到closed回执再断开', async () => {
  const f = await fixture();
  const phone = await f.open('mux', f.first.credential);
  const preview = await f.open('preview', f.first.credential);
  try {
    phone.ws.send(JSON.stringify({ t: 'req', id: 2, method: 'POST', path: '/api/mobile/v1/paired-devices/revoke', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ deviceId: 'same-phone' }) }));
    phone.ws.send(JSON.stringify({ t: 'bodyEnd', id: 2 }));
    await waitFor(() => phone.frames.some((frame) => frame.t === 'end' && frame.id === 2));
    const body = JSON.parse(phone.frames.filter((frame) => frame.t === 'chunk' && frame.id === 2).map((frame) => frame.text).join(''));
    assert.equal(body.closed, 2, 'closed是本次唯一选中并排定关闭的在途连接数');
    assert.ok(phone.frames.some(frame => frame.t === 'end' && frame.id === 2));
    await waitFor(() => phone.ws.readyState === WebSocket.CLOSED && preview.ws.readyState === WebSocket.CLOSED);
  } finally { await f.close(); }
});

test('SSE按实例隔离，相同设备号不误伤另一实例，defer只计一次', () => {
  registry.reset();
  const stream = () => ({ end() { this.writableEnded = true; }, destroy() { this.destroyed = true; } });
  const first = stream();
  const second = stream();
  registry.track('phone', first, 'first'); registry.track('phone', second, 'second');
  const actions = [];
  assert.equal(registry.drop('phone', 'first', action => actions.push(action)), 1);
  assert.equal(first.destroyed, undefined, '延后关闭不能在回执前动连接');
  assert.equal(registry.drop('phone', 'first'), 0, '已选中连接不可被重复计数');
  actions.forEach(action => action());
  assert.equal(first.destroyed, true);
  assert.equal(second.destroyed, undefined);
  assert.equal(registry.dropAll('first'), 0);
  assert.equal(registry.dropAll('second'), 1);
  registry.reset();
});


function writeGate(socket) {
  const originalWrite = socket._write;
  const originalWritev = socket._writev;
  const pending = [];
  let opened = false;
  socket._write = function (...args) { if (opened) return originalWrite.apply(this, args); pending.push(() => originalWrite.apply(this, args)); };
  if (originalWritev) socket._writev = function (...args) { if (opened) return originalWritev.apply(this, args); pending.push(() => originalWritev.apply(this, args)); };
  return () => { opened = true; for (const write of pending.splice(0)) write(); };
}

for (const separateMux of [false, true]) {
  test(`keepalive复用已结束响应的socket后${separateMux ? '另一mux指定自己吊销' : '同mux自助解绑'}完整回执`, async () => {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const f = await fixture(agent);
    const phone = await f.open('mux', f.first.credential);
    const stale = separateMux ? await f.open('mux', f.first.credential) : phone;
    const preview = await f.open('preview', f.first.credential);
    const other = await f.open('mux', f.other.credential);
    const sse = f.fakeSse();
    const releaseStale = writeGate(stale.socket());
    const releasePhone = separateMux ? writeGate(phone.socket()) : releaseStale;
    let finiteSocket;
    let reusedSocket;
    let finiteRequestEnded = false;
    let finiteFinished = false;
    let upstreamFreed = false;
    let queuedStarted = false;
    const onFree = (socket) => {
      if (finiteSocket && socket.localPort === finiteSocket.remotePort && socket.remotePort === finiteSocket.localPort) upstreamFreed = true;
    };
    agent.on('free', onFree);
    f.routes.set('/api/mobile/v1/finite', (req, res) => {
      finiteSocket = req.socket;
      req.on('end', () => { finiteRequestEnded = true; });
      req.resume();
      res.on('finish', () => { finiteFinished = true; });
      res.end('finite');
    });
    f.routes.set('/api/mobile/v1/queued', (_req, res) => { queuedStarted = true; res.end('unexpected'); });
    const revokePath = separateMux ? '/api/mobile/v1/paired-devices/revoke' : '/api/mobile/v1/device-credential/revoke';
    const revoke = f.routes.get(revokePath);
    f.routes.set(revokePath, (req, res) => { reusedSocket = req.socket; return revoke(req, res); });
    try {
      stale.ws.send(JSON.stringify({ t: 'req', id: 20, path: '/api/mobile/v1/finite' }));
      stale.ws.send(JSON.stringify({ t: 'bodyEnd', id: 20 }));
      await waitFor(() => finiteRequestEnded && finiteFinished && upstreamFreed && stale.socket().writableLength > 0);
      assert.equal(stale.frames.some(frame => frame.id === 20), false, '旧响应已在上游结束，外发end回调仍被写门阻住');
      phone.ws.send(JSON.stringify({ t: 'req', id: 21, method: 'POST', path: revokePath, headers: { 'content-type': 'application/json' } }));
      phone.ws.send(JSON.stringify({ t: 'req', id: 22, path: '/api/mobile/v1/queued' }));
      phone.ws.send(JSON.stringify({ t: 'bodyEnd', id: 22 }));
      await waitFor(() => Object.values(agent.requests).some(requests => requests.some(req => req.path === '/api/mobile/v1/queued')));
      phone.ws.send(JSON.stringify({ t: 'body', id: 21, text: JSON.stringify(separateMux ? { deviceId: 'same-phone' } : {}) }));
      phone.ws.send(JSON.stringify({ t: 'bodyEnd', id: 21 }));
      await waitFor(() => f.closedCounts.length > 0);
      assert.strictEqual(reusedSocket, finiteSocket, 'maxSockets=1必须真实复用同一个上游socket');
      assert.ok(store.lookup(f.first.credential, f.instanceId).revokedAt, '写门未放开时凭据立即失效');
      await waitFor(() => preview.ws.readyState === WebSocket.CLOSED && sse.destroyed && (!separateMux || stale.ws.readyState === WebSocket.CLOSED));
      assert.equal(phone.ws.readyState, WebSocket.OPEN, '真正吊销回执的mux须等待外发排空');
      assert.equal(queuedStarted, false, '同设备其余排队流在进入上游前取消');
      assert.equal(other.ws.readyState, WebSocket.OPEN);
      releasePhone();
      await waitFor(() => phone.ws.readyState === WebSocket.CLOSED);
      const receipt = phone.frames.filter(frame => frame.id === 21);
      assert.equal(receipt[0].t, 'resp');
      assert.equal(receipt[0].status, 200);
      assert.ok(receipt.some(frame => frame.t === 'chunk'));
      assert.equal(receipt.at(-1).t, 'end');
      assert.equal(receipt.some(frame => frame.t === 'err'), false);
      const body = JSON.parse(receipt.filter(frame => frame.t === 'chunk').map(frame => frame.text).join(''));
      if (separateMux) assert.equal(body.closed, 4);
      else assert.equal(body.revoked, true);
      if (!separateMux) assert.equal(phone.frames.filter(frame => frame.id === 20 && frame.t === 'chunk').map(frame => frame.text).join(''), 'finite');
      assert.equal(queuedStarted, false);
      other.ws.send(JSON.stringify({ t: 'req', id: 23, path: '/api/mobile/v1/finite' }));
      other.ws.send(JSON.stringify({ t: 'bodyEnd', id: 23 }));
      await waitFor(() => other.frames.some(frame => frame.id === 23 && frame.t === 'end'));
      assert.equal(other.frames.find(frame => frame.id === 23 && frame.t === 'resp').status, 200);
      assert.equal(other.ws.readyState, WebSocket.OPEN);
      assert.equal(store.lookup(f.other.credential, f.otherId).revokedAt, undefined);
    } finally {
      releaseStale(); releasePhone(); agent.off('free', onFree); agent.destroy(); await f.close();
    }
  });
}

for (const releaseGate of [true, false]) {
  test(`mux积压超过4MiB后自吊销：${releaseGate ? '写门放开收到完整回执再关' : '永不放开在5秒内回收'}`, async () => {
    const f = await fixture();
    let floodCancelled = false;
    f.routes.set('/api/mobile/v1/flood', (_req, res) => {
      res.writeHead(200);
      res.on('close', () => { floodCancelled = true; });
      res.write('x'.repeat(6 * 1024 * 1024));
    });
    const phone = await f.open('mux', f.first.credential);
    const sibling = await f.open('preview', f.first.credential);
    const other = await f.open('mux', f.other.credential);
    const release = writeGate(phone.socket());
    try {
      phone.ws.send(JSON.stringify({ t: 'req', id: 10, path: '/api/mobile/v1/flood' }));
      phone.ws.send(JSON.stringify({ t: 'bodyEnd', id: 10 }));
      await waitFor(() => phone.socket().writableLength > 4 * 1024 * 1024);
      phone.ws.send(JSON.stringify({ t: 'req', id: 11, method: 'POST', path: '/api/mobile/v1/device-credential/revoke' }));
      phone.ws.send(JSON.stringify({ t: 'bodyEnd', id: 11 }));
      await waitFor(() => f.closedCounts.length > 0);
      assert.ok(store.lookup(f.first.credential, f.instanceId).revokedAt, '凭据及时失效，回执承载连接有界排空');
      await waitFor(() => sibling.ws.readyState === WebSocket.CLOSED && floodCancelled);
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(phone.ws.readyState, WebSocket.OPEN, '本地finish和固定延迟不能抢先terminate积压中的回执');
      assert.equal(other.ws.readyState, WebSocket.OPEN);
      if (releaseGate) {
        release();
        await waitFor(() => phone.ws.readyState === WebSocket.CLOSED);
        const receipt = phone.frames.filter(frame => frame.id === 11);
        assert.equal(receipt[0].t, 'resp');
        assert.equal(receipt.at(-1).t, 'end');
        const body = JSON.parse(receipt.filter(frame => frame.t === 'chunk').map(frame => frame.text).join(''));
        assert.equal(body.revoked, true);
      } else {
        await waitFor(() => phone.ws.readyState === WebSocket.CLOSED, REVOKE_DRAIN_TIMEOUT_MS + 1000);
      }
      assert.equal(other.ws.readyState, WebSocket.OPEN);
    } finally { release(); await f.close(); }
  });
}

function serviceWithMutation(relative, marker) {
  const file = path.join(__dirname, relative);
  const source = fs.readFileSync(file, 'utf8');
  assert.ok(source.includes(marker));
  const loaded = { exports: {} };
  new Function('require', 'module', 'exports', source.replace(marker, ''))(createRequire(file), loaded, loaded.exports);
  return loaded.exports;
}
async function assertRotatedUpgradeCleanup(all, services = {}) {
  const f = await fixture(undefined, services);
  const phone = await f.open('mux', f.first.credential);
  const preview = await f.open('preview', f.first.credential);
  const legacy = await f.open('preview', 'legacy');
  const other = await f.open('mux', f.other.credential);
  const sse = f.fakeSse();
  const current = `${f.instanceId}-third`;
  try {
    for (const [from, to] of [[f.instanceId, `${f.instanceId}-second`], [`${f.instanceId}-second`, current]]) {
      registry.reassignInstance(from, to); f.mux.reassignInstance(from, to); f.preview.reassignInstance(from, to);
    }
    assert.equal(phone.ws.readyState, WebSocket.OPEN, '换号不能主动打断新实现持有的连接');
    assert.equal(preview.ws.readyState, WebSocket.OPEN);
    const closed = all
      ? registry.dropAll(current) + f.preview.dropAll(current) + f.mux.dropAll(current)
      : registry.drop('same-phone', current) + f.preview.dropDevice('same-phone', current) + f.mux.dropDevice('same-phone', current);
    assert.equal(closed, all ? 4 : 3, '吊销按当前scope找到连续换号前的连接');
    await waitFor(() => phone.ws.readyState === WebSocket.CLOSED && preview.ws.readyState === WebSocket.CLOSED);
    assert.equal(sse.destroyed, true);
    if (all) await waitFor(() => legacy.ws.readyState === WebSocket.CLOSED);
    else assert.equal(legacy.ws.readyState, WebSocket.OPEN);
    assert.equal(other.ws.readyState, WebSocket.OPEN, '另一实例不能被迁移或关闭');
  } finally { await f.close(); }
}
for (const all of [false, true]) {
  test(`连续换号后${all ? '全部吊销覆盖legacy预览' : '单设备吊销'}保留实例隔离`, () => assertRotatedUpgradeCleanup(all));
}
test('变异：mux或preview漏迁移scope会被真实连接吊销断言拒绝', async () => {
  const marker = 'if (identity.instanceId === from) identity.instanceId = to;';
  const mux = serviceWithMutation('../lib/mobile/mux.js', marker);
  await assert.rejects(assertRotatedUpgradeCleanup(false, mux), assert.AssertionError);
  const preview = serviceWithMutation('../lib/relay/preview.js', marker);
  await assert.rejects(assertRotatedUpgradeCleanup(true, preview), assert.AssertionError);
});
// 需求变为不接老权限缺省：老记录在库加载时补成显式全权，这里按显式权限构造正常凭据；
// 空权限设备在 mux 握手阶段仍然拒绝（上面那段）。
test('mux握手在建WS前拒绝空权限设备，显式权限的凭据正常连上', async () => {
  const statuses = [];
  const mux = createMuxService({ authorize(req) { req.__dshRecord = { permissions: [] }; return true; } });
  mux.handleUpgrade({ url: '/api/mobile/v1/mux', headers: {}, method: 'GET' }, {
    write(value) { statuses.push(value); }, destroy() { statuses.push('closed'); },
  }, Buffer.alloc(0));
  assert.match(statuses[0], /403 Forbidden/);
  assert.equal(statuses[1], 'closed');
  const f = await fixture();
  try {
    const phone = await f.open('mux', f.first.credential);
    assert.equal(phone.ws.readyState, WebSocket.OPEN, '显式发放权限的凭据仍可连');
  } finally { await f.close(); }
});
