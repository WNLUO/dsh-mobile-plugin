// 2026-12-11：退役的官方公用中转域名只在展示层识别，错误档标停用并提示换线路；选路与配置不动。
/** 一点点展示用的纯函数，和接口无关。 */

import { panelLanguage, t } from './i18n/index.ts'

export function cn(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(' ')
}

/** 状态点／文字的颜色档：ok 绿、warn 黄、error 红、off 灰。 */
export type Tone = 'ok' | 'warn' | 'error' | 'off'

export const toneDot: Record<Tone, string> = {
  ok: 'bg-success',
  warn: 'bg-warning',
  error: 'bg-error',
  off: 'bg-foreground-subtle',
}

export const toneText: Record<Tone, string> = {
  ok: 'text-success',
  warn: 'text-warning',
  error: 'text-error',
  off: 'text-foreground-muted',
}

/**
 * 时间戳（毫秒）与 ISO 字符串都吃；空值给一个破折号，别让界面出现 NaN。
 *
 * 日期格式跟着**界面语言**走，不钉 `zh-CN`：德语看到 `10.11.2026`、英语看到 `11/10/2026`，
 * 中文照旧 `2026/11/10`。这一页的时间只在渲染时拼，所以换语言之后重绘一次就全对——
 * 别把结果缓存到模块级常量里。时钟制仍按 24 小时，与原来那份一致。
 *
 * `Intl` 认不出这门标签时（极老的浏览器）退回默认语言，不让一个日期把整块渲染搞崩。
 */
export function timeText(value: number | string | null | undefined): string {
  if (value === null || value === undefined || value === 0 || value === '') return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  try {
    return date.toLocaleString(panelLanguage(), { hour12: false })
  } catch {
    return date.toLocaleString(undefined, { hour12: false })
  }
}

/**
 * 2026-11-29 正式退役的官方公用中转 host（退役提交 b980b00）。
 *
 * **只用于展示判断**：命中后这一格改说「已停用 / 请换线路」，不拦请求、不改选路、
 * 也不自动清配置 —— 用户可能把自建中转搭在同名域名上，清理与否是 11-29 的既定取舍。
 * 精确匹配 host，不做后缀 / 子串匹配，免得把长得像的自建域名也算成退役残留。
 */
const RETIRED_RELAY_HOSTS = new Set([
  'ai-hub-de-1.wnluo.com',
  'ai-hub-jd-1.wnluo.com',
  'dsh.iouf.cn',
  'dsh.yfyidc.cn',
])

/** 这个中转地址是不是已退役的官方公用中转：只按 host 精确匹配，读不动的地址算不是。 */
export function isRetiredRelayUrl(relayUrl: string | null | undefined): boolean {
  if (!relayUrl) return false
  try {
    return RETIRED_RELAY_HOSTS.has(new URL(String(relayUrl).trim()).hostname.toLowerCase())
  } catch {
    return false
  }
}

/**
 * 要不要把这一格标成退役残留：只在没连上时提示。
 *
 * 域名退役后权威解析指向 127.0.0.1，残留地址每轮重连都 ECONNREFUSED；但如果真有人拿同名
 * 域名搭了能连上的自建中转，`state` 会是 connected —— 那时候不该把一条正通着的线路说成停用。
 */
export function isRetiredRelayNotice(state: string, relayUrl: string | null | undefined): boolean {
  return state !== 'connected' && isRetiredRelayUrl(relayUrl)
}

/** 隧道状态：state 是宿主给的英文枚举，配一句中文。 */
export function tunnelTone(state: string, relayUrl?: string | null): Tone {
  if (isRetiredRelayNotice(state, relayUrl)) return 'off'
  if (state === 'connected') return 'ok'
  if (state === 'error') return 'error'
  if (state === 'connecting') return 'warn'
  return 'off'
}

export function tunnelText(state: string, relayUrl?: string | null): string {
  if (isRetiredRelayNotice(state, relayUrl)) return t('panel.connection.tunnelRetired')
  // 状态词进字典：`state` 本身是宿主给的机读值，认不出的原样透出（别把它翻成不存在的东西）。
  const keys: Record<string, string> = {
    connected: 'panel.status.connected',
    connecting: 'panel.status.connecting',
    error: 'panel.status.error',
    off: 'panel.status.off',
  }
  return keys[state] ? t(keys[state]) : state
}

export function lanTone(state: string, enabled: boolean): Tone {
  if (!enabled) return 'off'
  if (state === 'listening') return 'ok'
  if (state === 'error') return 'error'
  return 'warn'
}

export function lanText(state: string, enabled: boolean): string {
  if (!enabled) return t('panel.lan.off')
  if (state === 'listening') return t('panel.lan.listening')
  if (state === 'error') return t('panel.lan.error')
  return state
}

export function sidecarText(state: string): string {
  const keys: Record<string, string> = {
    healthy: 'panel.sidecar.healthy',
    starting: 'panel.sidecar.starting',
    restarting: 'panel.sidecar.restarting',
    error: 'panel.sidecar.error',
    stopped: 'panel.sidecar.stopped',
  }
  return keys[state] ? t(keys[state]) : state
}
