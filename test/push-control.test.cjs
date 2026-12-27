// 2026-12-27：收尾推送正文不再带 ✓/✗ 前缀，摘要 / 原因缺失时留空（只显示会话标题）。
// 2026-12-27：钉住「没配推送就完全不碰」——零入队、零日志、连会话历史都不读；配了但目标没就绪仍入队。
// 2026-12-26：断言完成 / 失败推送的 endedAt 透传（没有有效值时不许出现该字段）。
// 2026-12-26：断言完成正文带回答摘要、失败带原因、拿不到预览退回符号、超长按 200 字截断。
// 2026-12-26：补结算卡 forgetCard（清盘 + 挡在途失败回灌）与重复入队不续 TTL 的用例。
// 2026-12-25：补 eventId 形状、落盘 outbox 的入队 / 重放 / 幂等 / 有界，以及 target-not-ready 补发。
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
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createPushNotifier, revokePushToken } = require('../lib/mobile/push-notify.js');
const {
  createPushOutbox, MAX_OUTBOX_ENTRIES, OUTBOX_TTL_MS,
} = require('../lib/mobile/push-outbox.js');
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

/** 等到条件成立（真实时间上限）：outbox 的落盘 / 重放都是异步的，固定拍数在慢机器上会飘。 */
async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) return Boolean(predicate());
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return true;
}

function tempOutboxFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-push-outbox-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'mobile-push-outbox.json');
}

function readOutbox(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { version: 1, entries: [] };
  }
}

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
    instanceId: () => state.instanceId,
    ...(options.outboxFile ? { outboxFile: options.outboxFile } : {}),
    ...(options.previewOf ? { previewOf: options.previewOf } : {}),
    ...(options.onlineDeviceIds ? { onlineDeviceIds: options.onlineDeviceIds } : {}),
  });
  if (options.startOutbox) notifier.startOutbox();
  t.after(() => notifier.stopOutbox());
  return { state, posts, notifier };
}

/** 不自带 fetch 假体的出口：重放用例要在同一个测试里起两次（模拟插件重启）。 */
function notifierFor(state, outboxFile) {
  return createPushNotifier({
    controlTarget: () => controlPushTargetOf(state, BASE),
    workspaceIdOf: async () => 'workspace-1',
    retryDelaysMs: [0, 0, 0],
    instanceId: () => state.instanceId,
    ...(outboxFile ? { outboxFile } : {}),
  });
}

/**
 * 第二道闸：入口放行的那一瞬间 `enabled` 恰好变假（配置在飞行中被改掉），`sendFrame` 也不许
 * 把这一帧塞进发件箱。判据是「发帧的那一刻再问一次」，不是「入口问过就算了」。
 */
test('入口放行后 enabled 变假：sendFrame 再拦一次，不入队也不发', async (t) => {
  const outboxFile = tempOutboxFile(t);
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (url) => { posts.push(url); return { ok: true }; });
  const warns = [];
  t.mock.method(console, 'warn', (...args) => { warns.push(args); });
  const previews = [];
  let calls = 0;
  const state = { instanceId: 'instance-1' };
  const notifier = createPushNotifier({
    controlTarget: () => controlPushTargetOf(state, BASE),
    // 第一次（入口）为真，之后都为假 —— 模拟配置在算摘要这段时间里被清空。
    enabled: () => { calls += 1; return calls === 1; },
    retryDelaysMs: [0, 0, 0],
    instanceId: () => state.instanceId,
    previewOf: async (sessionId) => { previews.push(sessionId); return '中间态'; },
    outboxFile,
  });
  t.after(() => notifier.stopOutbox());

  await notifier.notifyTurnEnded('session-race', { turn: 9, status: 'completed' }, 'Task');
  await drain();

  assert.equal(calls, 2, '入口问一次、发帧前再问一次');
  assert.equal(previews.length, 1, '入口确实放行过（摘要读了一次），拦下来的是发帧那一道');
  assert.equal(posts.length, 0, '不发请求');
  assert.equal(notifier.outbox.size(), 0, '也不许入队');
  assert.deepEqual(readOutbox(outboxFile).entries, []);
  assert.equal(warns.length, 0, '同样不许留 push dropped 日志');
});

