// 2026-12-05：新建。标准库手写 NAT-PMP / PCP 客户端，给候选补一条家用路由器的端口映射。
// 2026-12-07：重写 PCP 报文，按 RFC 6887 §7.1/§11.1 摆正公共头与 MAP 段的字段偏移。
// 原实现把 nonce/寿命/端口塞错位置，造出 58 字节（非 4 倍数）的畸形包，被 miniupnpd 拒收。
// 公共头 24 字节：版本/R+操作码/保留/寿命/客户端 IP；MAP 段 36 字节：nonce/协议/保留/内端口/外端口/外部 IP。
// 解析侧同样按响应头 24 字节 + MAP 段 36 字节取字段，result code 在偏移 3。
//
// 只做这两家：它们是无状态的 UDP 请求/响应，几十字节问完，用 net 包直接发即可。UPnP 需要
// SSDP 多播发现 + SOAP/XML 会话，标准库没有对应的轻量助手，拼出来是一大坨平台相关代码，
// 而移动端蜂窝网络压根没有 UPnP 路由器 —— 这里明确跳过，不为此引入依赖。
//
// 所有请求短超时、失败静默、并发跑，总时长一个 portMapBudget 封顶；发现的地址并进候选，
// 绝不拖慢起隧道（手机侧那条调用是同步阻塞的）。
package p2p

import (
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"net"
	"net/netip"
	"os"
	"strings"
	"sync"
	"time"
)

const (
	portMapPort     = 5351 // NAT-PMP 与 PCP 共用这个端口
	portMapTimeout  = 1200 * time.Millisecond
	portMapBudget   = 1500 * time.Millisecond
	portMapLifetime = 3600 // 映射租期（秒）
)

// defaultGateways 列几个可能跑着 NAT-PMP / PCP 的默认网关。
//
// 标准库没有跨平台的「默认网关」查询：Linux / Android 可以读 /proc/net/route（普通 App
// 可读、不需要 root），其它平台只能从本机私网地址推断 ".1"，再补几个家用路由器的常见
// 地址。具体哪家开着他协议由下面的短超时请求回答，失败静默。
func defaultGateways() []netip.Addr {
	seen := map[netip.Addr]bool{}
	var out []netip.Addr
	add := func(addr netip.Addr) {
		addr = addr.Unmap()
		if addr.Is4() && addr.IsValid() && !addr.IsUnspecified() && !seen[addr] {
			seen[addr] = true
			out = append(out, addr)
		}
	}
	for _, addr := range gatewaysFromProcRoute() {
		add(addr)
	}
	for _, addr := range localPrivateAddrs() {
		if !addr.Is4() {
			continue
		}
		raw := addr.As4()
		add(netip.AddrFrom4([4]byte{raw[0], raw[1], raw[2], 1}))
	}
	for _, text := range []string{"192.168.1.1", "192.168.0.1", "10.0.0.1", "172.16.0.1"} {
		add(netip.MustParseAddr(text))
	}
	return out
}

// gatewaysFromProcRoute 从 Linux 的 /proc/net/route 读默认网关（网关字段是十六进制小端）。
// 非 Linux、或者读不到就回空，交给推断那条路。
func gatewaysFromProcRoute() []netip.Addr {
	data, err := os.ReadFile("/proc/net/route")
	if err != nil {
		return nil
	}
	var out []netip.Addr
	for _, line := range strings.Split(string(data), "\n") {
		fields := strings.Fields(line)
		// 列序是 Iface / Destination / Gateway / Flags ...；默认路由目的地是 00000000。
		if len(fields) < 3 || fields[1] != "00000000" {
			continue
		}
		raw, err := hex.DecodeString(fields[2])
		if err != nil || len(raw) != 4 {
			continue
		}
		addr := netip.AddrFrom4([4]byte{raw[3], raw[2], raw[1], raw[0]})
		if addr.IsValid() && !addr.IsUnspecified() {
			out = append(out, addr)
		}
	}
	return out
}

// buildNatPMPMapRequest 拼 NAT-PMP 的 UDP 映射请求（RFC 6886 §7）。
func buildNatPMPMapRequest(port uint16) []byte {
	req := make([]byte, 12)
	req[1] = 1 // opcode: map UDP
	binary.BigEndian.PutUint16(req[4:6], port)
	binary.BigEndian.PutUint16(req[6:8], port)
	binary.BigEndian.PutUint32(req[8:12], portMapLifetime)
	return req
}

