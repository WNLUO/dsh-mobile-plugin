#!/usr/bin/env node
// 2026-12-26：运行时 pnpm 位置随新版 DSH 迁到 Resources/runtime，重载脚本按 DSH_INSTALL_DIR 兜底找。
// 端口发现必须认完整控制面：半壳只答 status，选错会把重载的 404 误判成「要重启 DSH」。
// 2026-12-31：本机可能同时跑 DSH 与桌面端实例，按 DSH_WEB_URL / 安装根认当前宿主，网关拒写不再误报重启。
// 开发安装包携带本机已编译的桌面隧道助手，重载与重启使用同一份产物。
/**
 * 开发机：把仓库里的插件改动**装进 profile**，再让它**就地重新装载**（不重启 DSH）。
 *
 * 宿主加载的是 profile 里装着的那一份，而 profile 的依赖声明写的是一个 `file:` 指向的 tgz。
 * 逐份拷文件虽然能让就地重载生效，但**那份安装不是声明的产物**：重启时宿主按
 * `package.json` + `pnpm-lock.yaml` 重跑安装，装回来又是冻结的旧 tgz，表现是「热重载过了、
 * 重启又是旧版」。所以默认走 `npm pack` → 放进 profile → 声明与锁文件指过去 → 用运行时
 * 自带的 pnpm 装一遍 → 就地重载，装完盘上那份就是声明的那一份。profile 是 hoisted 布局、
 * `realpath` 不变，所以装完不用重启。
 *
 * 换得掉 `lib/impl.js` 及它 require 进来的 **CJS** 子模块；换不掉**外壳自己**（`lib/index.js`
 * + `lib/shell/*`）和 `lib/agent/*.js` 这类被 createRequire 加载的 **ESM 子模块** —— Node
 * 26 下 require(esm) 进的是 ESM 映射，清 require.cache 清不到，同 realpath 覆盖后仍跑旧代。
 * 所以改了 agent 口必须重启一次 DSH（正式 OTA 换新目录 realpath 不受影响，只坑开发态）。
 * `--only` 只拷指定文件、不落安装声明，重启会退回声明里那一份。端口默认扫本机监听端口，
 * 挑同时答得出 `/api/relay/status` 与 `/api/relay/update/status` 的完整控制面（半壳只答前者），
 * 多个完整控制面并存时优先当前会话的 `DSH_WEB_URL`、再按安装根匹配，别打进另一个桌面端实例。
 *
 * 用法：`--dry-run` 只看会做什么、`--only <文件…>` 只推几个文件、`--port <端口>` 指定宿主、
 * `--allow-stale-native` 明确承认本机助手产物是旧的（默认会拦住）。
 */

import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { describeDrift, verifyReload } from './lib/reload-verdict.mjs'
import { checkTailcatDrift } from './lib/native-drift.mjs'
import { shellFiles } from '../lib/shell/loaded-files.js'
import { resolveRuntimePnpm } from './lib/runtime-pnpm.mjs'

const PLUGIN_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const PLUGIN_PKG = 'dsh-mobile-plugin'
/** 开发包名带时间戳：保证每次装的是「刚打出来这一份」，而不是 pnpm 认出来的同名旧包。 */
const DEV_TARBALL_PREFIX = `${PLUGIN_PKG}-dev-`
/** profile 里留几份开发包与几份安装目录备份：回滚只要最近那几份。 */
const DEV_TARBALL_KEEP = 2
const DEV_BACKUP_KEEP = 3

