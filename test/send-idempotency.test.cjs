// 钉住宿主收下回执的四条边界：重启后还在、失败不固化、坏文件当没收到、过期会清。
'use strict';

const test = require('node:test');
const { mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promptOnce, sendIdempotencyStateOf } = require('../lib/mobile/sessions.js');
const { wasHostAccepted, DELIVERY_RECEIPT_TTL_MS } = require('../lib/mobile/delivery-receipts.js');

const ctxWith = (prompt) => {
  const ctx = { apiProxy: { sessions: { prompt } } };
  return ctx;
};

/** 每个用盘的用例都指向自己的临时 DSH_HOME，绝不去读本机那份。 */
function withTempHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-delivery-receipt-'));
  process.env.DSH_HOME = home;
  return home;
}

function receiptFile(home) {
  return path.join(home, 'storages', 'mobile-plugin', 'session-delivery-receipts.json');
}

const payload = { sessionId: 's-1', mode: 'queue', content: [{ type: 'text', text: 'hi' }] };

test('keeps the idempotency record after a successful prompt', async () => {
  const ctx = ctxWith(async () => ({ result: { ok: true, value: { accepted: true } } }));
  const p = promptOnce(ctx, 'cm-1', { sessionId: 's-1', mode: 'queue', content: [{ type: 'text', text: 'hi' }] });
  await assert.doesNotReject(() => p);
  const state = sendIdempotencyStateOf(ctx);
  assert.equal(state.has('s-1:cm-1'), true);
});

test('releases the record after a rejected prompt so a retry can re-run', async () => {
  let calls = 0;
  const ctx = ctxWith(async () => { calls += 1; throw new Error('transient'); });
  const key = 's-1:cm-1';

  const first = promptOnce(ctx, 'cm-1', { sessionId: 's-1', mode: 'queue', content: [{ type: 'text', text: 'hi' }] });
  await assert.rejects(() => first, /transient/);
  // 等待 rejection handler（模块内 promise.then 的 onError）把记录删掉。
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sendIdempotencyStateOf(ctx).has(key), false, 'rejected prompt must not stay cached');

  // 再次发送：应重新调用宿主（而不是拿到被毒化的旧 rejection）。
  const second = promptOnce(ctx, 'cm-1', { sessionId: 's-1', mode: 'queue', content: [{ type: 'text', text: 'hi' }] });
  await assert.rejects(() => second, /transient/);
  assert.equal(calls, 2);
});

test('宿主回业务错误（信封 ok:false）也不占位：同一 id 重试会真的再发', async () => {
  let calls = 0;
  const ctx = ctxWith(async () => {
    calls += 1;
    return { result: { ok: false, error: { code: 'model-unavailable', message: '当前没有可用模型' } } };
  });
  const payload = { sessionId: 's-1', mode: 'queue', content: [{ type: 'text', text: 'hi' }] };
  const first = await promptOnce(ctx, 'cm-5', payload);
  assert.equal(first.result.ok, false);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(sendIdempotencyStateOf(ctx).has('s-1:cm-5'), false, '业务错误不能占位');
  await promptOnce(ctx, 'cm-5', payload);
  assert.equal(calls, 2, '被拒的那一发重试必须真的再试一次');
});

test('concurrent sends with the same clientMessageId share one prompt', async () => {
  let calls = 0;
  const ctx = ctxWith(async () => { calls += 1; return { result: { ok: true, value: { accepted: true } } }; });
  const payload = { sessionId: 's-1', mode: 'queue', content: [{ type: 'text', text: 'hi' }] };
  const [a, b] = [promptOnce(ctx, 'cm-2', payload), promptOnce(ctx, 'cm-2', payload)];
  const [ra, rb] = await Promise.all([a, b]);
  assert.equal(ra, rb);
  assert.equal(calls, 1);
});

// 超时的那一发很可能已经交给宿主了（线路一侧丢的是回包）。用户隔几分钟再点的那次重试
// 必须还是同一次 prompt —— 记录按时间过期的话，这一下就是「模型把同一条消息跑两遍」。
test('成功之后不再按时间过期：半小时后重试仍回放同一次 prompt', async () => {
  let calls = 0;
  const ctx = ctxWith(async () => { calls += 1; return { result: { ok: true, value: { accepted: true } } }; });
  const payload = { sessionId: 's-1', mode: 'queue', content: [{ type: 'text', text: 'hi' }] };
  await promptOnce(ctx, 'cm-3', payload);
  assert.equal(calls, 1);

  mock.timers.enable({ apis: ['Date'] });
  try {
    mock.timers.setTime(Date.now() + 30 * 60_000);
    await promptOnce(ctx, 'cm-3', payload);
    assert.equal(calls, 1, '会话级去重：过了旧窗口也不许再打一次宿主');
  } finally {
    mock.timers.reset();
  }
});

