// Cloudflare 命名隧道的 provision：两种凭证模式都复用现成的 cloudflared 二进制获取，
// 差别只在「隧道 id / token / hostname 从哪来」——模式 A 用户给，模式 B 我们调 API 建。
//
// 落盘分两份，都在用户自己电脑的 dshHome 下、0600：
//   tunnel.json  —— 对外只读标识（模式 / hostname / id / url），可被状态投影读取。
//   credentials.json —— 用户贴进来的 token（tunnel token 或 API Token），只给本进程起隧道 /
//                      改 ingress / 删隧道用。绝不进 relay.json、二维码、心跳、日志、诊断。
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { dshHome } = require('../shared/paths.js');
const quickProvision = require('../cloudflared/provision.cjs');
const api = require('./api.cjs');

function namedPaths(root) {
  const dir = root || path.join(dshHome(), 'cloudflare-named');
  return {
    dir,
    meta: path.join(dir, 'tunnel.json'),
    creds: path.join(dir, 'credentials.json'),
  };
}

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2), { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* Windows 上 chmod 无效，ACL 兜底 */ }
}

/** 对外只读的那份：绝不含任何 token。状态投影/诊断只准读这份。 */
function writeMeta(meta, root) {
  const paths = namedPaths(root);
  const safe = {
    mode: meta.mode === 'token' ? 'token' : 'api',
    hostname: typeof meta.hostname === 'string' ? meta.hostname.trim() : '',
    tunnelId: typeof meta.tunnelId === 'string' ? meta.tunnelId : '',
    url: typeof meta.url === 'string' ? meta.url : '',
    localPort: Number(meta.localPort) || 0,
    createdAt: typeof meta.createdAt === 'number' ? meta.createdAt : Date.now(),
  };
  writeJson(paths.meta, safe);
  return safe;
}

/** 本机凭据那份：只在需要起隧道/改配置/删隧道时读，绝不回显给面板以外的任何人。 */
function writeCredentials(creds, root) {
  const paths = namedPaths(root);
  const safe = {
    tunnelToken: typeof creds.tunnelToken === 'string' ? creds.tunnelToken : '',
    apiToken: typeof creds.apiToken === 'string' ? creds.apiToken : '',
    accountId: typeof creds.accountId === 'string' ? creds.accountId : '',
    zoneId: typeof creds.zoneId === 'string' ? creds.zoneId : '',
    tunnelId: typeof creds.tunnelId === 'string' ? creds.tunnelId : '',
  };
  writeJson(paths.creds, safe);
  return safe;
}

function readJson(file) {
  try {
    const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
    return obj && typeof obj === 'object' ? obj : null;
  } catch {
    return null;
  }
}
const readMeta = (root) => readJson(namedPaths(root).meta);
const readCredentials = (root) => readJson(namedPaths(root).creds);

function clearAll(root) {
  const paths = namedPaths(root);
  for (const file of [paths.meta, paths.creds]) {
    try { fs.unlinkSync(file); } catch { /* 没有就算清过了 */ }
  }
}

/** 确保 cloudflared 二进制可用：与快速隧道共用缓存，不重复下载。 */
async function ensureBinary(options = {}) {
  return quickProvision.ensureCloudflared(options);
}
function platformId() {
  return quickProvision.platformId();
}

function urlOf(hostname) {
  const host = typeof hostname === 'string'
    ? hostname.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\.$/, '').replace(/\/+$/, '')
    : '';
  return host ? `https://${host}` : '';
}

/** 校验 hostname 是合法 FQDN（末尾点容忍，禁止裸 IP / 路径 / scheme / 非 ASCII）。 */
function validateHostname(hostname) {
  const host = typeof hostname === 'string' ? hostname.trim().replace(/\.$/, '') : '';
  if (!host || host.length > 253) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return false;
  if (/[^\u0000-\u007f]/.test(host)) return false;
  return /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i.test(host);
}

function normalizeLocalPort(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw api.cfError('CF_PORT_INVALID', '本机端口要在 1024–65535 之间');
  }
  return port;
}

/**
 * 模式 B：用 API Token 建隧道 + 写 ingress + 写 DNS。
 * 返回 { id, token, hostname, url, localPort, credentials }。token 只在内存与 0600 凭据文件里。
 * 建之前查同名 CNAME：已有指向别处的记录直接拒绝，不静默覆盖用户 DNS。
 */
