// 2026-12-05：候选发现做全模块的单测：NAT64 前缀、UPnP 映射、TCP STUN 事务 ID。
//
// 全部不碰外网：DNS 用注入的假 resolver，UPnP 四个交互点全换成假函数，TCP STUN 用 net.Pipe。
// 守的是「逻辑别错」——前缀反推、协议字段、事务匹配、失败静默、总预算封顶。

package p2p

import (
	"context"
	"encoding/binary"
	"errors"
	"net"
	"net/netip"
	"testing"
	"time"
)

// ============================================================================
// 假体
// ============================================================================

// fakeNAT64Resolver 按网络类型吐可控结果，用来验「优先 ip6」「无 NAT64 安静返回」。
type fakeNAT64Resolver struct {
	addrs    []netip.Addr
	err      error
	networks []string
}

func (f *fakeNAT64Resolver) LookupNetIP(_ context.Context, network, _ string) ([]netip.Addr, error) {
	f.networks = append(f.networks, network)
	return f.addrs, f.err
}

// saveUpnpFns 把四个可注入点换成假的，并返回一个恢复函数（defer 调用，避免污染别的用例）。
func saveUpnpFns(t *testing.T, discover upnpDiscoverFn, fetch upnpFetchFn, parse upnpParseFn, soap upnpSOAPFn) {
	t.Helper()
	oldDiscover, oldFetch, oldParse, oldSOAP := upnpDiscover, upnpFetch, upnpParse, upnpSOAP
	upnpDiscover, upnpFetch, upnpParse, upnpSOAP = discover, fetch, parse, soap
	t.Cleanup(func() {
		upnpDiscover, upnpFetch, upnpParse, upnpSOAP = oldDiscover, oldFetch, oldParse, oldSOAP
	})
}

// buildTcpStunResponse 拼一条带 XOR-MAPPED-ADDRESS 的 Binding Success Response。
func buildTcpStunResponse(txID [12]byte, addr netip.AddrPort) []byte {
	var value []byte
	if addr.Addr().Is4() {
		raw := addr.Addr().As4()
		var mask [4]byte
		binary.BigEndian.PutUint32(mask[:], stunMagic)
		for i := range raw {
			raw[i] ^= mask[i]
		}
		port := addr.Port() ^ uint16(stunMagic>>16)
		value = []byte{0, 0x01, byte(port >> 8), byte(port & 0xff), raw[0], raw[1], raw[2], raw[3]}
	} else {
		raw := addr.Addr().As16()
		var mask [16]byte
		binary.BigEndian.PutUint32(mask[0:4], stunMagic)
		copy(mask[4:], txID[:])
		for i := range raw {
			raw[i] ^= mask[i]
		}
		port := addr.Port() ^ uint16(stunMagic>>16)
		value = []byte{0, 0x02, byte(port >> 8), byte(port & 0xff)}
		value = append(value, raw[:]...)
	}
	attr := make([]byte, 4+len(value))
	binary.BigEndian.PutUint16(attr[0:], attrXor)
	binary.BigEndian.PutUint16(attr[2:], uint16(len(value)))
	copy(attr[4:], value)

	header := make([]byte, stunHeaderLen)
	binary.BigEndian.PutUint16(header[0:], stunSuccess)
	binary.BigEndian.PutUint16(header[2:], uint16(len(attr)))
	binary.BigEndian.PutUint32(header[4:], stunMagic)
	copy(header[8:], txID[:])
	return append(header, attr...)
}

// ============================================================================
// NAT64
// ============================================================================

// 成功：DNS64 把 192.0.0.170 合成进公认前缀 64:ff9b::/96，据此反推出前缀并能拼出 IPv6 候选。
func TestNAT64PrefixFromWellKnown(t *testing.T) {
	resolver := &fakeNAT64Resolver{
		addrs: []netip.Addr{netip.MustParseAddr("64:ff9b::c000:aa")}, // ::192.0.0.170
	}
	prefix := DiscoverNAT64Prefix(context.Background(), resolver)
	if !prefix.IsValid() {
		t.Fatal("DNS64 合成的 AAAA 该反推出前缀")
	}
	if prefix.Bits() != 96 || prefix.Addr() != netip.MustParseAddr("64:ff9b::") {
		t.Fatalf("前缀反推错了：%v", prefix)
	}
	if len(resolver.networks) != 1 || resolver.networks[0] != "ip6" {
		t.Fatalf("该查 ip6 拿 AAAA，实际查询 %v", resolver.networks)
	}

	want := netip.MustParseAddrPort("[64:ff9b::cb00:711c]:443") // 203.0.113.28
	got := Nat64Endpoint(prefix, netip.MustParseAddrPort("203.0.113.28:443"))
	if got != want {
		t.Fatalf("IPv4 候选映射成 NAT64 地址错了：%v，期望 %v", got, want)
	}
}

