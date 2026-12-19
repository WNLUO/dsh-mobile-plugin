// 2026-12-19：补授权卡的载荷上限断言（多语言题面与图标不进 APNs）。
// 2026-12-17：离线推送出口的守卫——触发点、请求形状、失败退避、无令牌静默跳过。
'use strict';

/**
 * 推送出口（`lib/mobile/push-notify.js`）与推送目标（`relay/control-token.js`）的守卫。
 *
 * 钉住：
 *   1. 任务收尾（完成 / 失败）与审批 / 提问卡都直接打总控 `POST /push/send`，带设备令牌；
 *   2. 没有令牌或实例号就一发都不发（安静跳过），没送出去的不占去重账；
 *   3. 瞬时失败按退避重试，重试用尽也不抛错、不挡调用方；
 *   4. 装配层把出口接在镜像调度器与两张卡桥上，不再按地址上报开关放行。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { createPushNotifier, revokePushToken } = require('../lib/mobile/push-notify.js');
const { controlPushTargetOf } = require('../lib/relay/control-token.js');

const BASE = 'https://control.test/findme';
const TOKEN = 'synthetic-write-token';
const approval = { type: 'approval/requested', rpcId: 'rpc-approval', approvalId: 'a-1', reason: 'Approve task' };
const question = {
  type: 'question/requested',
  rpcId: 'rpc-question',
  questions: [{ id: 'q1', question: 'Choose one', options: [{ label: 'A' }, { label: 'B' }] }],
};
const drain = () => new Promise((resolve) => setImmediate(resolve));

/** 走真实的目标取值器：状态里没有令牌就与生产上一样回 null。 */
function fixture(t, state = { controlToken: TOKEN, instanceId: 'instance-1' }, options = {}) {
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    posts.push({ url, ...init, payload: JSON.parse(init.body) });
    return { ok: true };
  });
  t.mock.method(console, 'warn', () => {});
  const notifier = createPushNotifier({
    controlTarget: () => controlPushTargetOf(state, BASE),
    workspaceIdOf: async () => 'workspace-1',
    retryDelaysMs: options.retryDelaysMs || [0, 0, 0],
  });
  return { state, posts, notifier };
}

