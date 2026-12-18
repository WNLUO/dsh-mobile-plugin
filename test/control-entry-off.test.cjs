// 2026-12-19：总控入口下线后的守卫——没配地址就一次都不拨，手机三格与推送目标都给 null。
'use strict';

/**
 * 总控入口（`relay.json` 的 `controlUrl`）留空 = 关闭。
 *
 * 内置地址随地址目录一起下线，所以「用户说不需要，插件却还在请求」这条反馈（issue #135）
 * 的判据就落在这里：关掉之后既不拨号，也不下发令牌、不发推送；把地址填回来又能照常连上。
 */

const assert = require('node:assert/strict');
const test = require('node:test');
const { WebSocketServer } = require('ws');

const {
  createControlTokenClient,
  controlSnapshotOf,
  controlPushTargetOf,
} = require('../lib/relay/control-token.js');

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function waitFor(check, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await wait(10);
  }
}

/** 假总控：记下每条连接拨的 URL，注册帧回执里带用例给的令牌。 */
async function startControl(tokens = {}) {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  const urls = [];
  const sockets = new Set();
  server.on('connection', (socket, req) => {
    sockets.add(socket);
    urls.push(req.url);
    socket.on('close', () => sockets.delete(socket));
    socket.on('message', (raw) => {
      const frame = JSON.parse(raw.toString());
      if (frame.type === 'register') socket.send(JSON.stringify({ type: 'registered', ...tokens }));
    });
  });
  const { port } = server.address();
  return {
    base: `http://127.0.0.1:${port}`,
    urls,
    sockets,
    close() {
      for (const socket of sockets) socket.terminate();
      server.close();
    },
  };
}

/** 用例内一律清掉环境变量覆盖，免得本机调试用的值把「没配」这件事盖住。 */
function withoutEnvOverride(t) {
  const saved = process.env.DSH_CONTROL_URL;
  delete process.env.DSH_CONTROL_URL;
  t.after(() => { if (saved !== undefined) process.env.DSH_CONTROL_URL = saved; });
}

test('没配总控入口时不拨号，也不下发令牌与推送目标', async (t) => {
  withoutEnvOverride(t);
  const control = await startControl();
  t.after(() => control.close());
  const state = { instanceId: 'inst-1', controlToken: 'stale', controlUrl: '' };
  const client = createControlTokenClient({ getState: () => state, log: () => {}, random: () => 0 });
  t.after(() => client.stop());

  assert.equal(client.start(), null, '关闭状态下 start 不返回快照');
  assert.equal(client.targetUrl, '');
  await wait(60);
  assert.equal(control.urls.length, 0, '一次都不该拨');
  assert.equal(controlSnapshotOf(state), null, '没有入口就不下发地址');
  assert.equal(controlPushTargetOf(state), null, '没有入口就不发推送');
});

test('清空总控入口就断开且不再重连', async (t) => {
  withoutEnvOverride(t);
  const control = await startControl({ token: 'write-1' });
  t.after(() => control.close());
  const state = { instanceId: 'inst-1', controlUrl: `${control.base}/` };
  const client = createControlTokenClient({ getState: () => state, persist: () => {}, log: () => {}, random: () => 0 });
  t.after(() => client.stop());

  client.start();
  await waitFor(() => state.controlToken === 'write-1');
  const dialed = control.urls.length;
  assert.equal(dialed, 1);
  assert.deepEqual(controlSnapshotOf(state), { url: control.base, token: 'write-1' });

  state.controlUrl = '';
  client.sync();
  await waitFor(() => control.sockets.size === 0);
  await wait(80);
  assert.equal(control.urls.length, dialed, '清空后不再重连');
  assert.equal(controlSnapshotOf(state), null);
});
