// 2026-12-13：状态新增 publicRelay 一格（当前连上的公用中转服务器），没装这条线路读到 null 无害。
// 2026-12-08：状态新增 tunnelGuard（enforced/open/unknown），来自中转注册回执的 tunnelAuth。
// 2026-11-25：lan 段带出专属入口实绑端口、是否被绕开、冲突类型与兜底原因码。
// 状态携带扫码绑定成功时间，固定入口、目录发布与手机恢复状态分别呈现。
'use strict';
// 区分端口已启用和已配对手机完成连接验证。

/**
 * 中转状态视图：把「此刻这台宿主到底怎么样」拼成一份 JSON。
 *
 * 这份 JSON 有三个消费方，形状必须一模一样：桌面设置页、手机首屏都轮询
 * `/api/mobile/v1/status`，二维码里嵌的也是它的子集。抽出来之后可以直接 require 测试，
 * `impl.js` 只剩装配。桌面侧边栏两颗图标的可见性也随这份状态回给客户端（默认全开）。
 *
 * `TUNNEL_ADMISSION` 靠正则匹配中转返回的错误文案来判断隧道为什么被拒。这是个脆弱契约
 * （中转改一个字就漏判），但错误文案是当前唯一穿过隧道边界回来的信号，判定放宽到只认关键词。
 */

const os = require('node:os')

// 版本号只有一个来源：包自己的 package.json。
const { version: pluginVersion } = require('../../package.json')

// 客户端半边（桌面页面里的 lib/client.js）的活体台账，只读它的计数快照。
const desktopHalf = require('../desktop-half-stats.cjs')
// 手机↔本机这条连接的上下行累计字节（面板那张流速图的数据源）。
const traffic = require('./traffic-stats.cjs')
// 中转地址两格的收敛：`relayUrls[0] === relayUrl` 这条不变式在任何出口都得成立。
const core = require('./core.js')

const TUNNEL_ADMISSION = [
  {
    // 中转关连接时用的文案是 'bad registration secret'（中转侧拼的），
    // 而中转侧内部的 reason 拼作 'bad register secret'。
    // 两种拼法都出现过，所以正则认词干不认具体字母：regist + 任意尾巴 + secret。
    pattern: /bad regist\w*\s+secret/i,
    flag: 'registerSecretRequired',
    // 这两条拒绝都由中转的准入判定给出（对应中转侧的准入口径），
    // 文案变了这里就会漏判，所以判定正则放宽到只认关键词。
    //
    // 插件每 5 秒重试一次，而状态里只有一句「隧道关闭: 1008 bad registration secret」。
    // 那句话不指向任何可执行动作——第一次上手的人（以及帮他的人）只能看着它干瞪眼：
    // 值从哪儿来、去哪儿填，代码里一个字都没有。
    //
    // 这里必须说清楚一件不好听的事：注册密钥是**中转服务器的部署参数**，只存在于它的
    // systemd unit（Environment=TUNNEL_REGISTER_SECRET=…）或 instances.json 里，
    // 中转不通过任何接口把它公开出去。所以客户端能给出的最好答案就是「向部署者索取，
    // 填进设置页的『注册密钥』」——拿不到就说拿不到，不假装有自助路径。
    hint: 'register-secret',
  },
  {
    pattern: /unknown instance/i,
    flag: 'instanceNotAllowed',
    hint: 'instance-allowlist',
  },
]

/** 给隧道快照补上「为什么被拒」的可执行线索；正常状态原样返回。 */
function describeTunnel(snapshot) {
  const base = snapshot || { state: 'off', error: null }
  if (base.state !== 'error' || !base.error) return base
  const hit = TUNNEL_ADMISSION.find((entry) => entry.pattern.test(String(base.error)))
  return hit ? { ...base, [hit.flag]: true, admissionHint: hit.hint } : base
}

