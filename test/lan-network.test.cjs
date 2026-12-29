// 2026-12-27（Tailscale 兼容）：VPN 网卡名 + 100.64/10 的单列 overlay 候选，排在真实 LAN 之后；
//   裸 100.64（ISP CGNAT 的 en0）不进候选，lanUrls 白名单与公网判据都没动。
// 2026-12-19：eth0 的宿主网卡判据可注入（`opts.isHostNic`），补「有 device 链接放行 / 无则清空」两条，CI 不读真 sysfs。
// 2026-12-14（反馈 3616）：代理客户端自建命名的 TUN（Wintun 的 vgate0）不进局域网候选，物理网卡不误伤。
// 2026-12-10（反馈 3197）：host 网络容器能看到宿主真实网卡，私网候选保留（bridge0 进清单）；桥接容器（仅 lo+eth0）仍为空。
// 2026-12-06（反馈 2832）：热点私网 + 真公网时两份候选都在、LAN 在前，公网兜底不误标 lan。
// 2026-12-06（反馈 2820）：ZodAccess-TUN 这类带厂商前缀的 TUN 网卡不进候选，物理网卡名不误伤。
// 2026-12-29：反馈 8947 —— Hyper-V 外部交换机仅挂路由器 192.168/10 私网地址时也应放行，NAT 交换机仍挡。
// 2026-12-06（反馈 2822）：Hyper-V 外部交换机按地址放行，Default Switch / WSL 纯 NAT 仍挡。
// 2026-12-05：补手填 IPv6 去重回归——同址不同端口两条都留、同址同端口不同写法不重复。
// 反馈 1569：容器里 eth0 是容器内网、手机拨不进来，按「进程在容器里」整条私网清单不产出。
// 反馈 1012：172.16/12 整段都算局域网候选，容器 / 虚拟网卡靠网卡名黑名单挡；用户已确认需求变化，旧断言照此改。
// 反馈 1562：节点小宝 NodeBabyLink 是第三方穿透 VPN 虚拟网卡，按网卡名挡，不进局域网候选。
// 反馈 2348：OpenWrt 的 br-lan 是真实 LAN 桥，不能再按 br- 前缀当 Docker 网桥滤掉。
// 反馈 2609：Linux 有线网卡名不止 enp3s0，enp86s0 / enp0s31f6 / enx* 也要排在无线之前。
// 反馈 2697：VMware 网卡 Windows 全名按虚拟网卡挡、不进局域网候选；原有短名 vmnet8 用例保留。
'use strict'

/**
 * 局域网候选地址枚举的回归测试。
 *
 * `lanInterfaces()` 会把主机上的 RFC1918 地址当作「手机可达的局域网地址」通过中转上报给 App，
 * App 再逐个探测。一旦把容器 / WAF 网桥当成物理网卡，App 就会被告知去连一个永远连不上的
 * 地址（每个死候选白花一次 1.2s 探测）—— 物理网卡只有公网、唯一 RFC1918 来自 WAF 容器的
 * 那种机器就这么被坑过，所以黑名单要认得出 `safeline` 这类名字。
 *
 * 这个文件还钉着**第三份清单**：IPv6 全球单播候选（手机不在同一个 Wi-Fi 里、从公网拨进来时
 * 唯一有可能直连的那条）。判据面比 IPv4 那两份窄得多 —— 只认 `2000::/3`，并排掉
 * 6to4 / Teredo / 文档段这三段「长得像公网却收不到入站」的地址；它同样**不并进**局域网清单
 * （有私网就只带私网）。
 */

const test = require('node:test')
const assert = require('node:assert/strict')

const {
  ipv4Number,
  isPrivateLanAddress,
  isLanCandidateAddress,
  isPublicAddress,
  isOverlayCandidateAddress,
  isOverlayInterface,
  overlayCandidates,
  publicUrls,
  isVpnInterface,
  isVirtualInterface,
  interfaceRank,
  isContainerRuntime,
  lanInterfaces,
  lanUrls,
  lanCandidates,
  advertisedCandidates,
  advertisedCandidatesWithPublicFallback,
  withPublicIpv4Fallback,
  ipv6Number,
  isGlobalUnicastV6,
  ipv6Interfaces,
  ipv6Urls,
  ipv6Candidates,
  orderCandidates,
  manualCandidate,
  withManualCandidate,
  phoneCandidates,
  manualIpv6Candidate,
  withManualIpv6Candidate,
} = require('../lib/relay/lan-network.cjs')

/** 把 {name: address} 简写展开成 os.networkInterfaces() 的形状。 */
function ifaces(spec) {
  const out = {}
  for (const [name, addresses] of Object.entries(spec)) {
    out[name] = [].concat(addresses).map((address) => ({ address, family: 'IPv4', internal: false }))
  }
  return out
}

/** 同上，但按 os.networkInterfaces() 里 IPv6 那一条的形状写 family:'IPv6'。 */
function v6ifaces(spec) {
  const out = {}
  for (const [name, addresses] of Object.entries(spec)) {
    out[name] = [].concat(addresses).map((address) => ({ address, family: 'IPv6', internal: false }))
  }
  return out
}

test('ipv4Number 只接受规范的十进制点分地址', () => {
  assert.equal(ipv4Number('192.168.0.1'), 0xc0a80001)
  assert.equal(ipv4Number('0.0.0.0'), 0)
  assert.equal(ipv4Number('255.255.255.255'), 0xffffffff)
  // 前导零 / 越界 / 非数字都必须拒绝，否则 010.0.0.1 会被当成 10.0.0.1
  assert.equal(ipv4Number('010.0.0.1'), null)
  assert.equal(ipv4Number('256.0.0.1'), null)
  assert.equal(ipv4Number('1.2.3'), null)
  assert.equal(ipv4Number('1.2.3.4.5'), null)
  assert.equal(ipv4Number('a.b.c.d'), null)
  assert.equal(ipv4Number(''), null)
})

test('isPrivateLanAddress 只认 RFC1918', () => {
  assert.equal(isPrivateLanAddress('10.0.0.5'), true)
  assert.equal(isPrivateLanAddress('10.255.255.255'), true)
  assert.equal(isPrivateLanAddress('172.16.0.1'), true)
  assert.equal(isPrivateLanAddress('172.31.255.254'), true)
  assert.equal(isPrivateLanAddress('192.168.31.253'), true)
  // 边界外：172.15/172.32 不是私有段
  assert.equal(isPrivateLanAddress('172.15.0.1'), false)
  assert.equal(isPrivateLanAddress('172.32.0.1'), false)
  // 公网 / 回环 / 链路本地 / 基准测试段
  assert.equal(isPrivateLanAddress('210.16.177.228'), false)
  assert.equal(isPrivateLanAddress('127.0.0.1'), false)
  assert.equal(isPrivateLanAddress('169.254.1.1'), false)
  assert.equal(isPrivateLanAddress('198.18.0.1'), false)
})

test('isPublicAddress 只认真能从外网拨过来的地址', () => {
  assert.equal(isPublicAddress('210.16.177.228'), true)
  assert.equal(isPublicAddress('111.180.197.228'), true)
  // 私网、回环、链路本地、CGNAT、基准测试、组播/保留、0/8 全都不是公网地址。
  // 实测踩过：macOS 上一块多出来的网卡带着 169.254.87.131，被当成「公网地址」摆到面板上。
  for (const address of [
    '10.0.0.5',
    '172.16.0.1',
    '192.168.31.69',
    '127.0.0.1',
    '169.254.87.131',
    '100.64.0.1',
    '100.127.255.254',
    '198.18.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    'a.b.c.d',
    '',
  ]) {
    assert.equal(isPublicAddress(address), false, address)
  }
  // CGNAT 的两头边界：100.64/10 之内都是，100.63/100.128 就出了这个段。
  assert.equal(isPublicAddress('100.128.0.1'), true)
  assert.equal(isPublicAddress('100.63.255.255'), true)
})

