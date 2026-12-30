// 2026-12-31：用户拍板默认精简配对码——默认 include 只留 relay,lan，宿主在无地址时回退全量。
// 2026-12-19：出码时滤掉已退役的官方公用中转；配置一个字不动，用户自建的线路照旧——11-29 撤掉按域名清理配置的决定继续有效。
// 2026-12-14：relay.json 的 pairingAllowedUrls 非空时，二维码只带列表里的直连地址，其余线路一律不进码（默认空 = 不限制）。
// 2026-12-13：配对载荷返回值新增可选 directory 三件套（总控地址/读令牌/HK），只从状态透传给装配层落本机凭据，绝不写进 payload 与二维码文本。
// 2026-12-10：快隧道没在跑时不再把上代残留的 trycloudflare 死地址写进配对码；命名隧道照旧（反馈 3304:10144）。
// 2026-11-30：放大弹窗的勾选预览走 `pairingPayload.filterInclude`——按 query 只换码内容，不落盘、不动票据。
// 2026-11-29：公网 IPv6 也能单独撑起一张配对码——宿主侧拒 IPv6 的限制已删，出码判据跟上。
// 2026-11-27：进二维码的服务商线路名字截到 40 字——名字只是显示用，长名字能把码撑到扫不出来。
//   二维码只带电脑自己配的线路，新机没自己的线路时蜂窝首次配对失败属于预期。
// 2026-11-24：出码前的「有没有可用地址」收成 `pairingHasAddress`，服务商线路也算数——两个出码入口同用一处判据。
// 2026-11-23：第三方服务商线路随二维码一起下发（通用 `routes` 一栏）：以后加服务商不用再改二维码。
// 配对二维码的 IPv6 候选为手填那条预留一席，避免被条数上限切掉。
// 生成配对邀请，并独立发布 IPv6 监听候选。
'use strict';

/**
 * 配对二维码的载荷与原文。
 *
 * 面板（`/api/relay/pairing`）与终端命令（`lib/cli/pair.cjs`）都从这里取，**只此一份**：
 * 两处各拼一遍的话，迟早出现「面板里的码能配上、终端里打出来的配不上」这种最难查的分叉。
 *
 * 只做「把 state 折成一张卡里要说的东西」，不认识 HTTP、不认识渲染：二维码图片怎么画由
 * 调用方决定（面板要 SVG、终端要字符画）。
 */

const os = require('node:os');
// 中转地址两格的收敛：二维码里 `relayUrls[0]` 必须与 `relayUrl` 是同一个字符串。
const { relayAddressesOf } = require('./core.js');
const { providerLinesOf } = require('./provider-lines.cjs');
const { isRetiredRelayUrl } = require('./retired-public-relays.cjs');
const {
  advertisedCandidatesWithPublicFallback,
  phoneCandidates,
  manualCandidate,
  manualIpv4Candidate,
  ipv6Candidates,
  withManualIpv4Candidate,
  withManualIpv6Candidate,
  tcpDirectTarget,
} = require('./lan-network.cjs');

/**
 * 二维码里最多带几条 IPv6 候选。
 *
 * 每条 `http://[240e:...]:18787` 是五十多个字符，逼着整张码升一到两个版本。两块就够
 * 手机实测择优（稳的那条通常排在前），多出来的交给 `/connection-info` 定期刷新。
 */
const QR_IPV6_MAX = 2;

/**
 * 二维码里最多带几条服务商线路。
 *
 * 每条是 `https://域名` 或 `主机:端口` 加名字，条数一多整张码就密到扫不出来；而配对只需要
 * 有一条能拨通。超出的部分照旧靠配对后的心跳与总控下发，手机上照样能用，只是不参与「扫码
 * 这一下」。真到那一步（一家机器挂了几十个服务商），也还在心跳那份清单里。
 */
const QR_ROUTES_MAX = 8;

/** 限制模式下二维码保留的身份 / 票据字段；地址类字段另行按允许列表重算。 */
const PAIRING_IDENTITY_KEYS = ['type', 'version', 'name', 'instanceId', 'code', 'proto', 'ticket'];

/**
 * relay.json 的 `pairingAllowedUrls`：非空时二维码只许带这几条地址（按去掉末尾斜杠后逐字比对）。
 * 缺项、空表、坏值都返回 null = 不限制，与没有这个功能时逐字一致。
 */
