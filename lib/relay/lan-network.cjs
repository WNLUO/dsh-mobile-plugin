// 2026-12-29（反馈 8947）：Hyper-V 外部交换机桥到路由器、只挂 192.168/10 私网地址（公网出口由路由器 NAT）
// 时也放行，不再要求同网卡挂公网 IPv4 / 全球单播 IPv6；Default Switch / WSL 等 NAT 交换机仍按名挡。
// 2026-12-27（Tailscale 兼容）：tailscale0 / utun* / wg* 上挂的 100.64/10 单独作为 overlay 候选，
// 排在真实 LAN 之后进二维码与连接信息；lanUrls 的 RFC1918 白名单与公网判据都没动。
// 2026-12-19：eth0 的宿主网卡判据可注入（`opts.isHostNic`），CI 不再依赖真实 sysfs；生产默认照旧读 sysfs。
// 2026-12-18（反馈 3326）：host 网络容器的唯一真实网卡叫 eth0 时按网卡事实放行，不再只按名字判桥接容器。
// 2026-12-14（反馈 3616）：代理客户端自建命名的 TUN（Wintun 的 vgate0）不以 tun/tap 开头、名字里也没有这一段，改按厂商名挡。
// 2026-12-10（反馈 3197）：host 网络容器能看到宿主真实网卡（bridge0 等），私网候选不再按容器标记整条清空；桥接容器（仅 lo+eth0）仍清空。
// 2026-12-06（反馈 2832）：手机侧候选追加本机真实公网 IPv4 兜底；advertisedCandidates 不动，总控上报不把公网误标成 lan。
// 2026-12-06（反馈 2820）：带厂商前缀的 TUN/tap 网卡（ZodAccess-TUN）也按 VPN 挡，fake-IP 私网段不进候选。
// 2026-12-06（反馈 2822）：Hyper-V 外部交换机按「真实 RFC1918 + 全球单播 IPv6 / 公网 IPv4」放行，Default Switch / WSL 仍挡。
// 反馈 1569：插件跑在容器里时容器内网 eth0 不进局域网候选（按容器标记判，不按 172 地址段）；
// 反馈 1012：172.17/16 是真实 Wi-Fi 可用的私网段，容器 / 虚拟网卡改由网卡名黑名单挡。
// 反馈 N1（IPv6 地址变化）：退休 / deprecated 的全球单播地址不进候选，避免手机拨一条已经收不到连接的旧地址。
// 反馈 1562：节点小宝 NodeBabyLink 是第三方穿透 VPN 虚拟网卡，按网卡名挡，不进局域网候选。
// 反馈 2348 / 2697：OpenWrt 标准 LAN 桥 br-lan 挂的是真实 LAN 地址，不能按 br- 前缀当 Docker 网桥滤掉；
// VMware 网卡的 Windows 全名 `VMware Network Adapter VMnetN` 则要按虚拟网卡挡在候选之外。
// 反馈 2609：Linux 有线网卡名不只有 enp3s0，enp86s0 / enp0s31f6 / enx* 同样是物理口，必须排在有线一档。
// 没有已监听端口时不产出可连接候选。
/**
 * 网卡枚举与候选地址：私网 / 公网 / IPv6 全球单播三份清单，外加「用户选中的那条排最前」。
 *
 * 收口在一个文件里，是因为 App 只认「按顺序挨个试」这一种语义，顺序就是优先级。三份的区别在
 * 手机在哪：私网＝同一个 Wi-Fi 里能直连，公网＝这台机器自己就挂在公网上，IPv6＝手机在别的网络
 * 里拨过来。IPv6 不并进前两份：App 要拿它跟公网中转比速度。
 */
'use strict'

const fsSync = require('node:fs')
const os = require('node:os')
// 私有地址判断搬到 shared/private-address.js：内核也要用它，不能反过来让内核依赖这个会频繁变的文件。
const { isPrivateLanAddress } = require('../shared/private-address.js')
const { normalizeIpVersionPolicy, allowsIpv6Candidates } = require('./net-family.cjs')
const ipv6Liveness = require('./ipv6-liveness.cjs')
const ipv6Lifetime = require('./ipv6-lifetime.cjs')

// 出站协议族策略与 IPv6 候选活性账都放在模块级：同一进程里所有取候选的入口共用一份。
// 每个进程（宿主 / worker）各自把自己那份配置口径设进来即可，见 `setIpVersionPolicy`。
let ipVersionPolicy = 'auto'
function setIpVersionPolicy(value) { ipVersionPolicy = normalizeIpVersionPolicy(value) }

// Only advertise RFC1918 addresses. This intentionally excludes VPN/CGNAT,
// link-local and benchmarking/test ranges (notably 198.18.0.0/15).
function ipv4Number(address) {
  const parts = String(address).split('.').map(Number)
  if (parts.length !== 4 || parts.some((part, i) => !Number.isInteger(part) || part < 0 || part > 255 || String(part) !== String(address).split('.')[i])) return null
  return (((parts[0] * 256 + parts[1]) * 256 + parts[2]) * 256 + parts[3]) >>> 0
}
function inRange(value, start, end) { return value >= start && value <= end }

/**
 * 能不能把它当成「手机在同一个 Wi-Fi 里能直连的地址」。
 *
 * 注意它**不等于** `isPrivateLanAddress`：后者是「这个地址属于私有段」这个事实判断，
 * 前者是「要不要拿它当候选」这个用法判断。这里三份 RFC1918 全部放行：Docker / compose /
 * k3d 默认占用的 172.17~172.20、172.24~31 也可能是真实 Wi-Fi 划下来的地址（反馈 1012，
 * 用户已确认），按地址段排除会把真实网络一起误伤。容器与虚拟网卡改由网卡名黑名单挡
 * （见 `isVirtualInterface`），不再看地址落在哪一段。
 */
function isLanCandidateAddress(address) {
  const value = ipv4Number(address)
  if (value === null) return false
  if (inRange(value, 0x0a000000, 0x0affffff)) return true // 10/8
  if (inRange(value, 0xc0a80000, 0xc0a8ffff)) return true // 192.168/16
  if (inRange(value, 0xac100000, 0xac1fffff)) return true // 172.16/12
  return false
}

// 192.168/16 与 10/8：家庭 / 办公室路由器最常见的 LAN 段。Hyper-V 的 Default Switch / WSL
// 原生 NAT 池落在 172.16/12（172.29.x 等），所以「只有 192.168/10 私网、没有外联地址」的外部
// 交换机可以认成桥到路由器的真实局域网；172.16/12 私网仍须有公网 IPv4 / 全球单播 IPv6 才放行。
function isRouterLanAddress(address) {
  const value = ipv4Number(address)
  if (value === null) return false
  return inRange(value, 0x0a000000, 0x0affffff) || inRange(value, 0xc0a80000, 0xc0a8ffff)
}