// parseNatPMPExternalAddr 解 NAT-PMP 外部地址响应（opcode 0x80）里的 WAN IP。
func parseNatPMPExternalAddr(data []byte) (netip.Addr, bool) {
	if len(data) < 12 || data[0] != 0 || data[1] != 0x80 || binary.BigEndian.Uint16(data[2:4]) != 0 {
		return netip.Addr{}, false
	}
	addr, ok := netip.AddrFromSlice(data[8:12])
	if !ok {
		return netip.Addr{}, false
	}
	addr = addr.Unmap()
	if !addr.Is4() || !addr.IsValid() {
		return netip.Addr{}, false
	}
	return addr, true
}

// parseNatPMPMapping 解 NAT-PMP 映射响应（opcode 0x81）的外部端口；WAN IP 来自上一步。
func parseNatPMPMapping(data []byte, wan netip.Addr) (netip.AddrPort, bool) {
	if len(data) < 16 || data[0] != 0 || data[1] != 0x81 || binary.BigEndian.Uint16(data[2:4]) != 0 {
		return netip.AddrPort{}, false
	}
	port := binary.BigEndian.Uint16(data[10:12])
	if port == 0 || !wan.IsValid() {
		return netip.AddrPort{}, false
	}
	return netip.AddrPortFrom(wan, port), true
}

// natPMPMapping 用 NAT-PMP 向网关要一条 UDP 映射。映射响应只回外部端口、不回公网 IP，
// 所以先问一次外部地址（opcode 0）拿 WAN IP；两家常有的组合都不支持时静默失败。
func natPMPMapping(gateway netip.Addr, port uint16) (netip.AddrPort, bool) {
	conn, err := net.DialUDP("udp4", nil, net.UDPAddrFromAddrPort(netip.AddrPortFrom(gateway, portMapPort)))
	if err != nil {
		return netip.AddrPort{}, false
	}
	defer func() { _ = conn.Close() }()
	_ = conn.SetDeadline(time.Now().Add(portMapTimeout))

	if _, err := conn.Write([]byte{0, 0}); err != nil {
		return netip.AddrPort{}, false
	}
	buf := make([]byte, 512)
	n, err := conn.Read(buf)
	if err != nil {
		return netip.AddrPort{}, false
	}
	wan, ok := parseNatPMPExternalAddr(buf[:n])
	if !ok {
		return netip.AddrPort{}, false
	}

	if _, err := conn.Write(buildNatPMPMapRequest(port)); err != nil {
		return netip.AddrPort{}, false
	}
	n, err = conn.Read(buf)
	if err != nil {
		return netip.AddrPort{}, false
	}
	return parseNatPMPMapping(buf[:n], wan)
}

// buildPCPMapRequest 拼 PCP 的 MAP 请求（RFC 6887 §7.1 + §11.1）。
//
// 公共头 24 字节：版本=2、R=0+opcode=1、保留 2 字节、寿命 4 字节、客户端 IP 16 字节（留零，
// 由网关从请求来源填）。MAP 段 36 字节：nonce 12 字节、协议 1、保留 3、内端口 2、
// 建议外端口 2、建议外部 IP 16（留零）。合计 60 字节，是 4 的倍数。
//
// client IP 与建议外部 IP 留零、nonce 随机：前者由网关按来源填，后者避免把昨天的响应认成今天的。
func buildPCPMapRequest(port uint16) []byte {
	req := make([]byte, 60)
	req[0] = 2                                            // version
	req[1] = 1                                            // R=0, opcode MAP=1
	binary.BigEndian.PutUint32(req[4:8], portMapLifetime) // 公共头·请求寿命
	_, _ = rand.Read(req[24:36])                          // MAP 段·12 字节 nonce
	req[36] = 17                                          // MAP 段·协议 UDP
	binary.BigEndian.PutUint16(req[40:42], port)          // MAP 段·内部端口
	binary.BigEndian.PutUint16(req[42:44], port)          // MAP 段·建议外部端口
	// req[44:60] 建议外部 IP 留零。
	return req
}