/**
 * 产品口径（`push-service.js` 顶部的 `DEFAULT_PUSH_URL` 那段）：**不配就完全不碰推送** ——
 * 不取凭据、不发通知、一个请求都不发。这条钉住宿主这一侧的一半：没配时通知出口一处都不许动，
 * 尤其是「每轮白读一次会话历史算摘要」和「往落盘发件箱塞一条 24h 才过期的通知」。
 *
 * 修复前的症状正是这三样：outbox 每轮多一条、flusher 每 30 秒打一行
 * `push outbox retry {reason:'target-not-ready'}`、条目要等 TTL 才走。
 */
test('没配推送：零入队、零日志、不读会话历史', async (t) => {
  const outboxFile = tempOutboxFile(t);
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (url) => { posts.push(url); return { ok: true }; });
  const warns = [];
  t.mock.method(console, 'warn', (...args) => { warns.push(args); });
  const previews = [];
  const state = { instanceId: 'instance-1' }; // 没有 controlToken，也没有任何 push* 配置
  const notifier = createPushNotifier({
    controlTarget: () => controlPushTargetOf(state, BASE),
    enabled: () => false,
    retryDelaysMs: [0, 0, 0],
    instanceId: () => state.instanceId,
    previewOf: async (sessionId) => { previews.push(sessionId); return '不该被读到的回答'; },
    outboxFile,
  });
  t.after(() => notifier.stopOutbox());

  await notifier.notifyTurnEnded('session-quiet', { turn: 1, status: 'completed' }, 'Task');
  await notifier.notifyTurnEnded('session-quiet', { turn: 2, status: 'failed' }, 'Task');
  await notifier.notifyInteraction('session-quiet', approval);
  await drain();

  assert.equal(previews.length, 0, '没配推送时不许读会话历史算摘要（那是每轮的白读）');
  assert.equal(notifier.outbox.size(), 0, '没配推送时不许入队');
  assert.deepEqual(readOutbox(outboxFile).entries, [], '盘上也不许留下条目');
  assert.equal(posts.length, 0, '一个请求都不发');
  assert.equal(warns.length, 0, '也不许打 push dropped / push outbox retry 那类日志');
});

/**
 * 与上一条成对的既有语义：**配了推送、只是目标还没就绪**（没有设备令牌 / 没连上总控）时，
 * 这一帧要入发件箱等补发，不能因为加了 `enabled` 就一起吞掉。`enabled` 恒真是一条独立判据，
 * 不参与 `target-not-ready` 的判断。
 */
test('配了推送但目标没就绪：仍然入队（enabled 不动 target-not-ready 语义）', async (t) => {
  const outboxFile = tempOutboxFile(t);
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (url) => { posts.push(url); return { ok: true }; });
  t.mock.method(console, 'warn', () => {});
  const state = { instanceId: 'instance-1' }; // 只有实例号，令牌还没到
  const notifier = createPushNotifier({
    controlTarget: () => controlPushTargetOf(state, BASE),
    enabled: () => true,
    retryDelaysMs: [0, 0, 0],
    instanceId: () => state.instanceId,
    outboxFile,
  });
  t.after(() => notifier.stopOutbox());

  await notifier.notifyTurnEnded('session-queued', { turn: 7, status: 'completed' }, 'Task');
  assert.equal(await waitFor(() => readOutbox(outboxFile).entries.length === 1), true,
    '配了推送、目标没就绪：这一帧要入队，等令牌到位后补发');
  assert.equal(readOutbox(outboxFile).entries[0].eventId, 'session-queued:turn:7:completed');
  assert.equal(posts.length, 0, '目标没就绪时一发都不发');
});

/**
 * 「配没配推送」这条判据必须真的从装配层接进来：判据本身在 `mobile/push-service.js`、闸门在
 * `mobile/push-notify.js`，中间那一行接丢了，缺陷会原样回来（出口拿默认值恒真，照旧每轮入队）。
 * 与 `assembly-layer.test.cjs` 里那几条「装配层没有搬回实现」同一个做法：读源码钉接线，不搬实现。
 */