// 少数部署用的 /64 前缀：IPv4 嵌在第 8~11 字节、末 4 字节为 0。
func TestNAT64PrefixFrom64Bit(t *testing.T) {
	resolver := &fakeNAT64Resolver{
		addrs: []netip.Addr{netip.MustParseAddr("2001:db8:64::c000:ab:0:0")},
	}
	prefix := DiscoverNAT64Prefix(context.Background(), resolver)
	if !prefix.IsValid() || prefix.Bits() != 64 {
		t.Fatalf("/64 前缀该被认出来：%v", prefix)
	}
	got := Nat64Endpoint(prefix, netip.MustParseAddrPort("198.51.100.7:8080"))
	if !got.IsValid() || got.Port() != 8080 {
		t.Fatalf("/64 映射该给出可用的 IPv6:port：%v", got)
	}
}

// 无 NAT64：解析不到、超时、记录里没有已知 IPv4 都要安静回空，不报错、不猜前缀。
func TestNAT64NoPrefix(t *testing.T) {
	cases := []struct {
		name string
		res  *fakeNAT64Resolver
	}{
		{"解析失败", &fakeNAT64Resolver{err: context.DeadlineExceeded}},
		{"空记录", &fakeNAT64Resolver{}},
		{"普通 AAAA", &fakeNAT64Resolver{addrs: []netip.Addr{netip.MustParseAddr("2606:4700:4700::1111")}}},
		{"IPv4-mapped 不算", &fakeNAT64Resolver{addrs: []netip.Addr{netip.MustParseAddr("::ffff:192.0.0.170")}}},
	}
	for _, tc := range cases {
		if got := DiscoverNAT64Prefix(context.Background(), tc.res); got.IsValid() {
			t.Fatalf("%s：没有 NAT64 却反推出前缀 %v", tc.name, got)
		}
	}
	if _, err := DiscoverNAT64Endpoint(context.Background(), &fakeNAT64Resolver{}, netip.MustParseAddrPort("1.2.3.4:1")); err != errNat64None {
		t.Fatalf("无 NAT64 该回固定错误码，实际 %v", err)
	}
}

// 超时：resolver 报超时时安静回空（上面已覆盖），这里再钉一步到位的组合函数也不拖着。
func TestNAT64Timeout(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Millisecond)
	defer cancel()
	resolver := &fakeNAT64Resolver{err: context.DeadlineExceeded}
	begin := time.Now()
	prefix := DiscoverNAT64Prefix(ctx, resolver)
	if prefix.IsValid() {
		t.Fatal("超时后不该给出前缀")
	}
	if elapsed := time.Since(begin); elapsed > time.Second {
		t.Fatalf("超时路径不该占用时间，实际 %v", elapsed)
	}
}

// ============================================================================
// UPnP
// ============================================================================

const upnpTestDescription = `<?xml version="1.0"?>
<root><device>
  <deviceType>urn:schemas-upnp-org:device:InternetGatewayDevice:1</deviceType>
  <deviceList><device>
    <serviceList><service>
      <serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType>
      <controlURL>/upnp/control/WANIPConn1</controlURL>
    </service></serviceList>
  </device></deviceList>
</device></root>`

