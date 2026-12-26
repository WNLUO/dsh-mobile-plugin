// IPv6 候选按真实监听端口生成，独立于 IPv4 局域网候选开关。
// 2026-11-22：远程桌面候选也带上插件上报的第三方线路（含 ZeroNews），与手机共用同一批。
// 2026-11-29：补齐 Cloudflare / 节点小宝 / FRP —— 统一走 providerLinesOf，与手机同源不再分叉。
// 2026-12-18：中转只发宿主当前注册的那一条；公用中转只送文字，不进远程电脑候选。
'use strict';
// 电脑间已认证控制信令只提供隧道会合，目标固定为本机插件入口。
const { relayAddressesOf } = require('../relay/core.js');
const { advertisedCandidatesWithPublicFallback, phoneCandidates, ipv6Candidates, withManualIpv6Candidate, tcpDirectTarget } = require('../relay/lan-network.cjs');
const { providerLinesOf } = require('../relay/provider-lines.cjs');

function routesOf({ state, lanPortInUse, lanAvailable = () => state.lanEnabled, interfaces }) {
  const routes = [];
  const push = (url, channel) => {
    if (typeof url !== 'string' || !url || routes.some(row => row.url === url)) return;
    let parsed;
    try { parsed = new URL(url); } catch { return; } // 运行时写入的线路地址可能半截，别让整份候选崩掉
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) return;
    routes.push({ url: parsed.href.replace(/\/$/, ''), channel });
  };
  const port = Number(lanPortInUse());
  if (lanAvailable()) {
    for (const item of phoneCandidates(advertisedCandidatesWithPublicFallback(port, interfaces), { manual: state.manualLanUrl })) push(item.url, 'lan');
  }
  // lanPortInUse 为 0 表示没有监听，不能把配置端口或中转回环口发布成 v6 直连。
  if (Number.isInteger(port) && port > 0) {
    for (const item of withManualIpv6Candidate(ipv6Candidates(port, interfaces), state.manualIpv6Url)) push(item.url, 'ipv6');
  }
  // 中转只跟宿主**当前注册**的那一条：/status 与 connection-info 同一个口径（离线时连一条都不报）。
  // 配置里其余的容灾项由宿主按实测挑，未注册的那几台没有本机隧道，当候选去探必然红，
  // 还白占探测轮转格、写失败账。
  if (state.enabled === true) push(relayAddressesOf(state).relayUrl, 'relay');
  // 「TCP 直连」目标：公网可达、手机靠裸 TCP 拨的那条，电脑对电脑同样能走（明文 http 转发到本机入口）。
  // 它与直连地址一样只是「手机直连这台电脑」，不会让电脑注册到中转上，也不顶替中转，
  // 所以这里必须把它也当候选，否则远程电脑反而少一条可用的公网线路。
  const tcp = tcpDirectTarget(state.manualTcpUrl);
  if (tcp) push(`http://${tcp}`, 'tcp');
  // 通用线路：手机与远程桌面共用同一份 providerLinesOf —— ZeroNews / 节点小宝 / FRP /
  // 用户自定义都从这一处出，避免远程侧再各拼一遍、像以前那样漏掉后三家。tcp 的 host:port 补
  // http 前缀（远程侧要的是可解析 URL），custom 作为表外通道排最后。
  for (const line of providerLinesOf(state)) {
    // 公用中转只送文字，远程隧道走的是 WSS 升级，这条线整类拒 —— 它不进远程电脑候选
    // （手机侧 visible-routes / public-relay 同一口径：这条线路不进可选线路清单）。
    // 混进 custom 还会在「只有 public 一条」时让用户选了 custom 档也永远连不上。
    if (line.transport === 'public') continue;
    push(customRouteUrl(line.url, line.transport), 'custom');
  }
  // Cloudflare 兜底隧道：providerLinesOf 刻意不收它（免得手机把它当第三方线路重复画），
  // 但远程桌面通道表里它是独立的一档、面板也显示，所以这里单独补一条。命名隧道优先于快速隧道，
  // 与二维码 / 总控同一口径。
  const cfRaw = typeof state.cloudflareNamedUrl === 'string' && state.cloudflareNamedUrl.trim()
    ? state.cloudflareNamedUrl
    : state.cloudflareUrl;
  const cf = typeof cfRaw === 'string' ? cfRaw.trim().replace(/\/+$/, '') : '';
  if (cf) push(cf, 'cloudflare');
  return routes;
}
/** 通用线路地址：http(s) 原样，tcp 的 host:port 补 http 前缀（远程侧要的是可解析 URL）。 */
function customRouteUrl(value, transport) {
  const text = typeof value === 'string' ? value.trim().replace(/\/+$/, '') : '';
  if (!text) return '';
  if (transport === 'tcp' && !/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return `http://${text}`;
  return text;
}

function candidates(value) {
  if (!Array.isArray(value)) return [];
  return value.filter(item => typeof item === 'string' && item.length > 0 && item.length <= 96).slice(0, 16);
}
function createHostControl({ state, tailcat, p2p, lanPortInUse, lanAvailable }) {
  const pending = new Map();
  const currentRoutes = () => routesOf({ state, lanPortInUse, lanAvailable });
  return {
    routesOf: currentRoutes,
    connectionInfo: () => ({ routes: currentRoutes() }),
    async onControl(record, request) {
      if (request?.op !== 'tunnels' && request?.op !== 'tunnels.refresh') throw new Error('unsupported-control');
      if (!record || record.remoteWeb !== true) throw new Error('remote-web-denied');
      const key = record.deviceId;
      if (pending.has(key)) return pending.get(key);
      const result = (async () => {
        const tailcatKey = request.tailcatPublicKey;
        const point = request.p2p;
        const enroll = /^nodekey:[0-9a-f]{64}$/.test(tailcatKey || '') && tailcat?.enroll
          ? tailcat.enroll(tailcatKey).catch(() => null) : Promise.resolve(null);
        const punch = /^[A-Za-z0-9+/]{43}=$/.test(point?.publicKey || '') && p2p?.open
          ? p2p.open({ phonePublicKey: point.publicKey, candidates: candidates(point.candidates),
            localCandidates: candidates(point.localCandidates), targetPort: p2p.targetPort() }).catch(() => null)
          : Promise.resolve(null);
        const [tunnel, peer] = await Promise.all([enroll, punch]);
        return {
          routes: currentRoutes(),
          ...(tunnel?.address ? { tailcat: { address: tunnel.address, port: tunnel.port } } : {}),
          ...(peer?.ok && peer.publicKey ? { p2p: { publicKey: peer.publicKey, port: p2p.constants.P2P_PORT,
            candidates: candidates(peer.candidates), localCandidates: candidates(peer.localCandidates) } } : {}),
        };
      })();
      pending.set(key, result);
      try { return await result; } finally { pending.delete(key); }
    },
  };
}
module.exports = { createHostControl, routesOf };