test('172.16/12 整段都是局域网候选，Docker 默认段不再按地址排除', () => {
  // 需求变化（反馈 1012，用户已确认）：用户 Wi-Fi 是 172.17.153.88 —— 路由器把 Wi-Fi 划在
  // Docker 默认的 172.17/16。原先按网段排除把真实 Wi-Fi 一并砍掉，局域网自动发现整个失效。
  // 按项目规矩改断言：容器 / 虚拟网卡改由网卡名黑名单挡，地址段不再排除；isPrivateLanAddress
  // 这个事实判断与另外两段 RFC1918 一个字没动。
  assert.equal(isPrivateLanAddress('172.17.0.1'), true)
  assert.equal(isLanCandidateAddress('172.17.0.1'), true)
  assert.equal(isLanCandidateAddress('172.17.153.88'), true)

  for (const address of [
    '172.18.0.1', // docker compose 默认网络
    '172.19.0.1',
    '172.20.0.1',
    '172.24.0.1', // kubeadm / overlay
    '172.31.255.254',
  ]) {
    assert.equal(isLanCandidateAddress(address), true, address)
  }

  // 172.16/12 边界：段内全收，段外不收。
  assert.equal(isLanCandidateAddress('172.16.0.1'), true)
  assert.equal(isLanCandidateAddress('172.23.255.254'), true)
  assert.equal(isLanCandidateAddress('172.15.0.1'), false)
  assert.equal(isLanCandidateAddress('172.32.0.1'), false)
  // 另外两段 RFC1918 一个字都没变。
  assert.equal(isLanCandidateAddress('10.0.0.5'), true)
  assert.equal(isLanCandidateAddress('192.168.31.69'), true)
  assert.equal(isLanCandidateAddress('210.16.177.228'), false)
  assert.equal(isLanCandidateAddress('169.254.1.1'), false)
})

test('172.17 地址：普通网卡名下是候选，容器 / 虚拟网卡名仍被挡', () => {
  // 判据从地址段换成网卡名：把 docker 网桥改名成 en0 确实会因此变成候选 —— 这是用户已确认
  // 的取舍，为的是不再误伤真实 Wi-Fi。docker0 / br- 这类名字照旧挡在门外。
  assert.deepEqual(lanUrls(18787, ifaces({
    eth0: '172.17.153.88',
    eth1: '172.17.0.1',
  })), ['http://172.17.153.88:18787', 'http://172.17.0.1:18787'])

  // 黑名单里的网卡名就算挂着 172.17 也不摆出来。
  assert.deepEqual(lanUrls(18787, ifaces({
    docker0: '172.17.0.1',
    'br-4fda23006641': '172.17.18.1',
  })), [])
})

test('反馈 1012：Wi-Fi 落在 172.17/16 时局域网自动发现恢复', () => {
  // 用户现场快照：Wi-Fi(en0) = 172.17.153.88，docker0 网桥 = 172.17.0.1。
  // 修复前 lan 为空；修复后只留 Wi-Fi 那条，网桥那条靠网卡名挡掉。
  const host = ifaces({
    lo0: '127.0.0.1',
    en0: '172.17.153.88',
    docker0: '172.17.0.1',
    'br-4fda23006641': '172.18.0.1',
  })
  assert.deepEqual(lanUrls(18787, host), ['http://172.17.153.88:18787'])
  assert.deepEqual(lanCandidates(18787, host), [
    { url: 'http://172.17.153.88:18787', interface: 'en0', family: 'IPv4', address: '172.17.153.88' },
  ])
  // 私网归私网：这份快照在公网清单里依然一条都不给。
  assert.deepEqual(publicUrls(18787, host), [])
})

test('反馈 2348：OpenWrt 的 br-lan 进候选，Docker 风格的 br-<hash> 仍被挡', () => {
  // OpenWrt x86 软路由的标准 LAN 桥就叫 br-lan，挂着手机同 Wi-Fi 能直连的 192.168.99.1。
  // 修复前 VIRTUAL_INTERFACE 按 br- 前缀把整块桥滤掉，lan 空、本机又没有公网地址，
  // advertisedCandidates 因此一条可拨地址都没有：二维码报「已失效」、重扫卡配对页，
  // 只有手填 manualLanUrl 才通。收窄判据后 br-lan 照常进清单，链路恢复。
  const host = ifaces({
    lo: '127.0.0.1',
    'br-lan': '192.168.99.1',
  })
  assert.equal(isVirtualInterface('br-lan'), false)
  assert.deepEqual(lanUrls(18787, host), ['http://192.168.99.1:18787'])
  assert.deepEqual(lanCandidates(18787, host), [
    { url: 'http://192.168.99.1:18787', interface: 'br-lan', family: 'IPv4', address: '192.168.99.1' },
  ])
  assert.deepEqual(advertisedCandidates(18787, host).map((c) => c.url), ['http://192.168.99.1:18787'])

  // 1012 的 Docker 网桥判据没被推翻：12 位十六进制 hash 形状的 br- 仍挡在门外。
  assert.equal(isVirtualInterface('br-4fda23006641'), true)
  assert.deepEqual(lanUrls(18787, ifaces({ 'br-4fda23006641': '172.17.18.1' })), [])
})

test('publicInterfaces 与 lanInterfaces 共用同一套网卡黑名单与排序', () => {
  const host = ifaces({
    lo0: '127.0.0.1',
    en0: ['192.168.31.69', '210.16.177.228'],
    'docker0': '172.17.0.1',
    'safeline-ce': '192.168.0.1',
    utun3: '10.8.0.2',
    en9: '169.254.87.131',
  })
  assert.deepEqual(lanUrls(18787, host), ['http://192.168.31.69:18787'])
  assert.deepEqual(publicUrls(18787, host), ['http://210.16.177.228:18787'])
})

test('VPN 网卡一律排除', () => {
  for (const name of ['utun3', 'tun0', 'tap0', 'ppp0', 'ipsec0', 'wg0', 'tailscale0', 'vpn0', 'zt0', 'nebula1', 'NodeBabyLink']) {
    assert.equal(isVpnInterface(name), true, name)
  }
  assert.equal(isVpnInterface('en0'), false)
  assert.equal(isVpnInterface('eth0'), false)
})

// 2026-12-27（Tailscale 兼容）：100.64/10 是运营商级 NAT 的共享段，既不在 RFC1918 白名单里
// （`lanUrls` 一条都不产出），也不是公网地址（`isPublicAddress` 挡着）。它要能被自动发现，
// 只能单列一份 overlay 候选 —— 判据是「VPN 网卡名 + 100.64/10 地址」这一对，不是裸地址段。
test('isOverlayCandidateAddress 只认 100.64/10 这一段', () => {
  assert.equal(isOverlayCandidateAddress('100.64.0.1'), true)
  assert.equal(isOverlayCandidateAddress('100.127.255.255'), true)
  // 两头一出去就不是这一段：100.63/ 是运营商自己的地址、100.128/ 已经是普通公网。
  assert.equal(isOverlayCandidateAddress('100.63.255.255'), false)
  assert.equal(isOverlayCandidateAddress('100.128.0.0'), false)
  for (const address of ['192.168.31.69', '10.88.1.2', '210.16.177.228', '100.64.0', 'a.b.c.d', '']) {
    assert.equal(isOverlayCandidateAddress(address), false, address)
  }
  // 与另外两份判据互不重叠：overlay 的地址不会混进局域网 / 公网清单的判断里。
  assert.equal(isLanCandidateAddress('100.88.1.2'), false)
  assert.equal(isPublicAddress('100.88.1.2'), false)
})

test('overlayCandidates 只收「VPN 网卡名 + 100.64/10」，ISP 的裸 100.64 不算', () => {
  const host = ifaces({ en0: '192.168.31.69', tailscale0: '100.88.1.2', utun3: '10.8.0.2' })
  // utun3 挂的是另一条 WireGuard 隧道（10.8.0.2，不属于 100.64/10），不收。
  assert.equal(isOverlayInterface('tailscale0', host.tailscale0), true)
  assert.equal(isOverlayInterface('utun3', host.utun3), false)
  assert.equal(isOverlayInterface('en0', host.en0), false)
  assert.deepEqual(overlayCandidates(18787, host), [
    { url: 'http://100.88.1.2:18787', interface: 'tailscale0', family: 'IPv4', address: '100.88.1.2' },
  ])
  // 裸地址不按段收：ISP CGNAT 分给家里宽带的 100.64 挂在物理网卡上，手机在同 Wi-Fi 里拨不到它，
  // 甚至可能属于别人 —— 名字不像 VPN 就一条都不收（`advertisedCandidates` 也退到公网、回空）。
  assert.deepEqual(overlayCandidates(18787, ifaces({ en0: '100.64.1.2' })), [])
  assert.deepEqual(advertisedCandidates(18787, ifaces({ en0: '100.64.1.2' })), [])
  // internal 的条目不参与（和另外两份清单同一条口径）。
  const internalOnly = { tailscale0: [{ address: '100.88.1.2', family: 'IPv4', internal: true }] }
  assert.deepEqual(overlayCandidates(18787, internalOnly), [])
  // 端口非法回空；同一地址只留一条；最多 16 条（多出来对二维码只是噪声）。
  assert.deepEqual(overlayCandidates(0, host), [])
  assert.deepEqual(overlayCandidates(18787, { tailscale0: [
    { address: '100.88.1.2', family: 'IPv4', internal: false },
    { address: '100.88.1.2', family: 'IPv4', internal: false },
  ] }).length, 1)
  const many = ifaces({ tailscale0: Array.from({ length: 20 }, (_, i) => `100.88.0.${i + 1}`) })
  assert.equal(overlayCandidates(18787, many).length, 16)
})

