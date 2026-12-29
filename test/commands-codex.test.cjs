'use strict';

/**
 * Codex CLI 指令来源的翻译与兜底（GET /api/mobile/v1/commands）。
 *
 * 契约：
 *  1. Codex 0.178.0 app-server 的目录只有 skills/list，没有 command/list；按它的
 *     { data: [{ skills: [...] }] } wire 形状翻译成菜单描述符，不造命令；
 *  2. 宿主没挂命令注册表（commands/list 报 host-unavailable）时，Codex 技能补上「+」菜单；
 *  3. 宿主已有命令时不查也不合 Codex，命令目录只来自宿主；
 *  4. 首页不带会话号也能从设备级副本里看到这份目录。
 *  5. 2026-12-30 需求变更：Codex 目录只给「宿主没挂命令注册表」的后端兜底；DSH 宿主不再混入，
 *     避免桌面端同时跑 Codex 时手机「/」菜单串味。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');

const { handleCommands } = require('../lib/mobile/session-send.js');
const { handleSend } = require('../lib/mobile/sessions.js');
const {
  fetchCodexSkills,
  normalizeCodexSkills,
  readPort,
  forgetCodexCommands,
} = require('../lib/mobile/command-codex.js');
const deviceCommands = require('../lib/mobile/device-commands.js');

const CODEX_RESPONSE = {
  data: [
    {
      cwd: '/opt/ai-hub-server',
      skills: [
        { name: 'imagegen', description: 'Draw and edit images', scope: 'system', enabled: true },
        { name: 'disabled-one', description: 'off', enabled: false },
        { name: 'review-agent', description: 'Review a change' },
        { name: 'imagegen', description: 'duplicate from another cwd' },
        { name: 'no-desc', interface: { shortDescription: 'From interface' }, enabled: true },
        null,
        { name: '' },
      ],
      errors: [],
    },
  ],
};

function fakeSocket({ skillsResult = CODEX_RESPONSE, initResult = { codexHome: '/root/.codex' } } = {}) {
  const sent = [];
  const handlers = {};
  const sock = {
    sent,
    on(event, fn) { handlers[event] = fn; return this; },
    close() { handlers.close?.(); },
    send(text) {
      const msg = JSON.parse(text);
      sent.push(msg);
      if (msg.method === 'initialize') {
        queueMicrotask(() => handlers.message?.(JSON.stringify({ id: msg.id, result: initResult })));
      } else if (msg.method === 'skills/list') {
        queueMicrotask(() => handlers.message?.(JSON.stringify({ id: msg.id, result: skillsResult })));
      }
    },
  };
  queueMicrotask(() => handlers.open?.());
  return sock;
}

async function serve(codex, invokeImpl) {
  const calls = [];
  const ctx = {
    logger: { warn() {} },
    get: (name) => (name === 'typertGateway' ? {
      invoke: async (request) => {
        calls.push(request);
        return invokeImpl ? invokeImpl(request) : [];
      },
      stream: async () => { throw new Error('unsupported'); },
    } : undefined),
  };
  const server = http.createServer((req, res) => {
    Promise.resolve(handleCommands(ctx, req, res, codex)).catch((error) => {
      if (res.headersSent || res.writableEnded) return;
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'internal', message: String(error && error.message) } }));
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

test.beforeEach(() => {
  deviceCommands.forget();
  forgetCodexCommands();
});

test('按 Codex skills/list 的 wire 形状翻译，禁用与重复条目去掉', () => {
  const items = normalizeCodexSkills(CODEX_RESPONSE);
  assert.deepEqual(items, [
    { name: 'imagegen', description: 'Draw and edit images' },
    { name: 'review-agent', description: 'Review a change' },
    { name: 'no-desc', description: 'From interface' },
  ]);
  assert.deepEqual(normalizeCodexSkills({ data: null }), []);
});

test('超长说明截断补省略号，空白折成一行', () => {
  const items = normalizeCodexSkills({
    data: [{ skills: [{ name: 'long', description: `  ${'a'.repeat(500)}\nnext  ` }] }],
  });
  assert.equal(items[0].description.length, 401);
  assert.ok(items[0].description.endsWith('…'));
  assert.ok(!items[0].description.includes('\n'));
});

test('真握手：initialize → initialized → skills/list，畸形端口文件回空表', async () => {
  assert.equal(readPort('/nonexistent/codex-app-server.json'), 0);
  const sock = fakeSocket();
  const WebSocketImpl = function (url) {
    assert.equal(url, 'ws://127.0.0.1:42775');
    return sock;
  };
  const items = await fetchCodexSkills({ port: 42775, WebSocketImpl });
  assert.deepEqual(items.map((item) => item.name), ['imagegen', 'review-agent', 'no-desc']);
  assert.deepEqual(sock.sent.map((msg) => msg.method), ['initialize', 'initialized', 'skills/list']);
  assert.equal(sock.sent[0].params.capabilities.experimentalApi, true);
});

test('宿主没有命令注册表时，Codex 技能补上会话菜单并存成设备级副本', async () => {
  const codex = async () => normalizeCodexSkills(CODEX_RESPONSE);
  const host = await serve(codex, () => {
    throw Object.assign(new Error('commands/list 对应的宿主插件没加载'), { code: 'host-unavailable' });
  });
  try {
    const result = await host.get('?sessionId=s-1');
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.items.map((item) => item.name), ['imagegen', 'review-agent', 'no-desc']);
    assert.equal(host.calls[0].namespace, 'commands');
    assert.equal(host.calls[0].method, 'list');

    const home = await host.get('');
    assert.equal(home.status, 200);
    assert.equal(home.body.device, true);
    assert.deepEqual(home.body.items, result.body.items);
    assert.equal(host.calls.length, 1, '首页读副本不该再问宿主');
  } finally {
    await host.close();
  }
});

test('宿主已有命令时不拉也不合 Codex 技能，首页缓存也不串味', async () => {
  // 2026-12-30 需求变更：原先宿主命令与 Codex 技能无条件合并，导致桌面端跑 Codex 时
  // DSH 会话的「/」菜单被 141 条 Codex 技能污染；现在 Codex 只用于无命令注册表的后端。
  let codexCalls = 0;
  const codex = async () => { codexCalls += 1; return normalizeCodexSkills(CODEX_RESPONSE); };
  const host = await serve(codex, () => [
    { name: 'compact', description: '压缩上下文' },
    { name: 'imagegen', description: '宿主版', input: { hint: '<prompt>' } },
  ]);
  try {
    const result = await host.get('?sessionId=s-dsh');
    assert.equal(result.status, 200);
    assert.deepEqual(result.body.items, [
      { name: 'compact', description: '压缩上下文' },
      { name: 'imagegen', description: '宿主版', input: { hint: '<prompt>' } },
    ]);
    assert.equal(codexCalls, 0, '宿主命令注册表可用时不该查 Codex');

    const home = await host.get('');
    assert.deepEqual(home.body.items, result.body.items);
    deviceCommands.forget();
    const coldHome = await host.get('');
    assert.deepEqual(coldHome.body.items, [], '认识 DSH 宿主后，首页空副本也不该拿 Codex 兜底');
    assert.equal(codexCalls, 0);
  } finally {
    await host.close();
  }
});

/** 复刻 commands-execute-shape 的假 req / res，驱动真实 handleSend。 */
function sendRequest(body) {
  const req = new EventEmitter();
  req.url = '/api/mobile/v1/session/send';
  req.headers = { 'x-dsh-device': 'phone-1' };
  process.nextTick(() => { req.emit('data', JSON.stringify(body)); req.emit('end'); });
  const res = {
    status: 0,
    body: null,
    writeHead(status) { this.status = status; },
    end(value) { this.body = value ? JSON.parse(String(value)) : null; },
  };
  return { req, res };
}

