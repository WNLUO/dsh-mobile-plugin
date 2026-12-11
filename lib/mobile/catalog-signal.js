'use strict';

/**
 * 「目录变了」信号总线：把电脑侧的目录变更翻译成一条给手机的帧。
 *
 * 手机端有两份「新鲜度要求不高」的目录：斜杠命令、可选模型。它们只在电脑上
 * 动手之后才变（装 / 卸插件、加模型渠道、改预设），平时完全不变。App 侧的做法是「没有
 * 数据或过期就补拉」，这里补的是「缓存还新着，但内容刚刚变了」那一段：电脑真变了就推
 * 一帧，手机收到把对应缓存标记过期（开着的面板顺手重拉），不必等下一次碰巧打开。
 *
 * 为什么是模块级单例而不是 ctx 上的服务：生产端（宿主事件订阅）与消费端（设备级 SSE
 * 的写帧循环）都通过 require 拿到同一个实例，测试可以 createCatalogSignal() 另造一个。
 *
 * 三条口径：
 *  - **不轮询**。信号只来自宿主已经发出的变更事件；没有任何定时拉取。
 *  - **合并**。一只插件装完可能连发几次 `commands/change`，一秒内合成一帧（kinds 去重）。
 *  - **没人听就不排定时器**。没有手机连着设备流时不攒帧、不空转；命令目录副本该作废
 *    照旧作废（那是内存里一个赋值）。
 */

const deviceCommands = require('./device-commands.js');

const NOOP_RELEASE = () => {};
/** 合并窗口：宿主事件连发时，一秒内最多一帧。 */
const COALESCE_MS = 1000;

/**
 * 宿主事件 → 受影响的目录。名字来自宿主的转发白名单
 * （`@deepseek-ai/dsh-api-remotes` 的 `API_REMOTE_FORWARDED_EVENTS`）。
 *
 * 技能目录不在里面：它按会话的工作目录装配，是工作区里的文件，宿主没有对应的变更事件。
 * 手机侧照旧「每次开菜单都重拉一遍」，不靠推送。
 */
const HOST_EVENTS = [
  ['commands/change', 'commands'],
  ['llm/models-updated', 'models'],
  ['llm/adapters-updated', 'models'],
];

function createCatalogSignal() {
  const listeners = new Set();
  let watchers = 0;
  let pending = new Set();
  let timer = null;
  let at = 0;

  const flush = () => {
    timer = null;
    if (pending.size === 0) return;
    const kinds = [...pending];
    pending = new Set();
    at = Date.now();
    for (const listener of [...listeners]) {
      try { listener({ kinds, at }); } catch { /* 订阅者自己的异常不该影响信号源 */ }
    }
  };

  return {
    /**
     * 记一次目录变更。
     *
     * @param {string} kind 'commands' | 'models'
     * @returns {boolean} 是否排进了待发队列
     */
    bump(kind) {
      if (typeof kind !== 'string' || !kind) return false;
      if (kind === 'commands') deviceCommands.forget();
      if (watchers === 0) return false;
      pending.add(kind);
      if (timer) return true;
      timer = setTimeout(flush, COALESCE_MS);
      timer.unref?.();
      return true;
    },

    /** 订阅变更帧；返回退订函数（可重复调用）。 */
    onBump(listener) {
      if (typeof listener !== 'function') return NOOP_RELEASE;
      listeners.add(listener);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        listeners.delete(listener);
      };
    },

    /** 登记一个观众（每条设备级 SSE 连接一个）；没有观众时不排帧。 */
    watch() {
      watchers += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        watchers = Math.max(0, watchers - 1);
        if (watchers === 0 && timer) {
          clearTimeout(timer);
          timer = null;
          pending = new Set();
        }
      };
    },

    watching() { return watchers > 0; },

    /** 最近一次广播的时刻（诊断用）。 */
    snapshot() { return { at, watchers, pending: [...pending] }; },
  };
}

const catalogSignal = createCatalogSignal();

/**
 * 装上宿主事件订阅。宿主没有 `ctx.on`（极简 profile）时什么都不装，返回空清理函数。
 *
 * @param {object} ctx 插件上下文
 * @returns {() => void} 清理函数
 */
function installCatalogSignal(ctx) {
  if (!ctx || typeof ctx.on !== 'function') return NOOP_RELEASE;
  const disposers = [];
  for (const [event, kind] of HOST_EVENTS) {
    try {
      const dispose = ctx.on(event, () => { catalogSignal.bump(kind); }, { global: true });
      if (typeof dispose === 'function') disposers.push(dispose);
    } catch {
      // 老宿主不认识这条事件名时不该拖垮装配：少一条信号而已。
    }
  }
  return () => {
    for (const dispose of disposers) {
      try { dispose(); } catch { /* 卸载路径不抛 */ }
    }
  };
}

module.exports = { createCatalogSignal, catalogSignal, installCatalogSignal, HOST_EVENTS, COALESCE_MS };
