// 2026-12-15：一键搭建网络入口：只打开引导页，对话由引导页启动时自动创建。
// 2026-12-15：改成右下角悬浮胶囊，样式与左下角的 AI 网络排查一致。
// 2026-12-15：桌面壳里 window.open 和 iframe 自导航都到不了系统浏览器，交给父窗口开。

import { requestPanelAction } from './PanelWindowActions.tsx'

/** dev 走 Vite 自己的预览路由，正式面板走宿主吐同一份 HTML 的那条路由。 */
const TARGET = import.meta.env.DEV ? '/setup-network' : '/api/relay/panel/setup-network'

function openSetupPage() {
  const href = new URL(TARGET, window.location.href).href
  // 嵌在桌面壳里时 iframe 自己导航不会触发壳的 will-navigate，window.open 也被拒；
  // 请父窗口按白名单页名开系统浏览器，地址由父窗口从宿主给的 http(s) 根拼出来。
  if (window.parent !== window) {
    requestPanelAction('open-browser', 'setup-network')
    return
  }
  window.open(href, '_blank', 'noreferrer')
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
  return (
    <button
      type="button"
      aria-label="一键搭建网络"
      title="一键搭建网络"
      onClick={openSetupPage}
      className="fixed bottom-5 end-5 z-30 inline-flex items-center gap-2 rounded-full border border-border bg-white px-4 py-2.5 text-sm font-medium text-black shadow-lg transition-colors duration-200 hover:text-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
    >
      <NetworkIcon />
      一键搭建网络
    </button>
  )
}