const args = process.argv.slice(2)
const hasFlag = name => args.includes(`--${name}`)
const flagValue = name => {
  const at = args.indexOf(`--${name}`)
  return at >= 0 && at + 1 < args.length ? args[at + 1] : null
}
/** `--only <相对路径>` 可出现多次：只同步这几个文件。 */
const onlyFiles = () => args.reduce((out, item, index) => {
  if (item === '--only' && index + 1 < args.length) out.push(args[index + 1].replace(/^\.\//, ''))
  return out
}, [])
const DRY_RUN = hasFlag('dry-run')
const ALLOW_STALE_NATIVE = hasFlag('allow-stale-native')
const PARTIAL = onlyFiles().length > 0

const say = message => process.stdout.write(`${message}\n`)
const warn = message => process.stderr.write(`${message}\n`)

function fail(message) {
  warn(`✖ ${message}`)
  process.exit(1)
}

/** DSH 数据目录：`DSH_HOME` 可覆盖，缺省 `~/.dsh`（与 lib/shared/paths.js 同一口径）。 */
function dshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

/** profile 名：`DSH_PROFILE` 可覆盖；本机缺省就是 desktop。 */
function profileName() {
  return process.env.DSH_PROFILE || flagValue('profile') || 'desktop'
}

/** profile 根目录：读它的依赖声明，也把开发包放进去。 */
function profileDir() {
  return path.join(dshHome(), 'profiles', profileName())
}

/** profile 的 `node_modules/<插件>`：实体目录或链接都指到这里。 */
function installedLink() {
  return path.join(profileDir(), 'node_modules', PLUGIN_PKG)
}

/**
 * profile 里装着的那一份的**真实路径**。
 *
 * 必须走 realpath：pnpm 可能把包放在 store 里、`node_modules/<插件>` 只是个链接，而外壳装载
 * 与 CJS 缓存都按真实路径算（见 lib/shell/manager.js 的 installedPackageDir）。往链接那一层
 * 拷，改的是一份没人在读的影子。
 */
function installedDir() {
  try {
    return fs.realpathSync(installedLink())
  } catch {
    return null
  }
}

/** 运行时自带的 pnpm：profile 的依赖布局就是它装出来的，别换成系统里那个。 */
function runtimePnpm() {
  return resolveRuntimePnpm(dshHome())
}

/** 读某个目录里那份 package.json 的版本号，读不到回 null。 */
function packageVersion(dir) {
  if (!dir) return null
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))?.version ?? null
  } catch {
    return null
  }
}

/** profile 的依赖声明原文（`file:` 那种 spec）。 */
function declaredSpec() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(profileDir(), 'package.json'), 'utf8'))
    return String(raw?.dependencies?.[PLUGIN_PKG] ?? '')
  } catch {
    return ''
  }
}

/**
 * profile 的依赖声明里那个**冻结的安装包**是什么版本。
 *
 * 盘上那份一旦等于它、又不等于仓库，就说明这份开发版已经被某次重装打回安装包里的内容 ——
 * 判据取声明本身，不去猜构建产物。
 */
function installSpecVersion() {
  const match = /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)\.tgz$/i.exec(declaredSpec())
  return match ? match[1] : null
}

/** 把本机已编译助手放进正常开发包；没有原生产物时仍可安装其他线路。 */
function prepareDevNative(root = PLUGIN_ROOT, dryRun = DRY_RUN, platform = `${process.platform}-${process.arch}`) {
  if (!['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-x64', 'win32-arm64'].includes(platform)) return null
  const workspace = path.dirname(root)
  const written = []

  // 本机隧道助手
  if (fs.existsSync(path.join(workspace, 'tailcat-host', 'runtime-version.json'))) {
    const name = platform.startsWith('win32-') ? 'dsh-tailcat-host.exe' : 'dsh-tailcat-host'
    const source = path.join(workspace, 'build', 'tailcat-runtime', platform, name)
    if (fs.existsSync(source)) {
      const target = path.join(root, 'native', platform, name)
      if (dryRun) say(`（演练）会把本机隧道助手纳入开发包：native/${platform}/${name}`)
      else {
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.copyFileSync(source, target)
        fs.chmodSync(target, 0o755)
      }
      written.push(target)
    }
  }

  // 远程电脑桌面显示壳：整份按平台拷进 native/desktop-shell，宿主按同一份路径 spawn
  const shellSource = path.join(workspace, 'build', 'desktop-shell', platform)
  if (fs.existsSync(shellSource)) {
    const shellRoot = path.join(root, 'native', 'desktop-shell', platform)
    if (dryRun) say(`（演练）会把远程电脑桌面壳纳入开发包：native/desktop-shell/${platform}`)
    else {
      fs.rmSync(shellRoot, { recursive: true, force: true })
      fs.cpSync(shellSource, shellRoot, { recursive: true })
      const relative = platform.startsWith('darwin-')
        ? path.join('dsh-mobile-shell.app', 'Contents', 'MacOS', 'dsh-mobile-shell')
        : platform.startsWith('win32-') ? 'dsh-mobile-shell.exe' : 'dsh-mobile-shell'
      const shellBinary = path.join(shellRoot, relative)
      if (fs.existsSync(shellBinary)) fs.chmodSync(shellBinary, 0o755)
    }
    written.push(shellRoot)
  }

  return written.length ? written : null
}

/**
 * 要进 profile 的那批文件（相对包根）。
 *
 * 判据是**包自己的 `files` 白名单**（`npm pack --dry-run --json` 说了算），不是这里另抄一份
 * 规则：真正发出去的包就是按它收的，开发机装的必须是同一份。两端由
 * `test/reload-dev-scope.test.cjs` 钉住：该进包的一个不能漏，`React/` `test/` `scripts/`
 * `node_modules` 与 tgz 一个不能进。
 */
