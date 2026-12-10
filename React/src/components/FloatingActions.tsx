/**
 * 2026-12-10：下载 APP 也并进这个胶囊，胶囊里三颗按钮、两颗之间各一条细线。
 * 2026-12-09：Star 与赞助并进同一个胶囊（中间一条细线），不再各自散着。
 * 2026-12-09：这排自己不再换行（原先 `flex-wrap`），窄屏时整排跟着顶栏换行；
 * 自己拆过一次，结果是版本徽标卡在上下两行中间、看着像错位。
 * 2026-12-04：合作推广入口改为右侧刘海面板，顶栏这一排不再挂「合作渠道」。
 * 顶栏左侧那排附属按钮：给个 Star / 赞助 / 下载 APP。
 *
 * **只有一份实现**（2026-11-13 抽出，2026-11-17 从悬浮改顶栏）：外壳 `Shell` 与控制台
 * 演示场景都要挂它，各写一遍必然两处各摆一个坐标、迟早错开。顺序从左到右是
 * Star → 赞助 → 下载 APP。合作推广入口走右侧 `PartnerRail`，不在这里重复。
 *
 * 原先是贴页面左下角的悬浮胶囊（`fixed start-5 bottom-4`）；2026-11-17 用户要求挪进
 * 控制台顶栏、挨着左侧那组设备信息，于是改成**横排的一组**：去掉 `fixed` 与悬浮阴影，
 * 由调用方把它放进顶栏的 flex 行里。`compact` 仍决定按钮尺寸（sm / lg）。
 *
 * 2026-11-20 用户要求：「下载 APP」跟着这一组走；2026-12-10 一并进胶囊。
 */
import { DownloadAppButton } from './DownloadAppButton.tsx'
import { SponsorButton } from './SponsorButton.tsx'
import { StarButton } from './StarButton.tsx'

type Props = {
  /** 小一号（控制台那一窗）。 */
  compact?: boolean
}

export function FloatingActions({ compact = false }: Props) {
  return (
    <div className="flex shrink-0 items-center gap-1.5">
      {/* 三颗 ghost 按钮并进同一个胶囊，两两之间一条细线，看着是一组、不再像散件。 */}
      <div className="flex items-center overflow-hidden rounded-full border border-border-muted bg-background-muted">
        <StarButton compact={compact} />
        <span className="h-4 w-px shrink-0 bg-border" aria-hidden="true" />
        <SponsorButton compact={compact} />
        <span className="h-4 w-px shrink-0 bg-border" aria-hidden="true" />
        <DownloadAppButton size="sm" variant="ghost" className="px-2" />
      </div>
    </div>
  )
}
