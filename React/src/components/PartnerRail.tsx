// 2026-12-10：拆掉卡片外框（用户要求去掉弧形容器），内容直接铺在页面上。
// 2026-12-10：赞助合作从侧边刘海弹窗改成独立标签页（PartnerPage）；顶栏那颗 ModelGo 缩略入口保留。
// 2026-12-09：合作面板首位加 ModelGo 卡（logo + 一句卖点 + 主按钮）；两家卡上的折扣标签一并撤掉。
// 2026-12-05：合作入口只对中文用户有意义，非中文界面不渲染。
// 2026-12-05：合作方名称与折扣标签改走字典，十一门语言不再钉死中文。
// 2026-12-04：合作方对外名称补上「 AI」。
// 2026-12-04：面板标题统一为赞助合作，右上角加企业微信咨询入口弹窗。
/**
 * 赞助合作独立页 + 顶栏 ModelGo 缩略入口。
 *
 * 2026-12-10 用户要求：原先贴右边缘、点开在侧边弹面板的「赞助·合作」刘海去掉，内容改成一个
 * 独立标签页（`PartnerPage`），跟控制台/网络配置/信息管理并排。卡片、咨询弹窗一字不改搬过来：
 * 面板标题叫「赞助合作」，不硬分「合作平台 / 赞助平台」两栏（眼下只有两家，分了反而空一块）。
 * 每张卡片 logo 在最左，整张卡是一个邀请链接。
 *
 * 面板右上角是咨询入口：点开弹窗展示企业微信二维码，供想谈合作的人扫码。二维码是裁剪后的
 * 方图（220px），弹窗里限定显示宽度，原图再大也不会撑破版面；图随单文件产物内联。
 *
 * 推广入口集中在合作页里：ModelGo 是曝光位也是合作，控制台顶栏中间那块空区另放一颗缩略入口
 * （`ModelGoTopBarEntry`，用户说顶栏保持不变，故保留），与页面首位那张卡共用同一条邀请链接、
 * 同一套文案；其余合作方仍只在合作页里。ModelGo 的链接带投放标记，换链接只改 `links.ts`。
 *
 * 合作方名字按专名处理、不随界面语言翻译。赞助只换鸣谢与沟通，不换功能或背书。
 */
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@appica/ui-react/dialog'
import { useState } from 'react'

import infistarLogo from '../assets/infistar.png'
import modelgoLogo from '../assets/modelgo-logo.svg'
import wechatQr from '../assets/wechat-qr.jpg'
import { t } from '../lib/i18n/index.ts'
import { usePanelLanguage } from '../lib/i18n/use-language.ts'
import { MODELGO_SIGNUP_URL } from '../lib/links.ts'

/** 注册外链，带推广邀请码。换邀请码只改这里。 */
const PROMO_URL = 'https://www.infistar.cc/register?aff=KXHFFGTF&ref_source=link'

/** 咨询入口的对话气泡图标，描边跟着主题色走。 */
function ChatIcon() {
  return (
    <svg viewBox="0 0 24 24" className="size-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M20 11.5a7.5 7.5 0 0 1-7.5 7.5 8 8 0 0 1-3-.6L4 20l1.6-5A7.5 7.5 0 1 1 20 11.5Z" />
    </svg>
  )
}

/** 外链的小箭头（右上），放在主按钮与顶栏入口的末尾。 */
function ArrowUpRightIcon() {
  return (
    <svg viewBox="0 0 24 24" className="size-3.5 shrink-0" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M7 17 17 7M9 7h8v8" />
    </svg>
  )
}