function packedFiles() {
  prepareDevNative()
  let raw
  try {
    raw = execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: PLUGIN_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  } catch (error) {
    fail(`读不出包内容（npm pack --dry-run 失败）：${String(error?.stderr || error?.message || error).trim()}`)
  }
  const parsed = JSON.parse(raw)
  const list = Array.isArray(parsed) ? parsed[0]?.files : parsed?.files
  if (!Array.isArray(list)) fail('npm pack --dry-run 没给出文件清单：这个 npm 版本不支持 --json？')
  return list.map(item => String(item.path))
}

/**
 * `--only` 那份清单里的相对路径要能在**包清单**里找到。
 *
 * 包白名单是「什么东西会随包发出去」的唯一判据：一个既不在仓库、也不在包里的路径，拷过去只是
 * 在 profile 里放一份谁都不会更新的孤儿文件，所以这里当场拒掉而不是照拷。`React/` 构建源码、
 * `test/`、`scripts/` 也因此在 --only 这条路上同样进不去。
 */
function ensurePackable(files, packed) {
  const known = new Set(packed)
  const bad = []
  for (const rel of files) {
    if (known.has(rel)) continue
    if (fs.existsSync(path.join(PLUGIN_ROOT, rel))) {
      bad.push(`${rel}（在仓库里，但不在这个包的 files 白名单里 —— 装了也不会随包走）`)
    } else {
      bad.push(`${rel}（仓库里没有这个文件）`)
    }
  }
  if (bad.length) fail(`--only 里这几个路径不能用：\n  ${bad.join('\n  ')}`)
}

/** 「哪些文件算外壳」跟面板同一个来源：顺着入口的真实引用算，别在这里再手写一份（手写的会落后）。 */
const SHELL_FILES = new Set(shellFiles(PLUGIN_ROOT))

const isShellFile = rel => SHELL_FILES.has(rel)

/** 从当前会话宿主注入的 `DSH_WEB_URL` 取本机端口：只认 loopback，避免把远程地址当控制面。 */
function portFromWebUrl(url) {
  if (!url || typeof url !== 'string') return null
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    const host = parsed.hostname.replace(/^\[|\]$/g, '')
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') return null
    const port = Number(parsed.port)
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : null
  } catch {
    return null
  }
}

/** 这次安装的目标是不是由这个 profile 的 node_modules 加载的（多实例时认出当前宿主）。 */
function matchesInstallRoot(profileNodeModules, installDir) {
  if (!profileNodeModules || !installDir) return false
  const normalize = value => path.resolve(String(value)).replace(/\/+$/, '')
  const root = normalize(profileNodeModules)
  const target = normalize(installDir)
  return target === root || target.startsWith(`${root}${path.sep}`)
}

/** 网关拒写（跨源写被拦）≠ 旧外壳缺路由：前者说明选错了宿主，后者才需要重启 DSH。 */
function isGatewayWriteRejection(body) {
  const error = body?.error
  const code = error && typeof error === 'object' ? error.code : error
  return code === 'cross-origin-write-denied'
}

/**
 * 从答得出 status 的端口里挑当前宿主对应的完整控制面。
 *
 * `localPort` 是插件自己记下的控制面端口，先拿它校正顺序（局域网半壳会把它指向真正的
 * 控制面）；但它只是线索，真正算数的是 `update/status` —— 半壳没有这条路由，会被挡在这里。
 * 本机同时跑多个完整控制面时，`DSH_WEB_URL` 的端口最优先，其次是与本次安装目标同一个
 * profile 的宿主，避免把重载打进另一个桌面端实例。
 * 纯函数：守卫直接喂数据就能验选择，不必起真实宿主。
 */
async function pickControlPort(answers, isFullControlPlane, { envPort = null, installDir = null } = {}) {
  const answering = new Set(answers.map(answer => answer.port))
  const ordered = []
  const seen = new Set()
  const add = port => {
    if (!Number.isInteger(port) || port <= 0 || port >= 65536 || !answering.has(port) || seen.has(port)) return
    seen.add(port)
    ordered.push(port)
  }
  add(envPort)
  for (const answer of answers) {
    if (matchesInstallRoot(answer.profileNodeModules, installDir)) add(answer.port)
  }
  for (const answer of answers) add(answer.localPort)
  for (const answer of answers) add(answer.port)
  for (const port of ordered) {
    if (await isFullControlPlane(port)) return port
  }
  return null
}

