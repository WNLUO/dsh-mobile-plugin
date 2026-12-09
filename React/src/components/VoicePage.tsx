// 2026-12-10：拆掉卡片外框（用户要求去掉弧形容器），内容直接铺在页面上。
// 2026-12-10：语音页重构成服务商入口卡片 + 便捷配置；必填直显、可选折叠、单选落下拉、去掉返回按钮。
// 2026-12-10：并进控制台的第五个标签，顶栏按钮与标签都进这一页；返回按钮切回控制台标签。
// 2026-11-29：语音输入独立页——从顶栏文字按钮进来，只放语音这一件事的配置。
// 2026-12-07：一家可用都没有时在服务卡前明说「手机不会出语音按钮」；宿主缺识别与已装分开说；未配置行补缺的必填项。
/**
 * 「语音输入」页，控制台主页的第四个标签。
 *
 * 两层结构（2026-12-10 重构）：默认是一张开关 + 各家服务商的入口卡片，点某家才进那一家的
 * 配置。原先一整页把所有家的所有字段全摊开，用户不知道该看哪家、可选字段也误以为都要填；
 * 现在入口先选一家，进去后必填字段直接列，可选字段收进「更多设置」，单选落下拉。
 *
 * 只画**各家自己声明过**的配置字段（`fields`，来自适配器的 `configFields`）：
 *  - `select` 出成下拉（面板里的枚举都只有两三个值，下拉比一排单选省地方）；
 *  - `boolean` 出成开关；
 *  - `secret` 是密码框，只回「设没设」，想换就整段重填，界面不回显旧值；
 *  - 其余出成文本框，`required` 标星。
 *
 * 每家用自己的官方 logo（见 `VoiceLogos.tsx`），认不出的才退回名字首字。
 *
 * 保存仍是一次一个动作（切开关 / 选默认 / 存某一家），每次以宿主回的最新视图重画，不做乐观更新。
 */
import { Alert, AlertDescription, AlertIcon, AlertTitle } from '@appica/ui-react/alert'
import { Badge } from '@appica/ui-react/badge'
import { Button } from '@appica/ui-react/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@appica/ui-react/collapsible'
import { Input } from '@appica/ui-react/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@appica/ui-react/select'
import { Spinner } from '@appica/ui-react/spinner'
import { Switch } from '@appica/ui-react/switch'
import { useCallback, useEffect, useMemo, useState } from 'react'

import { errorText } from '../lib/api.ts'
import { useNotify } from '../lib/notify.ts'
import { formatBytes, voiceConfig, voiceSave, type VoiceField, type VoicePanelView, type VoiceProvider } from '../lib/voice.ts'
import { fill, voiceCopy } from '../lib/voice-copy.ts'
import { usePanelLanguage } from '../lib/i18n/use-language.ts'
import { ProviderLogo } from './VoiceLogos.tsx'

type Props = {
  /** 标签里恒真；保留 open 语义是为了组件的加载 effect（打开时才拉数据）。 */
  open: boolean
}

function statusVariant(provider: VoiceProvider): 'soft' | 'secondary' {
  return provider.status === 'available' ? 'soft' : 'secondary'
}

/** 一家给一行能力小结：整段 / 流式、时长与体积。 */
function providerSummary(copy: ReturnType<typeof voiceCopy>, provider: VoiceProvider): string {
  const mode = provider.batch && provider.streaming ? `${copy.batch} + ${copy.streaming}`
    : provider.streaming ? copy.streamOnly.replace(/：.*$/, '') : copy.batchOnly.replace(/：.*$/, '')
  return `${mode} · ${provider.maxSeconds}s / ${formatBytes(provider.maxBytes)}`
}

/** 必填但还没值的字段：secret 只看「设没设」，其余看值是不是空。 */
function isEmptyField(field: VoiceField): boolean {
  if (field.secret) return field.set !== true
  return field.value === undefined || field.value === null || field.value === ''
}

/** 未配置的一家还差哪些必填项（按这一门语言的分隔符连起来）。 */
function missingRequired(provider: VoiceProvider, copy: ReturnType<typeof voiceCopy>): string {
  return provider.fields
    .filter((field) => field.required === true && isEmptyField(field))
    .map((field) => field.label)
    .join(copy.listSeparator)
}