function pairingAllowlistOf(state) {
  const list = state && Array.isArray(state.pairingAllowedUrls) ? state.pairingAllowedUrls : [];
  const urls = list.filter((url) => typeof url === 'string').map((url) => url.trim().replace(/\/+$/, '')).filter(Boolean);
  return urls.length ? new Set(urls) : null;
}

/**
 * 限制模式：就地把 payload 削成「身份 + 票据 + 允许的直连地址」。中转、服务商线路、TCP、IPv6、
 * 隧道、点对点一律剔掉——这些地址可能经过用户不想暴露的线路。允许的地址只从已经算出来的
 * `lanUrls` / `directUrl` 里挑，不凭空造地址；一条都不剩时 `pairingHasAddress` 自然判出不了码。
 * 没配允许列表时原样返回。面板出码路由在补完隧道 / 点对点之后、拼 text 之前还要再调一次。
 */
function restrictPairingPayload(payload, state) {
  const allowed = pairingAllowlistOf(state);
  if (!allowed || !payload || typeof payload !== 'object') return payload;
  const lanUrls = (Array.isArray(payload.lanUrls) ? payload.lanUrls : []).filter((url, index, rows) => allowed.has(url) && rows.indexOf(url) === index);
  const directUrl = typeof payload.directUrl === 'string' && allowed.has(payload.directUrl) ? payload.directUrl : '';
  for (const key of Object.keys(payload)) {
    if (!PAIRING_IDENTITY_KEYS.includes(key)) delete payload[key];
  }
  payload.relayUrl = '';
  payload.lanUrls = lanUrls;
  if (directUrl) payload.directUrl = directUrl;
  payload.ipv6Candidates = [];
  return payload;
}

/**
 * 配对加密回包里的总控订阅凭据：只在返回值这一格带出去，不进 `payload` / `text`。
 * 三样必须齐全且是短字符串；缺一格就整格不给，装配层照旧走局域网配对。
 */
function directoryCredentialsOf(state) {
  const nested = state && state.directory && typeof state.directory === 'object' ? state.directory : {};
  const pick = (...values) => {
    for (const value of values) {
      if (typeof value === 'string' && value.trim() && value.length <= 512) return value.trim();
    }
    return '';
  };
  const baseUrl = pick(state && state.directoryBaseUrl, nested.baseUrl, nested.url);
  const token = pick(state && state.directoryToken, state && state.readToken, nested.token, nested.readToken);
  const historyKey = pick(state && state.historyKey, nested.historyKey);
  if (!baseUrl || !token || !historyKey) return null;
  return { baseUrl, token, historyKey };
}

/**
 * 快速隧道那条地址此刻还能不能当配对候选。
 *
 * 只复用 runner 现成的 `status()`，不另发探测请求：没在跑、或本轮进程手里的地址与状态里那条
 * 不一致（上代残留）时，那条 trycloudflare 域名拨过去必然是 1033，不进码。没注入判活信号的
 * 老调用方（命令行 / 自检 / 旧测试）维持原样。
 */
function quickTunnelLive(cf, options) {
  const statusOf = options && typeof options.cloudflareStatus === 'function' ? options.cloudflareStatus : null;
  if (!statusOf) return true;
  let status;
  try { status = statusOf(); } catch { return false; }
  if (!status || status.running !== true) return false;
  // status().url = child ? url : ''：有进程但本轮地址还没落定时为空，状态里那条就是残留。
  const live = typeof status.url === 'string' ? status.url.trim().replace(/\/+$/, '') : '';
  return !live || live === cf;
}

/**
 * 二维码要带的**配对入口**：与心跳 / 总控同源（`providerLinesOf`），只留扫码当下能直接拨的
 * http / tcp 线路，再补上 Cloudflare 兜底那条（它在别处单独一格，不在 providerLines 里）。
 *
 * 公用中转不在配对码里：它是配对后的保底数据通道；它仍然随心跳 / 总控下发，但不算「这张码
 * 有地址」。已经作为手填直连 / TCP 桥进 `lanUrls` 的同址
 * 线路不再重复写，省二维码的字节；Cloudflare 常常是唯一入口，条数封顶时给它留一格。
 *
 * @param {object} state
 * @param {Set<string>} taken 已经在 lanUrls 里出现过的地址（去重用）
 * @param {object} [options] 宿主现况判据（cloudflareStatus）
 */
