'use strict';
// 2026-12-08：快照捷径不再接受无状态 HMAC 令牌，凭据必须在设备库里查得到。

/**
 * 读取隔离（镜像快照直回）这层的鉴权。
 *
 * `snapshotRead` 命中本地快照时直接回 JSON，**绕开了主进程的守卫**：实例号印在配对二维码上，
 * 知道它就能不带凭据读到会话 / 工作区列表。所以回快照前必须自己按主进程守卫的口径验凭据。
 *
 * 口径（与 `lib/mobile/auth.js`、`lib/relay/lan-proxy.js` 的 `authOutcome` 一致，顺序是唯一
 * 要紧的东西）：三处凭据取非空候选，有一枚是本机记录就以它为准（吊销 / 过期立即判否），一枚
 * 都查不到就不放行、回源给主进程回 401 `credential-unknown`，不回退旧的无状态 HMAC token。
 * 不复用 `authOutcome`：它每次要读 relay 状态文件拿实例号，而这是高频读快路径。
 */
function snapshotAuthorized(headers, deps = {}) {
  const { lookup } = deps;
  const candidates = credentialCandidates(headers);
  if (!candidates.length) return false;

  const now = Date.now();
  for (const presented of candidates) {
    const known = typeof lookup === 'function' ? lookup(presented) : null;
    if (!known) continue;
    if (known.revokedAt) return false;
    if (known.expiresAt && known.expiresAt <= now) return false;
    return true;
  }

  // 本机不认识这些凭据：不放行，回源由主进程回 401。
  return false;
}

/** 按大小写不敏感取一个头部的值；数组取第一个，非字符串或空值返回空串。 */
function headerValue(headers, target) {
  if (!headers || typeof headers !== 'object') return '';
  const lower = target.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== lower) continue;
    const raw = headers[key];
    const value = Array.isArray(raw) ? raw[0] : raw;
    return typeof value === 'string' ? value.trim() : '';
  }
  return '';
}

/** 三条出示凭据的通道：独立凭据头 → Bearer → dsh_lan cookie。去重后返回非空候选。 */
function credentialCandidates(headers) {
  const out = [];
  const seen = new Set();
  const push = (value) => {
    if (typeof value !== 'string') return;
    const token = value.trim();
    if (!token || seen.has(token)) return;
    seen.add(token);
    out.push(token);
  };

  push(headerValue(headers, 'x-dsh-device-credential'));
  const bearer = /^Bearer\s+([^\s]+)$/i.exec(headerValue(headers, 'authorization'));
  if (bearer) push(bearer[1]);
  const cookie = /(?:^|;\s*)dsh_lan=([^;]+)/.exec(headerValue(headers, 'cookie'));
  if (cookie) push(cookie[1]);
  return out;
}

/**
 * 与 `snapshotAuthorized` 同口径，但把**命中的那条记录**一并取出来。
 *
 * 只为判一件事：这枚凭据是不是按协议 v2 配的。绑了 `deviceKey` 的凭据，其高频读被中转删掉
 * `x-dsh-proto` 头就会被当成老客户端，而快照捷径**不封信封**——列表 / 工作区会明文经中转
 * 出去，主进程的 `e2ee-required` 守不到捷径。调用方拿到 `deviceKey` 就回源驳回。
 * 本机没有记录的（旧无状态令牌 / 中转签发）不是 v2 绑定，返回 null，不触发降级拦截。
 */
function snapshotAuthRecord(headers, deps = {}) {
  const { lookup } = deps;
  const candidates = credentialCandidates(headers);
  if (!candidates.length) return null;
  const now = Date.now();
  for (const presented of candidates) {
    const known = typeof lookup === 'function' ? lookup(presented) : null;
    if (!known) continue;
    if (known.revokedAt) return null;
    if (known.expiresAt && known.expiresAt <= now) return null;
    return known;
  }
  return null;
}

module.exports = { snapshotAuthorized, snapshotAuthRecord, credentialCandidates };
