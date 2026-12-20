// 覆盖宿主安全更新、版本列表和恢复结果；更新不得退回裸卸载再安装。
'use strict';

/**
 * 移动端「插件管理」（装 / 启用 / 升级这台电脑上的 DSH 插件）的透传契约。
 *
 * 这一层不自己跑包管理器：全部转发给宿主的 `pluginManager` 服务（桌面端 设置 → 插件
 * 那个页面背后的同一个服务）。所以钉的是五件事：
 *  1. **args 键名与宿主 descriptor 逐字一致** —— 多一个少一个宿主都回 arguments-invalid，
 *     而这类失败在手机上只表现成「点了没反应」；
 *  2. **承载 App 连接的那个包不给停用 / 卸载**，而且不卸这条得在调网关**之前**拒掉，
 *     不能先打一发再拦；卸载另有两条闸：宿主说 `removable:false` 的不给卸、没装上的不给卸
 *     （2026-11-11 用户要求加卸载，判据仍以宿主清单为准，插件侧不另立白名单）；
 *  3. 装 / 升都是**异步任务**：立即回 202 + requestId，进度另开一条轮询；失败要落进
 *     那条记录里，不能吞掉；
 *  4. 用户明确要求更新交给宿主 updateBundle；版本、兼容性与失败恢复均由宿主负责，
 *     缺少安全更新能力时拒绝，不能自行退回卸载再装；
 *  5. 安装时可以指定 npm 源：源清单三格都清洗，`registry` 只有真给了才放进
 *     `options`（不传 = 跟随宿主自己配置的那个，空串不能代替）。
 *
 * 本测试驱动真实的 handler（不是转写实现）。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { Readable } = require('node:stream');

const {
  handlePluginMarket,
  handlePluginMarketRegistries,
  handlePluginMarketVersions,
  handlePluginMarketInspect,
  handlePluginMarketInstall,
  handlePluginMarketUpdate,
  handlePluginMarketProgress,
  handlePluginMarketCancel,
  handlePluginMarketEnabled,
  handlePluginMarketDetail,
  handlePluginMarketRemove,
  normalizeBundle,
  operationView,
  updateTargetOf,
  SELF_NAME,
} = require('../lib/mobile/plugin-market.js');

const ROOT = path.join(__dirname, '..');
const readSource = (relative) => {
  try { return fs.readFileSync(path.join(ROOT, relative), 'utf8'); } catch { return ''; }
};

// ---------------------------------------------------------------------------
// 假宿主：记录每一次网关调用，按 endpoint 给假实现
// ---------------------------------------------------------------------------

function makeGateway(impl = {}) {
  const calls = [];
  return {
    calls,
    async invoke(request) {
      calls.push(request);
      const key = `${request.namespace}/${request.method}`;
      const fn = impl[key];
      if (fn) return fn(request);
      return [];
    },
  };
}

function makeCtx(gateway) {
  return { get: (name) => (name === 'typertGateway' ? gateway : undefined) };
}

/** POST 走 `req.body`（守卫解包之后就是它）；GET 只需要 url。 */
function makeReq(body, url = '/api/mobile/v1/plugin/market') {
  const req = Readable.from([]);
  req.headers = {};
  req.url = url;
  if (body !== undefined) req.body = body;
  return req;
}

function makeRes() {
  const res = { status: null, body: null };
  res.writeHead = (status) => { res.status = status; };
  res.end = (payload) => { res.body = JSON.parse(payload); };
  return res;
}

const bundle = (over = {}) => ({
  name: 'some-plugin',
  official: false,
  availability: 'profile',
  version: '1.2.3',
  enabled: true,
  installed: true,
  removable: true,
  optional: false,
  source: '^1.2.0',
  rows: [{ rowId: 'main', moduleName: 'some-plugin' }],
  overrides: [],
  ...over,
});

