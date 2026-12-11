// 2026-12-12：QUIC 试点拨号器从装配层拆出——装配层只注入，不承载子进程与注册状态机。
/**
 * tailcat 助手的 `quic-pilot` 子命令：stdin 写要发的数据、stdout 收服务端回显，助手用
 * stderr 的两行标记报注册结果（`quic-pilot-ready <instanceId>` / `quic-pilot-fallback <code>`）。
 * 这里只造字节流与 ready Promise，3 秒窗口、回落计数与失败页都在预览服务里，保持与 TCP 同一套。
 *
 * 注入 `resolveBinary` / `spawn` 只为守卫测试；生产路径复用隧道助手的二进制查找与 Node spawn。
 */
import { EventEmitter } from 'node:events'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const core = require('../relay/core.js')
const { resolveBinary } = require('../tailcat/host-process.cjs')

/** 试点开关只认显式 true：老配置、坏值、手机传来的值都按关。 */
export function quicPilotEnabledOf(state) {
  return Boolean(state && state.quicPilotEnabled === true)
}

/** 中转 UDP 旁挂地址与 TCP 共用 HOST/PORT，从当前选中的中转 URL 取；解析不出就不注入。 */
export function relayAuthorityOf(state) {
  let raw = ''
  try { raw = core.relayAddressesOf(state || {}).relayUrl || '' } catch { return '' }
  try {
    const parsed = new URL(raw)
    const host = String(parsed.hostname || '').replace(/^\[|\]$/g, '')
    if (!host) return ''
    const port = parsed.port || (parsed.protocol === 'wss:' || parsed.protocol === 'https:' ? '443' : '80')
    return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`
  } catch {
    return ''
  }
}

export function createQuicPilotDialer(options = {}) {
  const findBinary = typeof options.resolveBinary === 'function' ? options.resolveBinary : resolveBinary
  const binary = findBinary()
  const relay = String(options.relay || '')
  const instanceId = String(options.instanceId || '')
  const secret = String(options.secret || '')
  if (!binary || !relay || !instanceId) return null
  const launch = typeof options.spawn === 'function' ? options.spawn : spawn

  const READY = 'quic-pilot-ready'
  const FALLBACK = 'quic-pilot-fallback'
  const MAX_STDERR = 64 * 1024

  return (request) => {
    let resolveReady
    let rejectReady
    const ready = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
    let settled = false
    let closed = false
    let child = null
    let stderrTail = ''

    const stream = new EventEmitter()
    stream.destroyed = false
    stream.write = (chunk) => {
      if (closed || !child || !child.stdin || !child.stdin.writable) return false
      return child.stdin.write(chunk)
    }
    stream.pause = () => { try { if (child && child.stdout) child.stdout.pause() } catch { /* 已关 */ } }
    stream.resume = () => { try { if (child && child.stdout) child.stdout.resume() } catch { /* 已关 */ } }

    const markClosed = () => { closed = true; stream.destroyed = true }
    const close = () => {
      if (closed) return
      markClosed()
      try { if (child && child.stdin) child.stdin.end() } catch { /* 已关 */ }
      try { if (child && child.kill) child.kill() } catch { /* 已经退了 */ }
    }
    const fail = (reason) => {
      if (settled) return
      settled = true
      rejectReady(new Error(String(reason || 'quic-pilot-failed')))
    }
    const succeed = () => {
      if (settled) return
      settled = true
      resolveReady(stream)
    }
    const breakStream = (why) => {
      if (!settled) { fail(why); return }
      if (closed) return
      markClosed()
      stream.emit('close', why)
    }

    const args = [
      'quic-pilot',
      '--relay', relay,
      '--instance', instanceId,
      '--secret', secret,
      '--path', String((request && request.path) || ''),
    ]
    try {
      child = launch(binary, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    } catch (error) {
      fail(`dial-failed:${(error && error.code) || (error && error.message) || 'spawn-threw'}`)
      markClosed()
      return { ready, close }
    }
    if (!child) {
      fail('dial-failed:no-child')
      return { ready, close }
    }

    if (child.stdin) child.stdin.on('error', () => {})
    if (child.stdout) {
      child.stdout.on('error', () => breakStream('stream-error'))
      child.stdout.on('data', (chunk) => { if (!closed) stream.emit('data', chunk) })
    }
    if (child.stdin) child.stdin.on('drain', () => { if (!closed) stream.emit('drain') })
    if (child.stderr) {
      if (typeof child.stderr.setEncoding === 'function') child.stderr.setEncoding('utf8')
      child.stderr.on('data', (chunk) => {
        stderrTail += String(chunk)
        for (let at = stderrTail.indexOf('\n'); at >= 0; at = stderrTail.indexOf('\n')) {
          const line = stderrTail.slice(0, at).trim()
          stderrTail = stderrTail.slice(at + 1)
          if (line === READY || line.startsWith(`${READY} `)) {
            const claimed = line.slice(READY.length).trim()
            if (claimed === instanceId) succeed()
            else fail('register-mismatch')
          } else if (line === FALLBACK || line.startsWith(`${FALLBACK} `)) {
            fail(line.slice(FALLBACK.length).trim() || 'fallback')
          }
        }
        if (stderrTail.length > MAX_STDERR) {
          stderrTail = ''
          fail('stderr-overflow')
          close()
        }
      })
    }
    if (typeof child.on === 'function') {
      child.on('error', (error) => fail(`dial-failed:${(error && error.code) || (error && error.message) || 'error'}`))
      child.on('exit', (code, signal) => breakStream(`stream-exit:${code === null ? signal : code}`))
    }

    return { ready, close }
  }
}
