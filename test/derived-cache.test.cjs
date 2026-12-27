// 2026-12-13：补一条「原始正文先折、内联正文后折」不许共用缓存的守卫。
'use strict';

/**
 * 派生结果缓存的守卫（第 7 条）：内容没变就交回上一份，变了必须重算。
 *
 * 这里钉三件事，每一件错了都会变成「手机上看到旧数据」或「白算一遍」：
 *  - 判据是内容指纹：同一份输入拿到的就是同一份对象（复用），改一个字节就换一份新的；
 *  - 按会话分桶、桶有上限：两条会话的输入内容一样也不许串，桶数超出按最久没用淘汰；
 *  - 隐藏输入（进程里记下的工具结果）进了指纹：那一页自己没变、更晚的一页记下了结果，
 *    上一页的图也要跟着重算（`tool-result-cache.js` 的版本号）。
 *
 * 第三块是这一组里唯一不像「纯函数缓存」的地方：`deriveMessages` 读的 `toolResultsFor`
 * 是进程状态，不把它算进指纹就会把一张该补上的图永远锁在缓存里。
 *
 * 运行：node --test test/derived-cache.test.cjs
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { createDerivedCache } = require('../lib/shared/derived-cache.js');
const { deriveMessages, INLINED_PROJECTION } = require('../lib/mobile/history-derive.js');
const { rememberToolResults, clearToolResults } = require('../lib/mobile/tool-result-cache.js');
const ledger = require('../lib/mobile/stats-ledger.cjs');

function userEvent(text, seq = 0) {
  return {
    type: 'user/message',
    seq,
    time: 1700000000000 + Number(seq || 0),
    data: { id: `u-${seq}`, turn: 1, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
  };
}

function assistantCallEvent(callId, seq) {
  return {
    type: 'assistant/message',
    seq,
    time: 1700000000000 + Number(seq || 0),
    data: {
      turn: 1,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'tool-call', id: callId, name: 'image', arguments: '{}' }] },
    },
  };
}

function assistantTextEvent(text, seq) {
  return {
    type: 'assistant/message',
    seq,
    time: 1700000000000 + Number(seq || 0),
    data: {
      turn: 1,
      message: { id: `a-${seq}`, role: 'assistant', content: [{ type: 'text', text }] },
    },
  };
}

test('缓存：同一份内容交回同一份结果，内容变了就重算', () => {
  const cache = createDerivedCache();
  const value = [{ role: 'user' }];
  assert.equal(cache.get('s1', 'fp-a'), undefined, '没算过就是未命中');
  cache.set('s1', 'fp-a', value);
  assert.equal(cache.get('s1', 'fp-a'), value, '同一份指纹必须复用上一份（这是这一整条的意义）');
  assert.equal(cache.get('s1', 'fp-b'), undefined, '指纹变了就是新内容，必须重算');
  assert.equal(cache.get('s2', 'fp-a'), undefined, '换一条会话不许拿到别人的结果');
});

test('缓存：指纹为空不进缓存（分不清内容有没有变，就老实重算）', () => {
  const cache = createDerivedCache();
  cache.set('s1', '', [{ role: 'user' }]);
  assert.equal(cache.get('s1', ''), undefined);
  assert.equal(cache.get('', 'fp-a'), undefined, '没有桶名不进缓存');
});

test('缓存：每个桶有版本上限，桶数也有上限，超出按最久没用淘汰', () => {
  const cache = createDerivedCache({ maxBuckets: 2, maxEntriesPerBucket: 2 });
  cache.set('s1', 'a', 1);
  cache.set('s1', 'b', 2);
  cache.set('s1', 'c', 3);
  assert.equal(cache.get('s1', 'a'), undefined, '最早的版本被挤出桶（每桶只留两条）');
  assert.equal(cache.get('s1', 'c'), 3);
  assert.equal(cache.get('s1', 'b'), 2, '还在窗口里的版本必须命得中');

  cache.set('s2', 'a', 4);
  cache.set('s3', 'a', 5);
  assert.equal(cache.get('s1', 'b'), undefined, '桶数超上限时挤掉最久没用的那个桶');
  assert.equal(cache.get('s3', 'a'), 5);
});

test('deriveMessages：水位折过的原始正文不许顶掉下发正文里的图片编号', () => {
  const sessionId = `projection-${Date.now()}`;
  const raw = '看这张：![鸿蒙](</tmp/now-hm.jpeg>)';
  const inlined = '看这张：![鸿蒙](dsh-local-image:8fd830e23eb71fa4?w=1084&h=2412)';
  const events = (text) => [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    assistantTextEvent(text, 2),
  ];
  const head = deriveMessages(events(raw), sessionId);
  const body = deriveMessages(events(inlined), sessionId, null, INLINED_PROJECTION);
  assert.equal(head.find((m) => m.role === 'assistant').text, raw, '水位那一路折的是原文');
  assert.equal(body.find((m) => m.role === 'assistant').text, inlined, '下发正文必须拿到改写后的编号');
  assert.notEqual(body, head, '两条投影不许共用同一份缓存结果');
});

test('deriveMessages：同一段事件折出来的就是同一份（数组按引用复用）', () => {
  clearToolResults();
  const events = [userEvent('你好', 0), assistantCallEvent('call-1', 1)];
  const first = deriveMessages(events, 'sess-cache-a');
  const again = deriveMessages(events, 'sess-cache-a');
  assert.equal(again, first, '一份没变的事件窗口只该折一次');

  const changed = [userEvent('你好', 0), userEvent('又说一句', 2)];
  const next = deriveMessages(changed, 'sess-cache-a');
  assert.notEqual(next, first, '事件变了必须重算（不能拿上一份糊弄）');
  assert.equal(next.length, 2);

  clearToolResults('sess-cache-a');
});

test('deriveMessages：两条会话同一段事件也不许共用一份（分桶）', () => {
  clearToolResults();
  const events = [userEvent('你好', 0)];
  const a = deriveMessages(events, 'sess-cache-b1');
  const b = deriveMessages(events, 'sess-cache-b2');
  assert.notEqual(a, b, '按会话分桶：换会话不能串');
  clearToolResults('sess-cache-b1');
  clearToolResults('sess-cache-b2');
});

test('deriveMessages：进程里补记的工具结果会把图带上（隐藏输入进了指纹）', () => {
  clearToolResults('sess-cache-c');
  // 这一页只有调用、没有结果 —— 正是「边界切在调用与结果之间」的形状。
  const page = [userEvent('画张图', 0), assistantCallEvent('call-1', 1)];
  const alone = deriveMessages(page, 'sess-cache-c');
  assert.equal(alone[alone.length - 1].images, undefined, '结果还不在这一页时，图确实带不上');

  // 更晚的一页把结果记进了进程：同一段事件现在应当折出带图的那一份。
  rememberToolResults('sess-cache-c', new Map([[
    'call-1',
    { isError: false, images: [{ mediaType: 'image/png', attachmentId: 'att-cache' }] },
  ]]));
  const merged = deriveMessages(page, 'sess-cache-c');
  assert.notEqual(merged, alone, '进程里的结果变了就是输入变了，必须重算');
  assert.deepEqual(merged[merged.length - 1].images, [{ mediaType: 'image/png', attachmentId: 'att-cache' }]);

  clearToolResults('sess-cache-c');
});

test('summarize：同一本账同一个范围只折一次，账本一动（抬版本）就重算', () => {
  const now = Date.UTC(2026, 10, 10, 6, 0);
  const book = { version: 1, updatedAt: 0, days: {}, sessions: {}, models: {}, composition: null };
  ledger.applyDelta(book, { sessionId: 's1', at: now, delta: { ...ledger.emptyUsage(), uncachedInputTokens: 100 }, title: 'A' });

  const first = ledger.summarize(book, '7d', now);
  const again = ledger.summarize(book, '7d', now);
  assert.equal(again, first, '账本与范围都没变时交回同一份（统计页 1.5 秒轮询一次）');

  // 换范围要重算：逐日序列不一样。
  const month = ledger.summarize(book, '30d', now);
  assert.notEqual(month, first);
  assert.equal(month.days.length, 30);

  // 账本再动一笔：版本抬了，之前那份不许再交出来。
  ledger.applyDelta(book, { sessionId: 's2', at: now, delta: { ...ledger.emptyUsage(), uncachedInputTokens: 7 } });
  const fresh = ledger.summarize(book, '7d', now);
  assert.equal(fresh.kpi.uncachedInputTokens, 107, '账本变了必须重算，不能把旧数字交回去');
});

// issue #172：条数上限管不住内存 —— 一条长会话折出来的正文就可能几百 KB，
// 32 桶 × 4 版本全是大正文时能到上百 MB，而这些值只是同一份数据按不同窗口折出来的副本。
test('派生缓存有字节上限：超了就丢最旧的版本，且每个桶至少留一版', () => {
  const value = () => [{ role: 'user', text: 'v'.repeat(64 * 1024) }];
  // 预算压到刚够两三条：写成小值，守卫不必依赖默认的 24 MB。
  const cache = createDerivedCache({ maxBuckets: 8, maxEntriesPerBucket: 4, maxBytes: 200 * 1024 });
  for (let i = 0; i < 12; i += 1) cache.set(`s-${i}`, 'fp', value());
  assert.ok(cache.totalBytes <= cache.maxBytes * 1.1,
    `超限后应回落到预算内，实际 ${cache.totalBytes} > ${cache.maxBytes}`);
  // 最后写入的那条必须还在：淘汰只该往前丢，不许把刚存的挤掉。
  assert.ok(cache.get('s-11', 'fp') !== undefined, '最新那条不能被挤掉');
  assert.equal(cache.get('s-0', 'fp'), undefined, '最旧的桶该被丢掉');
});

test('派生缓存：丢桶与清空都要把字节账带走', () => {
  const cache = createDerivedCache({ maxBytes: 4 * 1024 * 1024 });
  cache.set('a', 'f1', [{ text: 'x'.repeat(1000) }]);
  cache.set('a', 'f2', [{ text: 'y'.repeat(1000) }]);
  assert.ok(cache.totalBytes > 0);
  cache.drop('a');
  assert.equal(cache.totalBytes, 0, '桶丢了账必须同步归零');
  cache.set('b', 'f1', [{ text: 'z'.repeat(1000) }]);
  cache.clear();
  assert.equal(cache.totalBytes, 0, '全清后账也要归零');
});

test('派生缓存：覆盖同一指纹时先减掉旧那份，不许重复计', () => {
  const cache = createDerivedCache({ maxBytes: 4 * 1024 * 1024 });
  cache.set('a', 'fp', [{ text: 'x'.repeat(1000) }]);
  const first = cache.totalBytes;
  cache.set('a', 'fp', [{ text: 'x'.repeat(1000) }]);
  assert.equal(cache.totalBytes, first, '同键覆盖不该让账越记越多');
});
