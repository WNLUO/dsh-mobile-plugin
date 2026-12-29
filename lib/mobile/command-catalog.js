'use strict';

/**
 * 斜杠命令目录（`GET /api/mobile/v1/commands`）与「把目录问出来」的那条路。
 *
 * 两道门：带会话号时问宿主 `commands.list`，但**宿主的命令注册表只认活动 Agent**，闲置对话回
 * 空表，所以空结果时按需把这会话恢复成活动 Agent（走宿主 `session/follow` + `activate`；每个
 * 会话有冷却，不反复唤醒）；不带会话号时回 `device-commands` 里那份设备级副本，没有就空表。
 *
 * 2026-12-23：宿主没挂命令注册表插件（如只有 core 的 AI-HUB Server）时，`commands.list`
 * 直接报 host-unavailable，而 Codex CLI 的 `skills/list` 才是真正的指令来源；把那份目录并进
 * 命令清单，首页不带会话号时也照此兜底。
 * 2026-12-30：兜底只限「命令注册表真没组合」的后端；DSH 宿主有命令注册表时不再掺 Codex 技能，
 * 否则桌面端在跑 Codex 时手机「/」菜单会被另一套工具的目录串味。
 *
 * 失败一律降级成空清单（输入区不能因为目录拉不到就报错），代价是「+」菜单静默只剩媒体与文件两行。
 */

const { sendJson } = require('../shared/http-util');
const { invoke, openStream } = require('./host-bridge/transport.js');
// 设备级命令目录副本：首页还没建会话时的那一份（见 device-commands.js）。
const deviceCommands = require('./device-commands.js');
// Codex CLI 原生 app-server 的技能目录（见 command-codex.js）。
const { codexCommands } = require('./command-codex.js');

/** 恢复成活动 Agent 等多久：一条空闲会话的 follow 打开很快，慢了就别让菜单干等。 */
const ACTIVATE_TIMEOUT_MS = 2500;
/** 同一个会话两次「按需恢复」的最小间隔：菜单反复开合不该反复唤醒同一条会话。 */
const ACTIVATE_COOLDOWN_MS = 5 * 60 * 1000;
/** 冷却表上限：手机换会话很勤，表要封顶，旧条目先走。 */
const ACTIVATE_MAX_ENTRIES = 64;

/** sessionId → 上次尝试恢复的时刻。 */
const lastActivateAt = new Map();
/** 同一时刻只允许一条恢复在飞：菜单连着开、首页与对话页同时问，唤醒一条就够。 */
let activating = null;

/** 把宿主的命令描述符收成手机菜单认的形状；畸形条目丢掉。 */
function normalizeCommands(descriptors) {
  if (!Array.isArray(descriptors)) return [];
  return descriptors
    .filter((d) => d && typeof d.name === 'string' && d.name && typeof d.description === 'string')
    .map((d) => ({
      name: d.name,
      description: d.description,
      ...(d.input && typeof d.input === 'object' && typeof d.input.hint === 'string' && d.input.hint
        ? { input: { hint: d.input.hint } }
        : {}),
    }));
}

/** 只有网关明确报「命令注册表没组合」时才允许 Codex 兜底；普通调用失败不算。 */
function registryMissing(result) {
  return Boolean(result && result.error && result.error.code === 'host-unavailable');
}

/** 合并宿主命令与 Codex 技能，按名字去重（宿主在前，保留它的 hint）。 */
function mergeCommands(host, codex) {
  if (!codex || codex.length === 0) return host;
  const seen = new Set(host.map((item) => item.name));
  return [...host, ...codex.filter((item) => !seen.has(item.name))];
}

/**
 * 把这个会话按需恢复成活动 Agent：开一条 `session/follow` 并带 `activate`，拿到开场帧就收。
 *
 * 为什么走流而不是别的方法：宿主的 activity 只有这一条公开路径（`rename` / `selectModel`
 * 也会恢复，但都带副作用）。这里只取「恢复」这一件事。
 *
 * @returns {Promise<boolean>} 是否成功恢复（成功不代表一定查得到命令，交给下一发再问）
 */
