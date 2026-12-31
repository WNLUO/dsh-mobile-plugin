// 2026-12-31：提问卡建卡/结算单开交互信号，让 /monitor 长轮询立刻醒来，不再等满 20 秒。
'use strict';

/**
 * 「提问交互变了」信号：questions.js 建卡、结算各 bump 一下，`/monitor` 的长轮询据此
 * 立刻重建状态（安卓后台本地通知不必再等 20 秒长轮询超时）。
 *
 * 为什么另立一条总线：listSignal 是清单水位、sessionSignal 是正文水位、turnEndedSignal
 * 是 turn/end 收尾，三者各有语义与守卫钉死；提问卡既不改清单也不涨正文水位，复用它们会
 * 把手机拿去补正文的 afterSeq 语义带歪。questions.js 也不许 require monitor.js（循环依赖）。
 * 所以做成不依赖其它模块的叶子单例，生产端与消费端互不认识。
 */
function createInteractionSignal() {
  const listeners = new Set();

  return {
    /**
     * @param {string} sessionId
     * @returns {boolean} 是否真的广播了
     */
    bump(sessionId) {
      const id = typeof sessionId === 'string' ? sessionId : '';
      if (!id) return false;
      for (const listener of [...listeners]) {
        try { listener({ sessionId: id, at: Date.now() }); } catch { /* 订阅者自己的异常不影响事件链 */ }
      }
      return true;
    },

    /** 订阅交互变化；返回退订函数（可重复调用）。 */
    onBump(listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        listeners.delete(listener);
      };
    },

    /** 测试用：清空订阅。 */
    reset() {
      listeners.clear();
    },
  };
}

const interactionSignal = createInteractionSignal();

module.exports = { createInteractionSignal, interactionSignal };
