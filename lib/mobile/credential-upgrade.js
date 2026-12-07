'use strict';
// 2026-12-08：凭据升级的设备号只认出示凭据那条记录，无记录的老凭据才取请求体。
// 2026-12-08：旧协议（无 deviceKey）记录不再按明文继续服务，改为 credential-unknown 请重新配对。

/**
 * 旧凭据原地升级：把协议 v1 的会话（HMAC 令牌 / 只带配对码的 `dshc_`）换成带设备主密钥的
 * T1，早配好的手机不用重新扫码就能开始加密。
 *
 * 主密钥以手机为准：手机在本地生成 `deviceKey` 与 `keyId`，升级请求里明文带上，宿主原样存
 * 库并把同一个 keyId 回给手机。宿主自己生成一把再回标识会让两端各拿一把钥匙，升级完每条
 * 请求都是 `e2ee-bad-signature`。明文上行是一次性取舍——老会话没有别的保密通道，不这么做
 * 只能重新扫码；升级后所有流量仍由这把钥匙端到端加密。
 *
 * 请求体必须现读：这条路服务的恰好是发明文的老会话，守卫只替带信封的请求解好 `req.body`，
 * 直接取只会永远拿到空对象。拿到完整一套（凭据 + 密钥 + 标识）才算升级。
 */

const crypto = require('node:crypto');
const { sendJson, readJsonBody } = require('../shared/http-util.js');
const { DEVICE_KEY_RE, KEY_ID_RE } = require('../shared/e2ee-pair.js');
const permissions = require('./permissions.js');

/** 一条记录的有效权限位：设过就照抄，没设过（老会话/老记录）按全权回，App 据此显示当前档。 */
function effectivePermissions(record) {
  return Array.isArray(record && record.permissions) ? record.permissions.slice() : permissions.permissionsForTier('full');
}

/** 请求出示的设备凭据：独立头优先，`Authorization` 只用于兼容早期客户端。 */
function presentedCredential(req) {
  const header = req.headers && req.headers['x-dsh-device-credential'];
  if (typeof header === 'string' && header) return header;
  const match = /^Bearer\s+([^\s]+)$/.exec(String((req.headers && req.headers.authorization) || ''));
  return match ? match[1] : null;
}

/** 手机这次带上来的密钥材料；没带或形状不对都返回 null。 */
function deviceSecretOf(body) {
  if (!body || typeof body !== 'object') return null;
  const device = body.device && typeof body.device === 'object' ? body.device : {};
  const pick = (key) => {
    const top = body[key];
    if (typeof top === 'string' && top) return top;
    const inner = device[key];
    return typeof inner === 'string' && inner ? inner : '';
  };
  const deviceKey = pick('deviceKey');
  const keyId = pick('keyId');
  if (!deviceKey && !keyId) return null;
  return { deviceKey, keyId };
}

/**
 * 处理 `POST /api/mobile/v1/device-credential/upgrade`。
 *
 * @param {object} req
 * @param {object} res
 * @param {{ instanceId: string, store: object, log?: Function }} deps
 */
