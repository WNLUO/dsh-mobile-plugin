// 2026-12-10：拆掉卡片外框（用户要求去掉弧形容器），内容直接铺在页面上。
// 2026-12-10：删掉信息管理标签与收件文件区域；语音输入页重构成服务商入口卡片 + 便捷配置。
// 2026-12-10：顶栏删掉日夜切换与语音输入两颗按钮（语音已并入标签，主题跟随 DSH）。
// 2026-12-10：顶栏下方加四个标签（控制台 / 网络配置 / 赞助合作 / 语音输入），主页内容按标签分页；侧边合作刘海改成合作标签页，语音输入从独立页并进来。
// 2026-12-09：顶栏中间那块空区放 ModelGo 入口（合作卡的缩略版），点开直接去注册页。
// 2026-12-03：撤掉群码入口，顶栏这一排只剩 Star 与赞助两颗。
// 2026-11-29：端口设置入口挪到连接卡局域网端口那行的图标按钮，顶栏文字按钮撤掉。
// 2026-11-29：顶栏语音入口接入 Button 组件。
// 2026-11-29：控制台顶栏加「端口设置」文字按钮，开同一个端口弹窗（含备用入口口）。
// 2026-11-27：服务商面板未接入时给「登录」按钮，Console 把进服务商页的回调传给网络配置区。
// 2026-11-27：服务商面板断开/重置后回调重读 status，连接卡那行不再等下一轮轮询。
// 2026-11-27：服务商线路标题右边加中国/国际标签，首页传「详细配置」回调给网络配置区。
// 2026-11-27：国内服务商只留 ZeroNews，节点小宝与 FRP 的配置页从路由撤掉（宿主能力保留）。
// 2026-11-26 用户要求：顶栏的重启 / 检查更新 / 收件箱三颗按钮从前端撤掉，功能逻辑与接口不动。
// 2026-11-25：兜底仍不可用时弹端口冲突指引，按钮直接打开已有的端口设置弹窗。
// 2026-11-24 用户要求：更新按钮挪到顶栏后底部横条空了，撤掉固定高度的空容器，组件逻辑照旧。
// 2026-11-24：远程控制总开关按 applyError 报下发失败，不再弹「已停用/已启用」的成功回执。
// 2026-11-24：重启 sidecar / 检查更新两颗图标按钮从更新卡挪进顶栏，位置在这页给。
// 2026-11-24：顶栏那颗「网络配置」按钮已撤——配置自 11-23 起铺在首页，按钮只把它滚进视野，多余。
// 固定端口与端口号通过同一次配置保存。
// Cloudflare 兜底的管理弹窗在这里挂载，连接卡那行「管理」打开它。
/**
 * 面板控制台（`/api/relay/panel/console`，也是面板主页）：桌面端那颗手机图标点开的那一窗。
 *
 * 定位：**面板唯一的主页**（2026-11-15 起取代了原先的网页设置页，老版 `App.tsx` 已下线）。
 * 它不另画一套控件，而是把那些功能块（配对二维码、连接状态、已绑定设备、插件更新、收件
 * 目录、公告、网页管理窗口）与它们全部弹窗都接进来，只把**页面编排**重做一遍：没有大标题、
 * 没有说明段，顶上一条紧凑的状态栏，下面内容按屏幕宽度自己铺开、整页可以滚动。重要的事
 * （扫码、连没连上）排最前。
 *
 * 这一页最常出现的地方是 DSH 里嵌的那一窗（`lib/client.js` 的 `openConsole`），而那一窗
 * **收起时不销毁**、下次直接亮回来 —— 所以这一页的轮询由 `pageVisible()` 统一判「现在该不该
 * 跑」（父窗口收起时会通知，见 `lib/embed-visibility.ts`），别写回裸的 `document.hidden`。
 *
 * 设备卡按连接卡高度封顶，多出来的在卡内滚动。
 */
// 控制台按实际状态报告就绪，FRP 随父窗保存，地址读取错误可独立重试。
// 2026-12-09 用户要求：顶栏那枚状态点与版本徽标一并撤掉，这一条从 Star / 赞助那一组开始。
// 2026-11-20 用户要求：顶栏不再写设备名。
import { Alert, AlertDescription, AlertIcon, AlertTitle } from '@appica/ui-react/alert'
import { Spinner } from '@appica/ui-react/spinner'
import { useCallback, useEffect, useRef, useState } from 'react'

