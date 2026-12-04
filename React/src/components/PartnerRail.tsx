// 2026-12-04：右侧刘海式合作入口，点开是合作平台卡片，点卡片跳邀请链接。
/**
 * PartnerRail：贴面板右边缘、垂直居中的竖排「赞助点合作」入口，像手机侧边的刘海。
 *
 * 点开在左侧展开圆角面板，里面是合作平台卡片。每张卡片两行：logo 在最左跨两行，
 * 第一行是名称与一句介绍，第二行是模型 / 折扣标签；整张卡片就是一个邀请链接。
 * 入口文字按用户指定逐字竖排（一行一个字）。
 *
 * 推广入口只此一处：旧的顶栏「合作渠道」按钮已撤掉，免得同一个合作有两处入口。
 * 邀请链接带 aff 邀请码，换码只改 PROMO_URL 一处；主域名兜底不计收益。
 *
 * 卡片上的模型名与折扣来自合作方公开价格页（2026-12-04 核过：输入价 / 官方参考价），
 * 按专名与事实数据处理、不随界面语言翻译，理由同 protocols.ts 的 PROTOCOL_LABELS。
 * 赞助只换鸣谢与沟通，不换功能或背书，与官网赞助页口径一致。
 */
import { useState } from 'react'

import infistarLogo from '../assets/infistar.png'
import { t } from '../lib/i18n/index.ts'

/** 注册外链，带推广邀请码。换邀请码只改这里。 */
const PROMO_URL = 'https://www.infistar.cc/register?aff=KXHFFGTF&ref_source=link'

/** 折扣标签：公开价格页的输入价 / 官方参考价，约 0.3–0.5 折。 */
const TAGS = [
  'DeepSeek V4.1 Flash 0.5 折',
  'Claude Haiku 5.5 0.3 折',
  'Gemini 3.5 Flash Lite 0.5 折',
  '212 个模型',
]

/** 竖排标签：每个字独占一行。 */
function VerticalLabel({ text }: { text: string }) {
  return (
    <span className="flex flex-col items-center gap-0.5 text-[13px] font-medium leading-none tracking-widest">
      {Array.from(text).map((char, index) => <span key={index}>{char}</span>)}
    </span>
  )
}

export function PartnerRail() {
  const [open, setOpen] = useState(false)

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
            <h2 className="text-base font-semibold text-foreground-intense">{t('panel.partnerRail.title')}</h2>
            <p className="mt-1 text-xs leading-5 text-foreground-muted">{t('panel.partnerRail.intro')}</p>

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
                    <span className="text-sm font-semibold text-foreground-intense">InfiStar 无限星河</span>
                    <span className="text-xs leading-5 text-foreground-muted">{t('panel.partnerRail.desc')}</span>
                  </span>
                  <span className="flex flex-wrap gap-1.5">
                    {TAGS.map((tag) => (
                      <span key={tag} className="rounded-full bg-primary-subtle px-2 py-0.5 text-[11px] leading-4 text-foreground-strong">{tag}</span>
                    ))}
                  </span>
                </span>
              </a>
            </div>

            <p className="mt-3 text-center text-xs text-foreground-muted">{t('panel.partnerRail.note')}</p>
          </section>
        </>
      ) : null}
    </>
  )
}
