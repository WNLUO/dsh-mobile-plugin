// 2026-12-11：补桌面壳启动失败原因码守卫——按原因选文案、通用兜底、11 门语言键齐。
// 2026-12-11：补退役中转地址的面板守卫——退役域名标停用、普通自建地址不受影响、色调降级。
// 2026-12-03：群码入口已撤，SSR 冒烟去掉对应组件与用例。
// 2026-11-26：两档版日夜按钮与外壳按钮组已清掉，SSR 冒烟改用三档版唯一实现。
// 2026-12-19：补一键搭建写回前总开关关闭的守卫——提示条出现、按钮走 relay/toggle、文案十一门齐。
// 冒烟渲染：在 node 里把各张卡与配置弹窗渲染一遍，抓运行期崩（不依赖浏览器）。
// Base UI 的弹窗走 portal，SSR 渲染出来是空字符串，弹窗要另用浏览器验收。
// 2026-11-24：公告组件早删了，烟测里那三处残留引用清掉。
import { ToastProvider } from '@appica/ui-react/toast'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createElement as h } from 'react'
import { renderToString } from 'react-dom/server'
import { createServer } from 'vite'

const server = await createServer({
  root: fileURLToPath(new URL('..', import.meta.url)),
  server: { middlewareMode: true },
  appType: 'custom',
  logLevel: 'warn',
})

// 断言里写的是**源语言**的原文，所以先把界面语言钉到简中。
//
// 脚本跑在 node 里，`navigator.languages` 是 `['en-US']`，不钉就整片渲染成英文，
// 带中文的 `must` 全会红。钉的是**偏好**那一档，走的还是组件真正读的那份状态。
const { setPanelLanguagePreference } = await server.ssrLoadModule('/src/lib/i18n/index.ts')
setPanelLanguagePreference('zh-Hans')

const status = {
  enabled: true,
  instanceId: 'e889ea75',
  pairingCode: '417432',
  relayUrl: 'https://dsh-hub.wnluo.com',
  name: 'Mac',
  pairingPolicy: 'code',
  os: 'darwin',
  platform: 'darwin',
  osVersion: '27.2.0',
  arch: 'arm64',
  appVersion: '0.1.47',
  localPort: 19387,
  tunnel: { state: 'connected', error: null },
  lan: { enabled: true, port: 59583, requestedPort: 59583, state: 'listening', error: null, adjusted: true },
  sidecar: {
    state: 'healthy',
    scope: { worker: 'restartable', facade: 'restartable', host: 'needs-host-restart' },
    restarts: 2,
    restartedAt: 1791364828863,
    restartError: null,
  },
  mirror: { pushedAt: 1791364828863, ok: true, error: null },
}

const pairing = {
  ok: true,
  name: 'Mac',
  relayUrl: 'https://dsh-hub.wnluo.com',
  lanUrls: ['http://192.168.31.253:51864'],
  pairingCode: '417432',
  lanPort: 51864,
  lanPortAdjusted: true,
  svg: '<svg xmlns="http://www.w3.org/2000/svg" width="280" height="280"><rect width="280" height="280" fill="#fff"/></svg>',
}

const [Conn, Pair, Upd, Dialog, Lan, Con, Onb, Spn, Star, Toggle, Picker, Inbox, Dl, Lang, Notice] = await Promise.all([
  server.ssrLoadModule('/src/components/ConnectionCard.tsx'),
  server.ssrLoadModule('/src/components/PairingCard.tsx'),
  server.ssrLoadModule('/src/components/UpdateCard.tsx'),
  server.ssrLoadModule('/src/components/RelayConfigDialog.tsx'),
  server.ssrLoadModule('/src/components/PortDialog.tsx'),
  server.ssrLoadModule('/src/Console.tsx'),
  server.ssrLoadModule('/src/Onboarding.tsx'),
  server.ssrLoadModule('/src/components/SponsorButton.tsx'),
  server.ssrLoadModule('/src/components/StarButton.tsx'),
  server.ssrLoadModule('/src/components/ThemeToggle.tsx'),
  server.ssrLoadModule('/src/components/AddressPicker.tsx'),
  server.ssrLoadModule('/src/components/InboxCard.tsx'),
  server.ssrLoadModule('/src/components/DownloadAppButton.tsx'),
  server.ssrLoadModule('/src/components/LanguageMenu.tsx'),
])