/** 找出当前宿主控制面监听的端口：先扫答 status 的，再用 update/status 认出完整控制面。 */
async function findHostPort() {
  const explicit = Number(flagValue('port'))
  if (Number.isInteger(explicit) && explicit > 0) return explicit

  const candidates = new Set()
  // macOS / Linux 都用 lsof（macOS 自带；Linux 多数发行版也有）。没有就退回默认端口。
  try {
    const raw = execFileSync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    for (const line of raw.split('\n')) {
      const m = /:(\d+) \(LISTEN\)$/.exec(line.trim())
      if (!m) continue
      const port = Number(m[1])
      if (port > 1024 && port < 65536) candidates.add(port)
    }
  } catch {
    // 没有 lsof：下面只试默认那几个。
  }
  for (const port of [3080, 52772]) candidates.add(port)

  const answers = []
  const fullPlanes = new Set()
  for (const port of candidates) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/relay/status`, { signal: AbortSignal.timeout(1200) })
      if (!res.ok) continue
      const statusBody = await res.json()
      // 只认本插件自己答的那一份：别的本地服务也可能在 200 回一段 JSON。
      if (!statusBody || !statusBody.localPort) continue
      let profileNodeModules = null
      try {
        const update = await fetch(`http://127.0.0.1:${port}/api/relay/update/status`, { signal: AbortSignal.timeout(1200) })
        if (update.ok) {
          const body = await update.json()
          if (body?.ok === true && body?.data) {
            fullPlanes.add(port)
            profileNodeModules = body.data.profileNodeModules ?? null
          }
        }
      } catch {
        // 半壳没有这条路由，继续按 status 线索排到后面。
      }
      answers.push({ port, localPort: Number(statusBody.localPort), profileNodeModules })
    } catch {
      // 连不上就换下一个
    }
  }
  return pickControlPort(answers, async port => fullPlanes.has(port), {
    envPort: portFromWebUrl(process.env.DSH_WEB_URL),
    installDir: installedDir(),
  })
}

/** 读宿主的状态视图（拿不到就 null）：用它判断「盘上外壳与跑着的一不一致」。 */
async function hostStatus(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/relay/update/status`, { signal: AbortSignal.timeout(3000) })
    const body = await res.json()
    return body?.data ?? null
  } catch {
    return null
  }
}

/**
 * 要推进 profile 的东西**能不能被 Node 加载**。
 *
 * 判据只给 js 类：一个语法错误推进 profile，下一次换代就会装载失败、外壳回滚到旧代，
 * 表现成「同步完了但什么都没变」，而 `node --check` 一秒就能说清是哪一行。
 * 非 js（面板产物、preset、yml）不在这里管 —— 它们由各自的守卫（`panel-artifact` 等）钉。
 */
function syntaxProblems(files) {
  const bad = []
  for (const rel of files) {
    if (!/\.(js|cjs|mjs)$/.test(rel)) continue
    try {
      execFileSync(process.execPath, ['--check', rel], { cwd: PLUGIN_ROOT, stdio: ['ignore', 'ignore', 'pipe'] })
    } catch (error) {
      bad.push({ rel, message: String(error?.stderr || error?.message || error).trim().split('\n').slice(0, 3).join('\n') })
    }
  }
  return bad
}

/** 算出「哪些文件与盘上不同」，先不动 —— 动手之前要先过语法这一关。 */
function planChanges(target, files) {
  const changed = []
  for (const rel of files) {
    let same = false
    try {
      same = fs.readFileSync(path.join(PLUGIN_ROOT, rel)).equals(fs.readFileSync(path.join(target, rel)))
    } catch {
      same = false
    }
    if (!same) changed.push(rel)
  }
  return changed
}

/**
 * 装完 / 拷完逐文件对账：范围是刚刚动过的那批文件。
 *
 * 版本号相同不代表内容相同（同号重打，或者 pnpm 拿缓存里的同名旧包顶回来），只有逐字节比
 * 一遍才能回答「盘上这份是不是我仓库里这份」。对账不过就是失败 —— 不能打 ✔。
 */
function driftedFrom(target, files) {
  return files.filter(rel => {
    try {
      return !fs.readFileSync(path.join(PLUGIN_ROOT, rel)).equals(fs.readFileSync(path.join(target, rel)))
    } catch {
      return true
    }
  })
}

/** 把 profile 的依赖声明改成指向某个 spec（其余字段原样保留），返回改动前原文。 */
function pointDeclarationAt(spec) {
  const file = path.join(profileDir(), 'package.json')
  const before = fs.readFileSync(file, 'utf8')
  const manifest = JSON.parse(before)
  manifest.dependencies = { ...(manifest.dependencies ?? {}), [PLUGIN_PKG]: spec }
  fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`)
  return before
}

/** 旧开发包只留最近几份，别让 profile 里堆一辈子 tgz。 */
function pruneDevTarballs(keepName) {
  let names
  try {
    names = fs.readdirSync(profileDir())
  } catch {
    return
  }
  const mine = names
    .filter(name => name.startsWith(DEV_TARBALL_PREFIX) && name.endsWith('.tgz') && name !== keepName)
    .sort()
  for (const name of mine.slice(0, Math.max(0, mine.length - (DEV_TARBALL_KEEP - 1)))) {
    fs.rmSync(path.join(profileDir(), name), { force: true })
  }
}

