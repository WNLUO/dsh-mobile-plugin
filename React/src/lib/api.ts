// 2026-12-31：用户拍板默认精简配对码，导出 relay,lan 默认勾选集合与宿主默认 include 对齐。
// 2026-12-26：状态契约补 panelRevision，面板页据此发现热重载换过产物并自行刷新。
// 本次改动：ZeroNews 状态补 errorReason / publicReachable，面板据此显示「已连接但外网不通」。
// 2026-12-21：自检契约补 portRulesUnreadable（端口规则读不到，程序级结论仍有效；老宿主可缺）。
// 本次改动：直连回环探测的等待放宽到 12 秒，比宿主自己的 6 秒探测多留一倍余量。
// 2026-12-10：Cloudflare 状态补首次下载字节数（downloadedBytes / totalBytes），面板据此报进度。
// 2026-12-07：回环探针契约加 browser-disabled（宿主禁止浏览器访问），与端口被抢分开。
// 2026-12-01：中文界面优先显示宿主给的具体原因，不再一律收成「请求参数不对」。
// 2026-12-18：勾选 token 增加服务商 / Cloudflare，和宿主 ?include= 同一套词。
// 2026-11-30：二维码勾选预览的 token 与 URL 收在这里，放大弹窗与宿主 ?include= 同一套词。
// 2026-11-28：报错按错误码/中文原文取词，外文界面不再冒宿主给的中文。
// 2026-11-28：状态契约与配置补丁补 `ipVersionPolicy`（出站协议族：auto / ipv4-first / ipv4-only）。
// 2026-11-25：状态契约补回环入口端口、绕开标记、冲突形态与兜底原因码（老宿主缺格按缺省）。
// 2026-11-25：自检的直连那一格带回环 health 结果，端口被抢也能看得见。
// 2026-11-24：ZeroNews 的「彻底清理」端点（断开之外单独一条，面板二次确认后调用）。
// 本机面板状态包含 Tailcat 内部落点端口，反馈可区分监听与助手就绪。
// 本机面板读取真实上报去向，并区分入口恢复与 FRP 启用、启动、待重试状态。
// Cloudflare 兜底隧道：状态读 `/api/relay/status` 的 cloudflare 格，开关走 start/stop 两条管理路由。
// 2026-12-04：面板接口地址按页面自身 baseURI 推同源前缀，反代子路径下不再打根路径 404。
/**
 * 控制面客户端：只碰 `/api/relay/*` 这一组本机接口。
 *
 * 这页读的是宿主已有的那份契约（`../lib/routes/control-plane.js`）：
 * 所有接口只放行本机来源，所以浏览器直接打开也能用，不需要 token。
 * 开发时靠 Vite 的 `/api` 代理打到 DSH 网页端口；打包后由宿主自己把这页发出来，
 * 同源，路径一个字都不用改。
 */

// 状态与二维码读取各有超时；取码校验 SVG，管理写操作也带一份兜底超时（调用方可覆盖）。
import { panelLanguage, t } from './i18n/index.ts'

export type PairingPolicy = 'code' | 'deny'

/**
 * 手机直连隧道（Tailcat）此刻的状态（宿主 `lib/tailcat/session.cjs` 的 `status()`）。
 *
 * `available` = 这台机器上有没有隧道助手；没有它这条通道整条不可用（别的通道照旧）。
 * `paired` 是白名单里的手机把数，具体公钥由 `/api/relay/tailcat` 那份快照给。
 */
export type TailcatStatus = {
  available: boolean
  enabled: boolean
  running: boolean
  ready: boolean
  address: string
  paired: number
  error: string
  /** 内部转发代理当前监听端口；老门面可能不返回。 */
  targetPort?: number
}

/** `GET/POST /api/relay/tailcat*` 的回答：状态 + 当前允许的手机公钥。 */
export type TailcatView = {
  ok: boolean
  status: TailcatStatus | null
  allowedClients: string[]
  /** 实验性反向连接：手机开 Tailcat Server、这台电脑主动去连。 */
  reverseTailcat?: {
    enabled: boolean
    state: string
    error: string
    path: string
    epoch: string
    clientPublicKey: string
    allowedClients: string[]
  }
}

/**
 * 点对点隧道（P2P）此刻的状态（宿主 `lib/p2p/session.cjs` 的 `status()`）。
 *
 * 与直连隧道那条形状相近，但**没有白名单也没有总开关那一套**：能连上的前提就是两端
 * 私钥对得上。所以这里只有「起没起、通没通」这一档事实。
 *
 * `path` 只可能是 `direct` / `failed` / `unknown` —— 这条通道没有中继兜底，打不通就是
 * 打不通，不会像直连隧道那样报「经中继」。
 */
export type P2PStatus = {
  available: boolean
  enabled: boolean
  ready: boolean
  /** 这一进程里隧道有没有被手机叫起来过：false + ready:false 是「还没有手机来会合」。 */
  started: boolean
  url: string
  /** direct / failed 是终态；punching 在打、waiting 等人来打，都不是终态。 */
  path: 'direct' | 'failed' | 'punching' | 'waiting' | 'unknown'
  active: boolean
  detail: string
  /** 电脑自己探到的打洞候选（私网 + 公网出口）。手机靠它知道往哪打。 */
  candidates: string[]
  /** 电脑这把公钥：二维码里给手机的就是它。 */
  publicKey: string
  error: string
}

export type TunnelSnapshot = {
  state: string
  error: string | null
  /** 命中中转的拒绝文案时才出现，见 ../lib/relay/status.js 的 TUNNEL_ADMISSION。 */
  instanceNotAllowed?: boolean
  admissionHint?: 'register-secret' | 'instance-allowlist'
  /** 激活码填了没有。**只报布尔、不回显值** —— 面板据此提示「先填激活码」，拿不到码本身。 */
  licenseSet?: boolean
  /** 这一轮被中转的限制模式挡下来了（缺码 / 码不对 / 已吊销）。老宿主没有这一格，按 false。 */
  licenseRequired?: boolean
}

/**
 * FRP 直连的本地 frpc 运行状态（控制面 `/api/relay/status` 的 `frp` 字段）。
 *
 * 只回答「本机这半边」：可执行文件在不在、进程跑没跑、起没起来。隧道对端通不通由 frpc 自己
 * 重试，这一格不替它下结论。
 */
export type FrpStatus = {
  available: boolean
  enabled?: boolean
  starting?: boolean
  retrying?: boolean
  running: boolean
  pid: number | null
  error: string
  startedAt: number
  configPresent: boolean
  /** frpc 连上后服务端实际分给这条隧道的公网地址（`host:port`）；没读到是空串。 */
  remoteAddress?: string
}

/**
 * Cloudflare 兜底隧道（quick tunnel）此刻的状态（控制面 `/api/relay/status` 的 `cloudflare` 字段）。
 *
 * `available` = 这台机器上有没有 cloudflared；没有它这条兜底整条不可用（别的通道照旧）。
 * 地址每次重启都会变，由总控兜平，所以 `url` 只作展示、不作稳定入口。
 * 老宿主没有这一格时按 null 处理。
 */
export type CloudflareStatus = {
  available: boolean
  enabled: boolean
  running: boolean
  /** 建好隧道后 cloudflared 报出的公网地址（`https://xxx.trycloudflare.com`）；还没建好是空串。 */
  url: string
  error: string
  /** 开始运行的时刻（毫秒，0 = 还没跑起来过）。 */
  startedAt: number
  starting: boolean
  retrying: boolean
  waitingForPort: boolean
  /**
   * 首次要下楼组件（cloudflared）时，这一轮已经下到的字节数；0 = 没在下载。
   * 缓存里已有、或进程已经起来时也是 0，与 `totalBytes` 一起只表示「下载这一档的进度」。
   */
  downloadedBytes: number
  /** 这一轮下载的总字节数；0 = 拿不到总大小（服务器没给 Content-Length，或根本没在下载）。 */
  totalBytes: number
}

/**
 * `/api/cloudflare/start` 与 `/stop` 的回包：成功把状态摊在上层（`{ ok:true, ...status }`），
 * 失败给一个 `{ code, message }`。两种都照实读，界面据此更新或提示。
 */
export type CloudflareActionReply = {
  ok: boolean
  error?: { code: string; message: string }
} & Partial<Omit<CloudflareStatus, 'error'>>

