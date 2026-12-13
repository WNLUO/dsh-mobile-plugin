/** 远程电脑：本机生成绑定信息、添加电脑、按设备打开与管理线路。 */
// 2026-11-19：顶部渲染窗口自动续期 / 关掉后保留一小时的提示；页面连上之前禁用同一设备的打开按钮；
// 线路检测每行带上 host:port 区分同通道的两条；窗口开着时改挡位单独说明重新打开后生效。
// 2026-11-20：窗口按钮（浏览器打开 / 关闭）改由 Remote 页面层渲染一次，卡片不再重复挂。
// 2026-11-22：线路名的 keys 补上 cloudflare，兜底隧道路由能显示成档。
// 2026-11-25：清单轮询里取到壳晚崩的一次性标记就补开浏览器，正常关窗不带标记。
// 2026-11-27：补回临期续期与停止访问，两段列表各自成节；危险动作统一走确认弹窗，不再用 window.confirm。
// 2026-12-11：桌面壳没起来时按原因码挑回退文案，权限 / 运行库给可执行指引，其余沿用通用。
import {
  AlertDialog,
  AlertDialogBody,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@appica/ui-react/alert-dialog'
import { Badge } from '@appica/ui-react/badge'
import { Button } from '@appica/ui-react/button'
import { Card } from '@appica/ui-react/card'
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@appica/ui-react/dialog'
import { Field, FieldLabel } from '@appica/ui-react/field'
import { Radio } from '@appica/ui-react/radio'
import { RadioGroup } from '@appica/ui-react/radio-group'
import { Spinner } from '@appica/ui-react/spinner'
import { Textarea } from '@appica/ui-react/textarea'
import { useCallback, useEffect, useRef, useState } from 'react'

import { ApiError } from '../lib/api.ts'
import { pageVisible } from '../lib/embed-visibility.ts'
import { t } from '../lib/i18n/index.ts'
import { useNotify } from '../lib/notify.ts'
import {
  crashedShellIds,
  openRemoteComputer,
  recoverCrashedShell,
  remoteComputers,
  remoteErrorText,
  remoteLease,
  remoteModes,
  shellFallbackKey,
  type RemoteComputer,
  type RemoteComputerDiagnoseRoute,
  type RemoteComputerInvite,
  type RemoteComputerList,
  type AuthorizedComputer,
} from '../lib/remote-computers.ts'
import { Dot } from './InfoRow.tsx'
import { relativeText } from './DevicesCard.tsx'

/** 在桌面端打开：显示器窗口图标。 */
function DesktopIcon() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      className="size-4"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="4" width="18" height="13" rx="2" />
      <path d="M8 21h8M12 17v4" />
    </svg>
  )
}

/** 删除绑定：垃圾桶图标。 */
function TrashIcon() {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      className="size-4"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M4 7h16" />
      <path d="M9 7V4.5A1.5 1.5 0 0 1 10.5 3h3A1.5 1.5 0 0 1 15 4.5V7" />
      <path d="M6 7l1 12.5A2 2 0 0 0 9 21h6a2 2 0 0 0 2-1.5L18 7" />
      <path d="M10 11v6M14 11v6" />
    </svg>
  )
}

function channelText(channel: string | null): string {
  const keys: Record<string, string> = {
    auto: 'auto', lan: 'lan', direct: 'direct', ipv6: 'ipv6', relay: 'relay', tunnel: 'tailcat', tailcat: 'tailcat', p2p: 'p2p', tcp: 'tcp', cloudflare: 'cloudflare',
  }
  if (!channel) return t('panel.common.none')
  return keys[channel] ? t(`panel.remote.channel.${keys[channel]}`) : channel
}

/** 线路地址的 host:port：同一条通道有两台/两条候选时，靠它分清一好一坏的是哪条。 */
function endpointText(url: string): string {
  try {
    const parsed = new URL(url)
    return parsed.host
  } catch {
    return url
  }
}

