// 2026-12-26：面板页自己盯宿主产物 revision，热重载换了 index.html 就整页刷新，
//   不再只靠桌面客户端半边的 syncPanel（老 DSH 窗口里没有这条能力）。
/**
 * 热重载的最后一公里：让已经打开的内嵌控制台也能换上新页面。
 *
 * `reload-dev.mjs` 换掉的是 Node 侧实现与盘上的 `lib/panel/index.html`，而桌面窗口里
 * `lib/client.js` 是启动时注入、常驻不换的。老客户端半边没有 `syncPanel`，`keep: true`
 * 的 iframe 收起不销毁，于是热重载报了 ✔，用户看到的仍是旧页面（例如新加的底部留白不出现）。
 *
 * 这一层从**页面自己**兜底：每 5 秒读一次 `/api/relay/status` 的 `panelRevision`，
 * 发现与本次加载时的基准不同就带 `__dsh_rev` 整页刷新。客户端半边有 `syncPanel` 时
 * 它会先把 iframe 换成带 `__dsh_rev` 的新地址，本页基准就已是新 revision，不会重复刷。
 * 页面不可见（标签页后台 / 父窗收起）时不轮询，避免关掉窗口后还在后台折腾。
 */
import { useEffect } from 'react'

import { apiGet, type StatusView } from './api.ts'
import { pageVisible } from './embed-visibility.ts'

const POLL_MS = 5000
const REVISION_PARAM = '__dsh_rev'

/** 当前页面地址上已经钉住的产物 revision（客户端半边重开 iframe 时会带上）。 */
export function urlRevision(): number | null {
  try {
    const raw = new URL(window.location.href).searchParams.get(REVISION_PARAM)
    const value = Number(raw)
    return raw && Number.isFinite(value) && value > 0 ? value : null
  } catch {
    return null
  }
}

/** 纯判据：拿到宿主 revision 之后要不要刷新页面，以及新的基准值。 */
export function shouldReloadPanel(
  baseline: number | null,
  incoming: unknown,
): { baseline: number | null; reload: boolean } {
  const revision = Number(incoming)
  if (!Number.isFinite(revision) || revision <= 0) return { baseline, reload: false }
  if (baseline === null) return { baseline: revision, reload: false }
  return { baseline, reload: revision !== baseline }
}

/** 挂在 `Shell` 上，引导页与主页共用这一份。 */
export function usePanelRevisionWatch() {
  useEffect(() => {
    let baseline = urlRevision()
    let alive = true
    const tick = async () => {
      if (!alive || !pageVisible()) return
      try {
        const status = await apiGet<StatusView>('/api/relay/status')
        if (!alive || !pageVisible()) return
        const verdict = shouldReloadPanel(baseline, status?.panelRevision)
        baseline = verdict.baseline
        if (!verdict.reload) return
        const url = new URL(window.location.href)
        url.searchParams.set(REVISION_PARAM, String(status?.panelRevision))
        window.location.replace(url.href)
      } catch {
        // 状态一时读不到就等下一拍，绝不因为网络抖动把页面刷掉。
      }
    }
    void tick()
    const timer = window.setInterval(() => { void tick() }, POLL_MS)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [])
}