// 成功：SSDP 假发现 → 假 XML → 真解析 → 假 SOAP，验证外部 IP 与 AddPortMapping(UDP) 都走到。
func TestUPnPSuccess(t *testing.T) {
	var actions []string
	var addArgs map[string]string
	saveUpnpFns(t,
		func(context.Context) []string { return []string{"http://192.168.1.1:80/root.xml"} },
		func(context.Context, string) ([]byte, error) { return []byte(upnpTestDescription), nil },
		parseUpnpControlURL,
		func(_ context.Context, controlURL, serviceType, action string, args map[string]string) ([]byte, error) {
			if controlURL != "http://192.168.1.1:80/upnp/control/WANIPConn1" {
				t.Fatalf("controlURL 没解析成绝对地址：%q", controlURL)
			}
			actions = append(actions, action)
			if action == "GetExternalIPAddress" {
				return []byte(`<u:GetExternalIPAddressResponse><NewExternalIPAddress>203.0.113.50</NewExternalIPAddress></u:GetExternalIPAddressResponse>`), nil
			}
			addArgs = args
			return []byte(`<u:AddPortMappingResponse/>`), nil
		},
	)

	got, ok := DiscoverUPnPMapping(49521)
	if !ok {
		t.Fatal("UPnP 全链路该成功")
	}
	if want := netip.MustParseAddrPort("203.0.113.50:49521"); got != want {
		t.Fatalf("映射地址不对：%v，期望 %v", got, want)
	}
	if len(actions) != 2 || actions[0] != "GetExternalIPAddress" || actions[1] != "AddPortMapping" {
		t.Fatalf("SOAP 调用顺序不对：%v", actions)
	}
	if addArgs["NewProtocol"] != "UDP" || addArgs["NewExternalPort"] != "49521" || addArgs["NewEnabled"] != "1" {
		t.Fatalf("AddPortMapping 参数不对：%v", addArgs)
	}
}

// UPnP 不可用：SSDP 什么都没发现时安静回 false，不报错、不发 SOAP。
func TestUPnPUnavailable(t *testing.T) {
	soapCalled := false
	saveUpnpFns(t,
		func(context.Context) []string { return nil },
		nil, nil,
		func(context.Context, string, string, string, map[string]string) ([]byte, error) {
			soapCalled = true
			return nil, errors.New("不该被调用")
		},
	)
	if _, ok := DiscoverUPnPMapping(49521); ok {
		t.Fatal("网关不可用时该回 false")
	}
	if soapCalled {
		t.Fatal("没发现网关却发了 SOAP")
	}
	// 畸形 XML 也算不可用：解析那一步换成回错的假函数。
	saveUpnpFns(t,
		func(context.Context) []string { return []string{"http://192.168.1.1/root.xml"} },
		func(context.Context, string) ([]byte, error) { return []byte("<broken"), nil },
		func(string, []byte) (string, error) { return "", errUpnpUnavailable },
		nil,
	)
	if _, ok := DiscoverUPnPMapping(49521); ok {
		t.Fatal("控制 URL 解析不出来时该回 false")
	}
}

// XML 解析可注入且要正确：相对 controlURL 按 LOCATION 解析成绝对地址；畸形 XML 直接拒。
func TestUPnPParseControlURL(t *testing.T) {
	got, err := parseUpnpControlURL("http://192.168.1.1:80/root.xml", []byte(upnpTestDescription))
	if err != nil {
		t.Fatalf("解析失败：%v", err)
	}
	if want := "http://192.168.1.1:80/upnp/control/WANIPConn1"; got != want {
		t.Fatalf("controlURL 不对：%q，期望 %q", got, want)
	}
	if _, err := parseUpnpControlURL("http://192.168.1.1/root.xml", []byte("<root><device>")); err == nil {
		t.Fatal("畸形 XML 不该被接受")
	}
	if _, err := parseUpnpControlURL("http://192.168.1.1/root.xml", []byte(`<root><device><serviceList/></device></root>`)); err == nil {
		t.Fatal("没有 WAN 服务的描述不该被接受")
	}
}

// 畸形响应：外部 IP 是私网 / 回环时一律丢掉，不能拿它当公网入口。
func TestUPnPRejectsPrivateExternalIP(t *testing.T) {
	for _, ip := range []string{"192.168.1.99", "127.0.0.1"} {
		saveUpnpFns(t,
			func(context.Context) []string { return []string{"http://192.168.1.1/root.xml"} },
			func(context.Context, string) ([]byte, error) { return []byte(upnpTestDescription), nil },
			parseUpnpControlURL,
			func(context.Context, string, string, string, map[string]string) ([]byte, error) {
				return []byte(`<r><NewExternalIPAddress>` + ip + `</NewExternalIPAddress></r>`), nil
			},
		)
		if _, ok := DiscoverUPnPMapping(49521); ok {
			t.Fatalf("外部 IP 是私网 %s 却当成公网候选", ip)
		}
	}
}

