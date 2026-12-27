'use strict';

/**
 * `GET /api/mobile/v1/commands` 的两种问法。
 *
 * 手机在首页（还没建会话）敲「/」时没有会话可问，而命令目录本身是设备级的。契约：
 *
 *  1. 带会话号 → 照旧问宿主 `commands.list`，成功（且非空）就顺手存一份设备级副本；
 *  2. 不带会话号 → 回那份副本，**不打扰宿主**；没存过 / 太久没更新 → 空表 + `device: true`；
 *  3. 命令注册表变了（`catalog-signal` 的 commands）→ 副本作废，别把旧命令端给新会话；
 *  4. 空目录不存：宿主把「取失败」和「真没有命令」都回成空表，存下来等于一次抖动让菜单空一天。
 *
 * 本测试驱动真实 handler（起一个只挂它的真 http 服务），宿主侧 gateway 用假体。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { handleCommands } = require('../lib/mobile/session-send.js');
const deviceCommands = require('../lib/mobile/device-commands.js');
const { createCatalogSignal } = require('../lib/mobile/catalog-signal.js');

/** 起一个只挂 handleCommands 的真 http 服务，并记下宿主收到的调用。 */
async function serve(invokeImpl) {
  const calls = [];
  const ctx = {
    logger: { warn() {} },
    get: (name) => (name === 'typertGateway' ? {
      invoke: async (request) => {
        calls.push(request);
        return invokeImpl ? invokeImpl(request) : [];
      },
    } : undefined),
  };
  const server = http.createServer((req, res) => {
    Promise.resolve(handleCommands(ctx, req, res, async () => [])).catch((error) => {
      if (res.headersSent || res.writableEnded) return;
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'internal', message: String((error && error.message) || error) } }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    calls,
    async get(query) {
      const response = await fetch(`http://127.0.0.1:${port}/api/mobile/v1/commands${query}`);
      return { status: response.status, body: await response.json() };
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const DESCRIPTORS = [
  { name: 'compact', description: '压缩上下文' },
  { name: 'goal', description: '建目标', input: { hint: '<text>' } },
];

test.beforeEach(() => {
  deviceCommands.forget();
});

test('不带会话号：没存过副本时回空表，且不发宿主请求', async () => {
  const host = await serve(() => { throw new Error('不该打扰宿主'); });
  try {
    const result = await host.get('');
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { ok: true, items: [], device: true });
    assert.equal(host.calls.length, 0);
  } finally {
    await host.close();
  }
});

test('带会话号：照旧问宿主，成功后存一份设备级副本', async () => {
  const host = await serve(() => DESCRIPTORS);
  try {
    const first = await host.get('?sessionId=s-1');
    assert.equal(first.status, 200);
    assert.deepEqual(first.body.items, [
      { name: 'compact', description: '压缩上下文' },
      { name: 'goal', description: '建目标', input: { hint: '<text>' } },
    ]);
    assert.equal(host.calls[0].namespace, 'commands');
    assert.deepEqual(host.calls[0].args, { agentId: 's-1' });
    assert.ok(deviceCommands.snapshot());

    const before = host.calls.length;
    const device = await host.get('');
    assert.deepEqual(device.body.items, first.body.items);
    assert.equal(host.calls.length, before, '有副本时不该再问宿主');
  } finally {
    await host.close();
  }
});

test('空目录不覆盖已有副本（一次抖动不该让菜单空一天）', async () => {
  const host = await serve(() => DESCRIPTORS);
  try {
    await host.get('?sessionId=s-1');
    deviceCommands.remember(DESCRIPTORS); // 明确先有一份
    const empty = await serve(async () => []);
    try {
      await empty.get('?sessionId=s-2');
      assert.deepEqual(deviceCommands.read(), [
        { name: 'compact', description: '压缩上下文' },
        { name: 'goal', description: '建目标', input: { hint: '<text>' } },
      ]);
    } finally {
      await empty.close();
    }
  } finally {
    await host.close();
  }
});

test('命令注册表变了：副本立刻作废，不带会话号回到空表', async () => {
  const signal = createCatalogSignal();
  deviceCommands.remember(DESCRIPTORS);
  // 广播者没有观众时也照样作废（那是内存里一个赋值）。
  signal.bump('commands');
  assert.equal(deviceCommands.read(), null);

  const host = await serve(() => DESCRIPTORS);
  try {
    const result = await host.get('');
    assert.deepEqual(result.body, { ok: true, items: [], device: true });
  } finally {
    await host.close();
  }
});

test('副本超过一天不再当真', async () => {
  deviceCommands.remember(DESCRIPTORS);
  const now = Date.now();
  assert.equal(deviceCommands.read(now + deviceCommands.TTL_MS + 1), null);
  assert.equal(deviceCommands.snapshot(), null);
});
