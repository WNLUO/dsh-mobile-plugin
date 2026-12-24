// 2026-12-21：刷新二维码时把「打开弹窗后新出现的可用项」并回勾选；手动取消的项不补回。
/**
 * 放大弹窗的勾选与「这台机器此刻有哪些入口」对齐。
 *
 * 打开弹窗那一刻记下 offered；之后 available 里冒出来的新项（例如用户刚填好的 TCP 直连）
 * 并进当前勾选，让「刷新」取到的码包含它。只在 available 里、却不在 offered 里的项才算新项——
 * 用户手动取消过的项始终在 offered 里，不会被重新勾上。
 *
 * 没有新项时返回 null，调用方据此不发多余请求。
 */
export function mergeAppearedQrKeys<T extends string>(
  current: readonly T[],
  offered: readonly T[],
  available: readonly T[],
): T[] | null {
  const appeared = available.filter((key) => !offered.includes(key))
  if (appeared.length === 0) return null
  return [...current, ...appeared.filter((key) => !current.includes(key))]
}
