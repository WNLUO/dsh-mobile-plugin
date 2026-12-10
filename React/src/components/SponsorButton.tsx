// 2026-12-10：触发件的图标由心形换成红包。
// 2026-12-03：撤掉群码入口，这一排只剩 Star 与赞助两颗。
// 2026-12-02：弹窗内容区限高可滚，展开虚拟币后底部地址不再被裁掉。
// 2026-12-02：虚拟币那块默认收起，加「注重隐私也可虚拟币」按钮展开/收起。
// 2026-12-02：爱发电换成微信赞赏码整图，中文界面仍显示这一块，按钮本身各语言都在。
/**
 * 「赞助」按钮，点开弹赞助窗：微信赞赏码整图 + USDT 收款二维码。
 *
 * 2026-12-02：按用户要求撤掉爱发电入口，改成直接展示微信赞赏码整图（含图上的文案与署名），
 * 让人用微信扫码支持；面板不接 API、不绑订单、不给权益。图放在 `assets/`，vite 内联进单文件
 * 产物，运行时没有额外请求。
 *
 * 赞赏码走微信，只对中文用户有意义，所以沿用爱发电原来的中文界面门槛（见 `usePanelLanguage`）；
 * 赞助按钮本身各门语言都在，USDT 那条也是全球通的。
 *
 * 与「给个 Star」同一排：2026-11-17 从页面悬浮挪进控制台顶栏左侧，
 * 两颗横排，由 `FloatingActions` 统一编排，这里只管自己这颗按钮与那扇窗。
 *
 * 收款地址是 Polygon 上的 USDT：`0x` 开头是 EVM 地址，收不了 TRC20 那种 `T` 开头的。
 * 二维码里编的是**纯地址**，不带 EIP-681 的链前缀 —— 带链的写法只有部分钱包认，认不出
 * 的扫了等于没反应；纯地址任何钱包都填得进去，网络这一层靠窗里的文案写死。
 * 二维码是构建时预生成的静态图（`assets/sponsor-usdt-qr.png`），由 vite 内联进单文件
 * 产物，运行时没有任何二维码依赖。
 *
 * 地址一旦公开就收不回（链上余额与流水全部可查），所以这里只做「展示 / 复制」，
 * 不做任何「一键跳转钱包」的链接 —— 那类链接中途被替换成别的地址，钱就追不回来了。
 *
 * 版面按「一眼看完」排，而不是把每样东西都摊开：表头一句说明之后先亮赞赏码，中间是二维码
 * 与两枚币种 / 网络标签，下面一行地址自带复制钮（复制就地给回执，不再另起一颗大按钮），
 * 最底下一句「感谢！」垫住（2026-11-10 用户要求：提醒语整条删掉，收尾不说免责只说谢谢）。
 *
 * 触发件是图标加文字的 ghost 按钮：不带胶囊外形，文字与图标都走主题 token，日夜间自动跟着变。
 */

import { Button } from '@appica/ui-react/button'
import { Chip } from '@appica/ui-react/chip'
import { CopyButton } from '@appica/ui-react/copy-button'
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@appica/ui-react/dialog'
import { useState } from 'react'

import rewardQr from '../assets/sponsor-wechat-reward-qr.png'
import sponsorQr from '../assets/sponsor-usdt-qr.png'
import { t } from '../lib/i18n/index.ts'
import { usePanelLanguage } from '../lib/i18n/use-language.ts'

/** 收款地址：全小写、不带任何链前缀。改地址时连同二维码一起换（那张图是按这个串生成的）。 */
const SPONSOR_ADDRESS = '0x62744c084c272ddba4680920edc3239cb7180718'

function RedPacketIcon() {
  // 2026-12-10：心形换成红包 —— 支持这件事在这里就是给个红包，比一颗心直白。
  // 竖版信封 + 上沿弧形开口 + 中间一枚圆形封签；描边标走 `currentColor`，与顶栏其余图标
  // 同一套画法（1.85 描边、18px、跟着日夜换色）。
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      className="size-[18px]"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.85"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="5" y="2.5" width="14" height="19" rx="2.6" />
      <path d="M5 7.4c2.4 0 4.4 2.4 7 2.4s4.6-2.4 7-2.4" />
      <circle cx="12" cy="13.4" r="2.6" />
    </svg>
  )
}

export function SponsorButton({ compact = false }: { compact?: boolean } = {}) {
  const [open, setOpen] = useState(false)
  // 复制失败是唯一要留下的话：成功由复制钮自己换成「已复制」，失败得说清为什么。
  const [copyFailed, setCopyFailed] = useState(false)

  return (
    <>
      {/* 两颗的横排编排归 `FloatingActions`；这里只管自己那颗按钮。 */}
      <Button
        variant="ghost"
        size={compact ? 'sm' : 'lg'}
        className="pointer-events-auto"
        onClick={() => {
          setCopyFailed(false)
          setOpen(true)
        }}
      >
        <RedPacketIcon />
        {t('panel.links.sponsor')}
      </Button>
      <SponsorDialog open={open} onOpenChange={setOpen} copyFailed={copyFailed} setCopyFailed={setCopyFailed} />
    </>
  )
}