/** 等一次后台任务落到 done（install/update 是 fire-and-forget 的）。 */
async function settle(task, timeoutMs = 2000) {
  const started = Date.now();
  while (task.state === 'running') {
    if (Date.now() - started > timeoutMs) throw new Error('后台任务没有在时限内结束');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return task;
}

// ---------------------------------------------------------------------------
// 清单：削成手机要的形状
// ---------------------------------------------------------------------------

test('清单按宿主给出的行投影：显示名 / 来源 / 行数 / 官方目标版本 / 自己的保护位', async () => {
  const gateway = makeGateway({
    'pluginManager/listBundles': () => ([
      bundle({
        name: 'dsh-devmap',
        meta: { title: { en: 'Dev map', 'zh-Hans': '开发地图' }, description: '读到代码地图' },
        description: 'map',
      }),
      bundle({ name: SELF_NAME, source: 'file:dsh-mobile-plugin.tgz', version: '0.3.2' }),
      bundle({ name: 'official-x', official: true, installed: false, enabled: false, source: undefined, installTarget: { spec: 'official-x@0.9.0', version: '0.9.0' }, removable: false }),
      { nonsense: true },
    ]),
  });
  const res = makeRes();
  await handlePluginMarket(makeCtx(gateway), makeReq(undefined), res);

  assert.equal(res.status, 200);
  assert.equal(res.body.bundles.length, 3, '没有包名的行必须丢掉');
  const [first, self, official] = res.body.bundles;
  assert.equal(first.title['zh-Hans'], '开发地图', '多语言显示名原样转给 App，由它按语言挑一份');
  assert.equal(first.description, '读到代码地图');
  assert.equal(first.rowCount, 1);
  assert.equal(first.protectedSelf, false);
  assert.equal(self.protectedSelf, true, '承载手机连接的自己要被标出来');
  assert.equal(official.installTarget.spec, 'official-x@0.9.0');
  assert.equal(official.installed, false);
});

// 2026-12-20：列表页只要名字与是否已装；brief=1 不再搬图标（data URL 上限 40KB）与描述。
test('brief=1 不带图标 / 标题 / 描述，名字与已装状态照旧', async () => {
  const gateway = makeGateway({
    'pluginManager/listBundles': () => ([
      bundle({
        name: 'with-icon',
        meta: { icon: 'data:image/png;base64,AAAA', title: { en: 'With icon' }, description: '一整段描述' },
        installed: true,
      }),
    ]),
  });
  const res = makeRes();
  await handlePluginMarket(makeCtx(gateway), makeReq(undefined, '/api/mobile/v1/plugin/market?brief=1'), res);
  assert.equal(res.status, 200);
  const [item] = res.body.bundles;
  assert.equal(item.name, 'with-icon');
  assert.equal(item.installed, true, '已装状态必须保留：列表按它标「已装」');
  assert.equal(item.icon, null);
  assert.equal(item.title, null);
  assert.equal(item.description, null);
});

test('宿主没有插件管理器时回 503 + plugin-market-unavailable（老版本不该被说成加载失败）', async () => {
  const res = makeRes();
  await handlePluginMarket({ get: () => null }, makeReq(undefined), res);
  assert.equal(res.status, 503);
  assert.equal(res.body.error.code, 'plugin-market-unavailable');
});

/** 网关自己抛的「服务没装」也要收敛成同一个码。 */
test('网关报服务不存在时同样收敛成 plugin-market-unavailable', async () => {
  const gateway = {
    async invoke() { throw Object.assign(new Error('no such service'), { code: 'gateway/invocation-unavailable' }); },
  };
  const res = makeRes();
  await handlePluginMarket(makeCtx(gateway), makeReq(undefined), res);
  assert.equal(res.status, 503);
  assert.equal(res.body.error.code, 'plugin-market-unavailable');
});

// ---------------------------------------------------------------------------
// 自己：只可更新，不可停用
// ---------------------------------------------------------------------------

test('停用自己拒绝；启用自己则照常转给宿主', async () => {
  const gateway = makeGateway({ 'pluginManager/setBundleEnabled': () => ({ changed: true, application: 'applied', stage: 'enable', target: SELF_NAME }) });
  const denied = makeRes();
  await handlePluginMarketEnabled(makeCtx(gateway), makeReq({ name: SELF_NAME, enabled: false }), denied);
  assert.equal(denied.status, 403);
  assert.equal(gateway.calls.length, 0);

  const allowed = makeRes();
  await handlePluginMarketEnabled(makeCtx(gateway), makeReq({ name: SELF_NAME, enabled: true }), allowed);
  assert.equal(allowed.status, 200);
  assert.deepEqual(gateway.calls[0].args, { name: SELF_NAME, enabled: true });
});

// ---------------------------------------------------------------------------
// npm 源：安装时能选一个
// ---------------------------------------------------------------------------

test('registries：三格清洗后原样透出（空串 / 非字符串 / 超长 / 非数组都收口）', async () => {
  const gateway = makeGateway({
    'pluginManager/registries': (request) => {
      assert.deepEqual(request.args, {}, 'registries 不带参数');
      return {
        registry: '  https://registry.npmmirror.com/  ',
        fallbackRegistries: [
          'https://registry.npmjs.org/',
          '',
          '   ',
          42,
          null,
          'https://registry.yarnpkg.com/',
          'x'.repeat(400),
        ],
        resolved: 'https://registry.npmmirror.com/',
      };
    },
  });
  const res = makeRes();
  await handlePluginMarketRegistries(makeCtx(gateway), makeReq(undefined), res);
  assert.equal(res.status, 200);
  assert.equal(res.body.registry, 'https://registry.npmmirror.com/', '前后空白要削掉');
  assert.deepEqual(res.body.fallbackRegistries, [
    'https://registry.npmjs.org/',
    'https://registry.yarnpkg.com/',
    'x'.repeat(300),
  ], '脏项丢掉，长的截 300');
  assert.equal(res.body.resolved, 'https://registry.npmmirror.com/');
});

test('registries：主源 / 解析结果读不到就给 null，备用源不是数组就当没有', async () => {
  const res = makeRes();
  await handlePluginMarketRegistries(makeCtx(makeGateway({
    'pluginManager/registries': () => ({ registry: null, fallbackRegistries: 'https://registry.npmjs.org/', resolved: 7 }),
  })), makeReq(undefined), res);
  assert.equal(res.status, 200);
  assert.equal(res.body.registry, null);
  assert.deepEqual(res.body.fallbackRegistries, []);
  assert.equal(res.body.resolved, null, '非字符串的解析结果不能编成 "7"');
});

test('registries：备用源最多留 20 条', async () => {
  const many = Array.from({ length: 30 }, (_, i) => `https://registry-${i}.example.com/`);
  const res = makeRes();
  await handlePluginMarketRegistries(makeCtx(makeGateway({
    'pluginManager/registries': () => ({ registry: null, fallbackRegistries: many, resolved: null }),
  })), makeReq(undefined), res);
  assert.equal(res.body.fallbackRegistries.length, 20);
  assert.equal(res.body.fallbackRegistries[19], many[19], '按顺序留前 20 条');
});

test('versions：listed/refused 结果与兼容性信息原样收敛', async () => {
  const gateway = makeGateway({
    'pluginManager/listVersions': (request) => {
      assert.deepEqual(request.args, { name: 'dsh-foo', options: { registry: 'https://registry.npmjs.org/' } });
      return { status: 'listed', installed: '1.2.3', registry: 'https://registry.npmjs.org/', omitted: 2,
        attempts: [{ registry: 'https://registry.npmjs.org/' }],
        versions: [{ version: '1.3.0', tags: ['latest'], prerelease: false, bundle: true, publishedAt: '2026-11-20T00:00:00.000Z', incompatible: { name: 'dsh-foo', version: '1.3.0', runtimeVersion: '0.2.2-rc.5', requirements: { 'engines.dsh': '>=0.3.0' } } }] };
    },
  });
  const res = makeRes();
  await handlePluginMarketVersions(makeCtx(gateway), makeReq(undefined, '/api/mobile/v1/plugin/market/versions?name=dsh-foo&registry=https%3A%2F%2Fregistry.npmjs.org%2F'), res);
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'listed');
  assert.equal(res.body.versions[0].incompatible.requirements['engines.dsh'], '>=0.3.0');
  const refused = makeRes();
  await handlePluginMarketVersions(makeCtx(makeGateway({ 'pluginManager/listVersions': () => ({ status: 'refused', problem: 'not-updatable', reason: 'git', attempts: [] }) })), makeReq(undefined, '/api/mobile/v1/plugin/market/versions?name=dsh-foo'), refused);
  assert.deepEqual(refused.body, { ok: true, name: 'dsh-foo', status: 'refused', problem: 'not-updatable', reason: 'git', attempts: [] });
});

