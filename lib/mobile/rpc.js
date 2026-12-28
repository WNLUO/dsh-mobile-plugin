// 宿主列表的在途请求同时按投影代次和实际 Agent 身份合流。
// 2026-12-15：列表在途合流的代次改从全局清单投影读。
// 宿主列表仅在同一失效代次内合流，新变更后的读取不能复用旧 RPC。
// 合流的 list 项带 15 秒期限：超时即摘除，后续重试不再挂在永不 settle 的那一次上。
'use strict';

/**
 * 调宿主 apiProxy 的两扇门：`sessions.*` 与 `agentPresets.*`。
 *
 * 抽出来是因为两扇门此前各有一份逐字相同的实现，而 callSessions 是 sessions.js 里二十几处
 * 的公共依赖。这里收的不只是转发，还有两件必须跟着走的语义：
 *
 * 1. signal 必须显式传：宿主内部直接读 `signal.aborted`，不做 undefined 兜底，不传就抛。
 * 2. list 的在途合流：每次 list 要扫全部压缩日志，不合流会把一次刷新放大成 N 次扫描。
 *    但写后刷新（`?fresh=1`）不能搭车 —— 被合流到的请求发起于写入之前，拿回的是旧列表。
 *
 * 依赖方向：rpc.js → history-derive（只为 rpcId 前缀常量），是叶子之上的薄层。
 */

const { MOBILE_PROMPT_RPC_PREFIX } = require('./history-derive.js');
const { sessionListProjectionOf } = require('./session-cache.js');
const { sessionListSource } = require('./agent-identity.js');

// 移动端提示词的 rpcId 约定与 user 消息回溯共用，前缀常量定义放在没有依赖的
// history-derive 里（history-derive 要用 clientMessageIdFromSource，而会话模块
// 又 require 它；反向引用会成环——历史上就是这个函数在 history-derive 里找不到
// 定义，历史路径一有 user 消息就报 "clientMessageIdFromSource is not defined"）。
function mobilePromptRpcId(clientMessageId) {
  return clientMessageId ? `${MOBILE_PROMPT_RPC_PREFIX}${clientMessageId}` : 'mobile';
}

/**
 * 调宿主 apiProxy.agentPresets.*（Agent 预设列表 / 选择）。
 * 注意：宿主 list 声明不接 signal，select 接第二个参数；这里统一不传，避免把
 * undefined 交给内部会读 signal 的方法。
 */
function callAgentPresets(ctx, method, payload) {
  return ctx.apiProxy.agentPresets[method]({ rpcId: 'mobile', method: `agentPreset.${method}`, payload });
}

// sessions.list 的在途合流表按 ctx 隔离（不同宿主 / 测试上下文各算各的）。
const sessionListInFlight = new WeakMap();

/**
 * 合流项的最长等待。
 *
 * 宿主 app.asar 里的 session.list 卡住时，合流表里的那一项永远不 settle，后续每一发
 * list 都挂在同一个死 promise 上 —— 表现是镜像循环停住、手机读不到会话 / 工作区 / 统计。
 * 根因在桌面宿主，本仓没有修复面，只能在合流这一侧设期限。
 *
 * 取 15 秒，与镜像侧 lib/mirror/pusher.cjs 的 HOST_LIST_BUILD_TIMEOUT_MS 同一量级：
 * 正常全目录扫描百毫秒级，15 秒已远超「慢」。超时按既有失败语义抛错，并当场把合流项
 * 摘掉，让下一次重试重新发起；底层 RPC 没有取消句柄，跑完的结果自然丢弃。
 * 写法照 pusher.cjs 的 withinHostListDeadline（Promise.race + unref 定时器）。
 */
const SESSION_LIST_RPC_TIMEOUT_MS = 15_000;

function withinSessionListDeadline(promise) {
  let timer = null;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`session.list 超时（${SESSION_LIST_RPC_TIMEOUT_MS}ms）`)),
      SESSION_LIST_RPC_TIMEOUT_MS,
    );
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, guard]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function callSessions(ctx, method, payload, rpcId = 'mobile', signal, options) {
  const invoke = () => ctx.apiProxy.sessions[method]({ rpcId, method: `session.${method}`, payload }, signal);
  if (method !== 'list') return invoke();
  if (options && options.fresh) return invoke();

  const epoch = sessionListProjectionOf(ctx).droppedAt || 0;
  const source = sessionListSource(ctx);
  const existing = sessionListInFlight.get(ctx);
  if (existing && existing.epoch === epoch && existing.source === source) return existing.promise;

  let request;
  try {
    request = Promise.resolve(invoke());
  } catch (error) {
    // 同步抛出的也要变成 rejected promise：下面要挂 .then 清理并把它交给调用方，
    // 否则同步异常会绕过 tracked 的回收，永久把这次合流卡在表里。
    request = Promise.reject(error);
  }
  const bounded = withinSessionListDeadline(request);
  const tracked = bounded.then(
    value => {
      if (sessionListInFlight.get(ctx)?.promise === tracked) sessionListInFlight.delete(ctx);
      return value;
    },
    error => {
      if (sessionListInFlight.get(ctx)?.promise === tracked) sessionListInFlight.delete(ctx);
      throw error;
    },
  );
  sessionListInFlight.set(ctx, { epoch, source, promise: tracked });
  return tracked;
}

module.exports = { callSessions, callAgentPresets, mobilePromptRpcId };
