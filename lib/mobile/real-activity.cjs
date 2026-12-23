// 2026-12-14：可选的真实操作日志（relay.json 的 activityLogFile，默认空 = 不写）。供本机其它工具判断
// 「人此刻是不是在用手机」：每台设备 30 秒最多一行 JSONL，只记设备 id / 型号 / 平台与操作类型。
'use strict'
// ai-hub-real-activity-v1：只记明确的用户动作，不把后台取数当成人在使用。
const fs = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { requestIdOf } = require('./idempotency.js')

const INTERVAL_MS = 30_000
const MAX_BYTES = 512 * 1024
// Outbox retries come back within minutes; a day covers them with room to spare and keeps the table bounded.
const SEEN_TTL_MS = 24 * 60 * 60 * 1000
const SEEN_MAX = 4096
const ACTIONS = new Set([
  'session/send', 'session/new', 'session/stop', 'session/rename', 'session/fork',
  'session/select-model', 'session/model-option', 'session/team-mode',
  'session/goal', 'session/queue/update', 'question/respond', 'approval/respond',
  'workspace/create', 'workspace/add-directory', 'workspace/delete', 'workspace/move', 'workspace/move-session',
  'workspace/rename', 'workspace/archive-session', 'workspace/unarchive-session',
  'workspace/pin-session', 'workspace/unpin-session', 'workspace/clear-archived',
  'directory/create',
  'session/file', 'session/archive', 'file/read',
])
const READ_ACTIONS = new Set([
  'session/step', 'session/search', 'session-log',
])

function requestType(req) {
  const pathname = String(req?.url || req?.originalUrl || '').split('?')[0]
  const prefix = '/api/mobile/v1/'
  if (!pathname.startsWith(prefix)) return null
  const type = pathname.slice(prefix.length)
  const method = String(req.method || 'GET').toUpperCase()
  // shortcut: 无法从请求区分手动与自动刷新，未知路由和整个 extension/data 暂不计，获得可靠交互信号后再扩充。
  return (method === 'POST' && ACTIONS.has(type)) || (method === 'GET' && READ_ACTIONS.has(type)) ? type : null
}

function createActivityLogger(file = join(tmpdir(), 'ai-hub-activity.log'), now = Date.now) {
  const lastWritten = new Map()
  // key -> first seen at; insertion order is age order, so pruning walks from the front.
  const seenRequests = new Map()
  const prune = (at) => {
    for (const [key, seenAt] of seenRequests) {
      if (seenRequests.size <= SEEN_MAX && at - seenAt < SEEN_TTL_MS) break
      seenRequests.delete(key)
    }
  }
  return (req, record) => {
    const type = requestType(req)
    if (!type || typeof record?.deviceId !== 'string' || !record.deviceId) return
    const body = req.body
    const messageId = type === 'session/send' && typeof body?.clientMessageId === 'string' ? body.clientMessageId : ''
    const replyId = (type === 'question/respond' || type === 'approval/respond') && typeof body?.rpcId === 'string' ? body.rpcId : ''
    const requestId = messageId || replyId || requestIdOf(req, body)
    // 未解封/无稳定身份的写请求无法辨认重投；不读走业务请求体，也不据它判断人在场。
    if (String(req.method || 'GET').toUpperCase() === 'POST' && (!body || !requestId)) return
    if ((type === 'session/file' || type === 'file/read') && body.offset !== undefined && body.offset !== 0) return
    const at = now()
    if (requestId) {
      const key = JSON.stringify([record.deviceId, type, messageId || replyId ? body.sessionId : '', requestId])
      if (seenRequests.has(key)) return
      // 首次请求即占位，即使它落在节流期内；重投不能等窗口过后再冒充一次操作。
      seenRequests.set(key, at)
      prune(at)
    }
    if (at - (lastWritten.get(record.deviceId) ?? -Infinity) < INTERVAL_MS) return
    // 只取鉴权记录的三格元信息；绝不序列化凭据记录、请求头、查询串或请求体。
    const text = (value, limit) => typeof value === 'string' ? value.slice(0, limit) : ''
    const line = JSON.stringify({ at: new Date(at).toISOString(), type,
      deviceId: text(record.deviceId, 160), model: text(record.model, 160), platform: text(record.platform, 64) }) + '\n'
    try {
      let size = 0
      try { size = fs.statSync(file).size } catch (error) { if (error.code !== 'ENOENT') throw error }
      if (size + Buffer.byteLength(line) > MAX_BYTES) fs.renameSync(file, file + '.1')
      fs.appendFileSync(file, line, { encoding: 'utf8', mode: 0o600 })
      lastWritten.set(record.deviceId, at)
    } catch { /* 活动记账失败不影响业务请求；不输出可能含凭据的异常。 */ }
  }
}

/** 装配层用：路径每次现读（relay.json 的 activityLogFile），空串不写；换路径时节流表跟着换一份。 */
function createConfiguredActivityLogger(fileOf) {
  let current = null
  return (req, record) => {
    const raw = fileOf()
    const file = typeof raw === 'string' ? raw.trim() : ''
    if (!file) return
    if (!current || current.file !== file) current = { file, note: createActivityLogger(file) }
    current.note(req, record)
  }
}

module.exports = { createActivityLogger, createConfiguredActivityLogger, requestType, INTERVAL_MS, MAX_BYTES }
