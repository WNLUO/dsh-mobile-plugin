// 2026-12-26：外壳挂面板 revision 自刷新，老客户端半边下热重载也能把内嵌窗换新。
// 2026-12-15：引导页不显示「一键搭建网络」悬浮按钮，过完引导再出现。
// 2026-12-15：引导页整页不显示右侧赞助合作入口；一键搭建网络改成右下角悬浮入口；一键搭建网络页不挂全局公告、赞助入口和 AI 网络排查悬浮按钮。
/**
 * 2026-12-03：撤掉群码入口，顶栏这一排只剩 Star 与赞助两颗。
 * 面板的页面外壳：把「引导页 / 主页」和右上角那组按钮放在一起，**两个入口共用这一份**。
 *
 * 两条理由：
 *  1. **同一处按钮**：语言与日夜切换不属于任何一屏，引导页和进插件后的主页都得看得见、
 *     而且必须落在同一个位置（用户 2026-10-26 要求）。所以它们不挂在 `App` / `Onboarding`
 *     里，而是挂在这一层。
 *  2. **切语言要整页重绘**：页面里所有文案都是渲染时 `t()` 查出来的，没有任何一份缓存，
 *     所以只要这一层订阅到语言变了、往下重渲一次就够。⚠️ 订阅必须写在**造 `<Root />`
 *     的那个组件里**：如果把重绘想成「父组件重渲染、子元素是同一个对象」，React 会因为
 *     元素引用没变而整棵子树跳过，语言就换不动了。
 *
 * 两个入口（`main.tsx` 与 `demo/main.tsx`）都渲染这一个组件，别各写一份。
 */
// 2026-12-04：右侧合作推广入口（刘海 + 合作面板）挂这一层，两页共用。
// 2026-12-15：一键搭建页整页中文，读屏语种固定简体中文，不再跟面板语言走。
import { useEffect, useState } from 'react'

import { AiDiagnosisFab } from './components/AiDiagnosisFab.tsx'
import { AISetupLaunch } from './components/AISetupLaunch.tsx'
import { PartnerRail } from './components/PartnerRail.tsx'
import { t } from './lib/i18n/index.ts'
import { usePanelLanguage } from './lib/i18n/use-language.ts'
import { watchEmbedVisibility } from './lib/embed-visibility.ts'
import { PartnerRailVisibilityContext } from './lib/partner-rail.ts'
import { usePanelRevisionWatch } from './lib/panel-revision.ts'
import { watchShellTheme } from './lib/shell-theme.ts'
import { Root } from './Root.tsx'

export function Shell() {
  const path = window.location.pathname.replace(/\/+$/, '')
  const quietPage = path.endsWith('/setup-network') || path.endsWith('/network')
  const [partnerRailVisible, setPartnerRailVisible] = useState(true)
  // 订阅语言状态：换语言时这一层重渲，下面的页面跟着整棵重绘。
  const language = usePanelLanguage()
  // 浏览器标签页上那行字与 `<html lang>` 也归语言管：标题写死在 HTML 里的话，切到英文
  // 标签页还叫中文；`lang` 不对，读屏软件会按中文的调读德语，断词和朗读都是错的。
  // 只改这两处，版式一个像素都不动。
  useEffect(() => {
    if (typeof document === 'undefined') return
    document.documentElement.lang = quietPage ? 'zh-Hans' : language
    document.title = t('panel.shell.title')
  }, [language, quietPage])
  // 面板的每一条地址（含录屏用的 demo）都走控制台这一版：配色跟 DSH 走，语言 / 日夜用页面
  // 顶栏自带那一组。外壳不再另挂一组悬浮按钮 —— 否则引导页顶栏那组会和这一组在右上角叠成
  // 两套、日夜互相覆盖（录屏时最明显）。Star / 赞助两颗早进了控制台顶栏，也不由外壳挂。
  const consolePage = true

  // 控制台那一窗的日夜**跟着 DSH 走**（同源父窗口的 `data-ds-dark-theme`），
  // 单独在浏览器里打开就跟随系统。别的页不接：那几页有自己的日夜按钮，两套一起写
  // `<html>` 上的 class 会互相打架。见 `lib/shell-theme.ts`。
  useEffect(() => {
    if (!consolePage) return undefined
    return watchShellTheme()
  }, [consolePage])

  // 被嵌在 DSH 那一窗里时，收起后父窗口会让这一页「停下来」（见 `lib/embed-visibility.ts`）：
  // 那一窗收起不销毁，页内轮询得跟着停，用户才会感到「关掉就恢复」。
  useEffect(() => watchEmbedVisibility(), [])
  // 热重载换了面板产物就整页刷新，兜住老客户端半边不会重开 iframe 的情况。
  usePanelRevisionWatch()

  return (
    <PartnerRailVisibilityContext.Provider value={setPartnerRailVisible}>
      <Root />
      {!quietPage && (
        <>
          {/* 全局 AI 问诊入口：引导页和主页共用这一层，所以两页都在（2026-11-24 用户要求）。 */}
          <AiDiagnosisFab />
          {/* 一键搭建网络：跟 AI 问诊同层，落在右下角。没过引导的用户最需要它，
              所以不再跟合作入口共用一个开关（2026-12-15 全流程修复），只受 quietPage 限制。 */}
          <AISetupLaunch />
          {/* 右侧合作推广入口：竖排刘海 + 点开的合作平台面板，主页显示，引导页通过开关隐藏。 */}
          {partnerRailVisible ? <PartnerRail /> : null}
        </>
      )}
      {/* Star / 赞助两颗 2026-11-17 挪进了顶栏左侧（Console 的 header 里），
          不再由外壳全局悬浮挂载；语言与日夜也由各页顶栏自己挂。 */}
    </PartnerRailVisibilityContext.Provider>
  )
}
