// 2026-12-11：中转格认出退役的官方公用中转地址后标停用并提示换线路，不再把 ECONNREFUSED 当普通错误。
// 2026-12-10：首次要下楼组件时单独报「正在准备组件」，不再和「正在重试」并成一档。
// 2026-12-07：通道行改成「配过 / 真在跑」才画——没配置的通道不再拿「未配置 / 不可用 / 可用」
// 占一行；配过的公网线路（ZeroNews、命名隧道）补上自己的行。
// 2026-12-04：手填 TCP 地址那行挂纯文案提示，引导用户自己清陈旧地址（不自动清）。
// 2026-11-29：局域网端口那行恢复一颗图标按钮，开端口设置弹窗（文字按钮挪到顶栏后改这里）。
// 2026-11-29：端口设置图标按钮接入 onOpenPortSettings 回调。
// 2026-11-28：宿主状态里的错误文案不再原样显示，外文界面收成通用失败。
// 2026-11-26 用户要求：撤掉局域网端口那行的编辑按钮；端口只读展示，逻辑与冲突修复入口不动。
// 复用现有状态行和按钮展示 FRP 运行、恢复与主动停用入口。
// 2026-11-20 用户要求：去掉「设备名」「实例 ID」两行与 TCP 直连的地址。
// 2026-11-22：会话镜像 ok=true 时带的「内容未变，跳过重复推送」是良性跳过，不再当错误挂感叹号。
// 2026-11-22：Cloudflare 兜底从网络配置弹窗挪到这里，在 TCP 直连行下新起一行，右侧挂「管理」开弹窗。
// 等待端口时带出局域网那头的真实错误，不把端口没起来说成 Cloudflare 不可用。
/**
 * 主页右栏「连接状态」卡：只读事实。
 *
 * 这一页的所有数字都来自宿主（`/api/relay/*`），界面不改写。
 */
import { t } from '../lib/i18n/index.ts'
import { Button } from '@appica/ui-react/button'
import { Card } from '@appica/ui-react/card'

import type {
  AddressBook,
  CloudflareNamedStatus,
  CloudflareStatus,
  P2PStatus,
  StatusView,
  TailcatStatus,
  ZeroNewsStatus,
} from '../lib/api.ts'
import { apiMessageText } from '../lib/api.ts'
import { isRetiredRelayNotice, sidecarText, timeText, tunnelText, tunnelTone, type Tone } from '../lib/format.ts'
import { InfoList, InfoRow, ToneValue } from './InfoRow.tsx'
import { IssueMark, type Issue } from './IssueMark.tsx'
import { connectionFeedbackFacts } from '../lib/feedback-diagnostics.ts'

type Props = {
  status: StatusView
  /** 地址库：TCP 直连这条要从里面读配置的 `manualTcp`（状态接口不带它）。 */
  addressBook: AddressBook | null
  /** 2026-11-23 从配对卡挪来：端口与版本，都是只读展示。 */
  port: number
  portAdjusted?: boolean
  /** 端口那行的小图标按钮：打开端口设置弹窗。 */
  onOpenPortSettings: () => void
  version: string
  versionIssues: Issue[]
  busy: string
  onStopFrp: () => void
  /** 「管理」那颗：打开 Tailcat 隧道的弹窗（查看 / 开关 / 移除手机）。 */
  onManageTailcat: () => void
  /** 「管理」那颗：打开 P2P 隧道的弹窗（只读现场）。 */
  onManageP2P: () => void
  /** 「管理」那颗：打开 Cloudflare 兜底隧道的弹窗（查看 / 开关）。 */
  onManageCloudflare: () => void
  /** 「管理」那颗：命名隧道的配置在 Cloudflare 线路页上，跳过去。 */
  onManageCloudflareNamed: () => void
  /** 「管理」那颗：ZeroNews 的配置就在网络配置那张卡里，滚过去。 */
  onManageZeroNews: () => void
  /** 上次重启 sidecar 的失败原因；并入「旁挂进程」那行显示，不单独铺一块告警。 */
  restartError: string | null
}

/**
 * 隧道此刻的状态 → 一行字的键。
 *
 * 助手找不到时也就一个短词「不可用」：长说明进标签旁的感叹号（2026-11-20 的口径 —— 正文只报
 * 短状态，别把一段话铺进卡片）。这一行不能整条消失，它是这条通道唯一的入口。
 */