test('装配层把「配没配推送」的判据接给通知出口', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'impl.js'), 'utf8');
  assert.match(src, /pushConfiguredOf[^;]*\}\s*=\s*require\('\.\/mobile\/push-service\.js'\)/,
    'impl.js 要从 mobile/push-service.js 取到 pushConfiguredOf');
  assert.match(src, /enabled:\s*\(\)\s*=>\s*pushConfiguredOf\(state\)/,
    'createPushNotifier 的 deps 要接 enabled: () => pushConfiguredOf(state)');
});

test('完成 / 失败 / 审批 / 提问都打 /push/send，且带设备令牌', async (t) => {
  const { posts, notifier } = fixture(t);
  await notifier.notifyInteraction('session-1', approval);
  await notifier.notifyInteraction('session-1', question);
  await notifier.notifyTurnEnded('session-1', { turn: 1, status: 'completed', endedAt: 1_765_000_000_123 }, 'Task');
  await notifier.notifyTurnEnded('session-1', { turn: 2, status: 'failed', endedAt: Number.NaN }, 'Task');
  await drain();

  assert.equal(posts.length, 4);
  assert.deepEqual(posts.map(p => p.payload.interaction?.kind || p.payload.kind),
    ['approval', 'question', 'completed', 'failed']);
  assert.deepEqual(posts.map(p => p.payload.eventId), [
    'session-1:card:rpc-approval:a-1',
    'session-1:card:rpc-question:',
    'session-1:turn:1:completed',
    'session-1:turn:2:failed',
  ], 'eventId 形状是总控持久幂等的键：完成 / 失败按 turn，卡按 rpcId + approvalId（提问为空）');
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
  assert.deepEqual(posts.slice(2).map(p => p.payload.body), ['', '']);
  assert.equal(posts[2].payload.endedAt, 1_765_000_000_123, '完成推送要带事实里的 endedAt（Unix 毫秒）');
  assert.equal('endedAt' in posts[3].payload, false, '没有有限正数的 endedAt 时不许把 undefined / NaN 序列化进去');
});

/**
 * 正文的两路来源：完成读一次历史拿回答摘要，失败直接用户事实里的原因（不再多读一次历史）。
 * 两样都拿不到时正文留空（只显示会话标题）—— 读完历史才发现是空会话也走这条路。
 */
test('完成推送正文带回答摘要，失败带原因，拿不到预览就留空，不带勾叉符号', async (t) => {
  const previews = new Map([['session-1', '  把登录页的白屏\n修好了  ']]);
  const asked = [];
  const { posts, notifier } = fixture(t, undefined, {
    previewOf: async (sessionId) => {
      asked.push(sessionId);
      return previews.get(sessionId) ?? null;
    },
  });
  await notifier.notifyTurnEnded('session-1', { turn: 1, status: 'completed' }, 'Task');
  await notifier.notifyTurnEnded('session-1', { turn: 2, status: 'failed', message: '连接超时', code: 'ETIMEDOUT' }, 'Task');
  await notifier.notifyTurnEnded('session-1', { turn: 3, status: 'failed', code: 'E_PANIC' }, 'Task');
  await notifier.notifyTurnEnded('session-1', { turn: 4, status: 'failed' }, 'Task');
  await notifier.notifyTurnEnded('session-2', { turn: 5, status: 'completed' }, 'Task');
  await drain();

  assert.deepEqual(posts.map((post) => post.payload.body), [
    '把登录页的白屏 修好了',
    '连接超时',
    'E_PANIC',
    '',
    '',
  ], '完成带摘要、失败带原因（message 优先于 code），都没有时留空');
  assert.deepEqual(asked, ['session-1', 'session-2'], '只有完成帧去读历史：失败帧的原因就在事实里');
});

test('摘要取值器抛错时正文留空，这条通知照常发出去', async (t) => {
  const { posts, notifier } = fixture(t, undefined, {
    previewOf: async () => { throw new Error('history 读不出来'); },
  });
  await notifier.notifyTurnEnded('session-1', { turn: 1, status: 'completed' }, 'Task');
  await drain();
  assert.equal(posts.length, 1, '拿不到摘要不该把这条通知本身拖没');
  assert.equal(posts[0].payload.body, '');
});