test('完成 / 失败 / 审批 / 提问都打 /push/send，且带设备令牌', async (t) => {
  const { posts, notifier } = fixture(t);
  await notifier.notifyInteraction('session-1', approval);
  await notifier.notifyInteraction('session-1', question);
  await notifier.notifyTurnEnded('session-1', { turn: 1, status: 'completed' }, 'Task');
  await notifier.notifyTurnEnded('session-1', { turn: 2, status: 'failed' }, 'Task');
  await drain();

  assert.equal(posts.length, 4);
  assert.deepEqual(posts.map(p => p.payload.interaction?.kind || p.payload.kind),
    ['approval', 'question', 'completed', 'failed']);
  for (const post of posts) {
    assert.equal(post.url, `${BASE}/push/send`);
    assert.equal(post.method, 'POST');
    assert.equal(post.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(post.headers['x-dsh-instance'], 'instance-1');
    assert.equal(post.payload.workspaceId, 'workspace-1');
    assert.equal(post.payload.sessionId, 'session-1');
  }
  assert.equal(posts[0].payload.interaction.approvalId, 'a-1');
  assert.equal(posts[1].payload.interaction.questions[0].question, 'Choose one');
  assert.deepEqual(posts.slice(2).map(p => p.payload.body), ['✓', '✗']);
});

test('Computer Use 授权卡的推送不带宽图标与多语言题面（APNs 一条只有 4KB）', async (t) => {
  const { posts, notifier } = fixture(t);
  const card = {
    type: 'question/requested',
    rpcId: 'rpc-cua',
    questions: [{
      id: 'cua-app-access',
      question: 'Allow computer use to launch if needed, read, capture, and control Microsoft Edge?',
      detail: 'Once allowed, the agent can view and operate this app.',
      options: [
        { label: 'Allow for this session' },
        { label: 'Deny' },
        { label: 'Always allow' },
        { label: 'Always deny' },
      ],
      intent: {
        kind: 'approval',
        approve: 'Allow for this session',
        reject: 'Deny',
        remember: { approve: 'Always allow', reject: 'Always deny' },
        subject: { name: 'Microsoft Edge', icon: `data:image/png;base64,${'A'.repeat(64 * 1024)}` },
        display: {
          question: { en: 'Allow computer use to operate this app?', zh: '允许智能体自动操作此应用吗？' },
          detail: { en: 'Once allowed, the agent can view and operate this app.', zh: '允许后，智能体将能够查看并操作此应用。' },
        },
      },
    }],
  };
  await notifier.notifyInteraction('session-1', card);
  await drain();

  assert.equal(posts.length, 1);
  const { interaction } = posts[0].payload;
  // 授权卡仍走提问通道（工具审批那条通道回的是另一个接口），但载荷里只留能回传的标签。
  assert.equal(interaction.kind, 'question');
  assert.equal(interaction.questions[0].intent.approve, 'Allow for this session');
  assert.deepEqual(interaction.questions[0].intent.remember, { approve: 'Always allow', reject: 'Always deny' });
  assert.equal('display' in interaction.questions[0].intent, false, '八门语言的题面不进 APNs 载荷');
  assert.equal('subject' in interaction.questions[0].intent, false, '64KB 的应用图标会挤掉整条通知');
  const size = JSON.stringify(posts[0].payload).length;
  assert.ok(size < 4096, `推送载荷必须能过 APNs 的 4KB：实际 ${size} 字节`);
});

test('没有令牌就一发都不发；补上令牌后同一事件照常送', async (t) => {
  const { state, posts, notifier } = fixture(t, { instanceId: 'instance-1' });
  await notifier.notifyInteraction('session-1', approval);
  await notifier.notifyTurnEnded('session-1', { turn: 1, status: 'completed' }, 'Task');
  await drain();
  assert.equal(posts.length, 0, '没连上总控时不发请求');

  state.controlToken = TOKEN;
  await notifier.notifyInteraction('session-1', approval);
  await drain();
  assert.equal(posts.length, 1, '被跳过的通知不该占去重账');
});

test('没有实例号也不发（令牌单独存在不够）', async (t) => {
  const { posts, notifier } = fixture(t, { controlToken: TOKEN });
  await notifier.notifyInteraction('session-1', approval);
  await notifier.notifyTurnEnded('session-1', { turn: 1, status: 'completed' }, 'Task');
  await drain();
  assert.equal(posts.length, 0);
});

test('瞬时失败按退避重试，成功的那一次才记去重', async (t) => {
  const posts = [];
  let attempt = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    posts.push({ url });
    attempt += 1;
    return attempt === 1 ? { ok: false, status: 503 } : { ok: true };
  });
  t.mock.method(console, 'warn', () => {});
  const state = { controlToken: TOKEN, instanceId: 'instance-1' };
  const notifier = createPushNotifier({
    controlTarget: () => controlPushTargetOf(state, BASE),
    retryDelaysMs: [0, 0, 0],
  });

  await notifier.notifyInteraction('session-1', question);
  await drain();
  assert.equal(posts.length, 2, '失败一次要重试');
  await notifier.notifyInteraction('session-1', question);
  await drain();
  assert.equal(posts.length, 2, '成功之后同一张卡不再重复推');
});

test('重试用尽也不抛错，日志带真实原因与尝试次数', async (t) => {
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    posts.push({ url });
    return { ok: false, status: 500 };
  });
  const warns = [];
  t.mock.method(console, 'warn', (...args) => { warns.push(args); });
  const state = { controlToken: TOKEN, instanceId: 'instance-1' };
  const notifier = createPushNotifier({
    controlTarget: () => controlPushTargetOf(state, BASE),
    retryDelaysMs: [0, 0, 0],
  });

  await assert.doesNotReject(notifier.notifyInteraction('session-1', question), '失败不该把调用方打红');
  await drain();
  assert.equal(posts.length, 4, '首次 + 三次重试');
  const drop = warns.find(call => call[0] && String(call[0]).includes('push dropped'));
  assert.ok(drop, '丢了要留一行日志');
  assert.equal(drop[1].reason, 'http-500');
  assert.equal(drop[1].attempts, 4);
});