function pairingRoutes(state, taken, options) {
  const out = [];
  const seen = new Set(taken || []);
  const push = (row) => {
    const url = row && typeof row.url === 'string' ? row.url.trim().replace(/\/+$/, '') : '';
    if (!url || seen.has(url)) return;
    // 配对码只装能当场拨的入口：public 是配对后的保底数据通道。
    if (row.transport === 'public') return;
    seen.add(url);
    out.push({
      url,
      // tcp 保持裸 host:port；其余一律按 http(s) 拨。
      transport: row.transport === 'tcp' ? 'tcp' : 'http',
      // 名字只是面板/手机上给人看的标签，不参与拨号；按二维码的字节预算截到 40，
      // 八条线路各带 80 字长名字足以把整张码撑爆。完整名字仍在心跳与总控那份清单里。
      name: typeof row.name === 'string' ? row.name.trim().slice(0, 40) : '',
    });
  };
  for (const row of providerLinesOf(state)) push(row);
  // Cloudflare 兜底隧道：一个 https 地址，独立一格。带进码里，只有 Cloudflare 也能在外配对。
  // 命名隧道优先：固定域名、在用户自己账号下；快速隧道那格留着当兜底，不同时进码。
  // 命名隧道不是快隧道残留，判活只管快速隧道那一格，不能把用户自己的固定域名误伤掉。
  const named = typeof state.cloudflareNamedUrl === 'string' && state.cloudflareNamedUrl.trim()
    ? state.cloudflareNamedUrl.trim().replace(/\/+$/, '')
    : '';
  const cf = named || (typeof state.cloudflareUrl === 'string' ? state.cloudflareUrl.trim().replace(/\/+$/, '') : '');
  const cloudflare = cf && (named || quickTunnelLive(cf, options)) ? cf : '';
  // Cloudflare 常常是「只开了快隧道」那台机器唯一的外部入口：条数封顶时先给普通服务商
  // 留 7 格，最后一格留给它，别让连了多条自定义线路的机器把它挤掉（这里的拥挤主要来自
  // 多服务商）。
  const providerCap = cloudflare ? QR_ROUTES_MAX - 1 : QR_ROUTES_MAX;
  const result = out.slice(0, providerCap);
  if (cloudflare && !seen.has(cloudflare)) {
    result.push({ url: cloudflare, name: 'Cloudflare', transport: 'http' });
  }
  return result;
}

/**
 * @param {object} state relay.json 那份状态（至少要有 name/instanceId/pairingCode/pairingTicket/relayUrl/lanEnabled）
 * @param {number} [lanPort] 实绑的局域网端口（首选端口被占时会与配置里那个不同）
 * @param {object} [options] 宿主此刻的现况判据：cloudflareStatus() → runner.status()
 * @returns {{payload: object, text: string}} `text` 就是二维码里那串 `dshpair://`
 */
