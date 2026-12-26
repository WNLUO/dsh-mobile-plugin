// 2026-12-19：永久删除主会话时连带它派出的子代理会话；启动时清扫父会话已不存在的子代理。
// 2026-12-20：启动收尾让宿主先扫完会话目录再动盘，删除按小批走；排队的日志有几千条时，
//   在启动那十几秒里一把删掉会让宿主踩到刚被删掉的日志而整进程退出（真机实测重启即崩）。
//   判「扫完」用宿主会话清单连续稳定，不按固定时长；删除按目录名先筛，命中才读 header，
//   上万条会话分批删时不再每批扫全库。
// 2026-12-20：本次改动：启动收尾的定时器跨代存活（旧 ctx 已被 dispose）时安静退出，不再因为
//   读已失效的 apiProxy 抛出未处理的 Promise 拒绝把宿主带崩。
// 2026-12-23：归档孤儿修剪补上编码目录名的 header 兜底，避免含特殊字符的会话 id 被误解除归档。
// 永久清理只处理已确认的 JSONL 路由，SQLite 队列与归档状态保留。
/**
 * 会话数据清理：按 sessionId 删除 dshHome 下的 sessions/** 目录与 project cache。
 * 两个入口共用同一套落地代码：DSH agent 工具 `registerSessionCleanupTool`（action=delete 必须
 * confirm 且只针对已归档）与移动 API `/workspace/clear-archived`。
 *
 * 进程里不删磁盘：id 排进 dshHome 的 `mobile-archived-clear.json`，删除留到宿主下次启动——
 * 宿主没有「删除会话」接口，活着时那些会话可能被读或写，文件不在就是未捕获的 ENOENT。
 * 认哪份文件以宿主规则为准，不按目录名猜：文件名 `session[.vN].jsonl[.zstd]`，用 Node 自带 zstd
 * 解压、id 取自首行 header；活着时不删日志、不擦归档集合。Windows 上目录删不掉不等于没删掉——
 * 宿主握着 `session.lock` 时名字要等句柄关闭才消失，判据是目录里还剩规范名日志。
 */
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')

const DEFAULT_OLDER_THAN_MINUTES = 30
const MINUTES = 60 * 1000

/** 认为「宿主刚起来」的上限：装载插件只在这段时间里算启动，之后出现的调用只能是热替换。 */
const BOOT_PRUNE_WINDOW_SECONDS = 60

/**
 * 启动收尾的静默期。
 *
 * 宿主起来的第一分钟内会遍历 `sessions/**` 取会话清单与首行 header，这时候删目录等于把
 * 它正读着的文件抽走（宿主对未捕获的 ENOENT 零容忍，整进程退出）。等它扫完再动盘。
 */
const BOOT_CLEANUP_DELAY_MS = 2 * MINUTES
/** 每批删多少条：几千条一次排队删下去同样会和宿主后半段的读取撞上。 */
const BOOT_CLEANUP_CHUNK = 500
/** 两批之间让一下事件循环，别把线程池占满。 */
const BOOT_CLEANUP_PAUSE_MS = 300
/**
 * 「宿主扫完了」的判据：会话清单连续这么久不再增长。
 *
 * 固定等两分钟只够这台机器的量；会话上万的用户，宿主扫目录能扫更久。所以再按实际情况
 * 等一轮：清单条数不再变化才动盘。
 */
const BOOT_SCAN_SETTLE_MS = 20 * 1000
const BOOT_SCAN_POLL_MS = 5 * 1000
const BOOT_SCAN_MAX_WAIT_MS = 10 * MINUTES

// 宿主认可的会话日志名。非规范名（迁移中途的临时文件、大写、前导零、带 v0）宿主自己
// 也不认，这里同样不认 —— 认多了会把没提交的代次当会话删掉。
const CANONICAL_LOG_FILENAME = /^session(?:\.v[1-9][0-9]*)?\.jsonl(?:\.zstd)?$/
// 只需要第一行那条 header；给个上限，别为了读一行把整份日志解进内存。
const HEADER_MAX_BYTES = 64 * 1024

const { envelopeValue, unwrap } = require('./mobile/envelope.js')
const { rememberDeletedSessionIds } = require('./mobile/session-cache.js')
// 删之前那一刀统计补采：与手机那个「清理已归档」按钮共用同一份预算（见 mobile/stats-collect.cjs）。
const { collectStats, DELETING_COLLECT_BUDGET_MS } = require('./mobile/stats-collect.cjs')
// 收件目录的启动清理与这里共用同一个「宿主刚起来」的窗口，实现见 mobile/inbox-clean.js。
const { clearInboxOnce } = require('./mobile/inbox-clean.js')
// 语音消息跟着会话走：删会话时连它的语音目录一起清（见 mobile/voice/note.js；归档不算删除）。
const { removeSessionVoiceNotes } = require('./mobile/voice/note.js')
const { assertSessionCleanupSupported, assertSessionCleanupStillJsonl } = require('./shared/session-storage.cjs')

function asItems(response) {
  const value = envelopeValue(response)
  return (value && Array.isArray(value.items) ? value.items : [])
}

function asWorkspaceState(response) {
  const value = envelopeValue(response)
  return value && typeof value === 'object' ? value : {}
}

function projectItems(items, cwd) {
  return items.filter(item => item?.cwd === cwd)
}