function tailcatTextKey(tailcat: TailcatStatus): string {
  if (!tailcat.available) return 'panel.tailcat.unavailableShort'
  if (!tailcat.enabled) return 'panel.tailcat.disabled'
  if (tailcat.error) return 'panel.tailcat.error'
  if (tailcat.ready) return 'panel.tailcat.ready'
  return 'panel.tailcat.starting'
}

/** 齿轮：打开端口设置。描边路径，跟这页其它小图标同一套画法。 */
function SettingsIcon() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      className="size-4"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06A1.7 1.7 0 0 0 15 19.4a1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09A1.7 1.7 0 0 0 9 19.4a1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.6h.09A1.7 1.7 0 0 0 10 3.05V3a2 2 0 1 1 4 0v.09A1.7 1.7 0 0 0 15 4.6a1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.4 9v.09a1.7 1.7 0 0 0 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1Z" />
    </svg>
  )
}

/**
 * P2P 那一行字。
 *
 * **先看通没通、再看起没起**：这条通道起来只代表本机这半边准备好了，通了才是通了。
 * 与上面 Tailcat 那条按 `ready` 说话的次序刻意不同 —— 那条起来了就基本等于能用。
 * 与 Tailcat 一样，助手找不到时整行不画，这里的 `available` 不用再判。
 */
function p2pTextKey(p2p: P2PStatus): string {
  if (!p2p.available) return 'panel.p2p.unavailableShort'
  if (!p2p.enabled) return 'panel.p2p.disabled'
  if (p2p.path === 'direct' && p2p.active) return 'panel.p2p.open'
  if (p2p.error) return 'panel.p2p.error'
  if (p2p.path === 'failed') return 'panel.p2p.blocked'
  if (!p2p.ready) return p2p.started ? 'panel.p2p.punching' : 'panel.p2p.waiting'
  if (p2p.path === 'waiting') return 'panel.p2p.waiting'
  return 'panel.p2p.punching'
}

function p2pTone(p2p: P2PStatus): Tone {
  if (!p2p.available || !p2p.enabled) return 'off'
  if (p2p.path === 'direct' && p2p.active) return 'ok'
  if (p2p.error || p2p.path === 'failed') return 'error'
  return 'warn'
}

function tailcatTone(tailcat: TailcatStatus): Tone {
  if (!tailcat.available || !tailcat.enabled) return 'off'
  if (tailcat.error) return 'error'
  if (tailcat.ready) return 'ok'
  return 'warn'
}

/**
 * Cloudflare 兜底那一行字。
 *
 * 这一行只在它真在动、报错、或者**用户手动关掉**时才画（见 `cloudflareVisible`）：没起过的
 * 兜底隧道不占位置，开关在国际线路 → Cloudflare 那页；关掉的那一档必须留着，不然无从开回。
 */
function cloudflareTextKey(cf: CloudflareStatus): string {
  if (cf.error) return 'panel.cloudflare.error'
  if (cf.running) return 'panel.cloudflare.running'
  // 首次要下楼组件：这一档以前混进 retrying，十几分钟下载在卡片上看着像在反复重试。
  if (cf.downloadedBytes > 0 || cf.totalBytes > 0) return 'panel.cloudflare.preparing'
  if (cf.starting || cf.retrying) return 'panel.cloudflare.retrying'
  if (cf.waitingForPort) return 'panel.cloudflare.waitingForPort'
  return 'panel.cloudflare.disabled'
}

function cloudflareTone(cf: CloudflareStatus): Tone {
  if (cf.error) return 'error'
  if (cf.running) return 'ok'
  if (cf.enabled === false) return 'off'
  return 'warn'
}

/**
 * ZeroNews 那一行字。
 *
 * 这一行只在「配过」时才画，所以没有「不可用 / 可用」那种空档：要么出错，要么在跑，要么在接入
 * （装客户端、等登录、连云端），剩下就是配好了但此刻没跑。
 */
function zeroNewsTextKey(z: ZeroNewsStatus): string {
  if (z.error || z.phase === 'error') return 'panel.connection.zeronewsError'
  if (z.phase === 'connected' || z.running) return 'panel.connection.zeronewsRunning'
  if (z.phase && z.phase !== 'off') return 'panel.connection.zeronewsConnecting'
  return 'panel.connection.zeronewsIdle'
}

