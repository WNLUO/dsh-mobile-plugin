// 2026-11-28：下载渠道按顺序随界面语言走，海外界面 GitHub 在前。
/**
 * 「下载 APP」按钮 + 它点开的渠道弹窗。
 * 入口用手机轮廓与下载箭头表达移动端下载，不依赖平台品牌标识。
 *
 * 按钮原来是一条直链，跳到官网首页再让人自己挑；现在点开就在面板里挑。弹窗按平台分组：
 * 安卓、苹果、鸿蒙三组，弹窗放宽后三列一行排开。分组理由是**平台不能选错**：安卓的
 * 包装不进 iPhone，鸿蒙也不走那两家的包，所以先报平台、再报渠道。组内顺序也不是随意的：
 * 分发平台那条与商店那条是绝大多数人要的，GitHub 与 TestFlight 是「想拿更早 / 更新的构建」
 * 才会走；鸿蒙目前只有邀请测试一条。
 *
 * 图标一律手写内联 SVG（Simple Icons 的 CC0 路径，Android / Apple / GitHub / HarmonyOS 四家）：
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
import { downloadChannels, type DownloadChannel } from '../lib/links.ts'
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
  if (channel.name === 'GitHub') return <GithubMark />
  if (channel.name === 'App Store') return <AppleMark />
  // TestFlight 也用苹果标：它是苹果自家的测试分发渠道，单画一颗纸飞机反而让人以为是别家。
  if (channel.name === 'TestFlight') return <AppleMark />
  if (channel.name === 'HarmonyOS') return <HarmonyMark />
  return <DownloadMark />
}

function platformGlyph(platform: string) {
  if (platform === 'android') return <AndroidMark />
  if (platform === 'harmony') return <HarmonyMark />
  return <AppleMark />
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
              <img src={appLogo} alt="" className="size-8 rounded-lg bg-white p-0.5" />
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
function AndroidMark() {
  return (
    <svg viewBox="0 0 24 24" className="size-3.5 stroke-0" fill="currentColor" aria-hidden="true">
      <path d="M17.523 15.3414c-.5511 0-.9993-.4486-.9993-.9997s.4483-.9993.9993-.9993c.5511 0 .9993.4483.9993.9993.0001.5511-.4482.9997-.9993.9997m-11.046 0c-.5511 0-.9993-.4486-.9993-.9997s.4482-.9993.9993-.9993c.551 0 .9993.4483.9993.9993 0 .5511-.4483.9997-.9993.9997m11.4045-6.02 1.9973-3.4592a.416.416 0 0 0-.1521-.5676.416.416 0 0 0-.5676.1521l-2.0223 3.503C15.5902 8.2439 13.8533 7.8508 12 7.8508s-3.5902.3931-5.1367 1.0989L4.841 5.4467a.4161.4161 0 0 0-.5677-.1521.4157.4157 0 0 0-.1521.5676l1.9973 3.4592C2.6889 11.1867.3432 14.6589 0 18.761h24c-.3435-4.1021-2.6892-7.5743-6.1185-9.4396" />
    </svg>
  )
}

/** Simple Icons 的 `apple`（CC0）。 */
function AppleMark() {
  return (
    <svg viewBox="0 0 24 24" className="size-4 stroke-0" fill="currentColor" aria-hidden="true">
      <path d="M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701" />
    </svg>
  )
}

/** Simple Icons 的 `github`（CC0）。 */
function GithubMark() {
  return (
    <svg viewBox="0 0 24 24" className="size-[18px] stroke-0" fill="currentColor" aria-hidden="true">
      <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
    </svg>
  )
}

