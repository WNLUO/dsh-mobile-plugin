'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createPushNotifier } = require('../lib/mobile/push-notify.js');

// Run the production wiring without starting the host or loading persisted state.
const source = fs.readFileSync(path.join(__dirname, '../lib/impl.js'), 'utf8');
const wiring = source.match(/^  pushNotify = createPushNotifier\(\{[\s\S]*?^  \}\)/m)[0];
const assemble = new Function('state', 'CONTROL_BASE_URL', 'createPushNotifier', 'ctx', 'require',
  `let pushNotify;\n${wiring};\nreturn pushNotify;`);
const BASE = 'https://control.test/findme';
const TOKEN = 'synthetic-stored-token';
const approval = { type: 'approval/requested', rpcId: 'rpc-approval', approvalId: 'a-1', reason: 'Approve task' };
const question = { type: 'question/requested', rpcId: 'rpc-question',
  questions: [{ id: 'q1', question: 'Choose one', options: [{ label: 'A' }, { label: 'B' }] }] };
const notifications = [
  ['approval', n => n.notifyInteraction('session-1', approval)],
  ['question', n => n.notifyInteraction('session-1', question)],
  ['completed', n => n.notifyTurnEnded('session-1', { turn: 1, status: 'completed' }, 'Task')],
  ['failed', n => n.notifyTurnEnded('session-1', { turn: 2, status: 'failed' }, 'Task')],
];
const drain = () => new Promise(resolve => setImmediate(resolve));

function fixture(t, patch = {}, workspaceIdOf = async () => 'workspace-1') {
  const state = { controlToken: TOKEN, instanceId: 'instance-1', ...patch };
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    posts.push({ url, ...init, payload: JSON.parse(init.body) });
    return { ok: true };
  });
  t.mock.method(console, 'warn', () => {});
  const notifier = assemble(state, BASE, createPushNotifier, {}, id => {
    assert.equal(id, './mobile/workspace-id.js');
    return { workspaceIdOf };
  });
  return { state, posts, notifier };
}

for (const [kind, notify] of notifications) {
  test(`control reporting disabled blocks ${kind} push with a stored token`, async t => {
    const { state, posts, notifier } = fixture(t, { controlReportEnabled: false });
    await notify(notifier);
    await drain();
    assert.equal(posts.length, 0);
    assert.equal(state.controlToken, TOKEN, 'disabling reporting preserves the stored token');
    state.controlReportEnabled = true;
    await notify(notifier);
    await drain();
    assert.equal(posts.length, 1, 'a blocked notification must not consume its deduplication slot');
  });
}