function pairingPayload(state, lanPort, options) {
  const port = Number.isInteger(lanPort) ? lanPort : state.lanPort;
  // 面板上选过的「手机优先用这条」在这里兑现：只挪到最前，其余继续当兜底（App 按顺序挨个试）。
  const candidates = state.lanEnabled
    ? withManualIpv4Candidate(phoneCandidates(advertisedCandidatesWithPublicFallback(port), { preferred: state.preferredLanAddress, manual: state.manualLanUrl }), state.manualIpv4Url)
    : [];
  const urls = candidates.map(candidate => candidate.url).filter(Boolean);
  const tcpTarget = tcpDirectTarget(state.manualTcpUrl);
  // 过渡桥：现网 App 的扫码配对只把中转与 lanUrls 当候选，TCP 那格只是配对后的直连配置。
  // 把同一条 TCP 目标按 http://host:port 塞进 lanUrls，它就会走裸 TCP 回环转发去打配对口；
  // 等 App 把 TCP 正式接进选路后，这里撤掉。重复的手动直连地址不写第二遍。
  const tcpLanUrl = tcpTarget ? `http://${tcpTarget}` : '';
  if (tcpLanUrl && !urls.includes(tcpLanUrl)) urls.push(tcpLanUrl);
  // 老手机只读 `relayUrl`（语义一个字没变），新手机优先读数组、没有就退化到单条。
  // `relayUrls[0]` 恒等于 `relayUrl` 这条不变式，在发进码的这一份里由下面的 codeRelays 保证。
  const relay = relayAddressesOf(state);
  // 配对入口：与心跳 / 总控同源，只留 http / tcp 服务商与 Cloudflare；同址已进 lanUrls 的不重复写。
  const routes = pairingRoutes(state, new Set(urls), options);
  // 老包不认 routes 那一栏，只认 lanUrls。把 http(s) 服务商线路按「直连」形状也写一份进
  // lanUrls，老包扫码就能直接拨服务商。tcp 类的不塞——它在 lanUrls 里会被当 http 拨不通
  // （要靠原生裸 TCP），仍只走 routes 那条。
  for (const row of routes) {
    if (row.transport === 'http' && !urls.includes(row.url)) urls.push(row.url);
  }
  // 二维码只带电脑自己配的中转线路；新机一条都没配时码里就没有中转，蜂窝首次配对失败属于预期。
  //
  // 已知退役的官方公用中转不进码：老配置里残留的那几条手机拨过去是死路，扫码会先撞一次
  // 超时才落到后面的地址上。2026-12-19 用户拍板**只影响出码、不改配置**——配置文件原样留着，
  // 11-29 撤掉按域名清理配置的决定继续有效（自建同名域名仍按用户线路保留，只是不写进二维码，
  // 除非以后用户明确要求）。
  const codeRelays = relay.relayUrls.filter(url => !isRetiredRelayUrl(url));
  const codeRelayUrl = codeRelays[0] || '';
  // **只有一条时不写数组**：那个数组恒等于单值，写进去是同一串地址在码里出现两遍，
  // 白占七八个模块。
  const relayList = codeRelays.length > 1 ? codeRelays : undefined;
  const payload = {
    type: 'dsh-pair',
    version: 1,
    name: state.name || os.hostname(),
    instanceId: state.instanceId,
    code: state.pairingCode,
    // 协议版本与一次性票据（§8.3(1)）。
    //
    // `proto: 2` 由**宿主**写、也由宿主生成，中转没有任何机会改写它 —— 所以「新 App 被
    // 中转骗回明文」这个问题从一开始就不存在。`ticket` 是 32 字节随机数，手机拿它派生
    // 配对密钥；二维码是屏幕对摄像头，这条通道完全绕开中转。
    //
    // 老 App 只取自己认识的那几个字段，多出来的两个会被忽略 —— 一张二维码同时服务新旧两种。
    proto: 2,
    ticket: state.pairingTicket || '',
    relayUrl: codeRelayUrl,
    lanUrls: urls,
    // 用户手填的直连地址（穿透域名 / 公网 IP）单独一格：手机据此把它落到「直连」栏，
    // 不从 `lanUrls` 里猜。`lanUrls` 里仍带着它只为老手机兼容，新手机读到这一格会剔掉。
    ...(() => {
      const direct = state.lanEnabled ? manualCandidate(state.manualLanUrl) : null;
      return direct ? { directUrl: direct.url } : {};
    })(),
    // 「TCP 直连」那一条：设置项 `manualTcpUrl` 里能当裸 TCP 目标的，只此一条、不掺网卡候选
    // （与直连地址是两条，别混）。App 用它当 `tcpTarget`（经本机回环 + 原生裸 TCP 出站，ATS 不参与）。
    // 没有可用的就整格不写 —— 二维码的字节数很贵，重配对时目标由 `/connection-info` 补。
    ...(() => {
      return tcpTarget ? { tcpUrl: tcpTarget } : {};
    })(),
    // **不再带 `lanCandidates`**：它与上面 `lanUrls` 是同一个数组，App 侧从来没读过它
    // （`parsePairingInvite` 只取 `lanUrls`）。一份地址在二维码里出现两遍，白占几十个字符、
    // 把码点压密一档 —— 而这正是「码看着清楚却扫不出来」的成本。
    //
    // 同理 `relayUrls` 也**只在真的有第二条时才写**（`relayList`）：单中转是常态，
    // 那份单元素数组与上面的 `relayUrl` 逐字相同，写进去只是把码压密一档。
    // IPv6 直连候选（理想情况下是手机**不在同一个 Wi-Fi 里**时唯一能拨到的地址）：不参与上面
    // 那份的排序，顺序由 App 侧拿它和公网中转实测比出来；直连监听没开就没有这条通道。
    // 用户手填的那条缀在最后当兜底（只追加、不删网卡候选），见 `withManualIpv6Candidate`。
    //
    // **二维码里只带前两条**：一块网卡能报出「一条稳定地址 + 两条隐私地址」（RFC 4941 的
    // 临时地址按小时轮换，写进码里的那两条多半扫完就过期了），三条一起塞要吃掉近三十个模块。
    // 前两条够手机实测择优；`/connection-info` 那份照旧给全，换前缀之后靠它刷新。
    ipv6Candidates: port > 0
      ? (() => {
        const nic = ipv6Candidates(port)
        const merged = withManualIpv6Candidate(nic, state.manualIpv6Url)
        // 手填那条是「手机不在同一个 Wi-Fi 时唯一拨得到」的兜底，不能被二维码的条数上限切掉：
        // 网卡候选截到 QR_IPV6_MAX-1 条，再补上手填那条；没有手填就照常截 QR_IPV6_MAX 条。
        const manual = merged.length > nic.length ? merged[merged.length - 1] : null
        const picked = manual
          ? [...merged.filter(candidate => candidate !== manual).slice(0, QR_IPV6_MAX - 1), manual]
          : merged.slice(0, QR_IPV6_MAX)
        return picked.map(candidate => candidate.url).filter(Boolean)
      })()
      : [],
    // 配对入口清单（ZeroNews / 节点小宝 / FRP / Cloudflare / 用户自定义，只含 http/tcp）：
    // 手机扫码时直接当配对候选。公用中转不在这一栏，配对后由心跳下发。老 App 不认识
    // 这栏就忽略，行为不变；以后加服务商只往 `providerLinesOf` 里加，二维码不用再改。
    ...(routes.length ? { routes } : {}),
  };
  if (relayList) payload.relayUrls = relayList;
  restrictPairingPayload(payload, state);
  const result = { payload, text: pairingText(payload) };
  const directory = directoryCredentialsOf(state);
  if (directory) result.directory = directory;
  return result;
}

