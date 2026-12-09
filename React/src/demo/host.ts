// 2026-12-10：演示宿主补一条语音配置假接口，语音标签页在 demo 里也能看到服务商卡片。
// 2026-11-29：演示状态同步为只有固定端口才锁。
// 2026-11-27：国内服务商只留 ZeroNews，节点小宝的演示假接口随配置页收掉。
// 演示宿主保留固定端口设置。
/**
 * 演示宿主的版本坐标由统一发版脚本更新。
 * 演示宿主版本与正式发布的插件包保持同步。
 * 演示用的假宿主：把这一页会打的那组 `/api/relay/*` 全部就地答掉，一个字节都不出浏览器。
 *
 * 这一页（引导页 + 主页）一进来就会真的写配置、开直连、换配对码 —— 拿它录屏等于拿正在用的
 * 那台机器当布景。所以演示版换掉的不是「界面」，而是**界面对面的那台宿主**。
 *
 * 隔离是结构性的：唯一出入口是 `installDemoHost()` 覆写的 `window.fetch`，它只认下面这张
 * 路由表，表里没有的路径直接抛「不发送真实请求」，**没有回落到真 fetch 的分支**；状态全在
 * 内存里，刷新回到初始那份，不落盘；二维码是预生成的假图，带 TEST-NET 文档地址。
 *
 * 只有开发服务器会加载它（入口是 `React/demo.html`，正式产物只构建 `index.html`），
 * 这一条由 `test/demo-panel.test.cjs` 钉着。
 */
import type {
  AddressBook,
  ConfigPatch,
  PairingCheck,
  PairingCheckRow,
  PairingInfo,
  RevokeResult,
  StatusView,
} from '../lib/api.ts'

import qr1 from './qr-1.svg?raw'
import qr2 from './qr-2.svg?raw'
import qr3 from './qr-3.svg?raw'

/** 画面上报的那个版本。必须跟插件包一致，否则演示里会出现一个不存在的版本号（守卫钉着）。 */
export const DEMO_VERSION = '0.5.176'

/** 固定的演示身份。名字走真机也会有的那种，不写「演示」二字。 */
const DEMO_NAME = 'Studio-Mac'
const DEMO_INSTANCE = '6d1f0c9a4b27'
const DEMO_PLATFORM = 'darwin'
const DEMO_OS_VERSION = '15.3'
const DEMO_ARCH = 'arm64'
/** 直连端口：与真机默认值一致。 */
const DEMO_LAN_PORT = 18787
/** 局域网地址走 TEST-NET-1（192.0.2.0/24），扫码 / 手填都到不了任何机器。 */
const DEMO_LAN_ADDRESS = '192.0.2.40'

/** 三张预生成的假二维码，按配对码对上；重新生成就在这三张里轮。 */
const FAKE_QR: { code: string; svg: string }[] = [
  { code: '314059', svg: qr1 },
  { code: '482913', svg: qr2 },
  { code: '760284', svg: qr3 },
]

/** 演示状态：形状与宿主 `/api/relay/status` 一致，页面按真接口的字段读。 */
type DemoState = {
  enabled: boolean
  onboarded: boolean
  name: string
  relayUrl: string
  pairingCode: string
  pairingPolicy: 'code' | 'deny'
  lanEnabled: boolean
  lanPort: number
  lanPortFixed: boolean
  preferredLanAddress: string
  /** 手填的直连地址（`manualLanUrl`），与宿主同名设置项。 */
  manualLanUrl: string
  /** 手填的 IPv6 直连地址（`manualIpv6Url`），与宿主同名设置项。 */
  manualIpv6Url: string
  /** 演示里 Cloudflare 快隧道开着没有、拿到的地址（引导页「国际」那条靠它判就绪）。 */
  cfRunning: boolean
  cfUrl: string
  /** 演示里 ZeroNews 接好没有、拿到的域名（引导页「国内」主推那条靠它判就绪）。 */
  znConnected: boolean
  znUrl: string
  autoUpdate: boolean
  qrIndex: number
  /** 历史是否已被「清空历史」抹掉：只影响演示页自己，刷新即回到初始那份。 */
  historyCleared: boolean
}

/**
 * 起始那一屏。
 *
 * 缺省是「还没配过」= 打开就是引导页（录屏从引导开始）；带 `?scene=settings` 时是
 * 「已经配好了」= 直接进主页，用来单独挑主页那一屏。判据只看演示页自己的地址栏，
 * 共享的 `Root.tsx` 一个字都不用改。
 */
