// 2026-12-15：引导页第一页改用官网同款三端下载入口（DownloadPlatformLinks）。
// 2026-12-14：安卓只留官网下载页一条，GitHub 渠道卡与它的图标一并删掉。
// 2026-12-11：移除 iOS TestFlight 渠道卡及其苹果标分支。
// 2026-12-10：顶栏那颗的文案由「下载 APP」收成 APP，靠图标表达下载。
// 2026-12-07：安卓下载渠道设在国内平台与 GitHub 两个入口。
/**
 * 「下载 APP」按钮 + 它点开的渠道弹窗。
 * 入口用手机轮廓与下载箭头表达移动端下载，不依赖平台品牌标识。
 *
 * 按钮原来是一条直链，跳到官网首页再让人自己挑；现在点开就在面板里挑。弹窗按平台分组：
 * 安卓、苹果、鸿蒙三组，弹窗放宽后三列一行排开。分组理由是**平台不能选错**：安卓的
 * 包装不进 iPhone，鸿蒙也不走那两家的包，所以先报平台、再报来源。三个平台各只有一个
 * 入口：安卓到官网下载页（线路由那页自己测），苹果到 App Store，鸿蒙到应用市场邀请测试。
 * 2026-12-11 移除 iOS TestFlight 渠道，2026-12-14 安卓收起 GitHub 直链。
 *
 * 图标一律手写内联 SVG（Android / Apple / GitHub 用 Simple Icons 的 CC0 路径，鸿蒙用华为花瓣标）：
 * 插件产物是单文件内联，引不到仓外资源，也不值得为一个标多带一个图标库。App 自己的
 * logo 是 `assets/ai-hub-logo.png`（从官网那份 1254px 缩到 128px，`inline.mjs` 会把它
 * 连同图片一起塞进单文件）。
 *
 * 链接与分组都在 `lib/links.ts` 的 `DOWNLOAD_CHANNELS`：引导页与配对卡两处渲染的是
 * 同一个组件，各写一份必然只改掉其中一处。
 */
import { Button } from '@appica/ui-react/button'
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@appica/ui-react/dialog'
import { useRef, useState } from 'react'

import appLogo from '../assets/ai-hub-logo.png'
import appLogoDark from '../assets/ai-hub-logo-dark.png'
import { downloadChannels, type DownloadChannel, type DownloadPlatform } from '../lib/links.ts'
import { t } from '../lib/i18n/index.ts'
import { usePanelLanguage } from '../lib/i18n/use-language.ts'

type Props = {
  /** 对齐旁边那排按钮的尺寸；引导页底部那一排是默认的 md，标题栏里用 sm。 */
  size?: 'sm' | 'md' | 'lg'
  /** 标题栏里当文字按钮用（ghost），引导页仍用默认的 outline。 */
  variant?: 'outline' | 'ghost'
  className?: string
}

/** 图标按着渠道的 `name` 取：渠道表里只放链接与文案，图形留在这里。 */
function channelGlyph(channel: DownloadChannel) {
  if (channel.name === 'App Store') return <AppleMark />
  if (channel.name === 'HarmonyOS') return <HarmonyMark />
  return <DownloadMark />
}

function platformGlyph(platform: string, className?: string) {
  if (platform === 'android') return <AndroidMark className={className} />
  if (platform === 'harmony') return <HarmonyMark className={className} />
  return <AppleMark className={className} />
}

/** 渠道卡：图标在左，名字与那句说明在右；整张卡是一个外链，点哪都能开。 */
function ChannelCard({ channel }: { channel: DownloadChannel }) {
  return (
    <a
      className="flex items-center gap-3 rounded-lg border border-border-muted px-3 py-2.5 transition-colors hover:bg-background-muted"
      href={channel.url}
      target="_blank"
      rel="noreferrer noopener"
    >
      <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-background-muted text-foreground">
        {channelGlyph(channel)}
      </span>
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="text-sm text-foreground-intense">{channel.name ?? (channel.nameKey ? t(channel.nameKey) : '')}</span>
        {/* 一行搞定：第二行那句是「这条渠道是什么」，换行会把卡片撑高一截、几张卡高度还参差。 */}
        <span className="truncate text-xs text-foreground-muted">{t(channel.hintKey)}</span>
      </span>
    </a>
  )
}

/**
 * 渠道网格：三列按平台分（安卓 / 苹果 / 鸿蒙），一行排开；窄屏叠成一列。
 *
 * 引导页右栏与「下载 APP」弹窗渲染的是同一份 —— 各写一份必然只改掉其中一处。
 * 这里是纯内容，不带弹窗外壳，谁要摆就直接摆。
 */