const noop = () => {}
/**
 * 地址库（`/api/relay/addresses`）：一块有线 + 一块无线的局域网地址，另有一条公网与两条 IPv6。
 *
 * IPv6 两条照真机形状给：一条 `::998` 稳定地址 + 一条随机后缀的隐私地址，都是真 GUA。
 * 用它冒烟「第三份只显示、不进单选」那条路。
 */
const addressBook = {
  ok: true,
  port: 51864,
  preferred: '172.16.5.5',
  lan: [
    { address: '192.168.31.253', url: 'http://192.168.31.253:51864', interface: 'en0', family: 'IPv4' },
    { address: '172.16.5.5', url: 'http://172.16.5.5:51864', interface: 'eth1', family: 'IPv4' },
  ],
  public: [{ address: '203.0.113.7', url: 'http://203.0.113.7:51864', interface: 'eth0', family: 'IPv4' }],
  ipv6: [
    {
      address: '240e:338:5213:6c11::998',
      url: 'http://[240e:338:5213:6c11::998]:51864',
      interface: 'en1',
      family: 'IPv6',
    },
    {
      address: '240e:338:5213:6c11:cd0:2748:2a39:ecea',
      url: 'http://[240e:338:5213:6c11:cd0:2748:2a39:ecea]:51864',
      interface: 'en1',
      family: 'IPv6',
    },
  ],
}

/**
 * 只有 IPv6 的机器：私网、公网都没有。
 *
 * 这是「可选项为空」那一支的**唯一**入口：退成「还没取到地址」等于用户在面板上看不到
 * 任何可用地址，而 IPv6 正是这台机器唯一能进来的路。
 */
const ipv6OnlyBook = { ok: true, port: 18787, preferred: '', lan: [], public: [], ipv6: addressBook.ipv6 }

/** 服务器那台：一条私网都没有，候选全落在公网那份上。 */
const serverBook = {
  ok: true,
  port: 18787,
  preferred: '',
  lan: [],
  public: [
    { address: '111.180.197.228', url: 'http://111.180.197.228:18787', interface: 'eth0', family: 'IPv4' },
    { address: '210.16.177.228', url: 'http://210.16.177.228:18787', interface: 'eth1', family: 'IPv4' },
  ],
}

