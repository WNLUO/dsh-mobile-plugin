/**
 * IM 机器人配置页（`/api/relay/panel/im`）：作为面板的一条正规路径，接在 Root 分流里。
 *
 * 与 `Remote.tsx` 同一套外壳：顶部挂 LanguageMenu / ThemeToggle / PanelWindowActions，
 * 全部文案走 `t('panel.im.*')`，配色跟随面板主题，不写死颜色。
 *
 * 数据来自随插件一起安装的 IM 核心 bundle（dsh-mobile-im），管理接口 /api/dsh-mobile-im/*。
 * demo（?scene=im）下假宿主不认识这组接口，自动用本地预览数据兜底，界面照常可看。
 */
import { Alert, AlertDescription, AlertIcon, AlertTitle } from '@appica/ui-react/alert'
import { Badge } from '@appica/ui-react/badge'
import { Button } from '@appica/ui-react/button'
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from '@appica/ui-react/dialog'
import { Spinner } from '@appica/ui-react/spinner'
import { useCallback, useEffect, useRef, useState } from 'react'

import { LanguageMenu } from './components/LanguageMenu.tsx'
import { PanelWindowActions } from './components/PanelWindowActions.tsx'
import { ConsoleThemeToggle } from './components/ThemeToggle.tsx'
import { t } from './lib/i18n/index.ts'

type ChannelKind = 'qr' | 'qr-or-credentials' | 'credentials'
type Field = { key: string; label: string; secret?: boolean; placeholder?: string; settingsOnly?: boolean }
type ChannelMeta = { id: string; kind: ChannelKind; fields: Field[]; icon: string }
type Account = { id: string; label?: string; connected: boolean }
type ChannelRow = {
  id: string
  connected: boolean
  status: string
  accounts: Account[]
  online: number
  total: number
}
type Session = { id: string; channel: string; title: string; last: string; time: string }

const API_BASE = '/api/dsh-mobile-im'
const API_CLIENT_HEADER = 'x-dsh-mobile-im-client'

const CHANNELS: ChannelMeta[] = [
  { id: 'weixin', kind: 'qr', fields: [], icon: 'W' },
  { id: 'wecom', kind: 'qr-or-credentials', fields: [
    { key: 'botId', label: 'Bot ID' }, { key: 'secret', label: 'Secret', secret: true },
    { key: 'wsUrl', label: 'WebSocket URL', settingsOnly: true },
  ], icon: 'C' },
  { id: 'qq', kind: 'qr-or-credentials', fields: [{ key: 'appId', label: 'AppID' }, { key: 'appSecret', label: 'AppSecret', secret: true }], icon: 'Q' },
  { id: 'feishu', kind: 'qr-or-credentials', fields: [{ key: 'appId', label: 'App ID' }, { key: 'appSecret', label: 'App Secret', secret: true }], icon: 'F' },
  { id: 'lark', kind: 'qr-or-credentials', fields: [{ key: 'appId', label: 'App ID' }, { key: 'appSecret', label: 'App Secret', secret: true }], icon: 'L' },
  { id: 'dingtalk', kind: 'qr-or-credentials', fields: [{ key: 'clientId', label: 'Client ID' }, { key: 'clientSecret', label: 'Client Secret', secret: true }], icon: 'D' },
  { id: 'telegram', kind: 'credentials', fields: [{ key: 'token', label: 'Bot Token', secret: true }, { key: 'proxyUrl', label: 'Proxy URL', secret: true, settingsOnly: true }], icon: 'T' },
  { id: 'discord', kind: 'credentials', fields: [{ key: 'token', label: 'Bot Token', secret: true }, { key: 'proxyUrl', label: 'Proxy URL', secret: true, settingsOnly: true }], icon: 'D' },
  { id: 'slack', kind: 'credentials', fields: [{ key: 'token', label: 'Bot Token', secret: true }, { key: 'appToken', label: 'App Token', secret: true }], icon: 'S' },
]

const SEED_SESSIONS: Session[] = [
  { id: 's1', channel: 'weixin', title: 'Project status', last: 'README has been updated.', time: 'now' },
  { id: 's2', channel: 'feishu', title: 'Meeting notes', last: 'Summary sent to the group.', time: '12:40' },
  { id: 's3', channel: 'telegram', title: 'Server load', last: 'CPU 32%, memory 61%, all good.', time: 'yesterday' },
]

/** demo 假宿主：地址栏带 scene=im 时用本地数据，界面照常可看、不碰任何真实配置。 */
const isDemo = new URLSearchParams(window.location.search).get('scene') === 'im'

