// 2026-12-27：补「宿主对象错误要打出 code/message」的回归与 describeError 单元断言。
'use strict';

/**
 * 会话流声明心跳周期，首帧缺失可检测；所有退出路径结束响应。
 * 回归：实时 SSE 流「preamble 之后既不产出也不终止」。
 *
 * 现场（Defect D）：客户端只收到 `: connected`，之后连 15s 的 keepalive 都没有，
 * 连接一直挂到客户端自己的超时（实测 600s），relay 侧条目也一直挂着。
 * 根因是 stream.js 三处静默吞错：keepalive 写失败被吞、mux 循环抛错被吞、
 * res.end 失败被吞 —— 于是连接既不产出也不结束，host 永不发 T.httpEnd。
 *
 * 本用例锁死：任何一条退出路径都必须留下可 grep 的日志、清掉 keepalive 定时器、
 * 并且一定结束响应；非客户端主动断开时还要回写 `session/resync-required`，
 * 让客户端带 lastSeq 走 replay 重连，而不是把静默断流当成正常状态。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { handleStream, describeError } = require('../lib/mobile/stream.js');

/** 可控的假响应：write 可配置在第 N 次之后开始抛错（模拟 socket 已断）。 */
function response({ failAfter = Infinity } = {}) {
  const chunks = [];
  const listeners = {};
  return {
    chunks,
    ended: false,
    writes: 0,
    writeHead(status, headers) { this.headers = headers; },
    write(chunk) {
      if (this.writes >= failAfter) throw new Error('socket closed');
      this.writes += 1;
      chunks.push(String(chunk));
      return true;
    },
    end() { this.ended = true; },
    on(event, fn) { (listeners[event] ||= []).push(fn); },
    emit(event, ...args) { for (const fn of listeners[event] || []) fn(...args); },
  };
}

function request(url) {
  const req = new (require('node:events').EventEmitter)();
  req.url = url;
  req.headers = {};
  return req;
}

