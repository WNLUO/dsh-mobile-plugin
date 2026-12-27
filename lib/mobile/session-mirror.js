'use strict';

// 2026-12-15：正文构建/命中顺手喂列表预览缓存，同一版本不与列表预览重复读。
/**
 * 镜像快照：给中转侧手机回程推送准备的整帧会话数据。
 *
 * 两种模式：①高优先（给了 sessionIds）一次并行构建指定会话；②后台（不给）从摘要
 * 逐个构建、每建完一个就能推一帧，单次最多 maxSessions 个。缓存按
 * `updatedAt:running:limit` 指纹判鲜，2 分钟 TTL，上限 256 条按插入序淘汰。
 * 冷会话轮转（`ignoreAge`）只看指纹不看 TTL：轮转一圈远长于 TTL，按期限判鲜等于每圈
 * 把整个会话库重新整份解压一遍。
 */

const { buildMessagesSnapshot } = require('./session-snapshot.js');
const { buildStatsSnapshot } = require('./session-stats.js');
const { mirrorHistoryStateOf } = require('./session-cache.js');
const { rememberSessionPreview } = require('./session-preview.js');
const { translationEnabled, translationVersion } = require('./agy-translation.cjs');
const { estimateValueBytes } = require('../shared/byte-budget.js');

const MIRROR_HISTORY_CACHE_MS = 120000;  // 2 min TTL, reduces redundant rebuilds
const MIRROR_HISTORY_MAX_ENTRIES = 256;

/**
 * 镜像正文缓存的字节上限（issue #172）。
 *
 * 256 条是按「会话条数」数的，而每条挂的是**整份正文**（长会话一份就几十上百 KB，用户实测
 * 有的会话 93 MB 落盘、镜像整窗推给它）。条数远没到 256，内存已经几百 MB —— 2026-12-25
 * 用户侧「清两处缓存掉约 500 MB」里就有这一份。
 *
 * 64 MB 的取舍：这份缓存的作用是「同一份指纹在 2 分钟内别重读重折」，命中窗口很短；
 * 到 64 MB 时删最旧的几条，代价只是那一两条冷会话下次重折一遍。
 */
const MIRROR_HISTORY_MAX_BYTES = 64 * 1024 * 1024;

/**
 * 每张镜像缓存（ctx 级 Map）的字节账：cache → { bytes, sizes: Map(sessionId → bytes) }。
 *
 * 用 WeakMap 挂在 cache 上，跟 `mirrorHistoryStateOf(ctx)` 的 ctx 生命周期一致：ctx 没了
 * 账也跟着回收，不会留一份孤儿账。
 */
const cacheBytes = new WeakMap();

function byteBookOf(cache) {
  let book = cacheBytes.get(cache);
  if (!book) { book = { bytes: 0, sizes: new Map() }; cacheBytes.set(cache, book); }
  return book;
}

/** 记一条（先把旧的那份减掉）。 */
function noteCacheEntry(cache, sessionId, body) {
  const book = byteBookOf(cache);
  const previous = book.sizes.get(sessionId);
  if (previous !== undefined) book.bytes -= previous;
  const size = estimateValueBytes(body, MIRROR_HISTORY_MAX_BYTES);
  book.sizes.set(sessionId, size);
  book.bytes += size;
  return size;
}

/** 删一条（连带减账）。 */
function forgetCacheEntry(cache, sessionId) {
  const book = byteBookOf(cache);
  const previous = book.sizes.get(sessionId);
  if (previous !== undefined) { book.bytes -= previous; book.sizes.delete(sessionId); }
  cache.delete(sessionId);
}

/**
 * 按条数 + 字节两条线一起淘汰，插在每处写完之后。
 *
 * 条数那条保留原来的语义（插入序淘汰）；字节这条只在「已超」时才动，且总是先丢最旧的那条。
 * 最后一条不丢：一条就超限说明这份正文本身比预算还大，清空缓存换不来什么。
 */
function evictMirrorCache(cache) {
  while (cache.size > MIRROR_HISTORY_MAX_ENTRIES) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    forgetCacheEntry(cache, oldest.value);
  }
  const book = byteBookOf(cache);
  while (book.bytes > MIRROR_HISTORY_MAX_BYTES && cache.size > 1) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    forgetCacheEntry(cache, oldest.value);
  }
}