// ============================================================================
// TCP STUN
// ============================================================================

// 成功：net.Pipe 上假服务端读请求、回正确事务 ID 的响应，客户端该解出 XOR-MAPPED-ADDRESS。
func TestTCPStunBindingSuccess(t *testing.T) {
	txID, err := NewStunTransactionID()
	if err != nil {
		t.Fatalf("生成事务 ID 失败：%v", err)
	}
	client, server := net.Pipe()
	defer client.Close()
	defer server.Close()

	want := netip.MustParseAddrPort("203.0.113.77:51820")
	go func() {
		req := make([]byte, stunHeaderLen)
		if _, err := server.Read(req); err != nil {
			return
		}
		if binary.BigEndian.Uint16(req[0:2]) != stunBinding || binary.BigEndian.Uint32(req[4:8]) != stunMagic {
			return
		}
		_, _ = server.Write(buildTcpStunResponse(txID, want))
	}()

	got, err := TcpStunBinding(client, txID)
	if err != nil {
		t.Fatalf("TCP STUN 绑定失败：%v", err)
	}
	if got != want {
		t.Fatalf("解出的映射地址不对：%v，期望 %v", got, want)
	}
}

// 事务 ID 不匹配：回包事务 ID 与请求不一致时拒绝，绝不把别处的包当自己的答案。
func TestTCPStunTxIDMismatch(t *testing.T) {
	txID, err := NewStunTransactionID()
	if err != nil {
		t.Fatalf("生成事务 ID 失败：%v", err)
	}
	other := txID
	other[0] ^= 0xff // 只改一位，模拟串包

	client, server := net.Pipe()
	defer client.Close()
	defer server.Close()
	go func() {
		req := make([]byte, stunHeaderLen)
		if _, err := server.Read(req); err != nil {
			return
		}
		_, _ = server.Write(buildTcpStunResponse(other, netip.MustParseAddrPort("203.0.113.1:1")))
	}()

	if _, err := TcpStunBinding(client, txID); err != errTcpStunTxID {
		t.Fatalf("事务 ID 不匹配该回固定错误码，实际 %v", err)
	}
}

// 畸形响应：短包、错误类型、魔数不对、属性越界都得回错误，不能瞎猜地址。
func TestTCPStunMalformed(t *testing.T) {
	txID := [12]byte{1, 2, 3}
	good := buildTcpStunResponse(txID, netip.MustParseAddrPort("198.51.100.1:9000"))
	badCookie := append([]byte(nil), good...)
	badCookie[4] ^= 0xff
	tooLong := append([]byte(nil), good...)
	binary.BigEndian.PutUint16(tooLong[2:4], 0xffff)

	for _, packet := range [][]byte{
		{0, 1},
		good[:stunHeaderLen], // 声称有属性、却没给属性体
		badCookie,            // 魔数不对
		tooLong,              // 长度越界
	} {
		if got, err := parseTcpStunResponse(packet, txID); err == nil {
			t.Fatalf("坏包不该解出地址，却得到 %v", got)
		}
	}
	if _, err := parseTcpStunResponse(nil, txID); err != errTcpStunMalformed {
		t.Fatalf("空包该回固定错误码，实际 %v", err)
	}
}

// 超时：对端不回包，绑定该在短预算内超时退出，而不是一直挂着。
func TestTCPStunTimeout(t *testing.T) {
	old := tcpStunTimeout
	tcpStunTimeout = 60 * time.Millisecond
	t.Cleanup(func() { tcpStunTimeout = old })

	client, server := net.Pipe()
	defer client.Close()
	defer server.Close()
	// 只收请求、一个字节都不回。
	go func() {
		buf := make([]byte, stunHeaderLen)
		_, _ = server.Read(buf)
	}()

	begin := time.Now()
	if _, err := TcpStunBinding(client, [12]byte{9}); err == nil {
		t.Fatal("对端不回包时该超时报错")
	}
	if elapsed := time.Since(begin); elapsed > time.Second {
		t.Fatalf("超时没生效，挂了 %v", elapsed)
	}
}