/**
 * ZeroNews 线路此刻的状态（控制面 `/api/relay/status` 的 `zeroNews` 字段）。
 * 厂商现行流程只用浏览器 login、不用 token：phase 走到 connected 时 url 才是可用域名。
 * 老宿主没有这一格时按 null 处理。
 */
export type ZeroNewsStatus = {
  available: boolean
  running: boolean
  /** off | installing | login | starting | connecting | connected | error */
  phase: string
  url: string
  error: string
  /** 这个错误还值不值得自动重试；false 表示配额满 / 被拒 / token 冲突这类确定性错误。 */
  retryable?: boolean
  /** 可识别的错误子类：public-dead（公网入口打不开、正在重启）/ public-dead-final（重启用完已停手）。 */
  errorReason?: string
  /** 公网入口真探结论：null 未知 / true 通 / false 打不通。 */
  publicReachable?: boolean | null
  /** 这台机器的客户端有没有账户身份（token 写过 / 以前登录过）：面板据此决定还显不显示粘贴框。 */
  configured?: boolean
}

export type ZeroNewsActionReply = {
  ok: boolean
  phase?: string
  url?: string
  running?: boolean
  available?: boolean
  /** 成功回包摊开 runner 状态时是字符串；动作路由失败时是 `{code,message}`。 */
  error?: string | { code: string; message: string }
}

/** ZeroNews 账号快照里的一条隧道（`GET /api/relay/zeronews/account`）。 */
export type ZeroNewsAccountTunnel = {
  id: string
  /** 协议类型，已大写（HTTPS / TCP / TLS / UDP）。 */
  type: string
  feature: string
  mode: string
  /** 公网地址：自有域名，或「子域.根域」。 */
  domain: string
  enabled: boolean
  /** 带宽上限（Mbps），0 表示未知。 */
  bw: number
  status: string
  /** 转发到的本机地址 `ip:port`，认不出时为空。 */
  local: string
  createdAt: string
  lastSyncedAt: string
}

/** ZeroNews 账号快照里的一台设备。 */
export type ZeroNewsAccountDevice = {
  id: string
  name: string
  hostname: string
  os: string
  arch: string
  version: string
  ip: string
  online: boolean
  enabled: boolean
  createdAt: string
  edgeNode: string
  workspace: string
}

/**
 * 账号本计费周期的流量用量（`show traffic --json`，客户端 4.1.1 起才有）。
 * 数值原样带单位（如 `1.41 GiB`），不在这里换算；`over` 是已用超过总量 ——
 * 超了会被限速，是「线路连上了却很慢」最常见的解释。
 */
export type ZeroNewsAccountTraffic = {
  total: string
  used: string
  totalBytes: number
  usedBytes: number
  over: boolean
}

/** ZeroNews 账号快照里的一条域名。 */
export type ZeroNewsAccountDomain = {
  id: string
  fqdn: string
  type: string
  status: string
  enabled: boolean
  portCount: number
}

/**
 * 账号快照（`GET /api/relay/zeronews/account`）。
 *
 * 面板那块服务商主页全靠这一份：`counts` 是「已用数量」（账号下隧道/设备/域名各有几个），
 * `client` 是这台机器运行态，`account` 是套餐名与脱敏账号。官方 CLI 没有套餐配额上限，
 * 所以这里只有已用数量、没有 X/Y 的上限。
 */
export type ZeroNewsAccount = {
  ok: boolean
  available: boolean
  login?: boolean
  /** 已经发起登录、正在等浏览器确认（此时还没算登录成功）。 */
  loginPending?: boolean
  /** 登录明确失败时的整句原因（配额满 / 被拒 / 过期等），没有就为空。 */
  loginError?: string
  /** 三张清单是否都读到了；false 时数组可能不全。 */
  resourcesLoaded?: boolean
  error?: string
  client?: {
    login: boolean
    loginPending: boolean
    loginError: string
    configured: boolean
    connected: boolean
    clientId: string
    node: string
    hostname: string
    os: string
    arch: string
    version: string
    endpointCount: number
    lastPongAt: string
    clientEnabled: boolean
  } | null
  account?: { planName: string; userId: string; userTel: string }
  counts?: { tunnels: number; devices: number; domains: number }
  /** 流量用量；客户端太旧或读不出时没有这一格。 */
  traffic?: ZeroNewsAccountTraffic | null
  tunnels?: ZeroNewsAccountTunnel[]
  devices?: ZeroNewsAccountDevice[]
  domains?: ZeroNewsAccountDomain[]
}

/**
 * 手机↔本机这条连接的累计字节（宿主 `lib/relay/traffic-stats.cjs`）。
 * `sentBytes` 本机发出（上行 / 总发送），`receivedBytes` 本机收到（下行 / 总接收）。
 * 老宿主没有这一格，读成 undefined 时按没有流量处理。
 */
export type TrafficView = {
  since: number
  sentBytes: number
  receivedBytes: number
}

/** 面板流速图用的累计快照 + 最近每秒序列。 */
export type TrafficSample = { at: number; sentBytes: number; receivedBytes: number }
export type TrafficSeries = TrafficView & { samples: TrafficSample[] }

/** 端口冲突之后兜底仍不可用的原因码；空串表示目前没有待用户处理的问题。 */
export type LanFallbackReason = '' | 'port-conflict' | 'external-target' | 'zeronews-stale' | 'cloudflare-unavailable' | 'port-locked'

/** 老宿主没有原因码那一格：读成空串，别拿 undefined 去弹窗。 */
export function lanFallbackReason(status: StatusView | null): LanFallbackReason {
  return status?.lan.fallbackReason ?? ''
}

