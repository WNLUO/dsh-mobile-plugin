// 2026-11-28：插件面板「语音」页——provider 列表 / 默认项 / 填 key / 限额与用量。
// 2026-11-28：只读能力条目（端侧）标「仅手机本地」，不给设默认 / 配置入口。
/**
 * 「语音」页。这一页只做电脑侧配置：手机不出现任何厂商选项（契约 §5）。
 *
 * 数据都来自本机接口 `/api/relay/voice/config`（见 `lib/voice.ts`）：
 *  - provider 列表带状态（可用 / 未配置 / 不可用）与各自需要的配置字段；
 *  - secret 字段只回「设没设」，不回原文 —— 想换 key 就整段重填，界面不会把旧值画出来；
 *  - 限额与用量读同一份能力表里的 `limits`，不在客户端写死数字。
 *
 * 保存的口径：切开关 / 选默认 / 改某一家配置是三次独立的写，每次都用宿主回的最新视图重画，
 * 不做本地乐观更新 —— 存没存上以宿主为准，失败时界面不会假装成功。
 *
 * 挂载：这一屏还没进面板导航（导航由别的对话维护）。组件是自包含的，挂到设置页里
 * `<VoicePanel />` 一处即可；文案自带词表（`lib/voice-copy.ts`），不依赖当前字典。
 */
import { Badge } from '@appica/ui-react/badge'
import { Button } from '@appica/ui-react/button'
import { Card } from '@appica/ui-react/card'
import { Input } from '@appica/ui-react/input'
import { Switch } from '@appica/ui-react/switch'
import { useCallback, useEffect, useMemo, useState } from 'react'

import { errorText } from '../lib/api.ts'
import { useNotify } from '../lib/notify.ts'
import { formatBytes, voiceConfig, voiceSave, type VoicePanelView, type VoiceProvider } from '../lib/voice.ts'
import { fill, voiceCopy } from '../lib/voice-copy.ts'
import { usePanelLanguage } from '../lib/i18n/use-language.ts'

/** 一行状态徽标用哪一档视觉（面板的 Badge 只有 soft / secondary 两档）。 */
function statusVariant(provider: VoiceProvider): 'soft' | 'secondary' {
  return provider.status === 'available' ? 'soft' : 'secondary'
}

