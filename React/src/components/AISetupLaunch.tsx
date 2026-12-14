// 2026-12-15：一键搭建网络入口：自动用默认工作区/默认模型开对话并打开引导页，用户不用选。
import { Button } from '@appica/ui-react/button'
import { useState } from 'react'

import { apiGet, apiPost, errorText, replyErrorText } from '../lib/api.ts'
import { useNotify } from '../lib/notify.ts'

type Options = {
  ok: boolean
  defaultModel: { provider: string; model: string } | null
  error?: { message?: string }
}

const PROMPT = [
  '用户已打开一键搭建网络页面。请先阅读 docs/aliyun-cn-1g-frp-guide.md。',
  '从现在起把网页当作唯一交互入口：每步只在对话里回一句短提示，不在对话里提问，也不要让用户把网页操作再发一遍。',
  '用户确认由页面按钮完成；你每步读写 /api/relay/agent/setup-state 判断当前阶段，按页面阶段执行。',
  '先在本机装好阿里云 CLI、开好终端；不要再跑交互式 configure，凭证由网页直接写入本机 CLI 配置。不要索要、回显或记录 Secret。',
  '在用户选地域前先做一次 IP 归属预查当提示，最终由页面确认。',
].join('\n')

export function AISetupLaunch() {
  const [sending, setSending] = useState(false)
  const notify = useNotify()

  const start = async () => {
    if (sending) return
    setSending(true)
    // 同步打开页面，避开浏览器的弹窗拦截；启动失败也保留页面给用户。
    const page = window.open('/setup-network', '_blank')
    try {
      const options = await apiGet<Options>('/api/relay/ai-diagnosis/options')
      if (!options.ok) throw new Error(replyErrorText(options, '读取默认模型失败'))
      const wanted = options.defaultModel
      const sent = await apiPost<{ ok: boolean; error?: { message?: string } }>('/api/relay/ai-diagnosis/launch', {
        ...(wanted ? { provider: wanted.provider, model: wanted.model } : {}),
        prompt: PROMPT,
      })
      if (!sent.ok) throw new Error(replyErrorText(sent) || '启动对话失败')
      notify('ok', '已打开引导页并创建对话，按页面提示继续。')
    } catch (error) {
      notify('error', errorText(error))
    } finally {
      if (!page || page.closed) window.open('/setup-network', '_blank')
      setSending(false)
    }
  }

  return (
    <Button variant="ghost" size="sm" disabled={sending} onClick={start}>
      {sending ? '启动中…' : '一键搭建网络'}
    </Button>
  )
}