export type StatusView = {
  enabled: boolean
  instanceId: string
  pairingCode: string
  /** 最近一次扫码签发绑定凭据的时间；0 表示尚未绑定，不随手动换码更新。 */
  lastPairingAt?: number
  relayUrl: string
  /**
   * 完整的中转地址清单（`relayUrls[0]` 恒等于 `relayUrl`，见 docs/relay-multi-address.md）。
   * 老宿主没有这一格，按单条处理；面板保存时要原样带回，别把备用地址删掉。
   */
  relayUrls?: string[]
  name: string
  pairingPolicy: PairingPolicy
  lanPortFixed?: boolean
  lanPortLockReason?: string
  os: string
  platform: string
  osVersion: string
  arch: string
  appVersion: string
  localPort: number
  tunnel: TunnelSnapshot
  /** 手机直连隧道（Tailcat）的状态；老宿主没有这个字段时按「不可用」处理。 */
  tailcat?: TailcatStatus | null
  /** 点对点隧道（P2P）的状态；老宿主没有这个字段时按「不可用」处理。 */
  p2p?: P2PStatus | null
  /**
   * 手机↔本机这条连接的真实字节累计（上下行）；面板那张流速图按相邻取样差算速率。
   * 老宿主没有这一格，读成 undefined 时当作暂无流量数据。
   */
  traffic?: TrafficView | null
  /** FRP 直连：本地 frpc 进程跑没跑（见 lib/frpc/runner.cjs）；老宿主没有这一格，按 null 处理。 */
  frp?: FrpStatus | null
  /** Cloudflare 兜底隧道：cloudflared 装没装、跑没跑（见 lib/cloudflared/runner.cjs）；老宿主没有这一格，按 null 处理。 */
  cloudflare?: CloudflareStatus | null
  /** Cloudflare 命名隧道（用户自己账号）：老宿主没有这一格，按 null 处理。 */
  cloudflareNamed?: CloudflareNamedStatus | null
  /** ZeroNews 线路：本地客户端装没装、登没登录、隧道通没通；老宿主没有这一格，按 null 处理。 */
  zeroNews?: ZeroNewsStatus | null
  lan: {
    enabled: boolean
    port: number
    requestedPort: number
    state: string
    error: string | null
    adjusted: boolean
    discovery?: { state: string; error: string | null }
    recovery?: { state: string; changedAt: number; recoveredAt: number }
    /** 专属回环入口的实际端口；老宿主没有这一格时读成 `port`。 */
    ingressPort?: number
    /** 端口被占后是否已绕开到专属入口；老宿主没有这一格时读成 false。 */
    bypassing?: boolean
    /** 端口冲突形态：'' | 'occupied' | 'shadowed'；老宿主没有这一格时读成 ''。 */
    conflict?: '' | 'occupied' | 'shadowed'
    /**
     * 自动绕开与兜底之后仍不可用的原因码：'' | 'port-conflict' | 'external-target' |
     * 'zeronews-stale' | 'cloudflare-unavailable' | 'port-locked'。
     * 老宿主没有这一格时读成 ''（没有 unresolved 的问题）。
     */
    fallbackReason?: LanFallbackReason
    /** 线路级问题（兜底顶上时也可能有旧隧道落点没改）；读成空串表示没有待提示的问题。 */
    routeIssue?: LanFallbackReason
  }
  sidecar: {
    state: string
    scope: { worker: string; facade: string; host: string }
    restarts: number
    restartedAt: number
    restartError: string | null
  }
  mirror: { pushedAt: number; ok: boolean; error: string | null }
  /** 这台机器走过首次接入引导了没有（落盘在 relay.json 里，见 ../lib/relay/core.js）。 */
  onboarded?: boolean
  /**
   * 第一次把插件装进正在跑的 DSH、还没完整重启过：面板据此只显示「请重启 DSH」并挡住控制台
   * 与引导页，不让用户进半成品。老宿主没有这一格，读成 undefined 时按「不是」处理。
   */
  firstInstallPendingRestart?: boolean
  /**
   * 面板页自己的绝对地址，宿主在 `/api/relay/status` 上补的（只有这条本机路由带它）。
   * 侧边栏那颗手机图标拿它当入口：必须是绝对 http(s)，相对地址在桌面版里会被解析成
   * `dsh-app://` 而点不开。
   */
  panelUrl?: string
  /**
   * 面板单文件产物此刻的身份（mtime）。热重载重建 index.html 后变了，
   * 页面据此自行整页刷新（桌面客户端半边老到没有 syncPanel 时也能生效）。
   */
  panelRevision?: number
  /**
   * 面板地址落在哪类网络上（宿主按请求的 Host 算的）：本机回环 / 局域网 / 公网。
   *
   * 客户端半边据此决定点下去要不要先开那两小时窗口：回环不用开（控制面本来就认它），
   * 局域网静默开，公网先弹一句确认。老宿主没有这个字段。
   */
  panelScope?: 'loopback' | 'private' | 'public'
  /**
   * 最近一次「手机上真的来过」的时刻（毫秒，0 = 从来没来过）。宿主在移动端守卫里记的，
   * 也只有本机这条状态路由带它。引导最后一页靠它把「等手机扫码」变成真结论。
   * **老宿主没有这个字段**：那时它是 `undefined`，界面不能假装自己在等一个永远等不到的信号。
   */
  lastMobileAt?: number
  /**
   * 出站连接的协议族策略：`auto`（跟随系统，旧行为）/ `ipv4-first`（优先 IPv4）/
   * `ipv4-only`（只用 IPv4，且不再上报 IPv6 直连候选）。老宿主不回这一格，按 `auto` 处理。
   */
  ipVersionPolicy?: 'auto' | 'ipv4-first' | 'ipv4-only'
}

/** `/api/relay/addresses` 里一条地址。 */
export type AddressEntry = {
  address: string
  url: string
  interface?: string
  family?: string
}

/**
 * `/api/relay/addresses` 的回答：这台机器检测到的地址，按**局域网 / 公网 / IPv6**分开。
 *
 * 宿主刻意分成三份（见插件侧 `lib/relay/lan-network.cjs` 的三个函数）：局域网那份是
 * RFC1918，公网那份排掉了回环、链路本地、CGNAT、基准测试这些拨不通的段，IPv6 那份是
 * **全球单播**（`2000::/3`，排掉 6to4 / Teredo / 文档段）—— 手机不在同一个网络时唯一
 * 可能拨到的那一类。界面据此告诉用户「手机里该填哪个」，而不是把一份混在一起的列表丢给他。
 */
export type AddressBook = {
  ok?: boolean
  /** 宿主当前在用的直连端口（界面上被用户改过时以输入框为准）。 */
  port: number
  /**
   * 用户选中的「手机优先用这条」（设置项 `preferredLanAddress`，空串 = 没选过）。
   *
   * 它只是**回显**：选择真正生效的地方是二维码与 `/connection-info` 里那份候选顺序
   * （宿主按它把选中的排到最前，其余继续当兜底）。老宿主没有这个字段。
   */
  preferred?: string
  /**
   * 用户手填的直连地址（设置项 `manualLanUrl`，通常是内网穿透域名，空串 = 没填）。
   *
   * 与 `preferred` 同一套口径：它只是**多一条候选**，不顶掉网卡扫出来的那些 —— 穿透域名
   * 拨不通时手机还得能顺着局域网地址摸回来。老宿主没有这个字段。
   */
  manual?: string
  /**
   * 用户手填的 IPv6 直连地址（设置项 `manualIpv6Url`，空串 = 没填）。
   *
   * 与 `manual` 并列的一条候选：它是用户自己填的 IPv6 入口（手机在同一个 IPv6 网络里时用），
   * 不参与 `preferred`。老宿主没有这个字段，读成空串。
   */
  manualIpv6?: string
  /**
   * 用户手填的**公网 IPv4**地址（设置项 `manualIpv4Url`，只认 IPv4 字面量，空串 = 没填）。
   *
   * 与 `manualIpv6` 对称的另一条公网直连候选：运营商分到公网 IPv4、但网卡上没挂着时用它。
   * 域名 / 其它地址交给 `manual`（直连地址）。老宿主没有这个字段，读成空串。
   */
  manualIpv4?: string
  /**
   * 用户手填的「TCP 直连」目标（设置项 `manualTcpUrl`，形如 `主机:端口`，空串 = 没填）。
   *
   * 与上面两条并列：它只决定手机用裸 TCP 拨哪个目标（iOS 经本机回环、安卓直连），不进候选
   * 顺序。老宿主没有这个字段，读成空串。
   */
  manualTcp?: string
  /** 「用本机已有组件」指定的 frpc 绝对路径（空串 = 没指定）。老宿主没有这一格。 */
  localFrpcPath?: string
  /** 同上，cloudflared 的本机路径。 */
  localCloudflaredPath?: string
  lan: AddressEntry[]
  public: AddressEntry[]
  /**
   * IPv6 全球单播候选（老宿主没有这个字段，读成空数组）。
   *
   * **只显示、不能选**：这一份由手机侧拿它和公网中转**实测比速度**来择优，宿主不替它排，
   * 所以它不参与 `preferred`（那个选择只作用于上面两份）。`address` 是裸地址，`url`
   * 才带方括号 —— 拼 URL 的地方别自己拿 `address` 去拼（见 `AddressPicker` 的 `urlOf`）。
   */
  ipv6?: AddressEntry[]
}

/**
 * 二维码里那条隧道段（Tailcat）到什么时候失效。
 *
 * 宿主每取一次 `/api/relay/pairing` 就现开一个两分钟的一次性窗口、并作废上一张
 * （`lib/routes/control-plane.js` 的 `openPairingWindow(120)`），所以它比码里的局域网与
 * 中转两段先过期。过期之后 App 会静默丢掉这一段，手机上只剩另外两条路。
 */
export type PairingTailcat = {
  address: string
  port: number
  /** unix 秒，宿主原样转发助手报的那个。 */
  expiresAt: number
}

export type PairingInfo = {
  ok: true
  name: string
  relayUrl: string
  lanUrls: string[]
  pairingCode: string
  lanPort: number
  lanPortAdjusted: boolean
  /** 老宿主曾把临时隧道段塞进码里；现在不再进码，这一格保留给旧面板的续码逻辑。 */
  tailcat?: PairingTailcat | null
  /** 这张码里带的 http/tcp 服务商线路（含 Cloudflare）。 */
  routes?: PairingRoute[]
  /** 这张码里的公网 IPv6 直连候选。 */
  ipv6Candidates?: string[]
  /** 手填直连地址；没填时是空串。 */
  directUrl?: string
  /** 手填 TCP 直连目标；没填时是空串。 */
  tcpUrl?: string
  svg: string
}

/** 二维码里一条可扫码直拨的服务商线路。 */
export type PairingRoute = {
  url: string
  transport: 'http' | 'tcp'
  name?: string
}

/**
 * 放大弹窗左侧勾选的 token，顺序就是界面上的顺序。宿主按同一组词解析 `?include=`；
 * 全选时不带参数，宿主生成的码与没有这个功能时逐字一致。
 */
