// 2026-12-12：保底降级为唤醒通知，清单入口也明确挡掉 ws:// 与 tls:// 的 websocket 降级。
// MQTT broker 远端清单守卫：形状校验/去重/限条、多源回退、https-only、revision 不变不重接、坏数据回退。
// 2026-12-11：清单机制是保底线路「能后续更新」的核心，全程用假 fetch/假时钟，不连真网。
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const { parseBrokerList, createBrokerListSource, MAX_BROKERS } = require('../lib/mqtt/remote-brokers.cjs');

const GOOD = 'wss://broker.emqx.io:8084/mqtt';
const GOOD2 = 'wss://broker.hivemq.com:8884/mqtt';
const doc = (brokers) => JSON.stringify({ schema: 1, brokers });

function okResponse(text) {
  return { ok: true, status: 200, text: async () => text };
}

/* ---------- 清单形状 ---------- */

test('合法清单：wss 地址原样收下，去重、去坏值', () => {
  assert.deepEqual(parseBrokerList(doc([GOOD, GOOD2])), [GOOD, GOOD2]);
  assert.deepEqual(parseBrokerList(doc([GOOD, `  ${GOOD}  `, 'http://bad/mqtt', '', GOOD2])), [GOOD, GOOD2]);
});

test('清单只认 wss：ws:// 明文与 tls:// 裸 TCP 都不许混进来', () => {
  for (const bad of ['ws://broker.example/mqtt', 'tls://broker.example:8883', 'http://broker.example/mqtt', 'mqtt://broker.example']) {
    assert.throws(() => parseBrokerList(doc([bad])), `非 wss 地址必须拒：${bad}`);
  }
  assert.deepEqual(parseBrokerList(doc([GOOD, 'ws://bad.example/mqtt', GOOD2])), [GOOD, GOOD2]);
});

test('坏清单一律抛错：非 JSON、非对象、schema 不对、没有合法 broker', () => {
  for (const text of ['not json', '[]', JSON.stringify({ schema: 2, brokers: [GOOD] }), doc(['http://x', '']), JSON.stringify({ schema: 1 })]) {
    assert.throws(() => parseBrokerList(text), `坏清单必须拒：${text}`);
  }
});

test('清单限条：超过上限只取前 MAX_BROKERS 条', () => {
  const many = Array.from({ length: MAX_BROKERS + 10 }, (_, i) => `wss://b${i}.example/mqtt`);
  assert.equal(parseBrokerList(doc(many)).length, MAX_BROKERS);
});

/* ---------- 拉取与回退 ---------- */

test('多源按顺序试：主源失败回镜像；只认 https 源', async () => {
  const calls = [];
  const source = createBrokerListSource({
    sources: ['http://insecure.example/list.json', 'https://main.example/list.json', 'https://mirror.example/list.json'],
    fetchImpl: async (url) => {
      calls.push(url);
      if (url.includes('main')) return { ok: false, status: 503 };
      return okResponse(doc([GOOD]));
    },
  });
  const result = await source.load();
  assert.deepEqual(result.brokers, [GOOD]);
  assert.equal(result.source, 'https://mirror.example/list.json');
  assert.deepEqual(calls, ['https://main.example/list.json', 'https://mirror.example/list.json'], 'http 源被过滤，两次 https 都试了');
});

test('revision 没变：复用缓存、刷新时间戳、brokers 不变', async () => {
  let clock = 1000;
  let fetches = 0;
  const source = createBrokerListSource({
    sources: ['https://x.example/list.json'], ttlMs: 100,
    now: () => clock,
    fetchImpl: async () => { fetches += 1; return okResponse(doc([GOOD])); },
  });
  const first = await source.load();
  assert.equal(fetches, 1);
  clock += 200; // TTL 过期，触发重拉
  const second = await source.load();
  assert.equal(fetches, 2, 'TTL 过期会拉一次');
  assert.equal(second.revision, first.revision, '内容没变，revision 不变');
  assert.equal(second.fetchedAt, clock, '时间戳刷新');
});

