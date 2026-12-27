'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { zstdCompressSync } = require('node:zlib');
const { performance, monitorEventLoopDelay } = require('node:perf_hooks');
const collect = require('../lib/mobile/stats-collect.cjs');
const ledger = require('../lib/mobile/stats-ledger.cjs');
const { runIsolated } = require('../lib/mobile/stats-isolation.cjs');
const { readEvents } = require('../lib/mobile/stats-worker.cjs');

test('offline collection performs no host reads; JSONL worker preserves accounting without RPCs', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-isolation-'));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  ledger.forgetLedger();
  const at = Date.now();
  const snapshots = [];
  const count = 12;
  const steps = 1600;
  for (let s = 0; s < count; s++) {
    const id = `fixture-${s}`;
    const file = path.join(home, `${id}.jsonl.zstd`);
    const header = { type: 'session', version: 4, id, createdAt: at, cwd: home };
    const events = [{ type: 'turn/start', seq: 0, time: at, data: { turn: 0 } },
      { type: 'request/header', seq: 1, time: at, data: { header: { config: { provider: 'test', model: 'model' } } } }];
    for (let i = 0; i < steps; i++) events.push({ type: 'assistant/message', seq: i + 2, time: at + i,
      data: { turn: 0, step: i, usage: { inputTokens: 3, outputTokens: 2 },
        message: { content: [{ type: 'text', text: 'fixture '.repeat(1024) }] } } });
    fs.writeFileSync(file, zstdCompressSync(Buffer.from([header, ...events].map(JSON.stringify).join('\n') + '\n')));
    snapshots.push({ header, revision: `revision-${s}`, formatStatus: 'current', location: { kind: 'jsonl', path: file } });
  }
  let reads = 0;
  const persistence = { list: async () => { reads++; return snapshots; } };
  const ctx = { get: key => key === 'sessionPersistence' ? persistence : null,
    apiProxy: new Proxy({}, { get() { throw new Error('Host RPC must not run'); } }) };
  require('../lib/mobile/session-cache.js').statsIsolationStateOf(ctx).projections.set('fixture-0', {
    contextBreakdown: { systemTokens: 11, toolsTokens: 12, messageTokens: 13 },
  });
  let connected = false;
  const dispose = collect.configureIsolation(ctx, () => connected);
  const isolation = require('../lib/mobile/stats-isolation.cjs');
  const originalRun = isolation.runIsolated;
  let initialFileReads = 0;
  isolation.runIsolated = async (...args) => {
    const result = await originalRun(...args); initialFileReads += result.fileReads; return result;
  };
  try {
    await collect.collectStats(ctx, { force: true });
    assert.equal(reads, 0);
    connected = true;
    global.gc?.();
    const rssStart = process.memoryUsage().rss;
    let rssMax = rssStart;
    const gaps = [];
    let last = performance.now();
    const delay = monitorEventLoopDelay({ resolution: 1 }); delay.enable();
    const timer = setInterval(() => { rssMax = Math.max(rssMax, process.memoryUsage().rss); const now = performance.now(); gaps.push(now-last); last=now; }, 100);
    const start = performance.now();
    const book = await collect.collectStats(ctx, { force: true, budgetMs: 60_000 });
    await new Promise(resolve => setTimeout(resolve, 110));
    clearInterval(timer); delay.disable();
    assert.equal(Object.keys(book.sessions).length, count);
    assert.equal(Object.values(book.sessions).reduce((sum, s) => sum + s.billed.outputTokens, 0), count * steps * 2);
    assert.equal(reads, 1);
    assert.equal(initialFileReads, count);
    assert.equal(book.sessions['fixture-0'].composition.systemTokens, 11);
    assert.ok(delay.max / 1e6 < 50, 'main-thread stall stays below 50 ms');
    assert.ok(Math.max(...gaps) < 1000, 'worker must not block host for one second');
    console.log(JSON.stringify({ fixtureSessions: count, eventsPerSession: steps + 2, rawTextMiB: count*steps*8192/1024/1024,
      elapsedMs: +(performance.now()-start).toFixed(2), timer100MaxMs: +Math.max(...gaps).toFixed(2),
      eventLoopMaxMs: +(delay.max/1e6).toFixed(2), metadataReads: reads, logFileReads: initialFileReads, followReads: 0, projectionReads: 0, modelReads: 0, rssIncreaseMiB: +((rssMax-rssStart)/1024/1024).toFixed(2) }));
    const prior = JSON.stringify(book.sessions);
    const { book: next, fileReads } = await runIsolated(ctx, { budgetMs: 60_000 });
    assert.equal(JSON.stringify(next.sessions), prior);
    assert.equal(fileReads, 0, 'unchanged sessions do not read logs again');
  } finally {
    isolation.runIsolated = originalRun;
    dispose(); ledger.forgetLedger();
    if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME=previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
});