async function handleCredentialUpgrade(req, res, deps) {
  const instanceId = String((deps && deps.instanceId) || '');
  const store = deps && deps.store;
  if (!store) return sendJson(res, 503, { ok: false, error: { code: 'unavailable', message: '凭据库不可用' } });

  const presented = presentedCredential(req);
  const record = presented ? store.lookup(presented, instanceId) : null;
  // 见文件头：明文请求的体没人读过，必须在这里现读（读法与其它移动端路由一致）。
  const parsed = await readJsonBody(req, 64 * 1024);
  const body = parsed && typeof parsed === 'object' ? parsed : {};
  const meta = body.device && typeof body.device === 'object' ? body.device : body;
  // 有记录就只认记录上的设备号：请求体那格是手机自报的，拿它签发等于让任何已配对设备
  // 冒用别人的 deviceId，再借自助解绑把对方整台吊销。只有升级前没有记录的老凭据才取请求体。
  const deviceId = String(record ? (record.deviceId || '') : (meta.deviceId || meta.id || ''));

  const secret = deviceSecretOf(body);

  // 没带密钥材料：只可能是旧客户端或它没准备好。已经在 T1 上的顺手续期并如实回一句
  // 「没换东西」；还在 v1 上的什么都不动 —— 宿主不代生成密钥（见文件头）。
  if (!secret) {
    if (record && record.deviceKey && record.keyId) {
      store.renew(record);
      return sendJson(res, 200, {
        ok: true,
        upgraded: false,
        proto: 2,
        instanceId,
        token: presented,
        cookie: `dsh_lan=${presented}`,
        deviceCredential: presented,
        permissions: effectivePermissions(record),
        keyId: record.keyId,
        deviceId: record.deviceId,
        credentialExpiresAt: record.expiresAt || null,
        serverTime: Date.now(),
      });
    }
    // 旧协议（没有 deviceKey）的记录不再按明文继续服务：现网已没有这种凭据，遇到就是
    // 该重新配对，不能让它绕过逐请求加密。
    return sendJson(res, 401, {
      ok: false,
      error: { code: 'credential-unknown', message: '这台设备的凭据是旧版本留下的，请重新扫码配对' },
    });
  }

  // 带了却不合形状：这是实现错了，不是「还没准备好」。写进凭据库会变成一台永远验不过的
  // 设备，所以当场拒掉。
  if (!DEVICE_KEY_RE.test(secret.deviceKey) || !KEY_ID_RE.test(secret.keyId)) {
    return sendJson(res, 400, {
      ok: false,
      error: { code: 'bad-device-secret', message: 'deviceKey / keyId 形状不对' },
    });
  }

  // 同一个 keyId 已经登记过一枚（上一次的响应可能在路上丢了，手机又发了一遍）：
  // **不再签发第二条** —— 手机留着手上这枚凭据、按 v2 签名，宿主按 keyId 验签，链路照样通。
  // 没有这一条时每次重试都往库里堆一条记录（实测同一台设备 54 分钟里堆了 39 条，
  // 面板上于是出现一堆同名的行）。
  const known = presented && typeof store.findByKeyId === 'function'
    ? store.findByKeyId(instanceId, secret.keyId)
    : null;
  if (known) {
    store.touch(known, { channel: 'upgrade', meta: { ...meta, deviceId: known.deviceId } });
    return sendJson(res, 200, {
      ok: true,
      upgraded: true,
      proto: 2,
      instanceId,
      token: presented,
      cookie: `dsh_lan=${presented}`,
      deviceCredential: presented,
      permissions: effectivePermissions(known),
      keyId: known.keyId,
      deviceId: known.deviceId,
      credentialExpiresAt: known.expiresAt || null,
      serverTime: Date.now(),
    });
  }

  // 新签的这条必须继承出示凭据那一刻的权限：不传就等于签发一枚全权凭据（`issue` 只在收到
  // 数组时才写这一格），只读档设备换一把 deviceKey 就能拿回全权，收窄等于白收。
  // 出示的记录本来就没有这一格（老记录 / 从没设过）时不传，保持缺省=全权那条既有口径。
  const issued = store.issue(instanceId, { ...meta, deviceId }, '', undefined, {
    deviceKey: secret.deviceKey,
    keyId: secret.keyId,
    ...(record && Array.isArray(record.permissions) ? { permissions: record.permissions.slice() } : {}),
  });
  // 旧记录**不立刻吊销**：无法确认手机真的把新的存下来了，立刻吊销会把一台正常设备锁在
  // 门外。让它自然过期，期间它仍走旧 HMAC 兜底那条路。
  return sendJson(res, 200, {
    ok: true,
    upgraded: true,
    proto: 2,
    instanceId,
    token: issued.credential,
    cookie: `dsh_lan=${issued.credential}`,
    deviceCredential: issued.credential,
    permissions: Array.isArray(issued.permissions) ? issued.permissions : permissions.permissionsForTier('full'),
    keyId: secret.keyId,
    deviceId: issued.deviceId,
    credentialExpiresAt: issued.expiresAt,
    serverTime: Date.now(),
  });
}

module.exports = { handleCredentialUpgrade, presentedCredential, deviceSecretOf };