export function VoicePage({ open }: Props) {
  const language = usePanelLanguage()
  const copy = voiceCopy(language)
  const notify = useNotify()
  const [view, setView] = useState<VoicePanelView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [savingKey, setSavingKey] = useState<string | null>(null)
  /** 当前展开的是哪一家（null = 服务商入口卡片列表）。 */
  const [selectedId, setSelectedId] = useState<string | null>(null)
  /** 每家的输入草稿：`${providerId}.${fieldKey}` → 字符串。secret 永远从空开始。 */
  const [drafts, setDrafts] = useState<Record<string, string>>({})

  const load = useCallback(async () => {
    try {
      setView(await voiceConfig())
      setError(null)
    } catch (err) {
      setError(errorText(err))
    }
  }, [])

  useEffect(() => {
    if (open) void load()
  }, [open, load])

  const patch = useCallback(async (key: string, payload: Parameters<typeof voiceSave>[0]) => {
    setSavingKey(key)
    try {
      setView(await voiceSave(payload))
      notify('ok', copy.saved)
    } catch (err) {
      notify('error', fill(copy.saveFailed, { message: errorText(err) }))
    } finally {
      setSavingKey(null)
    }
  }, [copy, notify])

  const providers = view?.providers ?? []
  const configurable = useMemo(() => providers.filter((provider) => provider.capabilityOnly !== true), [providers])
  const readonly = useMemo(() => providers.filter((provider) => provider.capabilityOnly === true), [providers])
  const selected = configurable.find((provider) => provider.id === selectedId) ?? null

  const draftOf = (provider: VoiceProvider, field: VoiceField): string => {
    const key = `${provider.id}.${field.key}`
    if (drafts[key] !== undefined) return drafts[key]
    if (field.secret) return ''
    if (field.type === 'boolean') return field.value === true ? 'true' : 'false'
    return field.value === undefined || field.value === null ? '' : String(field.value)
  }

  const setDraft = (key: string, value: string) => setDrafts((prev) => ({ ...prev, [key]: value }))

  const saveProvider = async (provider: VoiceProvider) => {
    const config: Record<string, string | boolean> = {}
    for (const field of provider.fields) {
      const draft = draftOf(provider, field)
      // 空的 secret = 这次不改；其它字段空串 = 清掉这一项。
      if (field.secret && draft === '') continue
      config[field.key] = field.type === 'boolean' ? draft === 'true' : draft
    }
    await patch(`provider:${provider.id}`, { provider: provider.id, config })
    setDrafts((prev) => {
      const next = { ...prev }
      for (const field of provider.fields) delete next[`${provider.id}.${field.key}`]
      return next
    })
  }

  /** 一个字段一个控件；select 落下拉、boolean 用开关、其余文本框。 */
  const fieldControl = (provider: VoiceProvider, field: VoiceField) => {
    const draftKey = `${provider.id}.${field.key}`
    const draft = draftOf(provider, field)
    const label = (
      <span className="text-body-sm text-foreground-muted">
        {field.label}
        {field.required ? ' *' : ''}
        {field.secret ? <span className="ml-2 text-foreground-muted">{field.set ? copy.secretSet : copy.secretUnset}</span> : null}
      </span>
    )
    if (field.type === 'boolean') {
      return (
        <label key={field.key} className="flex items-center justify-between gap-3">
          {label}
          <Switch checked={draft === 'true'} onCheckedChange={(next) => setDraft(draftKey, next ? 'true' : 'false')} />
        </label>
      )
    }
    if (field.type === 'select' && Array.isArray(field.options) && field.options.length > 0) {
      return (
        <div key={field.key} className="grid gap-1.5">
          {label}
          <Select value={draft || null} onValueChange={(next) => setDraft(draftKey, String(next ?? ''))} size="sm">
            <SelectTrigger><SelectValue placeholder={draft || field.options[0]} /></SelectTrigger>
            <SelectContent>
              {field.options.map((option) => <SelectItem key={option} value={option}>{option}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
      )
    }
    return (
      <label key={field.key} className="grid gap-1">
        {label}
        <Input
          inputProps={{
            id: draftKey,
            type: field.secret ? 'password' : field.type === 'number' ? 'number' : 'text',
            autoComplete: 'off',
          }}
          value={draft}
          placeholder={field.secret && field.set ? '********' : ''}
          onChange={(event) => setDraft(draftKey, event.target.value)}
        />
      </label>
    )
  }

  if (!open) return null

  return (
    <div className="flex flex-col gap-3">
      {/* 开关单独一行：标题 + 开关，不再写大段说明。 */}
      <div className="flex flex-col gap-2 border-b border-border-muted pb-4">
        <div className="flex items-center justify-between gap-3">
          <span className="text-body-md font-medium text-foreground-strong">{copy.enable}</span>
          <Switch
            checked={view?.enabled === true}
            disabled={!view || savingKey === 'enabled'}
            onCheckedChange={(checked) => { void patch('enabled', { enabled: checked }) }}
          />
        </div>
        {savingKey !== null ? <div><Spinner /></div> : null}
      </div>

      {error ? (
        <Alert variant="error">
          <AlertIcon />
          <AlertTitle>{copy.loadFailed.split('：')[0]}</AlertTitle>
          <AlertDescription>{fill(copy.loadFailed, { message: error })}</AlertDescription>
        </Alert>
      ) : null}

      {/* 一家 available 都没有：App 不会画麦克风，把结论说在前面。 */}
      {view && !providers.some((provider) => provider.status === 'available') ? (
        <Alert variant="warning">
          <AlertIcon />
          <AlertTitle>{copy.noServiceTitle}</AlertTitle>
          <AlertDescription>{copy.noServiceBody}</AlertDescription>
        </Alert>
      ) : null}

      {!selected ? (
        <>
          <p className="px-1 text-body-sm text-foreground-muted">{copy.pickOne}</p>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            {configurable.map((provider) => (
              <button
                key={provider.id}
                type="button"
                disabled={provider.status === 'unavailable'}
                onClick={() => setSelectedId(provider.id)}
                className="flex items-center gap-3 border-b border-border-muted py-3 text-start transition-colors motion-state last:border-b-0 hover:text-foreground-strong disabled:opacity-disabled focus-visible:outline-none"
              >
                <span className="flex size-11 shrink-0 items-center justify-center text-foreground-strong">
                  <ProviderLogo id={provider.id} name={provider.name} />
                </span>
                <span className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-body-md font-medium text-foreground-intense">{provider.name}</span>
                    {provider.id === view?.default ? <Badge variant="secondary" size="sm">{copy.defaultTag}</Badge> : null}
                  </span>
                  <span className="flex flex-wrap items-center gap-1.5">
                    <Badge variant={statusVariant(provider)} size="sm">
                      {provider.status === 'available' ? copy.available
                        : provider.status === 'unconfigured' ? copy.unconfigured : copy.unavailable}
                    </Badge>
                    <span className="text-body-sm text-foreground-muted">{providerSummary(copy, provider)}</span>
                  </span>
                </span>
              </button>
            ))}
          </div>

          {readonly.length > 0 ? (
            <div className="flex flex-wrap gap-2">
              {readonly.map((provider) => (
                <span key={provider.id} className="inline-flex items-center gap-2 py-1 text-body-sm text-foreground-muted">
                  <span className="flex size-6 items-center justify-center text-foreground-muted"><ProviderLogo id={provider.id} name={provider.name} /></span>
                  {provider.name}
                  <Badge variant="secondary" size="sm">{copy.localOnly}</Badge>
                </span>
              ))}
            </div>
          ) : null}
        </>
      ) : (
        <div className="flex flex-col gap-4">
          <div className="grid gap-4">
            <div className="flex items-center gap-2">
              <Button variant="ghost" size="sm" onClick={() => setSelectedId(null)}>‹ {copy.allServices}</Button>
              <span className="text-body-md font-medium text-foreground-strong">{selected.name}</span>
              <Badge variant={statusVariant(selected)} size="sm">
                {selected.status === 'available' ? copy.available
                  : selected.status === 'unconfigured' ? copy.unconfigured : copy.unavailable}
              </Badge>
            </div>

            {selected.status === 'unconfigured' && selected.fields.some((field) => field.required === true && isEmptyField(field)) ? (
              <p className="text-body-sm leading-5 text-foreground-muted">{fill(copy.missingFields, { fields: missingRequired(selected, copy) })}</p>
            ) : null}

            {selected.id === 'host' ? (
              <p className="text-body-sm leading-5 text-foreground-muted">{selected.status === 'available' ? copy.hostHint : copy.hostMissing}</p>
            ) : null}

            {/* 必填字段直接列。 */}
            {selected.fields.some((field) => field.required === true) ? (
              <div className="grid gap-3">{selected.fields.filter((field) => field.required === true).map((field) => fieldControl(selected, field))}</div>
            ) : null}

            {/* 可选字段收进折叠区，免得用户误以为都要填。 */}
            {selected.fields.some((field) => field.required !== true) ? (
              <Collapsible>
                <CollapsibleTrigger className="text-body-sm text-foreground-muted">{copy.moreOptions} ›</CollapsibleTrigger>
                <CollapsibleContent>
                  <div className="grid gap-3 pt-3">{selected.fields.filter((field) => field.required !== true).map((field) => fieldControl(selected, field))}</div>
                </CollapsibleContent>
              </Collapsible>
            ) : null}

            <div className="flex flex-wrap items-center gap-2">
              {selected.id !== view?.default && selected.fields.length > 0 ? (
                <Button variant="ghost" disabled={savingKey !== null || selected.status === 'unavailable'} onClick={() => { void patch(`default:${selected.id}`, { default: selected.id }) }}>
                  {copy.setDefault}
                </Button>
              ) : null}
              {selected.fields.length > 0 ? (
                <Button variant="primary" disabled={savingKey !== null} onClick={() => { void saveProvider(selected) }}>
                  {savingKey === `provider:${selected.id}` ? copy.saving : copy.configure}
                </Button>
              ) : null}
            </div>
          </div>
        </div>
      )}

      {/* 限额用量压成一行。 */}
      {view ? (
        <p className="px-1 text-body-sm text-foreground-muted">
          {copy.limits} · {fill(copy.singleMax, { seconds: view.limits.maxSeconds, bytes: formatBytes(view.limits.maxBytes) })}
          {' · '}
          {fill(copy.dailyUsage, {
            usedSeconds: view.limits.dailySecondsUsed,
            limitSeconds: view.limits.dailySecondsLimit,
            usedRequests: view.limits.dailyRequestsUsed,
            limitRequests: view.limits.dailyRequestsLimit,
          })}
        </p>
      ) : null}
    </div>
  )
}