test('advertisedCandidates：真实 LAN 在上、Tailscale 缀后；只有 Tailscale 时也返回它', () => {
  const host = ifaces({ en0: '192.168.31.69', tailscale0: '100.88.1.2' })
  // 顺序就是 App 挨个试的顺序：同一个 Wi-Fi 的直连永远先试，tailnet 只当后面那条。
  assert.deepEqual(advertisedCandidates(18787, host).map((c) => c.interface), ['en0', 'tailscale0'])
  assert.deepEqual(advertisedCandidates(18787, host).map((c) => c.url), [
    'http://192.168.31.69:18787',
    'http://100.88.1.2:18787',
  ])
  // 没有 LAN、只有 Tailscale：也返回它，这时候不该掉到公网那一档。
  assert.deepEqual(
    advertisedCandidates(18787, ifaces({ tailscale0: '100.88.1.2' })).map((c) => c.url),
    ['http://100.88.1.2:18787'],
  )
  // Tailscale 仍不进局域网白名单：`lanUrls` 只报 RFC1918 那条，overlay 由 `overlayCandidates`
  // 单独产出（这条与上面「VPN 网卡一律排除」是同一条既有语义，没被放宽）。
  assert.deepEqual(lanUrls(18787, host), ['http://192.168.31.69:18787'])
  assert.equal(isVpnInterface('tailscale0'), true)
})

test('advertisedCandidatesWithPublicFallback：只有 overlay 时补公网，有真实 LAN 时不补', () => {
  // 公网直挂 + Tailscale 的 VPS：手机不在这个 tailnet 时仍需公网入口，所以二维码 / 远程电脑 /
  // 配对回包这几个出口要在 overlay 后补一条公网兜底。
  const overlayOnly = ifaces({ eth0: '203.0.113.7', tailscale0: '100.64.1.2' });
  assert.deepEqual(
    advertisedCandidatesWithPublicFallback(18787, overlayOnly).map((c) => c.url),
    ['http://100.64.1.2:18787', 'http://203.0.113.7:18787'],
  );
  // 有真实 LAN 时保持老语义：LAN 就是最优路径，不掺公网。
  const withLan = ifaces({ en0: '192.168.31.69', tailscale0: '100.64.1.2', eth0: '203.0.113.7' });
  assert.deepEqual(
    advertisedCandidatesWithPublicFallback(18787, withLan).map((c) => c.url),
    ['http://192.168.31.69:18787', 'http://100.64.1.2:18787'],
  );
  // 没有 LAN、没有 overlay 时 advertisedCandidates 本来就退公网，兜底不重复加。
  assert.deepEqual(
    advertisedCandidatesWithPublicFallback(18787, ifaces({ eth0: '203.0.113.7' })).map((c) => c.url),
    ['http://203.0.113.7:18787'],
  );
})

test('反馈 2820：带厂商前缀的 TUN/tap 网卡不进候选，物理网卡名一个都不误伤', () => {
  // sing-box / ZodAccess 一类把 TUN 做成 `ZodAccess-TUN`（172.19.0.1）：fake-IP 私网地址落在
  // 172.16/12 通过地址判据，混进了 lanCandidates 与二维码。按 tun/tap 是独立一段来认，
  // 不放宽到裸子串，免得把名字里偶然带这几个字母的物理网卡一起挡掉。
  for (const name of ['ZodAccess-TUN', 'sing-box-tun', 'TUN2Socks', 'TAP-Windows Adapter V9', 'Clash TUN 2']) {
    assert.equal(isVpnInterface(name), true, name)
  }
  const host = ifaces({ 'ZodAccess-TUN': '172.19.0.1', en0: '192.168.31.69' })
  assert.deepEqual(lanUrls(18787, host), ['http://192.168.31.69:18787'])
  assert.deepEqual(lanCandidates(18787, host), [
    { url: 'http://192.168.31.69:18787', interface: 'en0', family: 'IPv4', address: '192.168.31.69' },
  ])
  assert.equal(lanUrls(18787, host).includes('http://172.19.0.1:18787'), false)
  // 物理网卡 / 互联网共享 / 真实 LAN 桥一个都不许被认成 TUN。
  for (const name of ['en0', 'eth0', 'Ethernet', 'Wi-Fi', 'bridge100', 'ap1', 'br-lan', 'wlan0', 'enp3s0']) {
    assert.equal(isVpnInterface(name), false, name)
  }
})

test('反馈 3616：代理 TUN（vgate0）不进局域网候选，物理网卡一个都不误伤', () => {
  // Wintun 给代理软件建的网卡叫 `vgate0`：不以 tun/tap 开头，名字里也没有 tun/tap 这一段，
  // 挂的 172.30/16 fake-IP 会跟着地址判据进 lanUrls。手机拿到它只能白试一次。
  for (const name of ['vgate0', 'Wintun', 'Clash Verge', 'Mihomo']) {
    assert.equal(isVpnInterface(name), true, name)
  }
  const host = ifaces({ vgate0: '172.30.205.19', '以太网': '10.234.101.216' })
  assert.deepEqual(lanUrls(18787, host), ['http://10.234.101.216:18787'])
  assert.equal(lanUrls(18787, host).includes('http://172.30.205.19:18787'), false)
  for (const name of ['以太网', 'Ethernet', 'Wi-Fi', 'wlan0', 'enp3s0']) {
    assert.equal(isVpnInterface(name), false, name)
  }
})

test('容器 / WAF / 虚拟网桥一律排除', () => {
  const virtual = [
    'docker0', 'br-4fda23006641', 'veth1a2b3c', 'virbr0', 'vmnet8', 'vboxnet0',
    'vEthernet (Default Switch)', 'Hyper-V Virtual', 'Default Switch', 'ham0', 'llw0', 'awdl0',
    // 本次事故与同类产品
    'safeline-ce', 'cni0', 'cni-podman0', 'lxcbr0', 'podman0', 'flannel.1', 'cali9f2b1c3d4e5f', 'kube-ipvs0',
  ]
  for (const name of virtual) assert.equal(isVirtualInterface(name), true, name)
})

test('反馈 2697：VMware 网卡 Windows 全名按虚拟网卡挡，151/239 段的死地址不进候选', () => {
  // Windows 上 os.networkInterfaces() 给的名字是 `VMware Network Adapter VMnet1` / `VMnet8`，
  // 不以 vmnet 开头。旧正则整体 ^ 锚定漏掉它们，192.168.151.1 / 192.168.239.1 进了 lanUrls，
  // 手机多拨两条永远连不上的地址。原有短名 vmnet8 的判据照旧保留。
  for (const name of ['VMware Network Adapter VMnet1', 'VMware Network Adapter VMnet8', 'vmnet8']) {
    assert.equal(isVirtualInterface(name), true, name)
  }
  const host = ifaces({
    'VMware Network Adapter VMnet1': '192.168.151.1',
    'VMware Network Adapter VMnet8': '192.168.239.1',
    en0: '192.168.31.69',
  })
  assert.deepEqual(lanUrls(18787, host), ['http://192.168.31.69:18787'])
  assert.equal(lanUrls(18787, host).includes('http://192.168.151.1:18787'), false)
  assert.equal(lanUrls(18787, host).includes('http://192.168.239.1:18787'), false)
})