const pairingProps = {
  status,
  pairing,
  addressBook,
  version: '0.5.80',
  busy: '',
  error: '',
  restartError: null,
  onRetryPairing: noop,
  onSavePreferred: noop,
  onEditPort: noop,
}
const cases = [
  ['ConnectionCard', h(Conn.ConnectionCard, { status, busy: '', onToggle: noop, onOpenLan: noop })],
  [
    'ConnectionCard（隧道被拒+局域网调整+旁挂异常）',
    h(Conn.ConnectionCard, {
      status: {
        ...status,
        enabled: false,
        lan: { ...status.lan, enabled: false, state: 'error', error: 'listen EADDRINUSE', port: 0 },
        sidecar: { ...status.sidecar, state: 'error', restartError: 'sidecar 已连续退出 3 次' },
        mirror: { ...status.mirror, ok: false, error: '推送失败', pushedAt: 0 },
        tunnel: { state: 'error', error: '隧道关闭: 1008 bad registration secret', registerSecretRequired: true, admissionHint: 'register-secret' },
      },
      busy: 'toggle',
      onToggle: noop,
      onChangePolicy: noop,
      onOpenLan: noop,
    }),
  ],
  ['ConnectionCard（白名单拒绝）', h(Conn.ConnectionCard, { status: { ...status, tunnel: { state: 'error', error: 'unknown instance: xyz', instanceNotAllowed: true, admissionHint: 'instance-allowlist' } }, busy: '', onToggle: noop, onOpenLan: noop })],
  // 这三处默认遮着（二维码、中转地址、手机该填的地址），断言的是「遮着的时候页面里有什么」：
  // 二维码**根本不在 DOM 里**（整块换成占位），地址只留「已隐藏」+ 一颗贴上无障碍名的
  // 「显示」按钮。点开之后是纯前端状态，`renderToString` 不留状态，要靠真浏览器点。
  ['PairingCard', h(Pair.PairingCard, pairingProps), 'aria-label="显示本地识别地址"'],
  ['PairingCard（二维码默认遮着）', h(Pair.PairingCard, pairingProps), '二维码已隐藏'],
  ['PairingCard（只有公网地址的机器）', h(Pair.PairingCard, { ...pairingProps, addressBook: serverBook }), 'aria-label="显示本地识别地址"'],
  ['PairingCard（拿不到二维码）', h(Pair.PairingCard, { ...pairingProps, pairing: null, error: '请先启用远程控制并保存配置' })],
  ['PairingCard（重启失败）', h(Pair.PairingCard, { ...pairingProps, busy: 'restart', restartError: 'spawn ENOENT' })],
  // 老宿主没有 `/api/relay/addresses`：退回配对接口给的那串 URL，只显示、不能选。
  ['PairingCard（老宿主没有地址库）', h(Pair.PairingCard, { ...pairingProps, addressBook: null }), 'aria-label="显示本地识别地址"'],
  // 左列只读展示（含运行中版本），控件都在右列的 PairingPolicyRows。
  ['PairingCard（运行中版本在左列）', h(Pair.PairingCard, pairingProps), '运行中版本'],
  ['PairingPolicyRows（权限档位在右列）', h(Pair.PairingPolicyRows, { status, busy: '', onChangePolicy: noop, onChangeTier: noop, onChangeAutoReview: noop, onChangeControlReport: noop }), '权限档位'],
  // 更新卡片先问宿主那四条 `/api/relay/update/*`，拿不到才退化成市场老路。
  // SSR 里 effect 不跑，两条分支都不进：这一遍只冒烟「标题 + 正在读状态」那一屏。
  // 完整分支要用真浏览器看 —— 这里没有全局 fetch 打桩。
  ['UpdateCard', h(Upd.UpdateCard, { version: '0.1.47', busy: '', onRestartSidecar: noop }), '插件更新'],
  ['UpdateCard（正在重启 sidecar）', h(Upd.UpdateCard, { version: '0.1.47', busy: 'restart', onRestartSidecar: noop })],
  // 收件文件卡：与 UpdateCard 同一个处境 —— 它先问 `/api/relay/inbox/status`，SSR 里
  // effect 不跑，所以这一遍只冒烟「标题 + 正在读收件目录」那一屏。
  ['InboxCard', h(Inbox.InboxCard), '收件文件'],
  ['NetworkConfigDialog', h(Dialog.RelayConfigDialog, { open: true, onOpenChange: noop, status, addressBook, lanUrls: pairing.lanUrls, busy: '', onSave: noop, onSavePreferred: noop })],
  ['NetworkConfigDialog（老宿主没有地址库）', h(Dialog.RelayConfigDialog, { open: true, onOpenChange: noop, status, addressBook: null, lanUrls: pairing.lanUrls, busy: 'lan', onSave: noop, onSavePreferred: noop })],
  ['PortDialog', h(Lan.PortDialog, { open: true, onOpenChange: noop, port: 18787, busy: '', onSave: noop })],
  ['PortDialog（正在提交）', h(Lan.PortDialog, { open: true, onOpenChange: noop, port: 51864, busy: 'lan', onSave: noop })],
  // 地址选择器单独过一遍：配对卡里那处地址默认遮着（见上一条注释），SSR 看不到内容，
  // 所以第三份（IPv6）到底画没画出来只能直接渲染这个组件看。
  ['AddressPicker（有私网 + 公网 + IPv6）', h(Picker.AddressPicker, { book: addressBook, port: 51864, value: '172.16.5.5', onChange: noop }), 'IPv6 直连'],
  ['AddressPicker（只有 IPv6）', h(Picker.AddressPicker, { book: ipv6OnlyBook, port: 18787, value: '', onChange: noop }), 'http://[240e:338:5213:6c11::998]:18787'],
  ['AddressPicker（老宿主没有 ipv6 字段）', h(Picker.AddressPicker, { book: serverBook, port: 18787, value: '', onChange: noop }), '公网地址'],
  ['Console（首屏）', h(Con.Console)],
  // 引导页只看得到第一页：后面几页靠页面内部状态推进，SSR 里 effect 不跑。
  // 四页的完整流程要用浏览器点（见 .../api/relay/panel/setup）。
  ['Onboarding（欢迎页）', h(Onb.Onboarding, {})],
  ['Onboarding（强制引导 setup）', h(Onb.Onboarding, { replay: true })],
  // 赞助那颗悬浮按钮：按钮文字与网络说明都得在；弹窗同样走 portal，SSR 是空串，
  // 收款地址 / 二维码要真浏览器点开看。
  ['SponsorButton', h(Spn.SponsorButton, {}), '赞助'],
  // 「给个 Star」：一颗直跳 GitHub 的链接（不是弹窗），所以 href 本身就值得钉 ——
  // 相对地址在桌面壳里会变成 `dsh-app://`，壳只把 http(s) 交给系统浏览器，点了没反应。
  ['StarButton', h(Star.StarButton, {}), '给个 Star'],
  ['StarButton（是绝对外链）', h(Star.StarButton, {}), 'href="https://github.com/WNLUO/dsh-mobile-plugin"'],
  // 日夜按钮只留三档版这一份实现：SSR 里读不到手动覆盖，默认跟随、下一步给的是夜间，
  // 冒烟无障碍名；语言菜单的弹层走 portal，SSR 出来是空串，清单与打勾要真浏览器点开看。
  ['ConsoleThemeToggle', h(Toggle.ConsoleThemeToggle, {}), 'aria-label="切换到夜间模式"'],
  ['LanguageMenu', h(Lang.LanguageMenu, {}), 'aria-label="界面语言"'],
  // 下载入口：按钮本身总是在，四条渠道在弹窗里 —— 弹窗未打开时不进 DOM（Base UI 走 portal），
  // 所以这一遍只冒烟按钮；四条链接有没有齐要看真浏览器点开（和上面几颗弹窗同一种处境）。
  ['DownloadAppButton', h(Dl.DownloadAppButton, {}), '下载 APP'],
]

