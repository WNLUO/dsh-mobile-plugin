// 2026-12-17：一键搭建页右侧的对话预览：只读展示盯流程那条会话最近几句话，证明 AI 已经在盯着。
/**
 * 为什么只读：搭建页上的用户此刻在选地区、付钱、等部署，需要的是一眼看到「AI 在」，而不是
 * 在页面上再开一套聊天。读消息走 `GET /api/relay/agent/setup-chat`（宿主按 setup-state 里
 * 那一条 sessionId 取最近几条），发消息仍旧回 DSH 的对话页，这里不提供输入框。
 *
 * 新消息进来时列表自动推到底，翻上去也能上下滑；窄屏不摆，免得盖住正文。
 */
import { useEffect, useRef, useState } from 'react'

import { apiGet } from '../lib/api.ts'

type ChatMessage = { role: 'user' | 'assistant'; text: string; time: number }
type ChatReply = { ok: boolean; sessionId?: string; messages?: ChatMessage[]; error?: { message?: string } }

/** 对话里 AI 回一句话可能要几秒，3 秒一拍够用，也不至于让页面一直打宿主。 */
const POLL_MS = 3000
const VISIBLE_MESSAGES = 6

export function SetupChatHud({ sessionId }: { sessionId: string }) {
  const [messages, setMessages] = useState<ChatMessage[]>([])
  const [failed, setFailed] = useState(false)
  const [collapsed, setCollapsed] = useState(false)
  const listRef = useRef<HTMLDivElement | null>(null)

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

  // 新内容进来自动推到底；用户往上翻过之后，下一次新消息仍回到最新那句。
  useEffect(() => {
    const list = listRef.current
    if (list) list.scrollTop = list.scrollHeight
  }, [messages])

  if (!sessionId) return null

  const joined = messages.some((message) => message.role === 'assistant')

  return (
    <aside className="fixed right-4 top-32 z-40 hidden w-72 flex-col overflow-hidden rounded-xl border border-border bg-background shadow-xl 2xl:flex">
      <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-3">
        <span className="flex items-center gap-2 text-sm font-medium text-foreground-strong">
          <span className={`h-2 w-2 rounded-full ${joined ? 'bg-primary' : 'animate-pulse bg-foreground-muted'}`} />
          {joined ? 'AI 已接入' : '等 AI 回话'}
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
        <div ref={listRef} className="flex max-h-72 flex-col gap-2 overflow-y-auto px-4 py-3">
          {messages.length === 0 ? (
            <p className="shrink-0 rounded-lg bg-background-muted px-3 py-2 text-xs text-foreground-muted">等 AI 回第一句话…</p>
          ) : messages.map((message, index) => (
            <div
              key={`${message.time}-${index}`}
              className={`shrink-0 rounded-lg px-3 py-2 text-xs leading-5 ${message.role === 'assistant' ? 'bg-background-muted text-foreground-strong' : 'border border-border text-foreground-muted'}`}
            >
              <span className="mb-1 block text-[10px] font-medium text-foreground-muted">{message.role === 'assistant' ? 'AI' : '你'}</span>
              {message.text}
            </div>
          ))}
        </div>
      )}
      {!collapsed && failed ? <p className="border-t border-border px-4 py-2 text-xs text-error">预览断了一下，AI 那边还在对话里。</p> : null}
    </aside>
  )
}