/**
 * 这块网卡是不是「VPN / 隧道」类：局域网候选与 IPv6 候选都按名字整块跳过。
 *
 * Tailscale 是这条规则的唯一例外（2026-12-27）：`tailscale0` / `utun*` / `wg*` 仍然命中这里、
 * 仍然不进 `lanUrls` 的 RFC1918 白名单 —— 它们挂的 100.64/10 本来就不在局域网段里；但「VPN
 * 网卡名 + 100.64/10 地址」这一种组合会单独作为 overlay 候选，排在真实 LAN 之后（见
 * `isOverlayInterface` 与 `overlayCandidates`）。为什么不整段收进来：100.64/10 同时是运营商级
 * NAT 的共享段，挂在 en0 上的 100.x 与 tailnet 里的 100.x 长得一模一样，按地址段收就会把永远
 * 拨不通、甚至不属于这台机器的地址发给手机。
 */
function isVpnInterface(name) {
  const n = String(name)
  if (/^(?:utun|tun|tap|ppp|ipsec|wg|tailscale|vpn|zt|nebula|nodebaby)/i.test(n)) return true
  // 代理软件那种 TUN 由客户端自己起名：Wintun 建出来是 `vgate0`，既不以 tun/tap 开头，
  // 名字里也没有 tun/tap 这一段，上面两条都认不出来，它挂的 172.30/16 fake-IP 就跟着地址
  // 判据混进了局域网候选，手机拿着一条永远拨不通的地址排在前面（反馈 3616）。下面这几个
  // 都是代理客户端自建的网卡名，物理网卡不会这么叫。
  if (/^(?:vgate|wintun|clash|mihomo)/i.test(n)) return true
  // TUN/tap 常被第三方客户端做成带厂商前缀的名字（`ZodAccess-TUN`、`sing-box-tun`），
  // ^ 锚定的前缀认不出来。补一支「tun/tap 是独立一段」的判据：前后必须是边界或数字，
  // 不按裸子串匹配，免得把 `Ethernet` / `bridge100` 这类物理网卡名误伤（反馈 2820）。
  return /(?:^|[-_\s])(?:tun|tap)(?:$|[\d\-_\s])/i.test(n)
}

/**
 * 100.64/10（CGNAT 共享段）：Tailscale / headscale 的 tailnet 地址都落在这里。
 *
 * 单独一个判据、**不并进 `isLanCandidateAddress`**：这一段同时是运营商级 NAT 的共享段，光看
 * 地址分不出「同一 tailnet 里的机器」和「手机根本拨不到的 CGNAT 地址」，能不能收还得看它挂
 * 在哪块网卡上（见 `isOverlayInterface`）。同理也没并进 `isPublicAddress`：100.64/10 只在
 * 同一个 tailnet 内可达，既不是公网、也不能让总控把它当公网地址去广播。
 */
function isOverlayCandidateAddress(address) {
  const value = ipv4Number(address)
  if (value === null) return false
  return inRange(value, 0x64400000, 0x647fffff) // 100.64/10
}

// 异地点对点组网的网卡名：Linux 上叫 `tailscale0`；macOS 上 Tailscale 与各家 WireGuard 客户端
// 共用 `utunN`；`wg*` 是 WireGuard 自己的默认命名。它们全都在 `isVpnInterface` 那份黑名单里，
// 这里只拿来认「这块网卡可能是 overlay」，放不放行仍要它自己挂着 100.64/10 才算。
const OVERLAY_INTERFACE = /^(?:tailscale|utun|wg)/i

/**
 * 这块网卡是不是「该收 overlay 候选」的那一块：名字像 VPN，**并且**它自己挂着一个非 internal
 * 的 100.64/10 IPv4。
 *
 * 两个条件缺一不可，正是不收裸 100.64 的那道闸：ISP 给家里宽带分的 CGNAT 地址挂在 en0 / eth0
 * 上，按裸地址收就会把一条手机在同一个 Wi-Fi 里永远拨不通、甚至属于别人的地址塞进候选。反过来，
 * 名字像 VPN 但没有 100.64/10 的也不算（`utun3` 上挂 10.8.0.2 是另一条 WireGuard 隧道，
 * 那台机器未必在这个 tailnet 里）。
 */
function isOverlayInterface(name, entries) {
  if (!OVERLAY_INTERFACE.test(String(name))) return false
  for (const entry of entries || []) {
    if (!entry || entry.internal) continue
    const entryV4 = entry.family === 'IPv4' || entry.family === 4
    if (entryV4 && isOverlayCandidateAddress(entry.address)) return true
  }
  return false
}

// Interfaces that routinely hold an RFC1918 address but are NOT reachable from a
// phone on the physical LAN: container bridges, hypervisor host-only networks and
// overlay VPNs. Advertising them used to cost the app one 1.2s probe per dead
// candidate before it reached the real address.
//
// Container/WAF bridges are the easy ones to miss because they are named after the
// product, not after Docker: `safeline-ce` (SafeLine WAF) sits on 192.168.0.1/24 and
// used to be the ONLY candidate on a host whose physical NIC carries public addresses.
// Same for `cni0` / `lxcbr0` / `podman0` / `flannel.1` / `cali<hash>` / `kube-ipvs0`.
//
// Deliberately NOT filtered: macOS `bridge100` / `ap*` (Internet Sharing hands out a
// genuine LAN) and OpenWrt's `br-lan` which carries the real LAN address (反馈 2348) —
// so only Docker's hash-shaped `br-<12 hex>` is filtered, not `br-`. Windows 上 VMware
// 虚拟网卡叫 `VMware Network Adapter VMnetN`、不以 vmnet 开头（反馈 2697），单列一支。
// `vEthernet` / `Hyper-V` 不再只看名字整块跳过（反馈 2822）：桥到物理口的外部交换机
// 拿的是真实局域网地址，整块挡掉会让 lanUrls / ipv6Candidates 全空、二维码没有可用
// 地址；放行与否改看这块网卡实际挂的地址（`isHyperVExternalSwitch`），纯 NAT 的
// Default Switch / WSL 照旧挡。
const VIRTUAL_INTERFACE = /^(?:docker|br-[0-9a-f]{12}|veth|virbr|virbr-|vmnet|VMware Network Adapter VMnet|vboxnet|vbox|vnic|vEthernet|Hyper-V|Default Switch|zt|nebula|ham\d|llw\d|awdl\d|safeline|cni|lxcbr|podman|flannel|cali|kube)/i
function isVirtualInterface(name) { return VIRTUAL_INTERFACE.test(String(name)) }

