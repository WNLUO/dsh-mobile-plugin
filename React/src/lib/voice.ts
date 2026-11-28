// 2026-11-28：语音面板的取数层（本机 `/api/relay/voice/config`），与 api.ts 同一套超时 / 报错口径。
// 2026-11-28：面板行加只读能力条目字段（端侧「仅手机本地」），不参与默认项与配置。
/**
 * 插件面板「语音」页的数据层。
 *
 * 全是本机接口（`/api/relay/voice/config`，控制面前缀、只认本机来源），所以复用 `api.ts`
 * 的 `apiGet` / `apiPost`：超时、错误码、`ApiError` 的形状与其它面板一致，组件不用另学一套。
 *
 * **密钥不走这里回显**：宿主对 secret 字段只回 `set: true/false`，这里也只声明那个形状。
 */

import { apiGet, apiPost } from './api.ts'

/** 一个配置字段（面板据此画输入框；`secret` 只回 `set`）。 */
export type VoiceField = {
  key: string
  label: string
  type: 'string' | 'secret' | 'number' | 'boolean' | 'select'
  secret?: boolean
  required?: boolean
  options?: string[]
  /** 非 secret 字段的当前值。 */
  value?: string | number | boolean
  /** secret 字段：设没设过（**不携带原文**）。 */
  set?: boolean
}

/** 能力表 / 面板里一行的状态；与插件侧 `PROVIDER_STATUS` 一一对应。 */
export type VoiceProviderStatus = 'available' | 'unconfigured' | 'unavailable'

export type VoiceProvider = {
  id: string
  name: string
  kind: 'cn' | 'intl' | 'local' | 'host'
  batch: boolean
  streaming: boolean
  languages: string[]
  hotwords: boolean
  maxSeconds: number
  maxBytes: number
  status: VoiceProviderStatus
  fields: VoiceField[]
  /** 只读能力条目（如端侧 ondevice）：只在面板里显示，不能设为默认、没有可填配置。 */
  capabilityOnly?: boolean
  selectable?: boolean
  localOnly?: boolean
  execution?: string
  requiresKey?: boolean
  requiresHostConfig?: boolean
}

export type VoiceLimits = {
  maxSeconds: number
  maxBytes: number
  dailySecondsUsed: number
  dailySecondsLimit: number
  dailyRequestsUsed: number
  dailyRequestsLimit: number
}

export type VoicePanelView = {
  ok: true
  enabled: boolean
  default: string
  providers: VoiceProvider[]
  features: { punctuation: boolean; itn: boolean; langDetect: boolean; diarization: boolean }
  limits: VoiceLimits
  usage: { day: string; seconds: number; requests: number }
}

/** 读当前配置（provider 列表 + 默认项 + 限额用量）。 */
export function voiceConfig(): Promise<VoicePanelView> {
  return apiGet<VoicePanelView>('/api/relay/voice/config')
}

/**
 * 提交改动，回最新视图。
 *
 * 三种改法可以只带其中一种：切开关、选默认、改某家的配置。`config` 只收声明过的字段；
 * 空串 = 清掉该字段（面板里把 key 清空就是取消配置）。
 */
export function voiceSave(patch: {
  enabled?: boolean
  default?: string
  provider?: string
  config?: Record<string, string | number | boolean>
}): Promise<VoicePanelView> {
  return apiPost<VoicePanelView>('/api/relay/voice/config', patch)
}

/** 字节数 → 人类可读（面板只用于「单次上限」那行说明）。 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / 1024 / 1024).toFixed(bytes % (1024 * 1024) === 0 ? 0 : 1)} MB`
}
