'use strict';

// 2026-12-09：新增「会话状态」总线 —— 运行中 / 已完成 / 失败 / 等你，变化才推。

/**
 * 设备级「某条会话的状态变了」总线。
 *
 * 与 list-signal（整份清单变了）和 session-signal（正文水位涨了）的分工：
 *  - list-signal 只给一个 revision，手机要判断变没变只能再拉一次清单；而清单带条件刷新、
 *    有缓存，慢一拍是常态；
 *  - 这条总线直接把**每一行的状态**推给手机，收到就改那一行，不必再拉清单。
 *
 * 为什么状态不能只靠清单：手机上「对话页在跑、侧栏写已完成」的根因就是侧栏那一行只能等
 * 清单，而清单可能一直在回「没变」或回一份旧副本。状态是每条会话自己的事实，就该按条推。
 *
 * 内容只取侧栏那一行要画的东西：running / completed / pendingInteraction / 上一轮的失败与
 * 事实（lastTurnError / lastTurn）。标题、置顶等仍由清单管。
 *
 * 做成模块级单例：生产端（镜像推送调度器）与消费端（设备流）require 到同一个实例；
 * 测试自己造实例。订阅者抛错必须吞掉 —— 调用方是 500ms 的推送链，一条写坏的 SSE 连接
 * 不能把镜像推送拖垮。
 */

const NOOP_RELEASE = () => {};

/** 一行清单折成状态对象；只留状态字段，其余（标题 / cwd / 预览）不进这条通道。 */
function statusOf(item) {
  const status = {
    running: item.running === true,
    completed: item.completed === true,
  };
  if (item.pendingInteraction) status.pendingInteraction = item.pendingInteraction;
  if (item.lastTurnError) status.lastTurnError = item.lastTurnError;
  if (item.lastTurn) status.lastTurn = item.lastTurn;
  return status;
}

/** 两份状态的语义比较：字段集合固定，直接比序列化结果即可。 */
function sameStatus(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function createSessionStatusSignal() {
  const listeners = new Set();
  /** sessionId -> status：最近一次广播出去的答案，也是重连补发的快照。 */
  const statuses = new Map();

  return {
    /**
     * 用一份完整清单同步状态：只广播真的变了的那些行。
     *
     * 调用方是推送调度器每轮构建完清单的地方，所以这里看到的一定是全量。清单里消失的会话
     * （归档 / 删除）直接忘掉，不单独广播 —— 那一类变化归 list-changed，重复推反而会让
     * 手机对一条已经不在列表里的会话改行。
     *
     * @param {Array<object>} items 清单行（含 sessionId 与状态字段）
     * @returns {number} 这一次真的广播了几条
     */
    sync(items) {
      const rows = Array.isArray(items) ? items : [];
      const next = new Map();
      const changed = [];
      for (const item of rows) {
        const sessionId = item && typeof item.sessionId === 'string' ? item.sessionId : '';
        if (!sessionId) continue;
        const status = statusOf(item);
        next.set(sessionId, status);
        const previous = statuses.get(sessionId);
        if (!previous || !sameStatus(previous, status)) changed.push({ sessionId, status });
      }
      statuses.clear();
      for (const [sessionId, status] of next) statuses.set(sessionId, status);
      const at = Date.now();
      for (const entry of changed) {
        for (const listener of [...listeners]) {
          try { listener({ sessionId: entry.sessionId, status: entry.status, at }); } catch { /* 订阅者自己的异常不该影响推送方 */ }
        }
      }
      return changed.length;
    },

    /** 订阅状态变化；返回退订函数（可重复调用）。 */
    onChange(listener) {
      if (typeof listener !== 'function') return NOOP_RELEASE;
      listeners.add(listener);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        listeners.delete(listener);
      };
    },

    /**
     * 全部会话的当前状态（数组，保持清单顺序）。
     *
     * 设备流连上时按它补发一遍：这条流没有 Last-Event-ID 续传，断流窗口里的状态变化
     * 必须靠重连补发收回来，否则手机只能等下一份清单。
     */
    snapshot() {
      const out = [];
      for (const [sessionId, status] of statuses) out.push({ sessionId, status });
      return out;
    },

    /** 测试用：清空状态。 */
    reset() {
      statuses.clear();
    },
  };
}

const statusSignal = createSessionStatusSignal();

module.exports = { createSessionStatusSignal, statusSignal, statusOf, sameStatus };
