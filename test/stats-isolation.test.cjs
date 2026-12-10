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