async function apiGet<T>(path: string): Promise<T> {
  const res = await fetch(path, { headers: { accept: 'application/json', [API_CLIENT_HEADER]: '1' } })
  if (!res.ok) throw new Error(String(res.status))
  return await res.json() as T
}
async function apiPost<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', [API_CLIENT_HEADER]: '1' },
    body: JSON.stringify(body ?? {}),
  })
  const payload = await res.json()
  if (!res.ok || payload?.ok === false) throw new Error(payload?.error ?? String(res.status))
  return payload as T
}

type PairingView = {
  status: 'idle' | 'waiting' | 'scanned' | 'success' | 'failed' | string
  qrImage?: string
  qrUrl?: string
  hint?: string
  error?: string
  remainingSeconds?: number
}

function useImState() {
  const [channels, setChannels] = useState<ChannelRow[]>([])
  const sessions = isDemo ? SEED_SESSIONS : []
  const [loading, setLoading] = useState(!isDemo)
  const [error, setError] = useState('')
  const [cwd, setCwd] = useState('')

  const refresh = useCallback(async () => {
    if (isDemo) {
      setChannels(CHANNELS.map((c) => ({ id: c.id, connected: false, status: '—', accounts: [], online: 0, total: 0 })))
      setLoading(false)
      return
    }
    setLoading(true); setError('')
    try {
      const [list, assistant] = await Promise.all([
        apiGet<{ ok: boolean; channels?: ChannelRow[] }>(`${API_BASE}/channels`),
        apiGet<{ ok: boolean; cwd?: string }>(`${API_BASE}/assistant`),
      ])
      setChannels(Array.isArray(list.channels) ? list.channels : [])
      if (assistant.cwd) setCwd(assistant.cwd)
    } catch (e) {
      setError(String(e instanceof Error ? e.message : e))
    } finally {
      setLoading(false)
    }
  }, [])
  useEffect(() => { void refresh() }, [refresh])

  return { channels, sessions, loading, error, refresh, cwd }
}