test('registries：宿主没有插件管理器时与别的 handler 同一个码', async () => {
  const res = makeRes();
  await handlePluginMarketRegistries({ get: () => null }, makeReq(undefined), res);
  assert.equal(res.status, 503);
  assert.equal(res.body.error.code, 'plugin-market-unavailable');
});

// ---------------------------------------------------------------------------
// 装：先读一下，再异步装
// ---------------------------------------------------------------------------

test('读一下：accepted 与 refused 两种形状都原样透出（含问过哪些注册表）', async () => {
  const accepted = makeRes();
  await handlePluginMarketInspect(makeCtx(makeGateway({
    'pluginManager/inspect': (request) => {
      assert.deepEqual(request.args, { spec: 'dsh-foo' }, 'inspect 的参数就是 spec 一个键');
      return { status: 'accepted', kind: 'registry', name: 'dsh-foo', version: '1.0.0', description: 'foo', bundle: true, registry: 'https://registry.npmjs.org/' };
    },
  })), makeReq({ spec: 'dsh-foo' }), accepted);
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.accepted, true);
  assert.equal(accepted.body.name, 'dsh-foo');

  const refused = makeRes();
  await handlePluginMarketInspect(makeCtx(makeGateway({
    'pluginManager/inspect': () => ({ status: 'refused', problem: 'not-found', reason: '404', registries: ['https://registry.npmjs.org/'] }),
  })), makeReq({ spec: 'dsh-nope' }), refused);
  assert.equal(refused.status, 200);
  assert.equal(refused.body.accepted, false);
  assert.equal(refused.body.problem, 'not-found');
  assert.deepEqual(refused.body.registries, ['https://registry.npmjs.org/']);
});

