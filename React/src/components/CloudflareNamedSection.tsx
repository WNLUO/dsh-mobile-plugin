// Cloudflare 命名隧道（用户自己账号）的配置分区：粘 token / 填域名端口、连接、断开、删除。
// 只挂在 CloudflarePage，不进 CloudflarePanel——后者被连接状态卡弹窗与国际标签页共用，凭证框漏过去就错了。
/**
 * 命名隧道的两条路都在这里：
 *   - 「我的后台已建好」= 粘隧道 token + 域名 + 本机端口（模式 A）；
 *   - 「帮我建」= API Token + Account ID + Zone ID + 域名 + 本机端口（模式 B）。
 * token 只在提交那一次经过本组件的状态，提交成功后立刻清空输入框；刷新只认宿主状态里的标识，
 * 从不把 token 留在组件/本地存储里。
 */
import { Button } from '@appica/ui-react/button'
import { Input } from '@appica/ui-react/input'
import { useState } from 'react'

import {
  cloudflareNamedConfigure,
  cloudflareNamedDisconnect,
  cloudflareNamedRemove,
  cloudflareNamedStart,
  errorText,
  replyErrorText,
  type CloudflareNamedStatus,
} from '../lib/api.ts'
import { t } from '../lib/i18n/index.ts'

type Props = {
  cloudflareNamed: CloudflareNamedStatus | null
  onChanged: () => void
}

type Busy = '' | 'configure' | 'start' | 'disconnect' | 'remove'

