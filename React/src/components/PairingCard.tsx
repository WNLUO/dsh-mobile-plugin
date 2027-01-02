// 2027-01-02：修放大弹窗二维码被底部裁切/扫不上——弹窗给确定高度、二维码取剩余高度并保持方形，不再溢出白底或按钮。
// 2026-12-31：用户拍板默认精简配对码（relay,lan，无地址回退全量）；放大码受弹窗剩余高度约束且保持正方形。
// 2026-12-24：放大二维码弹窗正文可纵向滚动，窄屏内容超高时底部按钮不再压住二维码。
// 2026-12-21：刷新二维码时把打开弹窗之后新出现的可用项并回勾选并重取预览，手动取消的项不补回。
// 2026-12-18：勾选按「这台机器真有哪些入口」生成并禁用空项；服务商与 Cloudflare 各一档；
//   取码失败不再静默退回全选，刷新保持当前勾选。二维码只带配对入口，P2P / 隧道不进码。
// 2026-11-30：放大弹窗左侧加勾选，只换当前这张预览码；全不选只提示不取码。
// 2026-11-27：取码失败时把宿主给的真实原因露出来，不再只显示一句笼统提示。
// 扫码绑定成功后收起二维码弹窗，收起那一刻不让二维码闪成空白或旧码；放大弹窗左侧放大码、右侧同框摆已绑定设备列表（含解绑与清空历史）。
/**
 * 配对与二维码卡片：区分取码等待与失败，失败时可单独重试，SVG 默认遮挡。
 *
 * 地址那串是宿主给的候选顺序（用户选过的排最前），手机也是按这个顺序挨个试的。
 *
 * 卡片上**不摆配对码**：普通用户拿 APP 扫一下码就配上了，码值在这儿只是多一处会被旁边的人
 * 看走眼的东西。二维码默认自己会变（配对成功那一刻宿主换码换票据，`rotatePairing`），
 * 但用户仍可在放大弹窗里手动「刷新」换一张新码——那颗按钮跟着大图走，卡片入口不再多摆控件。
 *
 * 2026-11-23 用户要求：端口与运行中版本两行搬到下方连接状态卡；原来在 Console 右列的
 * 三个控件（允许配对 / 远程控制 / 自动更新）挪到二维码旁边，右列留空。
 * 二维码尺寸继续量右邻那一列的实测高度（见下面的 ResizeObserver）。
 */
import { t } from '../lib/i18n/index.ts'
import { Button } from '@appica/ui-react/button'
import { Card, CardHeader, CardTitle } from '@appica/ui-react/card'
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@appica/ui-react/dialog'
import { Spinner } from '@appica/ui-react/spinner'
import { Switch } from '@appica/ui-react/switch'
import * as React from 'react'

import {
  DEFAULT_PAIRING_QR_KEYS,
  apiGet,
  PAIRING_QR_KEYS,
  pairingQrUrl,
  errorText,
  type AddressBook,
  type PairingInfo,
  type PairingPolicy,
  type PairingQrKey,
  type StatusView,
} from '../lib/api.ts'
import { mergeAppearedQrKeys } from '../lib/pairing-include.ts'
import { usePairingCompletion } from '../lib/usePairingCompletion.ts'
import { AutoUpdateSection } from './AutoUpdateSection.tsx'
import { DevicesCard } from './DevicesCard.tsx'
import { ALIGNED_ROWS, InfoList, InfoRow } from './InfoRow.tsx'

type Props = {
  status: StatusView
  pairing: PairingInfo | null
  /** 地址库：决定勾选里哪些项真的可用（空项要禁用）。 */
  addresses: AddressBook | null
  busy: string
  error: string
  /** 上一次重启 sidecar 的失败原因；成功时是 null。 */
  onRetryPairing: () => void
  /** 「刷新二维码」：作废当前这张码、换一张新的（放大弹窗底部那颗）。 */
  onRefreshQr: () => void | Promise<void>
  /** 两个开关从 Console 右列挪来，紧挨二维码：允许配对、远程控制。 */
  onChangePolicy: (policy: PairingPolicy) => void
  onToggleRemote: (enabled: boolean) => void
  /** 只输出正文与动作，外壳由控制台那张合并卡提供。 */
  bare?: boolean
}

