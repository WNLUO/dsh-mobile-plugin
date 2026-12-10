// 2026-12-11：顶部加「实时听写 / 语音消息」分段控件——两档各选一家默认；语音消息那档把没有
//   整段能力的 provider 置灰，云端卡写明「音频会发给这家、按时长计费」，host 写明两种走向。
// 2026-11-29：语音输入独立页——从顶栏文字按钮进来，只放语音这一件事的配置。
// 2026-12-07：一家可用都没有时在服务卡前明说「手机不会出语音按钮」；宿主缺识别与已装分开说；未配置行补缺的必填项。
/**
 * 「语音输入」页。
 *
 * 从控制台首页顶栏那颗文字按钮进来，单独一页。原来它挤在首页瀑布流的一张卡里，内容一多
 * 就没法看；这一页只处理语音：总开关、各家的配置、限额与用量。
 *
 * 只画**各家自己声明过**的配置字段（`fields`，来自适配器的 `configFields`）：
 *  - `select` 出成单选项（面板里的模型 / 精度这类枚举都只有两三个值，单点干脆）；
 *  - `boolean` 出成开关；
 *  - `secret` 是密码框，只回「设没设」，想换就整段重填，界面不回显旧值；
 *  - 其余出成文本框，`required` 标星、可选的在标签后注明。
 * 端侧的只读条目（跑在手机上）只展示能力、不画配置也不让设默认。
 *
 * 保存仍然是一次一个动作（切开关 / 选默认 / 存某一家），每次以宿主回的最新视图重画，
 * 不做乐观更新。
 */
import { Alert, AlertDescription, AlertIcon, AlertTitle } from '@appica/ui-react/alert'
import { Badge } from '@appica/ui-react/badge'
import { Button } from '@appica/ui-react/button'
import { Card } from '@appica/ui-react/card'
import { Input } from '@appica/ui-react/input'
import { Radio } from '@appica/ui-react/radio'
import { RadioGroup } from '@appica/ui-react/radio-group'
import { Spinner } from '@appica/ui-react/spinner'
import { Switch } from '@appica/ui-react/switch'
import { useCallback, useEffect, useMemo, useState } from 'react'

import { errorText } from '../lib/api.ts'
import { useNotify } from '../lib/notify.ts'
import { formatBytes, voiceConfig, voiceSave, type VoiceField, type VoiceMode, type VoicePanelView, type VoiceProvider } from '../lib/voice.ts'
import { fill, voiceCopy } from '../lib/voice-copy.ts'
import { usePanelLanguage } from '../lib/i18n/use-language.ts'

type Props = {
  open: boolean
  /** 返回控制台首页；换页与地址栏由外层按 hash 处理。 */
  onOpenChange: (open: boolean) => void
}

function statusVariant(provider: VoiceProvider): 'soft' | 'secondary' {
  return provider.status === 'available' ? 'soft' : 'secondary'
}

/** 一家给一行能力小结：整段 / 流式、热词、时长与体积。语言那串太长，只在展开处出现。 */
function providerSummary(copy: ReturnType<typeof voiceCopy>, provider: VoiceProvider): string {
  const mode = provider.batch && provider.streaming ? `${copy.batch} + ${copy.streaming}`
    : provider.streaming ? copy.streamOnly : copy.batchOnly
  return `${mode} · ${provider.hotwords ? copy.hotwordsOn : copy.hotwordsOff} · ${provider.maxSeconds}s / ${formatBytes(provider.maxBytes)}`
}

/** 必填但还没值的字段：secret 只看「设没设」，其余看值是不是空。 */
function isEmptyField(field: VoiceField): boolean {
  if (field.secret) return field.set !== true
  return field.value === undefined || field.value === null || field.value === ''
}

/**
 * 这家在当前模式能不能当默认。
 *
 * 语音消息那一档必须自己声明 `batch`：它没有别的降级路。实时听写那档对只支持整段的
 * provider 也能用——网关在 `openStream` 里把 PCM 攒成 WAV 再整段识别，所以别把它置灰，
 * 宿主那条零配置默认（`host`）就是 `streaming:false` 的。
 */
function usableInMode(provider: VoiceProvider, mode: VoiceMode): boolean {
  return mode === 'note' ? provider.batch === true : true
}

/** 当前模式下实际的默认项：语音消息那档的 `''` 表示跟随实时那一档。 */
function defaultIdOf(view: VoicePanelView | null, mode: VoiceMode): string {
  if (!view) return ''
  if (mode === 'live') return view.default
  return view.defaultBatch === '' ? view.default : view.defaultBatch ?? ''
}

/** provider 卡上的告知：音频会去哪。 */
function dataFlowHint(copy: ReturnType<typeof voiceCopy>, provider: VoiceProvider): string {
  if (provider.kind === 'host') return copy.hostMixed
  if (provider.kind === 'local') return copy.localNoSend
  return copy.cloudBilling
}