test('TTL 内命中缓存不重拉；并发只拉一次（单飞）', async () => {
  let fetches = 0;
  let clock = 1000;
  const source = createBrokerListSource({
    sources: ['https://x.example/list.json'], ttlMs: 500, now: () => clock,
    fetchImpl: async () => { fetches += 1; await new Promise((r) => setImmediate(r)); return okResponse(doc([GOOD])); },
  });
  await Promise.all([source.load(), source.load(), source.load()]);
  assert.equal(fetches, 1, '并发三次只拉一次');
  await source.load();
  assert.equal(fetches, 1, 'TTL 内不重拉');
});

test('全失败且从没成功过：回 null，让调用方用内置表', async () => {
  const warns = [];
  const source = createBrokerListSource({
    sources: ['https://a.example/x', 'https://b.example/x'],
    warn: (...a) => warns.push(a.join(' ')),
    fetchImpl: async () => ({ ok: false, status: 500 }),
  });
  assert.equal(await source.load(), null);
  assert.equal(source.status(), null);
  assert.ok(warns.length === 2, '每个源都记了失败原因');
});

test('全失败但有旧清单：继续用旧的（保底线路用旧清单比没有强）', async () => {
  let mode = 'ok';
  let clock = 1000;
  const source = createBrokerListSource({
    sources: ['https://x.example/list.json'], ttlMs: 100, now: () => clock,
    fetchImpl: async () => mode === 'ok' ? okResponse(doc([GOOD])) : { ok: false, status: 500 },
  });
  const first = await source.load();
  mode = 'bad';
  clock += 200;
  const again = await source.load();
  assert.deepEqual(again.brokers, first.brokers, '拉失败仍用上一份');
  assert.equal(again.revision, first.revision);
});

test('force 强制拉取：TTL 内也真去拉（全断时缓存再新也可能是失效地址）', async () => {
  let fetches = 0;
  let clock = 1000;
  let brokers = [GOOD];
  const source = createBrokerListSource({
    sources: ['https://x.example/list.json'], ttlMs: 500, now: () => clock,
    fetchImpl: async () => { fetches += 1; return okResponse(doc(brokers)); },
  });
  await source.load();                       // 拉一次
  assert.equal(fetches, 1);
  await source.load();                       // TTL 内命中缓存
  assert.equal(fetches, 1);
  brokers = [GOOD2];                         // 地址变了
  await source.load(true);                   // force：绕过 TTL 真拉
  assert.equal(fetches, 2, 'force 拉了远端');
  assert.deepEqual((await source.load()).brokers, [GOOD2], '拿到新地址');
  // force 仍保留并发去重：两个 force 同时来只拉一次
  await Promise.all([source.load(true), source.load(true)]);
  assert.equal(fetches, 3, '并发 force 只拉一次');
});

test('force 拉取仍回退：全失败保留旧清单', async () => {
  let mode = 'ok';
  const source = createBrokerListSource({
    sources: ['https://x.example/list.json'],
    fetchImpl: async () => mode === 'ok' ? okResponse(doc([GOOD])) : { ok: false, status: 500 },
  });
  await source.load();
  mode = 'bad';
  const forced = await source.load(true);
  assert.deepEqual(forced.brokers, [GOOD], 'force 全失败仍用旧清单，不让保底断掉');
});

test('fetch 抛错也不崩：当这个源失败，按顺序试下一个', async () => {
  const source = createBrokerListSource({
    sources: ['https://a.example/x', 'https://b.example/x'],
    fetchImpl: async (url) => {
      if (url.startsWith('https://a.example/')) throw new Error('dns fail');
      return okResponse(doc([GOOD2]));
    },
  });
  assert.deepEqual((await source.load()).brokers, [GOOD2]);
});
