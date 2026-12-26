// 2026-12-19：controlUrl（总控入口）进 schema 与 configOf；默认空 = 关闭，不连、不下发令牌、不发推送。
// 2026-12-18：license（中转控制台限制模式要的激活码，只写不回显）进 schema 与 configOf。
// 2026-12-14：publicRelayFallback 关掉公用中转保底的开关进 schema 与 configOf（只有显式 false 算关）。
// 2026-12-14：pairingAllowedUrls（配对二维码允许的地址，默认空 = 不限制）进 schema 与 configOf，手机配置口不开放。
// 2026-12-14：zeroNewsAutoMaintain（ZeroNews 自动维护开关，只有显式 false 算关）进 schema 与 configOf，手机配置口不开放。
// 2026-12-14：activityLogFile（可选的真实操作日志路径，默认空 = 不写）进 schema 与 configOf，手机配置口不开放。
// 2026-12-14：agyTranslationEnabled（dsh-agy-link 译文显示，默认关）进 schema 与 configOf，手机配置口不开放。
// 2026-12-04：configOf 补上 cloudflareNamedUrl —— 缺这格命名隧道地址会被写回流程按默认空串冲掉。
// 2026-11-27：零讯客户端身份两格进 schema（连上时落盘，复用本机客户端前比对，手机配置口不开放）。
// 2026-11-25：专属回环入口端口进 schema（worker 绑定后落盘、手机配置口不开放），兜底期间的手填地址备份同属运行时字段。
// 固定端口设置随远程连接配置一并保存和投影。
// 远程控制配置的 schema 与投影：装配层从这里取，不把实现搬回去（状态仓外壳仍在 impl.js）。
// 通用线路清单只在运行时写入 schema、手机配置口不开放；形状在这里归一，杜绝半截线路进总控。
// ZeroNews 隧道地址同样是运行时字段（插件自己读本机 API），不开放给手机改。
'use strict';

const z = require('@deepseek-ai/schemastery');
const core = require('./core.js');
const pairingApproval = require('./pairing-policy.js');
const { normalizeIpVersionPolicy } = require('./net-family.cjs');

/** 通用线路清单最多几条：总控信封有上限，写多了只会拖慢每次同步。 */
const CUSTOM_ROUTES_LIMIT = 16;

/**
 * 第三方线路清单的形状归一：只留有地址、传输类型认不出按 http、按地址去重、限量。
 * 这是运行时字段（接入方写入），不经手机配置口，但要挡住半截/重复数据进总控信封。
 */
function customRoutesOf(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const row of value) {
    if (!row || typeof row !== 'object') continue;
    const url = typeof row.url === 'string' ? row.url.trim() : '';
    if (!url || seen.has(url)) continue;
    seen.add(url);
    out.push({
      url,
      name: typeof row.name === 'string' ? row.name.trim().slice(0, 80) : '',
      // 公用中转也是一条通用线路，归一里必须和 tcp 一样保留，不能退化成 http。
      transport: row.transport === 'tcp' || row.transport === 'public' ? row.transport : 'http',
    });
    if (out.length >= CUSTOM_ROUTES_LIMIT) break;
  }
  return out;
}

const RemoteControlSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  // QUIC 试点开关：默认关，只有这台实例显式置 true 才注入拨号器（判据见 impl.js 的 quicPilotEnabledOf）。
  quicPilotEnabled: z.boolean().default(false),
  // 配对二维码只许带的地址（如自己的 VPN 直连地址）。空表 = 不限制；非空时中转、服务商线路、
  // IPv6、隧道、点对点都不进码。只在本机 relay.json 里配，手机配置口不开放。
  pairingAllowedUrls: z.array(z.string().max(300)).default([]),
  // 真实操作日志的绝对路径（JSONL，见 mobile/real-activity.cjs）。空串 = 不写；只在本机 relay.json 里配。
  activityLogFile: z.string().max(500).default(''),
  // 配合 dsh-agy-link 的自动翻译：显式 true 才把回复正文换成译文、原文进「过程」（见 mobile/agy-translation.cjs）。
  // 只在本机 relay.json 里配，手机配置口不开放。
  agyTranslationEnabled: z.boolean().default(false),
  relayUrl: z.string().default(''),
  // 完整的中转地址列表，`relayUrls[0]` 恒等于 `relayUrl`（见 docs/relay-multi-address.md）。
  // 宿主从列表选择并注册一条线路，中选地址写回首项；手机只跟随当前注册线路。
  relayUrls: z.array(z.string()).default([]),
  lanEnabled: z.boolean().default(true),
  // Bonjour 广播的单独开关，默认开；关掉只停发布，不动局域网监听与配对。
  lanDiscoveryEnabled: z.boolean().default(true),
  lanPort: z.number().step(1).min(1024).max(65535).default(51887),
  // 外部穿透软件的固定目标由用户声明；插件内配置的穿透另外自动锁定。
  lanPortFixed: z.boolean().default(false),
  // 专属回环入口端口：只监听 127.0.0.1，与局域网端口无关。worker 绑定后由宿主写回，
  // 手机的只读投影（relay-control.js 的 configView）不带这一格。
  tunnelIngressPort: z.number().step(1).min(0).max(65535).default(0),
  // 自带 Cloudflare 兜底期间暂时收起的手填直连地址。存的是「原样还回来」的备份，
  // 兜底一停就还原；同样只在运行时写，不开放给手机。
  cloudflareFallbackBackup: z.object({
    manualLanUrl: z.string().max(200).default(''),
    manualIpv6Url: z.string().max(200).default(''),
    manualIpv4Url: z.string().max(200).default(''),
    manualTcpUrl: z.string().max(200).default(''),
  }).default({}),
  // 面板「用本机已有组件」指定的可执行文件绝对路径。空串 = 不指定，走自动下载/缓存/PATH。
  // 只由面板写、只在本机读，不进二维码与移动端配置口。
  localFrpcPath: z.string().max(500).default(''),
  localCloudflaredPath: z.string().max(500).default(''),
  name: z.string().default(''),
  // Pairing approval policy; see lib/relay/pairing-policy.js for the two modes and
  // why 'code' is not the old popup. Kept in the config schema so /api/relay/config
  // can change it, and so an unknown value is rejected on write.
  pairingPolicy: z.union(pairingApproval.POLICIES.map(value => z.const(value))).default(pairingApproval.DEFAULT_POLICY),
  // 出站网络协议族策略：auto=跟随系统（默认，行为不变）；ipv4-first=出站 WS / 穿透优先走 IPv4；
  // ipv4-only=只用 IPv4，并且不再产出/上报 IPv6 直连候选。口径统一在 relay/net-family.cjs。
  ipVersionPolicy: z.union([z.const('auto'), z.const('ipv4-first'), z.const('ipv4-only')]).default('auto'),
  // 桌面设置页那两颗侧边栏图标（手机 / 电脑）的可见性。默认全开；老 relay.json 没这两格时
  // 由 configOf 收成 true，界面不会在升级后突然少一颗。只给桌面控制面写，手机端配置口不收。
  desktopPhoneIcon: z.boolean().default(true),
  desktopComputerIcon: z.boolean().default(true),
  // 中转注册密钥（对偶于中转的 TUNNEL_REGISTER_SECRET）。桌面版拿不到 shell
  // 环境变量，所以它和其他配置一样存在 relay.json（0600），由 /api/relay/config
  // 在回环上写入；status / pairing / 二维码都不回显它。
  registerSecret: z.string().max(512).default(''),
  // 中转控制台「限制模式」要的激活码（对偶于中转那边的 licenses 表，见 relay-core 的
  // PROTOCOL.md 里 register 那行与中转 README 的准入一节）。**只写不回显**：只有隧道
  // 握手头与注册帧带它，status / pairing / 二维码 / 手机配置口一律不读这一格。
  license: z.string().max(200).default(''),
  // 手机优先用哪条地址：空 = 不指定（按宿主网卡优先级排）。选择只挪候选顺序、不删候选，
  // 理由与边界见 relay/lan-network.cjs 的 orderCandidates 与 relay.json 那条地图条目。
  preferredLanAddress: z.string().max(64).default(''),
  // 用户手填的直连地址（`manualLanUrl`，内网穿透域名）也随二维码一起走，见 lan-network.cjs。
  manualLanUrl: z.string().max(200).default(''),
  // 用户手填的 IPv6 直连地址（`manualIpv6Url`，形如 `http://[240e::1]:18787`）：与上一条并列，
  // 只是拨的是 IPv6；网卡扫不到的那条固定地址靠它兜底，候选口径见 lan-network.cjs。
  manualIpv6Url: z.string().max(200).default(''),
  // 用户手填的公网 IPv4 地址（形如 `http://1.2.3.4:18787`）：只认 IPv4 字面量，域名/其它交给直连地址。
  manualIpv4Url: z.string().max(200).default(''),
  // 用户手填的「TCP 直连」目标（`manualTcpUrl`，形如 `主机:端口` / `http://主机:端口`，IPv6 方括号）。
  // 与上面两条并列、同样不进 sidecar；它只决定手机用裸 TCP 拨哪个目标（详见 lan-network.cjs）。
  manualTcpUrl: z.string().max(200).default(''),
  // Cloudflare 兜底隧道拿到的快速隧道地址（空 = 没起 / 没拿到）。**纯运行时写入**：由
  // `cloudflared/wiring.cjs` 在 runner 报地址时 `settings.update` 落进来，手机的只读投影
  // （`relay-control.js` 的 configView）**不带**这一格，只能由运行时写。
  cloudflareUrl: z.string().max(200).default(''),
  // Cloudflare 命名隧道的公网地址（运行时写入，手机配置口不开放，同 cloudflareUrl 口径）。
  // token / account / zone / hostname 等凭据只在本机 0600 文件（cloudflared-named/credentials.json），
  // 绝不进这份对外投影。
  cloudflareNamedUrl: z.string().max(300).default(''),
  // 通用线路引擎：第三方线路清单（运行时写入，手机配置口不开放，见 core.js 默认状态）。
  customRoutes: z.array(z.object({
    url: z.string().max(300),
    name: z.string().max(80).default(''),
    transport: z.union([z.const('http'), z.const('tcp'), z.const('public')]).default('http'),
  })).default([]),
  // 公用中转保底线路的手动开关：只有显式 false 算关；老配置和坏值都按开（与 lanDiscoveryEnabled 同口径）。
  // 关掉后装配层不拉清单、不建连接；手机配置口不开放这一格。
  publicRelayFallback: z.boolean().default(true),
  // 总控入口（地址目录 / 离线推送）。地址目录那台服务已经下线，所以默认空 = 关闭：不拨号、不下发令牌、
  // 不发推送，用户也就不会看到对已下线域名的请求。以后上新的总控，把地址填在这里即可，不用改代码。
  // 只在本机 relay.json 里配，手机配置口不开放；环境变量 `DSH_CONTROL_URL` 可临时覆盖。
  controlUrl: z.string().max(300).default(''),
  // 独立推送服务（dsh-push）入口。配了它、并给了 pushSendKey，宿主就改打这个服务发通知；
  // 留空则沿用 controlUrl 那条老路。两者互不替代：总控管设备地址，推送服务只管发通知。
  // 只在本机 relay.json 里配，手机配置口不开放；环境变量 `DSH_PUSH_URL` 可临时覆盖。
  pushUrl: z.string().max(300).default(''),
  // 推送服务的两把实例凭据，由 `dsh-push/scripts/instance.mjs create|rotate` 签发。
  // sendKey 只给宿主用（发通知）；registerKey 会随配对回包下发到手机上（只能登记 / 撤销令牌）。
  // 环境变量 `DSH_PUSH_SEND_KEY` / `DSH_PUSH_REGISTER_KEY` 可临时覆盖。
  pushSendKey: z.string().max(200).default(''),
  pushRegisterKey: z.string().max(200).default(''),
  // 这台机器自己生成的「认领秘密」：拿它向推送服务证明「同一个实例号还是同一个人」，
  // 所以凭据丢了能换新的、别人抢不走这个号。只在本机，不上报给任何别的地方。
  pushSecret: z.string().max(200).default(''),
  // 公用中转保底线路的运行时五格：当前服务器地址、就绪标志、连上的时刻、服务器 id、只送文字的能力。
  // 纯运行时写入（public-relay/wiring.cjs 随就绪状态变化写回），手机配置口不开放，与 cloudflareUrl 同口径。
  publicRelayUrl: z.string().max(300).default(''),
  publicRelayConnected: z.boolean().default(false),
  publicRelayConnectedAt: z.number().step(1).min(0).default(0),
  publicRelayId: z.string().max(120).default(''),
  publicRelayCapabilities: z.array(z.union([z.const('text')])).default([]),
  // ZeroNews 本机隧道地址（运行时写入，手机配置口不开放，见 core.js 默认状态）。
  zeroNewsUrl: z.string().max(300).default(''),
  // ZeroNews 是否启用：用户在面板点「连接」置真、断开置假。随状态落盘，DSH 重启后据此自动重连。
  // 手机配置口不开放这一格——它只反映面板的动作，不是手填设置。
  zeroNewsEnabled: z.boolean().default(false),
  // ZeroNews 自动维护：缺省开（自动改落点、自动换代客户端）；显式 false 时插件只执行用户点的操作。
  // 只在本机 relay.json 里配，手机配置口不开放。
  zeroNewsAutoMaintain: z.boolean().default(true),
  // FRP 隧道此刻分到的公网地址（`主机:端口` 或 https 域名）。运行时由 frpc 发现后写入，
  // 作为一条独立的通用线路（名字 FRP）上报；它与「TCP 直连」那一格彻底分开 —— 后者是用户手填的。
  frpUrl: z.string().max(300).default(''),
  // ZeroNews 的账户 AuthToken 是否已经写进本机客户端配置（面板据此决定还要不要显示粘贴框）。
  // 存的是「做过没有」，不是 token 本身：token 只经一次请求交给官方 CLI，插件不保存凭据。
  zeroNewsBound: z.boolean().default(false),
  // 上次连上的零讯客户端身份（client_id / 接入节点）：运行时由 zeronews/wiring.cjs 写入，
  // 手机配置口不开放。本机已有客户端在跑时用它比对，避免 attach 到另一个身份的客户端。
  zeroNewsClientId: z.string().max(200).default(''),
  zeroNewsNode: z.string().max(300).default(''),
  // 节点小宝那条 TCP 线路的外网地址（`域名:端口`，空 = 没接）。用户在面板填一次，之后随通用线路
  // 清单上报。手机配置口同样不开放：设备端和线路都在节点小宝那边，手机端只该看到一条线路。
  jdxbUrl: z.string().max(300).default(''),
})


