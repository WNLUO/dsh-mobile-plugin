// 2026-12-15：浏览器没弹出时的登录链接单独留住，两分钟超时只改状态说明，链接仍可复制。
// 2026-11-30：引导页不再进 ZeroNews 配置页，一颗按钮原地完成安装 / 等待确认 / 连接。
// 引导页的服务商行里用的紧凑接入件：点一下就走「装客户端 → 浏览器确认 → 建隧道」，不换页。
/**
 * 首次接入的一颗按钮，状态全写在按钮里。
 *
 * 和网络配置里那块服务商面板是同一套行为：装好客户端、拉起浏览器确认、轮询登录状态，
 * 一登录就自动接着连接；等太久就退回可再点，并把原因说清楚。这里只做按钮，不铺账号、
 * 套餐、隧道那些信息 —— 引导页的新用户只需要把线路接上。
 */
import { Button } from '@appica/ui-react/button'
import { Spinner } from '@appica/ui-react/spinner'
import { useEffect, useState } from 'react'

import { errorText, replyErrorText, zeroNewsAccount, zeroNewsConnect, zeroNewsPrepare } from '../lib/api.ts'
import { t } from '../lib/i18n/index.ts'

type Props = {
  /** 宿主状态还没到时先别让点，免得点了没反应或判错就绪。 */
  disabled?: boolean
  /** 连上之后让引导页重读一次宿主状态，「下一步」才会放行。 */
  onChanged?: () => void
}

export function ZeroNewsQuickLink({ disabled = false, onChanged }: Props) {
  /** idle 可点；其余三态都锁住按钮，状态直接写在按钮文案里。 */
  const [stage, setStage] = useState<'idle' | 'preparing' | 'waiting' | 'connecting'>('idle')
  /** 只在出问题时给一句说明（浏览器没弹 / 超时 / 报错）；等确认的常态不重复按钮上的字。 */
  const [note, setNote] = useState('')
  /** 浏览器没自动打开时给的登录链接，单独留住：等待超时只清 note，链接始终在。 */
  const [manualUrl, setManualUrl] = useState('')

  /** 等浏览器确认：每 1.5 秒看一次账号，登录一真就接着连；两分钟没等到退回可再点。 */
  useEffect(() => {
    if (stage !== 'waiting') return undefined
    let active = true
    const timer = setInterval(() => {
      void zeroNewsAccount()
        .then((next) => {
          if (!active || !next || next.ok === false) return
          if (next.login === true) void connectNow()
        })
        .catch(() => { /* 读不到就下一拍再试 */ })
    }, 1500)
    const timeout = setTimeout(() => {
      setStage('idle')
      setNote(t('panel.zeronews.loginTimeout'))
    }, 120_000)
    return () => {
      active = false
      clearInterval(timer)
      clearTimeout(timeout)
    }
    // connectNow 每次渲染都是新的，放进依赖会把计时器重开一遍；它只读当前 setter。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage])

  /** 让宿主起客户端、建隧道；成功后通知引导页刷新状态。 */
  async function connectNow() {
    setStage('connecting')
    setNote('')
    setManualUrl('')
    try {
      const res = await zeroNewsConnect()
      if (res.phase === 'connected') onChanged?.()
      else setNote(replyErrorText(res, t('panel.zeronews.loadFailed')))
    } catch (error) {
      setNote(errorText(error))
    } finally {
      setStage('idle')
    }
  }

  /** 首次接入：装客户端并打开浏览器确认页；老机器直接跳过浏览器那步接着连。 */
  async function start() {
    if (stage !== 'idle') return
    setNote('')
    setManualUrl('')
    setStage('preparing')
    try {
      const res = await zeroNewsPrepare()
      if (!res.ok) {
        setNote(replyErrorText(res, t('panel.zeronews.loadFailed')))
        setStage('idle')
        return
      }
      if (res.already) {
        void connectNow()
        return
      }
      // 链接单独渲染，note 只放状态：两分钟超时换掉 note 时链接还留着给人复制。
      setManualUrl(!res.opened && res.url ? res.url : '')
      setStage('waiting')
    } catch (error) {
      setNote(errorText(error))
      setStage('idle')
    }
  }

  const label = stage === 'preparing'
    ? t('panel.providerRegion.loginPreparing')
    : stage === 'waiting'
      ? t('panel.providerRegion.loginWaiting')
      : stage === 'connecting'
        ? t('panel.providerRegion.loginConnecting')
        : t('panel.providerRegion.login')

  return (
    <>
      <Button variant="primary" size="sm" disabled={disabled || stage !== 'idle'} onClick={() => void start()}>
        {stage !== 'idle' ? <Spinner /> : null}
        {label}
      </Button>
      {note ? <span className="w-full text-xs leading-5 text-foreground-muted">{note}</span> : null}
      {manualUrl ? <span className="w-full text-xs leading-5 text-foreground-muted">{t('panel.zeronews.openFailed', { url: manualUrl })}</span> : null}
    </>
  )
}
