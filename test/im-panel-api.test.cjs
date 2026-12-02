'use strict';

/**
 * 守卫：IM 面板专用接口把真实会话、消息、工作区暴露给上层前端时，不能退化成空壳或假数据。
 * 这里用最小假宿主直接跑 handlePanelApi，钉住路由形状、消息角色映射和写请求的入参校验。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const PANEL_API = path.join(__dirname, '..', 'vendor', 'im-connect', 'lib', 'panel-api.js');

function fakeManager() {
  const calls = { follow: [], prompt: [], rotate: [] };
  const services = {
    workspaceRegistry: { list: () => [{ workspaceId: 'w1', path: '/work/one', title: 'One' }] },
    sessionController: {
      follow: async (filter, signal) => {
        calls.follow.push({ filter, signal });
        return [{
          records: [
            { type: 'event', event: { type: 'user/message', data: { content: [{ type: 'text', text: '你好' }] } } },
            { type: 'event', event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '收到' }] } } } },
            { type: 'event', event: { type: 'turn/start', data: {} } },
          ],
        }];
      },
      prompt: async (input, signal) => { calls.prompt.push({ input, signal }); },
    },
  };
  const manager = {
    ctx: { get: (name) => services[name] },
    calls,
    sessions: { findSession: (id) => id === 's1' ? { sessionId: 's1', title: '问候' } : undefined },
    channelSessions: () => [{
      platform: 'weixin', accountId: 'a1', label: 'WeChat',
      sessions: [{ sessionId: 's1', title: '问候', cwd: '/work/one', updatedAt: '2026-12-02T00:00:00.000Z' }],
    }],
    currentWorkspace: () => '/default/im',
    workspaceSaveError: () => undefined,
    engine: {
      router: {
        bindingForSession: () => ({ channelId: 'a1', kind: 'dm', chatId: 'c1' }),
        rotate: async (...args) => { calls.rotate.push(args); return { sessionId: 's2' }; },
      },
    },
  };
  return manager;
}

async function invoke(manager, method, route, body) {
  const { handlePanelApi } = await import(PANEL_API);
  let result;
  const handled = await handlePanelApi(manager, method, route.split('/').filter(Boolean), async () => body ?? {}, (status, payload) => {
    result = { status, payload };
  });
  return { handled, result };
}

test('工作区列表带上默认独立目录和已登记工作区', async () => {
  const manager = fakeManager();
  const { handled, result } = await invoke(manager, 'GET', 'workspaces');
  assert.equal(handled, true);
  assert.equal(result.status, 200);
  const paths = result.payload.workspaces.map((item) => item.path);
  assert.deepEqual(paths, ['/default/im', '/work/one']);
});

test('会话列表是真实会话的扁平结构，不是种子数据', async () => {
  const manager = fakeManager();
  const { handled, result } = await invoke(manager, 'GET', 'sessions');
  assert.equal(handled, true);
  assert.equal(result.payload.sessions.length, 1);
  assert.equal(result.payload.sessions[0].id, 's1');
  assert.equal(result.payload.sessions[0].channel, 'weixin');
  assert.equal(result.payload.sessions[0].cwd, '/work/one');
});

test('消息只取用户与助手的文字事件，按角色映射', async () => {
  const manager = fakeManager();
  const { result } = await invoke(manager, 'GET', 'sessions/s1/messages');
  assert.equal(result.status, 200);
  assert.deepEqual(result.payload.messages.map((item) => `${item.role}:${item.text}`), ['user:你好', 'assistant:收到']);
  assert.ok(manager.calls.follow[0].signal, '读取历史必须传 signal 给宿主');
});

test('未知会话和空消息都在进入宿主前被挡下', async () => {
  const manager = fakeManager();
  const missing = await invoke(manager, 'GET', 'sessions/nope/messages');
  assert.equal(missing.result.status, 404);
  const empty = await invoke(manager, 'POST', 'sessions/s1/send', { text: '   ' });
  assert.equal(empty.result.status, 400);
  assert.equal(manager.calls.prompt.length, 0);
});

test('发消息把文字按宿主会话输入接口提交', async () => {
  const manager = fakeManager();
  const { result } = await invoke(manager, 'POST', 'sessions/s1/send', { text: '继续' });
  assert.equal(result.status, 200);
  assert.ok(result.payload.requestId);
  assert.deepEqual(manager.calls.prompt[0].input.content, [{ type: 'text', text: '继续' }]);
  assert.ok(manager.calls.prompt[0].signal, '提交输入必须传 signal 给宿主');
});

test('按会话切工作区走轮换，保留旧会话并回传新列表', async () => {
  const manager = fakeManager();
  const { result } = await invoke(manager, 'POST', 'sessions/s1/workspace', { cwd: '/work/one' });
  assert.equal(result.status, 200);
  assert.equal(result.payload.sessionId, 's2');
  assert.deepEqual(manager.calls.rotate[0].slice(0, 4), ['a1', 'dm', 'c1', '问候']);
  assert.equal(manager.calls.rotate[0][4].cwd, '/work/one');
});