/**
 * 放大弹窗里那几类勾选的预览过滤（`/api/relay/pairing?include=`）。
 *
 * 只在调用方明确带了 `?include=` 时起作用；参数缺失、或全在集合里，都原样返回——默认那张
 * 码必须与没有这个功能时逐字一致。过滤只**就地把这次生成的 payload 削一削**，不碰 state、不换
 * 票据、不写配置；调用方随后照常做 `pairingHasAddress` 判定，空集合自然出不了码。
 *
 * `lanUrls` 里混着三类地址：网卡扫出来的、用户手填的（含手填 IPv4），以及 TCP 桥那条
 * `http://host:port`。这里按来源分开：手填的认设置项、TCP 认 `tcpDirectTarget`，剩下的才算
 * 「局域网自动发现」；服务商线路与 Cloudflare 另有 `provider` / `cloudflare` 两档。挂在
 * `pairingPayload` 上而不在控制面顶部加 import：出码那两行取样代码是票据复核的基准（见
 * test/control-plane-routes.test.cjs 的变异用例），保持它原样最省事。
 */
const PAIRING_INCLUDE_KEYS = ['relay', 'lan', 'direct', 'ipv6', 'tcp', 'provider', 'cloudflare'];
/** 默认精简集合：码点少，相册/翻拍认得出；宿主在它一条地址都没有时回退全量。 */
const DEFAULT_PAIRING_INCLUDE = 'relay,lan';

/** query 值 → 勾选集合；参数缺失（`null`）表示全选。未知 token 忽略，全选等价于不过滤。 */
function parsePairingInclude(raw) {
  if (raw === null || raw === undefined) return null;
  const set = new Set(String(raw).split(',').map((part) => part.trim().toLowerCase())
    .filter((part) => PAIRING_INCLUDE_KEYS.includes(part)));
  if (PAIRING_INCLUDE_KEYS.every((key) => set.has(key))) return null;
  return set;
}

