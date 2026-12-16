// 2026-12-15：一键搭建网络入口：只打开引导页，对话由引导页启动时自动创建。
// 2026-12-15：改成右下角悬浮胶囊，样式与左下角的 AI 网络排查一致。
// 2026-12-15：桌面壳里 window.open 和 iframe 自导航都到不了系统浏览器，交给父窗口开。
// 2026-12-15：一键搭建全流程修复：地址走 panelApiUrl 同源推算（反代子路径不丢前缀）、
//   非嵌入分支 window.open 被拦也给复制链接兜底、嵌入分支按真实失焦判浏览器有没有打开。

import { useEffect, useRef, useState } from 'react'

import { requestPanelAction } from './PanelWindowActions.tsx'
import { apiGet, panelApiUrl } from '../lib/api.ts'

/** dev 走 Vite 自己的预览路由，正式面板走宿主吐同一份 HTML 的那条路由。 */
const SETUP_TARGET = import.meta.env.DEV ? '/setup-network' : '/api/relay/panel/setup-network'
/** 已经配好网络之后，这个入口改成打开管理页。 */
const NETWORK_TARGET = import.meta.env.DEV ? '/network' : '/api/relay/panel/network'

/** 网页里页面本身就是同源入口，用 panelApiUrl 推算可保留反代子路径宿主给的地址。 */
function isWebPage() {
  return /^https?:$/i.test(window.location.protocol)
}

/** 桌面壳的地址可能是 dsh-app://，弹窗要给用户能粘进浏览器的 http(s) 地址。 */
async function browserUrl(target: string) {
  if (isWebPage()) return panelApiUrl(target)
  try {
    const res = await fetch('/api/relay/status')
    const data = await res.json()
    const root = String(data?.panelUrl || '').replace(/\/api\/relay\/panel\/?$/, '').replace(/\/+$/, '')
    if (/^https?:\/\//i.test(root)) return `${root}${target}`
  } catch { /* 状态读不到就用当前页面地址 */ }
  return new URL(target, window.location.href).href
}

/** 网络图标：一颗带经纬线的地球，跟 AI 网络排查的问号图标同一描边口径。 */
function NetworkIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18" />
      <path d="M12 3c2.7 2.6 4.2 5.6 4.2 9s-1.5 6.4-4.2 9c-2.7-2.6-4.2-5.6-4.2-9S9.3 5.6 12 3Z" />
    </svg>
  )
}

export function AISetupLaunch() {
  const [fallbackUrl, setFallbackUrl] = useState('')
  const [copied, setCopied] = useState(false)
  const [managed, setManaged] = useState(false)
  const timer = useRef(0)

  // 配过网络（有服务器或已标记完成）就从「一键搭建」换成「管理我的网络」。
  // 控制台常驻，用户可能在别的标签完成配置：重新聚焦时再读一次。
  useEffect(() => {
    let alive = true
    const load = () => {
      void apiGet<{ ok: boolean; state?: { done?: boolean; serverIp?: string } }>('/api/relay/agent/setup-state')
        .then((reply) => {
          if (!alive) return
          setManaged(Boolean(reply.ok && reply.state && (reply.state.done || reply.state.serverIp)))
        })
        .catch(() => { /* 读不到状态就按没配过处理 */ })
    }
    load()
    const onVisible = () => { if (document.visibilityState !== 'hidden') load() }
    window.addEventListener('focus', load)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      alive = false
      window.removeEventListener('focus', load)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [])

  useEffect(() => () => window.clearTimeout(timer.current), [])

  const target = managed ? NETWORK_TARGET : SETUP_TARGET

  const openSetupPage = async () => {
    window.clearTimeout(timer.current)
    setCopied(false)
    if (window.parent !== window) {
      // 嵌在桌面壳里时 iframe 自己导航不会触发壳的 will-navigate，window.open 也被拒；
      // 先请父窗口开系统浏览器，没反应再给复制链接的弹窗兜底。
      requestPanelAction('open-browser', managed ? 'network' : 'setup-network')
      const url = await browserUrl(target)
      // 不能只靠 1.2s 时那一下 hasFocus：Windows / Linux 的新窗默认不抢焦点，
      // 浏览器明明开了也会误报。盯真实的失焦 / 页面隐藏事件，期间失焦过就算打开成功。
      let opened = document.visibilityState === 'hidden'
      const onAway = () => { opened = true }
      window.addEventListener('blur', onAway, { once: true })
      document.addEventListener('visibilitychange', onAway, { once: true })
      timer.current = window.setTimeout(() => {
        window.removeEventListener('blur', onAway)
        document.removeEventListener('visibilitychange', onAway)
        if (!opened) setFallbackUrl(url)
      }, 1200)
      return
    }
    // 独立浏览器里 window.open 可能被弹窗拦截，返回 null 时给一条能复制的地址，别让按钮点了没反应。
    const opened = window.open(panelApiUrl(target), '_blank', 'noreferrer')
    if (!opened) void browserUrl(target).then(setFallbackUrl)
  }

  const copyUrl = async () => {
    try {
      await navigator.clipboard.writeText(fallbackUrl)
      setCopied(true)
    } catch { /* 浏览器不给剪贴板权限时，文本框仍可手动复制 */ }
  }

  return (
    <>
      <button
        type="button"
        aria-label={managed ? '管理我的网络' : '一键搭建网络'}
        title={managed ? '管理我的网络' : '一键搭建网络'}
        onClick={() => { void openSetupPage() }}
        className="fixed bottom-5 end-5 z-30 inline-flex items-center gap-2 rounded-full border border-border bg-white px-4 py-2.5 text-sm font-medium text-black shadow-lg transition-colors duration-200 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
      >
        <NetworkIcon />
        {managed ? '管理我的网络' : '一键搭建网络'}
      </button>
      {fallbackUrl ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-6" onClick={() => setFallbackUrl('')}>
          <div className="w-full max-w-lg rounded-xl border border-border bg-background p-5 text-sm" onClick={(event) => event.stopPropagation()}>
            <p className="font-semibold text-foreground-strong">浏览器可能没有自动打开</p>
            <p className="mt-2 text-foreground-muted">复制下面地址，在自己的浏览器里打开：</p>
            <textarea className="mt-3 h-20 w-full rounded-md border border-border bg-background p-2 font-mono text-xs" readOnly value={fallbackUrl} onFocus={(event) => event.currentTarget.select()} />
            <div className="mt-4 flex justify-end gap-3">
              <button type="button" className="rounded-lg border border-border px-4 py-2" onClick={() => setFallbackUrl('')}>关闭</button>
              <button type="button" className="rounded-lg bg-primary px-4 py-2 text-primary-foreground" onClick={() => { void copyUrl() }}>{copied ? '已复制' : '复制地址'}</button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  )
}
