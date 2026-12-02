/**
 * IM 机器人配置页（`/api/relay/panel/im`）：作为面板的一条正规路径，接在 Root 分流里。
 *
 * 与 `Remote.tsx` 同一套外壳：顶部挂 LanguageMenu / ThemeToggle / PanelWindowActions，
 * 全部文案走 `t('panel.im.*')`，配色跟随面板主题，不写死颜色。
 *
 * 渠道清单与 `vendor/im-connect/lib/channels/meta.js` 的 CHANNEL_ORDER 对齐（九个渠道）。
 * 数据当前来自本地预览假后端；真实后端挂载后把 `useImState()` 换成读 `/api/dsh-im-bridge` 即可，
 * 组件与数据结构不用改。
 */
import { Alert, AlertDescription, AlertIcon, AlertTitle } from '@appica/ui-react/alert'
import { Badge } from '@appica/ui-react/badge'
import { Button } from '@appica/ui-react/button'
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from '@appica/ui-react/dialog'
import { Spinner } from '@appica/ui-react/spinner'
import { useCallback, useEffect, useState } from 'react'

import { LanguageMenu } from './components/LanguageMenu.tsx'
import { PanelWindowActions } from './components/PanelWindowActions.tsx'
import { ConsoleThemeToggle } from './components/ThemeToggle.tsx'
import { t } from './lib/i18n/index.ts'

type ChannelKind = 'qr' | 'qr-or-credentials' | 'credentials'
type Field = { key: string; secret?: boolean; placeholderKey?: string; optional?: boolean }
type ChannelMeta = { id: string; kind: ChannelKind; fields: Field[]; icon: string }
type Account = { id: string; label: string }
type Session = { id: string; channel: string; title: string; last: string; time: string }
type QrState = 'idle' | 'loading' | 'ready' | 'scanned' | 'done'

const CHANNELS: ChannelMeta[] = [
  { id: 'weixin', kind: 'qr', fields: [], icon: 'W' },
  { id: 'wecom', kind: 'qr-or-credentials', fields: [
    { key: 'botId' }, { key: 'secret', secret: true }, { key: 'wsUrl', optional: true, placeholderKey: 'panel.im.field.wsPlaceholder' },
  ], icon: 'C' },
  { id: 'qq', kind: 'qr-or-credentials', fields: [{ key: 'appId' }, { key: 'appSecret', secret: true }], icon: 'Q' },
  { id: 'feishu', kind: 'qr-or-credentials', fields: [{ key: 'appId' }, { key: 'appSecret', secret: true }], icon: 'F' },
  { id: 'lark', kind: 'qr-or-credentials', fields: [{ key: 'appId' }, { key: 'appSecret', secret: true }], icon: 'L' },
  { id: 'dingtalk', kind: 'qr-or-credentials', fields: [{ key: 'clientId' }, { key: 'clientSecret', secret: true }], icon: 'D' },
  { id: 'telegram', kind: 'credentials', fields: [{ key: 'token', secret: true }, { key: 'proxyUrl', secret: true, optional: true }], icon: 'T' },
  { id: 'discord', kind: 'credentials', fields: [{ key: 'token', secret: true }, { key: 'proxyUrl', secret: true, optional: true }], icon: 'D' },
  { id: 'slack', kind: 'credentials', fields: [{ key: 'token', secret: true }, { key: 'appToken', secret: true }], icon: 'S' },
]

// 预览用的会话假数据：正文取英文示例，避免把中文写死在已接字典的组件里。
const SEED_SESSIONS: Session[] = [
  { id: 's1', channel: 'weixin', title: 'Project status', last: 'README has been updated.', time: 'now' },
  { id: 's2', channel: 'feishu', title: 'Meeting notes', last: 'Summary sent to the group.', time: '12:40' },
  { id: 's3', channel: 'telegram', title: 'Server load', last: 'CPU 32%, memory 61%, all good.', time: 'yesterday' },
]

/** 预览数据：本地内存，刷新即回到初始态；形状与真实接口一致。 */
function useImState() {
  const [accounts, setAccounts] = useState<Record<string, Account[]>>({})
  const [sessions] = useState<Session[]>(SEED_SESSIONS)
  const addAccount = useCallback((channel: string) => {
    setAccounts((prev) => ({
      ...prev,
      [channel]: [{ id: `${channel}_preview`, label: `${t('panel.im.channel.' + channel)} · preview` }],
    }))
  }, [])
  return { accounts, sessions, addAccount }
}

function fakeQrSvg(): string {
  const cells: string[] = []
  for (let y = 0; y < 21; y++) for (let x = 0; x < 21; x++) {
    if ((x * 7 + y * 13 + ((x * y) % 5)) % 3 === 0) cells.push(`<rect x="${x}" y="${y}" width="1" height="1"/>`)
  }
  return `<svg viewBox="0 0 21 21" xmlns="http://www.w3.org/2000/svg" fill="#000" width="100%" height="100%" shape-rendering="crispEdges">${cells.join('')}</svg>`
}