/** 摘要与整条正文都有上限：通知栏只显示头几行，超长部分对用户没有价值，还会撑大载荷。 */
test('超长摘要截到 120 字、整条正文截到 200 字', async (t) => {
  const { posts, notifier } = fixture(t, undefined, {
    previewOf: async () => `${'摘'.repeat(500)}\n`,
  });
  await notifier.notifyTurnEnded('session-long', { turn: 1, status: 'completed' }, 'Task');
  await notifier.notifyTurnEnded('session-err', { turn: 1, status: 'failed', message: '错'.repeat(500) }, 'Task');
  await drain();

  const [completed, failed] = posts.map((post) => post.payload.body);
  assert.equal(completed, '摘'.repeat(120), '摘要先截到 120 字（换行也压成单行）');
  assert.ok(completed.length <= 200, `整条正文不许超过 200 字：实际 ${completed.length}`);
  assert.equal(failed, '错'.repeat(200), '失败原因按整条正文 200 字截断');
});

test('审批卡占位 approvalId 换真 id 时换 eventId 重发，不被去重吃掉', async (t) => {
  const { posts, notifier } = fixture(t);
  await notifier.notifyInteraction('session-upgrade-live', { ...approval, approvalId: 'm-placeholder' });
  await notifier.notifyInteraction('session-upgrade-live', { ...approval, approvalId: 'a-real' });
  await drain();
  assert.equal(posts.length, 2, '内容升级必须再送一帧');
  assert.deepEqual(posts.map(p => p.payload.eventId), [
    'session-upgrade-live:card:rpc-approval:m-placeholder',
    'session-upgrade-live:card:rpc-approval:a-real',
  ]);
  assert.deepEqual(posts.map(p => p.payload.interaction.approvalId), ['m-placeholder', 'a-real']);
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
  const outboxFile = tempOutboxFile(t);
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
    instanceId: () => state.instanceId,
    retryDelaysMs: [0, 0, 0],
    outboxFile,
  });

  await assert.doesNotReject(notifier.notifyInteraction('session-1', question), '失败不该把调用方打红');
  await drain();
  assert.equal(posts.length, 4, '首次 + 三次重试');
  const drop = warns.find(call => call[0] && String(call[0]).includes('push dropped'));
  assert.ok(drop, '丢了要留一行日志');
  assert.equal(drop[1].reason, 'http-500');
  assert.equal(drop[1].attempts, 4);
  assert.equal(drop[1].queued, true, '短重试耗尽后要进 outbox，不能永久丢');
  assert.equal(notifier.outbox.size(), 1);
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

/**
 * 总控目标还没就绪（没拿到设备令牌 / 没连上总控）时，短重试用不上，但这一帧不能丢：
 * 先落盘，等令牌到位后由 flush 补发，成功才删。条目形状是插件重启后能重放的契约。
 */
test('target-not-ready 入落盘 outbox：令牌到位后 flush 补发，成功才删', async (t) => {
  const outboxFile = tempOutboxFile(t);
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    posts.push({ url, ...init, payload: JSON.parse(init.body) });
    return { ok: true };
  });
  t.mock.method(console, 'warn', () => {});
  const state = { instanceId: 'instance-1' }; // 只有实例号，没有 controlToken
  const notifier = notifierFor(state, outboxFile);
  t.after(() => notifier.stopOutbox());
  notifier.startOutbox();

  await notifier.notifyTurnEnded('session-queue', { turn: 4, status: 'failed' }, 'Task');
  assert.equal(await waitFor(() => readOutbox(outboxFile).entries.length === 1), true, '目标未就绪也要先落盘');
  assert.equal(posts.length, 0, '目标没就绪时一发都不发');
  const entry = readOutbox(outboxFile).entries[0];
  assert.deepEqual(Object.keys(entry).sort(),
    ['attempts', 'createdAt', 'eventId', 'expiresAt', 'instanceId', 'nextAt', 'payload'],
    '队列条目必须带稳定 eventId、实例号、载荷、尝试次数、下次时间与期限');
  assert.equal(entry.eventId, 'session-queue:turn:4:failed');
  assert.equal(entry.instanceId, 'instance-1');
  assert.equal(entry.payload.eventId, entry.eventId);
  assert.ok(entry.expiresAt > entry.createdAt, '每条必须有 TTL，deque 才能有界');

  state.controlToken = TOKEN;
  await notifier.flushOutbox({ force: true });
  assert.equal(posts.length, 1, '令牌到位后必须补发');
  assert.equal(posts[0].payload.eventId, 'session-queue:turn:4:failed');
  assert.equal(readOutbox(outboxFile).entries.length, 0, '成功之后才删');
});