// Hyper-V 的 Default Switch / WSL / 内部 / 专用交换机是纯 NAT，永远不是手机能直连的局域网。
const HYPERV_NAT_SWITCH = /default\s*switch|wsl|internal\s*switch|private\s*switch/i
/**
 * vEthernet / Hyper-V 名字里唯一该放行的一种：外部交换机。
 *
 * 判据是这块网卡**自己挂着的地址事实**，不是名字：要有真实 RFC1918（isLanCandidateAddress
 * 的地址段判据一个字没动），外加以下任一「桥到真实局域网」的信号：全球单播 IPv6、公网 IPv4，
 * 或路由器常发的 192.168/10 私网地址（反馈 8947：Wi-Fi 断开后只剩桥到路由器的外部交换机，
 * 公网出口由路由器 NAT，同网卡本身没有公网地址）。Default Switch / WSL / 内部 / 专用交换机
 * 已由名字挡在门外，其 172.16/12 NAT 池也不会触发第三条。
 */
function isHyperVExternalSwitch(name, entries) {
  if (!/vEthernet|Hyper-V/i.test(String(name))) return false
  if (HYPERV_NAT_SWITCH.test(String(name))) return false
  let hasLan = false
  let hasExternal = false
  let hasRouterLan = false
  for (const entry of entries || []) {
    if (!entry || entry.internal) continue
    if (entry.family === 'IPv4' || entry.family === 4) {
      if (isLanCandidateAddress(entry.address)) hasLan = true
      else if (isPublicAddress(entry.address)) hasExternal = true // 真网卡直挂公网 = 有默认路由
      if (isRouterLanAddress(entry.address)) hasRouterLan = true
    } else if (entry.family === 'IPv6' || entry.family === 6) {
      if (isGlobalUnicastV6(entry.address)) hasExternal = true
    }
  }
  return hasLan && (hasExternal || hasRouterLan)
}

/** 网卡级排除：虚拟 / VPN 名照旧挡，只有 Hyper-V 外部交换机按地址事实放行（反馈 2822）。 */
function isExcludedInterface(name, entries) {
  if (isVpnInterface(name)) return true
  if (!isVirtualInterface(name)) return false
  return !isHyperVExternalSwitch(name, entries)
}

// Rank candidates so the address most likely to face the phone goes first. The
// relay and the app both probe in order, so ordering is a latency optimisation,
// not a correctness requirement.
function interfaceRank(name) {
  const n = String(name)
  // Linux 有线：`en` 后第三位是 o/s/p/x（eno1 / ens18 / enp3s0 / enp86s0 / enx*）；
  // macOS 的 en0 / en7 第三位是数字，不落这里，继续走下一档。
  if (/^(?:eth\d+$|en[ospx]\w*)/i.test(n)) return 0 // Linux ethernet
  if (/^en\d+$/i.test(n)) return 1 // macOS: en0 (Wi-Fi) / enN (thunderbolt ethernet)
  if (/^(?:wl|wlan)/i.test(n)) return 2 // Linux Wi-Fi
  return 3
}

/**
 * 扫一遍网卡，把 `accept` 认的、属于 `family` 的地址收成候选（剔除虚拟/VPN 网卡、按物理
 * 网卡优先级排序、去重、最多 16 条）。
 *
 * 三份清单共用这一段：差别**只在 accept 与 family**——一个挑私网 v4、一个挑公网 v4、
 * 一个挑全球单播 v6。网卡黑名单与排序规则必须一模一样，否则同一台机器上几份候选会给出
 * 互相矛盾的顺序。
 *
 * 去重按 `key`：IPv4 是地址本身，IPv6 是解出来的数值 —— 同一个地址的压缩写法、展开写法
 * 与大小写（`240e::1` / `240E:0:0:0:0:0:0:1`）必须算成一条，否则 App 会为同一个地址
 * 各探一次。
 */
function collectEndpoints(interfaces, accept, family = 'IPv4') {
  const wantV6 = family === 'IPv6'
  const found = []
  let order = 0
  for (const [name, entries] of Object.entries(interfaces || {})) {
    const current = order++
    if (isExcludedInterface(name, entries)) continue
    for (const entry of entries || []) {
      if (!entry || entry.internal) continue
      // family 必须**显式**对上：缺字段的畸形条目不参与任何一份清单
      // （`test/lan-network.test.cjs` 的「空 / 异常入参不抛错」钉着这一条）。
      const entryV6 = entry.family === 'IPv6' || entry.family === 6
      const entryV4 = entry.family === 'IPv4' || entry.family === 4
      if (wantV6 ? !entryV6 : !entryV4) continue
      if (!accept(entry.address)) continue
      found.push({
        name,
        address: entry.address,
        order: current,
        key: wantV6 ? String(ipv6Number(entry.address)) : entry.address,
      })
    }
  }
  const seen = new Set()
  return found
    .sort((a, b) => interfaceRank(a.name) - interfaceRank(b.name) || a.order - b.order)
    .filter((item) => {
      if (seen.has(item.key)) return false
      seen.add(item.key)
      return true
    })
    .slice(0, 16)
}

/**
 * 产候选。IPv6 在 URL 里**必须带方括号**（`http://[240e::1]:18787`），裸着写出来是
 * `http://240e::1:18787` —— 一个解析不出来的坏地址。
 *
 * `address` 字段刻意**不带**方括号：面板的「手机优先用这条」是按地址匹配的
 * （`orderCandidates`），用户看到与填进去的都是裸地址。
 */
function toCandidates(list, port, family = 'IPv4') {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return []
  const v6 = family === 'IPv6'
  return list.map((item) => ({
    url: `http://${v6 ? `[${item.address}]` : item.address}:${port}`,
    interface: item.name,
    family,
    address: item.address,
  }))
}

/**
 * eth0 是不是宿主的真实网卡（而不是容器自己那对 veth 的容器一头）。
 *
 * 只有 host 网络容器的 eth0 才可能是宿主的网卡；桥接容器（反馈 1569）的 eth0 是 veth 对里
 * 容器那一头，对端在宿主命名空间 —— 手机上拨这个地址只会落在容器内网。判据只读 sysfs：
 * 物理网卡有 `/sys/class/net/<name>/device` 这个链接，veth / docker0 / br-* / macvlan 这类
 * 虚拟设备都没有。
 *
 * 只认这一个事实，不拿 `iflink == ifindex` 之类**可能撞值**的旁证放宽：桥接容器的 eth0 是
 * veth，它的 iflink 是宿主命名空间里对端的 ifindex，恰好等于容器里的 ifindex 完全可能 ——
 * 那样就会把容器内网地址当 LAN 候选发出去，正是 1569 要挡的。读不到 sysfs（非 Linux / 权限 /
 * 老内核）一律当「不是」：维持清空，绝不因为探测失败放宽。
 *
 * `isHostNic` 只给测试注入这个事实（CI 上没有 /sys/class/net）；给了非函数值或没给时，
 * 生产路径照旧读 sysfs。
 */