test('读一下缺 spec → 400，不打网关', async () => {
  const gateway = makeGateway();
  const res = makeRes();
  await handlePluginMarketInspect(makeCtx(gateway), makeReq({ spec: '   ' }), res);
  assert.equal(res.status, 400);
  assert.equal(gateway.calls.length, 0);
});

test('装：立即回 202 + requestId，任务后台跑完写进进度记录', async () => {
  const gateway = makeGateway({
    'pluginManager/installBundle': (request) => {
      assert.equal(request.args.spec, 'dsh-foo@1.2.0');
      assert.deepEqual(request.args.options, { requestId: 'req-1', enabled: true }, 'enabled 默认开，requestId 是宿主取消时认的那一个');
      return { changed: true, application: 'applied', stage: 'install', target: 'dsh-foo', version: '1.2.0' };
    },
  });
  const res = makeRes();
  await handlePluginMarketInstall(makeCtx(gateway), makeReq({ spec: 'dsh-foo@1.2.0', requestId: 'req-1' }), res);
  assert.equal(res.status, 202);
  assert.equal(res.body.requestId, 'req-1');

  const task = await settle(require('../lib/mobile/plugin-market.js').tasks.get('req-1'));
  assert.equal(task.result.ok, true);
  assert.equal(task.result.operation.application, 'applied');
  assert.equal(task.result.operation.version, '1.2.0');

  const progress = makeRes();
  await handlePluginMarketProgress(makeCtx(gateway), makeReq(undefined, '/api/mobile/v1/plugin/market/progress?requestId=req-1'), progress);
  assert.equal(progress.body.state, 'done');
  assert.equal(progress.body.result.ok, true);
});

test('装：approvedBuilds（允许依赖脚本那次重试）原样透传', async () => {
  const gateway = makeGateway({
    'pluginManager/installBundle': (request) => {
      assert.deepEqual(request.args.options.approvedBuilds, ['esbuild', 'sharp']);
      return { changed: true, application: 'applied', stage: 'install', target: 'dsh-foo' };
    },
  });
  const res = makeRes();
  await handlePluginMarketInstall(makeCtx(gateway), makeReq({ spec: 'dsh-foo', requestId: 'req-builds', approvedBuilds: ['esbuild', 'sharp', 42] }), res);
  assert.equal(res.status, 202);
  await settle(require('../lib/mobile/plugin-market.js').tasks.get('req-builds'));
});

test('装：给了 npm 源就逐字放进 options.registry', async () => {
  let seenOptions = null;
  const gateway = makeGateway({
    'pluginManager/installBundle': (request) => {
      seenOptions = request.args.options;
      return { changed: true, application: 'applied', stage: 'install', target: 'dsh-foo' };
    },
  });
  const res = makeRes();
  await handlePluginMarketInstall(makeCtx(gateway), makeReq({
    spec: 'dsh-foo',
    requestId: 'req-registry',
    registry: '  https://registry.npmmirror.com/  ',
  }), res);
  assert.equal(res.status, 202);
  await settle(require('../lib/mobile/plugin-market.js').tasks.get('req-registry'));
  assert.deepEqual(seenOptions, { requestId: 'req-registry', enabled: true, registry: 'https://registry.npmmirror.com/' });
});