function initial(): DemoState {
  // 演示有几种「配过之后进控制台」的起点，判据只看演示页自己的地址栏：
  //   console / settings  已配置（一条自建中转，正常老用户）
  //   bare                什么线路都没有，只开着远程控制
  // 这几种宿主都得说「配过了」，否则控制台的分流会把画面换成引导页。
  const scene = new URLSearchParams(window.location.search).get('scene') ?? ''
  const configured = ['settings', 'console', 'bare'].includes(scene)
  const noRoute = scene === 'bare'
  return {
    // 从「还没配过」开始：这样打开就是引导页，配完才进主页（用户要的演示流程）。
    enabled: configured,
    onboarded: configured,
    name: DEMO_NAME,
    // 已配置给一条自建中转；bare 什么都没有；其余是正常老用户。
    relayUrl: configured && !noRoute ? 'https://relay.example.com' : '',
    pairingCode: FAKE_QR[0].code,
    pairingPolicy: 'code',
    // 直连默认开着；「什么都没有」那一幕连局域网也关掉，才符合要看的处境。
    lanEnabled: !noRoute,
    lanPort: DEMO_LAN_PORT,
    lanPortFixed: false,
    preferredLanAddress: '',
    manualLanUrl: '',
    manualIpv6Url: '',
    // 服务商默认都没接：引导页先摆出「配好网络再出码」，点进卡片接上才出码。
    cfRunning: false,
    cfUrl: '',
    znConnected: false,
    znUrl: '',
    autoUpdate: false,
    qrIndex: 0,
    historyCleared: false,
  }
}

const state = initial()

/** 语音标签页的假配置：形状与 `/api/relay/voice/config` 一致，POST 只改内存，不碰真实设置。 */
const voiceState = {
  enabled: true,
  default: 'host',
  providers: [
    { id: 'host', name: '宿主语音识别', kind: 'host', batch: true, streaming: true, languages: ['zh', 'en'], hotwords: false, maxSeconds: 60, maxBytes: 8 * 1024 * 1024, status: 'available', fields: [] },
    { id: 'aliyun', name: '阿里云实时语音识别', kind: 'cn', batch: true, streaming: true, languages: ['zh'], hotwords: true, maxSeconds: 60, maxBytes: 8 * 1024 * 1024, status: 'unconfigured', fields: [
      { key: 'accessKeyId', label: 'AccessKey ID', type: 'string', required: true, value: '' },
      { key: 'accessKeySecret', label: 'AccessKey Secret', type: 'secret', required: true, set: false },
      { key: 'region', label: '地域', type: 'select', required: false, options: ['cn-shanghai', 'cn-beijing'], value: 'cn-shanghai' },
      { key: 'hotwords', label: '启用热词', type: 'boolean', required: false, value: false },
    ] },
    { id: 'tencent', name: '腾讯云实时语音识别', kind: 'cn', batch: true, streaming: true, languages: ['zh'], hotwords: true, maxSeconds: 60, maxBytes: 8 * 1024 * 1024, status: 'unconfigured', fields: [
      { key: 'secretId', label: 'SecretId', type: 'string', required: true, value: '' },
      { key: 'secretKey', label: 'SecretKey', type: 'secret', required: true, set: false },
    ] },
    { id: 'volc', name: '火山引擎豆包', kind: 'cn', batch: true, streaming: true, languages: ['zh'], hotwords: true, maxSeconds: 60, maxBytes: 8 * 1024 * 1024, status: 'unconfigured', fields: [
      { key: 'appId', label: 'App ID', type: 'string', required: true, value: '' },
      { key: 'accessToken', label: 'Access Token', type: 'secret', required: true, set: false },
    ] },
    { id: 'xfyun', name: '讯飞实时语音转写', kind: 'cn', batch: false, streaming: true, languages: ['zh'], hotwords: true, maxSeconds: 60, maxBytes: 8 * 1024 * 1024, status: 'unconfigured', fields: [
      { key: 'appId', label: 'App ID', type: 'string', required: true, value: '' },
      { key: 'apiKey', label: 'API Key', type: 'secret', required: true, set: false },
    ] },
    { id: 'openai', name: 'OpenAI', kind: 'intl', batch: true, streaming: false, languages: ['en'], hotwords: false, maxSeconds: 60, maxBytes: 25 * 1024 * 1024, status: 'unconfigured', fields: [
      { key: 'apiKey', label: 'API Key', type: 'secret', required: true, set: false },
      { key: 'model', label: '模型', type: 'select', required: false, options: ['gpt-4o-transcribe', 'whisper-1'], value: 'gpt-4o-transcribe' },
    ] },
    { id: 'deepgram', name: 'Deepgram', kind: 'intl', batch: true, streaming: true, languages: ['en'], hotwords: true, maxSeconds: 60, maxBytes: 8 * 1024 * 1024, status: 'unconfigured', fields: [
      { key: 'apiKey', label: 'API Key', type: 'secret', required: true, set: false },
    ] },
    { id: 'assemblyai', name: 'AssemblyAI', kind: 'intl', batch: true, streaming: true, languages: ['en'], hotwords: true, maxSeconds: 60, maxBytes: 8 * 1024 * 1024, status: 'unconfigured', fields: [
      { key: 'apiKey', label: 'API Key', type: 'secret', required: true, set: false },
    ] },
    { id: 'azure', name: 'Azure AI Speech', kind: 'intl', batch: true, streaming: true, languages: ['en'], hotwords: false, maxSeconds: 60, maxBytes: 8 * 1024 * 1024, status: 'unconfigured', fields: [
      { key: 'region', label: 'Region', type: 'string', required: true, value: '' },
      { key: 'key', label: 'Key', type: 'secret', required: true, set: false },
    ] },
    { id: 'speechmatics', name: 'Speechmatics', kind: 'intl', batch: true, streaming: true, languages: ['en'], hotwords: true, maxSeconds: 60, maxBytes: 8 * 1024 * 1024, status: 'unconfigured', fields: [
      { key: 'apiKey', label: 'API Key', type: 'secret', required: true, set: false },
    ] },
    { id: 'ondevice', name: '本机离线识别', kind: 'local', batch: true, streaming: false, languages: ['zh', 'en'], hotwords: false, maxSeconds: 30, maxBytes: 4 * 1024 * 1024, status: 'available', fields: [], capabilityOnly: true },
  ],
}
function voiceView() {
  return {
    ok: true,
    enabled: voiceState.enabled,
    default: voiceState.default,
    providers: voiceState.providers,
    features: { punctuation: true, itn: true, langDetect: true, diarization: false },
    limits: { maxSeconds: 60, maxBytes: 8 * 1024 * 1024, dailySecondsUsed: 120, dailySecondsLimit: 3600, dailyRequestsUsed: 8, dailyRequestsLimit: 200 },
    usage: { day: '2026-10-20', seconds: 120, requests: 8 },
  }
}