/**
 * 占位 approvalId → 真 id 是内容升级：eventId 必须跟着换，旧的占位帧要从盘上淘汰；
 * 插件重启后内存里没有上一帧也要能认出同一张卡（按载荷里的会话 + rpcId 归并）。
 */
test('审批卡内容升级换 eventId，重启后也能淘汰盘上的占位帧', async (t) => {
  const outboxFile = tempOutboxFile(t);
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    posts.push({ url, ...init, payload: JSON.parse(init.body) });
    return { ok: true };
  });
  t.mock.method(console, 'warn', () => {});
  const state = { instanceId: 'instance-1' };
  const placeholder = { ...approval, approvalId: 'm-placeholder' };
  const real = { ...approval, approvalId: 'a-real' };

  const first = notifierFor(state, outboxFile);
  first.startOutbox();
  await first.notifyInteraction('session-upgrade', placeholder);
  assert.equal(await waitFor(() => readOutbox(outboxFile).entries.length === 1), true);
  assert.equal(readOutbox(outboxFile).entries[0].eventId, 'session-upgrade:card:rpc-approval:m-placeholder');
  first.stopOutbox();

  const second = notifierFor(state, outboxFile);
  t.after(() => second.stopOutbox());
  second.startOutbox();
  await second.notifyInteraction('session-upgrade', real);
  assert.equal(await waitFor(() => {
    const entries = readOutbox(outboxFile).entries;
    return entries.length === 1 && entries[0].eventId === 'session-upgrade:card:rpc-approval:a-real';
  }), true, '同一个 rpcId 的占位帧必须被真 id 帧替换，而不是两条都留着');

  state.controlToken = TOKEN;
  await second.flushOutbox({ force: true });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].payload.eventId, 'session-upgrade:card:rpc-approval:a-real');
  assert.equal(posts[0].payload.interaction.approvalId, 'a-real');
  assert.equal(readOutbox(outboxFile).entries.length, 0);
});

test('在途占位帧失败、真 id 接着成功时，盘上不留下过期的占位条目', async (t) => {
  const outboxFile = tempOutboxFile(t);
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const payload = JSON.parse(init.body);
    posts.push(payload);
    return payload.eventId.endsWith(':m-placeholder')
      ? { ok: false, status: 503 }
      : { ok: true };
  });
  t.mock.method(console, 'warn', () => {});
  const state = { controlToken: TOKEN, instanceId: 'instance-1' };
  const notifier = notifierFor(state, outboxFile);
  t.after(() => notifier.stopOutbox());

  // 两发几乎同时到：占位帧在飞，真 id 那一发排在它后面（同一张卡的在途合并）。
  const first = notifier.notifyInteraction('session-race', { ...approval, approvalId: 'm-placeholder' });
  const second = notifier.notifyInteraction('session-race', { ...approval, approvalId: 'a-real' });
  await Promise.all([first, second]);
  await drain();
  assert.equal(notifier.outbox.size(), 0, '真 id 成功之后旧的占位条目必须被清掉');
  assert.equal(readOutbox(outboxFile).entries.length, 0);
  assert.equal(posts.at(-1).interaction.approvalId, 'a-real');
});