function isHostNetworkInterface(name, isHostNic) {
  if (typeof isHostNic === 'function') return Boolean(isHostNic(name))
  return fsSync.existsSync(`/sys/class/net/${name}/device`)
}

/**
 * 容器是不是 host 网络模式：看本进程能否看到「宿主真实网卡」。
 *
 * 判据是网卡快照里有没有一块既不是回环、又不在虚拟 / VPN 黑名单、还挂着 RFC1918 地址的网卡。
 * host 网络的容器与宿主共享网络栈，能看到 bridge0 / enp* / wlan* 这类真实网卡（手机能拨进来）；
 * 桥接容器通常只有 lo + eth0，于是维持 1569 的清空 —— 只靠「清空」挡住 eth0 这条容器内网候选，
 * 黑名单本身不挡 eth0。
 *
 * eth0 要两看（反馈 3326）：NAS / 树莓派 / 关掉 predictable names 的机器上，宿主唯一那块真实
 * 网卡就叫 eth0，这时快照里除了 lo + eth0 只有 docker0 / br-* 这类被黑名单挡掉的虚拟口，
 * 按名字跳过 eth0 会让「明明挂在局域网里」的机器一个私网候选都不报。所以 eth0 挂 RFC1918 时
 * 再去 sysfs 认它是不是宿主网卡（见 `isHostNetworkInterface`，测试可用 `opts.isHostNic` 注入）；
 * 是就放行，不是（桥接容器的容器内网口）继续清空。别的网卡名照旧按快照判，不读 sysfs。
 *
 * 不读 /proc/1/ns/net 比 inode：插件进程跑在容器里时 /proc/1 也是容器内进程，
 * 桥接与 host 网络下它跟 self 都在同一个 ns/net，这条判据分不出两种模式。
 */
function hasRealLanInterface(interfaces, opts = {}) {
  let eth0HasLan = false
  for (const [name, entries] of Object.entries(interfaces || {})) {
    if (/^lo/i.test(name)) continue
    if (isExcludedInterface(name, entries)) continue
    let hasLan = false
    for (const entry of entries || []) {
      if (!entry || entry.internal) continue
      const entryV4 = entry.family === 'IPv4' || entry.family === 4
      if (entryV4 && isLanCandidateAddress(entry.address)) { hasLan = true; break }
    }
    if (!hasLan) continue
    if (/^eth0$/i.test(name)) { eth0HasLan = true; continue }
    return true
  }
  return eth0HasLan && isHostNetworkInterface('eth0', opts.isHostNic)
}

// Structured view of the usable LAN endpoints. The app's `candidateUrls()` accepts
// this shape, so callers that want interface metadata (for diagnostics or smarter
// ordering) should prefer it.
// `opts.inContainer` 只给测试注入容器现场；生产走 isContainerRuntime() 的只读探测。
// `opts.hostNetwork` 只给测试注入 host 网络现场；生产走 hasRealLanInterface() 的网卡探测。
// `opts.isHostNic` 只给测试注入「eth0 是不是宿主真实网卡」这一个事实；生产读 sysfs。
function lanInterfaces(port, interfaces = os.networkInterfaces(), opts = {}) {
  const inContainer = typeof opts.inContainer === 'boolean' ? opts.inContainer : isContainerRuntime()
  if (inContainer) {
    // 1569 的清空只针对桥接容器：那种容器只有 lo + eth0，eth0 是容器内网、手机拨不进来。
    // host 网络容器与宿主共享网络栈：看到 bridge0 / enp* / wlan* 这类真实网卡，或者唯一那块
    // 挂 RFC1918 的网卡就叫 eth0 且是宿主网卡（反馈 3326），都不清空，照常产私网候选。
    const hostNetwork = typeof opts.hostNetwork === 'boolean'
      ? opts.hostNetwork
      : hasRealLanInterface(interfaces, opts)
    if (!hostNetwork) return []
  }
  return toCandidates(collectEndpoints(interfaces, isLanCandidateAddress), port)
}
function lanUrls(port, interfaces = os.networkInterfaces(), opts = {}) {
  return lanInterfaces(port, interfaces, opts).map((candidate) => candidate.url)
}
function lanCandidates(port, interfaces = os.networkInterfaces(), opts = {}) {
  return lanInterfaces(port, interfaces, opts)
}

/**
 * overlay（Tailscale / WireGuard）候选：与 `lanCandidates` 同形的清单，单独一份、**拼在
 * `lanCandidates` 之后**（顺序见 `advertisedCandidates`）。
 *
 * 为什么排在真实 LAN 之后：同一个 Wi-Fi 里的直连是几毫秒，走 tailnet 要打洞或绕 DERP 中继，
 * 慢一个数量级。App 是「按顺序挨个试」的，排前面会让家里明明有内网地址时也先走 Tailscale。
 *
 * 为什么不并进 `publicCandidates`：公网候选的语义是「这台机器自己挂在公网上、谁都能拨进来」，
 * 而 100.64/10 只在同一个 tailnet 内可达（`NOT_PUBLIC_RANGES` 挡的正是这一段）。并进公网会让
 * 总控把它当公网地址广播、也会让一台真有公网 IP 的机器多报一条只在 tailnet 内通的地址。
 * overlay 是第三类：既不是「同一个 Wi-Fi 能直连」，也不是「外网谁都能拨」。
 *
 * 不走 `isExcludedInterface`：tailscale0 / utun* / wg* 本来就在 `isVpnInterface` 的黑名单里，
 * 那份名单判的是「要不要当局域网候选」。这里收它们靠 `isOverlayInterface` 那一对条件
 * （VPN 网卡名 + 100.64/10 地址），所以既不会把裸 100.64 收进来，也不会漏掉 Tailscale。
 *
 * 端口非法回空清单，最多 16 条，与 `collectEndpoints` 同一个上限：多出来的对二维码只是噪声。
 */
function overlayCandidates(port, interfaces = os.networkInterfaces()) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return []
  const found = []
  let order = 0
  for (const [name, entries] of Object.entries(interfaces || {})) {
    const current = order++
    if (!isOverlayInterface(name, entries)) continue
    for (const entry of entries || []) {
      if (!entry || entry.internal) continue
      const entryV4 = entry.family === 'IPv4' || entry.family === 4
      if (!entryV4 || !isOverlayCandidateAddress(entry.address)) continue
      found.push({ name, address: entry.address, order: current })
    }
  }
  const seen = new Set()
  const picked = found
    .sort((a, b) => interfaceRank(a.name) - interfaceRank(b.name) || a.order - b.order)
    .filter((item) => {
      if (seen.has(item.address)) return false
      seen.add(item.address)
      return true
    })
    .slice(0, 16)
  return toCandidates(picked, port)
}

