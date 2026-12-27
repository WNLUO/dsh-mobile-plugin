// 2026-12-27：手机通过状态心跳识别设备当前连的是哪家 Agent（DSH / Codex / …）。
'use strict';

/**
 * 手机等宿主报来的 Agent 身份，收窄成 App 认识的形状。
 *
 * 桌面适配层会显式传 `agentInfo`（当前可能是 null）；DSH 宿主自己的插件模式不传，
 * 此时机器上跑的就是 DSH，不能把「没传」和「桌面还没连上 Agent」混成一件事。
 * 能力只由宿主代码现场算，绝不按厂商名猜 —— 别的 Agent 没有 DSH 的团队运行时。
 */

const MAX_ID = 128;
const MAX_NAME = 128;
const MAX_VENDOR = 64;

const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

/** DSH 插件模式（宿主自己就是 Agent）的默认身份。 */
const DSH_AGENT = Object.freeze({ id: 'dsh', name: 'DSH', vendor: 'dsh' });

/**
 * @param {unknown} raw 宿主报来的 { id, name?, vendor? }
 * @param {boolean} teamAvailable 宿主这次是否真有 DSH 团队运行时
 */
function agentIdentityOf(raw, teamAvailable) {
  if (!raw || typeof raw !== 'object') return null;
  const id = text(raw.id, MAX_ID);
  if (!id) return null;
  const name = text(raw.name, MAX_NAME) || id;
  const vendor = text(raw.vendor, MAX_VENDOR);
  return {
    id,
    name,
    ...(vendor ? { vendor } : {}),
    capabilities: { team: teamAvailable === true },
  };
}

/**
 * 取这一次心跳该报的 Agent 身份。
 *
 * 依赖表里**有** `agentInfo`（哪怕值为 undefined）就只信它：桌面适配层没连上 Agent
 * 时返回 null，手机不该把它当成 DSH。没有这一格才是 DSH 插件模式。
 */
function currentAgentIdentity(deps, teamAvailable) {
  const hasSource = Boolean(deps) && Object.prototype.hasOwnProperty.call(deps, 'agentInfo');
  const source = hasSource ? deps.agentInfo : DSH_AGENT;
  let raw = source;
  if (typeof source === 'function') {
    try {
      raw = source();
    } catch {
      raw = null;
    }
  }
  return agentIdentityOf(raw, teamAvailable);
}

module.exports = { agentIdentityOf, currentAgentIdentity, DSH_AGENT };