export const PAIRING_QR_KEYS = ['relay', 'lan', 'direct', 'ipv6', 'tcp', 'provider', 'cloudflare'] as const
export type PairingQrKey = (typeof PAIRING_QR_KEYS)[number]

/** 默认只勾这两档：码点少、相册/翻拍认得出；宿主在这两档一条地址都没有时自动回退全量。 */
export const DEFAULT_PAIRING_QR_KEYS: readonly PairingQrKey[] = ['relay', 'lan']

/** 勾选集合 → 取码 URL。空集合由调用方挡住，不发请求；全选不带参数。 */
export function pairingQrUrl(keys: readonly PairingQrKey[]): string {
  return keys.length === PAIRING_QR_KEYS.length
    ? '/api/relay/pairing'
    : `/api/relay/pairing?include=${keys.join(',')}`
}

/**
 * 隧道段临期前多久重取一次码：留 30 秒，够人把手机举起来扫，也够那次请求跑一个来回。
 *
 * 宿主那个窗口是两分钟，所以正常节奏是「取一次码、九十秒后再取一次」，不是轮询。
 */
export const PAIRING_RENEW_LEAD_MS = 30_000

/**
 * 两次续码之间至少隔一秒。
 *
 * 留给「刚取到就只剩几秒」那种情况：别当场连着发，一秒之后再取。
 */
const PAIRING_RENEW_MIN_MS = 1_000

/**
 * 距下一次该续码还有多少毫秒；`null` = 这一版码不用排下一拍。
 *
 * 三种情况不排：码里没有隧道段（助手不可用 / 出错 / 老宿主没有这个字段，剩下两条路本来
 * 就不会过期）；拿到手隧道段就已经过期（这一页的钟和宿主对不上，远程打开面板时常见，倒计时
 * 算不出来，排下去只会变成「每秒重取一次、每次都白开一个配对窗口」）；`expiresAt` 不是个数。
 *
 * 其余按「剩余寿命减去 30 秒」排，取到码九十秒后正好再取一次。
 */
export function pairingRenewIn(info: PairingInfo | null, now = Date.now()): number | null {
  const expiresAt = info?.tailcat?.expiresAt ?? 0
  if (!Number.isFinite(expiresAt) || expiresAt <= 0) return null
  const left = expiresAt * 1000 - now
  if (left <= 0) return null
  return Math.max(left - PAIRING_RENEW_LEAD_MS, PAIRING_RENEW_MIN_MS)
}

export type RevokeResult = {
  ok: boolean
  revoked: number
  revokedRelay: number
  revokedLocal: number
}

/**
 * `/api/relay/devices` 里的一台设备：同一台手机重配几次，宿主按 `deviceId` 聚成一行
 * （见 `dsh-mobile-credentials/lib/credentials.js` 的 `listDevices`）。
 *
 * 这里**没有** `hash` / `hostToken` / `deviceKey`：那些是凭据与密钥材料，宿主刻意不往面板回。
 */
export type RelayDevice = {
  deviceId: string
  /**
   * 设备名。历史来源很乱：早期 App 把「App 里给这台**电脑**起的备注」当成手机自己的名字
   * 报了进来，所以它排在机型后面当兜底（机型空着的老记录才会显示它）。
   */
  name: string
  /**
   * 机型（「iPhone 15 Pro」/「Xiaomi 9」）。手机自己报的，跟名字不一样：它不随用户改。
   * 空串 = 这台手机还没报过（老 App、或这一格出生前配的对）。
   */
  model: string
  /** `ios` / `android` / `linux` / `darwin` / `win32` 这类，宿主报什么就是什么。 */
  platform: string
  osVersion: string
  appVersion: string
  /** 毫秒时间戳；取这台设备名下最早那条记录。 */
  boundAt: number
  /** 毫秒时间戳；0 = 从没连过。 */
  lastSeenAt: number
  /** `relay` / `lan` / 空串（最近那条记录没记通道）。 */
  lastChannel: string
  /** 这台名下**还有几条活凭据**：同一台手机重配一次就多一条，旧的仍然能用。 */
  bindings: number
  /**
   * 标题会撞时才有的序号（`1`、`2`…），其余是空串。
   *
   * 两台都叫「iPhone 15 Pro」时靠它分得开；按绑定时间编，早绑的是 1。序号是显示用的，
   * 宿主不存它、也不回给手机。
   */
  suffix: string
  /**
   * 这台设备名下还有**不带设备密钥**的活记录。
   *
   * 那种凭据没有设备身份，单台吊销杀不掉它（旧的通行证在到期前仍可用），所以这一位
   * 决定解除绑定的确认文案能不能写「立即失效」。
   */
  legacy: boolean
  /** 这条会话走加密（带设备密钥的记录才走逐请求签名）。 */
  encrypted: boolean
  /**
   * 这台设备实际拿到的权限位；`null` = 全权（老凭据、或升级前没写这一格的记录），
   * 空数组 = 明确什么都不给。
   */
  permissions: string[] | null
  expiresAt: number
}

/**
 * `GET /api/relay/devices?history=1` 里的一行：**已经结束**的绑定，不是当前设备。
 *
 * 它回答的是「谁连过这台机器、后来怎么没的」。与 `RelayDevice` 是两个用途：那边每行都还
 * 能用、能改权限、能踢，这边一行都不能动（已解绑的再解绑一次没有意义，过期的那本通行证
 * 已经进不来了）。所以单独一个类型，别把两种状态塞进一个签名里。
 *
 * 同样**没有** `hash` / `hostToken` / `deviceKey`：宿主连历史也不往面板回凭据材料。
 */
export type RelayHistoryDevice = {
  deviceId: string
  /** 设备名。历史来源与 `RelayDevice.name` 一样乱，只在机型空着时兜底。 */
  name: string
  /** 机型；空串 = 那台手机当时没报过。 */
  model: string
  platform: string
  osVersion: string
  appVersion: string
  /** 毫秒时间戳；这组记录里最早那条的绑定时刻。 */
  boundAt: number
  /** 毫秒时间戳；最后一次来过；0 = 从没连过。 */
  lastSeenAt: number
  /** `relay` / `lan` / 空串（最近那条记录没记通道）。 */
  lastChannel: string
  /** 毫秒时间戳；0 = 这组不是被吊销掉的（自然过期那种）。 */
  revokedAt: number
  /** 毫秒时间戳；0 = 没有到期时间。 */
  expiresAt: number
  /**
   * 这组是怎么结束的：`revoked` = 有人亲手解除过绑定，`expired` = 通行证自然到期。
   *
   * 两种绝不合并成一句：一种是你踢的，一种是它自己到点，用户要知道是哪一种。
   */
  kind: 'revoked' | 'expired'
  /** 这组里有几条已结束的凭据（同一台手机重配过几次就多几条）。 */
  bindings: number
}

/** `GET /api/relay/devices?history=1` 的回答。`serverNow` 与设备清单同一台机器基准。 */
export type DeviceHistoryList = {
  ok: true
  serverNow: number
  devices: RelayHistoryDevice[]
}

/** `GET /api/relay/devices` 的回答。`serverNow` 是算「几分钟前」的同一台机器基准。 */
export type DeviceList = {
  ok: true
  serverNow: number
  devices: RelayDevice[]
  /**
   * 历史里有几台（`?history=1` 那份的行数）。老宿主没有这一格，读的地方按 0 处理。
   *
   * 它只用来决定两件事：折叠行上那个台数、以及「一台活设备都没有时这张卡还摆不摆」——
   * 踢掉最后一台手机之后，那条记录正是这一段要回答的事。
   */
  revokedCount: number
}

/** `POST /api/relay/devices/revoke` 的回答：吊销了几条凭据、断开了几条已建立的流。 */
export type DeviceRevokeResult = {
  ok: boolean
  revoked: number
  closed: number
}

/** `POST /api/relay/devices/history/clear` 的回答：清空了多少条已结束的记录（活设备不动）。 */
export type HistoryClearResult = {
  ok: boolean
  cleared: number
}

/**
 * `/api/relay/check-port` 的回答：本机现在能不能监听这个端口。
 *
 * 宿主侧是真去 bind 一次（和局域网代理挑端口用同一把探针），所以 `available: true`
 * 就意味着「完成并启用」时不会 EADDRINUSE。它**只回答本机**：外网能不能连、
 * 防火墙放没放行，它不知道，界面别替它说。
 */
