'use strict';
// 多帧 zstd 会话日志：首帧只有 header、后续每批事件一帧。
// Node 的 createZstdDecompress 只解第一帧，readEvents 必须逐帧解，
// 否则事件全丢、用量落 history、按天账恒空（2026-12-22 实锤）。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { zstdCompressSync } = require('node:zlib');
const { readEvents } = require('../lib/mobile/stats-worker.cjs');

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stats-worker-zstd-'));
  const file = path.join(dir, 'session.v4.jsonl.zstd');
  const header = JSON.stringify({ type: 'session', id: 'session-test', version: 4 });
  const ev1 = JSON.stringify({ seq: 0, time: 1000, type: 'turn/start', data: { turn: 1 } });
  const ev2 = JSON.stringify({ seq: 1, time: 2000, type: 'assistant/message', data: { turn: 1, step: 1, usage: { inputTokens: 10, outputTokens: 2 } } });
  const buf = Buffer.concat([
    zstdCompressSync(Buffer.from(header + '\n')),
    zstdCompressSync(Buffer.from(ev1 + '\n')),
    zstdCompressSync(Buffer.from(ev2 + '\n')),
  ]);
  fs.writeFileSync(file, buf);
  const events = await readEvents({ location: { path: file }, header: { id: 'session-test' } });
  assert.equal(events.length, 2);
  assert.equal(events[1].seq, 1);
  assert.equal(events[1].data.usage.inputTokens, 10);
  fs.rmSync(dir, { recursive: true, force: true });
  console.log('stats-worker zstd multi-frame ok');
}
main().catch((error) => { console.error(error); process.exit(1); });
