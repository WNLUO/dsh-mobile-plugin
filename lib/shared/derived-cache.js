'use strict';

/**
 * 派生结果缓存：同一份输入算过一次，内容没变就把上一份原样交回去。
 *
 * 会话历史、统计投影、镜像正文都要从整份源数据重折（长会话上百个事件、几百 KB），而手机 15 秒
 * 轮询、镜像后台 500ms tick，源数据没动的那几轮全在白算。
 *
 * 判据是**内容指纹**（`shared/list-revision.js` 的 `stableRevision`，与清单 / 工作区的
 * revision 同一套做法）：相同即同一份输出，不同一定重算；取不到（序列化失败）就不进缓存，
 * 宁可老实重算。按会话 id 分桶、淘汰按会话整桶丢；每桶版本数与桶总数都有上限，超出按插入序
 * 淘汰最旧。存进去的值必须**只读**：调用方拿到同一份引用，就地改它等于改别人的结果。
 */

const { stableRevision } = require('./list-revision.js');
const { createByteLedger } = require('./byte-budget.js');

/** 默认留下的会话桶数：手机上真正在看的就那么几条，翻页也只在一两条里翻。 */
const DEFAULT_MAX_BUCKETS = 32;

/**
 * 每个桶留几个指纹各不相同的版本。
 *
 * 会话历史会同时被三条路折：手机轮询的整窗、镜像的整窗、打开对话时的入口窗口。窗口
 * 差几条事件就是一个新指纹，只留一个的话它们会互相把对方的缓存挤掉，命中率掉到接近零。
 */
const DEFAULT_MAX_ENTRIES = 4;

/**
 * 整份派生缓存最多占多少字节（issue #172）。
 *
 * 条数上限管不住内存：上面两档说的是「几条会话、每会话几个版本」，而一条长会话折出来的
 * 正文本身就可能几百 KB，32 × 4 个版本全是大正文时能到几十上百 MB，而且这些值是**同一份
 * 数据按不同窗口折出来的副本**，没有共享。2026-12-25 用户侧实测清缓存能掉约 500 MB。
 *
 * 24 MB 是按真实规模定的上限不是随手值：正常机器上真正在看的一两条会话、每桶 4 个版本、
 * 单份正文几百 KB，合计通常几 MB 量级；触发淘汰时说明已经到了「该丢老版本」的时候。
 * 淘汰按会话粒度丢**最旧的那个版本**，不整桶丢：桶里其他版本可能正是轮询/镜像正在用的
 * 那几个窗口，整桶丢会让它们一起重新折。
 */
const DEFAULT_MAX_BYTES = 24 * 1024 * 1024;

/**
 * 建一份缓存。
 *
 * @param {object} [options]
 * @param {number} [options.maxBuckets]        最多留几个桶（会话）
 * @param {number} [options.maxEntriesPerBucket] 每个桶最多留几个版本
 * @param {number} [options.maxBytes]          整份缓存最多占多少字节（估）
 */