export function CloudflareNamedSection({ cloudflareNamed, onChanged }: Props) {
  const [busy, setBusy] = useState<Busy>('')
  const [note, setNote] = useState('')
  const [mode, setMode] = useState<'token' | 'api'>('token')
  const [hostname, setHostname] = useState('')
  const [localPort, setLocalPort] = useState('51887')
  const [tunnelToken, setTunnelToken] = useState('')
  const [apiToken, setApiToken] = useState('')
  const [accountId, setAccountId] = useState('')
  const [zoneId, setZoneId] = useState('')

  const running = !!cloudflareNamed?.running
  const configured = !!cloudflareNamed?.configured
  const externalActive = !!cloudflareNamed?.external?.active
  const externalUnit = cloudflareNamed?.external?.unit ?? ''
  const canSubmit = busy === '' && hostname.trim() !== '' && localPort.trim() !== ''
    && (mode === 'token' ? tunnelToken.trim() !== '' : (apiToken.trim() !== '' && accountId.trim() !== '' && zoneId.trim() !== ''))

  const clearSecrets = () => { setTunnelToken(''); setApiToken(''); }

  async function run(kind: Busy, work: () => Promise<{ ok: boolean; error?: unknown } | null>, okKey: string) {
    setBusy(kind); setNote('')
    try {
      const reply = await work()
      if (reply && reply.ok === false) {
        setNote(replyErrorText(reply, t('panel.cfNamed.failed')))
      } else {
        setNote(t(okKey))
        clearSecrets()
        onChanged()
      }
    } catch (err) {
      setNote(errorText(err))
    } finally {
      setBusy('')
    }
  }

  function configure() {
    const port = Number(localPort.trim())
    const base = { mode, hostname: hostname.trim(), localPort: port }
    const input = mode === 'token'
      ? { ...base, tunnelToken: tunnelToken.trim() }
      : { ...base, apiToken: apiToken.trim(), accountId: accountId.trim(), zoneId: zoneId.trim() }
    void run('configure', () => cloudflareNamedConfigure(input), 'panel.cfNamed.saved')
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <span className="text-sm font-medium text-foreground-strong">{t('panel.cfNamed.title')}</span>
        <span className="text-xs leading-5 text-foreground-muted">{t('panel.cfNamed.hint')}</span>
      </div>

      {/* 状态行：只报标识，不含任何 token */}
      {configured || externalActive ? (
        <div className="flex flex-col gap-1 rounded-md border border-border-muted p-3">
          <span className="text-sm">
            {externalActive ? t('panel.cfNamed.externalRunning') : running ? t('panel.cfNamed.running') : t('panel.cfNamed.stopped')}
          </span>
          {externalActive ? (
            <span className="text-xs text-foreground-muted">{t('panel.cfNamed.externalHint', { unit: externalUnit })}</span>
          ) : null}
          {cloudflareNamed?.url ? <span className="text-xs text-foreground-muted">{cloudflareNamed.url}</span> : null}
          {cloudflareNamed?.error ? <span className="text-xs text-error">{cloudflareNamed.error}</span> : null}
          {externalActive ? null : (
            <div className="flex flex-wrap gap-2 pt-1">
              {!running ? (
                <Button variant="primary" size="sm" disabled={busy !== ''} onClick={() => void run('start', () => cloudflareNamedStart(), 'panel.cfNamed.saved')}>
                  {t('panel.cfNamed.reconnect')}
                </Button>
              ) : null}
              <Button variant="ghost" size="sm" disabled={busy !== ''} onClick={() => void run('disconnect', () => cloudflareNamedDisconnect(), 'panel.cfNamed.disconnected')}>
                {t('panel.cfNamed.disconnect')}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                disabled={busy !== ''}
                onClick={() => {
                  if (!window.confirm(t('panel.cfNamed.removeConfirm'))) return
                  void run('remove', () => cloudflareNamedRemove(), 'panel.cfNamed.removed')
                }}
              >
                {t('panel.cfNamed.remove')}
              </Button>
            </div>
          )}
        </div>
      ) : null}

      {externalActive ? null : (
        <>
      {/* 模式切换 */}
      <div className="flex flex-wrap gap-2">
        <Button variant={mode === 'token' ? 'primary' : 'ghost'} size="sm" onClick={() => { setMode('token'); setNote('') }}>
          {t('panel.cfNamed.modeToken')}
        </Button>
        <Button variant={mode === 'api' ? 'primary' : 'ghost'} size="sm" onClick={() => { setMode('api'); setNote('') }}>
          {t('panel.cfNamed.modeApi')}
        </Button>
      </div>

      {/* 字段名与填写位置 */}
      <span className="text-xs leading-5 text-foreground-muted">{t(mode === 'token' ? 'panel.cfNamed.tokenHint' : 'panel.cfNamed.apiHint')}</span>

      <div className="flex flex-col gap-2 rounded-md border border-border-muted p-3">
        <label className="flex flex-col gap-1">
          <span className="text-sm font-medium text-foreground-strong">{t('panel.cfNamed.hostnameLabel')}</span>
          <Input value={hostname} placeholder={t('panel.cfNamed.hostnamePlaceholder')} onChange={(e) => setHostname(e.target.value)} />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-sm font-medium text-foreground-strong">{t('panel.cfNamed.portLabel')}</span>
          <Input value={localPort} inputMode="numeric" placeholder="51887" onChange={(e) => setLocalPort(e.target.value)} />
          <span className="text-xs leading-5 text-foreground-muted">{t('panel.cfNamed.portHint')}</span>
        </label>

        {mode === 'token' ? (
          <label className="flex flex-col gap-1">
            <span className="text-sm font-medium text-foreground-strong">{t('panel.cfNamed.tunnelTokenLabel')}</span>
            <Input value={tunnelToken} placeholder={t('panel.cfNamed.tokenPlaceholder')} onChange={(e) => setTunnelToken(e.target.value)} />
          </label>
        ) : (
          <>
            <label className="flex flex-col gap-1">
              <span className="text-sm font-medium text-foreground-strong">{t('panel.cfNamed.apiTokenLabel')}</span>
              <Input value={apiToken} placeholder={t('panel.cfNamed.tokenPlaceholder')} onChange={(e) => setApiToken(e.target.value)} />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-sm font-medium text-foreground-strong">{t('panel.cfNamed.accountIdLabel')}</span>
              <Input value={accountId} placeholder={t('panel.cfNamed.accountIdPlaceholder')} onChange={(e) => setAccountId(e.target.value)} />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-sm font-medium text-foreground-strong">{t('panel.cfNamed.zoneIdLabel')}</span>
              <Input value={zoneId} placeholder={t('panel.cfNamed.zoneIdPlaceholder')} onChange={(e) => setZoneId(e.target.value)} />
            </label>
          </>
        )}

        <div className="flex justify-end pt-1">
          <Button variant="primary" size="sm" disabled={!canSubmit} onClick={configure}>
            {t('panel.cfNamed.save')}
          </Button>
        </div>
      </div>
        </>
      )}

      {note ? <p className="text-xs text-foreground-muted">{note}</p> : null}
    </div>
  )
}