/** 插件重启（新 notifier 实例）必须从盘上读回队列并重放；同一个 eventId 只发一次。 */
test('outbox 落盘后重启能重放，同 eventId 幂等', async (t) => {
  const outboxFile = tempOutboxFile(t);
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    posts.push({ url, ...init, payload: JSON.parse(init.body) });
    return { ok: true };
  });
  t.mock.method(console, 'warn', () => {});
  const state = { instanceId: 'instance-1' };
  const first = notifierFor(state, outboxFile);
  first.startOutbox();
  await first.notifyTurnEnded('session-replay', { turn: 1, status: 'completed' }, 'Task');
  assert.equal(await waitFor(() => readOutbox(outboxFile).entries.length === 1), true);
  first.stopOutbox();
  assert.equal(posts.length, 0);

  state.controlToken = TOKEN;
  const second = notifierFor(state, outboxFile);
  t.after(() => second.stopOutbox());
  second.startOutbox();
  await second.flushOutbox({ force: true });
  assert.equal(posts.length, 1, '重启后必须把上一进程没送出去的补上');
  assert.equal(posts[0].payload.eventId, 'session-replay:turn:1:completed');
  assert.equal(readOutbox(outboxFile).entries.length, 0);

  await second.notifyTurnEnded('session-replay', { turn: 1, status: 'completed' }, 'Task');
  await drain();
  assert.equal(posts.length, 1, '送出去过的同 eventId 不再发第二遍');
});

/** outbox 自身：同 eventId 一条、内容升级覆盖、超限留新去旧、到期不发送。 */
test('outbox 队列有界且同 eventId 幂等：覆盖载荷、按 TTL / 条数淘汰', async (t) => {
  const file = tempOutboxFile(t);
  const sent = [];
  const box = createPushOutbox({
    file,
    send: async (payload) => { sent.push(payload); return { ok: true }; },
    maxEntries: 3,
    ttlMs: 1_000,
  });
  assert.equal(box.enqueue({ eventId: 's:card:r1', instanceId: 'i', payload: { eventId: 's:card:r1', body: '占位' } }), true);
  box.enqueue({ eventId: 's:card:r1', instanceId: 'i', payload: { eventId: 's:card:r1', body: '真 id' } });
  assert.equal(box.size(), 1, '同 eventId 只留一条');
  const saved = readOutbox(file).entries[0];
  assert.equal(saved.payload.body, '真 id', '内容升级覆盖旧载荷');

  for (let i = 0; i < 5; i += 1) {
    box.enqueue({ eventId: `s:turn:${i}:completed`, instanceId: 'i', payload: { eventId: `s:turn:${i}:completed` } });
  }
  assert.equal(box.size(), 3, '超过条数上限要淘汰最旧的');
  assert.deepEqual(box.snapshot().map((entry) => entry.eventId),
    ['s:turn:2:completed', 's:turn:3:completed', 's:turn:4:completed'], '留新去旧，别把还没送出去的最新那条挤掉');

  await box.flush({ force: true });
  assert.equal(sent.length, 3);
  assert.equal(readOutbox(file).entries.length, 0);

  box.enqueue({
    eventId: 'expired:turn:1:failed',
    instanceId: 'i',
    payload: { eventId: 'expired:turn:1:failed' },
    createdAt: Date.now() - 10_000,
    expiresAt: Date.now() - 1,
  });
  await box.flush({ force: true });
  assert.equal(sent.length, 3, '过期条目不能再发');
  assert.equal(box.size(), 0);
  assert.ok(MAX_OUTBOX_ENTRIES > 0 && OUTBOX_TTL_MS > 0, '生产默认也要有界');
});

test('同 eventId 重复入队不把 24h TTL 往后推', () => {
  let at = 1_000;
  const box = createPushOutbox({ now: () => at, ttlMs: 10_000 });
  const enqueue = (body) => box.enqueue({
    eventId: 'session-1:card:rpc-1:a-1',
    instanceId: 'i',
    payload: { eventId: 'session-1:card:rpc-1:a-1', body },
  });
  enqueue('占位');
  const first = box.snapshot()[0];
  at = 6_000;
  enqueue('真 id');
  const second = box.snapshot()[0];
  assert.equal(second.eventId, first.eventId, '同 eventId 只留一条');
  assert.equal(second.createdAt, first.createdAt, '入队时间保留');
  assert.equal(second.expiresAt, first.expiresAt, '重复入队不能把到期时间往后推');
  assert.equal(second.payload.body, '真 id', '载荷照旧覆盖');
});