// parsePCPMapping 解 PCP MAP 响应（opcode 0x81）的外部 IP 与端口（RFC 6887 §7.2 + §11.1）。
//
// 响应头 24 字节：版本、R=1+opcode、保留、result code（偏移 3）、寿命、epoch、保留。
// MAP 段 36 字节：nonce 12、协议 1、保留 3、内端口 2、外部端口 2（偏移 42）、外部 IP 16（偏移 44）。
// 外部 IP 按 RFC 用 16 字节 IPv4-mapped IPv6 表示；少数实现把 v4 直接放在段首 4 字节，一并认。
func parsePCPMapping(data []byte) (netip.AddrPort, bool) {
	if len(data) < 60 || data[0] != 2 || data[1] != 0x81 || data[3] != 0 {
		return netip.AddrPort{}, false
	}
	addr, ok := netip.AddrFromSlice(data[44:60])
	if !ok {
		return netip.AddrPort{}, false
	}
	addr = addr.Unmap()
	if !addr.Is4() {
		addr, ok = netip.AddrFromSlice(data[44:48])
		if !ok {
			return netip.AddrPort{}, false
		}
		addr = addr.Unmap()
	}
	port := binary.BigEndian.Uint16(data[42:44])
	if !addr.Is4() || !addr.IsValid() || port == 0 {
		return netip.AddrPort{}, false
	}
	return netip.AddrPortFrom(addr, port), true
}

// pcpMapping 用 PCP 向网关要一条 UDP 映射。MAP 响应自带外部 IP 与端口，一次问答就够。
func pcpMapping(gateway netip.Addr, port uint16) (netip.AddrPort, bool) {
	conn, err := net.DialUDP("udp4", nil, net.UDPAddrFromAddrPort(netip.AddrPortFrom(gateway, portMapPort)))
	if err != nil {
		return netip.AddrPort{}, false
	}
	defer func() { _ = conn.Close() }()
	_ = conn.SetDeadline(time.Now().Add(portMapTimeout))

	if _, err := conn.Write(buildPCPMapRequest(port)); err != nil {
		return netip.AddrPort{}, false
	}
	buf := make([]byte, 512)
	n, err := conn.Read(buf)
	if err != nil {
		return netip.AddrPort{}, false
	}
	return parsePCPMapping(buf[:n])
}

// discoverPortMappings 在可能的默认网关上并发试 NAT-PMP 与 PCP，收集外部 ip:port 候选。
//
// 全程短超时、失败静默；总预算一个 portMapBudget 封顶，绝不拖慢起隧道。私网 / 回环地址
// 被丢掉 —— 端口映射的意义就是拿到公网可达的入口，拿到私网地址等于没拿到。
func discoverPortMappings(internalPort int) []netip.AddrPort {
	if internalPort <= 0 || internalPort > 65535 {
		return nil
	}
	gateways := defaultGateways()
	if len(gateways) == 0 {
		return nil
	}
	port := uint16(internalPort)
	results := make(chan netip.AddrPort, len(gateways)*2)
	var wg sync.WaitGroup
	for _, gateway := range gateways {
		for _, probe := range []func(netip.Addr, uint16) (netip.AddrPort, bool){natPMPMapping, pcpMapping} {
			wg.Add(1)
			go func(gw netip.Addr, fn func(netip.Addr, uint16) (netip.AddrPort, bool)) {
				defer wg.Done()
				addr, ok := fn(gw, port)
				if !ok || !addr.IsValid() || addr.Port() == 0 || addr.Addr().IsPrivate() || addr.Addr().IsLoopback() {
					return
				}
				select {
				case results <- addr:
				default:
				}
			}(gateway, probe)
		}
	}
	go func() {
		wg.Wait()
		close(results)
	}()

	seen := map[netip.AddrPort]bool{}
	var out []netip.AddrPort
	timer := time.NewTimer(portMapBudget)
	defer timer.Stop()
	for {
		select {
		case addr, ok := <-results:
			if !ok {
				return out
			}
			if !seen[addr] {
				seen[addr] = true
				out = append(out, addr)
			}
		case <-timer.C:
			return out
		}
	}
}