test('反馈 2822：Hyper-V 外部交换机按地址放行，Default Switch / WSL 纯 NAT 仍挡', () => {
  // Windows 现场：外部交换机桥到物理口，挂真实 RFC1918 + 全球单播 IPv6；同机的 Default
  // Switch / WSL 只有 NAT 的 172.x、没有外联信号。旧实现按 vEthernet 名字整块跳过，
  // lanUrls / ipv6Candidates 全空，二维码没有任何可用地址。
  const ext = 'vEthernet (External Switch)'
  const host = {
    [ext]: [
      { address: '192.168.1.50', family: 'IPv4', internal: false },
      { address: '240e:1:2::50', family: 'IPv6', internal: false },
    ],
    'vEthernet (Default Switch)': [{ address: '172.29.15.1', family: 'IPv4', internal: false }],
    'vEthernet (WSL)': [{ address: '172.29.31.1', family: 'IPv4', internal: false }],
    'vEthernet (InternalSwitch)': [{ address: '172.19.0.1', family: 'IPv4', internal: false }],
  }
  // 名字仍在黑名单里（老判据不推翻），放行靠的是这块网卡实际挂着的地址事实。
  assert.equal(isVirtualInterface(ext), true)
  assert.deepEqual(lanUrls(18787, host), ['http://192.168.1.50:18787'])
  assert.deepEqual(ipv6Urls(18787, host), ['http://[240e:1:2::50]:18787'])
  for (const dead of ['172.29.15.1', '172.29.31.1', '172.19.0.1']) {
    assert.equal(lanUrls(18787, host).includes(`http://${dead}:18787`), false, dead)
  }
  // 没有 IPv6、但真网卡直挂公网（走默认路由出网）的外部交换机同样放行。
  const bridged = ifaces({ 'vEthernet (Bridged)': '192.168.1.60' })
  bridged['vEthernet (Bridged)'].push({ address: '210.16.177.228', family: 'IPv4', internal: false })
  assert.deepEqual(lanUrls(18787, bridged), ['http://192.168.1.60:18787'])
  assert.deepEqual(publicUrls(18787, bridged), ['http://210.16.177.228:18787'])
  // 只挂 NAT 私网、两样外联信号都没有的交换机仍整块挡掉。
  assert.deepEqual(lanUrls(18787, ifaces({ 'vEthernet (Isolated)': '172.19.0.1' })), [])
})

test('反馈 8947：Hyper-V 外部交换机只挂路由器私网 192.168/10 时也放行，NAT 交换机仍挡', () => {
  // Wi-Fi 断开后电脑只剩桥到路由器的 vEthernet (v-b-lan)：192.168.1.227/24、默认网关在路由器上，
  // 公网出口由路由器 NAT，同网卡没有公网 IPv4 / 全球单播 IPv6。旧判据要求 hasExternal，
  // 于是 /api/relay/addresses 的 lan 全空、手机离线；接回 Wi-Fi 立刻恢复。
  const host = ifaces({
    'vEthernet (v-b-lan)': '192.168.1.227',
    'vEthernet (Default Switch)': '172.29.15.1',
    'vEthernet (WSL)': '172.29.31.1',
  })
  assert.deepEqual(lanUrls(18787, host), ['http://192.168.1.227:18787'])
  assert.deepEqual(lanCandidates(18787, host), [
    { url: 'http://192.168.1.227:18787', interface: 'vEthernet (v-b-lan)', family: 'IPv4', address: '192.168.1.227' },
  ])
  // 10/8 路由器 LAN 同样放行。
  assert.deepEqual(lanUrls(18787, ifaces({ 'vEthernet (Corp LAN)': '10.20.1.50' })), ['http://10.20.1.50:18787'])
  // 172.16/12 仍属 Hyper-V NAT 池，缺外联信号继续挡（不推翻 2822 守卫）；
  // Default Switch / WSL / 内部 / 专用交换机按名字挡在门外，哪怕挂 192.168 段也不进候选。
  assert.deepEqual(lanUrls(18787, ifaces({ 'vEthernet (Isolated)': '172.19.0.1' })), [])
  for (const name of ['vEthernet (Default Switch)', 'vEthernet (WSL)', 'vEthernet (Internal Switch)', 'vEthernet (Private Switch)']) {
    assert.deepEqual(lanUrls(18787, ifaces({ [name]: '192.168.1.10' })), [], name)
  }
})

test('物理网卡（含 macOS 互联网共享、OpenWrt br-lan）不能被误杀', () => {
  // bridge100 / ap* 是 macOS 互联网共享，确实是真实局域网，必须保留。
  // br-lan 是 OpenWrt 的标准 LAN 桥名，挂的是手机同 Wi-Fi 能直连的地址（反馈 2348）。
  for (const name of ['en0', 'en1', 'eth0', 'enp3s0', 'ens18', 'eno1', 'wlan0', 'wl0', 'bridge100', 'ap1', 'br-lan']) {
    assert.equal(isVirtualInterface(name), false, name)
    assert.equal(isVpnInterface(name), false, name)
  }
})

test('网卡排序：Linux 以太网 → macOS en → Linux 无线 → 其它', () => {
  assert.equal(interfaceRank('eth0'), 0)
  assert.equal(interfaceRank('enp3s0'), 0)
  assert.equal(interfaceRank('ens18'), 0)
  assert.equal(interfaceRank('eno1'), 0)
  // 多段 PCI 路径 / USB 网卡转接的名字：都是物理有线口，必须排在同一档（反馈 2609）。
  assert.equal(interfaceRank('enp86s0'), 0)
  assert.equal(interfaceRank('enp0s31f6'), 0)
  assert.equal(interfaceRank('enx5c3a45a1b2c3'), 0)
  assert.equal(interfaceRank('en0'), 1)
  assert.equal(interfaceRank('en7'), 1)
  assert.equal(interfaceRank('wlan0'), 2)
  assert.equal(interfaceRank('wl0'), 2)
  assert.equal(interfaceRank('bridge100'), 3)
  assert.equal(interfaceRank('safeline-ce'), 3)
})

test('事故复现：测试服务器的 safeline-ce 不再被当成局域网地址', () => {
  // 210.16.177.228 的真实快照：物理网卡只有公网，唯一 RFC1918 来自 WAF 容器。
  const server = ifaces({
    lo: '127.0.0.1',
    ens37f0: ['111.180.197.228', '210.16.177.228'],
    'br-4fda23006641': '172.21.0.1',
    'safeline-ce': '192.168.0.1',
    docker0: '172.17.0.1',
  })
  assert.deepEqual(lanUrls(18787, server), [])
  assert.deepEqual(lanCandidates(18787, server), [])
  // 直接锁住具体地址，防止将来又通过别的网卡名漏进来
  assert.equal(lanUrls(18787, server).includes('http://192.168.0.1:18787'), false)
})

test('反馈 1562 事故复现：节点小宝 NodeBabyLink 不再抢在真实局域网前面', () => {
  // Windows 现场快照：真实以太网 172.16.183.129，节点小宝虚拟网卡挂 10.222.222.1/32。
  // 修复前 NodeBabyLink 没进黑名单、rank 落默认 3，和以太网同档，候选顺序退化成
  // os.networkInterfaces() 的枚举顺序 —— 手机按序挨个试就先探到死地址。
  const host = ifaces({
    NodeBabyLink: '10.222.222.1',
    Ethernet: '172.16.183.129',
  })
  assert.deepEqual(lanUrls(18787, host), ['http://172.16.183.129:18787'])
  assert.deepEqual(lanCandidates(18787, host), [
    { url: 'http://172.16.183.129:18787', interface: 'Ethernet', family: 'IPv4', address: '172.16.183.129' },
  ])
  // 直接锁住具体地址，防止将来又通过别的网卡名漏进来
  assert.equal(lanUrls(18787, host).includes('http://10.222.222.1:18787'), false)
})

test('物理网卡上的私有地址正常上报并带上端口', () => {
  const mac = ifaces({
    lo0: '127.0.0.1',
    en0: '192.168.31.253',
    utun3: '10.8.0.2',
    awdl0: '169.254.1.1',
  })
  assert.deepEqual(lanUrls(18787, mac), ['http://192.168.31.253:18787'])
  assert.deepEqual(lanCandidates(18787, mac), [
    { url: 'http://192.168.31.253:18787', interface: 'en0', family: 'IPv4', address: '192.168.31.253' },
  ])
})

test('多网卡按 rank 排序，同 rank 保持声明顺序', () => {
  const host = ifaces({
    wlan0: '192.168.1.50',
    en0: '10.0.0.9',
    eth0: '172.16.5.5',
    en1: '10.0.0.10',
  })
  assert.deepEqual(lanUrls(9000, host), [
    'http://172.16.5.5:9000', // eth0 rank 0
    'http://10.0.0.9:9000', // en0 rank 1
    'http://10.0.0.10:9000', // en1 rank 1，保持声明顺序
    'http://192.168.1.50:9000', // wlan0 rank 2
  ])
})

