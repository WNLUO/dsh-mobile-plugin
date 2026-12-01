// 2026-12-01：守住按轮分页取摘要的游标、正文隔离、权威 hasMore 与内联限量。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { deriveMessages, thinEntryMessages } = require('../lib/mobile/history-derive.js');
const { handleTurnSteps } = require('../lib/mobile/turn-step-pages.js');
const { noteLiveEvent } = require('../lib/mobile/live-steps.js');

const LONG = '这是一整段不该出现在清单里的正文'.repeat(20);
const SECRET = `TOPSECRET_${LONG}`;

function ev(type, data, seq) {
  return { type, seq, time: 1000 + seq, data };
}
const user = (seq, text) => ev('user/message', { id: `u${seq}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }, seq);
const assistant = (seq, turn, step, content) => ev('assistant/message', { turn, step, message: { id: `a${seq}`, role: 'assistant', content } }, seq);
const result = (seq, turn, step, callId, text, extra) => ev('tool/result', {
  turn,
  step,
  message: { source: { callId }, content: [{ type: 'text', text }] },
  ...(extra || {}),
}, seq);

function richConversation() {
  return [
    ev('turn/start', { turn: 1 }, 0),
    user(1, '检查文件'),
    assistant(2, 1, 1, [
      { type: 'reasoning', text: `这是摘要首行\n${LONG}` },
      { type: 'tool-call', id: 'c1', name: 'read', arguments: JSON.stringify({ file_path: '/tmp/a.md', payload: SECRET }) },
    ]),
    result(3, 1, 1, 'c1', `输出${SECRET}`, { meta: { diffs: [{ path: '/tmp/a.md', oldText: SECRET, newText: SECRET }] } }),
    assistant(4, 1, 2, [{ type: 'tool-call', id: 'c2', name: 'bash', arguments: JSON.stringify({ command: 'echo done' }) }]),
    result(5, 1, 2, 'c2', 'done'),
    ev('turn/end', { turn: 1, reason: { kind: 'completed' } }, 6),
  ];
}

/** n 个 bash 步骤都在同一条助手消息里，摘要 `echo step-i`，游标靠 callId 区分。 */
function manyStepsConversation(n) {
  const events = [ev('turn/start', { turn: 1 }, 0), user(1, '跑一批')];
  const content = [];
  for (let i = 0; i < n; i += 1) {
    content.push({ type: 'tool-call', id: `c${i}`, name: 'bash', arguments: JSON.stringify({ command: `echo step-${i}` }) });
  }
  events.push(assistant(2, 1, 1, content));
  for (let i = 0; i < n; i += 1) events.push(result(3 + i, 1, 1, `c${i}`, 'ok'));
  events.push(ev('turn/end', { turn: 1, reason: { kind: 'completed' } }, 3 + n));
  return events;
}

/** 按 beforeSeq 回最近一窗；hasMore 照实给，供有界翻页。 */
function fakeCtx(events, { page = 200 } = {}) {
  return {
    apiProxy: {
      sessions: {
        history: async (request) => {
          const { beforeSeq, maxMessages } = request.payload;
          const list = beforeSeq == null ? events : events.filter((item) => item.seq < beforeSeq);
          const size = Math.min(maxMessages || page, page);
          const window = list.slice(-size).map((item) => ({ type: 'event', event: item }));
          return { result: { ok: true, value: { events: window, hasMore: list.length > size } } };
        },
      },
    },
  };
}

function call(ctx, query) {
  return new Promise((resolve) => {
    const res = new EventEmitter();
    res.writes = [];
    res.writeHead = (status) => { res.status = status; };
    res.setHeader = () => {};
    res.end = (text) => {
      res.writableEnded = true;
      resolve({ status: res.status, body: JSON.parse(text) });
    };
    const url = `/api/mobile/v1/session/turn-steps?${new URLSearchParams(query)}`;
    handleTurnSteps(ctx, { url, headers: {} }, res);
  });
}

test('steps 里没有任何正文：推理全文、工具参数、输出、diff 一个字节都不进', async () => {
  const parsed = await call(fakeCtx(richConversation()), { sessionId: 's', turn: '1', limit: '200' });
  assert.equal(parsed.status, 200);
  const text = JSON.stringify(parsed.body.steps);
  for (const needle of [LONG, SECRET, 'diffs', 'payload', '输出']) {
    assert.equal(text.includes(needle), false, `正文 ${needle} 不该进 steps`);
  }
  assert.equal(parsed.body.steps[0].kind, 'think');
  assert.equal(parsed.body.steps[0].summary, '这是摘要首行');
  assert.equal(parsed.body.steps[1].summary, '/tmp/a.md');
  assert.equal(parsed.body.steps[1].state, 'ok');
  assert.equal(parsed.body.bytes, text.length);
});

test('第一次取最新 limit 步；带 cursor 取更早的，不重不漏', async () => {
  const ctx = fakeCtx(manyStepsConversation(50));
  const first = await call(ctx, { sessionId: 's', turn: '1', limit: '24' });
  assert.equal(first.status, 200);
  assert.equal(first.body.count, 50);
  assert.equal(first.body.steps.length, 24);
  assert.deepEqual(first.body.steps.map((step) => step.summary), Array.from({ length: 24 }, (_, i) => `echo step-${26 + i}`));
  assert.equal(first.body.hasMore, true);
  assert.equal(typeof first.body.nextCursor, 'string');

  const second = await call(ctx, { sessionId: 's', turn: '1', limit: '24', cursor: first.body.nextCursor });
  assert.equal(second.status, 200);
  assert.deepEqual(second.body.steps.map((step) => step.summary), Array.from({ length: 24 }, (_, i) => `echo step-${2 + i}`));
  assert.equal(second.body.hasMore, true);

  const third = await call(ctx, { sessionId: 's', turn: '1', limit: '24', cursor: second.body.nextCursor });
  assert.equal(third.status, 200);
  assert.deepEqual(third.body.steps.map((step) => step.summary), ['echo step-0', 'echo step-1']);
  assert.equal(third.body.hasMore, false);
  assert.equal(typeof third.body.nextCursor, 'string', '非空页即便到头也照给游标');

  const all = [...third.body.steps, ...second.body.steps, ...first.body.steps];
  assert.deepEqual(all.map((step) => step.summary), Array.from({ length: 50 }, (_, i) => `echo step-${i}`));

  const empty = await call(ctx, { sessionId: 's', turn: '1', limit: '24', cursor: third.body.nextCursor });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.steps, []);
  assert.equal(empty.body.hasMore, false);
  assert.equal(empty.body.nextCursor, undefined, '空页不给 nextCursor');
});

test('hasMore 权威：到头就 false；多窗口翻页也照实给', async () => {
  const short = await call(fakeCtx(richConversation()), { sessionId: 's', turn: '1', limit: '24' });
  assert.equal(short.body.steps.length, 3);
  assert.equal(short.body.hasMore, false);
  assert.equal(typeof short.body.nextCursor, 'string', '非空页仍给游标');

  const ctx = fakeCtx(manyStepsConversation(230), { page: 200 });
  const first = await call(ctx, { sessionId: 's', turn: '1', limit: '200' });
  assert.equal(first.body.count, 230);
  assert.equal(first.body.steps.length, 200);
  assert.equal(first.body.hasMore, true, '窗口里还有更老的 30 步');
  const last = await call(ctx, { sessionId: 's', turn: '1', limit: '200', cursor: first.body.nextCursor });
  assert.equal(last.body.steps.length, 30);
  assert.equal(last.body.hasMore, false);
});

test('内联限量：超过 24 条只留最新 24 条，count 仍是总数、stepsTruncated 带出去', () => {
  const items = deriveMessages(manyStepsConversation(30));
  const opener = items.find((item) => item.role === 'user');
  assert.ok(opener && opener.turnProcess);
  assert.equal(opener.turnProcess.count, 30);
  assert.equal(opener.turnProcess.steps.length, 24);
  assert.equal(opener.turnProcess.stepsTruncated, true);
  assert.equal(opener.turnProcess.steps[0].summary, 'echo step-6');
  assert.equal(opener.turnProcess.steps[23].summary, 'echo step-29');

  const thin = thinEntryMessages(items, { hasMore: false });
  const thinOpener = thin.find((item) => item.role === 'user');
  assert.equal(thinOpener.turnProcess.steps.length, 24);
  assert.equal(thinOpener.turnProcess.count, 30, '入口窗口里 count 还是总数');
  assert.equal(thinOpener.turnProcess.stepsTruncated, true);
});

test('内联未超限时不多截、也不带 stepsTruncated', () => {
  const items = deriveMessages(manyStepsConversation(3));
  const opener = items.find((item) => item.role === 'user');
  assert.equal(opener.turnProcess.steps.length, 3);
  assert.equal(opener.turnProcess.stepsTruncated, undefined);
});

test('还在跑的轮优先用直播副本，一次都不问宿主', async () => {
  const ctx = fakeCtx([]);
  ctx.apiProxy.sessions.history = async () => { throw new Error('跑着的那一轮不该去问宿主'); };
  noteLiveEvent(ctx, 'live-turn', ev('turn/start', { turn: 2 }, 1));
  noteLiveEvent(ctx, 'live-turn', ev('assistant/chunk', {
    turn: 2, step: 1, chunk: { type: 'tool-call-delta', id: 'lx', name: 'read', argumentsDelta: '{"file_path":"/tmp/live.md"}' },
  }, 2));
  // 身份帧到齐，参数才算完整，摘要这时才拼出来。
  noteLiveEvent(ctx, 'live-turn', assistant(3, 2, 1, [
    { type: 'tool-call', id: 'lx', name: 'read', arguments: '{"file_path":"/tmp/live.md"}' },
  ]));
  const parsed = await call(ctx, { sessionId: 'live-turn', turn: '2' });
  assert.equal(parsed.status, 200);
  assert.equal(parsed.body.count, 1);
  assert.equal(parsed.body.steps[0].kind, 'tool');
  assert.equal(parsed.body.steps[0].summary, '/tmp/live.md');
  assert.equal(parsed.body.hasMore, false);
});

test('参数校验：会话 / 轮次 / limit / 游标 / 子代理地址不合法回 400', async () => {
  const ctx = fakeCtx(manyStepsConversation(3));
  const cases = [
    { turn: '1' },
    { sessionId: 's' },
    { sessionId: 's', turn: '0' },
    { sessionId: 's', turn: '-1' },
    { sessionId: 's', turn: 'abc' },
    { sessionId: 's', turn: '1', limit: '0' },
    { sessionId: 's', turn: '1', limit: '201' },
    { sessionId: 's', turn: '1', limit: 'abc' },
    { sessionId: 's', turn: '1', cursor: '' },
    { sessionId: 's', turn: '1', cursor: 'not json' },
    { sessionId: 's', turn: '1', cursor: '["tool","c",2]' },
    { sessionId: 's', turn: '1', cursor: '["tool","nope",2,""]' },
    { sessionId: 's', turn: '1', parentSessionId: 'p' },
    { sessionId: 's', turn: '1', mode: 'bad' },
    { sessionId: 's', turn: '1', parentSessionId: 'p', mode: 'bad' },
  ];
  for (const query of cases) {
    const parsed = await call(ctx, query);
    assert.equal(parsed.status, 400, JSON.stringify(query));
    assert.equal(parsed.body.error.code, 'bad-request');
  }
});

test('找不到这一轮回 404 turn-not-found', async () => {
  const parsed = await call(fakeCtx(manyStepsConversation(3)), { sessionId: 's', turn: '99' });
  assert.equal(parsed.status, 404);
  assert.equal(parsed.body.error.code, 'turn-not-found');
});

test('取消：客户端 close 传给真实 history RPC，且不再派生 / 写响应', async () => {
  const res = new EventEmitter();
  res.writes = [];
  res.writeHead = () => {};
  res.setHeader = () => {};
  res.end = (text) => { res.writes.push(text); };
  let started;
  const ready = new Promise((resolve) => { started = resolve; });
  let seen;
  let release;
  const ctx = { apiProxy: { sessions: { history: (request, signal) => {
    seen = signal;
    started();
    return new Promise((resolve) => { release = () => resolve({ result: { ok: true, value: { events: [], hasMore: false } } }); });
  } } } };
  const pending = handleTurnSteps(ctx, { url: '/api/mobile/v1/session/turn-steps?sessionId=s&turn=1', headers: {} }, res);
  await ready;
  assert.ok(seen instanceof AbortSignal);
  res.emit('close');
  assert.equal(seen.aborted, true);
  release();
  await pending;
  assert.equal(res.writes.length, 0);
});

test('上游错误按 session-step 的错误码映射', async () => {
  for (const [code, status] of [['host-unavailable', 503], ['subagent-unauthorized', 403], ['session-not-found', 404]]) {
    const ctx = fakeCtx([]);
    ctx.apiProxy.sessions.history = async () => ({ result: { ok: false, error: { code, message: code } } });
    const parsed = await call(ctx, { sessionId: 's', turn: '1' });
    assert.equal(parsed.status, status, code);
    assert.equal(parsed.body.error.code, code);
  }
});
