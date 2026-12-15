/** 发送携带 modelSelection 成功后立即作废该会话的模型目录缓存；普通发送不额外失效。 */
'use strict';

const { EventEmitter } = require('node:events');
const test = require('node:test');
const assert = require('node:assert/strict');
const { handleSend } = require('../lib/mobile/session-send.js');
const { handleModels } = require('../lib/mobile/session-models.js');
const { sessionModelsStateOf } = require('../lib/mobile/session-cache.js');

const OLD_VALUE = { current: { provider: 'p', model: 'A' }, routable: true, groups: [] };
const NEW_VALUE = { current: { provider: 'p', model: 'B' }, routable: true, groups: [] };

function request(body) {
  const req = new EventEmitter();
  req.url = '/api/mobile/v1/session/send';
  req.headers = { 'x-dsh-device': 'phone-1' };
  process.nextTick(() => {
    req.emit('data', JSON.stringify(body));
    req.emit('end');
  });
  return req;
}

function response() {
  return {
    status: 0,
    body: null,
    writeHead(status) { this.status = status; },
    end(value) { this.body = JSON.parse(String(value)); },
  };
}

function modelsRequest() {
  return {
    url: '/api/mobile/v1/session/models?sessionId=s-1',
    headers: { 'x-dsh-device': 'phone-1' },
  };
}

/** 宿主网关能选模型、会话能 prompt、目录能取到新 current；先给这条会话塞一份旧缓存。 */
function ctxWithModelSwitch() {
  const modelCalls = [];
  const ctx = {
    get: (key) => (key === 'typertGateway'
      ? { invoke: async () => ({ selected: { provider: 'p', model: 'B' } }) }
      : undefined),
    apiProxy: {
      sessions: {
        prompt: async () => ({ result: { ok: true, value: { accepted: true } } }),
        models: async ({ payload }) => {
          modelCalls.push(payload);
          return { result: { ok: true, value: NEW_VALUE } };
        },
      },
    },
  };
  const entry = sessionModelsStateOf(ctx, 'phone-1', 's-1');
  entry.value = OLD_VALUE;
  entry.fetchedAt = Date.now();
  return { ctx, modelCalls };
}

test('带 modelSelection 发送成功后，该会话的模型目录立即读到新 current', async () => {
  const { ctx, modelCalls } = ctxWithModelSwitch();
  const res = response();
  await handleSend(ctx, request({
    sessionId: 's-1', clientMessageId: 'cm-cache',
    content: [{ type: 'text', text: 'hi' }],
    modelSelection: { provider: 'p', model: 'B' },
  }), res);
  assert.equal(res.status, 200);

  const out = response();
  await handleModels(ctx, modelsRequest(), out);
  assert.equal(out.status, 200);
  assert.equal(modelCalls.length, 1, '旧缓存必须已经失效，立刻回源宿主');
  assert.equal(out.body.current.model, 'B');
});

test('普通发送（不带 modelSelection）不作废模型目录缓存', async () => {
  const { ctx, modelCalls } = ctxWithModelSwitch();
  const res = response();
  await handleSend(ctx, request({
    sessionId: 's-1', clientMessageId: 'cm-plain',
    content: [{ type: 'text', text: 'hi' }],
  }), res);
  assert.equal(res.status, 200);

  const out = response();
  await handleModels(ctx, modelsRequest(), out);
  assert.equal(out.status, 200);
  assert.equal(modelCalls.length, 0, '没切模型不该清缓存');
  assert.equal(out.body.current.model, 'A');
});
