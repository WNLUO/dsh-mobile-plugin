// 2026-11-30：五类真实操作的按设备时间，经 snapshot 的 interactions 交给外部工具。
'use strict'

/**
 * 「手机上最近来过没有」+「哪台手机真的做过事」。
 *
 * `note()` 还是那一个全局时间戳：移动端守卫每放行一个带有效 token 的请求就叫一次
 * （401 不算），引导最后一页靠它把「等手机扫码」变成真结论。
 *
 * `noteInteraction()` 是另一回事：只有发消息、回答问题、审批、建会话、打开文件这五类动作
 * **成功回包后**才叫，心跳、流续订、扩展取数与状态轮询都不算。时间落在凭据记录上，按
 * deviceId 读回映射，经 `snapshot()` 和控制面现有的 `mobileActivity` 状态出口给外部工具。
 * 记账坏了只影响这份展示数据，绝不影响请求结果。
 *
 * 放在模块作用域就够 —— 一个进程就是一个宿主，插件的代被换掉时这些账跟着重置。
 */

let lastMobileAt = 0
let provider = null
/** 发消息的去重按 clientMessageId，与会话侧那张幂等表同一口径：只活在本进程。 */
const messageIds = new Map()
const MAX_MESSAGE_IDS = 1024

/** 路由 → 动作。只有这张表里的路径会被包装层盯住。 */
const INTERACTION_ACTIONS = new Map([
  ['/api/mobile/v1/session/send', 'message'],
  ['/api/mobile/v1/question/respond', 'question'],
  ['/api/mobile/v1/approval/respond', 'approval'],
  ['/api/mobile/v1/session/new', 'session'],
  ['/api/mobile/v1/file/read', 'file'],
])

/** 装配期注入凭据库与实例号取值器；反复调用只用最后一份。 */
function configure(deps) {
  provider = deps && typeof deps === 'object' ? deps : null
}

/** 记一次「手机来过」。守卫里调用；异常一律吞掉——记账坏了也只是面板少一个确认。 */
function note() {
  lastMobileAt = Date.now()
}

/**
 * 记一次真实操作。成功与否由调用方（路由包装层）判，这里只管去重与落账。
 * 发消息沿用 clientMessageId 去重：离线重投拿到同一条回执时不刷新。
 */
function noteInteraction(record, action, options = {}) {
  if (![...INTERACTION_ACTIONS.values()].includes(action)) return false
  const credentials = provider && provider.credentials
  if (!credentials || typeof credentials.noteInteraction !== 'function') return false
  const deviceId = String(record && record.deviceId || '').trim()
  if (!deviceId) return false
  const clientMessageId = action === 'message' && typeof options.clientMessageId === 'string'
    ? options.clientMessageId.trim() : ''
  // 与会话侧那张幂等表同一把键：按会话 + clientMessageId，再加 deviceId 隔离。
  const sessionKey = `${deviceId}\u0000${typeof options.sessionId === 'string' ? options.sessionId.trim() : ''}`
  if (clientMessageId && messageIds.get(sessionKey) === clientMessageId) return false
  let ok = false
  try {
    ok = credentials.noteInteraction(record) === true
  } catch { /* 记账不影响这次请求 */ }
  if (ok && clientMessageId) {
    if (messageIds.size >= MAX_MESSAGE_IDS) messageIds.delete(messageIds.keys().next().value)
    messageIds.set(sessionKey, clientMessageId)
  }
  return ok
}

/**
 * 把一条移动路由包上「成功才记账」。劫 `res.end` 看写出去的状态码与信封体：
 * 这里在守卫内层，见到的是明文响应，不用管协议 v2 的封包。
 */
function withInteractionNote(path, handler) {
  const action = INTERACTION_ACTIONS.get(path)
  if (!action || typeof handler !== 'function') return handler
  return async (ctx, req, res) => {
    const originalEnd = res && typeof res.end === 'function' ? res.end.bind(res) : null
    let wrappedEnd = null
    if (originalEnd) {
      const wrapped = (chunk, ...rest) => {
        if (res.end === wrappedEnd) res.end = originalEnd
        try {
          const status = Number(res.statusCode) || 200
          let ok = status >= 200 && status < 300
          if (ok && (typeof chunk === 'string' || Buffer.isBuffer(chunk))) {
            const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk
            try {
              const payload = JSON.parse(text)
              if (payload && typeof payload === 'object' && payload.ok === false) ok = false
            } catch { /* 文件字节不是 JSON，按状态码算成功 */ }
          }
          if (ok) noteInteraction(req && req.__dshRecord, action, {
            clientMessageId: req && req.body && req.body.clientMessageId,
            sessionId: req && req.body && req.body.sessionId,
          })
        } catch { /* 记账不影响请求 */ }
        return originalEnd(chunk, ...rest)
      }
      wrappedEnd = wrapped
      res.end = wrapped
    }
    try {
      return await handler(ctx, req, res)
    } finally {
      // 流没结束时把钩子摘干净；守卫自己换过 res.end 就不覆盖它的那一层。
      if (res && wrappedEnd && res.end === wrappedEnd) res.end = originalEnd
    }
  }
}

/** 面板读的快照。`0` = 从来没来过；interactions 按 deviceId，0 = 没做过真实操作。 */
function snapshot() {
  const credentials = provider && provider.credentials
  let interactions = {}
  if (credentials && typeof credentials.interactionsOf === 'function') {
    try {
      const instanceId = typeof provider.instanceId === 'function' ? provider.instanceId() : provider.instanceId
      interactions = credentials.interactionsOf(instanceId) || {}
    } catch { /* 读不到就当未知 */ }
  }
  return { lastMobileAt, interactions }
}

module.exports = { note, noteInteraction, withInteractionNote, configure, snapshot, INTERACTION_ACTIONS }