export function DownloadChannelsGrid() {
  const language = usePanelLanguage()
  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
      {downloadChannels(language).map((group) => (
        <div key={group.platform} className="flex flex-col gap-2">
          <div className="flex items-center justify-center gap-1.5 pb-0.5 text-xs text-foreground-muted">
            {platformGlyph(group.platform)}
            <span>{t(group.platform === 'android' ? 'panel.links.android' : group.platform === 'harmony' ? 'panel.links.harmony' : 'panel.links.apple')}</span>
          </div>
          {group.channels.map((channel) => (
            <ChannelCard key={channel.url} channel={channel} />
          ))}
        </div>
      ))}
    </div>
  )
}

const PLATFORM_LABEL_KEYS: Record<DownloadPlatform, string> = {
  android: 'panel.download.android',
  apple: 'panel.download.ios',
  harmony: 'panel.download.harmony',
}

/**
 * 引导页第一页用的官网同款三端下载入口：安卓 / iOS / 鸿蒙各一个链接，图标在左、文字在右。
 * 样式照官网首屏那排下载按钮（透明底、品牌色文字、高 56、最小宽 220、窄屏收窄），
 * 不再按平台分标题和渠道卡。
 */
export function DownloadPlatformLinks() {
  const language = usePanelLanguage()
  return (
    <div className="flex flex-wrap items-center justify-center gap-3 max-[430px]:gap-2">
      {downloadChannels(language).map((group) => {
        const channel = group.channels[0]
        return (
          <a
            key={group.platform}
            href={channel.url}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex h-14 min-w-[220px] items-center justify-center rounded-xl px-6 py-4 text-base font-medium leading-6 whitespace-pre text-[#6841ea] no-underline transition-all duration-200 ease-in-out max-[780px]:min-w-0 max-[430px]:h-11 max-[430px]:px-4 max-[430px]:py-1 max-[430px]:text-sm max-[430px]:leading-[22px] dark:text-[#9880f8]"
          >
            <span className="mr-1.5 flex size-6 shrink-0 items-center justify-center">
              {platformGlyph(group.platform, 'size-6 shrink-0 fill-[#20262e] dark:fill-[#f3f3f4]')}
            </span>
            {t(PLATFORM_LABEL_KEYS[group.platform])}
          </a>
        )
      })}
    </div>
  )
}

export function DownloadAppButton({ size = 'md', variant = 'outline', className }: Props) {
  const [open, setOpen] = useState(false)
  /** 落焦目标：弹窗容器自己，不是第一张渠道卡 —— 一打开就给第一张描上焦点环，像是已经选中了。 */
  const dialogRef = useRef<HTMLDivElement | null>(null)

  return (
    <>
      <Button variant={variant} size={size} className={className} onClick={() => setOpen(true)}>
        <MobileDownloadMark />
        {t('panel.download.open')}
      </Button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-4xl" closeLabel={t('panel.common.close')} initialFocus={dialogRef}>
          <DialogHeader>
            {/*
              标题必须能折行、必须让出右上角关闭按钮的位置：库给标题的是一行（`clip`），
              德语的「AI-HUB herunterladen」在 390 宽下会正好压在关闭按钮上（实测重叠 8px），
              日语也只剩 1px。`pr-8` 是给那颗按钮留的落脚点。
            */}
            <DialogTitle className="flex flex-wrap items-center gap-2.5 pr-8">
              {/* 两张图只在字形颜色上不同（黑字 / 白字），底色跟着面板主题走：白底那张进暗色就是一块白方块。 */}
              <img src={appLogo} alt="" className="size-8 rounded-lg bg-white p-0.5 dark:hidden" />
              <img src={appLogoDark} alt="" className="hidden size-8 rounded-lg bg-[#20262e] p-0.5 dark:block" />
              <span className="min-w-0 break-words">{t('panel.download.title')}</span>
            </DialogTitle>
          </DialogHeader>

          {/* 三列按平台分，窄屏（面板被夹在侧栏里时）自己叠成一列。 */}
          <div ref={dialogRef} tabIndex={-1} className="outline-none">
            <DialogBody>
              <DownloadChannelsGrid />
            </DialogBody>
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}

/** Simple Icons 的 `android`（CC0）。实心标，靠 `fill` 上色，别加描边。 */
function AndroidMark({ className = 'size-3.5 stroke-0' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden="true">
      <path d="M17.523 15.3414c-.5511 0-.9993-.4486-.9993-.9997s.4483-.9993.9993-.9993c.5511 0 .9993.4483.9993.9993.0001.5511-.4482.9997-.9993.9997m-11.046 0c-.5511 0-.9993-.4486-.9993-.9997s.4482-.9993.9993-.9993c.551 0 .9993.4483.9993.9993 0 .5511-.4483.9997-.9993.9997m11.4045-6.02 1.9973-3.4592a.416.416 0 0 0-.1521-.5676.416.416 0 0 0-.5676.1521l-2.0223 3.503C15.5902 8.2439 13.8533 7.8508 12 7.8508s-3.5902.3931-5.1367 1.0989L4.841 5.4467a.4161.4161 0 0 0-.5677-.1521.4157.4157 0 0 0-.1521.5676l1.9973 3.4592C2.6889 11.1867.3432 14.6589 0 18.761h24c-.3435-4.1021-2.6892-7.5743-6.1185-9.4396" />
    </svg>
  )
}

/** Simple Icons 的 `apple`（CC0）。 */
function AppleMark({ className = 'size-4 stroke-0' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden="true">
      <path d="M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701" />
    </svg>
  )
}

/** 华为花瓣标（项目里已有的 `huawei-color.svg`），官网按钮与下拉里用的是同一份路径。 */
function HarmonyMark({ className = 'size-[18px] stroke-0' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden="true">
      <path fill="#C7000B" d="M10.341 17.042s.062-.061 0-.061C7.516 10.902 3.646 6.22 3.646 6.22S1.557 8.168 1.68 10.174c.061 1.52 1.228 2.37 1.228 2.37 1.843 1.763 6.266 4.012 7.31 4.499h.123zm-.737 1.52c0-.061-.123-.061-.123-.061l-7.371.243c.798 1.398 2.15 2.492 3.563 2.188.983-.243 3.194-1.763 3.87-2.25.123-.12.061-.12.061-.12zm.123-.67c.062-.06 0-.12 0-.12C6.471 15.581.206 12.3.206 12.3c-.553 1.763.184 3.161.184 3.161.798 1.702 2.334 2.189 2.334 2.189.676.303 1.413.303 1.413.303h5.529c.061 0 .061-.06.061-.06zm.492-14.831c-.308 0-1.168.243-1.168.243-1.965.486-2.395 2.249-2.395 2.249-.369 1.094 0 2.31 0 2.31.675 2.857 3.87 7.598 4.545 8.57l.062.062c.061 0 .061-.061.061-.061C12.43 5.796 10.22 3.06 10.22 3.06zm2.457 13.373c.061 0 .123-.061.123-.061.737-1.033 3.87-5.714 4.545-8.57 0 0 .369-1.399 0-2.31 0 0-.491-1.764-2.457-2.25 0 0-.553-.121-1.167-.243 0 0-2.211 2.796-1.106 13.312 0 .122.062.122.062.122zm1.72 2.067s-.062 0-.062.06v.122c.738.486 2.826 2.006 3.87 2.249 0 0 1.905.669 3.563-2.188l-7.371-.243zm9.398-6.261s-6.265 3.343-9.521 5.531c0 0-.062.06-.062.122 0 0 0 .06.062.06h5.651s.553 0 1.29-.303c0 0 1.536-.487 2.396-2.25 0-.06.737-1.458.184-3.16zM13.66 17.042s.061.06.122 0c1.045-.547 5.468-2.736 7.31-4.499 0 0 1.168-.911 1.23-2.37.122-2.067-1.967-3.951-1.967-3.951s-3.87 4.559-6.695 10.698c0 0-.062.06 0 .122z" />
    </svg>
  )
}

/** 下载入口用通用的手机与向下箭头，尺寸与顶栏相邻图标一致。 */
function MobileDownloadMark() {
  return (
    <svg viewBox="0 0 24 24" className="size-[18px]" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="5" y="2" width="14" height="20" rx="2.5" />
      <path d="M12 6v9m-3-3 3 3 3-3M10 19h4" />
    </svg>
  )
}

/** 安卓那条没有品牌标，用一颗「安装包 / 下载」的描边图标，跟着主题色走。 */
function DownloadMark() {
  return (
    <svg viewBox="0 0 24 24" className="size-[18px]" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 4v10" />
      <path d="m8 10.5 4 4 4-4" />
      <path d="M4 18.5h16" />
    </svg>
  )
}
