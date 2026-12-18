// 2026-12-18：拨号目标改成按请求现读（中转地址跟运行时线路、开关与实例号跟当前状态），不再吃挂载快照。
// 2026-12-18：注册帧带 headers——预览出示的设备凭据随这条流回到宿主自己的路由，不带就是 401。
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

/**
 * 注册帧要带的头，转成助手认的 `--header <名: 值>` 参数（可重复）。
 *
 * 预览把手机这次升级请求出示的设备凭据交过来；中转按白名单挑完会随 WS_UPGRADE 交给宿主，
 * 宿主再用它判一次 `/api/mobile/v1/preview` 的鉴权。空名字、非字符串、空值一律不发——
 * 少发一个头比发一个空值更早暴露问题（助手/中转都不会把空凭据当通过）。
 */
function headerArgsOf(headers) {
  if (!headers || typeof headers !== 'object') return []
  const args = []
  for (const [name, raw] of Object.entries(headers)) {
    const key = String(name || '').trim()
    const value = Array.isArray(raw) ? raw[0] : raw
    if (!key || typeof value !== 'string') continue
    const text = value.trim()
    if (!text) continue
    args.push('--header', `${key}: ${text}`)
  }
  return args
}

export function createQuicPilotDialer(options = {}) {
  const findBinary = typeof options.resolveBinary === 'function' ? options.resolveBinary : resolveBinary
  const binary = findBinary()
  const launch = typeof options.spawn === 'function' ? options.spawn : spawn
  // 没装助手二进制就没有这条管道，整个不注入（与从前一致）。
  if (!binary) return null
  // `relay` / `instanceId` / `secret` 既收字符串也收取值器：运行期换线、换身份、开开关之后要按
  // 新的值拨，装配层给的是取值器（见 impl.js）。缺值的那一发回 null，由预览当场回落 WSS。
  const read = (value) => (typeof value === 'function' ? value() : value)

  const READY = 'quic-pilot-ready'
  const FALLBACK = 'quic-pilot-fallback'
  const MAX_STDERR = 64 * 1024

  return (request) => {
    const relay = String(read(options.relay) || '')
    const instanceId = String(read(options.instanceId) || '')
    const secret = String(read(options.secret) || '')
    // 没有中转地址 / 实例号：这一发拨不了（换线中、或试点开关刚关掉），交给预览回落。
    if (!relay || !instanceId) return null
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
      ...headerArgsOf(request && request.headers),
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
