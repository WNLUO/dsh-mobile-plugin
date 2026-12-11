'use strict';

/**
 * 斜杠命令目录（`GET /api/mobile/v1/commands`）与「把目录问出来」的那条路。
 *
 * 两道门：
 *  - 带会话号：问宿主 `commands.list`。**宿主的命令注册表只认活动 Agent**（`agents.get`
 *    查的是活登记表），一条闲置的对话查不到，回的是空表 —— 手机在对话页没发过消息、
 *    或者首页借一条旧会话来问时都撞这条。所以空结果/查不到时会把这会话按需恢复成活动
 *    Agent（走宿主自己的 `session/follow` + `activate`，与打开一条会话同一条路），再问一次；
 *    每个会话有冷却，不会反复唤醒。
 *  - 不带会话号：回 `device-commands` 里那份最近问到的设备级副本（首页还没建会话时也能看
 *    到「+」里的指令）；没有就空表。
 *
 * 失败一律降级成空清单：输入区不能因为目录拉不到就报错。代价是这个端点出问题时手机上看
 * 不出提示，「+」菜单静默只剩媒体与文件两行。
 */

const { sendJson } = require('../shared/http-util');
const { invoke, openStream } = require('./host-bridge/transport.js');
// 设备级命令目录副本：首页还没建会话时的那一份（见 device-commands.js）。
const deviceCommands = require('./device-commands.js');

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
 */
async function listEffectiveCommands(ctx, sessionId, call = invoke) {
  const first = await call(ctx, 'commands', 'list', { agentId: sessionId });
  const initial = first.error ? [] : normalizeCommands(first.value);
  if (!first.error && initial.length > 0) return initial;
  if (!await activateSession(ctx, sessionId)) return initial;
  const second = await call(ctx, 'commands', 'list', { agentId: sessionId });
  return second.error ? initial : normalizeCommands(second.value);
}

/** GET /api/mobile/v1/commands[?sessionId=…]（token）。响应：{ ok, items:[…] }。 */
async function handleCommands(ctx, req, res) {
  const sessionId = new URL(req.url, 'http://x').searchParams.get('sessionId') || '';
  if (!sessionId) return sendJson(res, 200, deviceCommands.payload());
  const items = await listEffectiveCommands(ctx, sessionId);
  if (items.length > 0) deviceCommands.remember(items);
  sendJson(res, 200, { ok: true, items });
}

module.exports = {
  handleCommands,
  listEffectiveCommands,
  activateSession,
  normalizeCommands,
  ACTIVATE_COOLDOWN_MS,
  ACTIVATE_TIMEOUT_MS,
};