let failed = 0
// 每条用例可以多带一个「必须出现的串」：分支只在特定状态下才渲染（例如「设置菜单那一半是旧的」），
// 光看「没崩」分不出「渲染了提示块」还是「这条分支根本没进去」。
for (const [label, element, must] of cases) {
  try {
    // 提示胶囊的 provider 与真实页面同款（见 `src/main.tsx`）：`useNotify` 在**渲染期**
    // 就取 `useToastManager()`，没有 provider 直接抛，卡片级用例会整片报假红。
    const html = renderToString(h(ToastProvider, {}, element))
    if (must && !html.includes(must)) {
      failed += 1
      console.log(`FAIL ${label}: 渲染出来了，但缺少「${must}」（这条分支没进去？）`)
      continue
    }
    console.log(`ok   ${label}  ${html.length} 字节`)
  } catch (err) {
    failed += 1
    console.log(`FAIL ${label}: ${err && err.message}`)
    console.log(String((err && err.stack) || '').split('\n').slice(1, 4).join('\n'))
  }
}

// ── 保存配置：宿主回了 200 但「没下发成功」时，界面必须当失败处理 ──────────────
//
// 宿主是**先落盘、再重启 sidecar**，所以 200 只说明存上了；隧道没注册上时原因在
// `applyError` 里（`lib/routes/control-plane.js` 那条路由的注释写明这一发是用户填完地址
// 之后唯一的反馈）。面板从前不读它，于是「改坏了、手机当场连不上」被说成「配置已保存」
// 还顺手关了窗。判据收在 `apiPost` 那一层，四个保存入口都从那一条走，所以冒烟它就够。
const realFetch = globalThis.fetch

/** 让下一次 `fetch` 回一份给定的 JSON（200，与宿主那条路由同形）。 */
function stubFetchJson(payload) {
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => payload,
  })
}

const api = await server.ssrLoadModule('/src/lib/api.ts')
const { t } = await server.ssrLoadModule('/src/lib/i18n/index.ts')

stubFetchJson({ ...status, applyError: 'tunnel register: ECONNREFUSED' })
try {
  await api.apiPost('/api/relay/config', { relayUrl: 'https://bad.example' })
  failed += 1
  console.log('FAIL 保存配置：宿主回了 applyError，apiPost 却当成成功（界面会报「已保存」并关窗）')
} catch (err) {
  const text = String((err && err.message) || err)
  // 期望的形状 = 字典里 `{message}` 前后那两截 + 宿主那句原话。
  const [head, tail] = t('panel.shell.applyFailed', { message: '\u0000' }).split('\u0000')
  const shaped = text.startsWith(head) && text.includes('tunnel register: ECONNREFUSED') && text.endsWith(tail)
  if (!shaped) {
    failed += 1
    console.log(`FAIL 保存配置：错误里没按字典拼上宿主的原因，拿到的是「${text}」`)
  } else {
    console.log('ok   保存配置：applyError 翻成一次失败，原因带在消息里')
  }
}

