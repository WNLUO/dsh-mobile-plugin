/**
 * 2026-12-03：撤掉群码入口，顶栏这一排只剩 Star 与赞助两颗。
 * 演示版的入口：与正式入口（`src/main.tsx`）逐行对应，唯一多出来的一件事是**先把假宿主装上**。
 *
 * 顺序不能反：`installDemoHost()` 必须在任何模块发出第一个请求之前跑完，所以它放在
 * 全部 import 之后的第一句（ESM 的 import 只做模块求值，真正的请求都发生在 React 挂载之后）。
 * 这一页只由开发服务器加载（`React/demo.html`），正式产物不含它。
 * 2026-12-03：全局公告弹窗挂这一层，与正式入口共用一份，进页面即弹。
 */
import { ToastProvider, Toaster } from '@appica/ui-react/toast'
import { StrictMode, useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import '../index.css'
import { Console } from '../Console.tsx'
import { Im } from '../Im.tsx'
import { Onboarding } from '../Onboarding.tsx'
import { Shell } from '../Shell.tsx'
import { NoticeDialog } from '../components/NoticeDialog.tsx'
import { usePanelLanguage } from '../lib/i18n/use-language.ts'
import { watchShellTheme } from '../lib/shell-theme.ts'
import { installDemoHost } from './host.ts'
import { StatusPreview } from './StatusPreview.tsx'

installDemoHost()

const sceneName = new URLSearchParams(window.location.search).get('scene')

/**
 * `?scene=status` 是「这块怎么留」的对照稿（见 `StatusPreview.tsx`）：它不画引导页，
 * 只把同一块内容的几种留法并排摆出来，数据也是本地写死的，所以跟 `Shell` 二选一。
 *
 * `?scene=console` / `?scene=onboarding` 是给控制台那一窗看的对照：两者都**绕开 `/console`
 * 那条地址**（演示页的地址是 `/demo.html`，按后缀分不到控制台），直接把组件摆上来：
 *   - `onboarding`：新用户第一次装的样子（假宿主初始状态就是「还没配过」）；
 *   - `console`：配过之后点手机图标进来的样子，数据与真机同形（假宿主 `?scene=settings` 那份）。
 *   - `bare`：远程开着、却一条线路都没配的样子。
 */
const scene = sceneName

function Scene() {
  if (scene === 'status') return <StatusPreview />
  if (scene === 'onboarding') return <OnboardingScene />
  // IM 机器人配置页：独立一屏，与 Root 里那一条同组件，走同一套 i18n / 主题。
  if (scene === 'im') return <ImScene />
  // 控制台那一幕要连**主题跟随**一起画：外壳在正式页里负责这件事（见 `Shell.tsx`），
  // 而演示版绕过了外壳直接渲染组件，所以自己补上 —— 否则日夜按钮「按了会变、刷新又回去」。
  // Star / 赞助两颗 2026-11-17 已进 Console 顶栏，这里不再单独挂。
  if (scene === 'console' || scene === 'bare') return <ConsoleScene />
  return <Shell />
}

/**
 * 引导页那一幕：走完四步（或中间直接跳过）之后留在演示页里看控制台，
 * 不跳去正式页 —— 那边没有假宿主，会去连真宿主。
 */
function OnboardingScene() {
  const [entered, setEntered] = useState(false)
  if (entered) return <ConsoleScene />
  return <Onboarding onDone={() => setEntered(true)} />
}

/** 控制台那一幕：与 `Shell` 里那件事逐条对应（跟随主题）。 */
function ConsoleScene() {
  useEffect(() => watchShellTheme(), [])
  return <Console />
}

/** IM 配置页那一幕：与 Root 的 `/im` 用同一个组件，演示页绕过外壳自己补主题跟随。 */
function ImScene() {
  useEffect(() => watchShellTheme(), [])
  return <Im />
}

/**
 * 演示页的主题与正式页一致：**跟着 DSH 父窗口 / 系统走**，由 `lib/shell-theme.ts` 写到
 * `<html>` 上，不挂 Appica 的 `ThemeProvider`（它会自己写 light/dark，跟这套互相覆盖 ——
 * 那正是「日夜切了却只变一半」的来源）。引导页顶栏那颗日夜按钮拧的就是这一套。
 *
 * 语言要在这里订阅一次：演示页绕过外壳直接摆组件的那几幕，没有 `Shell` 帮着重绘，切语言
 * 时得靠这一层重渲，整页文案才跟着换。
 */
function Demo() {
  usePanelLanguage()
  useEffect(() => watchShellTheme(), [])
  return (
    <>
      <Scene />
      <NoticeDialog />
      <Toaster position="top-right" />
    </>
  )
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ToastProvider>
      <Demo />
    </ToastProvider>
  </StrictMode>,
)