test('unsupported persistence preserves the existing collector; compact events preserve tool timing', async () => {
  assert.equal(await runIsolated({ get: () => null }, {}), null);
  assert.equal(await runIsolated({ get: () => ({ list: async () => [{ location: { kind: 'sqlite' } }] }) }, {}), null);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-events-'));
  try {
    const file = path.join(dir, 'sample.jsonl');
    const events = [
      { type: 'request/header', seq: 0, time: 100, data: { turn: 0, step: 0, header: { config: { provider: 'p', model: 'm' } } } },
      { type: 'tool/call', seq: 1, time: 110, data: { turn: 0, step: 0, callId: 'c' } },
      { type: 'tool/result', seq: 2, time: 120, data: { turn: 0, step: 0, message: { toolCallId: 'c' } } },
      { type: 'assistant/message', seq: 3, time: 140, data: { turn: 0, step: 0, usage: { inputTokens: 3, outputTokens: 2 } } },
    ];
    fs.writeFileSync(file, [{ type: 'session', id: 'sample', version: 4 }, ...events].map(JSON.stringify).join('\n'));
    const compact = await readEvents({ header: { id: 'sample' }, location: { kind: 'jsonl', path: file } });
    assert.deepEqual(collect.foldSessionEvents(compact), collect.foldSessionEvents(events));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});


test('existing UI projection reads populate the collector cache without extra reads', async () => {
  let reads = 0;
  const ctx = { apiProxy: { ['ses' + 'sions']: { projections: async () => {
    reads++; return { result: { ok: true, value: { values: {
      contextBreakdown: { systemTokens: 2, toolsTokens: 3, messageTokens: 4 },
    } } } };
  } } } };
  const { statsProjections } = require('../lib/mobile/session-stats.js');
  assert.equal((await statsProjections(ctx, 'test')).ok, true);
  const state = require('../lib/mobile/session-cache.js').statsIsolationStateOf(ctx);
  assert.equal(state.projections.get('test').contextBreakdown.systemTokens, 2);
  assert.equal(reads, 1);
});


// ---------------------------------------------------------------------------
// issue #190：统计 worker 必须带着自己的堆上限，超限只丢一轮、绝不上抛整宿主。
//
// 母体是 2026-12-27 04:10 那次 Windows exit 134：Electron 默认 pointer-compression 共享 cage，
// Worker 默认 heap_size_limit 跟着主 isolate 的 4192 MB 走，主 isolate 占到 3.28 GB 时新 worker
// 一百来兆就 `young object promotion failed`，而 V8 的 fatal abort 是进程级 `_exit(134)`，
// `worker.once('error')` 永远不会跑。改断言＝放宽实现，这里三道各自钉一件事。
// ---------------------------------------------------------------------------

test('isolation worker carries its own heap limit instead of inheriting the 4GB shared cage', async () => {
  // 隔离层在模块顶部就解构了 `Worker`，光改 `worker_threads` 的属性拦不到 —— 必须
  // 先装 spy、再清掉自己的 require 缓存重载，才能看到它真正传给 `new Worker` 的那份 options。
  const wt = require('node:worker_threads');
  const originalWorker = wt.Worker;
  const modulePath = require.resolve('../lib/mobile/stats-isolation.cjs');
  const seen = [];
  let fresh;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-limits-'));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  ledger.forgetLedger();
  try {
    wt.Worker = function spyWorker(file, options) {
      seen.push({ file, resourceLimits: options && options.resourceLimits });
      return new originalWorker(file, options);
    };
    delete require.cache[modulePath];
    fresh = require('../lib/mobile/stats-isolation.cjs');

    const at = Date.now();
    const id = 'limits-fixture';
    const file = path.join(home, `${id}.jsonl`);
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'session', version: 4, id, createdAt: at, cwd: home }),
      JSON.stringify({ type: 'request/header', seq: 0, time: at, data: { header: { config: { provider: 'p', model: 'm' } } } }),
      JSON.stringify({ type: 'assistant/message', seq: 1, time: at + 1, data: { turn: 0, step: 0, usage: { inputTokens: 2, outputTokens: 1 } } }),
    ].join('\n') + '\n');
    const snapshots = [{ header: { id, createdAt: at, cwd: home }, revision: 'r', formatStatus: 'current', location: { kind: 'jsonl', path: file } }];
    const ctx = { get: key => key === 'sessionPersistence' ? { list: async () => snapshots } : null };

    const result = await fresh.runIsolated(ctx, { force: true });
    assert.ok(result && result.book, 'worker 正常一轮要回账本');
    assert.equal(seen.length, 1, '必须真的走 worker，不许悄悄回落主线程采集');
    assert.equal(seen[0].file, path.join(__dirname, '..', 'lib', 'mobile', 'stats-worker.cjs'));
    assert.ok(seen[0].resourceLimits, 'issue #190：worker 必须带 resourceLimits');
    assert.equal(seen[0].resourceLimits.maxOldGenerationSizeMb, fresh.WORKER_MAX_OLD_GENERATION_MB);
    assert.ok(seen[0].resourceLimits.maxOldGenerationSizeMb <= 512,
      '上限要小到能在主 isolate 吃掉大半 cage 时先把 worker 挡住，而不是撞 V8 fatal abort');
  } finally {
    wt.Worker = originalWorker;
    delete require.cache[modulePath];
    require('../lib/mobile/stats-isolation.cjs');
    ledger.forgetLedger();
    if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('worker out-of-memory degrades to one skipped round instead of killing the host', async () => {
  // 真触发一次 worker 堆超限：带 resourceLimits 时必须拿到可捕获的 ERR_WORKER_OUT_OF_MEMORY
  // （不带就是 V8 fatal abort、整进程 134，这条守卫自己也会跟着挂 —— 那正是它要证明的事）。
  const wt = require('node:worker_threads');
  const code = 'const keep=[]; for(;;){ keep.push({ i: keep.length, s: "y".repeat(3000) }); }';
  const probe = await new Promise(resolve => {
    const w = new wt.Worker(code, { eval: true, resourceLimits: { maxOldGenerationSizeMb: 16 } });
    w.once('error', error => resolve({ code: error.code || null }));
    w.once('exit', c => resolve({ exitCode: c }));
  });
  assert.equal(probe.code, require('../lib/mobile/stats-isolation.cjs').OUT_OF_MEMORY_CODE,
    '超限必须是可捕获错误，不是进程级 abort');
});

test('out-of-memory round returns null-ish to the collector and never falls back to host-side collection', async () => {
  // 用假 error 走一遍 runIsolated 的降级分支：`isWorkerOOM` 认的只有那个错误码。
  const isolation = require('../lib/mobile/stats-isolation.cjs');
  assert.equal(typeof isolation.isWorkerOOM, 'function', '降级判定要单独可测');
  const oomError = Object.assign(new Error('Worker terminated due to reaching memory limit'), { code: 'ERR_WORKER_OUT_OF_MEMORY' });
  assert.equal(isolation.isWorkerOOM(oomError), true);
  assert.equal(isolation.isWorkerOOM(new Error('Statistics worker exited: 1')), false, '真 bug 不许被当超限吞掉');
  assert.equal(isolation.isWorkerOOM(null), false);
});


test('an out-of-memory worker round keeps the old ledger and touches no host RPC', async () => {
  // 这条专钉「不回落主线程采集」：把隔离层换成一回 `{oom:true}`，整轮必须**一个宿主 RPC 都不发**、
  // 账本原样返回。回落 `collectOnce` 就要 `sessions.list`，Proxy 会当场抛错 —— 那条路径正是
  // issue #190 要避开的（主 isolate 本来就快满了，再把重活搬回去就是找死）。
  const isolationPath = require.resolve('../lib/mobile/stats-isolation.cjs');
  const realIsolation = require.cache[isolationPath];
  assert.ok(realIsolation, '隔离层模块应当已在缓存里');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-oom-fallback-'));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  ledger.forgetLedger();
  // 采集层是行内 `require('./stats-isolation.cjs').runIsolated`：改导出对象属性拦不到，
  // 必须把 require.cache 里那份模块换掉（真实 OOM 时它回的正是 `{oom:true}`）。
  require.cache[isolationPath] = {
    ...realIsolation,
    exports: { ...realIsolation.exports, runIsolated: async () => ({ oom: true }) },
  };
  const hostCalls = [];
  const ctx = {
    get: () => null,
    apiProxy: new Proxy({}, { get(_target, name) {
      hostCalls.push(String(name));
      throw new Error('OOM 降级后不许再碰宿主 RPC：' + String(name));
    } }),
  };
  const dispose = collect.configureIsolation(ctx, () => true);
  try {
    const book = await collect.collectStats(ctx, { force: true, budgetMs: 5_000 });
    assert.ok(book && typeof book === 'object', '超限这一轮要回账本（哪怕是旧的空账本）');
    assert.deepEqual(hostCalls, [], 'OOM 降级后一次宿主 RPC 都不许发');
    assert.equal(Object.keys(book.sessions).length, 0, '这一轮没采成，不许凭空多出会话记录');
  } finally {
    require.cache[isolationPath] = realIsolation;
    dispose();
    ledger.forgetLedger();
    if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
});


test('real worker heap overflow degrades to {oom:true} instead of a thrown error', async () => {
  // 钉**真实降级分支本身**：真起 worker、真撑爆，拿到 `{oom:true}` 而不是抛错。上限走注入的
  // 几兆，线上那 128 不变（见 `runIsolatedWithLimit` 的注释）。
  const isolation = require('../lib/mobile/stats-isolation.cjs');
  const path = require('node:path');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'aihub-real-oom-'));
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  ledger.forgetLedger();
  const logged = [];
  const originalWarn = console.warn;
  console.warn = (...args) => { logged.push(args.map(String).join(' ')); };
  try {
    const at = Date.now();
    const id = 'real-oom';
    const file = path.join(home, `${id}.jsonl`);
    const lines = [JSON.stringify({ type: 'session', version: 4, id, createdAt: at, cwd: home })];
    for (let i = 0; i < 40; i++) {
      lines.push(JSON.stringify({ type: 'assistant/message', seq: i, time: at + i,
        data: { usage: { inputTokens: 1, outputTokens: 1 }, message: { content: [{ type: 'text', text: 'x'.repeat(64000) }] } } }));
    }
    fs.writeFileSync(file, lines.join('\n') + '\n');
    const snapshots = [{ header: { id, createdAt: at, cwd: home }, revision: 'r',
      formatStatus: 'current', location: { kind: 'jsonl', path: file } }];
    const ctx = { get: key => key === 'sessionPersistence' ? { list: async () => snapshots } : null };
    const result = await isolation.runIsolatedWithLimit(ctx, { force: true }, 4);
    assert.equal(result.oom, true, '超限这一轮必须回 {oom:true}，不许抛错把整轮打挂');
    assert.ok(logged.some(line => line.includes('stats-isolation')), '超限要留一行日志，不能静默');
  } finally {
    console.warn = originalWarn;
    ledger.forgetLedger();
    if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  }
});
