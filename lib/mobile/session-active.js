'use strict';

/**
 * 「这条会话还在跑」的最终判据：自己的主轮在跑，**或者**它派出去的子代理还有在跑的。
 *
 * 宿主只按主轮报 `running`：主对话输出完、`turn/end` 一落就 false，哪怕子代理还要跑几十秒，
 * 手机侧栏因此标「已完成待读」。桌面看整棵会话树，两侧对同一时刻给出不同答案。
 *
 * 判据只用列表自带的两格（`origin === 'subagent'` + `parentSessionId`、每条会话的 `running`），
 * 不读投影基线（要多开一条流、3 秒预算，而这里每 10 秒重建一次列表），也不逐条查子代理目录。
 * 子代理还能再派，整条祖先链跟着变「在跑」；链上有环时停手，不能死循环把列表请求挂住。
 */

/**
 * 会话列表 → 顶过的列表（只有需要改的那几行是新对象，其余原样返回）。
 *
 * @param {unknown} items 宿主 `session.list` 的 items（或插件归一化后的同形数组）
 * @returns {unknown} 同一个数组或一份浅拷贝；形状不对时原样返回
 */
function withActiveParents(items) {
  if (!Array.isArray(items) || items.length === 0) return items;

  const parentOf = new Map();
  const runningIds = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const sessionId = typeof item.sessionId === 'string' ? item.sessionId : '';
    if (!sessionId) continue;
    // 只有子代理会带 parentSessionId；普通会话即便带了也不该把别人顶起来。
    if (item.origin === 'subagent' && typeof item.parentSessionId === 'string' && item.parentSessionId) {
      parentOf.set(sessionId, item.parentSessionId);
    }
    if (item.running === true) runningIds.push(sessionId);
  }
  if (parentOf.size === 0 || runningIds.length === 0) return items;

  const busy = new Set();
  for (const sessionId of runningIds) {
    const seen = new Set([sessionId]);
    let current = sessionId;
    for (;;) {
      const parent = parentOf.get(current);
      if (!parent || seen.has(parent)) break;
      seen.add(parent);
      // 已经标过的祖先，其更上层上一轮也标过了。
      if (busy.has(parent)) break;
      busy.add(parent);
      current = parent;
    }
  }
  if (busy.size === 0) return items;

  return items.map((item) => {
    if (!item || typeof item !== 'object') return item;
    if (item.running === true || !busy.has(item.sessionId)) return item;
    return { ...item, running: true };
  });
}

module.exports = { withActiveParents };