async function activateSession(ctx, sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return false;
  const now = Date.now();
  const last = lastActivateAt.get(sessionId);
  if (last !== undefined && now - last < ACTIVATE_COOLDOWN_MS) return false;
  lastActivateAt.set(sessionId, now);
  if (lastActivateAt.size > ACTIVATE_MAX_ENTRIES) {
    const oldest = lastActivateAt.keys().next();
    if (!oldest.done) lastActivateAt.delete(oldest.value);
  }
  if (activating) return activating;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ACTIVATE_TIMEOUT_MS);
  timer.unref?.();
  const run = (async () => {
    try {
      const stream = await openStream(ctx, 'session', 'follow', {
        request: {
          address: { kind: 'session', sessionId },
          maxMessages: 1,
          assistantStream: false,
          activate: true,
        },
      }, controller.signal);
      // 宿主先把会话 promote 成活动 Agent，再吐出开场快照：收到第一帧就说明恢复已完成。
      for await (const frame of stream) {
        if (frame) break;
      }
      return true;
    } catch {
      // 老宿主没有这条流、或会话已删：恢复不了就照旧回空表，不弹错。
      return false;
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  })();
  activating = run;
  try {
    return await run;
  } finally {
    if (activating === run) activating = null;
  }
}

/**
 * 问一条会话的有效命令目录；空结果时按需恢复再问一次。
 *
 * @param {object} ctx 插件上下文
 * @param {string} sessionId 会话号
 * @param {(args: object) => Promise<{ value?: unknown, error?: unknown }>} call 宿主调用（测试可注入）
 * @param {() => Promise<object[]>} codex Codex 技能目录（测试可注入）
 */
async function listEffectiveCommands(ctx, sessionId, call = invoke, codex = codexCommands) {
  const first = await call(ctx, 'commands', 'list', { agentId: sessionId });
  if (!first.error) {
    const initial = normalizeCommands(first.value);
    deviceCommands.noteHostRegistry();
    // 宿主已有注册表：哪怕闲置会话回空表，也先按需恢复再问一次，全程不掺 Codex。
    if (initial.length > 0) return initial;
    if (!await activateSession(ctx, sessionId)) return initial;
    const second = await call(ctx, 'commands', 'list', { agentId: sessionId });
    if (second.error) return initial;
    deviceCommands.noteHostRegistry();
    return normalizeCommands(second.value);
  }
  // 首次失败也可能是闲置会话没激活导致的查找失败，照旧先按需恢复一次；
  // 只有明确报「命令注册表没组合」时才让 Codex 目录兜底。
  if (!await activateSession(ctx, sessionId)) {
    return registryMissing(first) ? mergeCommands([], await codex()) : [];
  }
  const second = await call(ctx, 'commands', 'list', { agentId: sessionId });
  if (!second.error) {
    deviceCommands.noteHostRegistry();
    return normalizeCommands(second.value);
  }
  return registryMissing(first) || registryMissing(second) ? mergeCommands([], await codex()) : [];
}

/** GET /api/mobile/v1/commands[?sessionId=…]（token）。响应：{ ok, items:[…] }。 */
async function handleCommands(ctx, req, res, codex = codexCommands) {
  const sessionId = new URL(req.url, 'http://x').searchParams.get('sessionId') || '';
  if (!sessionId) {
    const cached = deviceCommands.payload();
    if (cached.items.length > 0) return sendJson(res, 200, cached);
    if (deviceCommands.hasHostRegistry()) return sendJson(res, 200, cached);
    const items = await codex();
    return sendJson(res, 200, items.length > 0 ? { ok: true, items, device: true } : cached);
  }
  const items = await listEffectiveCommands(ctx, sessionId, invoke, codex);
  if (items.length > 0) deviceCommands.remember(items);
  sendJson(res, 200, { ok: true, items });
}

module.exports = {
  handleCommands,
  listEffectiveCommands,
  activateSession,
  normalizeCommands,
  mergeCommands,
  ACTIVATE_COOLDOWN_MS,
  ACTIVATE_TIMEOUT_MS,
};