test('公网地址、回环与 internal 网卡被排除', () => {
  const host = ifaces({ eth0: '203.0.113.7' })
  host.eth0.push({ address: '192.168.9.9', family: 'IPv4', internal: true })
  host.eth0.push({ address: '192.168.9.10', family: 'IPv6', internal: false })
  assert.deepEqual(lanUrls(18787, host), [])
})

test('重复地址只保留一次，且最多 16 个候选', () => {
  const dup = ifaces({ eth0: '192.168.1.5', en0: '192.168.1.5' })
  assert.deepEqual(lanUrls(18787, dup), ['http://192.168.1.5:18787'])

  const many = {}
  for (let i = 1; i <= 20; i += 1) many[`eth${i}`] = `10.0.${i}.1`
  assert.equal(lanUrls(18787, ifaces(many)).length, 16)
})

test('空 / 异常入参不抛错', () => {
  assert.deepEqual(lanUrls(18787, {}), [])
  assert.deepEqual(lanUrls(18787, null), [])
  assert.deepEqual(lanUrls(18787, { eth0: null }), [])
  // 缺 family 的条目一律跳过（真实 os.networkInterfaces() 总会给 family，
  // 这里只是保证畸形条目不会让整次枚举抛错或漏出未校验的地址）。
  assert.deepEqual(lanUrls(18787, { eth0: [null, { address: '192.168.1.1' }] }), [])
  assert.deepEqual(lanUrls(18787, { eth0: [null, { address: '192.168.1.1', family: 'IPv4', internal: false }] }), ['http://192.168.1.1:18787'])
  // 注意：显式传 undefined 会命中 `= os.networkInterfaces()` 默认值，
  // 结果取决于跑测试的机器，因此这里不覆盖该分支。
})

/**
 * 「手机优先用这条」（面板上那个选择，存成设置项 `preferredLanAddress`）。
 *
 * 这个选择能兑现的唯一方式是**顺序**：App 拿到候选之后按顺序挨个试，所以宿主只能把选中的
 * 那条挪到最前。下面这几条钉的就是这次挪动的边界——尤其是「另外几条必须留着当兜底」和
 * 「选的那条不存在了就退回宿主排序」，这两条错了就是真机上「选一次反而连不上」。
 */
test('选中的候选排到最前，其余原样留在后面当兜底', () => {
  const list = [
    { url: 'http://10.0.0.9:18787', address: '10.0.0.9', interface: 'en0' },
    { url: 'http://172.16.5.5:18787', address: '172.16.5.5', interface: 'eth0' },
    { url: 'http://192.168.1.50:18787', address: '192.168.1.50', interface: 'wlan0' },
  ]
  const ordered = orderCandidates(list, '192.168.1.50')
  assert.deepEqual(ordered.map((item) => item.address), ['192.168.1.50', '10.0.0.9', '172.16.5.5'])
  // 原数组不许被就地改掉：调用方（二维码与 connection-info 两个消费点）共用同一份清单。
  assert.deepEqual(list.map((item) => item.address), ['10.0.0.9', '172.16.5.5', '192.168.1.50'])
})

test('已经排在最前、没指定、或者压根没这条，都原样返回', () => {
  const list = [
    { url: 'http://10.0.0.9:18787', address: '10.0.0.9' },
    { url: 'http://172.16.5.5:18787', address: '172.16.5.5' },
  ]
  assert.equal(orderCandidates(list, '10.0.0.9'), list)
  assert.equal(orderCandidates(list, ''), list)
  assert.equal(orderCandidates(list, '   '), list)
  assert.equal(orderCandidates(list, undefined), list)
  // 换了网段/拔了网卡之后选的那条就不在了：必须退回宿主的排序，绝不能把候选清空。
  assert.equal(orderCandidates(list, '192.168.9.9'), list)
})

test('只有一条或空清单时不折腾', () => {
  const one = [{ url: 'http://10.0.0.9:18787', address: '10.0.0.9' }]
  assert.equal(orderCandidates(one, '172.16.5.5'), one)
  assert.deepEqual(orderCandidates([], '10.0.0.9'), [])
  // 异常入参不抛：它喂的是二维码与移动端连接信息，跟 advertisedCandidates 同一个口径。
  assert.deepEqual(orderCandidates(null, '10.0.0.9'), [])
  assert.deepEqual(orderCandidates(undefined, '10.0.0.9'), [])
  // 畸形条目既不算命中也不被抹掉：读 `item.address` 走的是 `item &&`，整条照旧留在原位。
  assert.deepEqual(orderCandidates([null, { address: '10.0.0.9' }], '10.0.0.9'), [
    { address: '10.0.0.9' },
    null,
  ])
})

/**
 * 手机手填的直连地址（设置项 `manualLanUrl`，通常是内网穿透域名）。
 *
 * 这一条与「手机优先用这条」是两件事：那条只调整网卡候选的顺序，这条**新增**一条候选 ——
 * 域名是网卡扫描永远扫不出来的东西，只能由人在手机上手打。它每一次都跟着 `/connection-info`
 * 回来（否则手机重启、换网之后这份设置就消失了），但**排在最后**：它绕公网，同一个 WiFi 里
 * 内网是几毫秒、它是几十到几百毫秒，排最前会让手机按「先回话的赢」永远选中它，家里那条
 * 内网地址一次都不试（2026-10-30 用户报的「现在没有局域网了」）。
 */
test('手填的地址排在最后当兜底，网卡候选一条不少地排在前面', () => {
  const nic = [
    { url: 'http://10.0.0.9:18787', address: '10.0.0.9', interface: 'en0' },
    { url: 'http://172.16.5.5:18787', address: '172.16.5.5', interface: 'eth0' },
  ]
  const manual = manualCandidate('https://home.example.com:8443/')
  assert.deepEqual(manual, { url: 'https://home.example.com:8443', address: 'home.example.com', interface: 'manual', family: 'IPv4' })
  const ordered = phoneCandidates(nic, { preferred: '172.16.5.5', manual: 'https://home.example.com:8443' })
  // 「优先用这条」只在网卡地址之间挪位置；手填的那条跟在最后，抢不到内网那条的路。
  assert.deepEqual(ordered.map((item) => item.url), ['http://172.16.5.5:18787', 'http://10.0.0.9:18787', 'https://home.example.com:8443'])
  assert.deepEqual(nic.map((item) => item.address), ['10.0.0.9', '172.16.5.5'], '原数组不许被就地改掉')
})

test('手填的值不合法时原样退回网卡候选，绝不把整份候选清空', () => {
  const nic = [{ url: 'http://10.0.0.9:18787', address: '10.0.0.9' }]
  for (const bad of ['', '   ', 'home.example.com', 'ftp://home.example.com', 'http://', null, undefined, 42]) {
    assert.equal(manualCandidate(bad), null)
    assert.deepEqual(phoneCandidates(nic, { manual: bad }), nic)
  }
  // 与网卡候选重复时按 url 去重，不出现两条一样的。
  assert.deepEqual(
    phoneCandidates(nic, { manual: 'http://10.0.0.9:18787' }).map((item) => item.url),
    ['http://10.0.0.9:18787'],
  )
})

/**
 * 手机手填的 IPv6 直连地址（设置项 `manualIpv6Url`）。
 *
 * 与上面那条是同一件事的 IPv6 版：网卡枚举只报这台机器此刻真实挂着的地址，人可能想固定成
 * 「运营商分给我、但网卡上暂时没挂」的那一条（临时地址轮换、换前缀、网卡拔了）。判据、排序
 * 与去重口径必须跟 `ipv6Candidates` 一致 —— App 拿它开的是同一条独立通道，混进域名 / v4
 * 等于让那条通道去拨一个不属于它的地址。
 */
