// 2026-12-09：新增「每行状态」直推通道的守卫（替代只能等清单的旧路径）。
'use strict';

/**
 * 守卫：会话状态按行直推。
 *
 * 真机现象：侧栏那一行停在「进行中」或「已完成」，而对话页显示的是另一回事。根因不是长连接
 * 断了，是侧栏只有清单这一条路：清单带条件刷新与缓存，慢一拍是常态，状态就得等一份「真的
 * 变了内容」的清单才动。这条通道把每行状态直接推下去，收到就改那一行。
 *
 * 本用例测三件事：
 *  1. 状态总线的判重与快照（变化才推、未变不推、重连能补发）；
 *  2. 推送调度器只在**真的带回 items** 的那一份清单上同步（unchanged / 旧副本不覆盖答案）；
 *  3. 设备流订阅它、按 `device/session-state` 写帧、连接时补发、收尾退订。
 */

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSessionStatusSignal, statusOf } = require('../lib/shared/session-status-signal.js');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const PUSHER = read('lib/mirror/pusher.cjs');
const EVENTS = read('lib/mobile/events.js');

const row = (sessionId, extra = {}) => ({ sessionId, running: false, completed: false, ...extra });

test('首次同步把每条都广播一遍（手机连上就有答案）', () => {
  const signal = createSessionStatusSignal();
  const seen = [];
  signal.onChange((event) => seen.push(event));
  const count = signal.sync([
    row('a', { running: true }),
    row('b', { completed: true, lastTurn: { turn: 1, endedAt: 5, status: 'completed' } }),
  ]);
  assert.equal(count, 2);
  assert.deepEqual(seen.map((event) => event.sessionId), ['a', 'b']);
  assert.equal(seen[0].status.running, true);
  assert.equal(seen[1].status.completed, true);
  assert.equal(seen[1].status.lastTurn.turn, 1);
});

test('内容没变一条都不推（每 500ms 构建一次清单，不能变成每拍一帧）', () => {
  const signal = createSessionStatusSignal();
  let calls = 0;
  signal.onChange(() => { calls += 1; });
  const items = [row('a', { running: true }), row('b')];
  signal.sync(items);
  assert.equal(calls, 2);
  signal.sync(items.map((item) => ({ ...item })));
  assert.equal(calls, 2);
});

test('只推变了的那一行，别的行不跟着重发', () => {
  const signal = createSessionStatusSignal();
  const seen = [];
  signal.onChange((event) => seen.push(event.sessionId));
  signal.sync([row('a', { running: true }), row('b', { running: true })]);
  seen.length = 0;
  signal.sync([row('a', { running: false, completed: true }), row('b', { running: true })]);
  assert.deepEqual(seen, ['a']);
});

test('状态字段集合固定：标题 / 预览之类不进这条通道', () => {
  const status = statusOf({
    sessionId: 'a', running: true, completed: false,
    title: '不该出现', lastMessage: { text: '也不该出现' }, pendingInteraction: 'approval',
  });
  assert.deepEqual(Object.keys(status).sort(), ['completed', 'pendingInteraction', 'running']);
});

test('快照按当前清单顺序保留每行当前答案（重连补发用）', () => {
  const signal = createSessionStatusSignal();
  signal.sync([row('b', { running: true }), row('a', { completed: true })]);
  assert.deepEqual(signal.snapshot().map((entry) => entry.sessionId), ['b', 'a']);
  signal.sync([row('a', { completed: true })]);
  assert.deepEqual(signal.snapshot().map((entry) => entry.sessionId), ['a']);
});

test('订阅者抛错不拖垮推送方（调用方是 500ms 的镜像推送链）', () => {
  const signal = createSessionStatusSignal();
  const seen = [];
  signal.onChange(() => { throw new Error('bad subscriber'); });
  signal.onChange((event) => seen.push(event.sessionId));
  assert.equal(signal.sync([row('a')]), 1);
  assert.deepEqual(seen, ['a']);
});

test('推送调度器：只在真的带回 items 的那份清单上同步', () => {
  assert.match(PUSHER, /syncSessionStatuses\(sessionsBody\);/, '清单落地处必须同步状态');
  assert.match(
    PUSHER,
    /const items = sessionsBody && sessionsBody\.body && Array\.isArray\(sessionsBody\.body\.items\)[\s\S]{0,80}if \(items\) statusSignal\.sync\(items\);/,
    'unchanged / 旧副本不带 items，拿它 sync 会把状态当成全变了重推一遍',
  );
});

test('设备流：订阅状态总线、按 device/session-state 写帧、连上补发、收尾退订', () => {
  assert.match(EVENTS, /sharedStatusSignal\.onChange\(/, '没订阅就一帧状态也发不出去');
  assert.match(
    EVENTS,
    /type: 'device\/session-state', sessionId: event\.sessionId, state: event\.status, at: event\.at/,
    '帧形状必须带 sessionId 与完整状态',
  );
  assert.match(
    EVENTS,
    /for \(const entry of sharedStatusSignal\.snapshot\(\)\)[\s\S]{0,200}type: 'device\/session-state'/,
    '这条流没有 Last-Event-ID，重连必须补发当前状态',
  );
  assert.match(EVENTS, /unsubscribeStatus\(\);/, '收尾不退订会让断掉的连接继续被回调');
});