/** 从 SSE chunk 里提取 `data:` 行的 JSON。 */
function dataFrames(chunks) {
  const out = [];
  for (const chunk of chunks) {
    for (const line of String(chunk).split('\n')) {
      if (line.startsWith('data: ')) out.push(JSON.parse(line.slice(6).trim()));
    }
  }
  return out;
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** mux 生成器：一直挂住，直到 release() 被调用（模拟「连接开着但一帧都没有」）。 */
function controllableMux() {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  return { release, mux: async function* () { await gate; } };
}

function ctxWith(mux) {
  return {
    apiProxy: {
      events: { mux },
      sessions: { history: async () => ({ result: { ok: true, value: { events: [] } } }) },
    },
  };
}

/** 把 setInterval/clearInterval 换成可手动触发的桩，并捕获 stderr。 */
function harness() {
  const intervals = [];
  const logs = [];
  const realSetInterval = global.setInterval;
  const realClearInterval = global.clearInterval;
  const realWrite = process.stderr.write;
  global.setInterval = (fn, ms) => { const handle = { fn, ms, cleared: false, unref() { this.unreffed = true; } }; intervals.push(handle); return handle; };
  global.clearInterval = (handle) => { if (handle) handle.cleared = true; };
  process.stderr.write = (chunk) => { logs.push(String(chunk)); return true; };
  return {
    intervals,
    logs,
    restore() {
      global.setInterval = realSetInterval;
      global.clearInterval = realClearInterval;
      process.stderr.write = realWrite;
    },
  };
}

test('keepalive tick writes a comment line while the stream is open', async () => {
  const h = harness();
  const ctl = controllableMux();
  try {
    const res = response();
    const pending = handleStream(ctxWith(ctl.mux), request('/api/mobile/v1/session/stream?sessionId=s-1'), res);
    await flush();
    assert.equal(h.intervals.length, 1, 'SSE 流必须装一个 15s keepalive 定时器');
    assert.equal(h.intervals[0].ms, 15_000);
    assert.equal(res.headers['x-dsh-heartbeat-ms'], '15000', '响应头声明心跳，首帧未到也能检测静默');
    assert.equal(h.intervals[0].unreffed, true, 'keepalive 定时器必须 unref，否则关停要等下一次 tick');
    h.intervals[0].fn();
    assert.ok(res.chunks.some((c) => c.includes(': keepalive')), 'keepalive 必须真的写出去');
    ctl.release();
    await pending;
  } finally { h.restore(); }
});

test('keepalive write failure ends the stream instead of spinning forever', async () => {
  const h = harness();
  const ctl = controllableMux();
  try {
    // 第 1 次写（`: connected`）成功，之后的写都抛错 —— 模拟客户端已经消失。
    const res = response({ failAfter: 1 });
    const pending = handleStream(ctxWith(ctl.mux), request('/api/mobile/v1/session/stream?sessionId=s-1'), res);
    await flush();
    h.intervals[0].fn();
    assert.equal(res.ended, true, '写失败后必须结束响应，否则 relay 永远收不到 httpEnd');
    assert.equal(h.intervals[0].cleared, true, '写失败后必须清掉 keepalive 定时器');
    assert.ok(h.logs.some((l) => l.includes('keepalive write failed')), '写失败必须留下日志');
    ctl.release();
    await pending;
  } finally { h.restore(); }
});

test('a mux loop that throws ends the stream and signals a resync', async () => {
  const h = harness();
  try {
    const res = response();
    const mux = async function* () { throw new Error('mux transport died'); };
    await handleStream(ctxWith(mux), request('/api/mobile/v1/session/stream?sessionId=s-1'), res);

    assert.equal(res.ended, true);
    assert.equal(h.intervals[0].cleared, true);
    assert.ok(
      h.logs.some((l) => l.includes('mux loop threw') && l.includes('mux transport died')),
      'mux 抛错必须留下日志（旧实现是静默 catch）',
    );
    const frames = dataFrames(res.chunks);
    assert.equal(frames.at(-1).type, 'session/resync-required', '必须让客户端带 lastSeq 重连重放');
    assert.equal(frames.at(-1).oldestSeq, 1);
  } finally { h.restore(); }
});

test('a mux loop that ends cleanly still terminates the response', async () => {
  const h = harness();
  try {
    // 旧实现在这里既没有事件也没有终止帧：客户端静默挂到超时。
    const res = response();
    const mux = async function* () { /* 立刻结束，一帧都不产出 */ };
    await handleStream(ctxWith(mux), request('/api/mobile/v1/session/stream?sessionId=s-1'), res);

    assert.equal(res.ended, true, '循环正常结束也必须结束响应');
    assert.equal(h.intervals[0].cleared, true);
    const frames = dataFrames(res.chunks);
    assert.equal(frames.at(-1).type, 'session/resync-required');
    assert.equal(frames.at(-1).oldestSeq, 1);
  } finally { h.restore(); }
});

test('the resync signal resumes after the last delivered seq', async () => {
  const h = harness();
  try {
    const res = response();
    const mux = async function* () {
      yield { rpcId: 'mux-1', payload: { type: 'session/event', sessionId: 's-1', event: { type: 'assistant/message', seq: 7, data: {}, time: 7 } } };
    };
    await handleStream(ctxWith(mux), request('/api/mobile/v1/session/stream?sessionId=s-1'), res);
    const frames = dataFrames(res.chunks);
    assert.equal(frames.at(-1).type, 'session/resync-required');
    assert.equal(frames.at(-1).oldestSeq, 8, 'resync 必须从已交付水位 +1 开始，否则客户端会漏事件');
  } finally { h.restore(); }
});

test('a client-initiated disconnect does not emit a resync frame', async () => {
  const h = harness();
  try {
    const res = response();
    // 客户端断开 → res 'close' → ac.abort()；此时不该再往死 socket 里写 resync。
    const mux = async function* (_request, signal) {
      res.emit('close');
      await flush();
      if (signal.aborted) return;
      yield { rpcId: 'mux-1', payload: { type: 'session/event', sessionId: 's-1', event: { type: 'assistant/message', seq: 1, data: {}, time: 1 } } };
    };
    await handleStream(ctxWith(mux), request('/api/mobile/v1/session/stream?sessionId=s-1'), res);
    const frames = dataFrames(res.chunks);
    assert.deepEqual(frames, []);
    assert.equal(res.ended, true, '客户端断开也要把响应收尾，不能留着');
  } finally { h.restore(); }
});

test('stream.js keeps no silent catch on its failure paths', () => {
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'lib', 'mobile', 'stream.js'), 'utf8');
  for (const needle of [
    "logStream(sessionId, 'keepalive write failed', error)",
    "logStream(sessionId, 'mux loop threw', error)",
    "logStream(sessionId, 'stream end failed', error)",
    "logStream(sessionId, 'replay failed', error)",
    "logStream(sessionId, 'writeHead failed', error)",
  ]) {
    assert.ok(source.includes(needle), `stream.js 缺少诊断日志：${needle}`);
  }
  assert.ok(!/catch\s*\{\s*\/\*\s*客户端断开或流结束/.test(source), 'mux 循环不得再静默吞错');
  // 保活定时器只是保活：它不该把进程退出按在 15s 一拍上（宿主/worker 关停时事件循环
  // 会被它拖住，收尾要等到下一次 tick）。设备级流同理，见 test/device-events.test.cjs。
  assert.ok(source.includes('keepAlive.unref()'), 'keepalive 定时器必须 unref');
  // close 与 error 都要 abort：Node 在连接坏掉时发的是 'error'，只绑 close 会漏。
  // 2026-12-10：error 分支顺带把「响应先关」记进收尾日志，行为不变、只多一个标记，
  // 所以断言按正则匹配而不钉死整行字面量。
  assert.match(source, /res\.on\('error', \(\) => \{[^}]*ac\.abort\(\)[^}]*\}\)|res\.on\('error', \(\) => ac\.abort\(\)\)/, 'res 的 error 事件没有中止订阅');
});

