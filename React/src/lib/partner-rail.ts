// 2026-12-15：引导页第二步不显示右侧「赞助·合作」入口。
import { createContext, useContext, useEffect } from 'react'

/** 外壳提供的开关：页面用它决定右侧合作入口显不显示。 */
export const PartnerRailVisibilityContext = createContext<(visible: boolean) => void>(() => {})

/**
 * 页面用：这一屏要不要显示右侧合作入口；组件卸载时交还外壳，恢复显示。
 * 没有外壳的演示页拿到的是空函数，不影响。
 */
export function usePartnerRailVisibility(visible: boolean): void {
  const setVisible = useContext(PartnerRailVisibilityContext)
  useEffect(() => {
    setVisible(visible)
  }, [visible, setVisible])
  useEffect(() => () => setVisible(true), [setVisible])
}
