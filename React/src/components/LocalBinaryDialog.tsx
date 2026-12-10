// 2026-12-10：本机可执行文件路径从网络配置正文挪进各自弹窗——frpc 跟 FRP 那一栏、cloudflared 跟服务商页。
/**
 * 「用本机已有组件」弹窗：填本机可执行文件的绝对路径，留空 = 让插件按原逻辑自动下载。
 *
 * 一份实现、两个入口（`kind`）：网络配置里 FRP 那一栏的「配置」填 frpc；服务商页 Cloudflare
 * 卡片上的「配置」填 cloudflared。两处各自只露自己那一条 —— 这两条路径分属两家服务商，
 * 并列摊在正文里既不该出现在 FRP 那一栏、也不该出现在 Cloudflare 那边。
 *
 * 宿主只把字符串存进设置，不校验文件内容，所以这里不试跑、不判可执行位；保存只交这一条，
 * 由父层走 `/api/relay/config`（只带真变过的字段）。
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
import { Field, FieldLabel } from '@appica/ui-react/field'
import { Input } from '@appica/ui-react/input'
import { useEffect, useState } from 'react'

import { t } from '../lib/i18n/index.ts'

type Props = {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** 填哪一条：frpc（FRP 客户端）或 cloudflared（Cloudflare 隧道客户端）。 */
  kind: 'frpc' | 'cloudflared'
  /** 现在落盘的值，开窗时灌进输入框。 */
  value: string
  /** 保存：只把这一条路径交出去，其余字段父层不动。 */
  onSave: (path: string) => void
}

export function LocalBinaryDialog({ open, onOpenChange, kind, value, onSave }: Props) {
  const [draft, setDraft] = useState(value)

  // 每次开窗都从落盘值灌入：上一次没保存的草稿不该串到下一次。
  useEffect(() => {
    if (open) setDraft(value)
  }, [open, value])

  const fieldKey = kind === 'frpc' ? 'panel.localBinary.frpcPath' : 'panel.localBinary.cloudflaredPath'

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[min(520px,92vw)]">
        <DialogHeader>
          <DialogTitle>{t('panel.localBinary.title')}</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <Field>
            <p className="text-xs leading-5 text-foreground-muted">{t('panel.localBinary.hint')}</p>
            <FieldLabel htmlFor={`local-binary-${kind}`}>{t(fieldKey)}</FieldLabel>
            <Input
              inputProps={{ id: `local-binary-${kind}`, className: 'font-mono' }}
              value={draft}
              placeholder={kind === 'frpc' ? '/path/to/frpc' : '/path/to/cloudflared'}
              onChange={(event) => setDraft(event.target.value)}
            />
          </Field>
        </DialogBody>
        <DialogFooter className="flex justify-end gap-2">
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            {t('panel.common.cancel')}
          </Button>
          <Button
            variant="primary"
            onClick={() => {
              onSave(draft.trim())
              onOpenChange(false)
            }}
          >
            {t('panel.common.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