/** 中转是否在强制校验隧道注册密钥。老中转 / 老 worker 不发就是 unknown。 */
function tunnelGuardOf(tunnel) {
  const value = tunnel && tunnel.tunnelGuard
  return value === 'enforced' || value === 'open' ? value : 'unknown'
}

function hostMetadata() {
  return {
    os: process.platform,
    // `os` is the legacy field name; `platform` is canonical so mobile clients
    // never confuse the host's OS with their own.
    platform: process.platform,
    osVersion: os.release(),
    arch: process.arch,
    appVersion: pluginVersion,
  }
}

/**
 * @param {object} deps
 * @param {object} deps.state 内存里的中转状态（const 对象，就地改）
 * @param {number} deps.webServerPort
 * @param {() => object} deps.getSidecarSnapshot 取值器，不是对象：sidecarSnapshot
 *   会被 applySidecarConfig 整体替换，闭包捕获对象会永远读到旧快照。
 * @param {() => number} deps.lanPortInUse 本进程解析出的实际端口
 * 其余都是 apply() 闭包里会被重新赋值的 let，用取值器读。
 */
function createStatusView(deps) {
  const {
    state,
    webServerPort,
    getSidecarSnapshot,
    lanPortInUse,
    getLanPortAdjusted,
    getSidecarState,
    getSidecarRestarts,
    getSidecarRestartedAt,
    getSidecarRestartError,
    getMirrorPush,
    getIngressView = () => ({}),
  } = deps

  return function status() {
    const sidecarSnapshot = getSidecarSnapshot()
    const lanPortAdjusted = getLanPortAdjusted()
    const mirrorPush = getMirrorPush()
    const relay = core.relayAddressesOf(state)
    const ingressView = getIngressView() || {}
    return {
      enabled: state.enabled,
      instanceId: state.instanceId,
      pairingCode: state.pairingCode,
      lastPairingAt: state.lastPairingAt || 0,
      relayUrl: relay.relayUrl,
      // 完整的那组地址。**老手机一个字节都不知道它**，读到的是多余的一格；`relayUrls[0]`
      // 恒等于上面那条（宿主择路成功后会把它写回队首，见下面的 `relayRoute`）。
      relayUrls: relay.relayUrls,
      /**
       * 这一轮择路的账，由旁路报上来：`{ url, index, tried, total, urls, adopted }`
       * ——当前连的是哪条、它是**这次试用的列表**里第几条（从 0 数）、试过几条、一共几条、
       * 这次有没有换掉队首。
       *
       * 为什么单列一格而不塞进 `tunnel`：`tunnel` 是「连没连上」那一格，手机与面板都在拿它
       * 做边沿判定；把择路的账混进去会让「状态变了」这件事变得不可靠。没试过就是 null。
       */
      relayRoute: sidecarSnapshot?.tunnel?.route ?? null,
      name: state.name,
      pairingPolicy: state.pairingPolicy === 'deny' ? 'deny' : 'code',
      lanPortFixed: state.lanPortFixed === true,
      lanPortLockReason: typeof deps.getLanPortLock === 'function' ? deps.getLanPortLock() : '',
      // 桌面设置页那两颗侧边栏图标的显示开关。**只给桌面客户端读**，手机端不画它们；
      // 老机器没落过这两格时按开处理，与 configOf 的默认值同一口径。
      desktopPhoneIcon: state.desktopPhoneIcon !== false,
      desktopComputerIcon: state.desktopComputerIcon !== false,
      // 首次接入引导走完没有。面板（lib/panel 里那份 React 页面）据此决定打开时
      // 先走引导还是直接进主页；`enabled` 也算「配过了」，所以老机器升级上来不会
      // 突然被拦一次引导（它们的 relay.json 里没有这个键，读到的是 undefined）。
      onboarded: state.onboarded === true,
      ...hostMetadata(),
      localPort: webServerPort,
      tunnel: describeTunnel(sidecarSnapshot?.tunnel),
      // 「中转有没有校验隧道注册密钥」：enforced=校验了，open=谁都能顶号，unknown=老中转没报。
      // 只加字段，不改上面 tunnel 里任何已有格。
      tunnelGuard: tunnelGuardOf(sidecarSnapshot?.tunnel),
      // 直连隧道（tailcat）：手机据此自己把通道加进来，**不需要重新扫码**。
      // 没开或起不来就是 null，老手机不认识这个字段也无害。
      tailcat: typeof deps.getTailcat === 'function' ? deps.getTailcat() : null,
      // 点对点隧道那一格：手机轮询 `/status` 时据此知道这条通道在不在、通没通。
      p2p: typeof deps.getP2P === 'function' ? deps.getP2P() : null,
      // MQTT 保底线路：面板/诊断据此看它连没连上公共 broker、当前用哪家。
      // 没接这条线路的旧装配没有 deps.getMqtt，读到 undefined 无害。
      mqtt: typeof deps.getMqtt === 'function' ? deps.getMqtt() : null,
      // 公用中转保底线路：面板/诊断据此看它连没连上清单里的服务器；没接这条线路的旧装配没有 deps.getPublicRelay。
      publicRelay: typeof deps.getPublicRelay === 'function' ? deps.getPublicRelay() : null,
      // 故障时端口为 0，配置端口单列，避免把未监听入口说成可用。
      lan: {
        ...(sidecarSnapshot?.lan || {}),
        port: lanPortInUse(),
        adjusted: lanPortAdjusted,
        ...(deps.getLanRecovery ? { recovery: { ...deps.getLanRecovery() } } : {}),
        requestedPort: state.lanPort,
        // 实际入口与绕开账：自检探针的语义仍是「局域网能不能绑」，这里只如实报判据结果。
        ingressPort: Number.isInteger(ingressView.ingressPort) ? ingressView.ingressPort : 0,
        bypassing: ingressView.bypassing === true,
        conflict: typeof ingressView.conflict === 'string' ? ingressView.conflict : '',
        fallbackReason: typeof ingressView.fallbackReason === 'string' ? ingressView.fallbackReason : '',
        // 线路级问题：兜底顶上时也可能有旧隧道落点没改，面板据此单独提示。
        routeIssue: typeof ingressView.routeIssue === 'string' ? ingressView.routeIssue : '',
      },
      sidecar: {
        state: getSidecarState(),
        // 自重启能换掉哪一层、换不掉哪一层，写在这里而不是只写在文档里：
        // 「重启了」不等于「所有改动都生效」，这个区分必须能在状态接口上直接看到。
        scope: {
          worker: 'restartable',
          facade: 'restartable',
          // 宿主侧模块（lib/index.js、lib/client.js、lib/mobile/*）已挂在 fiber 上，
          // 摘不掉，只能重启 DSH 宿主。
          host: 'needs-host-restart',
        },
        restarts: getSidecarRestarts(),
        restartedAt: getSidecarRestartedAt() || 0,
        restartError: getSidecarRestartError(),
      },
      mirror: { pushedAt: mirrorPush.pushedAt || 0, ok: mirrorPush.ok, error: mirrorPush.error },
      // 桌面页面里的客户端半边「有没有来敲过门」：绿点两条同步通道都是单向轮询 + 无回执，
      // 这里的三组计数是唯一的活体证据（对照关系见 lib/desktop-half-stats.cjs 的文件头）。
      desktopHalf: desktopHalf.snapshot(),
      // 手机↔本机这条连接的真实字节累计：`sentBytes` 本机发出（上行/总发送），
      // `receivedBytes` 本机收到（下行/总接收）。面板按相邻取样差算速率。
      traffic: traffic.snapshot(),
    }
  }
}

module.exports = { TUNNEL_ADMISSION, describeTunnel, tunnelGuardOf, hostMetadata, createStatusView }