// 没有 applyError 时照旧成功 —— 别把每一发都当失败。
stubFetchJson({ ...status, applyError: null })
try {
  const view = await api.apiPost('/api/relay/config', { relayUrl: 'https://good.example' })
  if (view.relayUrl !== status.relayUrl) throw new Error('回来的不是宿主那份状态')
  console.log('ok   保存配置：没有 applyError 时照旧成功')
} catch (err) {
  failed += 1
  console.log(`FAIL 保存配置：没有 applyError 却被判成失败（${err && err.message}）`)
} finally {
  globalThis.fetch = realFetch
}

// 那句失败文案十门语言都得在，占位符也得一样。`panel.shell.*` 住在 shell.ts，
// 而键集对齐那条守卫（`test/panel-i18n.test.cjs`）按文件名把它跳过了 —— 漏一门就没人报。
const { SHELL } = await server.ssrLoadModule('/src/lib/i18n/messages/shell.ts')
{
  const own = Object.entries(SHELL).map(([language, table]) => [language, table['panel.shell.applyFailed']])
  const missing = own.filter(([, text]) => !text).map(([language]) => language)
  const wrongPlaceholder = own.filter(([, text]) => text && !text.includes('{message}')).map(([language]) => language)
  if (missing.length > 0 || wrongPlaceholder.length > 0) {
    failed += 1
    console.log(`FAIL panel.shell.applyFailed：缺 ${missing.join(',') || '无'}；不带 {message} 的 ${wrongPlaceholder.join(',') || '无'}`)
  } else {
    console.log(`ok   panel.shell.applyFailed 十门齐（${own.length} 门，都带 {message}）`)
  }
}

// 五个保存入口（中转地址 / 端口 / 配对策略 / 优先地址 / 审批自动审阅档，引导页那一发也是
// 中转地址）**都还在打那条路由**：谁把它换成别的写法，上面那条判定就再也盖不到它了。
// 按各自提交的字段认，不按出现次数认 —— 少一处就是有一项保存悄悄不走这条判定了。
const SAVE_FIELDS = [
  'patch',
  '{ pairingPolicy }',
  '{ lanPort: port }',
  '{ preferredLanAddress: address }',
  '{ approvalAutoReview: enabled }',
]
for (const [file, fields] of [['Console.tsx', SAVE_FIELDS], ['Onboarding.tsx', ['patch']]]) {
  const text = await readFile(new URL(`../src/${file}`, import.meta.url), 'utf8')
  const lost = fields.filter((field) => {
  const direct = `apiPost<StatusView>('/api/relay/config', ${field}`
  const viaHelper = `postConfig(${field}`
  return !text.includes(direct) && !text.includes(viaHelper)
})
  if (lost.length > 0) {
    failed += 1
    console.log(`FAIL ${file} 这些保存不走 apiPost('/api/relay/config') 了：${lost.join(' / ')}`)
  } else {
    console.log(`ok   ${file} 的 ${fields.length} 个保存入口都还走 apiPost('/api/relay/config')`)
  }
}

// 统一入口本身仍必须认 applyError：失败要报原话，但状态照回填（开关点下即变）。
const consoleSrc = await readFile(new URL('../src/Console.tsx', import.meta.url), 'utf8')
if (!consoleSrc.includes("apiPost<StatusView & { applyError?: string }>('/api/relay/config', patch, { keepApplyError: true })")
  || !consoleSrc.includes("setStatus(payload)")) {
  failed += 1
  console.log('FAIL 配置保存：下发失败时没回填宿主状态，开关要刷新才会变')
} else {
  console.log('ok   配置保存：下发失败仍报错，同时回填状态让开关即时生效')
}