function configOf(state) {
  // 两格必须一起算：`relayUrls` 是完整列表、`relayUrl` 是它的首项（契约见
  // docs/relay-multi-address.md），任何一处只写一个都会让读的一方看到矛盾的两份值。
  const relay = core.relayAddressesOf(state)
  return {
    enabled: Boolean(state.enabled),
    // QUIC 试点默认关：缺字段与坏值都按关，只有显式 true 算开（与拨号器的判据同一条）。
    quicPilotEnabled: state.quicPilotEnabled === true,
    relayUrl: relay.relayUrl,
    relayUrls: relay.relayUrls,
    lanEnabled: Boolean(state.lanEnabled),
    // 只有显式 false 才算关；老状态文件没这一格、坏值都按开（与历史行为一致）。
    lanDiscoveryEnabled: state.lanDiscoveryEnabled !== false,
    lanPort: Number.isInteger(state.lanPort) ? state.lanPort : 51887,
    lanPortFixed: state.lanPortFixed === true,
    // 专属入口还没分配时按 0（worker 绑好之后才有值），坏值不能冒充已就绪。
    tunnelIngressPort: Number.isInteger(state.tunnelIngressPort) && state.tunnelIngressPort > 0 && state.tunnelIngressPort <= 65535 ? state.tunnelIngressPort : 0,
    // 手填地址的备份：缺项按空串，缺整格按空备份。
    cloudflareFallbackBackup: (() => {
      const raw = state.cloudflareFallbackBackup || {};
      const backup = {};
      for (const key of ['manualLanUrl', 'manualIpv6Url', 'manualIpv4Url', 'manualTcpUrl']) {
        backup[key] = typeof raw[key] === 'string' ? raw[key] : '';
      }
      return backup;
    })(),
    name: typeof state.name === 'string' ? state.name : '',
    // The schema rejects anything outside the enum, so in practice this only
    // ever normalises a value written before pairingPolicy existed.
    pairingPolicy: pairingApproval.normalize(state.pairingPolicy),
    // 非法值一律归 auto，老状态文件没有这一格也是 auto。
    ipVersionPolicy: normalizeIpVersionPolicy(state.ipVersionPolicy),
    // 没写过的老配置按显示处理：这两颗是入口，不因为升级就凭空消失。
    desktopPhoneIcon: state.desktopPhoneIcon !== false,
    desktopComputerIcon: state.desktopComputerIcon !== false,
    // 密钥只往 sidecar 和状态文件走：status() / pairingPayload() 都单独取字段，
    // 不会把它回显给手机、二维码或日志。
    registerSecret: typeof state.registerSecret === 'string' ? state.registerSecret : '',
    // 激活码同样只往 sidecar 走：这里只是「存不存得住」的那一格，没有任何出口回显它的值。
    license: typeof state.license === 'string' ? state.license.trim() : '',
    preferredLanAddress: typeof state.preferredLanAddress === 'string' ? state.preferredLanAddress : '',
    manualLanUrl: typeof state.manualLanUrl === 'string' ? state.manualLanUrl.trim().replace(/\/+$/, '') : '',
    manualIpv6Url: typeof state.manualIpv6Url === 'string' ? state.manualIpv6Url.trim().replace(/\/+$/, '') : '',
    manualIpv4Url: typeof state.manualIpv4Url === 'string' ? state.manualIpv4Url.trim().replace(/\/+$/, '') : '',
    manualTcpUrl: typeof state.manualTcpUrl === 'string' ? state.manualTcpUrl.trim().replace(/\/+$/, '') : '',
    localFrpcPath: typeof state.localFrpcPath === 'string' ? state.localFrpcPath.trim() : '',
    localCloudflaredPath: typeof state.localCloudflaredPath === 'string' ? state.localCloudflaredPath.trim() : '',
    // 运行时写入的 Cloudflare 隧道地址；缺失时按空串（还没起 / 没拿到）。
    cloudflareUrl: typeof state.cloudflareUrl === 'string' ? state.cloudflareUrl : '',
    // Cloudflare 命名隧道的固定公网地址；缺失按空串（没配 / 没连上）。与 cloudflareUrl 同口径。
    cloudflareNamedUrl: typeof state.cloudflareNamedUrl === 'string' ? state.cloudflareNamedUrl : '',
    // 运行时线路清单：读盘/写入都过同一层归一，坏值退化成空表（不阻断其它配置）。
    customRoutes: customRoutesOf(state.customRoutes),
    pairingAllowedUrls: Array.isArray(state.pairingAllowedUrls)
      ? state.pairingAllowedUrls.filter((url) => typeof url === 'string' && url.length <= 300)
      : [],
    activityLogFile: typeof state.activityLogFile === 'string' && state.activityLogFile.length <= 500 ? state.activityLogFile : '',
    agyTranslationEnabled: state.agyTranslationEnabled === true,
    // 公用中转保底开关：缺项 / 坏值按开，只有显式 false 算关。
    publicRelayFallback: state.publicRelayFallback !== false,
    // 总控入口：缺项 / 坏值按空（关闭），末尾斜杠去掉；空串就是「不连」。
    controlUrl: typeof state.controlUrl === 'string' ? state.controlUrl.trim().replace(/\/+$/, '') : '',
    // 独立推送服务：入口末尾斜杠去掉；两把 key 只 trim，不做别的加工（它们是随机串）。
    pushUrl: typeof state.pushUrl === 'string' ? state.pushUrl.trim().replace(/\/+$/, '') : '',
    pushSendKey: typeof state.pushSendKey === 'string' ? state.pushSendKey.trim() : '',
    pushRegisterKey: typeof state.pushRegisterKey === 'string' ? state.pushRegisterKey.trim() : '',
    pushSecret: typeof state.pushSecret === 'string' ? state.pushSecret.trim() : '',
    // 公用中转保底线路：坏值按「没连上」兜底，能力只认 text；缺项回空（休眠）。
    publicRelayUrl: typeof state.publicRelayUrl === 'string' ? state.publicRelayUrl : '',
    publicRelayConnected: state.publicRelayConnected === true,
    publicRelayConnectedAt: Number.isFinite(state.publicRelayConnectedAt) && state.publicRelayConnectedAt > 0 ? state.publicRelayConnectedAt : 0,
    publicRelayId: typeof state.publicRelayId === 'string' ? state.publicRelayId : '',
    publicRelayCapabilities: Array.isArray(state.publicRelayCapabilities)
      ? state.publicRelayCapabilities.filter((c) => c === 'text')
      : [],
    // 插件自己读到的 ZeroNews 隧道地址；缺失按空串（没装 / 没起 / 没建隧道）。
    zeroNewsUrl: typeof state.zeroNewsUrl === 'string' ? state.zeroNewsUrl : '',
    zeroNewsEnabled: state.zeroNewsEnabled === true,
    zeroNewsAutoMaintain: state.zeroNewsAutoMaintain !== false,
    // 账户 token 写过没有：决定面板还显不显示粘贴框；不涉及凭据本身。
    zeroNewsBound: state.zeroNewsBound === true,
    zeroNewsClientId: typeof state.zeroNewsClientId === 'string' ? state.zeroNewsClientId : '',
    zeroNewsNode: typeof state.zeroNewsNode === 'string' ? state.zeroNewsNode : '',
    // FRP 隧道地址：运行时写入的独立线路，空 = 没在跑 / 没分到地址。
    frpUrl: typeof state.frpUrl === 'string' ? state.frpUrl : '',
    // 用户手填的节点小宝线路地址；同样按空串兜底（没接这条线路）。
    jdxbUrl: typeof state.jdxbUrl === 'string' ? state.jdxbUrl.trim() : '',
  }
}

module.exports = { RemoteControlSettingsSchema, configOf, customRoutesOf };