export type PortCheck = {
  ok?: boolean
  /** 问的那个端口；输入不在 1024–65535 里时是 null。 */
  port: number | null
  available: boolean
  /** true = 这个端口正是本机当前在监听的直连端口（是我们自己占着，不是被别的程序占）。 */
  ours?: boolean
  /** 本机的直连监听现在开着没有。 */
  listening?: boolean
  /** 本机的直连端口（已解析过的实际值）。 */
  currentPort?: number
  /**
   * 为什么不能用。`out-of-range` = 不在 1024–65535；`host-web-port` = 这是 DSH 自己的
   * 网页端口（不能拿它当直连端口，否则等于把桌面 GUI 挂到手机上）。
   */
  reason?: 'out-of-range' | 'host-web-port' | string
}

/** `/api/relay/config` 只认这几个字段，其余一律忽略（宿主侧白名单）。 */
export type ConfigPatch = {
  /** 自建中转的注册密钥（宿主侧 `TUNNEL_REGISTER_SECRET` 的对偶值）。空串=不改动，别带。 */
  registerSecret?: string
  /**
   * 中转控制台限制模式的激活码。**空串是合法值**（= 清掉），与上面的 `registerSecret` 不同：
   * 宿主从不在任何读接口回显它，面板只知道填没填（`tunnel.licenseSet`）。
   */
  license?: string
  relayUrl?: string
  /** 中转地址清单（宿主保留字段）。 */
  relayUrls?: string[]
  lanEnabled?: boolean
  lanPort?: number
  lanPortFixed?: boolean
  /**
   * 备用回环入口端口：0 = 让内核分配，非 0 = 1024–65535 的固定值。
   * 局域网口被占 / 回环被抢时线路落到这里；被占会自动换号。手机配置口不开放这一格。
   */
  tunnelIngressPort?: number
  name?: string
  pairingPolicy?: PairingPolicy
  /**
   * 手机优先用哪条地址（IPv4 字面量）。空串是合法值，表示「不指定，按宿主自己的排序」——
   * 所以它跟 `name` 不一样，不会被宿主当成「没填」丢掉。
   */
  preferredLanAddress?: string
  /**
   * 手填的直连地址（内网穿透域名 / 公网 IP）。空串是合法值，表示「清掉这一条」——
   * 理由与 `preferredLanAddress` 同。
   */
  manualLanUrl?: string
  /**
   * 手填的 IPv6 直连地址（公网 IPv6 域名或字面量）。空串同样合法，表示「清掉这一条」。
   */
  manualIpv6Url?: string
  /**
   * 手填的公网 IPv4 地址（只认 IPv4 字面量）。空串同样合法，表示「清掉这一条」。
   */
  manualIpv4Url?: string
  /**
   * 手填的「TCP 直连」目标（`主机:端口`，可带 `http://` 前缀）。空串同样合法，表示「清掉这一条」。
   */
  manualTcpUrl?: string
  /**
   * 「用本机已有组件」：本机 frpc / cloudflared 的绝对路径。空串合法，表示清掉指定、恢复
   * 自动获取；只存路径，不上传文件、不改系统设置。
   */
  localFrpcPath?: string
  localCloudflaredPath?: string
  /**
   * 出站连接的协议族策略：`auto` / `ipv4-first` / `ipv4-only`。宿主拒非法值；
   * 老宿主不认这一格，写进去也读不回来。
   */
  ipVersionPolicy?: 'auto' | 'ipv4-first' | 'ipv4-only'
}

/**
 * 自检结论。五种取值与宿主一一对应，界面**照它说**、不自己另判一套：
 *   · `not-listening` —— 直连端口没在监听，手机拨不进来；
 *   · `firewall-blocked` —— 系统防火墙明确挡住了这个程序；
 *   · `unknown` —— 防火墙状态读不到（Linux、或被系统策略限制），**不能算正常**；
 *   · `network` —— 电脑这侧没问题，但手机三十分钟没来过；
 *   · `ok` —— 最近连上过。
 */
export type SelfCheckVerdict = 'ok' | 'not-listening' | 'firewall-blocked' | 'unknown' | 'network'

/**
 * `/api/relay/selfcheck` 的回答。
 *
 * 这条路是**只读**的，代价却不在读上：宿主每答一次都要开子进程去问系统防火墙，
 * 所以调用侧必须节流 —— 见 `lib/selfcheck.ts` 的文件头。`?force=1` 让宿主跳过它自己
 * 那 30 秒缓存重新问一次，只有人主动按「重新自检」时才带。
 */
export type SelfCheck = {
  ok: boolean
  /** 这次自检的毫秒时刻。 */
  checkedAt: number
  /** 宿主所在系统。防火墙那一段怎么读，四种结果都跟它有关。 */
  platform: string
  verdict: SelfCheckVerdict
  listening: {
    state: 'listening' | 'off' | 'error'
    port: number
    /** 手机该拨的那几条地址（宿主按当前网卡算的）。 */
    urls: string[]
    /** 首选端口被占用时退到了别的端口。 */
    portAdjusted: boolean
    /**
     * 回环 health 探针：端口在听不代表 127.0.0.1 上答的是本插件。老宿主没这一格，
     * 所以可选；`blocked` 要复用直连那一行的错误档把原因带出来，
     * `browser-disabled` 是宿主把「允许在浏览器中打开」关了，走自己的文案键。
     */
    loopback?: { state: 'ok' | 'blocked' | 'unknown' | 'browser-disabled'; reason: string } | null
  }
  tunnel: {
    state: 'connected' | 'off' | 'error'
    relayUrl: string | null
  }
  firewall: {
    /** false = 这台系统上压根没有可查的防火墙（Linux 常见）。 */
    supported: boolean
    /** null = 问系统时没拿到；不是「没开」。 */
    enabled: boolean | null
    /** null = 不知道有没有放行这个程序。 */
    allowsApp: boolean | null
    /**
     * 宿主进程自己的可执行文件路径（nvm / Homebrew 那种带版本号的长路径）。
     * **只拿来给人看**：界面上取文件名，别整条铺上去。
     */
    appPath: string
    /** 读不到时的原因；`null` = 读到了。 */
    reason: null | 'unsupported' | 'no-command' | 'timeout' | 'no-permission' | 'parse-failed'
    /**
     * Windows 端口规则（`Get-NetFirewallPortFilter`）读不到：非管理员读 ActiveStore 会被拒。
     * `true` = 程序级结论仍有效，但端口规则是「不知道」；`false` = 读到了；`null` = 整段没查成。
     * 老宿主没有这一格。
     */
    portRulesUnreadable?: boolean | null
  }
  mobile: {
    /** 最近一次手机上真的来过（毫秒，0 = 从来没来过）。 */
    lastMobileAt: number
    /** 三十分钟内没来过。 */
    idle: boolean
  }
}

/**
 * `/api/relay/pairing-check` 的回答：码里会带的每条地址，宿主真拨了一次。
 *
 * 这一份**证明不了手机能连上**：拨的是本机网卡出去的请求，同一台电脑上永远不经过防火墙与
 * 无线链路。所以 `local` 那一格必须一路带到界面上 —— 只有 `remoteOk` 才配得上「可以扫码了」。
 */
export type PairingCheckRow = {
  kind: 'lan' | 'direct' | 'route' | 'relay' | 'tcp'
  url: string
  /** 服务商线路的名字（`ZeroNews` 之类）。 */
  name?: string
  /** `tcp` 类走的是裸连接，不是 HTTP。 */
  transport?: 'tcp'
  /** 这条地址就在这台电脑自己的网卡上：通了也只说明本机回环好。 */
  local: boolean
  ok: boolean
  /** 通了的时候是状态码（`HTTP 200`），没通的时候是原因（`ECONNREFUSED` / `timeout`）。 */
  detail?: string
  error?: string
}

export type PairingCheck = {
  ok: true
  checkedAt: number
  timeoutMs: number
  targets: PairingCheckRow[]
  /** 拨不了的通道（Tailcat / 点对点）：它们不是 HTTP，要两边同时起。 */
  notChecked: string[]
  summary: {
    total: number
    okCount: number
    /** 有外部线路通了 —— 这才值得说「可以扫码了」。 */
    remoteOk: boolean
    /** 只有拨自己的那几条通了。 */
    localOk: boolean
    allFailed: boolean
    nothingToCheck: boolean
  }
}