// ── 退役中转地址：展示层标停用、提示换线路，普通自建地址完全不受影响 ──────────
//
// 11-29 退役只撤掉了配置写入与选路，老配置残留仍会让插件每轮重连 ECONNREFUSED。
// 面板从前只看 `tunnel.state`，把残留报成普通「连接失败」，用户不知道该换线路。
// 这里钉住：退役 host 精确匹配、文案/色调降级、自建地址照旧、真连着的同名自建不误报。
const format = await server.ssrLoadModule('/src/lib/format.ts')
const retiredHosts = ['ai-hub-de-1.wnluo.com', 'ai-hub-jd-1.wnluo.com', 'dsh.iouf.cn', 'dsh.yfyidc.cn']
const retiredUrl = `https://${retiredHosts[0]}`
const customUrl = 'https://my-own-relay.example.org'

function guard(label, ok) {
  if (ok) console.log(`ok   ${label}`)
  else {
    failed += 1
    console.log(`FAIL ${label}`)
  }
}

for (const host of retiredHosts) {
  guard(`退役域名 ${host} 被识别`, format.isRetiredRelayUrl(`https://${host}/tunnel`) === true)
}
for (const url of [
  `https://sub.${retiredHosts[0]}`,
  `https://not-${retiredHosts[0]}`,
  `https://${retiredHosts[0]}.example.org`,
  customUrl,
  '',
  null,
]) {
  guard(`非退役地址 ${url || '(空)'} 不受影响`, format.isRetiredRelayUrl(url) === false)
}
guard('退役地址的 error 档色调降为 off', format.tunnelTone('error', retiredUrl) === 'off')
guard('普通自定义地址的 error 档仍是 error', format.tunnelTone('error', customUrl) === 'error')
guard('退役地址显示停用提示', format.tunnelText('error', retiredUrl) === t('panel.connection.tunnelRetired'))
guard('普通自定义地址仍显示连接失败', format.tunnelText('error', customUrl) === t('panel.status.error'))
guard('真连着的同名自建中转不误报停用', format.tunnelTone('connected', retiredUrl) === 'ok')

const connectionProps = (relayUrl) => ({
  status: {
    ...status,
    relayUrl,
    tunnel: { state: 'error', error: 'tunnel register: ECONNREFUSED 127.0.0.1:443' },
  },
  addressBook,
  busy: '',
  port: 51864,
  version: '0.5.80',
  versionIssues: [],
  onOpenPortSettings: noop,
  onStopFrp: noop,
  onManageTailcat: noop,
  onManageP2P: noop,
  onManageCloudflare: noop,
  onManageCloudflareNamed: noop,
  onManageZeroNews: noop,
  restartError: null,
})
const retiredHtml = renderToString(h(ToastProvider, {}, h(Conn.ConnectionCard, connectionProps(retiredUrl))))
const customHtml = renderToString(h(ToastProvider, {}, h(Conn.ConnectionCard, connectionProps(customUrl))))
guard('退役地址的格子渲染出停用提示与换线说明',
  retiredHtml.includes(t('panel.connection.tunnelRetired'))
  && retiredHtml.includes(t('panel.connection.tunnelRetiredHint'))
  && !retiredHtml.includes('ECONNREFUSED'))
guard('普通自定义地址渲染仍是连接失败，且不出现换线说明',
  customHtml.includes(t('panel.status.error'))
  && !customHtml.includes(t('panel.connection.tunnelRetired'))
  && !customHtml.includes(t('panel.connection.tunnelRetiredHint')))

// ── 桌面壳启动失败：按原因码给可执行提示，通用兜底仍在，11 门语言键齐 ────────────
// 壳的 panic 正文不外发，只有归类后的原因码到前端；这里钉住映射、兜底与文案本身。
const remote = await server.ssrLoadModule('/src/lib/remote-computers.ts')
const { REMOTE_COMPUTERS: RC } = await server.ssrLoadModule('/src/lib/i18n/messages/remote-computers.ts')
guard('权限失败归到权限文案键', remote.shellFallbackKey('shell-permission') === 'panel.remote.shellPermission')
guard('WebView 运行库失败归到 WebView 文案键', remote.shellFallbackKey('shell-webview') === 'panel.remote.shellWebview')
guard('远端首页无内容 / 超时没标题各自归到对应文案键',
  remote.shellFallbackKey('shell-no-page') === 'panel.remote.shellNoPage'
  && remote.shellFallbackKey('shell-no-title') === 'panel.remote.shellNoTitle')
