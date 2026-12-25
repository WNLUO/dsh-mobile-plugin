// 2026-12-25：公网体检区分「超时 / 传输层异常（null，没法判断）」与「明确非健康响应（false）」，
// 不再让隧道占满时的 6 秒超时累计成 public-dead 把正在上传的客户端停掉。
// 本次改动：补公网入口真探（打 /api/mobile/v1/health），客户端说 connected 不算通，打回来才算。
// 从本机 ZeroNews 客户端读取「已建好的隧道公网地址」，给面板的「一键填入直连地址」用。
'use strict';

/**
 * ZeroNews 是账号制内网穿透：隧道由用户自己在它的控制台/客户端建好，插件不碰账号、不建隧道、
 * 不占它「一个免费账号一条隧道」的限额。这里只做一件只读的事——问本机那个已经跑着的
 * ZeroNews 客户端「你现在有哪些可用的 HTTPS 隧道」，把公网地址交给面板填进「直连地址」栏。
 *
 * 为什么走宿主而不是面板直接 fetch：ZeroNews 本地 API 监听 127.0.0.1:37271，面板在浏览器里
 * 跨域读它会被 CORS 挡下（实测无 Access-Control-Allow-* 头）；宿主是本机 node 进程，读本地
 * 回环地址没有跨域问题，而且这条路径本身是 localOnly 控制面，只有本机面板能调。
 *
 * 只认 HTTPS、只认 active 的 endpoint：TCP 隧道是「主机:端口」不是 http(s) 地址，填进直连栏
 * 会被当成域名解析而失败；非 active 的（建到一半 / 已断开）填进去是个当下就拨不通的地址。
 * 一条都没有就返回空清单，面板据此说「本机没有可用的 ZeroNews 隧道」。
 */

/** ZeroNews 客户端本地 API 默认监听地址与端点路径。 */
const DEFAULT_BASE = 'http://127.0.0.1:37271';
const ENDPOINTS_PATH = '/api/v1/endpoints';
/** 本地回环读取也要设超时：客户端没起 / 端口被别的程序占住时不能让面板一直转。 */
const DEFAULT_TIMEOUT_MS = 3000;
/** 公网入口真探：和「直连地址回环体检」认同一份响应，health 的 ok/service 都对上才算通。 */
const PUBLIC_HEALTH_PATH = '/api/mobile/v1/health';
const PUBLIC_HEALTH_TIMEOUT_MS = 6000;

/**
 * 一条地址长得像不像能填进「直连地址」的 https URL。
 * 复用Config 那侧的口径：只认 http(s)、必须能解析出主机。这里更严一点只收 https——
 * ZeroNews 对外就是 https 域名，明文 http 的隧道没有意义，也不该被一键填进去。
 */
function httpsUrlOf(value) {
  if (typeof value !== 'string') return '';
  const url = value.trim().replace(/\/+$/, '');
  if (!/^https:\/\/[^\s/]+/i.test(url)) return '';
  try {
    if (!new URL(url).hostname) return '';
  } catch {
    return '';
  }
  return url;
}

function legacyShapeError() {
  return new Error('本机 ZeroNews 客户端输出的是老格式，请升级客户端到支持新版 endpoints 响应的版本');
}

/**
 * 从 ZeroNews 本地 API 的新版响应 `{ code:200, data:{ items:[...] } }` 里挑 HTTPS 公网地址。
 * 域名只认 `domain`。需求变为不接外部组件老形状：裸数组 / `endpoints` 别名 / `public_url`
 * 别名一律拒绝，报「升级客户端」，不再替老工具归一。
 */
function extractEndpoints(payload) {
  const obj = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  const data = obj.data;
  if (obj.code !== 200 || !data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.items)) throw legacyShapeError();
  const out = [];
  const seen = new Set();
  for (const item of data.items) {
    if (!item || typeof item !== 'object') continue;
    const status = String(item.status || '').toLowerCase();
    if (status && status !== 'active') continue;
    const type = String(item.type || '').toUpperCase();
    if (type && type !== 'HTTPS') continue;
    if (typeof item.domain !== 'string' || !item.domain) throw legacyShapeError();
    const url = httpsUrlOf(`https://${item.domain}`);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push(url);
  }
  return out;
}