function zeroNewsTone(z: ZeroNewsStatus): Tone {
  if (z.error || z.phase === 'error') return 'error'
  if (z.phase === 'connected' || z.running) return 'ok'
  if (z.phase && z.phase !== 'off') return 'warn'
  return 'off'
}

/** 命名隧道那一行字：配了才有这一行，所以只有跑起来、正在起、出错三档。 */
function cfNamedTextKey(cf: CloudflareNamedStatus): string {
  if (cf.error) return 'panel.cfNamed.failed'
  if (cf.running) return 'panel.cfNamed.running'
  if (cf.external?.active) return 'panel.cfNamed.externalRunning'
  return 'panel.cfNamed.stopped'
}

function cfNamedTone(cf: CloudflareNamedStatus): Tone {
  if (cf.error) return 'error'
  if (cf.running) return 'ok'
  if (cf.external?.active) return 'ok'
  if (cf.starting || cf.retrying) return 'warn'
  return 'off'
}

/**
 * 连接状态：把「概览」「连接状态」合成一张卡。
 *
 * **只画用户配过、或者真在跑的东西**（2026-12-07 用户要求）：这条通道没配、也不在动，就不
 * 占一行，别拿「未配置 / 不可用 / 可用」这种空状态凑数。没配的通道它的配置入口在别处
 * （网络配置、国际线路），这张卡不为它们留门。
 *
 * 「远程控制」那颗开关（这段隧道开不开）与「允许配对」都已搬到「配对与二维码」的右列，
 * 这里只剩此刻的只读事实（宿主给的字段，界面不改写）。隧道被中转拒绝时，把「为什么被拒、
 * 下一步做什么」摆在同一张卡里 —— 那句英文原文（`1008 bad registration secret`）不指向
 * 任何可执行动作。
 *
 * 「局域网端口」与「运行中版本」两行 2026-11-23 由用户从配对卡挪到这里：它们本来就是只读
 * 事实，和这张卡其余各行放一起更顺。端口那颗编辑按钮 2026-11-26 按用户要求撤掉，
 * 这里只报端口数；端口被占时的修复入口仍在端口冲突弹窗里。
 *
 * **中转地址不在这张卡里**（2026-10-26 用户要求删）：域名长的时候那一行会把「隐藏」那颗
 * 按钮顶下去，而左边的「配对与二维码」里本来就有同一个值 —— 两处摆同一个东西只是多一处
 * 会看错的地方。
 */