test('手填的 IPv6 地址：解出裸地址、只收 v6 字面量、缀在网卡候选最后', () => {
  // 值形如 `ipv6Candidates` 的 url：地址必须带方括号，`address` 字段反而不能带
  // （面板按裸地址显示、按裸地址匹配）。
  assert.deepEqual(manualIpv6Candidate('http://[240E::1]:18787/'), {
    url: 'http://[240E::1]:18787',
    address: '240e::1',
    interface: 'manual',
    family: 'IPv6',
  })
  const nic = [
    { url: 'http://[240e:338:5213:6c11::998]:18787', address: '240e:338:5213:6c11::998', interface: 'en1', family: 'IPv6' },
    { url: 'http://[240e:338:5213:6c11::1]:18787', address: '240e:338:5213:6c11::1', interface: 'en1', family: 'IPv6' },
  ]
  // 只追加、不替换：两条网卡候选照旧排在前面，手填那条缀在最后。
  assert.deepEqual(
    withManualIpv6Candidate(nic, 'http://[240e:1:2::998]:18787').map((item) => item.url),
    [...nic.map((item) => item.url), 'http://[240e:1:2::998]:18787'],
  )
  assert.deepEqual(nic.map((item) => item.address), ['240e:338:5213:6c11::998', '240e:338:5213:6c11::1'], '原数组不许被就地改掉')
})

test('手填的 IPv6 值不合法时原样退回网卡候选；同址同端口的不同写法只留一条', () => {
  const nic = [{ url: 'http://[240e::1]:18787', address: '240e::1', interface: 'en1', family: 'IPv6' }]
  for (const bad of ['', '   ', '240e::1', 'home.example.com', 'http://home.example.com:8443', 'http://10.0.0.9:18787', 'ftp://[240e::1]', 'http://', null, undefined, 42]) {
    assert.equal(manualIpv6Candidate(bad), null, String(bad))
    assert.deepEqual(withManualIpv6Candidate(nic, bad), nic)
  }
  assert.deepEqual(withManualIpv6Candidate(null, 'http://[240e::1]:18787'), [
    { url: 'http://[240e::1]:18787', address: '240e::1', interface: 'manual', family: 'IPv6' },
  ])
  // `[240e:0:0:0:0:0:0:1]` 与 `[240e::1]` 是同一个地址的两种写法，端口也相同才算同一个
  // endpoint；去重按规范化的地址 + 端口。逐字比 URL 会留下两条、让手机对同一个地址各探一次。
  const expanded = [{ url: 'http://[240e:0:0:0:0:0:0:1]:18787', address: '240e:0:0:0:0:0:0:1', interface: 'en1', family: 'IPv6' }]
  assert.deepEqual(
    withManualIpv6Candidate(expanded, 'http://[240e::1]:18787').map((item) => item.interface),
    ['manual'],
  )
})

test('手填 IPv6 与网卡候选同址不同端口：两条都留着，网卡在前手填在后', () => {
  // 这次修的 bug：旧实现只按地址数值去重，手填端口写错时把网卡那条唯一活着的候选整条删掉。
  const nic = [{ url: 'http://[240e::1]:18788', address: '240e::1', interface: 'en1', family: 'IPv6' }]
  const merged = withManualIpv6Candidate(nic, 'http://[240e::1]:18787')
  assert.deepEqual(merged.map((item) => item.url), [
    'http://[240e::1]:18788', // 自动候选照旧在前，端口一个字没改
    'http://[240e::1]:18787', // 手填兜底缀在最后
  ])
  assert.deepEqual(merged.map((item) => item.interface), ['en1', 'manual'])
  assert.deepEqual(nic, [{ url: 'http://[240e::1]:18788', address: '240e::1', interface: 'en1', family: 'IPv6' }], '原数组不许被就地改掉')
  // 手填用展开 / 大写写法也一样：地址归一后只是端口不同，仍然两条都留。
  assert.deepEqual(
    withManualIpv6Candidate(nic, 'http://[240E:0:0:0:0:0:0:1]:18787').map((item) => item.url),
    ['http://[240e::1]:18788', 'http://[240E:0:0:0:0:0:0:1]:18787'],
  )
})

test('手填 IPv6 非法（含端口写错）时网卡候选一条不少', () => {
  const nic = [{ url: 'http://[240e::1]:18788', address: '240e::1', interface: 'en1', family: 'IPv6' }]
  for (const bad of ['', 'http://[240e::1]:nope', 'http://[240e::1]:70000', 'http://not-an-ip:18788']) {
    assert.equal(manualIpv6Candidate(bad), null, String(bad))
    assert.deepEqual(withManualIpv6Candidate(nic, bad), nic, String(bad))
  }
})

/**
 * 手机不在同一个 Wi-Fi 里时，唯一有可能直连进来的就是**宿主这块网卡上的 IPv6 全球单播
 * 地址**。下面这一组钉的是它的判据面：收哪些、不收哪些、产出什么形状、去重按什么算。
 *
 * 为什么判据必须写得这么死：这些地址会被塞进二维码、由 App 拿去直连，错收一条的代价是
 * 手机上多一次拨不通的探测（和 IPv4 那份同一个道理）；而**假公网**（6to4 / Teredo）更糟
 * ——它们看起来像公网地址、事实上要靠一台外部中继才通，报出去等于骗 App 去走一条死路。
 */
test('ipv6Number 剥掉方括号与 zone id，支持压缩写法与内嵌 IPv4 尾巴', () => {
  const base = ipv6Number('240e::1')
  assert.equal(base, 0x240e0000000000000000000000000001n)
  assert.equal(ipv6Number('[240e::1]'), base)
  // macOS 上 os.networkInterfaces() 会给带 zone 的地址写成 `fe80::1%en0`，方括号与 zone
  // id 都先剥掉再解 —— 剥不掉就整条解析失败，这块网卡的地址会被静默漏掉。
  assert.equal(ipv6Number('240e::1%en0'), base)
  // 压缩写法、展开写法与大小写解出来是同一个数值（去重按这个值算，见后面那条）。
  assert.equal(ipv6Number('240e:1:2::998'), ipv6Number('240E:1:2:0:0:0:0:998'))
  // 内嵌 IPv4 尾巴折成最后两段。
  assert.equal(ipv6Number('::ffff:192.168.1.1'), 0xffffc0a80101n)
  // 非法串一律 null：看不懂的文本绝不能当成地址发出去。
  for (const bad of ['not-an-ip', '[240e::1]:18787', '', '192.168.1.1', '240e::1::2', '240e:1:2:3:4:5:6:7:8']) {
    assert.equal(ipv6Number(bad), null, bad)
  }
})

test('isGlobalUnicastV6 只收 2000::/3，并排掉三种长得像公网的假地址', () => {
  for (const address of [
    '240e::1', // 中国电信的段，就是「手机在别的网络里拨回来」那条
    '240e:1:2::998',
    '240E:0:0:0:0:0:0:1',
    '[240e::1]',
    '2000::',
    '3fff:ffff::1',
    '2001:4860:4860::8888', // 2001::/32 只吃掉 2001:0000:/32，这个是真的公网地址
  ]) {
    assert.equal(isGlobalUnicastV6(address), true, address)
  }
  // 2000::/3 的两头之外不是全球单播。
  for (const address of ['1fff::1', '4000::1']) assert.equal(isGlobalUnicastV6(address), false, address)
  // 三种「长得像公网却收不到入站」：6to4（要靠公网中继）、Teredo（隧道端点）、文档段。
  for (const address of ['2002::1', '2002:0102:0304::1', '2001::1', '2001:0:0:0:0:0:0:1', '2001:db8::1']) {
    assert.equal(isGlobalUnicastV6(address), false, address)
  }
  // 非全球单播：链路本地 / ULA / 已废弃的站点本地 / 组播 / 回环 / 未指定 / IPv4 映射。
  for (const address of [
    'fe80::1',
    'fc00::1',
    'fd00::1',
    'fec0::1',
    'ff00::1',
    'ff02::1',
    '::1',
    '::',
    '::ffff:192.168.1.1',
  ]) {
    assert.equal(isGlobalUnicastV6(address), false, address)
  }
  // 解析不出来的串同样一律 false。
  for (const address of ['not-an-ip', '[240e::1]:18787', '', '192.168.1.1', null, undefined]) {
    assert.equal(isGlobalUnicastV6(address), false, String(address))
  }
})

test('zone id 与内嵌 IPv4 尾巴：剥得掉，但不等于放行', () => {
  // zone id 只对本链路有意义，剥它是为了让后面那层判定能跑；剥完仍是链路本地，一律不收。
  assert.equal(ipv6Number('fe80::1%en0'), ipv6Number('fe80::1'))
  assert.equal(isGlobalUnicastV6('fe80::1%en0'), false)
  assert.equal(isGlobalUnicastV6('[fe80::1%en0]'), false)
  // 带 zone id 的全球单播照旧收得到（别因为多了一截 zone 就把整块网卡丢掉）。
  assert.equal(isGlobalUnicastV6('240e::1%en0'), true)
  // 内嵌 IPv4 尾巴：`::ffff:192.168.1.1` 是 IPv4 映射地址，解得出数值但不是全球单播；
  // 收下它等于让手机去拨 `http://[::ffff:192.168.1.1]:18787` 这种到不了的地方。
  assert.equal(isGlobalUnicastV6('::ffff:192.168.1.1'), false)
  assert.equal(isGlobalUnicastV6('::ffff:8.8.8.8'), false)
})