/**
 * 公网地址：同一遍扫描，挑出真能从外网拨过来的那些。
 *
 * 判据是「不在任何特殊网段里」，而不是「不是 RFC1918」——后者会把 169.254/16（链路本地）、
 * 100.64/10（CGNAT）、198.18/15（基准测试）这些同样拨不通的地址当成公网地址发出去。
 *
 * 不并进 `lanInterfaces`：那份的语义是「同一 Wi-Fi 里能直连」，混进公网地址会改掉 App 的
 * 探测顺序与中转上报的内容。需要公网地址的只有两处：面板显示该填哪个地址，以及一台只有
 * 公网 IP 的机器上给不出任何私网候选时的兜底。
 */
const NOT_PUBLIC_RANGES = [
  [0x00000000, 0x00ffffff], // 0/8        “本网络”
  [0x64400000, 0x647fffff], // 100.64/10  CGNAT（运营商级 NAT，外网拨不进来）
  [0x7f000000, 0x7fffffff], // 127/8      回环
  [0xa9fe0000, 0xa9feffff], // 169.254/16 链路本地
  [0xc6120000, 0xc613ffff], // 198.18/15  基准测试
]
function isPublicAddress(address) {
  const value = ipv4Number(address)
  if (value === null) return false
  // 私有段（含 Docker 默认的 172.17/16）外网拨不进来，一律不是公网地址；它能不能在局域网
  // 清单里当候选由 `isLanCandidateAddress` 另判（反馈 1012 后那份按网卡名挡虚拟网卡）。
  if (isPrivateLanAddress(address)) return false
  // 224/4 起是组播与保留（含 255.255.255.255）。
  if (value >= 0xe0000000) return false
  return !NOT_PUBLIC_RANGES.some(([start, end]) => inRange(value, start, end))
}
function publicInterfaces(port, interfaces = os.networkInterfaces()) {
  return toCandidates(collectEndpoints(interfaces, isPublicAddress), port)
}
function publicUrls(port, interfaces = os.networkInterfaces()) {
  return publicInterfaces(port, interfaces).map((candidate) => candidate.url)
}
function publicCandidates(port, interfaces = os.networkInterfaces()) {
  return publicInterfaces(port, interfaces)
}

/**
 * 把 IPv6 文本解成 8 段 16 位十六进制，处理内嵌 IPv4 尾巴、压缩写法与 zone id。
 * 解不出来一律回 null —— 判据函数宁可不认，也不能把一串看不懂的东西当地址发出去。
 */
function ipv6Groups(text) {
  const [head, tail, ...rest] = text.split('::')
  if (rest.length) return null
  const toGroups = (part) => (part === '' ? [] : part.split(':'))
  const headGroups = toGroups(head)
  const tailGroups = tail === undefined ? [] : toGroups(tail)
  // 内嵌 IPv4 尾巴（`::ffff:192.168.1.1`、`64:ff9b::1.2.3.4`）折成两段。
  const last = tailGroups.length ? tailGroups : headGroups
  const embedded = last.length ? last[last.length - 1] : ''
  if (embedded.includes('.')) {
    const value = ipv4Number(embedded)
    if (value === null) return null
    last.splice(last.length - 1, 1, ((value >>> 16) & 0xffff).toString(16), (value & 0xffff).toString(16))
  }
  const isHexGroup = (group) => /^[0-9a-f]{1,4}$/.test(group)
  if (![...headGroups, ...tailGroups].every(isHexGroup)) return null
  if (tail === undefined) return headGroups.length === 8 ? headGroups : null
  const fill = 8 - headGroups.length - tailGroups.length
  if (fill < 1) return null
  return [...headGroups, ...Array(fill).fill('0'), ...tailGroups]
}

/** IPv6 文本 → 128 位数值；非法回 null。方括号与 `%en0` 这类 zone id 都先剥掉。 */
function ipv6Number(address) {
  const text = String(address === null || address === undefined ? '' : address)
    .trim()
    .toLowerCase()
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .split('%')[0]
  if (!text.includes(':')) return null
  const groups = ipv6Groups(text)
  if (!groups) return null
  let value = 0n
  for (const group of groups) value = (value << 16n) | BigInt(parseInt(group, 16))
  return value
}

function inV6Prefix(value, prefix, length) {
  const shift = BigInt(128 - length)
  return value >> shift === prefix >> shift
}

/**
 * 值得上报的 IPv6 地址：**全球单播**（`2000::/3`）且不是下面这三种假公网——`2002::/16`（6to4，
 * 那截 IPv4 要靠公网中继转，今天基本没人跑中继，报出去就是拨不通的地址）、`2001::/32`（Teredo，
 * 隧道端点，本身不是能直接连的服务地址）、`2001:db8::/32`（文档示例段）。
 *
 * 链路本地（`fe80::/10`）只在本链路内通、ULA（`fc00::/7`）要同一个内网前缀，手机都拿不到；已
 * 废弃的站点本地 `fec0::/10`、组播、回环、未指定、IPv4-mapped 同理，一律不收。
 * **不猜**哪条是 RFC 4941 临时地址：`os.networkInterfaces()` 根本不暴露这个标志，硬造的判据只会
 * 误伤稳定地址。同一块网卡上并存的稳定地址与两条临时地址会一起报出去——临时地址也是全球单播、
 * 当下真能连，轮换掉时 App 早就在下一轮发现里拿到新清单了。
 */
const V6_GLOBAL_UNICAST = [ipv6Number('2000::'), 3]
const V6_NOT_GLOBAL = [
  ['2002::', 16],
  ['2001::', 32],
  ['2001:db8::', 32],
].map(([spec, length]) => [ipv6Number(spec), length])

function isGlobalUnicastV6(address) {
  const value = ipv6Number(address)
  if (value === null) return false
  if (!inV6Prefix(value, V6_GLOBAL_UNICAST[0], V6_GLOBAL_UNICAST[1])) return false
  return !V6_NOT_GLOBAL.some(([prefix, length]) => inV6Prefix(value, prefix, length))
}

/**
 * IPv6 全球单播候选：手机**不在同一个 Wi-Fi 里**时唯一有可能直连进来的地址。
 *
 * 为什么单独一份、不并进 `lanInterfaces`：那份的语义是「手机在同一 Wi-Fi 里能直连」，
 * App 对它的处理是「在网就在、不在就连不上」——共用退避窗口的话，手机刚离开家里 Wi-Fi
 * 的那一刻（正是最该试 IPv6 的时刻）局域网一进退避就把 IPv6 一起压住了。App 侧对应一条
 * 独立通道，还要拿它和公网中转**比速度**，所以这里只负责如实产出、不去猜哪条更快。
 *
 * 最多 4 条：这台机器上通常是一到三条（一条稳定地址 + 一两条临时地址）。上限是为了二维码
 * ——候选是随二维码一起带走的，条数一多二维码就密到扫不动。
 */