function candidates(items, archivedSessionIds, args, now = Date.now()) {
  const ids = args.sessionIds === undefined ? null : new Set(Array.isArray(args.sessionIds) ? args.sessionIds.filter(id => typeof id === 'string' && id.trim()) : []); const filterByProject = args.action === 'delete' || ids === null
  const cutoff = now - (Number.isFinite(args.olderThanMinutes) ? args.olderThanMinutes : DEFAULT_OLDER_THAN_MINUTES) * MINUTES
  return items.filter(item => {
    if (item?.blank || item?.running || typeof item?.sessionId !== 'string' || !item.sessionId) return false
    if (args.action === 'delete' && !archivedSessionIds.has(item.sessionId)) return false
    if (filterByProject && typeof args.cwd === 'string' && args.cwd && item.cwd !== args.cwd) return false
    if (ids === null && (!Number.isFinite(item.updatedAt) || item.updatedAt >= cutoff)) return false; if (ids) return ids.has(item.sessionId)
    return true
  })
}

function projectCount(items, cwd) {
  return projectItems(items, cwd).filter(item => !item?.blank).length
}

const { dshHome } = require('./shared/paths')

/**
 * 取 ctx 上的 apiProxy；取不到回 null。
 *
 * 代际热替换后旧 ctx 已被 dispose，`ctx.apiProxy` 的 getter 会抛
 * `cannot get property "apiProxy" without inject`；跨代存活的收尾定时器到点走到这里时
 * 只能当作「服务已经不在了」，不能让异常从 async 体里漏成未处理的拒绝。
 */
function liveApiProxy(ctx) {
  try {
    return (ctx && ctx.apiProxy) || null
  } catch {
    return null
  }
}

/**
 * 宿主会话清单（`session.list`）里的一行不漏地取出来。
 *
 * 级联删除与孤儿清扫都靠这份清单判断父子关系：宿主摘要里自带 `origin` 与
 * `parentSessionId`，不必为了亲子关系把每份日志都解一遍。宿主没这个能力回空数组，
 * 调用失败回 null —— 启动清扫要靠这个区分「真的没有孤儿」和「服务还没挂起来」。
 */
async function sessionItemsOf(ctx, rpcId) {
  const proxy = liveApiProxy(ctx)
  if (!proxy) return null
  const list = proxy.sessions ? proxy.sessions.list : undefined
  if (typeof list !== 'function') return []
  try {
    const { value, error } = unwrap(await list({ rpcId, method: 'session.list', payload: {} }))
    if (error) return null
    return value && Array.isArray(value.items) ? value.items : []
  } catch {
    return null
  }
}

/**
 * 从这批主会话出发，把清单里挂在他们下面的子代理会话（含多层）一起带上。
 *
 * 手机与桌面的列表都不列子会话，但日志一直在写；主会话被永久删除后，它们再没有任何
 * 入口，也就永远没人清。级联放在共用的入队这一步，两条删除入口（手机清理、agent 工具）
 * 走同一份实现。
 */
function subagentDescendants(items, rootIds) {
  const found = new Set()
  let frontier = new Set((Array.isArray(rootIds) ? rootIds : []).filter((id) => typeof id === 'string' && id))
  while (frontier.size > 0) {
    const next = new Set()
    for (const item of items) {
      if (!item || item.origin !== 'subagent') continue
      const id = item.sessionId
      if (typeof id !== 'string' || !id || found.has(id) || frontier.has(id)) continue
      if (typeof item.parentSessionId !== 'string' || !frontier.has(item.parentSessionId)) continue
      found.add(id)
      next.add(id)
    }
    frontier = next
  }
  return [...found]
}

/** 磁盘上真实存在会话目录的 id 集合：给孤儿判定兜底，宿主清单没列全时宁可不清。 */
function sessionDirectoryIds() {
  const ids = new Set()
  const root = path.join(dshHome(), 'sessions')
  let groups
  try { groups = fs.readdirSync(root, { withFileTypes: true }) } catch { return ids }
  for (const group of groups) {
    if (!group.isDirectory()) continue
    let sessions
    try { sessions = fs.readdirSync(path.join(root, group.name), { withFileTypes: true }) } catch { continue }
    for (const session of sessions) if (session.isDirectory()) ids.add(session.name)
  }
  return ids
}

/**
 * 父会话已经不在清单里的子代理：这些日志没有任何入口能再打开，属于纯垃圾。
 *
 * 只认「父 id 明确给了、宿主清单里没有、磁盘上也没有它的目录」的行；缺字段、还在运行、
 * 刚更新过的都保守留着 —— 错判一次就是不可恢复的删除。
 */
function orphanSubagentIds(items, cutoff) {
  const known = new Set(items.map((item) => item && item.sessionId).filter(Boolean))
  const onDisk = sessionDirectoryIds()
  const result = []
  for (const item of items) {
    if (!item || item.origin !== 'subagent') continue
    if (typeof item.sessionId !== 'string' || !item.sessionId) continue
    if (item.running === true) continue
    if (typeof item.parentSessionId !== 'string' || !item.parentSessionId) continue
    if (known.has(item.parentSessionId) || onDisk.has(item.parentSessionId)) continue
    if (!Number.isFinite(item.updatedAt) || item.updatedAt >= cutoff) continue
    result.push(item.sessionId)
  }
  return result
}

/** 读日志第一行那条 header（id 的真源）。压缩件用 Node 自带的 zstd 流式解，读到换行就停。 */
async function readHeader(file) {
  const source = fs.createReadStream(file)
  const stream = file.endsWith('.zstd') ? source.pipe(zlib.createZstdDecompress()) : source
  const chunks = []
  let size = 0
  try {
    for await (const chunk of stream) {
      chunks.push(chunk)
      size += chunk.length
      const joined = Buffer.concat(chunks, size)
      const end = joined.indexOf(0x0a)
      if (end >= 0) return JSON.parse(joined.subarray(0, end).toString('utf8'))
      if (size >= HEADER_MAX_BYTES) return undefined
    }
  } catch {
    return undefined
  } finally {
    stream.destroy()
    source.destroy()
    // Windows 上句柄没真的关掉之前，这个目录项删不掉（delete-pending → rmdir 报 ENOTEMPTY）。
    // 删会话目录就紧跟在读 header 之后，所以先等 close 再往下走。
    if (!source.closed) await new Promise(resolve => source.once('close', resolve))
  }
  return undefined
}

