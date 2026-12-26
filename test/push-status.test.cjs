// 2026-12-26：加 since 断言：last* 只代表本次进程启动以来。
// 2026-12-26：独立推送服务新增 targetVia 字段，窄对象断言跟着补这一格。
// 2026-12-26：推送链路只读状态守卫：controlReady、outbox 快照、不触发网络、路由鉴权与诊断段可选。
'use strict';

/**
 * 推送状态（`lib/mobile/push-status.js` 与 `/api/mobile/v1/push/status`）的守卫。
 *
 * 钉住：
 *   1. controlReady 只看 controlTarget 本身 + baseUrl / token / instanceId 四项，缺一项就是否；
 *   2. outbox 的条数 / 最老时间 / 最近错误只从内存快照读，读状态不会顺手发请求或 flush；
 *   3. 路由走和别的移动端路由同一层 guarded，状态不可用 / 序列化不了时回 ok:false，不 500；
 *   4. 诊断包只在调用方给了快照（或本机已有宿主状态）时加那一行，拿不到就静默省略。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { createPushNotifier } = require('../lib/mobile/push-notify.js');
const { createPushOutbox } = require('../lib/mobile/push-outbox.js');
const { getPushStatus } = require('../lib/mobile/push-status.js');
const { registerMobileRoutes } = require('../lib/routes/mobile-api.js');

const READY_TARGET = {
  baseUrl: 'https://control.test/findme',
  token: 'device-token',
  instanceId: 'instance-1',
};

function notifierWithTarget(target) {
  return createPushNotifier({
    controlTarget: () => target,
    retryDelaysMs: [],
  });
}

test('controlReady 四种缺失都判否，四项齐全才为真', () => {
  const missing = [
    ['目标本身为空', null],
    ['缺 baseUrl', { token: READY_TARGET.token, instanceId: READY_TARGET.instanceId }],
    ['缺 token', { baseUrl: READY_TARGET.baseUrl, instanceId: READY_TARGET.instanceId }],
    ['缺 instanceId', { baseUrl: READY_TARGET.baseUrl, token: READY_TARGET.token }],
  ];
  for (const [label, target] of missing) {
    assert.equal(getPushStatus(notifierWithTarget(target)).controlReady, false, `${label} 时不能算就绪`);
  }
  assert.equal(getPushStatus(notifierWithTarget(READY_TARGET)).controlReady, true, '四项齐全才算就绪');

  // 取值器自己抛错按「没就绪」处理：状态路由不能因为读配置把整条请求打崩。
  const throwing = createPushNotifier({
    controlTarget: () => { throw new Error('control state unavailable'); },
    retryDelaysMs: [],
  });
  assert.equal(getPushStatus(throwing).controlReady, false);
});

test('status 带进程起点 since：last* 只代表本次进程启动以来', () => {
  const before = Date.now();
  const notifier = notifierWithTarget(READY_TARGET);
  const after = Date.now();
  const status = getPushStatus(notifier);
  assert.equal(typeof status.since, 'number', 'since 必须随状态一起下发');
  assert.ok(status.since >= before && status.since <= after, 'since 取创建时刻');
  assert.equal(getPushStatus(notifier).since, status.since, '同一进程内起点不变');
});

test('outbox 状态快照：条数、最老入队时间、最近错误都从内存读，成功一发后清掉错误', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const base = Date.now();
  let fail = true;
  const box = createPushOutbox({
    send: async () => (fail ? { ok: false, reason: 'http-503' } : { ok: true }),
    retryDelaysMs: [0],
  });
  box.enqueue({ eventId: 'old:turn:1:failed', payload: { eventId: 'old:turn:1:failed' }, createdAt: base - 2_000 });
  box.enqueue({ eventId: 'new:turn:1:done', payload: { eventId: 'new:turn:1:done' }, createdAt: base - 1_000 });

  assert.deepEqual(box.status(), {
    size: 2,
    oldestAt: base - 2_000,
    lastError: null,
  }, '没发过之前只报队列本身，不编错误');

  await box.flush({ force: true });
  const failed = box.status();
  assert.equal(failed.size, 2, '失败后条目仍留在队列里');
  assert.equal(failed.oldestAt, base - 2_000);
  assert.equal(failed.lastError, 'http-503', '最近一次失败的 reason 要能看见');

  fail = false;
  await box.flush({ force: true });
  assert.deepEqual(box.status(), {
    size: 0,
    oldestAt: null,
    lastError: null,
  }, '补发成功之后队列清空，错误也不再挂着');
});

test('读状态不触发网络：status 只更新读数，不发请求、不 flush 队列', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async () => {
    calls.push(1);
    return { ok: true };
  });
  const notifier = notifierWithTarget(READY_TARGET);
  notifier.outbox.enqueue({ eventId: 'queued:turn:1:failed', payload: { eventId: 'queued:turn:1:failed' } });

  const status = getPushStatus(notifier);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(calls.length, 0, '看一眼状态不能变成一次发送');
  assert.equal(status.controlReady, true);
  assert.equal(status.outbox.size, 1);
  assert.equal(status.lastAttemptAt, null, '没有发过请求就没有尝试时间');
  assert.equal(status.lastSuccessAt, null);
  assert.equal(status.lastFailureAt, null);
  assert.equal(status.lastFailureReason, null);
  assert.equal(notifier.outbox.size(), 1, 'status 不许 prune / flush 队列');
});

test('真实发送的尝试 / 成功 / 失败时间都记下来；目标没就绪只记失败、不假装发过请求', async (t) => {
  let attempt = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    attempt += 1;
    return attempt === 1 ? { ok: false, status: 503 } : { ok: true };
  });
  t.mock.method(console, 'warn', () => {});
  const notifier = createPushNotifier({
    controlTarget: () => READY_TARGET,
    retryDelaysMs: [0],
  });
  await notifier.notifyInteraction('session-status', {
    type: 'approval/requested',
    rpcId: 'rpc-status',
    approvalId: 'a-status',
  });
  const status = getPushStatus(notifier);
  assert.equal(typeof status.lastAttemptAt, 'number', '真发过请求就要有尝试时间');
  assert.equal(typeof status.lastSuccessAt, 'number', '第二次成功要记下来');
  assert.equal(typeof status.lastFailureAt, 'number', '第一次失败也要留时间');
  assert.equal(status.lastFailureReason, 'http-503');

  const offline = notifierWithTarget(null);
  await offline.notifyInteraction('session-offline', {
    type: 'approval/requested',
    rpcId: 'rpc-offline',
    approvalId: 'a-offline',
  });
  const offlineStatus = getPushStatus(offline);
  assert.equal(offlineStatus.lastAttemptAt, null, '目标没就绪时没有真的发请求');
  assert.equal(typeof offlineStatus.lastFailureAt, 'number');
  assert.equal(offlineStatus.lastFailureReason, 'target-not-ready');
});

test('getPushStatus 把坏形状收成可序列化的窄对象，读不到就回 null', () => {
  assert.equal(getPushStatus(null), null);
  assert.equal(getPushStatus(() => { throw new Error('boom'); }), null);
  assert.deepEqual(getPushStatus({
    since: Number.NaN,
    controlReady: 'yes',
    outbox: { size: -3, oldestAt: Number.NaN, lastError: '  ' },
    lastAttemptAt: Infinity,
    lastSuccessAt: -1,
    lastFailureAt: 'yesterday',
    lastFailureReason: '   ',
  }), {
    since: null,
    controlReady: false,
    targetVia: null,
    outbox: { size: 0, oldestAt: null, lastError: null },
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastFailureAt: null,
    lastFailureReason: null,
  });
});

function fakeRes() {
  const res = {
    req: { headers: {} },
    status: 0,
    raw: '',
    headersSent: false,
    writableEnded: false,
  };
  res.writeHead = (status, headers) => {
    res.status = status;
    res.headers = headers;
    res.headersSent = true;
  };
  res.setHeader = () => {};
  res.write = () => true;
  res.end = (chunk) => {
    res.raw = String(chunk == null ? '' : chunk);
    res.writableEnded = true;
  };
  return res;
}

/** 装一次路由表，取出 /push/status；guarded 打个标记，便于核对它确实经过了鉴权层。 */
function mountPushStatusRoute(pushStatus) {
  const routes = [];
  const guarded = (handler) => {
    const wrapped = (ctx, req, res) => handler(ctx, req, res);
    wrapped.guarded = true;
    return wrapped;
  };
  registerMobileRoutes({
    registerRoute: (route) => routes.push(route),
    registerUpgradeRoute: () => {},
    guarded,
    state: {},
    hostMetadata: () => ({}),
    getSidecarSnapshot: () => ({}),
    safeLanCandidates: () => [],
    safeIpv6Candidates: () => [],
    lanPortInUse: () => 0,
    preview: { handleUpgrade() {} },
    core: {},
    pairingApproval: null,
    pushStatus,
  });
  const route = routes.find((item) => item.path === '/api/mobile/v1/push/status');
  assert.ok(route, '没装出 /api/mobile/v1/push/status');
  return route;
}

