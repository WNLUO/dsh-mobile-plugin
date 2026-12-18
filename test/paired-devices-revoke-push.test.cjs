// 2026-12-19：吊销还要连带作废这台设备签出的入场券；别的设备签出的票不受影响。
// 2026-12-18：单台吊销要把总控的推送登记一起撤掉，否则被吊销的手机还收这台电脑的通知。
'use strict';

/**
 * `POST /api/mobile/v1/paired-devices/revoke` 的收尾：本地凭据吊销之后，按那台的
 * `deviceId` 撤一次总控推送登记（`POST /push/token/delete`）。
 *
 * 钉三件事：撤销这一发带的是这台电脑的写令牌与那台手机的 deviceId；它排在回包之后、
 * 不拖慢吊销回执；失败只留日志，不回滚已经落地的本地吊销。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-paired-push-'));
process.env.DSH_HOME = home;
process.env.DSH_CONTROL_URL = 'https://control.test/findme';

const core = require('../lib/relay/core.js');
const { handlePairedDevicesRevoke } = require('../lib/mobile/paired-devices.js');
const { createTransferTickets } = require('../lib/mobile/transfer-tickets.js');
const { createSyncHandlers } = require('../lib/mobile/sync.js');

const BASE = 'https://control.test/findme';
const TOKEN = 'synthetic-write-token';
const INSTANCE = 'instance-1';
const drain = async () => { for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
/** 调一次吊销路由，回它写出去的那份 JSON（`sendJson` 自己不带返回值）。 */
async function revoke(req, res, deps) {
  await handlePairedDevicesRevoke(req, res, deps);
  return JSON.parse(res.body || '{}');
}

/** 吊销路由的最小假体：回包、凭据库与断流出口都只记一笔。 */
function fixture({ revoked = 1, fetchCount = () => 0 } = {}) {
  const calls = [];
  const res = {
    writableFinished: false,
    once(event, listener) { if (event === 'finish' || event === 'close') this.listener = listener; return this; },
    writeHead(status) { this.status = status; },
    end(body) {
      this.body = String(body || '');
      // 这一刻推送那发有没有已经发出去：钉「回包之后才撤登记」。
      this.fetchAtEnd = fetchCount();
      // 真响应的 finish 在这一次调用之后才来。
      queueMicrotask(() => { this.writableFinished = true; this.listener?.(); });
    },
  };
  let dropped = null;
  const deps = {
    instanceId: INSTANCE,
    store: {
      revokeDevice(instanceId, deviceId) {
        calls.push({ instanceId, deviceId });
        return revoked;
      },
    },
    dropDeviceStreams(deviceId) { dropped = deviceId; return 1; },
  };
  return { res, deps, calls, dropped: () => dropped };
}

function saveControlState(state = { controlToken: TOKEN }) {
  core.saveState({ ...core.defaultState(), instanceId: INSTANCE, ...state });
}

test('单台吊销成功后按那台的 deviceId 撤总控推送登记（写令牌）', async (t) => {
  saveControlState();
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    posts.push({ url, ...init, payload: JSON.parse(init.body) });
    return { ok: true };
  });
  t.mock.method(console, 'warn', () => {});
  const { res, deps, dropped } = fixture({ fetchCount: () => posts.length });

  const body = await revoke({ body: { deviceId: 'phone-1' } }, res, deps);
  assert.equal(body.ok, true);
  assert.equal(dropped(), 'phone-1', '在途流照旧收掉');
  assert.equal(res.fetchAtEnd, 0, '回包写完之前不撤推送登记');

  await drain();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, `${BASE}/push/token/delete`);
  assert.equal(posts[0].method, 'POST');
  assert.equal(posts[0].headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(posts[0].headers['x-dsh-instance'], INSTANCE);
  assert.deepEqual(posts[0].payload, { deviceId: 'phone-1' });
});

test('撤销失败只留日志，吊销回执照样成功', async (t) => {
  saveControlState();
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('socket hang up'); });
  const warns = [];
  t.mock.method(console, 'warn', (...args) => { warns.push(args); });
  const { res, deps } = fixture();

  const body = await revoke({ body: { deviceId: 'phone-1' } }, res, deps);
  await drain();
  assert.equal(body.ok, true);
  assert.equal(body.revoked, 1);
  const drop = warns.find((call) => call[0] && String(call[0]).includes('push revoke failed'));
  assert.ok(drop, '撤不掉要留一行日志');
  assert.match(drop[1].reason, /^socket hang up$/);
});

test('没有总控令牌就一发都不发，吊销照常', async (t) => {
  saveControlState({ controlToken: '' });
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (url) => { posts.push(url); return { ok: true }; });
  const { res, deps } = fixture();

  const body = await revoke({ body: { deviceId: 'phone-1' } }, res, deps);
  await drain();
  assert.equal(body.ok, true);
  assert.equal(posts.length, 0);
});

test('凭据库报错时不撤推送登记（吊销没落地，登记不该先没）', async (t) => {
  saveControlState();
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (url) => { posts.push(url); return { ok: true }; });
  t.mock.method(console, 'warn', () => {});
  const { res, deps } = fixture();
  deps.store.revokeDevice = () => { throw new Error('store unavailable'); };

  const body = await revoke({ body: { deviceId: 'phone-1' } }, res, deps);
  await drain();
  assert.equal(body.ok, false);
  assert.equal(posts.length, 0);
});

test('吊销设备连带作废它签出的票，别的设备签出的票不受影响', async (t) => {
  saveControlState({ controlToken: '' });
  t.mock.method(console, 'warn', () => {});
  const ticketStore = createTransferTickets();
  const syncHandlers = createSyncHandlers({ state: { instanceId: INSTANCE }, ticketStore });
  /** 以某台已配对设备的身份领券（守卫平时把凭据记录挂在 req.__dshRecord 上）。 */
  const mintAs = async (deviceId, body) => {
    const res = { writeHead(status) { this.status = status; }, end(raw) { this.body = JSON.parse(String(raw)); } };
    await syncHandlers.handleMintTickets(null, { method: 'POST', body, __dshRecord: { deviceId } }, res);
    return res.body.tickets;
  };

  const mine = await mintAs('phone-1', { count: 2 });
  const other = await mintAs('phone-2', { count: 1 });
  assert.equal(ticketStore.size(), 3);

  const { res, deps } = fixture();
  deps.ticketStore = ticketStore;
  const body = await revoke({ body: { deviceId: 'phone-1' } }, res, deps);
  assert.equal(body.ok, true);

  for (const { ticketId } of mine) {
    assert.equal(ticketStore.resolve(INSTANCE, ticketId), null, '被吊销设备签出的票必须作废');
  }
  assert.equal(ticketStore.resolve(INSTANCE, other[0].ticketId), other[0].ticket, '别的设备签出的票照样能用');
  assert.equal(ticketStore.size(), 1);
});
