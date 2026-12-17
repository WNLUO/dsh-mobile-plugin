// 2026-12-17：恢复离线推送最小链路的守卫——只取设备令牌，不恢复地址上报。
'use strict';

/**
 * 总控设备令牌客户端（`lib/relay/control-token.js`）的守卫。
 *
 * 钉住四件事：
 *   1. 连总控 `/ws/device` 注册，拿回写令牌与读令牌并落盘；重启后带着已存令牌重连。
 *   2. 手机心跳 / 配对回包要的三格 `{url, token, readToken?}` 由同一份状态算出；
 *      没令牌时是 `null`（App 安静跳过），推送目标同样为 `null`。
 *   3. 注册被拒按退避重连，不抛错、不阻塞调用方。
 *   4. **不恢复地址上报**：注册帧载荷为空串，收到 `ask` 不回应、不发 `update`，
 *      模块也不再暴露算地址的入口。
 */

const assert = require('node:assert/strict');
const test = require('node:test');
const { WebSocketServer } = require('ws');

const controlToken = require('../lib/relay/control-token.js');

const {
  createControlTokenClient,
  controlPushTargetOf,
  controlSnapshotOf,
} = controlToken;

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** 等到条件成立，超时就失败。 */
async function waitFor(check, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await wait(10);
  }
}

/**
 * 假总控：记下每条连接拨的 URL 与收到的每一帧；`respond` 由用例决定怎么回。
 */
async function startControl() {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  const sockets = new Set();
  const urls = [];
  const frames = [];
  const listeners = new Set();
  server.on('connection', (socket, req) => {
    sockets.add(socket);
    urls.push(req.url);
    socket.on('close', () => sockets.delete(socket));
    socket.on('message', (raw) => {
      const frame = JSON.parse(raw.toString());
      frames.push(frame);
      for (const listener of listeners) listener(frame, socket);
    });
  });
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    urls,
    frames,
    sockets,
    /** 注册就回执：令牌由用例给。 */
    replyRegistered(tokens = {}) {
      listeners.add((frame, socket) => {
        if (frame.type !== 'register') return;
        socket.send(JSON.stringify({ type: 'registered', ...tokens }));
      });
    },
    onFrame(listener) {
      listeners.add(listener);
    },
    close() {
      for (const socket of sockets) socket.terminate();
      server.close();
    },
  };
}

function clientFor(state, control, options = {}) {
  return createControlTokenClient({
    getState: () => state,
    persist: options.persist || (() => {}),
    baseUrl: control.base,
    log: () => {},
    random: () => 0,
  });
}

test('连总控注册：拿回写令牌与读令牌、落一次盘，并给出 control 三格', async (t) => {
  const control = await startControl();
  t.after(() => control.close());
  control.replyRegistered({ instance_id: 'inst-1', token: 'write-1', read_token: 'read-1' });

  const state = { instanceId: 'inst-1' };
  let saves = 0;
  const client = clientFor(state, control, { persist: () => { saves += 1; } });
  t.after(() => client.stop());
  client.start();

  await waitFor(() => state.controlToken === 'write-1' && state.controlReadToken === 'read-1');
  assert.equal(saves, 1, '两枚令牌都变了只落一次盘');
  assert.deepEqual(client.snapshot(), {
    url: control.base,
    token: 'write-1',
    readToken: 'read-1',
  });
  assert.deepEqual(controlPushTargetOf(state, control.base), {
    baseUrl: control.base,
    token: 'write-1',
    instanceId: 'inst-1',
  });
  assert.equal(control.urls.length, 1);
  const query = new URL(control.urls[0], 'http://control.test').searchParams;
  assert.equal(query.get('instanceId'), 'inst-1');
  assert.equal(query.get('token'), null, '首次注册不带令牌');
});

test('已落盘的令牌在重连时带上；令牌没变不重复落盘', async (t) => {
  const control = await startControl();
  t.after(() => control.close());
  control.replyRegistered({ token: 'stored-write', read_token: 'stored-read' });

  const state = { instanceId: 'inst-1', controlToken: 'stored-write', controlReadToken: 'stored-read' };
  let saves = 0;
  const client = clientFor(state, control, { persist: () => { saves += 1; } });
  t.after(() => client.stop());
  client.start();

  await waitFor(() => control.frames.length >= 1);
  const query = new URL(control.urls[0], 'http://control.test').searchParams;
  assert.equal(query.get('token'), 'stored-write', '重启后仍带着同一枚写令牌');
  await wait(50);
  assert.equal(saves, 0, '令牌没变就不要再写盘');
  assert.deepEqual(controlSnapshotOf(state, control.base), {
    url: control.base,
    token: 'stored-write',
    readToken: 'stored-read',
  });
});

test('没有实例号就不拨号；没有令牌时三格与推送目标都为空', async (t) => {
  const control = await startControl();
  t.after(() => control.close());
  const client = clientFor({}, control);
  t.after(() => client.stop());
  client.start();
  await wait(120);
  assert.equal(control.urls.length, 0, '没有实例号时不该去总控注册');
  assert.equal(client.snapshot(), null);
  assert.equal(controlSnapshotOf({ instanceId: 'inst-1' }, control.base), null);
  assert.equal(controlPushTargetOf({ instanceId: 'inst-1' }, control.base), null);
});

test('不恢复地址上报：注册帧载荷为空，收到 ask 不回应、不发 update', async (t) => {
  const control = await startControl();
  t.after(() => control.close());
  control.replyRegistered({ token: 'write-1', read_token: 'read-1' });

  const state = { instanceId: 'inst-1' };
  const client = clientFor(state, control);
  t.after(() => client.stop());
  client.start();
  await waitFor(() => state.controlToken === 'write-1');

  assert.deepEqual(control.frames, [{ type: 'register', payload: '' }], '注册帧只有一枚空载荷');
  // 总控转达「请自检」与地址更新回执：本客户端都不回应（那是地址目录上报的行为）。
  for (const socket of control.sockets) {
    socket.send(JSON.stringify({ type: 'ask' }));
    socket.send(JSON.stringify({ type: 'updated' }));
  }
  await wait(150);
  assert.equal(control.frames.length, 1, '除了注册帧不该再有别的帧');
  assert.equal(controlToken.controlAddresses, undefined, '不该有算地址的入口');
});

test('注册被拒后按退避重连，不抛错也不阻塞调用方', async (t) => {
  const control = await startControl();
  t.after(() => control.close());
  let registers = 0;
  control.onFrame((frame, socket) => {
    if (frame.type !== 'register') return;
    registers += 1;
    if (registers === 1) {
      socket.send(JSON.stringify({ type: 'error', message: 'identity_conflict' }));
      return;
    }
    socket.send(JSON.stringify({ type: 'registered', token: 'write-1', read_token: 'read-1' }));
  });

  const state = { instanceId: 'inst-1' };
  const client = clientFor(state, control);
  t.after(() => client.stop());
  client.start();

  // 第一次被拒后按退避（随机注入 0 → 800ms）重连，第二发成功。
  await waitFor(() => registers >= 2, 2500);
  await waitFor(() => state.controlToken === 'write-1');
  assert.equal(state.controlToken, 'write-1');
});
