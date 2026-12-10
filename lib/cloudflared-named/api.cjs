// Cloudflare 命名隧道的 REST 客户端：只打固定子路径、token 只在内存、错误按 code 分类。
// 两种凭证模式共用这一层：模式 A（隧道 token）不需要 API，只有模式 B（API Token）建隧道/写 DNS 才走这里。
'use strict';

const CF_API = 'https://api.cloudflare.com/client/v4';
const API_TIMEOUT_MS = 20_000;

/** 带 code 的错误，面板按 code 多语言化（见 React/src/lib/api.ts 的 ERROR_CODES）。 */
function cfError(code, message, extra) {
  const err = new Error(message);
  err.code = code;
  if (extra && typeof extra.status === 'number') err.status = extra.status;
  return err;
}

/**
 * 打一次 Cloudflare REST。
 *
 * 只接固定子路径（以 `/` 开头，拼在 `/client/v4` 后），不接完整 URL / 任意 host —— 凭证只发给
 * Cloudflare 官方域名，不被面板/配置里的任意地址带跑。token 只在参数里传、绝不落盘、不进日志。
 * 非 2xx 按契约抛带 code 的错误；2xx 但 `success:false` 同样抛，带 CF 自己的错误码。
 */
async function cfRequest(token, subPath, options = {}) {
  if (typeof token !== 'string' || !token.trim()) throw cfError('CF_TOKEN_MISSING', '还没填 Cloudflare API Token');
  if (typeof subPath !== 'string' || !subPath.startsWith('/')) throw cfError('BAD_REQUEST', 'Cloudflare 路径必须是以 / 开头的固定子路径');
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw cfError('CF_UNAVAILABLE', '这个运行时没有 fetch，没法调用 Cloudflare API');
  const method = ['GET', 'POST', 'PUT', 'DELETE'].includes(options.method) ? options.method : 'GET';
  const headers = {
    accept: 'application/json',
    'user-agent': 'dsh-mobile-plugin',
    authorization: `Bearer ${token.trim()}`,
    ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);
  let response;
  try {
    response = await fetchImpl(`${CF_API}${subPath}`, {
      method,
      headers,
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      signal: controller.signal,
    });
  } catch (err) {
    if (err && err.name === 'AbortError') throw cfError('CF_TIMEOUT', '连 Cloudflare API 超时，检查网络或代理');
    throw cfError('CF_UNREACHABLE', '连不上 Cloudflare API，检查网络或代理');
  } finally {
    clearTimeout(timer);
  }

  let json = null;
  try { json = await response.json(); } catch { /* 下面按非 JSON 处理 */ }
  if (!response.ok) {
    const first = json && Array.isArray(json.errors) && json.errors[0];
    const detail = first ? (first.message || first.code || '') : '';
    if (response.status === 401 || response.status === 403) {
      throw cfError('CF_AUTH_FAILED', 'Cloudflare API Token 无效或权限不够（要 Tunnel:Edit 与 DNS:Edit）', { status: response.status });
    }
    if (response.status === 429) throw cfError('CF_RATE_LIMIT', 'Cloudflare API 调用太频繁，稍后再试', { status: response.status });
    throw cfError('CF_API_ERROR', detail || `Cloudflare API 返回 ${response.status}`, { status: response.status });
  }
  if (json && json.success === false) {
    const first = Array.isArray(json.errors) && json.errors[0];
    throw cfError('CF_API_ERROR', first ? (first.message || first.code || 'Cloudflare 请求失败') : 'Cloudflare 请求失败');
  }
  return json && json.result;
}

/** 建一条远程管理的命名隧道，返回 { id, token }。token 只回给调用方，不落盘。 */
async function createTunnel(token, accountId, name, options = {}) {
  if (!accountId || !accountId.trim()) throw cfError('CF_ACCOUNT_MISSING', '还没填 Cloudflare Account ID');
  const result = await cfRequest(token, `/accounts/${encodeURIComponent(accountId.trim())}/cfd_tunnel`, {
    method: 'POST',
    body: { name: String(name || 'dsh-mobile').slice(0, 80), config_src: 'cloudflare' },
    fetchImpl: options.fetchImpl,
  });
  if (!result || !result.id || !result.token) throw cfError('CF_TUNNEL_CREATE_FAILED', 'Cloudflare 没返回隧道 ID 或 token');
  return { id: result.id, token: result.token };
}

/**
 * 写隧道的 ingress 配置：hostname → 本机端口，末尾必须有 catch-all 404 规则。
 *
 * 回源地址用 `localhost` 而不是 `127.0.0.1`：`lanEnabled=false` 时局域网口只绑
 * `[::]`（`server.listen({ port, host: '::', ipv6Only: true })`，见 `lib/relay/lan-proxy.js`），
 * 字面量 `127.0.0.1` 在那个监听上连不进去，cloudflared 回源必 502。
 * `localhost` 同时给出 `::1` 与 `127.0.0.1`，两种监听形态都能拨通；监听双栈时行为不变。
 */
async function putIngress(token, accountId, tunnelId, hostname, localPort, options = {}) {
  const config = {
    config: {
      ingress: [
        { hostname: hostname.trim(), service: `http://localhost:${localPort}`, originRequest: {} },
        { service: 'http_status:404' },
      ],
    },
  };
  return cfRequest(token, `/accounts/${encodeURIComponent(accountId.trim())}/cfd_tunnel/${encodeURIComponent(tunnelId)}/configurations`, {
    method: 'PUT', body: config, fetchImpl: options.fetchImpl,
  });
}

/** 在 zone 里建一条 CNAME 指向 <tunnel-id>.cfargotunnel.com。建之前调用方应检查同名记录是否已存在。 */
async function createDnsRecord(token, zoneId, hostname, tunnelId, options = {}) {
  if (!zoneId || !zoneId.trim()) throw cfError('CF_ZONE_MISSING', '还没填 Cloudflare Zone ID');
  return cfRequest(token, `/zones/${encodeURIComponent(zoneId.trim())}/dns_records`, {
    method: 'POST',
    body: { type: 'CNAME', proxied: true, name: hostname.trim(), content: `${tunnelId}.cfargotunnel.com` },
    fetchImpl: options.fetchImpl,
  });
}

/** 列出 zone 里的 DNS 记录（查同名冲突用）。只取需要的字段，不回显任何凭证。 */
async function listDnsRecords(token, zoneId, hostname, options = {}) {
  if (!zoneId || !zoneId.trim()) throw cfError('CF_ZONE_MISSING', '还没填 Cloudflare Zone ID');
  const qp = new URLSearchParams({ name: hostname.trim(), type: 'CNAME' });
  return cfRequest(token, `/zones/${encodeURIComponent(zoneId.trim())}/dns_records?${qp.toString()}`, {
    method: 'GET', fetchImpl: options.fetchImpl,
  });
}

/** 删一条隧道（断开时可显式调用；删除不可逆，调用方必须二次确认）。 */
async function deleteTunnel(token, accountId, tunnelId, options = {}) {
  return cfRequest(token, `/accounts/${encodeURIComponent(accountId.trim())}/cfd_tunnel/${encodeURIComponent(tunnelId)}`, {
    method: 'DELETE', fetchImpl: options.fetchImpl,
  });
}

module.exports = {
  CF_API,
  cfError,
  cfRequest,
  createTunnel,
  putIngress,
  createDnsRecord,
  listDnsRecords,
  deleteTunnel,
};
