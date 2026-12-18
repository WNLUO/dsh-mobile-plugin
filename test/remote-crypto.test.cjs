// 密文字节必须拒绝重放、篡改、反射及跨连接复用。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const c = require('../lib/remote/crypto.cjs');

function connection() {
  return c.connectionKeys(c.random(), { instanceId: 'a', keyId: '0123456789abcdef', clientNonce: c.random(), serverNonce: c.random(), credential: 'secret' });
}

test('计数和AEAD拒绝重放、跳号、篡改以及方向反射', () => {
  const keys = connection();
  const client = c.codecs(keys, false);
  const server = c.codecs(keys, true);
  const frame = client.send.seal(0, Buffer.from('private bytes'));
  assert.equal(frame.includes(Buffer.from('private bytes')), false);
  assert.equal(server.receive.open(frame).data.toString(), 'private bytes');
  assert.throws(() => server.receive.open(frame), /Replayed/);
  const next = client.send.seal(0, Buffer.from('next'));
  const corrupted = Buffer.from(next);
  corrupted[corrupted.length - 1] ^= 1;
  assert.throws(() => server.receive.open(corrupted));
  assert.equal(server.receive.open(next).data.toString(), 'next', '坏帧不能推进接收计数');
  assert.throws(() => client.receive.open(frame));
  assert.throws(() => c.codecs(connection(), true).receive.open(frame));
});

test('双方nonce、实例、凭据都参与逐连接派生', () => {
  const key = c.random();
  const context = { instanceId: 'a', keyId: '0123456789abcdef', clientNonce: c.random(), serverNonce: c.random(), credential: 'credential-a' };
  const first = c.connectionKeys(key, context);
  for (const change of [{ instanceId: 'b' }, { clientNonce: c.random() }, { serverNonce: c.random() }, { credential: 'credential-b' }]) {
    assert.notDeepEqual(c.connectionKeys(key, { ...context, ...change }).up, first.up);
  }
  assert.notDeepEqual(first.up, first.down);
});

test('邀请请求和响应使用不同方向密钥，部署前缀完整保留', () => {
  const keys = c.pairKeys(c.random(), 'a', 'ticket');
  const sealed = c.sealJson(keys.up, { key: 'secret' }, 'aad');
  assert.deepEqual(c.openJson(keys.up, sealed, 'aad'), { key: 'secret' });
  assert.throws(() => c.openJson(keys.down, sealed, 'aad'));
  assert.equal(c.endpoint({ url: 'https://relay.example/deploy/' }, '/api/mobile/v1/remote-computers/tunnel', true).href, 'wss://relay.example/deploy/api/mobile/v1/remote-computers/tunnel');
});

function wsMock() {
  const ws = new EventEmitter();
  ws.readyState = 1;
  ws.sent = [];
  ws.send = (data, _options, callback) => { ws.sent.push(Buffer.from(data)); if (typeof callback === 'function') callback(); };
  ws.pause = () => {};
  ws.resume = () => {};
  ws.close = () => { ws.readyState = 3; ws.emit('close'); };
  ws.terminate = () => { ws.readyState = 3; ws.emit('close'); };
  return ws;
}

test('空闲时自动发心跳帧，长时空闲不误判死连接', async () => {
  const keys = connection();
  const ws = wsMock();
  const stream = c.secureStream(ws, c.codecs(keys, false), { heartbeatIdleMs: 40, heartbeatTimeoutMs: 5000 });
  const server = c.codecs(keys, true);
  await new Promise((resolve) => setTimeout(resolve, 140));
  const kinds = ws.sent.map((frame) => server.receive.open(frame).kind);
  assert.ok(kinds.length > 0, '空闲应发出心跳帧');
  assert.ok(kinds.every((kind) => kind === 5), '空闲只发心跳帧');
  assert.equal(stream.destroyed, false);
  stream.destroy();
});

test('收到对端心跳可保活，超时无任何入站帧则销毁', async () => {
  const keys = connection();
  const ws = wsMock();
  const stream = c.secureStream(ws, c.codecs(keys, false), { heartbeatIdleMs: 40, heartbeatTimeoutMs: 140 });
  const server = c.codecs(keys, true);
  const timer = setInterval(() => { ws.emit('message', server.send.seal(5), true); }, 30);
  await new Promise((resolve) => setTimeout(resolve, 220));
  assert.equal(stream.destroyed, false, '持续收到对端心跳不应判定死连接');
  clearInterval(timer);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(stream.destroyed, true, '长时间无入站帧应销毁连接');
});

test('非法帧只收尾这条连接：错误在 message 回调内同步通知', () => {
  const keys = connection();
  const ws = wsMock();
  const stream = c.secureStream(ws, c.codecs(keys, false), {});
  const errors = [];
  stream.on('error', (failure) => errors.push(failure));
  assert.doesNotThrow(() => ws.emit('message', Buffer.from('not-a-valid-frame'), true), 'message 回调不得把异常交给事件循环');
  assert.equal(errors.length, 1, '协议错误必须在回调返回前就通知到监听器');
  assert.equal(errors[0].code, 'REMOTE_AUTH');
  assert.equal(stream.destroyed, true);
  assert.equal(ws.readyState, 3, '只关这一条连接，不留半开状态');
});

test('续期请求被非法帧中止时仍按协议错误拒绝', async () => {
  const keys = connection();
  const ws = wsMock();
  const stream = c.secureStream(ws, c.codecs(keys, false), { onRenewed: () => 1 });
  const renewal = assert.rejects(stream.renew(Date.now() + 60_000), { code: 'REMOTE_AUTH' });
  ws.emit('message', Buffer.from('not-a-valid-frame'), true);
  await renewal;
  assert.equal(stream.destroyed, true);
});

// 这条流的 error 监听器在生产崩溃进程里已经不在了（热更 / 旧一代模块），而加密帧是对端可控输入：
// 收尾不能依赖「还有人监听 error」。放进子进程跑，验证的是整进程不因这一帧退出。
test('流上没有 error 监听器时，非法帧也不会带走宿主进程', () => {
  const script = [
    "const { EventEmitter } = require('node:events');",
    `const c = require(${JSON.stringify(path.join(__dirname, '../lib/remote/crypto.cjs'))});`,
    "const keys = c.connectionKeys(c.random(), { instanceId: 'a', keyId: '0123456789abcdef', clientNonce: c.random(), serverNonce: c.random(), credential: 'secret' });",
    'const ws = new EventEmitter();',
    'ws.readyState = 1; ws.send = (data, options, callback) => { if (typeof callback === \'function\') callback(); };',
    "ws.pause = () => {}; ws.resume = () => {};",
    "ws.close = () => { ws.readyState = 3; ws.emit('close'); };",
    "ws.terminate = () => { ws.readyState = 3; ws.emit('close'); };",
    'const stream = c.secureStream(ws, c.codecs(keys, false), {});',
    "stream.removeAllListeners('error');",
    "ws.emit('message', Buffer.from('not-a-valid-frame'), true);",
    "setImmediate(() => { process.stdout.write(stream.destroyed ? 'closed' : 'open'); });",
  ].join('\n');
  const result = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'closed');
});