// 连接坏掉时 Node 在 res 上发 'error'，不一定会发 'close'。旧实现只绑了 close，于是
// 'error' 既没人接（未捕获异常）也没把订阅中止，收尾分支还以为客户端在、往死 socket
// 里写一帧 resync。
test('响应 error 也要中止订阅（不只是 close）', async () => {
  const h = harness();
  try {
    const res = response();
    const mux = async function* (_request, signal) {
      res.emit('error', new Error('socket hang up'));
      await flush();
      if (signal.aborted) return;
      yield { rpcId: 'mux-1', payload: { type: 'session/event', sessionId: 's-1', event: { type: 'assistant/message', seq: 1, data: {}, time: 1 } } };
    };
    await handleStream(ctxWith(mux), request('/api/mobile/v1/session/stream?sessionId=s-1'), res);
    assert.deepEqual(dataFrames(res.chunks), [], '连接已坏，不该再往死 socket 里写 resync');
    assert.equal(res.ended, true);
  } finally { h.restore(); }
});

// ─────────────────────────────────────────────────────────────────────────────
// 数据心跳：让 App 自己数得到「这条流还在说话」
// ─────────────────────────────────────────────────────────────────────────────
// 注释行（`: keepalive`）只是保活，客户端一个事件都收不到。而「流被正常收尾」（中转重启、
// 隧道掉了、宿主自己结束响应）在 App 那边看起来和「这条流还开着」一模一样 ——
// react-native-sse 在 readyState 走到 DONE 时既不派发 error 也不派发 close。所以每一拍
// 保活还要补一帧**数据**心跳，App 两拍没收到就主动断开重连。
test('每拍保活同时写一帧 session/heartbeat 数据帧', async () => {
  const h = harness();
  const ctl = controllableMux();
  try {
    const res = response();
    const pending = handleStream(ctxWith(ctl.mux), request('/api/mobile/v1/session/stream?sessionId=s-1'), res);
    await flush();
    h.intervals[0].fn();
    const frames = dataFrames(res.chunks);
    const beat = frames.find((f) => f.type === 'session/heartbeat');
    assert.ok(beat, 'keepalive 那一拍必须写一帧 session/heartbeat');
    assert.equal(beat.sessionId, 's-1');
    assert.equal(beat.seq, undefined, '心跳没有事件身份，绝不能带 seq（会污染回放水位）');
    ctl.release();
    await pending;
  } finally { h.restore(); }
});

test('心跳写失败按客户端已消失收尾，不空转', async () => {
  const h = harness();
  const ctl = controllableMux();
  try {
    // 第 1 次写（`: connected`）成功，第 2 次（注释行）也成功，心跳那一次开始抛错。
    const res = response({ failAfter: 2 });
    const pending = handleStream(ctxWith(ctl.mux), request('/api/mobile/v1/session/stream?sessionId=s-1'), res);
    await flush();
    h.intervals[0].fn();
    assert.equal(res.ended, true, '心跳写不出去也必须收尾，否则 relay 永远收不到 httpEnd');
    assert.equal(h.intervals[0].cleared, true);
    assert.ok(h.logs.some((l) => l.includes('heartbeat write failed')), '必须留下可 grep 的日志');
    ctl.release();
    await pending;
  } finally { h.restore(); }
});

