// 2026-12-31：生产装配的 pairingPayloadForHost 整份继承 pairingPayload 的静态方法，修默认精简出码的 TypeError。
// 2026-12-27：推送出口多接一个「配没配推送」的开关：没配就整条链路不碰，不再每轮写发件箱（见 mobile/push-service.js 的 pushConfiguredOf）。
// 2026-12-26：推送出口加 forgetCard 转交——审批 / 提问结算后清掉盘上同卡通知。
// 2026-12-26：推送出口注入回答摘要取值器（读一次历史取最后一句，1.5s 未回即当没有）。
// 2026-12-26：把推送出口的只读状态接给 /push/status（诊断专用），不碰发送语义。
// 2026-12-25：推送出口接上落盘 outbox，插件启动时重放没送出去的通知。
// 本次改动：反馈 6640:19928 —— 生产装配给公用中转传入既有清单源，补上清单拉取链路。
// 本次改动：反馈 6618:19735 —— 设备配置路由改用 sidecar 实绑局域网端口，生成 frpc 配置的 localPort 不再写死。
// 本次改动：语音流断开改从 mobile/voice/routes.js 直接取——吊销成功后不再因错名解构 TypeError 回 500（反馈 5723:17256）。
// 2026-12-19：镜像推送多交一个 blob TTL 取值器（中转注册回执里那条，宿主的续期节拍按它算）。
// 2026-12-18：手机侧中转配置只剩只读投影，装配层的注释按这个口径对齐。
/**
 * 插件实现（随包发布的基础代）：装配路由、移动端 API 网关与 sidecar 生命周期。只做装配——镜像
 * 推送在 `lib/mirror/pusher.cjs`、sidecar 生命周期在 `lib/sidecar-lifecycle.cjs`、路由表在
 * `lib/routes/*`，这些实现不许搬回来（`test/assembly-layer.test.cjs` 钉着）。
 */
// 2026-12-18：sidecar 配置带上 license（激活码），下发到隧道握手。
// 2026-12-18：FRP 地址监听按代次解绑——热重载是蓝绿顺序（新代先挂、旧代后卸），旧代清理若无条件置空会摘掉新代监听，一键搭建拉起 frpc 后地址回写不到 `frpUrl`。
// 2026-12-14：onAuthorized 直接用守卫认下的凭据记录（含旧实例号下的设备），不再只按当前号重查一遍。
// 2026-12-14：agyTranslationEnabled 开关从 relay.json 状态现读，交给 mobile/agy-translation.cjs（默认关）。
// 2026-12-15：缺陷 3903 —— 指纹显式带当前 localFrpcPath，路径变了外壳自动换新 runner。
// 2026-12-17：恢复离线推送最小链路——连总控取设备令牌并下发 control 三格、任务收尾/审批时打 /push/send；不恢复地址上报。
// 出码入口带快隧道此刻的 runner 判活，残留的旧 trycloudflare 地址不许进二维码（反馈 3304:10144）；
// 兜底的「别的线路」：tailcat/p2p 助手就绪但没落点（address/url 空）不算线路，换代后兜底要补起。
// 门面调用统一走 `settle`：停用 / 重载后没有 handle 时裸调 `.catch` 会把桌面宿主打崩；兼容服务挂不上时按本代装载失败处理、交给外壳重试，不许静默当成功。
// 热重载跨代：隧道助手 / 点对点的父地址取值器在挂载时缓存，回滚或半装载后不许现读失效的 `ctx.webServer`。
// 手机侧直连候选补本机公网 IPv4 兜底、LAN 仍在前（反馈 2832）。
// Cloudflare 兜底隧道写独立字段 `cloudflareUrl`（新线路 `kind:'cf'` 上报，不写直连格）。
// 配置 schema 与投影拆到 `lib/relay/config-store.js`，装配层只留装配与状态仓外壳（行数兜底）。
// 远程电脑入口独立装配，手机端路由与权限保持原有边界；桌面两颗图标的显示偏好也落这份 relay.json（默认全开）。
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const { listSignal } = require('./shared/list-signal.js')
const { dshHome } = require('./shared/paths.js')
const core = require('./relay/core.js')
const { RemoteControlSettingsSchema, configOf } = require('./relay/config-store.js')
const pairingApproval = require('./relay/pairing-policy.js')
const { sendJson, sendHtml, htmlEtag } = require('./shared/http-util.js')
// 控制面守卫（localOnly）住外壳的地基里；移动端守卫（guarded）在 lib/mobile/guarded.js（代里），
// 「控制面多挡跨站与 method、移动端只挡 token」这个不对称一眼可见。
const { localOnly, trustedLocalUi, readJson } = require('./http/routing.js')
const { createGuarded } = require('./mobile/guarded.js')
const { registerMobileRoutes } = require('./routes/mobile-api.js')
// 语音流断开是 voice 模块自己的事，直接从它的网关取：经移动端路由表转手时那个名字不在导出面上。
const { dropVoiceDeviceStreams } = require('./mobile/voice/routes.js')
const { registerControlPlaneRoutes, probeLoopbackVerdict } = require('./routes/control-plane.js')
const { mountAgentRoutes } = require('./agent/mount-all.js')
const { hostMetadata, createStatusView } = require('./relay/status.js')
const { authorized, authOutcome, presentedCredential } = require('./mobile/auth.js')
const permissions = require('./mobile/permissions.js') // 权限位/档位/逐路由所需位（见 lib/mobile/permissions.js）
const { readRawBody } = require('./shared/e2ee-request')
const streamRegistry = require('./mobile/stream-registry.js')
const { viaChannel } = require('./shared/via-header')
const { deviceMetaFromHeaders } = require('./shared/device-headers.js')
const { createSidecarLifecycle, createRouteAdopter, createTunnelReconnector, sidecarFingerprint } = require('./sidecar-lifecycle.cjs')
const { createMirrorPusher } = require('./mirror/pusher.cjs')
const { randomBytes } = require('node:crypto')
const { lanUrls, advertisedCandidates, withPublicIpv4Fallback, phoneCandidates, ipv6Candidates, withManualIpv6Candidate, setIpVersionPolicy } = require('./relay/lan-network.cjs')
// 配对二维码的载荷：面板与终端命令共用一份，拼装在 `./relay/pairing-payload.cjs`。
const { pairingPayload, pairingText } = require('./relay/pairing-payload.cjs')
const { mountZeroNews } = require('./zeronews/wiring.cjs')
// 公用中转保底线路：装配动作在 lib/public-relay/wiring.cjs，清单/连接/限流都在同目录。
const { mountPublicRelay } = require('./public-relay/wiring.cjs')
const { DEFAULT_SOURCES } = require('./public-relay/manifest.cjs')
const { createIdentityRotator } = require('./relay/identity-rotate.cjs')
// 总控设备令牌客户端（最小集）：只连 /ws/device 取令牌，不上报地址（见 relay/control-token.js）。
const { createControlTokenClient, createAdoptedControlTokenClient, controlFingerprint } = require('./relay/control-token.js')
// 离线推送出口：完成/失败与审批/提问时直接请求总控 /push/send（见 mobile/push-notify.js）。
const { createPushNotifier } = require('./mobile/push-notify.js')
// 独立推送服务（dsh-push）的目标解析：配了就打它，没配退回总控（见 mobile/push-service.js）。
const { pushSendTargetOf, pushSnapshotOf, pushConfiguredOf, mountPushBootstrap } = require('./mobile/push-service.js')
const { getPushStatus } = require('./mobile/push-status.js')
const { createLanPortPolicy, lanPortLockReason } = require('./relay/lan-port-policy.cjs')
const ingressGuard = require('./relay/ingress-guard.cjs') // 回环入口判据：漂移 / 遮蔽 / 线路落点 / 兜底原因码
// 回环判据的落盘与自动体检接线住在 relay/loopback-auto-wiring.cjs：这里只挂不实现。
const { createLoopbackAutoWiring } = require('./relay/loopback-auto-wiring.cjs')
const { mountTailcat, tailcatFingerprint } = require('./tailcat/wiring.cjs') // 直连隧道：入口 + 落点代理 + 助手会话 + 启停
const { mountP2P, p2pFingerprint } = require('./p2p/wiring.cjs') // 点对点隧道：助手会话 + 落点代理（连接从隧道里进来，不必开回环门）
// FRP 直连：用面板导入的配置拉起本地 frpc（见 lib/frpc/runner.cjs）。
const { createFrpcRunner, frpcFingerprint } = require('./frpc/runner.cjs')
const { setFrpcLocalPathProvider } = require('./frpc/provision.cjs')
// Cloudflare 兜底隧道：装配动作在 lib/cloudflared/wiring.cjs（进程在 runner.cjs）。
const { mountCloudflare, tailcatRouteReady, p2pRouteReady } = require('./cloudflared/wiring.cjs')
// Cloudflare 命名隧道（用户自己账号）的装配在 lib/cloudflared-named/wiring.cjs。
const { mountNamedCloudflare } = require('./cloudflared-named/wiring.cjs')
const { createPreviewService } = require('./relay/preview.js')
const { createMuxService, createMuxAuthorizer, muxFingerprint } = require('./mobile/mux.js')
import { quicPilotEnabledOf, relayAuthorityOf, createQuicPilotDialer } from './quic/dialer.js'
const { mountRemoteComputers } = require('./remote/runtime.cjs')
// 手机打开「电脑上的网页版」时用的那枚一次性登录令牌（见 mobile/host-web.js）。
const hostWeb = require('./mobile/host-web.js')
// 本机设备凭据库：/api/relay/revoke-all 必须同时吊销局域网直连的 dshc_ 凭据，
// 否则「撤销全部授权」只清了中转侧，同网设备仍能用旧凭据直连宿主。
// 入口按两条盘上布局分别找（嵌在插件包内 / 与插件包同级），见 shared/credentials-entry.js。
const credentials = require('./shared/credentials-entry.js').credentialsEntry()
const { createApiProxyService, runtimeProvidesApiProxy } = require('./mobile/host-bridge.js')
const { installApprovalBridge, setPushNotifier: setApprovalPushNotifier } = require('./mobile/approvals.js')
const { installQuestionBridge, setPushNotifier: setQuestionPushNotifier } = require('./mobile/questions.js')
// 目录变更信号：把宿主「命令 / 模型 / 权限预设变了」翻成一条设备流帧（见 mobile/catalog-signal.js）。
const { installCatalogSignal } = require('./mobile/catalog-signal.js')
// 可选的 dsh-agy-link 译文显示：默认关，开关真值每次现读（见 mobile/agy-translation.cjs）。
const { configureTranslation } = require('./mobile/agy-translation.cjs')
const { installNarration } = require('./mobile/narration.js') // 过程播报：默认关，开关真值每步现读
// 「手机上最近来过没有」：守卫记、控制面状态读。单独一个模块，装配层只转交。
const activity = require('./mobile/activity.cjs')
// 可选的真实操作日志：relay.json 配了 activityLogFile 才写（行格式 ai-hub-real-activity-v1，见模块头）。
const { createConfiguredActivityLogger } = require('./mobile/real-activity.cjs')
const { installSessionCleanup } = require('./session-cleanup.cjs')
// 统计的定期采集：账本在 mobile/stats-ledger.cjs，采集规则在 stats-collect.cjs，定时器在
// stats-scheduler.cjs —— 装配层只挂一下（按天归属靠的就是这个节奏）。
const statsScheduler = require('./mobile/stats-scheduler.cjs')
// 扩展卡的宿主侧：`extension_present` 工具、卡状态账本，以及给第三方插件登记宿主动作的服务。
const { installExtensions, installHostActionBridge } = require('./mobile/extensions.js')
// 给模型用的工作区 / 会话能力：列、读、发、停、新建与整理（见 mobile/workspace-tools.js）。
const { installWorkspaceTools } = require('./mobile/workspace-tools.js')
// 给模型用的反馈能力：AI 查清问题后直接提交到分发平台（见 mobile/feedback.js）。
const { installFeedback } = require('./mobile/feedback.js')
const { readCapabilityReport } = require('./host-capabilities.cjs')
const { activeGuard } = require('./host-guard.cjs')
// 桌面端侧栏展开态的快照存储。桌面把这份状态只记在浏览器 localStorage 里，宿主必须
// 有一个落盘处：客户端半边（lib/client.js）上报 → 这里 → 移动端读取。