const IPV6_CANDIDATE_MAX = 4
/**
 * @param {object} [opts] `opts.retired` 可注入退休地址名单（函数或数组），供守卫不必真读系统网卡。
 */
function ipv6Interfaces(port, interfaces = os.networkInterfaces(), opts = {}) {
  // ipv4-only：整条 IPv6 直连通道不产出，手机也就不会拿到会超时的 v6 候选。
  if (!allowsIpv6Candidates(ipVersionPolicy)) return []
  // 退休地址（PPPoE 重拨换前缀后的旧地址）先踢掉：它还挂在网卡上、长得也像全球单播，
  // 但已经收不到外面的连接。读不到系统详情时名单为空，退回老行为，不让候选生成断链。
  const retired = typeof opts.retired === 'function' ? opts.retired() : (opts.retired || ipv6Lifetime.retiredAddresses())
  const retiredNumbers = new Set((Array.isArray(retired) ? retired : []).map(ipv6Number).filter((v) => v !== null))
  const accept = (address) => isGlobalUnicastV6(address) && !retiredNumbers.has(ipv6Number(address))
  const all = toCandidates(collectEndpoints(interfaces, accept, 'IPv6'), port, 'IPv6')
    .slice(0, IPV6_CANDIDATE_MAX)
  // 本机活性预筛：已知连不上的（临时地址轮换/前缀撤销后的死地址）先从候选里过滤掉，别再发给手机。
  // 首轮没有结论时原样返回，探测在后台补齐（旁路，失败不影响候选生成）。
  const alive = new Set(ipv6Liveness.defaultCache.filter(all.map((candidate) => candidate.url)))
  return all.filter((candidate) => alive.has(candidate.url))
}
function ipv6Urls(port, interfaces = os.networkInterfaces(), opts = {}) {
  return ipv6Interfaces(port, interfaces, opts).map((candidate) => candidate.url)
}
function ipv6Candidates(port, interfaces = os.networkInterfaces(), opts = {}) {
  // 与 `advertisedCandidates` 同一条口径：取不到网卡（异常）时回空清单、绝不抛 —— 它喂的
  // 也是二维码与 `/connection-info`，把它整条控制面拖下水不值得。
  try {
    return ipv6Interfaces(port, interfaces, opts)
  } catch {
    return []
  }
}

// 反馈 1569：插件自己跑在桥接容器里时，os.networkInterfaces() 只有 lo + eth0（容器内网地址），
// 手机永远拨不进来。这里按「进程是不是在容器里」判，而不是按地址段 —— 172.x 可能是真实
// Wi-Fi（反馈 1012 已拍板），不能因为地址落在私网段就排除。host 网络容器要放行（反馈 3197 /
// 3326，判据见 hasRealLanInterface）。容器标记都是只读文件，读不到一律当不在容器；
// 结果按进程缓存，容器身份在进程生命周期内不会变。
let containerHint
function isContainerRuntime() {
  if (containerHint !== undefined) return containerHint
  let hit = false
  try {
    for (const marker of ['/.dockerenv', '/run/.containerenv']) {
      if (fsSync.existsSync(marker)) { hit = true; break }
    }
    if (!hit) {
      const cgroup = fsSync.readFileSync('/proc/1/cgroup', 'utf8')
      hit = /(?:docker|containerd|kubepods|lxc[/])/.test(cgroup)
    }
  } catch { /* 非 Linux / 读不到标记：当不在容器 */ }
  containerHint = hit
  return hit
}

/**
 * 对外公布的候选地址：**先私网 + overlay，一个都没有时才退到公网**。
 *
 * 三档顺序就是优先级：
 *
 *  1. `lanCandidates` —— 同一个 Wi-Fi 里能直连的 RFC1918 地址，永远排最前；
 *  2. `overlayCandidates` —— Tailscale / WireGuard 的 100.64/10，排在真实 LAN 之后（理由见
 *     那个函数头上：tailnet 比局域网慢，但比公网中转快、且不需要用户手填）；
 *  3. `publicCandidates` —— 只有前两档都为空时才用（`lanInterfaces` 只认 RFC1918，
 *     一台只有公网 IP 的服务器上那份列表恒为空，二维码里会一个可拨地址都没有）。
 *
 * 有 LAN 或 overlay 时**不掺公网**：这条清单被总控当成 kind:'lan' 上报，混进公网地址会改掉
 * 手机侧「在网就在、不在就连不上」的语义（公网兜底另走 `withPublicIpv4Fallback`）。
 *
 * 取不到网卡（异常）时回空清单、绝不抛：它喂的是二维码与移动端的连接信息，
 * 让它把整条控制面拖下水不值得。
 */
function advertisedSnapshot(port, interfaces, opts = {}) {
  const lan = lanCandidates(port, interfaces, opts)
  const overlay = overlayCandidates(port, interfaces)
  return { lan, overlay, list: [...lan, ...overlay] }
}

function advertisedCandidates(port, interfaces = os.networkInterfaces(), opts = {}) {
  try {
    const { lan, overlay, list } = advertisedSnapshot(port, interfaces, opts)
    // 没有 LAN、只有 overlay 时也返回 overlay：Tailscale 用户可能压根没有 RFC1918 候选
    // （家里路由器直接分公网、或者网卡全被虚拟名单挡掉），这时不该掉到公网那一档。
    if (lan.length > 0 || overlay.length > 0) return list
    return publicCandidates(port, interfaces)
  } catch {
    return []
  }
}

/**
 * 手机侧候选末尾补一条**本机真实公网 IPv4** 兜底（反馈 2832）：Windows 移动热点 / ICS 的
 * 虚拟网卡常挂 192.168.137.1，是机器上唯一的 LAN 候选；真网卡直挂公网的用户，二维码里就只有
 * 这一条从手机侧拨不通的死地址，公网 IPv4 被「有私网就只给私网」压住。
 *
 * 热点网卡是合法局域网（手机连电脑热点、macOS 互联网共享 bridge100/ap*），**不按名字滤掉**；
 * 改为在手机侧合并点补公网兜底，LAN 仍排在最前、保住同 Wi-Fi 的快路径。
 *
 * 只追加、不替换，而且**不动 `advertisedCandidates`**：后者还被总控上报当成 kind:'lan'，
 * 把公网地址塞进去会让它被误标成局域网。按 url 去重，已经在那份清单里的公网地址不重复加。
 */
function withPublicIpv4Fallback(list, port, interfaces = os.networkInterfaces()) {
  const rest = Array.isArray(list) ? list : []
  let publicList = []
  try { publicList = publicCandidates(port, interfaces) } catch { /* 枚举异常：原样退回 */ }
  const seen = new Set(rest.filter(Boolean).map((item) => item.url))
  const fallback = publicList.filter((item) => item && item.url && !seen.has(item.url))
  return fallback.length ? [...rest, ...fallback] : rest
}