test('路由注册与鉴权接线：走 guarded、声明匿名、GET 回status', async () => {
  const expected = {
    since: 1_765_000_000_000,
    controlReady: true,
    targetVia: null,
    outbox: { size: 2, oldestAt: 1_765_000_000_000, lastError: 'http-503' },
    lastAttemptAt: 1_765_000_000_100,
    lastSuccessAt: 1_765_000_000_000,
    lastFailureAt: 1_765_000_000_100,
    lastFailureReason: 'http-503',
  };
  const route = mountPushStatusRoute(() => expected);
  assert.equal(route.auth, 'anonymous', '移动端路由要按宿主层的匿名约定登记，鉴权交给 guarded');
  assert.equal(route.handler.innerHandler?.guarded, true, 'handler 必须经过 guarded，不能裸奔');

  const res = fakeRes();
  await route.handler({}, { method: 'GET', headers: {} }, res);
  assert.equal(res.status, 200);
  assert.deepEqual(JSON.parse(res.raw), { ok: true, ...expected });
});

test('状态不可用 / 序列化不了回 ok:false，不把诊断路由打成 500', async () => {
  const cases = [
    ['没装配', undefined],
    ['取值器抛错', () => { throw new Error('status unavailable'); }],
    ['形状不对', () => 42],
    ['字段读的时候炸', { get controlReady() { throw new Error('boom'); } }],
  ];
  for (const [label, pushStatus] of cases) {
    const route = mountPushStatusRoute(pushStatus);
    const res = fakeRes();
    await route.handler({}, { method: 'GET', headers: {} }, res);
    assert.equal(res.status, 200, `${label} 也要回 200`);
    assert.deepEqual(JSON.parse(res.raw), { ok: false, error: 'push-status-unavailable' }, label);
  }
});