export const name = 'dsh-mobile-plugin'
// 0.2.0 移除了 `settings.register(namespace, schema, { base, applies })`，所以不注入
// `settings`：配置改由插件自己的 relay.json 存储负责。0.2.0 里也没有 `apiProxy` 服务，宿主 RPC
// 全走 `typertGateway`；`ctx.apiProxy` 的旧形状由 apply 在本 fiber 上 provide 的兼容桥兜住
// （`fiber.store` 里就有，get trap 第一站命中）——漏了这条分支会抛 "without inject"，服务器
// 宿主上 mirror 推送曾整条挂掉。
//
// 只有 `webServer` 是硬依赖：没有它一行路由都注册不上。其余服务**一律不写进 inject**，改成用到
// 时 `ctx.get`——inject 是「缺一个就整行 pending」：`typertGateway` 由后装载的另一行提供、
// `sessions` 来自别的 bundle，任何一个被关掉 / 换掉 / 延迟，代价都是路由、sidecar、配对、二维码
// 一起不出现，日志里只剩一行 pending，手机上表现为「装了插件但完全连不上」。
//
// 取不到时如实降级：宿主 RPC 回 `host-unavailable`（`host-bridge/transport.js` 的 `gatewayOf`
// 每次调用都现取），路由、直连、控制面、镜像照常；实时流保持空闲 + 心跳
// （`host-stream-unavailable`），下一次重连就会接上。
//
// **「解析得到那个包」不等于「宿主一定会提供这个服务」**（反馈 #11）：新版宿主上包名仍解析得到、
// 服务已经删了，把 apiProxy 写进 inject 会让这一行**永远 pending**——apply 整个不跑、一条路由都
// 不注册。所以只 inject `webServer`，apiProxy 改由 apply 里「过一小会儿真服务还没来就自己兜」
// 决定（见下面的装配段）；旧运行时自带真 apiProxy，读它反而必须有 inject。
export const inject = ['webServer']

/**
 * 解析到包之后，等真服务的宽限期。
 *
 * 旧宿主在启动过程中就会 provide 出 apiProxy（本插件通常比它先挂），所以这段时间只用来看
 * 「服务到底来不来」。等不到就说明这是新版宿主：包在、服务没了，必须自己挂兼容桥。
 */
const API_PROXY_GRACE_MS = 3000

export const REMOTE_CONTROL_SETTINGS_NAMESPACE = 'mobile-remote-control'
export { RemoteControlSettingsSchema }