/** Simple Icons 的 `harmonyos`（CC0），官网按钮与下拉里用的是同一份路径。 */
function HarmonyMark() {
  return (
    <svg viewBox="0 0 24 24" className="size-[18px] stroke-0" fill="currentColor" aria-hidden="true">
      <path d="M1.861 0H3.59v3.548h3.861V0H9.19v8.883H7.458V5.136H3.59v3.746H1.858Zm8.248 8.883ZM13.854 0h1.706l2.809 4.7h.1L21.278 0h1.719v8.883h-1.719v-4.38l.1-1.489h-.1l-2.334 3.983h-1.039l-2.347-3.983h-.1l.1 1.489v4.38h-1.706Zm4.702 21.648a4.082 4.082 0 0 1-1.154-.161 3.417 3.417 0 0 1-1.01-.484 3.5 3.5 0 0 1-.8-.782 3.817 3.817 0 0 1-.538-1.092l1.666-.62a2.411 2.411 0 0 0 .643 1.116 1.683 1.683 0 0 0 1.207.434 2.173 2.173 0 0 0 .524-.062 1.749 1.749 0 0 0 .459-.2 1.02 1.02 0 0 0 .328-.335.88.88 0 0 0 .118-.459 1.052 1.052 0 0 0-.092-.447 1.031 1.031 0 0 0-.315-.373 2.538 2.538 0 0 0-.564-.335 8.135 8.135 0 0 0-.852-.335l-.577-.2a4.753 4.753 0 0 1-.774-.335 3.44 3.44 0 0 1-.7-.509 2.662 2.662 0 0 1-.525-.695 2.093 2.093 0 0 1-.2-.918 2.248 2.248 0 0 1 .21-.968 2.433 2.433 0 0 1 .616-.794 2.87 2.87 0 0 1 .957-.533 3.726 3.726 0 0 1 1.246-.2 3.57 3.57 0 0 1 1.22.186 2.783 2.783 0 0 1 .879.459 2.468 2.468 0 0 1 .59.608 2.9 2.9 0 0 1 .328.633l-1.56.62a1.55 1.55 0 0 0-.485-.67 1.387 1.387 0 0 0-.944-.3 1.655 1.655 0 0 0-.957.261.754.754 0 0 0-.38.658.843.843 0 0 0 .367.682 4.232 4.232 0 0 0 1.167.534l.59.186a6.271 6.271 0 0 1 1.023.434 2.948 2.948 0 0 1 .8.57 2.191 2.191 0 0 1 .511.769 2.44 2.44 0 0 1 .183.98 2.317 2.317 0 0 1-.3 1.2 2.559 2.559 0 0 1-.747.819 3.361 3.361 0 0 1-1.036.484 4.184 4.184 0 0 1-1.128.161Zm-13.028 0a4.441 4.441 0 0 1-3.23-1.34 4.757 4.757 0 0 1-.956-1.476 4.912 4.912 0 0 1-.339-1.824 4.813 4.813 0 0 1 .339-1.811 4.569 4.569 0 0 1 .956-1.477 4.38 4.38 0 0 1 1.427-.992 4.5 4.5 0 0 1 1.8-.36 4.417 4.417 0 0 1 1.79.36 4.343 4.343 0 0 1 1.44.992 4.418 4.418 0 0 1 .944 1.477 4.67 4.67 0 0 1 .351 1.811 4.765 4.765 0 0 1-.351 1.824 4.589 4.589 0 0 1-.944 1.476 4.495 4.495 0 0 1-3.23 1.34Zm0-1.588a2.822 2.822 0 0 0 1.125-.223 2.761 2.761 0 0 0 .92-.621 2.723 2.723 0 0 0 .617-.955 3.321 3.321 0 0 0 .23-1.253 3.227 3.227 0 0 0-.23-1.24 2.7 2.7 0 0 0-.617-.968 2.759 2.759 0 0 0-.92-.62 2.821 2.821 0 0 0-1.125-.223 2.856 2.856 0 0 0-2.057.844 2.946 2.946 0 0 0-.617.968 3.388 3.388 0 0 0-.218 1.24 3.488 3.488 0 0 0 .218 1.253 2.972 2.972 0 0 0 .617.955 2.856 2.856 0 0 0 2.057.843Zm4.972 1.389Zm-8.269 1.039h6.5V24h-6.5Z" />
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

/** 分发平台那条不是某个品牌，用一颗「安装包 / 下载」的描边图标，跟着主题色走。 */
function DownloadMark() {
  return (
    <svg viewBox="0 0 24 24" className="size-[18px]" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 4v10" />
      <path d="m8 10.5 4 4 4-4" />
      <path d="M4 18.5h16" />
    </svg>
  )
}