/** 装之前把盘上那一份整个备份下来（装坏了还能拷回去）。失败不挡安装。 */
function backupInstalled(target) {
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    const root = path.join(profileDir(), '.plugin-backups')
    const dir = path.join(root, `${PLUGIN_PKG}-dev-${packageVersion(target) ?? 'unknown'}-${stamp}`)
    fs.mkdirSync(root, { recursive: true })
    fs.cpSync(target, dir, { recursive: true })
    const mine = fs.readdirSync(root).filter(name => name.startsWith(`${PLUGIN_PKG}-dev-`)).sort()
    for (const name of mine.slice(0, Math.max(0, mine.length - DEV_BACKUP_KEEP))) {
      fs.rmSync(path.join(root, name), { recursive: true, force: true })
    }
    return dir
  } catch (error) {
    warn(`（备份这次没做成，不影响安装：${error?.message || error}）`)
    return null
  }
}

/** 默认那条路：打包 → 放进 profile → 声明与锁文件指过去 → 运行时 pnpm 装一遍。 */
function installPackedPackage() {
  const pnpm = runtimePnpm()
  if (!fs.existsSync(pnpm)) {
    fail(`找不到运行时自带的 pnpm：${pnpm}。profile 的依赖布局是它装出来的，别用系统里那个。`)
  }

  const files = packedFiles()
  const target = installedDir()

  // 语法先过一遍再打包：一个坏文件装进 profile，换代时装载失败、外壳回滚旧代，
  // 现场表现成「同步完了但什么都没变」—— 比在这里停下难查得多。
  const bad = syntaxProblems(files)
  if (bad.length) {
    for (const item of bad) warn(`✖ ${item.rel} 语法不过：\n${item.message}`)
    fail(`有 ${bad.length} 个文件语法不过，什么都没装、也没有重载。修好再跑一次。`)
  }

  const changed = planChanges(target, files)
  const shellTouched = changed.filter(isShellFile)
  if (!changed.length) {
    say('没有文件变化（仓库那份与装着的这份逐字节一致）。')
  } else {
    say(`${DRY_RUN ? '（演练）会装' : '会装'}仓库这一份（包内共 ${files.length} 个文件，其中 ${changed.length} 个与盘上不同）：`)
    for (const rel of changed.slice(0, 40)) say(`  ${isShellFile(rel) ? '· 外壳 ' : '  '}${rel}`)
    if (changed.length > 40) say(`  … 另有 ${changed.length - 40} 个`)
  }
  if (DRY_RUN) return { files, changed, shellTouched, dryRun: true }

  // 备份只在真有东西要换的时候做：没有变化还要装一遍的话，备份只是白堆副本。
  const backup = changed.length ? backupInstalled(target) : null
  if (backup) say(`先备份了装的那一份：${backup}`)

  // 打包：产物先进临时目录，再改名搬进 profile —— 别把 tgz 留在仓库树里。
  const devName = `${DEV_TARBALL_PREFIX}${Date.now()}.tgz`
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mobile-pack-'))
  try {
    const raw = execFileSync('npm', ['pack', '--pack-destination', tmpDir, '--json'], { cwd: PLUGIN_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    const parsed = JSON.parse(raw)
    const packed = path.join(tmpDir, String((Array.isArray(parsed) ? parsed[0] : parsed)?.filename ?? ''))
    if (!fs.existsSync(packed)) throw new Error(`打包产物没找到：${packed}`)
    fs.copyFileSync(packed, path.join(profileDir(), devName))
  } catch (error) {
    fail(`打包失败：${error?.message || error}`)
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }

  // 依赖声明指过去；锁文件交给 pnpm 自己更新（手改会与它记的完整性字段对不上）。
  const manifestBefore = pointDeclarationAt(`file:${devName}`)

  try {
    execFileSync(process.execPath, [pnpm, 'install', '--no-frozen-lockfile'], { cwd: profileDir(), stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' })
  } catch (error) {
    // 装不上：声明退回去，别留一个指向半份东西的安装表，下次启动会被它拖住。
    fs.writeFileSync(path.join(profileDir(), 'package.json'), manifestBefore)
    try {
      execFileSync(process.execPath, [pnpm, 'install', '--frozen-lockfile'], { cwd: profileDir(), stdio: ['ignore', 'ignore', 'ignore'] })
    } catch { /* 退不回去也要把原因说出来 */ }
    fs.rmSync(path.join(profileDir(), devName), { force: true })
    fail(`安装失败（依赖声明已经退回去了）：\n${String(error?.stdout || error?.stderr || error?.message || error).trim().split('\n').slice(-8).join('\n')}`)
  }

  pruneDevTarballs(devName)

  if (!packageVersion(installedDir())) fail('装完读不到盘上的版本号：这份安装不完整。')
  const drifted = driftedFrom(installedDir(), files)
  if (drifted.length) {
    fail(`装完盘上仍有 ${drifted.length} 个文件与仓库不一致（${drifted.slice(0, 5).join('、')}${drifted.length > 5 ? ' …' : ''}）：这次装的东西不对，别当成功。`)
  }

  return { files, changed, shellTouched, devName, dryRun: false }
}

/** `--only` 那条快路：只把这几个文件拷进 profile（不落进安装声明）。 */
function syncPartial(files) {
  ensurePackable(files, packedFiles())

  const target = installedDir()
  const changed = planChanges(target, files)
  const shellTouched = changed.filter(isShellFile)
  if (!changed.length) {
    say('这几个文件与盘上逐字节一致，没有变化。')
  } else {
    say(`${DRY_RUN ? '（演练）会拷' : '会拷'} ${changed.length} 个文件：`)
    for (const rel of changed) say(`  ${isShellFile(rel) ? '· 外壳 ' : '  '}${rel}`)
  }

  const bad = syntaxProblems(changed)
  if (bad.length) {
    for (const item of bad) warn(`✖ ${item.rel} 语法不过：\n${item.message}`)
    fail(`有 ${bad.length} 个文件语法不过，什么都没拷、也没有重载。修好再跑一次。`)
  }
  if (DRY_RUN) return { changed, shellTouched, dryRun: true }

  for (const rel of changed) {
    const to = path.join(target, rel)
    fs.mkdirSync(path.dirname(to), { recursive: true })
    fs.copyFileSync(path.join(PLUGIN_ROOT, rel), to)
  }

  const stuck = driftedFrom(target, changed)
  if (stuck.length) {
    fail(`拷过一遍之后，盘上仍有 ${stuck.length} 个文件与仓库不一致：${stuck.slice(0, 5).join('、')}${stuck.length > 5 ? ' …' : ''}\n  多半有别的东西同时在动这份安装（重装、或者另一个会话在跑同一件事）。停一下再跑。`)
  }
  return { changed, shellTouched, dryRun: false }
}

/**
 * 面板产物是**提交物**：`React/` 源码比 `lib/panel/index.html` 新，就说明产物不是这份源码的。
 *
 * 不能靠调用方记得「改 React 后先跑 build」—— 忘了的症状是界面一个像素都没变，而脚本照样报
 * 成功。所以放进这条路里：陈旧就重建，重建失败就什么都不装。
 */
const PANEL_ARTIFACT = path.join(PLUGIN_ROOT, 'lib', 'panel', 'index.html')
const PANEL_SOURCES = [
  'React/src',
  'React/index.html',
  'React/package.json',
  'React/vite.config.ts',
  'React/vite.demo.config.ts',
  'React/tsconfig.json',
  'React/tsconfig.app.json',
  'React/scripts/inline.mjs',
]

/** 一个路径（文件或目录）下所有文件的最新修改时间。 */
function newestMtime(rel) {
  let stat
  try { stat = fs.statSync(path.join(PLUGIN_ROOT, rel)) } catch { return 0 }
  if (!stat.isDirectory()) return stat.mtimeMs
  let newest = 0
  for (const entry of fs.readdirSync(path.join(PLUGIN_ROOT, rel), { withFileTypes: true })) {
    newest = Math.max(newest, newestMtime(path.join(rel, entry.name)))
  }
  return newest
}

/** 面板产物是否比前端源码旧（产物不存在也算旧）。 */
function panelIsStale() {
  let artifact
  try { artifact = fs.statSync(PANEL_ARTIFACT).mtimeMs } catch { return true }
  return PANEL_SOURCES.reduce((newest, rel) => Math.max(newest, newestMtime(rel)), 0) > artifact
}

/** 用运行时那个 pnpm 重建面板。构建不过就停下，别把旧产物当成新页面装进去。 */
function buildPanel() {
  const pnpm = runtimePnpm()
  if (!fs.existsSync(pnpm)) fail(`找不到运行时自带的 pnpm：${pnpm}，没法重建面板。`)
  if (!fs.existsSync(path.join(PLUGIN_ROOT, 'React', 'node_modules'))) {
    fail('React/ 还没装依赖，重建不了面板：先在 dsh-mobile-plugin/React 里跑 pnpm install --frozen-lockfile。')
  }
  say('面板产物比 React 源码旧，先重建面板…')
  try {
    execFileSync(process.execPath, [pnpm, 'run', 'build'], { cwd: path.join(PLUGIN_ROOT, 'React'), stdio: 'inherit' })
  } catch (error) {
    fail(`面板构建失败，什么都没装、也没有重载：${String(error?.message || error).trim()}`)
  }
  if (!fs.existsSync(PANEL_ARTIFACT)) fail('构建跑完却没有面板产物：这份构建没成，别往下走。')
}

async function main() {
  if (!installedDir()) {
    fail(`profile 里没装 ${PLUGIN_PKG}：${installedLink()} 不存在。先装一次（npm/市场），这条路之后才有意义。`)
  }
  say(`目标（宿主真正加载的那一份）：${installedDir()}`)

  // 先把「仓库 / 盘上 / 声明」三个版本摆出来：盘上为什么是旧的，答案通常就在这几行里。
  const repoVersion = packageVersion(PLUGIN_ROOT)
  for (const line of describeDrift({
    repoVersion,
    diskVersion: packageVersion(installedDir()),
    installVersion: installSpecVersion(),
  })) say(line)

  // 助手源码改过却没重编，是最容易「重载成功但功能没变」的一类。默认路、--only 都查：
  // --only 虽然只推几个文件，助手仍会被那条链路调用，旧二进制照样骗人。
  const drift = checkTailcatDrift({
    workspace: path.dirname(PLUGIN_ROOT),
    platform: `${process.platform}-${process.arch}`,
    allowStale: ALLOW_STALE_NATIVE,
  })
  for (const line of drift.lines) warn(line)
  if (drift.fatal) fail('助手源码与本机产物不一致，这次不重载。')

  // 前端改了而产物没重建，是「热重载成功、界面没变」最常见的来源。默认路自己管这一步，
  // 不再靠调用方记得。`--only` 不动面板，所以也不重建。
  if (!PARTIAL && panelIsStale()) {
    if (DRY_RUN) say('（演练）面板产物比 React 源码旧：真跑会先重建面板再打包。')
    else buildPanel()
  }

  const run = PARTIAL ? syncPartial(onlyFiles()) : installPackedPackage()

  if (run.dryRun) {
    say(PARTIAL
      ? '\n演练结束，没有触发重载。'
      : `\n演练结束：会打包（${run.files.length} 个文件）→ 放进 profile → 依赖声明与锁文件指过去 → 运行时 pnpm install → 触发就地重载。`)
    return
  }

  const port = await findHostPort()
  if (!port) fail('找不到完整的宿主控制面端口（本机端口要么答不出 /api/relay/status，要么没有 /api/relay/update/status）。用 --port <端口> 指定。')
  say(`\n宿主控制面：http://127.0.0.1:${port}`)

  let res
  try {
    res = await fetch(`http://127.0.0.1:${port}/api/relay/reload-implementation`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(30000),
    })
  } catch (error) {
    fail(`调不到重载接口：${error?.message || error}`)
  }
  const body = await res.json().catch(() => null)

  if (!res.ok || !body || body.ok !== true) {
    if (isGatewayWriteRejection(body)) {
      warn(`✖ 控制面 ${port} 拒绝了本机重载写（cross-origin-write-denied）：这条路由在，但选中的不是当前 DSH 宿主。`)
      warn('  这不是外壳旧、不用重启 DSH。请用 --port <当前宿主端口> 指定（当前会话可看 DSH_WEB_URL）。')
      process.exit(3)
    }
    // 401 / 404 在这套宿主上是「这条路由不存在」的统一说法（控制面对未知路径也回 401）。
    // 它只说明一件事：跑着的那个进程里**还没有这条路由** —— 也就是外壳还是旧的那一份。
    // 这是唯一需要重启一次的情形，必须和「装载失败」分开说。
    if (res.status === 401 || res.status === 404) {
      const status = await hostStatus(port)
      warn('✖ 这个宿主进程里还没有「就地重载」这条接口（新的一份已经装进盘上了，进程里跑的仍是启动时的旧外壳）。')
      if (status?.shellChanged === true) {
        warn('  状态里也报了 shellChanged：盘上这份外壳和跑着的不一样。')
      }
      warn('\n  这不是因为这次改了外壳 —— 是「就地重载」这个能力在当前进程启动时还不存在，')
      warn('  属于一次性启用门槛：重启一次 DSH 后，新外壳就带上这条接口，')
      warn('  以后改非外壳代码只跑这个脚本就生效，不用再重启。请重启一次 DSH，然后重新跑这个脚本确认。')
      process.exit(2)
    }
    // 409 = 没有外壳（实现被直接挂载），500 = 装载失败已回滚。两种都说清楚，别让人以为装完就好了。
    const code = body?.error?.code || `http-${res.status}`
    const message = body?.error?.message || '（宿主没有给出原因）'
    fail(`重载失败 [${code}]：${message}\n  盘上文件已经换了，但**运行中的还是旧代码**。修好原因再跑一次这个脚本。`)
  }

  const data = body.data || {}
  // 「跑着的 = 盘上的」才算数：装载失败外壳会把上一代装回去（接口照样答 200 的情形也有）；
  // 声明没跟上时，重启会把这一轮成果换回去 —— 那也不算成功。
  const verdict = verifyReload({
    repoVersion,
    diskVersion: packageVersion(installedDir()),
    runningVersion: data.version,
    lastError: data.lastError,
    partial: PARTIAL,
    declaredSpec: declaredSpec(),
    expectedSpec: PARTIAL ? null : `file:${run.devName}`,
  })
  if (!verdict.ok) {
    for (const item of verdict.failures) warn(`✖ ${item}`)
    fail('这次同步不算成功：盘上的文件和跑着的实现没对齐，或者重启会退回旧的一份。')
  }

  say(`✔ 已就地重新装载：${data.version}（来源 ${data.source ?? '?'}），盘上与仓库都是这一版${PARTIAL ? '' : '，profile 声明的也正是它'}`)
  if (run.changed.length) say(`  这次生效的改动：${run.changed.length} 个文件`)
  // 内嵌控制台那一窗收起不销毁：光重载实现不会刷新已经开着的 iframe。
  // 验证宿主此刻吐的面板产物与盘上逐字节一致，再由客户端按 panelRevision 自动重开内嵌窗。
  if (!PARTIAL) {
    try {
      const panel = await fetch(`http://127.0.0.1:${port}/api/relay/panel/console`, { signal: AbortSignal.timeout(5000) })
      if (panel.ok) {
        const served = await panel.text()
        const disk = fs.readFileSync(path.join(PLUGIN_ROOT, 'lib', 'panel', 'index.html'), 'utf8')
        if (served !== disk) {
          warn('✖ 宿主吐出的面板产物仍与盘上不一致：控制台那一窗可能还在跑旧页面。')
        } else {
          say(`✔ 宿主面板产物已与盘上一致（revision ${data.panelRevision ?? '?'}），内嵌控制台会按状态自动重载。`)
        }
      }
    } catch (error) {
      warn(`（面板产物核对没做成：${error?.message || error}）`)
    }
  }

  if (PARTIAL) {
    warn('\n⚠ `--only` 只把这几个文件推过去了，**没有落进 profile 的安装声明**。')
    warn('  重启 DSH 会退回声明里那一份。要让重启也保留，跑一次不带 --only 的。')
  }
  // agent 目录自带 type:commonjs 的 package.json，这些 .js 是 CJS，换代清 require.cache 能换掉，
  // 所以正常不再警告。只有那份 package.json 丢失（有人把它改成 ESM）时，同路径重载才会吃旧映射，
  // 那时才提示重启。重载脚本的 ✔ 只证明「盘上=仓库、版本一致」，证明不了 ESM 口生效。
  let agentIsEsm = false;
  try {
    const agentPkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'lib', 'agent', 'package.json'), 'utf8'));
    agentIsEsm = agentPkg.type !== 'commonjs';
  } catch { agentIsEsm = true; } // 没有就近声明 → 包根的 type:module 生效 → 是 ESM
  const agentEsmTouched = agentIsEsm
    ? run.changed.filter(rel => rel.startsWith('lib/agent/') && rel.endsWith('.js'))
    : [];
  if (run.shellTouched.length || agentEsmTouched.length) {
    if (run.shellTouched.length) {
      warn('\n⚠ 这次还改了外壳（lib/index.js、lib/shell/*，或启动时被外壳加载的其它模块，如 lib/relay/control.js、lib/sidecar-lifecycle.cjs 等）。')
      warn('  外壳在进程启动时就被 Node 缓存了，换不掉 —— 上面那些实现改动已经生效，')
      warn('  但外壳那部分要重启一次 DSH 才会用上。改外壳属于少数情况，日常改代码不会碰到。')
    }
    if (agentEsmTouched.length) {
      warn('\n⚠ 这次改了同机 agent 的 ESM 模块（' + agentEsmTouched.join('、') + '）。')
      warn('  这些口被 createRequire 以 ESM 加载，进程内换不掉：一次就地重载后它们仍跑旧代，')
      warn('  上面的 ✔ 只说明盘上文件和版本对了，不代表这些口生效。请重启一次 DSH，让它们真正换上。')
    }
  } else {
    say('\n不用重启 DSH，手机那边刷新一下就能看到。')
  }
}

main().catch(error => fail(String(error?.stack || error)))