test('fetch 抛错带上底层原因，不混成一句 send-failed', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('socket hang up'); });
  const warns = [];
  t.mock.method(console, 'warn', (...args) => { warns.push(args); });
  const state = { controlToken: TOKEN, instanceId: 'instance-1' };
  const notifier = createPushNotifier({
    controlTarget: () => controlPushTargetOf(state, BASE),
    retryDelaysMs: [],
  });
  await notifier.notifyTurnEnded('session-1', { turn: 3, status: 'failed' }, 'Task');
  await drain();
  const drop = warns.find(call => call[0] && String(call[0]).includes('push dropped'));
  assert.match(drop[1].reason, /^fetch-error: socket hang up$/);
});

test('装配层把出口接在镜像调度器与两张卡桥上，不再按地址上报开关放行', () => {
  const IMPL = path.join(__dirname, '..', 'lib', 'impl.js');
  const source = fs.readFileSync(IMPL, 'utf8');
  assert.match(source, /notifyTurnEnded: pushNotify\.notifyTurnEnded/, '任务收尾要接到推送出口');
  assert.match(source, /void pushNotify\.notifyInteraction\(/, '审批 / 提问卡要接到推送出口');
  assert.match(source, /setApprovalPushNotifier\(notifyInteraction\)/);
  assert.match(source, /setQuestionPushNotifier\(notifyInteraction\)/);
  assert.doesNotMatch(source, /controlReportEnabled/, '地址上报开关已下线，推送只看令牌');
  assert.match(source, /getControl: \(\) => control\.snapshot\(\)/, '心跳要下发 control 三格');
});

test('心跳与配对回包都下发 control 三格', () => {
  const ROUTES = path.join(__dirname, '..', 'lib', 'routes', 'mobile-api.js');
  const PAIRING = path.join(__dirname, '..', 'lib', 'mobile', 'pairing.js');
  assert.match(fs.readFileSync(ROUTES, 'utf8'), /control: typeof getControl === 'function' \? getControl\(\) : null/);
  assert.match(fs.readFileSync(PAIRING, 'utf8'), /\.\.\.\(controlInfo \? \{ control: controlInfo \} : \{\}\)/);
});

test('吊销授权时按设备撤推送登记：写令牌、幂等入口、缺目标就不发', async (t) => {
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    posts.push({ url, ...init, payload: JSON.parse(init.body) });
    return { ok: true };
  });
  const target = controlPushTargetOf({ controlToken: TOKEN, instanceId: 'instance-1' }, BASE);
  assert.equal(await revokePushToken(target, ' phone-1 '), true, '手机标识两头的空白不影响撤销');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, `${BASE}/push/token/delete`);
  assert.equal(posts[0].method, 'POST');
  assert.equal(posts[0].headers.authorization, `Bearer ${TOKEN}`);
  assert.equal(posts[0].headers['x-dsh-instance'], 'instance-1');
  assert.deepEqual(posts[0].payload, { deviceId: 'phone-1' });
  // 没有总控目标 / 不知道是哪台手机：一发都不发，也不抛错。
  assert.equal(await revokePushToken(null, 'phone-1'), false);
  assert.equal(await revokePushToken(target, ''), false);
  assert.equal(posts.length, 1);
});

test('撤销失败只留日志，不把「吊销授权」这个动作打红', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('socket hang up'); });
  const warns = [];
  t.mock.method(console, 'warn', (...args) => { warns.push(args); });
  const target = controlPushTargetOf({ controlToken: TOKEN, instanceId: 'instance-1' }, BASE);
  assert.equal(await revokePushToken(target, 'phone-1'), false);
  const drop = warns.find(call => call[0] && String(call[0]).includes('push revoke failed'));
  assert.ok(drop, '撤不掉要留一行日志');
  assert.match(drop[1].reason, /^socket hang up$/);
});