/**
 * 配对与二维码。
 *
 * 二维码 SVG 由宿主生成（`QRCode.toString`，512px、纠错 M），这里只负责摆放：网页端自己画
 * 要多带一个依赖，而且会和手机端拿到的图不一致。未启用远程控制时宿主回 409 并给一句中文，
 * 这里照原样显示。
 *
 * 二维码默认遮着；中转地址与本地识别地址两行按用户要求删掉，地址只在「网络配置」里看和改。
 *
 * 维护动作（重新连接 / 吊销全部设备授权 / 网络配置）都挂这张卡：它们属于「连不上时怎么办」。
 * 吊销不可逆，走一次 window.confirm，这类确认不该藏在拖拽或长按里。
 * 「重启 sidecar」在「插件更新」卡（它跟更新是同一件事），这里只留「上次重启失败」的红字。
 * 「刷新二维码」放在放大弹窗底部：作废当前码、换一张新的，与手机端「重新生成配对码」同一件事。
 */
/** 二维码入口上的小图标。 */
function QrGlyph() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      className="size-6"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="3" width="7" height="7" rx="1" />
      <rect x="14" y="3" width="7" height="7" rx="1" />
      <rect x="3" y="14" width="7" height="7" rx="1" />
      <path d="M14 14h3v3M21 14v.01M14 21h.01M17 21h4v-4" />
    </svg>
  )
}

/** 勾选的文案键：与 PAIRING_QR_KEYS 一一对应，顺序就是弹窗左侧那列的顺序。 */
const QR_INCLUDE_LABELS: Record<PairingQrKey, string> = {
  relay: 'panel.pairing.qrIncludeRelay',
  lan: 'panel.pairing.qrIncludeLan',
  direct: 'panel.pairing.qrIncludeDirect',
  ipv6: 'panel.pairing.qrIncludeIpv6',
  tcp: 'panel.pairing.qrIncludeTcp',
  provider: 'panel.pairing.qrIncludeProvider',
  cloudflare: 'panel.pairing.qrIncludeCloudflare',
}