/**
 * 二维码 / 远程电脑 / 配对回包专用的候选：在 `advertisedCandidates` 之后补公网 IPv4 兜底，
 * 但**只在没有真实 LAN、只剩 overlay 时**补。
 *
 * 为什么需要：Tailscale 的 100.64/10 只在同一个 tailnet 内可达。一台「公网直挂 + Tailscale」
 * 的机器如果只报 overlay，手机不在这个 tailnet 时二维码里就没有任何公网入口；如果配了
 * `pairingAllowedUrls` 只允许公网地址，整张码还会被判成没有地址。有真实 LAN 时维持老行为
 * （LAN 就是最优路径，不掺公网）。
 *
 * 不能把公网直接塞进 `advertisedCandidates`：那条清单被总控当成 `kind:'lan'` 上报，混进公网
 * 会改掉手机侧「在网就在、不在就连不上」的语义。这里只给「出码 / 远程候选 / 配对回包」这
 * 几个本来就要公网兜底的出口用。
 */
function advertisedCandidatesWithPublicFallback(port, interfaces = os.networkInterfaces(), opts = {}) {
  try {
    // 只取一次网卡快照：与 advertisedCandidates 各调一次 lanCandidates 会在网络切换的
    // 那一瞬拿到两份不同的 interfaces，也可能第二次枚举抛错。
    const { lan, list } = advertisedSnapshot(port, interfaces, opts)
    // 有真实 LAN 时一条公网都不加：与 `advertisedCandidates` 的老语义一致。
    if (lan.length > 0) return list
    return withPublicIpv4Fallback(list, port, interfaces)
  } catch {
    return []
  }
}

/**
 * 用户**自己填的**直连地址（设置项 `manualLanUrl`，通常是内网穿透域名）→ 候选。
 *
 * 为什么需要它：网卡扫描只能产出这台机器身上的 IP，域名一条都扫不出来。手机在「网络」页
 * 手填的地址从前只活在手机自己那份会话里 —— 重启、换网、重新配对之后全没了，而且只要同网
 * 还有一条扫出来的 IP 更快，手填的那条还会被顶掉。放进宿主配置之后，候选的唯一真源就回到
 * 宿主：手机每次核对连接信息都重新拿到它，二维码里也带着它。
 *
 * 只挡明显不能用的：空、非 http(s)、解析不出主机。不校验端口、不要求是 IP —— 穿透域名后面
 * 接的是什么由反代决定，宿主无从判断也没必要判断。
 */
function manualCandidate(value) {
  const url = typeof value === 'string' ? value.trim().replace(/\/+$/, '') : ''
  if (!url || !/^https?:\/\/[^\s/]+/i.test(url)) return null
  let host = ''
  try { host = new URL(url).hostname } catch { return null }
  if (!host) return null
  // `address` 与网卡候选同形（面板按裸地址显示、`orderCandidates` 按地址匹配）。
  return { url, address: host, interface: 'manual', family: 'IPv4' }
}

/**
 * 候选 = 网卡那几条照旧 + 用户填的那条**排在最后**当兜底。按 url 去重，**不删**任何一条
 * NIC 候选：穿透域名不通时手机还得能顺着网卡地址摸回这台机器。值不合法时原样返回 NIC
 * 候选，不让一条坏配置把整份候选清空（那正是彻底失联的形状）。
 *
 * **为什么排在最后而不是最前**（2026-10-30 改）：这两类地址的快慢本来不可比 —— 同一个
 * WiFi 里内网是几毫秒，穿透要绕公网，起步就是几十到几百毫秒。排在最前等于让手机按「先
 * 回话的赢」这条规矩永远选中穿透域名，家里明明有内网地址却一次都不去试；现场表现就是
 * 「以前在局域网下直连地址会自动变成内网 IP，现在不会了」。顺序是这条上唯一的表达方式，
 * 所以内网那条必须排前面，穿透域名只当离开这个网络之后的兜底。
 */
function withManualCandidate(list, value) {
  const manual = manualCandidate(value)
  const rest = Array.isArray(list) ? list : []
  if (!manual) return rest
  return [...rest.filter(item => item && item.url !== manual.url), manual]
}

/**
 * 用户手填的**公网 IPv4**（设置项 `manualIpv4Url`）→ 候选。
 *
 * 与「直连地址」（`manualLanUrl`，收域名/任意 http(s)）区别开：这一格只认 IPv4 字面量，
 * 对应「运营商分给我一个公网 IPv4、但网卡上挂着的是私网/没有这条」的情形。域名、IPv6 一律
 * 返回 null，交给「直连地址」或「IPv6 直连地址」，避免两栏抢同一件事。
 */
function manualIpv4Candidate(value) {
  const candidate = manualCandidate(value)
  if (!candidate) return null
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(candidate.address) ? { ...candidate, family: 'IPv4' } : null
}

/** 网卡候选 + 手填公网 IPv4（排最后当兜底，口径同 `withManualCandidate`）。 */
function withManualIpv4Candidate(list, value) {
  const manual = manualIpv4Candidate(value)
  const rest = Array.isArray(list) ? list : []
  if (!manual) return rest
  return [...rest.filter(item => item && item.url !== manual.url), manual]
}

/**
 * 用户**自己填的** IPv6 直连地址（设置项 `manualIpv6Url`）→ 候选。
 *
 * 与上面那条同一件事，只是拨的是 IPv6：网卡枚举只报这台机器此刻真实挂着的全球单播地址，
 * 人可能想固定成「运营商分给我、但网卡上暂时没挂」的那一条（临时地址轮换、前缀换了、网卡
 * 拔了），它只能由人手填。值形如 `http://[240e:338::998]:18787`，与 `ipv6Candidates` 产出的
 * `url` 同形 —— 地址在 URL 里必须带方括号。
 *
 * 校验口径与 `manualCandidate` 一致：只挡明显不能用的（空、非 http(s)、解析不出主机），
 * 另外要求主机确实是一个 IPv6 字面量：这一份只报 IPv6，混进域名 / v4 会让 App 那条独立
 * 通道拿到一条不属于它的地址。**不校验是不是全球单播**：填内网 / ULA 地址也是人自己的
 * 选择，能不能通由手机实测给出，宿主只负责如实上报。
 */
function manualIpv6Candidate(value) {
  const url = typeof value === 'string' ? value.trim().replace(/\/+$/, '') : ''
  if (!url || !/^https?:\/\/[^\s/]+/i.test(url)) return null
  let host = ''
  try { host = new URL(url).hostname } catch { return null }
  // URL.hostname 对 IPv6 是带方括号的，而候选的 `address` 与网卡那份同形：裸地址。
  const address = String(host).replace(/^\[/, '').replace(/\]$/, '')
  if (ipv6Number(address) === null) return null
  return { url, address, interface: 'manual', family: 'IPv6' }
}