/** 演示里出现的时刻：固定一份，别让画面上的时间每次刷新都往前跳。 */
const DEMO_TIME = new Date('2026-10-20T10:30:00+08:00')
const iso = (offsetMinutes = 0) => new Date(DEMO_TIME.getTime() + offsetMinutes * 60_000).toISOString()

function qrOfCurrent(): string {
  return (FAKE_QR.find((item) => item.code === state.pairingCode) ?? FAKE_QR[state.qrIndex]).svg
}

function lanUrls(): string[] {
  return state.lanEnabled ? [`http://${DEMO_LAN_ADDRESS}:${state.lanPort}`] : []
}

/**
 * 演示用的设备清单：三台，正好把那张卡的三种口径各演一遍。
 *
 * 一台在线的加密安卓（局域网，5 分钟内来过）、一台两天前经中转来过的 iPhone、
 * 一台 `legacy` 为真的旧记录（名字为空 —— 界面该写「未知设备」，而且吊销文案该
 * 换成「旧的通行证仍可能在到期前可用」那一句）。`serverNow` 跟着 `DEMO_TIME` 走，
 * 相对时间才不会每次刷新都往前跳。
 *
 * `revokedCount` 要与 `deviceHistory()` 的行数一致：面板拿它决定折叠行说几台、
 * 以及一台活设备都没有时这张卡还摆不摆。
 */
function deviceList() {
  const now = DEMO_TIME.getTime()
  return {
    ok: true,
    serverNow: now,
    revokedCount: deviceHistory().devices.length,
    devices: [
      {
        deviceId: 'demo-android-1',
        name: 'Pixel 8',
        platform: 'android',
        osVersion: '15',
        appVersion: DEMO_VERSION,
        boundAt: now - 2 * 24 * 60 * 60 * 1000,
        lastSeenAt: now - 40 * 1000,
        lastChannel: 'lan',
        legacy: false,
        encrypted: true,
        expiresAt: now + 30 * 24 * 60 * 60 * 1000,
      },
      {
        deviceId: 'demo-ios-2',
        name: 'iPhone 16',
        platform: 'ios',
        osVersion: '19.2',
        appVersion: DEMO_VERSION,
        boundAt: now - 9 * 24 * 60 * 60 * 1000,
        lastSeenAt: now - 2 * 24 * 60 * 60 * 1000,
        lastChannel: 'relay',
        legacy: false,
        encrypted: true,
        expiresAt: now + 21 * 24 * 60 * 60 * 1000,
      },
      {
        // 旧式：没有名字、没有设备密钥、也从没连过（`lastSeenAt: 0`）。
        deviceId: 'demo-legacy-3',
        name: '',
        platform: 'android',
        osVersion: '',
        appVersion: '',
        boundAt: now - 60 * 24 * 60 * 60 * 1000,
        lastSeenAt: 0,
        lastChannel: '',
        legacy: true,
        encrypted: false,
        expiresAt: 0,
      },
    ],
  }
}