/** 未配置的一家还差哪些必填项（按这一门语言的分隔符连起来）。 */
function missingRequired(provider: VoiceProvider, copy: ReturnType<typeof voiceCopy>): string {
  return provider.fields
    .filter((field) => field.required === true && isEmptyField(field))
    .map((field) => field.label)
    .join(copy.listSeparator)
}

export function VoicePage({ open, onOpenChange }: Props) {
  const language = usePanelLanguage()
  const copy = voiceCopy(language)
  const notify = useNotify()
  const [view, setView] = useState<VoicePanelView | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [savingKey, setSavingKey] = useState<string | null>(null)
  /** 面板当前在看哪一档的模式；只影响「设为默认」作用于哪一格，不改开关也不改已保存的选择。 */
  const [mode, setMode] = useState<VoiceMode>('live')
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
  const modeDefault = defaultIdOf(view, mode)
  /** 限额卡片跟着当前模式走：录音能录多久由语音消息那一档的 provider 决定。 */
  const shownLimits = view ? (mode === 'note' ? view.limitsBatch : view.limits) : null
  const configurable = useMemo(() => providers.filter((provider) => provider.capabilityOnly !== true), [providers])
  const readonly = useMemo(() => providers.filter((provider) => provider.capabilityOnly === true), [providers])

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

  if (!open) return null

  return (
    <>
      <div className="flex items-center gap-2">
        <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)}>← {copy.back}</Button>
        <h2 className="text-base font-medium text-foreground-strong">{copy.title}</h2>
      </div>

      <Card frame="solid">
        <div className="flex flex-col gap-4 p-4">
          <div className="flex items-start justify-between gap-4">
            <div className="grid gap-1">
              <span className="text-sm font-medium text-foreground-strong">{copy.title}</span>
              <span className="text-xs leading-5 text-foreground-muted">{copy.subtitle}</span>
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
          {view ? <p className="text-xs leading-5 text-foreground-muted">{copy.enableHint}</p> : null}
          <div className="grid gap-2 border-t border-border-subtle pt-4">
            <span className="text-sm font-medium text-foreground-strong">{copy.modeLabel}</span>
            <RadioGroup
              className="flex flex-wrap gap-x-4 gap-y-2"
              value={mode}
              onValueChange={(next) => setMode(String(next) === 'note' ? 'note' : 'live')}
            >
              <label className="flex cursor-pointer items-center gap-2">
                <Radio value="live" />
                <span className="text-xs text-foreground">{copy.modeLive}</span>
              </label>
              <label className="flex cursor-pointer items-center gap-2">
                <Radio value="note" />
                <span className="text-xs text-foreground">{copy.modeNote}</span>
              </label>
            </RadioGroup>
            <p className="text-xs leading-5 text-foreground-muted">
              {mode === 'note' ? copy.modeNoteHint : copy.modeLiveHint}
            </p>
            {view && mode === 'note' && view.defaultBatch === null ? (
              <p className="text-xs leading-5 text-foreground-danger">{copy.noteUnavailable}</p>
            ) : null}
          </div>
        </div>
      </Card>

      {error ? (
        <Card frame="solid">
          <p className="p-4 text-xs text-foreground-danger">{fill(copy.loadFailed, { message: error })}</p>
        </Card>
      ) : null}

      {/* 一家 available 都没有：App 不会画麦克风，这里把结论和下一步说在前面。 */}
      {view && !providers.some((provider) => provider.status === 'available') ? (
        <Alert variant="warning">
          <AlertIcon />
          <AlertTitle>{copy.noServiceTitle}</AlertTitle>
          <AlertDescription>{copy.noServiceBody}</AlertDescription>
        </Alert>
      ) : null}

      <Card frame="solid">
        <div className="grid gap-3 p-4">
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium text-foreground-strong">{copy.providers}</span>
            {savingKey !== null ? <Spinner /> : null}
          </div>

          {view && configurable.length === 0 ? (
            <p className="text-xs text-foreground-muted">{copy.noProviders}</p>
          ) : null}

          {configurable.map((provider) => {
            const isHost = provider.id === 'host'
            const usable = usableInMode(provider, mode)
            return (
              <div
                key={provider.id}
                className={`grid gap-3 rounded-lg border border-border-subtle p-4${usable ? '' : ' opacity-60'}`}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium text-foreground-strong">{provider.name}</span>
                  <Badge variant={statusVariant(provider)} size="sm">
                    {provider.status === 'available' ? copy.available
                      : provider.status === 'unconfigured' ? copy.unconfigured : copy.unavailable}
                  </Badge>
                  {provider.id === modeDefault ? <Badge variant="secondary" size="sm">{copy.defaultTag}</Badge> : null}
                  {usable ? null : <Badge variant="secondary" size="sm">{copy.notForMode}</Badge>}
                  <span className="ml-auto text-xs text-foreground-muted">{providerSummary(copy, provider)}</span>
                </div>

                {/* 音频会去哪：云端按时长计费、本机不外发、host 两种走向都写清。 */}
                <p className="text-xs leading-5 text-foreground-muted">{dataFlowHint(copy, provider)}</p>

                {isHost ? (
                  <p className="text-xs leading-5 text-foreground-muted">
                    {provider.status === 'available' ? copy.hostHint : copy.hostMissing}
                  </p>
                ) : null}

                {provider.status === 'unconfigured'
                  && provider.fields.some((field) => field.required === true && isEmptyField(field)) ? (
                    <p className="text-xs leading-5 text-foreground-muted">
                      {fill(copy.missingFields, { fields: missingRequired(provider, copy) })}
                    </p>
                  ) : null}

                {provider.fields.length > 0 ? (
                  <div className="grid gap-3 sm:grid-cols-2">
                    {provider.fields.map((field) => {
                      const draftKey = `${provider.id}.${field.key}`
                      const draft = draftOf(provider, field)
                      const label = (
                        <span className="text-xs text-foreground-muted">
                          {field.label}
                          {field.required ? ' *' : ''}
                          {!field.required && !field.secret ? <span className="ml-1 text-foreground-subtle">({copy.optional})</span> : null}
                          {field.secret ? (
                            <span className="ml-2 text-foreground-subtle">{field.set ? copy.secretSet : copy.secretUnset}</span>
                          ) : null}
                        </span>
                      )
                      if (field.type === 'boolean') {
                        return (
                          <label key={field.key} className="flex items-center justify-between gap-3 rounded-md border border-border-subtle px-3 py-2">
                            {label}
                            <Switch checked={draft === 'true'} onCheckedChange={(next) => setDraft(draftKey, next ? 'true' : 'false')} />
                          </label>
                        )
                      }
                      if (field.type === 'select' && Array.isArray(field.options) && field.options.length > 0) {
                        return (
                          <div key={field.key} className="grid gap-1.5 sm:col-span-2">
                            {label}
                            <RadioGroup className="flex flex-wrap gap-x-4 gap-y-2" value={draft} onValueChange={(next) => setDraft(draftKey, String(next))}>
                              {field.options.map((option) => (
                                <label key={option} className="flex cursor-pointer items-center gap-2">
                                  <Radio value={option} />
                                  <span className="font-mono text-xs text-foreground">{option}</span>
                                </label>
                              ))}
                            </RadioGroup>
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
                    })}
                  </div>
                ) : null}

                <div className="flex flex-wrap items-center gap-2">
                  {provider.id !== modeDefault ? (
                    <Button
                      variant="ghost"
                      disabled={savingKey !== null || provider.status === 'unavailable' || !usable}
                      onClick={() => { void patch(`default:${mode}:${provider.id}`, { default: provider.id, mode }) }}
                    >
                      {copy.setDefault}
                    </Button>
                  ) : null}
                  {provider.fields.length > 0 ? (
                    <Button variant="primary" disabled={savingKey !== null} onClick={() => { void saveProvider(provider) }}>
                      {savingKey === `provider:${provider.id}` ? copy.saving : copy.configure}
                    </Button>
                  ) : null}
                </div>
              </div>
            )
          })}

          {readonly.length > 0 ? (
            <div className="grid gap-2 rounded-lg border border-dashed border-border-subtle p-4">
              {readonly.map((provider) => (
                <div key={provider.id} className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium text-foreground-strong">{provider.name}</span>
                  <Badge variant="secondary" size="sm">{copy.localOnly}</Badge>
                  <span className="text-xs text-foreground-muted">{providerSummary(copy, provider)}</span>
                </div>
              ))}
              <p className="text-xs leading-5 text-foreground-muted">{copy.localOnlyHint}</p>
            </div>
          ) : null}
        </div>
      </Card>

      {shownLimits ? (
        <Card frame="solid">
          <div className="grid gap-1 p-4 text-xs text-foreground-muted">
            <span className="text-sm font-medium text-foreground-strong">{copy.limits}</span>
            <span>{fill(copy.singleMax, { seconds: shownLimits.maxSeconds, bytes: formatBytes(shownLimits.maxBytes) })}</span>
            <span>
              {fill(copy.dailyUsage, {
                usedSeconds: shownLimits.dailySecondsUsed,
                limitSeconds: shownLimits.dailySecondsLimit,
                usedRequests: shownLimits.dailyRequestsUsed,
                limitRequests: shownLimits.dailyRequestsLimit,
              })}
            </span>
          </div>
        </Card>
      ) : null}
    </>
  )
}
