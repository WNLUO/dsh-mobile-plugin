// 2026-12-05：合作入口只对中文用户有意义，非中文界面不渲染。
// 2026-12-05：合作方名称与折扣标签改走字典，十一门语言不再钉死中文。
// 2026-12-04：合作方对外名称补上「 AI」。
// 2026-12-04：面板标题统一为赞助合作，右上角加企业微信咨询入口弹窗。
/**
 * PartnerRail：贴面板右边缘、垂直居中的竖排「赞助·合作」入口，像手机侧边的刘海。
 *
 * 点开在左侧展开圆角面板。面板标题叫「赞助合作」——不分成「合作平台 / 赞助平台」两栏：
 * 眼下只有一家，硬分必然空一块，反而让人分不清这家到底是赞助还是合作；以后多了再按
 * 性质分组。每张合作卡片两行：logo 在最左跨两行，第一行名称，第二行一条折扣标签；
 * 整张卡片就是一个邀请链接。标题下面不放介绍段，省得把两行的版面撑开。
 *
 * 面板右上角是咨询入口：点开弹窗展示企业微信二维码，供想谈合作的人扫码。
 * 二维码是裁剪后的方图（220px），弹窗里限定显示宽度，原图再大也不会撑破版面；
 * 图随单文件产物内联，运行时没有额外请求。
 *
 * 推广入口只此一处：旧的顶栏「合作渠道」按钮已撤掉，免得同一个合作有两处入口。
 * 邀请链接带 aff 邀请码，换码只改 PROMO_URL 一处；主域名兜底不计收益。
 *
 * 卡片上的模型名与折扣来自合作方公开价格页（2026-12-04 核过：输入价 / 官方参考价），
 * 按专名与事实数据处理、不随界面语言翻译，理由同 protocols.ts 的 PROTOCOL_LABELS。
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
import wechatQr from '../assets/wechat-qr.jpg'
import { t } from '../lib/i18n/index.ts'
import { usePanelLanguage } from '../lib/i18n/use-language.ts'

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
          <section className="fixed right-12 top-1/2 z-50 w-[min(92vw,420px)] -translate-y-1/2 rounded-2xl border border-border-muted bg-background-muted p-5 shadow-xl">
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
              {/* 整张卡片是外链：点 logo、文字、标签都去合作方的邀请页。 */}
              <a
                href={PROMO_URL}
                target="_blank"
                rel="noreferrer noopener"
                className="flex items-start gap-3 rounded-xl border border-border-muted bg-background p-3 transition-colors hover:border-primary"
              >
                <img src={infistarLogo} alt="" className="size-14 shrink-0 rounded-xl bg-white p-1" />
                <span className="flex min-w-0 flex-1 flex-col gap-2">
                  <span className="flex flex-col gap-1">
                    <span className="text-sm font-semibold text-foreground-intense">{t('panel.partnerRail.name')}</span>
                  </span>
                  <span className="flex flex-wrap gap-1.5">
                    <span className="rounded-full bg-primary-subtle px-2 py-0.5 text-[11px] leading-4 text-foreground-strong">{t('panel.partnerRail.tag')}</span>
                  </span>
                </span>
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