test('GET 之外的 method 回 405，不误触状态读取', async () => {
  const route = mountPushStatusRoute(() => READY_TARGET);
  const res = fakeRes();
  await route.handler({}, { method: 'POST', headers: {} }, res);
  assert.equal(res.status, 405);
  assert.deepEqual(JSON.parse(res.raw), { ok: false, error: 'method-not-allowed' });
});

test('诊断段可选：有快照才输出 push 行，服务层不为了它联网', () => {
  const root = path.join(__dirname, '..', '..');
  // CI 单独检出公开仓时没有主仓 app/，跨仓对账由主仓 release:check 负责（同 aliyun-oauth 用例）。
  if (!fs.existsSync(path.join(root, 'app', 'src', 'utils', 'diagnosticBundle.ts'))) return;
  const util = fs.readFileSync(path.join(root, 'app', 'src', 'utils', 'diagnosticBundle.ts'), 'utf8');
  const service = fs.readFileSync(path.join(root, 'app', 'src', 'services', 'diagnostic-bundle.ts'), 'utf8');
  const appPaths = fs.readFileSync(path.join(root, 'app', 'src', 'services', 'viewmodels', 'apiPaths.ts'), 'utf8');

  assert.match(util, /notifications\?: \{[\s\S]*?push\?: DiagnosticPushStatus;/, 'notifications 段要留可选的 push 格');
  assert.match(util, /\.\.\.\(n\.push \? \[pushLine\(n\.push\)\] : \[\]\)/, '有快照才多一行，没有就保持原样');
  assert.match(service, /\.\.\.\(push \? \{ push \} : \{\}\)/, '快照要可选地拼进 notifications');
  assert.match(service, /pushStatus\?: DiagnosticPushStatus \| null/, '调用方可以传入已拿到的快照');
  assert.doesNotMatch(service, /PATH\.pushStatus|fetch\(/, '诊断包零联网：不能现场请求 /push/status');
  assert.match(appPaths, /pushStatus: '\/push\/status'/, 'App 路径常量要与插件路由表对齐');

  // 真跑一次拼装：有快照时 notifications 里多一行，没快照时正文与旧格式一致。
  const { buildBundleText } = require(path.join(root, 'app', 'scripts', 'load-ts.js')).loadTsFromApp('src/utils/diagnosticBundle');
  const at = Date.now();
  const base = {
    at,
    app: { version: 'test', buildNumber: '1', runtimeVersion: 'r', packageId: 'p' },
    notifications: { permission: 'granted' },
  };
  const without = buildBundleText(base);
  assert.doesNotMatch(without, /^push:/m, '没有快照就静默省略');
  const withPush = buildBundleText({
    ...base,
    notifications: {
      ...base.notifications,
      push: {
        controlReady: true,
        outbox: { size: 2, oldestAt: at - 1_000, lastError: 'http-503' },
        lastFailureAt: at - 500,
        lastFailureReason: 'timeout',
      },
    },
  });
  assert.match(withPush, /^push: control_ready=yes outbox=2 oldest=/m, '有快照时把三格写出来');
  assert.match(withPush, /last_error=http-503/);
  assert.match(withPush, /reason=timeout/);
});

test('装配层把 notifier 的只读状态接给路由，不另建一份真源', () => {
  const impl = fs.readFileSync(path.join(__dirname, '..', 'lib', 'impl.js'), 'utf8');
  assert.match(impl, /pushStatus: \(\) => getPushStatus\(pushNotify\)/, '路由取的必须是当前这一代 notifier 的状态');
});
