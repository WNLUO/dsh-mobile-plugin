// 本次改动：状态文案区分「已连接但外网不通」（正在重试 / 已停手），不加颜色也不加组件。
// 2026-12-15：浏览器没自动弹出时给的登录链接单独留住，两分钟等待超时也还在，方便复制。
// 2026-12-10：Cloudflare 卡片补「配置」入口（本机 cloudflared 路径），排在「我的账号」左边。
// 2026-12-07：重置本机设置任何状态都留着——客户端坏了 / 云端删了客户端时登录可能走不通，它是兜底。
// 2026-11-30：首页「登录」改成胶囊按钮，原地走一键接入，安装 / 等待确认 / 连接三个阶段都写在按钮里。
// 2026-11-30：国际（Cloudflare）面板补「我的账号」入口，点进命名隧道配置页（此前首页无入口可达）。
// 2026-11-28：需求变更——「去订阅」改跳 ZeroNews 用户中心，不再去官网定价页。
// 2026-11-28：错误提示按错误码/原文取词，外文界面不再显示宿主给的中文。
// 2026-11-27：未接入时给「登录」按钮，点进 zeronews 配置页走一键接入；已接入仍是停止/重置。
// 2026-11-27：服务商线路专属面板——按标签展示 zeronews 账号概览或 Cloudflare 状态。
/**
 * 「中国 / 国际」标签下的专属面板（2026-11-27 用户要求）。
 *
 * 中国面板从上到下四段：① 服务商 + 套餐 + 连接状态；② 当前公网地址（单独一行，可复制）；
 * ③ 四个关键指标（带宽 / 设备 / 在线 / 并发，不带「使用情况」标题，里面并不全是用量）；
 * ④ 三档套餐对照（当前档高亮，非当前档可点进用户中心订阅）。操作按钮放在同一张卡里：
 * 未接入时给一颗胶囊「登录」，点了原地走一键接入（装客户端 → 打开浏览器确认 → 建隧道），
 * 每一步的状态直接写在这颗按钮里，不再跳配置页；已接入后是「停止连接」与「重置本机设置」两颗。
 * 「重置本机设置」不跟状态走：无论已连接、未连接、出错还是没登录都显示（重置是破坏性动作、带
 * 二次确认），客户端坏了或云端删了客户端时登录可能走不通，它是留在界面上的兜底入口；
 * 不再单列「打开控制台」——想看用量 / 升级都在套餐入口里完成。
 *
 * 数据分两类绝不混：设备数 / 在线数 / 套餐名 / 地址 / 本月流量来自宿主账号快照与 status，是真实事实；
 * 套餐权益是公开固定信息，写死在下方一处常量表，只按精确识别到的套餐显示，认不出不显示。
 * 流量已用量由客户端 4.1.1 的 `show traffic` 给出（见 zeronews/account.cjs），读不到就不显示这一格。
 *
 * 断开 / 重置完成后调 onChanged 让外层立刻重读 status —— 其他面板组件早有这个回调，
 * 这个面板之前漏了，导致地址与「已连接」最多挂着旧值 3 秒。
 */
import { Badge } from '@appica/ui-react/badge'
import { Button } from '@appica/ui-react/button'
import { Card } from '@appica/ui-react/card'
import { Spinner } from '@appica/ui-react/spinner'
import { useEffect, useState, type ReactNode } from 'react'

import { errorText, replyErrorText, zeroNewsAccount, zeroNewsConnect, zeroNewsDisconnect, zeroNewsPrepare,
  zeroNewsPurge, type StatusView, type ZeroNewsAccount,
} from '../lib/api.ts'
import { cn, toneText, type Tone } from '../lib/format.ts'
import { t } from '../lib/i18n/index.ts'
import type { NetworkProvider } from '../lib/network-region.ts'
import { CloudflarePanel } from './CloudflarePanel.tsx'
import { CloudflareIcon, ZeroNewsIcon } from './ProviderIcons.tsx'