test('装：没给 npm 源时 options 里连这个键都没有（空着不等于「跟随宿主配置」）', async () => {
  for (const [requestId, registry] of [['req-no-registry', undefined], ['req-null-registry', null], ['req-blank-registry', '   ']]) {
    let seenOptions = null;
    const gateway = makeGateway({
      'pluginManager/installBundle': (request) => {
        seenOptions = request.args.options;
        return { changed: true, application: 'applied', stage: 'install', target: 'dsh-foo' };
      },
    });
    const res = makeRes();
    await handlePluginMarketInstall(makeCtx(gateway), makeReq({ spec: 'dsh-foo', requestId, registry }), res);
    assert.equal(res.status, 202);
    await settle(require('../lib/mobile/plugin-market.js').tasks.get(requestId));
    assert.deepEqual(seenOptions, { requestId, enabled: true });
    assert.equal(Object.prototype.hasOwnProperty.call(seenOptions, 'registry'), false, `${requestId}: 不传就不该有 registry 这个键`);
  }
});

test('装：registry 类型不对或太长 → 400，不建任务也不打网关', async () => {
  for (const registry of [42, { url: 'https://registry.npmjs.org/' }, ['https://registry.npmjs.org/'], 'https://x/'.repeat(40)]) {
    const gateway = makeGateway();
    const res = makeRes();
    await handlePluginMarketInstall(makeCtx(gateway), makeReq({ spec: 'dsh-foo', requestId: 'req-bad-registry', registry }), res);
    assert.equal(res.status, 400, `${JSON.stringify(registry).slice(0, 40)} 该被拒`);
    assert.equal(res.body.error.code, 'bad-request');
    assert.equal(gateway.calls.length, 0, '脏值不该先打一发再拦');
    assert.equal(require('../lib/mobile/plugin-market.js').tasks.has('req-bad-registry'), false);
  }
});

test('装失败：失败也落进那条记录（手机否则只能干等到超时）', async () => {
  const gateway = { async invoke(request) {
    if (request.method === 'installBundle') throw Object.assign(new Error('pnpm 挂了'), { code: 'operation-error' });
    return [];
  } };
  const res = makeRes();
  await handlePluginMarketInstall(makeCtx(gateway), makeReq({ spec: 'dsh-foo', requestId: 'req-fail' }), res);
  const task = await settle(require('../lib/mobile/plugin-market.js').tasks.get('req-fail'));
  assert.equal(task.result.ok, false);
  assert.equal(task.result.error.code, 'operation-error');
});

test('进度：没有这条记录（宿主重启过）就如实说 unknown，不编一个结果', async () => {
  const res = makeRes();
  await handlePluginMarketProgress(makeCtx(makeGateway()), makeReq(undefined, '/api/mobile/v1/plugin/market/progress?requestId=nope'), res);
  assert.equal(res.status, 200);
  assert.equal(res.body.state, 'unknown');
});

test('取消：转成 cancelInstall，状态原样回来（too-late 也有）', async () => {
  const seen = [];
  const gateway = makeGateway({
    'pluginManager/cancelInstall': (request) => {
      seen.push(request.args);
      return { status: 'too-late' };
    },
  });
  const res = makeRes();
  await handlePluginMarketCancel(makeCtx(gateway), makeReq({ requestId: 'req-1' }), res);
  assert.deepEqual(seen[0], { requestId: 'req-1' });
  assert.equal(res.body.status, 'too-late');
});

// ---------------------------------------------------------------------------
// 升级：由宿主安全替换并恢复
// ---------------------------------------------------------------------------

test('升级资格只听宿主 update/updatable，自己和无安全更新能力的包拒绝', () => {
  assert.equal(normalizeBundle(bundle({ update: 'registry' })).safeUpdate, true);
  assert.equal(normalizeBundle(bundle({ updatable: true })).update, 'registry');
  assert.deepEqual(updateTargetOf(normalizeBundle(bundle({ update: 'registry' })), '1.3.0'), { version: '1.3.0', registry: null });
  assert.ok(updateTargetOf(normalizeBundle(bundle()), '1.3.0').problem);
  assert.ok(updateTargetOf(normalizeBundle(bundle({ name: SELF_NAME, update: 'registry' })), '1.3.0').problem);
});

