// 手机搭建按电脑上已有的交接状态续接；并发开始共用同一条搭建会话。
// 发件箱回查按原父子地址分批读至首投水位，只有可核对的覆盖才表示未送达。
// 2026-12-27：新增 APP 网络页显式反向开关 POST /reverse-tailcat/enabled（manage + 属主校验）。
// 2026-12-27：状态心跳新增 agent 身份/团队能力（手机据此对非 DSH 宿主隐藏团队开关）。
// 2026-12-27：心跳与事件流快照同步反向 Tailcat 状态；会合口受理首次交接（docs/reverse-tailcat-contract.md §4）。
// 本次改动：手机网络搭建——权限自检的失败项交回给手机（信封 ok 只表示这次查询成功）；套餐只预写参数，带会话号才算交给 AI；带宽上限与 App 一致。
// 2026-12-26：心跳补报宿主新根会话的团队默认开关（DSH 0.4.0-alpha.2）。
// 2026-12-26：挂 GET /push/status：推送链路的只读状态，诊断专用；状态不可用时回 ok:false，不崩路由。
// 本次改动：反馈 5953 —— network-plan 的带宽按流量计费上限 200 校验并明确说明；EIP 已申请后手机不再改写实际带宽。
// 2026-12-20：挂 /host-notice 两条：文字、按钮名与动作 id 全由宿主的 hostNotice 服务给，插件只搬运。
// 2026-12-19：connection-info 补「配置的中转组 + 远程开关」，与心跳同一处取值，清空后不再被运行线路写回。
// 2026-12-19：吊销设备那条接上同一份券表，让撤销连带作废它签出的入场券。
// 2026-12-18：重新挂上宿主凭据三条代理路由（describe / set / unset），渠道表单与 App 改 Key 都走它。
// 2026-12-18：心跳与事件流快照的线路清单改走 mobileProviderLines，补上命名隧道。
// 2026-12-17：心跳与配对回包重新下发总控 `control` 三格（只服务推送登记，地址目录仍未接）。
// 2026-12-18：挂 /session/children：清单不带子会话，团队看板按父会话取这一份。
// 2026-12-08：工作树清理只接 POST，GET 预取不许触发宿主删目录。
// 2026-11-28：挂语音网关三条移动路由（能力表 / 整段 / 流式升级），实现在 mobile/voice/。
// 2026-11-23：心跳里的服务商线路改走 provider-lines，与配对二维码同源。
// 公开健康响应保留服务与实例身份、API 代号，不公开精确插件版本。
// 注册移动端既有路由，并发布独立直连入口与当前注册中转。
'use strict';
// 手机切模型只改当前会话，App 默认不写回电脑。
// 模型目录支持空 sessionId，首次使用无需先创建会话。
// 电脑间配对和网页隧道使用独立加密认证，不复用手机的全权凭据。

/**
 * 调试操作记录仅在手机复制，不挂载回传路由。
 * 移动端 API 路由表（`/api/mobile/v1/*`）。
 *
 * 它本身没有逻辑，绝大部分是「路径 → 已写好的 handler」的纯映射，只有 status /
 * connection-info 两条带一点内联逻辑。抽成一张表，是为了能一眼确认「App 打的
 * 某个地址到底注册没有」——历史上 `workspace/rename` 与 `workspace/archive-session` 就是
 * App 一直在打、插件从来没注册，手机端必然 404；这张表也能直接对着 App 侧 apiPaths.ts 核对。
 *
 * 依赖注入只留注册器、移动端守卫与几个收益于取值器的值；handler 们直接 require。
 */

const { sendJson } = require('../http/routing.js');
const traffic = require('../relay/traffic-stats.cjs');
const { readJsonBody } = require('../shared/http-util.js');
const { createP2PRendezvousHandler } = require('../p2p/rendezvous.cjs');
const mobilePermissions = require('../mobile/permissions');
const { orderCandidates, withManualCandidate, manualCandidate, withManualIpv4Candidate, withManualIpv6Candidate, tcpDirectTarget } = require('../relay/lan-network.cjs');
// 中转地址两格（配置组）的唯一收敛口径；心跳与线路现场都从这里取。
// 不能叫 `core`：下面 deps 里已经有一个同名注入（配置 store 的旁路依赖），会把它遮住。
const relayCore = require('../relay/core.js');
// 服务商线路清单与配对二维码同源；手机侧那份多带一条命名隧道（见 provider-lines.cjs）。
const { providerLinesOf, mobileProviderLines } = require('../relay/provider-lines.cjs');

const sessions = require('../mobile/sessions.js');
const sessionModelOptions = require('../mobile/session-model-options.js');
const sessionTeam = require('../mobile/session-team.js');
const { currentAgentIdentity } = require('../mobile/agent-identity.js');
const sessionFile = require('../mobile/session-file.js');
// 「这次的产出」：清单补 stat 与勾几份打包（见 mobile/session-artifacts.js）。两条都只读，
// 放行面直接复用 `/session/file` 那份判定 —— 能 stat / 打包的路径与能下载的完全重合。
const sessionArtifacts = require('../mobile/session-artifacts.js');
const sessionLocalImage = require('../mobile/session-local-image.js');
const sessionStep = require('../mobile/session-step.js');
const sessionChanges = require('../mobile/session-changes.js');
const turnStepPages = require('../mobile/turn-step-pages.js');
// 停止后那份「本轮交代」：从这一轮的步骤流折成展示结构（见 mobile/session-stop-summary.js）。
// 只读步骤流、只算纯展示数据，不碰 shell / 系统设置 / 任意文件写。
const sessionStopSummary = require('../mobile/session-stop-summary.js');
// 一整次运行的时间线（`session/run-timeline`）：一轮跑过的每一步，给对话页那条
// 「过程 · 已跑 N 步」的整页版。**只读**：直播副本优先，落定的轮按轮回拉一小窗历史现折
// （见 mobile/run-timeline.js 的文件头，包括截图与标签两格为什么没有生产者）。
const runTimeline = require('../mobile/run-timeline.js');
// 整会话轮次大纲（`session/turn-outline`）：只读宿主的 turnOutline 投影，按轮号分页给手机
// 「轮次导航」整页；搜索也在投影那一份上做，不把几千轮的预览一次搬过网络（见 mobile/turn-outline.js）。
const turnOutline = require('../mobile/turn-outline.js');
// 回答下面那一行「来源」（这一轮读过哪些网页 / 文件 / 查询词）。纯挑选，不带正文，见那个文件头。
const answerSources = require('../mobile/answer-sources.js');
const fileRead = require('../mobile/file-read.js');
const stats = require('../mobile/stats.js');
const agentPresets = require('../mobile/agent-presets.js');
const stream = require('../mobile/stream.js');
const events = require('../mobile/events.js');
// 本机画像：采集 / 归纳 / 开关落盘都在 mobile/device-profile.js，本文件只接线成五条路由。
const deviceProfile = require('../mobile/device-profile.js');
const questions = require('../mobile/questions.js');
const approvals = require('../mobile/approvals.js');
// 官方操作卡应答（见 mobile/action-cards.js）：与提问/审批同一形状，经网关送宿主记账。
const actionCardsHandler = require('../mobile/action-cards.js');
const workspaces = require('../mobile/workspaces.js');
const directoryListing = require('../mobile/directory-listing.js');
const archiveClean = require('../mobile/archive-clean.js');
const sessionLog = require('../mobile/session-log.js');
const hostSettings = require('../mobile/host-settings.js');
const channels = require('../mobile/channels.js');
// 宿主凭据（API Key）三条代理：读「设没设 / 能不能写」、写入、清除，见 mobile/credentials.js。
// 与上面的 channels 一起挂在渠道管理那一组里；名字避开 registerMobileRoutes 里同名形参
// （那是设备凭据库，管的是手机，不是宿主 Key）。
const credentialApi = require('../mobile/credentials.js');
const modelCaps = require('../mobile/model-caps.js');
const deepSeekAccount = require('../mobile/deepseek-account.js');
const skills = require('../mobile/skills.js');
// 技能编辑的写侧（列表 / 读全文 / 新建 / 保存 / 删除 / 回收站），见 mobile/skill-write.js。
// 落点只有「工作区 <projectRoot>/.dsh/skills」与「全局 <dshHome>/skills」两个固定根，
// 不收调用方给的路径，能力面没有「任意文件写」。
const skillWrite = require('../mobile/skill-write.js');
// 「项目写入暂停」的对外开关（见 mobile/project-writes.js）：右栏文件浏览器的工具栏读它 / 切它。
const projectWrites = require('../mobile/project-writes.js');
// 「这台电脑上还连着哪些手机」：只读清单 + 单台吊销，见 mobile/paired-devices.js。
const pairedDevices = require('../mobile/paired-devices.js');
// 「把这一轮的回答落成文件」：带正文落盘，落点与三条写路由同一份允许区，见 mobile/session-write-body.js。
const sessionWriteBody = require('../mobile/session-write-body.js');
const subagents = require('../mobile/subagents.js');
const monitor = require('../mobile/monitor.js');
const references = require('../mobile/references.js');
const schedule = require('../mobile/schedule.js');
// 定时任务的新建 / 编辑 / 暂停 / 恢复 / 立即执行（见 mobile/schedule-edit.js）：宿主
// ScheduleService 本来就有 create/edit/run，只是移动端一直没接 —— 手机上只能看和删。
// 暂停/恢复不是独立动词，就是 edit 的 patch.active=false/true。
const scheduleEdit = require('../mobile/schedule-edit.js');
// 文件的新建 / 删除 / 重命名（见 mobile/file-ops.js）：仍然只在 allowed-zone 里动，
// 符号链接一律拒（不顺着链接删目标）。
const fileOps = require('../mobile/file-ops.js');
// 后台任务的取消（见 mobile/jobs-control.js）：只做 cancel。启动走宿主内部 seam，
// 放开等于移动端能跑任意命令，撞「不暴露 shell」，所以那条恒 501。
const jobsControl = require('../mobile/jobs-control.js');
const plugins = require('../mobile/plugins.js');
const pluginUpdate = require('../mobile/plugin-update.js');
const pluginSelf = require('../mobile/plugin-self.js');
// 宿主下发的设备提示（见 mobile/host-notice.js）：提示文字、按钮名与动作 id 全由宿主管，
// 插件只搬运；宿主没有这个服务时读操作回 null，App 什么都不画。
const hostNotice = require('../mobile/host-notice.js');
const pluginMarket = require('../mobile/plugin-market.js');
// 社区精选清单（见 mobile/plugin-catalog.js）：手机侧「DSH 插件市场」的数据来源，只读外网 JSON。
const pluginCatalog = require('../mobile/plugin-catalog.js');
const { createRelayControlHandlers } = require('../mobile/relay-control.js');
const uploads = require('../mobile/uploads.js');
const inboxClean = require('../mobile/inbox-clean.js');
// 过程播报开关（读 / 写同一条路径，由 req.method 分派）。默认关，见那个文件头。
const narration = require('../mobile/narration.js');
const git = require('../mobile/git.js');
// Forge 评审与官方工作树（见 mobile/forge.js / forge-worktree.js）：固定 Session 绑定动作，
// 权限与 head 校验全在宿主，插件只做收敛与转发，不暴露任意 Git/GraphQL。
const forge = require('../mobile/forge.js');
const forgeWorktree = require('../mobile/forge-worktree.js');
const pairing = require('../mobile/pairing.js');
// 设备批量同步（docs/device-batch-sync.md）：一次性入场券 + 密文收件箱。
const sync = require('../mobile/sync.js');
const { createTransferTickets } = require('../mobile/transfer-tickets.js');
const { createSyncInboxStore } = require('../mobile/sync-inbox-store.js');
const { credentialsEntry } = require('../shared/credentials-entry.js');
// 五类真实操作的记账：包装层只看这五条路径的成功回包，其它一律不碰。
const activity = require('../mobile/activity.cjs');
const { handleCredentialUpgrade } = require('../mobile/credential-upgrade.js');
const { handleSyncIdentity } = require('../mobile/claim-identity.js');
const extensions = require('../mobile/extensions.js');
const extensionData = require('../mobile/extension-data.js');
const extensionDev = require('../mobile/extension-dev.js');
const extensionCatalog = require('../mobile/extension-catalog.js');
const sessionDelivery = require('../mobile/session-delivery.js');
// 「这一代运行时少挂了什么」（见 host-capabilities.cjs）：由 host.js 在启动时落账。
const { readCapabilityReport } = require('../host-capabilities.cjs');
// 语音输入网关（见 mobile/voice/… 与 docs/voice-input-contract.md）：能力表 / 整段 / 流式，
// 外加插件面板「语音」页的本机配置口。实现在 voice/ 里，本文件只把路径接上。
const voice = require('../mobile/voice/routes.js');
// 推送链路只读状态（见 mobile/push-status.js）：诊断入口用，不触发网络或 outbox flush。
const { getPushStatus } = require('../mobile/push-status.js');

const API_VERSION = '1';

/**
 * @param {() => object} deps.getSidecarSnapshot 必须传函数：快照会被整体替换，闭包捕获对象会永远读到旧快照
 * @param {(port: number) => Array<object>} deps.safeLanCandidates / safeIpv6Candidates 两类直连候选
 *   必须分开给：手机拿 IPv6 和中转比快慢，掺进局域网那份会共用失败退避
 * @param {() => number} deps.lanPortInUse 必须用取值器：sidecar 实绑的端口可能与 state 里解析出的不同
 * @param {Function} deps.registerUpgradeRoute 升级路由注册器；与 registerRoute 是两套名字空间，
 *   同一 path 可以都有，但升级路由重复注册会抛错
 * @param {object} deps.preview 预览字节管道自带鉴权与端口边界，不能包在 guarded 里（升级要一次拒绝或握手，不是 JSON）。
 * @param {Function} deps.hostWeb 网页版登录令牌那条（见 mobile/host-web.js）：令牌是凭据，走 route() 即包 guarded。
 */
/**
 * profile 的 `node_modules`：第三方插件自己带的扩展就在那底下（见 mobile/third-party-extensions.js）。
 * 从运行时快照里取，而不是从 `lib/shell/manager.js` 直接 import：那一层是 ESM、只有外壳能装载，
 * 换 OTA 代之后旧引用会指向已经不在盘上的目录。取不到就回 null —— 清单里只剩随本插件发布的那一档，
 * 读不到别人的扩展不算故障。
 */
function profileNodeModulesOf(ctx) {
  try {
    const runtime = typeof ctx?.get === 'function' ? ctx.get('dshMobilePluginRuntime') : null;
    const status = runtime && typeof runtime.status === 'function' ? runtime.status() : null;
    return typeof status?.profileNodeModules === 'string' ? status.profileNodeModules : null;
  } catch {
    return null;
  }
}

/**
 * 手机↔本机流量记账（见 `../relay/traffic-stats.cjs`）：一条移动路由请求进来多少字节、
 * 回出去多少字节，都记到这条连接上。放在这里而不是各条转发路径：中转 / 局域网 / 直连隧道 /
 * 点对点最后都落到同一批移动路由，记一处口径就统一了。只读不改——给 req 挂个旁听、
 * 把 res 的 write/end 包一层照样转发。
 */
const countMobileTraffic = (req, res) => {
  if (req && typeof req.on === 'function') {
    req.on('data', (chunk) => {
      if (chunk && typeof chunk.length === 'number') traffic.noteReceived(chunk.length)
    })
  }
  if (!res || typeof res.write !== 'function' || typeof res.end !== 'function') return
  const originalWrite = res.write.bind(res)
  const originalEnd = res.end.bind(res)
  const note = (chunk) => {
    if (!chunk) return
    if (typeof chunk === 'string') traffic.noteSent(Buffer.byteLength(chunk))
    else if (typeof chunk.length === 'number') traffic.noteSent(chunk.length)
  }
  res.write = (chunk, ...rest) => { note(chunk); return originalWrite(chunk, ...rest) }
  res.end = (chunk, ...rest) => { note(chunk); return originalEnd(chunk, ...rest) }
}

