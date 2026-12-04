// 2026-12-04：面板新增 InfiStar 合作渠道入口，点开是说明 + 注册外链（带推广邀请码）。
/**
 * 顶栏左侧那一排的「合作渠道」按钮：点开一扇窗，介绍 InfiStar 并给出注册外链。
 *
 * 这是推广合作入口，不是打赏 —— 用户通过这里的链接注册，合作方按联运规则给项目分成，
 * 所以链接必须带邀请码（`PROMO_URL`），换成没有码的主域名就等于白做推广。
 * 邀请码由合作方提供，集中放在这一个常量里，换码只改这一处。
 *
 * 不做一键复制口令、不绑订单、不给任何功能权益：面板只负责把人送到合作方的注册页，
 * 分成与结算都在合作方的联运后台完成，跟「赞助买不到功能」的口径一致。
 * 外链用 `rel="noreferrer noopener"`，新窗打开，面板本身不跳走。
 *
 * 图标用合作方的品牌图（`assets/infistar.png`），`inline.mjs` 会把图片一起塞进单文件产物，
 * 运行时没有额外请求。文案走 i18n，十一门语言各一份。
 */
import { Button } from '@appica/ui-react/button'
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
import { t } from '../lib/i18n/index.ts'

/** 注册外链，带推广邀请码。换邀请码只改这里；主域名兜底不可用于收益追踪。 */
const PROMO_URL = 'https://www.infistar.cc/register?aff=KXHFFGTF&ref_source=link'

/** 手掌 / 握手式的「合作」标记，通用的描边图标，跟着主题色走。 */
function PartnerMark() {
  return (
    <svg viewBox="0 0 24 24" className="size-[18px]" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M8 12.5 10.5 10a1.8 1.8 0 0 1 2.5 0l.6.6a1.8 1.8 0 0 0 2.5 0L18 9" />
      <path d="m7 13.5-2-2a1.8 1.8 0 0 1 0-2.5l3.5-3.5a1.8 1.8 0 0 1 2.5 0l4 4a1.8 1.8 0 0 1 0 2.5L12 17a2.8 2.8 0 0 1-4 0Z" />
    </svg>
  )
}

export function PartnerButton({ compact = false }: { compact?: boolean } = {}) {
  const [open, setOpen] = useState(false)

  return (
    <>
      <Button
        variant="ghost"
        size={compact ? 'sm' : 'lg'}
        className="pointer-events-auto"
        onClick={() => setOpen(true)}
      >
        <PartnerMark />
        {t('panel.partner.entry')}
      </Button>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-sm">
          <DialogHeader className="gap-1.5">
            <DialogTitle className="flex flex-wrap items-center gap-2.5 pr-8">
              <img src={infistarLogo} alt="" className="size-8 rounded-lg" />
              <span className="min-w-0 break-words">InfiStar</span>
            </DialogTitle>
            <DialogDescription>{t('panel.partner.intro')}</DialogDescription>
          </DialogHeader>

          <DialogBody className="flex flex-col gap-4">
            <p className="text-xs leading-5 text-foreground-muted">{t('panel.partner.note')}</p>
            <a
              className="inline-flex items-center justify-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground transition-opacity hover:opacity-90"
              href={PROMO_URL}
              target="_blank"
              rel="noreferrer noopener"
            >
              {t('panel.partner.open')}
              <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M7 17 17 7M9 7h8v8" />
              </svg>
            </a>
          </DialogBody>
        </DialogContent>
      </Dialog>
    </>
  )
}
