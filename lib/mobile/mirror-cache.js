// 2026-12-28：镜像缓存字节账独立成模块，避免会话快照模块继续膨胀。
'use strict';

const { estimateValueBytes } = require('../shared/byte-budget.js');

const MIRROR_HISTORY_MAX_ENTRIES = 256;
const MIRROR_HISTORY_MAX_BYTES = 64 * 1024 * 1024;

/** 缓存条目直接带字节数；热更新前留下的条目会在第一次检查时补账。 */
function cacheEntryBytes(entry) {
  if (!entry || typeof entry !== 'object') return 0;
  if (Number.isFinite(entry.bytes) && entry.bytes >= 0) return entry.bytes;
  entry.bytes = estimateValueBytes(entry.body, MIRROR_HISTORY_MAX_BYTES);
  return entry.bytes;
}

function mirrorCacheBytes(cache) {
  let bytes = 0;
  for (const entry of cache.values()) bytes += cacheEntryBytes(entry);
  return bytes;
}

/** 写入缓存后给条目记账。 */
function noteCacheEntry(cache, sessionId, body) {
  const entry = cache.get(sessionId);
  if (!entry) return 0;
  entry.bytes = estimateValueBytes(body, MIRROR_HISTORY_MAX_BYTES);
  return entry.bytes;
}

function forgetCacheEntry(cache, sessionId) {
  cache.delete(sessionId);
}

/** 按原有条数限制与 64 MB 字节预算，从最旧条目开始淘汰；至少保留一条。 */
function evictMirrorCache(cache) {
  while (cache.size > MIRROR_HISTORY_MAX_ENTRIES) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    forgetCacheEntry(cache, oldest.value);
  }
  let bytes = mirrorCacheBytes(cache);
  while (bytes > MIRROR_HISTORY_MAX_BYTES && cache.size > 1) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    bytes -= cacheEntryBytes(cache.get(oldest.value));
    forgetCacheEntry(cache, oldest.value);
  }
}

module.exports = {
  MIRROR_HISTORY_MAX_BYTES,
  MIRROR_HISTORY_MAX_ENTRIES,
  mirrorCacheBytes,
  noteCacheEntry,
  forgetCacheEntry,
  evictMirrorCache,
};