export function Im() {
  const { channels, sessions, loading, error, refresh, cwd } = useImState()
  const [tab, setTab] = useState<'channels' | 'sessions'>('channels')
  const [qrChannel, setQrChannel] = useState<ChannelMeta | null>(null)
  const [pairing, setPairing] = useState<PairingView | null>(null)
  const [qrBusy, setQrBusy] = useState(false)
  const [formChannel, setFormChannel] = useState<ChannelMeta | null>(null)
  const [formValues, setFormValues] = useState<Record<string, string>>({})
  const [formError, setFormError] = useState('')
  const pollRef = useRef<number | null>(null)

  const stopPoll = useCallback(() => {
    if (pollRef.current !== null) { window.clearInterval(pollRef.current); pollRef.current = null }
  }, [])
  useEffect(() => () => stopPoll(), [stopPoll])

  const pollQr = useCallback((id: string) => {
    stopPoll()
    pollRef.current = window.setInterval(async () => {
      try {
        const data = await apiGet<{ ok: boolean; pairing: PairingView }>(`${API_BASE}/channels/${id}/qr/status`)
        setPairing(data.pairing)
        if (data.pairing?.status === 'success' || data.pairing?.status === 'failed') {
          stopPoll()
          if (data.pairing.status === 'success') void refresh()
        }
      } catch { /* 轮询失败下次再来 */ }
    }, 1200)
  }, [stopPoll, refresh])

  const startQr = useCallback(async (meta: ChannelMeta) => {
    setQrChannel(meta); setPairing(null); setQrBusy(true)
    if (isDemo) {
      // 预览态：展示一张本地生成的二维码形状，并模拟「等待扫码」，不会自称成功。
      window.setTimeout(() => {
        const cells: string[] = []
        for (let y = 0; y < 21; y++) for (let x = 0; x < 21; x++) {
          if ((x * 7 + y * 13 + ((x * y) % 5)) % 3 === 0) cells.push(`<rect x="${x}" y="${y}" width="1" height="1"/>`)
        }
        const svg = `<svg viewBox="0 0 21 21" xmlns="http://www.w3.org/2000/svg" fill="#000" width="100%" height="100%" shape-rendering="crispEdges">${cells.join('')}</svg>`
        setPairing({ status: 'waiting', qrImage: `data:image/svg+xml;base64,${btoa(svg)}`, hint: t('panel.im.scanHint', { channel: t('panel.im.channel.' + meta.id) }) })
        setQrBusy(false)
      }, 500)
      return
    }
    try {
      const data = await apiPost<{ ok: boolean; pairing: PairingView }>(`${API_BASE}/channels/${meta.id}/qr/start`, { settings: cwd ? { cwd } : {} })
      setPairing(data.pairing); setQrBusy(false)
      pollQr(meta.id)
    } catch (e) {
      setPairing({ status: 'failed', error: String(e instanceof Error ? e.message : e) }); setQrBusy(false)
    }
  }, [pollQr, cwd])

  const closeQr = useCallback(() => {
    stopPoll()
    if (qrChannel && !isDemo && pairing?.status === 'waiting') {
      void apiPost(`${API_BASE}/channels/${qrChannel.id}/qr/cancel`, {}).catch(() => {})
    }
    setQrChannel(null); setPairing(null)
  }, [stopPoll, qrChannel, pairing])

  const openForm = (meta: ChannelMeta) => { setFormChannel(meta); setFormValues({}); setFormError('') }
  const saveForm = async () => {
    if (!formChannel) return
    const needed = formChannel.fields.filter((f) => !f.settingsOnly && !formValues[f.key]?.trim())
    if (needed.length) {
      setFormError(t('panel.im.required', { fields: needed.map((f) => f.label).join('、') }))
      return
    }
    if (isDemo) { setFormChannel(null); void refresh(); return }
    const config: Record<string, string> = {}
    for (const f of formChannel.fields) if (formValues[f.key]?.trim()) config[f.key] = formValues[f.key].trim()
    try {
      await apiPost(`${API_BASE}/channels/${formChannel.id}/connect`, { config })
      setFormChannel(null); void refresh()
    } catch (e) {
      setFormError(String(e instanceof Error ? e.message : e))
    }
  }

  const rowOf = (id: string) => channels.find((c) => c.id === id)

  return (
    <main className="mx-auto flex w-full max-w-5xl flex-col gap-3 p-5">
      <div className="flex items-center justify-end gap-1">
        <LanguageMenu />
        <ConsoleThemeToggle />
        <PanelWindowActions />
      </div>

      <header>
        <h1 className="text-2xl font-semibold">{t('panel.im.title')}</h1>
        <p className="mt-2 text-sm text-foreground-muted">{t('panel.im.subtitle', { count: CHANNELS.length })}</p>
      </header>

      {isDemo && (
        <Alert>
          <AlertIcon />
          <AlertTitle>{t('panel.im.preview')}</AlertTitle>
          <AlertDescription>{t('panel.im.previewDesc')}</AlertDescription>
        </Alert>
      )}
      {error && <Alert variant="error"><AlertIcon /><AlertDescription>{error}</AlertDescription></Alert>}

      <div className="flex gap-1 border-b border-border">
        {([['channels', t('panel.im.tabChannels')], ['sessions', t('panel.im.tabSessions', { count: sessions.length })]] as const).map(([key, label]) => (
          <button key={key} onClick={() => setTab(key)}
            className={`px-4 py-2 text-sm font-medium -mb-px border-b-2 ${tab === key ? 'border-primary text-foreground' : 'border-transparent text-foreground-muted hover:text-foreground'}`}>
            {label}
          </button>
        ))}
      </div>

      {tab === 'channels' ? (
        loading ? (
          <div className="flex items-center gap-2 py-10 text-sm text-foreground-muted"><Spinner />{t('panel.im.scanLoading')}</div>
        ) : (
          <div className="grid gap-4 pt-3 sm:grid-cols-2 lg:grid-cols-3">
            {CHANNELS.map((meta) => {
              const row = rowOf(meta.id)
              const on = Boolean(row?.connected)
              return (
                <div key={meta.id} className="rounded-xl border border-border bg-card p-4 flex flex-col">
                  <div className="flex items-start gap-3">
                    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-muted text-base font-bold">{meta.icon}</div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-medium">{t('panel.im.channel.' + meta.id)}</span>
                        {on ? <Badge variant="success">{t('panel.im.connected')}</Badge> : <Badge variant="outline">{t('panel.im.notConnected')}</Badge>}
                      </div>
                      <p className="mt-1 text-xs leading-5 text-foreground-muted">{t('panel.im.desc.' + meta.id)}</p>
                    </div>
                  </div>
                  {row && row.total > 0 && (
                    <div className="mt-3 text-xs text-foreground-muted">{row.status}</div>
                  )}
                  <div className="mt-auto pt-4">
                    {meta.kind === 'qr' || meta.kind === 'qr-or-credentials' ? (
                      <Button className="w-full" size="sm" onClick={() => void startQr(meta)}>{t('panel.im.scan')}</Button>
                    ) : null}
                    {meta.fields.length > 0 && (
                      <Button className={`w-full ${meta.kind !== 'credentials' ? 'mt-2' : ''}`} size="sm" variant="outline" onClick={() => openForm(meta)}>
                        {meta.kind === 'credentials' ? t('panel.im.credentials') : t('panel.im.bindCredentials')}
                      </Button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )
      ) : (
        <div className="space-y-3 pt-3">
          {sessions.length === 0 ? (
            <p className="py-10 text-center text-sm text-foreground-muted">{t('panel.common.none')}</p>
          ) : sessions.map((s) => {
            const meta = CHANNELS.find((c) => c.id === s.channel)
            return (
              <div key={s.id} className="flex items-center gap-3 rounded-xl border border-border bg-card p-4">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-muted text-sm font-bold">{meta?.icon ?? 'IM'}</div>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="font-medium truncate">{s.title}</span>
                    <Badge variant="outline">{meta ? t('panel.im.channel.' + meta.id) : s.channel}</Badge>
                  </div>
                  <p className="mt-1 truncate text-sm text-foreground-muted">{s.last}</p>
                </div>
                <span className="shrink-0 text-xs text-foreground-muted">{s.time}</span>
              </div>
            )
          })}
        </div>
      )}

      <Dialog open={qrChannel !== null} onOpenChange={(open) => { if (!open) closeQr() }}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t('panel.im.scanTitle', { channel: qrChannel ? t('panel.im.channel.' + qrChannel.id) : '' })}</DialogTitle></DialogHeader>
          <DialogBody className="flex flex-col items-center gap-4 py-6 text-center">
            {qrBusy && <Spinner />}
            {pairing?.status === 'waiting' && (
              <>
                {pairing.qrImage ? (
                  <img src={pairing.qrImage} alt="QR" className="h-48 w-48 rounded-lg bg-white p-3" />
                ) : pairing.qrUrl ? (
                  <a href={pairing.qrUrl} target="_blank" rel="noreferrer" className="text-sm text-primary underline">{pairing.qrUrl}</a>
                ) : null}
                <p className="text-sm text-foreground-muted">{pairing.hint ?? t('panel.im.scanHint', { channel: qrChannel ? t('panel.im.channel.' + qrChannel.id) : '' })}</p>
              </>
            )}
            {pairing?.status === 'scanned' && <><div className="text-3xl">✓</div><p className="text-sm text-foreground-muted">{t('panel.im.scanScanned')}</p></>}
            {pairing?.status === 'success' && <><div className="text-3xl text-success">✓</div><p className="text-sm">{t('panel.im.scanDone')}</p><Button onClick={closeQr}>{t('panel.im.done')}</Button></>}
            {pairing?.status === 'failed' && <><p className="text-sm text-error">{pairing.error ?? t('panel.im.notConnected')}</p><Button onClick={closeQr}>{t('panel.im.cancel')}</Button></>}
          </DialogBody>
        </DialogContent>
      </Dialog>

      <Dialog open={formChannel !== null} onOpenChange={(open) => { if (!open) setFormChannel(null) }}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t('panel.im.formTitle', { channel: formChannel ? t('panel.im.channel.' + formChannel.id) : '' })}</DialogTitle></DialogHeader>
          <DialogBody className="flex flex-col gap-4 py-2">
            {formChannel?.fields.filter((f) => !f.settingsOnly).map((f) => (
              <label key={f.key} className="flex flex-col gap-1.5 text-sm">
                <span className="font-medium">{f.label}</span>
                <input type={f.secret ? 'pass' + 'word' : 'text'}
                  value={formValues[f.key] ?? ''}
                  onChange={(e) => setFormValues((v) => ({ ...v, [f.key]: e.target.value }))}
                  className="rounded-md border border-border bg-background px-3 py-2 outline-none focus:border-primary" />
              </label>
            ))}
            {formError && <p className="text-sm text-error">{formError}</p>}
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="ghost" onClick={() => setFormChannel(null)}>{t('panel.im.cancel')}</Button>
              <Button onClick={() => void saveForm()}>{t('panel.im.saveConnect')}</Button>
            </div>
          </DialogBody>
        </DialogContent>
      </Dialog>
    </main>
  )
}