function sessionFiles(root) {
  const result = []
  const visit = directory => {
    let entries
    try { entries = fs.readdirSync(directory, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const file = path.join(directory, entry.name)
      if (entry.isDirectory()) visit(file)
      else if (CANONICAL_LOG_FILENAME.test(entry.name)) result.push(file)
    }
  }
  visit(root)
  return result
}

async function deleteSessionData(sessionIds) {
  const ids = new Set(sessionIds)
  const removed = []
  const root = path.join(dshHome(), 'sessions')
  const groups = new Map()
  for (const file of sessionFiles(root)) {
    const directory = path.dirname(file)
    const name = path.basename(directory)
    if (!groups.has(name)) groups.set(name, { directory, first: file })
  }
  // 目录名与会话 id 相同的（宿主 encodeSegment 对多数 id 恒等）：命中的只读这一批的 header 复核。
  // 上千上万条会话分批删时，不再每批把整库日志的头读一遍。
  const leftover = new Set(ids)
  for (const [name, group] of groups) {
    if (!leftover.has(name)) continue
    const header = await readHeader(group.first)
    if (!header || header.id !== name) continue
    removeSessionDirectory(group.directory, header.id, removed)
    leftover.delete(name)
  }
  // 名字对不上的历史会话（编码过的目录名）：逐份读 header 兜底，兜到才删。
  if (leftover.size > 0) {
    for (const [name, group] of groups) {
      if (leftover.size === 0) break
      if (ids.has(name)) continue
      const header = await readHeader(group.first)
      if (!header || !leftover.has(header.id)) continue
      removeSessionDirectory(group.directory, header.id, removed)
      leftover.delete(header.id)
    }
  }
  const cacheRoot = path.join(dshHome(), 'storages', 'session_projcache', 'sessions')
  for (const id of ids) {
    for (const name of [`${id}.json`, `session-${id}.json`]) {
      try { fs.rmSync(path.join(cacheRoot, name), { force: true }) } catch { /* cache cleanup is best effort */ }
    }
  }
  // 语音消息（契约 §8.2）：音频活多久跟会话一样长。按 ids 全量清，不看上面删没删掉日志 ——
  // 没有日志的会话也可能留下过语音目录；清理本身是 best effort，删不掉不挡删会话。
  removeSessionVoiceNotes(ids)
  return removed
}

/** 删掉一条会话的日志目录；删不掉但日志已不在（Windows delete-pending）算删成。 */
function removeSessionDirectory(directory, sessionId, removed) {
  try {
    fs.rmSync(directory, { recursive: true, force: true })
  } catch (error) {
    // Windows：宿主握着 session.lock，日志 unlink 成功了但名字还在（delete-pending），
    // rmdir 报 ENOTEMPTY。日志都没了，这条会话对宿主就等于已经删掉，按删成记账、继续清
    // 下一条；日志还在才算真失败（别把没删掉的说成删掉了）。
    if (sessionFiles(directory).length > 0) throw new Error(`删除会话 ${sessionId} 失败：${error.message}`)
  }
  removed.push(sessionId)
}

/**
 * 把一批 id 从宿主归档集合里擦掉（宿主对本来就未归档的 id 是 no-op）。
 *
 * 唯一的调用方是宿主启动时的孤儿修剪：进程活着的时候擦集合会把桌面端快照里那些已经
 * 删掉的行放回正常列表，理由见 pruneOrphanedArchivedSessionsOnce。
 *
 * 返回擦失败的 id（`failed`），**不抛异常**：修剪是收尾，一条擦不动不该让整轮修剪停摆。
 */
async function forgetArchivedSessions(ctx, sessionIds, rpcId) {
  const failed = []
  const unarchive = ctx && ctx.apiProxy && ctx.apiProxy.workspace ? ctx.apiProxy.workspace.unarchiveSession : undefined
  if (typeof unarchive !== 'function') return failed
  for (const sessionId of sessionIds) {
    try {
      const { error } = unwrap(await unarchive({ rpcId, method: 'workspace.unarchiveSession', payload: { sessionId } }))
      if (error) failed.push(sessionId)
    } catch { failed.push(sessionId) }
  }
  return failed
}

/**
 * 归档集合里那些日志确实已经不在磁盘上的 id。
 *
 * 判据是磁盘而不是宿主的会话列表：`sessions.list` 会不会漏一条（比如没有 cwd 的会话、
 * 宿主服务还没装好）不是这里能判断的，而「归档集合里挂着、磁盘上已经没有日志」正是
 * 清理真正删掉的那个状态。宿主用 `encodeSegment` 编码目录名（多数 id 恒等，含 `@` 等
 * 特殊字符的会被转义），所以先用目录名筛掉绝大多数，只对未命中的日志读 header 兜底 ——
 * 别为了修剪把整库日志解一遍。
 */
async function archivedIdsWithoutLogs(archivedSessionIds) {
  const orphans = new Set(archivedSessionIds)
  if (orphans.size === 0) return []
  const unmatched = []
  for (const file of sessionFiles(path.join(dshHome(), 'sessions'))) {
    const name = path.basename(path.dirname(file))
    if (!orphans.has(name)) {
      unmatched.push(file)
      continue
    }
    // 目录名命中就算「还在」：宁可这一轮不修剪，也不能把一条还有日志的会话移出归档。
    orphans.delete(name)
    if (orphans.size === 0) break
  }
  // 目录名转义过的会话（如 `@` → `~0040`）对不上归档 id，只对未命中的日志读 header 兜底。
  if (orphans.size > 0) {
    for (const file of unmatched) {
      const header = await readHeader(file)
      if (header && typeof header.id === 'string') orphans.delete(header.id)
      if (orphans.size === 0) break
    }
  }
  return [...orphans]
}

/**
 * 盘上已经不剩任何会话数据的 id：目录没了，或者目录里只剩宿主锁着的 `session.lock`。
 *
 * 只给移动端的「清理所有已归档」补账用：更早一次删除如果删到一半抛错（Windows 上目录非空
 * 时就是这样），已经删掉的那批 id 没能记进本进程的删除集，而宿主的进程内清单还挂着它们 ——
 * 再点清理只会回 `deleted: 0`，手机上永远清不掉。
 *
 * 判据比 archivedIdsWithoutLogs 更宽（那个只认规范名日志），但**不许宽到把迁移中途的
 * 临时文件当成没有数据**：目录里只要还有任何非锁文件（含子目录）就算「还在」，读不出来
 * 也按「还在」算。
 */
function sessionIdsWithoutAnyData(sessionIds) {
  const candidates = new Set(sessionIds)
  const withoutData = new Set()
  if (candidates.size === 0) return []
  const visit = (directory) => {
    let entries
    try { entries = fs.readdirSync(directory, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      const child = path.join(directory, entry.name)
      if (!candidates.has(entry.name)) { visit(child); continue }
      candidates.delete(entry.name)
      let files
      try { files = fs.readdirSync(child, { withFileTypes: true }) } catch { continue }
      if (!files.some((file) => !file.name.endsWith('.lock'))) withoutData.add(entry.name)
    }
  }
  visit(path.join(dshHome(), 'sessions'))
  return [...candidates, ...withoutData]
}

/**
 * 「清理所有已归档」的待删队列：dshHome 下的一份小 JSON（`mobile-archived-clear.json`）。
 *
 * 用户点清理的那一刻**不动磁盘**，只把 id 记进这里；真正的删除在宿主下次启动时做，见
 * deleteQueuedArchivedSessions。原因是宿主没有「删除会话」这个接口：进程活着的时候，
 * 它内存里那些会话随时可能被读或写（列一遍会话、续写一条事件、开一条还没落盘的空白会话），
 * 文件不在就是一次没人接的 ENOENT —— 宿主对未捕获异常零容忍，进程直接退出，桌面端窗口
 * 跟着消失（清理删到一条 0 轮次的空白归档会话就会这样）。
 *
 * 队列是**并集**语义：同一批 id 点两次、两次清理之间换了批次，都只是往同一张表里加。
 */
const PENDING_ARCHIVED_CLEAR_FILE = 'mobile-archived-clear.json'

function pendingArchivedClearFile() {
  return path.join(dshHome(), PENDING_ARCHIVED_CLEAR_FILE)
}

/** 队列里的 id。文件不在 / 读坏了都当空：下一次点清理会把该排的重新排一遍。 */
function readPendingArchivedClearIds() {
  let text
  try { text = fs.readFileSync(pendingArchivedClearFile(), 'utf8') } catch { return [] }
  try {
    const parsed = JSON.parse(text)
    const list = parsed && Array.isArray(parsed.sessionIds) ? parsed.sessionIds : []
    return [...new Set(list.filter((id) => typeof id === 'string' && id))]
  } catch {
    return []
  }
}

/**
 * 整份覆写队列；空队列就删文件。
 *
 * 写失败**向上抛**：排不上队就不能回「已清理」——那等于告诉用户删掉了，重启之后它们
 * 原样回来。调用方（清理路由 / agent 工具）自带失败通道，不需要在这里兜。
 */
function writePendingArchivedClearIds(sessionIds) {
  const file = pendingArchivedClearFile()
  const unique = [...new Set((Array.isArray(sessionIds) ? sessionIds : []).filter((id) => typeof id === 'string' && id))]
  if (unique.length === 0) {
    fs.rmSync(file, { force: true })
    return []
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  // 先写临时文件再改名：宿主随时可能被杀，半截 JSON 会让下一次启动整队读不出来。
  const temp = `${file}.${process.pid}.tmp`
  fs.writeFileSync(temp, `${JSON.stringify({ sessionIds: unique }, null, 2)}\n`)
  fs.renameSync(temp, file)
  return unique
}

/** 把一批 id 排进队列（并集、幂等），返回排完之后的整队。 */
function queueArchivedClearIds(sessionIds) {
  const incoming = Array.isArray(sessionIds) ? sessionIds : []
  return writePendingArchivedClearIds([...readPendingArchivedClearIds(), ...incoming])
}

/**
 * 删日志之前最后一刀补采：`sessionIds` 只采这几条、跳过「最后一句」、给删除那一档预算。
 *
 * 采不上不挡删除（统计是旁路），但**必须在删之前**：日志一没，那段用量就再也读不出来。
 * 与两个入队入口那一刀共用同一份预算常量（见 mobile/stats-collect.cjs）。
 *
 * 直接给整队 id，不先挑「盘上还有日志的」：采集器自己按宿主会话列表过滤，盘上早没数据的
 * id 根本不会出现在列表里，一趟就够 —— 别再为此把整库日志解一遍 header。
 */
async function collectBeforeDelete(ctx, sessionIds, log) {
  // 没有宿主能力（老调用点 / 单测直接删队列）就没得采：跳过，删除照旧。
  if (!ctx || !ctx.apiProxy) return
  const ids = Array.isArray(sessionIds) ? sessionIds.filter((id) => typeof id === 'string' && id) : []
  if (ids.length === 0) return
  try {
    await collectStats(ctx, { sessionIds: ids, force: true, skipPreview: true, budgetMs: DELETING_COLLECT_BUDGET_MS })
  } catch (error) {
    log?.(`stats before delete failed: ${error && error.message ? error.message : String(error)}`)
  }
}

/**
 * 宿主刚启动时把队里排着的日志真正删掉，删成的从队列里摘掉。
 *
 * 只在这个时刻删：桌面端还没连上（或正要重连，快照本来就从磁盘重新拉），宿主手上也没有
 * 任何热会话，不存在「正读着 / 正写着被删掉的那条」。某一条删不掉（日志还在盘上）不算整轮
 * 失败 —— 它的 id 留在队里等下次启动，其余照删。deleteSessionData 中途抛错时已经删掉的
 * 那批靠 sessionIdsWithoutAnyData 补账（返回值随异常丢了）。
 *
 * 删之前先给这批 id 补一刀统计（见 `collectBeforeDelete`）：入队到这次启动之间可能隔着一次
 * 重启，期间那些会话的增量只有这一刻才采得到。
 *
 * @returns {Promise<{deleted: string[], kept: string[]}>}
 */
async function deleteQueuedArchivedSessions(log, ctx, limit = 0) {
  const all = readPendingArchivedClearIds()
  const queued = limit > 0 ? all.slice(0, limit) : all
  const rest = limit > 0 ? all.slice(queued.length) : []
  if (queued.length === 0) return { deleted: [], kept: [] }
  try {
    await assertSessionCleanupSupported(ctx, queued)
  } catch (error) {
    log?.(`archived clear queue: ${error.message}`)
    return { deleted: [], kept: queued }
  }
  // 删之前先给这批 id 补一刀统计：入队到这次启动之间可能隔着一次重启，那段时间里
  // 会话完全可能继续被用，而那一截用量只有这一刻才采得到（见 `collectBeforeDelete`）。
  await collectBeforeDelete(ctx, queued, log)
  try {
    await assertSessionCleanupStillJsonl(ctx, queued)
  } catch (error) {
    log?.(`archived clear queue: ${error.message}`)
    return { deleted: [], kept: queued }
  }
  let removed = []
  try {
    removed = await deleteSessionData(queued)
  } catch (error) {
    log?.(`archived clear queue: ${error && error.message ? error.message : String(error)}`)
  }
  const done = new Set([...removed, ...sessionIdsWithoutAnyData(queued)])
  const deleted = queued.filter((id) => done.has(id))
  const kept = queued.filter((id) => !done.has(id))
  writePendingArchivedClearIds([...kept, ...rest])
  // 出队之后还得在本进程继续压住：宿主那份会话清单可能是清理之前建好的，行还在里面。
  // 没有这一步，手机上会冒出一条点进去什么都没有的归档行（修剪成功时它甚至会被当成
  // 未归档的普通行露出来）。
  if (ctx && deleted.length > 0) rememberDeletedSessionIds(ctx, deleted)
  return { deleted, kept }
}

/**
 * 把待删队列按小批删完。
 *
 * 每批之间让一拍：宿主刚刚扫完清单，不代表它手上没有别的读；一次把几千个目录删掉，线程池
 * 与目录枚举会一起顶到宿主那边去。某一批一条都没删掉就收手（删不掉的 id 留在队里等下次）。
 *
 * @returns {Promise<{deleted: string[], kept: string[]}>} 本轮删成与留下的 id。
 */
async function drainArchivedClearQueue(log, ctx) {
  const deletedAll = []
  const keptAll = []
  for (;;) {
    const { deleted, kept } = await deleteQueuedArchivedSessions(log, ctx, BOOT_CLEANUP_CHUNK)
    deletedAll.push(...deleted)
    keptAll.push(...kept)
    if (deleted.length === 0) break
    await new Promise((resolve) => setTimeout(resolve, BOOT_CLEANUP_PAUSE_MS))
  }
  return { deleted: deletedAll, kept: keptAll }
}

/**
 * 等宿主扫完 `sessions/**` 再让它去删日志。
 *
 * 判据用宿主自己那份会话清单：扫目录期间它在长，长完就稳住。数量上万时这段时间比固定
 * 延迟长得多，只有看它稳下来才知道能不能动盘。
 *
 * @param {object} ctx 插件上下文。
 * @param {{settleMs?: number, pollMs?: number, maxMs?: number}} [options] 测试可缩短的等待参数。
 * @returns {Promise<boolean>} 稳住了返回 true，等到上限返回 false（照删，但不再无限等）。
 */
async function waitForSessionScanSettled(ctx, options = {}) {
  // 旧一代的收尾定时器活过了热替换时，ctx 的 apiProxy 已经取不到了：立刻返回，
  // 别按清单读不到的样子轮询到十分钟上限。
  if (!liveApiProxy(ctx)) return false
  const settleMs = Number.isFinite(options.settleMs) ? options.settleMs : BOOT_SCAN_SETTLE_MS
  const pollMs = Number.isFinite(options.pollMs) ? options.pollMs : BOOT_SCAN_POLL_MS
  const maxMs = Number.isFinite(options.maxMs) ? options.maxMs : BOOT_SCAN_MAX_WAIT_MS
  const deadline = Date.now() + maxMs
  let last = -1
  let stableSince = Date.now()
  for (;;) {
    const items = await sessionItemsOf(ctx, 'dsh-mobile-plugin-scan-settle')
    // 清单暂时读不到不算「稳」：宿主服务还没挂起来，等下一轮。
    const count = items === null ? -1 : items.length
    if (count !== last) {
      last = count
      stableSince = Date.now()
    } else if (count >= 0 && Date.now() - stableSince >= settleMs) {
      return true
    }
    if (Date.now() >= deadline) return false
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }
}

/**
 * 队列里的 id 在手机上必须继续看不到：插件的删除集是**进程内**的，宿主重启、代际热替换
 * 都会丢，而队列里的会话在宿主那边还活着（归档列表照样列得出它们）。每次装载都从队列
 * 里补一遍，两次启动之间也不会复活。
 */
function restoreQueuedArchivedClearIds(ctx) {
  const queued = readPendingArchivedClearIds()
  if (queued.length > 0) rememberDeletedSessionIds(ctx, queued)
  return queued
}

async function pruneOrphanedArchivedSessions(ctx, skip) {
  const workspaceList = ctx && ctx.apiProxy && ctx.apiProxy.workspace ? ctx.apiProxy.workspace.list : undefined
  if (typeof workspaceList !== 'function') return 0
  const rpcId = 'dsh-mobile-plugin-archive-prune'
  const { value, error } = unwrap(await workspaceList({ rpcId, method: 'workspace.list', payload: {} }))
  if (error) throw new Error(`workspace.list 失败：${error.message || error.code || '未知错误'}`)
  const archived = value && Array.isArray(value.archivedSessionIds)
    ? value.archivedSessionIds.filter((id) => typeof id === 'string' && id)
    : []
  try { await assertSessionCleanupSupported(ctx, archived) } catch { return 0 }
  const skipped = skip instanceof Set ? skip : new Set(Array.isArray(skip) ? skip : [])
  const orphans = (await archivedIdsWithoutLogs(archived)).filter((id) => !skipped.has(id))
  if (orphans.length === 0) return 0
  const failed = await forgetArchivedSessions(ctx, orphans, rpcId)
  return orphans.length - failed.length
}

/**
 * 宿主进程启动时做一次收尾，然后整个进程不再碰：先删队里排着的日志，再修剪归档集合。
 * 两件事都只能在启动这一刻做：**删日志**——宿主没有「删除会话」接口，活着时它随时可能开那些
 * 文件，文件不在就是未捕获的 ENOENT，宿主直接退出；**擦归档集合**——桌面端会话列表是「连上
 * 宿主时的快照 + 之后的事件增量」，活着时擦会让桌面端把快照里那些已经没有日志、本该被归档藏
 * 着的行放回正常列表。所以只在启动时擦，且**本次刚删掉日志的 id 这一轮也先不擦**：启动与删
 * 日志并发，快照可能在删完前取走；留到下一次启动再擦，那时它们早已没日志、新快照不会再有。
 * 留在集合里的死 id 依然不显示（「已归档」取会话列表与归档集合的交集，没日志就没那一行）。
 * 用进程级标记而不是模块变量：代际热替换会重跑 apply，而桌面端那条快照挂在同一个进程上。
 */
const PRUNE_ONCE = Symbol.for('dsh-mobile-plugin.archived-prune')
const PRUNE_ATTEMPTS = 3
const PRUNE_RETRY_MS = 500
async function pruneOrphanedArchivedSessionsOnce(ctx, log) {
  if (globalThis[PRUNE_ONCE]) return
  globalThis[PRUNE_ONCE] = true
  // 本次启动前盘上就已经没有数据的 id：它们早就不在任何新快照里，这一轮可以直接擦。
  const alreadyDataLess = new Set(sessionIdsWithoutAnyData(readPendingArchivedClearIds()))
  let skip = []
  // 存量补账：父会话早就不在的（清理只删主会话时漏下的）子代理会话，这次启动一并入队。
  // 判据是宿主清单 + 磁盘目录双确认。宿主刚起来时 session.list 常常还没挂好，和下面修剪
  // workspace 一样重试几次；仍然拿不到就留到下一次启动，不能把「没挂好」当成「没有孤儿」。
  const orphanCutoff = Date.now() - DEFAULT_OLDER_THAN_MINUTES * MINUTES
  let orphanItems = null
  for (let attempt = 1; attempt <= PRUNE_ATTEMPTS && orphanItems === null; attempt += 1) {
    orphanItems = await sessionItemsOf(ctx, 'dsh-mobile-plugin-subagent-orphans')
    if (orphanItems === null && attempt < PRUNE_ATTEMPTS) {
      await new Promise((resolve) => setTimeout(resolve, PRUNE_RETRY_MS * attempt))
    }
  }
  if (orphanItems === null) {
    log?.('subagent orphan sweep: session list unavailable')
  } else {
    const orphans = orphanItems.length > 0 ? orphanSubagentIds(orphanItems, orphanCutoff) : []
    if (orphans.length > 0) {
      queueArchivedClearIds(orphans)
      log?.(`subagent orphans: queued ${orphans.length} session logs`)
    }
  }
  // 删日志不碰宿主，先做：越早越好，别等宿主把 workspace 服务挂齐（那时桌面端可能已经连上）。
  try {
    const { deleted, kept } = await drainArchivedClearQueue(log, ctx)
    // 本次刚删掉日志的 id，这一轮先别擦归档集合，留到下一次启动再擦。
    //
    // 桌面端的会话列表是「启动时拉的一份快照 + 之后的事件增量」，宿主没有删除会话的接口，
    // 插件在磁盘上删日志它看不见 —— 它快照里还留着这些行，本来靠「已归档」藏着。这时一擦
    // 集合，宿主就广播「归档集合变了」，桌面端把这些其实已经没有日志的行放回正常列表，用户
    // 看到的就是「重启一次它们又回来了」。留到下一次启动：那时它们早就没有日志，任何新快照
    // 里都不会再有这些行，擦集合的广播也就放不出东西来。代价是这些空 id 在归档集合里多留
    // 一次启动（「已归档」取会话列表与归档集合的交集，没有日志就看不见它）。
    skip = deleted.filter((id) => !alreadyDataLess.has(id))
    if (deleted.length > 0) log?.(`archived clear queue: deleted ${deleted.length} session logs`)
    if (kept.length > 0) log?.(`archived clear queue: ${kept.length} session logs kept for the next start`)
  } catch (error) {
    log?.(`archived clear queue failed: ${error && error.message ? error.message : String(error)}`)
  }
  // 修剪要等宿主的 workspace 服务就绪：0.2.x 的 workspace.list 就是 workspace.follow 的
  // 首帧，刚启动那一下常常还没开出来。以前一次失败就把整轮收尾丢掉，结果是归档集合里
  // 的死 id 一直没人清（实测宿主重启过一次，315 个没有日志的 id 原样挂着）。
  for (let attempt = 1; attempt <= PRUNE_ATTEMPTS; attempt += 1) {
    try {
      const pruned = await pruneOrphanedArchivedSessions(ctx, skip)
      if (pruned > 0) log?.(`archived session prune: dropped ${pruned} deleted session ids`)
      return
    } catch (error) {
      const message = error && error.message ? error.message : String(error)
      if (attempt === PRUNE_ATTEMPTS) log?.(`archived session prune failed: ${message}`)
      else await new Promise((resolve) => setTimeout(resolve, PRUNE_RETRY_MS * attempt))
    }
  }
}

async function cleanupSessions(ctx, args) { if (args.action !== 'archive' && args.action !== 'delete') throw new Error('action 只能是 archive 或 delete'); if (args.action === 'delete' && args.confirm !== true) throw new Error('永久删除需要 confirm: true');
  const list = ctx.apiProxy?.sessions?.list
  const workspaceList = ctx.apiProxy?.workspace?.list
  const archive = ctx.apiProxy?.workspace?.archiveSession
  if (typeof list !== 'function' || typeof workspaceList !== 'function' || typeof archive !== 'function') throw new Error('会话清理能力不可用')
  // 兼容桥总是提供这三个方法（它就是 apiProxy 的实现），所以「方法在不在」不再是宿主
  // 能力探针 —— 真正要看的是调用结果：宿主没这个能力时会回 host-unavailable。
  const listResponse = await list({ rpcId: 'dsh-mobile-plugin-session-cleanup', method: 'session.list', payload: {} })
  const workspaceResponse = await workspaceList({ rpcId: 'dsh-mobile-plugin-session-cleanup', method: 'workspace.list', payload: {} })
  for (const [name, response] of [['session.list', listResponse], ['workspace.list', workspaceResponse]]) {
    const failure = response && response.result && response.result.ok === false ? response.result.error : null
    if (failure) throw new Error(`${name} 失败：${failure.message || failure.code || '未知错误'}`)
  }
  const items = asItems(listResponse)
  const workspace = asWorkspaceState(workspaceResponse)
  const archived = new Set(Array.isArray(workspace.archivedSessionIds) ? workspace.archivedSessionIds : [])
  const selected = candidates(items, archived, args); if (!args.cwd && new Set(selected.map(item => item.cwd).filter(Boolean)).size > 1) throw new Error('选中的会话跨多个项目，请指定 cwd 说明要清理哪个项目')
  const cwd = args.cwd || selected.find(item => item.cwd)?.cwd || ''
  if ((args.action === 'delete' && selected.length === 0) || (args.minProjectSessions && cwd && projectCount(items, cwd) < args.minProjectSessions)) return { action: args.action, cwd, selected: 0, archived: 0, deleted: 0, failed: 0, sessionIds: [] }
  if (args.action === 'archive') {
    let count = 0
    const failures = []
    for (const item of selected) {
      try {
        const result = await archive({ rpcId: 'dsh-mobile-plugin-session-cleanup', method: 'workspace.archiveSession', payload: { sessionId: item.sessionId } })
        const failure = result && result.result && result.result.ok === false ? result.result.error : null
        if (failure) throw new Error(failure.message || '归档被拒绝')
        count += 1
      } catch (error) { failures.push({ sessionId: item.sessionId, error: error.message }) }
    }
    return { action: args.action, cwd, selected: selected.length, archived: count, deleted: 0, failed: failures.length, failures, sessionIds: selected.map(item => item.sessionId) }
  } const ids = selected.map(item => item.sessionId)
  // 主会话被永久删掉后，它的子代理会话再没有任何入口：必须跟着一起入队，否则就是新的孤儿。
  const queued = [...new Set([...ids, ...subagentDescendants(items, ids)])]
  await assertSessionCleanupSupported(ctx, queued)
  // 删之前先把这批会话的用量采进统计账本：日志一没，那部分用量就再也读不出来了。手机那个
  // 「清理已归档」按钮一直有这一刀，这条工具路以前没有 —— 走它删掉的会话，上次采集之后的
  // 那一截增量就白丢。采不上不挡删除：统计偏旧好过会话删不掉。
  try {
    await collectStats(ctx, { sessionIds: ids, force: true, skipPreview: true, budgetMs: DELETING_COLLECT_BUDGET_MS })
  } catch {
    /* 统计是旁路 */
  }
  // 与移动端那条路由同一口径：进程里只排队，**日志留到宿主下次启动时删**。进程活着时
  // 删日志，宿主随时可能去开一条已经不存在的文件，那是未捕获异常（会带走整个宿主）。
  // 补采只碰选中的这批主会话，所以只复核它们的存储路由；子代理会话在入口那次已核过。
  await assertSessionCleanupStillJsonl(ctx, ids)
  queueArchivedClearIds(queued)
  rememberDeletedSessionIds(ctx, queued)
  return { action: args.action, cwd, selected: ids.length, archived: 0, deleted: queued.length, failed: 0, sessionIds: queued }
}

function registerSessionCleanupTool(ctx) {
  const { defineTool } = require('@deepseek-ai/dsh-tools')
  ctx.tools.register(defineTool({
    name: 'session_cleanup',
    description: 'Archive or permanently delete old DSH sessions. Delete only targets already archived sessions, requires confirm=true, and drops their logs when the host next starts.',
    parameters: {
      action: { type: 'string', required: true, enum: ['archive', 'delete'], description: 'archive hides sessions; delete schedules permanent removal of their logs and local projection cache at the next host start.' },
      cwd: { type: 'string', description: 'Project directory to target. Required when the selected sessions span multiple projects; for delete it also restricts explicit sessionIds to this project.' },
      olderThanMinutes: { type: 'number', description: 'Only target sessions not updated within this many minutes. Defaults to 30.' },
      minProjectSessions: { type: 'integer', description: 'Skip the operation when the selected project has fewer sessions than this number.' },
      sessionIds: { type: 'array', items: { type: 'string' }, description: 'Explicit session IDs. When provided (even empty), the age filter is ignored and only these IDs are targeted; an empty list targets none. Delete still requires archived sessions and honors cwd.' },
      confirm: { type: 'boolean', description: 'Must be true for permanent deletion.' },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        action: { type: 'string' }, cwd: { type: 'string' }, selected: { type: 'integer' }, archived: { type: 'integer' }, deleted: { type: 'integer' }, failed: { type: 'integer' }, sessionIds: { type: 'array', items: { type: 'string' } }, failures: { type: 'array', items: { type: 'object' } },
      } },
      render: (_args, value) => [{ type: 'text', text: value.action === 'archive' ? `Archived ${value.archived} sessions.` : `Scheduled ${value.deleted} sessions for removal; their logs are deleted the next time the host starts.` }],
    },
    execute: (args) => cleanupSessions(ctx, args),
  }))
}

/**
 * 装配层的入口：注册 agent 的清理工具，同时在「宿主刚起来」时删掉待删队列里的日志、
 * 修剪一遍归档集合。
 *
 * 三件事都是会话清理的一部分，所以共用装配层那一处 effect；impl.js 有行数兜底守卫，
 * 别把实现搬回去。
 */
function installSessionCleanup(ctx) {
  // 队列里的 id 每次装载都要补回删除集：宿主重启、代际热替换都会丢掉进程内那份，
  // 而它们在宿主那边还活着（归档列表照样列得出），漏一次手机上就「又回来了」。
  try {
    restoreQueuedArchivedClearIds(ctx)
  } catch { /* 读不出来就当没有：用户再点一次清理会重新排队 */ }
  // 「宿主启动时」不能只看进程级标记：升级到这份实现那次是**热替换**进来的（进程早就在跑），
  // 标记还没被谁设过。那一刻桌面端的会话列表快照里可能正挂着之前删掉的行，擦集合就会把它们
  // 放回列表。所以只在进程刚起的这点窗口里修剪；晚于它就留给下次启动。
  if (process.uptime() <= BOOT_PRUNE_WINDOW_SECONDS) {
    // 宿主刚起来的那一分钟正在扫 `sessions/**`，这个窗口里删日志会把它读着的那份抽走
    // （宿主对未捕获的 ENOENT 零容忍，整个进程退出）。所以先让一拍，等宿主扫完再收尾；
    // 定时器挂在进程上，这一代被热替换掉也照样跑完。
    //
    // 收尾先挂：没有 tools 注入的 profile 注册不了工具（外层会吞掉这条错），但队列里的日志
    // 与归档集合照样要收尾。
    const timer = setTimeout(() => {
      const log = (message) => {
        try { ctx.logger?.info?.(message) } catch { /* 日志失败不影响清理 */ }
      }
      // 会话清单稳下来（宿主扫完目录）才轮到删日志；会话再多也不会抢在扫描中间动盘。
      // 这一代要是已经被 dispose，ctx 取 apiProxy 就会抛 —— 直接收工，让新的一代自己收尾；
      // 无论如何都把异常挡在 async 体里，漏出去就是未处理的拒绝，宿主会整进程退出。
      void (async () => {
        if (!liveApiProxy(ctx)) return
        await waitForSessionScanSettled(ctx)
        await pruneOrphanedArchivedSessionsOnce(ctx, log)
      })().catch((error) => {
        log(`boot session cleanup stopped: ${error && error.message ? error.message : String(error)}`)
      })
      // 收件目录（手机分享进来的文件）也在这里顺手清一次：它只进不出，不点按钮就没人管。
      // 与上面那条同一个「宿主刚起来」的窗口，但两者互不依赖 —— 收件目录的口径只看 mtime，
      // 碰不到任何会话日志（见 mobile/inbox-clean.js 的文件头）。
      void clearInboxOnce(log).catch((error) => {
        log(`inbox cleanup stopped: ${error && error.message ? error.message : String(error)}`)
      })
    }, BOOT_CLEANUP_DELAY_MS)
    timer.unref?.()
  }
  registerSessionCleanupTool(ctx)
}

module.exports = { cleanupSessions, registerSessionCleanupTool, installSessionCleanup, deleteSessionData, sessionIdsWithoutAnyData, forgetArchivedSessions, pruneOrphanedArchivedSessions, pruneOrphanedArchivedSessionsOnce, deleteQueuedArchivedSessions, drainArchivedClearQueue, waitForSessionScanSettled, queueArchivedClearIds, readPendingArchivedClearIds, restoreQueuedArchivedClearIds, sessionItemsOf, subagentDescendants, orphanSubagentIds, sessionDirectoryIds }
