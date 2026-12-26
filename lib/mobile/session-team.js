'use strict';
// 2026-12-26：心跳补报宿主新根会话的团队默认开关（DSH 0.4.0-alpha.2 起由设置持久化）。

/**
 * 会话级「启用智能体团队协作」的写路由。
 *
 * 开关落在**这条会话自己的日志**里（`agentTeams.setEnabled` 往根会话追加 `team/mode` 事件），
 * 新会话默认关；桌面画在 composer 的模型菜单里。**只有根会话能改**：宿主对子会话回
 * `TEAM_LEAD_REQUIRED`，这里不提前拦，手机判断根不根依赖本地视图，判错会「能点、点上没反应」。
 * **读仍是投影**：当前值从 `/session/stats` 的 `agentTeam.enabled` 来，这条路由只写，写完立刻读就能
 * 看到（投影不带缓存）。**宿主没装团队插件是常态**：回 `host-unavailable` 时如实说「这台电脑没开团队」，不假装成功。
 */

const { sendJson, readJsonBody } = require('../shared/http-util');
const { unwrap } = require('./envelope.js');

/** 调宿主 apiProxy.agentTeams.setEnabled（见 host-bridge/endpoints.js 里那一条）。 */
function callAgentTeams(ctx, payload) {
  return ctx.apiProxy.agentTeams.setEnabled({ rpcId: 'mobile', method: 'agentTeams.setEnabled', payload });
}

/**
 * 这台电脑装没装「智能体团队」：宿主有没有注册 `agentTeams` 服务。
 *
 * 挂在 `/status` 心跳上，是因为**新对话页没有会话号**：那一页读不到 `/session/stats` 的
 * `agentTeam` 投影，判断「那一行画不画」在真会话上靠投影、在临时页上只能靠这一格。
 * 不给这一格的话，用户新建对话时那一行会整个消失、进会话才冒出来（看着像坏了）。
 *
 * 同进程直查 `ctx.get`（与 schedule / jobController 那几条同一套）：服务不在时只让这一格
 * 变成 false，跑不进任何装配代码。拿不到 ctx 也按「没有」处理 —— 那是异常路径，不是能力。
 */
function hasAgentTeams(ctx) {
  try {
    if (!ctx || typeof ctx.get !== 'function') return false;
    return Boolean(ctx.get('agentTeams'));
  } catch {
    return false;
  }
}

/**
 * 宿主的「新根会话默认开团队」当前值。
 *
 * 0.4.0-alpha.2 起桌面模型菜单把选择存进 `agent-team` 设置命名空间的
 * `defaultEnabled`（实时生效），新根会话在首次步骤前按它初始化。`ctx.get('settings')`
 * 的 `describe()` 是宿主公开的配置读口，不碰 `TeamService` 的私有字段；
 * 老宿主 / 没装设置服务时回 null，手机按「默认关」处理。
 */
function defaultEnabledOf(ctx) {
  try {
    if (!ctx || typeof ctx.get !== 'function') return null;
    const settings = ctx.get('settings');
    if (!settings || typeof settings.describe !== 'function') return null;
    const form = settings.describe().find((row) => row && row.ns === 'agent-team');
    const value = form && form.value && typeof form.value === 'object' ? form.value.defaultEnabled : undefined;
    return typeof value === 'boolean' ? value : null;
  } catch {
    return null;
  }
}

/** POST /api/mobile/v1/session/team-mode（token）{ sessionId, enabled } */
async function handleSessionTeam(ctx, req, res) {
  const body = await readJsonBody(req, 64 * 1024);
  if (!body || typeof body.sessionId !== 'string' || !body.sessionId ||
      typeof body.enabled !== 'boolean') {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要 { sessionId, enabled }' } });
  }
  const { value, error } = unwrap(await callAgentTeams(ctx, { sessionId: body.sessionId, enabled: body.enabled }));
  if (error) return sendJson(res, 400, { ok: false, error });
  sendJson(res, 200, { ok: true, enabled: body.enabled, ...(value || {}) });
}

module.exports = { callAgentTeams, handleSessionTeam, hasAgentTeams, defaultEnabledOf };