test('升级只调用 updateBundle，保留宿主结果和恢复旧版回执', async () => {
  const gateway = makeGateway({
    'pluginManager/listBundles': () => [bundle({ name: 'dsh-foo', update: 'registry' })],
    'pluginManager/updateBundle': (request) => {
      assert.deepEqual(request.args, { name: 'dsh-foo', version: '1.3.0', options: { requestId: 'up-1', registry: 'https://registry.npmjs.org/' } });
      return { from: '1.2.3', to: '1.3.0', step: 'install',
        result: { changed: true, application: 'failed', stage: 'install', target: 'dsh-foo', error: { code: 'unexpected-package', diagnostic: 'wrong package' } },
        restore: { changed: true, application: 'applied', stage: 'install', target: 'dsh-foo', version: '1.2.3' } };
    },
  });
  const res = makeRes();
  await handlePluginMarketUpdate(makeCtx(gateway), makeReq({ name: 'dsh-foo', version: '1.3.0', registry: 'https://registry.npmjs.org/', requestId: 'up-1' }), res);
  assert.equal(res.status, 202);
  const task = await settle(require('../lib/mobile/plugin-market.js').tasks.get('up-1'));
  assert.equal(task.result.operation.error.code, 'unexpected-package');
  assert.equal(task.result.update.restore.version, '1.2.3');
  assert.equal(task.result.update.restore.application, 'applied');
  assert.deepEqual(gateway.calls.map((call) => call.method), ['listBundles', 'updateBundle']);
});

test('升级进度使用宿主 update-state.step，恢复失败与未知结果都不伪装成功', async () => {
  let emit, finish, disposed = false;
  const gateway = makeGateway({
    'pluginManager/listBundles': () => [bundle({ update: 'registry' })],
    'pluginManager/updateBundle': () => new Promise((resolve) => { finish = resolve; }),
  });
  const ctx = makeCtx(gateway);
  ctx.on = (event, callback) => { assert.equal(event, 'plugin-manager/update-state'); emit = callback; return () => { disposed = true; }; };
  const res = makeRes();
  await handlePluginMarketUpdate(ctx, makeReq({ name: 'some-plugin', version: '1.3.0', requestId: 'up-progress' }), res);
  for (const step of ['checking', 'removing', 'installing', 'restoring']) {
    emit({ requestId: 'unrelated', step: 'checking' });
    emit({ requestId: 'up-progress', step });
    const progress = makeRes();
    await handlePluginMarketProgress(ctx, makeReq(undefined, '/api/mobile/v1/plugin/market/progress?requestId=up-progress'), progress);
    assert.equal(progress.body.phase, step);
  }
  finish({ from: '1.2.3', to: '1.3.0', step: 'install', result: { application: 'cancelled' }, restore: { application: 'failed', error: { code: 'operation-error', diagnostic: 'restore failed' } } });
  const task = await settle(require('../lib/mobile/plugin-market.js').tasks.get('up-progress'));
  assert.equal(task.result.operation.application, 'cancelled');
  assert.equal(task.result.update.restore.error.message, 'restore failed');
  assert.equal(disposed, true);
});

test('变异证明：移除恢复回执后同一行为断言会失败', async () => {
  const source = readSource('lib/mobile/plugin-market.js');
  const changed = source.replace('const restore = operationView(value.restore);', 'const restore = null;');
  assert.notEqual(changed, source);
  const mod = { exports: {} };
  const localRequire = require('node:module').createRequire(path.join(ROOT, 'lib/mobile/plugin-market.js'));
  new Function('require', 'module', 'exports', changed)(localRequire, mod, mod.exports);
  const gateway = makeGateway({
    'pluginManager/listBundles': () => [bundle({ update: 'registry' })],
    'pluginManager/updateBundle': () => ({ from: '1.2.3', to: '1.3.0', step: 'install', result: { application: 'failed' }, restore: { application: 'applied' } }),
  });
  await mod.exports.handlePluginMarketUpdate(makeCtx(gateway), makeReq({ name: 'some-plugin', version: '1.3.0', requestId: 'mutant-restore' }), makeRes());
  const task = await settle(mod.exports.tasks.get('mutant-restore'));
  assert.throws(() => assert.equal(task.result.update.restore?.application, 'applied'));
});