test('卡片结算后 forgetCard 清掉盘上条目，flush 不再发那张卡', async (t) => {
  const outboxFile = tempOutboxFile(t);
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    posts.push(JSON.parse(init.body));
    return { ok: true };
  });
  t.mock.method(console, 'warn', () => {});
  const state = { instanceId: 'instance-1' }; // 目标未就绪：这张卡先进 outbox
  const notifier = notifierFor(state, outboxFile);
  t.after(() => notifier.stopOutbox());
  notifier.startOutbox();

  await notifier.notifyInteraction('session-settled', approval);
  assert.equal(await waitFor(() => readOutbox(outboxFile).entries.length === 1), true, '卡片要先落盘');
  assert.equal(notifier.forgetCard('session-settled', approval.rpcId), true);
  assert.equal(notifier.outbox.size(), 0, '结算后盘上同卡条目立刻清掉');
  assert.equal(readOutbox(outboxFile).entries.length, 0);

  state.controlToken = TOKEN;
  await notifier.flushOutbox({ force: true });
  assert.equal(posts.length, 0, '结算过的卡不许再重放');

  await notifier.notifyInteraction('session-settled', approval);
  await notifier.flushOutbox({ force: true });
  assert.equal(posts.length, 0, '结算后迟到的同一张卡也不再上路');
});

test('结算时还在途的发送随后失败，不把已结算的卡塞回 outbox', async (t) => {
  const outboxFile = tempOutboxFile(t);
  let releaseFetch = () => {};
  let markStarted = () => {};
  const started = new Promise((resolve) => { markStarted = resolve; });
  t.mock.method(globalThis, 'fetch', async () => {
    markStarted();
    await new Promise((resolve) => { releaseFetch = resolve; });
    return { ok: false, status: 503 };
  });
  t.mock.method(console, 'warn', () => {});
  const state = { controlToken: TOKEN, instanceId: 'instance-1' };
  const notifier = createPushNotifier({
    controlTarget: () => controlPushTargetOf(state, BASE),
    instanceId: () => state.instanceId,
    retryDelaysMs: [], // 只试一次，失败就落到「要不要入队」那一步
    outboxFile,
  });
  t.after(() => notifier.stopOutbox());

  const pending = notifier.notifyInteraction('session-inflight', approval);
  await started;
  assert.equal(notifier.forgetCard('session-inflight', approval.rpcId), true, '结算发生在发送在途时');
  releaseFetch();
  await pending;
  assert.equal(notifier.outbox.size(), 0, '在途失败的那一发不许再把卡塞回 outbox');
  assert.equal(readOutbox(outboxFile).entries.length, 0);
});

test('审批卡先入 outbox，结算后 flush 不再发这张卡（装配壳形状）', async (t) => {
  const outboxFile = tempOutboxFile(t);
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    posts.push(JSON.parse(init.body));
    return { ok: true };
  });
  t.mock.method(console, 'warn', () => {});
  const state = { instanceId: 'instance-1' }; // 目标未就绪：卡先进 outbox
  const notifier = notifierFor(state, outboxFile);
  t.after(() => notifier.stopOutbox());
  notifier.startOutbox();

  // 装配层的晚绑定壳：卡照常推，结算清理走同一出口的 forgetCard。
  const cards = [];
  const notify = (sessionId, card, hints) => {
    cards.push(card);
    void notifier.notifyInteraction(sessionId, card, hints);
  };
  notify.forgetCard = (sessionId, rpcId) => notifier.forgetCard(sessionId, rpcId);

  const approvals = require('../lib/mobile/approvals.js');
  approvals.resetForTest();
  t.after(() => approvals.resetForTest());
  const listeners = new Map();
  const ctx = {
    listeners,
    apiProxy: { respond: async () => ({ accepted: false }) },
    on(name, listener, options) {
      const list = listeners.get(name) || [];
      list.push({ listener, options });
      listeners.set(name, list);
      return () => {
        const index = list.findIndex((entry) => entry.listener === listener);
        if (index >= 0) list.splice(index, 1);
      };
    },
  };
  approvals.installApprovalBridge(ctx, notify);
  const runHook = (request) => {
    const chain = (ctx.listeners.get('approval/request') || []).map((entry) => entry.listener);
    const step = (index) => (index < chain.length
      ? chain[index](request, () => step(index + 1))
      : new Promise(() => {}));
    return Promise.resolve(step(0));
  };
  const session = { id: 'session-settle-outbox' };
  void runHook({ agent: { session }, toolName: 'bash', callId: 'call-1', reason: 'escalate sandbox: x' });
  assert.equal(await waitFor(() => readOutbox(outboxFile).entries.length === 1), true, '卡片要先落盘');
  const card = cards.find((frame) => frame && frame.type === 'approval/requested');
  assert.ok(card, '钩子绑上后应先出卡');

  // 结算：approval/decided 会让桥收掉挂起项，并通过装配壳的 forgetCard 清掉盘上这张卡。
  for (const { listener } of ctx.listeners.get('session/event') || []) {
    listener(session, { type: 'approval/decided', data: { id: card.approvalId, outcome: 'allowed-once' } });
  }
  assert.equal(notifier.outbox.size(), 0, '结算后 outbox 里不许再留着这张卡');
  assert.equal(readOutbox(outboxFile).entries.length, 0);

  state.controlToken = TOKEN;
  await notifier.flushOutbox({ force: true });
  assert.equal(posts.length, 0, '结算过的审批卡不许再重放成幽灵通知');
});