test('IPv6 候选的 url 带方括号，address 留裸地址', () => {
  const host = v6ifaces({ en0: '240e::1' })
  assert.deepEqual(ipv6Candidates(18787, host), [
    { url: 'http://[240e::1]:18787', interface: 'en0', family: 'IPv6', address: '240e::1' },
  ])
  // 裸着拼出来是 `http://240e::1:18787` —— 一个解析不出来的坏地址，App 拨过去必失败。
  const [candidate] = ipv6Candidates(18787, host)
  assert.equal(candidate.url.includes('['), true)
  assert.equal(candidate.address.includes('['), false)
  // 面板的「手机优先用这条」是按**裸地址**匹配的（`orderCandidates`）：address 一旦也带上
  // 方括号，用户选过的那条就再也匹配不上，那次选择等于白做。
  const picked = orderCandidates(ipv6Candidates(18787, v6ifaces({ eth0: '240e::2', en0: '240e::1' })), '240e::1')
  assert.equal(picked[0].url, 'http://[240e::1]:18787')
  assert.equal(picked[0].address, '240e::1')
})

test('同一个地址的压缩、展开与大小写写法只算一条候选', () => {
  const same = v6ifaces({
    en0: ['240e:1:2::998', '240E:1:2:0:0:0:0:998', '240e:1:2:0:0:0:0:998'],
  })
  assert.equal(ipv6Urls(18787, same).length, 1)
  // 跨网卡的同一个地址同样只算一条 —— 它挂在两块网卡上也还是一个地址，各探一次是白花一次超时。
  // 去重发生在按网卡优先级排序之后，所以留下的是 rank 更靠前的那块的写法。
  assert.deepEqual(
    ipv6Urls(18787, v6ifaces({ en0: '240e:1:2::998', eth0: '240E:1:2:0:0:0:0:998' })),
    ['http://[240E:1:2:0:0:0:0:998]:18787'],
  )
})

test('IPv6 候选最多 4 条', () => {
  // 上限是为二维码设的：候选随二维码一起被带走，条数一多二维码就密到扫不动。
  const many = {}
  for (let i = 1; i <= 8; i += 1) many[`eth${i}`] = `240e::${i}`
  assert.equal(ipv6Interfaces(18787, v6ifaces(many)).length, 4)
  assert.equal(ipv6Urls(18787, v6ifaces(many)).length, 4)
  // 一条稳定地址 + 两条临时地址是常见的一台机器，别把上限当成「只留一条」。
  assert.equal(ipv6Urls(18787, v6ifaces({ en0: ['240e::1', '240e::2', '240e::3'] })).length, 3)
})

test('虚拟 / VPN 网卡与 internal 网卡上的 IPv6 一律跳过', () => {
  const host = v6ifaces({
    lo0: '::1',
    en0: '240e::1',
    docker0: '240e::9',
    utun3: '240e::10',
    awdl0: '240e::11',
    'safeline-ce': '240e::12',
  })
  assert.deepEqual(ipv6Urls(18787, host), ['http://[240e::1]:18787'])
  // internal: true 的地址不摆出来（lo0 那条就是），显式再来一条全球单播的钉住它。
  const internal = v6ifaces({ en0: '240e::1' })
  internal.en0.push({ address: '240e::2', family: 'IPv6', internal: true })
  assert.deepEqual(ipv6Urls(18787, internal), ['http://[240e::1]:18787'])
})

test('family 必须显式对上，IPv4 记录与缺 family 的畸形条目不进 IPv6 候选', () => {
  // 注意 `ifaces()` 助手把一切写成 family:'IPv4'：拿它喂 IPv6 这几份清单必须一无所获，
  // 否则「IPv4 记录漏进 IPv6 候选」会被当成通过。
  assert.deepEqual(ipv6Urls(18787, ifaces({ en0: '240e::1' })), [])
  // os.networkInterfaces() 在新版本 node 上给数字 6，两种写法都得认。
  assert.deepEqual(ipv6Urls(18787, { en0: [{ address: '240e::1', family: 6, internal: false }] }), [
    'http://[240e::1]:18787',
  ])
  assert.deepEqual(ipv6Urls(18787, { en0: [{ address: '240e::1', family: 4, internal: false }] }), [])
  assert.deepEqual(ipv6Urls(18787, { en0: [{ address: '240e::1', internal: false }] }), [])
})

test('IPv6 清单的空 / 异常入参不抛错', () => {
  assert.deepEqual(ipv6Urls(18787, {}), [])
  assert.deepEqual(ipv6Urls(18787, null), [])
  assert.deepEqual(ipv6Urls(18787, { eth0: null }), [])
  assert.deepEqual(ipv6Urls(18787, { eth0: [null, { address: '240e::1' }] }), [])
  assert.deepEqual(ipv6Urls(18787, { eth0: [null, { address: '240e::1', family: 'IPv6', internal: false }] }), [
    'http://[240e::1]:18787',
  ])
  // 整条枚举炸掉时回空清单：`ipv6Candidates` 喂的是二维码与 /connection-info，
  // 不能让一份畸形网卡快照把整条控制面拖下水。
  assert.deepEqual(ipv6Candidates(18787, { eth0: 42 }), [])
})

test('只有 IPv6、没有任何 IPv4 的机器上 advertisedCandidates 仍然为空', () => {
  // 刻意设计（2026-10-11 定）：那份清单的语义是「手机和这台机器在同一个
  // Wi-Fi 里能直连的地址」，有私网就只带私网；IPv6 那份单独走 `ipv6Candidates`、由 App 另开
  // 一条通道（它要和公网中转比速度，退避窗口也不同），**不并进来**。
  const onlyV6 = {
    lo0: [{ address: '::1', family: 'IPv6', internal: true }],
    en0: [{ address: '240e::1', family: 'IPv6', internal: false }],
  }
  assert.deepEqual(advertisedCandidates(18787, onlyV6), [])
  // 同一份快照在 IPv6 那份清单里照常产出：回空是因为「不掺进来」，不是因为枚举瞎了。
  assert.deepEqual(ipv6Urls(18787, onlyV6), ['http://[240e::1]:18787'])
})

// 反馈 1569：插件跑在容器里时，eth0 上的容器内网地址（172.18.0.2 等）手机拨不进来。
// 判据走「进程是不是在容器里」的开关（测试用 opts.inContainer 注入），不碰 172 地址段规则。
test('容器里没有局域网候选：容器 eth0 不进清单，172 段判据本身不变', () => {
  const containerIfaces = ifaces({ lo: '127.0.0.1', eth0: '172.18.0.2' })
  // 不在容器：eth0 的 172 段照旧是合法局域网候选（1012 拍板不被本改动推翻）。
  assert.deepEqual(lanUrls(18787, containerIfaces, { inContainer: false }), ['http://172.18.0.2:18787'])
  // 在容器：同一份网卡快照一条私网候选都不产出。
  assert.deepEqual(lanUrls(18787, containerIfaces, { inContainer: true, isHostNic: () => false }), [])
  assert.deepEqual(lanCandidates(18787, containerIfaces, { inContainer: true, isHostNic: () => false }), [])
})

// 反馈 3197：NAS Docker network_mode: host 下容器看到的是宿主真实网卡（bridge0=192.168.31.200，
// 手机能拨进来），但 /.dockerenv 命中让 1569 把私网清单整条清掉，二维码里一条地址都不剩。
// 判据改成「看到除 lo / eth0 外的非虚拟网卡挂了 RFC1918 就算 host 网络，不清空」。
test('host 网络容器：看到宿主真实网卡时私网候选不清空，bridge0 进清单', () => {
  const hostNet = ifaces({
    lo: '127.0.0.1',
    eth0: '172.18.0.2',
    bridge0: '192.168.31.200',
  })
  // 生产路径：inContainer 命中，但由网卡快照探出 host 网络，不清空。
  const urls = lanUrls(18787, hostNet, { inContainer: true })
  assert.equal(urls.includes('http://192.168.31.200:18787'), true)
  assert.deepEqual(lanCandidates(18787, hostNet, { inContainer: true }).find((c) => c.address === '192.168.31.200'), {
    url: 'http://192.168.31.200:18787', interface: 'bridge0', family: 'IPv4', address: '192.168.31.200',
  })
  // 注入路径：opts.hostNetwork 明确给 host 时结果一致。
  assert.deepEqual(lanUrls(18787, hostNet, { inContainer: true, hostNetwork: true }), urls)
  // 注入 bridge 时即便看到 bridge0 也照样清空（可注入判据确实生效）。
  assert.deepEqual(lanUrls(18787, hostNet, { inContainer: true, hostNetwork: false }), [])
})

