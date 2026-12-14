'use strict';

/**
 * `POST /api/mobile/v1/session/read` 的行为守卫。
 *
 * 手机点开只推进本机水位，并给桌面留已读回执；桌面读推进与设备无关的水位，所有手机一起清。
 */

const { Readable } = require('node:stream');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { handleSessionRead } = require('../lib/mobile/sessions.js');
const { recordTurnFromHistory, reminderOf } = require('../lib/mobile/completion.js');
const {
  lastTurnOf, recordSessionRead, PROCESS_STARTED_AT,
} = require('../lib/mobile/session-last-turn.js');

// handleSessionRead / recordSessionRead 会往 $DSH_HOME 写已读回执：指到临时目录。
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-session-read-'));
process.env.DSH_HOME = home;
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

const readReceipt = require('../lib/read-receipt.cjs');
const { deviceReadAtOf } = require('../lib/mobile/session-cache.js');

const AT = PROCESS_STARTED_AT + 1;

function completedTurn(ctx, sessionId, turn, at) {
  recordTurnFromHistory(ctx, sessionId, [
    { type: 'turn/start', seq: 1, time: at - 2, data: { turn } },
    { type: 'assistant/message', seq: 2, time: at - 1, data: { turn } },
    { type: 'turn/end', seq: 3, time: at, data: { turn, reason: { kind: 'completed' } } },
  ], false);
}

function makeReq(body, deviceHeader) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  req.headers = {};
  if (deviceHeader) req.headers['x-dsh-device'] = deviceHeader;
  return req;
}

function makeRes() {
  const res = { status: null, body: null };
  res.writeHead = (status) => { res.status = status; };
  res.end = (payload) => { res.body = JSON.parse(payload); };
  return res;
}

function reminderFor(ctx, deviceKey, sessionId) {
  return reminderOf(ctx, deviceKey, sessionId, lastTurnOf(ctx, sessionId), false);
}

test('session/read clears the reminder only for the acknowledging device', async () => {
  const ctx = {};
  completedTurn(ctx, 'session-1', 1, AT);
  const before = reminderFor(ctx, 'phone-a', 'session-1');
  assert.equal(before.completed, true);
  assert.equal(reminderFor(ctx, 'phone-b', 'session-1').completed, true);

  const res = makeRes();
  await handleSessionRead(ctx, makeReq({ sessionId: 'session-1' }, 'phone-a'), res, 'legacy');

  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true, accepted: true });
  assert.equal(reminderFor(ctx, 'phone-a', 'session-1').completed, false);
  assert.ok(deviceReadAtOf(ctx, 'phone-a', 'session-1') >= AT);
  assert.equal(reminderFor(ctx, 'phone-b', 'session-1').completed, true);
});

test('session/read falls back to the legacy scope without x-dsh-device', async () => {
  const ctx = {};
  completedTurn(ctx, 'session-1', 1, AT);
  const res = makeRes();
  await handleSessionRead(ctx, makeReq({ sessionId: 'session-1' }), res, 'legacy');
  assert.equal(res.status, 200);
  assert.equal(reminderFor(ctx, 'legacy', 'session-1').completed, false);
  assert.equal(reminderFor(ctx, 'phone-a', 'session-1').completed, true);
});

test('session/read rejects a missing sessionId', async () => {
  const ctx = {};
  const res = makeRes();
  await handleSessionRead(ctx, makeReq({}, 'phone-a'), res, 'legacy');
  assert.equal(res.status, 400);
  assert.equal(res.body.ok, false);
});

test('session/read records a read receipt for the desktop half to pick up', async () => {
  const ctx = {};
  const res = makeRes();
  await handleSessionRead(ctx, makeReq({ sessionId: 'session-receipt' }, 'phone-a'), res, 'legacy');
  assert.equal(res.status, 200);
  const receipt = readReceipt.snapshot();
  assert.ok(receipt, '读过之后必须留下台账');
  assert.equal(typeof receipt.readAt['session-receipt'], 'number');
  assert.ok(receipt.readAt['session-receipt'] > 0);
});

test('桌面读过：所有设备一起清，重复上报不算前进', () => {
  const ctx = {};
  completedTurn(ctx, 's1', 1, AT);
  assert.equal(reminderFor(ctx, 'phone-a', 's1').completed, true);
  assert.equal(reminderFor(ctx, 'legacy', 's1').completed, true);
  assert.equal(recordSessionRead(ctx, 's1', AT + 1_000), true);
  assert.equal(reminderFor(ctx, 'phone-a', 's1').completed, false);
  assert.equal(reminderFor(ctx, 'legacy', 's1').completed, false);
  assert.equal(recordSessionRead(ctx, 's1', AT + 1_000), false, '已经读过的再报不该算前进');
});
