// 2026-12-09：合作面板首位加 ModelGo 卡（logo + 一句卖点 + 主按钮）；两家卡上的折扣标签一并撤掉。
// 2026-12-05：合作入口只对中文用户有意义，非中文界面不渲染。
// 2026-12-05：合作方名称与折扣标签改走字典，十一门语言不再钉死中文。
// 2026-12-04：合作方对外名称补上「 AI」。
// 2026-12-04：面板标题统一为赞助合作，右上角加企业微信咨询入口弹窗。
/**
 * PartnerRail：贴面板右边缘、垂直居中的竖排「赞助·合作」入口，像手机侧边的刘海。
 *
 * 点开在左侧展开圆角面板。面板标题叫「赞助合作」——不分成「合作平台 / 赞助平台」两栏：
 * 眼下只有两家，硬分必然空一块，反而让人分不清这家到底是赞助还是合作；以后多了再按
 * 性质分组。每张卡片的 logo 在最左，整张卡片就是一个邀请链接。
 *
 * 2026-12-09 用户要求：两家的 DeepSeek 折扣标签一起撤掉，面板里不再报价格。ModelGo 那张留
 * 一句卖点与一颗「获取密钥」主按钮（它是曝光位），InfiStar 那张只剩 logo 与名字，不再挂标签。
 *
 * 面板右上角是咨询入口：点开弹窗展示企业微信二维码，供想谈合作的人扫码。
 * 二维码是裁剪后的方图（220px），弹窗里限定显示宽度，原图再大也不会撑破版面；
 * 图随单文件产物内联，运行时没有额外请求。
 *
 * 推广入口集中在面板里：旧的顶栏「合作渠道」按钮已撤掉。2026-12-09 用户要求：ModelGo 是
 * 曝光位也是合作，顶栏中间那块空区再放一颗缩略入口（`ModelGoTopBarEntry`），与面板首位那张卡
 * 同一条入口链接、同一套文案；其余合作方仍只在面板里。ModelGo 的链接带投放标记，换链接只改
 * `links.ts` 里那一条；主域名兜底不计收益。
 *
 * 合作方名字按专名处理、不随界面语言翻译，理由同 protocols.ts 的 PROTOCOL_LABELS。
 * 赞助只换鸣谢与沟通，不换功能或背书，与官网赞助页口径一致。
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

/** 竖排标签：每个字独占一行。 */
function VerticalLabel({ text }: { text: string }) {
  return (
    <span className="flex flex-col items-center gap-0.5 text-[13px] font-medium leading-none tracking-widest">
      {Array.from(text).map((char, index) => <span key={index}>{char}</span>)}
    </span>
  )
}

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

export function PartnerRail() {
  const [open, setOpen] = useState(false)
  const [qrOpen, setQrOpen] = useState(false)

  // 合作入口走企业微信、折扣也是国内渠道价，只对中文用户有意义。
  // 海外用户用不上，非中文界面整块不渲染（隐藏判定放在所有 hook 之后，保持 hook 顺序稳定）。
  const language = usePanelLanguage()
  const showPartner = language === 'zh-Hans' || language === 'zh-Hant'
  if (!showPartner) return null

  return (
    <>
      {/* 刘海：贴右边缘，左侧圆角，垂直居中；再点一次收起。 */}
      <button
        type="button"
        aria-expanded={open}
        aria-label={t('panel.partnerRail.entry')}
        onClick={() => setOpen((value) => !value)}
        className="fixed right-0 top-1/2 z-50 flex -translate-y-1/2 flex-col items-center rounded-l-2xl border border-r-0 border-border-muted bg-background-muted px-2 py-4 text-foreground-muted shadow-lg transition-colors hover:bg-background hover:text-foreground focus-visible:outline-none"
      >
        <VerticalLabel text={t('panel.partnerRail.entry')} />
      </button>

      {open ? (
        <>
          {/* 点面板以外的地方收起。 */}
          <div className="fixed inset-0 z-40" aria-hidden="true" onClick={() => setOpen(false)} />
          {/* 面板贴右边缘但留出「刘海」那条的位置：窄屏也不许顶出屏幕（右 40px 起、宽度扣掉这一段）。 */}
          <section className="fixed right-10 top-1/2 z-50 w-[min(calc(100vw-3.5rem),420px)] -translate-y-1/2 rounded-2xl border border-border-muted bg-background-muted p-5 shadow-xl sm:right-12">
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-base font-semibold text-foreground-intense">{t('panel.partnerRail.title')}</h2>
              <button
                type="button"
                onClick={() => setQrOpen(true)}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-border-muted px-2 py-1 text-xs text-foreground-muted transition-colors hover:bg-background hover:text-foreground focus-visible:outline-none"
              >
                <ChatIcon />
                {t('panel.partnerRail.consult')}
              </button>
            </div>

            <div className="mt-4 flex flex-col gap-3">
              {/* 首位是 ModelGo：整张卡是外链，卡内那颗主按钮也跟着去注册页（按钮是 span，
                  不能套在 a 里再放一个 a）。 */}
              <a
                href={MODELGO_SIGNUP_URL}
                target="_blank"
                rel="noreferrer noopener"
                className="flex flex-col gap-3 rounded-xl border border-border-muted bg-background p-3 transition-colors hover:border-primary focus-visible:outline-none"
              >
                <span className="flex items-start gap-3">
                  <span className="flex size-14 shrink-0 items-center justify-center rounded-xl bg-white p-2">
                    <img src={modelgoLogo} alt="" className="h-8 w-auto" />
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col gap-2">
                    <span className="text-sm font-semibold text-foreground-intense">{t('panel.partnerRail.modelgoName')}</span>
                    <span className="flex flex-wrap gap-1.5">
                      <span className="rounded-full bg-primary-subtle px-2 py-0.5 text-[11px] leading-4 text-foreground-strong">{t('panel.partnerRail.modelgoTag')}</span>
                    </span>
                  </span>
                </span>
                <span className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-primary px-3 py-2 text-sm font-medium text-primary-foreground">
                  {t('panel.partnerRail.modelgoCta')}
                  <ArrowUpRightIcon />
                </span>
              </a>

              {/* 整张卡片是外链：点 logo、名字都去合作方的邀请页。 */}
              <a
                href={PROMO_URL}
                target="_blank"
                rel="noreferrer noopener"
                className="flex items-center gap-3 rounded-xl border border-border-muted bg-background p-3 transition-colors hover:border-primary"
              >
                <img src={infistarLogo} alt="" className="size-14 shrink-0 rounded-xl bg-white p-1" />
                <span className="min-w-0 flex-1 text-sm font-semibold text-foreground-intense">{t('panel.partnerRail.name')}</span>
              </a>
            </div>
          </section>
        </>
      ) : null}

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
    </>
  )
}

/**
 * 顶栏那颗 ModelGo 入口：合作面板首位那张卡的缩略版。
 *
 * 2026-12-09 用户要求：控制台顶栏中间那块空着，专门拿来放它。与面板里的卡共用同一条邀请链接、
 * 同一套文案（`panel.partnerRail.modelgo*`），改码或改说法只有一处。
 *
 * 只在中文界面出现，判据与 `PartnerRail` 一致：优惠是国内渠道价，海外用户点进去也用不上。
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
      className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-border-muted bg-background-muted px-2 py-1 text-xs text-foreground-muted transition-colors hover:border-primary hover:text-foreground-strong focus-visible:outline-none"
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