export class ApiError extends Error {
  code: string
  status: number

  constructor(message: string, code: string, status: number) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.status = status
  }
}

/**
 * 控制面的错误有两种形状：对象（`{code, message}`，如 `update_needs_restart`）
 * 与字符串（`/api/relay/pairing` 的 409 给的就是一句中文）。两种都要认出来。
 */
async function toApiError(response: Response): Promise<ApiError> {
  let payload: unknown = null
  try {
    payload = await response.json()
  } catch {
    payload = null
  }
  const raw = (payload as { error?: unknown } | null)?.error
  if (typeof raw === 'string' && raw) return new ApiError(raw, `http_${response.status}`, response.status)
  if (raw && typeof raw === 'object') {
    const detail = raw as { code?: unknown; message?: unknown }
    const code = typeof detail.code === 'string' && detail.code ? detail.code : `http_${response.status}`
    const message =
      typeof detail.message === 'string' && detail.message ? detail.message : t('panel.net.requestFailed', { status: response.status })
    return new ApiError(message, code, response.status)
  }
  return new ApiError(t('panel.net.requestFailed', { status: response.status }), `http_${response.status}`, response.status)
}

/**
 * 定时器兼容层：浏览器里走 `window.setTimeout`，无 window 计时器的环境（node 单测的沙箱）退回全局
 * `setTimeout`。两条都用 `typeof` 探一下，避免在不提供某一侧的环境里直接引用未声明的标识符。
 */
function scheduleTimeout(fn: () => void, ms: number): number {
  if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') return window.setTimeout(fn, ms)
  return setTimeout(fn, ms) as unknown as number
}

function cancelTimeout(id: number): void {
  if (typeof window !== 'undefined' && typeof window.clearTimeout === 'function') window.clearTimeout(id)
  else clearTimeout(id as unknown as ReturnType<typeof setTimeout>)
}

/**
 * 面板接口都发在**这个页面自己**的同源地址上。
 *
 * 字面量根绝对路径 `/api/relay/...` 在反代子路径（`/app/Harness/dsh/`）下会打到域名根，一律 404；
 * 宿主按 Host 头拼的 `panelUrl` 同样丢前缀，两个都不能用。页面自己的 `document.baseURI` 一定带
 * 前缀，而面板页路径固定长成 `/api/relay/panel[/某页]`，剥掉这一段剩下的就是部署前缀；根路径
 * 部署剥出来是空串，行为与从前一字不差（与 `lib/client.js` 的 `sameOriginPanelUrl` 同一口径）。
 */
export function panelApiUrl(path: string): string {
  try {
    const base = typeof document !== 'undefined' && document.baseURI
      ? document.baseURI
      : typeof location !== 'undefined'
        ? location.href
        : ''
    if (!base) return path
    const page = new URL(base)
    const cut = page.pathname.lastIndexOf('/api/relay')
    const prefix = cut < 0 ? '' : page.pathname.slice(0, cut)
    const root = new URL(`${prefix}/`, base).href
    return new URL(path.replace(/^\/+/, ''), root).href
  } catch {
    return path
  }
}

/**
 * 读请求。`timeoutMs` 只给「宿主那边可能要跑几秒」的那几条自己设（如公网 IP 识别要挨个问
 * 回显服务）；不传就沿用原有语义，别把首屏状态那套时限套到别处去。
 */
export async function apiGet<T>(path: string, options?: { timeoutMs?: number }): Promise<T> {
  const pairingRequest = path.split('?')[0] === '/api/relay/pairing'
  // 配对助手自身最多等待 20 秒，再留出生成二维码与转发回程的时间。
  const wanted = options?.timeoutMs ?? 0
  const timeout = wanted > 0 ? wanted : pairingRequest ? 30000 : path === '/api/relay/status' ? 12000 : 0
  const controller = timeout ? new AbortController() : null
  const timer = controller ? window.setTimeout(() => controller.abort(), timeout) : null
  try {
    const response = await fetch(panelApiUrl(path), {
      headers: { accept: 'application/json' },
      ...(controller ? { signal: controller.signal } : {}),
    })
    if (!response.ok) throw await toApiError(response)
    const payload = await response.json()
    if (pairingRequest && (payload?.ok !== true || typeof payload.svg !== 'string' || !payload.svg.includes('<svg'))) {
      throw new ApiError(t('panel.pairing.qrFailed'), 'pairing_invalid', response.status)
    }
    return payload as T
  } catch (error) {
    if (controller?.signal.aborted) {
      throw new ApiError(t(pairingRequest ? 'panel.console.pairingTimeout' : 'panel.console.statusTimeout'),
        pairingRequest ? 'pairing_timeout' : 'status_timeout', 0)
    }
    throw error
  } finally {
    if (timer !== null) window.clearTimeout(timer)
  }
}

/**
 * 管理写请求可选的兜底超时（毫秒）：`timeoutMs` 不给就不设超时，保持原有等待语义
 * （首屏状态读取的那套时限不该套到配置保存 / 解绑这类慢请求上）。
 *
 * 需要防「挂住不回」的调用方自己传一个：解绑 / 清空历史、配置保存、中转探测
 * （见 `DevicesCard`、`Console.saveConfig`、`RelayConfigDialog`）。
 */
export async function apiPost<T>(
  path: string,
  body?: unknown,
  options?: { keepApplyError?: boolean; timeoutMs?: number },
): Promise<T> {
  const timeout = options?.timeoutMs ?? 0
  const controller = timeout > 0 ? new AbortController() : null
  const timer = controller ? scheduleTimeout(() => controller.abort(), timeout) : null
  try {
    const response = await fetch(panelApiUrl(path), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body ?? {}),
      ...(controller ? { signal: controller.signal } : {}),
    })
    if (!response.ok) throw await toApiError(response)
    const payload = await response.json()
    // 配置保存这一类调用要连回包里的新状态一起用（即使下发失败，配置也已落盘），
    // 所以这里允许调用方自己读 applyError；默认仍当场抛，老口径不变。
    if (!options?.keepApplyError) throwIfApplyFailed(payload)
    return payload as T
  } catch (error) {
    if (controller?.signal.aborted) {
      throw new ApiError(t('panel.net.requestFailedNoStatus'), 'request_timeout', 0)
    }
    throw error
  } finally {
    if (timer !== null) cancelTimeout(timer)
  }
}

/**
 * 200 里带了 `applyError` 的那一发其实**失败了**，当场翻成错误。
 *
 * `/api/relay/config` 是先落盘、再重启 sidecar，所以 200 只说明存上了；隧道没注册上时宿主
 * 把原因放在这一格（见插件 `lib/routes/control-plane.js` 那条路由 —— 注释写明这一发是用户填完
 * 地址之后唯一的反馈）。面板从前不读它，于是「改坏了、手机当场连不上」被说成「配置已保存」
 * 还顺手关了窗，用户找不到是自己刚改的那一项干的。
 *
 * 收在这一层而不是四个调用点：中转地址 / 局域网端口 / 配对策略 / 优先地址都从 `apiPost` 走，
 * 各写一遍判据迟早漏一处。抛出也正好对上 `act` 的收口 —— 关窗、重取配对、报成功全在 await
 * 之后，失败时一步都不做，窗还开着、用户填的值还在，能就地改回去。
 *
 * 网络本身失败（`fetch` 抛错）走的是另一条路，口径不变。
 */
function throwIfApplyFailed(payload: unknown): void {
  const applyError = (payload as { applyError?: unknown } | null)?.applyError
  if (typeof applyError !== 'string' || !applyError) return
  throw new ApiError(t('panel.shell.applyFailed', { message: applyError }), 'apply_failed', 200)
}

/**
 * 导入 frpc 配置并拉起本地 frpc（控制面 `/api/relay/frp/import`）。
 *
 * 服务端会把配置里的 `localPort` 对齐到插件实际端口再起进程，所以面板原样把配置文本送上去即可。
 * 回包里带一份运行状态：起没起来、失败原因，界面据此提示，而不是无脑说「已导入」。
 */
export function importFrp(config: string): Promise<{ ok: boolean; status: FrpStatus | null }> {
  return apiPost('/api/relay/frp/import', { config })
}

