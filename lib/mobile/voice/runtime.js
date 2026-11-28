// 2026-11-28：语音网关的运行时装配——每个插件 ctx 一份 store / registry / gateway；WS 升级的 ctx 已由装配层显式传入，这里只留兜底。
'use strict';

/**
 * 运行时装配。
 *
 * 网关要三样东西：配置存储（电脑侧一份）、provider 注册表（host 适配器要问宿主的
 * `ctx.speechToText`）、以及可选的 lang / lexicon / postprocess。
 *
 * HTTP 处理器每次都能拿到 `ctx`；**WebSocket 升级处理器拿不到**（宿主按
 * `(req, socket, head)` 调）。现在的正路是装配层把 ctx 递进来：`lib/routes/mobile-api.js`
 * 挂 `/voice/stream` 时包了一层，在升级那一刻用装配层给的取值器取到当前这一代 ctx，
 * 作为第四参数传给 `voice.handleStreamUpgrade`（`stream.js` 的 `handleUpgrade(req, socket,
 * head, ctx)`）。
 *
 * 这里做两件事：
 *  1. 按 ctx 缓存一份网关（同一进程里 ctx 换了 = 换代，旧那份自然被 WeakMap 收走）；
 *  2. 保留「最近一次 HTTP 请求见过的 ctx」作为**兜底**：只有没传 ctx 的调用方才会走到
 *     （本机调试直接调 `handleStreamUpgrade`、测试里手工建流服务这类）。App 打开语音前
 *     一定会先调 `/voice/capabilities`，所以兜底在正常时序下有值；但这已经不是主路，
 *     传了 ctx 就只认传进来的那一个，不会被这里记下的值盖掉。
 *
 * `noteContext` 仍然由 HTTP 处理器（`routes.js` / `panel-api.js`）调用：兜底要有人记，
 * 删掉它会让「没传 ctx」的旧调用方退化到 host 不可用的兜底网关。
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

/**
 * 兜底路径的记录点：HTTP 处理器顺手记下 ctx，留给**没传 ctx**的升级调用方。
 * 装配层显式传 ctx 时，这里记下的值不参与选择（见 `voiceGatewayFor`）。
 */
function noteContext(ctx) {
  if (ctx && typeof ctx === 'object') lastContext = ctx;
}

/**
 * 取这一代（或最近见过的）ctx 对应的网关。
 *
 * 优先级：传了就用传进来的（`handleUpgrade` 的第四参数走这条）；没传才用最近 HTTP 记下的；
 * 都没有就建一份 host 不可用的兜底（厂商 provider 照旧）。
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