/**
 * 快照构建失败的原因文本。
 *
 * 以前这里只记 `ok` 真假，`error.code/message` 被丢掉——真机上镜像推送连续报
 * 「session message snapshot missing for <id>」却查不出「为什么读不到」：状态接口、
 * stderr、测试全只有那一句，排查只能靠猜。带上 code 与 message 之后，同一个症状
 * 立刻能区分「会话不存在 / 宿主 RPC 报错 / 参数不对」。
 */
function describeBuildError(error) {
  if (!error) return 'unknown';
  if (typeof error === 'string') return error;
  const code = typeof error.code === 'string' ? error.code : '';
  const message = typeof error.message === 'string' ? error.message : String(error);
  return code ? `${code}: ${message}` : message;
}

/** 把 per-session 的失败原因挂到返回的 map 上（`_errors`，与 `_builtCount` 同族，不是会话键）。 */
function attachBuildErrors(messages, errors) {
  if (Object.keys(errors).length) messages._errors = errors;
}

/**
 * Build a single session's mirror snapshot (messages + stats).
 * Returns { ok, items, lastSeq, hasMore, stats } or { ok: false, error }.
 */
async function buildSingleSessionMirror(ctx, sessionId, options = { limit: 200 }) {
  if (!sessionId || typeof sessionId !== 'string') return { ok: false, error: { code: 'bad-request', message: 'missing sessionId' } };
  const limit = Math.max(1, Math.min(Number(options.limit) || 200, 200));
  try {
    const [msgBody, statsBody] = await Promise.all([
      buildMessagesSnapshot(ctx, sessionId, limit),
      buildStatsSnapshot(ctx, sessionId),
    ]);
    if (!msgBody || !msgBody.ok) return { ok: false, error: msgBody?.error || { code: 'internal', message: 'failed to build messages' } };
    return {
      ok: true,
      items: msgBody.items,
      lastSeq: msgBody.lastSeq,
      hasMore: msgBody.hasMore,
      stats: statsBody && statsBody.ok ? statsBody.projections : undefined,
    };
  } catch (e) {
    return { ok: false, error: { code: 'internal', message: e instanceof Error ? e.message : String(e) } };
  }
}

/**
 * Build mirror warm snapshots for the host mirror push.
 *
 * Two modes: high-priority (sessionIds given) builds all specified sessions at once; background
 * (no sessionIds) builds from summaries one at a time, at most `maxSessions` per call. `limit` ≤ 200.
 *
 * @param {boolean} [options.noCache=false] - 完全绕开时间型缓存（既不读也不写）。事件驱动的
 *   推送必须传它：缓存只认「宿主抬了 updatedAt」这一种变化，新消息落盘而摘要未变时会把上一份
 *   正文当成这一份发出去；也不能靠传必然不同的 updatedAt 绕，同一毫秒的两次推送指纹相同。
 * @param {boolean} [options.ignoreAge=false] - 命中的指纹不再看 2 分钟期限。冷会话轮转传它：
 *   轮转一圈必然超 TTL，按期限判鲜等于每圈重新解压会话库；正文只随 committed 事件变，指纹就够。
 * @returns {Promise<object>} messages map；后台模式另带 `_moreSessions` / `_builtCount`。
 */
