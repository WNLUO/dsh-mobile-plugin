'use strict';
// 工具结果记录表：倒着分页时「调用在这一页、结果在下一页」那一段要靠它补齐。
//
// 钉三件事：记下来的能查回来、重复记不覆盖先到的那份（结果不会变）、两个上限都当真
// （每会话的条数、同时记几条会话）。
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  rememberToolResults,
  toolResultsFor,
  clearToolResults,
  MAX_CALLS_PER_SESSION,
  MAX_SESSIONS,
} = require('../lib/mobile/tool-result-cache.js');

test('记下来的结果能按会话查回来', () => {
  clearToolResults();
  rememberToolResults('s1', new Map([['call-1', { images: [{ attachmentId: 'a' }] }]]));
  assert.equal(toolResultsFor('s1').get('call-1').images[0].attachmentId, 'a');
  assert.equal(toolResultsFor('s2'), null, '别的会话不该看见');
  clearToolResults();
});

test('重复记同一次调用不覆盖先到的那一份', () => {
  clearToolResults();
  rememberToolResults('s1', new Map([['call-1', { state: 'first' }]]));
  rememberToolResults('s1', new Map([['call-1', { state: 'second' }]]));
  assert.equal(toolResultsFor('s1').get('call-1').state, 'first');
  clearToolResults();
});

test('每会话条数有上限，最旧的先走', () => {
  clearToolResults();
  const many = new Map();
  for (let i = 0; i < MAX_CALLS_PER_SESSION + 10; i += 1) many.set(`call-${i}`, { i });
  rememberToolResults('s1', many);
  const bucket = toolResultsFor('s1');
  assert.equal(bucket.size, MAX_CALLS_PER_SESSION);
  assert.equal(bucket.has('call-0'), false, '最早那几条该被淘汰');
  assert.equal(bucket.has(`call-${MAX_CALLS_PER_SESSION + 9}`), true);
  clearToolResults();
});

test('同时只记最近的几条会话', () => {
  clearToolResults();
  for (let i = 0; i < MAX_SESSIONS + 2; i += 1) rememberToolResults(`s-${i}`, new Map([['c', { i }]]));
  assert.equal(toolResultsFor('s-0'), null, '最旧的那条会话该被挤掉');
  assert.ok(toolResultsFor(`s-${MAX_SESSIONS + 1}`), '最新那条还在');
  clearToolResults();
});

test('没有会话 id 时什么都不记（测试与合成事件走这条路）', () => {
  clearToolResults();
  rememberToolResults(undefined, new Map([['c', { i: 1 }]]));
  rememberToolResults('', new Map([['c', { i: 1 }]]));
  assert.equal(toolResultsFor(undefined), null);
  assert.equal(toolResultsFor(''), null);
});

// issue #172：这张表以前只按「条数 × 会话数」封顶，长输出/带图结果单条就能几十 KB，
// 16000 条的名义上限管不住内存。下面钉字节上限真的会触发、记账在增删处都对得上。
test('字节超上限时从最旧的会话开始整条丢，记账跟着减', () => {
  clearToolResults();
  const { toolResultsTotalBytes, MAX_TOTAL_BYTES } = require('../lib/mobile/tool-result-cache.js');
  assert.equal(toolResultsTotalBytes(), 0, '清空后应当归零');
  // 每条约 2 MB 的文本（UTF-16 估算约 4 MB），塞 20 条就必超 32 MB；条数上限是 8 条会话。
  const big = 'z'.repeat(2 * 1024 * 1024);
  for (let i = 0; i < 20; i += 1) rememberToolResults(`bytes-${i}`, new Map([['c', { text: big }]]));
  assert.ok(toolResultsTotalBytes() > 0, '记账必须真的在记（为 0 说明写入路径没记账）');
  assert.ok(toolResultsTotalBytes() <= MAX_TOTAL_BYTES * 1.1,
    `超限后应回落到预算内，实际 ${toolResultsTotalBytes()}`);
  // 关键区分：没有字节淘汰时，条数上限（8 条会话）会留下 8 条；有字节淘汰时只剩 7 条。
  // 没有这一句，把记账删了的变异也能蒙混过关（总量恒 0 → 永不超限 → 8 条照留）。
  let kept = 0;
  for (let i = 0; i < 20; i += 1) if (toolResultsFor(`bytes-${i}`)) kept += 1;
  assert.ok(kept < 8, `字节门槛要真起作用：本该只剩 7 条会话，实际留了 ${kept} 条`);
  assert.equal(toolResultsFor('bytes-0'), null, '最旧那条会话该被整条丢掉');
  assert.ok(toolResultsFor('bytes-19'), '最新那条还在');
  clearToolResults();
  assert.equal(toolResultsTotalBytes(), 0);
});

test('删一条会话的字节账跟着减，不留孤儿', () => {
  clearToolResults();
  const { toolResultsTotalBytes } = require('../lib/mobile/tool-result-cache.js');
  rememberToolResults('orphan-a', new Map([['c', { text: 'x'.repeat(1000) }]]));
  const after = toolResultsTotalBytes();
  assert.ok(after > 0);
  clearToolResults('orphan-a');
  assert.equal(toolResultsTotalBytes(), 0, '桶删了账必须同步归零，否则上限会提前误触发');
});