/**
 * 演示用的「历史 · 已解绑」：两台，正好把两种结局各演一遍。
 *
 * 一台是三天前亲手解除绑定的（`kind: 'revoked'`，带着 `revokedAt`），一台是通行证自然到期
 * （`kind: 'expired'`，`revokedAt` 为 0、结局时刻取 `expiresAt`）。名下的 `bindings` 故意给
 * 一台 2 条：那条「另有 N 条」的徽标与活设备行是同一套口径。
 */
function deviceHistory() {
  const now = DEMO_TIME.getTime()
  return {
    ok: true,
    serverNow: now,
    devices: state.historyCleared ? [] : [
      {
        deviceId: 'demo-revoked-4',
        name: 'iPad Air',
        model: 'iPad Air (M2)',
        platform: 'ios',
        osVersion: '18.4',
        appVersion: DEMO_VERSION,
        boundAt: now - 18 * 24 * 60 * 60 * 1000,
        lastSeenAt: now - 5 * 24 * 60 * 60 * 1000,
        lastChannel: 'relay',
        revokedAt: now - 3 * 24 * 60 * 60 * 1000,
        expiresAt: 0,
        kind: 'revoked' as const,
        bindings: 2,
      },
      {
        // 自然到期：从没连过（`lastSeenAt: 0`），结局时刻看 `expiresAt`。
        deviceId: 'demo-expired-5',
        name: '',
        model: 'Xiaomi 9',
        platform: 'android',
        osVersion: '11',
        appVersion: '',
        boundAt: now - 40 * 24 * 60 * 60 * 1000,
        lastSeenAt: 0,
        lastChannel: '',
        revokedAt: 0,
        expiresAt: now - 10 * 24 * 60 * 60 * 1000,
        kind: 'expired' as const,
        bindings: 1,
      },
    ],
  }
}

/** 与宿主 `createStatusView` 同形；页面读到的就是这个。 */
function statusView(): StatusView {
  const tunnelUp = state.enabled && state.relayUrl !== ''
  const lanUp = state.enabled && state.lanEnabled
  return {
    enabled: state.enabled,
    instanceId: DEMO_INSTANCE,
    pairingCode: state.pairingCode,
    relayUrl: state.relayUrl,
    name: state.name,
    pairingPolicy: state.pairingPolicy,
    lanPortFixed: state.lanPortFixed,
    lanPortLockReason: state.lanPortFixed ? 'fixed' : '',
    os: 'macOS',
    platform: DEMO_PLATFORM,
    osVersion: DEMO_OS_VERSION,
    arch: DEMO_ARCH,
    appVersion: DEMO_VERSION,
    localPort: 19387,
    tunnel: {
      state: tunnelUp ? 'connected' : 'off',
      error: null,
    },
    // 服务商线路状态：引导页按这两格判「这家接好了没有」，接好才放二维码。
    cloudflare: {
      available: true,
      enabled: state.cfRunning,
      running: state.cfRunning,
      url: state.cfUrl,
      error: '',
      startedAt: state.cfRunning ? DEMO_TIME.getTime() : 0,
      starting: false,
      retrying: false,
      waitingForPort: false,
    },
    zeroNews: {
      available: true,
      running: state.znConnected,
      phase: state.znConnected ? 'connected' : 'off',
      url: state.znUrl,
      error: '',
      retryable: true,
      configured: state.znConnected,
    },
    // Tailcat 隧道：演示里当作「助手装好、已就绪」，与真宿主同形状（真机 `available` 为假时
    // 引导页会显示「不可用」）。地址是编的，只求状态那一行显示正常，没有可用的隧道。
    tailcat: {
      available: true,
      enabled: true,
      running: state.enabled,
      ready: state.enabled,
      address: state.enabled ? 'demo-tailcat-node.example' : '',
      paired: state.enabled ? 1 : 0,
      error: '',
    },
    lan: {
      enabled: state.lanEnabled,
      port: state.lanPort,
      requestedPort: state.lanPort,
      state: !state.lanEnabled ? 'off' : lanUp ? 'listening' : 'starting',
      error: null,
      adjusted: false,
    },
    sidecar: {
      state: 'healthy',
      scope: { worker: 'restartable', facade: 'restartable', host: 'needs-host-restart' },
      restarts: 0,
      restartedAt: 0,
      restartError: null,
    },
    mirror: { pushedAt: DEMO_TIME.getTime(), ok: true, error: null },
    onboarded: state.onboarded,
    // 与自检那一份同一口径：配上之后手机「四分钟前来过」，没配过就是从来没来过。
    lastMobileAt: state.enabled ? DEMO_TIME.getTime() - 4 * 60_000 : 0,
    panelUrl: 'http://127.0.0.1:5274/demo.html',
  }
}