function createDerivedCache(options = {}) {
  const maxBuckets = Number.isInteger(options.maxBuckets) && options.maxBuckets > 0
    ? options.maxBuckets
    : DEFAULT_MAX_BUCKETS;
  const maxEntries = Number.isInteger(options.maxEntriesPerBucket) && options.maxEntriesPerBucket > 0
    ? options.maxEntriesPerBucket
    : DEFAULT_MAX_ENTRIES;
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0
    ? options.maxBytes
    : DEFAULT_MAX_BYTES;
  /** 桶名 → Map(指纹 → 值)。两个 Map 的插入序就是淘汰序。 */
  const buckets = new Map();
  // 字节按「桶名 + 指纹」记账：值本身挂在桶里，桶丢了要连带清掉它的那几条。
  const bytesKey = (name, fingerprint) => `${name}\u0000${fingerprint}`;
  const ledger = createByteLedger(maxBytes);

  /** 把一个桶里所有版本的字节账清掉（桶被整桶丢弃时用）。 */
  const forgetBucket = (name, bucket) => {
    if (!bucket) return;
    for (const fingerprint of bucket.keys()) ledger.delete(bytesKey(name, fingerprint));
  };

  /** 取到这个桶（顺带挪到末尾 = 最近用过）。 */
  const bucketOf = (name) => {
    const existing = buckets.get(name);
    if (!existing) return null;
    buckets.delete(name);
    buckets.set(name, existing);
    return existing;
  };

  /**
   * 内容没变就交回上一份。
   *
   * @param {string} name        桶名（会话 id）
   * @param {string} fingerprint 内容指纹（`stableRevision`）；空串一律当没命中
   * @returns {unknown|undefined} 上一份结果；没命中给 undefined
   */
  const get = (name, fingerprint) => {
    if (!name || !fingerprint) return undefined;
    const bucket = bucketOf(name);
    if (!bucket) return undefined;
    const hit = bucket.get(fingerprint);
    if (hit === undefined) return undefined;
    // 命中也挪到末尾：按使用序淘汰，别把正在看的这条会话挤掉。
    bucket.delete(fingerprint);
    bucket.set(fingerprint, hit);
    return hit;
  };

  /**
   * 桶被丢掉时连带清掉它那几个版本的字节账。
   *
   * 两个 Map 各有一处淘汰点（桶数、每桶版本数），每一处都必须同步账本，否则删掉的值还
   * 算在总量里，字节上限会提前触发（表现为「没存多少就开始乱淘汰」）。
   */
  const evictBucketByName = (name) => {
    forgetBucket(name, buckets.get(name));
    buckets.delete(name);
    return true;
  };

  /** 记下这一次算出来的结果（指纹为空时什么都不做）。 */
  const set = (name, fingerprint, value) => {
    if (!name || !fingerprint || value === undefined) return value;
    let bucket = bucketOf(name);
    if (!bucket) {
      bucket = new Map();
      buckets.set(name, bucket);
      // 桶数上限：淘汰最旧的整桶（连带它的字节账）。
      while (buckets.size > maxBuckets) {
        const oldest = buckets.keys().next();
        if (oldest.done) break;
        forgetBucket(oldest.value, bucket);
        buckets.delete(oldest.value);
      }
    }
    // 覆盖同指纹：先减掉旧那份的字节。
    ledger.delete(bytesKey(name, fingerprint));
    bucket.delete(fingerprint);
    bucket.set(fingerprint, value);
    ledger.set(bytesKey(name, fingerprint), value);
    // 每桶版本数上限：淘汰桶里最旧的那版。
    while (bucket.size > maxEntries) {
      const oldest = bucket.keys().next();
      if (oldest.done) break;
      ledger.delete(bytesKey(name, oldest.value));
      bucket.delete(oldest.value);
    }
    // 字节上限（issue #172）：先丢多余版本，再按最旧的桶整桶丢，丢到回到预算内。
    //
    // 两段式是有原因：桶里多余的版本是**同一份数据的旧副本**，先丢它们最安全；只有所有桶
    // 都只剩一版还超限时，才动「每个桶至少留一版」这条底线 —— 那时说明单份正文本身就大，
    // 只能整桶丢。整桶丢会让那条会话下次重折一遍，代价远小于把内存留在进程里。
    while (ledger.overLimit) {
      let evicted = false;
      for (const [bucketName, versions] of buckets) {
        if (versions.size <= 1) continue;
        const oldest = versions.keys().next();
        if (oldest.done) continue;
        ledger.delete(bytesKey(bucketName, oldest.value));
        versions.delete(oldest.value);
        evicted = true;
        break;
      }
      if (evicted) continue;
      // 每个桶都只剩一版还超限：整桶丢最旧的那个，但至少留一个桶（空缓存没意义）。
      if (buckets.size > 1) {
        const oldestBucket = buckets.keys().next();
        if (!oldestBucket.done) {
          forgetBucket(oldestBucket.value, buckets.get(oldestBucket.value));
          buckets.delete(oldestBucket.value);
          continue;
        }
      }
      break;
    }
    return value;
  };

  /** 丢掉一个桶（会话被删 / 归档时用）。 */
  const drop = (name) => {
    evictBucketByName(name);
  };

  /** 全清（测试与「换个 DSH_HOME 重来」用）。 */
  const clear = () => {
    buckets.clear();
    ledger.clear();
  };

  return {
    get, set, drop, clear,
    maxBuckets, maxEntriesPerBucket: maxEntries, maxBytes,
    // 自检/守卫用：当前估算占用（字节）。
    get totalBytes() { return ledger.totalBytes; },
  };
}

/**
 * 进程级单例：会话历史与别的派生共用一份，省掉每个模块各挂一张表。
 *
 * 它只活在插件进程里，重算一份也不贵 —— 重启之后手机本来就要重新拉一遍历史。
 */
const derivedCache = createDerivedCache();

module.exports = {
  createDerivedCache,
  derivedCache,
  DEFAULT_MAX_BUCKETS,
  DEFAULT_MAX_ENTRIES,
};
