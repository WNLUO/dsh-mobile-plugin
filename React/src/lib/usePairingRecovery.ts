// 2026-12-26：内嵌控制台收起后不销毁，重开与状态/配对码错开时补取当前二维码，不留无报错的转圈。
import { useEffect, useRef } from 'react'
import { pageVisible } from './embed-visibility.ts'
import { t } from './i18n/index.ts'
import type { PairingInfo, StatusView } from './api.ts'

/**
 * 二维码快照的可见性恢复与错开自愈。
 *
 * 内嵌窗收起时不销毁（见 `lib/client.js` 的 hide），首拍取码若正好撞上宿主/网关没就绪，
 * 重开时挂载那一次 600ms 的取码不会再跑，卡片会一直停在「还没取到二维码」。父窗口可见性
 * 一变，`embed-visibility` 会补发 `visibilitychange`，这里在重新可见且没有当前可用码时补取一发
 * （只在事件上来一次，不做轮询）。
 *
 * 状态与配对码错开时只重取 pairing 会在两份快照错开时无限循环；同时补读 status，并且依赖按
 * 配对码字符串而不是 pairing 对象身份，打破循环。确实还没自愈时给出可重试的错误占位，
 * 绝不留一个既没码也没报错的死转圈。
 */
export function usePairingRecovery({
  status,
  pairing,
  pairingError,
  loadStatus,
  loadPairing,
}: {
  status: StatusView | null
  pairing: PairingInfo | null
  pairingError: string
  loadStatus: () => Promise<void>
  loadPairing: () => Promise<void>
}): string {
  const statusRef = useRef(status)
  statusRef.current = status
  const pairingRef = useRef(pairing)
  pairingRef.current = pairing

  useEffect(() => {
    const onVisible = () => {
      if (!pageVisible()) return
      const current = statusRef.current
      const last = pairingRef.current
      if (current?.enabled && (!last?.svg || (current.pairingCode && last.pairingCode !== current.pairingCode))) {
        void loadPairing()
      }
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [loadPairing])

  useEffect(() => {
    if (!status?.enabled || !pairing) return
    if (status.pairingCode && pairing.pairingCode !== status.pairingCode) {
      void loadStatus()
      void loadPairing()
    }
  }, [status?.pairingCode, status?.enabled, pairing?.pairingCode, loadPairing, loadStatus])

  return pairingError || (pairing && status?.pairingCode && pairing.pairingCode !== status.pairingCode
    ? t('panel.pairing.qrFailed')
    : '')
}
