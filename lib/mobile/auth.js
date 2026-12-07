// 2026-12-08：凭据只认设备库记录，查不到一律 401 credential-unknown；删掉无状态 HMAC 兜底。
'use strict';

/**
 * dsh-mobile 鉴权：每设备凭据（T1）查库。
 *
 * 新配对只发一枚 `<instanceId>.<exp>.<random>`，它同时是 Bearer、
 * `dsh_lan` cookie 与 `X-Dsh-Device-Credential`。服务端按整串的 sha256 查凭据库，
 * **查到就以记录为准**（吊销 / 过期立即拒绝）；查不到就是「本机没签发过它」，
 * 一律回 `credential-unknown`，由客户端提示重新配对。
 *
 * 不再回退 `<instanceId>.<exp>.<hmac(lanSecret)>` 那种无状态令牌：它一年有效、不带设备
 * 身份，既吊销不掉，也能被中转代签成一张全权通行证。`lan-proxy.js` 里那条局域网 cookie
 * 的 HMAC 验签是另一道门（只服务老 App 的局域网直连），不在这里复用。
 */

const fs = require('node:fs');

const credentials = require('../shared/credentials-entry.js').credentialsEntry();

// Resolved lazily: freezing the path at module load ignored a later DSH_HOME
// change and made the lookup order-dependent on import timing.
function relayStatePath() {
  return require('../shared/paths').relayStateFile();
}

function loadRelayState() {
  try {
    return JSON.parse(fs.readFileSync(relayStatePath(), 'utf8'));
  } catch {
    return null;
  }
}

/** 本机此刻认的实例号：换身份的过渡期里新号 + 旧号都在（见 core.rotateIdentity）。 */
function instanceIdsOf(state) {
  const ids = [];
  const cur = state && typeof state.instanceId === 'string' ? state.instanceId.trim() : '';
  const prev = state && typeof state.previousInstanceId === 'string' ? state.previousInstanceId.trim() : '';
  if (cur) ids.push(cur);
  if (prev && prev !== cur) ids.push(prev);
  return ids;
}

/**
 * 请求出示的凭据原文，取不到返回 null。
 *
 * 接受**任意非空串**，不再只认 `dshc_` 前缀：协议 v2 的 T1 是 `<实例号>.<exp>.<随机>`，
 * 旧版是 `dshc_…`。App 把设备凭据放在独立的 `X-Dsh-Device-Credential` 头里、`Authorization`
 * 留给宿主 token；`Authorization` 分支是给「只有一枚 Bearer 的旧客户端」的兜底。
 */
function presentedCredential(req) {
  const raw = req.headers['x-dsh-device-credential'];
  const header = Array.isArray(raw) ? raw[0] : raw;
  if (typeof header === 'string' && header.trim()) return header.trim();
  const m = /^Bearer\s+([^\s]+)$/.exec(req.headers.authorization || '');
  return m ? m[1] : null;
}

/** 请求是否持有有效凭据。 */
function authorized(req) {
  return authOutcome(req).ok;
}

/**
 * 鉴权结果，**带上「为什么被拒」**（§3.8）。
 *
 * 只回 `true/false` 的话，被吊销的手机看到的永远是「请求失败（HTTP 401）」——用户既不知道
 * 自己是被踢了，也不知道该重新扫码。所以判定分四种：通过、被吊销、已过期、凭据未知。
 *
 * 通过时顺手 `renew`（§3.9 的滑动续期）并交出记录：装配层的 `onAuthorized` 拿它记
 * 「最近连接」，两件事都只在鉴权通过后才有意义。
 *
 * @returns {{ ok: true, record?: object }
 *          | { ok: false, reason: 'revoked' | 'expired' | 'credential-unknown' | 'unauthorized' }}
 */
function authOutcome(req) {
  const presented = presentedCredential(req);
  if (!presented) return { ok: false, reason: 'unauthorized' };

  const state = loadRelayState();
  if (state && state.instanceId) {
    // 过渡期里同一台手机的凭据可能还挂在旧号下（换身份尚未完成），新旧号都查一遍。
    let known = null;
    for (const id of instanceIdsOf(state)) {
      known = credentials.lookup(presented, id);
      if (known) break;
    }
    if (known) {
      if (known.revokedAt) return { ok: false, reason: 'revoked' };
      if (known.expiresAt && known.expiresAt <= Date.now()) return { ok: false, reason: 'expired' };
      // 还剩不到一半就顺手续期：所有设备会在同一天集体掉线，而这件事完全可以用一次
      // 现成的调用避免 —— 用户不需要为此做任何事。
      try { credentials.renew(known); } catch { /* 续期失败不影响这一次请求 */ }
      return { ok: true, record: known };
    }
  }
  // 查得到记录才认；查不到就是本机没签发过它（中转代签的旧令牌、已作废的凭据都在此列）。
  return { ok: false, reason: 'credential-unknown' };
}

module.exports = { loadRelayState, presentedCredential, authorized, authOutcome, instanceIdsOf };