test('升级：宿主缺安全更新接口不退回卸载安装，Git spec 原样交宿主校验', async () => {
  const gateway = makeGateway({
    'pluginManager/listBundles': () => [bundle({ name: 'dsh-foo', update: 'git' })],
    'pluginManager/updateBundle': (request) => {
      assert.equal(request.args.options.spec, 'github:owner/repo#0123456789012345678901234567890123456789');
      throw Object.assign(new Error('missing'), { code: 'gateway/invocation-unavailable' });
    },
  });
  const res = makeRes();
  await handlePluginMarketUpdate(makeCtx(gateway), makeReq({ name: 'dsh-foo', version: '1.3.0', spec: 'github:owner/repo#0123456789012345678901234567890123456789', requestId: 'up-2' }), res);
  const task = await settle(require('../lib/mobile/plugin-market.js').tasks.get('up-2'));
  assert.equal(task.result.error.code, 'plugin-market-unavailable');
  assert.equal(gateway.calls.filter((call) => ['removeBundle', 'installBundle'].includes(call.method)).length, 0);
});

test('升级一个本地来源的插件：明确回 no-update-target，不打网关', async () => {
  const gateway = makeGateway({ 'pluginManager/listBundles': () => [bundle({ name: 'local-x', source: 'file:local-x.tgz' })] });
  const res = makeRes();
  await handlePluginMarketUpdate(makeCtx(gateway), makeReq({ name: 'local-x', version: '1.3.0' }), res);
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'no-update-target');
  assert.equal(gateway.calls.filter((call) => call.method !== 'listBundles').length, 0);
});

// ---------------------------------------------------------------------------
// 卸载（2026-11-11 加）：只听宿主的 removable
// ---------------------------------------------------------------------------

test('卸载：可卸的包转给 removeBundle，立即回 202 + requestId', async () => {
  const gateway = makeGateway({
    'pluginManager/listBundles': () => [bundle({ name: 'dsh-foo', removable: true })],
    'pluginManager/removeBundle': () => ({ changed: true, application: 'applied', stage: 'remove', target: 'dsh-foo' }),
  });
  const res = makeRes();
  await handlePluginMarketRemove(makeCtx(gateway), makeReq({ name: 'dsh-foo', requestId: 'rm-1' }), res);
  assert.equal(res.status, 202);
  assert.equal(res.body.requestId, 'rm-1');
  const task = await settle(require('../lib/mobile/plugin-market.js').tasks.get('rm-1'));
  assert.equal(task.result.ok, true);
  assert.equal(task.result.operation.application, 'applied');
  const removeCall = gateway.calls.find((call) => call.method === 'removeBundle');
  assert.deepEqual(removeCall.args, { name: 'dsh-foo' }, 'args 键名与宿主 descriptor 逐字一致');
});

test('卸载承载手机连接的那个包：403 self-protected，且一次网关都不打', async () => {
  const gateway = makeGateway();
  const res = makeRes();
  await handlePluginMarketRemove(makeCtx(gateway), makeReq({ name: SELF_NAME }), res);
  assert.equal(res.status, 403);
  assert.equal(res.body.error.code, 'self-protected');
  assert.equal(gateway.calls.length, 0, '要在调网关之前拒掉');
});

test('卸载 DSH 自带 / 安装提供的包：400 not-removable，removeBundle 一次都不打', async () => {
  const gateway = makeGateway({
    'pluginManager/listBundles': () => [bundle({ name: 'official-x', official: true, removable: false })],
  });
  const res = makeRes();
  await handlePluginMarketRemove(makeCtx(gateway), makeReq({ name: 'official-x' }), res);
  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'not-removable');
  assert.equal(gateway.calls.filter((call) => call.method === 'removeBundle').length, 0);
});

test('卸载一个清单里没有的包：404 unknown-plugin', async () => {
  const gateway = makeGateway({ 'pluginManager/listBundles': () => [] });
  const res = makeRes();
  await handlePluginMarketRemove(makeCtx(gateway), makeReq({ name: 'nope' }), res);
  assert.equal(res.status, 404);
  assert.equal(res.body.error.code, 'unknown-plugin');
});

test('卸载失败要落进那条记录里，不能吞掉', async () => {
  const gateway = makeGateway({
    'pluginManager/listBundles': () => [bundle({ name: 'dsh-foo', removable: true })],
    'pluginManager/removeBundle': () => ({ changed: false, application: 'failed', error: { code: 'bundle-in-use' } }),
  });
  const res = makeRes();
  await handlePluginMarketRemove(makeCtx(gateway), makeReq({ name: 'dsh-foo', requestId: 'rm-2' }), res);
  const task = await settle(require('../lib/mobile/plugin-market.js').tasks.get('rm-2'));
  assert.equal(task.result.operation.error.code, 'bundle-in-use');
});