/** 两种触发件共用的那一扇窗（内容一字不改，见文件头）。 */
function SponsorDialog({
  open,
  onOpenChange,
  copyFailed,
  setCopyFailed,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  copyFailed: boolean
  setCopyFailed: (value: boolean) => void
}) {
  // 赞赏码走微信 / 支付宝，只对中文用户有意义。
  // USDT 是全球通的，所以只藏这一块，赞助按钮本身各门语言都在。
  const language = usePanelLanguage()
  const showReward = language === 'zh-Hans' || language === 'zh-Hant'
  // 虚拟币那块默认收起：进窗先看到赞赏码与这句开关，想用 USDT 再点开，免得地址与二维码占着地方。
  const [cryptoOpen, setCryptoOpen] = useState(false)
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-sm">
        <DialogHeader className="gap-1.5">
          <DialogTitle className="text-xl">{t('panel.links.sponsorTitle')}</DialogTitle>
          <DialogDescription>{t('panel.links.sponsorIntro')}</DialogDescription>
        </DialogHeader>

        <DialogBody className="flex max-h-[60vh] flex-col gap-4 overflow-y-auto">
          {showReward ? (
            /* 赞赏码在最上面：进窗第一眼就看到还能这样支持一下，不用等看完收款码。
               整张图直接用，连图上的文案与署名一起展示；白底保留，深色主题下码的对比度才不会掉。 */
            <div className="flex flex-col gap-2 rounded-lg border border-border-muted bg-background-muted p-3">
              <p className="text-center text-xs leading-5 text-foreground-muted">
                {t('panel.links.sponsorRewardIntro')}
              </p>
              <div className="flex justify-center">
                <img
                  src={rewardQr}
                  alt={t('panel.links.sponsorRewardQrAlt')}
                  className="w-full max-w-64 rounded-lg border border-border-muted bg-white p-2"
                />
              </div>
            </div>
          ) : null}

          {/* 虚拟币默认收起：一行开关点开才露二维码与地址。箭头写法抄 DevicesCard 的历史折叠行。 */}
          <button
            type="button"
            aria-expanded={cryptoOpen}
            className="flex w-full cursor-pointer items-center justify-center gap-2 text-xs text-foreground-muted focus-visible:outline-none"
            onClick={() => setCryptoOpen((open) => !open)}
          >
            <span>{t('panel.links.sponsorCryptoToggle')}</span>
            <svg
              viewBox="0 0 12 12"
              className={`size-3 shrink-0 transition-transform ${cryptoOpen ? 'rotate-90' : ''}`}
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="m4.5 2.5 3.5 3.5-3.5 3.5" />
            </svg>
          </button>

          {cryptoOpen ? (
            <>
              {/* 二维码：收到 180 以内，留白给下面的地址与提醒；底色必须是白的，深色主题下
                  半透明白底会让码的对比度掉下来。 */}
              <div className="flex justify-center">
                <img
                  src={sponsorQr}
                  alt={t('panel.links.sponsorQrAlt')}
                  className="size-44 rounded-lg border border-border-muted bg-white p-2"
                />
              </div>

              {/* 币种与网络两枚标签：比一整块「网络：Polygon」省一半高度，读起来也更快。 */}
              <div className="flex justify-center gap-2">
                <Chip variant="soft" size="sm">
                  USDT
                </Chip>
                <Chip variant="soft" size="sm">
                  Polygon
                </Chip>
              </div>

              <div className="flex flex-col gap-2 rounded-lg border border-border-muted bg-background-muted p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs text-foreground-muted">
                    {t('panel.links.sponsorAddress')}
                  </span>
                  <CopyButton
                    value={SPONSOR_ADDRESS}
                    label={t('panel.links.sponsorCopy')}
                    copiedLabel={t('panel.links.sponsorCopied')}
                    size="sm"
                    variant="outline"
                    onCopyError={() => setCopyFailed(true)}
                    onCopy={() => setCopyFailed(false)}
                  >
                    {t('panel.links.sponsorCopy')}
                  </CopyButton>
                </div>
                <code className="block select-all break-all font-mono text-[11px] leading-4 text-foreground-strong">
                  {SPONSOR_ADDRESS}
                </code>
                {copyFailed ? (
                  <p className="text-[11px] leading-4 text-foreground-strong">
                    {t('panel.links.sponsorCopyFailed')}
                  </p>
                ) : null}
              </div>
            </>
          ) : null}
        </DialogBody>

        {/* 收尾那句单独垫在最底下，不与地址框挤在一起。 */}
        <div className="px-6 pt-4 pb-6">
          <p className="text-center text-sm text-foreground-muted">
            {t('panel.links.sponsorNote')}
          </p>
        </div>
      </DialogContent>
    </Dialog>
  )
}