async function buildMirrorWarmSnapshots(ctx, summaries, activeSessionId, options = {}) {
  const maxSessions = Math.max(1, Math.min(Number(options.maxSessions) || 32, 256));
  const limit = Math.max(1, Math.min(Number(options.limit) || 200, 200));
  let cache = mirrorHistoryStateOf(ctx);

  // Mode 1: High-priority - build specific sessions, all at once
  if (Array.isArray(options.sessionIds) && options.sessionIds.length > 0) {
    const messages = {};
    const errors = {};
    const ids = options.sessionIds.filter(id => typeof id === 'string' && id);
    await Promise.all(ids.map(async (sessionId) => {
      try {
        const body = await buildSingleSessionMirror(ctx, sessionId, { limit });
        if (body && body.ok) {
          // Update cache
          cache.delete(sessionId);
          cache.set(sessionId, { fingerprint: '', at: Date.now(), body });
          noteCacheEntry(cache, sessionId, body);
          messages[sessionId] = body;
        } else {
          errors[sessionId] = describeBuildError(body && body.error);
        }
      } catch (error) {
        errors[sessionId] = describeBuildError(error);
      }
    }));
    attachBuildErrors(messages, errors);
    // 条数 + 字节两条线一起淘汰（字节那条见 issue #172）。
    evictMirrorCache(cache);
    return messages;
  }

  // Mode 2: Background - build from summaries, one at a time
  const candidates = (summaries || [])
    .filter(s => s && typeof s.sessionId === 'string' && s.sessionId)
    .slice()
    .sort((a, b) =>
      (b.sessionId === activeSessionId ? 1 : 0) - (a.sessionId === activeSessionId ? 1 : 0) ||
      (b.running ? 1 : 0) - (a.running ? 1 : 0) ||
      (b.updatedAt || 0) - (a.updatedAt || 0)
    );
  if (activeSessionId && !candidates.some(s => s.sessionId === activeSessionId)) {
    candidates.unshift({ sessionId: activeSessionId, updatedAt: 0, running: true });
  }

  const messages = {};
  const errors = {};
  let builtCount = 0;
  for (const summary of candidates) {
    if (builtCount >= maxSessions) {
      messages._moreSessions = true;
      break;
    }
    const id = summary.sessionId;
    const fingerprint = String(summary.updatedAt || 0) + ':' + (summary.running ? 'running' : 'idle') + ':' + limit + (translationEnabled() ? ':' + translationVersion(id) : '');
    const previous = cache.get(id);
    if (!options.noCache && previous && previous.fingerprint === fingerprint
      && (options.ignoreAge === true || Date.now() - previous.at < MIRROR_HISTORY_CACHE_MS)) {
      // 命中也算用过一次：挪到 MRU，否则轮转里刚用过的条目会被后来的构建按插入序挤掉，
      // 下一次转回来又得整份重读。
      cache.delete(id);
      cache.set(id, previous);
      rememberSessionPreview(ctx, summary, previous.body.items);
      messages[id] = previous.body;
      continue;
    }
    try {
      const body = await buildMessagesSnapshot(ctx, id, limit);
      if (body && body.ok) {
        // 同一份正文顺手喂给列表预览缓存：列表关键路径与镜像后台读同一版本时只读这一次。
        rememberSessionPreview(ctx, summary, body.items);
        // noCache 时也不写：调用方给的 updatedAt 在事件驱动路径上不可信（可能是合成值），
        // 用它当指纹会往缓存里塞一条永远命不中的死条目，还会把该会话真实指纹挤掉。
        if (!options.noCache) {
          cache.delete(id);
          cache.set(id, { fingerprint, at: Date.now(), body });
          noteCacheEntry(cache, id, body);
        }
        messages[id] = body;
        builtCount++;
      } else {
        // 失败必须带上原因（见 describeBuildError）：调用方只看到「这个会话没进 map」，
        // 靠 `_errors` 才能把「读不到」与「读到了但空」分开。
        errors[id] = describeBuildError(body && body.error);
      }
    } catch (error) {
      errors[id] = describeBuildError(error);
    }
  }
  messages._builtCount = builtCount;
  attachBuildErrors(messages, errors);

  // 条数 + 字节两条线一起淘汰（字节那条见 issue #172）。
  evictMirrorCache(cache);
  return messages;
}

// 下面三个是**守卫用的内部接缝**（线上没有任何调用点）：字节淘汰要能单独验证，
// 否则只能靠「跑一轮完整镜像构建」那条贵路径，守卫会慢到没人愿意跑。
module.exports = {
  buildSingleSessionMirror, buildMirrorWarmSnapshots,
  MIRROR_HISTORY_MAX_BYTES, MIRROR_HISTORY_MAX_ENTRIES,
  mirrorCacheBytes: (cache) => byteBookOf(cache).bytes,
  noteCacheEntry, forgetCacheEntry, evictMirrorCache,
  __test__: { byteBookOf },
};