test('桥接容器仍为空：只有 lo + eth0 时维持 1569 清空，eth0 不混进候选', () => {
  const bridged = ifaces({ lo: '127.0.0.1', eth0: '172.18.0.2' })
  // 同一份快照：不在容器时 eth0 的 172 段照旧是合法候选；在容器时一条都不产出。
  assert.deepEqual(lanUrls(18787, bridged, { inContainer: false }), ['http://172.18.0.2:18787'])
  assert.deepEqual(lanUrls(18787, bridged, { inContainer: true, isHostNic: () => false }), [])
  // 虚拟网卡挂私网也不算「宿主真实网卡」，桥接容器仍清空。
  const withVirtual = ifaces({ lo: '127.0.0.1', eth0: '172.18.0.2', docker0: '172.17.0.1', 'br-4fda23006641': '172.18.1.1' })
  assert.deepEqual(lanUrls(18787, withVirtual, { inContainer: true, isHostNic: () => false }), [])
})

// 反馈 3326：NAS / 树莓派 / 关掉 predictable names 的机器上，宿主唯一那块真实网卡就叫 eth0。
// 「是不是宿主网卡」这个事实由 `opts.isHostNic` 注入 —— CI 上没有 /sys/class/net，不能靠真 sysfs。
test('eth0 有 device 链接（宿主真实网卡）：host 网络容器里放行它的私网候选', () => {
  const eth0Only = ifaces({ lo: '127.0.0.1', eth0: '192.168.1.9', docker0: '172.17.0.1' })
  // 快照里除了 lo + eth0 只剩被黑名单挡掉的虚拟口：按名字跳过 eth0 会让这台机器一条候选都不报。
  const isHostNic = (name) => name === 'eth0'
  assert.deepEqual(lanUrls(18787, eth0Only, { inContainer: true, isHostNic }), ['http://192.168.1.9:18787'])
  assert.deepEqual(lanCandidates(18787, eth0Only, { inContainer: true, isHostNic }), [
    { url: 'http://192.168.1.9:18787', interface: 'eth0', family: 'IPv4', address: '192.168.1.9' },
  ])
  // 同一个事实给 false 就照 1569 清空：放行与否只由这一个判据决定。
  assert.deepEqual(lanUrls(18787, eth0Only, { inContainer: true, isHostNic: () => false }), [])
})

test('eth0 没有 device 链接（桥接容器的 veth 那头）：维持清空', () => {
  const bridged = ifaces({ lo: '127.0.0.1', eth0: '172.18.0.2' })
  assert.deepEqual(lanUrls(18787, bridged, { inContainer: true, isHostNic: () => false }), [])
  // 同一份快照换成「是宿主网卡」的事实就放行：分支由注入的事实决定，不靠 iflink 之类旁证。
  assert.deepEqual(lanUrls(18787, bridged, { inContainer: true, isHostNic: () => true }), ['http://172.18.0.2:18787'])
})

test('容器里 advertisedCandidates 退到公网候选 + 手填地址，不是彻底失联', () => {
  // 容器网卡是私网（172.18.0.2），公网地址挂在另一块网卡上：容器开关下私网清单空，
  // advertisedCandidates 按既有逻辑退回公网，二维码仍有可拨地址（配自建/公网线路的场景）。
  const ifs = ifaces({ lo: '127.0.0.1', eth0: '172.18.0.2', eth1: '36.140.243.33' })
  assert.deepEqual(
    advertisedCandidates(18787, ifs, { inContainer: false }).map((c) => c.url),
    ['http://172.18.0.2:18787'],
  )
  assert.deepEqual(
    advertisedCandidates(18787, ifs, { inContainer: true, isHostNic: () => false }).map((c) => c.url),
    ['http://36.140.243.33:18787'],
  )
  // 手填地址走 withManualCandidate 单独追加，不受容器开关影响（容器用户常靠手填公网入口）。
  assert.deepEqual(
    withManualCandidate(lanInterfaces(18787, ifs, { inContainer: true, isHostNic: () => false }), 'https://my-host.example:8443').map((c) => c.url),
    ['https://my-host.example:8443'],
  )
})

test('反馈 2832：热点私网仍排前，公网 IPv4 兜底缀后且不误标成 lan', () => {
  // Windows 移动热点 / ICS 虚拟网卡挂 192.168.137.1，是机器上唯一的 LAN 候选；真网卡直挂公网
  // 的用户，旧口径「有私网就只给私网」把公网 IPv4 压住，二维码里只剩一条手机拨不通的死地址。
  const host = ifaces({ '本地连接* 1': '192.168.137.1', en0: '210.16.177.228' })
  // 热点网卡不是虚拟网卡：手机连电脑热点是合法局域网，macOS bridge100 / ap* 同理，不能按名字滤。
  assert.equal(isVirtualInterface('本地连接* 1'), false)
  assert.equal(isVirtualInterface('Local Area Connection* 1'), false)
  // 总控上报那份只给私网 —— 公网地址绝不能被塞进去标成 kind:'lan'。
  const advertised = advertisedCandidates(18787, host)
  assert.deepEqual(advertised.map((c) => c.url), ['http://192.168.137.1:18787'])
  // 手机侧合并点补公网兜底，LAN 仍排在最前。
  const merged = withPublicIpv4Fallback(advertised, 18787, host)
  assert.deepEqual(merged.map((c) => c.url), [
    'http://192.168.137.1:18787',
    'http://210.16.177.228:18787',
  ])
  assert.deepEqual(merged.map((c) => c.interface), ['本地连接* 1', 'en0'])
  assert.deepEqual(advertised.map((c) => c.url), ['http://192.168.137.1:18787'], '原数组不许被就地改掉')
  // 没有私网时 advertisedCandidates 自己已退到公网，兜底不许再加一条重复的。
  const onlyPublic = ifaces({ en0: '210.16.177.228' })
  assert.deepEqual(
    withPublicIpv4Fallback(advertisedCandidates(18787, onlyPublic), 18787, onlyPublic).map((c) => c.url),
    ['http://210.16.177.228:18787'],
  )
  // 异常入参不抛：它喂的是二维码与连接信息，不能把整条控制面拖下水。
  assert.deepEqual(withPublicIpv4Fallback(null, 18787, host).map((c) => c.url), ['http://210.16.177.228:18787'])
  assert.deepEqual(withPublicIpv4Fallback(advertised, 18787, null), advertised)
})

test('容器标记探测返回布尔，读不到标记时按不在容器处理', () => {
  // 只钉「函数存在且返回布尔」，不钉具体值 —— 测试机可能在也可能不在容器里。
  assert.equal(typeof isContainerRuntime(), 'boolean')
})

test('退休的 IPv6 地址不进候选，写法归一后同样挡住', () => {
  // PPPoE 重拨换前缀后旧地址先 deprecated 再消失：它仍挂在网卡上、也是全球单播，
  // 但收不到外面的连接。这里注入退休名单，验证候选生成把它踢掉、只留还在用的那条。
  const host = v6ifaces({ en0: ['240e::1', '240e::999'] })
  const retired = ['240e::999']
  const urls = ipv6Urls(18787, host, { retired })
  assert.deepEqual(urls, ['http://[240e::1]:18787'])
  // 压缩写法不同也算同一个地址（与去重同一套 ipv6Number 口径）。
  const expanded = ['240E:0:0:0:0:0:0:998']
  assert.deepEqual(ipv6Urls(18787, v6ifaces({ en0: ['240e::998', '240e::2'] }), { retired: expanded }), [
    'http://[240e::2]:18787',
  ])
  // 退休名单读不到（空）时退回老行为：两条都照常上报，不让候选生成断链。
  assert.equal(ipv6Urls(18787, host, { retired: [] }).length, 2)
})