/**
 * 候选 = 网卡那几条照旧 + 用户填的那条**排在最后**当兜底。**只追加、不替换**：不同 endpoint
 * （地址 + 端口）的网卡候选一条都不删 —— 手填的端口填错时，手机还得能顺着网卡那条原端口摸回
 * 这台机器。值不合法时原样退回网卡候选，不让一条坏配置把整份候选清空。
 *
 * 去重键是**规范化的地址数值 + url 里的端口**：地址按 `ipv6Number` 归一，压缩 / 展开 / 大小写
 * 写法仍是同一个值（`[240E::1]` 与 `[240e:0:0:0:0:0:0:1]` 算同一地址）；端口必须一起比 ——
 * 只按地址去重会把「同址不同端口」的手填兜底与网卡候选当成同一条，手填端口写错时反而把唯一
 * 活着的网卡候选整条删掉。端口从 url 里 `]:端口` 直接取字面值，不走 URL 解析的缺省端口归一。
 *
 * 排在最后与 `withManualCandidate` 同一个理由：手填的是兜底，同一个 Wi-Fi 下网卡地址快
 * 一个数量级，排最前就会按「先回话的赢」永远选中手填那条。
 */
function ipv6EndpointKey(item) {
  if (!item) return null
  const value = ipv6Number(item.address)
  if (value === null) return null
  const port = /\]:(\d+)/.exec(String(item.url || ''))?.[1] || ''
  return `${value}|${port}`
}

function withManualIpv6Candidate(list, value) {
  // ipv4-only：手填的 IPv6 也不再上报，否则会绕过上面 ipv6Interfaces 的整族关闭。
  if (!allowsIpv6Candidates(ipVersionPolicy)) return []
  const manual = manualIpv6Candidate(value)
  const rest = Array.isArray(list) ? list : []
  if (!manual) return rest
  const key = ipv6EndpointKey(manual)
  return [...rest.filter(item => {
    if (!item) return false
    const endpointKey = ipv6EndpointKey(item)
    return !endpointKey || !key || endpointKey !== key
  }), manual]
}

/**
 * 把用户选中的那条排到最前面（面板上的「手机优先用这条」，存在设置项 `preferredLanAddress`）。
 *
 * 为什么只能是「排前面」：App 拿到候选之后是**按顺序挨个试**的，顺序就是唯一的表达方式
 * （见 `impl.js` 的 `pairingPayload` 与 `routes/mobile-api.js` 的 `/connection-info`）。
 * 所以这里刻意只挪位置：
 *
 *  - **不删任何东西**：其余的照旧跟在后面当兜底。用户选错了（比如选了一块手机根本到不了的
 *    网卡）、或者那条以后不通了，手机还能顺着试下去，不会因为一次选择就把整条局域网路走死；
 *  - **匹配不上就原样返回**：换了网段、拔了网卡之后，用户当初选的那个 IP 就不在清单里了，
 *    这时必须退回宿主自己的网卡优先级排序。绝不能因为「选过一条现在没有的地址」把候选清空；
 *  - 比对的是**地址**而不是整条 URL —— URL 里带着端口，用户改端口不该让这次选择失效。
 */
function orderCandidates(list, preferred) {
  if (!Array.isArray(list)) return []
  if (list.length < 2) return list
  const want = String(preferred || '').trim()
  if (!want) return list
  const index = list.findIndex(item => item && item.address === want)
  // 已经在首位（宿主的排序正好就是它），或者压根没有这条：原样返回。
  if (index <= 0) return list
  const ordered = list.slice()
  const [picked] = ordered.splice(index, 1)
  ordered.unshift(picked)
  return ordered
}

/**
 * 报给手机的直连候选 —— 二维码、配对响应与 `/connection-info` 三处**只许走这一份**。
 *
 * 两步顺序不能反：先让「手机优先用这条」调网卡候选的顺序，再把用户手填的地址**缀到末尾**
 * 当兜底（`preferredLanAddress` 调的是同一批网卡地址之间的次序，手填的那条不属于这一批）。
 * 三处各写一遍的结果就是「画面上说这条、手机去试另一条」。
 */
function phoneCandidates(list, options = {}) {
  return withManualCandidate(orderCandidates(list, options.preferred || ''), options.manual || '')
}

/**
 * 用户配置的直连地址（`manualLanUrl`）里能直接当裸 TCP 目标的那一条 → `host:port`。
 *
 * 「TCP 直连」这条通道由 App 用本机回环 + 原生裸 TCP 出站，只对**公网明文 http** 有意义：
 * 私有 / 环回地址 iOS 本来就放行明文（不需要转发）、https 有 TLS（裸转发会把明文 http 打到
 * TLS 端口上），两类都返回空。返回的这一条就是二维码 / 连接信息里那颗**唯一**的 TCP 地址
 * ——不再掺任何网卡扫出来的候选，用户配哪条就是哪条。
 */
function tcpDirectTarget(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (!raw) return ''
  // 去掉 scheme 与尾部斜杠：用户既可填 `http://主机:端口`，也可直接填 `主机:端口`；IPv6 用方括号。
  // 只认「带明确端口」的 host:port —— 裸 TCP 必须知道端口（不给 80/443 默认值：https 默认 443 是
  // TLS，裸转发把明文打到 TLS 端口上必然失败，让用户显式填他能拨通的那个端口）。IPv6 原样保留
  // 方括号（candidate 的 url 形态与 `parseTcpTarget` 同一口径）。不涉及 ATS（原生裸 TCP 出站），
  // 所以这里不按私网/公网再拦，用户填什么就支持什么。
  const url = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/\/+$/, '')
  const m = /^(\[[^\]]+\]|[^\s/:?#]+):(\d+)$/.exec(url)
  if (!m) return ''
  const host = m[1].trim()
  const port = Number(m[2])
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return ''
  return `${host}:${port}`
}

module.exports = {
  ipv4Number,
  ipv6Number,
  isPrivateLanAddress,
  isLanCandidateAddress,
  isPublicAddress,
  isOverlayCandidateAddress,
  isOverlayInterface,
  isGlobalUnicastV6,
  setIpVersionPolicy,
  isVpnInterface,
  isVirtualInterface,
  interfaceRank,
  isContainerRuntime,
  lanInterfaces,
  lanUrls,
  lanCandidates,
  overlayCandidates,
  publicInterfaces,
  publicUrls,
  publicCandidates,
  ipv6Interfaces,
  ipv6Urls,
  ipv6Candidates,
  advertisedCandidates,
  advertisedCandidatesWithPublicFallback,
  withPublicIpv4Fallback,
  manualCandidate,
  withManualCandidate,
  manualIpv4Candidate,
  withManualIpv4Candidate,
  manualIpv6Candidate,
  withManualIpv6Candidate,
  orderCandidates,
  phoneCandidates,
  tcpDirectTarget,
}