async function provisionWithApi(input, options = {}) {
  const token = (input.apiToken || '').trim();
  const accountId = (input.accountId || '').trim();
  const zoneId = (input.zoneId || '').trim();
  const hostname = (input.hostname || '').trim().toLowerCase().replace(/\.$/, '');
  const localPort = normalizeLocalPort(input.localPort);
  if (!token) throw api.cfError('CF_TOKEN_MISSING', '还没填 Cloudflare API Token');
  if (!accountId) throw api.cfError('CF_ACCOUNT_MISSING', '还没填 Cloudflare Account ID');
  if (!zoneId) throw api.cfError('CF_ZONE_MISSING', '还没填 Cloudflare Zone ID');
  if (!validateHostname(hostname)) throw api.cfError('CF_HOST_INVALID', '域名格式不对，请填完整域名（如 tunnel.example.com）');
  const opts = { fetchImpl: options.fetchImpl };

  let existing = [];
  try {
    const listed = await api.listDnsRecords(token, zoneId, hostname, opts);
    existing = Array.isArray(listed) ? listed : [];
  } catch (err) {
    throw err; // 查不到就不能盲目往下建，宁可停下
  }
  const conflict = existing.find(r => r && r.content && !String(r.content).replace(/\.$/, '').endsWith('.cfargotunnel.com'));
  if (conflict) throw api.cfError('CF_DNS_CONFLICT', `域名 ${hostname} 已有一条指向别处的记录，请先到 Cloudflare 后台处理，插件不会覆盖`);

  const created = await api.createTunnel(token, accountId, `dsh-${hostname.split('.')[0]}`, opts);
  try {
    await api.putIngress(token, accountId, created.id, hostname, localPort, opts);
    await api.createDnsRecord(token, zoneId, hostname, created.id, opts);
  } catch (err) {
    try { await api.deleteTunnel(token, accountId, created.id, opts); } catch { /* 清理失败不掩盖原始错误 */ }
    throw err;
  }
  return {
    mode: 'api',
    id: created.id,
    tunnelToken: created.token,
    hostname,
    url: urlOf(hostname),
    localPort,
    credentials: { apiToken: token, accountId, zoneId, tunnelId: created.id },
  };
}

/**
 * 模式 A：用户已在自己 CF 后台建好隧道、配好 DNS 和 ingress，只粘隧道 token。
 * 不做任何 API 调用；hostname 与本地端口都要用户填（token 里没有域名）。
 */
function provisionWithToken(input) {
  const tunnelToken = (input.tunnelToken || '').trim();
  const hostname = (input.hostname || '').trim().toLowerCase().replace(/\.$/, '');
  const localPort = normalizeLocalPort(input.localPort);
  if (!tunnelToken) throw api.cfError('CF_TUNNEL_TOKEN_MISSING', '还没填 Cloudflare 隧道 Token');
  if (!validateHostname(hostname)) throw api.cfError('CF_HOST_INVALID', '域名格式不对，请填完整域名（如 tunnel.example.com）');
  return {
    mode: 'token',
    hostname,
    url: urlOf(hostname),
    localPort,
    tunnelToken,
    credentials: { tunnelToken },
  };
}

/**
 * 本机端口变了以后，模式 B 需要把远端 ingress 的 service 同步到新端口（否则手机拨进来转到旧口）。
 * 模式 A 的 ingress 在用户自己后台，插件改不到，如实返回 false 让面板提示用户去后台改。
 */
async function updateLocalPort(meta, credentials, newPort, options = {}) {
  const port = normalizeLocalPort(newPort);
  if (meta.mode !== 'api') return false;
  if (!credentials || !credentials.apiToken || !credentials.accountId || !credentials.tunnelId || !meta.hostname) {
    throw api.cfError('CF_CREDS_MISSING', '本机缺少 Cloudflare 凭据，请重新连接一次');
  }
  await api.putIngress(credentials.apiToken, credentials.accountId, credentials.tunnelId, meta.hostname, port, { fetchImpl: options.fetchImpl });
  return true;
}

module.exports = {
  namedPaths,
  writeMeta,
  writeCredentials,
  readMeta,
  readCredentials,
  clearAll,
  ensureBinary,
  platformId,
  urlOf,
  validateHostname,
  normalizeLocalPort,
  provisionWithApi,
  provisionWithToken,
  updateLocalPort,
};
