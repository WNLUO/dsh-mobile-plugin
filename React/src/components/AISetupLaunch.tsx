// 2026-12-15：控制台里的“一键搭建网络”入口：选工作区/模型，开页面，并发一条对话让 AI 接手。
import { Button } from '@appica/ui-react/button'
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@appica/ui-react/dialog'
import { useEffect, useState } from 'react'

import { apiGet, apiPost, errorText, replyErrorText } from '../lib/api.ts'

type WorkspaceOption = { workspaceId: string; title: string; path: string }
type ModelOption = { id: string; name: string }
type Options = {
  ok: boolean
  workspaces: WorkspaceOption[]
  models: Array<{ provider: string; displayName: string; models: ModelOption[] }>
  defaultModel: { provider: string; model: string } | null
  error?: { message?: string }
}

const PROMPT = '用户已打开一键搭建网络页面。请先阅读 docs/aliyun-cn-1g-frp-guide.md，然后按页面当前阶段引导用户；只在对话里发固定短句，用户确认都在页面完成。同时在本机提前装好阿里云 CLI、开好终端，并预查一次地域作为提示。'

export function AISetupLaunch() {
  const [open, setOpen] = useState(false)
  const [options, setOptions] = useState<Options | null>(null)
  const [loadError, setLoadError] = useState('')
  const [workspaceId, setWorkspaceId] = useState('')
  const [selection, setSelection] = useState('')
  const [sending, setSending] = useState(false)
  const [result, setResult] = useState('')

  useEffect(() => {
    if (!open) return undefined
    let alive = true
    setLoadError('')
    setResult('')
    void (async () => {
      try {
        const next = await apiGet<Options>('/api/relay/ai-diagnosis/options')
        if (!alive) return
        if (!next.ok) {
          setLoadError(replyErrorText(next, '读取选项失败'))
          setOptions(next)
          return
        }
        setOptions(next)
        setWorkspaceId('')
        const wanted = next.defaultModel
        setSelection(wanted ? `${wanted.provider}\n${wanted.model}` : '')
      } catch (error) {
        if (alive) setLoadError(errorText(error))
      }
    })()
    return () => { alive = false }
  }, [open])

  const start = async () => {
    if (sending) return
    setSending(true)
    setResult('')
    const page = window.open('/setup-network', '_blank')
    try {
      const [provider, model] = selection.split('\n')
      const sent = await apiPost<{ ok: boolean; error?: { message?: string } }>('/api/relay/ai-diagnosis/launch', {
        ...(workspaceId ? { workspaceId } : {}),
        ...(provider && model ? { provider, model } : {}),
        prompt: PROMPT,
      })
      if (!sent.ok) throw new Error(replyErrorText(sent) || '启动失败')
      setResult('已打开页面并创建对话，按页面提示继续。')
    } catch (error) {
      setResult(errorText(error))
    } finally {
      if (!page || page.closed) window.open('/setup-network', '_blank')
      setSending(false)
    }
  }

  return (
    <>
      <Button variant="ghost" size="sm" onClick={() => setOpen(true)}>一键搭建网络</Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>一键搭建网络</DialogTitle>
          </DialogHeader>
          <DialogBody>
            <p className="text-sm">选择工作区和模型后，会打开引导页面并在该工作区创建对话。</p>
            {loadError ? <p className="mt-2 text-sm text-error">{loadError}</p> : null}
            {!options && !loadError ? <p className="mt-2 text-sm">读取中…</p> : null}
            {options?.ok ? (
              <div className="mt-3 space-y-3">
                <label className="block text-sm">
                  <span className="mb-1 block">工作区</span>
                  <select className="w-full rounded-md border px-2 py-1.5" value={workspaceId} onChange={(e) => setWorkspaceId(e.target.value)}>
                    <option value="">默认工作区</option>
                    {options.workspaces.map((item) => (
                      <option key={item.workspaceId || item.path} value={item.workspaceId}>{item.title || item.path}</option>
                    ))}
                  </select>
                </label>
                <label className="block text-sm">
                  <span className="mb-1 block">模型</span>
                  <select className="w-full rounded-md border px-2 py-1.5" value={selection} onChange={(e) => setSelection(e.target.value)}>
                    <option value="">默认模型</option>
                    {options.models.map((group) => (
                      <optgroup key={group.provider} label={group.displayName}>
                        {group.models.map((model) => (
                          <option key={`${group.provider}\n${model.id}`} value={`${group.provider}\n${model.id}`}>{model.name}</option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                </label>
                {result ? <p className="text-sm">{result}</p> : null}
              </div>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" size="sm" onClick={() => setOpen(false)}>取消</Button>
            <Button size="sm" disabled={sending || !options?.ok} onClick={start}>{sending ? '启动中…' : '开始'}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