/** 赞助合作独立页：原来是侧边刘海点开的面板，现在直接铺在标签内容区。 */
export function PartnerPage() {
  const [qrOpen, setQrOpen] = useState(false)

  return (
    <section className="flex flex-col gap-4">
      <div className="flex items-center justify-end gap-3">
        <button
          type="button"
          onClick={() => setQrOpen(true)}
          className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-border-muted px-2 py-1 text-xs text-foreground-muted transition-colors motion-state hover:bg-background hover:text-foreground focus-visible:outline-none"
        >
          <ChatIcon />
          {t('panel.partnerRail.consult')}
        </button>
      </div>

      <div className="flex flex-col gap-3">
        {/* 首位是 ModelGo：整张卡是外链，卡内那颗主按钮也跟着去注册页（按钮是 span，
            不能套在 a 里再放一个 a）。 */}
        <a
          href={MODELGO_SIGNUP_URL}
          target="_blank"
          rel="noreferrer noopener"
          className="flex flex-col gap-3 border-b border-border-muted pb-5 transition-colors motion-state last:border-b-0 focus-visible:outline-none"
        >
          <span className="flex items-start gap-3">
            <span className="flex size-14 shrink-0 items-center justify-center">
              <img src={modelgoLogo} alt="" className="h-8 w-auto" />
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-2">
              <span className="text-title-md text-foreground-intense">{t('panel.partnerRail.modelgoName')}</span>
              <span className="flex flex-wrap gap-1.5">
                <span className="rounded-full bg-primary-subtle px-2 py-0.5 text-[11px] leading-4 text-foreground-strong">{t('panel.partnerRail.modelgoTag')}</span>
              </span>
            </span>
          </span>
          <span className="inline-flex self-start items-center justify-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground">
            {t('panel.partnerRail.modelgoCta')}
            <ArrowUpRightIcon />
          </span>
        </a>

        {/* 整张卡片是外链：点 logo、名字都去合作方的邀请页。 */}
        <a
          href={PROMO_URL}
          target="_blank"
          rel="noreferrer noopener"
          className="flex items-center gap-3 border-b border-border-muted pb-5 transition-colors motion-state last:border-b-0"
        >
          <img src={infistarLogo} alt="" className="size-14 shrink-0 rounded-md bg-white p-1" />
          <span className="min-w-0 flex-1 text-title-md text-foreground-intense">{t('panel.partnerRail.name')}</span>
        </a>
      </div>

      {/* 咨询弹窗：二维码是裁剪后的方图，这里限定显示宽度，原图再大也不会撑破。 */}
      <Dialog open={qrOpen} onOpenChange={setQrOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader className="gap-1.5">
            <DialogTitle className="text-xl">{t('panel.partnerRail.qrTitle')}</DialogTitle>
            <DialogDescription>{t('panel.partnerRail.qrHint')}</DialogDescription>
          </DialogHeader>
          <DialogBody className="flex justify-center">
            <img
              src={wechatQr}
              alt={t('panel.partnerRail.qrTitle')}
              className="w-56 max-w-full rounded-lg bg-white p-2"
            />
          </DialogBody>
        </DialogContent>
      </Dialog>
    </section>
  )
}

/**
 * 顶栏那颗 ModelGo 入口：合作页首位那张卡的缩略版。
 *
 * 2026-12-09 用户要求：控制台顶栏中间那块空着，专门拿来放它。与页面里的卡共用同一条邀请链接、
 * 同一套文案（`panel.partnerRail.modelgo*`），改码或改说法只有一处。
 *
 * 只在中文界面出现，判据沿用原合作入口：优惠是国内渠道价，海外用户点进去也用不上。
 * 窄屏放不下那行字，只留 logo 与箭头，不至于把顶栏挤成两行。
 */
export function ModelGoTopBarEntry() {
  const language = usePanelLanguage()
  if (language !== 'zh-Hans' && language !== 'zh-Hant') return null

  return (
    <a
      href={MODELGO_SIGNUP_URL}
      target="_blank"
      rel="noreferrer noopener"
      aria-label={t('panel.partnerRail.modelgoCta')}
      className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border-muted bg-background-muted px-2 py-1 text-xs text-foreground-muted transition-colors motion-state hover:border-primary hover:text-foreground-strong focus-visible:outline-none"
    >
      <img src={modelgoLogo} alt="" className="h-3.5 w-auto shrink-0" />
      <span className="hidden shrink-0 font-medium text-foreground-strong sm:inline">{t('panel.partnerRail.modelgoName')}</span>
      <span className="hidden truncate text-foreground-muted xl:inline">{t('panel.partnerRail.modelgoTag')}</span>
      <span className="hidden text-foreground-muted xl:inline" aria-hidden="true">·</span>
      <span className="inline-flex shrink-0 items-center gap-0.5 font-medium text-foreground-strong">
        <span className="hidden sm:inline">{t('panel.partnerRail.modelgoEntry')}</span>
        <ArrowUpRightIcon />
      </span>
    </a>
  )
}
