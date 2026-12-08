// IPv6 候选的本机「退休地址」探测：读系统网卡详情，把 preferred_lft 归零 / 标了 deprecated
// 的地址认出来，供候选生成直接过滤。Node 的 os.networkInterfaces() 不带这个状态，只能问系统。
//
// 这是旁路优化，不是可达性保证：任何读不到、解析不出、命令不存在的情况都退化成空集合（不过滤），
// 绝不让候选生成抛错或断链；真正的可达性由 ipv6-liveness 那层和手机侧实测兜底。
// 电信 PPPoE 重拨换前缀后，旧地址会先进入 deprecated 再消失 —— 这段窗口里它仍挂在网卡上、
// 看起来像正常全球单播，却已经收不到外面的连接，正是手机白等一次超时的来源。
// 反馈修复：补上 win32 分支，把 netsh 标了 Deprecated / Pref. Life 为 0 的地址也认进退休名单，否则 Windows 上这层过滤恒为空、废弃地址挤占 IPv6 候选上限。
// 反馈修复（issue #90）：netsh 是 Windows 控制台程序，默认会给子进程开可见窗口；常驻下每 5 秒一次就是反复闪黑窗，这里必须隐藏。
'use strict'

const { execFileSync } = require('node:child_process')

const CACHE_TTL_MS = 5 * 1000
const PROBE_TIMEOUT_MS = 3000

/** 模块级缓存：同一批候选生成（二维码 / connection-info / 总控上报）共用一次系统读取。 */
let cached = null

/**
 * 从 ifconfig / ip -6 addr 的输出里认退休地址。
 *
 * macOS：`inet6 240e:... prefixlen 64 autoconf deprecated pltime 0 vltime ...`
 * Linux：`inet6 240e:.../64 scope global deprecated ...` 下一行 `valid_lft ... preferred_lft 0sec`
 * 只认 inet6 行上的 deprecated / pltime 0，以及紧跟其后的 preferred_lft 0sec。别的文本一律不算
 * 答案 —— 读不出就当没有，宁可多报一条让手机探一次，也不能把还在用的地址误踢。
 */
function parseRetiredAddresses(text) {
  const out = []
  const seen = new Set()
  let lastAddress = null
  const retire = (address) => {
    const key = address.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      out.push(key)
    }
  }
  for (const line of String(text || '').split(/\r?\n/)) {
    const hit = /^\s*inet6\s+([0-9a-fA-F:]+)(?:\/\d+)?\s*(.*)$/.exec(line)
    if (hit) {
      lastAddress = hit[1]
      const rest = hit[2]
      // macOS 把 deprecated / pltime 0 写在 inet6 行上；有就直接收。
      if (/\bdeprecated\b/i.test(rest) || /\bpltime\s+0\b/i.test(rest)) retire(lastAddress)
      continue
    }
    // Linux 把 lifetime 写在 inet6 的下一行：preferred_lft 归零就是退休。
    if (lastAddress && /\bpreferred_lft\s+0sec\b/i.test(line)) retire(lastAddress)
  }
  return out
}

/**
 * Windows：`netsh interface ipv6 show addresses` 的数据行形如
 * `Temporary  Deprecated  23h58m22s  0s  2001:470:...:3445`（列：类型 / DAD 状态 / 有效 / 首选 / 地址）。
 * 表头、接口标题、分隔线没有 IPv6 地址，一律跳过；地址后面可能带 `%12` 之类的作用域后缀，只取裸地址。
 * 列间距、列顺序、系统语言都会变，所以只认两个稳定信号：DAD 状态里的 deprecated（英文系统），
 * 以及地址之前某一列写成 0 生命周期（0 / 0s / 0sec，跨语言稳定）。读不出就回空，不过滤。
 */
function parseNetshRetiredAddresses(text) {
  const out = []
  const seen = new Set()
  const retire = (address) => {
    const key = address.toLowerCase()
    if (!seen.has(key)) {
      seen.add(key)
      out.push(key)
    }
  }
  for (const line of String(text || '').split(/\r?\n/)) {
    const tokens = line.trim().split(/\s+/)
    let address = null
    let addressAt = -1
    for (let i = 0; i < tokens.length; i += 1) {
      const bare = tokens[i].split('%')[0]
      if (/^[0-9a-fA-F:]+$/.test(bare) && (bare.match(/:/g) || []).length >= 2) {
        address = bare
        addressAt = i
        break
      }
    }
    if (!address) continue
    const zeroLifetime = tokens.slice(0, addressAt).some((token) => /^0[a-z]*$/i.test(token))
    if (/\bdeprecated\b/i.test(line) || zeroLifetime) retire(address)
  }
  return out
}

function commandFor(platform) {
  if (platform === 'darwin') return { cmd: 'ifconfig', args: ['-a'] }
  if (platform === 'linux') return { cmd: 'ip', args: ['-6', 'addr', 'show'] }
  if (platform === 'win32') return { cmd: 'netsh', args: ['interface', 'ipv6', 'show', 'addresses'] }
  // 其余平台输出形态未知，读不出就不过滤（还有 liveness 与手机实测兜底）。
  return null
}

/**
 * 当前退休的 IPv6 地址（裸地址字符串）。`platform` / `execFileSync` / `now` 可注入，守卫不用真 fork 进程。
 * 读不到一律回空数组，并按 TTL 缓存，避免每次取候选都 fork 一次。
 */
function retiredAddresses(options = {}) {
  const platform = typeof options.platform === 'string' ? options.platform : process.platform
  const now = typeof options.now === 'function' ? options.now() : Date.now()
  const ttlMs = Number(options.ttlMs) > 0 ? Number(options.ttlMs) : CACHE_TTL_MS
  if (cached && cached.platform === platform && now - cached.at < ttlMs) return cached.value
  let value = []
  const command = commandFor(platform)
  const execOptions = {
    encoding: 'utf8',
    timeout: PROBE_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
    maxBuffer: 1 << 20,
  }
  const exec = typeof options.execFileSync === 'function' ? options.execFileSync : (cmd, args) => execFileSync(cmd, args, execOptions)
  if (command) {
    const parse = platform === 'win32' ? parseNetshRetiredAddresses : parseRetiredAddresses
    try {
      value = parse(exec(command.cmd, command.args, execOptions))
    } catch {
      value = []
    }
  }
  cached = { platform, at: now, value }
  return value
}

function reset() { cached = null }

module.exports = { parseRetiredAddresses, parseNetshRetiredAddresses, retiredAddresses, reset }