for (const flag of [true, undefined]) {
  test(`control reporting ${flag} preserves all four authenticated pushes`, async t => {
    const { posts, notifier } = fixture(t, flag === undefined ? {} : { controlReportEnabled: flag });
    for (const [, notify] of notifications) await notify(notifier);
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
}

for (const field of ['controlToken', 'instanceId']) {
  test(`enabled reporting still requires ${field} to push`, async t => {
    const { posts, notifier } = fixture(t, { controlReportEnabled: true, [field]: '' });
    for (const [, notify] of notifications) await notify(notifier);
    await drain();
    assert.equal(posts.length, 0);
  });
}

for (const [kind, notify] of notifications) {
  test(`disabling reporting during workspace resolution blocks ${kind} push`, async t => {
    let release;
    const workspace = new Promise(resolve => { release = resolve; });
    const { state, posts, notifier } = fixture(t, { controlReportEnabled: true }, () => workspace);
    const pending = notify(notifier);
    assert.equal(posts.length, 0, 'workspace resolution is genuine pre-send async work');
    state.controlReportEnabled = false;
    release('workspace-1');
    await pending;
    await drain();
    assert.equal(posts.length, 0);
    assert.equal(state.controlToken, TOKEN);
  });
}

test('disabling reporting blocks a queued approval upgrade without recalling an already sent request', async t => {
  const { state, posts, notifier } = fixture(t, { controlReportEnabled: true });
  await notifier.notifyInteraction('session-1', { ...approval, approvalId: 'm-placeholder' });
  let finishRequest;
  const response = new Promise(resolve => { finishRequest = resolve; });
  t.mock.method(globalThis, 'fetch', (url, init) => {
    posts.push({ url, ...init, payload: JSON.parse(init.body) });
    return response;
  });
  const sending = notifier.notifyInteraction('session-1', approval);
  await drain();
  const queued = notifier.notifyInteraction('session-1', approval);
  await drain();
  assert.equal(posts.length, 2, 'the second upgrade waits for the first request');
  const signal = posts[1].signal;
  state.controlReportEnabled = false;
  finishRequest({ ok: true });
  await Promise.all([sending, queued]);
  assert.equal(posts.length, 2, 'the queued upgrade must not send after reporting is disabled');
  assert.equal(signal.aborted, false, 'an already sent request is not revoked');
  assert.equal(state.controlToken, TOKEN);
});

// ── 失败重试与原因（issue #61）──────────────────────────────────────────────
// 直接构造 notifier 而不是走 assemble：这里要控制退避延迟与 fetch 的失败序列。

function retryFixture(t, results, { target = { baseUrl: BASE, token: TOKEN, instanceId: 'instance-1' } } = {}) {
  const posts = [];
  let index = 0;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    posts.push({ url, ...init, payload: JSON.parse(init.body) });
    const next = results[Math.min(index, results.length - 1)];
    index += 1;
    if (next && next.throw) throw next.throw;
    return { ok: !!(next && next.ok), status: next && next.status };
  });
  const warns = [];
  t.mock.method(console, 'warn', (...args) => { warns.push(args); });
  const notifier = createPushNotifier({
    controlTarget: () => target,
    workspaceIdOf: async () => 'workspace-1',
    retryDelaysMs: [0, 0, 0],
  });
  return { posts, warns, notifier };
}

test('send failure retries with backoff, then succeeds: only the successful send counts for dedup', async t => {
  const { posts, notifier } = retryFixture(t, [
    { ok: false, status: 503 },
    { throw: new Error('network blip') },
    { ok: true },
  ]);
  await notifier.notifyInteraction('session-1', question);
  await drain();
  assert.equal(posts.length, 3, 'a transient failure must be retried, not dropped on the first miss');
  // the same card again within the TTL must not be pushed — the successful attempt was recorded
  await notifier.notifyInteraction('session-1', question);
  await drain();
  assert.equal(posts.length, 3, 'dedup bookkeeping must still be written by the successful attempt only');
});

test('send failure keeps retrying until attempts run out, and logs the real reason', async t => {
  const { posts, warns, notifier } = retryFixture(t, [{ ok: false, status: 500 }]);
  await notifier.notifyInteraction('session-1', question);
  await drain();
  assert.equal(posts.length, 4, 'first try + 3 retries');
  const drop = warns.find(call => call[0] && String(call[0]).includes('push dropped'));
  assert.ok(drop, 'the drop must be logged, not silent');
  assert.equal(drop[1].reason, 'http-500', 'log the HTTP status, not a generic send-failed');
  assert.equal(drop[1].attempts, 4, 'log how many attempts were made');
});

test('target-not-ready is a config state, not a transient failure: no retries', async t => {
  const { posts, notifier } = retryFixture(t, [{ ok: true }], { target: {} });
  await notifier.notifyInteraction('session-1', question);
  await drain();
  assert.equal(posts.length, 0, 'nothing to send, so retrying would be pointless');
});

test('fetch errors are distinguished from timeouts and HTTP status in the log', async t => {
  const { warns, notifier } = retryFixture(t, [{ throw: new Error('socket hang up') }]);
  await notifier.notifyInteraction('session-1', question);
  await drain();
  const drop = warns.find(call => call[0] && String(call[0]).includes('push dropped'));
  assert.match(drop[1].reason, /^fetch-error: socket hang up$/, 'carry the underlying error message');
});