test('心跳在软水位上不被 shed（丢了它 App 会把健康的流判死）', () => {
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'lib', 'mobile', 'stream.js'), 'utf8');
  assert.ok(/shedWhenBuffered: \(value\) => !isApprovalPayload\(value\) && !isLivenessHeartbeat\(value\)/.test(source),
    '心跳必须和审批帧一样被保住：软水位上丢了它，App 会在 35s 后重连一条完全健康的连接');
  assert.ok(!/lastDeliveredSeq = .*heartbeat/.test(source), '心跳不带 seq，绝不能推进回放水位');
});

test('心跳间隔与 App 认的一致（跨仓契约）', (t) => {
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'mobile', 'stream.js'), 'utf8');
  assert.ok(/const HEARTBEAT_MS = 15_000;/.test(source), 'stream.js 的 HEARTBEAT_MS 必须是 15s');
  const appLivenessPath = path.join(__dirname, '..', '..', 'app', 'src', 'services', 'viewmodels', 'stream-liveness.ts');
  // 插件被单独检出（公开发布仓库）时没有主仓的 app/：那半边跳过，宿主这半边照旧钉住。
  if (!fs.existsSync(appLivenessPath)) {
    t.diagnostic(`${appLivenessPath} 不存在（插件单独检出），跳过 App 侧比对`);
    return;
  }
  const appLiveness = fs.readFileSync(appLivenessPath, 'utf8');
  assert.ok(/export const STREAM_HEARTBEAT_MS = 15_000;/.test(appLiveness),
    'App 侧的 STREAM_HEARTBEAT_MS 必须同样是 15s');
});

// 2026-12-27：宿主桥把业务错误归一成 `{code,message}` 纯对象（host-bridge/transport.js 的
// errorOf），readTurnEvents 又把它原样 `throw error`；旧日志只认 Error、其余 String()，
// 现场只剩一条 `turn facts initial read failed: [object Object]`，判断不出真实原因。
test('宿主返回的对象错误要打出 code/message，不能是 [object Object]', async () => {
  const h = harness();
  const ctl = controllableMux();
  const ctx = {
    apiProxy: {
      events: { mux: ctl.mux },
      sessions: {
        history: async () => ({
          result: { ok: false, error: { code: 'host-unavailable', message: '这台电脑没有注册 sessions/history' } },
        }),
      },
    },
  };
  try {
    const res = response();
    const pending = handleStream(ctx, request('/api/mobile/v1/session/stream?sessionId=s-1'), res);
    await flush();
    ctl.release();
    await pending;
  } finally { h.restore(); }
  const line = h.logs.find((entry) => entry.includes('turn facts initial read failed'));
  assert.ok(line, '读本轮事实失败的路径必须留痕');
  assert.ok(
    line.includes('host-unavailable: 这台电脑没有注册 sessions/history'),
    `日志要带 code 与 message，实际：${line}`,
  );
  assert.ok(!line.includes('[object Object]'), '对象错误不许再打成 [object Object]');
});

test('describeError：Error 用 message，对象拼 code: message，循环引用退化为 String', () => {
  assert.equal(describeError(Object.assign(new Error('请求已中断'), { code: 'aborted' })), 'aborted: 请求已中断');
  assert.equal(describeError(new Error('socket hang up')), 'socket hang up');
  assert.equal(describeError({ code: 'host-unavailable', message: '宿主没这个能力' }), 'host-unavailable: 宿主没这个能力');
  assert.equal(describeError({ code: 'host-unsupported' }), 'host-unsupported');
  assert.equal(describeError({ message: '只有原因' }), '只有原因');
  assert.equal(describeError('纯文本'), '纯文本');
  assert.equal(describeError(null), '');
  const cyclic = {};
  cyclic.self = cyclic;
  assert.equal(describeError(cyclic), '[object Object]', 'JSON.stringify 抛错只能退化成 String，绝不能反过来把记日志弄崩');
});
