// 2026-12-27：worker 加 resourceLimits，超限不再整宿主 exit 134（issue #190）。
'use strict';
const { Worker } = require('node:worker_threads');

/**
 * 统计 worker 的堆上限（issue #190）。
 *
 * `worker_threads` 的 Worker 默认 `heap_size_limit` 跟着主 isolate 那 4192 MB 走，而 Electron 默认
 * `v8_enable_pointer_compression_shared_cage=1` —— 主 isolate 和 Worker 共用同一个约 4 GB 的 V8 cage。
 * 主 isolate 占到 3.28 GB（Windows 稳定遥测）时，新 worker 只拿到一百来兆就 `young object promotion
 * failed`：**V8 的 fatal abort 是进程级 `_exit(134)`**，`worker.once('error')` 根本没机会跑，整个
 * DSH host 跟着退出。2026-12-27 04:10 那次崩溃就是这么来的（同一路径 12:08 还有一次同签名）。
 *
 * 本机实测（Electron 44.11.5 / Node 24.22.3）：主 isolate 占到 3600 MB 时，带 `resourceLimits` 的
 * worker 溢出会变成可捕获的 `ERR_WORKER_OUT_OF_MEMORY`，宿主存活；不带就是整个进程 abort。
 *
 * 128 MB 的依据是实测不是拍脑袋：本机最大的会话日志 5.56 MB 压缩，`readEvents` 解压 + 逐行
 * `JSON.parse` 的 **V8 堆峰值只有 7 MB**（那 156 MB 的 RSS 增量是 zstd 解压出来的 Buffer 外部内存，
 * 本就不在这个上限的管辖里），账本本体 0.3 MB / 298 条会话。128 MB 留了十几倍余量，而它挡住的是
 * 「单轮里那条病态长会话把 worker 撑到 cage 边缘」——那种情况现在只丢一轮统计（下一轮接着采，游标
 * 会补上），不再带崩整个 host。
 */
const WORKER_MAX_OLD_GENERATION_MB = 128;

/** worker 因内存超限被终止的错误码：`Worker terminated due to reaching memory limit`. */
const OUT_OF_MEMORY_CODE = 'ERR_WORKER_OUT_OF_MEMORY';

/**
 * 只在 worker 上限里失败 → 这一轮当作没采成，**不回落到主线程采集**。
 *
 * 回落等于把刚被挡下的重活搬回最危险的那个 isolate（主 isolate 本来就快满了），正是要避开的路径。
 * 其余错误照旧抛出：真 bug 不该被静默吞掉。
 */
function isWorkerOOM(error) {
  return Boolean(error) && error.code === OUT_OF_MEMORY_CODE;
}

/** 日志不反噬：统计是旁路，写日志失败不许再抛。 */
function warnWorkerOOM(error, snapshots) {
  try {
    console.warn('[dsh-mobile-plugin] [stats-isolation] 统计 worker 超出堆上限，本轮跳过：',
      `会话 ${snapshots.length} 条、上限 ${WORKER_MAX_OLD_GENERATION_MB} MB；`,
      String(error && error.message ? error.message : error));
  } catch { /* 日志不反噬 */ }
}

// Only metadata crosses the host thread. Parsing, folding and ledger I/O stay here.
async function runIsolated(ctx, options) {
  return runIsolatedWithLimit(ctx, options, WORKER_MAX_OLD_GENERATION_MB);
}

/**
 * `runIsolated` 的本体。上限做成参数只为一件事：守卫要能把它压到几兆、真触发一次降级，
 * 否则「超限回 `{oom:true}`」那条分支永远只能在假对象上验证。线上只走上面那个 128。
 */
async function runIsolatedWithLimit(ctx, options, maxOldGenerationSizeMb) {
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
    const worker = new Worker(require('node:path').join(__dirname, 'stats-worker.cjs'), {
      workerData: {
        snapshots, workspaces, deleted, projections: [...state.projections], options: { ...options, force: options.force || !!replaced }, book: require('./stats-ledger.cjs').readLedger(),
      },
      resourceLimits: { maxOldGenerationSizeMb },
    });
    worker.once('message', message => {
      if (message.error) reject(new Error(message.error));
      else { state.service = service; resolve(message); }
    });
    // 超限（含主 isolate 已把 cage 吃满时的 promotion 失败）在这里变成可捕获错误；不带
    // resourceLimits 时同一条路径是 V8 fatal abort、进程直接 134，这个监听器永远不会跑。
    worker.once('error', error => {
      if (!isWorkerOOM(error)) { reject(error); return; }
      warnWorkerOOM(error, snapshots);
      // `{oom:true}` 与 `null`（后端不支持快照）必须分开：后者要回落 `collectOnce`，前者绝不能。
      resolve({ oom: true });
    });
    worker.once('exit', code => { if (code) reject(new Error(`Statistics worker exited: ${code}`)); });
  });
}

module.exports = { runIsolated, runIsolatedWithLimit, isWorkerOOM, WORKER_MAX_OLD_GENERATION_MB, OUT_OF_MEMORY_CODE };