export function ConnectionCard({ status, addressBook, busy, port, portAdjusted, onOpenPortSettings, version, versionIssues, onStopFrp, onManageTailcat, onManageP2P, onManageCloudflare, onManageCloudflareNamed, onManageZeroNews, restartError }: Props) {
  const tunnel = status.tunnel
  /**
   * 退役地址残留（2026-12-11）：权威解析指回 127.0.0.1，每轮重连都是 ECONNREFUSED。
   * 以前只按 `state` 画红字「连接失败」，用户不知道该换线路。这里只在展示层认地址：
   * 换文案、降色调、把长说明收进问号，不拦请求也不清配置。
   */
  const retiredRelay = isRetiredRelayNotice(tunnel.state, status.relayUrl)
  const tunnelToneValue = tunnelTone(tunnel.state, status.relayUrl)
  const tailcat = status.tailcat ?? null
  const p2p = status.p2p ?? null
  const cloudflare = status.cloudflare ?? null
  const zeroNews = status.zeroNews ?? null
  const cfNamed = status.cloudflareNamed ?? null
  /**
   * 每条通道「要不要占一行」的判据（2026-12-07）：配过、或者此刻真在动才画。
   *
   * **内置、默认就开着的那几条例外**：Tailcat 与 P2P 的弹窗只从这一行进得去，关掉整行就等于
   * 把开关一起收走 —— 用户关了它，行还得在（写「已关闭」），否则再也找不回来。所以这两条只要
   * 宿主报了状态就画，助手没装时也画，一行短状态 + 感叹号里的长说明。
   *
   * Cloudflare 兜底另算：它的开关在「网络配置 → 服务商线路 → 国际」里还有一份，所以「开着但
   * 从没起过」这种空状态不占位置；但**用户手动关掉**（`enabled === false`）必须留着这一行，
   * 否则「我明明关了它，怎么不见了」。
   */
  const cloudflareVisible = Boolean(cloudflare
    && (cloudflare.enabled === false
      || cloudflare.running || cloudflare.starting || cloudflare.retrying || cloudflare.waitingForPort || cloudflare.error))
  // ZeroNews：登录过、跑着、或者正在装 / 登录 / 连，都算「配过」；没装没登录时宿主报 off，不画。
  const zeroNewsVisible = Boolean(zeroNews
    && (zeroNews.configured || zeroNews.running || (zeroNews.phase && zeroNews.phase !== 'off')))
  const cfNamedVisible = Boolean(cfNamed?.configured)
  /** TCP 直连配没配、配的哪条：宿主把它放在地址库的 `manualTcp`（状态接口里没有这一格）。 */
  const tcpTarget = (addressBook?.manualTcp ?? '').trim()
  // 本地 frpc 进程跑没跑（宿主 status.frp）。配了地址不等于通了——只有进程真在跑才算这条活了。
  const frp = status.frp ?? null
  // FRP 的三种「有东西」：已启用（老宿主缺 enabled 时按 configPresent 认）、正在动、仅导入了配置。
  const frpEnabled = frp?.enabled === true || (frp?.enabled === undefined && frp?.configPresent === true)
  const frpConfigured = frp?.configPresent === true || frpEnabled || Boolean(frp?.running || frp?.starting || frp?.retrying)
  // 这一行不摆地址（2026-11-20 用户要求删）：公网 IP 与端口在面板上念一遍没有用途，要查去网络配置里看。
  // 「TCP 直连」与 FRP 是两条不同的线路（2026-11-23 用户口径）：前者的地址是用户手填的，
  // 后者是本机 frpc 分到的公网地址，各自一行，不再合在一格里。
  let frpTone: Tone
  let frpText: string
  if (frp?.running) {
    frpTone = 'ok'
    frpText = t('panel.connection.tcpRunning')
  } else if (frp?.starting || frp?.retrying) {
    frpTone = 'warn'
    frpText = t('panel.frp.retrying')
  } else if (frp?.error) {
    frpTone = 'error'
    frpText = t('panel.connection.tcpFailed')
  } else if (frpEnabled) {
    // 有 FRP、已启用，但这一刻没跑起来（既不在启动中也没报错）。
    frpTone = 'warn'
    frpText = t('panel.connection.tcpEnabledNotRunning')
  } else {
    // 只导入了 FRP 配置、还没启用：它没在跑，也没有「停止」可点。
    frpTone = 'off'
    frpText = t('panel.connection.tcpSet')
  }

  return (
    <Card frame="solid">
      <InfoList>
        <InfoRow label={t('panel.connection.platform')}>
          {status.platform} {status.osVersion} · {status.arch}
        </InfoRow>
        <InfoRow label={t('panel.pairing.port')} mono nowrap>
          <span className="inline-flex flex-wrap items-center justify-end gap-x-2 gap-y-1">
            <span>
              {port}
              {portAdjusted ? (
                <span className="ml-2 font-sans text-xs text-foreground-muted">{t('panel.pairing.portFallback')}</span>
              ) : null}
            </span>
            <Button
              variant="ghost"
              size="icon-md"
              aria-label={t('panel.pairing.portSettingsTitle')}
              title={t('panel.pairing.portSettingsTitle')}
              disabled={Boolean(busy)}
              onClick={onOpenPortSettings}
            >
              <SettingsIcon />
            </Button>
          </span>
        </InfoRow>
        <InfoRow
          label={t('panel.update.runningVersion')}
          mono
          labelExtra={versionIssues.length > 0 ? <IssueMark issue={versionIssues[0]} /> : undefined}
        >
          {version || t('panel.update.unknownVersion')}
        </InfoRow>
        <InfoRow
          label={t('panel.connection.tunnel')}
          tone={tunnelToneValue}
          hint={retiredRelay ? t('panel.connection.tunnelRetiredHint') : undefined}
          labelExtra={!retiredRelay && tunnel.error ? <IssueMark issue={{ facts: connectionFeedbackFacts(status), title: t('panel.connection.tunnel'), detail: apiMessageText(tunnel.error) }} /> : undefined}
        >
          <ToneValue tone={tunnelToneValue} text={tunnelText(tunnel.state, status.relayUrl)} />
        </InfoRow>
        {tailcat ? (
          <InfoRow
            label={t('panel.tailcat.title')}
            tone={tailcatTone(tailcat)}
            labelExtra={(!tailcat.available || tailcat.error)
              ? <IssueMark issue={{ facts: connectionFeedbackFacts(status), title: t('panel.tailcat.title'), detail: !tailcat.available ? t('panel.tailcat.unavailable') : apiMessageText(tailcat.error) }} />
              : undefined}
          >
            <span className="inline-flex flex-wrap items-center justify-end gap-x-2">
              <ToneValue tone={tailcatTone(tailcat)} text={t(tailcatTextKey(tailcat))} />
              <Button variant="ghost" size="sm" onClick={onManageTailcat}>
                {t('panel.tailcat.manage')}
              </Button>
            </span>
          </InfoRow>
        ) : null}
        {p2p ? (
          <InfoRow
            label={t('panel.p2p.title')}
            tone={p2pTone(p2p)}
            labelExtra={(!p2p.available || p2p.error)
              ? <IssueMark issue={{ facts: connectionFeedbackFacts(status), title: t('panel.p2p.title'), detail: !p2p.available ? t('panel.p2p.unavailable') : apiMessageText(p2p.error) }} />
              : undefined}
          >
            <span className="inline-flex flex-wrap items-center justify-end gap-x-2">
              <ToneValue tone={p2pTone(p2p)} text={t(p2pTextKey(p2p))} />
              <Button variant="ghost" size="sm" onClick={onManageP2P}>
                {t('panel.p2p.manage')}
              </Button>
            </span>
          </InfoRow>
        ) : null}
        {/* 2026-12-07：没填地址就整行不画。以前常驻一行「未配置」，既没有信息也不指向动作，
            这条线路的配置入口本来就在网络配置里。 */}
        {tcpTarget ? (
          <InfoRow label={t('panel.connection.tcp')} tone="ok" hint={t('panel.connection.tcpManualHint')}>
            <ToneValue tone="ok" text={t('panel.connection.tcpManual')} />
          </InfoRow>
        ) : null}
        {frpConfigured ? (
          <InfoRow
            label={t('panel.connection.frp')}
            tone={frpTone}
            labelExtra={frp?.error ? <IssueMark issue={{ facts: connectionFeedbackFacts(status), title: t('panel.connection.frp'), detail: frp.error ? apiMessageText(frp.error) : '' }} /> : undefined}
          >
            <span className="inline-flex flex-wrap items-center justify-end gap-x-2">
              <ToneValue tone={frpTone} text={frpText} />
              {frp && (frp.enabled || frp.running || frp.starting || frp.retrying || (frp.enabled === undefined && frp.configPresent)) ? (
                <Button variant="ghost" size="sm" disabled={busy !== ''} onClick={onStopFrp}>{t('panel.frp.stop')}</Button>
              ) : null}
            </span>
          </InfoRow>
        ) : null}
        {cloudflare && cloudflareVisible ? (
          <InfoRow
            label={t('panel.cloudflare.title')}
            tone={cloudflareTone(cloudflare)}
            labelExtra={cloudflare.error
              ? <IssueMark issue={{ facts: connectionFeedbackFacts(status), title: t('panel.cloudflare.title'), detail: apiMessageText(cloudflare.error) }} />
              : undefined}
          >
            <span className="inline-flex flex-wrap items-center justify-end gap-x-2">
              <ToneValue tone={cloudflareTone(cloudflare)} text={t(cloudflareTextKey(cloudflare))}
                {...(cloudflare.waitingForPort && status.lan?.error ? { detail: apiMessageText(status.lan.error) } : {})} />
              <Button variant="ghost" size="sm" onClick={onManageCloudflare}>
                {t('panel.tailcat.manage')}
              </Button>
            </span>
          </InfoRow>
        ) : null}
        {/* 用户自己配过的两条公网线路（2026-12-07）：以前它们只活在网络配置里，这里一个字都没有。 */}
        {zeroNews && zeroNewsVisible ? (
          <InfoRow
            label={t('panel.connection.zeronews')}
            tone={zeroNewsTone(zeroNews)}
            labelExtra={zeroNews.error || zeroNews.phase === 'error'
              ? <IssueMark issue={{ facts: connectionFeedbackFacts(status), title: t('panel.connection.zeronews'), detail: zeroNews.error ? apiMessageText(zeroNews.error) : '' }} />
              : undefined}
          >
            <span className="inline-flex flex-wrap items-center justify-end gap-x-2">
              <ToneValue tone={zeroNewsTone(zeroNews)} text={t(zeroNewsTextKey(zeroNews))} />
              <Button variant="ghost" size="sm" onClick={onManageZeroNews}>
                {t('panel.tailcat.manage')}
              </Button>
            </span>
          </InfoRow>
        ) : null}
        {cfNamed && cfNamedVisible ? (
          <InfoRow
            label={t('panel.cfNamed.title')}
            tone={cfNamedTone(cfNamed)}
            labelExtra={cfNamed.error
              ? <IssueMark issue={{ facts: connectionFeedbackFacts(status), title: t('panel.cfNamed.title'), detail: apiMessageText(cfNamed.error) }} />
              : undefined}
          >
            <span className="inline-flex flex-wrap items-center justify-end gap-x-2">
              <ToneValue tone={cfNamedTone(cfNamed)} text={t(cfNamedTextKey(cfNamed))} />
              <Button variant="ghost" size="sm" onClick={onManageCloudflareNamed}>
                {t('panel.tailcat.manage')}
              </Button>
            </span>
          </InfoRow>
        ) : null}
        <InfoRow
          label={t('panel.connection.sidecar')}
          labelExtra={restartError ? <IssueMark issue={{ facts: connectionFeedbackFacts(status), title: t('panel.connection.sidecar'), detail: restartError }} /> : undefined}
        >
          <ToneValue
            tone={restartError || status.sidecar.state !== 'healthy' ? 'error' : 'ok'}
            text={restartError ? t('panel.pairing.sidecarRestartFailed') : sidecarText(status.sidecar.state)}
            {...(!restartError && status.sidecar.restarts > 0 ? { detail: t('panel.connection.sidecarRestarts', { count: status.sidecar.restarts }) } : {})}
          />
        </InfoRow>
        <InfoRow
          label={t('panel.connection.mirror')}
          labelExtra={status.mirror.ok === false ? <IssueMark issue={{ facts: connectionFeedbackFacts(status), title: t('panel.connection.mirror'), detail: status.mirror.error ? apiMessageText(status.mirror.error) : '' }} /> : undefined}
        >
          <ToneValue
            tone={status.mirror.ok ? 'ok' : status.mirror.error ? 'error' : 'warn'}
            text={status.mirror.ok ? t('panel.connection.mirrorOk') : t('panel.connection.mirrorOff')}
            detail={timeText(status.mirror.pushedAt)}
          />
        </InfoRow>
      </InfoList>

      {status.lan.recovery?.state === 'awaiting-device' ? (
        <InfoList><InfoRow label={t('panel.connection.lan')}><ToneValue tone="warn" text={t('panel.connection.lanWaiting')} /></InfoRow></InfoList>
      ) : status.lan.recovery?.state === 'verified' ? (
        <InfoList><InfoRow label={t('panel.connection.lan')}><ToneValue tone="ok" text={t('panel.connection.lanVerified')} /></InfoRow></InfoList>
      ) : null}
      {status.lan.enabled && (status.lan.error || status.lan.discovery?.error) ? (
        <InfoList>
          <InfoRow
            label={t('panel.connection.lan')}
            labelExtra={<IssueMark issue={{ facts: connectionFeedbackFacts(status), title: t('panel.connection.lan'), detail: apiMessageText(status.lan.error || status.lan.discovery?.error) }} />}
          >
            <ToneValue tone="warn" text={t('panel.lan.error')} />
          </InfoRow>
        </InfoList>
      ) : null}
      <AdmissionNotice status={status} />
    </Card>
  )
}

/**
 * 隧道被拒的两种原因，各自给出**下一步动作**。
 * 注册密钥只存在于中转的部署参数里，中转不会通过任何接口公开它的值，
 * 所以这里说「向部署者索取，填进网络配置的自建中转那栏」——不假装有读出密钥的捷径。
 */
function AdmissionNotice({ status }: { status: StatusView }) {
  const hint = status.tunnel.admissionHint
  if (!hint) return null

  if (hint === 'register-secret') {
    return (
      <InfoList>
        <InfoRow label={t('panel.connection.relayNeedsSecret')}>
          <ToneValue tone="warn" text={t('panel.connection.relayNeedsSecret')} detail={t('panel.connection.relayNeedsSecretBody')} />
        </InfoRow>
      </InfoList>
    )
  }

  return (
    <InfoList>
      <InfoRow label={t('panel.connection.relayRejected')}>
        <ToneValue tone="warn" text={t('panel.connection.relayRejected')} detail={t('panel.connection.relayRejectedBody')} />
      </InfoRow>
    </InfoList>
  )
}