function filterPairingInclude(payload, raw, state) {
  const include = parsePairingInclude(raw);
  if (!include || !payload || typeof payload !== 'object') return payload;
  const keep = (key) => include.has(key);

  if (!keep('relay')) {
    delete payload.relayUrl;
    delete payload.relayUrls;
  }
  if (!keep('ipv6')) delete payload.ipv6Candidates;
  if (!keep('tcp')) delete payload.tcpUrl;
  if (!keep('direct')) delete payload.directUrl;

  const manual = new Set();
  if (state && state.lanEnabled) {
    const direct = manualCandidate(state.manualLanUrl);
    if (direct) manual.add(direct.url);
    const ipv4 = manualIpv4Candidate(state.manualIpv4Url);
    if (ipv4) manual.add(ipv4.url);
  }
  const tcpTarget = tcpDirectTarget(state && state.manualTcpUrl);
  const tcpLanUrl = tcpTarget ? `http://${tcpTarget}` : '';
  // routes 也归勾选管：普通服务商归 provider，Cloudflare 单独一档；public 永远
  // 不进配对码。先记住过滤前的 http 线路地址，后面把 lanUrls 里那份老包兼容副本一并剔掉，
  // 别让「取消勾选」只改了 routes、却留下一条看起来像局域网的地址。
  const allRouteUrls = new Set(
    (Array.isArray(payload.routes) ? payload.routes : [])
      .filter((row) => row && row.transport === 'http' && typeof row.url === 'string')
      .map((row) => row.url),
  );
  if (Array.isArray(payload.routes)) {
    payload.routes = payload.routes.filter((row) => {
      if (!row || typeof row.url !== 'string' || !row.url) return false;
      if (row.transport === 'public') return false;
      return row.name === 'Cloudflare' ? keep('cloudflare') : keep('provider');
    });
    if (payload.routes.length === 0) delete payload.routes;
  }
  const keptRouteUrls = new Set(
    (Array.isArray(payload.routes) ? payload.routes : [])
      .filter((row) => row && row.transport === 'http' && typeof row.url === 'string')
      .map((row) => row.url),
  );
  if (Array.isArray(payload.lanUrls)) {
    payload.lanUrls = payload.lanUrls.filter((url) => {
      if (keptRouteUrls.has(url)) return true;
      if (manual.has(url)) return keep('direct');
      if (tcpLanUrl && url === tcpLanUrl) return keep('tcp');
      if (allRouteUrls.has(url)) return false;
      return keep('lan');
    });
  }
  return payload;
}

pairingPayload.parseInclude = parsePairingInclude;
pairingPayload.filterInclude = filterPairingInclude;
// 出码路由在默认精简后要就地判有没有地址，这两个静态方法与 filterInclude 同一挂法。
pairingPayload.pairingHasAddress = pairingHasAddress;
pairingPayload.DEFAULT_PAIRING_INCLUDE = DEFAULT_PAIRING_INCLUDE;

/**
 * 载荷 → 二维码里那一串 `dshpair://`。
 *
 * 单独导出是因为调用方可能还要在拼 text 之前补字段；拼格式只此一处，终端与面板共用。
 * 注意：tailcat / p2p 不再由出码路由补进 payload —— 它们不是配对入口，配对后由报名 /
 * 会合接口下发。
 */
function pairingText(payload) {
  return `dshpair://v1?data=${encodeURIComponent(JSON.stringify(payload))}`;
}

/**
 * 这张二维码里有没有一条手机能拿去配对的路。
 *
 * 配对这一刻能拨的：中转、局域网 / 直连 / TCP 桥（都在 `lanUrls`）、http/tcp 服务商线路
 * （`routes`）、以及公网 IPv6 候选。tailcat 与 p2p 是配对后的数据通道，App 在配对路径
 * 上根本不碰它们 —— 这两样都**不能算「有地址」**，否则会出一张电脑认为能配、手机报
 * 「没有可用连接地址」的码。
 *
 * IPv6 从「不算」改成「算」：原判据说「宿主拒公网 IPv6 来源的配对」，那条限制已删（限流换成
 * 不看来源的全局令牌桶），而二维码与心跳一直把 IPv6 当可用线路、App 也认它 —— 只有出码判据
 * 拦着，一台只有公网 IPv6 的电脑就出不了码。面板与命令行两个出码入口都调这一个判据：以前各写
 * 一遍、都把 `routes` 漏了，只接一家服务商（ZeroNews / 节点小宝 / FRP 自建 TCP）的机器出不来码。
 */
function pairingHasAddress(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  return Boolean(
    (typeof p.relayUrl === 'string' && p.relayUrl)
    || (Array.isArray(p.lanUrls) && p.lanUrls.length > 0)
    || (typeof p.directUrl === 'string' && p.directUrl)
    || (typeof p.tcpUrl === 'string' && p.tcpUrl)
    || (Array.isArray(p.routes) && p.routes.some((row) => row
      && (row.transport === 'http' || row.transport === 'tcp')
      && typeof row.url === 'string' && row.url))
    || (Array.isArray(p.ipv6Candidates) && p.ipv6Candidates.length > 0),
  );
}

module.exports = { pairingPayload, pairingText, pairingHasAddress, parsePairingInclude, filterPairingInclude, restrictPairingPayload, pairingAllowlistOf, PAIRING_INCLUDE_KEYS, DEFAULT_PAIRING_INCLUDE };
