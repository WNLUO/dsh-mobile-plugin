// 2026-12-19：编辑渠道失败保留这次重填的 Key；回滚只针对新建（旧值读不回来）。
// 2026-12-18：表单的 Key 重新落进凭据槽（credentialRefOf），清单回 keySet / writable；
//   12-17 收口时整段丢过，手机新建的渠道于是没有 Key、第一次模型请求就 401。
// 2026-12-14：GPT-5 的公开档位随快照去掉 minimal，模型能力断言跟着快照走。
// 2026-12-26：公开参数快照 1cjuncs 把 gpt5 更新为 GPT-5 (Azure) 400000，断言跟着快照走。
// 2026-12-28：公开快照重新带上 minimal，GPT-5 档位断言同步为 minimal / low / medium / high。
// 新增模型自动识别公开能力，编辑已有模型保留用户能力与扩展字段。
'use strict';

/**
 * 渠道管理的移动端契约（GET /channels、/channels/discover、/channels/save、/channels/delete）。
 *
 * 这一组 handler 能破坏的是**宿主上的模型配置**，所以四条硬约束各自钉住：
 *
 *  1. **只动能动的那一段**：写 / 删都只提交 `['providers', <id>]` 的 set / unset。
 *     整段覆盖 `providers` 会把用户在 `cordis.patch.yml` 里手写的其它路由一起抹掉
 *     （桌面面板 2026-10-19 踩过一次），所以断言里连路径都逐字比对。
 *  2. **Key 只进不出**：表单带来的那串写进 `credentialRefOf(id)` 这一个凭据槽（与桌面端
 *     同一把），值从不回传；清单只报宿主给的「设没设 / 能不能写」。新建必须带 Key，
 *     编辑留空 = 沿用原值；新建路由没写成时把刚写进去的 Key 收回来，不留一条没人引用的
 *     钥匙；编辑失败不回滚（旧值读不回来，收回只会把原来的渠道弄成没 Key）。
 *  3. **插件提供的那批不出现写操作**：清单里标成 external，App 不给入口，插件侧也不接
 *     它们的删除（删除接口只认 `llm-pi-ai` 里真的存在的那一条）。
 *  4. **获取模型由宿主代问**：协议与地址交给宿主 `llm.discoverModels`，地址不带
 *     路径时按 `/v1` 回退一次，并把问通的那个地址带回去（保存要写它）。编辑中的渠道还要
 *     把路由名一起交给宿主（`provider`），宿主自己按这条路由取鉴权；失败原因在这一层换成
 *     中文（英文原话在 App 侧不上界面，整句会退成「电脑那边出了错」）。
 *
 * 本测试驱动真实 handler（起真 http 服务、真 req/res），不是转写实现。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const { readRouteTable } = require('./lib/wiring.cjs');
const {
  handleChannels,
  handleChannelDiscover,
  handleChannelSave,
  handleChannelDelete,
  credentialRefOf,
  providerIdOf,
  profileOf,
  discoverCandidates,
} = require('../lib/mobile/channels.js');

/** 一份可复用的宿主读数：一条自建路由 + 一个插件提供方。 */
function fixture() {
  return {
    settings: {
      llm: {
        ns: 'llm-pi-ai',
        value: {
          providers: {
            'my-gateway': {
              displayName: '我的网关',
              api: 'openai-completions',
              baseURL: 'https://gw.example.com',
              apiKeyEnv: 'OFM_MY_GATEWAY_KEY',
              models: [{ id: 'gpt-x', name: 'GPT X' }, { id: 'gpt-y', name: 'GPT Y' }],
            },
          },
        },
      },
    },
    providers: [
      { provider: 'my-gateway', displayName: '我的网关', active: false },
      { provider: 'buddy', displayName: 'Buddy', active: true },
    ],
    groups: [
      { id: 'my-gateway', name: '我的网关', models: [{ id: 'gpt-x', name: 'GPT X' }, { id: 'gpt-y', name: 'GPT Y' }] },
      { id: 'buddy', name: 'Buddy', models: [{ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' }] },
    ],
  };
}

/** 起一个只挂四个 handler 的真 http 服务，并记下每次宿主调用。 */
async function serve(options = {}) {
  const calls = [];
  const state = options.state || fixture();
  // 宿主凭据域：只有「设没设 / 能不能写」这一层，永不回值。vault 里的那把只有 set / unset 能碰。
  const vault = new Map(Object.entries(options.seed || {}));
  const ctx = {
    get(name) {
      return name === 'llm' ? options.llm : undefined;
    },
    apiProxy: {
      credentials: {
        describe: async (request) => {
          calls.push({ method: 'credentials.describe', request });
          if (options.credentialsDescribeError) return { result: { ok: false, error: { code: 'credentials-unavailable', message: '问不到凭据' } } };
          const refs = Array.isArray(request.payload && request.payload.refs) ? request.payload.refs : [];
          const value = {};
          for (const ref of refs) {
            value[ref] = vault.has(ref)
              ? { configured: true, source: 'stored', writable: vault.get(ref).writable !== false }
              : { configured: false, writable: true };
          }
          return { result: { ok: true, value } };
        },
        set: async (request) => {
          calls.push({ method: 'credentials.set', request });
          if (options.setError) return { result: { ok: false, error: { code: 'credential-rejected', message: '宿主拒绝写入' } } };
          const { ref, value } = request.payload || {};
          vault.set(ref, { value, writable: true });
          return { result: { ok: true, value: { ok: true } } };
        },
        unset: async (request) => {
          calls.push({ method: 'credentials.unset', request });
          vault.delete(request.payload && request.payload.ref);
          return { result: { ok: true, value: { ok: true } } };
        },
      },
      settings: {
        describe: async (request) => {
          calls.push({ method: 'settings.describe', request });
          if (options.describeError) return { result: { ok: false, error: { code: 'settings-unavailable', message: 'no' } } };
          return { result: { ok: true, value: { namespaces: [state.settings.llm] } } };
        },
        mutate: async (request) => {
          calls.push({ method: 'settings.mutate', request });
          if (options.mutateError) return { result: { ok: false, error: { code: 'settings-rejected', message: '拒绝写入' } } };
          return { result: { ok: true, value: state.settings.llm } };
        },
      },
      llm: {
        providers: async (request) => {
          calls.push({ method: 'llm.providers', request });
          return { result: { ok: true, value: { providers: state.providers } } };
        },
        models: async (request) => {
          calls.push({ method: 'llm.models', request });
          return { result: { ok: true, value: { groups: state.groups } } };
        },
      },
    },
  };

  const paths = {
    '/channels': handleChannels,
    '/channels/discover': handleChannelDiscover,
    '/channels/save': handleChannelSave,
    '/channels/delete': handleChannelDelete,
  };
  const server = http.createServer((req, res) => {
    const path = new URL(req.url, 'http://x').pathname.replace(/^\/api\/mobile\/v1/, '');
    const handler = paths[path];
    if (!handler) { res.writeHead(404); res.end(); return; }
    Promise.resolve(handler(ctx, req, res)).catch((error) => {
      if (res.headersSent || res.writableEnded) return;
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'internal', message: String(error && error.message) } }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}/api/mobile/v1`;
  return {
    calls,
    vault,
    get: async (path) => {
      const res = await fetch(`${base}${path}`);
      return { status: res.status, body: await res.json() };
    },
    post: async (path, body) => {
      const res = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('路由接线：四条端点挂在移动端路由表上，且引入了 channels 模块', () => {
  const table = readRouteTable();
  for (const path of ['/channels', '/channels/discover', '/channels/save', '/channels/delete']) {
    assert.ok(table.includes(`route('/api/mobile/v1${path}'`), `路由表缺 ${path}`);
  }
  assert.match(table, /require\(['"]\.\.\/mobile\/channels/);
});

test('清单：自建与插件提供分开列，自建带地址与模型，插件那批不进写路径', async () => {
  const server = await serve();
  try {
    const { status, body } = await server.get('/channels');
    assert.equal(status, 200);
    const custom = body.channels.find((row) => row.id === 'my-gateway');
    assert.equal(custom.source, 'custom');
    assert.equal(custom.baseUrl, 'https://gw.example.com');
    assert.deepEqual(custom.models.map((row) => row.id), ['gpt-x', 'gpt-y']);
    // 宿主说这条渠道的凭据槽还是空的：界面据 keySet 提示「没设 Key」，不能谎报已设。
    assert.equal(custom.keySet, false);
    assert.equal(custom.writable, true);
    const describe = server.calls.find((call) => call.method === 'credentials.describe');
    assert.deepEqual(describe.request.payload.refs, ['OFM_MY_GATEWAY_KEY']);
    // 同一条 provider 在 llm.providers 里也出现，但只能以「自建」身份列一次。
    assert.equal(body.channels.filter((row) => row.id === 'my-gateway').length, 1);
    const plugin = body.channels.find((row) => row.id === 'buddy');
    assert.equal(plugin.source, 'external');
    assert.equal(plugin.active, true);
    assert.equal(plugin.keySet, undefined);
    // 值只进不出：清单里任何位置都不出现那把 Key。
    assert.equal(JSON.stringify(body).includes('sk-stored'), false);
  } finally {
    await server.close();
  }
});

test('清单：渠道的 Key 已设时回 keySet:true，环境变量提供的引用回 writable:false', async () => {
  const seeded = { OFM_MY_GATEWAY_KEY: { value: 'sk-stored', writable: false } };
  const server = await serve({ seed: seeded });
  try {
    const { status, body } = await server.get('/channels');
    assert.equal(status, 200);
    const custom = body.channels.find((row) => row.id === 'my-gateway');
    assert.equal(custom.keySet, true);
    assert.equal(custom.writable, false);
  } finally {
    await server.close();
  }
});

test('清单：凭据那一问失败时不给 keySet / writable（默认处理，别谎报没设 Key）', async () => {
  const server = await serve({ credentialsDescribeError: true });
  try {
    const { status, body } = await server.get('/channels');
    assert.equal(status, 200);
    const custom = body.channels.find((row) => row.id === 'my-gateway');
    assert.equal(custom.keySet, undefined);
    assert.equal(custom.writable, undefined);
    // 清单本身照旧给全：凭据问不到不影响渠道列表。
    assert.equal(custom.baseUrl, 'https://gw.example.com');
  } finally {
    await server.close();
  }
});

test('清单：内置官方 DeepSeek 标成可导入（带 OpenAI 兼容地址，不带 Key）', async () => {
  const state = fixture();
  state.providers.push({ provider: 'deepseek-official', displayName: 'DeepSeek', active: true });
  state.groups.push({ id: 'deepseek-official', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] });
  const server = await serve({ state });
  try {
    const { status, body } = await server.get('/channels');
    assert.equal(status, 200);
    const official = body.channels.find((row) => row.id === 'deepseek-official');
    assert.equal(official.source, 'external');
    assert.equal(official.importable, true);
    assert.equal(official.protocol, 'openai-completions');
    assert.equal(official.baseUrl, 'https://api.deepseek.com');
    assert.equal(official.keySet, undefined);
    // 普通插件渠道没有可导入标记。
    const buddy = body.channels.find((row) => row.id === 'buddy');
    assert.equal(buddy.importable, undefined);
  } finally {
    await server.close();
  }
});

test('新增：Key 落进这条渠道的凭据槽，按路径写 providers.<id>，id 由名字生成并避开已占用的', async () => {
  const server = await serve();
  try {
    const { status, body } = await server.post('/channels/save', {
      name: 'my gateway 2',
      protocol: 'openai-completions',
      baseUrl: 'https://gw2.example.com/',
      apiKey: 'sk-new-key',
      models: [{ id: 'm-1' }, { id: 'm-2', name: 'M 2', contextWindow: 1000 }],
    });
    assert.equal(status, 200);
    assert.equal(body.channel.id, 'my-gateway-2');
    // 保存回包就说准「Key 已设」；值本身不出现在回包里。
    assert.equal(body.channel.keySet, true);
    assert.equal(body.channel.writable, true);
    assert.equal(JSON.stringify(body).includes('sk-new-key'), false);

    // Key 写的是与桌面端同一个引用名（新建的 id → OFM_<ID>_KEY），值原样转发。
    const keyWrite = server.calls.find((call) => call.method === 'credentials.set');
    assert.equal(keyWrite.request.rpcId, 'mobile');
    assert.equal(keyWrite.request.method, 'credentials.set');
    assert.deepEqual(keyWrite.request.payload, { ref: 'OFM_MY_GATEWAY_2_KEY', value: 'sk-new-key' });
    assert.equal(server.calls.filter((call) => call.method === 'credentials.set').length, 1);

    const mutate = server.calls.find((call) => call.method === 'settings.mutate');
    assert.equal(mutate.request.payload.ns, 'llm-pi-ai');
    assert.equal(mutate.request.payload.ops.length, 1);
    assert.equal(mutate.request.payload.ops[0].op, 'set');
    assert.deepEqual(mutate.request.payload.ops[0].path, ['providers', 'my-gateway-2']);
    const profile = mutate.request.payload.ops[0].value;
    assert.equal(profile.api, 'openai-completions');
    assert.equal(profile.baseURL, 'https://gw2.example.com');       // 末尾斜杠已去掉
    assert.equal(profile.apiKeyEnv, 'OFM_MY_GATEWAY_2_KEY');
    assert.equal(profile.models[0].contextWindow, 262144);          // 缺省与 pi-ai 同值
    assert.equal(profile.models[1].contextWindow, 1000);
    assert.deepEqual(profile.models[0].reasoningEfforts, { low: 'low', medium: 'medium', high: 'high', max: 'max' });
    // 两处宿主写各一次：凭据槽一次、路由一次；失败回滚那条路没走。
    assert.equal(server.calls.filter((call) => call.method === 'settings.mutate').length, 1);
    assert.equal(server.calls.filter((call) => call.method === 'credentials.unset').length, 0);
    assert.equal(server.vault.get('OFM_MY_GATEWAY_2_KEY').value, 'sk-new-key');
  } finally {
    await server.close();
  }
});

test('新增：不带 Key 回 400，宿主一个写接口都不碰（建出来的路由会是摆设）', async () => {
  const server = await serve();
  try {
    const { status, body } = await server.post('/channels/save', {
      name: 'no-key',
      protocol: 'openai-completions',
      baseUrl: 'https://a.example.com',
      models: [{ id: 'm-1' }],
    });
    assert.equal(status, 400);
    assert.equal(body.error.code, 'bad-request');
    assert.equal(server.calls.filter((call) => call.method === 'credentials.set').length, 0);
    assert.equal(server.calls.filter((call) => call.method === 'settings.mutate').length, 0);
  } finally {
    await server.close();
  }
});

test('新增：Key 被宿主拒时不写路由，也不留半截配置', async () => {
  const server = await serve({ setError: true });
  try {
    const { status, body } = await server.post('/channels/save', {
      name: 'rejected-key',
      protocol: 'openai-completions',
      baseUrl: 'https://a.example.com',
      apiKey: 'sk-rejected',
      models: [{ id: 'm-1' }],
    });
    assert.equal(status, 400);
    assert.equal(body.error.code, 'credential-rejected');
    assert.equal(body.error.message, '宿主拒绝写入');
    assert.equal(server.calls.filter((call) => call.method === 'settings.mutate').length, 0);
  } finally {
    await server.close();
  }
});

test('编辑：id 不变、能力字段沿用原路由（手机没有那几格）', async () => {
  const state = fixture();
  // 桌面面板里精细调过的那条：上下文 111、能看图、明确不思考。
  state.settings.llm.value.providers['my-gateway'].models = [
    { id: 'gpt-x', name: 'GPT X', contextWindow: 111, maxTokens: 222, input: ['text', 'image'], reasoningEfforts: false },
  ];
  const server = await serve({ state });
  try {
    const { status, body } = await server.post('/channels/save', {
      id: 'my-gateway',
      name: '我的网关改名',
      protocol: 'anthropic-messages',
      baseUrl: 'https://gw3.example.com',
      models: [{ id: 'gpt-x' }, { id: 'gpt-z' }],
    });
    assert.equal(status, 200);
    assert.equal(body.channel.id, 'my-gateway');
    assert.equal(body.channel.source, 'custom');
    // 没重填 Key 就不猜它设没设过：回包里不带 keySet，App 保存后会重新拉一次清单。
    assert.equal(body.channel.keySet, undefined);
    assert.equal(server.calls.filter((call) => call.method === 'credentials.set').length, 0);
    assert.equal(server.calls.filter((call) => call.method === 'credentials.unset').length, 0);

    const mutate = server.calls.find((call) => call.method === 'settings.mutate');
    assert.deepEqual(mutate.request.payload.ops[0].path, ['providers', 'my-gateway']);
    const profile = mutate.request.payload.ops[0].value;
    assert.equal(profile.displayName, '我的网关改名');
    assert.equal(profile.api, 'anthropic-messages');
    assert.equal(profile.baseURL, 'https://gw3.example.com');
    // 老模型：名字与清单跟着表单走，能力字段原样保留。
    assert.equal(profile.models[0].name, 'GPT X');
    assert.equal(profile.models[0].contextWindow, 111);
    assert.equal(profile.models[0].maxTokens, 222);
    assert.deepEqual(profile.models[0].input, ['text', 'image']);
    assert.equal(profile.models[0].reasoningEfforts, false);
    // 新模型：按缺省值落。
    assert.equal(profile.models[1].id, 'gpt-z');
    assert.equal(profile.models[1].contextWindow, 262144);
    assert.deepEqual(profile.models[1].reasoningEfforts, { low: 'low', medium: 'medium', high: 'high', max: 'max' });
  } finally {
    await server.close();
  }
});

test('编辑：重填 Key 就覆盖同一个凭据槽，留空则完全不动凭据库', async () => {
  const server = await serve({ seed: { OFM_MY_GATEWAY_KEY: { value: 'sk-old', writable: true } } });
  try {
    const form = { id: 'my-gateway', name: '我的网关', protocol: 'openai-completions', baseUrl: 'https://gw.example.com', models: [{ id: 'gpt-x' }] };
    const replaced = await server.post('/channels/save', { ...form, apiKey: 'sk-rotated' });
    assert.equal(replaced.status, 200);
    const writes = server.calls.filter((call) => call.method === 'credentials.set');
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].request.payload, { ref: 'OFM_MY_GATEWAY_KEY', value: 'sk-rotated' });
    assert.equal(server.vault.get('OFM_MY_GATEWAY_KEY').value, 'sk-rotated');

    server.calls.length = 0;
    const kept = await server.post('/channels/save', { ...form, apiKey: '   ' });
    assert.equal(kept.status, 200);
    assert.equal(server.calls.filter((call) => call.method === 'credentials.set').length, 0);
    assert.equal(server.calls.filter((call) => call.method === 'credentials.unset').length, 0);
    assert.equal(server.vault.get('OFM_MY_GATEWAY_KEY').value, 'sk-rotated');
  } finally {
    await server.close();
  }
});

test('编辑：id 不在自建清单里回 404 且不写', async () => {
  const server = await serve();
  try {
    const missing = await server.post('/channels/save', {
      id: 'buddy',
      name: 'Buddy',
      protocol: 'openai-completions',
      baseUrl: 'https://a.example.com',
      models: [{ id: 'm' }],
    });
    assert.equal(missing.status, 404);
    assert.equal(server.calls.filter((call) => call.method === 'settings.mutate').length, 0);
  } finally {
    await server.close();
  }
});

test('新增失败：报宿主的原话，且不留半截写入', async () => {
  const server = await serve({ mutateError: true });
  try {
    const { status, body } = await server.post('/channels/save', {
      name: 'bad-route',
      protocol: 'openai-completions',
      baseUrl: 'https://bad.example.com',
      apiKey: 'sk-rollback',
      models: [{ id: 'm-1' }],
    });
    assert.equal(status, 400);
    assert.equal(body.error.code, 'settings-rejected');
    assert.equal(server.calls.filter((call) => call.method === 'settings.mutate').length, 1);
    // 路由没写成，刚写进去的 Key 要收回来：别在凭据库里留一条谁也引用不到的钥匙。
    const rollback = server.calls.find((call) => call.method === 'credentials.unset');
    assert.deepEqual(rollback.request.payload, { ref: 'OFM_BAD_ROUTE_KEY' });
    assert.equal(server.vault.has('OFM_BAD_ROUTE_KEY'), false);
  } finally {
    await server.close();
  }
});

test('编辑失败：这次重填的 Key 保留（旧值读不回来，回滚只会把渠道弄成没 Key）', async () => {
  const server = await serve({ mutateError: true, seed: { OFM_MY_GATEWAY_KEY: { value: 'sk-old', writable: true } } });
  try {
    const { status, body } = await server.post('/channels/save', {
      id: 'my-gateway',
      name: '我的网关',
      protocol: 'openai-completions',
      baseUrl: 'https://gw.example.com',
      apiKey: 'sk-rotated',
      models: [{ id: 'gpt-x' }],
    });
    assert.equal(status, 400);
    assert.equal(body.error.code, 'settings-rejected');
    // 凭据库只写不读：旧值已经拿不回来，收掉新值等于渠道没 Key，所以编辑失败不能回滚。
    assert.equal(server.calls.filter((call) => call.method === 'credentials.unset').length, 0);
    assert.equal(server.vault.get('OFM_MY_GATEWAY_KEY').value, 'sk-rotated');
  } finally {
    await server.close();
  }
});

/** 从面板保存逻辑里取出 `kept` 过滤表达式并执行：只取样这一小段判据，不加载 React。 */
function keptFilterOf(file) {
  const source = fs.readFileSync(file, 'utf8');
  const match = source.match(/const kept = \(Array\.isArray\(status\.relayUrls\)[\s\S]*?\.filter\(\(url\) => ([^\n]+)\)/);
  assert.ok(match, `${file} 里找不到中转保存的 kept 过滤`);
  const predicate = new Function('url', 'primaryRelay', 'baselineRelay', `return (${match[1]});`);
  return (urls, primary, baseline) => urls
    .map((url) => url.trim().replace(/\/+$/, ''))
    .filter((url) => predicate(url, primary, baseline));
}

test('面板：把已有备用提为主用时旧主用仍在；两套面板同一判据', () => {
  const desktopPanel = path.join(__dirname, '..', '..', 'dsh-desktop', 'src', 'panel', 'components', 'RelayConfigDialog.tsx');
  // 桌面壳面板在对面主仓；插件公开仓单独检出时不在场，这一半对账照 client-factory 的惯例跳过。
  const panels = [
    ['插件面板', path.join(__dirname, '..', 'React', 'src', 'components', 'RelayConfigDialog.tsx')],
    ...(fs.existsSync(desktopPanel) ? [['桌面壳面板', desktopPanel]] : []),
  ];
  const urls = ['https://a.example', 'https://b.example', 'https://c.example'];
  for (const [label, file] of panels) {
    const kept = keptFilterOf(file);
    // A 是开窗时的主用，用户把已有备用 B 提上来：A 不能从列表里消失，否则保存即删掉一条配置。
    assert.deepEqual(kept(urls, 'https://b.example', 'https://a.example'),
      ['https://a.example', 'https://c.example'], `${label}：提 B 为主用后 A 要留作备用`);
    // 清空这一栏的语义是「删掉开窗时那台」，这时才排除基线。
    assert.deepEqual(kept(urls, '', 'https://a.example'),
      ['https://b.example', 'https://c.example'], `${label}：清空时才把旧主用去掉`);
  }
});

test('新增校验：名称 / 地址 / 模型清单各自缺一不可，畸形地址与未知协议一律 400', async () => {
  const server = await serve();
  try {
    const base = { name: 'x', protocol: 'openai-completions', baseUrl: 'https://a.example.com', models: [{ id: 'm' }] };
    for (const broken of [
      { ...base, name: ' ' },
      { ...base, baseUrl: '' },
      { ...base, baseUrl: 'ftp://a.example.com' },
      { ...base, baseUrl: 'not a url' },
      { ...base, protocol: 'whatever' },
      { ...base, models: [] },
      { ...base, models: [{ id: 'a' }, { id: 'a' }] },
    ]) {
      const { status } = await server.post('/channels/save', broken);
      assert.equal(status, 400, JSON.stringify(broken));
    }
    // 校验不过时不该碰宿主的任何写接口。
    assert.equal(server.calls.filter((call) => call.method === 'settings.mutate').length, 0);
  } finally {
    await server.close();
  }
});

test('删除：只 unset providers.<id>；不在自建清单里的 id 回 404 且不写', async () => {
  const server = await serve();
  try {
    const ok = await server.post('/channels/delete', { id: 'my-gateway' });
    assert.equal(ok.status, 200);
    const mutate = server.calls.find((call) => call.method === 'settings.mutate');
    assert.deepEqual(mutate.request.payload.ops, [{ op: 'unset', path: ['providers', 'my-gateway'] }]);
    // 路由删掉之后顺手清掉这条渠道的凭据槽（反过来的话中间那段时间模型会以鉴权失败的样子出现）。
    assert.deepEqual(server.calls.find((call) => call.method === 'credentials.unset').request.payload, { ref: 'OFM_MY_GATEWAY_KEY' });
    assert.deepEqual(server.calls.map((call) => call.method).filter((name) => name !== 'settings.describe' && name !== 'llm.providers' && name !== 'llm.models'),
      ['settings.mutate', 'credentials.unset']);

    server.calls.length = 0;
    const missing = await server.post('/channels/delete', { id: 'buddy' });
    assert.equal(missing.status, 404);
    assert.equal(server.calls.filter((call) => call.method === 'settings.mutate').length, 0);
    assert.equal(server.calls.filter((call) => call.method === 'credentials.unset').length, 0);

    const bad = await server.post('/channels/delete', { id: 'Bad Id!' });
    assert.equal(bad.status, 400);
  } finally {
    await server.close();
  }
});

test('获取模型：宿主代问，地址不带路径时按 /v1 回退，并把问通的地址带回去', async () => {
  const seen = [];
  const llm = {
    discoverModels: async (ns, input) => {
      seen.push({ ns, input });
      if (seen.length === 1) throw new Error('answered 404');
      return [{ id: 'm-1', name: 'M1' }, { id: 'm-2' }];
    },
  };
  const server = await serve({ llm });
  try {
    const { status, body } = await server.post('/channels/discover', {
      protocol: 'openai-completions',
      baseUrl: 'https://api.example.com',
    });
    assert.equal(status, 200);
    assert.deepEqual(seen.map((row) => row.input.baseURL), ['https://api.example.com', 'https://api.example.com/v1']);
    assert.ok(seen.every((row) => row.ns === 'llm-pi-ai'));
    assert.ok(seen.every((row) => row.input.api === 'openai-completions' && row.input.apiKey === undefined));
    assert.equal(body.baseUrl, 'https://api.example.com/v1');
    assert.deepEqual(body.models.map((row) => row.id), ['m-1', 'm-2']);
  } finally {
    await server.close();
  }
});

test('获取模型：编辑中的渠道把路由名交给宿主，插件不带任何 Key', async () => {
  const seen = [];
  const llm = { discoverModels: async (ns, input) => { seen.push(input); return [{ id: 'm-1', name: 'M1' }]; } };
  const server = await serve({ llm });
  try {
    const editing = await server.post('/channels/discover', {
      id: 'my-gateway',
      protocol: 'openai-completions',
      baseUrl: 'https://gw.example.com',
    });
    assert.equal(editing.status, 200);
    assert.deepEqual(editing.body.models.map((row) => row.id), ['m-1']);
    assert.equal(seen[0].provider, 'my-gateway');
    assert.equal(seen[0].apiKey, undefined);
    // 地址不带路径仍旧按 /v1 回退，与不带 id 时同一条规则。
    assert.equal(seen[0].baseURL, 'https://gw.example.com');

    // 新建没有 id：不传 provider，也不带 Key。
    await server.post('/channels/discover', {
      protocol: 'openai-completions',
      baseUrl: 'https://api.example.com/v1',
    });
    assert.equal(seen[1].provider, undefined);
    assert.equal(seen[1].apiKey, undefined);

    // id 形状不对直接拒，不把任意字符串当路由名交给宿主。
    const bad = await server.post('/channels/discover', { id: 'Bad Id!', protocol: 'openai-completions', baseUrl: 'https://a.example.com' });
    assert.equal(bad.status, 400);
    assert.equal(seen.length, 2);
  } finally {
    await server.close();
  }
});

test('获取模型失败：换成中文再说（英文原话留在 details），不把「电脑那边出了错」留给界面', async () => {
  const cases = [
    ['https://a.example.com/v1/models answered 401; check the API key', 'Key 不对或者没填'],
    ['https://a.example.com/v1/models answered 404', 'HTTP 404'],
    ['could not reach https://a.example.com/v1/models', '连不上这个地址'],
    ['https://a.example.com/v1/models did not answer with JSON', '网页地址'],
    ['llm-pi-ai: no credential for provider route "my-gateway"; its profile resolves OFM_MY_GATEWAY_KEY, which is not set', '没有可用的 Key'],
    ['pi-ai protocol "x" has no model listing this build can read; enter this provider\'s models by hand', '手动填模型 id'],
  ];
  for (const [message, expect] of cases) {
    const llm = {
      discoverModels: async () => {
        const error = new Error(message);
        error.code = 'DISCOVERY_FAILED';
        throw error;
      },
    };
    const server = await serve({ llm });
    try {
      const { status, body } = await server.post('/channels/discover', { protocol: 'openai-completions', baseUrl: 'https://a.example.com' });
      assert.equal(status, 422);
      assert.equal(body.error.code, 'discover-failed');
      assert.match(body.error.message, new RegExp(expect));
      // App 那边「不是中文的原话不上界面」，所以这一句必须自己就是中文。
      assert.match(body.error.message, /[\u4e00-\u9fff]/, `${message} → ${body.error.message}`);
      assert.equal(body.error.details.hostMessage, message);
      assert.equal(body.error.details.hostCode, 'DISCOVERY_FAILED');
    } finally {
      await server.close();
    }
  }
});

test('获取模型失败：认不出的报错也回中文（带宿主码），不把整句英文摆出来', async () => {
  const llm = {
    discoverModels: async () => {
      const error = new Error('something odd happened upstream');
      error.code = 'PROVIDER_BROKEN';
      throw error;
    },
  };
  const server = await serve({ llm });
  try {
    const { status, body } = await server.post('/channels/discover', { protocol: 'openai-completions', baseUrl: 'https://a.example.com' });
    assert.equal(status, 422);
    assert.equal(body.error.message, '取模型失败（PROVIDER_BROKEN）');
    assert.equal(body.error.details.hostMessage, 'something odd happened upstream');
  } finally {
    await server.close();
  }
});

test('获取模型：宿主没有 llm 服务时回 503，不假装成功', async () => {
  const server = await serve();
  try {
    const { status, body } = await server.post('/channels/discover', { protocol: 'openai-completions', baseUrl: 'https://a.example.com' });
    assert.equal(status, 503);
    assert.equal(body.error.code, 'unsupported');
  } finally {
    await server.close();
  }
});

test('新增模型自动匹配公开参数，已有模型连扩展字段一起保留', () => {
  const channel = { id: 'x', name: 'X', protocol: 'openai-completions', baseUrl: 'https://a', models: [{ id: 'gpt-5', name: 'gpt-5' }, { id: 'gpt-4o', name: 'gpt-4o' }] };
  const fresh = profileOf(channel);
  // 2026-12-26：公开模型参数快照 1cjuncs 同步后 gpt-5 命中 GPT-5 (Azure)，contextWindow 为 400000，按最新快照断言。
  assert.equal(fresh.models[0].contextWindow, 400000);
  assert.equal(fresh.models[0].maxTokens, 128000);
  assert.deepEqual(fresh.models[0].input, ['text', 'image']);
  // 当前 models.dev 快照给 GPT-5 (Azure) 的档位是 minimal / low / medium / high。
  assert.deepEqual(Object.keys(fresh.models[0].reasoningEfforts), ['minimal', 'low', 'medium', 'high']);
  assert.equal(fresh.models[1].reasoningEfforts, false);
  const table = require('../lib/mobile/model-meta.js').fullModelMeta().items;
  const offId = Object.keys(table).find((key) => table[key].w?.off === 'none');
  const offProfile = profileOf({ ...channel, models: [{ id: offId, name: offId }] });
  assert.equal(offProfile.models[0].reasoningEfforts.off, 'none');
  const existing = { models: [{ id: 'gpt-5', contextWindow: 100000, maxTokens: 4000, input: ['text'], reasoningEfforts: { off: null, max: 'ultra' }, compat: { thinkingFormat: 'deepseek' } }] };
  const edited = profileOf({ ...channel, models: [{ id: 'gpt-5', name: 'new name', contextWindow: 999999, maxTokens: 99999, vision: true }, channel.models[1]] }, existing);
  assert.equal(edited.models[0].contextWindow, 100000);
  assert.equal(edited.models[0].maxTokens, 4000);
  assert.deepEqual(edited.models[0].input, ['text']);
  assert.deepEqual(edited.models[0].reasoningEfforts, { off: null, max: 'ultra' });
  assert.deepEqual(edited.models[0].compat, existing.models[0].compat);
});

test('公开资料没有输出上限的小窗口模型不会套用更大的通用输出上限', () => {
  const table = require('../lib/mobile/model-meta.js').fullModelMeta().items;
  const id = Object.keys(table).find((key) => table[key].c > 1 && table[key].c <= 32768 && table[key].m === undefined);
  assert.ok(id);
  const profile = profileOf({ id: 'x', name: 'X', protocol: 'openai-completions', baseUrl: 'https://a', models: [{ id, name: id }] });
  assert.ok(profile.models[0].maxTokens < profile.models[0].contextWindow);
});

test('纯函数：id 生成 / 凭据引用 / 回退候选与桌面端同一口径', () => {
  assert.equal(providerIdOf('我的 网关 / A', new Set()), 'a');
  assert.equal(providerIdOf('gw', new Set(['gw'])), 'gw-2');
  assert.equal(providerIdOf('2024 gw', new Set()), 'route-2024-gw');
  assert.equal(credentialRefOf('my-gw'), 'OFM_MY_GW_KEY');
  assert.deepEqual(discoverCandidates('https://a.example.com', 'openai-completions'), ['https://a.example.com', 'https://a.example.com/v1']);
  assert.deepEqual(discoverCandidates('https://a.example.com/custom/v1', 'openai-completions'), ['https://a.example.com/custom/v1']);
  assert.deepEqual(discoverCandidates('https://a.example.com', 'anthropic-messages'), ['https://a.example.com']);
  assert.equal(profileOf({ id: 'x', name: 'X', protocol: 'anthropic-messages', baseUrl: 'https://a', models: [{ id: 'm', name: 'm', contextWindow: 1, maxTokens: 2, vision: true }] }).models[0].input[1], 'image');
  // 编辑基底：同一条模型的能力字段不会被缺省值覆盖，不认识的字段原样带回。
  const merged = profileOf(
    { id: 'x', name: 'X', protocol: 'openai-completions', baseUrl: 'https://a', models: [{ id: 'm', name: 'm' }] },
    { displayName: 'old', api: 'openai-completions', baseURL: 'https://old', headers: { a: 'b' }, models: [{ id: 'm', name: 'old', contextWindow: 7, reasoningEfforts: false }] },
  );
  assert.equal(merged.models[0].contextWindow, 7);
  assert.equal(merged.models[0].reasoningEfforts, false);
  assert.deepEqual(merged.headers, { a: 'b' });
});
