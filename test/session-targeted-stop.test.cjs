// 派单停止只走可比对原轮及投递的宿主接口。旧接口只接受当前聊天的显式停止。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { handleStop } = require('../lib/mobile/session-send.js');
const { createApiProxy } = require('../lib/mobile/host-bridge.js');
const { createGuarded } = require('../lib/mobile/guarded.js');
const { resolvePermission, hasPermission } = require('../lib/mobile/permissions.js');

const target = { sessionId: 's', turn: 2, clientMessageId: 'task-A' };
const accepted = { result: { ok: true, value: { accepted: true } } };

async function post(apiProxy, body, authorization = { ok: true, record: { permissions: ['input'] } }) {
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  req.headers = {};
  req.method = 'POST';
  req.url = '/api/mobile/v1/session/stop';
  const res = {
    writeHead(status) { this.status = status; },
    end(data) { this.body = JSON.parse(data); },
  };
  const guarded = createGuarded({ apiProxy }, () => authorization, null, { permission: { resolve: resolvePermission, has: hasPermission } });
  await guarded(handleStop)(req, res);
  return res;
}

test('旧宿主、旧桌面代理、原生会话网关都不会接到未限定的取消', async () => {
  const calls = [];
  const cancel = (args) => { calls.push(args); return accepted; };
  const old = { sessions: { cancel } };
  const oldDesktop = { sessions: new Proxy({ cancel }, { get: () => cancel }) };
  const native = createApiProxy({ get: () => ({ invoke: cancel }) });
  for (const host of [old, oldDesktop, native]) {
    const res = await post(host, { target });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'target-stop-unavailable');
  }
  assert.equal(calls.length, 0);
  assert.equal((await post(old, { sessionId: 's' })).status, 200);
  assert.deepEqual(calls.map((call) => call.payload), [{ sessionId: 's' }]);
});

test('两类停止都先经过已配对设备的输入权限', async () => {
  let calls = 0;
  const cancel = () => { calls++; return accepted; };
  const host = { sessions: { cancel, cancelTurn: cancel } };
  for (const body of [{ sessionId: 's' }, { target }]) {
    assert.equal((await post(host, body, { ok: false })).status, 401);
    const denied = await post(host, body, { ok: true, record: { permissions: ['view'] } });
    assert.equal(denied.status, 403);
    assert.equal(denied.body.error.required, 'input');
  }
  assert.equal(calls, 0);
});

test('定向请求只投一次，既要完整身份也要宿主明确接纳', async () => {
  const calls = [];
  let response = accepted;
  const host = { sessions: { cancelTurn: (call) => { calls.push(call); return response; }, cancel: () => assert.fail('不能降级') } };
  for (const body of [{ target: null }, { sessionId: 's', target }, { target: { ...target, turn: 0 } }, { target: { ...target, clientMessageId: '' } }]) {
    assert.equal((await post(host, body)).status, 400);
  }
  assert.equal(calls.length, 0);
  assert.equal((await post(host, { target })).body.accepted, true);
  assert.deepEqual(calls.map((call) => [call.method, call.payload]), [['session.cancelTurn', { sessionId: 's', turn: 2, requestId: 'mobile:task-A' }]]);
  response = { result: { ok: true, value: {} } };
  assert.equal((await post(host, { target })).status, 409);
  assert.equal(calls.length, 2);
});