/**
 * 读本机 ZeroNews 的可用隧道地址。
 *
 * @param {object} [options]
 * @param {string} [options.base] 本地 API 根地址（测试可注入）。
 * @param {(url: string, init: object) => Promise<any>} [options.fetchImpl] fetch 注入（测试用）。
 * @param {number} [options.timeoutMs] 读取超时。
 * @returns {Promise<{ ok: boolean, urls: string[], error: string, available: boolean }>}
 *   available=false 表示本机 API 连不上（客户端没装 / 没起）；连得上但没有可用隧道时
 *   ok=true、urls 为空。两种情况面板给不同提示。
 */
async function readZeroNewsEndpoints(options = {}) {
  const base = String(options.base || DEFAULT_BASE).replace(/\/+$/, '');
  const url = `${base}${ENDPOINTS_PATH}`;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const doFetch = typeof options.fetchImpl === 'function'
    ? options.fetchImpl
    : (typeof globalThis.fetch === 'function' ? globalThis.fetch : null);
  if (!doFetch) {
    return { ok: false, urls: [], available: false, error: '当前环境没有可用的 fetch' };
  }
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const response = await doFetch(url, {
      headers: { accept: 'application/json' },
      ...(controller ? { signal: controller.signal } : {}),
    });
    if (!response || response.ok !== true) {
      const status = response && response.status ? ` HTTP ${response.status}` : '';
      return { ok: false, urls: [], available: false, error: `本机 ZeroNews 客户端没有回应${status}` };
    }
    const payload = await response.json();
    // code 是 ZeroNews 的业务码：非 200 一律当读失败，别把错误体当隧道清单。
    if (payload && typeof payload === 'object' && 'code' in payload && payload.code !== 200) {
      return { ok: false, urls: [], available: true, error: 'ZeroNews 客户端返回了错误' };
    }
    // 只认官方新版响应；老形状直接报「升级客户端」，不替老工具归一。
    let urls;
    try {
      urls = extractEndpoints(payload);
    } catch (error) {
      return { ok: false, urls: [], available: true, error: error && error.message ? error.message : 'ZeroNews 客户端输出老格式，请升级' };
    }
    return { ok: true, urls, available: true, error: '' };
  } catch (error) {
    if (controller && controller.signal.aborted) {
      return { ok: false, urls: [], available: false, error: '读取本机 ZeroNews 超时，请确认客户端正在运行' };
    }
    const raw = error && error.message ? error.message : String(error);
    return { ok: false, urls: [], available: false, error: `连不上本机 ZeroNews 客户端：${raw}` };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 真去拨一次这条线路的公网入口，问它自己的 `/api/mobile/v1/health`。
 *
 * ZeroNews 客户端报 connected 只说明它和云端会话在，公网域名完全可能已经不指向本机
 * （控制台删了隧道 / 域名被回收 / 边上 404）。只有打回来的是本插件的 health 才算通。
 * 返回三态：true 通、false 明确打不通、null 没法判断（地址不认识 / 环境没有 fetch）。
 */
async function probePublicHealth(url, options = {}) {
  const base = httpsUrlOf(url);
  if (!base) return null;
  const doFetch = typeof options.fetchImpl === 'function'
    ? options.fetchImpl
    : (typeof globalThis.fetch === 'function' ? globalThis.fetch : null);
  if (!doFetch) return null;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : PUBLIC_HEALTH_TIMEOUT_MS;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    let response;
    try {
      response = await doFetch(`${base}${PUBLIC_HEALTH_PATH}`, {
        headers: { accept: 'application/json' },
        ...(controller ? { signal: controller.signal } : {}),
      });
    } catch {
      // 超时 / 传输层异常（隧道被占满、连接被拒、断网）只说明这一拍没拿到回包，没法判断线路死活。
      return null;
    }
    if (!response) return null;
    if (response.ok !== true) return false;
    let payload;
    try {
      payload = await response.json();
    } catch (error) {
      // 读响应体时被超时 abort 仍是「没法判断」；其余是回包不是 health JSON，明确判不通。
      if ((controller && controller.signal.aborted)
        || (error && (error.name === 'AbortError' || error.name === 'TimeoutError'))) return null;
      return false;
    }
    return Boolean(payload && typeof payload === 'object'
      && payload.ok === true && payload.service === 'dsh-mobile-plugin');
  } finally {
    if (timer) clearTimeout(timer);
  }
}

module.exports = {
  DEFAULT_BASE,
  ENDPOINTS_PATH,
  PUBLIC_HEALTH_PATH,
  httpsUrlOf,
  extractEndpoints,
  readZeroNewsEndpoints,
  probePublicHealth,
};
