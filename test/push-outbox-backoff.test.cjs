// 发件箱的入口级退避：网络 / 超时 / 限流 / 5xx 这类换一条载荷也没用的失败，全队只按一个窗口探测，
// 不能按队列条数把 DNS 查询与请求成倍放大；载荷自身的 4xx 仍按条退避，不拖住别的通知。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createPushOutbox } = require('../lib/mobile/push-outbox.js');
const { createPushNotifier } = require('../lib/mobile/push-notify.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, timeoutMs = 1_500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await sleep(10);
  }
  return check();
}

function enqueueMany(box, count) {
  for (let i = 0; i < count; i += 1) {
    box.enqueue({ eventId: `s:turn:${i}:completed`, instanceId: 'i', payload: { eventId: `s:turn:${i}:completed` } });
  }
}

test('入口级失败：整队共用一个退避窗口，队列再多也不会同时打出多条请求', async (t) => {
  const attempts = [];
  const box = createPushOutbox({
    retryDelaysMs: [80],
    send: async (payload) => {
      attempts.push({ id: payload.eventId, at: Date.now() });
      return { ok: false, reason: 'fetch-error: getaddrinfo ENOTFOUND retired.invalid' };
    },
  });
  t.after(() => box.stop());
  enqueueMany(box, 6);
  box.start();
  await sleep(260);
  box.stop();

  assert.ok(attempts.length >= 2, '入口没恢复时仍按退避继续探测');
  assert.ok(attempts.length <= 4, `260ms 内最多探测 4 次（实测 ${attempts.length} 次）；没有退避会立刻打满 6 条并继续成倍重试`);
  assert.equal(box.size(), 6, '失败的条目都还在，没有被当成已送达');
});

test('入口恢复：成功一次就重置窗口，并在同一轮把其余到期条目补发完', async (t) => {
  let calls = 0;
  const delivered = [];
  const box = createPushOutbox({
    retryDelaysMs: [20],
    send: async (payload) => {
      calls += 1;
      if (calls <= 2) return { ok: false, reason: calls === 1 ? 'timeout' : 'http-503' };
      delivered.push(payload.eventId);
      return { ok: true };
    },
  });
  t.after(() => box.stop());
  enqueueMany(box, 5);
  box.start();

  assert.equal(await waitFor(() => box.size() === 0), true, '入口恢复后队列要清空');
  assert.equal(calls, 7, '前两次是入口探测失败，随后 5 条各成功一次，不重发');
  assert.deepEqual(delivered.sort(), [0, 1, 2, 3, 4].map((i) => `s:turn:${i}:completed`));
});

test('载荷自身的 400：只退避这一条，不暂停入口，后面的通知照常送达', async (t) => {
  const attempts = [];
  const box = createPushOutbox({
    retryDelaysMs: [5_000],
    send: async (payload) => {
      attempts.push(payload.eventId);
      return payload.eventId === 'bad' ? { ok: false, reason: 'http-400' } : { ok: true };
    },
  });
  t.after(() => box.stop());
  box.enqueue({ eventId: 'bad', instanceId: 'i', payload: { eventId: 'bad' } });
  enqueueMany(box, 4);
  box.start();

  assert.equal(await waitFor(() => attempts.filter((id) => id !== 'bad').length === 4), true, '其余 4 条不受坏条目影响');
  await sleep(30);
  assert.equal(attempts.filter((id) => id === 'bad').length, 1, '坏条目按自己的 5s 退避，不在同一轮反复重试');
  assert.equal(box.size(), 1, '只留下坏的那一条');
  assert.equal(box.snapshot()[0].eventId, 'bad');
});

test('没配推送：启动时不加载旧发件箱、不排重试、不发请求，盘上条目原样保留', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-push-off-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'outbox.json');
  const at = Date.now();
  const raw = {
    version: 1,
    entries: [{
      eventId: 'old:turn:1:completed', instanceId: 'inst', payload: { eventId: 'old:turn:1:completed' },
      attempts: 292, nextAt: at - 1_000, createdAt: at - 3_600_000, expiresAt: at + 3_600_000,
    }],
  };
  fs.writeFileSync(file, JSON.stringify(raw));
  let fetchCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => { fetchCalls += 1; return { ok: true }; });
  const notifier = createPushNotifier({
    controlTarget: () => { throw new Error('没配推送不该去取发送目标'); },
    enabled: () => false,
    outboxFile: file,
    retryDelaysMs: [0],
    instanceId: () => 'inst',
  });
  t.after(() => notifier.stopOutbox());
  notifier.startOutbox();
  await sleep(80);

  assert.equal(fetchCalls, 0, '不向任何目标发请求，也不做本地重试');
  assert.equal(notifier.outbox.size(), 0, '旧条目没有装进内存的重试队列');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), raw, '盘上条目原样保留；以后真配了推送重启仍可补发');
});
