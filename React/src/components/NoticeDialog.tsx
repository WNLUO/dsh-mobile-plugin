// 2026-12-03：全局公告弹窗——两个入口共用一份，进页面即弹、可关。
// 2026-12-07：按用户要求收口到简体中文——别的语言用户不进这扇窗。
/**
 * 全局公告弹窗：引导页与日后的控制台面板都要显示，所以在两个入口的顶层各挂一次引用。
 *
 * **只有简体中文会弹**（`zh-Hans`）。这窗讲的是国内网络环境的现实：远程连 DeepSeek Harness
 * 要自己解决连通、没有官方线路。别的语言用户没有这个前提，弹出来只是噪音，所以整扇都不开
 * —— 不是藏一段。判据读的是面板当前语言，切语言当场重绘，不用刷新。
 *
 * 这份是唯一实现；入口只引组件，不各自重写内容。文案（含标题、正文、推荐语、按钮）
 * 全走字典：简体是源语言，其余十门照实翻译。正文是一段带换行的长句，靠
 * `whitespace-pre-line` 还原分段；正文里 `**...**` 包住的三句是要点，解析成加粗。
 * 两个推荐产品的 URL 不是文案，写成常量。
 *
 * 默认打开、可关。关掉即消失，不写盘：这是进门须知，不是设置项，重开页面再提醒一次。
 */
import { Button } from '@appica/ui-react/button'
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@appica/ui-react/dialog'
import { useState } from 'react'

import { t } from '../lib/i18n/index.ts'
import { usePanelLanguage } from '../lib/i18n/use-language.ts'

/** 两个都能在手机上独立跑 DeepSeek Harness 的产品，URL 不进字典。 */
const RECOMMENDED_APPS = ['https://github.com/ccch1mneyyy/dsh-go', 'https://github.com/DSH-APP/DSHA']

/** 把字典正文里的 `**要点**` 解析成加粗段；不匹配的原样返回，不带样式。 */
function renderBody(text: string) {
  return text.split(/(\*\*[^*]+\*\*)/g).map((part, i) =>
    part.startsWith('**') && part.endsWith('**')
      ? <strong key={i} className="font-semibold text-foreground-strong">{part.slice(2, -2)}</strong>
      : part,
  )
}

export function NoticeDialog() {
  const language = usePanelLanguage()
  const [open, setOpen] = useState(true)

  // 只给简体中文看：判据与 `t()` 读的是同一份语言状态，换语言当场跟着收起来。
  if (language !== 'zh-Hans') return null

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="w-[min(720px,94vw)]">
        <DialogHeader>
          <DialogTitle>{t('panel.noticeDialog.title')}</DialogTitle>
        </DialogHeader>

        <DialogBody className="flex max-h-[60vh] flex-col gap-3 overflow-y-auto">
          <p className="whitespace-pre-line text-sm leading-6 text-foreground">{renderBody(t('panel.noticeDialog.body'))}</p>
          <p className="whitespace-pre-line text-sm leading-6 text-foreground">{t('panel.noticeDialog.recommend')}</p>
          <div className="flex flex-col gap-1.5">
            {RECOMMENDED_APPS.map((url) => (
              <a key={url} href={url} target="_blank" rel="noreferrer" className="break-all text-sm text-primary underline">
                {url}
              </a>
            ))}
          </div>
        </DialogBody>

        <DialogFooter className="flex justify-end">
          <Button variant="primary" onClick={() => setOpen(false)}>
            {t('panel.noticeDialog.gotIt')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