test('同一个 clientMessageId 换了会话就重新发（去重键带 sessionId）', async () => {
  const seen = [];
  const ctx = {
    apiProxy: {
      sessions: {
        prompt: async (arg) => { seen.push(arg); return { result: { ok: true, value: { accepted: true } } }; },
      },
    },
  };
  const content = [{ type: 'text', text: 'hi' }];
  await promptOnce(ctx, 'cm-4', { sessionId: 's-1', mode: 'queue', content });
  await promptOnce(ctx, 'cm-4', { sessionId: 's-2', mode: 'queue', content });
  assert.equal(seen.length, 2);
});

test('把 clientMessageId 作为宿主 prompt 的 requestId 送过去', async () => {
  const seen = [];
  const ctx = {
    apiProxy: {
      sessions: {
        prompt: async (arg) => { seen.push(arg); return { result: { ok: true, value: { accepted: true } } }; },
      },
    },
  };
  await promptOnce(ctx, 'cm-9', { sessionId: 's-1', mode: 'queue', content: [{ type: 'text', text: 'hi' }] });
  assert.equal(seen.length, 1);
  // 宿主把 requestId 记成 user 消息的 source.rpcId，App 靠它（`mobile:` 前缀）认领自己的乐观行。
  assert.equal(seen[0].payload.requestId, 'mobile:cm-9');
});

test('宿主收下后落盘的回执，在插件重启（换 ctx）后仍查得到', async () => {
  const home = withTempHome();
  const sender = ctxWith(async () => ({ result: { ok: true, value: { accepted: true } } }));
  await promptOnce(sender, 'cm-restart', payload);

  const file = receiptFile(home);
  assert.equal(fs.existsSync(file), true, '成功回包前必须有盘上回执');
  const db = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(typeof db.entries['s-1:cm-restart'].acceptedAt, 'number');

  // 新 ctx 就是一次插件重启：内存去重表已经没了，只剩盘上这一份。
  const restarted = ctxWith(async () => { throw new Error('不该再打宿主'); });
  assert.equal(wasHostAccepted(restarted, 's-1:cm-restart'), true);
  assert.equal(wasHostAccepted(restarted, 's-1:never-sent'), false);
});

test('业务错误与传输失败都不写回执，重试能真的再发', async () => {
  const home = withTempHome();
  let calls = 0;
  const rejected = ctxWith(async () => {
    calls += 1;
    return { result: { ok: false, error: { code: 'model-unavailable' } } };
  });
  await promptOnce(rejected, 'cm-reject', payload);
  assert.equal(wasHostAccepted(rejected, 's-1:cm-reject'), false);

  const thrown = ctxWith(async () => { calls += 1; throw new Error('transient'); });
  await assert.rejects(() => promptOnce(thrown, 'cm-throw', payload), /transient/);
  assert.equal(wasHostAccepted(thrown, 's-1:cm-throw'), false);
  assert.equal(fs.existsSync(receiptFile(home)), false, '一次失败不能固化成永久回执');
  assert.equal(calls, 2);
});

test('回执文件坏掉或不存在都当没收到，不抛', () => {
  const home = withTempHome();
  const file = receiptFile(home);
  const ctx = {};
  assert.equal(wasHostAccepted(ctx, 's-1:cm-missing'), false);

  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{不是 json');
  assert.equal(wasHostAccepted(ctx, 's-1:cm-broken'), false);
  fs.writeFileSync(file, JSON.stringify({ version: 1, entries: '不是对象' }));
  assert.equal(wasHostAccepted(ctx, 's-1:cm-broken-shape'), false);
});

test('回执按发件箱量级保留：过期的不算收下，下一次成功顺手清掉', async () => {
  const home = withTempHome();
  assert.equal(DELIVERY_RECEIPT_TTL_MS, 3 * 24 * 60 * 60 * 1000);
  const file = receiptFile(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const now = Date.now();
  fs.writeFileSync(file, JSON.stringify({ version: 1, entries: {
    's-1:old': { acceptedAt: now - DELIVERY_RECEIPT_TTL_MS - 1000 },
    's-1:fresh': { acceptedAt: now - 1000 },
  } }));

  const reader = {};
  assert.equal(wasHostAccepted(reader, 's-1:old'), false, '过期的回执不能再挡住重发');
  assert.equal(wasHostAccepted(reader, 's-1:fresh'), true);

  const sender = ctxWith(async () => ({ result: { ok: true, value: { accepted: true } } }));
  await promptOnce(sender, 'cm-clean', payload);
  const entries = JSON.parse(fs.readFileSync(file, 'utf8')).entries;
  assert.equal('s-1:old' in entries, false, '过期项要在下一次写时清掉，文件不能无限长');
  assert.equal('s-1:fresh' in entries, true);
  assert.equal('s-1:cm-clean' in entries, true);
});
