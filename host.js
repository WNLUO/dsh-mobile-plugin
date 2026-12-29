#!/usr/bin/env node
// 无头预设按 Web bundle 的实际声明挂载移动配置，兼容旧目录注册表。
/**
 * Headless Cordis Host for the DSH mobile app.
 *
 * Boots the upstream Cordis Host, composes the shipped DSH Web bundle, and adds
 * one plugin — the mobile API at `/api/mobile/v1`.
 *
 * `@deepseek-ai/dsh-app-boot#boot` mounts a `cordis.yml` entry list, so the root
 * list stays empty and every plugin comes from a patch layer: the profile's
 * bundle layers (dsh-base then dsh-web-app), the profile's own
 * `cordis.patch.yml`, and finally this package's `cordis.patch.yml`.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { provideCmdline } from '@deepseek-ai/dsh-cmdline'
import { installProcessGuard } from './lib/host-guard.cjs'
import {
  AUTO_RESUME_ROW,
  CUA_ROW,
  DIRECTORY_PICKER_ROW,
  TOOL_ROWS,
  dropInsertRows,
  hasInsertRow,
  mobileApiRootEntry,
  pinInsertedRows,
  syncPresetDir,
} from './lib/host-compat.cjs'
import { setCapabilityReport } from './lib/host-capabilities.cjs'
import { dropBareNameSelfMounts } from './lib/host-patches.cjs'
import { mobilePresetPatches } from './lib/host-preset-patches.cjs'
import {
  auditStartupEntries as assertEntriesActivated,
  boot,
  evaluatePluginCompatibility,
  getDshRuntimeVersion,
  initProfile,
  installFailLoud,
  loadLayeredEnv,
  loadOverlayPatches,
  loadProfile,
  readProfileCompatibility,
  resolveProfileDir,
} from '@deepseek-ai/dsh-app-boot'

/**
 * 新建 profile 时的初始组合层。
 *
 * 不从 `dsh-app-boot` 取 `PROFILE_TEMPLATES`：0.2.2 把这份清单挪进了
 * `@deepseek-ai/dsh-official-bundles`，旧位置不再导出，而静态导入一个不存在的
 * 命名导出是让整个宿主起不来（不是降级）。这里本来就只要 web 那一档的两行。
 */
const WEB_PROFILE_BUNDLES = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']

const BIN_NAME = 'dsh-mobile-plugin'
const PROFILE_NAME = process.env.DSH_MOBILE_PROFILE || 'mobile'
const PACKAGE_DIR = dirname(fileURLToPath(import.meta.url))
// The bundle layer fallback resolves plugins out of the installing package's
// dependency closure, so the anchor must be this package's own manifest.
const INSTALL_ANCHOR = join(PACKAGE_DIR, 'package.json')

// The process-level error boundary goes up **before** anything else can throw or
// reject: Node >= 15 turns an unhandled rejection into a throw, so a single
// detached promise during boot (or later, from any background task) would
// otherwise take the whole DSH down with it. The host is long-lived and the
// desktop shell has no plugin isolation, so "one plugin bug" and "DSH crashed"
// are the same event unless something catches it here. The guard records each
// fault, keeps the process alive, and only exits on a genuine crash loop so
// `Restart=on-failure` can pull up a clean one.
const { guard: hostGuard } = installProcessGuard()

loadLayeredEnv(BIN_NAME)
const releaseFailLoud = installFailLoud(BIN_NAME)

