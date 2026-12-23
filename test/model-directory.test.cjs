/** 没有既有会话时直接读取宿主默认模型目录，不触发会话投影或创建。 */
// 2026-12-23：补静态可路由名单与 ACP 实时分组不同名时的对齐断言。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { handleModels } = require('../lib/mobile/session-models.js');
function response() {
  return { status: 0, body: null, writeHead(status) { this.status = status; }, end(value) { this.body = JSON.parse(String(value)); } };
}
test('空会话号直接读取全局目录，新用户无需先发送消息', async () => {
  const calls = [];
  const value = { current: { provider: 'p', model: 'A' }, defaultModel: { provider: 'p', model: 'A' },
    groups: [{ id: 'p', name: 'Provider', models: [{ id: 'A', name: 'Model A' }] }], routable: true, routableProviders: ['p'] };
  const ctx = { apiProxy: { sessions: { models: async ({ payload }) => {
    calls.push(payload); return { result: { ok: true, value } };
  } } } };
  const out = response();
  await handleModels(ctx, { url: '/api/mobile/v1/session/models?sessionId=&fresh=1', headers: {} }, out);
  assert.equal(out.status, 200);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { sessionId: '' });
  assert.deepEqual(out.body.defaultModel, { provider: 'p', model: 'A' });
  assert.equal(out.body.groups[0].models[0].id, 'A');
});

test('宿主可路由名单与实时分组不同名时按分组补齐，避免 App 过滤出空列表', async () => {
  const value = {
    current: { provider: 'codex', model: 'deepseek-chat', reasoningEffort: 'low' },
    defaultModel: { provider: 'codex', model: 'deepseek-chat', reasoningEffort: 'low' },
    routable: true,
    routableProviders: ['deepseek'],
    groups: [{
      id: 'codex',
      name: 'Codex 模型',
      models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
    }],
  };
  const ctx = { apiProxy: { sessions: { models: async () => ({ result: { ok: true, value } }) } } };
  const out = response();
  await handleModels(ctx, { url: '/api/mobile/v1/session/models?sessionId=s-1&fresh=1', headers: {} }, out);
  assert.equal(out.status, 200);
  assert.deepEqual(out.body.routableProviders, ['codex']);
  assert.equal(out.body.groups[0].id, 'codex');
  assert.equal(out.body.current.model, 'deepseek-chat');
});

test('宿主没报可路由名单时不替它猜，名单与分组有交集时原样保留', async () => {
  const groups = [{ id: 'codex', name: 'Codex 模型', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] }];
  const noProviders = response();
  await handleModels({ apiProxy: { sessions: { models: async () => ({ result: { ok: true, value: { routable: true, groups } } }) } } },
    { url: '/api/mobile/v1/session/models?sessionId=s-2&fresh=1', headers: {} }, noProviders);
  assert.equal('routableProviders' in noProviders.body, false);

  const overlapping = response();
  await handleModels({ apiProxy: { sessions: { models: async () => ({ result: { ok: true, value: { routable: true, groups, routableProviders: ['deepseek', 'codex'] } } }) } } },
    { url: '/api/mobile/v1/session/models?sessionId=s-3&fresh=1', headers: {} }, overlapping);
  assert.deepEqual(overlapping.body.routableProviders, ['deepseek', 'codex']);
});
