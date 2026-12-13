'use strict';

/**
 * 会话行左边那只时钟：这一条会话有没有还在生效的自动化任务。桌面那只只在主状态空闲时挂得上
 * （有审批 / 新消息 / 正在跑时那格留给状态点），归档行留空。
 *
 * 数据从 `schedule.catalog()` 一次取全部任务，按 `status === 'active'` 收成集合、列表每行查表；
 * 不逐行发 `schedule/list` —— 列表每 10 秒重建，逐行等于每轮几十次往返。会话归属与定时任务页
 * 共用 `schedule.js` 的 `scheduleRowSessionIds`：v2 宿主挪进了 `target` / `involvedSessionIds`，
 * 只认行上的 `sessionId` 会一条都认不出来。取舍：服务不在就当没任务；读失败只吞这一条不缓存；
 * 只看 active。
 */

const { scheduleRowSessionIds } = require('./schedule.js');

/** 目录一次最多收多少条（与 schedule.js 的 SCHEDULE_MAX_ENTRIES 同量级，这里只用来防异常宿主）。 */
const CATALOG_MAX_ENTRIES = 500;

/**
 * 宿主 `schedule` 服务：同进程直查。
 *
 * 用 `ctx.get` 而不是 inject，理由与 mobile/schedule.js 相同：本插件不依赖它，缺了只该
 * 少一个标记，不该让整个插件装不起来。
 */
function scheduleService(ctx) {
  try {
    if (!ctx || typeof ctx.get !== 'function') return null;
    return ctx.get('schedule') || null;
  } catch {
    return null;
  }
}

/**
 * 哪些会话还有活动自动化任务。
 *
 * @param ctx 插件上下文（取宿主 `schedule` 服务）
 * @returns {Promise<Set<string>>} 有活动任务的 sessionId 集合；服务缺失或读失败时为空集
 */
async function activeScheduleSessions(ctx) {
  const service = scheduleService(ctx);
  if (!service || typeof service.catalog !== 'function') return new Set();
  let value;
  try {
    value = await service.catalog();
  } catch {
    return new Set();
  }
  const records = Array.isArray(value)
    ? value
    : (value && Array.isArray(value.records) ? value.records : []);
  const out = new Set();
  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    if (record.status !== 'active') continue;
    // 一条任务参与过几条会话，那几条都挂时钟（桌面同口径，见文件头）。
    for (const sessionId of scheduleRowSessionIds(record)) {
      out.add(sessionId);
      if (out.size >= CATALOG_MAX_ENTRIES) return out;
    }
  }
  return out;
}

module.exports = { activeScheduleSessions };