import { ConsoleTabs, type ConsoleTab } from './components/ConsoleTabs.tsx'
import { CloudflareDialog } from './components/CloudflareDialog.tsx'
import { CloudflarePage } from './components/CloudflarePage.tsx'
import { GlobalLinesPage } from './components/GlobalLinesPage.tsx'
import { ConnectionCard } from './components/ConnectionCard.tsx'
import { LanguageMenu } from './components/LanguageMenu.tsx'
import { NetworkPanel } from './components/NetworkPanel.tsx'
import { PanelWindowActions } from './components/PanelWindowActions.tsx'
import { DevicesCard } from './components/DevicesCard.tsx'
import { FloatingActions } from './components/FloatingActions.tsx'
import type { Issue } from './components/IssueMark.tsx'
import { PairingCard } from './components/PairingCard.tsx'
import { ModelGoTopBarEntry, PartnerPage } from './components/PartnerRail.tsx'
import { P2PDialog } from './components/P2PDialog.tsx'
import { PortDialog } from './components/PortDialog.tsx'
import { PortConflictDialog, portConflictReason } from './components/PortConflictDialog.tsx'
import { RelayConfigDialog } from './components/RelayConfigDialog.tsx'
import { TailcatDialog } from './components/TailcatDialog.tsx'
import { UpdateCard } from './components/UpdateCard.tsx'
import { VoicePage } from './components/VoicePage.tsx'
import {
  apiGet,
  apiPost,
  errorText,
  lanFallbackReason,
  stopFrp,
  pairingRenewIn,
  type AddressBook,
  type ConfigPatch,
  type PairingInfo,
  type PairingPolicy,
  type StatusView,
} from './lib/api.ts'
import { pageVisible } from './lib/embed-visibility.ts'
import { hashOfPage, pageFromHash, type NetworkPage, type NetworkProvider, type ProviderPage } from './lib/network-region.ts'
import { reportPanelState } from './lib/panel-load.ts'
import { t } from './lib/i18n/index.ts'
import { useNotify } from './lib/notify.ts'

/**
 * 这一页轮询的相位偏移。
 *
 * 设备卡（`DevicesCard`）自己有一条 3 秒轮询，两条都从挂载那一刻起算就会永远同拍：每 3 秒
 * 两发请求一起到宿主、回来又一起触发重画，慢机器上就是隔一会儿顿一下。晚 1.5 秒起跑，
 * 两条就落在彼此的间隙里。**不追求精确**，只要不重合。
 */
const STATUS_PHASE_OFFSET_MS = 1500;

/**
 * 首屏落地之后再补次要请求的等待。
 *
 * 这一窗打开那一刻，七条接口原先是一起发的；其中 `/api/relay/pairing` 要在宿主里现开一次
 * 隧道配对窗口（实测 0.8～3 秒，偶尔更久），而它换来的二维码本来就遮在「显示」按钮后面。
 * 让它排到首屏出来之后，打开那一下就不会被它拖住。
 */
const AFTER_FIRST_PAINT_MS = 600;

