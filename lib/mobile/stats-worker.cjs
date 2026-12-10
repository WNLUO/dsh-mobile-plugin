'use strict';

const { isMainThread, parentPort, workerData } = require('node:worker_threads');
const fs = require('node:fs');
const { createInterface } = require('node:readline');
const { createZstdDecompress } = require('node:zlib');

async function readEvents(snapshot) {
  if (snapshot.formatStatus === 'migration-required') throw new Error('Session needs format migration');
  if (snapshot.location?.kind !== 'jsonl') throw new Error('No readable JSONL artifact');
  const input = fs.createReadStream(snapshot.location.path);
  const stream = snapshot.location.path.endsWith('.zstd') ? input.pipe(createZstdDecompress()) : input;
  // Forward source errors to the decoder/readline iterator as well.
  if (stream !== input) input.on('error', error => stream.destroy(error));
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  const events = [];
  let header = false;
  try {
    for await (const line of lines) {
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
  } finally { lines.close(); stream.destroy(); input.destroy(); }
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