/** 后台退避：第一次失败不删，按 nextAt 再试，成功后才从盘上消失。 */
test('outbox 后台按退避重试，成功后才删', async (t) => {
  const file = tempOutboxFile(t);
  const attempts = [];
  const box = createPushOutbox({
    file,
    retryDelaysMs: [10],
    send: async (payload) => {
      attempts.push(payload.eventId);
      return attempts.length === 1 ? { ok: false, reason: 'http-500' } : { ok: true };
    },
  });
  t.after(() => box.stop());
  box.enqueue({ eventId: 'retry:turn:1:failed', instanceId: 'i', payload: { eventId: 'retry:turn:1:failed' } });
  box.start();
  assert.equal(await waitFor(() => attempts.length >= 2, 1_000), true, '退避到点必须再试');
  assert.equal(box.size(), 0, '成功之后才删');
  assert.equal(readOutbox(file).entries.length, 0);
});

test('装配层把出口接在镜像调度器与两张卡桥上，不再按地址上报开关放行', () => {
  const IMPL = path.join(__dirname, '..', 'lib', 'impl.js');
  const source = fs.readFileSync(IMPL, 'utf8');
  assert.match(source, /notifyTurnEnded: pushNotify\.notifyTurnEnded/, '任务收尾要接到推送出口');
  assert.match(source, /previewOf: \(sessionId\) =>/, '完成推送的回答摘要取值器要接到出口上（读历史与 1.5s 超时由宿主侧兜）');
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

// 2026-12-26：在线的那台手机自己会弹本地通知（长连接先到），再让苹果推一遍就是同一件事弹两遍。
test('在线的那台手机不进推送名单；没接取值器时行为不变', async (t) => {
  const { posts, notifier } = fixture(t, { controlToken: TOKEN, instanceId: 'instance-1' }, {
    onlineDeviceIds: () => ['phone-1'],
  });
  await notifier.notifyTurnEnded('session-1', { turn: 1, status: 'completed', endedAt: 1_765_000_000_123 }, 'Task');
  await notifier.notifyInteraction('session-1', approval);
  await drain();
  assert.equal(posts.length, 2);
  for (const post of posts) {
    assert.deepEqual(post.payload.excludeDeviceIds, ['phone-1'], '名单随帧走');
  }

  // 谁都不在线：不带这一格（老服务端 / 老总控不认这个字段，别平白多塞一个键）。
  const plain = fixture(t);
  await plain.notifier.notifyTurnEnded('session-1', { turn: 2, status: 'completed', endedAt: 1_765_000_000_456 }, 'Task');
  await drain();
  assert.equal('excludeDeviceIds' in plain.posts[0].payload, false);
});

test('取值器抛错当没人在线，不能把这一帧拖没', async (t) => {
  const { posts, notifier } = fixture(t, { controlToken: TOKEN, instanceId: 'instance-1' }, {
    onlineDeviceIds: () => { throw new Error('boom'); },
  });
  await notifier.notifyTurnEnded('session-1', { turn: 3, status: 'completed', endedAt: 1_765_000_000_789 }, 'Task');
  await drain();
  assert.equal(posts.length, 1, '还是发出去了');
  assert.equal('excludeDeviceIds' in posts[0].payload, false);
});
