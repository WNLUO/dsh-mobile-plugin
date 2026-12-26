// 2026-12-26：状态保留进程起点 since：last* 只代表本次进程启动以来，不跨重启。
// 2026-12-26：推送状态的只读视图：把 notifier 的状态收成路由 / 诊断可安全序列化的窄对象。
'use strict';

/**
 * 推送链路状态（`GET /api/mobile/v1/push/status` 与诊断包共用）。
 *
 * 这一层只做两件事：把来源（notifier，或任何返回同形状状态的取值器）读出来，再把字段收窄
 * 成纯值。不联网、不读盘、不触发 outbox 的 prune / flush —— 诊断入口不该因为「看一眼状态」
 * 而改变推送本身的时序。
 *
 * 形状：
 *   controlReady       总控目标是否四项齐全（目标本身 + baseUrl / token / instanceId）
 *   outbox.size        当前队列条数
 *   outbox.oldestAt    最早一条的入队时间（毫秒），空队列为 null
 *   outbox.lastError   最近一次 outbox 发送失败的 reason；成功一发后清空
 *   since              本进程这次启动的时刻（毫秒）：last* 只覆盖这之后
 *   lastAttemptAt      最近一次真实请求的时间（毫秒），从未发过为 null
 *   lastSuccessAt      最近一次请求成功的时间（毫秒），从未成功为 null
 *   lastFailureAt      最近一次发送失败的时间（毫秒），从未失败为 null
 *   lastFailureReason  最近一次失败的原因；仅一次都没失败过时为 null
 *
 * `last*` 只记本次进程启动以来的事实，插件重启 / 宿主重启后从头开始（`since` 是这条时间线的
 * 起点）；本模块不落盘，也不把旧进程的读数当成「最近一次」。
 *
 * 读不到（来源没装配、status 抛错、形状不像对象）统一回 null，由调用方回
 * `{ok:false,error}`，而不是在路由里抛 500。
 */

/** 时间戳只认有限非负数：别把 NaN / Infinity 带进 JSON（JSON.stringify 会把它们写成 null）。 */
function timestampOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function textOrNull(value) {
  return typeof value === 'string' && value.trim() ? value : null;
}

/** 队列快照只留三格，并保证 `size` 是非负整数。 */
function normalizeOutbox(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { size: 0, oldestAt: null, lastError: null };
  }
  return {
    size: typeof raw.size === 'number' && Number.isFinite(raw.size) && raw.size > 0
      ? Math.floor(raw.size)
      : 0,
    oldestAt: timestampOrNull(raw.oldestAt),
    lastError: textOrNull(raw.lastError),
  };
}

/**
 * 读一份推送状态。
 *
 * `source` 可以是 notifier（有 `status()`）、直接返回状态的函数，或已经取好的状态对象。
 * 读失败回 null —— 这是「状态不可用」，不是异常路径。
 */
function getPushStatus(source) {
  let raw;
  try {
    if (typeof source === 'function') raw = source();
    else if (source && typeof source.status === 'function') raw = source.status();
    else raw = source;
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  try {
    return {
      since: timestampOrNull(raw.since),
      controlReady: raw.controlReady === true,
      targetVia: textOrNull(raw.targetVia),
      outbox: normalizeOutbox(raw.outbox),
      lastAttemptAt: timestampOrNull(raw.lastAttemptAt),
      lastSuccessAt: timestampOrNull(raw.lastSuccessAt),
      lastFailureAt: timestampOrNull(raw.lastFailureAt),
      lastFailureReason: textOrNull(raw.lastFailureReason),
    };
  } catch {
    return null;
  }
}

module.exports = { getPushStatus };