// ---------------------------------------------------------------------------
// 说明文档：Markdown 原样转出
// ---------------------------------------------------------------------------

test('说明文档：宿主给 found 就把 Markdown 原样转出去，不转 HTML', async () => {
  const gateway = makeGateway({
    'pluginManager/readBundleDetail': (request) => ({
      status: 'found',
      origin: 'readme',
      path: 'README.md',
      markdown: `# ${request.args.name}\n\n- 一\n- 二`,
    }),
  });
  const res = makeRes();
  await handlePluginMarketDetail(
    makeCtx(gateway),
    makeReq(undefined, '/api/mobile/v1/plugin/market/detail?name=dsh-foo&language=zh-CN'),
    res,
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'found');
  assert.equal(res.body.origin, 'readme');
  assert.ok(res.body.markdown.includes('# dsh-foo'), 'Markdown 原样过去，由 App 自己渲染');
  assert.ok(!res.body.markdown.includes('<h1'), '不许在插件侧转成 HTML');
  const call = gateway.calls.find((item) => item.method === 'readBundleDetail');
  assert.deepEqual(call.args, { name: 'dsh-foo', language: 'zh-CN' });
});

test('说明文档：宿主回 none 不是错，就报 none', async () => {
  const gateway = makeGateway({ 'pluginManager/readBundleDetail': () => ({ status: 'none' }) });
  const res = makeRes();
  await handlePluginMarketDetail(makeCtx(gateway), makeReq(undefined, '/api/mobile/v1/plugin/market/detail?name=dsh-foo'), res);
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'none');
});

test('说明文档：缺 name 就是 400，不打网关', async () => {
  const gateway = makeGateway();
  const res = makeRes();
  await handlePluginMarketDetail(makeCtx(gateway), makeReq(undefined, '/api/mobile/v1/plugin/market/detail'), res);
  assert.equal(res.status, 400);
  assert.equal(gateway.calls.length, 0);
});

// ---------------------------------------------------------------------------
// 结果投影与接线
// ---------------------------------------------------------------------------

test('动作结果保留已知 application，未知状态明确返回 unknown', () => {
  assert.equal(operationView({ application: 'applied' }).application, 'applied');
  assert.equal(operationView({ application: 'restart-required' }).application, 'restart-required');
  assert.equal(operationView({ application: 'something-new' }).application, 'unknown');
  assert.equal(operationView(null), null);
  const withError = operationView({ application: 'failed', error: { code: 'incompatible-version', diagnostic: '需要 0.3' } });
  assert.equal(withError.error.code, 'incompatible-version');
  assert.equal(withError.error.message, '需要 0.3');
  // 兜底码 operation-error 更要把原文带出来：宿主也有把原因放 message 而不是 diagnostic 的情况。
  const withMessage = operationView({ application: 'failed', error: { code: 'operation-error', message: '宿主说装不了' } });
  assert.equal(withMessage.error.message, '宿主说装不了');
});

test('接线：该有的十条都挂在移动端路由表里', () => {
  const table = readSource('lib/routes/mobile-api.js');
  for (const suffix of [
    '/plugin/market',
    '/plugin/market/registries',
    '/plugin/market/detail',
    '/plugin/market/remove',
    '/plugin/market/inspect',
    '/plugin/market/install',
    '/plugin/market/update',
    '/plugin/market/progress',
    '/plugin/market/cancel',
    '/plugin/market/enabled',
  ]) {
    assert.ok(table.includes(`route('/api/mobile/v1${suffix}'`), `${suffix} 没注册（App 打过去必然 404）`);
  }
  const source = readSource('lib/mobile/plugin-market.js');
  assert.ok(source.includes('handlePluginMarketRemove'), '卸载 handler 要导出来（2026-11-11 起有这个入口）');
  assert.ok(source.includes('handlePluginMarketDetail'), '说明文档那条 handler 要导出来');
});

test('契约：不借道 shell / 不自己跑包管理器（能力面收在 pluginManager 上）', () => {
  const source = readSource('lib/mobile/plugin-market.js').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1');
  for (const forbidden of ['child_process', 'pnpm', 'npm ', 'ctx.shell', 'shell(']) {
    assert.ok(!source.includes(forbidden), `插件管理不该自己做这些事：${forbidden}`);
  }
  assert.ok(source.includes("invoke(ctx, 'pluginManager'"), '唯一实现应该是转给宿主的 pluginManager');
});
