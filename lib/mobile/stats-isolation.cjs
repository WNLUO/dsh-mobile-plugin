'use strict';
const { Worker } = require('node:worker_threads');

// Only metadata crosses the host thread. Parsing, folding and ledger I/O stay here.
async function runIsolated(ctx, options) {
  const service = typeof ctx.get === 'function' ? ctx.get('sessionPersistence') : ctx.sessionPersistence;
  if (!service) return null;
  const snapshots = await service.list();
  // Other persistence backends keep their existing reader until they support file snapshots.
  if (snapshots.some(s => s.formatStatus === 'migration-required' || (s.location && s.location.kind !== 'jsonl'))) return null;
  const registry = typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : null;
  const workspaces = registry && typeof registry.list === 'function'
    ? registry.list().map(w => {
      const dirs = require('./workspace-directories.cjs').registryWorkspaceDirectories(registry, w);
      return { path: dirs && dirs[0] ? dirs[0] : w.path, title: w.title };
    }) : [];
  const deleted = [...require('./session-cache.js').deletedSessionIdsOf(ctx)];
  const state = require('./session-cache.js').statsIsolationStateOf(ctx);
  const replaced = state.service && state.service !== service;
  const ids = new Set(snapshots.map(s => s.header.id));
  for (const id of state.projections.keys()) if (!ids.has(id)) state.projections.delete(id);
  return new Promise((resolve, reject) => {
    const worker = new Worker(require('node:path').join(__dirname, 'stats-worker.cjs'), { workerData: {
      snapshots, workspaces, deleted, projections: [...state.projections], options: { ...options, force: options.force || !!replaced }, book: require('./stats-ledger.cjs').readLedger(),
    } });
    worker.once('message', message => {
      if (message.error) reject(new Error(message.error));
      else { state.service = service; resolve(message); }
    });
    worker.once('error', reject);
    worker.once('exit', code => { if (code) reject(new Error(`Statistics worker exited: ${code}`)); });
  });
}

module.exports = { runIsolated };