export function VoicePanel() {
  const language = usePanelLanguage()
  const copy = voiceCopy(language)
  const notify = useNotify()
  const [view, setView] = useState<VoicePanelView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [savingKey, setSavingKey] = useState<string | null>(null)
  /** 每家的输入草稿：`${providerId}.${fieldKey}` → 字符串。secret 字段永远从空开始。 */
  const [drafts, setDrafts] = useState<Record<string, string>>({})

  const load = useCallback(async () => {
    try {
      const next = await voiceConfig()
      setView(next)
      setError(null)
    } catch (err) {
      setError(errorText(err))
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const patch = useCallback(async (key: string, payload: Parameters<typeof voiceSave>[0]) => {
    setSavingKey(key)
    try {
      const next = await voiceSave(payload)
      setView(next)
      notify('ok', copy.saved)
    } catch (err) {
      notify('error', fill(copy.saveFailed, { message: errorText(err) }))
    } finally {
      setSavingKey(null)
    }
  }, [copy, notify])

  const providers = view?.providers ?? []

  /** 每家要画哪些输入框：非 secret 回显当前值，secret 只显示「已设置 / 未设置」。 */
  const rows = useMemo(() => providers.map((provider) => {
    const fields = provider.fields.map((field) => {
      const draftKey = `${provider.id}.${field.key}`
      return { field, draftKey, draft: drafts[draftKey] ?? (field.secret ? '' : String(field.value ?? '')) }
    })
    return { provider, fields }
  }), [providers, drafts])

  const setDraft = (key: string, value: string) => setDrafts((prev) => ({ ...prev, [key]: value }))

  const saveProvider = async (provider: VoiceProvider, fields: Array<{ field: VoiceProvider['fields'][number]; draftKey: string; draft: string }>) => {
    const config: Record<string, string> = {}
    for (const { field, draft } of fields) {
      // 空的 secret 输入框 = 这次不改（用户没重填）；非 secret 空串 = 清掉该字段。
      if (field.secret && draft === '') continue
      config[field.key] = draft
    }
    await patch(`provider:${provider.id}`, { provider: provider.id, config })
    // 保存成功后清掉这一家的草稿，secret 框回到「已设置」，不留原文在内存里。
    setDrafts((prev) => {
      const next = { ...prev }
      for (const { draftKey } of fields) delete next[draftKey]
      return next
    })
  }

  return (
    <Card frame="solid" className="grid gap-5 p-5">
      <div className="flex items-start justify-between gap-4">
        <div className="grid gap-1">
          <h2 className="text-base font-semibold text-foreground-strong">{copy.title}</h2>
          <p className="text-xs text-foreground-muted">{copy.subtitle}</p>
        </div>
        <label className="flex shrink-0 items-center gap-2 text-xs text-foreground-muted">
          <span>{copy.enable}</span>
          <Switch
            checked={view?.enabled === true}
            disabled={!view || savingKey === 'enabled'}
            onCheckedChange={(checked) => { void patch('enabled', { enabled: checked }) }}
          />
        </label>
      </div>

      {view ? <p className="text-xs text-foreground-muted">{copy.enableHint}</p> : null}

      {error ? (
        <p className="text-xs text-foreground-danger">{fill(copy.loadFailed, { message: error })}</p>
      ) : null}

      {view && providers.length === 0 ? (
        <p className="text-xs text-foreground-muted">{copy.noProviders}</p>
      ) : null}

      <div className="grid gap-3">
        {rows.map(({ provider, fields }) => (
          <div key={provider.id} className="grid gap-3 rounded-lg border border-border-subtle p-4">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium text-foreground-strong">{provider.name}</span>
              <Badge variant={statusVariant(provider)} size="sm">
                {provider.status === 'available' ? copy.available
                  : provider.status === 'unconfigured' ? copy.unconfigured
                    : copy.unavailable}
              </Badge>
              {provider.localOnly === true ? <Badge variant="secondary" size="sm">{copy.localOnly}</Badge> : null}
              {provider.id === view?.default ? <Badge variant="secondary" size="sm">{copy.defaultTag}</Badge> : null}
              <span className="text-xs text-foreground-muted">
                {provider.batch && provider.streaming ? `${copy.batch} + ${copy.streaming}`
                  : provider.streaming ? copy.streamOnly : copy.batchOnly}
              </span>
              <span className="text-xs text-foreground-muted">
                {provider.hotwords ? copy.hotwordsOn : copy.hotwordsOff}
              </span>
              <span className="ml-auto text-xs text-foreground-muted">
                {`${provider.maxSeconds}s / ${formatBytes(provider.maxBytes)}`}
                {' · '}
                {provider.languages.slice(0, 8).join(' / ')}
              </span>
            </div>

            {provider.id === 'host' && provider.status === 'available' ? (
              <p className="text-xs text-foreground-muted">{copy.hostHint}</p>
            ) : null}

            {provider.localOnly === true ? (
              <p className="text-xs text-foreground-muted">{copy.localOnlyHint}</p>
            ) : null}

            {fields.length > 0 ? (
              <div className="grid gap-2 sm:grid-cols-2">
                {fields.map(({ field, draftKey, draft }) => (
                  <label key={field.key} className="grid gap-1">
                    <span className="text-xs text-foreground-muted">
                      {field.label}
                      {field.required ? ' *' : ''}
                      {field.secret ? (
                        <span className="ml-2 text-foreground-subtle">
                          {field.set ? copy.secretSet : copy.secretUnset}
                        </span>
                      ) : null}
                    </span>
                    <Input
                      inputProps={{ id: draftKey, type: field.secret ? 'password' : 'text', autoComplete: 'off' }}
                      value={draft}
                      placeholder={field.secret && field.set ? '********' : ''}
                      onChange={(event) => setDraft(draftKey, event.target.value)}
                    />
                  </label>
                ))}
              </div>
            ) : null}

            <div className="flex flex-wrap items-center gap-2">
              {provider.capabilityOnly !== true && provider.id !== view?.default ? (
                <Button
                  variant="ghost"
                  disabled={savingKey !== null || provider.status === 'unavailable'}
                  onClick={() => { void patch(`default:${provider.id}`, { default: provider.id }) }}
                >
                  {copy.setDefault}
                </Button>
              ) : null}
              {fields.length > 0 && provider.capabilityOnly !== true ? (
                <Button
                  variant="primary"
                  disabled={savingKey !== null}
                  onClick={() => { void saveProvider(provider, fields) }}
                >
                  {savingKey === `provider:${provider.id}` ? copy.saving : copy.configure}
                </Button>
              ) : null}
            </div>
          </div>
        ))}
      </div>

      {view ? (
        <div className="grid gap-1 border-t border-border-subtle pt-4 text-xs text-foreground-muted">
          <span className="font-medium text-foreground-strong">{copy.limits}</span>
          <span>{fill(copy.singleMax, { seconds: view.limits.maxSeconds, bytes: formatBytes(view.limits.maxBytes) })}</span>
          <span>
            {fill(copy.dailyUsage, {
              usedSeconds: view.limits.dailySecondsUsed,
              limitSeconds: view.limits.dailySecondsLimit,
              usedRequests: view.limits.dailyRequestsUsed,
              limitRequests: view.limits.dailyRequestsLimit,
            })}
          </span>
        </div>
      ) : null}
    </Card>
  )
}