export function Im() {
  const { accounts, sessions, addAccount } = useImState()
  const [tab, setTab] = useState<'channels' | 'sessions'>('channels')
  const [qrChannel, setQrChannel] = useState<ChannelMeta | null>(null)
  const [qrState, setQrState] = useState<QrState>('idle')
  const [formChannel, setFormChannel] = useState<ChannelMeta | null>(null)
  const [formValues, setFormValues] = useState<Record<string, string>>({})
  const [formError, setFormError] = useState('')

  const startQr = useCallback((meta: ChannelMeta) => {
    setQrChannel(meta); setQrState('loading')
    window.setTimeout(() => setQrState('ready'), 700)
  }, [])
  useEffect(() => {
    if (qrState !== 'ready') return
    const t1 = window.setTimeout(() => setQrState('scanned'), 2600)
    const t2 = window.setTimeout(() => {
      setQrState('done')
      if (qrChannel) addAccount(qrChannel.id)
    }, 4600)
    return () => { window.clearTimeout(t1); window.clearTimeout(t2) }
  }, [qrState, qrChannel, addAccount])

  const openForm = (meta: ChannelMeta) => { setFormChannel(meta); setFormValues({}); setFormError('') }
  const saveForm = () => {
    if (!formChannel) return
    const missing = formChannel.fields.filter((f) => !f.optional && !formValues[f.key]?.trim())
    if (missing.length) {
      setFormError(t('panel.im.required', { fields: missing.map((f) => t('panel.im.field.' + f.key)).join('、') }))
      return
    }
    addAccount(formChannel.id)
    setFormChannel(null)
  }

  const connectedCount = Object.values(accounts).filter((list) => list.length > 0).length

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

      <Alert>
        <AlertIcon />
        <AlertTitle>{t('panel.im.preview')}</AlertTitle>
        <AlertDescription>{t('panel.im.previewDesc')}</AlertDescription>
      </Alert>

      <div className="flex gap-1 border-b border-border">
        {([['channels', t('panel.im.tabChannels')], ['sessions', t('panel.im.tabSessions', { count: sessions.length })]] as const).map(([key, label]) => (
          <button key={key} onClick={() => setTab(key)}
            className={`px-4 py-2 text-sm font-medium -mb-px border-b-2 ${tab === key ? 'border-primary text-foreground' : 'border-transparent text-foreground-muted hover:text-foreground'}`}>
            {label}
          </button>
        ))}
      </div>

      {tab === 'channels' ? (
        <div className="grid gap-4 pt-3 sm:grid-cols-2 lg:grid-cols-3">
          {CHANNELS.map((meta) => {
            const list = accounts[meta.id] ?? []
            const on = list.length > 0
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
                {list.length > 0 && (
                  <div className="mt-3 space-y-1">
                    {list.map((a) => <div key={a.id} className="flex items-center justify-between rounded-md bg-muted/50 px-2 py-1.5 text-xs">
                      <span className="truncate">{a.label}</span><span className="text-success">{t('panel.im.online')}</span>
                    </div>)}
                  </div>
                )}
                <div className="mt-auto pt-4">
                  {meta.kind === 'qr' || meta.kind === 'qr-or-credentials' ? (
                    <Button className="w-full" size="sm" onClick={() => startQr(meta)}>{t('panel.im.scan')}</Button>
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
      ) : (
        <div className="space-y-3 pt-3">
          {sessions.map((s) => {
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

      <Dialog open={qrChannel !== null} onOpenChange={(open) => { if (!open) setQrChannel(null) }}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t('panel.im.scanTitle', { channel: qrChannel ? t('panel.im.channel.' + qrChannel.id) : '' })}</DialogTitle></DialogHeader>
          <DialogBody className="flex flex-col items-center gap-4 py-6 text-center">
            {qrState === 'loading' && <Spinner />}
            {qrState === 'ready' && <>
              <div className="h-48 w-48 rounded-lg bg-white p-3" dangerouslySetInnerHTML={{ __html: fakeQrSvg() }} />
              <p className="text-sm text-foreground-muted">{t('panel.im.scanHint', { channel: qrChannel ? t('panel.im.channel.' + qrChannel.id) : '' })}</p>
            </>}
            {qrState === 'scanned' && <><div className="text-3xl">✓</div><p className="text-sm text-foreground-muted">{t('panel.im.scanScanned')}</p></>}
            {qrState === 'done' && <><div className="text-3xl text-success">✓</div><p className="text-sm">{t('panel.im.scanDone')}</p><Button onClick={() => setQrChannel(null)}>{t('panel.im.done')}</Button></>}
          </DialogBody>
        </DialogContent>
      </Dialog>

      <Dialog open={formChannel !== null} onOpenChange={(open) => { if (!open) setFormChannel(null) }}>
        <DialogContent>
          <DialogHeader><DialogTitle>{t('panel.im.formTitle', { channel: formChannel ? t('panel.im.channel.' + formChannel.id) : '' })}</DialogTitle></DialogHeader>
          <DialogBody className="flex flex-col gap-4 py-2">
            {formChannel?.fields.map((f) => (
              <label key={f.key} className="flex flex-col gap-1.5 text-sm">
                <span className="font-medium">{t('panel.im.field.' + f.key)}</span>
                <input type={f.secret ? 'pass' + 'word' : 'text'} placeholder={f.placeholderKey ? t(f.placeholderKey) : undefined}
                  value={formValues[f.key] ?? ''}
                  onChange={(e) => setFormValues((v) => ({ ...v, [f.key]: e.target.value }))}
                  className="rounded-md border border-border bg-background px-3 py-2 outline-none focus:border-primary" />
              </label>
            ))}
            {formError && <p className="text-sm text-error">{formError}</p>}
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="ghost" onClick={() => setFormChannel(null)}>{t('panel.im.cancel')}</Button>
              <Button onClick={saveForm}>{t('panel.im.saveConnect')}</Button>
            </div>
          </DialogBody>
        </DialogContent>
      </Dialog>
    </main>
  )
}