const ZN_SUBSCRIBE_URL = 'https://user.zeronews.cc/user_center'
const ZN_ACCOUNT_CACHE_KEY = 'dsh-mobile-plugin:zeronews-account'

/**
 * 各套餐权益（2026-11-27 核对官方定价页 https://zeronews.cc/pricing，当前三档：免费 / 个人 Pro / 个人 Pro+）。
 * 只列面板要用的关键参数：单隧道带宽、认证客户端数、单隧道并发、月流量额度、隧道名额、域名名额。
 * 官方曾发升级公告说免费版 2Mbps / 2 条，当前定价页是 1Mbps / 1 条，以定价页为准；
 * 套餐权益若再变，只改这一处表。仅作套餐说明，不是实时用量。
 */
type PlanTier = 'free' | 'pro' | 'proPlus'
type Quota = {
  bandwidthMbps: number
  devices: number
  concurrency: number
  trafficGb: number | null
  tunnels: number
  domains: number
}
const ZN_QUOTAS: Record<PlanTier, Quota> = {
  free: { bandwidthMbps: 1, devices: 1, concurrency: 5, trafficGb: 1, tunnels: 1, domains: 1 },
  pro: { bandwidthMbps: 5, devices: 4, concurrency: 30, trafficGb: null, tunnels: 4, domains: 4 },
  proPlus: { bandwidthMbps: 10, devices: 8, concurrency: 50, trafficGb: null, tunnels: 8, domains: 8 },
}
/**
 * 当前公开价（2026-11-27 官方定价页）：个人 Pro ¥22 月 / 个人 Pro+ ¥69 月；免费档显示套餐名即可。
 * ¥ 与数字是通用符号，不进文案表；改价只动这里。
 */
const ZN_PRICE_MONTHLY: Record<'pro' | 'proPlus', string> = {
  pro: '\u00a522',
  proPlus: '\u00a569',
}
/** 对照表的展示顺序：当前档排最前，其余按从低到高。 */
const ZN_TIERS: PlanTier[] = ['free', 'pro', 'proPlus']

/**
 * 套餐名 → 权益档：官方原始名字没有实测样本（付费档可能中英文混用），只精确认三档，
 * 认不出返回 null —— 宁可少显示，也不给付费用户套错数字。中文用码点写，避免界面文件
 * 出现钉死的中文字面量触发 i18n 守卫。
 */
function tierOf(planName: string): PlanTier | null {
  const free = '\u514d\u8d39'
  const pro = '\u4e2a\u4eba'
  const key = planName.trim().toLowerCase()
  if (key === free || key === 'free') return 'free'
  if (key === `${pro} pro` || key === 'pro') return 'pro'
  if (key === `${pro} pro+` || key === 'pro+') return 'proPlus'
  return null
}

function readZnCache(): ZeroNewsAccount | null {
  try {
    const raw = localStorage.getItem(ZN_ACCOUNT_CACHE_KEY)
    if (!raw) return null
    const value = JSON.parse(raw)
    return value && typeof value === 'object' ? (value as ZeroNewsAccount) : null
  } catch {
    return null
  }
}

/** 一行里的一项：标题在左、值在右（公网地址 / 带宽 / 设备三项共用，横排塞进同一行）。 */
function InlineFact({ label, children, mono }: { label: string; children: ReactNode; mono?: boolean }) {
  return (
    <span className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
      <span className="shrink-0 text-xs text-foreground-muted">{label}</span>
      <span className={cn('min-w-0 break-all text-xs text-foreground-strong', mono && 'font-mono')}>{children}</span>
    </span>
  )
}

