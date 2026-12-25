// 2026-12-11：首次出现不再算「变了」、重连补发只带最近一段（真机 5768 帧/2 秒的回归）。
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
const { EventEmitter } = require('node:events');
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createSessionStatusSignal, statusOf, REPLAY_LIMIT, REPLAY_WINDOW_MS,
} = require('../lib/shared/session-status-signal.js');
const { statusSignal } = require('../lib/shared/session-status-signal.js');
const { handleDeviceStream } = require('../lib/mobile/events.js');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const PUSHER = read('lib/mirror/pusher.cjs');
const EVENTS = read('lib/mobile/events.js');

const row = (sessionId, extra = {}) => ({ sessionId, running: false, completed: false, ...extra });

test('首次同步一帧都不打：首次出现不是「变化」，清单本来带着每行状态', () => {
  const signal = createSessionStatusSignal();
  const seen = [];
  signal.onChange((event) => seen.push(event));
  const count = signal.sync([
    row('a', { running: true }),
    row('b', { completed: true, lastTurn: { turn: 1, endedAt: 5, status: 'completed' } }),
  ]);
  assert.equal(count, 0);
  assert.deepEqual(seen, []);
  // 答案仍然留着：重连补发按它取，不用等下一份清单。
  assert.deepEqual(signal.snapshot().map((entry) => entry.sessionId), ['a', 'b']);
  // 但「第一次见到」的行不进补发窗口：它们由清单负责，否则每十分钟都会撞上限额。
  assert.deepEqual(signal.recent(), []);
  signal.sync([row('a', { running: true }), row('b', { completed: true })]);
  const recent = signal.recent();
  assert.deepEqual(recent.map((entry) => entry.sessionId), ['b']);
  assert.equal(recent[0].status.completed, true);
});

test('大清单首次同步不打帧（真机 5768 帧的现场：上万条也只是一次 sync）', () => {
  const signal = createSessionStatusSignal();
  let calls = 0;
  signal.onChange(() => { calls += 1; });
  const items = Array.from({ length: 5000 }, (_, i) => row(`s${i}`, { running: i % 7 === 0 }));
  assert.equal(signal.sync(items), 0);
  assert.equal(calls, 0, '首次出现就开始逐条推，重连一次就是几千帧');
  signal.sync([row('s1', { running: true }), ...items.slice(1)]);
  assert.equal(calls, 1, '真变了才推，而且只推那一条');
});

test('重连补发只带最近一段：窗口外的老状态不补，条数封顶，新的在前', () => {
  const signal = createSessionStatusSignal();
  const oldAt = Date.now() - REPLAY_WINDOW_MS - 60000;
  const realNow = Date.now;
  try {
    Date.now = () => oldAt;
    signal.sync([row('old', { running: true }), row('kept', { running: false })]);
    Date.now = realNow;
    signal.sync([row('old', { running: true }), row('kept', { running: true })]);
  } finally {
    Date.now = realNow;
  }
  const recent = signal.recent();
  assert.deepEqual(recent.map((entry) => entry.sessionId), ['kept'], '窗口外的 old 不该补发');
  const capped = signal.recent({ windowMs: REPLAY_WINDOW_MS, limit: 1 });
  assert.equal(capped.length, 1);
  assert.equal(REPLAY_LIMIT <= 500 && REPLAY_LIMIT > 0, true, '补发上限必须在个位数百以内');
});

test('内容没变一条都不推（每 500ms 构建一次清单，不能变成每拍一帧）', () => {
  const signal = createSessionStatusSignal();
  let calls = 0;
  signal.onChange(() => { calls += 1; });
  const items = [row('a', { running: true }), row('b')];
  signal.sync(items);
  assert.equal(calls, 0, '首次出现不是变化');
  signal.sync(items.map((item) => ({ ...item })));
  assert.equal(calls, 0);
  signal.sync([{ ...items[0], running: false }, items[1]]);
  assert.equal(calls, 1, '真变了才推');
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
  signal.sync([row('a')]);
  assert.equal(signal.sync([row('a', { running: true })]), 1);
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
    /sharedStatusSignal\.recent\(\{[\s\S]{0,80}windowMs: STATUS_REPLAY_WINDOW_MS, limit: STATUS_REPLAY_LIMIT,[\s\S]{0,160}type: 'device\/session-state'/,
    '这条流没有 Last-Event-ID，重连必须补发，但只补最近一段并封顶',
  );
  assert.match(EVENTS, /unsubscribeStatus\(\);/, '收尾不退订会让断掉的连接继续被回调');
});

test('重连补发保留变化时刻并按时间正序发送：旧 running:true 不冒充刚刚确认', () => {
  assert.match(
    EVENTS,
    /sharedStatusSignal\.recent\(\{[\s\S]{0,120}\}\)\.reverse\(\)[\s\S]{0,200}at: entry\.at/,
    '补发帧的 at 必须取 entry.at，并按正序发送；用 Date.now() 会让几分钟前的旧状态压掉已收尾的清单',
  );
});

test('实跑设备流重连：补发帧带着各自原本的变化时刻，且按时间正序到达', async () => {
  const realNow = Date.now;
  const t0 = realNow() - 180_000;
  const t1 = realNow() - 120_000;
  const t2 = realNow() - 40_000;
  try {
    statusSignal.reset();
    Date.now = () => t0;
    statusSignal.sync([row('older', { running: false }), row('newer', { running: true })]);
    Date.now = () => t1;
    statusSignal.sync([row('older', { running: true }), row('newer', { running: true })]);
    Date.now = () => t2;
    statusSignal.sync([row('older', { running: true }), row('newer', { running: false })]);
  } finally {
    Date.now = realNow;
  }
  const written = [];
  const res = new EventEmitter();
  res.writeHead = () => {};
  res.write = (chunk) => { written.push(String(chunk)); return true; };
  res.end = () => {};
  const req = { headers: {}, __dshRecord: { deviceId: 'dev' } };
  const ctx = { apiProxy: { events: {
    mux: async function* () {},
    host: async function* () {},
  } } };
  await handleDeviceStream(ctx, req, res);
  const states = written
    .filter((chunk) => chunk.includes('"type":"device/event"'))
    .map((chunk) => {
      const line = chunk.split('\n').find((l) => l.startsWith('data: '));
      return line && JSON.parse(line.slice(6)).payload;
    })
    .filter((payload) => payload && payload.type === 'device/session-state');
  assert.deepEqual(
    states.map((entry) => [entry.sessionId, entry.at]),
    [['older', t1], ['newer', t2]],
    '补发按变化时刻正序，且 at 是各自变化时的宿主时刻，不是重连当下',
  );
  statusSignal.reset();
});