/** 把一条已挂好的移动路由 handler 包上流量记账。原样透传全部实参：宿主按 `(req, res, peer)` 调，
 *  路由层内部约定又是 `(ctx, req, res)`，截成 `(req, res)` 会丢掉 peer，也会把内部的 res 顶掉。 */
const withTraffic = (handler) => {
  const wrapped = async (...args) => {
    countMobileTraffic(args[0], args[1])
    return handler(...args)
  }
  // 测试要能透过记账层认回原 handler：路由「指向哪个实现」的引用相等契约不该被装饰器弄没。
  wrapped.innerHandler = handler
  return wrapped
}

/**
 * 没落盘时回的画像空壳：结构对齐契约的 Profile，`workspaces` / `recentTitles` 必须是数组、
 * `revision` 必须是空串（App 据此知道「电脑还没有画像」，不去读旧缓存）。
 */
const EMPTY_PROFILE = Object.freeze({
  name: '',
  platform: '',
  workspaces: [],
  recentTitles: [],
  note: '',
  updatedAt: 0,
  revision: '',
});

const profileOrEmpty = () => deviceProfile.load() || EMPTY_PROFILE;

/** GET /device-profile：只读当前画像，不触发采集。 */
async function handleDeviceProfile(_ctx, _req, res) {
  sendJson(res, 200, { ok: true, profile: profileOrEmpty() });
}

/** POST /device-profile/refresh：先试一次节流内的重算，再回当前画像。 */
async function handleDeviceProfileRefresh(ctx, _req, res) {
  // 重算失败照旧回已有画像：这条是「给 App 一份最新快照」，不该因为一次采集失败变 500。
  try { await deviceProfile.refreshIfChanged(ctx); } catch { /* 如实回当前画像 */ }
  sendJson(res, 200, { ok: true, profile: profileOrEmpty() });
}

/**
 * POST /device-profile/study body { channelId?, model? }：归纳交给 A 块（电脑代问模型，
 * key 不出电脑）。成功把 note 并进画像、重算 revision 落盘后回最新画像；失败只回错误码。
 */
async function handleDeviceProfileStudy(ctx, req, res) {
  const body = (await readJsonBody(req, 16 * 1024)) || {};
  let result;
  try {
    result = await deviceProfile.summarize(ctx, {
      channelId: typeof body.channelId === 'string' ? body.channelId : undefined,
      model: typeof body.model === 'string' ? body.model : undefined,
    });
  } catch {
    result = { ok: false, errorCode: 'summary-failed' };
  }
  if (!result || !result.ok) {
    sendJson(res, 200, { ok: false, error: { code: (result && result.errorCode) || 'summary-failed' } });
    return;
  }
  const profile = {
    ...profileOrEmpty(),
    note: typeof result.note === 'string' ? result.note : '',
    updatedAt: Date.now(),
  };
  profile.revision = deviceProfile.makeRevision(profile);
  await deviceProfile.save(profile);
  sendJson(res, 200, { ok: true, profile });
}

/**
 * GET 读开关；POST 按 body 里出现的布尔项局部更新后回最终值。
 * 宿主注册器不按方法分派，所以两条收在同一路径上由 req.method 分派（同 /relay/config）。
 */
async function handleLearningSwitches(_ctx, req, res) {
  if (req && req.method === 'POST') {
    const body = (await readJsonBody(req, 16 * 1024)) || {};
    const next = {};
    if (typeof body.passiveEnabled === 'boolean') next.passiveEnabled = body.passiveEnabled;
    if (typeof body.modelEnabled === 'boolean') next.modelEnabled = body.modelEnabled;
    await deviceProfile.setSwitches(next);
  }
  const switches = deviceProfile.getSwitches() || {};
  sendJson(res, 200, { ok: true, passiveEnabled: switches.passiveEnabled, modelEnabled: switches.modelEnabled });
}

/**
 * 一键网络的余额快照：查询要跑本机阿里云 CLI（最坏几秒），手机每次进页面都会读，
 * 所以这里缓存一分钟；失败也缓存半分钟，别让一个坏凭据把每次进页都拖住。
 *
 * 只回余额数字或失败码，不回凭证；写操作仍留在本机 agent 口，不经移动端。
 */
let setupAccountCache = { at: 0, value: null }

/**
 * CLI 调用串行队列。
 *
 * OAuth 的三层令牌每次续期都会轮换，旧令牌当场作废：两个 CLI 进程同时发现 access token
 * 过期、各自去 refresh，后到的那个会拿着已经作废的 refresh token 失败。余额、流量、权限
 * 这几处都会拉起 CLI，页面又常常并行请求，所以共用一条队列，续期只让第一个进程做。
 */
const setupCliState = globalThis.__dshSetupCliState || (globalThis.__dshSetupCliState = { chain: Promise.resolve() })

function serializedCli(task) {
  const run = setupCliState.chain.then(task, task)
  setupCliState.chain = run.then(() => {}, () => {})
  return run
}

/**
 * OAuth 保活。
 *
 * refresh token 只在 access token 过期、真正跑一次 CLI 时才会被用掉并轮换；用户长期
 * 不碰流量/余额，链条就会一直闲到过期。这里每六小时做一次最便宜的已鉴权调用
 * （`sts GetCallerIdentity`），该续的时候让 CLI 续掉，别让 refresh token 闲置过期。
 *
 * 只在电脑还开着 DSH 时跑；DSH 关超过 refresh token 的有效期，还是得重新授权。
 * 计时器挂在 globalThis 上：换代重载时清掉旧的，避免两代各跑一条。
 */
const AUTH_KEEPALIVE_MS = 6 * 60 * 60_000

async function runAuthKeepAlive() {
  await serializedCli(async () => {
    try {
      const { execFile } = require('node:child_process')
      const { aliyunBin } = require('../agent/aliyun-bin.js')
      await new Promise((resolve, reject) => {
        execFile(aliyunBin(), ['sts', 'GetCallerIdentity', '--profile', 'opc-test'],
          { encoding: 'utf8', timeout: 20_000, maxBuffer: 1024 * 1024 }, (error, out, err) => {
            if (!error) { resolve(out); return }
            reject(new Error(String(err || error.message || error)))
          })
      })
    } catch { /* 没装 CLI / 没授权 / 网络不通：静默等下一轮，页面查询会给出具体状态 */ }
  })
}

function startAuthKeepAlive() {
  const previous = globalThis.__dshSetupAuthKeepAlive
  if (previous && typeof previous.stop === 'function') previous.stop()
  const first = setTimeout(() => { void runAuthKeepAlive() }, 60_000)
  const timer = setInterval(() => { void runAuthKeepAlive() }, AUTH_KEEPALIVE_MS)
  if (typeof first.unref === 'function') first.unref()
  if (typeof timer.unref === 'function') timer.unref()
  globalThis.__dshSetupAuthKeepAlive = {
    stop: () => { clearTimeout(first); clearInterval(timer); },
  }
}

async function setupAccountSnapshot() {
  const cached = setupAccountCache.value
  if (cached && Date.now() - setupAccountCache.at < (cached.code ? 30_000 : 60_000)) return cached
  const value = await serializedCli(async () => {
    try {
      const { callerIdentity, availableBalance } = require('../agent/setup-billing.js')
      // 顺序执行：第一条命令可能触发令牌续期，第二条直接用续好的凭证，避免并发续期互相作废。
      const identity = await callerIdentity()
      const money = await availableBalance()
      return {
        accountId: identity.ok ? identity.accountId || null : null,
        balance: money.code ? null : money.balance,
        currency: money.code ? null : 'CNY',
        code: money.code || (identity.ok ? null : identity.code) || null,
      }
    } catch {
      return { accountId: null, balance: null, currency: null, code: 'network' }
    }
  })
  setupAccountCache = { at: Date.now(), value }
  return value
}

/**
 * CDT 公网流量的免费额度：中国大陆一个池 20 GiB / 月，非中国大陆（含香港）一个池
 * 200 GiB / 月，两池不合并。额度是阿里云的产品规则，不是用户配置。
 */
const CDT_FREE_BYTES = { cn: 20 * 1024 ** 3, intl: 200 * 1024 ** 3 }
let setupTrafficCache = { at: 0, value: null }

/** 按 BusinessRegionId 分池：cn- 开头且不是 cn-hongkong 算中国大陆，其余算非中国大陆。 */
function cdtPoolOf(region) {
  const value = String(region || '')
  return value.startsWith('cn-') && value !== 'cn-hongkong' ? 'cn' : 'intl'
}

/**
 * 查本月 CDT 公网流量。
 *
 * CDT 还没进 CLI 的产品表，但固定 endpoint + `--version` 可以走通用 RPC；这和权限自检里
 * 那条 `GetCdtInternetServiceStatus` 是同一条路，用的是 OAuth 授权后 CLI 自己维护的临时凭证，
 * 不需要子账号、不需要再验一次。Traffic 单位是字节。
 */
async function setupTrafficSnapshot() {
  const cached = setupTrafficCache.value
  if (cached && Date.now() - setupTrafficCache.at < (cached.ok ? 10 * 60_000 : 2 * 60_000)) return cached
  const value = await serializedCli(async () => {
    try {
      const { execFile } = require('node:child_process')
      const { aliyunBin } = require('../agent/aliyun-bin.js')
      const stdout = await new Promise((resolve, reject) => {
        execFile(aliyunBin(), [
          '--force', '--endpoint', 'cdt.aliyuncs.com', '--version', '2021-08-13', 'cdt',
          'ListCdtInternetTraffic', '--profile', 'opc-test',
        ], { encoding: 'utf8', timeout: 15_000, maxBuffer: 4 * 1024 * 1024 }, (error, out, err) => {
          if (!error) { resolve(out); return }
          reject(new Error(String(err || error.message || error)))
        })
      })
      const payload = JSON.parse(stdout)
      const used = { cn: 0, intl: 0 }
      const regions = []
      for (const item of Array.isArray(payload?.TrafficDetails) ? payload.TrafficDetails : []) {
        const region = String(item?.BusinessRegionId || '')
        const bytes = Number(item?.Traffic) || 0
        if (!region || bytes < 0) continue
        const pool = cdtPoolOf(region)
        used[pool] += bytes
        regions.push({ region, bytes, pool })
      }
      const pools = Object.keys(CDT_FREE_BYTES).map((id) => {
        const quota = CDT_FREE_BYTES[id]
        const usedBytes = used[id]
        const remaining = Math.max(0, quota - usedBytes)
        return {
          id,
          quotaBytes: quota,
          usedBytes,
          remainingBytes: remaining,
          percent: quota > 0 ? Math.min(1, usedBytes / quota) : 0,
        }
      })
      return { ok: true, updatedAt: Date.now(), pools, regions }
    } catch (error) {
      const text = String(error?.message || error)
      const code = /ENOENT|not found|not recognized|未安装/i.test(text) ? 'cli-missing'
        : /Forbidden|NoPermission|not authorized|AccessDenied/i.test(text) ? 'denied'
          : 'network'
      return { ok: false, updatedAt: Date.now(), code }
    }
  })
  setupTrafficCache = { at: Date.now(), value }
  return value
}

/**
 * 手机「网络搭建」选好的套餐：只收这几个字段，值都先收敛再写。
 * 带宽按流量计费的 EIP 上限 200 Mbps，和 App 的滑杆同一个上限。
 */
function networkPlanOf(body) {
  const region = typeof body?.region === 'string' ? body.region.trim() : ''
  const scope = body?.scope === 'intl' || body?.scope === 'oversea' ? 'oversea' : 'cn'
  const billing = body?.billing === 'usage' ? 'payg' : 'prepaid'
  const term = ['1m', '1y', '2y', '3y', '5y'].includes(body?.term) ? body.term : '5y'
  const bandwidth = Number(body?.bandwidth)
  if (!/^[a-z0-9-]{2,40}$/.test(region)) return { error: { code: 'bad-region' } }
  if (!Number.isFinite(bandwidth) || bandwidth < 1 || bandwidth > 200) {
    return {
      error: {
        code: 'bad-bandwidth',
        message: '按流量计费的 EIP 带宽最多 200 Mbps，请把带宽调到 200 以内。',
      },
    }
  }
  return { plan: { region, scope, billing, term, bandwidth } }
}

/**
 * 把套餐写进本机 setup 状态。带 sessionId 才算这一轮已经交给 AI（step 8 / appStep 6）；
 * 只预写套餐时不动步数与 done，否则 launch 失败会留下一个「已交接」却没有对话的假状态。
 */
function writeNetworkPlan(plan, sessionId) {
  const setupState = require('../agent/setup-state.js')
  const saved = setupState.readState()
  const next = { ...saved, region: plan.region, scope: plan.scope, billing: plan.billing, term: plan.term }
  // EIP 申请下来后实际开出的带宽由部署脚本写回（账号开不出时会降档），
  // 手机重来时不能拿这次选的旧值把它盖回去；还没申请时才由这里写入。
  if (!saved.allocationId) next.bandwidth = plan.bandwidth
  if (sessionId) {
    delete next.notice
    delete next.noticeAt
    next.step = 8
    next.appStep = 6
    next.done = false
    next.sessionId = sessionId
  }
  next.updatedAt = Date.now()
  setupState.writeState(next)
  return next
}

