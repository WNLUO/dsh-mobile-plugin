// 2026-12-27：设备流日志的对象错误要打出 code/message，不再是 [object Object]。
// 2026-12-26：设备级正文帧补本机图片改写的守卫（实时与补缺口两条路）。
// 清单摘要覆盖事件双形状转发、正文剥离及同断言内存变异。
/**
 * 设备级 SSE（`/api/v1/events/stream`）的两组守卫。
 *
 * 前半部分钉「这条流只放行列表相关的轻量帧」——白名单、slim、稳定 seq id、信封字段，
 * 以及客户端断开必须 abort 订阅。
 *
 * 后半部分是这次补的两件事，都属于「连着却一帧不发」那一类看不见的故障：
 *  1. **失败路径必须留 `device/stream` 日志**：循环抛错与正常收尾都要写，收尾那行带
 *     `loopEnded/aborted/clientGone/frames` 四个值；不许再出现裸 catch（否则宿主日志里
 *     分不出是客户端断开、正常收尾还是循环抛错）。
 *  2. **连上时必须 `replayKnownSignals()`**：这条流没有 Last-Event-ID 续传，断流窗口里
 *     的清单 revision 与各会话水位要照信号总线的快照补发一帧。补发**只读不 bump**，
 *     所以它不会制造新变更；也正因为读的是单例信号，**bump 过的用例必须排在本文件最后**
 *     （前面的用例都假设「连上时没有任何已知信号」，多一帧就红）。
 */

'use strict';

const { EventEmitter } = require('node:events');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-device-events-home-'));
const { handleDeviceStream } = require('../lib/mobile/events.js');
const { readBodyCatchUpPage } = require('../lib/mobile/stream.js');
const { listSignal: sharedListSignal } = require('../lib/shared/list-signal.js');
const { sessionSignal: sharedSessionSignal } = require('../lib/shared/session-signal.js');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'lib', 'mobile', 'events.js'), 'utf8');

function response() {
  const chunks = [];
  const listeners = {};
  return {
    chunks,
    writeHead(status, headers) { this.status = status; this.headers = headers; },
    write(chunk) { chunks.push(String(chunk)); return true; },
    end() { this.ended = true; },
    on(event, fn) { (listeners[event] ||= []).push(fn); },
    once(event, fn) { const wrap = (...args) => { this.off(event, wrap); fn(...args); }; this.on(event, wrap); },
    off(event, fn) { const list = listeners[event]; if (list) { const i = list.indexOf(fn); if (i >= 0) list.splice(i, 1); } },
    emit(event, ...args) { for (const fn of [...(listeners[event] || [])]) fn(...args); },
  };
}

function request() {
  return new EventEmitter();
}

function framesFrom(res) {
  const frames = [];
  for (const chunk of res.chunks) {
    for (const line of String(chunk).split('\n')) {
      if (line.startsWith('data: ')) frames.push(JSON.parse(line.slice(6).trim()));
    }
  }
  return frames;
}

async function streamWith(frames, req = request(), openStream = handleDeviceStream) {
  const res = response();
  const ctx = { apiProxy: { events: { mux: async function* (_request, signal) {
    for (const frame of frames) {
      if (signal.aborted) return;
      yield frame;
    }
  } } } };
  await openStream(ctx, req, res);
  return { req, res, events: framesFrom(res) };
}

function memoryDeviceStream(before, after) {
  const file = require.resolve('../lib/mobile/events.js');
  assert.equal(SOURCE.split(before).length, 2, '变异必须命中唯一生产逻辑');
  const instance = new Module(file, module);
  instance.filename = file;
  instance.paths = Module._nodeModulePaths(path.dirname(file));
  instance._compile(SOURCE.replace(before, after), file);
  return instance.exports.handleDeviceStream;
}