try {
  const home = process.env.DSH_HOME
  const profileDir = resolveProfileDir(PROFILE_NAME, home)
  // Idempotent: an already-initialized profile keeps its own patch layer.
  initProfile(profileDir, WEB_PROFILE_BUNDLES)
  const profile = loadProfile(BIN_NAME, PROFILE_NAME, INSTALL_ANCHOR, home, { userLayer: true })

  /**
   * 本插件是**装在这个 profile 里**的，还是「源码树直接跑」的？
   *
   * 两种现场挂的不是同一份入口：
   *  - **装在 profile 里**（桌面端）→ 挂 `<profile>/node_modules/dsh-mobile-plugin/lib/index.js`，
   *    即**稳定外壳**：查更新、装新版、就地换代都在它手里，面板上才有「检查 / 立即更新」。
   *  - **源码树直接跑**（无头部署、开发时 `node host.js`）→ 没有任何人把它放进 `node_modules`，
   *    于是挂随包发布的 `lib/impl.js`。代价是**没有外壳**，那台只能同步源码 + 重启宿主。
   *
   * **两处都走绝对路径而不是包名**：`cordis.patch.yml` 里那行按包名挂载是给桌面端用的，
   * 无头宿主这边解析不到 —— loader 从**它自己所在的位置**解析包名，而它在宿主自己的依赖树里，
   * 看不见 profile 里装的那份。loader 对解析失败不是留一条警告，是**整棵插件树加载失败**，
   * 所以那行在这里一律摘掉，由这里按绝对路径插一行。装没装 profile 决定的是**挂哪一份**，
   * 不是挂不挂。
   *
   * 判据取「profile 里有没有这个包」，不看环境变量、不看目录名：装没装是事实。
   */
  const installedDir = join(profileDir, 'node_modules', BIN_NAME)
  const selfInstalled = existsSync(join(installedDir, 'package.json'))
  const selfPatches = loadOverlayPatches(BIN_NAME, join(PACKAGE_DIR, 'cordis.patch.yml'))

  // 根配置是 Include 读的 base 文件：其余插件仍从 profile 的 bundle/patch 层进来，
  // 但移动服务这一行必须落在 base 文件里 —— ConfigEditor 的 reconcile 只替换 Include 的
  // patches 层、不动它读的 path 文件（cordis.root.yml）。只放在内存 patches 数组里的
  // 启动行，在网页保存设置触发 reconcile 时会被当成多余行删掉，插件随之 dispose：
  // /api/relay/* 与 /api/mobile/v1 整组路由 404，sidecar 一起优雅停止，手机连不上。
  const rootConfig = join(profileDir, 'cordis.root.yml')
  const mobileApiName = selfInstalled
    ? join(installedDir, 'lib', 'index.js')
    : join(PACKAGE_DIR, 'lib/impl.js')
  writeFileSync(rootConfig, mobileApiRootEntry(mobileApiName))

  /**
   * 官方工具行跟着**运行时**换代，本包不再自带一份钉死的副本。
   *
   * 这三个包（提问工具 / 交付文件工具 / 目录浏览后端）互相之间用精确版本咬死，
   * 而装载前的预检对不上的处理不是降级、是**整行禁用** —— 现象是手机上
   * 「模型说没有这个工具」「添加工作区列不出目录」，桌面上却一切正常。钉在哪一代
   * 都不对：官方每抬一次代，钉死的副本就失效一次，而一台机器上装的 DSH 是哪一代
   * 我们发版时并不知道。
   *
   * 判据直接用 `dsh-app-boot` 自己导出的 `evaluatePluginCompatibility`，与装载前那次
   * 预检**同源**：自己写一套 semver 只会让两边分叉，这里放过的行照样被预检禁掉。
   * 先问运行时那棵树，再问本包自带的那份，都不行就返回 null —— 那一行保持原样，
   * 交给官方预检去禁用并打印原因，等于退回旧行为，不会更差。
   */
  let runtimeRequire = null
  try {
    runtimeRequire = createRequire(new URL(import.meta.resolve('@deepseek-ai/dsh-app-boot')))
  } catch (error) {
    // 定位不到不是致命：下面每一行都会退回本包自带的那份，最差回归旧行为。
    process.stderr.write(`${BIN_NAME}: 定位不到运行时那棵依赖树（${error?.message || error}），这一轮只按本包自带的解析\n`)
  }
  const bundledRequire = createRequire(import.meta.url)
  const runtimeVersion = getDshRuntimeVersion()
  let exemptions = {}
  try {
    exemptions = readProfileCompatibility(profileDir).exemptions
  } catch (error) {
    process.stderr.write(`${BIN_NAME}: 读不了 profile 的兼容性豁免文件，这一轮按无豁免处理：${error?.message || error}\n`)
  }

  const resolveGeneration = (scope, require, name) => {
    if (!require) return null
    try {
      const manifestPath = require.resolve(`${name}/package.json`)
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      const issue = evaluatePluginCompatibility(manifest, exemptions, runtimeVersion)
      if (issue !== undefined && !issue.exempted) return null
      return { scope, name, version: manifest.version, entry: require.resolve(name) }
    } catch {
      return null
    }
  }

  const pinnedRows = new Map()
  // 这一轮「少了什么」的台账：解析不到同代那份的行、入口本身没了的行都记进来，
  // 启动后由 `/api/mobile/v1/status` 报给手机（见 lib/host-capabilities.cjs）。
  // 记下来的理由只有一个：这一层坏掉的样子是**静默降级** —— 宿主照样起来、手机照样连上，
  // 用户进了会话才发现「模型说没有这个工具」。不记，就没有任何地方会说出这句话。
  const missingCapabilities = []
  for (const { id, name } of [...TOOL_ROWS, DIRECTORY_PICKER_ROW]) {
    const hit = resolveGeneration('运行时', runtimeRequire, name)
      ?? resolveGeneration('本包自带', bundledRequire, name)
    if (hit) {
      pinnedRows.set(id, hit)
    } else {
      missingCapabilities.push({ id, name, reason: 'no-compatible-generation' })
    }
    process.stderr.write(
      hit
        ? `${BIN_NAME}: ${name} → 用${hit.scope}的 ${hit.version}\n`
        : `${BIN_NAME}: ${name} 没解析到与 dsh ${runtimeVersion} 同代的一份，这一行维持原样（装载预检会说明它为什么被禁用）\n`,
    )
  }

  // 会话续跑：宿主重启后把被打断的那一轮接上（用户自己按过停止的不接，官方那半自己判）。
  // 它不在这几行「缺了就没能力」的名单里 —— 缺了只是会话停在半路、等人再说一句。所以
  // 解析不到就整行摘掉，而不是留个裸名让 Loader 把整棵树带下去。
  const autoResume = resolveGeneration('运行时', runtimeRequire, AUTO_RESUME_ROW.name)
    ?? resolveGeneration('本包自带', bundledRequire, AUTO_RESUME_ROW.name)
  const dropInsertIds = []
  if (!autoResume) {
    dropInsertIds.push(AUTO_RESUME_ROW.id)
    process.stderr.write(`${BIN_NAME}: 这一代运行时里没有 ${AUTO_RESUME_ROW.name}，重启后不自动续跑被打断的会话\n`)
  }

  // 预设里「列子代理」那一行挂的是 `dsh-tool-subagent-control` 的一个子入口。
  // 0.2.2 把那个工具并进了主包，子路径没有了 —— 留着它，每建一个会话都会有一行
  // 起不来，而能力本身还在。判据是**这一代运行时认不认这个子路径**，不按版本号猜。
  const listAgentsEntry = '@deepseek-ai/dsh-tool-subagent-control/list-agents'
  let listAgentsRowGone = false
  try {
    runtimeRequire?.resolve(listAgentsEntry)
  } catch {
    listAgentsRowGone = true
    missingCapabilities.push({ id: 'tool-subagent-list-agents', name: listAgentsEntry, reason: 'entry-removed' })
    process.stderr.write(`${BIN_NAME}: 这一代运行时没有 ${listAgentsEntry}（该工具已并在主包里），预设副本里那一行不再挂\n`)
  }
  const dropPresetIds = listAgentsRowGone ? ['tool-subagent-list-agents'] : []
  // 0.4.1 起原生电脑操作由预设里的 `tool-cua` 行显式启用；更早的运行时没有这个包，
  // 留着裸名会让整棵预设加载失败。按同代探测结果决定留还是从副本里摘掉。
  const cua = resolveGeneration('运行时', runtimeRequire, CUA_ROW.name)
  if (!cua) {
    dropPresetIds.push(CUA_ROW.id)
    process.stderr.write(`${BIN_NAME}: 这一代运行时没有与 dsh ${runtimeVersion} 同代的 ${CUA_ROW.name}，预设副本里那一行不再挂\n`)
  }

  // 对齐结论在这里落账，早于 boot()：装载期一旦抛错（那一行真把宿主带走了），
  // 也已经记下了「本来是哪一行的问题」，否则日志里只剩一个与版本无关的栈。
  setCapabilityReport({ runtimeVersion, missing: missingCapabilities })

  // 预设里的两行默认按裸名写：Loader 从它自己的位置解析，命中哪一份不由我们决定。
  // 解析到了同代的那份就改写一份副本给它，路径写死成那一份的入口。
  const presetRoots = {}
  for (const { id } of TOOL_ROWS) {
    const hit = pinnedRows.get(id)
    if (hit) presetRoots[id] = hit.entry
  }
  const presetDir = TOOL_ROWS.some(({ id }) => presetRoots[id] !== undefined) || dropPresetIds.length > 0
    ? syncPresetDir(
      join(PACKAGE_DIR, 'config', 'agent-presets'),
      join(profileDir, '.mobile-agent-presets'),
      presetRoots,
      { dropIds: dropPresetIds },
    )
    : join(PACKAGE_DIR, 'config', 'agent-presets')

  // patch 层里的 insert 行按包名写（`cordis.mobile-host.yml` 的目录浏览器、会话续跑），
  // 同样换成解析到的那份入口。只改 insert：patch 里其它形态的 name 是断言，
  // 改它会让整条 patch 被静默跳过。
  const webLayer = profile.layers.find(layer => layer.packageName === '@deepseek-ai/dsh-web-app')
  const presetPatches = mobilePresetPatches(webLayer?.patches ?? [], presetDir)
  // 更早的层（profile 自己声明的东西）先拼出来：会话续跑那一行要看它是不是已经挂上了。
  // 用户自己在同一个 profile 里装过这个 bundle 时，我们再插一行就是同一份服务、同一份存储
  // 域挂两次 —— 官方明说两个只能留一个。我们是后加的那层，撞上了就让路。
  const earlierLayers = [
    ...profile.layers.flatMap(layer => layer.patches),
    ...profile.patches,
    ...dropBareNameSelfMounts(selfPatches, BIN_NAME),
  ]
  if (autoResume) {
    if (hasInsertRow(earlierLayers, AUTO_RESUME_ROW.id)) {
      dropInsertIds.push(AUTO_RESUME_ROW.id)
      process.stderr.write(`${BIN_NAME}: profile 里已经挂过 ${AUTO_RESUME_ROW.id}，这一行让给它\n`)
    } else {
      pinnedRows.set(AUTO_RESUME_ROW.id, autoResume)
      process.stderr.write(`${BIN_NAME}: ${AUTO_RESUME_ROW.name} → 用${autoResume.scope}的 ${autoResume.version}\n`)
    }
  }
  const entryByName = {}
  for (const hit of pinnedRows.values()) entryByName[hit.name] = hit.entry
  const patches = [
    ...earlierLayers,
    // 宿主专属的层（不开浏览器、目录选择器钉成 browse、重启后续跑）。刻意不放进
    // cordis.patch.yml：那一层桌面 GUI 也会加载，而桌面操作者就坐在机器前，
    // 不需要把原生目录选择器换成远程用的 browse 交互。
    ...dropInsertRows(loadOverlayPatches(BIN_NAME, join(PACKAGE_DIR, 'cordis.mobile-host.yml')), dropInsertIds),
    // 移动服务这一行不在这里：它在根配置 base 文件里（见上）。放这里的内存 patch
    // 会在网页保存设置触发 reconcile 时被当成多余行删掉。
    // rc.5 的 registry 不再扫目录：覆盖随附 standard 的完整声明，子行由原生
    // Include 从移动预设副本加载；旧版 Web 的目录注册表仍按实际挂载行提供 roots。
    ...presetPatches,
  ]

  const pinnedPatches = pinInsertedRows(patches, entryByName)

  process.stderr.write(
    `${BIN_NAME}: 挂载方式 = ${selfInstalled ? `profile 里装的那份（${installedDir}，带稳定外壳，面板里能自更新）` : '源码树直挂（无外壳，更新靠同步源码 + 重启宿主）'}\n`,
  )

  const ctx = await boot(BIN_NAME, rootConfig, pinnedPatches, (hostCtx) => {
    // A headless mobile host has no command line: nothing passes flags and
    // nobody is watching a help screen. The web startup plugin still waits on
    // `cmdlineArgs` before it will provide `webStartup`, so the service must
    // exist with an empty argument list or the tree deadlocks.
    provideCmdline(hostCtx, {
      args: [],
      exit: (code) => {
        process.exitCode = code
      },
    })
  })
  await assertEntriesActivated(ctx, BIN_NAME)
  // 装载期结束，撤掉 installFailLoud 的兜底。
  //
  // 它注册在 process 上之后**一辈子不摘**，而宿主是长驻进程 —— 运行期任意一次游离
  // reject 都会走到它那里把进程带走，而它本该只管「装载失败」。所以这里在
  // assertEntriesActivated 通过之后才撤：那一刻树已确认全部激活（激活失败的 entry 会在
  // 它内部 throw，进上面的 catch 走 boot failed），此后的 reject 是运行期故障，交给
  // 进程级错误边界记账 + 熔断。
  releaseFailLoud()
  process.stderr.write(`${BIN_NAME}: mobile host ready (profile ${PROFILE_NAME})\n`)
} catch (error) {
  process.stderr.write(`${BIN_NAME}: boot failed: ${error instanceof Error ? error.stack : String(error)}\n`)
  await releaseFailLoud()
  process.exitCode = 1
}