export function PairingCard({
  status,
  pairing: parentPairing,
  addresses,
  busy,
  error,
  onRetryPairing,
  onRefreshQr,
  onChangePolicy,
  onToggleRemote,
  bare = false,
}: Props) {
  const idle = busy !== ''
  /**
   * 远程控制整条关掉了（`status.enabled === false`）。这时宿主不会回二维码，也不会有配对 /
   * 地址可以取 —— 卡片要显示明确的「已关闭」空态，而不是一直转圈的「还没取到二维码」。
   */
  const remoteOff = status.enabled === false
  // 放大二维码：屏幕缩放、手机离得远时，卡片里那颗太小。它只是同一张码的另一个尺寸，
  // 揭开状态另算 —— 关掉弹窗回到卡片里的样子，不改变「默认遮着」那条。
  const [qrZoom, setQrZoom] = React.useState(false)
  /**
   * 放大弹窗左侧那列勾选：只决定这一张预览码带什么，不写配置、不作废票据。
   * 上层那张 `parentPairing` 原样留着；勾过之后用单独取回的那张画图，关窗即丢。
   * 每次打开回到「这台机器当前可用的全部」，不再默认勾一堆空项。
   */
  const [qrInclude, setQrInclude] = React.useState<PairingQrKey[]>([])
  /**
   * 「当前勾选」与「打开弹窗那一刻提供了哪些项」各留一份 ref：宿主刷新时会重取地址库，
   * `availableKeys` 随之变化，渲染后的 effect 与刷新取码都要读最新那份，不能读闭包里的旧集合。
   */
  const qrIncludeRef = React.useRef<PairingQrKey[]>([])
  const qrOfferedRef = React.useRef<PairingQrKey[]>([])
  const [zoomPairing, setZoomPairing] = React.useState<PairingInfo | null>(null)
  const [qrLoading, setQrLoading] = React.useState(false)
  const [qrPreviewError, setQrPreviewError] = React.useState('')
  const fetchSeq = React.useRef(0)
  const pairing = zoomPairing ?? parentPairing
  /**
   * 这台机器此刻真的有哪些配对入口。空项在弹窗里灰掉，别让用户勾一个根本不存在的地址。
   * 地址库取不到时退回「父码里带没带」，宁可多给一项，也不要因为一次读取失败把可用项锁死。
   */
  const available = React.useMemo(() => {
    const routes = parentPairing?.routes ?? []
    const lanKnown = addresses !== null
    // 只认真的在监听：网卡枚举出地址不代表端口在听，写进码里就是一条打不通的地址。
    const lanUp = status.lan.state === 'listening'
    const lan = lanUp && (lanKnown
      ? addresses!.lan.length > 0
      : Boolean(parentPairing?.lanUrls?.length))
    return {
      relay: Boolean(parentPairing?.relayUrl || status.relayUrl),
      lan,
      direct: Boolean(addresses?.manual || addresses?.manualIpv4 || parentPairing?.directUrl),
      ipv6: (addresses?.ipv6?.length ?? parentPairing?.ipv6Candidates?.length ?? 0) > 0,
      tcp: Boolean(addresses?.manualTcp || parentPairing?.tcpUrl),
      provider: routes.some((row) => row.name !== 'Cloudflare'),
      cloudflare: routes.some((row) => row.name === 'Cloudflare'),
    } satisfies Record<PairingQrKey, boolean>
  }, [addresses, parentPairing, status.lan.enabled, status.lan.state, status.relayUrl])
  const availableKeys = PAIRING_QR_KEYS.filter((key) => available[key])
  /**
   * 配对成功那一刻宿主同时换码、写绑定成功时间。面板这边的表现原本是三步：
   * status 里的新码一上来，`qrCurrent` 先变 false —— 弹窗里的二维码被清空；Console 重取
   * 新码回来又把它画出来；`usePairingCompletion` 的 effect 最后才关窗。用户看到的就是
   * 「码消失 → 冒出新码 → 才关窗」。把关窗判定提到渲染期：开弹窗时记下当时的绑定时间，
   * 只要它变大，弹窗当次渲染就关闭，二维码来不及闪。effect 那条路保留做状态兜底。
   */
  const [zoomBaseline, setZoomBaseline] = React.useState<number | undefined>(status.lastPairingAt)
  const openQrZoom = () => {
    setZoomBaseline(status.lastPairingAt)
    // 勾选不记住：每次打开都回到精简默认（relay,lan），与宿主无 ?include= 的默认一致；
    // 这两档一条地址都没有时按宿主的回退口径用全部可用档。offered 仍记全部可用，
    // 免得刷新合并把用户没勾的档当成「新出现的项」又补回来。
    const keys = availableKeys.length ? availableKeys : [...PAIRING_QR_KEYS]
    const preferred = DEFAULT_PAIRING_QR_KEYS.filter((key) => keys.includes(key) && available[key])
    const checked = preferred.length ? preferred : keys
    qrOfferedRef.current = keys
    qrIncludeRef.current = checked
    setQrInclude(checked)
    setZoomPairing(null)
    setQrPreviewError('')
    setQrZoom(true)
    // 有不可用项时不拿父码凑数：父码可能包含这类地址，图和勾选会对不上。
    if (checked.length < PAIRING_QR_KEYS.length) loadPreview(checked)
  }
  const loadPreview = (keys: PairingQrKey[]) => {
    // 全选与父码逐字一致，不必再发一发；空集合由调用方挡住，不发请求。
    if (keys.length === PAIRING_QR_KEYS.length) {
      setZoomPairing(null)
      setQrPreviewError('')
      setQrLoading(false)
      return
    }
    // 连点几下时只认最后一拍的回包，别让先发后到的那张盖掉当前勾选。
    const seq = ++fetchSeq.current
    setZoomPairing(null)
    setQrPreviewError('')
    setQrLoading(true)
    apiGet<PairingInfo>(pairingQrUrl(keys))
      .then((info) => { if (seq === fetchSeq.current) setZoomPairing(info) })
      .catch((err) => {
        // 失败就保留用户当前的勾选、把原因摆出来；不要静默退回全选画一张「看起来对」的码。
        if (seq !== fetchSeq.current) return
        setZoomPairing(null)
        setQrPreviewError(errorText(err))
      })
      .finally(() => { if (seq === fetchSeq.current) setQrLoading(false) })
  }
  const toggleQrInclude = (key: PairingQrKey) => {
    if (!available[key]) return
    const next = qrInclude.includes(key)
      ? qrInclude.filter((item) => item !== key)
      : PAIRING_QR_KEYS.filter((item) => item === key || qrInclude.includes(item))
    qrIncludeRef.current = next
    setQrInclude(next)
    // 全不选只提示，不取码：宿主那边也会判成「没有可用地址」。
    if (next.length === 0) return
    loadPreview(next)
  }
  const refreshPreview = async () => {
    setQrPreviewError('')
    await onRefreshQr()
    // 刷新那一拍宿主会重取地址库；地址回包到渲染之间的空档由下面的 effect 兜住，
    // 两处都读 ref 就不会出现旧集合后到、把新码盖回去。
    const keys = qrIncludeRef.current
    if (keys.length === 0) return
    loadPreview(keys)
  }
  /**
   * 「刷新」不再沿用打开弹窗那一刻的勾选：用户后来才填好的 TCP 直连这类入口，
   * 打开时不在 offered 里，这里并进勾选并按新集合重取预览。
   * 手动取消过的项一直在 offered 里，不会被补回来 —— 刷新仍保持用户当前的选择。
   */
  React.useEffect(() => {
    if (!qrZoom) return
    const next = mergeAppearedQrKeys(qrIncludeRef.current, qrOfferedRef.current, availableKeys)
    if (next === null) return
    qrOfferedRef.current = [
      ...qrOfferedRef.current,
      ...availableKeys.filter((key) => !qrOfferedRef.current.includes(key)),
    ]
    qrIncludeRef.current = next
    setQrInclude(next)
    loadPreview(next)
  }, [availableKeys, qrZoom])
  usePairingCompletion(status.lastPairingAt, () => setQrZoom(false))
  const pairingDone = (status.lastPairingAt ?? 0) > (zoomBaseline ?? 0)
  const qrCurrent = pairing?.pairingCode === status.pairingCode
  // 二维码占位的尺寸跟随右邻信息行：量它的实际高度，宽高都取这个值才是正方形。
  // 不靠 aspect-ratio 从高度反推宽度——高度由内容撑开时会塌成竖条，把文字挤成竖排。
  const infoRef = React.useRef<HTMLDivElement | null>(null)
  const qrRef = React.useRef<HTMLDivElement | null>(null)
  React.useEffect(() => {
    const el = infoRef.current
    if (!el || typeof ResizeObserver === 'undefined') return undefined
    // 直接把量到的高度写成二维码方块上的 CSS 变量，不 setState：拖窗口时高度每帧都变，
    // 走 state 会让配对卡整棵子树每帧重渲染，是拖拽卡顿的一部分。
    const measure = () => {
      const height = Math.round(el.getBoundingClientRect().height)
      const target = qrRef.current
      if (target) {
        if (height > 0) target.style.setProperty('--qr-size', `${height}px`)
        else target.style.removeProperty('--qr-size')
      }
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const body = (
    <>
      <div className={`${bare ? '' : 'mt-3'} flex flex-col gap-4 sm:flex-row sm:items-stretch`}>
        {/* 二维码只用一块方形的入口：点它直接开放大弹窗——「显示」与「放大」合成一下，
            卡片里不再摆真正的码图（也更好防窥屏）。
            宽屏尺寸由右邻信息行的实测高度驱动：宽高都取这个值，既是正方形又与最后一行齐平。
            窄屏单列没有可参照的高度，退回限宽 200 的正方形并居中。 */}
        <div
          ref={qrRef}
          className="relative mx-auto aspect-square w-full max-w-[200px] shrink-0 self-center sm:mx-0 sm:h-[var(--qr-size)] sm:w-[var(--qr-size)] sm:max-w-none sm:self-start"
        >
          {!pairing?.svg || !qrCurrent ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 overflow-auto rounded-md border border-border-muted bg-background-muted p-3 text-foreground-subtle">
              {remoteOff ? (
                <span className="px-2 text-center text-xs leading-5">{t('panel.pairing.remoteOffHint')}</span>
              ) : error ? (
                <>
                  <span className="text-xs">{t('panel.pairing.qrFailed')}</span>
                  {error && error !== t('panel.pairing.qrFailed') ? (
                    <span className="break-words text-center text-xs">{error}</span>
                  ) : null}
                  <Button variant="ghost" size="sm" disabled={idle} onClick={onRetryPairing}>
                    {t('panel.console.retryPairing')}
                  </Button>
                </>
              ) : (
                <>
                  <Spinner />
                  <span className="text-xs">{t('panel.pairing.noQr')}</span>
                </>
              )}
            </div>
          ) : (
            <button
              type="button"
              className="absolute inset-0 flex cursor-zoom-in flex-col items-center justify-center gap-2 rounded-md border border-border-muted bg-background-muted p-3 text-foreground-subtle transition-colors hover:bg-background-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={openQrZoom}
              aria-label={`${t('panel.pairing.qrZoom')}：${t('panel.pairing.qr')}`}
            >
              <QrGlyph />
              <span className="text-xs">{t('panel.pairing.qrHidden')}</span>
              <span className="text-xs">{t('panel.common.show')}</span>
            </button>
          )}
        </div>

        <div ref={infoRef} className="flex min-w-0 flex-1 flex-col">
          <InfoList className={ALIGNED_ROWS}>
            <PairingPolicyRows
              status={status}
              busy={busy}
              onChangePolicy={onChangePolicy}
              onToggleRemote={onToggleRemote}
            />
          </InfoList>
          <AutoUpdateSection />
        </div>
      </div>

      {/* 重启失败与取码失败都不在这里铺告警块：前者在连接卡「旁挂进程」行，后者就在二维码占位里。 */}

      {/* 「下载 APP」「网络配置」「重新连接」都搬到标题右侧了，这里不再摆一排动作。 */}

      {/*
        放大二维码：与卡片里那颗是同一份 SVG，只是给到能凑近扫的尺寸。
        屏幕缩放、显示器离得远、手机举着不方便时，这块比把卡片撑大管用。
      */}
      <Dialog open={qrZoom && !pairingDone} onOpenChange={setQrZoom}>
        <DialogContent className="w-[min(1040px,94vw)] h-[90vh] max-h-[90vh] max-w-none min-h-0 flex-col overflow-hidden" closeLabel={t('panel.common.close')}>
          <DialogHeader>
            <DialogTitle>{t('panel.pairing.qr')}</DialogTitle>
          </DialogHeader>
          <DialogBody className="min-h-0 flex-1 overflow-y-auto">
            {status.pairingPolicy !== 'code' ? (
              <p role="status" className="mb-3 rounded-md border border-error/30 bg-error/5 px-3 py-2 text-xs leading-5 text-error">
                {t('panel.pairing.policyOffHint')}
              </p>
            ) : null}
            {/* 扫码这一刻顺手能看「这台电脑上还连着哪些手机」：码放左边，设备列表放右边；
                窄屏收成上下两段。列表复用设备卡本身（同一份数据、同一套解绑 / 清空历史），
                没有设备时它自己不渲染，这里就只剩居中的码。 */}
            {/* 行与二维码列都接住弹窗剩余高度：矮窗口里先缩码，不再裁掉整块。 */}
            <div className="flex h-full min-h-0 flex-col gap-4 sm:flex-row sm:items-stretch">
              {/* 左边一列勾选只管当前这张预览码；窄屏收在码上方，宽屏并排，右边设备列表照旧。 */}
              <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 sm:flex-row sm:items-stretch">
                <fieldset className="flex shrink-0 flex-col gap-2 rounded-md border border-border-muted p-3 sm:w-[13rem]">
                  <legend className="flex items-center gap-1 px-1 text-xs text-foreground-muted">
                    {t('panel.pairing.qrIncludeTitle')}
                    {qrLoading ? <span aria-hidden="true">…</span> : null}
                  </legend>
                  {PAIRING_QR_KEYS.map((key) => (
                    <label
                      key={key}
                      className={`flex items-center gap-2 text-xs ${available[key] ? 'cursor-pointer text-foreground' : 'cursor-not-allowed text-foreground-subtle'}`}
                    >
                      <input
                        type="checkbox"
                        className="size-4 shrink-0 accent-primary"
                        checked={qrInclude.includes(key)}
                        disabled={!available[key]}
                        onChange={() => toggleQrInclude(key)}
                      />
                      <span>{t(QR_INCLUDE_LABELS[key])}</span>
                    </label>
                  ))}
                  {PAIRING_QR_KEYS.some((key) => !available[key]) ? (
                    <p className="text-xs text-foreground-subtle">{t('panel.pairing.qrIncludeEmpty')}</p>
                  ) : null}
                  {qrInclude.length === 0 ? (
                    <p className="text-xs text-error">{t('panel.pairing.qrIncludeNone')}</p>
                  ) : null}
                </fieldset>
                <div className="flex min-h-[220px] flex-1 flex-col items-center justify-center gap-2 overflow-hidden rounded-md bg-white p-2 sm:p-4">
                  {qrInclude.length === 0 ? (
                    <p className="text-center text-sm text-foreground-muted">{t('panel.pairing.qrIncludeNone')}</p>
                  ) : qrLoading ? (
                    <span className="flex flex-col items-center gap-2 text-foreground-muted">
                      <Spinner />
                      <span className="text-xs">{t('panel.pairing.qrGenerating')}</span>
                    </span>
                  ) : qrPreviewError ? (
                    <div className="flex flex-col items-center gap-2 text-center">
                      <p className="text-xs text-error">{t('panel.pairing.qrPreviewFailed')}</p>
                      <p className="text-xs text-foreground-muted">{qrPreviewError}</p>
                      <Button variant="ghost" size="sm" onClick={() => loadPreview(qrInclude)}>
                        {t('panel.console.retryPairing')}
                      </Button>
                    </div>
                  ) : pairing?.svg && qrCurrent ? (
                    <>
                      <p className="text-center text-xs text-foreground-muted">
                        {t('panel.pairing.qrIncludeSummary', { lines: qrInclude.map((key) => t(QR_INCLUDE_LABELS[key])).join(' · ') })}
                      </p>
                      <div
                        className="aspect-square flex-1 min-h-0 h-auto w-auto max-h-[min(100%,560px)] max-w-full [&_svg]:h-full [&_svg]:w-full"
                        dangerouslySetInnerHTML={{ __html: pairing.svg }}
                      />
                    </>
                  ) : (
                    <Spinner />
                  )}
                </div>
              </div>
              <DevicesCard busy={busy} bare />
            </div>
          </DialogBody>
          <DialogFooter className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setQrZoom(false)}>
              {t('panel.common.close')}
            </Button>
            <Button variant="primary" disabled={idle || qrLoading} onClick={() => { void refreshPreview() }}>
              {t('panel.pairing.refreshQr')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>


    </>
  )

  if (bare) return body
  return (
    <Card frame="solid">
      <CardHeader className="flex-none px-4 py-3">
        <CardTitle className="text-base lg:text-lg">{t('panel.pairing.cardTitle')}</CardTitle>
      </CardHeader>
      {body}
    </Card>
  )
}

/**
 * 整卡右列的控件：按用户要求自上而下是配对策略、远程控制。
 */
export function PairingPolicyRows({
  status,
  busy,
  onChangePolicy,
  onToggleRemote,
}: {
  status: StatusView
  busy: string
  onChangePolicy: (policy: PairingPolicy) => void
  onToggleRemote: (enabled: boolean) => void
}) {
  const idle = busy !== ''
  const pairingAllowed = status.pairingPolicy === 'code'
  return (
    <>
      <InfoRow label={t('panel.pairing.policy')}>
        <Switch
          size="md"
          checked={pairingAllowed}
          disabled={idle}
          onCheckedChange={(next) => onChangePolicy(next ? 'code' : 'deny')}
          aria-label={t('panel.devices.allowTitle')}
        />
      </InfoRow>
      <InfoRow label={t('panel.connection.remoteControl')}>
        <Switch
          size="md"
          checked={status.enabled}
          disabled={idle}
          onCheckedChange={(next) => onToggleRemote(next)}
          aria-label={t('panel.connection.remoteControl')}
        />
      </InfoRow>
    </>
  )
}