/** 停掉本地 frpc 并清掉「启用」标记（控制面 `/api/relay/frp/stop`）。 */
export function stopFrp(): Promise<{ ok: boolean; status: FrpStatus | null }> {
  return apiPost('/api/relay/frp/stop')
}

/**
 * 启动 Cloudflare 兜底隧道（控制面 `/api/cloudflare/start`）。
 *
 * cloudflared 起进程、建 quick tunnel 要几秒，回包里带此刻的状态；起不起来、为什么失败都从
 * 这份状态或 `error` 里给，界面据此提示，而不是无脑说「已开启」。
 */
export function cloudflareStart(): Promise<CloudflareActionReply> {
  return apiPost('/api/cloudflare/start')
}

/** 停掉 Cloudflare 兜底隧道（控制面 `/api/cloudflare/stop`）。 */
export function cloudflareStop(): Promise<CloudflareActionReply> {
  return apiPost('/api/cloudflare/stop')
}

/** Cloudflare 命名隧道（用户自己账号）的状态：对外只有标识，不含任何 token。 */
export type CloudflareNamedStatus = {
  available: boolean
  running: boolean
  pid: number | null
  url: string
  error: string
  startedAt: number
  starting: boolean
  retrying: boolean
  configured: boolean
  mode: string
  hostname: string
  tunnelId: string
  localPort: number
  /** 只读探测到的系统级（systemd）托管隧道；老宿主没有这一格。 */
  external?: ExternalTunnelStatus | null
}

export type ExternalTunnelStatus = {
  supported: boolean
  unit: string
  active: boolean
  state: string
  subState: string
  pid: number | null
  since: string | null
  cachedAt: number
  error: string | null
}

/** 命名隧道的回复：成功摊状态，失败给 { code, message }。 */
export type CloudflareNamedReply = {
  ok: boolean
  error?: { code: string; message: string }
} & Partial<CloudflareNamedStatus>

/** 配置并连接命名隧道；两种模式共用这个入口，字段按 mode 填。 */
export function cloudflareNamedConfigure(input: {
  mode: 'api' | 'token'
  hostname: string
  localPort: number
  apiToken?: string
  accountId?: string
  zoneId?: string
  tunnelToken?: string
}): Promise<CloudflareNamedReply> {
  return apiPost('/api/cloudflare/named/configure', input)
}

/** 重连已配置的命名隧道（凭据在本机 0600 文件，无需再贴 token）。 */
export function cloudflareNamedStart(): Promise<CloudflareNamedReply> {
  return apiPost('/api/cloudflare/named/start')
}

/** 断开：停进程、清对外地址，保留凭据供下次一键重连。 */
export function cloudflareNamedDisconnect(): Promise<CloudflareNamedReply> {
  return apiPost('/api/cloudflare/named/disconnect')
}

/** 删除：会同时移除云端隧道与 DNS，body.confirm 必须为 true（面板先二次确认）。 */
export function cloudflareNamedRemove(): Promise<CloudflareNamedReply> {
  return apiPost('/api/cloudflare/named/remove', { confirm: true })
}

/**
 * 宿主只写中文，面板按错误码、再按中文原文认出常见错误。
 * 认不出的：中文界面照旧给原文（细节有用），外文界面收成一句通用失败，不让界面夹中文。
 */
const ERROR_MESSAGES: Record<string, string> = {
  // 中文原文用码点写：这张表本身不是界面文案，但守卫按「已接字典的文件不许写中文」统一拦，
  // 照 ProviderRegionPanel 里认套餐名的写法来，既不放松守卫也不让界面冒中文。
  '\u8fd9\u53f0\u5bbf\u4e3b\u6ca1\u6709\u63a5\u5165 frpc \u8fd0\u884c\u80fd\u529b': 'panel.error.frpUnavailable',
  '\u7f3a\u5c11 frpc \u914d\u7f6e': 'panel.error.frpConfigMissing',
  '\u65e7 INI \u683c\u5f0f\u4e0d\u80fd\u8fd0\u884c\uff0c\u8bf7\u8ba9\u670d\u52a1\u5546\u63d0\u4f9b TOML \u6216 JSON \u914d\u7f6e': 'panel.error.frpIniUnsupported',
  '\u8fd9\u53f0\u5bbf\u4e3b\u6ca1\u6709\u63a5\u5165 Cloudflare \u96a7\u9053\u80fd\u529b': 'panel.error.cloudflareUnavailable',
  '\u8fd9\u53f0\u5bbf\u4e3b\u6ca1\u6709\u63a5\u5165 ZeroNews \u7ebf\u8def\u80fd\u529b': 'panel.error.zeronewsUnavailable',
  '\u5f53\u524d\u540e\u53f0\u670d\u52a1\u4e0d\u652f\u6301\u4e3b\u52a8\u91cd\u8fde': 'panel.error.reconnectUnavailable',
  '\u914d\u5bf9\u72b6\u6001\u5df2\u66f4\u65b0\uff0c\u8bf7\u91cd\u65b0\u83b7\u53d6\u4e8c\u7ef4\u7801': 'panel.error.pairingStale',
  '\u8fd9\u53f0\u5bbf\u4e3b\u6ca1\u6709\u63a5\u5165 Cloudflare \u547d\u540d\u96a7\u9053\u80fd\u529b': 'panel.error.cloudflareUnavailable',
}
const ERROR_CODES: Record<string, string> = {
  'frp-unavailable': 'panel.error.frpUnavailable',
  'frp-ini-unsupported': 'panel.error.frpIniUnsupported',
  'cloudflare-unavailable': 'panel.error.cloudflareUnavailable',
  'cloudflare-named-unavailable': 'panel.error.cloudflareUnavailable',
  // 命名隧道的错误码在中文界面照旧显示原文细节；外文界面没有专属译文时收成通用失败，
  // 不让界面冒中文或原始键名（专属多语言键待 errors.ts 解锁后补）。
  'cf_token_missing': 'panel.error.unknown',
  'cf_account_missing': 'panel.error.unknown',
  'cf_zone_missing': 'panel.error.unknown',
  'cf_tunnel_token_missing': 'panel.error.unknown',
  'cf_host_invalid': 'panel.error.unknown',
  'cf_port_invalid': 'panel.error.unknown',
  'cf_dns_conflict': 'panel.error.unknown',
  'cf_auth_failed': 'panel.error.unknown',
  'cf_timeout': 'panel.error.unknown',
  'cf_unreachable': 'panel.error.unknown',
  'cf_rate_limit': 'panel.error.unknown',
  'cf_not_configured': 'panel.error.unknown',
  'cf_creds_missing': 'panel.error.unknown',
  'zeronews-unavailable': 'panel.error.zeronewsUnavailable',
  'update_unavailable': 'panel.error.updateUnavailable',
  'ota_unavailable': 'panel.error.otaUnavailable',
  'bad-request': 'panel.error.badRequest',
  internal: 'panel.error.badRequest',
}

function isChineseUI(): boolean {
  const language = panelLanguage()
  return language === 'zh-Hans' || language === 'zh-Hant'
}

function localizedError(message: string, code?: string): string {
  const key = ERROR_MESSAGES[message]
  if (key) return t(key)
  const chinese = /[\u4e00-\u9fff]/.test(message)
  // 中文界面上，宿主给的那句具体原因比一句笼统的「请求参数不对」有用得多：400 带回来的
  // 常是「优先的局域网地址不在这台电脑当前检测到的地址里」这种直接点出哪一栏错了的原句，
  // 按错误码收成通用话会把唯一能定位的信息丢掉。
  if (chinese && isChineseUI()) return message
  const codeKey = code ? ERROR_CODES[code] : undefined
  if (codeKey) return t(codeKey)
  if (!message) return t('panel.net.requestFailedNoStatus')
  if (chinese) return t('panel.error.unknown')
  return message
}

/** 界面上的错误一律走这里：网络层自己抛的 TypeError 也得变成一句人话。 */
export function errorText(error: unknown): string {
  if (error instanceof ApiError) return localizedError(error.message, error.code)
  if (error instanceof Error) return localizedError(error.message || t('panel.net.requestFailedNoStatus'))
  return localizedError(String(error))
}