/** 地址库：一块有线的局域网地址，另有一条走不通的公网地址（扫码只带局域网那条）。 */
function addressBook(): AddressBook {
  return {
    ok: true,
    port: state.lanPort,
    preferred: state.preferredLanAddress,
    // 两条手填地址与真宿主同一形状：空串 = 没填，弹窗据此预填。
    manual: state.manualLanUrl,
    manualIpv6: state.manualIpv6Url,
    lan: [{ address: DEMO_LAN_ADDRESS, url: `http://${DEMO_LAN_ADDRESS}:${state.lanPort}`, interface: 'en0', family: 'IPv4' }],
    public: [{ address: '203.0.113.9', url: `http://203.0.113.9:${state.lanPort}`, interface: 'en0', family: 'IPv4' }],
  }
}

/**
 * `/api/relay/selfcheck` 的假应答：形状与宿主一致，页面按真接口的字段读。
 *
 * 演示有两幕：还没配过时直连没起来（`not-listening`）、手机也没来过；配上之后直连在听、
 * 隧道连着、手机四分钟前来过（`ok`）。`appPath` 故意写成 Homebrew 那种带版本号的长路径，
 * 弹窗里该只露文件名。
 */
function selfCheck() {
  const tunnelUp = state.enabled && state.relayUrl !== ''
  const lanUp = state.enabled && state.lanEnabled
  const lastMobileAt = state.enabled ? DEMO_TIME.getTime() - 4 * 60_000 : 0
  const idle = lastMobileAt === 0
  const verdict = !lanUp ? 'not-listening' : idle ? 'network' : 'ok'
  return {
    ok: true,
    checkedAt: DEMO_TIME.getTime(),
    platform: DEMO_PLATFORM,
    verdict,
    listening: {
      state: lanUp ? 'listening' : 'off',
      port: state.lanPort,
      urls: lanUrls(),
      portAdjusted: false,
    },
    tunnel: { state: tunnelUp ? 'connected' : 'off', relayUrl: state.relayUrl || null },
    firewall: {
      supported: true,
      enabled: true,
      allowsApp: true,
      appPath: '/opt/homebrew/Cellar/node/26.8.1/bin/node',
      reason: null,
    },
    mobile: { lastMobileAt, idle },
  }
}

function pairingInfo(): PairingInfo {
  return {
    ok: true,
    name: state.name,
    relayUrl: state.relayUrl,
    lanUrls: lanUrls(),
    pairingCode: state.pairingCode,
    lanPort: state.lanPort,
    lanPortAdjusted: false,
    svg: qrOfCurrent(),
  }
}

/**
 * 引导页第三页的出码自检：宿主会把码里的地址真拨一遍，这里按演示状态编一份。
 *
 * 默认「都通」，两个地址一条本机回环、一条外部线路，界面上该出码。
 * `?check=loopback` 让外部那条拨不通（只剩本机回环），`?check=fail` 让两条都不通
 * （不出码）—— 这两种状态在真机上得靠拔网线才看得到，摆在这里是为了把文案看清楚。
 */