// 0.2.0 之前这份配置注册在宿主 settings 的 `mobile-remote-control` 命名空间里
// （`ctx.settings.register(ns, schema, { base: configOf(state), applies: 'live' })`），
// 写入路径只有 `settings.update()` / `settings.watch()`。0.2.0 里那套 API 已经不存在，
// 于是这里用插件自己的状态文件实现等价的三件事：
//
//   get()    —— 读当前值（就是 relay.json 里那几项）
//   update() —— 按 schema 校验后写回 relay.json（和旧 settings.update 一样拒绝非法值）
//   watch()  —— 进程内变更通知（旧的 settings.watch 用来触发 applyServices）
//
// 代价：桌面「设置」页里不再出现「远程控制」这一项，宿主侧的设置 UI 也不能改它；
// 控制面（/api/relay/config、/api/relay/toggle）和手机端读到的值完全不受影响，
// 因为它们本来就都走这个 store。另一个差别是这里只监听进程内写入，直接在进程外编辑
// relay.json 需要重启宿主才会生效（旧实现同样不会热读文件）。
function createConfigStore(state) {
  const listeners = new Set()
  const notify = () => {
    const next = configOf(state)
    for (const listener of [...listeners]) {
      try { listener(next) } catch { /* 单个订阅者出错不该中断其余订阅者 */ }
    }
  }
  return {
    get: () => configOf(state),
    /**
     * 写配置。`notify: false` 只落盘、不通知订阅者 —— 手机端改「远程控制总开关」时要用它：
     * 订阅者一跑就会重配隧道，而那一发响应还没吐完（详见 mobile/relay-control.js）。
     */
    notify() { notify() },
    async update(patch, options = {}) {
      const next = configOf(state)
      const incoming = patch || {}
      for (const [key, value] of Object.entries(incoming)) {
        if (value === undefined || !(key in next)) continue
        next[key] = value
      }
      // 中转地址那两格要一起收敛：只写 `relayUrl` 而列表原样不动的话，落盘时的清洗会拿旧
      // 列表把新地址盖回去（「改了没生效」且不报错），规则在 `core.applyRelayAddressPatch`。
      core.applyRelayAddressPatch(next, incoming)
      let parsed
      try {
        parsed = RemoteControlSettingsSchema(next)
      } catch (error) {
        throw new Error(`invalid remote-control setting: ${error && error.message ? error.message : String(error)}`)
      }
      core.normalizeRelayAddresses(parsed)
      Object.assign(state, parsed)
      setIpVersionPolicy(state.ipVersionPolicy)
      core.saveState(state)
      if (options.notify !== false) notify()
      return configOf(state)
    },
    watch(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

// 上报给 App 的候选地址（私网优先、没有私网才退公网）住在 `./relay/lan-network.cjs`
// 的 `advertisedCandidates`：那是地址策略，不是装配。这里只把它转交给三处消费点。
// 「手机上最近来过没有」同理，住在 `./mobile/activity.cjs`（守卫记、控制面状态读）。

/**
 * 「发了就不管」的门面调用。
 *
 * hosted 模式下 `syncSidecar` 与各线路的 `reconcile` 都是 `lib/shell/transport-host.js` 的
 * `makeFacade` 方法：外壳 dispose 把 current 置空后，调用返回 undefined，裸调 `.catch` 会
 * **同步**抛 `TypeError: Cannot read properties of undefined (reading 'catch')`。定时器里没人
 * 接这个异常，于是停用/重载后的旧代残留定时器到点就让桌面宿主 exit 1（0.5.177 现场，
 * `Timeout._onTimeout`）。同步抛与异步 reject 一并吞掉，调用方只拿到 undefined。
 */
function settle(fn) {
  try { return Promise.resolve(fn()).catch(() => undefined) } catch { return undefined }
}

function apply(ctx) {
  const hostContext = ctx
  ctx = ctx.isolate('apiProxy')
  // 0.2.0 删掉了 `apiProxy` 服务（宿主 RPC 全走 `ctx.get('typertGateway')`），但插件里 17 个移动端
  // 模块都是 `ctx.apiProxy.<ns>.<method>({rpcId,method,payload}, signal)` + `{result:{ok,value}|...}`
  // 那一套。这里在自己 fiber 上 provide 同形状的兼容服务（cordis 的 get trap 先查 fiber.store，所以
  // **在 0.2.0 上**不许加进 inject —— 加了这一行会永远 pending），内部由 `mobile/host-bridge.js`
  // 翻成 gateway 调用；不用 `class X extends Service`，cordis 只 new「模块本身就是类」的插件，本模块
  // 有 apply。
  //
  // **但旧运行时（≤ 0.1.x）自带 `apiProxy`**（`@deepseek-ai/dsh-host-apiproxy`，由 dsh-web-app 供给），
  // 再 provide 一次会让整棵树加载失败（`service "apiProxy" has been registered at <dsh-mobile-plugin>`），
  // 报错挂在后到的 api-gateway 上，服务器宿主曾因此完全起不来；旧运行时的桥也翻译不动。兼容服务
  // 建在本代独立作用域（`ctx.isolate`），与宿主根作用域不冲突，所以可以
  // **启动即提供**：优先取宿主的真 apiProxy，取不到才走兼容桥。判据同源：0.1.x 自带真 apiProxy
  // （审批帧与回答走得通），0.2.x 才需要兼容桥与审批桥（见 mobile/approvals.js 的文件头）。
  const hasHostApiProxy = runtimeProvidesApiProxy()
  /** 装配层自己的告警出口：拿不到 logger 也照样往下走，不打日志不是失败。 */
  const warn = (message, ...rest) => {
    try { ctx.logger?.warn?.(`${name}: ${message}`, ...rest) } catch { /* 日志本身不许反噬装配 */ }
  }
  /**
   * 每一块装配各自兜住：一块挂不上只留一行日志，剩下的照常启动。
   *
   * 代价说清楚：别人撞了同一个路由、先占了一个服务名，缺的必须是**那一块**，不能是整张
   * 移动 API —— 装配层里一个没兜住的 throw 会让 fiber 回滚，已经注册好的路由一起消失。
   */
  const mount = (label, fn) => {
    try { return fn() } catch (error) {
      warn(`${label} 没有挂上：%s`, error?.message || error)
      return undefined
    }
  }
  // 推送出口与镜像调度器都晚绑定：桥可能早于它们装，建好之后再往里填（标题取调度器的会话名）。
  let pushNotify = null, mirror = null
  const notifyInteraction = (sessionId, card, hints) => {
    if (!pushNotify) return
    try { void pushNotify.notifyInteraction(sessionId, card, { ...(hints && typeof hints === 'object' ? hints : {}), title: mirror?.sessionTitleOf?.(sessionId) }) } catch { /* 推送失败不影响建卡 */ }
  }
  // 卡片结算后让推送出口清掉同卡的重放条目；出口晚绑定，调用时现取。
  notifyInteraction.forgetCard = (sessionId, rpcId) => { try { pushNotify?.forgetCard?.(sessionId, rpcId) } catch { /* 推送出口的问题不影响结算 */ } }; setApprovalPushNotifier(notifyInteraction); setQuestionPushNotifier(notifyInteraction)
  /**
   * 取宿主自己那份 apiProxy（旧运行时）。新版宿主上没有这个服务，取不到就回 null。
   *
   * 必须判 `typeof hostContext.get === 'function'`：老宿主上的 cordis 未必有 `ctx.get`，
   * 裸调会在定时器回调里抛出去（被进程级错误边界吞掉、进程不死），apiProxy 就再也补不上，
   * 手机侧会永久报「without inject」。本文件其它取宿主服务的地方都这么判。
   */
  const hostApiProxy = () => {
    try { return typeof hostContext.get === 'function' ? hostContext.get('apiProxy') : null } catch { return null }
  }
  /**
   * apiProxy **启动即提供**；走宿主真服务还是网关兼容桥由 host-bridge 的 createApiProxyService
   * 推迟到调用那一刻决定。插件刚启动 / 刚换代的瞬间被打到也不会读到「还没提供的服务」，不会抛
   * `cannot get property "apiProxy" without inject`（「加载会话列表失败」就是这条）。
   *
   * 这里刻意**不包 mount 的逐块兜住**：兼容服务没挂上，整张移动端读接口（会话、工作区…）都会
   * 一路 500。此时把这一代当「装载成功」是最坏的结果——外壳专为「apiProxy 晚到」准备的重试/
   * 回退再也触发不了，一次瞬时挂载失败会被固定成永久 500，只能手动重启。所以失败要如实抛出，
   * 让这一代按装载失败处理，交给外壳的重试接上。
   */
  const provideApiProxy = () => ctx.reflect.provide('apiProxy', createApiProxyService(ctx, hostApiProxy))
  /** 两条帧桥（审批 / 提问）：旧宿主自带真服务时由它处理、不装；新版宿主才补上。 */
  const installFrameBridges = () => {
    mount('审批桥', () => ctx.effect(() => installApprovalBridge(ctx), `${name}: host approval bridge`))
    mount('提问桥', () => ctx.effect(() => installQuestionBridge(ctx), `${name}: host question bridge`))
  }
  provideApiProxy()
  // 目录变更信号与 apiProxy 无关：宿主事件直接订，缺能力时自己退化成空清理函数。
  ctx.effect(() => installCatalogSignal(ctx), `${name}: catalog signal bridge`)
  if (!hasHostApiProxy) installFrameBridges()
  else {
    // 解析到包只说明「宿主可能是旧版」：新版宿主上包名还在、`apiProxy` 服务已经没了
    // （2026-11-02 反馈 #11）。给它一会儿把真服务 provide 出来；到点还没有，就按新版宿主
    // 补上两条帧桥（apiProxy 本身上面已经提供，届时自动走兼容桥）。
    const timer = setTimeout(() => {
      if (hostApiProxy()) return
      warn('等不到宿主的 apiProxy，按新版宿主装配兼容桥')
      installFrameBridges()
    }, API_PROXY_GRACE_MS)
    timer.unref?.()
    ctx.effect(() => () => clearTimeout(timer), `${name}: host apiProxy grace timer`)
  }

  const state = core.loadState()
  // 先把出站协议族策略设进候选/上报那一层（本进程），httpOnly 时 IPv6 候选从这里起就不产出。
  setIpVersionPolicy(state.ipVersionPolicy)
  // 这台机器上是否还绑着远程电脑：关掉手机「局域网直连」时，只要还有远程电脑，局域网监听口
  // 仍要开着给它们用。启动时从凭据库读一次，之后由 add/remove 回调更新。
  let hasRemoteBindings = false
  try { hasRemoteBindings = credentials.listRemoteComputers(state.instanceId).length > 0 } catch { hasRemoteBindings = false }
  // 生成绑定信息时临时开局域网：第一台电脑绑定前还没有绑定记录，局域网口不会自动开，
  // 邀请里也就带不上内网地址；用户点「生成绑定信息」说明正要绑定，先开一段兜底。
  let inviteLanPending = false
  let inviteLanTimer = null
  // 定时器随本代退场：停用/重载后旧代闭包已拿不到 handle，残留的 TTL 到点就是在定时器里抛。
  // 只在这里登记一次；requestLanForInvite 每次都只换 inviteLanTimer，不重复注册 effect。
  ctx.effect(() => () => { clearTimeout(inviteLanTimer); inviteLanTimer = null }, `${name}: invite LAN timer`)
  // 有效局域网开关：手机自己的选择、还有远程电脑绑着，或正在生成绑定信息。
  const effectiveLanEnabled = () => Boolean(state.lanEnabled) || hasRemoteBindings || inviteLanPending
  function requestLanForInvite(ttlMs) {
    inviteLanPending = true
    clearTimeout(inviteLanTimer)
    inviteLanTimer = setTimeout(() => { inviteLanPending = false; settle(() => syncSidecar()) }, Math.max(1000, Number(ttlMs) || 10 * 60 * 1000))
    inviteLanTimer.unref?.()
    return settle(() => syncSidecar())
  }
  // 0.2.0 之前是 `ctx.settings.register(REMOTE_CONTROL_SETTINGS_NAMESPACE,
  // RemoteControlSettingsSchema, { base: configOf(state), applies: 'live' })`，
  // relay.json 是这个命名空间的种子。现在由 createConfigStore 直接以 relay.json
  // 为准（见那里的说明与代价）。
  const settings = createConfigStore(state)
  Object.assign(state, settings.get())
  // 实例历史密钥（HK）的取值器：缺失时惰性生成并落盘（relay.json 单一真源）。配对响应、
  // `/api/mobile/v1/history-key` 与镜像推送三条路共用这一个入口。
  const getHistoryKey = () => core.ensureHistoryKey(state)

  // 原端口优先；只有 worker 已监听并完成本地发布后才采纳新入口。
  const lanPorts = createLanPortPolicy({ state, saveState: core.saveState })
  const { port: lanPortInUse, resolve: resolveLanPort } = lanPorts
  let syncNetwork = () => {}
  let forwardingConfigured = () => false
  // 上一拍同步过的局域网端口：健康轮询每 10 秒也叫一次 syncNetwork，ZeroNews 不能跟着每拍都重跑
  // 一遍 CLI；启动那次由 ZeroNews 自己的挂载 effect 拉起来，这里只认之后的真实变更。
  let lastNetworkPort = lanPortInUse()
  const portLock = () => lanPortLockReason(state)
  // 控制面在挂路由时把「记判据 → 算信号 → 重报」这一份 applier 交回来；自动体检共用它。
  let verdictApplier = () => {}
  // 回环判据落盘与开机自动体检：建好控制面 before 才拿到 applier，先放声明后面再赋值。
  let loopbackAuto = { note: verdict => ingressGuard.noteLoopback(verdict), start: () => {}, stop: () => {}, onLan: () => {} }
  const onLanState = lan => {
    lanPorts.apply(lan)
    // 局域网绑定 / 端口变化时立刻拨一次回环，不等面板看或周期复查。
    loopbackAuto.onLan(lan)
    // 专属入口被占后内核另分的端口要落盘；notify:false 只写盘，不再触发一轮重配。
    const ingress = Number(lan?.ingressPort)
    if (Number.isInteger(ingress) && ingress > 0 && state.tunnelIngressPort !== ingress) {
      void settings.update({ tunnelIngressPort: ingress }, { notify: false }).catch(() => undefined)
    }
    syncNetwork()
  }
  const advertisedLanPort = () => sidecarLifecycle.getAdvertisedLanPort()
  // 隧道状态取值器在下面 sidecar 装配完成后才拿到，这里先放占位，装配完换成权威那个。
  let relayConnectedOf = () => false
  // 父进程地址（宿主 web 的端口 / 绑定地址）在这一代挂载时取一次缓存住。下面交给稳定外壳的
  // 隧道助手 / 点对点 provider 取值器会被外壳**跨代**持有并回调：换代回滚或半装载失败时，交出
  // 这些闭包的那一代 ctx 已 inactive，现读 `ctx.webServer` 会抛 "cannot get required service
  // webServer in inactive context"，经 tunnel-forwarder 的 forwardRequest 放大成 Host 致命异常
  // （GitHub issue #42）。宿主 web 端口 / 绑定地址在进程生命周期内固定，缓存值与现读一致。
  const webPortForSidecar = ctx.webServer.port
  const webHostForSidecar = ctx.webServer.host
  let tailcatHost = null
  try { tailcatHost = typeof ctx.get === 'function' ? ctx.get('dshMobileTransportTailcat') || null : null } catch { tailcatHost = null }
  // 直连隧道：优先用稳定外壳持有的那份（换代不重建入口/助手，直连不断）；外壳不在时本地挂载兜底。
  const tailcatProviders = { getState: () => state, saveState: s => core.saveState(s), lanEnabled: () => state.lanEnabled, lanPort: lanPortInUse, webPort: () => webPortForSidecar, webHost: () => webHostForSidecar, hostName: () => state.name }
  const tailcat = tailcatHost && typeof tailcatHost.ensure === 'function'
    ? tailcatHost.ensure({ providers: tailcatProviders, mount: mountTailcat, fingerprint: tailcatFingerprint() })
    : mountTailcat({ mount, warn, state, saveState: core.saveState, lanEnabled: () => state.lanEnabled, lanPort: lanPortInUse, webPort: () => webPortForSidecar, webHost: () => webHostForSidecar, hostName: () => state.name, ctx, name })
  let p2pHost = null
  try { p2pHost = typeof ctx.get === 'function' ? ctx.get('dshMobileTransportP2P') || null : null } catch { p2pHost = null }
  // 点对点隧道：优先用稳定外壳持有的那份（换代不重建助手/落点，直连不断）；外壳不在时本地挂载兜底。
  const p2pProviders = { getState: () => state, saveState: s => core.saveState(s), localPort: lanPortInUse, lanEnabled: () => state.lanEnabled, lanPort: lanPortInUse, webPort: () => webPortForSidecar, webHost: () => webHostForSidecar }
  const p2p = p2pHost && typeof p2pHost.ensure === 'function'
    ? p2pHost.ensure({ providers: p2pProviders, mount: mountP2P, fingerprint: p2pFingerprint() })
    : mountP2P({ mount, warn, state, saveState: core.saveState, localPort: lanPortInUse, lanEnabled: () => state.lanEnabled, lanPort: lanPortInUse, webPort: () => webPortForSidecar, webHost: () => webHostForSidecar, ctx, name })
  // 回环入口判据：漂移沿用端口策略已有的账，遮蔽只看自检记进来的结论（探测失败不算证据）。
  const ingressSignals = () => ingressGuard.signalsOf({
    requestedPort: state.lanPort, boundPort: lanPortInUse(),
    drifted: lanPorts.adjusted(), loopbackBlocked: ingressGuard.snapshot().state === 'blocked',
  })
  const tunnelPortFor = provider => ingressGuard.tunnelPortOf({
    ingressPort: ingressGuard.ingressPortOf(state), lanPort: lanPortInUse(),
    signals: ingressSignals(), provider,
  })
  // 有没有**别的**公网线路：兜底隧道自己那条不算。判「要不要再起一条兜底」只能用它，
  // 否则 Cloudflare 一拿到地址就被自己算成「已有线路」，刚起就停、来回抖。
  const hasOtherRoute = () => Boolean(state.frpUrl || state.zeroNewsUrl || state.jdxbUrl || state.customRoutes?.length)
    || relayConnectedOf() || tailcatRouteReady(tailcat?.status?.()) || p2pRouteReady(p2p?.status?.())
  // 面板那个原因码用这一份：兜底已经顶上了就不该再报「还有问题让用户处理」。
  const hasUsableRoute = () => hasOtherRoute() || Boolean(state.cloudflareUrl || state.cloudflareNamedUrl)

  // sidecar 子进程的全部生命周期：起停、配置下发、自重启、健康轮询。
  // **传输进程归稳定外壳**：优先取外壳持有的那份（换代时它不重启，隧道跨代存活）；外壳不在
  // （实现被单独挂载 / 测试）时退回本地创建，行为与从前一致。配置由这一代组装后交给它。
  // 下发配置的闭包同样会被外壳持有的 sidecar 跨代调用，沿用上面挂载时缓存的父端口 / 绑定地址，
  // 免得本代 ctx 已 inactive 时现读 ctx.webServer 抛错，把重启与配置下发全打挂（隧道、frpc、P2P）。
  const buildSidecarConfig = (lanPort) => ({ enabled: state.enabled, relayUrl: state.relayUrl, relayUrls: core.relayAddressesOf(state).relayUrls, instanceId: state.instanceId, previousInstanceId: state.previousInstanceId || '', pairingCode: state.pairingCode, pairingTicket: state.pairingTicket || '', pairingTier: permissions.isKnownTier(state.pairingTier) ? state.pairingTier : permissions.DEFAULT_TIER, name: state.name, upstreamPort: webPortForSidecar, upstreamHost: webHostForSidecar, lanPort, lanPortLockReason: portLock(), lanEnabled: effectiveLanEnabled(), lanDiscoveryEnabled: state.lanDiscoveryEnabled !== false, lanSecret: state.lanSecret, registerSecret: state.registerSecret, license: state.license, tunnelIngressPort: state.tunnelIngressPort || 0, ipVersionPolicy: state.ipVersionPolicy })
  let hostedSidecar = null
  try { hostedSidecar = typeof ctx.get === 'function' ? ctx.get('dshMobileSidecarHost') || null : null } catch { hostedSidecar = null }
  // pluginLibDir 显式传本代目录（re-fork 前清的是正在跑的这份缓存）；buildConfig 字段集是 worker 启动契约
  // （pairingTicket/pairingCode 必传，漏了局域网配对会报错）。token 由外壳跨代给同一份。
  const makeSidecarLifecycle = ({ token } = {}) => createSidecarLifecycle({ ctx, lanPortInUse, resolveLanPort, onLanState, pluginLibDir: path.dirname(fileURLToPath(import.meta.url)), buildConfig: buildSidecarConfig, token })
  const sidecarLifecycle = !hostedSidecar ? makeSidecarLifecycle()
    : typeof hostedSidecar.adopt === 'function' ? hostedSidecar.adopt({ fingerprint: sidecarFingerprint(), create: makeSidecarLifecycle })
      : (hostedSidecar.lifecycle || hostedSidecar)
  // 把这一代的配置来源交给 sidecar（外壳持有的那份也走这里）。换代时新的一代重新注入，
  // 之后补推配置因签名不变不会重建隧道——连接不断。
  if (typeof sidecarLifecycle.setProviders === 'function') {
    sidecarLifecycle.setProviders({
      buildConfig: buildSidecarConfig,
      lanPortInUse,
      resolveLanPort,
      onLanState,
      pluginLibDir: path.dirname(fileURLToPath(import.meta.url)),
    })
  }
  const { sidecarToken, syncSidecar, restartSidecar, tunnelConnected } = sidecarLifecycle
  const reconnectTunnel = createTunnelReconnector(sidecarLifecycle, async () => { await resolveLanPort(); return buildSidecarConfig(lanPortInUse()) })
  relayConnectedOf = tunnelConnected

  // 身份冲突时换身份：实现在 relay/identity-rotate.cjs，装配层只把它挂上（含重入保护）。
  // 换号后把本机签发的设备凭据整体迁到新号（凭据库归本进程），否则换第二次会甩下更早配对的手机。
  // publicRelayFacade 前向声明：换号回调要在装配这条线路之前挂上，实际触发在装配完成之后。
  let publicRelayFacade = null
  // 换完用新号立刻重拨总控（不等那轮退避）。`control` 在下面几行才建，这里只交取值闭包，
  // 调用发生在装配完成之后。
  const syncControl = () => control.sync()
  const rotateNow = createIdentityRotator({ state, rotateIdentity: core.rotateIdentity, saveState: core.saveState, syncSidecar, syncControl, migrateCredentials: (toId) => credentials.reassignInstance(toId), migrateConnections: (fromId, toId) => { streamRegistry.reassignInstance(fromId, toId); preview.reassignInstance(fromId, toId); if (typeof mux.reassignInstance === 'function') mux.reassignInstance(fromId, toId); else mux.dropAll?.() }, onIdentityChanged: () => { try { publicRelayFacade?.rebind?.() } catch {} } })

  // 总控设备令牌：只连 /ws/device 拿令牌，地址目录上报已下线（见 relay/control-token.js）。
  // 优先用**稳定外壳**持有的那份（换代不断开注册连接）；外壳不在时本地创建兜底。
  let controlHost = null
  try { controlHost = typeof ctx.get === 'function' ? ctx.get('dshMobileTransportControl') || null : null } catch { controlHost = null }
  // `onIdentityConflict` 是「这个实例号的令牌和总控存的对不上，换号才能出来」的出口：客户端连续
  // 收到几次就调它（见 relay/control-token.js），换号由 identity-rotate 完成并顺带重连。
  const controlProviders = { getState: () => state, persist: () => core.saveState(state), log: (...args) => warn(...args), onIdentityConflict: () => rotateNow() }
  const control = controlHost && typeof controlHost.adopt === 'function'
    ? controlHost.adopt({ fingerprint: controlFingerprint(), create: store => createAdoptedControlTokenClient(store) })
    : controlHost && controlHost.client ? controlHost.client : createControlTokenClient(controlProviders)
  if (controlHost && controlHost.client && typeof controlHost.setProviders === 'function') controlHost.setProviders(controlProviders)
  const controlOwnedByShell = Boolean(controlHost && controlHost.client)

  // 离线推送出口（完成/失败 + 审批/提问卡）：直接请求总控，中转不再管推送。
  // 鉴权用本机那枚总控设备令牌；还没拿到令牌（没连过总控）就安静跳过，下次收尾再试。
  pushNotify = createPushNotifier({
    // 推送出口的目标与「配没配」同源、都从 state 现算。目标：优先独立推送服务，没配就退回总控，
    // 两边都没配回 null。enabled：没配（relay.json 里 push* / controlUrl 全空）时整条链路不碰 ——
    // 不读历史、不发请求、不写发件箱、不留重试日志；「配了但令牌还没到」仍走发件箱补发。
    controlTarget: () => pushSendTargetOf(state), enabled: () => pushConfiguredOf(state),
    workspaceIdOf: ({ sessionId }) => require('./mobile/workspace-id.js').workspaceIdOf(ctx, { sessionId }),
    // 完成推送正文的回答摘要：读一次历史取最后一句，1.5s 内没回 / 抛错 / 形状不对都回 null（正文退回符号，见 mobile/push-notify.js）。
    previewOf: (sessionId) => Promise.race([require('./mobile/session-preview.js').sessionPreviewFor(ctx, { sessionId, updatedAt: Date.now(), running: false }, { forceHistory: true }).then((preview) => (preview && preview.lastMessage && typeof preview.lastMessage.text === 'string' ? preview.lastMessage.text : null), () => null), new Promise((resolve) => { setTimeout(() => resolve(null), 1500).unref?.() })]),
    instanceId: () => state.instanceId,
    // 此刻开着流的手机：它已经在长连接上拿到这一轮、自己弹了本地通知，别再让苹果推一遍。
    onlineDeviceIds: () => streamRegistry.deviceIds(state.instanceId),
    // 通知发件箱落在 DSH 数据目录，不写仓库；与 relay.json 同一个家目录，换 profile 不串。
    outboxFile: path.join(dshHome(), 'mobile-push-outbox.json'),
  })
  // 启动时加载上次没送出去的通知并重放；这一代停用时停掉重试定时器。
  mount('推送发件箱', () => ctx.effect(() => { pushNotify.startOutbox(); return () => pushNotify.stopOutbox() }, `${name}: push outbox`))
  // 推送凭据自举：没配推送服务的人第一次启动就用内置入口换一对 key（用户什么都不用填）。
  mountPushBootstrap({ mount, ctx, name, state, saveState: (next) => core.saveState(next) })

  // 镜像推送调度器：会话事件立即推，后台循环每个 tick 补推一个冷会话；凭据摘要由装配层给取值器（凭据库归本进程），中转靠它认离线缓存的读者。
  // 镜像清单信封的判据（全部设备都能解 + 有 HK）住在 pusher 里，这里只交两个取值器。
  mirror = createMirrorPusher({ ctx, tunnelConnected, getSidecar: sidecarLifecycle.getSidecar, lastMobileAt: activity.snapshot, credentialDigests: () => credentials.activeDigests(state.instanceId), getHistoryKey, mirrorDevices: () => credentials.listDevices(state.instanceId), instanceId: () => state.instanceId, notifyTurnEnded: pushNotify.notifyTurnEnded, blobTtlSeconds: () => sidecarLifecycle.getSnapshot()?.tunnel?.blobTtlSeconds ?? null })
  // 隧道刚连上时补推一次全量：未连通期间每轮推送都被 worker 以 503 拒绝。
  const offTunnelUp = sidecarLifecycle.onTunnelUp(() => {
    void mirror.pushMirror()
  })
  // 择路选中了一条不是队首的地址 → 写回 `relay.json`（规则与理由见 sidecar-lifecycle 的 createRouteAdopter）。
  const adoptRoute = createRouteAdopter({ state, settings, warn })
  const offRouteAdopted = sidecarLifecycle.onRouteAdopted((route) => {
    void adoptRoute(route)
  })
  // 外壳持有传输进程时，订阅要随这一代退订：否则换代后旧的 mirror 闭包还挂在
  // 宿主订阅表里，隧道再连上会把已卸载对象当活的用。换代不 stop 隧道，只退订「这一代的东西」。
  ctx.effect(() => () => {
    try { if (typeof offTunnelUp === 'function') offTunnelUp() } catch { /* ignore */ }
    try { if (typeof offRouteAdopted === 'function') offRouteAdopted() } catch { /* ignore */ }
  }, `${name}: sidecar host subscriptions`)

  if (hostedSidecar) {
    // 启动幂等：首次由外壳那份 boot 完成（自带一次 sync）；换代再调只补推配置，因配置签名不变
    // worker 不会重建隧道——连接因此不断。
    const wasStarted = typeof sidecarLifecycle.isStarted === 'function' ? sidecarLifecycle.isStarted() : false
    sidecarLifecycle.start()
    if (wasStarted) settle(() => syncSidecar())
  } else {
    mount('sidecar', () => ctx.effect(() => sidecarLifecycle.start(), `${name}: facade sidecar`))
  }
  // 总控令牌：启用时连上去取令牌，停用时断开。与 sidecar 各自独立。
  if (!controlOwnedByShell) {
    mount('总控令牌', () => ctx.effect(() => {
      control.start()
      return () => control.stop()
    }, `${name}: control token client`))
  }
  mount('镜像推送', () => ctx.effect(() => mirror.start(), `${name}: mobile mirror sync`))

  // ZeroNews 线路：二进制获取、浏览器登录、建隧道与写回都在 wiring/runner/provision，装配层只挂一下。
  const zeroNews = mountZeroNews({ mount, warn, settings, getState: () => state, ctx, name, portOf: () => tunnelPortFor('zeronews'), onRouteStale: () => cloudflare?.reconcile?.(), probeLoopback: port => probeLoopbackVerdict(port), noteLoopbackVerdict: verdict => loopbackAuto.note(verdict) })
  // 公用中转是绝对队尾的保底：清单空就零连接，不占端口、不进手机配置口、用户无感。
  // 就绪状态由 wiring 写回 relay.json 的 publicRelay 五格，providerLinesOf 随心跳/配对上报 transport:'public'。
  // 2026-12-14：publicRelayFallback 显式 false 时不装配公用中转保底，开关从 relay.json 的配置投影里读。
  const publicRelay = mountPublicRelay({ enabled: settings.get().publicRelayFallback !== false, manifestSources: DEFAULT_SOURCES, mount, warn, settings, getState: () => state, ctx, name, upstreamPortOf: () => ctx.webServer.port, upstreamHostOf: () => ctx.webServer.host, ipVersionPolicy: state.ipVersionPolicy })
  publicRelayFacade = publicRelay
  // ZeroNews 状态 / 连接 / 断开给面板（见 lib/zeronews/wiring.cjs）。

  ctx.effect(() => {
    // Profiles without the optional tools injection still support core remote control.
    try { installSessionCleanup(ctx) } catch (error) {
      if (!String(error).includes('without inject')) throw error
    }
    return undefined
  }, `${name}: session cleanup tool`)
  ctx.effect(() => {
    // 卡状态账本与三条路由不靠这个工具，所以缺 tools 注入时只少一个工具，别把整块装配丢掉。
    try { installExtensions(ctx) } catch (error) {
      if (!String(error).includes('without inject')) throw error
    }
    return undefined
  }, `${name}: extension tool`)
  ctx.effect(() => {
    // 第三方插件在 apply(ctx) 里登记宿主动作的入口。与 tools 注入无关，精简宿主上没有
    // reflect.provide 时静默跳过；缺了它只是插件没法登记电脑侧动作，卡状态与路由照常工作。
    installHostActionBridge(ctx)
    return undefined
  }, `${name}: host action registration`)
  ctx.effect(() => {
    // 与上面两块同一口径：没有 tools 注入的 profile 只少这个工具。
    try { installWorkspaceTools(ctx) } catch (error) {
      if (!String(error).includes('without inject')) throw error
    }
    return undefined
  }, `${name}: workspace tool`)
  // 反馈工具：设备身份从凭据库取（手机每条请求都上报，宿主写回记录），提交到分发平台。
  // hostVersion 从同进程的宿主版本台账取（host.js 启动时写入），作为 Harness 版本上报。
  // 用 `ctx.inject` 挂一个等 `tools` 的子作用域，而不是直接 `ctx.get('tools')` 注册：注册记在
  // 这个子 fiber 名下，热重载换代时随旧代卸掉。直接注册只记在共享的服务上，下一次重载会被
  // 判「dsh_feedback 已经注册过」而整代装载失败。
  mount('反馈工具', () => ctx.inject(['tools'], (scoped) => {
    try { installFeedback(scoped, { credentials, instanceId: () => state.instanceId, hostVersion: () => readCapabilityReport()?.runtimeVersion || '' }) } catch (error) {
      if (!String(error).includes('without inject')) throw error
    }
  }))
  mount('统计采集', () => ctx.effect(() => statsScheduler.start(ctx, () => listSignal.watching() || streamRegistry.size() > 0 || Date.now() - activity.snapshot().lastMobileAt < 60_000), `${name}: stats collect`))
  mount('过程播报', () => ctx.effect(() => installNarration(ctx), `${name}: process narration`))

  const baseStatus = createStatusView({
    state,
    webServerPort: ctx.webServer.port,
    getSidecarSnapshot: sidecarLifecycle.getSnapshot,
    lanPortInUse: advertisedLanPort, // 手机该拨的端口：sidecar 实绑值
    getLanPortAdjusted: lanPorts.adjusted,
    getSidecarState: sidecarLifecycle.getState,
    getSidecarRestarts: sidecarLifecycle.getRestarts,
    getSidecarRestartedAt: sidecarLifecycle.getRestartedAt,
    getSidecarRestartError: sidecarLifecycle.getRestartError,
    getLanRecovery: lanPorts.recovery,
    getMirrorPush: mirror.getMirrorPush,
    // 直连隧道那一格：手机轮询 `/status` 时据此自己把通道加进来。
    getTailcat: () => (tailcat ? tailcat.status() : null),
    // 点对点隧道那一格：手机轮询 `/status` 时据此把这条通道也算进来。
    getP2P: () => (p2p ? p2p.status() : null),
    // 公用中转保底线路那一格：`/status` 据此看它连没连上清单里的服务器（清单空则连不上）。
    getPublicRelay: () => (typeof publicRelay?.status === 'function' ? publicRelay.status() : null),
    getLanPortLock: portLock,
    // 面板 / 手机读到的入口全景：实绑入口、是否被绕开、冲突类型、兜底原因码与线路级问题。
    // routeIssue 与 fallbackReason 分开：后者说「兜底也顶不上、要用户接着处理」，前者只说
    // 「这条线路自己落点不对」——兜底已经顶上时也要让用户看见旧隧道该去哪改。判据在 ingress-guard。
    getIngressView: () => {
      const signals = ingressSignals()
      const ingressPort = ingressGuard.ingressPortOf(state)
      const { fallbackReason, routeIssue } = ingressGuard.routeIssueOf({
        signals, ingressPort, hasUsableRoute: hasUsableRoute(),
        cloudflareAvailable: cloudflare.status().available === true,
        portLocked: Boolean(portLock()), externalTarget: forwardingConfigured() || Boolean(state.manualLanUrl || state.manualIpv6Url || state.manualTcpUrl),
        provider: state.zeroNewsUrl ? 'zeronews' : '', hasLegacyTunnel: Boolean(state.zeroNewsUrl),
        legacyTunnelPort: tunnelPortFor('zeronews'),
      })
      return { ingressPort, bypassing: signals.needsBypass, conflict: signals.conflict,
        fallbackReason, routeIssue }
    },
  })
  /**
   * QUIC 试点诊断只在开关打开时挂到状态上；关着时 `status()` 返回的仍是原来那份对象，
   * 老手机与既有守卫看到的字段一字不改。取值器延后到 preview 造好之后才生效。
   *
   * 判据在**取值时**现读开关：拨号器现在挂载时就造好（运行时打开开关也要生效），
   * 若照旧用「挂载那一刻开关是不是开的」判，状态会在关着时也挂一份全零的 QUIC 诊断。
   */
  let quicStatsOf = () => null
  const quicPilotStatsOf = () => (quicPilotEnabledOf(state) ? quicStatsOf() : null)
  const status = () => {
    const snapshot = baseStatus()
    const quic = quicPilotStatsOf()
    return quic ? { ...snapshot, quicPilot: quic } : snapshot
  }
  function applyServices() {
    settle(() => syncSidecar())
    // 总控入口可能在这次配置里被填上 / 清空：跟着复核一次（清空 = 断开并停止重连）。
    settle(() => control.sync())
  }
  // 回环判据的落盘与自动体检：探测时机在 relay/loopback-auto，记账在 relay/ingress-verdict-store，
  // 这里只把依赖交进去。apply 用迟绑定的 verdictApplier，控制面挂路由时会把它填成同一份 applier。
  loopbackAuto = createLoopbackAutoWiring({
    state, core, guard: ingressGuard, status, warn,
    // 轻量回环 health：自动体检专用，只有真收到别人的应答才算被抢；一次超时只是没证据。
    probe: port => probeLoopbackVerdict(port),
    apply: verdict => verdictApplier(verdict),
  })
  /**
   * 一条路由挂不上只丢这一条。
   *
   * `webServer.register` 对重复地址是抛错（另一个插件用了同一个路径、上一代没卸干净都在
   * 这一类），而这个调用本来就在 effect 里 —— 让它抛出去会把整个 fiber 带走，连已经挂上
   * 的几百条一起消失。所以这里逐条兜住，日志里留下路径，别让手机端拿到一片 404。
   */
  const mountRoute = (route, upgrade) => mount(`路由 ${route.path}`, () => ctx.effect(() => {
    try { return upgrade ? ctx.webServer.registerUpgrade(route) : ctx.webServer.register(route) } catch (error) {
      warn('路由 %s 没挂上：%s', route.path, error?.message || error)
      return () => {}
    }
  }, `${name}: ${route.path}`))
  function registerRoute(route) {
    mountRoute(route)
  }

  // FRP 直连：用导入的配置拉起本地 frpc。端口每次启动都按插件的实绑端口对齐；宿主重启时
  // 若上次是启用状态就自动再拉起。**进程归稳定外壳**：换代不重启 frpc，直连不断；外壳不在
  // （实现被单独挂载 / 测试）时本地创建兜底，行为与从前一致。端口来源交回外壳，换代只更新它。
  let frpHost = null
  try { frpHost = typeof ctx.get === 'function' ? ctx.get('dshMobileTransportFrp') || null : null } catch { frpHost = null }
  const frpRunner = frpHost && typeof frpHost.adopt === 'function' ? frpHost.adopt({ fingerprint: frpcFingerprint(undefined, state.localFrpcPath), create: createFrpcRunner }) : createFrpcRunner({ portOf: () => tunnelPortFor('frp') })
  setFrpcLocalPathProvider(() => state.localFrpcPath)
  // 兜底只在「需要绕开且没有别的公网线路」时由 wiring 自动起；落点同样走判据给出的端口。
  const cloudflare = mountCloudflare({ mount, warn, state, settings, portOf: () => tunnelPortFor('cloudflare'), signals: ingressSignals, hasUsableRoute: hasOtherRoute, ctx, name })
  // 出码这一处把「快隧道此刻在不在跑」交给配对载荷：状态里上代残留的地址不进二维码。
  // 静态方法整份继承（filterInclude / parseInclude / pairingHasAddress / DEFAULT_PAIRING_INCLUDE）：
  // 控制面的勾选预览、默认精简与无地址回退都从 deps.pairingPayload 读，别再逐个手抄漏挂。
  const pairingPayloadForHost = Object.assign(
    (state, lanPort) => pairingPayload(state, lanPort, { cloudflareStatus: () => cloudflare.status() }),
    pairingPayload,
  )
  // 命名隧道用本机端口作落点；token/hostname 从本机 0600 凭据读，不进这份状态。
  const cloudflareNamed = mountNamedCloudflare({ mount, warn, state, settings, portOf: () => tunnelPortFor('cloudflare'), ctx, name })
  forwardingConfigured = () => frpRunner.shouldAutoStart()
  syncNetwork = () => {
    void frpRunner.syncLocalPort?.().catch(warn)
    void cloudflare.syncLocalPort?.().catch(warn)
    void cloudflareNamed.syncLocalPort?.().catch(warn)
    // ZeroNews 有云端隧道身份：只在局域网端口真的换了才重判一次，用官方 `set-local` 原地改
    // 落点，不重建、不删隧道；每 10 秒的健康轮询不该去反复跑它的 CLI。
    const port = lanPortInUse()
    if (port !== lastNetworkPort) {
      lastNetworkPort = port
      void zeroNews.reconcile?.().catch(warn)
    }
  }
  syncNetwork()
  if (frpHost && typeof frpHost.setPortProvider === 'function') frpHost.setPortProvider(() => tunnelPortFor('frp'))
  mount('frpc 公网地址', () => ctx.effect(() => {
    if (typeof frpRunner.setAddressListener !== 'function') return () => {}
    const publish = async (address, isCurrent) => {
      if (isCurrent && !isCurrent()) return
      if (!address || state.frpUrl === address) return
      // FRP 是一条独立线路：地址只写进 `frpUrl`。
      // 「TCP 直连」是**用户自己配的**那一格，任何线路都不许往里写 —— 连清理也不行：
      // 用户可能就是要用它拨同一个目标，界面替他做主等于把他的配置删掉。
      await settings.update({ frpUrl: address })
    }
    const detachAddress = frpRunner.setAddressListener((address, isCurrent) => publish(address, isCurrent))
    // 进程退出/换代时 runner 会调这里：只撤自己写过的 frpUrl，不碰用户手填的 TCP 格。
    const detachGone = typeof frpRunner.setAddressGoneListener === 'function' ? frpRunner.setAddressGoneListener(() => { if (state.frpUrl) void settings.update({ frpUrl: '' }) }) : null
    // 就地重载时 frpc 往往已经在跑（进程归外壳），这一代不会再发现一次：先拿它此刻的地址补上，
    // 否则重载到下一次重启之间，手机上会少掉 FRP 这条线路。
    const now = typeof frpRunner.status === 'function' ? frpRunner.status() : null
    if (now && now.running && now.remoteAddress) void publish(now.remoteAddress)
    // 蓝绿换代里旧代卸载晚于新代挂载，监听归新代；按身份解绑，只摘自己挂的那一份。
    const detach = (handle, fallback) => { if (typeof handle === 'function') handle(); else fallback() }
    return () => { detach(detachAddress, () => frpRunner.setAddressListener(null)); detach(detachGone, () => frpRunner.setAddressGoneListener?.(null)) }
  }, `${name}: frpc address`))
  if (!(frpHost && frpHost.runner)) {
    mount('frpc 直连进程', () => ctx.effect(() => {
      if (frpRunner.shouldAutoStart()) void frpRunner.start()
      return () => { void frpRunner.dispose() }
    }, `${name}: frpc runner`))
  }

  // closed按唯一连接计数；仅承载本次回执的mux由service有界排空后关闭。
  const dropDeviceStreams = (deviceId, res) => {
    return streamRegistry.drop(deviceId, state.instanceId)
      + preview.dropDevice(deviceId, state.instanceId)
      + (mux.dropDevice?.(deviceId, state.instanceId, res) || 0) + dropVoiceDeviceStreams(deviceId, state.instanceId)
  }
  const dropAllDeviceStreams = (res) => streamRegistry.dropAll(state.instanceId) + preview.dropAll(state.instanceId) + (mux.dropAll?.(state.instanceId, res) || 0) + dropVoiceDeviceStreams('', state.instanceId)

  mount('控制面路由', () => registerControlPlaneRoutes({
    registerRoute,
    // 更新的机制住在外壳（`lib/index.js`）里，代这边只把它开成本机接口。取不到就如实报
    // 不可用（`lib/impl.js` 被单独挂载时就是这样）。
    getPluginRuntime: () => (typeof ctx.get === 'function' ? ctx.get('dshMobilePluginRuntime') : null),
    localOnly, trustedLocalUi,
    readJson,
    sendJson,
    // 面板页（lib/panel/index.html）整页吐给浏览器用；与控制面其它响应一样按注入传，不在这里 require，路由表才保持「只依赖注入项」。
    sendHtml,
    htmlEtag,
    state,
    sidecarToken,
    status,
    settings,
    syncSidecar,
    reconnectTunnel,
    // ⚠️ 必须传取值器：sidecar 会被自重启整体替换，传实例就是一份永远指向旧 facade 的快照。
    getSidecar: sidecarLifecycle.getSidecar,
    credentials,
    activeGuard,
    resolveLanPort,
    lanPortInUse: advertisedLanPort, // 二维码里的端口也必须是实绑值
    getLanPortAdjusted: lanPorts.adjusted,
    // 自检把回环判据记进同一份账；巡检判定变了再让各线路按新落点同步。
    noteLoopbackVerdict: loopbackAuto.note,
    onVerdictApplierReady: fn => { verdictApplier = fn },
    onIngressVerdictChanged: () => { settle(() => syncSidecar()); void syncNetwork(); settle(() => cloudflare.reconcile?.()); settle(() => zeroNews.reconcile?.()) },
    pairingPayload: pairingPayloadForHost,
    // 直连隧道：二维码要多带一段「去这个一次性节点换正式地址」，状态接口要多一行。
    tailcat,
    // 点对点隧道：二维码要多带一段「电脑的公钥与打洞候选」，配对后两端各持一半。
    p2p,
    // FRP 直连：导入配置后的启停与运行状态（见 lib/frpc/runner.cjs）。
    frp: frpRunner,
    // Cloudflare 兜底隧道：面板开关/状态用（见 lib/cloudflared/wiring.cjs）。
    cloudflare,
    // Cloudflare 命名隧道（用户自己账号）：面板配置/连接/删除与状态用。
    cloudflareNamed,
    // ZeroNews 线路：面板连接/断开与状态用（见 lib/zeronews/wiring.cjs）。
    zeroNews,
    restartSidecar,
    // 「手机上最近来过没有」——控制面状态里补给面板用（见 ./mobile/activity.cjs）。
    mobileActivity: activity.snapshot,
    // 桌面端「我读过了」那条路由（/api/relay/desktop-read）要清掉宿主侧的完成提醒，
    // 需要插件 ctx 才能拿到按设备隔离的状态表。
    ctx,
    // 内存自检台账（`/api/relay/status` 的 `selfCheck`）的四个取值器：台账本体在
    // `lib/mobile/self-check.cjs`。侧车内存与两条路的流数都只有 worker 的 `/status`
    // 快照这一条既有通道（局域网那份由 lan-proxy 的 stats() 经快照带出来）。
    getSidecarSnapshot: sidecarLifecycle.getSnapshot,
    getMirrorPush: mirror.getMirrorPush,
    getMirrorPushFailures: mirror.getPushFailures,
    getLanProxyStats: () => sidecarLifecycle.getSnapshot()?.streams?.lan ?? null,
    // 吊销时收掉这台设备已经开着的流（§3.3）：token 换了只保证「下一次请求」被拒，
    // 一条已经开着的 SSE 不会自己停，被踢的手机还能继续收消息直到它自己重连。
    dropDeviceStreams,
    dropAllDeviceStreams,
  }))

  // 同机 agent 的六条本机路由：状态、地域、余额、部署、异常通知和凭证写入。
  mountAgentRoutes({ mount, registerRoute, localOnly, readJson, sendJson, ctx, lanPortInUse: advertisedLanPort })


  /**
   * 协议 v2 信封的宿主侧钩子（§8.3(4)）。
   *
   * `keyFor` 按 **keyId** 查密钥，不按 deviceId：后者是手机自填的，克隆/迁移后会撞，
   * 撞了就变成「两台手机能用同一把密钥验签」。凭据库是唯一的密钥来源，而它只在宿主
   * 主进程里可写。
   */
  const envelope = {
    keyFor: (keyId) => {
      const live = credentials.findByKeyId(state.instanceId, keyId)
      if (live) return live
      // 换身份的过渡期：还没换过来的手机仍按旧号的 keyId 签名。
      const prev = typeof state.previousInstanceId === 'string' ? state.previousInstanceId : ''
      return prev ? credentials.findByKeyId(prev, keyId) : null
    },
    readBody: (req) => readRawBody(req),
    logger: ctx?.logger,
  }
  // 五类真实操作的按设备时间落在凭据库上；snapshot 经 mobileActivity 带出（见 mobile/activity.cjs）。
  activity.configure({ credentials, instanceId: () => state.instanceId })
  const noteRealActivity = createConfiguredActivityLogger(() => state.activityLogFile)
  configureTranslation({ enabled: () => state.agyTranslationEnabled === true })
  const guarded = createGuarded(ctx, authOutcome, activity.note, {
    onAuthorized: (req) => {
      // 用守卫刚认下的那条记录（auth.js 按新旧两个实例号都查过）：换身份过渡期里挂在旧号下的设备
      // 也能记上「最近连接」与局域网口，且不必每个请求再查一次凭据库。
      const record = req.__dshRecord
      if (record) {
        credentials.touch(record, { channel: viaChannel(req), meta: deviceMetaFromHeaders(req) })
        lanPorts.noteAuthorized(req, viaChannel(req))
        noteRealActivity(req, record)
      }
    },
    envelope,
    permission: { resolve: permissions.resolvePermission, has: permissions.hasPermission }, // 逐路由按设备权限子集校验
  })

  // 内置浏览器预览的宿主端：手机按端口在它自己的环回上监听，把内置浏览器写下的原始
  // 字节通过 WebSocket 送到这里，这里与 `127.0.0.1:<port>` 对搬。
  //
  // `protectedPorts` 是取值器而不是快照：局域网端口会在运行中被自适应改掉
  // （见上面的 resolveLanPort），快照会让这道边界跟着失效。DSH 自身的 web 端口
  // （`ctx.webServer.port`，默认 3080）也从这里按身份排掉——预览这条管道刻意不做
  // 「把桌面端 GUI 搬进手机」这件事。
  //
  // `ownWebPort` 是同一条边界上的唯一例外：用户显式要求手机能打开网页版（2026-11-03），
  // 所以 `mode=webapp` 那一档只放行这一个端口（目标主机还得是环回或宿主绑定地址）。同样用取值器。
  // `ownWebHost` 跟随宿主实际绑定地址：网页版管道必须拨它，否则宿主绑在局域网地址上时手机侧两发拨空。
  //
  // QUIC 试点默认关，但**开关与中转地址都在拨号那一刻现读**：面板打开开关、或宿主自动换线
  // 之后，不重建预览服务也能按新线路拨（原来这里是挂载时算死的快照，只能重启 DSH 才生效）。
  // 助手二进制不在就整个不注入（`createQuicPilotDialer` 回 null）。
  // 控制与认证始终走 WSS，这里换掉的只是预览的数据管道；回落计数随状态一起上报。
  const quicAuthorityNow = () => {
    // 拨的必须是「这台宿主此刻 WSS 注册的那台」中转：中转按实例号找已注册的宿主，拨旧那台
    // 只会注册失败，每条预览先等满 3 秒注册窗口再回落。已连上就取运行时线路，否则用配置主用。
    const snapshot = sidecarLifecycle.getSnapshot?.()
    const live = snapshot?.tunnel?.state === 'connected' ? snapshot.tunnel.relayUrl : ''
    return relayAuthorityOf({ relayUrl: live || state.relayUrl })
  }
  const quicDialer = createQuicPilotDialer({
    // 开关关着时给空地址：预览那条路当场回落 WSS，与没开试点时一样。
    relay: () => (quicPilotEnabledOf(state) ? quicAuthorityNow() : ''),
    instanceId: () => state.instanceId,
    secret: () => state.registerSecret,
  })
  const preview = createPreviewService({
    authorized: (req) => {
      const outcome = authOutcome(req)
      if (!outcome.ok) return false
      req.__dshRecord = outcome.record
      req.__dshInstanceId = state.instanceId
      return true
    },
    protectedPorts: () => {
      const ports = new Set([ctx.webServer.port, lanPortInUse()])
      ports.delete(0)
      return ports
    },
    ownWebPort: () => ctx.webServer.port,
    ownWebHost: () => ctx.webServer.host,
    permission: permissions.createUpgradePermission({ credentials, instanceId: state.instanceId, presentedCredential }),
    onLog: (message) => ctx.logger?.info?.(`${name}: %s`, message),
    quicDialer,
  })
  if (quicDialer) quicStatsOf = () => preview.quicStats()
  ctx.effect(() => () => preview.close(), `${name}: preview pipes`)

  // 对话页长连接（mux）：一条手机 WS 上按 id 多路复用，逐条转成本地回环请求打到移动 API。
  // 升级先验设备凭据与查看权限；当前authorizer也覆盖外壳仍持旧service的热换代，逐路由仍由guarded判。
  // mux 只是搬运工，不另立权限面。帧契约见 `docs/mux-long-connection-design.md` §11。
  const muxAuthorize = createMuxAuthorizer(authOutcome)
  // mux 优先用**稳定外壳**持有的那份（换代时已建立的手机 WS 不断）；外壳不在时本地创建兜底。
  // 升级路由由外壳直接挂（见 shell/transport-host.js），这一代不再重复注册。
  let muxHost = null
  try { muxHost = typeof ctx.get === 'function' ? ctx.get('dshMobileTransportMux') || null : null } catch { muxHost = null }
  const mux = muxHost && typeof muxHost.adopt === 'function' ? muxHost.adopt({ fingerprint: muxFingerprint(), create: createMuxService }) : muxHost && muxHost.service ? muxHost.service : createMuxService({
    upstream: { host: ctx.webServer.host, port: ctx.webServer.port },
    authorize: muxAuthorize,
    onLog: (message) => ctx.logger?.info?.(`${name}: %s`, message),
  })
  if (muxHost && muxHost.service && typeof muxHost.setProviders === 'function') muxHost.setProviders({ authorize: muxAuthorize })
  const muxOwnedByShell = Boolean(muxHost && muxHost.service)

  // 远程电脑绑定增减后重算标志；变了就让 sidecar 跟着开/关局域网监听口（有绑定就保留）。
  async function syncLanBindings() {
    let next = hasRemoteBindings
    try { next = credentials.listRemoteComputers(state.instanceId).length > 0 } catch { next = hasRemoteBindings }
    if (next === hasRemoteBindings) return
    hasRemoteBindings = next
    await settle(() => syncSidecar())
  }

  const remoteComputers = mount('远程电脑', () => mountRemoteComputers({ ctx, state, credentials, registerRoute, lanPortInUse: advertisedLanPort, tailcat, p2p, lanAvailable: effectiveLanEnabled, onBindingsChanged: syncLanBindings, onInvite: requestLanForInvite, log: warn }))

  // 移动端路由表在 lib/routes/mobile-api.js：那里是一张可以对着 App 侧 apiPaths.ts
  // 核对的「路径 → handler」表，不用在 1000 行装配代码里翻。
  mount('移动端路由', () => registerMobileRoutes({
    registerRoute,
    remoteComputers,
    // 直连隧道：已配对的手机走这条拿到自己的入口地址，不用重新扫码。
    tailcat,
    // 点对点隧道：会合那一步（手机报上候选、这里把它拉起来并回自己的候选）。
    p2p,
    // Cloudflare 兜底隧道：`/status` 心跳里那一格取的就是它的 `status()`（与面板
    // `/api/relay/status` 同一个取值器）。少了这一格，手机永远按「没有这条线路」画。
    cloudflare,
    // Cloudflare 命名隧道：与上面那格并列，面板/心跳都能取到（见 wiring.cjs）。
    cloudflareNamed,
    // 预览是 WebSocket 升级路由，走的是 webServer 的另一套名字空间；与 registerRoute
    // 一样必须包在 ctx.effect 里，否则插件重载时重复注册会直接抛错。
    registerUpgradeRoute: (route) => mountRoute(route, true),
    // 语音流升级处理器在宿主那边拿不到 ctx：给取值器而不是快照——注册发生在装配期，ctx
    // 换代 / 插件重载后快照会指向旧宿主，升级那一刻取到的才是当前这一代。
    getVoiceContext: () => ctx,
    preview,
    mux,
    muxOwnedByShell,
    // 网页版登录令牌那条：handler 在这里造好、按依赖交给路由表，理由与 preview 一样——
    // 它要读的是本进程的 `ctx.webServer` 与 `ctx.get('connection')`。
    hostWeb: hostWeb.handleHostWeb,
    guarded,
    state,
    // 总控设备令牌与入口：手机心跳把它当 `control` 三格下发，App 据此登记推送令牌。
    // 还没连上总控时是 `null`，手机保持原值、安静跳过。
    getControl: () => control.snapshot(),
    // 独立推送服务的两格（入口 + 登记令牌）：手机心跳 / 配对回包把它当 `push` 下发，App 据此
    // 换成新服务登记令牌。没配就整格不发，App 保持原值、继续按 `control` 那条老路走。
    getPush: () => pushSnapshotOf(state),
    // 推送状态的只读入口（见 routes/mobile-api.js 的 /push/status）：只读当前 notifier 的
    // 内存与 outbox 快照，不触发网络 / flush / 落盘。
    pushStatus: () => getPushStatus(pushNotify),
    hostMetadata,
    // 「这台电脑上还连着哪些手机」的两条路由（见 mobile/paired-devices.js）：凭据库真源 +
    // 吊销时收掉被踢设备在途的 SSE。
    credentials,
    dropDeviceStreams,
    dropAllDeviceStreams,
    // 取值器而非快照对象：snapshot 会被 applySidecarConfig 整体替换，闭包捕获对象会让
    // 连接信息永远停在进程启动那一刻。
    getSidecarSnapshot: sidecarLifecycle.getSnapshot,
    // 移动端那边的「局域网候选」：私网优先的清单 + 用户手填的直连地址（网卡扫不出的域名）。
    // 重排也在这一层兑现：连接信息 / 配对回包 / 同步概况都拿这份，少了 preferred 那半句就
    // 只有 /connection-info 自己套的那层有效，配对回包与概况仍是未重排清单。只挪顺序、不删候选，
    // 手填的那条照旧缀在最后（见 lan-network.cjs 的 orderCandidates / withManualCandidate）。
    // 公网 IPv4 兜底只在这一层补（反馈 2832）：热点虚拟网卡是唯一 LAN 候选时，真网卡的公网地址
    // 仍要作为末尾兜底随手机走；advertisedCandidates 不带它，不会被误标成 lan。
    safeLanCandidates: (port) => phoneCandidates(withPublicIpv4Fallback(advertisedCandidates(port), port), { preferred: state.preferredLanAddress, manual: state.manualLanUrl }),
    // IPv6 直连候选单独一份：App 拿它单开一条通道、和公网中转比速度，不掺进上面那份的排序。
    // 手填的那条同样缀在最后（只追加、不删网卡候选），手机每次核对连接信息都重新拿到它。
    safeIpv6Candidates: (port) => withManualIpv6Candidate(ipv6Candidates(port), state.manualIpv6Url),
    lanPortInUse: advertisedLanPort, // LAN 候选用实绑端口
    // 配对那条路由自己要签凭据：core 是签 token 的实现，pairingApproval 决定这台机器
    // 收不收新设备（'deny' 时一律拒）。两者本文件都已有，透传给移动端路由。
    core,
    pairingApproval,
    // 配对成功之后换码 + 换票据（§5.1）：状态变更在 core 里，这里只补「让旁路重读」。
    rotatePairing: () => { core.rotatePairing(state); applyServices() },
    // 历史 blob 的实例密钥（HK）：配对封包与 `/api/mobile/v1/history-key` 都从这里取。
    getHistoryKey,
    // 「这台设备的中转与连接配置」那一组（见 lib/mobile/relay-control.js）。
    // 它们与控制面 `/api/relay/*` 读的是**同一份** relay.json（同一个 `settings` store），
    // 只是入口不同：控制面只认本机，移动端认已配对 token；改配置只走控制面，移动端只读。
    // 这里的每一项都是本文件已有的取值器/实例，没有一行实现搬进装配层。
    relayControl: {
      state,
      settings,
      syncSidecar,
      reconnectTunnel,
      status,
      resolveLanPort,
      lanPortInUse: advertisedLanPort,
      getLanPortAdjusted: lanPorts.adjusted,
      restartSidecar,
      // **取值器**：sidecar 会被自重启整体替换，存实例就是存一份指向已 stop 的 facade。
      getSidecar: sidecarLifecycle.getSidecar,
      credentials,
      activeGuard,
      dropDeviceStreams,
      dropAllDeviceStreams,
    },
  }))
  mount('服务同步', () => ctx.effect(() => {
    // 开机自动体检：局域网起来了探一次，之后低频复查；卸载时停掉定时器。
    loopbackAuto.start()
    const stopWatching = settings.watch(next => {
      Object.assign(state, next)
      core.saveState(state)
      applyServices()
    })
    applyServices()
    return () => {
      loopbackAuto.stop()
      stopWatching()
      // 不在这里 `sidecar.stop()`：facade 的生命周期由上面 `${name}: facade sidecar`
      // 那个 effect 独占。两个 effect 都停一次会让 worker 在 dispose 期间收到
      // 两次 stop，第二次撞上已关闭的进程句柄并抛出未捕获异常。
    }
  }, `${name}: services`))
}

export { apply, settle, quicPilotEnabledOf, relayAuthorityOf, createQuicPilotDialer }
