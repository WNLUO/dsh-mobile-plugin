'use strict';

/**
 * 空闲会话的「按需恢复」：宿主的命令注册表只认活动 Agent，闲置对话查不到就是空表。
 *
 * 契约（真机现象：对话页没发过消息时斜杠菜单是空的，发完一条才出来）：
 *
 *  1. 第一次查命令就失败/为空 → 开一条带 `activate` 的 `session/follow` 把这个会话恢复成
 *     活动 Agent，收到开场帧就算恢复完成；
 *  2. 恢复后重问一次命令，成功就把目录回给手机；
 *  3. 同一个会话有冷却：菜单反复开合不会反复唤醒同一条会话；
 *  4. 恢复不了（老宿主没有这条流 / 会话已删）照旧回空表，不弹错。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { handleCommands } = require('../lib/mobile/session-send.js');

const DESCRIPTORS = [
  { name: 'compact', description: '压缩上下文' },
  { name: 'goal', description: '建目标', input: { hint: '<text>' } },
];

/**
 * 造一个宿主：`invoke` 走假体，`stream` 记下请求并回一朵开场帧。
 *
 * @param {{ commands: (call: number) => { value?: unknown, error?: unknown } }} script
 */
function host(script) {
  const calls = [];
  const streams = [];
  let count = 0;
  const gateway = {
    invoke: async (request) => {
      calls.push(request);
      if (request.namespace !== 'commands') return [];
      count += 1;
      const next = script.commands(count);
      if ('error' in next) throw Object.assign(new Error('lookup-not-found'), { code: 'gateway/lookup-not-found' });
      return next.value;
    },
    stream: async (request) => {
      streams.push(request);
      return (async function* frames() {
        yield { type: 'snapshot', header: { id: request.args.request.address.sessionId } };
      })();
    },
  };
  return {
    calls,
    streams,
    ctx: { logger: { warn() {} }, get: (name) => (name === 'typertGateway' ? gateway : undefined) },
  };
}

async function serve(ctx) {
  const server = http.createServer((req, res) => {
    Promise.resolve(handleCommands(ctx, req, res, async () => [])).catch((error) => {
      if (res.headersSent || res.writableEnded) return;
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'internal', message: String(error && error.message) } }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    async get(query) {
      const response = await fetch(`http://127.0.0.1:${port}/api/mobile/v1/commands${query}`);
      return { status: response.status, body: await response.json() };
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('空闲会话：先恢复成活动 Agent，再问一次命令', async () => {
  const fake = host({ commands: (call) => (call === 1 ? { error: true } : { value: DESCRIPTORS }) });
  const server = await serve(fake.ctx);
  try {
    const result = await server.get('?sessionId=idle-1');
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.items, [
      { name: 'compact', description: '压缩上下文' },
      { name: 'goal', description: '建目标', input: { hint: '<text>' } },
    ]);
    assert.equal(fake.calls.filter((call) => call.namespace === 'commands').length, 2, '恢复后要重问一次');
    assert.equal(fake.streams.length, 1, '只开一条恢复流');
    const request = fake.streams[0].args.request;
    assert.deepEqual(request.address, { kind: 'session', sessionId: 'idle-1' });
    assert.equal(request.activate, true);
  } finally {
    await server.close();
  }
});

test('已经能查到命令时不恢复（不多开流）', async () => {
  const fake = host({ commands: () => ({ value: DESCRIPTORS }) });
  const server = await serve(fake.ctx);
  try {
    const result = await server.get('?sessionId=live-1');
    assert.equal(result.body.items.length, 2);
    assert.equal(fake.streams.length, 0);
  } finally {
    await server.close();
  }
});

test('同一个会话有冷却：短时间内第二次不再唤醒', async () => {
  const fake = host({ commands: () => ({ error: true }) });
  const server = await serve(fake.ctx);
  try {
    await server.get('?sessionId=idle-cold');
    await server.get('?sessionId=idle-cold');
    assert.equal(fake.streams.length, 1, '冷却窗口内只唤醒一次');
  } finally {
    await server.close();
  }
});

test('恢复不了时回空表、不抛错（老宿主 / 会话已删）', async () => {
  const gateway = {
    invoke: async () => { throw Object.assign(new Error('lookup-not-found'), { code: 'gateway/lookup-not-found' }); },
    stream: async () => { throw new Error('unsupported'); },
  };
  const ctx = { logger: { warn() {} }, get: (name) => (name === 'typertGateway' ? gateway : undefined) };
  const server = await serve(ctx);
  try {
    const result = await server.get('?sessionId=gone');
    assert.equal(result.status, 200);
    assert.deepEqual(result.body, { ok: true, items: [] });
  } finally {
    await server.close();
  }
});