test('宿主命令注册表缺失时，/imagegen 改写成 $imagegen 再按普通 prompt 发下去', async () => {
  const calls = [];
  const prompts = [];
  const gateway = {
    invoke: async (request) => {
      calls.push(request);
      throw Object.assign(new Error('commands/execute 对应的宿主插件没加载'), { code: 'gateway/invocation-unavailable' });
    },
    stream: async () => { throw new Error('unsupported'); },
  };
  const ctx = {
    get: (name) => (name === 'typertGateway' ? gateway : undefined),
    logger: { warn() {}, error() {} },
    apiProxy: {
      sessions: {
        prompt: async (payload) => { prompts.push(payload); return { result: { ok: true, value: { accepted: true } } }; },
      },
    },
  };
  const codex = async () => normalizeCodexSkills(CODEX_RESPONSE);

  const hit = sendRequest({ sessionId: 'codex-skill-1', content: [{ type: 'text', text: '/imagegen draw a cat' }] });
  await handleSend(ctx, hit.req, hit.res, codex);
  assert.equal(hit.res.status, 200);
  assert.deepEqual(hit.res.body, { ok: true, accepted: true });
  assert.equal(calls.length, 1, '先问过一次命令注册表');
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].payload.content[0].text, '$imagegen draw a cat');

  const miss = sendRequest({ sessionId: 'codex-skill-1', content: [{ type: 'text', text: '/unknown arg' }] });
  await handleSend(ctx, miss.req, miss.res, codex);
  assert.equal(miss.res.status, 200);
  assert.equal(prompts[1].payload.content[0].text, '/unknown arg', '非 Codex 技能保持原文');
});

test('宿主命令注册表可用时，同名条目照旧走 commands/execute 不改写', async () => {
  const prompts = [];
  const gateway = {
    invoke: async (request) => ({ command: { name: request.args.line }, status: 'ok' }),
    stream: async () => { throw new Error('unsupported'); },
  };
  const ctx = {
    get: (name) => (name === 'typertGateway' ? gateway : undefined),
    logger: { warn() {}, error() {} },
    apiProxy: { sessions: { prompt: async (payload) => { prompts.push(payload); return { result: { ok: true } }; } } },
  };
  const codex = async () => { throw new Error('注册表可用时不该查 Codex 技能'); };
  const hit = sendRequest({ sessionId: 'codex-skill-1', content: [{ type: 'text', text: '/imagegen draw a cat' }] });
  await handleSend(ctx, hit.req, hit.res, codex);
  assert.deepEqual(hit.res.body, { ok: true, accepted: true, handledAs: 'command' });
  assert.equal(prompts.length, 0);
});
