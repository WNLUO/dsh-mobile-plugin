// 2026-12-10：删掉信息管理标签，收件文件区域一并下线；语音输入并进标签栏，成为第四个标签。
// 2026-12-10：控制台顶部栏下方加一排左对齐标签，line 样式自带滑动指示条。
/**
 * 控制台顶栏下方的四个标签：控制台 / 网络配置 / 赞助合作 / 语音输入。
 *
 * 用 Appica 的 `Tabs`（line 变体）：它自带一条会平滑滑到当前标签下方的指示条
 * （`transition-[translate,width]`），点击切换时那条线自己滑过去，正是要的「滑到对应位置」动效，
 * 不必自己算位置。标签栏左对齐、不撑满整行（`TabsList` 默认 `w-fit`）。
 *
 * 受控组件：当前标签由外层 Console 用 state 管。刻意不写进地址栏 —— 那一层 hash 已经是
 * 网络子页（voice / network/global）在用，再塞一层容易互相踩；主页刷新回到「控制台」是合理的默认。
 * 这里只负责显示与把点击报上去，内容区由外层按当前标签渲染。
 */
import { Tabs, TabsList, TabsTrigger } from '@appica/ui-react/tabs'

import { t } from '../lib/i18n/index.ts'

/** 控制台主页顶栏下方的四个标签，兼作 Console 的 tab 状态。 */
export type ConsoleTab = 'console' | 'network' | 'partner' | 'voice'

const TAB_KEYS: Record<ConsoleTab, string> = {
  console: 'panel.tabs.console',
  network: 'panel.tabs.network',
  partner: 'panel.tabs.partner',
  voice: 'panel.voice.entry',
}

export function ConsoleTabs({ value, onValueChange }: { value: ConsoleTab; onValueChange: (next: ConsoleTab) => void }) {
  return (
    <Tabs
      variant="line"
      size="md"
      value={value}
      onValueChange={(next) => onValueChange(next as ConsoleTab)}
      className="-mx-1 gap-0"
    >
      <TabsList className="justify-start">{Object.keys(TAB_KEYS).map((key) => (
        <TabsTrigger key={key} value={key}>
          {t(TAB_KEYS[key as ConsoleTab])}
        </TabsTrigger>
      ))}</TabsList>
    </Tabs>
  )
}