function registerMobileRoutes(deps) {
  const { registerRoute: registerRouteRaw, registerUpgradeRoute: registerUpgradeRouteRaw, tailcat, p2p, guarded, state, getControl, getPush, hostMetadata, getSidecarSnapshot, safeLanCandidates, safeIpv6Candidates, lanPortInUse, mux = { handleUpgrade: () => {} }, preview, core, pairingApproval, rotatePairing, getHistoryKey, credentials, dropDeviceStreams, getVoiceContext, pushStatus } = deps;
  /**
   * 移动端路由对**宿主层**要匿名：安全由 `guarded` 里的设备凭据校验负责，不能指望桌面会话。
   * 新版宿主把未声明 `auth` 的路由按 `required` 处理，手机没有桌面 peer，就会在网关层被判
   * 403/401，根本进不到 token 守卫。这里统一给移动路由补 `auth: 'anonymous'`；控制面
   * `/api/relay/*` 不经过本函数，仍保持要求桌面会话。例外是旁车调用的四条内部回调路由
   * （`/api/relay/internal/*`），它们同样要声明 `auth: 'anonymous'`，身份由 sidecarToken 校验，
   * 见 control-plane.js。
   */
  const anonymousRoute = (route) => (route && route.auth === undefined ? { ...route, auth: 'anonymous' } : route)
  const registerRoute = (route) => registerRouteRaw(anonymousRoute(route && typeof route.handler === 'function' ? { ...route, handler: withTraffic(route.handler) } : route))
  const registerUpgradeRoute = typeof registerUpgradeRouteRaw === 'function'
    ? (route) => registerUpgradeRouteRaw(anonymousRoute(route))
    : registerUpgradeRouteRaw
  const currentRelayUrl = () => {
    const tunnel = getSidecarSnapshot?.()?.tunnel
    return state.enabled && tunnel?.state === 'connected' ? tunnel.relayUrl || tunnel.route?.url || null : null
  }
  const route = (path, handler) => registerRoute({ kind: 'exact', path, handler: guarded(activity.withInteractionNote(path, handler)) })
  // 只能 POST 的写路由：路由注册器不分方法，若不挡，GET 带查询串也能进写 handler
  // （Forge 的读体会回落到查询串），等于给了个可被链接/预取误触的写入口。
  const postOnly = (handler) => (ctx, req, res) => (req.method === 'POST'
    ? handler(ctx, req, res)
    : sendJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: '这条要 POST' } }))
  // 中转配置那一组要**装配期已有的实例**（config store、sidecar 生命周期），不能靠模块级
  // 单例去拿：同一进程里两份 relay.json 的真值只会打架。所以这里按装配层给的依赖建一次。
  const relayControl = createRelayControlHandlers(deps.relayControl || {})

  /**
   * 配置里那一组中转地址 + 远程开关：心跳与 `/connection-info` 共用这一份。
   *
   * 两格都必须与「当前隧道连到哪」（`relayUrl` / `relayUrls`）分开报：只看运行线路的话，
   * 清空配置后旧隧道还没断干净的那几秒会把老地址再报一次，手机照着重写回去，表现就是
   * 「清掉又回来」。两处各拼一遍则迟早分叉 —— 只走公网那一档只问 `/connection-info`。
   */
  const relayConfigOf = () => ({
    relayConfigUrls: relayCore.relayAddressesOf(state).relayUrls,
    remoteEnabled: Boolean(state.enabled),
  })

  /** 设备反向 client 公钥（`nodekey:…`，非秘密）；形状不对一律不回，绝不把私钥或 tc… 塞进白名单。 */
  const REVERSE_CLIENT_KEY = /^nodekey:[0-9a-f]{64}$/;
  const reversePublicKeyOf = live => {
    const raw = typeof live.clientPublicKey === 'string' ? live.clientPublicKey
      : typeof live.publicKey === 'string' ? live.publicKey : '';
    return REVERSE_CLIENT_KEY.test(raw) ? raw : '';
  };

  /**
   * 心跳里的反向 Tailcat 事实：只在已鉴权设备通道里回属主可见的非秘密状态，形状与契约 §4 及
   * App 侧 `hostReverseTailcat`（types/common.ts）一致。
   * `tc…` 地址与私钥是 bearer 密钥材料，按契约绝不返回（也不进日志与诊断）。
   * 门面没挂这块（老装配 / 未加载 reverse.cjs）时回 null，手机当「没有这条线路」。
   */
  const reverseSnapshotOf = deviceId => {
    if (!tailcat || typeof tailcat.reverseStatus !== 'function') return null
    const live = tailcat.reverseStatus()
    if (!live || typeof live !== 'object') return null
    // MVP 一台手机只服务一台设备：非属主设备看不到这一格，避免串线或误清本机反向身份。
    if (typeof live.deviceId === 'string' && live.deviceId && live.deviceId !== deviceId) return undefined
    const publicKey = reversePublicKeyOf(live)
    const allowed = Array.isArray(live.allowedClients)
      ? live.allowedClients.filter(key => REVERSE_CLIENT_KEY.test(key)) : []
    return {
      enabled: Boolean(live.enabled),
      state: typeof live.state === 'string' ? live.state : 'stopped',
      error: typeof live.error === 'string' ? live.error : '',
      path: typeof live.path === 'string' ? live.path : 'unknown',
      ...(typeof live.epoch === 'string' && live.epoch ? { epoch: live.epoch } : {}),
      ...(publicKey ? {
        clientPublicKey: publicKey,
        allowedClients: allowed.length ? allowed : [publicKey],
      } : {}),
      ...(typeof live.relay === 'string' && /^[A-Za-z0-9_-]{0,32}$/.test(live.relay) && live.relay ? { relay: live.relay } : {}),
    }
  }

  /**
   * 事件流快照的稳定字段：`tc…` 地址是 bearer 密钥材料，不放进推流快照。
   * 属主过滤与心跳同口径：交接后只有属主设备收得到这一格，非属主回 `null`。
   */
  const reverseRouteStateOf = deviceId => {
    if (!tailcat || typeof tailcat.reverseStatus !== 'function') return null
    const live = tailcat.reverseStatus()
    if (!live || typeof live !== 'object') return null
    if (typeof live.deviceId === 'string' && live.deviceId && live.deviceId !== deviceId) return null
    const publicKey = reversePublicKeyOf(live)
    return {
      enabled: Boolean(live.enabled),
      state: typeof live.state === 'string' ? live.state : 'stopped',
      error: typeof live.error === 'string' ? live.error : '',
      path: typeof live.path === 'string' ? live.path : 'unknown',
      epoch: typeof live.epoch === 'string' ? live.epoch : '',
      ...(publicKey ? { clientPublicKey: publicKey } : {}),
      ...(typeof live.relay === 'string' && /^[A-Za-z0-9_-]{0,32}$/.test(live.relay) && live.relay ? { relay: live.relay } : {}),
    }
  }

  /**
   * 这台电脑让手机拨的几条地址（配置视图）：局域网候选 / 手填直连 / IPv6 / TCP 目标。
   *
   * 心跳与 `/connection-info` 共用这一份。两处各拼一遍的话，改一处忘一处就是
   * 「局域网里能拿到新地址、只走公网那一档拿不到」这种分叉 —— 而后者恰恰是这几格
   * 唯一还能被问到的场景。
   */
  const addressConfigOf = () => {
    const port = typeof lanPortInUse === 'function' ? lanPortInUse() : state.lanPort
    // 用户选过的「手机优先用这条」只挪顺序；手填的直连/IPv6 缀在最后当兜底。
    const lan = state.lanEnabled && port > 0
      ? withManualIpv4Candidate(withManualCandidate(orderCandidates(safeLanCandidates(port), state.preferredLanAddress), state.manualLanUrl), state.manualIpv4Url)
      : []
    // IPv6 单独一份、不参与局域网排序：它和中转谁快只有手机实测得出。局域网关掉不影响它。
    const ipv6 = port > 0 ? withManualIpv6Candidate(safeIpv6Candidates(port), state.manualIpv6Url) : []
    // 手填的直连地址单独一格：与局域网是两种地址，手机据此落「直连」栏。
    const direct = state.lanEnabled && port > 0 ? (manualCandidate(state.manualLanUrl)?.url || '') : ''
    return { lan, ipv6, direct, tcp: tcpDirectTarget(state.manualTcpUrl) }
  }

  // 设备批量同步的两份状态：一次性券表只活在内存（进程重启即清），收件箱按实例落 `$DSH_HOME`。
  // 页面能挂几次本函数就建几份；配对那条要用同一份券表，所以在这里建好、同时交给下面两处。
  const transferTickets = createTransferTickets()
  const syncInboxStore = createSyncInboxStore()
  const syncHandlers = sync.createSyncHandlers({
    state,
    ticketStore: transferTickets,
    inboxStore: syncInboxStore,
    safeLanCandidates,
    safeIpv6Candidates,
    lanPortInUse,
    // 面板那条回包用的是 pairingApproval.hostPlatform().platform（见 pairing.js），这里同源。
    hostPlatform: () => (pairingApproval && typeof pairingApproval.hostPlatform === 'function'
      ? pairingApproval.hostPlatform().platform
      : process.platform),
    log: (...args) => console.warn('[dsh-mobile-plugin] [sync]', ...args),
  })

  registerRoute({ kind: 'exact', path: '/api/mobile/v1/status', handler: guarded(async (ctx, req, res) => {
    // 内存 `state` 是本进程唯一真值：旧实现这里重新读盘，同一份状态于是有两个来源，
    // 控制面改完内存立刻返回，而移动端读到的还是上次落盘的内容。
    //
    // `relayUrl` 挂在这条上，因为它每台设备每 30 秒必发一发（判断设备在不在线的心跳）：
    // 用户改了中转地址后手机手上还攥着旧地址，旧中转只会回「那台不在线」，它能学到新地址的
    // 唯一机会是趁还连得上宿主时。`/connection-info` 也有这个字段，但「只走公网」那一档
    // 从不问那条，所以这条是这类用户唯一的恢复路径。`enabled` 关掉时给 null，与「地址是空的」区分开。
    // 每次现算：`state` 就地改，注册那一刻算的会永远停在旧地址上；未注册的配置候选留给宿主切换。
    const relayUrl = currentRelayUrl()
    const relayUrls = relayUrl ? [relayUrl] : []
    const reverseTailcat = reverseSnapshotOf(req.__dshRecord && req.__dshRecord.deviceId)
    // 局域网 / 直连 / IPv6 / TCP 的配置视图：与中转同一发心跳下发，只走公网那一档也能收到。
    // 这一格出现就代表「电脑把这几条配置报全了」：空数组 / 空串是明确的清空，老宿主整格不出现。
    const addressConfig = addressConfigOf()
    const teamAvailable = sessionTeam.hasAgentTeams(ctx)
    const agent = currentAgentIdentity(deps, teamAvailable)
    sendJson(res, 200, {
      ok: true,
      apiVersion: API_VERSION,
      instanceId: state.instanceId || null,
      name: state.name || null,
      ...relayConfigOf(),
      // 两格只报当前线路，离线时为 null / []，手机不竞争尚未注册的节点。
      relayUrl,
      relayUrls,
      addressConfig,
      // 总控登记：入口 + 这枚设备令牌与读令牌。App 拿它在总控登记推送令牌（`POST /push/token`），
      // 宿主连上总控之前为 `null`，手机保持原值、安静跳过。
      control: typeof getControl === 'function' ? getControl() : null,
      // 独立推送服务：入口 + 登记令牌。配了它 App 就换成那个服务登记（比 `control` 优先），
      // 没配就是 `null`，手机保持原值、继续走 `control` 那条老路。
      push: typeof getPush === 'function' ? getPush() : null,
      ...hostMetadata(),
      // 当前连的是哪家 Agent + 它有没有 DSH 团队能力；老宿主整格不出现，App 按旧行为显示。
      ...(agent ? { agent } : {}),
      // 「中转有没有校验隧道注册密钥」：与 `/api/relay/status` 同源，只加字段。
      tunnelGuard: (() => {
        const value = getSidecarSnapshot?.()?.tunnel?.tunnelGuard
        return value === 'enforced' || value === 'open' ? value : 'unknown'
      })(),
      // 点对点隧道这一格。
      //
      // **这是 App 知道「这台电脑上这条通道到底有没有」的唯一来源**：早先它没挂在这条心跳上，
      // 手机每 30 秒问一次、每次都只拿到上面那几格，于是「选择线路」里只能显示「未配置」、
      // 状态一句也同步不过来 —— 而电脑面板那边明明已经显示「等待手机接入」了。两边说的
      // 是同一件事，一边有数据一边没有，就是这里漏了一格。
      //
      // 形状与 `/api/relay/status` 的 `p2p` 完全一致（同一个 `getP2P()`），手机按该口的
      // `available / enabled / ready / started / path` 说话，不自己猜。
      p2p: p2p && typeof p2p.status === 'function' ? p2p.status() : null,
      // 「Cloudflare 兜底隧道」这一格。形状照上面 p2p 那条先例：直接取 runner 的 `status()`
      // （`{available,running,pid,url,error,startedAt,starting,retrying,waitingForPort,enabled}`），
      // 手机按该口说话、不自己猜。它是独立线路自己的状态，和 p2p / 中转互不覆盖；宿主没接这一
      // 块（老装配 / 运行时没起）时为 null，手机当「没有这条线路」处理。
      cloudflare: deps.cloudflare && typeof deps.cloudflare.status === 'function' ? deps.cloudflare.status() : null,
      // 反向 Tailcat 实验通道（默认关闭）：只回属主设备，且绝不回手机 tc… 地址。
      ...(reverseTailcat !== undefined ? { reverseTailcat } : {}),
      // 通用线路清单（ZeroNews 等第三方线路）：心跳每轮都带，手机据此把线路落进会话、进自动档候选。
      // 与配对二维码同源，另补命名隧道（手机侧专属；二维码与远程桌面各自单独带 Cloudflare）。
      // 空表 = 电脑上一条都没接。
      customRoutes: mobileProviderLines(state),
      // 这一代运行时少挂了什么（见 lib/host-capabilities.cjs）。
      //
      // 这一格存在的理由，是那类故障的形状：宿主起来、手机连上、会话能开，唯独某个工具
      // 不见了；模型只会说「这个工具不可用」，而宿主没有任何一处主动说过话。以前它只写在
      // 宿主 stderr 里——用户不会去翻，翻到了也未必看得懂「没解析到同代的一份」。
      //
      // `null` 表示**这一次启动没跑过本插件的对齐**（桌面 profile 走官方 `dsh web`，
      // 不经 host.js）；`{ missing: [] }` 表示查过、什么都没少。两者不能混成一个空数组：
      // 「没检查」和「检查了没问题」在界面上是两个意思。
      capabilities: readCapabilityReport(),
      // 这台电脑装没装「智能体团队」。新版 App 的团队开关默认就画出来，不再问这一格；
      // 留着是给还没升级的旧版 App —— 那一版的新对话页只能靠它知道这一行画不画，没有它
      // 开关就凭空消失、进了会话才冒出来。
      teamAvailable: teamAvailable,
      // 0.4.0-alpha.2 起新根会话会继承宿主的团队默认开关；心跳把当前值带下来，
      // 新对话页按它显示、显式关掉时也要补写。老宿主不报时是 null，手机按默认关处理。
      teamDefaultEnabled: sessionTeam.defaultEnabledOf(ctx),
      // 子代理投递能力（图片 / Queue / Steer）与 Forge 面板能力：老宿主不报时为 null / 不可用，
      // App 据此决定那几项功能画不画，而不是靠版本号猜。
      subagentCapabilities: subagents.subagentCapabilities(ctx),
      forgeCapabilities: forgeWorktree.capabilitiesOf(ctx),
      // 这台设备**出示的那枚凭据**还能用多久（授权于 / 最近一次续期 / 一直没连会在哪天失效）。
      //
      // 必须按出示的凭据现算：续期是宿主把记录上的到期时刻往后推，手机上那份
      // `credentialExpiresAt` 只在配对 / 升级时写过一次，靠它永远读不出「最近续过没有」。
      // 查不到记录（升级前的无状态通行证）就是 null，手机那边退回会话里存的那一格。
      credential: pairedDevices.credentialTimingFor(credentials, state.instanceId || '', req),
    })
  }) })
  /**
   * 一键网络的只读事实：这台电脑的搭建状态 + 当前 FRP 线路。
   *
   * 手机「网络搭建」页用它画线路与服务器卡片。只读、不写、不接受任何参数；搭建动作仍走
   * 本机 agent 口（页面与 AI 用），移动端不开放写入口。
   */
  route('/api/mobile/v1/network-setup', async (_ctx, _req, res) => {
    const setup = require('../agent/setup-state.js').readState()
    if (setup.configError) { sendJson(res, 503, { ok: false, error: { code: 'setup-state-unavailable' } }); return }
    const pick = (key) => (setup && setup[key] !== undefined && setup[key] !== null ? setup[key] : null)
    const frp = providerLinesOf(state).find((line) => line.name === 'FRP') || null
    sendJson(res, 200, {
      ok: true,
      setup: {
        step: pick('step'),
        appStep: pick('appStep'),
        scope: pick('scope'),
        billing: pick('billing'),
        region: pick('region'),
        serverIp: pick('serverIp'),
        frpPorts: Array.isArray(setup && setup.frpPorts) ? setup.frpPorts : [],
        bandwidth: pick('bandwidth'),
        term: pick('term'),
        sessionId: pick('sessionId'),
        done: pick('done') === true,
        createdAt: pick('instanceCreatedAt'),
        updatedAt: pick('updatedAt'),
      },
      route: frp,
    })
  })

  /** 一键网络的主账号余额：慢查询在电脑上跑，回包只带数字或失败码。 */
  route('/api/mobile/v1/network-account', async (_ctx, _req, res) => {
    const account = await setupAccountSnapshot()
    sendJson(res, 200, { ok: true, ...account })
  })

  /**
   * 一键网络的本月 CDT 公网流量：按中国大陆 / 非中国大陆两个免费池各回已用与剩余。
   * 只读；查询跑在本机 CLI 上，结果在电脑上缓存十分钟（CDT 统计本身也不是实时的）。
   */
  route('/api/mobile/v1/network-traffic', async (_ctx, _req, res) => {
    const snapshot = await setupTrafficSnapshot()
    sendJson(res, 200, snapshot)
  })

  /**
   * 一键网络的主账号授权：把本机 CLI 的浏览器授权状态交给手机。
   *
   * 手机拿 `signInUrl` 在自己的浏览器里登录并同意，再把它拿到的那条 127.0.0.1:12345
   * 回调地址交回来（`action: callback`），由电脑请求本机 CLI 的授权回调；授权码不进状态、
   * 不进日志。只对已配对设备开放，和搭建状态同级。
   */
  route('/api/mobile/v1/network-oauth', async (_ctx, req, res) => {
    const oauth = require('../agent/aliyun-oauth.js')
    if (req.method === 'GET') {
      sendJson(res, 200, { ok: true, state: oauth.staleIfNeeded() })
      return
    }
    if (req.method !== 'POST') { sendJson(res, 405, { ok: false }); return }
    const body = await readJsonBody(req, 16 * 1024)
    if (body === null) {
      sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '请求体不是合法 JSON' } })
      return
    }
    const action = typeof body?.action === 'string' ? body.action : ''
    if (action === 'cancel' || action === 'reset') {
      sendJson(res, 200, { ok: true, state: oauth.cancel() })
      return
    }
    if (action === 'callback') {
      const result = await oauth.submitCallback(body?.callbackUrl || body?.url)
      if (!result.ok) {
        sendJson(res, 400, { ok: false, error: { code: 'bad-callback', message: result.message }, state: result.state })
        return
      }
      sendJson(res, 200, { ok: true, state: result.state })
      return
    }
    if (action && action !== 'start') {
      sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '不认识的 action' } })
      return
    }
    try {
      // 手机自己会打开授权页，电脑上不再弹浏览器；--no-browser 的 CLI 只把链接给出来，
      // 回调由手机截住后交回，这里直接喂给 CLI 的 stdin。
      sendJson(res, 200, { ok: true, state: await oauth.start({ noBrowser: true }) })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: { code: 'start-failed', message: String(error?.message || error) } })
    }
  })

  /**
   * 一键网络的只读权限自检：逐个产品发一条只读请求，把失败码交回手机。
   *
   * 只读、不下单、不改资源；手机据此只拦真正会让部署失败的项（OSS 没开通），CDT 没升级
   * 只提醒不拦（不升级也能开机器，只是流量按量计费）。
   */
  route('/api/mobile/v1/network-permissions', async (_ctx, req, res) => {
    const { CHECKS, runAllChecks } = require('../agent/setup-permissions.js')
    const params = new URL(req.url || '/', 'http://127.0.0.1').searchParams
    const raw = params.get('region') || ''
    const region = /^[a-z0-9-]{2,40}$/.test(raw) ? raw : 'cn-chengdu'
    // 只重查失败的这一项时带上 ids；不认识的 id 直接丢掉，别拿任意字符串去跑。
    const ids = (params.get('ids') || '').split(',').map((id) => id.trim()).filter((id) => CHECKS.some((check) => check.id === id))
    try {
      const checks = await runAllChecks(region, ids)
      // ok 只表示这次自检跑完了：哪一项没通过由 checks[].ok/code 交回手机。
      // 把「有红项」塞进信封 ok 会让手机把整份清单当成请求失败，连去开通 / 重新授权入口都没有。
      sendJson(res, 200, { ok: true, region, checks })
    } catch (error) {
      sendJson(res, 500, { ok: false, region, checks: [], error: { code: 'check-failed', message: String(error?.message || error) } })
    }
  })

  /**
   * 一键网络的地域与价格：电脑用同一份 CLI 凭证查库存和五档包年包月价、抢占式小时价。
   * 只读；手机拿到的就是真实能开、能算钱的结果。
   */
  route('/api/mobile/v1/network-regions', async (_ctx, _req, res) => {
    const { queryRegions } = require('../agent/setup-regions.js')
    try {
      sendJson(res, 200, await queryRegions())
    } catch (error) {
      sendJson(res, 500, {
        ok: false,
        error: String(error?.message || error),
        cn: { PrePaid: [], PostPaid: [] },
        oversea: { PrePaid: [], PostPaid: [] },
      })
    }
  })

  /**
   * 手机选好的套餐写回本机搭建状态：地域、线路、计费、时长、带宽与刚建的会话号。
   *
   * 只接固定白名单字段，值都做过形状校验；写的是同一份 `mobile-setup-state.json`，
   * 电脑上的脚本与盯流程 AI 读到的就是这套参数。只有带上会话号才算交给 AI（step 8 /
   * appStep 6）；不带会话号只预写套餐，不动步数，免得建会话失败后留下假交接态。
   */
  route('/api/mobile/v1/network-plan', async (_ctx, req, res) => {
    if (req.method !== 'POST') { sendJson(res, 405, { ok: false }); return }
    const body = await readJsonBody(req, 16 * 1024)
    if (!body || typeof body !== 'object') { sendJson(res, 400, { ok: false }); return }
    const parsed = networkPlanOf(body)
    if (!parsed.plan) { sendJson(res, 400, { ok: false, error: parsed.error }); return }
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim().slice(0, 200) : ''
    try {
      sendJson(res, 200, { ok: true, state: writeNetworkPlan(parsed.plan, sessionId) })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: { code: 'write-failed', message: String(error?.message || error) } })
    }
  })

  /**
   * 手机走到的步骤（0..6）：退出再进来接着走，不从头开始。
   *
   * 只写这一个整数，不碰部署参数；真实部署状态仍由电脑上的脚本与 AI 维护。
   */
  route('/api/mobile/v1/network-progress', async (_ctx, req, res) => {
    if (req.method !== 'POST') { sendJson(res, 405, { ok: false }); return }
    const body = await readJsonBody(req, 4 * 1024)
    const step = Number(body?.step)
    if (!Number.isInteger(step) || step < 0 || step > 6) {
      sendJson(res, 400, { ok: false, error: { code: 'bad-step' } })
      return
    }
    try {
      const state = require('../agent/setup-state.js')
      state.writeState({ ...state.readState(), appStep: step })
      sendJson(res, 200, { ok: true, appStep: step })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: { code: 'write-failed', message: String(error?.message || error) } })
    }
  })

  /**
   * 从手机开一条「网络搭建」对话：建会话、按选的工作区与模型发第一句。
   *
   * 复用面板的 ai-launch：它会把 dsh-mobile-kb 的正文一起塞进这条消息，AI 在会话里
   * 不用再找技能。只接白名单参数，prompt 上限由 ai-launch 自己校验。可选 `plan` 是
   * 用户选好的套餐：建会话成功后由这里一并写回 setup 状态与 sessionId。
   */
  let networkPlanLaunch = null
  route('/api/mobile/v1/network-launch', async (ctx, req, res) => {
    if (req.method !== 'POST') { sendJson(res, 405, { ok: false }); return }
    const body = await readJsonBody(req, 64 * 1024)
    if (!body || typeof body !== 'object') { sendJson(res, 400, { ok: false }); return }
    // 套餐随建会话一起带上：建会话成功后才把 step 8 / appStep 6 / sessionId 落盘。
    // 分成两个请求时中间断了会留下「已交给 AI 但没有对话」的死状态。
    let plan = null
    if (body.plan !== undefined) {
      const parsed = networkPlanOf(body.plan)
      if (!parsed.plan) { sendJson(res, 400, { ok: false, error: parsed.error }); return }
      plan = parsed.plan
    }
    // 建会话不是幂等写：弱网超时后用户再点一次，重放同一个 x-dsh-request-id 拿回同一条会话，
    // 而不是再开一条搭建对话。
    const { withIdempotency, requestIdOf } = require('../mobile/idempotency.js')
    const { canonicalDeviceKey } = require('../mobile/session-cache.js')
    const launch = async () => {
      const setupState = require('../agent/setup-state.js')
      try {
        const saved = setupState.readState()
        if (saved.configError) return { status: 503, body: { ok: false, error: { code: 'setup-state-unavailable' } } }
        const sessionId = typeof saved.sessionId === 'string' ? saved.sessionId.trim() : ''
        if (sessionId) return { status: 200, body: { ok: true, sessionId } }
        if (saved.done === true || saved.step >= 8) return { status: 409, body: { ok: false, error: { code: 'setup-already-started' } } }
        if (plan) writeNetworkPlan(plan, '')
      } catch (error) {
        return { status: 500, body: { ok: false, error: { code: 'write-failed', message: String(error?.message || error) } } }
      }
      const { launchAiDiagnosis } = require('../ai-diagnosis.js')
      const result = await launchAiDiagnosis(ctx, body)
      if (result.ok && result.sessionId) {
        try {
          if (plan) writeNetworkPlan(plan, result.sessionId)
          // 老手机另行提交套餐与进度；先记住已经开跑的会话，以便它丢回执后原地接续。
          else setupState.writeState({ ...setupState.readState(), sessionId: result.sessionId })
        } catch (error) {
          // 会话已经开跑，仍让手机能进对话；状态落盘失败只记在服务端日志里。
          try { ctx?.logger?.warn?.('network-launch: 搭建状态写入失败', error) } catch { /* 日志失败不影响回包 */ }
        }
      }
      return { status: result.ok ? 200 : 400, body: result }
    }
    const outcome = await withIdempotency(ctx, canonicalDeviceKey(req), requestIdOf(req, body), () => {
      // 预读与点击可以交错，两台已授权手机也可能各带自己的请求号同时抵达。
      if (!networkPlanLaunch) networkPlanLaunch = launch().finally(() => { networkPlanLaunch = null })
      return networkPlanLaunch
    })
    sendJson(res, outcome.status, outcome.body)
  })

  /**
   * 一键网络的本机准备：CLI 与系统镜像在后台预取，授权页据此显示进度。
   * POST 只是重试，不触发部署。
   */
  route('/api/mobile/v1/network-prepare', async (_ctx, req, res) => {
    const prepare = require('../agent/setup-prepare.js')
    if (req.method === 'POST') void prepare.startPrepare()
    sendJson(res, 200, { ok: true, state: prepare.prepareState() })
  })

  /**
   * 登录态采集：把手机内部浏览器在阿里云页面上的导航与页面特征落到本机一个固定日志里。
   *
   * 只记域名、路径、查询参数名与 cookie 名，不记任何值（授权码、令牌都不进来）。用来确定
   * 「登录成功」到底该看哪个信号；定位完就可以删掉这条路由与调用。
   */
  route('/api/mobile/v1/network-login-trace', async (_ctx, req, res) => {
    if (req.method !== 'POST') { sendJson(res, 405, { ok: false }); return }
    const body = await readJsonBody(req, 16 * 1024)
    if (!body || typeof body !== 'object') { sendJson(res, 400, { ok: false }); return }
    const text = (value) => (typeof value === 'string' ? value.slice(0, 400) : '')
    const names = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === 'string').slice(0, 40).map((item) => item.slice(0, 80)) : [])
    const line = JSON.stringify({
      at: Date.now(),
      stage: text(body.stage),
      host: text(body.host),
      path: text(body.path),
      query: names(body.query),
      cookies: names(body.cookies),
      storage: names(body.storage),
      title: text(body.title),
      status: text(body.status),
    })
    try {
      const fs = require('node:fs')
      const path = require('node:path')
      const { dshHome } = require('../shared/paths.js')
      fs.appendFileSync(path.join(dshHome(), 'mobile-login-trace.log'), `${line}\n`, { mode: 0o600 })
    } catch {
      // 采集失败不影响用户流程。
    }
    sendJson(res, 200, { ok: true })
  })

  // 地址体检：手机配对前就要问「这个地址上是谁」，那时没有凭据，所以刻意不包 guarded（豁免见
  // test/mobile-routes.test.cjs 的 PUBLIC_ROUTES）：只能说服务名与版本，没有能力面；中转侧在
  // 同一路径回 'dsh-mobile-relay'，App 靠它分辨填的是宿主还是中转。
  // ⚠️ 签名必须是 `(req, res)` 两个参数：webServer 就这么调。曾写成 `(_ctx, _req, res)`，res 为
  // undefined，`sendJson` 的 catch 把 TypeError 当「连接已关闭」吞掉——没报错也没回包、请求永久
  // 挂住，手机 5s 超时后报「能连上但不是 DSH 移动端服务」；纯文本路由表测试抓不到。
  /**
   * 直连隧道：一台**已经配过对**的手机把自己的公钥发上来，换回它该拨的地址。
   *
   * 这是「插件更新之后老设备不用重新扫码」的那条路。隧道没开（或者这台机器上没有助手）就回
   * 503 + `tunnel-unavailable`，手机照旧走原来的通道。
   */
  route('/api/mobile/v1/tunnel', async (_ctx, req, res) => {
    if (req.method !== 'POST') { sendJson(res, 405, { ok: false }); return }
    // 信封请求的明文在 `req.body`（守卫解开之后放那儿），原始流已经被守卫读掉了 —— 自己读流
    // 只会拿到空串，公钥永远为空、一律 400，手机那边看到的却是一句笼统的失败。
    const body = await readJsonBody(req, 64 * 1024)
    const publicKey = typeof body?.publicKey === 'string' ? body.publicKey.trim() : ''
    if (!/^nodekey:[0-9a-f]{64}$/.test(publicKey)) { sendJson(res, 400, { ok: false, error: { code: 'invalid-public-key' } }); return }
    const entry = tailcat && typeof tailcat.enroll === 'function' ? await tailcat.enroll(publicKey).catch(() => null) : null
    // 拿不到地址要回一个**非 2xx + 错误码**：手机那侧的 `unwrap` 见到 `ok:false` 会抛，和「请求
    // 根本没送到」在同一条 catch 里混成一团，界面上就只剩一句笼统的失败（真机上正是这么卡的）。
    if (!entry) { sendJson(res, 503, { ok: false, error: { code: 'tunnel-unavailable', message: '这台电脑现在给不出隧道地址' } }); return }
    sendJson(res, 200, { ok: true, address: entry.address, port: entry.port })
  })

  registerRoute({ kind: 'exact', path: '/api/mobile/v1/health', handler: async (_req, res) => {
    sendJson(res, 200, { ok: true, service: 'dsh-mobile-plugin', instanceId: String(state.instanceId || ''), apiVersion: API_VERSION })
  } })

  // 历史 blob 的实例密钥（HK）：配对响应里已经随封包给过一次，这条是已配对设备的「按需补发」
  // 通道（换机、清了 Keychain、旧版没收到时补一次）。走 route() 即包 guarded —— 只有持有效
  // 凭据的设备才拿得到，协议 v2 的连接还会自动把响应封成信封。**这条不归中转**：中转的
  // blob 路径只存密文，HK 不进中转。
  route('/api/mobile/v1/history-key', async (_ctx, _req, res) => {
    const historyKey = typeof getHistoryKey === 'function' ? (getHistoryKey() || '') : ''
    sendJson(res, 200, { ok: true, historyKey })
  })
  // 配对：手机拿配对码换 token 与设备凭据。**这条归宿主**——「谁可以进这台机器」是宿主
  // 自己的判断，配对码本来就存在宿主的状态里，中转只按实例标识把请求转过来。
  //
  // 刻意**不**包 `guarded`：配对之前手机手上还没有任何凭据，包上就是死循环。豁免理由与
  // /health 一样登记在 test/mobile-routes.test.cjs 的 PUBLIC_ROUTES。
  //
  // 这条路径与局域网那条 `/__lan_pair` 是同一件事的两个入口，签发的是同一种 HMAC token；
  // 差别只在网络路径。旧实现把它长在独立的中转进程里，换成 Rust 中转时整块漏了搬，
  // 于是手机上点「配对并添加」收到的是宿主的 405。
  // 同一份 handler 供 web 口正路与旧入口 /__lan_pair 共用：配对前手机没有凭据，两条都不包 guarded。
  const pairHandler = pairing.createPairHandler({
    state,
    core,
    credentials: credentialsEntry(),
    pairingApproval,
    // 配对响应顺手把宿主当前的直连候选带回去（与 `/connection-info` 同一份取值）：
    // 手输公网地址配对时没有二维码，这是手机拿到内网地址的唯一机会。
    lanCandidates: safeLanCandidates,
    ipv6Candidates: safeIpv6Candidates,
    lanPort: lanPortInUse,
    // 批量同步导入的新手机带着 `ticketId` 来配：从这张券表取券当票据（一次性）。不传它就
    // 只认得面板二维码那张 state 票据。
    transferTickets,
    // 配对成功即换码 + 换票据（§5.1）：谁截了二维码，那张图从这一刻起就没用了。
    rotatePairing,
    // 协议 v2 的配对封包里要下发实例历史密钥（HK）。取值器惰性生成并落盘。
    getHistoryKey,
    // 配对回包顺手带上总控入口与设备令牌：补「配过但还没连过一次」的盲区（见 mobile/pairing.js）。
    getControl,
    // 独立推送服务的两格：配了的话手机配完就切过去登记，不必等第一次心跳。
    getPush,
    log: (...args) => console.warn('[dsh-mobile-plugin] [pair]', ...args),
  })
  registerRoute({ kind: 'exact', path: '/api/mobile/v1/pair', handler: pairHandler })
  // 手填的公网直连地址指向 web 口时，手机对非中转地址固定打 /__lan_pair；宿主静态路由只收
  // GET/HEAD，会回 405。web 口补上这条别名，走 registerRoute（匿名 + withTraffic，理由同上）。
  registerRoute({ kind: 'exact', path: '/__lan_pair', handler: pairHandler })

  // 设备批量同步：申领一次性入场券 + 换机回执收发。三条端点、两条注册（ack 按 method
  // 分派写 / 读，宿主 webServer 一个路径只能挂一个 handler），都走 route() 即包 guarded ——
  // 只有已配对设备才能领券或碰收件箱，否则任何人能领走配对资格、往这台机器里塞东西。
  route('/api/mobile/v1/sync/tickets', syncHandlers.handleMintTickets)
  route('/api/mobile/v1/sync/ack', syncHandlers.handleAck)
  // 局域网/中转连接信息：**由宿主自己回答**，中转只转发不代答。纯局域网配对需要一个宿主自己
  // 回答的地址，否则 App 拿不到 lanCandidates、换网卡后就再找不到这台机器。
  // 设备凭据吊销 —— **手机自己解绑**（§3.3），由宿主应答：「哪台设备还能用」是宿主的判断。
  // 旧实现回 `{ok:true}` 什么都不做，凭据在到期前照样能用；现在按出示凭据属于哪台划界吊销。
  // 不按请求体里的 deviceId：手机只有自己的凭据，让它报别人的号等于允许吊销别人。
  // 不止吊销出示的那枚：同一台手机重配、升级后名下有多条活凭据，旧的那条仍然能用。
  // 界线是出示那枚的签发时刻：删完立刻重配的新凭据 createdAt 更晚，迟到的撤销不能把它一起
  // 废掉；旧 store 没有带界方法时回退到整台吊销，形状与回执不变。
  route('/api/mobile/v1/device-credential/revoke', async (_ctx, req, res) => {
    const presented = req.headers['x-dsh-device-credential']
      ? String(req.headers['x-dsh-device-credential'])
      : (/^Bearer\s+([^\s]+)$/.exec(req.headers.authorization || '') || [])[1]
    const store = credentialsEntry()
    const instanceId = String(state.instanceId || '')
    // 查不到记录（升级前那种纯 HMAC 通行证）就什么都不吊销：它没有记录、也就没有 deviceId，
    // 那种只能靠控制面的「吊销全部」轮换 lanSecret 收掉。
    const record = presented ? store.lookup(presented, instanceId) : null
    // 只吊销出示凭据签发时刻及之前的旧绑定：重配后新签的那枚更晚，不能被这次迟到的撤销废掉。
    // 老 store 没有带界的方法时回退到整台吊销，行为与回执形状不变。
    const count = record
      ? (typeof store.revokeDeviceUpTo === 'function'
        ? store.revokeDeviceUpTo(instanceId, record.deviceId, record.createdAt)
        : store.revokeDevice(instanceId, record.deviceId))
      : 0
    // 尽力而为的语义不变：手机那边失败也不阻断本地删除，所以这里始终回 ok，
    // 但把「到底吊销了几条」如实带上 —— 排查「删了还能用」时这一格是唯一线索。
    if (record && typeof dropDeviceStreams === 'function') dropDeviceStreams(record.deviceId, res)
    if (record && tailcat && typeof tailcat.revokeReverse === 'function') {
      const live = typeof tailcat.reverseStatus === 'function' ? tailcat.reverseStatus() : null
      if (live && live.deviceId && live.deviceId === record.deviceId) tailcat.revokeReverse()
    }
    // 手机端自己解绑：同样清掉这台设备缓存的 P2P 打洞候选（方案 B），别让旧候选还能被反拨。
    if (record && p2p && typeof p2p.forgetDevice === 'function') p2p.forgetDevice(record.deviceId)
    sendJson(res, 200, { ok: true, revoked: count > 0, count })
  })

  // 旧会话升级成 T1（§3.3）：新 App 每次启动幂等调一次。判据、密钥归属与「为什么密钥
  // 只能明文上行一次」都在 mobile/credential-upgrade.js 的文件头里。
  route('/api/mobile/v1/device-credential/upgrade', async (_ctx, req, res) => {
    // 必须 await：这条路要现读请求体（明文老会话的字节还挂在 socket 上，见 handler 文件头）。
    await handleCredentialUpgrade(req, res, { instanceId: String(state.instanceId || ''), store: credentialsEntry() })
  })

  // 认领当前身份：换身份过渡期里，还没换过来的手机用旧号下仍有效的凭据换一枚当前号的新凭据。
  // 鉴权由守卫完成（同时认新旧号），这里只按出示凭据反查记录、按当前号重签。见 claim-identity.js。
  route('/api/mobile/v1/device-credential/sync-identity', async (_ctx, req, res) => {
    await handleSyncIdentity(req, res, {
      instanceId: String(state.instanceId || ''),
      previousInstanceId: String(state.previousInstanceId || ''),
      store: credentialsEntry(),
    })
  })

  route('/api/mobile/v1/connection-info', async (_ctx, _req, res) => {
    // 与心跳同一份来源（`addressConfigOf`）：候选只构建一处，两条出口不会分叉。
    const { lan: candidates, ipv6, direct: directUrl } = addressConfigOf()
    const lanUpdatedAt = getSidecarSnapshot()?.lan?.updatedAt || Date.now()
    const relayUrl = currentRelayUrl()
    const relayUrls = relayUrl ? [relayUrl] : []
    sendJson(res, 200, {
      ok: true,
      instanceId: state.instanceId || null,
      name: state.name || null,
      // 与心跳同源：只公布当前已注册线路。
      relayUrl,
      relayUrls,
      // 配置组与远程开关也与心跳同源：「清空」的形状（远程开着、配置组是空数组）必须能从
      // 这条也问到，否则只走公网那一档的手机永远学不到已经清空，运行线路照样把老地址写回去。
      ...relayConfigOf(),
      lanUrls: candidates,
      lanCandidates: candidates,
      // 手填的直连地址单独一格（空串 = 没填 / 局域网关掉）：手机把它落到「直连」栏。
      directUrl,
      // 「Cloudflare 兜底隧道」地址：独立字段（不塞进 directUrl / lanUrls）。空串 = 没起 / 没拿到。
      // 与二维码 / pairing 的 `cloudflareUrl` 同一口径，手机据此把它落到自己的 Cloudflare 槽。
      cloudflareUrl: typeof state.cloudflareUrl === 'string' ? state.cloudflareUrl : '',
      ipv6Candidates: ipv6,
      // 「TCP 直连」目标：从设置项 `manualTcpUrl` 解出来，只此一条、不掺网卡候选（与二维码同一来源）。
      // **始终带这一格**（没配时是空串）：手机据此分清「老宿主不认识这格」（整格不出现，别动它手上
      // 那条）与「电脑上把目标清掉了」（空串，手机要跟着清）。只在有值时才报，会让清空永远传不下去。
      tcpUrl: tcpDirectTarget(state.manualTcpUrl),
      updatedAt: lanUpdatedAt,
      lastSeen: lanUpdatedAt,
    })
  })

  // 点对点隧道的会合：手机把打洞候选报上来，这里把电脑那半边拉起来、并把电脑自己的
  // 候选还回去。**没有这一步，两端谁也不知道对方的出口地址，这条通道一次都连不上**。
  // 它走这条路而不是另架服务：这一发就打在我们已经通着的链路上，只传几十个字节。
  // 会合口沿用现有路径：body 可选带 reverseTailcat 完成首次交接（地址 / 代次 / 设备反向公钥），
  // 不新增移动 API 端点。交接失败只影响反向档，正向会合照旧。
  const rendezvousHandler = createP2PRendezvousHandler({ p2p, lanPortInUse })
  route('/api/mobile/v1/p2p/rendezvous', async (ctx, req, res) => {
    const parsed = await readJsonBody(req, 16 * 1024)
    const body = parsed && typeof parsed === 'object' ? parsed : {}
    const handoff = body.reverseTailcat
    const record = req.__dshRecord
    const canManage = mobilePermissions.hasPermission(record, mobilePermissions.PERMISSIONS.MANAGE)
    if (handoff && canManage && tailcat && typeof tailcat.setReverseHandoff === 'function') {
      try { tailcat.setReverseHandoff(handoff, record && record.deviceId) } catch { /* 非法交接材料不阻断正向会合 */ }
    }
    // 把设备标识一并带给会合处理：它要用它给缓存的手机候选打标签，吊销时按这台清。
    await rendezvousHandler(ctx, { body, deviceId: record && record.deviceId }, res)
  })

  /**
   * APP 网络页的显式反向 Tailcat 开关：用户点开关即打开/关闭这条实验反向连接。
   * 这是用户显式授权，不放宽移动 API 能力面（不暴露 shell / 系统设置 / 任意文件写入）；
   * 回包只给 `{ ok: true, enabled }`，绝不回 `tc…` 地址或私钥。
   */
  route('/api/mobile/v1/reverse-tailcat/enabled', postOnly(async (_ctx, req, res) => {
    const record = req.__dshRecord
    if (!mobilePermissions.hasPermission(record, mobilePermissions.PERMISSIONS.MANAGE)) {
      sendJson(res, 403, { ok: false, error: { code: 'permission-denied', message: '切换实验反向连接需要 manage 权限' } })
      return
    }
    // 属主校验：非属主设备不得关掉属主那条反向通道（MVP 一台手机只服务一台设备）。
    const current = tailcat && typeof tailcat.status === 'function' ? tailcat.status() : null
    const live = tailcat && typeof tailcat.reverseStatus === 'function' ? tailcat.reverseStatus() : null
    const owner = (current && typeof current.deviceId === 'string' ? current.deviceId : '')
      || (live && typeof live.deviceId === 'string' ? live.deviceId : '')
    if (owner && (!record || owner !== record.deviceId)) {
      sendJson(res, 403, { ok: false, error: { code: 'not-owner', message: '这条实验反向连接属于另一台设备' } })
      return
    }
    const body = await readJsonBody(req, 16 * 1024)
    const hasEnabled = Boolean(body) && typeof body.enabled === 'boolean'
    // 首次交接也挂在这一条上：手机 Server 起来后把 `tc…`/代次/设备公钥直接交上来，
    // 不再依赖 P2P 会合口（用户把 P2P 关掉时，反向通道不该因此永远拿不到地址）。
    const handoff = body && body.handoff && typeof body.handoff === 'object' && !Array.isArray(body.handoff)
      ? body.handoff : null
    if (!hasEnabled && !handoff) {
      sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'enabled 必须是布尔值或带 handoff' } })
      return
    }
    if (!tailcat || typeof tailcat.setReverseEnabled !== 'function') {
      sendJson(res, 503, { ok: false, error: { code: 'unavailable', message: '这台电脑没有反向 Tailcat 通道' } })
      return
    }
    let handoffAccepted = false
    try {
      if (hasEnabled) tailcat.setReverseEnabled(body.enabled)
      if (handoff && typeof tailcat.setReverseHandoff === 'function') {
        handoffAccepted = tailcat.setReverseHandoff(handoff, record && record.deviceId) === true
      }
      const after = typeof tailcat.reverseStatus === 'function' ? tailcat.reverseStatus() : null
      sendJson(res, 200, {
        ok: true,
        enabled: Boolean(after && typeof after.enabled === 'boolean' ? after.enabled : hasEnabled && body.enabled),
        ...(handoff ? { handoff: handoffAccepted } : {}),
      })
    } catch {
      sendJson(res, 500, { ok: false, error: { code: 'reverse-toggle-failed' } })
    }
  }))

  route('/api/mobile/v1/sessions', sessions.handleSessions)
  // 后台提醒服务专用：只回「在跑 / 刚完成 / 待回话 / 上一轮失败」这几格，
  // 带 `?rev=` 条件刷新。它要替掉原生那边每 8 秒一发的完整清单（那份还得为 20 个
  // 会话各读一次 history 补预览），见 mobile/monitor.js。
  route('/api/mobile/v1/monitor', monitor.handleMonitor)
  route('/api/mobile/v1/session', sessions.handleSession)
  // 一条会话直接派出去的子会话（侧栏清单不再带子会话行，团队看板按父会话取这一份）。
  route('/api/mobile/v1/session/children', sessions.handleSessionChildren)
  route('/api/mobile/v1/session/messages', sessions.handleMessages)
  // 一步的过程详情：清单只带一行摘要，点开某一步才来这里取参数 / 输出 / diff / 思考全文。
  route('/api/mobile/v1/session/step', sessionStep.handleSessionStep)
  route('/api/mobile/v1/session/changes', sessionChanges.handleSessionChanges)
  // 按轮分页取过程步骤摘要：消息入口只带最近 24 条，更早的步骤由 App 按游标来这里翻。
  // 只读、正文一步不下发（详情仍走 /session/step），见 mobile/turn-step-pages.js。
  route('/api/mobile/v1/session/turn-steps', turnStepPages.handleTurnSteps)
  // 停止交代：用户按停止后那张「已停止 · 本轮交代」卡的数据源。直播副本优先，没有就走
  // 历史最近一轮的 turnProcess.steps。**只读**，取不到回空交代（App 不出卡，不当报错）。
  route('/api/mobile/v1/session/stop-summary', sessionStopSummary.handleStopSummary)
  // 运行时间线：一轮的每一步（状态 / 摘要 / 工具名 / 耗时 / 发生时刻）。直播副本优先，
  // 没有就按 `turn` 回拉一小窗历史现折；取不到回 404 一句人话，App 落空态。
  route('/api/mobile/v1/session/run-timeline', runTimeline.handleRunTimeline)
  // 整会话轮次大纲：轮号 / 事件序号 / 有界预览，按轮号游标分页；只读投影，不下发正文。
  route('/api/mobile/v1/session/turn-outline', turnOutline.handleTurnOutline)
  // 回答下面那一行「来源」：这一轮读过哪些网页 / 文件 / 查询词，至多 6 条。
  // **来源由代码挑**（只认这些工具调用），只给指针不给正文 —— 与「工具参数 / 结果正文不下发」
  // 同一条边界。不带 turn 就是最近一轮，跑着的那一轮由直播副本答。见 mobile/answer-sources.js。
  route('/api/mobile/v1/session/answer-sources', answerSources.handleAnswerSources)
  route('/api/mobile/v1/session/attachment', sessions.handleSessionAttachment)
  // 正文图的字节：按登记过的编号取，不是按路径读文件（见 mobile/local-images.js 的文件头）。
  route('/api/mobile/v1/session/local-image', sessionLocalImage.handleSessionLocalImage)
  // 会话文件：允许本会话 present 声明的路径及会话工作区内的文件（见 mobile/session-file.js）。
  route('/api/mobile/v1/session/file', sessionFile.handleSessionFile)
  // 这次的产出：清单一屏要的 size / mtime（批量 stat，三档 ok / missing / denied）。
  // 一条失败只影响那一行，整条请求照旧 200 —— 它是「给清单补一格细节」，不是一次校验。
  route('/api/mobile/v1/session/artifacts', sessionArtifacts.handleSessionArtifacts)
  // 勾中的几份现打成一个 zip：手机只下一次，下完直接弹系统分享面板。放行面同上。
  route('/api/mobile/v1/session/archive', sessionArtifacts.handleSessionArchive)
  // 文件浏览器按绝对路径取字节，范围是宿主已登记的工作区及当前会话的项目目录
  //（见 mobile/file-read.js 与 mobile/allowed-zone.js）。
  route('/api/mobile/v1/file/read', fileRead.handleFileRead)
  // 只问大小（下载兜底用）：放行面同 `/file/read`，不取字节。
  route('/api/mobile/v1/file/stat', fileRead.handleFileStat)
  route('/api/mobile/v1/session/send', sessions.handleSend)
  // 离线发件箱按原会话和投递号回查。每次只取几页，直到覆盖首投水位或源头。
  route('/api/mobile/v1/session/delivery', sessionDelivery.handleSessionDelivery)
  // 正文水位探针：App 进对话前先问一句「这条会话的正文到哪个水位了」，跟本地缓存水位
  // 一比就知道要不要重拉全量历史（几十字节换几兆）。**只读信号快照**：信号里没有就如实
  // 回 known:false 让 App 退回全量，绝不现读一次历史——否则这探针就变成了它要省掉的那次请求。
  route('/api/mobile/v1/session/head', sessions.handleSessionHead)
  route('/api/mobile/v1/commands', sessions.handleCommands)
  route('/api/mobile/v1/session/read', sessions.handleSessionRead)
  route('/api/mobile/v1/session/stop', sessions.handleStop)
  route('/api/mobile/v1/session/rename', sessions.handleRename)
  route('/api/mobile/v1/session/fork', sessions.handleFork)
  route('/api/mobile/v1/session/models', sessions.handleModels)
  // 只修改当前会话模型，App 默认留在手机，电脑默认不变。
  route('/api/mobile/v1/session/select-model', sessions.handleSelectModel)
  // 模型之外的附加选项（速度、输出详略……）：写一条已声明的行，落地是宿主自己的设置。
  route('/api/mobile/v1/session/model-option', sessionModelOptions.handleModelOption)
  // 会话级「启用智能体团队协作」：写进这条会话日志的一条 `team/mode`（见 mobile/session-team.js）。
  route('/api/mobile/v1/session/team-mode', sessionTeam.handleSessionTeam)
  route('/api/mobile/v1/session/stats', sessions.handleStats)
  // 统计总览（统计页）。账本落在宿主家里（`$DSH_HOME/mobile-stats.json`），与会话日志
  // 无关：归档只是挪位置，清理删的是日志，历史数字都还在 —— 见 mobile/stats-ledger.cjs。
  route('/api/mobile/v1/stats/overview', stats.handleStatsOverview)
  // 正文检索（宿主 session.search 的移动端代理）：只回 { sessionId, snippet }，
  // 标题 / 工作区由 App 用自己轮询到的会话列表拼接，见 mobile/sessions.js。
  route('/api/mobile/v1/session/search', sessions.handleSessionSearch)
  // Agent 预设（宿主 agentPreset.list / agentPreset.select 的移动端代理）。桌面端
  // 会话头标签、设置行、hero 芯片都读这份名单；宿主未配置 roster 时 list 回空数组。
  route('/api/mobile/v1/agent-presets', sessions.handleAgentPresets)
  // Agent 预设管理（宿主 agentPreset.read / copy / remove 的移动端代理）：桌面端设置页
  // 那个「管理分区」——只读查看器、复制（桌面端唯一的创建入口）、删除。此前手机只能
  // 看到名单与当前档，既读不到预设正文也造不出自己的预设。
  route('/api/mobile/v1/agent-presets/read', agentPresets.handleAgentPresetRead)
  route('/api/mobile/v1/agent-presets/copy', agentPresets.handleAgentPresetCopy)
  route('/api/mobile/v1/agent-presets/remove', agentPresets.handleAgentPresetRemove)
  // 把某一档设成「新会话默认吃的那一档」：写宿主 settings 的 agent-preset-registry，
  // 与桌面端预设页那颗「设为默认」同一格（不是预设自己的属性）。
  route('/api/mobile/v1/agent-presets/default', agentPresets.handleAgentPresetDefault)
  route('/api/mobile/v1/session/new', sessions.handleNew)
  route('/api/mobile/v1/session/stream', stream.handleStream)
  // 变化即推：把电脑自己握着的线路现场归一化成**稳定字段**快照（去掉每拍都在涨的
  // connectingForMs、候选明细等），交给设备事件流做「变了才推」；手机收到立刻补拉一次
  // 状态，省得等 30 秒心跳。这些字段与心跳里那几格同源，只是更早、按变化触发。
  const routeStateSnapshot = deviceId => {
    const cf = deps.cloudflare && typeof deps.cloudflare.status === 'function' ? deps.cloudflare.status() : null;
    const p = p2p && typeof p2p.status === 'function' ? p2p.status() : null;
    return {
      relayUrl: currentRelayUrl() || '',
      // 配置里那一组：与「当前隧道连到哪」分开，配置一改这里就变，这条流立刻推一帧。
      relayConfigUrls: relayCore.relayAddressesOf(state).relayUrls,
      remoteEnabled: Boolean(state.enabled),
      // 局域网 / 直连 / IPv6 / TCP 的配置视图也进快照：电脑上改了这几条，这条流同样立刻推。
      addressConfig: addressConfigOf(),
      cloudflare: cf ? {
        enabled: cf.enabled, running: cf.running, error: cf.error || '', url: cf.url || '',
        starting: cf.starting, retrying: cf.retrying, waitingForPort: cf.waitingForPort,
      } : null,
      p2p: p ? { available: p.available, enabled: p.enabled, ready: p.ready, started: p.started, path: p.path } : null,
      reverseTailcat: reverseRouteStateOf(deviceId),
      customRoutes: mobileProviderLines(state),
    };
  };
  route('/api/mobile/v1/events/stream', (ctx, req, res) => events.handleDeviceStream(ctx, req, res, {
    getRouteState: () => routeStateSnapshot(req.__dshRecord && req.__dshRecord.deviceId),
  }))
  route('/api/mobile/v1/question/respond', questions.handleQuestionRespond)
  route('/api/mobile/v1/approval/respond', approvals.handleApprovalRespond)
  // 官方操作卡（启用 / 暂不需要等）的应答：走宿主 actionCards.act 记账，见 mobile/action-cards.js。
  route('/api/mobile/v1/action-card/act', actionCardsHandler.handleActionCardAct)
  route('/api/mobile/v1/session/goal', sessions.handleGoalAction)
  route('/api/mobile/v1/session/queue/update', sessions.handleQueueUpdate)
  route('/api/mobile/v1/workspaces', workspaces.handleWorkspaces)
  route('/api/mobile/v1/directory/list', workspaces.handleListDirectory)
  // 盘符层：宿主 browse 后端只列目录内容、不枚举盘符，主目录在 C 盘时手机端看不到别的盘
  // （Windows 多硬盘现场）。枚举在被控端做，见 mobile/drive-roots.js。
  route('/api/mobile/v1/directory/roots', workspaces.handleDirectoryRoots)
  // 右栏文件浏览器要的那一份：文件与文件夹都列、带类型/大小/修改时间，见
  // mobile/directory-listing.js。与上面那条**并存**：那条是「挑工作区目录」用的，只列
  // 能进去的目录，行为不变。
  route('/api/mobile/v1/directory/listing', directoryListing.handleDirectoryListing)
  route('/api/mobile/v1/directory/create', workspaces.handleCreateDirectory)
  route('/api/mobile/v1/workspace/create', workspaces.handleCreateWorkspace)
  route('/api/mobile/v1/workspace/add-directory', workspaces.handleAddWorkspaceDirectory)
  route('/api/mobile/v1/workspace/delete', workspaces.handleDeleteWorkspace)
  route('/api/mobile/v1/workspace/move', workspaces.handleMoveWorkspace)
  route('/api/mobile/v1/workspace/move-session', workspaces.handleMoveSession)
  route('/api/mobile/v1/workspace/rename', workspaces.handleRenameWorkspace)
  route('/api/mobile/v1/workspace/archive-session', workspaces.handleArchiveSession)
  // 会话级开关的反向动作：取消归档 / 置顶 / 取消置顶。桌面端这三件事都有入口
  // （行尾按钮 + 会话菜单），移动端此前一个都没有——归档错了只能回桌面端捞。
  route('/api/mobile/v1/workspace/unarchive-session', workspaces.handleUnarchiveSession)
  route('/api/mobile/v1/workspace/pin-session', workspaces.handlePinSession)
  route('/api/mobile/v1/workspace/unpin-session', workspaces.handleUnpinSession)
  // 「清理所有已归档的对话」（侧栏归档视图的文字按钮）：按 workspace.list 的归档集合全量清理，
  // 且 body 必须带 confirm: true（磁盘删除不可恢复）。
  route('/api/mobile/v1/workspace/clear-archived', archiveClean.handleClearArchived)
  // Git 管理器（docs/git-manager.md）：手机上的仓库概览 / 变更 / 历史 / 分支都是读，
  // 暂存 / 提交 / 切分支是写。能力面是一组固定命名的动词，不接受透传命令；每个请求都带
  // workspaceId 与（可选的）仓库根，插件再校验它确实属于这个项目识别出来的仓库。
  route('/api/mobile/v1/git/repo', git.handleGitRepo)
  route('/api/mobile/v1/git/status', git.handleGitStatus)
  route('/api/mobile/v1/git/diff', git.handleGitDiff)
  route('/api/mobile/v1/git/log', git.handleGitLog)
  route('/api/mobile/v1/git/show', git.handleGitShow)
  route('/api/mobile/v1/git/branches', git.handleGitBranches)
  route('/api/mobile/v1/git/overview', git.handleGitOverview)
  route('/api/mobile/v1/git/stage', git.handleGitStage)
  route('/api/mobile/v1/git/unstage', git.handleGitUnstage)
  route('/api/mobile/v1/git/commit', git.handleGitCommit)
  route('/api/mobile/v1/git/checkout', git.handleGitCheckout)
  // 推当前分支到它的上游：只做这一档，不收分支名 / 远端名 / force 开关。
  route('/api/mobile/v1/git/push', git.handleGitPush)
  // AI 写提交信息：只读 `git diff --cached`，调宿主 llm 服务，回一行文案；不提交、不推送。
  route('/api/mobile/v1/git/commit-message', git.handleGitCommitMessage)
  // GitHub PR 一层：列本分支的 PR、看检查、标可评审、合并（只 squash / merge）、读评论。
  // 仍然是封闭动词 —— 不收 URL / host / method / GraphQL，REST 子路径写死在 lib/git/pr.js。
  route('/api/mobile/v1/git/prs', git.handleGitPrs)
  route('/api/mobile/v1/git/pr/checks', git.handleGitPrChecks)
  route('/api/mobile/v1/git/pr/ready', git.handleGitPrReady)
  route('/api/mobile/v1/git/pr/merge', git.handleGitPrMerge)
  route('/api/mobile/v1/git/pr/comments', git.handleGitPrComments)
  // Forge 评审（见 mobile/forge.js）：固定 Session + 绑定 URL 的只读链与受控写动作。
  // 读走 GET（参数在查询串），写走 POST；write-only 的动作只在这里以 POST 出现，
  // 不因为路由不区分方法就让 GET 也能触发一次写。
  route('/api/mobile/v1/git/forge/capabilities', forgeWorktree.handleForgeCapabilities)
  route('/api/mobile/v1/git/forge/state', forgeWorktree.handleForgeState)
  route('/api/mobile/v1/git/forge/diff', forge.handleForgeDiff)
  route('/api/mobile/v1/git/forge/checks', forge.handleForgeChecks)
  route('/api/mobile/v1/git/forge/commits', forge.handleForgeCommits)
  route('/api/mobile/v1/git/forge/review', forge.handleForgeReview)
  route('/api/mobile/v1/git/forge/reviewers', forge.handleForgeReviewers)
  // viewed 一个路径两种方法：GET 读已读标记、POST 写一个文件的标记。
  route('/api/mobile/v1/git/forge/viewed', (ctx, req, res) => (
    (req.method === 'POST' ? forge.handleForgeViewedWrite : forge.handleForgeViewed)(ctx, req, res)
  ))
  route('/api/mobile/v1/git/forge/track', postOnly(forge.handleForgeTrack))
  route('/api/mobile/v1/git/forge/dismiss', postOnly(forge.handleForgeDismiss))
  route('/api/mobile/v1/git/forge/review-write', postOnly(forge.handleForgeReviewWrite))
  route('/api/mobile/v1/git/forge/submit-review', postOnly(forge.handleForgeSubmitReview))
  route('/api/mobile/v1/git/forge/rerun-checks', postOnly(forge.handleForgeRerunChecks))
  route('/api/mobile/v1/git/forge/request-reviews', postOnly(forge.handleForgeRequestReviews))
  route('/api/mobile/v1/git/forge/update-branch', postOnly(forge.handleForgeUpdateBranch))
  route('/api/mobile/v1/git/forge/ready', postOnly(forge.handleForgeReady))
  route('/api/mobile/v1/git/forge/merge', postOnly(forge.handleForgeMerge))
  // 官方工作树生命周期（见 mobile/forge-worktree.js）：状态读；清理会删归档目录，
  // 与其余写动作一样只接 POST，GET 预取不能触发。
  route('/api/mobile/v1/git/worktree/state', forgeWorktree.handleWorktreeState)
  route('/api/mobile/v1/git/worktree/cleanup', postOnly(forgeWorktree.handleWorktreeCleanup))
  route('/api/mobile/v1/git/worktree/request', postOnly(forgeWorktree.handleWorktreeRequest))
  route('/api/mobile/v1/git/worktree/cancel', postOnly(forgeWorktree.handleWorktreeCancel))
  route('/api/mobile/v1/git/worktree/stop', postOnly(forgeWorktree.handleWorktreeStop))
  route('/api/mobile/v1/git/worktree/retry', postOnly(forgeWorktree.handleWorktreeRetry))
  route('/api/mobile/v1/git/worktree/restore', postOnly(forgeWorktree.handleWorktreeRestore))
  route('/api/mobile/v1/git/worktree/continue', postOnly(forgeWorktree.handleWorktreeContinue))
  // 桌面端 `/export` 其实是两步：命令本身只留一行 transcript 标记，真正的下载由
  // @deepseek-ai/dsh-session-log-export 在浏览器侧监听 command/executed 后拉
  // `GET /api/session.export` 完成。手机端没有浏览器下载管理器，而那个端点绑在宿主
  // 的 127.0.0.1 上手机直连不到 —— 所以由插件代取（mobile/session-log.js），App 侧
  // 再落盘。
  route('/api/mobile/v1/session-log', sessionLog.handleSessionLog)
  // 宿主设置与模型提供方（宿主 settings.describe / llm.providers 的移动端只读代理）。
  // 桌面端「设置」里有默认模型、提供方配置、凭据是否已设；手机端此前完全没有这一块，
  // 只能看到 App 自己的偏好项。两个宿主接口本身已脱敏（secrets 只给 path 与 set），
  // 插件再丢掉对手机没用的 schema 树，见 mobile/host-settings.js。
  route('/api/mobile/v1/host-settings', hostSettings.handleHostSettings)
  // DeepSeek 账号只读投影：账户资料、钱包余额与官方用量/充值链接；不开放登录操作或凭据。
  route('/api/mobile/v1/deepseek-account', deepSeekAccount.handleDeepSeekAccount)
  // 改设置：与桌面端同一个 settings.mutate（按路径寻址的 op + expectedRevision 乐观并发）。
  route('/api/mobile/v1/host-settings/mutate', hostSettings.handleHostSettingsMutate)
  route('/api/mobile/v1/llm/providers', hostSettings.handleLlmProviders)
  // 宿主的模型目录（`llm.models`）：每个提供方下面真正可请求的模型 id，给「用哪个模型做
  // AI commit」这类选择器用 —— 它不需要活动会话，与 `/session/models` 不是一回事。
  route('/api/mobile/v1/llm/models', hostSettings.handleLlmModels)
  // 渠道管理（见 mobile/channels.js）：只对「本机自建」那一类（`llm-pi-ai` 里的路由）
  // 提供增删；插件 / 宿主注册的提供方只列出来，一个写操作都不做。获取模型由宿主代问
  // （端点常在内网，手机直连未必通），与桌面面板的 `discoverModels` 同一条路。
  // 模型能力配置（见 mobile/model-caps.js）：公开参数快照（App 拉一次、缓存后在 App 端搜索）
  // 与「把选中的那份写回这条自建渠道」。写只到 `providers.<id>`，与上面的渠道保存同一条
  // 边界 —— 内置渠道不在这份清单里，apply 一律 409。
  route('/api/mobile/v1/model-meta', modelCaps.handleModelMeta)
  route('/api/mobile/v1/model-meta/apply', modelCaps.handleModelMetaApply)
  route('/api/mobile/v1/channels', channels.handleChannels)
  route('/api/mobile/v1/channels/discover', channels.handleChannelDiscover)
  route('/api/mobile/v1/channels/save', channels.handleChannelSave)
  route('/api/mobile/v1/channels/delete', channels.handleChannelDelete)
  // 宿主凭据（见 mobile/credentials.js）：GET 读一批引用「设没设 / 能不能写」，POST 写 / 清。
  // 密钥值只在这条路上从手机进宿主一次，回包从不带值。
  route('/api/mobile/v1/credentials', credentialApi.handleCredentialsDescribe)
  route('/api/mobile/v1/credentials/set', postOnly(credentialApi.handleCredentialsSet))
  route('/api/mobile/v1/credentials/unset', postOnly(credentialApi.handleCredentialsUnset))
  // 技能目录（宿主 skill.list 的移动端只读代理）。桌面端敲「/」时命令候选菜单里
  // 混着技能（@deepseek-ai/dsh-client-ui-skill 注册的 inputTriggers source），
  // 手机端此前只有 commands.list 的命令目录，技能一个都看不到，见 mobile/skills.js。
  route('/api/mobile/v1/skills', skills.handleSkills)
  // 技能编辑（写侧，见 mobile/skill-write.js）：列表 / 读全文 / 新建 / 保存 / 删除 / 回收站。
  // 保存用 revision（正文 sha256）做 CAS，冲突回 409 带 base / current / submitted 三份正文。
  // 所有落点都是「固定技能根 + 合法技能名」拼出来的，不改技能目录以外的任何文件。
  route('/api/mobile/v1/skill/list', skillWrite.handleSkillList)
  route('/api/mobile/v1/skill/content', skillWrite.handleSkillContent)
  route('/api/mobile/v1/skill/create', skillWrite.handleSkillCreate)
  route('/api/mobile/v1/skill/save', skillWrite.handleSkillSave)
  route('/api/mobile/v1/skill/delete', skillWrite.handleSkillDelete)
  route('/api/mobile/v1/skill/trash', skillWrite.handleSkillTrash)
  route('/api/mobile/v1/skill/trash/restore', skillWrite.handleSkillTrashRestore)
  // 项目写入暂停（见 mobile/project-writes.js）：GET 读、POST 切。只影响插件自己发起的
  // 那三个写接口的排队，不落盘任何文件，所以归 view 而不是 files.write。
  route('/api/mobile/v1/project/writes', projectWrites.handleProjectWrites)
  // 「这台电脑上还连着哪些手机」：一读一写。控制面 `/api/relay/devices` 只认本机，手机打不到，
  // 而手机此前也只能看到自己这一台；见 mobile/paired-devices.js。store 取本进程的凭据库，
  // dropDeviceStreams 收掉被吊销设备在途的 SSE（token 换了只挡下一次请求，开着的流不会自己停）。
  route('/api/mobile/v1/paired-devices', (ctx, req, res) => pairedDevices.handlePairedDevices(req, res, {
    store: credentials,
    instanceId: state.instanceId || '',
  }))
  route('/api/mobile/v1/paired-devices/revoke', (ctx, req, res) => pairedDevices.handlePairedDevicesRevoke(req, res, {
    store: credentials,
    instanceId: state.instanceId || '',
    dropDeviceStreams: typeof dropDeviceStreams === 'function' ? dropDeviceStreams : undefined,
    ticketStore: transferTickets,
    revokeReverseIfOwner: deviceId => {
      if (!tailcat || typeof tailcat.revokeReverse !== 'function') return
      const live = typeof tailcat.reverseStatus === 'function' ? tailcat.reverseStatus() : null
      if (live && live.deviceId && live.deviceId === deviceId) tailcat.revokeReverse()
    },
    forgetP2PDevice: deviceId => {
      if (p2p && typeof p2p.forgetDevice === 'function') p2p.forgetDevice(deviceId)
    },
  }))
  // 「把这一轮的回答落成文件」：带正文落盘（见 mobile/session-write-body.js），落点与右栏
  // 三条写路由共用 file-ops 的允许区与写队列。上下文走 ctx，不需要额外实例。
  route('/api/mobile/v1/session/write-body', (ctx, req, res) => sessionWriteBody.handleSessionWriteBody(ctx, req, res))
  // 侧边提问（就着这条会话问一句、不写进会话日志）。宿主 apiProxy 没有「跑一轮不落日志」的
  // 入口（`sessions.prompt` 一律追加进会话），所以这条路如实回 `side-question-unsupported`：
  // App 侧据此说「插件要更新」并**不摆入口**（见 app/src/services/side-question.ts 文件头）。
  // 等宿主补上这种能力再在这里接真实现，不在这里用 fork + 归档之类的假路径冒充 —— 那会在
  // 侧栏凭空留一行会话，正是侧边提问要避免的。
  route('/api/mobile/v1/session/side-question', async (_ctx, _req, res) => {
    sendJson(res, 200, { ok: false, error: { code: 'side-question-unsupported', message: '当前插件版本不支持侧边提问（宿主没有跑一轮不落日志的能力）' } })
  })
  // 子代理目录（宿主 subagent.list 的移动端只读代理）。桌面端会话标题栏挂着
  // 「N 个子代理」下拉，点进去能读子会话的完整记录；手机端把 origin === 'subagent'
  // 的行在侧栏里 continue 掉之后就再没有任何入口，见 mobile/subagents.js。
  route('/api/mobile/v1/subagents', subagents.handleSubagents)
  // 子代理续话与打断（宿主 subagent.prompt / subagent.interrupt 的移动端代理）。
  // 手机端的输入框只会发 session.send，而宿主对子会话一律回 agent-busy，所以给
  // 「可继续」子代理发消息必须换这条路由；一次性子代理宿主根本不收续话。
  route('/api/mobile/v1/subagents/prompt', subagents.handleSubagentPrompt)
  route('/api/mobile/v1/subagents/interrupt', subagents.handleSubagentInterrupt)
  // 引用发现（宿主 fileReferences.list / sessionReferenceResolver.candidates 的移动端
  // 代理）。桌面端输入 @ 会同时查这两个域，文件排在会话前面；手机端此前完全没有补全。
  // 和插件清单一样，这两个宿主服务不在 apiProxy 上，走 typertGateway，
  // 见 mobile/references.js。两个域各自独立降级，一个不可用不影响另一个。
  route('/api/mobile/v1/file-references', references.handleFileReferences)
  route('/api/mobile/v1/session-references', references.handleSessionReferences)

  // 定时任务（宿主 ScheduleService 的移动端代理）：目录、会话内 active 任务、运行记录、
  // 删除。桌面端有一套完整的定时任务面板，手机端此前一条都看不到；服务同进程直查
  // `ctx.get('schedule')`，宿主没有它时这四条统一回 503 而不是空列表，
  // 见 mobile/schedule.js。`update` 这一批没接：手机端还没有编辑入口。
  route('/api/mobile/v1/schedule/catalog', schedule.handleScheduleCatalog)
  route('/api/mobile/v1/schedule/list', schedule.handleScheduleList)
  route('/api/mobile/v1/schedule/history', schedule.handleScheduleHistory)
  // 单条任务读取（编辑前拿最新记录以处理 CAS 冲突）。
  route('/api/mobile/v1/schedule/view', schedule.handleScheduleView)
  route('/api/mobile/v1/schedule/delete', schedule.handleScheduleDelete)
  // 写侧五条：新建、编辑、暂停、恢复、立即执行（见 mobile/schedule-edit.js）。
  // 宿主没有独立 pause/resume 动词，暂停恢复就是 edit 的 patch.active；CAS 用
  // expectedUpdatedAt 透传，冲突回 409。宿主没有 schedule 服务时统一 503。
  route('/api/mobile/v1/schedule/create', scheduleEdit.handleScheduleCreate)
  route('/api/mobile/v1/schedule/update', scheduleEdit.handleScheduleEdit)
  route('/api/mobile/v1/schedule/pause', scheduleEdit.handleSchedulePause)
  route('/api/mobile/v1/schedule/resume', scheduleEdit.handleScheduleResume)
  route('/api/mobile/v1/schedule/run', scheduleEdit.handleScheduleRun)

  // 文件的新建 / 删除 / 重命名（见 mobile/file-ops.js）：只在 allowed-zone（工作区 ∪ 当前
  // 会话目录）里动，realpath 校验堵软链逃逸，删除拒符号链接。能力面没有「任意文件写」。
  route('/api/mobile/v1/file/create', fileOps.handleFileCreate)
  route('/api/mobile/v1/file/delete', fileOps.handleFileDelete)
  route('/api/mobile/v1/file/rename', fileOps.handleFileRename)

  // 后台任务的取消（见 mobile/jobs-control.js）：只能取消，启动恒 501（宿主 start 是内部
  // seam，放开等于移动端跑任意命令，撞「不暴露 shell」）。
  route('/api/mobile/v1/jobs/cancel', jobsControl.handleJobsCancel)
  route('/api/mobile/v1/jobs/start', jobsControl.handleJobsStart)

  // 桌面端 设置 → 插件 的只读部署快照，由 dsh-host-plugin-inventory 拥有，
  // 经 typertGateway 命名空间 pluginInventory 取，见 mobile/plugins.js。
  route('/api/mobile/v1/plugins', plugins.handlePlugins)

  // 这台设备上的**中转与连接配置**（见 mobile/relay-control.js）。
  //
  // 这些项从前只有一个入口：电脑上的当机面板（`/api/relay/*`，全部 localOnly）。于是
  // 「手机上发现连不上、想改个中转地址」必须回电脑前坐下才能做，而那往往正是人不在电脑前
  // 的时候。它们与装/卸插件不是一类东西：**不会让插件代码变**，最坏只是这台从网上找不到，
  // 而重连的主动权在手机这一侧。所以能力面有意放开给已配对设备。
  //
  // 配置只读（`/relay/config`）：改中转地址只走电脑面板，手机这一侧没有那个输入框，所以
  // 也没有写入口。关遥控 / 吊销 / 重连 / 重启后台服务这四条会掐断承载本请求的那条隧道，
  // 全部「先回包再动手」，结果靠重连后读状态判 —— 与下面 `/plugin/update/apply` 同一个手感。
  route('/api/mobile/v1/relay/config', relayControl.handleRelayConfig)
  route('/api/mobile/v1/relay/enabled', relayControl.handleRelayToggle)
  route('/api/mobile/v1/relay/pairing-code', relayControl.handleRelayRegenerate)
  route('/api/mobile/v1/relay/revoke-all', relayControl.handleRelayRevokeAll)
  route('/api/mobile/v1/relay/reconnect', relayControl.handleRelayReconnect)
  route('/api/mobile/v1/relay/restart-sidecar', relayControl.handleRelayRestartSidecar)
  route('/api/mobile/v1/relay/check-port', relayControl.handleRelayCheckPort)
  route('/api/mobile/v1/relay/probe', relayControl.handleRelayProbe)
  route('/api/mobile/v1/relay/diagnostics', relayControl.handleRelayDiagnostics)

  /**
   * `GET /api/mobile/v1/push/status` —— 推送链路最近一次的只读现场。
   *
   * 诊断专用：只回答「总控目标齐没齐、outbox 积了几条、最近一次为什么失败」，不触发发送、
   * 不 flush 队列，也不改变任何推送语义。状态来源没装配、或者字段序列化不了时回
   * `{ok:false,error}`（200），不让一条诊断路由把整个移动 API 打成 500。
   */
  route('/api/mobile/v1/push/status', async (_ctx, req, res) => {
    if (req.method !== 'GET') {
      return sendJson(res, 405, { ok: false, error: 'method-not-allowed' })
    }
    let payload
    try {
      const status = getPushStatus(pushStatus)
      if (!status) throw new Error('push status unavailable')
      payload = { ok: true, ...status }
      // 先自己串一次：状态里混进不可序列化的值时，落到下面的兜底而不是 sendJson 里静默不写。
      JSON.stringify(payload)
    } catch {
      payload = { ok: false, error: 'push-status-unavailable' }
    }
    return sendJson(res, 200, payload)
  })

  // 宿主下发的「这台设备有一件事要用户点一下」：文字、按钮与动作都由电脑那侧给，
  // App 只显示与把动作 id 传回来（契约见 mobile/host-notice.js）。动作本身是宿主的语义，
  // 插件不接受路径或命令一类的入参，也不为具体动作做分支。
  route('/api/mobile/v1/host-notice', hostNotice.handleHostNotice)
  route('/api/mobile/v1/host-notice/action', hostNotice.handleHostNoticeAction)

  // 这台插件**自己**的版本现场与自动更新开关（见 mobile/plugin-self.js）。
  // 只管 dsh-mobile-plugin 这一个包：动别的插件会把承载 App 连接的那条链一起带走，而手机
  // 没有在电脑前的那双手。与下面那三条 `/plugin/update/*` 是同一份真源（外壳的
  // dshMobilePluginRuntime），这里补的是设备页要的另外几格：自动更新开关与回退结果。
  route('/api/mobile/v1/plugin/self', pluginSelf.handlePluginSelf)
  route('/api/mobile/v1/plugin/self/auto', pluginSelf.handlePluginAuto)

  // 这台电脑上**别的插件**：装了哪些、装 / 启用 / 升级（见 mobile/plugin-market.js）。
  //
  // 不自己跑包管理器：宿主里本来就有一套插件管理器（桌面端 设置 → 插件 那个页面就是它的
  // 界面），装包、版本兼容检查、依赖脚本授权、装失败回滚、要不要重启才生效，全由它判断。
  // 这里只搬结果。**卸载只对宿主说 `removable` 的包开放**（承载手机连接的那个、DSH 自带
  // 与安装提供的官方包一律不看这颗按钮）；停用同理。
  //
  // 装一次可能几十秒到几分钟，所以 install / update / remove 只回 202 + requestId，进度另开
  // 一条轮询 —— 手机切后台、断线重连都不该把一次安装拖断。安装时的 npm 源由 registries 那条
  // 给选择器：主源 / 备用源 / pnpm 实际读到的那个都原样报上来。
  route('/api/mobile/v1/plugin/market', pluginMarket.handlePluginMarket)
  route('/api/mobile/v1/plugin/market/registries', pluginMarket.handlePluginMarketRegistries)
  route('/api/mobile/v1/plugin/market/detail', pluginMarket.handlePluginMarketDetail)
  route('/api/mobile/v1/plugin/market/remove', pluginMarket.handlePluginMarketRemove)
  route('/api/mobile/v1/plugin/market/inspect', pluginMarket.handlePluginMarketInspect)
  route('/api/mobile/v1/plugin/market/install', pluginMarket.handlePluginMarketInstall)
  // 可更新的版本清单：只向宿主问，选中目标版本后走 /update（宿主负责替换与失败恢复）。
  route('/api/mobile/v1/plugin/market/versions', pluginMarket.handlePluginMarketVersions)
  route('/api/mobile/v1/plugin/market/update', pluginMarket.handlePluginMarketUpdate)
  route('/api/mobile/v1/plugin/market/progress', pluginMarket.handlePluginMarketProgress)
  route('/api/mobile/v1/plugin/market/cancel', pluginMarket.handlePluginMarketCancel)
  route('/api/mobile/v1/plugin/market/enabled', pluginMarket.handlePluginMarketEnabled)

  // 「DSH 插件市场」那一页的清单（见 mobile/plugin-catalog.js）：社区精选清单收窄成手机要
  // 的形状，只读、带 10 分钟缓存。装的动作仍走上面已有的 `/plugin/market/install`。
  route('/api/mobile/v1/plugin/catalog', pluginCatalog.handlePluginCatalog)

  // 插件自更新：APP 的「应用更新」页给这台宿主升级插件版本（见 mobile/plugin-update.js）。
  // 与桌面控制面 `/api/relay/update/*` 同一套实现，差别只在入口：那三条 localOnly，手机
  // 永远打不到，而手机上聊天时「有对话在跑」那道闸几乎总关着 —— 自动更新等于不跑。
  // 能力面有意放开给已配对设备，来源判据（只放行 npm 装的）不放开，理由写在那个文件头。
  route('/api/mobile/v1/plugin/update/status', pluginUpdate.handlePluginUpdateStatus)
  route('/api/mobile/v1/plugin/update/check', pluginUpdate.handlePluginUpdateCheck)
  route('/api/mobile/v1/plugin/update/apply', pluginUpdate.handlePluginUpdateApply)
  // 「以后再说」：推迟这一轮自动更新（有手机连着时自动更新会先等确认）。
  route('/api/mobile/v1/plugin/update/defer', pluginUpdate.handlePluginUpdateDefer)

  // 扩展与当前这台宿主之间的三条（见 mobile/extensions.js）。
  //
  // 扩展的**产物与清单**不走这里 —— 那由 App 分发系统的公开接口提供，装与不装之前就要能读。
  // 这三条只处理「宿主认账」：哪些卡被回写过、扩展自己改自己那张卡、以及让宿主替它办一件事。
  //
  // 能力面同样是有意收窄的：宿主动作由那份硬编码登记表预先枚举，**现在一张都没登记**，
  // 所以第三条对任何动作名都回 403。将来放开时在登记表里逐条加，不在这里开透传口子 ——
  // 移动 API 不暴露 shell / 系统设置 / 任意文件读写，这条也一样。
  route('/api/mobile/v1/extension/cards', extensions.handleExtensionCards)
  route('/api/mobile/v1/extension/card-state', extensions.handleExtensionCardState)
  route('/api/mobile/v1/extension/action', extensions.handleExtensionAction)

  // 扩展页请宿主代取数据（能力 host.data，见 mobile/extension-data.js）。
  //
  // 通用通道：声明了 hostData 的扩展页（从本地 file:// 加载，够不到宿主服务）把命中的请求
  // 交给宿主，宿主按登记表去问目标服务、把结果原样带回。只到登记过的服务、只走它 allow 的
  // 路径前缀，不暴露 shell / 系统设置 / 任意文件读写 —— 与其余扩展路由同一档边界。
  route('/api/mobile/v1/extension/data', extensionData.handleExtensionData)

  // 扩展**开发包**：作者放在电脑上的本地扩展目录（`$DSH_HOME/extension-dev`），手机上直接
  // 列包、取文件，不用每改一行都发一次分发系统（见 mobile/extension-dev.js）。
  //
  // 能力面只多「读这一个固定目录」：slug 与包内相对路径拼出来的路径，取文件前先 resolve
  // 再判前缀。仍然不暴露 shell、系统设置、任意文件读写 —— 不接受任意路径，也不给写。
  route('/api/mobile/v1/extension/dev/packages', extensionDev.handleDevPackages)
  route('/api/mobile/v1/extension/dev/file', extensionDev.handleDevFile)
  // 整包：手机装开发包也只下这一个 zip，不再逐个拉几百个文件（回退那条已经封了）。
  route('/api/mobile/v1/extension/dev/archive', extensionDev.handleDevArchive)

  // 这一台电脑能给手机装的全部扩展（见 mobile/extension-catalog.js）：
  //  ① 随本插件发布的：只读包内 extensions/ 这一个固定目录，catalog.json 是审核清单；
  //  ② 第三方插件自己带的：profile 里哪个插件的 package.json 声明了 `dshMobileExtensions`，
  //     它那份目录里的每个子目录就是一个扩展，我们这边不认识作者、也不审。
  // 两档共用同一份「能不能装」的判据（入口页 / 体积 / 文件数），文件清单的 size 与 sha256
  // 由宿主扫目录现算，不信任何自报数字；取文件仍先 resolve 再判前缀，不接受任意路径。
  // 能力面与开发包那两条同一档 —— 不暴露 shell / 系统设置 / 任意文件读写，也不给写。
  route('/api/mobile/v1/extension/catalog', (ctx, req, res) => (
    extensionCatalog.handleCatalog(ctx, req, res, undefined, profileNodeModulesOf(ctx))
  ))
  route('/api/mobile/v1/extension/catalog/file', (ctx, req, res) => (
    extensionCatalog.handleCatalogFile(ctx, req, res, undefined, profileNodeModulesOf(ctx))
  ))
  // 整包一次下发（zip → base64），手机下载一个包再本地解包，不再逐文件拉几百次。
  // 随本插件发布那一档读产包脚本预先放好的 `<slug>.zip`；第三方插件自己带的那一档由宿主现打
  // （那台电脑上不会有别人替他打包），所以同样要把 profile 的 node_modules 传进去。
  route('/api/mobile/v1/extension/catalog/archive', (ctx, req, res) => (
    extensionCatalog.handleCatalogArchive(ctx, req, res, undefined, profileNodeModulesOf(ctx))
  ))

  // 分享文件的落地通道（App 把手机分享进来的文件分片传上来，见 mobile/uploads.js）。
  // 手机端没有「把文件交给宿主」的路：图片能进 session.send 的 base64 内容块，其它格式
  // 一律进不去。四条端点只做「收字节 → 落盘」：默认落到 `$DSH_HOME/mobile-inbox/<会话>/<文件名>`（DSH_HOME 未设置时 ~/.dsh；begin 必带会话号），
  // 落盘路径由 App 写成 @提及 再随消息发给宿主；带 `destPath` 时落到那个目录（右栏的
  // 「传到这里」），它必须在 mobile/allowed-zone.js 的允许区内。
  route('/api/mobile/v1/upload/begin', uploads.handleUploadBegin)
  route('/api/mobile/v1/upload/chunk', uploads.handleUploadChunk)
  route('/api/mobile/v1/upload/finish', uploads.handleUploadFinish)
  route('/api/mobile/v1/upload/abort', uploads.handleUploadAbort)

  // 同一个收件目录的出口：上面四条只往里放，这两条报占用、按龄清掉（见 mobile/inbox-clean.js）。
  // 落盘的文件不认识会话，所以没有「删掉这条对话就顺带清掉它传上来的文件」这条路 ——
  // 唯一的出口只能按龄，口径写在那个文件头。
  route('/api/mobile/v1/inbox/status', inboxClean.handleInboxStatus)
  route('/api/mobile/v1/inbox/clear', inboxClean.handleInboxClear)
  // 自动清理开关：默认关，打开后宿主每次启动顺手清一次（面板那颗按钮不受它管）。
  route('/api/mobile/v1/inbox/auto', inboxClean.handleInboxAuto)
  // 过程播报开关（GET 读、POST 写 `{enabled}`）。缺省关；关着时宿主一个钩子都不动手。
  // 与「自动清理」同一个位置：都是这台电脑自己的偏好，跟会话无关。
  route('/api/mobile/v1/narration', narration.handleNarration)

  // 本机画像与学习开关（契约 B 块；实现见 mobile/device-profile.js）：画像每实例一份、
  // 落 dshHome，学习层改为从电脑读；归纳由电脑代问模型，手机不直连模型 / 不花自己额度。
  // 五个端点：GET /device-profile、POST /device-profile/refresh、POST /device-profile/study、
  // GET/POST /learning-switches（同路径按 method 分派）。全走 route() 即包 guarded。
  // 三条 POST 套 postOnly：注册器不分方法，不挡的话 GET 带查询串也能触发重算 / 归纳。
  route('/api/mobile/v1/device-profile', handleDeviceProfile)
  route('/api/mobile/v1/device-profile/refresh', postOnly(handleDeviceProfileRefresh))
  route('/api/mobile/v1/device-profile/study', postOnly(handleDeviceProfileStudy))
  route('/api/mobile/v1/learning-switches', handleLearningSwitches)

  // 电脑上的 DSH 网页版（见 mobile/host-web.js）：App 的内置浏览器要直接用它，而那个页面
  // 只绑在宿主自己的环回端口上、且要一枚一次性登录令牌。令牌是凭据，所以这条**必须**
  // 包 guarded（不是 PUBLIC_ROUTES）——只有已配对设备才拿得到。
  //
  // 它与下面的预览升级是同一件事的两半：这条给手机「去哪儿、带什么」，那条让字节真的流过去
  // （`mode=webapp` 那一档才允许拨回宿主自己的 web 端口）。
  route('/api/mobile/v1/host-web', deps.hostWeb)

  // 远程电脑的两条入口：配对与隧道。**路径一个字没变**，浏览器那条跨源客户端把实例号放在
  // `instance` 查询参数里（WebSocket 升级与 CORS 预检都加不了自定义头），口径是「头优先、
  // 缺头看参数」，判在本文件之外的 `remote/host.cjs`（见 `remote/instance-hint.cjs`）。
  // 注册这里保持精确路径：两条入口都按路径名匹配、忽略查询串，所以不需要多注册一条。
  if (deps.remoteComputers) {
    registerRoute({ kind: 'exact', path: '/api/mobile/v1/remote-computers/pair', handler: deps.remoteComputers.handlePair })
    registerUpgradeRoute({ path: '/api/mobile/v1/remote-computers/tunnel', handler: deps.remoteComputers.handleUpgrade })
  }

  // 语音输入（`docs/voice-input-contract.md`）的三条移动入口：
  //  - capabilities：唯一让 App 做分支的依据（provider 状态、限额、可用语种）；
  //  - transcribe：整段，JSON body `{audio:<base64 WAV>, format, lang}`（E2EE 信封只承载 JSON；
  //    本机调试也接受裸 `audio/wav`，见 voice/routes.js）；
  //  - stream：WebSocket 升级路由，鉴权在服务里做（与 mux / preview 同一档）。
  // 流式那条是 `path:` 手工注册 —— 它不经过 guarded（升级请求要的是一次拒绝或一次握手，
  // 不是 JSON），权限位登记在 mobile/permissions.js 的 MAP 里，测试按同一张表对账。
  route('/api/mobile/v1/voice/capabilities', voice.handleCapabilities)
  route('/api/mobile/v1/voice/transcribe', postOnly(voice.handleTranscribe))
  // 朗读（2026-12-06）：speak-capabilities 让 App 知道宿主装没装官方朗读插件，speak 把文本
  // 交给宿主 textToSpeech 合成、回 WAV。两条都只走 JSON 进、WAV 出，不碰 shell / 任意路径。
  route('/api/mobile/v1/voice/speak-capabilities', voice.handleSpeakCapabilities)
  route('/api/mobile/v1/voice/speak', postOnly(voice.handleSpeak))
  // 语音消息（2026-12-11，契约 §8）：录完一段再发，音频落会话目录并顺带转写。与 transcribe
  // 分成两条是因为语义相反：那条只中转不落盘，这条要落盘且跟着会话一起删（见 voice/note.js）。
  route('/api/mobile/v1/voice/note', postOnly(voice.handleVoiceNote))
  // 自动学习词库：App 把用户说过/发出的内容与「听错→改对」映射报上来，写在电脑侧。
  route('/api/mobile/v1/voice/lexicon/learn', postOnly(voice.handleLexiconLearn))
  if (typeof registerUpgradeRoute === 'function') {
    // 升级处理器在宿主那边只收 `(req, socket, head)`、拿不到插件 ctx。语音流要问宿主
    // （host 适配器的 ctx.speechToText），所以装配层给一路取值器，这里在**升级发生的那一刻**
    // 取 ctx 作为第四参数交给 voice.handleStreamUpgrade（stream.js 已留口）。传取值器而不是
    // 快照：注册发生在装配期，ctx 换代 / 插件重载后快照会指向旧宿主，升级时取到的才是当前
    // 这一代。取值器缺失时（本机调试 / 老装配）退回语音运行时记下的 ctx，见 stream.js 与
    // mobile/voice/runtime.js 的说明。
    registerUpgradeRoute({
      path: '/api/mobile/v1/voice/stream',
      handler: (req, socket, head) => voice.handleStreamUpgrade(
        req, socket, head,
        typeof getVoiceContext === 'function' ? getVoiceContext() : undefined,
      ),
    })
  }
  // 内置浏览器预览（App 侧「点 localhost 链接在内置浏览器里打开」的宿主端一半）。
  //
  // 这是一条 **WebSocket 升级**路由，不是普通 HTTP 路由：手机原生模块按端口在环回监听、
  // 把 WebView 写下的原始字节塞进 WS 二进制帧；宿主这边 lib/relay/preview.js 完成握手后
  // 与 `127.0.0.1:<port>` 双向对搬。中转与局域网代理都**不用改**——中转的升级分发只看
  // 鉴权不看路径，局域网代理更是把任意升级路径原样转给宿主 webServer。
  //
  // 端口用查询串带（`?port=3001`）：宿主的升级匹配按 pathname 精确匹配、**忽略查询串**，
  // 所以下面这个不带查询串的字面量就是那条路由本身。
  //
  // 路径字面量必须与 App 侧 apiPaths.ts 的 preview 一致：test/mobile-routes.test.cjs
  // 就是拿这张表反向核对 App 常量表的。
  registerUpgradeRoute({ path: '/api/mobile/v1/preview', handler: preview.handleUpgrade })

  // 对话页长连接：一条手机 WS 上的双向多路复用（帧契约见 docs/mux-long-connection-design.md §11）。
  // 与 preview 一样是 WebSocket 升级路由，鉴权在服务自己里做（设备凭据有效即可）。
  // mux 已归稳定外壳持有时，升级路由由外壳直接挂（换代不摘、已建立的 WS 不断），这里不再重复注册。
  if (!deps.muxOwnedByShell) registerUpgradeRoute({ path: '/api/mobile/v1/mux', handler: mux.handleUpgrade })

  // 心跳之外再挂一条 OAuth 保活：长期不打开「网络搭建」页，refresh token 也不能闲置过期。
  startAuthKeepAlive()

}

module.exports = { registerMobileRoutes, withTraffic };
