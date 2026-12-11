// 2026-12-12：网页版预览写的 via 也纳入通道白名单，避免 viaChannel 返回空串冲掉 mux/隧道的通道归属。
// 由可信转发入口覆盖来源标记，并统一解析设备通道归属。
// 本次改动：转发头统一覆盖 Host 为本机上游地址，手机原始局域网 Host 不能带给宿主。
'use strict';

/**
 * 代理转发时给上游请求打「谁转发的」标记。
 *
 * 中转与局域网代理都跑在宿主这台机器上，它们转给本地上游的请求，socket 对端是回环地址、
 * `host` 又是 `127.0.0.1:<上游端口>`，所以上游**任何**看来源地址或 Host 的判断都会把它们
 * 当成「本机 DSH 设置页」。控制面因此是敞开的：不带实例头、不带 cookie 的
 * `POST /api/relay/config` 经中转能改中转地址、改注册密钥、`revoke-all`。
 *
 * 判据只能落在「谁转发的」这个事实上，而这个头必须**由代理覆盖写入**：先删客户端自带的
 * 同名副本（大小写不敏感、数组形态也删干净），再写自己的值。只写不删等于让客户端自己声明
 * 「我是本机」。
 */

const VIA_HEADER = 'x-dsh-via';

/**
 * 隧道落点代理（`lib/relay/tunnel-forwarder.cjs`）写进来的值。
 *
 * 与 `relay` / `lan` 分开，是因为面板上的「最近一次走的是哪条路」只有那两格有对应文案：
 * 把隧道流量记成 `lan` 会让一台走隧道的手机在设备列表里显示成「局域网」——那是假话。
 * 而控制面只需要「有标记」这一个事实，值取哪个都一样，所以这里挑不冒充别人的那个。
 */
const VIA_TUNNEL = 'tunnel';

/** 返回转发入口已经覆盖的通道码；无标记时不猜测物理线路。 */
const VIA_CHANNELS = new Set(['relay', 'lan', 'tunnel', 'p2p', 'direct', 'ipv6', 'tcp', 'mux', 'preview-webapp']);
function viaChannel(req) {
  const headers = req?.headers;
  if (!headers || typeof headers !== 'object') return '';
  for (const [name, raw] of Object.entries(headers)) {
    if (name.toLowerCase() !== VIA_HEADER) continue;
    const value = Array.isArray(raw) ? raw[0] : raw;
    const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
    return VIA_CHANNELS.has(text) ? text : '';
  }
  return '';
}

/** 删掉任意大小写的同名头（Node 的 headers 可能是数组值）。 */
function stripHeader(headers, name) {
  const target = name.toLowerCase();
  let removed = false;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== target) continue;
    delete headers[key];
    removed = true;
  }
  return removed;
}

/**
 * 复制一份转发用头：原头不动，去掉客户端自带的来源标记，写入代理自己的值。
 *
 * @param {Record<string, unknown>} incoming 客户端原始请求头
 * @param {'relay'|'lan'|'tunnel'|'p2p'|'direct'|'ipv6'|'tcp'|'mux'|'preview-webapp'} via 转发方
 * @param {string} fallbackHost 转发给本机上游时写的 Host（宿主信任围栏只认本机地址）
 * @returns {Record<string, unknown>}
 */
function withViaHeader(incoming, via, fallbackHost) {
  const headers = { ...(incoming || {}) };
  stripHeader(headers, VIA_HEADER);
  // 一律写本机上游：手机原始 Host 是局域网地址，宿主 trustedHosts 默认只信回环与绑定地址，
  // 原样带过去必被 403（默认桌面端不带 --trusted-host，局域网直连全中）。
  stripHeader(headers, 'host');
  headers.host = fallbackHost;
  headers[VIA_HEADER] = via;
  return headers;
}

module.exports = { VIA_HEADER, VIA_TUNNEL, stripHeader, withViaHeader, viaChannel };
