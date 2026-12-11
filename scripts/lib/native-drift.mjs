// 2026-12-12：热重载前核对「助手源码」与「本机已编产物」是否同一份，防止插件换了、助手还是旧的。
/**
 * 开发机热重载只换插件包，不编译助手；助手二进制来自 build/tailcat-runtime/<平台>/。
 * 隧道助手源码改过却没重编时，插件会去调一个不认识新子命令的旧助手——界面看着重载成功，
 * 功能却完全没变。这里用源码内容指纹把这件事当场查出来。
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const SOURCE_EXTS = new Set([
  '.go', '.mod', '.sum', '.json', '.c', '.h', '.cc', '.cpp', '.m', '.mm', '.swift', '.kt', '.ets',
])
const SKIP_DIRS = new Set(['node_modules', '.git', 'build', 'dist', 'vendor'])

function collect(dir, out = []) {
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) collect(path.join(dir, entry.name), out)
      continue
    }
    if (!SOURCE_EXTS.has(path.extname(entry.name))) continue
    const file = path.join(dir, entry.name)
    let stat
    try { stat = fs.statSync(file) } catch { continue }
    out.push({ file, mtimeMs: stat.mtimeMs })
  }
  return out
}

/** 按文件名与内容算指纹；代码一动、版本文件一动，指纹都会变。 */
export function sourceFingerprint(dir) {
  const files = collect(dir)
  const hash = createHash('sha256')
  let newestMs = 0
  for (const { file, mtimeMs } of files) {
    const rel = path.relative(dir, file).split(path.sep).join('/')
    let content
    try { content = fs.readFileSync(file) } catch { continue }
    hash.update(rel).update('\0').update(content).update('\0')
    if (mtimeMs > newestMs) newestMs = mtimeMs
  }
  return { hash: hash.digest('hex'), count: files.length, newestMs }
}

/**
 * 检查本机隧道助手产物是否与当前源码一致。
 * 没编过产物不算错误：正式包会带平台助手；但**有产物且明显更旧**必须拦住热重载。
 */
export function checkTailcatDrift({ workspace, platform, allowStale = false }) {
  const sourceDir = path.join(workspace, 'tailcat-host')
  if (!fs.existsSync(sourceDir)) return { state: 'no-source', fatal: false, lines: [] }

  const name = platform.startsWith('win32-') ? 'dsh-tailcat-host.exe' : 'dsh-tailcat-host'
  const outDir = path.join(workspace, 'build', 'tailcat-runtime', platform)
  const artifact = path.join(outDir, name)
  if (!fs.existsSync(artifact)) {
    return {
      state: 'no-artifact', fatal: false,
      lines: [`本机没有 ${platform} 的隧道助手产物；这次会沿用包里/盘上现有的助手（可能是旧版）。`],
    }
  }

  const current = sourceFingerprint(sourceDir)
  const stampFile = path.join(outDir, '.source-fingerprint')
  let recorded = ''
  try { recorded = fs.readFileSync(stampFile, 'utf8').trim() } catch { /* 老产物没有指纹 */ }
  let stale
  if (recorded) stale = recorded !== current.hash
  else {
    let artifactMs
    try { artifactMs = fs.statSync(artifact).mtimeMs } catch { artifactMs = 0 }
    stale = current.newestMs > artifactMs
  }
  if (!stale) return { state: 'ok', fatal: false, lines: [] }

  const rebuild = `node tools/build-tailcat-helper.mjs ${platform}`
  const lines = [
    `✖ 隧道助手源码比本机产物新（${platform}）：热重载只会换插件包，不会编译助手。`,
    `  产物：${artifact}`,
    `  请先跑 ${rebuild} 再重载；确认这次不需要新助手可加 --allow-stale-native 跳过。`,
  ]
  return { state: 'stale', fatal: !allowStale, lines }
}
