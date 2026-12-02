/**
 * IM 面板专用接口：会话列表/消息/发送/工作区切换。
 * 挂载在 /api/dsh-mobile-im/panel/*，与插件原有管理接口共用同一套本机来源与写请求校验。
 */
import { randomUUID } from 'node:crypto'

import { normalizeWorkspacePath } from './engine/assistant-settings.js'
import { sameWorkspacePath } from './engine/workspace-path.js'

function listWorkspaces(manager) {
  const registry = manager.ctx.get?.('workspaceRegistry')
  let items = []
  try {
    items = typeof registry?.list === 'function' ? registry.list() ?? [] : []
  } catch {
    items = []
  }
  const workspaces = (Array.isArray(items) ? items : [])
    .map((item) => ({
      id: String(item?.workspaceId ?? item?.id ?? ''),
      path: String(item?.path ?? ''),
      title: String(item?.title ?? ''),
    }))
    .filter((item) => item.path)
  const defaultCwd = manager.currentWorkspace()
  if (defaultCwd && !workspaces.some((item) => sameWorkspacePath(item.path, defaultCwd))) {
    workspaces.unshift({ id: 'default', path: defaultCwd, title: '' })
  }
  return workspaces
}

function listSessions(manager) {
  return manager.channelSessions().flatMap((group) => (group.sessions ?? []).map((item) => ({
    id: String(item?.sessionId ?? ''),
    channel: group.platform,
    accountId: group.accountId,
    label: group.label,
    title: String(item?.title ?? group.label ?? ''),
    cwd: String(item?.cwd ?? ''),
    updatedAt: String(item?.updatedAt ?? ''),
  }))).filter((item) => item.id)
}

async function readMessages(manager, sessionId) {
  const controller = manager.ctx.get?.('sessionController')
  if (!controller?.follow)
    throw new Error('当前宿主不支持读取会话记录')
  const signal = new AbortController().signal
  const stream = await controller.follow({ address: { kind: 'session', sessionId }, maxMessages: 50 }, signal)
  let frame
  if (stream && typeof stream[Symbol.asyncIterator] === 'function') {
    for await (const item of stream) { frame = item; break }
  } else if (Array.isArray(stream)) {
    frame = stream[0]
  }
  const records = frame?.records ?? []
  return records
    .filter((record) => record?.type === 'event' && record.event)
    .map((record) => record.event)
    .filter((event) => event?.type === 'user/message' || event?.type === 'assistant/message')
    .map((event) => {
      const content = event.data?.message?.content ?? event.data?.content ?? []
      const text = (Array.isArray(content) ? content : [])
        .filter((part) => part?.type === 'text')
        .map((part) => String(part.text ?? ''))
        .join('\n')
      if (!text.trim())
        return null
      return {
        role: event.type === 'assistant/message' ? 'assistant' : 'user',
        text,
        at: String(event.data?.createdAt ?? event.data?.at ?? ''),
      }
    })
    .filter(Boolean)
}

async function sendMessage(manager, sessionId, text) {
  const controller = manager.ctx.get?.('sessionController')
  if (!controller?.prompt)
    throw new Error('当前宿主不支持会话输入')
  const requestId = randomUUID()
  await controller.prompt(
    { requestId, sessionId, mode: 'queue', content: [{ type: 'text', text }] },
    new AbortController().signal,
  )
  return requestId
}

async function switchWorkspace(manager, sessionId, cwd) {
  const binding = manager.engine.router.bindingForSession(sessionId)
  if (!binding)
    throw new Error('会话没有关联的聊天，无法切换工作区')
  const record = manager.sessions.findSession(sessionId)
  const next = await manager.engine.router.rotate(
    binding.channelId, binding.kind, binding.chatId,
    String(record?.title ?? 'DSH'), { cwd },
  )
  return String(next?.sessionId ?? '')
}

/** 命中面板路由返回 true；其余交回原 dispatch 走 404。 */
export async function handlePanelApi(manager, method, parts, readBody, send) {
  if (parts[0] === 'workspaces' && parts.length === 1 && method === 'GET') {
    send(200, { ok: true, workspaces: listWorkspaces(manager), cwd: manager.currentWorkspace() })
    return true
  }

  if (parts[0] === 'sessions' && parts.length === 1 && method === 'GET') {
    send(200, { ok: true, sessions: listSessions(manager) })
    return true
  }

  const sessionId = parts[0] === 'sessions' && parts.length >= 2 ? parts[1] : ''
  if (sessionId) {
    if (!manager.sessions.findSession(sessionId)) {
      send(404, { ok: false, error: '会话不存在' })
      return true
    }
    if (parts[2] === 'messages' && parts.length === 3 && method === 'GET') {
      try {
        send(200, { ok: true, messages: await readMessages(manager, sessionId) })
      } catch (error) {
        send(500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
      return true
    }
    if (parts[2] === 'send' && parts.length === 3 && method === 'POST') {
      const body = await readBody()
      const text = String(body?.text ?? '').trim()
      if (!text) {
        send(400, { ok: false, error: '消息不能为空' })
        return true
      }
      try {
        const requestId = await sendMessage(manager, sessionId, text)
        send(200, { ok: true, requestId })
      } catch (error) {
        send(500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
      return true
    }
    if (parts[2] === 'workspace' && parts.length === 3 && method === 'POST') {
      const body = await readBody()
      const cwd = normalizeWorkspacePath(body?.cwd)
      if (!cwd) {
        send(400, { ok: false, error: '请选择工作区' })
        return true
      }
      const workspaceError = manager.workspaceSaveError(cwd)
      if (workspaceError) {
        send(400, { ok: false, error: workspaceError })
        return true
      }
      try {
        const nextId = await switchWorkspace(manager, sessionId, cwd)
        send(200, { ok: true, sessionId: nextId, sessions: listSessions(manager) })
      } catch (error) {
        send(500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
      return true
    }
  }

  return false
}
