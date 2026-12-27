// 2026-12-27：三个常驻缓存只按条数封顶、内存按会话规模线性涨，补按字节封顶（issue #172）。
'use strict';

/**
 * 按字节封顶的通用小工具（issue #172）。
 *
 * 问题：插件里几个常驻缓存都只数**条数**（派生缓存 32 桶 × 4 版本、工具结果 8 会话 ×
 * 2000 条、镜像正文 256 条）。条数封顶在「每条都很小」时够用，但长会话一条正文就是几十
 * KB～几 MB，条数没到上限、内存已经几百 MB。2026-12-25 用户侧实测「清掉这两处缓存就掉
 * 约 500 MB」，指向的就是这个形状。
 *
 * 这里不追求精确：只做**下限可靠**的粗估，用来决定「该不该开始淘汰」。字符串按 UTF-16
 * 每字符 2 字节算（`String::length` 就是 UTF-16 码元数），数字 8 字节、对象每项固定开销。
 * 宁可估偏高一点、多淘汰几条，也不要低估把内存留在进程里。
 *
 * 为什么不复用 `mobile/self-check.cjs` 的 `estimateBytes`：那份是**诊断**用的，带节点预算、
 * 算完可能 `complete:false`（只给下限）；这里每次写入都要跑，越简单越好，也不该让缓存去
 * 依赖一个诊断模块（`self-check.cjs` 在稳定外壳清单里，缓存不在）。
 */

/** 对象/数组本身的开销（隐藏类 + 指针）。比真实值偏低，够用。 */
const OBJECT_OVERHEAD_BYTES = 48;

/**
 * 估一个值的字节数（粗估，见文件头）。
 *
 * `maxBytes` 给了就在估到超过它时立刻返回，避免为一个几 MB 的正文把整棵树走完 —— 调用方
 * 只关心「有没有超」，不关心具体超出多少。
 */
function estimateValueBytes(value, maxBytes = Infinity) {
  let bytes = 0;
  const seen = new Set();
  const stack = [value];
  while (stack.length) {
    const node = stack.pop();
    // 每种原始类型算完必须 `continue`：否则会掉进下面的对象分支，白加一份对象开销。
    if (typeof node === 'string') { bytes += node.length * 2; continue; }
    if (typeof node === 'number' || typeof node === 'bigint') { bytes += 8; continue; }
    if (typeof node === 'boolean') { bytes += 4; continue; }
    if (!node || typeof node !== 'object') continue;
    if (seen.has(node)) continue;
    seen.add(node);
    bytes += OBJECT_OVERHEAD_BYTES;
    if (Array.isArray(node)) {
      for (const item of node) stack.push(item);
    } else {
      for (const key of Object.keys(node)) {
        bytes += key.length * 2;
        stack.push(node[key]);
      }
    }
    // 提前收手：已经确定超标，再走下去只是白花时间。
    if (bytes > maxBytes) return bytes;
  }
  return bytes;
}

/**
 * 给一张 Map 挂一本增量字节账。
 *
 * 为什么是增量：工具结果缓存一次能塞 2000 条，若每次写入都全表重算，这一层自己就成热点
 * （`#172` 说的正是「别再加一个吃 CPU 的东西」）。这里只在 `set`/`delete` 时加减，淘汰时
 * 从最旧的一头往前扫，扫到回到上限就停。
 *
 * 调用方仍然自己管条数上限：这里只管字节，两者都在各自的淘汰点调用。
 */
function createByteLedger(limitBytes, sizeOf = estimateValueBytes) {
  const sizes = new Map();
  let total = 0;
  const limit = Number.isFinite(limitBytes) && limitBytes > 0 ? limitBytes : Infinity;

  return {
    limit,

    /** 记一条（覆盖同键时先减掉旧的那份）。 */
    set(key, value) {
      const previous = sizes.get(key);
      if (previous !== undefined) total -= previous;
      const size = sizeOf(value);
      sizes.set(key, size);
      total += size;
      return size;
    },

    /** 删一条。 */
    delete(key) {
      const previous = sizes.get(key);
      if (previous === undefined) return;
      total -= previous;
      sizes.delete(key);
    },

    /** 清空。 */
    clear() {
      sizes.clear();
      total = 0;
    },

    /** 当前估算总量（字节）。 */
    get totalBytes() { return total; },

    /** 这条的估算字节。 */
    sizeOf(key) { return sizes.get(key); },

    /** 超限没有。 */
    get overLimit() { return total > limit; },

    /**
     * 从最旧的一头淘汰到回到上限以内。
     *
     * @param {Map} map  条目表（插入序就是淘汰序）
     * @param {(key:any, value:any) => void} [onEvict] 淘汰回调
     * @returns {number} 淘汰条数
     */
    evictOldest(map, onEvict) {
      if (!Number.isFinite(limit)) return 0;
      let evicted = 0;
      // 留最后一条：一条就超限说明这份数据本身比预算还大，清空缓存没有意义。
      while (total > limit && map.size > 1) {
        const oldest = map.keys().next();
        if (oldest.done) break;
        const value = map.get(oldest.value);
        this.delete(oldest.value);
        map.delete(oldest.value);
        evicted += 1;
        if (onEvict) onEvict(oldest.value, value);
      }
      return evicted;
    },
  };
}

module.exports = { estimateValueBytes, createByteLedger, OBJECT_OVERHEAD_BYTES };