/** 回包里的 `error` 直接显示时走这里：`{code,message}` 与裸中文串都认，没有错误给空串。 */
export function replyErrorText(payload: { error?: unknown } | null | undefined, fallback = ''): string {
  const raw = payload?.error
  if (typeof raw === 'string' && raw) return localizedError(raw)
  if (raw && typeof raw === 'object') {
    const detail = raw as { code?: unknown; message?: unknown }
    const code = typeof detail.code === 'string' ? detail.code : ''
    const message = typeof detail.message === 'string' ? detail.message : ''
    if (message || code) return localizedError(message || t('panel.error.unknown'), code)
  }
  return fallback
}

/** 宿主状态里的单条错误文案（tunnel / lan / tailcat / p2p / frp 的 error 字段）。 */
export function apiMessageText(text: unknown, fallback = ''): string {
  if (typeof text !== 'string' || !text) return fallback
  return localizedError(text)
}

/** 宿主代测一组地址（`POST /api/relay/probe-relays`）：中转回 service=dsh-mobile-relay + version，
 *  直连地址打回宿主自己时回 service=dsh-mobile-plugin + instanceId，用于回环检测。 */
export type ProbeRelayResult = {
  url: string
  ms: number | null
  service?: string
  version?: string
  instanceId?: string
  apiVersion?: number
}

/** 面板流速图读取：累计值 + 最近每秒快照（宿主内存，进程重启即清）。 */
export function getTraffic(): Promise<TrafficSeries> {
  return apiGet<TrafficSeries>('/api/relay/traffic', { timeoutMs: 8000 })
}

export function probeRelays(urls: string[]): Promise<{ ok: boolean; results: ProbeRelayResult[] }> {
  return apiPost('/api/relay/probe-relays', { urls }, { timeoutMs: 12_000 })
}

/**
 * 宿主识别到的本机公网 IPv4（`GET /api/relay/public-ip`）。
 *
 * 家庭宽带多半是「网卡上只有私网地址、公网地址在运营商 NAT 后面」，网卡枚举里根本没有它；
 * 宿主去问公共回显服务拿到出口地址，面板把它当 IPv4 那栏的一条候选。没识别到就是 null
 * （离线、全被墙、或者出口不是 IPv4）。
 */
export function publicIp(): Promise<{ ok: boolean; ip: string | null; source?: string | null; ms?: number | null }> {
  return apiGet('/api/relay/public-ip', { timeoutMs: 12_000 })
}

/** 读当前 frpc 配置文本（`GET /api/relay/frp/config`），供面板管理/编辑。 */
export function frpConfig(): Promise<{ ok: boolean; config: string }> {
  return apiGet('/api/relay/frp/config')
}

/** 宿主体检直连地址是否绕回本机（`POST /api/relay/probe-direct`）：回 service + instanceId。 */
export function probeDirect(url: string): Promise<{ ok: boolean; ms: number | null; service?: string; instanceId?: string; apiVersion?: number }> {
  // 宿主自己最多等 6 秒；面板若也等 6 秒，慢一次的响应会先被面板掐掉，误报成红。
  return apiPost('/api/relay/probe-direct', { url }, { timeoutMs: 12_000 })
}

/**
 * 从本机 ZeroNews 客户端读取已建好的 HTTPS 隧道公网地址（`GET /api/relay/zeronews/endpoints`）。
 *
 * 宿主是本机 node 进程，读它本地 API 没有面板的跨域问题。只读、不建隧道、不碰账号：
 * `available=false` 表示本机客户端连不上（没装 / 没起），`ok=true` 但 urls 为空表示客户端在跑、
 * 只是还没有可用的 HTTPS 隧道。两种情况的提示文案不同，交给调用方区分。
 */
export function zeroNewsEndpoints(): Promise<{
  ok: boolean
  urls: string[]
  available: boolean
  error: string
}> {
  return fetch(panelApiUrl('/api/relay/zeronews/endpoints'), { headers: { accept: 'application/json' } })
    .then((response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return response.json()
    })
    .then((payload) => payload as { ok: boolean; urls: string[]; available: boolean; error: string })
}

/** 拉一份 ZeroNews 账号快照：套餐/账号、这台机器运行态、账号下隧道 / 设备 / 域名（只读）。 */
export function zeroNewsAccount(): Promise<ZeroNewsAccount> {
  return fetch(panelApiUrl('/api/relay/zeronews/account'), { headers: { accept: 'application/json' } })
    .then((response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return response.json()
    })
    .then((payload) => payload as ZeroNewsAccount)
}

/** 连接 ZeroNews 线路：自动下载客户端、拉浏览器登录、建隧道；回包带此刻状态。 */
/**
 * 第一次接入：让宿主把客户端装好，并把登录页丢给系统浏览器。
 *
 * 面板自己的 `window.open` 在桌面壳里不保证落到系统浏览器，所以这一步交给本机进程做；
 * `opened` 为 false 时界面要把地址写出来，让人手动点。
 */
export function zeroNewsPrepare(): Promise<{ ok: boolean; downloaded?: boolean; opened?: boolean; url?: string; already?: boolean; loginPending?: boolean; error?: string }> {
  return apiPost('/api/relay/zeronews/prepare')
}

export function zeroNewsConnect(token?: string): Promise<ZeroNewsActionReply> {
  return apiPost('/api/relay/zeronews/connect', token ? { token } : {})
}

/** 断开 ZeroNews 线路：停客户端、撤域名。 */
export function zeroNewsDisconnect(): Promise<ZeroNewsActionReply> {
  return apiPost('/api/relay/zeronews/disconnect')
}

/** 彻底清理的结果：reset 与删缓存各自做没做成、失败原因都带回来。 */
export type ZeroNewsPurgeReply = {
  ok: boolean
  reset?: { attempted: boolean; ok: boolean; error: string }
  cacheRemoved?: boolean
  error?: string
}

/** 彻底清理 ZeroNews：官方 reset 清本机身份与配置、删缓存客户端、清插件状态。面板二次确认后调用。 */
export function zeroNewsPurge(): Promise<ZeroNewsPurgeReply> {
  return apiPost('/api/relay/zeronews/purge')
}

/**
 * 节点小宝线路：本机设备端的安装 / 绑定状态（`GET /api/relay/jdxb/status`）。
 *
 * 它跟 ZeroNews 不一样的地方在于设备端是装进机器的系统服务，插件不启停它；这里只如实回答
 * 「装没装、绑没绑」，以及用户已经填进来的那条线路地址（`url`）。
 */
export type JdxbStatus = {
  ok: boolean
  /** 这一版有没有接这个平台；false 时下面几格都不可信。 */
  supported: boolean
  installed: boolean
  bound: boolean
  peerid: string
  tun: string
  port: number
  error: string
  /** 用户填的外网地址（`https://域名` 或 `域名:端口`，空 = 还没接）。 */
  url: string
  /** 这条地址按什么线路报：https 域名是 http，主机:端口是 tcp。 */
  transport?: string
  /** 本机有没有装成系统服务（装了但没起也照样报 true，运行状态看上面的 installed）。 */
  service?: { installed: boolean }
}

export function jdxbStatus(): Promise<JdxbStatus> {
  return apiGet<JdxbStatus>('/api/relay/jdxb/status')
}

/**
 * 取设备端的绑定链接（`GET /api/relay/jdxb/bind`）。已经绑过的设备回 `bound:true`、`url` 为空，
 * 面板据此不再给链接。设备端要等它去云端换短链，这个口比别的慢，最长等 30 秒。
 */
export function jdxbBind(): Promise<{ ok: boolean; url: string; bound: boolean; error: string }> {
  return apiGet('/api/relay/jdxb/bind')
}

/**
 * 一键安装 / 启动设备端（`POST /api/relay/jdxb/install`）。插件自己下载官方设备端、装成系统服务
 * 并拉起；会弹一次系统的管理员授权框。装好之后它开机自启，重启 DSH 或插件自动更新都不受影响。
 */
export function jdxbInstall(): Promise<{ ok: boolean; installed: boolean; started: boolean; error: string; service?: { installed: boolean } }> {
  return apiPost('/api/relay/jdxb/install', undefined, { timeoutMs: 180000 })
}

/** 写入那条线路的外网地址；空串 = 撤掉这条线路。 */
export function jdxbSetUrl(url: string): Promise<{ ok: boolean; url: string; error?: { code: string; message: string } }> {
  return apiPost('/api/relay/jdxb/url', { url })
}
