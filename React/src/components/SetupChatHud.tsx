// 2026-12-17：一键搭建页右侧的对话预览：只读展示盯流程那条会话最近几句话，证明 AI 已经在盯着。
/**
 * 为什么只读：搭建页上的用户此刻在选地区、付钱、等部署，需要的是一眼看到「AI 在」，而不是
 * 在页面上再开一套聊天。读消息走 `GET /api/relay/agent/setup-chat`（宿主按 setup-state 里
 * 那一条 sessionId 取最近几条），发消息仍旧回 DSH 的对话页，这里不提供输入框。
 *
 * 窄屏不摆：这一块是给大屏留的侧栏，屏幕不够宽时它会盖住正文，宁可不显示。
 */
import { useEffect, useState } from 'react'

import { apiGet } from '../lib/api.ts'

type ChatMessage = { role: 'user' | 'assistant'; text: string; time: number }
type ChatReply = { ok: boolean; sessionId?: string; messages?: ChatMessage[]; error?: { message?: string } }

/** 对话里 AI 回一句话可能要几秒，5 秒一拍够用，也不至于让页面一直打宿主。 */
const POLL_MS = 5000
const VISIBLE_MESSAGES = 3

export function SetupChatHud({ sessionId }: { sessionId: string }) {
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [failed, setFailed] = useState(false)
  const [collapsed, setCollapsed] = useState(false)

  useEffect(() => {
    if (!sessionId) {
      setMessages([])
      return
    }
    let alive = true
    const tick = async () => {
      try {
        const reply = await apiGet<ChatReply>('/api/relay/agent/setup-chat', { timeoutMs: 8000 })
        if (!alive) return
        if (!reply.ok) {
          setFailed(true)
          return
        }
        setFailed(false)
        setMessages(Array.isArray(reply.messages) ? reply.messages.slice(-VISIBLE_MESSAGES) : [])
      } catch {
        if (alive) setFailed(true)
      }
    }
    void tick()
    const timer = window.setInterval(() => { void tick() }, POLL_MS)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [sessionId])

  if (!sessionId) return null

  const joined = messages.some((message) => message.role === 'assistant')

  return (
    <aside className="fixed right-4 top-32 z-40 hidden w-72 flex-col overflow-hidden rounded-xl border border-border bg-background shadow-xl 2xl:flex">
      <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
        <span className="flex items-center gap-2 text-sm font-medium text-foreground-strong">
          <span className={`h-2 w-2 rounded-full ${joined ? 'bg-primary' : 'animate-pulse bg-foreground-muted'}`} />
          {joined ? 'AI 已接入' : '正在接入…'}
        </span>
        <button
          type="button"
          className="text-xs text-foreground-muted transition-colors hover:text-foreground-strong"
          onClick={() => setCollapsed((value) => !value)}
        >
          {collapsed ? '展开' : '收起'}
        </button>
      </div>
      {!collapsed && (
        <>
          <p className="px-4 pt-3 text-xs leading-5 text-foreground-muted">
            正在盯着这一轮配置，遇到问题会接着处理；想追问请回 DSH 的对话页里说。
          </p>
          <div className="flex flex-col gap-2 px-4 py-3">
            {messages.length === 0 ? (
              <p className="rounded-lg bg-background-muted px-3 py-2 text-xs text-foreground-muted">等 AI 回第一句话…</p>
            ) : messages.map((message, index) => (
              <div
                key={`${message.time}-${index}`}
                className={`rounded-lg px-3 py-2 text-xs leading-5 ${message.role === 'assistant' ? 'bg-background-muted text-foreground-strong' : 'border border-border text-foreground-muted'}`}
              >
                <span className="mb-1 block text-[10px] font-medium text-foreground-muted">{message.role === 'assistant' ? 'AI' : '你'}</span>
                {message.text}
              </div>
            ))}
          </div>
          {failed ? <p className="border-t border-border px-4 py-2 text-xs text-error">预览断了一下，AI 那边还在对话里。</p> : null}
        </>
      )}
    </aside>
  )
}
