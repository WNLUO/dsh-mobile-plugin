// 2026-12-27：镜像正文缓存只按 256 条封顶、每条挂整份正文，补字节上限（issue #172）。
'use strict';

/**
 * 钉镜像正文缓存的**字节**上限。
 *
 * 母体（#172）：256 条是按会话条数数的，长会话一条正文几十上百 KB，条数远没到上限内存已经
 * 几百 MB；用户侧「清两处缓存掉约 500 MB」里就有这一份。
 *
 * 这里只测淘汰/记账这套纯逻辑，不走完整镜像构建（那条路径已有 mirror-snapshot 等守卫覆盖，
 * 且依赖宿主 RPC、跑一轮很贵）。线上一轮还是走 `buildMirrorWarmSnapshots` 里的同一对调用。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  MIRROR_HISTORY_MAX_BYTES,
  MIRROR_HISTORY_MAX_ENTRIES,
  mirrorCacheBytes,
  noteCacheEntry,
  forgetCacheEntry,
  evictMirrorCache,
} = require('../lib/mobile/mirror-cache.js');

const bodyOf = (size) => ({ ok: true, items: [{ id: 'x', text: 'z'.repeat(size) }] });
const entryOf = (body) => ({ fingerprint: 'fp', at: 0, body });

test('字节超上限时从最旧的那条开始丢，最后一条不丢', () => {
  const cache = new Map();
  // 每条正文约 1 MB，塞到远超 64 MB 预算。
  for (let i = 0; i < 80; i += 1) {
    const body = bodyOf(1024 * 1024 / 2);
    cache.set(`s-${i}`, entryOf(body));
    noteCacheEntry(cache, `s-${i}`, body);
  }
  assert.ok(mirrorCacheBytes(cache) > MIRROR_HISTORY_MAX_BYTES, '先确认真的超了，否则这条守卫什么都没测');
  evictMirrorCache(cache);
  assert.ok(mirrorCacheBytes(cache) <= MIRROR_HISTORY_MAX_BYTES,
    `淘汰后要回到预算内，实际 ${mirrorCacheBytes(cache)}`);
  assert.ok(cache.has('s-79'), '最新那条必须还在（淘汰只该往前丢）');
  assert.equal(cache.has('s-0'), false, '最旧那条该被丢掉');
});

test('条数上限照旧生效（字节这条不能把它顶掉）', () => {
  const cache = new Map();
  for (let i = 0; i < MIRROR_HISTORY_MAX_ENTRIES + 10; i += 1) {
    const body = bodyOf(8); // 很小，纯看条数
    cache.set(`n-${i}`, entryOf(body));
    noteCacheEntry(cache, `n-${i}`, body);
  }
  evictMirrorCache(cache);
  assert.equal(cache.size, MIRROR_HISTORY_MAX_ENTRIES, '条数上限仍然生效');
  assert.equal(cache.has('n-0'), false, '最旧的按插入序走');
});

test('删一条时字节账跟着减，不留孤儿', () => {
  const cache = new Map();
  const body = bodyOf(1024);
  cache.set('a', entryOf(body));
  noteCacheEntry(cache, 'a', body);
  const before = mirrorCacheBytes(cache);
  assert.ok(before > 0);
  forgetCacheEntry(cache, 'a');
  assert.equal(mirrorCacheBytes(cache), 0, '删了必须归零，否则上限会提前误触发');
  assert.equal(cache.has('a'), false);
});

test('覆盖同一条会话时先减旧那份，不重复计', () => {
  const cache = new Map();
  const small = bodyOf(100);
  const large = bodyOf(2000);
  cache.set('a', entryOf(small));
  noteCacheEntry(cache, 'a', small);
  const afterSmall = mirrorCacheBytes(cache);
  cache.set('a', entryOf(large));
  noteCacheEntry(cache, 'a', large);
  const afterLarge = mirrorCacheBytes(cache);
  assert.ok(afterLarge > afterSmall, '换了更大的正文，账要变大');
  // 覆盖后的账 = 一个空表只记 large 那一份的大小：说明旧那份被减掉了，没有两份累加。
  const reference = new Map();
  reference.set('a', entryOf(large));
  noteCacheEntry(reference, 'a', large);
  assert.equal(afterLarge, mirrorCacheBytes(reference),
    '覆盖后只该算新正文一份；两份累加会明显大于这个值');
});
