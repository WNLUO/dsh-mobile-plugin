// 2026-11-28：语音网关的运行时装配——每个插件 ctx 一份 store / registry / gateway，并给 WS 留取 ctx 的入口。
'use strict';

/**
 * 运行时装配。
 *
 * 网关要三样东西：配置存储（电脑侧一份）、provider 注册表（host 适配器要问宿主的
 * `ctx.speechToText`）、以及可选的 lang / lexicon / postprocess。HTTP 处理器每次都能拿到
 * `ctx`，但 **WebSocket 升级处理器拿不到**（宿主按 `(req, socket, head)` 调），而流式会话
 * 里同样需要问宿主。
 *
 * 所以这里做两件事：
 *  1. 按 ctx 缓存一份网关（同一进程里 ctx 换了 = 换代，旧那份自然被 WeakMap 收走）；
 *  2. 记住**最近一次**从 HTTP 请求里见到的 ctx，给升级路由兜底。App 打开语音前一定会先调
 *     `/voice/capabilities`（契约 §5.1 要求能力判定失败就不画按钮），所以正常时序下这里
 *     一定有值；没有时仍能服务「不依赖宿主」的厂商 provider。
 *
 * 这是临时桥：更干净的做法是装配层把 ctx 直接传给升级路由（见交付说明）。
 */

const { createVoiceSettingsStore } = require('./settings.js');
const { createProviderRegistry } = require('./providers/registry.js');
const { createVoiceGateway } = require('./gateway.js');

const gateways = new WeakMap();
let fallbackGateway = null;
let lastContext = null;

function log(...args) {
  try { console.warn('[dsh-mobile-plugin] [voice]', ...args) } catch { /* 日志不反噬 */ }
}

function build(ctx) {
  const store = createVoiceSettingsStore();
  const registry = createProviderRegistry({ ctx: ctx || null, store, log });
  return createVoiceGateway({ registry, store, log });
}

/** HTTP 处理器顺手记下 ctx：升级路由之后要用它问宿主。 */
function noteContext(ctx) {
  if (ctx && typeof ctx === 'object') lastContext = ctx;
}

/**
 * 取这一代（或最近见过的）ctx 对应的网关。
 * 传了 ctx 就用它；没传用最近见过的；都没有就建一份 host 不可用的兜底（厂商 provider 照旧）。
 */
function voiceGatewayFor(ctx) {
  if (ctx && typeof ctx === 'object') {
    let gateway = gateways.get(ctx);
    if (!gateway) {
      gateway = build(ctx);
      gateways.set(ctx, gateway);
    }
    return gateway;
  }
  if (lastContext) return voiceGatewayFor(lastContext);
  if (!fallbackGateway) fallbackGateway = build(null);
  return fallbackGateway;
}

/** 当前有没有「知道宿主在哪」的 ctx（面板 / 诊断用；测试可据此断言时序）。 */
function hasContext() {
  return lastContext !== null;
}

/** 只给测试：清掉缓存，避免用例之间串 ctx / 配置。 */
function resetForTests() {
  fallbackGateway = null;
  lastContext = null;
}

module.exports = { voiceGatewayFor, noteContext, hasContext, resetForTests };