export function Console() {
  const [status, setStatus] = useState<StatusView | null>(null)
  const [fatal, setFatal] = useState('')
  const [busy, setBusy] = useState('')
  const [pairing, setPairing] = useState<PairingInfo | null>(null)
  const [pairingError, setPairingError] = useState('')
  const [addresses, setAddresses] = useState<AddressBook | null>(null)
  const [addressError, setAddressError] = useState('')
  /** 更新卡报上来的版本对不上详情，挂到左列「运行中版本」那行。 */
  const [versionIssues, setVersionIssues] = useState<Issue[]>([])
  /**
   * 主页当前停在哪个标签（控制台 / 网络配置 / 赞助合作 / 语音输入）。只在主页这一层有效：
   * 进入 voice / 线路子页时标签栏跟着顶栏一起隐藏，返回后仍停在原来的标签。
   */
  const [tab, setTab] = useState<ConsoleTab>('console')
  /**
   * 线路分页（国内 / 国际 → 服务商各一页）是独立页，地址进 hash，刷新与前进后退都停在同一页。
   */
  const pageFromLocation = (): NetworkPage => (typeof window !== 'undefined' && window.location
    ? pageFromHash(window.location.hash)
    : 'home')
  const [page, setPage] = useState<NetworkPage>(pageFromLocation)
  // 浏览器前进 / 后退或手改 hash 时，让视图跟着地址走。
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
    const sync = () => setPage(pageFromLocation())
    window.addEventListener('hashchange', sync)
    return () => window.removeEventListener('hashchange', sync)
  }, [])
  /** 换页只写 hash 一处，地址栏与视图不会各说各的。`replace` 用于「返回上一层」，别堆历史。 */
  const showPage = (next: NetworkPage, replace = false) => {
    setPage(next)
    if (typeof window === 'undefined' || !window.location) return
    const hash = hashOfPage(next)
    const base = window.location.pathname + window.location.search
    const url = hash ? `${base}#${hash}` : base
    if (replace && typeof history !== 'undefined' && typeof history.replaceState === 'function') history.replaceState(null, '', url)
    else if (hash) window.location.hash = hash
    else window.location.hash = ''
  }
  /** 进地区子页：地址栏留一层历史，浏览器返回键就回首页。 */
  const openRegion = (region: 'global') => showPage(region)
  const backToHome = () => showPage('home', true)
  /** 进服务商页：地址栏留一层历史，浏览器返回键回地区页。 */
  const openProvider = (provider: NetworkProvider) => {
    // 现在只有 Cloudflare 还有自己的服务商页；国内走原地一键接入，不再有 ZeroNews 子页。
    if (provider !== 'cloudflare') return
    showPage('global/cloudflare' as ProviderPage)
  }
  /** 从服务商页退回它所属的地区页（不堆历史）。 */
  const backToRegion = (region: 'global') => showPage(region, true)
  const [portOpen, setPortOpen] = useState(false)
  const [tailcatOpen, setTailcatOpen] = useState(false)
  const [p2pOpen, setP2POpen] = useState(false)
  const [cloudflareOpen, setCloudflareOpen] = useState(false)
  const notify = useNotify()
  useEffect(() => {
    if (status) reportPanelState('ready')
    else if (fatal) reportPanelState('error', fatal)
  }, [status, fatal])

  /**
   * 连接状态卡与「已绑定设备」并排：设备区高度跟左边连接卡一致，设备少时也撑着、不缩。
   * 连接卡内容较稳，量它的实际高度套给设备卡；设备多了在卡内滚动，不再把整列撑长。
   */
  const connectionRef = useRef<HTMLDivElement | null>(null)
  const devicesRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const el = connectionRef.current
    if (!el || typeof ResizeObserver === 'undefined') return undefined
    // 直接把测到的高度写到设备卡节点上，不 setState：拖窗口时高度每帧都在变，一旦走 state
    // 就会整页 Console 跟着每帧重渲染，正是拖拽卡顿的来源。命令式改一个内联样式就够了。
    const measure = () => {
      const height = el.getBoundingClientRect().height
      const target = devicesRef.current
      if (target) target.style.height = height > 0 ? `${Math.round(height)}px` : ''
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
    // tab 切回控制台时这两张卡重新挂载，依赖里带上 tab 才会重新量一次。
  }, [status, tab])

  const loadStatus = useCallback(async () => {
    try {
      setStatus(await apiGet<StatusView>('/api/relay/status'))
      setFatal('')
    } catch (err) {
      setFatal(errorText(err))
    }
  }, [])

  const loadPairing = useCallback(async () => {
    setPairingError('')
    try {
      setPairing(await apiGet<PairingInfo>('/api/relay/pairing'))
      setPairingError('')
    } catch (err) {
      setPairing(null)
      setPairingError(errorText(err))
    }
  }, [])

  const loadAddresses = useCallback(async () => {
    try {
      setAddresses(await apiGet<AddressBook>('/api/relay/addresses'))
      setAddressError('')
    } catch (err) {
      setAddresses(null)
      setAddressError(errorText(err))
    }
  }, [])

  // 3 秒一轮，页面切到后台就停。
  //
  // 首拍必须**当场**发（整页在拿到状态之前只有一圈转圈），但此后那一串要跟设备卡自己的
  // 3 秒轮询**错开相位**（2026-11-13）：两条都从挂载那一刻起算，于是每 3 秒两发请求永远
  // 同时到达，宿主一起排队、主线程一起重画。这里补一次 1.5 秒的起跑偏移，两条就落在彼此
  // 的间隙里；差值不用精确，错开一拍就够。
  useEffect(() => {
    const tick = () => {
      if (!pageVisible()) return
      void loadStatus()
    }
    tick()
    let timer = 0;
    const offset = window.setTimeout(() => {
      timer = window.setInterval(tick, 3000)
    }, STATUS_PHASE_OFFSET_MS)
    document.addEventListener('visibilitychange', tick)
    return () => {
      window.clearTimeout(offset)
      if (timer) window.clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [loadStatus])

  /**
   * 打开这一窗时**先让首屏落地，再补次要的那几发**。
   *
   * 原先挂载那一刻七条接口是并发的（状态 / 配对 / 地址 / 更新 / 收件 …），其中
   * `/api/relay/pairing` 要在宿主里现开一次隧道配对窗口，实测 0.8～3 秒、偶尔更久 ——
   * 它跟首屏那一屏无关（二维码本来就在「显示」按钮后面），却和另外几发抢同一个线程与同一条
   * 连接，用户看到的就是「点开先卡一两秒」。现在把它排到首屏出来之后单独跑。
   */
  useEffect(() => {
    if (!status?.enabled) return undefined
    const timer = window.setTimeout(() => void loadPairing(), AFTER_FIRST_PAINT_MS)
    return () => window.clearTimeout(timer)
  }, [status?.enabled, loadPairing])

  // 配对成功那一刻宿主换掉码：`pairingCode` 一变就重取。
  useEffect(() => {
    if (!status?.enabled || !pairing) return
    if (status.pairingCode && pairing.pairingCode !== status.pairingCode) void loadPairing()
  }, [status?.pairingCode, status?.enabled, pairing, loadPairing])

  // 隧道段临期前续一次；失败留着屏幕上那张（与主页同一条口径）。
  const renewPairing = useCallback(async () => {
    try {
      setPairing(await apiGet<PairingInfo>('/api/relay/pairing'))
      setPairingError('')
    } catch {
      /* 留着原来那张。 */
    }
  }, [])

  useEffect(() => {
    if (!status?.enabled) return
    const wait = pairingRenewIn(pairing)
    if (wait === null) return
    const timer = window.setTimeout(() => void renewPairing(), wait)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 按每一版新码的 expiresAt 重排
  }, [pairing, status?.enabled, renewPairing])

  useEffect(() => {
    if (!status?.enabled) return undefined
    // 地址库只喂「本地识别地址」那个弹窗与网络配置，同样不必跟首屏抢。挂在 `pairing` 上是因为
    // 换码 / 改端口之后候选地址可能跟着变（与主页那条同一个口径）。
    const timer = window.setTimeout(() => void loadAddresses(), AFTER_FIRST_PAINT_MS)
    return () => window.clearTimeout(timer)
  }, [status?.enabled, pairing, loadAddresses])

  // 网络配置内联在首页：地址库与配对信息由上面那两发（首屏之后补跑）带上，不再按页面单拉。

  /**
   * 全局 busy 的真相放在 ref 里：`busy` 状态给界面渲染用，但并发进来的第二个 `act`
   * 读不到还没生效的 `busy`，会把手上的操作覆盖掉、再提前清空。用 `busyRef` 挡住并发，
   * 并保证只有发起的那一次才把 busy 清回空串。
   */
  const busyRef = useRef('')
  const act = useCallback(async (label: string, run: () => Promise<void>) => {
    if (busyRef.current !== '') return
    busyRef.current = label
    setBusy(label)
    try {
      await run()
    } catch (err) {
      notify('error', errorText(err))
    } finally {
      busyRef.current = ''
      setBusy('')
    }
  }, [notify])

  const toggle = (enabled: boolean) =>
    act('toggle', async () => {
      const payload = await apiPost<StatusView & { applyError?: string }>('/api/relay/toggle', { enabled }, { keepApplyError: true })
      setStatus(payload)
      if (enabled) {
        await loadPairing()
      } else {
        setPairing(null)
        setPairingError('')
      }
      if (payload.applyError) {
        notify('error', t('panel.shell.toggleApplyFailed', { message: payload.applyError }))
      } else {
        notify('soft', enabled ? t('panel.shell.remoteEnabled') : t('panel.shell.remoteDisabled'))
      }
    })

  const restartSidecar = () =>
    act('restart', async () => {
      const payload = await apiPost<{ status: StatusView }>('/api/relay/restart-sidecar')
      setStatus(payload.status)
      notify('soft', t('panel.shell.sidecarRestarted'))
    })

  /**
   * 保存网络配置。
   *
   * FRP 的导入在它自己那一栏里完成（导入即启动 frpc、地址写进独立的 `frpUrl`），不再借保存
   * 这一步捎带：那条隧道现在是一条独立线路，和用户手填的「TCP 直连」互不相干。
   */
  const saveConfig = (patch: ConfigPatch) =>
    act('config', async () => {
      try {
        setStatus(await apiPost<StatusView>('/api/relay/config', patch, { timeoutMs: 60_000 }))
      } catch (error) {
        throw error
      }
      await Promise.all([loadPairing(), loadAddresses()])
      notify('soft', t('panel.shell.configSaved'))
    })

  const stopFrpTunnel = () => {
    if (!window.confirm(t('panel.frp.stopConfirm'))) return
    void act('frp', async () => {
      await stopFrp()
      await Promise.all([loadStatus(), loadAddresses(), loadPairing()])
    })
  }

  /**
   * 改配置：宿主回包带 applyError 时配置也已经落盘。把新状态照常写回，开关当场生效；
   * 下发失败仍按原口径报错，不说成「保存成功」。
   */
  const postConfig = (patch: ConfigPatch, okKey: string) =>
    act('config', async () => {
      const payload = await apiPost<StatusView & { applyError?: string }>('/api/relay/config', patch, { keepApplyError: true, timeoutMs: 60_000 })
      setStatus(payload)
      if (payload.applyError) {
        notify('error', t('panel.shell.applyFailed', { message: payload.applyError }))
      } else {
        notify('soft', t(okKey))
      }
    })

  const savePolicy = (pairingPolicy: PairingPolicy) =>
    postConfig({ pairingPolicy }, pairingPolicy === 'code' ? 'panel.shell.deviceAllowed' : 'panel.shell.deviceDenied')

  const saveLanPort = (port: number, lanPortFixed: boolean, ingressPort: number) =>
    act('lan', async () => {
      setStatus(await apiPost<StatusView>('/api/relay/config', { lanPort: port, lanPortFixed, tunnelIngressPort: ingressPort }))
      setPortOpen(false)
      await loadPairing()
      notify('soft', t('panel.shell.lanSaved'))
    })

  const savePreferredLanAddress = (address: string) =>
    act('lan', async () => {
      setStatus(await apiPost<StatusView>('/api/relay/config', { preferredLanAddress: address }))
      await Promise.all([loadPairing(), loadAddresses()])
      notify('soft', address ? t('panel.shell.preferredAddress', { address }) : t('panel.shell.preferredAuto'))
    })

  /**
   * 刷新二维码：作废当前这张码、换一张新的（放大弹窗底部那颗）。
   *
   * 新码与状态**同一拍落**：先拿到新码再一起 set，弹窗里的图不会经历「先清空再重画」
   * 的那一帧。旧码/旧截图的票据随 `rotatePairing` 一并作废。
   */
  const refreshQr = () =>
    act('pairing', async () => {
      const next = await apiPost<StatusView>('/api/relay/regenerate')
      const info = await apiGet<PairingInfo>('/api/relay/pairing')
      setPairing(info)
      setPairingError('')
      setStatus(next)
      notify('soft', t('panel.pairing.qrRefreshed'))
    })

  if (!status) {
    return (
      <main className="mx-auto flex w-full max-w-5xl flex-col gap-3 p-5">
        {fatal ? (
          <p className="text-sm text-error">{fatal}</p>
        ) : (
          <p className="flex items-center gap-2 text-sm text-foreground-muted">
            <Spinner />
            {t('panel.shell.readingStatus')}
          </p>
        )}
      </main>
    )
  }

  return (
    <main className="mx-auto flex w-full max-w-[1200px] flex-col gap-4 p-4 sm:px-6 sm:py-5">
      {/* 顶上一条窄栏：只剩「现在怎么样」与两个出口。没有大标题、没有说明段 ——
          那一屏的空间要留给二维码和设备。 */}
      {page !== 'home' ? null : (
      <header className="flex flex-wrap items-center gap-x-3 gap-y-2">
        {/* 2026-12-09 用户要求：原先顶栏最左边那枚状态点与版本徽标一并撤掉，这一条从 Star 开始。
            版本号在下面的「运行中版本」那行与更新卡里都还在，不会丢。 */}
        <FloatingActions compact />
        {busy ? (
          <span className="inline-flex items-center gap-1.5 text-xs text-foreground-muted">
            <Spinner />
            {t('panel.shell.busy')}
          </span>
        ) : null}
        <div className="ml-auto flex flex-wrap items-center gap-1">
          {/* 顶栏中间那块一直空着，2026-12-09 用户要求专门拿来放 ModelGo 的入口：
              排在右侧这组最前面，宽屏正好落在空区里；窄屏跟着这组一起换行，不会挤成一团。 */}
          <ModelGoTopBarEntry />
          {/* 2026-11-17：原先这里有「报错调试」与「重新连接」两颗——调试页整体删掉；
              2026-11-20 用户要求：公告按钮与它的弹窗一并删掉。 */}
          {/* 2026-12-10 用户要求：语音输入按钮撤掉（已并进第五个标签）；日夜按钮也撤掉，主题跟随 DSH。 */}
          {/* 2026-11-17 用户要求：语言排在顶栏最右。语言是「这一页怎么显示」；
              2026-11-26 用户要求：原先这排的重启 / 检查更新 / 收件箱三颗撤掉，功能逻辑不动。 */}
          <LanguageMenu />
          {/* 内嵌窗的窗口操作（浏览器打开 / 关闭）画在页面里，动作交回外壳执行。 */}
          <PanelWindowActions />
        </div>
      </header>
      )}

      {/* 2026-12-10：顶栏下方一排标签，左对齐；Appica line 样式的指示条会滑到当前标签。 */}
      {page === 'home' ? (
        <div className="border-b border-border-muted pb-1">
          <ConsoleTabs value={tab} onValueChange={setTab} />
        </div>
      ) : null}

      {fatal ? (
        <Alert variant="error">
          <AlertIcon />
          <AlertTitle>{t('panel.shell.statusFailed')}</AlertTitle>
          <AlertDescription>{fatal}</AlertDescription>
        </Alert>
      ) : null}

      {/*
        主页内容按四个标签分页（2026-12-10）：
        · 控制台：顶栏整卡（配对二维码 + 流量图）+「连接状态 + 已绑定设备」并排；
        · 网络配置：中转 / 直连 / 局域网与 IPv6 / FRP 的整卡（原来铺在首页第二行）；
        · 赞助合作：合作方卡片 + 咨询弹窗（原来是侧边刘海面板）；
        · 语音输入：服务商入口卡片 + 选中那一家的配置。
        线路子页（国际 / 服务商）仍是独立页，盖在这些之上，地址进 hash。
      */}
      {page === 'home' && tab === 'console' ? (
        <div className="flex flex-col gap-8">
          {/*
            上半：左边是「配对上手机」这件事（二维码 + 三个开关），右边是链路当前的读数与
            版本。不再给两块加标题 —— 二维码和曲线自己说明是什么，标题只会多一行噪音。
          */}
          <section className="flex flex-col gap-6 min-[880px]:flex-row">
            <div className="min-w-0 min-[880px]:w-[46%]">
              <PairingCard
                bare
                status={status}
                pairing={pairing}
                busy={busy}
                error={pairingError}
                onRetryPairing={() => void loadPairing()}
                onRefreshQr={() => void refreshQr()}
                onChangePolicy={(policy) => void savePolicy(policy)}
                onToggleRemote={(enabled) => void toggle(enabled)}
              />
            </div>
            {/*
              右列宽屏用绝对定位填满：它的高度完全由左列决定，图表自身内容不参与撑高整行，
              避免把左列下面撑出空白。窄屏单列时退回普通文档流。
            */}
            <div className="relative min-w-0 min-[880px]:w-[54%]">
              <div className="min-[880px]:absolute min-[880px]:inset-0">
                <NetworkPanel status={status} />
              </div>
            </div>
          </section>

          {/* 版本与维护动作：安静地跟在上面一块之后。 */}
          <UpdateCard
            bare
            version={status.appVersion || ''}
            busy={busy}
            onRestartSidecar={() => void restartSidecar()}
            onIssues={setVersionIssues}
          />

          {/*
            下半：左「这条链路现在什么样」、右「哪些手机连着」。两列之间只隔一条发丝线，
            行的语义（平台、端口、设备名）已经说明各自是什么，不再另立标题。
          */}
          <section className="grid grid-cols-1 gap-x-10 gap-y-6 border-t border-border-muted pt-6 md:grid-cols-2">
            <div ref={connectionRef} className="min-w-0">
              <ConnectionCard
                status={status}
                addressBook={addresses}
                busy={busy}
                port={pairing?.lanPort ?? status.lan.port}
                portAdjusted={pairing?.lanPortAdjusted}
                onOpenPortSettings={() => setPortOpen(true)}
                version={status.appVersion || ''}
                versionIssues={versionIssues}
                onStopFrp={stopFrpTunnel}
                onManageTailcat={() => setTailcatOpen(true)}
                onManageP2P={() => setP2POpen(true)}
                onManageCloudflare={() => setCloudflareOpen(true)}
                onManageCloudflareNamed={() => openProvider('cloudflare')}
                onManageZeroNews={() => setTab('network')}
                restartError={status.sidecar.restartError}
              />
            </div>
            <div ref={devicesRef} className="min-h-0 min-w-0 md:border-l md:border-border-muted md:pl-10">
              <DevicesCard busy={busy} fill />
            </div>
          </section>
        </div>
      ) : null}

      {page === 'home' && tab === 'network' ? (
        <RelayConfigDialog
          open
          status={status}
          addressBook={addresses}
          addressError={addressError}
          onRetryAddresses={() => void loadAddresses()}
          lanUrls={pairing?.lanUrls ?? []}
          busy={busy}
          onSave={(patch) => void saveConfig(patch)}
          onSavePreferred={(address) => void savePreferredLanAddress(address)}
          onProviderChanged={() => void loadStatus()}
          onOpenProvider={openProvider}
        />
      ) : null}

      {page === 'home' && tab === 'partner' ? <PartnerPage /> : null}

      {page === 'home' && tab === 'voice' ? <VoicePage open /> : null}

      <GlobalLinesPage
        open={page === 'global'}
        onOpenChange={(next) => (next ? openRegion('global') : backToHome())}
        onOpenProvider={openProvider}
      />

      <CloudflarePage
        open={page === 'global/cloudflare'}
        onOpenChange={(next) => (next ? openProvider('cloudflare') : backToRegion('global'))}
        status={status}
        onChanged={() => void loadStatus()}
      />

      <TailcatDialog open={tailcatOpen} onOpenChange={setTailcatOpen} onChanged={() => void loadStatus()} />

      <P2PDialog open={p2pOpen} onOpenChange={setP2POpen} onChanged={() => void loadStatus()} />

      <CloudflareDialog open={cloudflareOpen} onOpenChange={setCloudflareOpen} status={status} onChanged={() => void loadStatus()} />

      <PortDialog
        open={portOpen}
        onOpenChange={setPortOpen}
        port={pairing?.lanPort ?? status.lan.requestedPort ?? status.lan.port}
        ingressPort={status.lan.ingressPort ?? 0}
        busy={busy}
        fixed={status.lanPortFixed === true}
        onSave={(port, fixed, ingressPort) => void saveLanPort(port, fixed, ingressPort)}
      />

      <PortConflictDialog
        reason={portConflictReason(lanFallbackReason(status) || status.lan.routeIssue || '')}
        port={status.lan.ingressPort || status.lan.port}
        onOpenPortSettings={() => setPortOpen(true)}
      />
    </main>
  )
}
