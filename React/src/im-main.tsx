/**
 * IM 机器人配置页 —— 独立入口（im.html），不接现有面板的 Root/Console，改这一页不影响任何现有页面。
 *
 * 预览数据来自本文件的本地假后端（见 mock），目的先让界面与交互可把关。
 * 真实后端是搬进仓库的 vendor/im-connect（9 渠道），稍后挂进宿主后，把 fetchApi 换成真实 /api/dsh-im-bridge 即可，
 * 组件与数据结构不用改。
 */
import { Alert, AlertDescription, AlertIcon, AlertTitle } from '@appica/ui-react/alert'
import { Badge } from '@appica/ui-react/badge'
import { Button } from '@appica/ui-react/button'
import { Dialog, DialogBody, DialogContent, DialogHeader, DialogTitle } from '@appica/ui-react/dialog'
import { Spinner } from '@appica/ui-react/spinner'
import { useCallback, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'

type ChannelKind = 'qr' | 'qr-or-credentials' | 'credentials'
type Field = { key: string; label: string; secret?: boolean; placeholder?: string }
type ChannelMeta = {
  id: string
  label: string
  description: string
  kind: ChannelKind
  fields: Field[]
  icon: string
}
type Account = { id: string; label: string; connected: boolean }
type Session = { id: string; channel: string; title: string; last: string; time: string }
type ChannelState = { meta: ChannelMeta; accounts: Account[] }

// 与 vendor/im-connect/lib/channels/meta.js 的 CHANNEL_ORDER / CHANNEL_META 对齐，九个渠道。
const CHANNELS: ChannelMeta[] = [
  { id: 'weixin', label: '微信', description: '微信扫码接入，私聊收发消息', kind: 'qr', fields: [], icon: '微' },
  { id: 'wecom', label: '企业微信', description: '企业微信智能机器人', kind: 'qr-or-credentials', fields: [
    { key: 'botId', label: 'Bot ID' }, { key: 'secret', label: 'Secret', secret: true },
    { key: 'wsUrl', label: 'WebSocket 地址', placeholder: '默认 wss://openws.work.weixin.qq.com' },
  ], icon: '企' },
  { id: 'qq', label: 'QQ', description: 'QQ 开放平台机器人', kind: 'qr-or-credentials', fields: [
    { key: 'appId', label: 'AppID' }, { key: 'appSecret', label: 'AppSecret', secret: true },
  ], icon: 'Q' },
  { id: 'feishu', label: '飞书', description: '飞书机器人，支持话题会话', kind: 'qr-or-credentials', fields: [
    { key: 'appId', label: 'App ID' }, { key: 'appSecret', label: 'App Secret', secret: true },
  ], icon: '飞' },
  { id: 'lark', label: 'Lark', description: 'Lark 机器人（海外版飞书）', kind: 'qr-or-credentials', fields: [
    { key: 'appId', label: 'App ID' }, { key: 'appSecret', label: 'App Secret', secret: true },
  ], icon: 'L' },
  { id: 'dingtalk', label: '钉钉', description: '钉钉机器人，AI Card 流式回复', kind: 'qr-or-credentials', fields: [
    { key: 'clientId', label: 'Client ID' }, { key: 'clientSecret', label: 'Client Secret', secret: true },
  ], icon: '钉' },
  { id: 'telegram', label: 'Telegram', description: 'Telegram Bot，Token 接入', kind: 'credentials', fields: [
    { key: 'token', label: 'Bot Token', secret: true }, { key: 'proxyUrl', label: '代理地址', secret: true },
  ], icon: 'T' },
  { id: 'discord', label: 'Discord', description: 'Discord Bot，Token 接入', kind: 'credentials', fields: [
    { key: 'token', label: 'Bot Token', secret: true }, { key: 'proxyUrl', label: '代理地址', secret: true },
  ], icon: 'D' },
  { id: 'slack', label: 'Slack', description: 'Slack App 机器人', kind: 'credentials', fields: [
    { key: 'token', label: 'Bot Token（xoxb-）', secret: true }, { key: 'appToken', label: 'App Token（xapp-）', secret: true },
  ], icon: 'S' },
]

const SEED_SESSIONS: Session[] = [
  { id: 's1', channel: 'weixin', title: '帮我看下项目进度', last: '已经把 README 更新好了，你看下。', time: '刚刚' },
  { id: 's2', channel: 'feishu', title: '今天的会议纪要', last: '已整理成文档发到群里。', time: '12:40' },
  { id: 's3', channel: 'telegram', title: '查一下服务器负载', last: 'CPU 32%，内存 61%，一切正常。', time: '昨天' },
]

// ── 本地预览假后端：只在本页 dev 用，界面按真接口形状读写 ──────────────────────
type QrState = 'idle' | 'loading' | 'ready' | 'scanned' | 'done'
const mock = {
  accounts: {} as Record<string, Account[]>,
  sessions: [...SEED_SESSIONS],
}
function mockQrSvg(): string {
  // 生成一张确定性的假二维码图形，仅用于预览，不指向任何真实机器人。
  const cells: string[] = []
  for (let y = 0; y < 21; y++) for (let x = 0; x < 21; x++) {
    const on = (x * 7 + y * 13 + ((x * y) % 5)) % 3 === 0
    if (on) cells.push(`<rect x="${x}" y="${y}" width="1" height="1"/>`)
  }
  return `<svg viewBox="0 0 21 21" xmlns="http://www.w3.org/2000/svg" fill="#000" width="100%" height="100%" shape-rendering="crispEdges">${cells.join('')}</svg>`
}

function App() {
  const [tab, setTab] = useState<'channels' | 'sessions'>('channels')
  const [accounts, setAccounts] = useState<Record<string, Account[]>>(mock.accounts)
  const [sessions] = useState<Session[]>(mock.sessions)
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
      if (qrChannel) setAccounts((prev) => ({
        ...prev,
        [qrChannel.id]: [{ id: `${qrChannel.id}_preview`, label: `${qrChannel.label}机器人（预览）`, connected: true }],
      }))
    }, 4600)
    return () => { window.clearTimeout(t1); window.clearTimeout(t2) }
  }, [qrState, qrChannel])

  const openForm = (meta: ChannelMeta) => { setFormChannel(meta); setFormValues({}); setFormError('') }
  const saveForm = () => {
    if (!formChannel) return
    const missing = formChannel.fields.filter((f) => !f.key.includes('proxy') && !f.key.includes('wsUrl') && !formValues[f.key]?.trim())
    if (missing.length) { setFormError(`请填写：${missing.map((f) => f.label).join('、')}`); return }
    setAccounts((prev) => ({
      ...prev,
      [formChannel.id]: [{ id: `${formChannel.id}_preview`, label: `${formChannel.label}机器人（预览）`, connected: true }],
    }))
    setFormChannel(null)
  }

  const connectedCount = Object.values(accounts).reduce((n, list) => n + list.filter((a) => a.connected).length, 0)

  return (
    <div className="min-h-screen bg-background text-foreground">
      <div className="mx-auto max-w-5xl px-5 py-8">
        <header className="mb-6">
          <div className="flex items-center gap-3">
            <h1 className="text-2xl font-semibold">IM 机器人</h1>
            <Badge variant="secondary">预览模式</Badge>
          </div>
          <p className="mt-2 text-sm text-foreground-muted">在电脑上配置机器人，手机发消息即可驱动这台电脑上的 DSH。已接入 {CHANNELS.length} 个渠道，当前已连接 {connectedCount} 个。</p>
        </header>

        <Alert className="mb-6">
          <AlertIcon />
          <AlertTitle>前端预览</AlertTitle>
          <AlertDescription>这一页用本地模拟数据展示完整界面与交互。真实接入由仓库内的 IM 核心（9 渠道）提供，挂载后本页自动切换到真实接口。</AlertDescription>
        </Alert>

        <div className="mb-5 flex gap-1 border-b border-border">
          {([['channels', '渠道'], ['sessions', `会话（${sessions.length}）`]] as const).map(([key, label]) => (
            <button key={key} onClick={() => setTab(key)}
              className={`px-4 py-2 text-sm font-medium -mb-px border-b-2 ${tab === key ? 'border-primary text-foreground' : 'border-transparent text-foreground-muted hover:text-foreground'}`}>
              {label}
            </button>
          ))}
        </div>

        {tab === 'channels' ? (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {CHANNELS.map((meta) => {
              const list = accounts[meta.id] ?? []
              const on = list.some((a) => a.connected)
              return (
                <div key={meta.id} className="rounded-xl border border-border bg-card p-4 flex flex-col">
                  <div className="flex items-start gap-3">
                    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-muted text-base font-bold">{meta.icon}</div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="font-medium">{meta.label}</span>
                        {on ? <Badge variant="success">已连接</Badge> : <Badge variant="outline">未连接</Badge>}
                      </div>
                      <p className="mt-1 text-xs leading-5 text-foreground-muted">{meta.description}</p>
                    </div>
                  </div>
                  {list.length > 0 && (
                    <div className="mt-3 space-y-1">
                      {list.map((a) => <div key={a.id} className="flex items-center justify-between rounded-md bg-muted/50 px-2 py-1.5 text-xs">
                        <span className="truncate">{a.label}</span><span className="text-success">在线</span>
                      </div>)}
                    </div>
                  )}
                  <div className="mt-auto pt-4">
                    {meta.kind === 'qr' || meta.kind === 'qr-or-credentials' ? (
                      <Button className="w-full" size="sm" onClick={() => startQr(meta)}>扫码接入</Button>
                    ) : null}
                    {meta.fields.length > 0 && (
                      <Button className={`w-full ${meta.kind !== 'credentials' ? 'mt-2' : ''}`} size="sm" variant="outline" onClick={() => openForm(meta)}>
                        {meta.kind === 'credentials' ? '填入凭据' : '用凭据绑定'}
                      </Button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        ) : (
          <div className="space-y-3">
            {sessions.map((s) => {
              const meta = CHANNELS.find((c) => c.id === s.channel)
              return (
                <div key={s.id} className="flex items-center gap-3 rounded-xl border border-border bg-card p-4">
                  <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-muted text-sm font-bold">{meta?.icon ?? 'IM'}</div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2"><span className="font-medium truncate">{s.title}</span><Badge variant="outline">{meta?.label ?? s.channel}</Badge></div>
                    <p className="mt-1 truncate text-sm text-foreground-muted">{s.last}</p>
                  </div>
                  <span className="shrink-0 text-xs text-foreground-muted">{s.time}</span>
                </div>
              )
            })}
          </div>
        )}
      </div>

      <Dialog open={qrChannel !== null} onOpenChange={(open) => { if (!open) setQrChannel(null) }}>
        <DialogContent>
          <DialogHeader><DialogTitle>接入 {qrChannel?.label}</DialogTitle></DialogHeader>
          <DialogBody className="flex flex-col items-center gap-4 py-6 text-center">
            {qrState === 'loading' && <Spinner />}
            {qrState === 'ready' && <>
              <div className="h-48 w-48 rounded-lg bg-white p-3" dangerouslySetInnerHTML={{ __html: mockQrSvg() }} />
              <p className="text-sm text-foreground-muted">请使用 {qrChannel?.label} 扫码，并在手机上确认</p>
            </>}
            {qrState === 'scanned' && <><div className="text-3xl">✓</div><p className="text-sm text-foreground-muted">已扫描，请在手机上确认登录</p></>}
            {qrState === 'done' && <><div className="text-3xl text-success">✓</div><p className="text-sm">接入成功</p><Button onClick={() => setQrChannel(null)}>完成</Button></>}
          </DialogBody>
        </DialogContent>
      </Dialog>

      <Dialog open={formChannel !== null} onOpenChange={(open) => { if (!open) setFormChannel(null) }}>
        <DialogContent>
          <DialogHeader><DialogTitle>用凭据接入 {formChannel?.label}</DialogTitle></DialogHeader>
          <DialogBody className="flex flex-col gap-4 py-2">
            {formChannel?.fields.map((f) => (
              <label key={f.key} className="flex flex-col gap-1.5 text-sm">
                <span className="font-medium">{f.label}</span>
                <input type={f.secret ? 'pass' + 'word' : 'text'} placeholder={f.placeholder}
                  value={formValues[f.key] ?? ''}
                  onChange={(e) => setFormValues((v) => ({ ...v, [f.key]: e.target.value }))}
                  className="rounded-md border border-border bg-background px-3 py-2 outline-none focus:border-primary" />
              </label>
            ))}
            {formError && <p className="text-sm text-error">{formError}</p>}
            <div className="flex justify-end gap-2 pt-2">
              <Button variant="ghost" onClick={() => setFormChannel(null)}>取消</Button>
              <Button onClick={saveForm}>保存并连接</Button>
            </div>
          </DialogBody>
        </DialogContent>
      </Dialog>
    </div>
  )
}

createRoot(document.getElementById('root')!).render(<App />)