/**
 * 待确认的危险动作：删除绑定 / 撤销访问 / 停止访问共用一个确认弹窗。
 * 三件都是不可撤销或会立刻断流的操作，文案按 kind 分叉，按钮统一走 destructive。
 */
type ConfirmAction = { kind: 'remove' | 'revoke' | 'stop'; id: string; name: string }

export function RemoteComputersCard() {
  const notify = useNotify()
  const [list, setList] = useState<RemoteComputerList | null>(null)
  const [settled, setSettled] = useState(false)
  const [localOnly, setLocalOnly] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [busy, setBusy] = useState<string[]>([])
  const [dialog, setDialog] = useState<'invite' | 'add' | null>(null)
  const [invitation, setInvitation] = useState<RemoteComputerInvite | null>(null)
  const [inviteText, setInviteText] = useState('')
  const [manualCopy, setManualCopy] = useState(false)
  /** 生成一次性绑定信息失败的原因：弹窗里就地显示并给「重试」，别停在一片空白上。 */
  const [inviteError, setInviteError] = useState('')
  const [modeDevice, setModeDevice] = useState<RemoteComputer | null>(null)
  const [mode, setMode] = useState('auto')
  /** 危险动作在飞之前先问一次；null = 确认弹窗关着。 */
  const [confirm, setConfirm] = useState<ConfirmAction | null>(null)
  const [diagnoseRoutes, setDiagnoseRoutes] = useState<RemoteComputerDiagnoseRoute[] | null>(null)
  /** 正在检测线路的那台设备 id（null = 没在检测）：按设备区分，结果不会串到另一台。 */
  const [diagnosing, setDiagnosing] = useState<string | null>(null)
  const [now, setNow] = useState(0)
  const clockOffset = useRef(0)
  const loading = useRef(false)
  const mounted = useRef(false)
  /** 当前「选择线路」弹窗对着的那台设备 id：异步回来的检测结果只认它，变了就丢弃。 */
  const modeDeviceIdRef = useRef<string | null>(null)

  // 弹窗对着的设备一变，异步回来的检测结果就作废（见 `diagnose`）。
  useEffect(() => {
    modeDeviceIdRef.current = modeDevice?.id ?? null
  }, [modeDevice])

  const load = useCallback(async () => {
    if (loading.current) return
    loading.current = true
    try {
      const next = await remoteComputers.list()
      if (!mounted.current) return
      clockOffset.current = next.serverNow - Date.now()
      setNow(next.serverNow)
      setList(next)
      setLocalOnly(false)
      setLoadError('')
      // 壳熬过宽限后才崩：后端在清单里带一次性标记，这里补开浏览器。正常关窗没有标记。
      for (const id of crashedShellIds(next)) {
        void recoverCrashedShell(id)
          .then(() => notify('ok', t('panel.remote.shellFellBack')))
          .catch((error) => notify('error', remoteErrorText(error)))
      }
    } catch (error) {
      if (!mounted.current) return
      const denied = error instanceof ApiError && error.status === 403
      setLocalOnly(denied)
      setLoadError(denied ? '' : remoteErrorText(error))
      if (denied) setList(null)
    } finally {
      loading.current = false
      if (mounted.current) setSettled(true)
    }
  }, [])

  // 与设备卡相同：只在可见、挂载期间轮询；宿主时间校准剩余租期。
  useEffect(() => {
    mounted.current = true
    const tick = () => {
      if (!pageVisible()) return
      setNow(Date.now() + clockOffset.current)
      void load()
    }
    tick()
    const timer = window.setInterval(tick, 3000)
    document.addEventListener('visibilitychange', tick)
    return () => {
      mounted.current = false
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [load])

  /** 每个操作只锁自己那条：一台设备在忙，不影响别的设备与顶栏按钮。 */
  const isBusy = (key: string) => busy.includes(key)
  const deviceBusy = (id: string) => busy.some((key) => key.endsWith(`:${id}`))

  async function act(key: string, work: () => Promise<unknown>, done?: string) {
    if (busy.includes(key)) return
    setBusy((keys) => [...keys, key])
    try {
      await work()
      if (done) notify('ok', t(done))
      await load()
    } catch (error) {
      if (error instanceof ApiError && error.status === 403) {
        setLocalOnly(true)
        setList(null)
        setDialog(null)
        setModeDevice(null)
        setInvitation(null)
      }
      notify('error', error instanceof ApiError && error.status === 403
        ? t('panel.remote.localOnly')
        : remoteErrorText(error))
    } finally {
      setBusy((keys) => keys.filter((item) => item !== key))
    }
  }

  /**
   * 逐条探活当前设备的线路；只读探测，不改选中状态。
   *
   * 检测是异步的，回来时用户可能已经切到另一台设备的线路弹窗。所以结果回来时对一下当前
   * 弹窗对着的设备 id：不是同一台就丢掉，别把 A 的线路图显示到 B 头上。
   */
  async function diagnose(device: RemoteComputer) {
    if (diagnosing !== null) return
    const id = device.id
    setDiagnosing(id)
    try {
      const routes = (await remoteComputers.diagnose(id)).routes
      if (modeDeviceIdRef.current === id) setDiagnoseRoutes(routes)
    } catch (error) {
      if (modeDeviceIdRef.current === id) notify('error', remoteErrorText(error))
    } finally {
      setDiagnosing(null)
    }
  }

  /** 生成一次性绑定信息：失败时把原因留在弹窗里并可重试，生成过程可关窗。 */
  async function generateInvite() {
    setInvitation(null)
    setInviteError('')
    setManualCopy(false)
    setDialog('invite')
    // 不并进 `act`：那条会在失败时只弹胶囊、把弹窗留成一片空白；这里要就地显示错误与重试。
    await runInvite()
  }

  async function runInvite() {
    if (isBusy('invite')) return
    setBusy((keys) => [...keys, 'invite'])
    setInviteError('')
    try {
      setInvitation(await remoteComputers.invite())
    } catch (error) {
      if (error instanceof ApiError && error.status === 403) {
        setLocalOnly(true)
        setList(null)
        setDialog(null)
        setInvitation(null)
      } else {
        setInviteError(remoteErrorText(error))
      }
    } finally {
      setBusy((keys) => keys.filter((item) => item !== 'invite'))
    }
  }

  async function copyInvite() {
    if (!invitation || invitation.expiresAt <= now) return
    try {
      await navigator.clipboard.writeText(invitation.invite)
      setManualCopy(false)
      notify('ok', t('panel.remote.copied'))
    } catch {
      setManualCopy(true)
    }
  }

  function open(device: RemoteComputer) {
    void act(`open:${device.id}`, async () => {
      const result = await openRemoteComputer(device.id)
      // 桌面端回退到浏览器有三种原因：没装桌面端、权限/占用、运行库/资源；分开说清，不是出错。
      if (result.shellMissing) notify('ok', t('panel.remote.shellUnavailable'))
      else if (result.shellOpened === false) notify('ok', t(shellFallbackKey(result.shellFailReason)))
    })
  }

  /**
   * 三个危险动作都只负责开确认弹窗，真正打请求放在 runConfirm：
   * 删除绑定 / 撤销访问 / 停止访问都得先看清是哪台机器，标题与说明按 kind 分叉。
   */
  function remove(device: RemoteComputer) {
    setConfirm({ kind: 'remove', id: device.id, name: device.name || device.instanceId })
  }

  function revoke(computer: AuthorizedComputer) {
    setConfirm({ kind: 'revoke', id: computer.deviceId, name: computer.name || t('panel.remote.unknownComputer') })
  }

  /** 停止访问：窗口还开着才给这颗按钮，同样要二次确认。 */
  function stop(device: RemoteComputer) {
    setConfirm({ kind: 'stop', id: device.id, name: device.name || device.instanceId })
  }

  /** 临期续期：走同一份 act，按设备键上锁，一台在忙不连累别的设备。 */
  function renew(device: RemoteComputer) {
    void act(`renew:${device.id}`, () => remoteComputers.renew(device.id), 'panel.remote.renewDone')
  }

  function runConfirm() {
    const target = confirm
    if (!target) return
    setConfirm(null)
    if (target.kind === 'remove') void act(`remove:${target.id}`, () => remoteComputers.remove(target.id), 'panel.remote.removed')
    else if (target.kind === 'revoke') void act(`revoke:${target.id}`, () => remoteComputers.revoke(target.id), 'panel.remote.revoked')
    else void act(`stop:${target.id}`, () => remoteComputers.stop(target.id), 'panel.remote.stopDone')
  }

  const devices = list?.devices ?? []
  const authorizedComputers = list?.authorizedComputers ?? []
  const authorizedNames = authorizedComputers.map((computer) => (computer.name || '').trim()).filter(Boolean)
  const duplicateAuthorizedName = authorizedNames.some((name, index) => authorizedNames.indexOf(name) !== index)
  const available = settled && !localOnly && list !== null
  const inviteExpired = invitation !== null && invitation.expiresAt <= now
  const dialogBusy = dialog === 'invite' ? isBusy('invite') : dialog === 'add' ? isBusy('add') : false
  const modeBusy = modeDevice !== null && isBusy(`mode:${modeDevice.id}`)

  return (
    <>
      <header className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-lg font-semibold text-foreground-strong">{t('panel.remote.title')}</h1>
        <div className="flex flex-wrap items-center gap-1">
          {available ? (
            <span className="flex flex-wrap items-center gap-1.5">
              <Button variant="outline" size="sm" className="px-2 text-xs xl:px-4 xl:text-sm" disabled={isBusy('invite')} onClick={generateInvite}>
                {t('panel.remote.createInvite')}
              </Button>
              <Button variant="outline" size="sm" className="px-2 text-xs xl:px-4 xl:text-sm" disabled={isBusy('add')} onClick={() => { setInviteText(''); setDialog('add') }}>
                {t('panel.remote.add')}
              </Button>
            </span>
          ) : null}
        </div>
      </header>
      <Card frame="solid" className="flex h-full min-h-0 flex-col">
        {available ? <p className="mt-2 text-xs leading-5 text-foreground-muted">{t('panel.remote.hint')}</p> : null}
      {!settled ? (
        <div className="flex items-center gap-2 py-2 text-sm text-foreground-muted">
          <Spinner />{t('panel.shell.readingStatus')}
        </div>
      ) : null}
      {localOnly ? <p className="mt-2 text-sm text-foreground-muted">{t('panel.remote.localOnly')}</p> : null}
      {loadError ? <p className="mt-2 text-xs text-error">{loadError}</p> : null}
      {available ? (
        <>
          <div className="mt-1 flex min-h-0 flex-1 flex-col">
            <p className="text-xs text-foreground-muted">{t('panel.remote.devicesTitle')}</p>
            {devices.length === 0 ? <p className="mt-3 text-xs text-foreground-muted">{t('panel.remote.empty')}</p> : null}
            {devices.map((device) => {
              const expiresAt = device.expiresAt ?? 0
              const expired = device.state === 'expired' || (expiresAt > 0 && expiresAt <= now)
              const state = device.state === 'revoked' ? 'revoked' : expired ? 'expired' : device.state
              // 桌面窗口连着才算「已打开」；到期后网关已关，即使壳窗口集合没清也不能算打开，
              // 否则只给续期/停止按钮，"请重新打开"却点不了。关窗或到期都要让打开图标回来。
              const opened = device.attached && !expired && device.state !== 'revoked'
              const lease = remoteLease(device, now)
              const rowBusy = deviceBusy(device.id)
              const minutesLeft = Math.max(0, Math.ceil(lease.remainingMs / 60_000))
              return (
                <div key={device.id} className="flex min-h-0 flex-1 flex-col justify-between gap-1 border-b border-border-muted py-2 last:border-b-0">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="truncate text-sm text-foreground-strong">{device.name || device.instanceId}</span>
                      <Badge variant="secondary" size="xs">{t(`panel.remote.state.${state}`)}</Badge>
                    </div>
                    <span className="flex shrink-0 items-center gap-1.5">
                      <Button variant="ghost" size="sm" className="px-2 text-xs xl:px-2 xl:text-sm" disabled={rowBusy} onClick={() => { setMode(device.mode); setDiagnoseRoutes(null); setModeDevice(device) }}>
                        {t('panel.remote.route')}
                      </Button>
                      {opened ? (
                        <>
                          {device.attached && lease.warning ? (
                            <Button variant="ghost" size="sm" className="px-2 text-xs" disabled={rowBusy} onClick={() => renew(device)}>
                              {t('panel.remote.renew')}
                            </Button>
                          ) : null}
                          <Button variant="ghost" size="sm" className="px-2 text-xs" disabled={rowBusy} onClick={() => stop(device)}>
                            {t('panel.remote.stop')}
                          </Button>
                        </>
                      ) : (
                        <Button variant="ghost" size="sm" className="px-2" aria-label={t('panel.remote.open')} title={t('panel.remote.open')} disabled={rowBusy || device.state === 'revoked' || device.state === 'connecting'} onClick={() => open(device)}>
                          <DesktopIcon />
                        </Button>
                      )}
                      <Button variant="ghost" size="sm" className="px-2" aria-label={t('panel.remote.remove')} title={t('panel.remote.remove')} disabled={rowBusy} onClick={() => remove(device)}>
                        <TrashIcon />
                      </Button>
                      {rowBusy ? <Spinner /> : null}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-foreground-muted">
                    <span>{t('panel.remote.labelRoute')} {channelText(device.mode)} · {channelText(device.channel)}</span>
                    {device.latencyMs !== null && Number.isFinite(device.latencyMs) ? <span>{t('panel.remote.labelLatency')} {Math.round(device.latencyMs)} ms</span> : null}
                    {lease.active ? <span>{t('panel.remote.timeLeft', { minutes: minutesLeft })}</span> : null}
                  </div>
                  {device.attached && lease.warning
                    ? <p className="text-xs text-warning">{t('panel.remote.expiringSoon', { minutes: minutesLeft })}</p>
                    : null}
                  {expired && device.state !== 'revoked'
                    ? <p className="text-xs text-foreground-muted">{t('panel.remote.expiredHint')}</p> : null}
                  {device.lastError || device.lastErrorCode ? <p className="text-xs break-all text-error">{remoteErrorText(device.lastErrorCode)}</p> : null}
                </div>
              )
            })}
          </div>
          {authorizedComputers.length > 0 ? (
            <div className="mt-1 border-t border-border-muted pt-2">
              <p className="text-xs text-foreground-muted">{t('panel.remote.authorizedTitle')}</p>
              {duplicateAuthorizedName ? <p className="mt-1 text-xs leading-5 text-foreground-muted">{t('panel.remote.sameNameHint')}</p> : null}
              {authorizedComputers.map((computer) => (
                <div key={computer.deviceId} className="flex items-center justify-between gap-2 border-b border-border-muted py-3 last:border-b-0">
                  <div className="min-w-0">
                    <p className="truncate text-sm text-foreground-strong">{computer.name || t('panel.remote.unknownComputer')}</p>
                    <p className="text-xs text-foreground-muted">
                      {t('panel.remote.authorizedSeen', { time: relativeText(computer.lastSeenAt, now) || '—' })}
                    </p>
                  </div>
                  <Button variant="ghost" size="sm" className="px-2" aria-label={t('panel.remote.revoke')} title={t('panel.remote.revoke')} disabled={isBusy(`revoke:${computer.deviceId}`)} onClick={() => revoke(computer)}><TrashIcon /></Button>
                </div>
              ))}
            </div>
          ) : null}
        </>
      ) : null}

      <Dialog open={dialog !== null} onOpenChange={(open) => { if (!open) { setDialog(null); setInvitation(null); setInviteError('') } }}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>{t(dialog === 'invite' ? 'panel.remote.createInvite' : 'panel.remote.add')}</DialogTitle></DialogHeader>
          <DialogBody className="flex flex-col gap-3">
            {dialog === 'invite' || dialog === 'add' ? (
              <p className="text-xs leading-5 text-foreground-muted">{t(dialog === 'invite' ? 'panel.remote.inviteHint' : 'panel.remote.addHint')}</p>
            ) : null}
            {dialog === 'invite' ? (
              invitation ? (
                <>
                  <Field>
                    <FieldLabel htmlFor="remote-computer-invite">{t('panel.remote.inviteLabel')}</FieldLabel>
                    <Textarea id="remote-computer-invite" rows={4} readOnly value={invitation.invite} onFocus={(event) => event.target.select()} />
                  </Field>
                  <p className="text-xs text-foreground-muted">{t(inviteExpired ? 'panel.remote.inviteExpired' : 'panel.remote.inviteRemaining', { minutes: Math.max(0, Math.ceil((invitation.expiresAt - now) / 60_000)) })}</p>
                  {inviteExpired ? (
                    <Button variant="outline" size="sm" disabled={dialogBusy} onClick={() => void generateInvite()}>
                      {t('panel.remote.regenerate')}
                    </Button>
                  ) : null}
                  {manualCopy ? <p role="status" className="text-xs text-foreground-muted">{t('panel.remote.manualCopy')}</p> : null}
                </>
              ) : dialogBusy ? (
                <Spinner />
              ) : inviteError ? (
                <div className="flex flex-col items-center gap-2 py-2 text-center">
                  <p role="alert" className="text-xs text-error">{inviteError}</p>
                  <Button variant="ghost" size="sm" onClick={() => void runInvite()}>
                    {t('panel.remote.retryGenerate')}
                  </Button>
                </div>
              ) : null
            ) : (
              <Field>
                <FieldLabel htmlFor="remote-computer-add">{t('panel.remote.inviteLabel')}</FieldLabel>
                <Textarea id="remote-computer-add" rows={4} value={inviteText} onChange={(event) => setInviteText(event.target.value)} autoComplete="off" spellCheck={false} />
              </Field>
            )}
          </DialogBody>
          <DialogFooter className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => { setDialog(null); setInvitation(null); setInviteError('') }}>{t('panel.common.close')}</Button>
            {dialog === 'invite' ? (
              <Button variant="primary" disabled={dialogBusy || !invitation || inviteExpired} onClick={() => void copyInvite()}>{t('panel.remote.copy')}</Button>
            ) : (
              <Button variant="primary" disabled={dialogBusy || !inviteText.trim()} onClick={() => void act('add', async () => {
                await remoteComputers.add(inviteText.trim())
                setInviteText('')
                setDialog(null)
              }, 'panel.remote.added')}>{t('panel.remote.add')}</Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={modeDevice !== null} onOpenChange={(open) => { if (!open && !modeBusy) { setModeDevice(null); setDiagnoseRoutes(null) } }}>
        <DialogContent className="max-w-sm">
          <DialogHeader><DialogTitle>{t('panel.remote.route')}</DialogTitle></DialogHeader>
          <DialogBody className="flex flex-col gap-3 text-sm">
            <p className="text-xs leading-5 text-foreground-muted">{t('panel.remote.routeHint')}</p>
            {modeDevice?.attached ? <p className="text-xs leading-5 text-foreground-muted">{t('panel.remote.routeReopenNote')}</p> : null}
            <RadioGroup className="flex flex-col gap-2" value={mode} onValueChange={(next) => { if (typeof next === 'string') setMode(next) }}>
              {remoteModes(modeDevice?.routes ?? []).map((channel) => {
                return (
                  <label key={channel} className="flex cursor-pointer items-center gap-2"><Radio value={channel} /><span>{channelText(channel)}</span></label>
                )
              })}
            </RadioGroup>
            <div className="border-t border-border-muted pt-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-foreground-muted">{t('panel.remote.diagnoseHint')}</span>
                <Button variant="ghost" size="sm" className="px-2 text-xs" disabled={diagnosing !== null} onClick={() => { if (modeDevice) void diagnose(modeDevice) }}>
                  {t('panel.remote.diagnose')}
                </Button>
              </div>
              {diagnosing === modeDevice?.id ? (
                <span className="flex items-center gap-1.5 text-xs text-foreground-muted">
                  <Spinner />{t('panel.remote.diagnosing')}
                </span>
              ) : null}
              {diagnoseRoutes ? (
                <ul className="mt-1 flex flex-col gap-1">
                  {diagnoseRoutes.map((route) => (
                    <li key={`${route.channel}:${route.url}`} className={`flex items-center justify-between gap-2 text-xs ${route.ok ? 'text-success' : 'text-error'}`}>
                      <span className="truncate">{channelText(route.channel)} · {endpointText(route.url)}</span>
                      <span className="flex shrink-0 items-center gap-1 whitespace-nowrap">
                        <Dot tone={route.ok ? 'ok' : 'error'} />
                        <span>{route.ok ? t('panel.remote.diagnoseOk') : t('panel.remote.diagnoseFail')}</span>
                        {route.ok && route.latencyMs !== null ? ` · ${route.latencyMs} ms` : ''}
                        {!route.ok && route.errorCode ? ` · ${remoteErrorText(route.errorCode)}` : ''}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          </DialogBody>
          <DialogFooter className="flex justify-end gap-2">
            <Button variant="outline" disabled={modeBusy} onClick={() => setModeDevice(null)}>{t('panel.common.cancel')}</Button>
            <Button variant="primary" disabled={modeBusy || !remoteModes(modeDevice?.routes ?? []).includes(mode)} onClick={() => {
              if (modeDevice) void act(`mode:${modeDevice.id}`, async () => {
                await remoteComputers.mode(modeDevice.id, mode)
                setModeDevice(null)
              }, 'panel.remote.modeSaved')
            }}>{t('panel.common.save')}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <AlertDialog open={confirm !== null} onOpenChange={(open) => { if (!open) setConfirm(null) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirm?.kind === 'stop' ? t('panel.remote.stop') : confirm?.kind === 'revoke' ? t('panel.remote.revoke') : t('panel.remote.remove')}
            </AlertDialogTitle>
          </AlertDialogHeader>
          <AlertDialogBody className="flex flex-col gap-2 text-sm">
            <AlertDialogDescription>
              {confirm?.kind === 'stop'
                ? t('panel.remote.stopConfirm', { name: confirm.name })
                : confirm?.kind === 'revoke'
                  ? t('panel.remote.revokeConfirm', { name: confirm.name })
                  : t('panel.remote.removeConfirm', { name: confirm?.name ?? '' })}
            </AlertDialogDescription>
          </AlertDialogBody>
          <AlertDialogFooter className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setConfirm(null)}>{t('panel.common.cancel')}</Button>
            <Button variant="destructive" onClick={runConfirm}>
              {confirm?.kind === 'stop' ? t('panel.remote.stop') : confirm?.kind === 'revoke' ? t('panel.remote.revoke') : t('panel.remote.remove')}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      </Card>
    </>
  )
}