guard('未知原因与没原因都走通用兜底',
  remote.shellFallbackKey('shell-generic') === 'panel.remote.shellFellBack'
  && remote.shellFallbackKey(undefined) === 'panel.remote.shellFellBack'
  && remote.shellFallbackKey('whatever') === 'panel.remote.shellFellBack')
// 卡片确实按原因码挑文案，不是写死通用那句。
const cardSrc = await readFile(new URL('../src/components/RemoteComputersCard.tsx', import.meta.url), 'utf8')
guard('卡片按原因码选回退文案', cardSrc.includes('t(shellFallbackKey(result.shellFailReason))'))
// 11 门语言都要有这几条回退文案，且不是空串；简中那条权限文案得真给可执行指引。
for (const key of ['panel.remote.shellPermission', 'panel.remote.shellWebview', 'panel.remote.shellNoPage', 'panel.remote.shellNoTitle']) {
  const missing = Object.entries(RC).filter(([, table]) => !table[key]).map(([language]) => language)
  guard(`${key} 多语言键齐（缺：${missing.join(',') || '无'}）`, missing.length === 0 && Object.keys(RC).length === 11)
}
guard('权限文案含换目录与停客户端指引',
  RC['zh-Hans']['panel.remote.shellPermission'].includes('目录')
  && RC['zh-Hans']['panel.remote.shellPermission'].includes('客户端'))
guard('WebView2 文案含运行库修复指引', RC['zh-Hans']['panel.remote.shellWebview'].includes('WebView2'))

// ── 一键搭建写回：总开关关着先提示，页面上给「打开远程访问并重试」────────────────
//
// 页面本身要真浏览器点（开关状态来自轮询，点完才重跑写回），这里钉住能静态验的部分：
// 关闭时有那颗按钮和说明、按钮点击先打 relay/toggle {enabled:true} 再重试写回、
// 只有读到 enabled === false 才挂提示条、文案十一门齐全。
const { SetupRelaySwitchPrompt } = await server.ssrLoadModule('/src/components/SetupRelaySwitchPrompt.tsx')
const { SETUP: SETUP_TABLE } = await server.ssrLoadModule('/src/lib/i18n/messages/setup.ts')
const promptHtml = renderToString(h(SetupRelaySwitchPrompt, { busy: false, error: '', onEnable: noop }))
guard('总开关关着时出现说明与「打开远程访问并重试」',
  promptHtml.includes(t('panel.setup.relayOffTitle'))
  && promptHtml.includes(t('panel.setup.relayOffHint'))
  && promptHtml.includes(t('panel.setup.relayEnableAndRetry')))
const enablingHtml = renderToString(h(SetupRelaySwitchPrompt, { busy: true, error: '', onEnable: noop }))
guard('正在打开时按钮换成进行中并禁用',
  enablingHtml.includes(t('panel.setup.relayEnabling')) && enablingHtml.includes('disabled'))
const promptErrorHtml = renderToString(h(SetupRelaySwitchPrompt, { busy: false, error: 'toggle failed', onEnable: noop }))
guard('打开失败的原因显示在提示条里', promptErrorHtml.includes('toggle failed'))

const setupPageSrc = await readFile(new URL('../src/components/AISetupPage.tsx', import.meta.url), 'utf8')
guard('按钮点击路径先调 relay/toggle {enabled:true} 再自动重试写回',
  setupPageSrc.includes("apiPost('/api/relay/toggle', { enabled: true }")
  && setupPageSrc.includes('await deployNext()'))
guard('只有读到 enabled === false 才提示，且完成态不再挂提示条',
  setupPageSrc.includes('view.enabled === false')
  && setupPageSrc.includes("relayOff && deployState?.status !== 'done' ? (")
  && setupPageSrc.includes('<SetupRelaySwitchPrompt'))

for (const key of ['panel.setup.relayOffTitle', 'panel.setup.relayOffHint', 'panel.setup.relayEnableAndRetry', 'panel.setup.relayEnabling']) {
  const missing = Object.entries(SETUP_TABLE).filter(([, table]) => !table[key]).map(([language]) => language)
  guard(`${key} 十一门语言齐全（缺：${missing.join(',') || '无'}）`, missing.length === 0 && Object.keys(SETUP_TABLE).length === 11)
}

await server.close()
process.exit(failed ? 1 : 0)
