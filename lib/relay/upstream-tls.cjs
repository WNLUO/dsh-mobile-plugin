// 可选 HTTPS 上游：只为本机插件到 DSH Web 的那一跳建 TLS，默认明文行为不变。
'use strict';

/**
 * 上游 HTTPS 的 opt-in 解析。
 *
 * 两个环境变量，缺省等于今天的行为：
 * - `DSH_WEB_UPSTREAM_SCHEME=https`：只有精确等于 `https`（忽略大小写和首尾空白）才切 TLS；
 * - `DSH_WEB_UPSTREAM_CA_FILE=/路径/ca.pem`：指定信任的自签 CA / 自签证书（PEM，可多张拼在一起）。
 *
 * 安全口径：不设置 `NODE_TLS_REJECT_UNAUTHORIZED=0`，不改全局 Agent；Certificate 的域名校验
 * 照旧。自签证书要能被信任，就由使用者把它的 CA 放进文件里 —— 证书怎么来、怎么续期是使用者
 * 的事，插件只负责「用这份 CA 去校验」，不替他关掉校验。
 */

const fs = require('node:fs');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ enabled: boolean, ca: string|undefined, caFile: string, serverName?: string }}
 */
function webUpstreamOf(env = process.env) {
  const scheme = String(env.DSH_WEB_UPSTREAM_SCHEME || '').trim().toLowerCase();
  if (scheme !== 'https') return { enabled: false, ca: undefined, caFile: '' };
  const raw = String(env.DSH_WEB_UPSTREAM_CA_FILE || '').trim();
  if (!raw) return { enabled: true, ca: undefined, caFile: '' };
  const caFile = path.resolve(raw);
  // 读不到/读坏了就明确报错：静默退回系统根证书只会把「自签不被信任」伪装成神秘 502。
  let ca;
  try {
    ca = fs.readFileSync(caFile, 'utf8');
  } catch (error) {
    throw new Error(`HTTPS 上游 CA 文件读不到：${caFile}（${(error && error.message) || error}）`);
  }
  if (!ca.trim()) throw new Error(`HTTPS 上游 CA 文件是空的：${caFile}`);
  const serverName = String(env.DSH_WEB_UPSTREAM_SERVERNAME || '').trim();
  return serverName ? { enabled: true, ca, caFile, serverName } : { enabled: true, ca, caFile };
}

/** `https.request` 的选项：仅注入 CA 与可选的 SNI 名，`rejectUnauthorized` 恒为真。 */
function requestOptions(upstream, host) {
  if (!upstream.enabled) return {};
  const options = { rejectUnauthorized: true };
  if (upstream.ca) options.ca = upstream.ca;
  const value = String(host || '');
  const serverName = upstream.serverName || (net.isIP(value) || value.includes(':') ? undefined : value);
  if (serverName) options.servername = serverName;
  return options;
}

/** WebSocket 的 agent：ws 认标准 `https.Agent`，自签 CA 经它进去，不碰全局校验。 */
function wsOptions(upstream, host) {
  if (!upstream.enabled) return {};
  const options = requestOptions(upstream, host);
  return { agent: new https.Agent(options) };
}

/** URL 协议：普通 HTTP 时不拼 https，保证默认字节不变。 */
function protocolOf(upstream) {
  return upstream.enabled ? 'https:' : 'http:';
}

/** WebSocket 协议：普通 HTTP 时不拼 wss。 */
function wsProtocolOf(upstream) {
  return upstream.enabled ? 'wss:' : 'ws:';
}

module.exports = { webUpstreamOf, requestOptions, wsOptions, protocolOf, wsProtocolOf };
