'use strict';

const { isMainThread, parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
const { zstdDecompressSync } = require('node:zlib');

// 会话日志是多帧拼接的 zstd（首帧只有 header 行，后续每批事件一帧），
// Node 的 createZstdDecompress/zstdDecompressSync 只解第一帧就结束，
// 必须按帧切分后逐帧解，否则读到的永远只有 header、事件全丢（2026-12-22 实锤）。
const ZSTD_MAGIC = 0xfd2fb528;
function scanZstdFrames(buf) {
  const frames = [];
  let offset = 0;
  while (offset < buf.length) {
    if (offset + 4 > buf.length) throw new Error('Truncated zstd frame magic');
    const magic = buf.readUInt32LE(offset);
    if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) {
      if (offset + 8 > buf.length) throw new Error('Truncated skippable frame');
      const end = offset + 8 + buf.readUInt32LE(offset + 4);
      if (end > buf.length) throw new Error('Truncated skippable frame body');
      frames.push([offset, end, true]);
      offset = end;
      continue;
    }
    if (magic !== ZSTD_MAGIC) throw new Error('Bad zstd magic at ' + offset);
    let pos = offset + 4;
    if (pos >= buf.length) throw new Error('Truncated zstd frame header');
    const descriptor = buf[pos++];
    const singleSegment = (descriptor >> 5) & 1;
    if (!singleSegment) pos += 1;
    pos += [0, 1, 2, 4][descriptor & 3];
    const fcsFlag = descriptor >> 6;
    pos += fcsFlag === 0 ? (singleSegment ? 1 : 0) : [0, 2, 4, 8][fcsFlag];
    if (pos > buf.length) throw new Error('Truncated zstd frame header fields');
    for (;;) {
      if (pos + 3 > buf.length) throw new Error('Truncated zstd block header');
      const blockHeader = buf.readUIntLE(pos, 3);
      pos += 3;
      const blockType = (blockHeader >> 1) & 3;
      if (blockType === 3) throw new Error('Reserved zstd block type');
      pos += blockType === 1 ? 1 : blockHeader >> 3;
      if (pos > buf.length) throw new Error('Truncated zstd block body');
      if (blockHeader & 1) break;
    }
    if ((descriptor >> 2) & 1) pos += 4;
    if (pos > buf.length) throw new Error('Truncated zstd frame checksum');
    frames.push([offset, pos, false]);
    offset = pos;
  }
  return frames;
}
function decompressZstdFrames(buf) {
  const parts = [];
  for (const [start, end, skippable] of scanZstdFrames(buf)) {
    if (!skippable) parts.push(zstdDecompressSync(buf.subarray(start, end)));
  }
  return Buffer.concat(parts);
}

async function readEvents(snapshot) {
  const raw = await fs.promises.readFile(snapshot.location.path);
  const text = (snapshot.location.path.endsWith('.zstd') ? decompressZstdFrames(raw) : raw).toString('utf8');
  const events = [];
  let header = false;
  try {
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      const entry = JSON.parse(line);
      if (!header) {
        if (entry.type !== 'session' || entry.id !== snapshot.header.id || entry.version !== 4) {
          throw new Error('Unexpected session header');
        }
        header = true;
        continue;
      }
      const event = entry.event || entry;
      if (!Number.isSafeInteger(event.seq)) throw new Error('Missing event sequence');
      const data = event.data || {};
      // Keep only fields consumed by the existing accounting/preview functions.
      events.push({ seq: event.seq, time: event.time, type: event.type, data: {
        turn: data.turn, step: data.step, callId: data.callId, toolCallId: data.toolCallId,
        title: data.title,
        usage: data.usage,
        header: data.header ? { config: { provider: data.header.config?.provider, model: data.header.config?.model } } : undefined,
        message: data.message ? { source: data.message.source, toolCallId: data.message.toolCallId,
          content: Array.isArray(data.message.content) ? data.message.content.filter(p => p.type === 'text').map(p => ({ type: 'text', text: String(p.text || '').slice(0, 600) })) : [] } : undefined,
      } });
    }
    if (!header) throw new Error('Empty session log');
    return events;
  } catch (error) {
    throw error;
  }
}

async function collectInWorker() {
  const snapshots = new Map(workerData.snapshots.map(s => [s.header.id, s]));
  const projections = new Map(workerData.projections);
  let cachedId;
  let cachedEvents;
  let fileReads = 0;
  const ledger = require('./stats-ledger.cjs');
  ledger.adoptLedger(workerData.book);
  const previous = ledger.readLedger();
  const items = workerData.snapshots.map(s => ({
    sessionId: s.header.id, cwd: s.header.cwd, updatedAt: previous.sessions[s.header.id]?.seenUpdatedAt || s.header.createdAt,
    projections: { values: { title: previous.sessions[s.header.id]?.title || '' } },
  }));
  const ok = value => ({ result: { ok: true, value } });
  const ctx = {
    get: name => name === 'sessionPersistence' ? { list: async () => workerData.snapshots } : undefined,
    apiProxy: {
      ['ses' + 'sions']: {
        list: () => ok({ items }),
        history: async request => {
          const id = request.payload.sessionId;
          if (cachedId !== id) {
            cachedId = undefined;
            cachedEvents = await readEvents(snapshots.get(id));
            fileReads++;
            cachedId = id;
            const summary = items.find(item => item.sessionId === id);
            for (const event of cachedEvents) {
              if (event.type === 'session/title' && typeof event.data.title === 'string') summary.projections.values.title = event.data.title;
            }
          }
          // A complete compact stream avoids truncated-window resets and projection reads.
          return ok({ events: cachedEvents, hasMore: false });
        },
        projections: request => ok({ values: projections.get(request.payload.sessionId) }),
        models: request => ok({ current: previous.sessions[request.payload.sessionId]?.model }),
      },
      workspace: { list: () => ok({ items: workerData.workspaces }) },
    },
  };
  require('./session-cache.js').rememberDeletedSessionIds(ctx, workerData.deleted);
  const { collectStats } = require('./stats-collect.cjs');
  const book = await collectStats(ctx, { ...workerData.options, preserveMetadata: true });
  return { book, fileReads };
}

if (!isMainThread) {
  collectInWorker().then(result => parentPort.postMessage(result),
    error => parentPort.postMessage({ error: error.message }));
}

module.exports = { readEvents };
