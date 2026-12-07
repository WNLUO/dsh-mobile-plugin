// 2026-12-08：改成 read/write 两条：GET 读当前档位与三档清单，POST 只允许自助降档（403 提权）。
'use strict';

/**
 * 手机自助权限：`GET/POST /api/mobile/v1/device/permissions`。
 *
 * GET 回这台设备当前的档位、展开后的权限位与三档清单；POST 收 `{ tier }`，**只能降不能升**。
 * 提权只在电脑控制面的 `/api/relay/devices/permissions`（请求里要的权限位只要有一个不在
 * 当前集合里，这里当场 403 并给可读原因，绝不放宽）。改的是这台设备名下**所有**活记录的
 * 权限（与电脑侧同一口径），立即生效，不需要重新配对。
 */

const { sendJson, readJsonBody } = require('../shared/http-util.js');
const permissions = require('./permissions.js');

/** 请求出示的设备凭据（独立头优先，`Authorization` 只兼容早期客户端）。 */
function presentedCredential(req) {
  const header = req.headers && req.headers['x-dsh-device-credential'];
  if (typeof header === 'string' && header.trim()) return header.trim();
  const match = /^Bearer\s+([^\s]+)$/.exec(String((req.headers && req.headers.authorization) || ''));
  return match ? match[1] : null;
}

/** 一条记录当前的有效权限位（没设过 = 全权）。 */
function currentPermissions(record) {
  return Array.isArray(record && record.permissions) ? record.permissions.slice() : permissions.permissionsForTier('full');
}

/**
 * @param {object} req
 * @param {object} res
 * @param {{ instanceId: string, store: object }} deps
 */
function handleDevicePermissions(req, res, deps) {
  return handleAsync(req, res, deps).catch((error) => {
    sendJson(res, 500, { ok: false, error: { code: 'internal', message: String(error && error.message ? error.message : error) } });
  });
}

async function handleAsync(req, res, deps) {
  const instanceId = String((deps && deps.instanceId) || '');
  const store = deps && deps.store;
  if (!store) return sendJson(res, 503, { ok: false, error: { code: 'unavailable', message: '凭据库不可用' } });

  const presented = presentedCredential(req);
  const record = presented ? store.lookup(presented, instanceId) : null;
  // 鉴权层已经保证「查得到记录」才会走到这里；查不到说明请求绕过了守卫，按未知凭据拒绝。
  if (!record) {
    return sendJson(res, 401, {
      ok: false,
      error: { code: 'credential-unknown', message: '电脑上没有这台设备的凭据记录，请重新扫码配对' },
    });
  }

  const current = currentPermissions(record);
  if (String(req.method || 'GET').toUpperCase() !== 'POST') {
    return sendJson(res, 200, {
      ok: true,
      data: {
        tier: permissions.tierOfPermissions(current),
        permissions: current,
        tiers: permissions.tierList(),
      },
    });
  }

  // 协议 v2 的 body 由守卫解好后放在 req.body；明文老会话的 body 还挂在流上，现读。
  const body = req.body && typeof req.body === 'object' ? req.body : ((await readJsonBody(req, 16 * 1024)) || {});
  const tier = body.tier;
  if (!permissions.isKnownTier(tier)) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '权限档位只能是 readonly / approve / full' } });
  }

  const requested = permissions.permissionsForTier(tier);
  // 只许收窄：requested 必须是 current 的子集。多出任何一个位就是提权，直接拒。
  const isSubset = requested.every((perm) => current.includes(perm));
  if (!isSubset) {
    return sendJson(res, 403, {
      ok: false,
      error: { code: 'permission-escalation-denied', message: '手机只能降档，提档请到电脑的插件面板操作', current, requested },
    });
  }

  try {
    store.setDevicePermissions(instanceId, record.deviceId, requested);
  } catch (error) {
    return sendJson(res, 500, { ok: false, error: { code: 'internal', message: String(error && error.message ? error.message : error) } });
  }
  return sendJson(res, 200, { ok: true, data: { tier, permissions: requested } });
}

module.exports = { handleDevicePermissions, presentedCredential, currentPermissions };
