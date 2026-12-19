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
const http = require('node:http');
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

/** 条件成立就返回，超时按真实节拍计（冲突窗口的用例把 `Date.now` 拨到了未来，不能拿它算超时）。 */
async function waitTicks(check, label, ticks = 400) {
  for (let tick = 0; tick < ticks; tick += 1) {
    const value = check();
    if (value) return value;
    await wait(10);
  }
  throw new Error(`waitFor timeout: ${label}`);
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
    onIdentityConflict: options.onIdentityConflict,
  });
}

/**
 * 假总控的第二种：`throttle(true)` 时在升级前直接回 429（总控的未授权注册额度空了就是这样），
 * 否则正常升级、把每条注册都拒成 `identity_conflict`。
 */
async function startThrottlingControl() {
  const server = http.createServer();
  const wss = new WebSocketServer({ noServer: true });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const frames = [];
  const sockets = new Set();
  let throttled = false;
  let upgrades = 0;
  server.on('upgrade', (req, socket, head) => {
    upgrades += 1;
    if (throttled) {
      socket.write('HTTP/1.1 429 Too Many Requests\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
  wss.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('message', (raw) => {
      const frame = JSON.parse(raw.toString());
      frames.push(frame);
      if (frame.type === 'register') socket.send(JSON.stringify({ type: 'error', message: 'identity_conflict' }));
    });
  });
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    frames,
    sockets,
    upgrades: () => upgrades,
    throttle(on) { throttled = on; },
    close() {
      for (const socket of sockets) socket.terminate();
      wss.close();
      server.close();
    },
  };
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

test('当 controlReportEnabled 为 false 时关闭总控连接，不拨号', async (t) => {
  const control = await startControl();
  t.after(() => control.close());
  const state = { instanceId: 'inst-1', controlReportEnabled: false };
  const client = clientFor(state, control);
  t.after(() => client.stop());
  client.start();
  await wait(120);
  assert.equal(control.urls.length, 0, 'controlReportEnabled 为 false 时不该拨号');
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

/**
 * 冲突窗口按 15 分钟算：总控的未授权注册额度 300 秒补 1，额度空时握手在升级前就 429，
 * 三次 identity_conflict 可能隔好几分钟才凑齐。1 分钟窗口会把它们冲散，永远换不了号。
 */
test('身份冲突按 15 分钟窗口累计：隔着几分钟的三次冲突也换身份', async (t) => {
  const control = await startControl();
  t.after(() => control.close());
  control.onFrame((frame, socket) => {
    if (frame.type === 'register') socket.send(JSON.stringify({ type: 'error', message: 'identity_conflict' }));
  });
  const clock = { now: Date.now() };
  t.mock.method(Date, 'now', () => clock.now);

  let rotations = 0;
  const state = { instanceId: 'inst-1' };
  const client = clientFor(state, control, { onIdentityConflict: () => { rotations += 1; } });
  t.after(() => client.stop());
  client.start();

  const registers = () => control.frames.filter((frame) => frame.type === 'register').length;
  // 每一发冲突都等连接断干净再主动重拨：用例只钉窗口，不想把退避也等进去。
  await waitTicks(() => registers() >= 1 && control.sockets.size === 0, '第 1 次冲突');
  clock.now += 6 * 60_000;
  client.sync();
  await waitTicks(() => registers() >= 2 && control.sockets.size === 0, '第 2 次冲突');
  clock.now += 6 * 60_000;
  client.sync();
  await waitTicks(() => registers() >= 3 && control.sockets.size === 0, '第 3 次冲突');
  assert.equal(rotations, 1, '6 分钟一次、12 分钟内三次冲突要换号');
});

/**
 * 中间撞上 429 不算断掉这一串：握手根本没到注册那一步，冲突账应该照旧累计。
 */
test('握手被 429 挡掉的几段不打断冲突窗口', async (t) => {
  const control = await startThrottlingControl();
  t.after(() => control.close());
  const clock = { now: Date.now() };
  t.mock.method(Date, 'now', () => clock.now);

  let rotations = 0;
  const state = { instanceId: 'inst-1' };
  const client = clientFor(state, control, { onIdentityConflict: () => { rotations += 1; } });
  t.after(() => client.stop());
  control.throttle(true);
  client.start();

  const registers = () => control.frames.filter((frame) => frame.type === 'register').length;
  await waitTicks(() => control.upgrades() >= 1, '429 首次握手');
  await wait(50);
  control.throttle(false);
  clock.now += 4 * 60_000;
  client.sync();
  await waitTicks(() => registers() >= 1 && control.sockets.size === 0, '第 1 次冲突');
  // 额度空了：这一发在升级前就被挡回来，冲突帧要等额度补上才来。
  control.throttle(true);
  clock.now += 4 * 60_000;
  client.sync();
  await waitTicks(() => control.upgrades() >= 3, '第二次 429 握手');
  await wait(50);
  control.throttle(false);
  clock.now += 4 * 60_000;
  client.sync();
  await waitTicks(() => registers() >= 2 && control.sockets.size === 0, '第 2 次冲突');
  clock.now += 4 * 60_000;
  client.sync();
  await waitTicks(() => registers() >= 3 && control.sockets.size === 0, '第 3 次冲突');
  assert.equal(rotations, 1, '4 分钟一次、12 分钟内三次冲突要换号（1 分钟窗口会漏）');
});

/**
 * 对端认下身份（registered）就把这一串冲突账清掉：之后再来一两次不接着数。
 */
test('注册成功清零冲突账，不把隔着一发成功的两次冲突算成三次', async (t) => {
  const control = await startControl();
  t.after(() => control.close());
  let mode = 'conflict';
  control.onFrame((frame, socket) => {
    if (frame.type !== 'register') return;
    if (mode === 'registered') socket.send(JSON.stringify({ type: 'registered', token: 'write-1' }));
    else socket.send(JSON.stringify({ type: 'error', message: 'identity_conflict' }));
  });

  let rotations = 0;
  const state = { instanceId: 'inst-1' };
  const client = clientFor(state, control, { onIdentityConflict: () => { rotations += 1; } });
  t.after(() => client.stop());
  client.start();

  const registers = () => control.frames.filter((frame) => frame.type === 'register').length;
  await waitFor(() => registers() >= 1 && control.sockets.size === 0);
  client.sync();
  await waitFor(() => registers() >= 2 && control.sockets.size === 0);
  mode = 'registered';
  client.sync();
  await waitFor(() => state.controlToken === 'write-1');
  mode = 'conflict';
  for (const socket of control.sockets) socket.close();
  await waitFor(() => control.sockets.size === 0);
  client.sync();
  await waitFor(() => registers() >= 4 && control.sockets.size === 0);
  client.sync();
  await waitFor(() => registers() >= 5 && control.sockets.size === 0);
  assert.equal(rotations, 0, '注册成功已经把账清零，之后两次冲突不够阈值');
});

/**
 * 窗口有上界：这一串拖过 15 分钟就重新起算，隔得太久的第三次不该再把号换掉。
 */
test('冲突串拖过 15 分钟重新起算', async (t) => {
  const control = await startControl();
  t.after(() => control.close());
  control.onFrame((frame, socket) => {
    if (frame.type === 'register') socket.send(JSON.stringify({ type: 'error', message: 'identity_conflict' }));
  });
  const clock = { now: Date.now() };
  t.mock.method(Date, 'now', () => clock.now);

  let rotations = 0;
  const state = { instanceId: 'inst-1' };
  const client = clientFor(state, control, { onIdentityConflict: () => { rotations += 1; } });
  t.after(() => client.stop());
  client.start();

  const registers = () => control.frames.filter((frame) => frame.type === 'register').length;
  await waitTicks(() => registers() >= 1 && control.sockets.size === 0, '第 1 次冲突');
  for (const round of [2, 3]) {
    clock.now += 8 * 60_000;
    client.sync();
    await waitTicks(() => registers() >= round && control.sockets.size === 0, `第 ${round} 次冲突`);
  }
  assert.equal(rotations, 0, '8 分钟一次、第三次已经隔了 16 分钟，窗口早已重新起算');
});
