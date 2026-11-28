// 2026-11-29：端口设置弹窗并入备用回环入口端口；顶栏文字按钮打开同一扇窗。
// 端口弹窗同时保存外部穿透的固定入口偏好。
/**
 * 「端口设置」弹窗：局域网端口 + 备用回环入口端口，两处一起保存。
 *
 * 局域网端口的入口在「配对与二维码」那一行的「修改」上；控制台顶栏那颗文字按钮也开这扇窗
 * ——两处共用一份，不各写一套。备用入口口只在局域网口被占 / 回环被抢时才当线路落点用。
 *
 * 地址不在这扇窗里：候选、手填直连、IPv6 全归「网络配置」，两处各改一半迟早对不上。
 *
 * 端口默认沿用；只有已配对手机均支持发现且入口发布成功时才允许占用后换号。
 * 这里只校验输入范围，实际绑定与占用判断由宿主统一处理。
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
import { Switch } from '@appica/ui-react/switch'
import { useEffect, useState } from 'react'

import { t } from '../lib/i18n/index.ts'

type Props = {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** 当前的首选局域网端口（宿主记的那一份，不是「实际在用」的那个）。 */
  port: number
  /** 备用回环入口端口；0 = 让内核分配。 */
  ingressPort: number
  busy: string
  fixed: boolean
  forwarding: boolean
  onSave: (port: number, fixed: boolean, ingressPort: number) => void
}

const PORT_MIN = 1024
const PORT_MAX = 65535

export function PortDialog({ open, onOpenChange, port, ingressPort, busy, fixed, forwarding, onSave }: Props) {
  const [portText, setPortText] = useState(String(port))
  const [ingressText, setIngressText] = useState(String(ingressPort))
  const [fixedPort, setFixedPort] = useState(fixed)

  // 开窗那一刻灌一次当前值：status 每 3 秒换一个对象，把它当依赖会把正在敲的字冲掉。
  useEffect(() => {
    if (!open) return
    setPortText(String(port))
    setIngressText(String(ingressPort))
    setFixedPort(fixed)
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 见上：只认 open
  }, [open])

  const text = portText.trim()
  const value = Number(text)
  const valid = text !== '' && Number.isInteger(value) && value >= PORT_MIN && value <= PORT_MAX

  const ingressRaw = ingressText.trim()
  const ingressValue = Number(ingressRaw)
  // 0 = 自动分配是合法值；其余必须是 1024–65535。
  const ingressValid = ingressRaw !== '' && Number.isInteger(ingressValue)
    && (ingressValue === 0 || (ingressValue >= PORT_MIN && ingressValue <= PORT_MAX))

  /**
   * 配了穿透 / 固定地址时局域网端口会被宿主锁定为原端口（`lanPortLockReason === 'forwarding'`）。
   * 这时让输入框不可改、保存按不可用，和下面那句「会自动保留原端口」保持一致 —— 不给一个
   * 改了也不生效的输入框。备用入口口不受这个锁影响，仍可单独改。
   */
  const portLocked = forwarding
  const canSave = valid && ingressValid && busy === '' && !portLocked

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>{t('panel.pairing.portSettingsTitle')}</DialogTitle>
        </DialogHeader>

        <DialogBody className="flex flex-col gap-2">
          <Field>
            <FieldLabel htmlFor="relay-lan-port">{t('panel.pairing.port')}</FieldLabel>
            <Input
              inputProps={{ id: 'relay-lan-port', inputMode: 'numeric' }}
              value={portText}
              disabled={portLocked || busy !== ''}
              onChange={(event) => setPortText(event.target.value)}
            />
          </Field>
          <p className="text-xs text-foreground-muted">{t('panel.pairing.portHint')}</p>
          <Field>
            <FieldLabel htmlFor="relay-port-fixed">{t('panel.pairing.portFixed')}</FieldLabel>
            <Switch id="relay-port-fixed" size="md" checked={fixedPort} disabled={busy !== '' || portLocked}
              onCheckedChange={setFixedPort} aria-label={t('panel.pairing.portFixed')} />
          </Field>
          <p className="text-xs text-foreground-muted">{t(forwarding ? 'panel.pairing.portForwarding' : 'panel.pairing.portFixedHint')}</p>
          <Field>
            <FieldLabel htmlFor="relay-ingress-port">{t('panel.pairing.ingressPort')}</FieldLabel>
            <Input
              inputProps={{ id: 'relay-ingress-port', inputMode: 'numeric' }}
              value={ingressText}
              disabled={busy !== ''}
              onChange={(event) => setIngressText(event.target.value)}
            />
          </Field>
          <p className="text-xs text-foreground-muted">{t('panel.pairing.ingressPortHint')}</p>
        </DialogBody>

        <DialogFooter className="flex justify-end gap-2">
          <Button variant="outline" disabled={busy !== ''} onClick={() => onOpenChange(false)}>
            {t('panel.common.cancel')}
          </Button>
          <Button variant="primary" disabled={!canSave} onClick={() => onSave(value, fixedPort, ingressValue)}>
            {t('panel.common.save')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
