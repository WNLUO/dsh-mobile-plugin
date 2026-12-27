'use strict';

/**
 * 「这一页里只看到工具调用、看不到结果」时的补救：把结果记在进程里，供更早的页用。
 *
 * 为什么需要：历史倒着分页取（`beforeSeq`），而 `tool/result` 的 seq 比发起调用的 assistant 消息
 * **大**；边界切在两者之间时那一页只有调用、工具图缺一块，等下一页把结果带回再补，手机侧那一行
 * 已从「没图」长到「有图」的高度，在用户头顶上一变就把正看的内容推走（真机：589 ↔ 817 来回）。
 *
 * 做法：每次投影记下这一页看到的结果，下一次投影更早的页时一并喂给 `deriveMessages`，图随消息
 * 下发，行在挂载那一帧就是终高。只活在进程里、按会话分桶、按插入序淘汰 —— 重启就没了。另有
 * `toolResultsVersionFor`：派生缓存拿它当指纹的一格，因为这张表是 `deriveMessages` 的隐藏输入。
 */

/** 每条会话记住多少个调用：一次翻页窗口最多几百个，2000 足够覆盖一次通读。 */
const MAX_CALLS_PER_SESSION = 2000;
/** 同时记几条会话：手机一般只在一两条会话里翻历史。 */
const MAX_SESSIONS = 8;

/**
 * 全表最多占多少字节（issue #172）。
 *
 * 条数上限是 2000 × 8 = 16000 条，可工具结果里带图片引用、长输出时单条就能上几十 KB，
 * 条数没到 0.1% 内存已经几百 MB。这份表只为「翻页补图」服务，丢一条的代价是那一页少一张
 * 图、下次翻到再补，远小于把宿主堆撑到 OOM 的代价。
 *
 * 32 MB：正常翻页（一两条会话、几百条结果）通常在几 MB 量级，触发淘汰时说明积压的确实是
 * 已经不看的旧页。
 */
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;

/** sessionId → Map(callId → 结果)。Map 的插入序就是淘汰序。 */
const stores = new Map();
const { createByteLedger } = require('../shared/byte-budget.js');
// 字节按「sessionId + callId」记账：桶被整条挤掉时要连带清掉它的那几条（#172）。
const bytesKey = (sessionId, callId) => `${sessionId}\u0000${callId}`;
const ledger = createByteLedger(MAX_TOTAL_BYTES);

/** 整条会话的记录被丢弃时，连带清掉它那几个调用的字节账。 */
function forgetStore(sessionId, bucket) {
  if (!bucket) return;
  for (const callId of bucket.keys()) ledger.delete(bytesKey(sessionId, callId));
}

/**
 * sessionId → 这张桶被改过几次。
 *
 * 这张表是**派生输入的一部分**（`deriveMessages` 会把记下的结果并进当前这一页），而它的
 * 变化不一定伴随事件变化：这一页自己没变、更晚的一页把结果记了下来，上一页折出来的图就
 * 该跟着补上。派生缓存拿它当指纹的一格，才有办法把「内容一样但输入变了」那一档分开。
 * 只在真改了桶的时候 +1，读操作不动它。
 */
const storeVersions = new Map();

/**
 * 记住这一页看到的结果（已存在的不覆盖：同一次调用的结果不会变，先记下的就是它）。
 */
function rememberToolResults(sessionId, results) {
  if (!sessionId || !results || results.size === 0) return;
  let added = false;
  let bucket = stores.get(sessionId);
  if (!bucket) {
    bucket = new Map();
    stores.set(sessionId, bucket);
    // 新会话进来，把最旧的那条挤掉。
    while (stores.size > MAX_SESSIONS) {
      const oldest = stores.keys().next();
      if (oldest.done) break;
      forgetStore(oldest.value, stores.get(oldest.value));
      stores.delete(oldest.value);
    }
  } else {
    // 读到就挪到末尾（按使用序淘汰，而不是按写入序）。
    stores.delete(sessionId);
    stores.set(sessionId, bucket);
  }
  for (const [callId, result] of results) {
    if (bucket.has(callId)) continue;
    bucket.set(callId, result);
    ledger.set(bytesKey(sessionId, callId), result);
    added = true;
    if (bucket.size > MAX_CALLS_PER_SESSION) {
      const oldest = bucket.keys().next();
      if (oldest.done) break;
      ledger.delete(bytesKey(sessionId, oldest.value));
      bucket.delete(oldest.value);
    }
  }
  // 字节上限（#172）：从最旧的会话开始整条丢，丢到回到预算内。
  // 不按单条挑：这份表是「翻页补图」的旁路，最旧的会话本来就没人看了，整条丢最省。
  while (stores.size > 1 && ledger.overLimit) {
    const oldest = stores.keys().next();
    if (oldest.done) break;
    forgetStore(oldest.value, stores.get(oldest.value));
    stores.delete(oldest.value);
  }
  if (added) storeVersions.set(sessionId, (storeVersions.get(sessionId) || 0) + 1);
}

/** 这条会话的结果表被改过几次（见 `storeVersions`）。没有记录就是 0。 */
function toolResultsVersionFor(sessionId) {
  return (sessionId && storeVersions.get(sessionId)) || 0;
}

/** 这条会话已经记下的结果（没有就是 empty Map）。调用方不要改它。 */
function toolResultsFor(sessionId) {
  return (sessionId && stores.get(sessionId)) || null;
}

/** 测试用：清掉一条（或全部）会话的记录。 */
function clearToolResults(sessionId) {
  if (sessionId) {
    forgetStore(sessionId, stores.get(sessionId));
    stores.delete(sessionId);
    storeVersions.set(sessionId, (storeVersions.get(sessionId) || 0) + 1);
  } else {
    stores.clear();
    storeVersions.clear();
    ledger.clear();
  }
}

module.exports = {
  rememberToolResults,
  toolResultsFor,
  toolResultsVersionFor,
  clearToolResults,
  MAX_CALLS_PER_SESSION,
  MAX_SESSIONS,
  MAX_TOTAL_BYTES,
  /** 自检/守卫用：当前估算占用（字节）。 */
  toolResultsTotalBytes() { return ledger.totalBytes; },
};