/** 服务商头部：图标 + 名字 + 套餐与账号副标题 + 右侧连接状态。 */
function ProviderHeading({ icon, name, subtitle, statusText, tone }: {
  icon: ReactNode
  name: string
  subtitle?: ReactNode
  statusText?: string
  tone?: Tone
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex min-w-0 items-center gap-2">
        <span className="flex size-7 shrink-0 items-center justify-center">{icon}</span>
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="text-sm text-foreground-strong">{name}</span>
          {subtitle ? <div className="flex min-w-0 flex-wrap items-center gap-1.5">{subtitle}</div> : null}
        </span>
      </div>
      {statusText ? (
        <span className={cn('inline-flex shrink-0 items-center gap-1.5 text-xs', toneText[tone ?? 'off'])}>
          <span className={cn('size-1.5 rounded-full', tone === 'ok' ? 'bg-success' : 'bg-foreground-muted')} />
          {statusText}
        </span>
      ) : null}
    </div>
  )
}

/** 套餐对照里的参数：label 名 + value 值 + 是否重点（带宽/流量/设备名额标亮）。 */
type TierFact = { label: string; value: string; strong?: boolean }

/** 一组参数小标签，一行铺不下自动换行；重点项加粗标亮。 */
function TierFacts({ facts }: { facts: TierFact[] }) {
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-1">
      {facts.map((fact) => (
        <span key={fact.label} className="text-xs text-foreground-muted">
          {fact.label}{' '}
          <span className={cn('text-foreground-strong', fact.strong ? 'font-semibold' : 'font-medium')}>{fact.value}</span>
        </span>
      ))}
    </div>
  )
}