/** 一张只有文件头、宽高字段是真的假 PNG（宽 3 高 2）。 */
function fakePng(width = 3, height = 2) {
  const buf = Buffer.alloc(32);
  buf[0] = 0x89;
  buf.write('PNG', 1, 'latin1');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

async function eventShapeContract(openStream = handleDeviceStream, shape = 'type') {
  for (const [index, type] of ['turn/start', 'turn/end', 'session/title', 'session/disposed'].entries()) {
    const event = shape === 'type'
      ? { type, seq: index + 1, time: 42, data: { content: '不应转发的正文' } }
      : { seq: index + 1, time: 42, data: { type, content: '不应转发的正文' } };
    const result = await streamWith([{ payload: { type: 'session/event', sessionId: 's-shape', event } }], request(), openStream);
    assert.equal(result.events.length, 1, `${shape} 形状的 ${type} 必须转发`);
    assert.equal(result.events[0].eventId, `s-shape:${index + 1}`);
    assert.deepEqual(result.events[0].payload, {
      type: 'session/event', sessionId: 's-shape',
      event: { ...(shape === 'type' ? { type } : {}), seq: index + 1, time: 42, ...(shape === 'data.type' ? { data: { type } } : {}) },
    });
  }
}

test('forwards only list-relevant session/event frames, slimmed, with a stable seq id', async () => {
  const payload = { type: 'session/event', sessionId: 's-1', event: { type: 'turn/start', seq: 42, data: { type: 'turn/start', ok: true } } };
  const result = await streamWith([{ rpcId: 'mux-rpc', payload }]);
  assert.equal(result.events.length, 1);
  assert.deepEqual(result.events[0], {
    type: 'device/event', version: 1, eventId: 's-1:42', sessionId: 's-1', rpcId: 'mux-rpc',
    // Message content is stripped on the device-wide stream; only the signal
    // the sidebar needs survives.
    payload: { type: 'session/event', sessionId: 's-1', event: { type: 'turn/start', seq: 42, data: { type: 'turn/start' } } },
  });
});

test('event.type 单独携带的清单事件转发且剥离正文', () => eventShapeContract());

test('event.data.type 单独携带的清单事件转发且剥离正文', () => eventShapeContract(handleDeviceStream, 'data.type'));

test('变异：只认 data.type 会被同一 type 形状断言拒绝', async () => {
  const broken = memoryDeviceStream('LIST_EVENT_INNER.has(ev && ev.type) || LIST_EVENT_INNER.has(inner)', 'LIST_EVENT_INNER.has(inner)');
  await assert.rejects(eventShapeContract(broken), { code: 'ERR_ASSERTION', message: /type 形状的 turn\/start 必须转发/ });
});

test('变异：只认 type 会被同一 data.type 形状断言拒绝', async () => {
  const broken = memoryDeviceStream('LIST_EVENT_INNER.has(ev && ev.type) || LIST_EVENT_INNER.has(inner)', 'LIST_EVENT_INNER.has(ev && ev.type)');
  await assert.rejects(eventShapeContract(broken, 'data.type'), { code: 'ERR_ASSERTION', message: /data.type 形状的 turn\/start 必须转发/ });
});

// 2026-12-08 需求变更：设备流不再丢落定消息正文，改以 session/body 轻量帧带给手机暖本地缓存。
// 旧断言钉的是「丢掉 assistant/message」，已不成立；改断言而非放宽实现，仍守住 turn/end 清单信号。
test('carries assistant/message as a session/body frame and keeps turn/end signal', async () => {
  const result = await streamWith([
    { payload: { type: 'session/event', sessionId: 's-1', event: { type: 'assistant/message', seq: 1, time: 100, data: { message: { id: 'm1', role: 'assistant', content: [] } } } } },
    { payload: { type: 'session/event', sessionId: 's-1', event: { type: 'turn/end', seq: 2, data: { type: 'turn/end' } } } },
  ]);
  const body = result.events.find((e) => e.payload && e.payload.type === 'session/body');
  assert.ok(body, '落定消息应以 session/body 帧出现');
  assert.equal(body.payload.sessionId, 's-1');
  assert.equal(body.payload.seq, 1);
  assert.equal(body.payload.delta.type, 'assistant/message');
  assert.equal(body.payload.delta.seq, 1);
  const turnEnd = result.events.find((e) => e.payload && e.payload.type === 'session/event');
  assert.ok(turnEnd, 'turn/end 仍作为清单信号保留');
  assert.equal(turnEnd.payload.event.seq, 2);
});

test('session/body 的落定消息图片也换成编号，暖缓存不能存电脑路径', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-device-body-image-'));
  try {
    const shot = path.join(dir, 'shot.png');
    fs.writeFileSync(shot, fakePng());
    const result = await streamWith([{ payload: {
      type: 'session/event',
      sessionId: 's-body-image',
      event: {
        type: 'assistant/message',
        seq: 1,
        time: 100,
        data: { message: { role: 'assistant', content: [{ type: 'text', text: `![图](${shot})` }] } },
      },
    } }]);
    const body = result.events.find((event) => event.payload && event.payload.type === 'session/body');
    assert.ok(body, '落定消息应以 session/body 帧出现');
    const text = body.payload.delta.data.message.content[0].text;
    assert.ok(text.includes('dsh-local-image:'), text);
    assert.ok(!text.includes(shot), '暖缓存的正文不能留着电脑绝对路径');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('readBodyCatchUpPage 的落定消息图片也换成编号', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-device-body-catchup-'));
  try {
    const shot = path.join(dir, 'shot.png');
    fs.writeFileSync(shot, fakePng());
    const ctx = { apiProxy: { sessions: { history: async () => ({ result: { ok: true, value: { events: [{
      event: {
        type: 'assistant/message',
        seq: 1,
        time: 100,
        data: { message: { role: 'assistant', content: [{ type: 'text', text: `![图](${shot})` }] } },
      },
    }] } } }) } } };
    const page = await readBodyCatchUpPage(ctx, 's-body-catchup-image', 0, new AbortController().signal);
    assert.equal(page.frames.length, 1);
    const text = page.frames[0].delta.data.message.content[0].text;
    assert.ok(text.includes('dsh-local-image:'), text);
    assert.ok(!text.includes(shot));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('keeps session summary patches local and partial', async () => {
  const patch = { type: 'session/summary', sessionId: 's-1', summary: { sessionId: 's-1', title: '新标题', updatedAt: 99 } };
  const result = await streamWith([{ payload: patch }]);
  assert.match(result.events[0].eventId, /^s-1:session\/summary:[a-f0-9]{24}$/);
  assert.deepEqual(result.events[0].payload.summary, patch.summary);
  assert.equal(result.events[0].payload.summary.running, undefined);
});

test('keeps host/workspace and queue frames, drops projections', async () => {
  const result = await streamWith([
    { payload: { type: 'host/session-changed', sessionId: 's-1' } },
    { payload: { type: 'session/projection', sessionId: 's-1', data: { big: 'payload' } } },
    { payload: { type: 'session/queue', sessionId: 's-1' } },
  ]);
  assert.equal(result.events.length, 2);
  assert.equal(result.events[0].payload.type, 'host/session-changed');
  assert.equal(result.events[1].payload.type, 'session/queue');
});

test('aborts the mux subscription when the client disconnects', async () => {
  const req = request();
  let observedSignal;
  const res = response();
  const ctx = { apiProxy: { events: { mux: async function* (_request, signal) {
    observedSignal = signal;
    yield { payload: { type: 'session/summary', sessionId: 's-1', summary: { sessionId: 's-1' } } };
    await new Promise((resolve) => res.once('close', resolve));
    // 断的是响应：`req` 的 'close' 只说「请求读完了」，一次普通 GET 走完就会响，拿它判死
    // 会把一条好端端的流当场掐掉（见 events.js 里那处监听）。
    assert.equal(signal.aborted, true);
  } } } };
  const pending = handleDeviceStream(ctx, req, res);
  setImmediate(() => res.emit('close'));
  await pending;
  assert.equal(observedSignal.aborted, true);
  assert.equal(res.ended, true);
});

test('手机上先断开时，收尾日志要记明是响应先关的', async () => {
  const req = request();
  const res = response();
  const logs = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => { logs.push(String(chunk)); return true; };
  try {
    const ctx = { apiProxy: { events: { mux: async function* () {
      yield { payload: { type: 'session/summary', sessionId: 's-1', summary: { sessionId: 's-1' } } };
      await new Promise((resolve) => res.once('close', resolve));
    } } } };
    const pending = handleDeviceStream(ctx, req, res);
    setImmediate(() => res.emit('close'));
    await pending;
  } finally {
    process.stderr.write = original;
  }
  const closed = logs.find((line) => line.includes('stream closed'));
  assert.ok(closed, '客户端断开也要留收尾日志');
  assert.match(closed, /clientClosed=true/, '响应先关必须记明，否则分不清是谁先断的');
});

test('请求读完（req close）不算客户端断开', async () => {
  const req = request();
  let observedSignal;
  const res = response();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const ctx = { apiProxy: { events: { mux: async function* (_request, signal) {
    observedSignal = signal;
    yield { payload: { type: 'session/summary', sessionId: 's-1', summary: { sessionId: 's-1' } } };
    await gate;
    release();
  } } } };
  const pending = handleDeviceStream(ctx, req, res);
  setImmediate(() => req.emit('close'));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(observedSignal.aborted, false, 'req 的 close 不该把设备级流掐掉');
  release();
  await pending;
});

test('keeps debug metadata separate from application payload and credentials', async () => {
  const payload = { type: 'session/event', sessionId: 's-1', event: { seq: 7, data: { type: 'turn/end' } } };
  const result = await streamWith([{ payload }]);
  const envelope = result.events[0];
  assert.deepEqual(Object.keys(envelope).sort(), ['eventId', 'payload', 'sessionId', 'type', 'version']);
  assert.equal(envelope.authorization, undefined);
  assert.equal(envelope.deviceCredential, undefined);
});

// —— 以下是「设备级流自己也要能自证」的两组守卫 ——
//
// 这条流过去在失败路径上是裸 catch：循环一旦抛错（底层 HTTP SSE 中断、返回非异步可迭代、
// signal abort），流就停在 preamble 之后既不产出也不终止，而宿主日志里一个字都没有。
// 手机侧表现为「侧栏不刷新、兜底轮询还被降到 3 分钟」，排障时无从下手。

test('收尾与抛错都必须留下 device/stream 日志', async () => {
  const logs = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => { logs.push(String(chunk)); return true; };
  try {
    await streamWith([]); // 正常收尾：loopEnded=true, frames=0
    const res = response();
    await handleDeviceStream({ apiProxy: { events: { mux: async function* () { throw new Error('mux transport died'); } } } }, request(), res);
  } finally {
    process.stderr.write = original;
  }
  const closed = logs.find((line) => line.includes('stream closed'));
  assert.ok(closed, '正常收尾也必须留痕，否则「连着却一帧不发」查不出是哪种');
  assert.match(closed, /loopEnded=true/);
  assert.match(closed, /clientGone=false/);
  assert.match(closed, /frames=0/);
  assert.match(closed, /clientClosed=false/, '正常收尾不该被记成客户端先关');
  assert.ok(
    logs.some((line) => line.includes('mux loop threw') && line.includes('mux transport died')),
    'mux 抛错必须带原始错误信息写日志',
  );
});

// 2026-12-27：宿主桥把业务错误归一成 `{code,message}` 纯对象（host-bridge/transport.js 的
// errorOf），流循环把它原样抛出来时，只认 Error、其余走 String() 的旧写法在日志里只剩
// `[object Object]`，现场看不出是 host-unavailable 还是别的原因。
test('宿主抛出的对象错误在设备流日志里留 code/message，不是 [object Object]', async () => {
  const req = request();
  const res = response();
  const logs = [];
  const original = process.stderr.write;
  process.stderr.write = (chunk) => { logs.push(String(chunk)); return true; };
  try {
    await handleDeviceStream({
      apiProxy: {
        events: { mux: async function* () { throw { code: 'host-unavailable', message: '这台电脑没有注册 events/mux' }; } },
      },
    }, req, res);
  } finally {
    process.stderr.write = original;
  }
  const line = logs.find((entry) => entry.includes('mux loop threw'));
  assert.ok(line, 'mux 抛错必须留痕');
  assert.ok(
    line.includes('host-unavailable: 这台电脑没有注册 events/mux'),
    `日志要带 code 与 message，实际：${line}`,
  );
  assert.ok(!line.includes('[object Object]'), '对象错误不许再打成 [object Object]');
});

test('events.js 的失败路径没有裸 catch（源码契约）', () => {
  assert.ok(SOURCE.includes("logDeviceStream('mux loop threw', error)"), 'mux 抛错路径未留痕');
  assert.ok(SOURCE.includes("logDeviceStream('stream end failed', error)"), 'res.end 失败路径未留痕');
  assert.ok(SOURCE.includes('logDeviceStream(`stream closed ('), '缺少收尾日志');
  assert.ok(SOURCE.includes('clientClosed=${clientClosed}'), '收尾日志缺「是不是响应先关的」这一项');
  assert.ok(
    !/catch\s*\{\s*\/\*\s*client disconnected or stream ended/.test(SOURCE),
    '裸 catch 又回来了：断流在宿主日志里会变成无声',
  );
});

// 设备级流没有 Last-Event-ID 续传（App 只把帧当「有东西变了」的信号），所以连上时
// 必须把信号总线里**已经广播过**的最近值补一帧，否则断流窗口里的变更要等下一次
// 真实变更才被看见 —— 而这时兜底轮询已经被降到 3 分钟。
//
// 注意：listSignal 是模块级单例且没有 reset，所以 bump 过的用例必须排在本文件最后
// （前面的用例都假设「连上时没有任何已知信号」）。
test('连上补发：一帧清单变更 + 每个已知会话一帧水位，且只读不 bump', async () => {
  assert.equal(sharedListSignal.bump('rev-replay-1'), true, 'bump 失败则本用例无意义');
  assert.equal(sharedSessionSignal.bump('s-replay', 42), true);

  const first = await streamWith([]);
  const payloads = first.events.map((event) => event.payload);
  const list = payloads.find((payload) => payload.type === 'device/list-changed');
  const activity = payloads.find((payload) => payload.type === 'device/session-activity');
  assert.ok(list, '重连后没有补发清单 revision');
  assert.equal(list.revision, 'rev-replay-1');
  assert.ok(list.at > 0);
  assert.ok(activity, '重连后没有补发正文水位');
  assert.equal(activity.sessionId, 's-replay');
  assert.equal(activity.seq, 42);

  // 补发只读快照：它不能变成一次新变更（否则每次重连都会推高一次水位）。
  assert.equal(sharedListSignal.snapshot().revision, 'rev-replay-1');
  assert.equal(sharedSessionSignal.peek('s-replay'), 42);

  // 帧形状与实时帧完全一致（App 不需要为补发做任何区分）。
  for (const event of first.events) {
    assert.equal(event.type, 'device/event');
    assert.equal(event.version, 1);
  }

  // 再连一次：同样的两帧，App 侧按 revision/seq 判重即可（幂等）。
  const second = await streamWith([]);
  const secondPayloads = second.events.map((event) => event.payload);
  assert.equal(secondPayloads.filter((payload) => payload.type === 'device/list-changed').length, 1);
  assert.equal(secondPayloads.filter((payload) => payload.type === 'device/session-activity').length, 1);
  assert.equal(sharedSessionSignal.peek('s-replay'), 42, '补发不许把水位往上推');
});

// 开场补发是「每台被跟踪的会话各一帧」，会话多的机器一上来就是几十上百帧，必然撞上一条
// 连接的写缓冲（Node 的高水位默认 16KB）。写满不是失败，**等一次 drain 再接着发**就是全部
// 要求；把它当失败就会变成「连上→补完→自己掐掉→手机重连→再补」的死循环，实测真机上
// 设备流的中位存活时间就是 0 秒，而每重连一次手机还要重拉一遍清单与正文。
test('开场补发撞上写缓冲时等 drain，不许掐流', async () => {
  for (let i = 0; i < 5; i += 1) sharedSessionSignal.bump(`s-drain-${i}`, i + 1);

  // 写缓冲一直是满的：write 一律返回 false，下一拍才 drain（真实 socket 就是这样，只是它慢）。
  const res = new EventEmitter();
  res.chunks = [];
  res.writeHead = () => {};
  res.write = (chunk) => {
    res.chunks.push(String(chunk));
    process.nextTick(() => res.emit('drain'));
    return false;
  };
  res.end = () => { res.ended = true; };
  const ctx = {
    apiProxy: {
      events: {
        mux: async function* () {
          yield { rpcId: 'mux-rpc', payload: { type: 'host/ping' } };
        },
      },
    },
  };

  await handleDeviceStream(ctx, request(), res);
  const events = framesFrom(res);
  const replayed = events
    .map((event) => event.payload)
    .filter((payload) => payload.type === 'device/session-activity' && String(payload.sessionId).startsWith('s-drain-'));
  assert.equal(replayed.length, 5, '补发写到第几帧就被掐掉了：写缓冲满被当成了失败');
  const fromMux = events.filter((event) => event.rpcId === 'mux-rpc');
  assert.equal(fromMux.length, 1, '补发没等到 drain，实时循环的第一帧就丢了');
  assert.equal(res.ended, true);
});
