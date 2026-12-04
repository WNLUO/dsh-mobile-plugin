'use strict';

/**
 * 官方操作卡应答路由的入参与错误出口。
 *
 * 钉住三件事：第一参是 sessionId 翻成 host descriptor 的 agentId lookup，其余 verb /
 * payload 原样透传（不在这里认动词）；网关缺能力回成 action-card-unavailable 而不是把宿主
 * 的错误当成功；结果只认宿主四种 status，避免把任意对象记账成已处理。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { Readable } = require('node:stream');
const { handleActionCardAct, normalizeResult } = require('../lib/mobile/action-cards.js');

const PEER = Object.freeze({ signal: { aborted: false }, principal: { kind: 'owner' } });

function ctxOf(gateway) {
  return { get: (name) => (name === 'typertGateway' ? gateway : name === 'connection' ? { browserPeer: PEER } : undefined) };
}
function reqOf(body) {
  return Readable.from([Buffer.from(JSON.stringify(body))]);
}
function resOf() {
  const state = { code: 0, body: undefined };
  return {
    state,
    writeHead(code) { state.code = code; return this; },
    end(body) {
      const raw = Buffer.isBuffer(body) ? body.toString('utf8') : body;
      state.body = typeof raw === 'string' ? JSON.parse(raw) : raw;
      return this;
    },
  };
}

function gatewayReturning(value) {
  return { seen: [], async invoke(request) { this.seen.push(request); return value; } };
}
function gatewayThrowing(error) {
  return { seen: [], async invoke(request) { this.seen.push(request); throw error; } };
}

test('应答调宿主 actionCards.act：sessionId 翻成 agentId，verb 与 payload 透传', async () => {
  const gateway = gatewayReturning({ status: 'accepted' });
  const res = resOf();
  await handleActionCardAct(ctxOf(gateway), reqOf({
    sessionId: 's-1', callId: 'call-1', verb: 'enable', payload: { slot: 'page' },
  }), res);
  assert.equal(res.state.code, 200);
  assert.deepEqual(res.state.body, { ok: true, accepted: true, result: { status: 'accepted' } });
  assert.deepEqual(gateway.seen[0].args, { agentId: 's-1', callId: 'call-1', verb: 'enable', payload: { slot: 'page' } });
  assert.equal(gateway.seen[0].namespace, 'actionCards');
  assert.equal(gateway.seen[0].method, 'act');
  assert.equal(gateway.seen[0].peer, PEER);
});

test('没有 payload 就不带 payload 字段；verb 不在这里做白名单', async () => {
  const gateway = gatewayReturning({ status: 'settled', decision: { callId: 'call-1', phase: 'enabled' } });
  const res = resOf();
  await handleActionCardAct(ctxOf(gateway), reqOf({ sessionId: 's', callId: 'c', verb: 'a-future-verb' }), res);
  assert.equal(res.state.code, 200);
  assert.equal(res.state.body.result.status, 'settled');
  assert.equal(res.state.body.result.decision.phase, 'enabled');
  assert.ok(!Object.hasOwn(gateway.seen[0].args, 'payload'));
});

test('缺字段回 400，不触达宿主', async () => {
  const gateway = gatewayReturning({ status: 'accepted' });
  for (const body of [{ callId: 'c', verb: 'enable' }, { sessionId: 's', verb: 'enable' }, { sessionId: 's', callId: 'c' }]) {
    const res = resOf();
    await handleActionCardAct(ctxOf(gateway), reqOf(body), res);
    assert.equal(res.state.code, 400);
    assert.equal(res.state.body.error.code, 'bad-request');
  }
  assert.equal(gateway.seen.length, 0);
});

test('网关缺能力收敛成 action-card-unavailable，不冒充成功', async () => {
  const gateway = gatewayThrowing(Object.assign(new Error('no typertGateway'), { code: 'host-unavailable' }));
  const res = resOf();
  await handleActionCardAct(ctxOf(gateway), reqOf({ sessionId: 's', callId: 'c', verb: 'enable' }), res);
  assert.equal(res.state.code, 400);
  assert.equal(res.state.body.error.code, 'action-card-unavailable');
});

test('宿主返回非四种 status 不当成结果', () => {
  assert.equal(normalizeResult({ status: 'whatever' }), undefined);
  assert.equal(normalizeResult(null), undefined);
  assert.deepEqual(normalizeResult({ status: 'refused', reason: 'access-denied' }), { status: 'refused', reason: 'access-denied' });
});