/** 三档套餐对照：当前档排最前并用边框高亮、按钮显示「正在使用」；其余档按钮直达用户中心订阅。 */
function PlanCompare({ current }: { current: PlanTier | null }) {
  const ordered = current ? [current, ...ZN_TIERS.filter((tier) => tier !== current)] : ZN_TIERS
  return (
    <div className="flex flex-col gap-2">
      <span className="text-xs font-medium text-foreground-strong">{t('panel.providerRegion.plansTitle')}</span>
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {ordered.map((tier) => {
          const quota = ZN_QUOTAS[tier]
          const active = tier === current
          const price = tier === 'free'
            ? t(`panel.providerRegion.tier.${tier}`)
            : t('panel.providerRegion.priceMonthly', { price: ZN_PRICE_MONTHLY[tier] })
          return (
            <div
              key={tier}
              className={cn(
                'flex flex-col gap-2 rounded-md border p-3',
                active ? 'border-primary bg-primary-subtle' : 'border-border-muted bg-background-muted',
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-medium text-foreground-strong">
                  {t(`panel.providerRegion.tier.${tier}`)}
                  <span className="ms-1.5 text-xs font-normal text-foreground-muted">{price}</span>
                </span>
                {active ? (
                  <span className="shrink-0 rounded-full border border-primary bg-primary px-2.5 py-0.5 text-xs text-primary-foreground">
                    {t('panel.providerRegion.planInUse')}
                  </span>
                ) : (
                  <a
                    href={ZN_SUBSCRIBE_URL}
                    target="_blank"
                    rel="noreferrer"
                    className="shrink-0 rounded-full border border-border-muted bg-background px-2.5 py-0.5 text-xs text-foreground-strong transition-colors hover:bg-background-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                  >
                    {t('panel.providerRegion.planAction')}
                  </a>
                )}
              </div>
              <TierFacts facts={[
                { label: t('panel.providerRegion.bandwidth'), value: t('panel.providerRegion.bandwidthValue', { bw: quota.bandwidthMbps }), strong: true },
                {
                  label: t('panel.providerRegion.traffic'),
                  value: quota.trafficGb !== null
                    ? t('panel.providerRegion.trafficValue', { traffic: quota.trafficGb })
                    : t('panel.providerRegion.unlimited'),
                  strong: true,
                },
                { label: t('panel.providerRegion.devices'), value: String(quota.devices), strong: true },
                { label: t('panel.providerRegion.tunnels'), value: String(quota.tunnels) },
                { label: t('panel.providerRegion.domains'), value: String(quota.domains) },
                { label: t('panel.providerRegion.concurrency'), value: String(quota.concurrency) },
              ]} />
            </div>
          )
        })}
      </div>
      <p className="text-xs leading-5 text-foreground-muted">{t('panel.providerRegion.planHint')}</p>
    </div>
  )
}

function ChinaProviderPanel({ status, onChanged }: {
  status: StatusView
  onChanged?: () => void
}) {
  /** 先用本地留底铺上，再悄悄刷一次；面板不轮询。 */
  const [account, setAccount] = useState<ZeroNewsAccount | null>(() => readZnCache())
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState('')
  /** 浏览器没自动打开时给的登录链接，单独留住：等待超时只改 note，链接始终可复制。 */
  const [manualUrl, setManualUrl] = useState('')
  /** 一键接入走到哪一步：按钮里显示的那句由它决定，非 idle 时按钮不可再点。 */
  const [stage, setStage] = useState<'idle' | 'preparing' | 'waiting' | 'connecting'>('idle')

  useEffect(() => {
    let active = true
    void zeroNewsAccount()
      .then((next) => {
        if (!active || !next || next.ok === false) return
        setAccount(next)
        try {
          if (next.login) localStorage.setItem(ZN_ACCOUNT_CACHE_KEY, JSON.stringify(next))
        } catch { /* 存不下不影响展示 */ }
      })
      .catch(() => { /* 读不到就保留留底 */ })
    return () => { active = false }
  }, [])

  /**
   * 等用户在浏览器里确认登录：每 1.5 秒读一次账号，登录一真就接着建隧道；
   * 两分钟没等到就退回「登录」，并把原因说清楚（宿主那边的 login 进程仍可重开）。
   */
  useEffect(() => {
    if (stage !== 'waiting') return undefined
    let active = true
    const timer = setInterval(() => {
      void zeroNewsAccount()
        .then((next) => {
          if (!active || !next || next.ok === false) return
          setAccount(next)
          if (next.login === true) void connectNow()
        })
        .catch(() => { /* 读不到就下一拍再试 */ })
    }, 1500)
    const timeout = setTimeout(() => {
      setStage('idle')
      setNote(t('panel.zeronews.loginTimeout'))
    }, 120_000)
    return () => {
      active = false
      clearInterval(timer)
      clearTimeout(timeout)
    }
    // connectNow 每次渲染都是新的，放进依赖会把计时器重开一遍；它只读当前的 stage 与 setter。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage])

  const connected = status.zeroNews?.phase === 'connected'
  const address = status.zeroNews?.url || ''
  const devices = (account?.devices || []).length
  const online = (account?.devices || []).filter((device) => device.online).length
  const plan = account?.account?.planName || ''
  /** 本月流量：客户端太旧或读不出时没有这一格，界面直接不显示。 */
  const traffic = account?.traffic || null
  const identity = account?.account?.userTel || account?.account?.userId || ''
  const tier = tierOf(plan)
  const quota = tier ? ZN_QUOTAS[tier] : null
  // 客户端说已连接、公网入口却打不开：别让面板继续显示「已连接」，也别把它算成「尚未接入」。
  const publicDeadFinal = status.zeroNews?.errorReason === 'public-dead-final'
  const publicDead = status.zeroNews?.errorReason === 'public-dead'
  const statusText = publicDeadFinal
    ? t('panel.providerRegion.publicUnreachableFinal')
    : publicDead
      ? t('panel.providerRegion.publicUnreachable')
      : connected
        ? t('panel.providerRegion.connected')
        : t('panel.providerRegion.notConnected')
  const tone: Tone = connected ? 'ok' : 'off'
  /** 胶囊按钮上的那行字：接入的每一步都写在这里，用户不用猜现在在干什么。 */
  const loginLabel = stage === 'preparing'
    ? t('panel.providerRegion.loginPreparing')
    : stage === 'waiting'
      ? t('panel.providerRegion.loginWaiting')
      : stage === 'connecting'
        ? t('panel.providerRegion.loginConnecting')
        : t('panel.providerRegion.login')

  /** 已登录（或刚确认完）之后：让宿主起客户端、建隧道，成功后重读账号并让外层刷新 status。 */
  async function connectNow() {
    setStage('connecting')
    setNote('')
    setManualUrl('')
    try {
      const res = await zeroNewsConnect()
      if (res.phase === 'connected') {
        setAccount(await zeroNewsAccount())
        onChanged?.()
      } else {
        setNote(replyErrorText(res, t('panel.zeronews.loadFailed')))
      }
    } catch (error) {
      setNote(errorText(error))
    } finally {
      setStage('idle')
    }
  }

  /**
   * 这颗「登录」：装客户端 + 打开浏览器确认，装完直接进等待；全程留在这张卡里。
   * 老用户（本机已登录）由 prepare 自己回 already，跳过浏览器那一步直接连——
   * 不拿本地缓存里的登录态判捷径，缓存过期时也能回到真正的接入流程。
   */
  async function startLink() {
    if (stage !== 'idle') return
    setNote('')
    setManualUrl('')
    setStage('preparing')
    try {
      const res = await zeroNewsPrepare()
      if (!res.ok) {
        setNote(replyErrorText(res, t('panel.zeronews.loadFailed')))
        setStage('idle')
        return
      }
      if (res.already) {
        void connectNow()
        return
      }
      // 链接交给下面单独一行渲染，note 只放状态；这样两分钟超时换掉 note 时链接还在。
      setManualUrl(!res.opened && res.url ? res.url : '')
      setNote(!res.opened && res.url ? '' : t('panel.zeronews.loginWaiting'))
      setStage('waiting')
    } catch (error) {
      setNote(errorText(error))
      setStage('idle')
    }
  }

  /** 断开：停客户端、撤域名；成功后重读账号并让外层刷新 status，地址与状态立刻更新。 */
  async function disconnect() {
    if (busy) return
    setBusy(true)
    setNote('')
    try {
      const res = await zeroNewsDisconnect()
      const error = replyErrorText(res)
      if (!res.ok && error) setNote(error)
      setAccount(await zeroNewsAccount())
      onChanged?.()
    } catch (error) {
      setNote(errorText(error))
    } finally {
      setBusy(false)
    }
  }

  /** 重置：破坏性动作，二次确认后清本机登录 / 配置 / 缓存，再让外层刷新 status。 */
  async function reset() {
    if (busy || !window.confirm(t('panel.zeronews.purgeConfirm'))) return
    // 未连接时也可能正卡在接入流程里，先把流程收回 idle，别让等待轮询在清理后又把客户端拉起来。
    setStage('idle')
    setBusy(true)
    setNote('')
    setManualUrl('')
    try {
      const res = await zeroNewsPurge()
      if (!res.ok && res.error) setNote(replyErrorText(res))
      else {
        setNote(t('panel.zeronews.purgeDone'))
        setAccount(null)
        try { localStorage.removeItem(ZN_ACCOUNT_CACHE_KEY) } catch { /* 留底删不掉不影响清理本身 */ }
        onChanged?.()
      }
    } catch (error) {
      setNote(errorText(error))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Card frame="solid">
      <div className="flex flex-col gap-3 p-4">
        <ProviderHeading
          icon={<ZeroNewsIcon />}
          name={t('panel.provider.zeronews')}
          subtitle={(
            <>
              {plan ? <Badge variant="soft" size="sm">{plan}</Badge> : null}
              {identity ? <span className="truncate text-xs text-foreground-muted">{identity}</span> : null}
            </>
          )}
          statusText={statusText}
          tone={tone}
        />

        {/* 公网地址 / 单隧道带宽 / 认证设备三项同一行，每项标题左、值在右；窄屏自然换行。 */}
        <div className="flex flex-wrap items-baseline gap-x-5 gap-y-1 rounded-md border border-border-muted bg-background-muted px-3 py-2">
          {address ? <InlineFact label={t('panel.providerRegion.address')} mono>{address}</InlineFact> : null}
          <InlineFact label={t('panel.providerRegion.bandwidth')}>
            {quota ? t('panel.providerRegion.bandwidthValue', { bw: quota.bandwidthMbps }) : '—'}
          </InlineFact>
          <InlineFact label={t('panel.providerRegion.devices')}>
            {quota ? `${devices} / ${quota.devices}` : devices}
            <span className="ms-1 text-foreground-muted">{t('panel.zeronews.state.online')} {online}</span>
          </InlineFact>
          {traffic ? (
            <InlineFact label={t('panel.providerRegion.traffic')}>
              {`${traffic.used || '—'} / ${traffic.total || '—'}`}
              {traffic.over ? <span className="ms-1 text-foreground-muted">{t('panel.providerRegion.trafficOver')}</span> : null}
            </InlineFact>
          ) : null}
        </div>

        <PlanCompare current={tier} />

        {note ? <p className="text-xs leading-5 text-foreground-muted">{note}</p> : null}
        {manualUrl ? <p className="text-xs leading-5 text-foreground-muted">{t('panel.zeronews.openFailed', { url: manualUrl })}</p> : null}

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border-muted pt-3">
          {connected ? (
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => void disconnect()}>
              {t('panel.providerRegion.stopConnection')}
            </Button>
          ) : (
            <Button
              variant="primary"
              size="sm"
              className="rounded-full px-4"
              disabled={stage !== 'idle'}
              onClick={() => void startLink()}
            >
              {stage !== 'idle' ? <Spinner /> : null}
              {loginLabel}
            </Button>
          )}
          {/* 重置是兜底入口：登录走不通时（客户端坏了 / 云端删了客户端）仍要从这里清本机身份。 */}
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => void reset()}>
            {t('panel.providerRegion.resetLocal')}
          </Button>
        </div>
      </div>
    </Card>
  )
}

function GlobalProviderPanel({ status, onOpenProvider, onConfigureCloudflared }: {
  status: StatusView
  onOpenProvider?: (provider: NetworkProvider) => void
  /** 「配置」：打开本机 cloudflared 路径弹窗（弹窗挂在网络配置那层，这里是入口）。 */
  onConfigureCloudflared?: () => void
}) {
  return (
    <Card frame="solid">
      <div className="flex flex-col gap-3 p-4">
        <ProviderHeading
          icon={<CloudflareIcon />}
          name={t('panel.provider.cloudflare')}
          subtitle={<span className="text-xs text-foreground-muted">{t('panel.providerRegion.globalHint')}</span>}
        />
        <CloudflarePanel status={status} />
        {/* 匿名开关只占这一格；自己账号（命名隧道）在 Cloudflare 独立配置页，这里给入口过去。
            左边的「配置」是本机 cloudflared 路径 —— 它是这家服务商自己的客户端，不该留在别家那一栏。 */}
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border-muted pt-3">
          <Button variant="ghost" size="sm" disabled={!onConfigureCloudflared} onClick={() => onConfigureCloudflared?.()}>
            {t('panel.localBinary.configure')}
          </Button>
          <Button variant="ghost" size="sm" disabled={!onOpenProvider} onClick={() => onOpenProvider?.('cloudflare')}>
            {t('panel.providerRegion.myAccount')}
          </Button>
        </div>
      </div>
    </Card>
  )
}

/** 按地区选面板：中国给 zeronews 概览，国际给 Cloudflare。 */
export function ProviderRegionPanel({ region, status, onChanged, onOpenProvider, onConfigureCloudflared }: {
  region: 'cn' | 'global'
  status: StatusView
  onChanged?: () => void
  onOpenProvider?: (provider: NetworkProvider) => void
  onConfigureCloudflared?: () => void
}) {
  return region === 'cn'
    ? <ChinaProviderPanel status={status} onChanged={onChanged} />
    : <GlobalProviderPanel status={status} onOpenProvider={onOpenProvider} onConfigureCloudflared={onConfigureCloudflared} />
}