function pairingCheck(): PairingCheck {
  const mode = new URLSearchParams(window.location.search).get('check') || 'ok'
  const lanOk = mode !== 'fail'
  const routeOk = mode === 'ok'
  const targets: PairingCheckRow[] = [
    {
      kind: 'lan',
      url: lanUrls()[0] || `http://192.0.2.10:${state.lanPort}`,
      local: true,
      ok: lanOk,
      ...(lanOk ? { detail: 'HTTP 200' } : { error: 'ECONNREFUSED' }),
    },
    {
      kind: 'route',
      url: state.cfUrl || 'https://demo-quick.trycloudflare.com',
      name: 'Cloudflare',
      local: false,
      ok: routeOk,
      ...(routeOk ? { detail: 'HTTP 200' } : { error: 'ETIMEDOUT' }),
    },
  ]
  const okCount = targets.filter((row) => row.ok).length
  return {
    ok: true,
    checkedAt: Date.now(),
    timeoutMs: 4000,
    targets,
    notChecked: [],
    summary: {
      total: targets.length,
      okCount,
      remoteOk: targets.some((row) => row.ok && !row.local),
      localOk: targets.some((row) => row.ok && row.local),
      allFailed: okCount === 0,
      nothingToCheck: false,
    },
  }
}

/** 宿主那四条更新接口的状态：都在、都是正常值，画面上跟真机一模一样。 */
function updateStatus() {
  return {
    available: true,
    version: DEMO_VERSION,
    installedVersion: DEMO_VERSION,
    source: 'npm',
    previousVersion: null,
    activatedAt: iso(-310),
    lastError: null,
    inFlight: 0,
    swapping: false,
    autoUpdate: state.autoUpdate,
    autoIntervalMs: 10 * 60 * 1000,
    marketBase: null,
    marketLastCheckedAt: iso(-12),
    marketLastError: null,
    marketResult: null,
    lastApply: null,
    appliedAt: null,
    runningShellHash: null,
    installedShellHash: null,
    shellChanged: false,
  }
}

function applyConfig(patch: ConfigPatch) {
  if (typeof patch.relayUrl === 'string') state.relayUrl = patch.relayUrl.trim()
  if (typeof patch.lanEnabled === 'boolean') state.lanEnabled = patch.lanEnabled
  if (typeof patch.lanPortFixed === 'boolean') state.lanPortFixed = patch.lanPortFixed
  if (Number.isInteger(patch.lanPort) && (patch.lanPort ?? 0) >= 1024 && (patch.lanPort ?? 0) <= 65535) {
    state.lanPort = patch.lanPort as number
  }
  if (typeof patch.name === 'string' && patch.name.trim()) state.name = patch.name.trim()
  if (patch.pairingPolicy === 'code' || patch.pairingPolicy === 'deny') state.pairingPolicy = patch.pairingPolicy
  if (typeof patch.preferredLanAddress === 'string') state.preferredLanAddress = patch.preferredLanAddress.trim()
  if (typeof patch.manualLanUrl === 'string') state.manualLanUrl = patch.manualLanUrl.trim().replace(/\/+$/, '')
  if (typeof patch.manualIpv6Url === 'string') state.manualIpv6Url = patch.manualIpv6Url.trim().replace(/\/+$/, '')
  return statusView()
}

function body(init?: RequestInit): Record<string, unknown> {
  if (!init?.body || typeof init.body !== 'string') return {}
  try {
    const parsed: unknown = JSON.parse(init.body)
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

const json = (data: unknown, status = 200): Response =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })

/** 一条路由：返回 Response，取不到就说明这张表漏了这一条。 */
function route(pathname: string, init?: RequestInit, search = new URLSearchParams()): Response | null {
  const method = String(init?.method ?? 'GET').toUpperCase()
  const patch = body(init) as ConfigPatch

  if (pathname === '/api/relay/status' && method === 'GET') return json(statusView())
  // 语音标签页：GET 给整份视图，POST 只改内存里的开关 / 默认项 / 某家的字段回执。
  if (pathname === '/api/relay/voice/config' && method === 'GET') return json(voiceView())
  if (pathname === '/api/relay/voice/config' && method === 'POST') {
    const vpatch = body(init)
    if (typeof vpatch.enabled === 'boolean') voiceState.enabled = vpatch.enabled
    if (typeof vpatch.default === 'string') voiceState.default = vpatch.default
    if (typeof vpatch.provider === 'string' && vpatch.config && typeof vpatch.config === 'object') {
      const provider = voiceState.providers.find((item) => item.id === vpatch.provider)
      if (provider) {
        provider.status = 'available'
        for (const field of provider.fields) {
          const value = (vpatch.config as Record<string, unknown>)[field.key]
          if (typeof value === 'string' && value !== '') (field as { set?: boolean }).set = true
        }
      }
    }
    return json(voiceView())
  }
  if (pathname === '/api/relay/addresses' && method === 'GET') return json(addressBook())
  // 连接自检：页面只在开弹窗（或手机 30 分钟没来过）时打这一条，`?force=1` 也答同一份。
  if (pathname === '/api/relay/selfcheck' && method === 'GET') return json(selfCheck())
  // 设备清单与解除绑定：面板那张卡自己轮询这一条，演示里也得答，否则整卡不出现。
  // `?history=1` 是同一路径的另一个回答（已解绑的历史），与宿主同一个 query 口径。
  if (pathname === '/api/relay/devices' && method === 'GET') {
    return json(search.get('history') === '1' ? deviceHistory() : deviceList())
  }
  if (pathname === '/api/relay/devices/revoke' && method === 'POST') {
    const target = String(body(init).deviceId || '')
    const revoked = target ? 1 : 0
    return json({ ok: true, revoked, closed: 0 })
  }
  if (pathname === '/api/relay/devices/history/clear' && method === 'POST') {
    // 与真宿主同口径：答清空了几条，并把演示状态翻成空历史（台数徽标跟着归零）。
    const cleared = state.historyCleared ? 0 : 2
    state.historyCleared = true
    return json({ ok: true, cleared })
  }
  if (pathname === '/api/relay/pairing' && method === 'GET') {
    // 与宿主同口径：没启用远程控制时这一条回 409，二维码那块自己会说出来。
    if (!state.enabled) return json({ ok: false, error: '请先启用远程控制并保存配置' }, 409)
    return json(pairingInfo())
  }
  // 出码前的自检：`?check=loopback|fail` 可以把结果固定住，看三种文案。
  if (pathname === '/api/relay/pairing-check' && method === 'GET') return json(pairingCheck())
  // 引导页那一步会同时写 relayUrl 与 lanEnabled；与宿主一样，只认白名单字段。
  if (pathname === '/api/relay/config' && method === 'POST') return json(applyConfig(patch))
  if (pathname === '/api/relay/toggle' && method === 'POST') {
    state.enabled = Boolean(body(init).enabled)
    return json(statusView())
  }
  if (pathname === '/api/relay/onboarded' && method === 'POST') {
    state.onboarded = true
    return json(statusView())
  }
  if (pathname === '/api/relay/regenerate' && method === 'POST') {
    state.qrIndex = (state.qrIndex + 1) % FAKE_QR.length
    state.pairingCode = FAKE_QR[state.qrIndex].code
    return json(statusView())
  }
  // ── 服务商线路：引导页「先配网络再出码」这一套要能走通，各家自己的面板打的接口都就地答掉 ──
  // Cloudflare（国际主推）：开一下就给个假域名，状态里 cfRunning / cfUrl 立刻变真。
  if (pathname === '/api/cloudflare/start' && method === 'POST') {
    state.cfRunning = true
    state.cfUrl = 'https://demo-quick.trycloudflare.com'
    return json({ ok: true, available: true, enabled: true, running: true, url: state.cfUrl, error: '', startedAt: DEMO_TIME.getTime(), starting: false, retrying: false, waitingForPort: false })
  }
  if (pathname === '/api/cloudflare/stop' && method === 'POST') {
    state.cfRunning = false
    state.cfUrl = ''
    return json({ ok: true, available: true, enabled: false, running: false, url: '', error: '', startedAt: 0, starting: false, retrying: false, waitingForPort: false })
  }
  // ZeroNews（国内主推）：账号快照直接给「已登录」，面板一进来就会自己接上，接上就给假域名。
  if (pathname === '/api/relay/zeronews/account' && method === 'GET') {
    return json({
      ok: true,
      available: true,
      login: true,
      client: { node: 'demo', os: 'macOS', arch: 'arm64', version: DEMO_VERSION, lastPongAt: iso(-1) },
      account: { planName: 'Free', userId: 'demo', userTel: 'demo@example.com' },
      counts: { tunnels: state.znConnected ? 1 : 0, devices: 1, domains: state.znConnected ? 1 : 0 },
      tunnels: state.znConnected
        ? [{ id: 't1', domain: 'demo.zeronews.example', type: 'HTTPS', enabled: true, bw: 0, local: '127.0.0.1:18787' }]
        : [],
      devices: [{ id: 'd1', name: DEMO_NAME, hostname: DEMO_NAME, os: 'macOS', arch: 'arm64', version: DEMO_VERSION, ip: DEMO_LAN_ADDRESS, online: true }],
    })
  }
  if (pathname === '/api/relay/zeronews/endpoints' && method === 'GET') {
    return json({ ok: true, available: true, urls: state.znConnected ? [state.znUrl] : [] })
  }
  if (pathname === '/api/relay/zeronews/prepare' && method === 'POST') {
    return json({ ok: true, already: true })
  }
  if (pathname === '/api/relay/zeronews/connect' && method === 'POST') {
    state.znConnected = true
    state.znUrl = 'https://demo.zeronews.example'
    return json({ ok: true, phase: 'connected', url: state.znUrl, running: true, available: true })
  }
  if (pathname === '/api/relay/zeronews/disconnect' && method === 'POST') {
    state.znConnected = false
    state.znUrl = ''
    return json({ ok: true, phase: 'off', running: false, available: true })
  }
  if (pathname === '/api/relay/zeronews/purge' && method === 'POST') {
    state.znConnected = false
    state.znUrl = ''
    return json({ ok: true })
  }
  if (pathname === '/api/relay/restart-sidecar' && method === 'POST') {
    return json({ ok: true, status: statusView() })
  }
  if (pathname === '/api/relay/revoke-all' && method === 'POST') {
    const result: RevokeResult = { ok: true, revoked: 0, revokedRelay: 0, revokedLocal: 0 }
    return json(result)
  }
  if (pathname === '/api/relay/check-port' && method === 'POST') {
    const port = Number(body(init).port)
    const inRange = Number.isInteger(port) && port >= 1024 && port <= 65535
    return json({ ok: true, port: inRange ? port : null, available: inRange, ours: false, listening: state.enabled && state.lanEnabled, currentPort: state.lanPort })
  }
  if (pathname === '/api/relay/probe-relays' && method === 'POST') {
    // 测速结果固定给一个「通」，不编随机数：演示里只需要看见「有几个入口、这条最快」。
    const urls = Array.isArray(body(init).urls) ? (body(init).urls as string[]) : []
    return json({ ok: true, results: urls.filter((u) => typeof u === 'string').map((url, index) => ({ url, ms: 38 + index * 12 })) })
  }

  if (pathname === '/api/relay/update/status' && method === 'GET') return json({ ok: true, data: updateStatus() })
  if (pathname === '/api/relay/update/check' && method === 'POST') {
    return json({
      ok: true,
      data: {
        update: { installedVersion: DEMO_VERSION, latestVersion: DEMO_VERSION, updateAvailable: false, source: 'npm', checkedAt: iso() },
        status: updateStatus(),
      },
    })
  }
  if (pathname === '/api/relay/update/apply' && method === 'POST') {
    return json({ ok: true, data: { installed: false, skipped: true, state: 'succeeded', beforeVersion: DEMO_VERSION, installedVersion: DEMO_VERSION, swapped: false, restartRequired: false, refreshRequired: false, failure: null, status: updateStatus() } })
  }
  if (pathname === '/api/relay/update/auto' && method === 'POST') {
    state.autoUpdate = Boolean(body(init).enabled)
    return json({ ok: true, data: { enabled: state.autoUpdate, status: updateStatus() } })
  }
  if (pathname === '/api/relay/update/ota/status' && method === 'GET') {
    return json({ ok: true, data: { available: false, activeVersion: null, otaVersion: null, officialVersion: DEMO_VERSION, absorbed: false, channel: 'stable' } })
  }
  if (pathname === '/api/relay/update/ota/check' && method === 'POST') {
    return json({ ok: true, data: { update: { available: false, version: null, platform: DEMO_PLATFORM, channel: 'stable' }, status: { available: false, activeVersion: null, otaVersion: null, officialVersion: DEMO_VERSION, absorbed: false, channel: 'stable' } } })
  }
  if (pathname === '/api/relay/update/ota/apply' && method === 'POST') {
    return json({ ok: true, data: { installed: false, version: null, status: { available: false, activeVersion: null, otaVersion: null, officialVersion: DEMO_VERSION, absorbed: false, channel: 'stable' } } })
  }

  return null
}

/**
 * 把 `window.fetch` 换成演示宿主。
 *
 * 表里没有的路径一律抛错 —— **刻意不留回落分支**：这条页面上任何一处漏写，结果都是那一次
 * 请求失败，而不是悄悄打到正在用的那台宿主上。`/dsh-market/*` 也在这张表之外，所以更新卡
 * 永远走宿主那四条，不会去问市场。
 */
export function installDemoHost(): void {
  const handler = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const url = new URL(raw, window.location.origin)
    const response = route(url.pathname, init, url.searchParams)
    if (!response) throw new TypeError(`演示模式没有这条接口（不会发送真实请求）：${url.pathname}`)
    return response
  }
  window.fetch = handler as typeof window.fetch
}
