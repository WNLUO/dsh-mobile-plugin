// 2026-12-18：限制模式（激活码准入）的宿主侧生产者：握手带 x-dsh-license、注册帧带 license、拒绝原因回状态。
'use strict';

/**
 * 中转控制台「限制模式」的准入凭证在宿主这一侧怎么走。
 *
 * 契约（中转仓库 relay-core 的 PROTOCOL.md 与 relay/rust/README.md）：限制模式下宿主连
 * `/tunnel` 必须带有效激活码，中转在**握手阶段**就判，判不过回 401（连 ws 都不建）；注册帧
 * 里那一格 `license` 供「连上之后被吊销」复核。
 *
 * 这里钉四件事：
 *   1. 码进握手头、也进注册帧；配置了码时握手用 `x-dsh-device` 报**宿主实例号**，
 *      中转按它把码绑到这台电脑（换实例号 = 换设备，要先在控制台解绑）；
 *   2. 没填就一处都不带（空头与缺席不等价）；
 *   3. 中转那几种拒绝原文各自翻成机器可读的 code + 下一步该做什么的话；
 *   4. 网关的 401 不被误判成激活码问题，worker 的 `/configure` 收这一格、改它会重建隧道。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomBytes } = require('node:crypto');
const { WebSocketServer } = require('ws');

const { RelayTunnel } = require('../lib/relay/tunnel.js');
const { SidecarFacade } = require('../lib/sidecar-facade.cjs');
const { T, encodeFrame } = require('../lib/relay/protocol.js');
const { configOf } = require('../lib/relay/config-store.js');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs, message) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(50);
  }
  throw new Error(message);
}

/** 讲协议的真中转替身：收下握手、记下请求头，收 register 帧就回 registered。 */
async function startRelay({ expectLicense = null, registered = { ok: true, mirror: true } } = {}) {
  const upgradeHeaders = [];
  const registerFrames = [];
  const server = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    upgradeHeaders.push(req.headers);
    // 与中转 ws.rs 同形：判不过就回一条 401 + 一小段 JSON，再关连接。
    if (expectLicense !== null && req.headers['x-dsh-license'] !== expectLicense) {
      const payload = Buffer.from(JSON.stringify({ ok: false, error: 'this relay requires a license code' }));
      socket.write(`HTTP/1.1 401 Unauthorized\r\ncontent-type: application/json; charset=utf-8\r\ncontent-length: ${payload.length}\r\nconnection: close\r\n\r\n`);
      socket.end(payload);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
  wss.on('connection', (socket) => {
    socket.on('message', (data) => {
      const buf = Buffer.from(data);
      if (buf.readUInt8(0) === T.register) {
        registerFrames.push(JSON.parse(buf.subarray(9).toString('utf8')));
        socket.send(encodeFrame(T.registered, 0, registered));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `ws://127.0.0.1:${server.address().port}/tunnel`,
    upgradeHeaders,
    registerFrames,
    close() { wss.close(); server.close(); },
  };
}

/** 握手阶段直接回 401 的替身：正文由调用方给（模拟中转的 JSON 或中间网关的 HTML）。 */
async function startRejectingRelay(body) {
  const server = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  server.on('upgrade', (_req, socket) => {
    const payload = Buffer.from(body, 'utf8');
    socket.write(`HTTP/1.1 401 Unauthorized\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: ${payload.length}\r\nconnection: close\r\n\r\n`);
    socket.end(payload);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `ws://127.0.0.1:${server.address().port}/tunnel`,
    close() { server.close(); },
  };
}

function makeTunnel(url, license) {
  return new RelayTunnel({
    relayUrl: url,
    instanceId: 'license-host',
    upstream: 'http://127.0.0.1:1234',
    ...(license === undefined ? {} : { license }),
  });
}

test('host端：激活码进握手头与注册帧，握手带宿主实例号', async () => {
  const relay = await startRelay({ expectLicense: 'DSH-TEST-CODE-AAAA-BBB2' });
  const tunnel = makeTunnel(relay.url, 'DSH-TEST-CODE-AAAA-BBB2');
  try {
    await tunnel.start();
    assert.equal(relay.upgradeHeaders.length, 1);
    const headers = relay.upgradeHeaders[0];
    assert.equal(headers['x-dsh-license'], 'DSH-TEST-CODE-AAAA-BBB2', '握手必须带激活码');
    // 中转按这一格把码绑到宿主实例：没绑过的码首次注册自动绑，绑过别的实例就拒绝。
    assert.equal(headers['x-dsh-device'], 'license-host', '握手要报宿主实例号');
    assert.equal(relay.registerFrames.length, 1);
    assert.equal(relay.registerFrames[0].license, 'DSH-TEST-CODE-AAAA-BBB2', '注册帧也要带激活码');
    assert.equal(relay.registerFrames[0].instanceId, 'license-host', '注册帧的实例号就是绑定的设备号');
    assert.equal(relay.registerFrames[0].pairingCode, undefined, '配对码永远不进中转');
  } finally {
    tunnel.stop();
    relay.close();
  }
});

test('host端：换实例号后 x-dsh-device 跟着新实例走', async () => {
  const relay = await startRelay();
  const tunnel = new RelayTunnel({
    relayUrl: relay.url,
    instanceId: 'license-host-reinstalled',
    upstream: 'http://127.0.0.1:1234',
    license: 'DSH-TEST-CODE-AAAA-BBB2',
  });
  try {
    await tunnel.start();
    assert.equal(relay.upgradeHeaders[0]['x-dsh-device'], 'license-host-reinstalled');
  } finally {
    tunnel.stop();
    relay.close();
  }
});

test('host端：没填激活码时握手头与注册帧都不带这一格', async () => {
  const relay = await startRelay();
  const tunnel = makeTunnel(relay.url);
  try {
    await tunnel.start();
    assert.equal(relay.upgradeHeaders[0]['x-dsh-license'], undefined, '空串不该变成空头');
    assert.equal(relay.upgradeHeaders[0]['x-dsh-device'], undefined, '没填码就不报宿主实例号');
    assert.equal(relay.registerFrames[0].license, undefined, '注册帧也不该出现空的 license');
  } finally {
    tunnel.stop();
    relay.close();
  }
});

test('host端：注册回执里的 blob TTL 归一成 blobTtlSeconds', async () => {
  const cases = [
    [{ ok: true, mirror: true, blobUpload: { maxChunkBytes: 49152, maxBlobBytes: 5242880, ttlSeconds: 3600 } }, 3600],
    [{ ok: true, mirror: true, blobUpload: { ttlSeconds: 1 } }, 1],
    [{ ok: true, mirror: true, blobUpload: { ttlSeconds: 0 } }, null],
    [{ ok: true, mirror: true, blobUpload: { ttlSeconds: 'soon' } }, null],
    [{ ok: true, mirror: true }, null],
  ];
  for (const [registered, expected] of cases) {
    const relay = await startRelay({ registered });
    const tunnel = makeTunnel(relay.url);
    try {
      await tunnel.start();
      assert.equal(tunnel.blobTtlSeconds, expected, `回执 ${JSON.stringify(registered)} 应归一成 ${expected}`);
    } finally {
      tunnel.stop();
      relay.close();
    }
  }
});

test('握手 401 的原因翻成机器可读的 code + 下一步该做什么', async () => {
  const cases = [
    ['this relay requires a license code', 'license_required', /先填|激活码/],
    ['invalid license code', 'license_invalid', /激活码/],
    ['license revoked', 'license_revoked', /激活码/],
    ['license is bound to another device; unbind it in the relay console first', 'license_device_bound', /解绑|面板/],
    ['device not bound', 'license_device_unbound', /升级/],
  ];
  for (const [reason, code, hint] of cases) {
    const relay = await startRejectingRelay(JSON.stringify({ ok: false, error: reason }));
    const tunnel = makeTunnel(relay.url, 'DSH-NOPE');
    try {
      await assert.rejects(tunnel.start(), (error) => {
        assert.equal(error.code, code, `${reason} 应当归到 ${code}`);
        assert.match(error.message, hint, '提示要能照着做，不是一句「连不上」');
        return true;
      });
    } finally {
      tunnel.stop();
      relay.close();
    }
  }
});

test('网关的 401（正文不是中转的 JSON）不当成激活码问题', async () => {
  const relay = await startRejectingRelay('<html><body>401 Authorization Required</body></html>');
  const tunnel = makeTunnel(relay.url, 'DSH-SOME-CODE');
  try {
    await assert.rejects(tunnel.start(), (error) => {
      assert.equal(error.code, undefined, '分不出原因就不许贴激活码标签');
      assert.match(error.message, /HTTP 401/);
      return true;
    });
  } finally {
    tunnel.stop();
    relay.close();
  }
});

test('宿主配置里的激活码：进 schema、只写不回显、可清空', () => {
  const blank = configOf({});
  assert.equal(blank.license, '', '没填就是空串');
  assert.equal(configOf({ license: '  DSH-CODE  ' }).license, 'DSH-CODE', '抄进来的前后空格要去掉');
  // 「只写不回显」：状态视图里不带它（status.js 逐字段取，不遍历 configOf）。
  const { createStatusView } = require('../lib/relay/status.js');
  const view = createStatusView({
    state: { enabled: true, instanceId: 'i1', pairingCode: '123456', relayUrl: 'https://relay.example', name: 'h', license: 'DSH-COPIED' },
    webServerPort: 3080,
    getSidecarSnapshot: () => ({ tunnel: { state: 'connected', error: null, licenseSet: true }, lan: {} }),
    lanPortInUse: () => 18787,
    getLanPortAdjusted: () => false,
    getSidecarState: () => 'healthy',
    getSidecarRestarts: () => 0,
    getSidecarRestartedAt: () => 0,
    getSidecarRestartError: () => null,
    getMirrorPush: () => ({ pushedAt: 0, ok: null, error: null }),
  })();
  assert.ok(!JSON.stringify(view).includes('DSH-COPIED'), '状态里不该出现激活码本身');
  assert.equal(view.tunnel.licenseSet, true, '只报填没填');
});

test('worker：/configure 收下激活码并真的带上隧道；改码会重建隧道', async () => {
  const parent = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  await new Promise((resolve) => parent.listen(0, '127.0.0.1', resolve));
  const relay = await startRelay();
  const facade = new SidecarFacade({ parentPort: parent.address().port, token: randomBytes(32).toString('hex') });
  const base = () => ({
    enabled: true,
    relayUrl: `http://127.0.0.1:${new URL(relay.url).port}`,
    instanceId: 'license-host',
    pairingCode: '123456',
    name: 'License Host',
    upstreamPort: 12345,
    lanPort: 18787,
    lanEnabled: false,
    lanSecret: randomBytes(32).toString('hex'),
    license: 'DSH-FIRST-CODE',
  });
  try {
    await facade.start();
    await facade.configure(base());
    await waitFor(() => relay.upgradeHeaders.length === 1, 5000, '第一次配置应当连一条隧道');
    assert.equal(relay.upgradeHeaders[0]['x-dsh-license'], 'DSH-FIRST-CODE');
    assert.equal(relay.upgradeHeaders[0]['x-dsh-device'], 'license-host', '激活码与宿主实例号一起进握手');
    const first = await facade.request('/status');
    assert.equal(first.tunnel.licenseSet, true, '状态只报「填了没有」');
    assert.equal(first.tunnel.licenseRequired, false);

    // 换码必须重建隧道：不重建的话新码永远只在配置里，链路上还是旧的那串。
    await facade.configure({ ...base(), license: 'DSH-SECOND-CODE' });
    await waitFor(() => relay.upgradeHeaders.length === 2, 5000, '换码应当重连一次');
    assert.equal(relay.upgradeHeaders[1]['x-dsh-license'], 'DSH-SECOND-CODE');

    // 清空 = 空串，下一轮握手不再带这一格。
    await facade.configure({ ...base(), license: '' });
    await waitFor(() => relay.upgradeHeaders.length === 3, 5000, '清空也应当重连一次');
    assert.equal(relay.upgradeHeaders[2]['x-dsh-license'], undefined);

    // 形状不对当场拒：半截配置不许进握手。
    await assert.rejects(facade.configure({ ...base(), license: 42 }), /invalid license/);
    await assert.rejects(facade.configure({ ...base(), license: 'x'.repeat(201) }), /invalid license/);
  } finally {
    await facade.stop().catch(() => undefined);
    relay.close();
    parent.close();
  }
});

test('worker：被限制模式挡下来时状态点名「先填激活码」，而不是装作全部连不上', async () => {
  const parent = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  await new Promise((resolve) => parent.listen(0, '127.0.0.1', resolve));
  const relay = await startRejectingRelay(JSON.stringify({ ok: false, error: 'this relay requires a license code' }));
  const facade = new SidecarFacade({ parentPort: parent.address().port, token: randomBytes(32).toString('hex') });
  try {
    await facade.start();
    await facade.configure({
      enabled: true,
      relayUrl: `http://127.0.0.1:${new URL(relay.url).port}`,
      instanceId: 'license-host',
      pairingCode: '123456',
      name: 'License Host',
      upstreamPort: 12345,
      lanPort: 18787,
      lanEnabled: false,
      lanSecret: randomBytes(32).toString('hex'),
    }).catch(() => undefined);
    await waitFor(async () => {
      const snapshot = await facade.request('/status').catch(() => null);
      return snapshot?.tunnel?.state === 'error';
    }, 5000, '被拒之后状态应当落在 error');
    const snapshot = await facade.request('/status');
    assert.equal(snapshot.tunnel.licenseSet, false, '没填过码');
    assert.equal(snapshot.tunnel.licenseRequired, true, '这一轮是准入挡的，面板据此提示先填码');
    assert.match(String(snapshot.tunnel.error), /激活码/, '状态里要给出可执行的那句话');
  } finally {
    await facade.stop().catch(() => undefined);
    relay.close();
    parent.close();
  }
});
