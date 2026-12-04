// 2026-12-05：候选发现做全的补集：NAT64/DNS64 前缀探测、UPnP IGD v1 端口映射、TCP STUN 绑定请求。
//
// 已有 discoverAll（多家 UDP STUN）与 discoverPortMappings（NAT-PMP/PCP）覆盖了「公网入口」的
// 大头。这一份补齐三类补充候选：没有 IPv4 公网入口但有 NAT64 的网络、家用路由器只开了 UPnP
// 的场景、以及只能走 TCP 的 STUN 通路。三者都是「多一条候选就多一条路」的加法，拿不到一律
// 安静返回空，绝不因为某一家不可用就拖慢起隧道（手机侧那条调用是同步阻塞的）。
//
// 取舍：
//   - NAT64 只认 RFC 6052 里最常见的 /96 与 /64 两种前缀长度（前者是公认前缀 64:ff9b::/96
//     与绝大多数网络自定义前缀的形状，后者是少数部署的形状）。靠 ipv4only.arpa 的 AAAA 里
//     嵌着的 192.0.0.170/171 反推前缀；解析失败、超时、记录里没有这两个地址都当「没有 NAT64」。
//   - UPnP 只用标准库：UDP 多播 SSDP M-SEARCH + net/http 取描述 XML + SOAP 调两下。不引第三方
//     依赖，不缓存、不保持会话；SSDP 发现、XML 抓取、XML 解析、SOAP 调用四个点都是函数变量，
//     测试里整体换成假的，不碰真多播。总预算 upnpTotalBudget 封顶，失败静默。
//   - TCP STUN 由调用方给 net.Conn（net.Pipe / httptest 都能直接喂）：发一条 20 字节 Binding
//     Request，解 XOR-MAPPED-ADDRESS。按题目约定走**裸 20 字节报文**，不加 RFC 4571 的 2 字节
//     长度前缀；响应事务 ID 必须与请求一致，不一致直接拒绝，不把别处回的包当自己的答案。
//
// 错误一律用固定短码，不回显输入、不携带任何密钥材料。
package p2p

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"
)

// 固定错误码：只回这些词，不带输入、不带密钥。
var (
	errUpnpUnavailable  = errors.New("upnp-unavailable")
	errTcpStunMalformed = errors.New("tcp-stun-malformed")
	errTcpStunTxID      = errors.New("tcp-stun-txid")
	errTcpStunClosed    = errors.New("tcp-stun-closed")
	errNat64None        = errors.New("nat64-none")
)

// ============================================================================
// NAT64 / DNS64
// ============================================================================

// NAT64Resolver 是探测前缀所需的全部 DNS 能力，*net.Resolver 天然满足。
// 抽成小接口是为了让测试注入可控的 AAAA 结果，不依赖真 DNS。
type NAT64Resolver interface {
	LookupNetIP(ctx context.Context, network, host string) ([]netip.Addr, error)
}

// nat64KnownV4 是 ipv4only.arpa 的两条 A 记录（RFC 4843）。DNS64 给这个域名合成的 AAAA
// 里必然嵌着其中之一，据此才能确认「这条 AAAA 是 DNS64 合成的」，而不是碰巧长得像。
var nat64KnownV4 = [2]netip.Addr{
	netip.MustParseAddr("192.0.0.170"),
	netip.MustParseAddr("192.0.0.171"),
}

func isNat64KnownV4(addr netip.Addr) bool {
	for _, want := range nat64KnownV4 {
		if addr == want {
			return true
		}
	}
	return false
}

// nat64PrefixFromAAAA 从 DNS64 合成的 AAAA 里反推前缀。
//
// RFC 6052：/96 时 IPv4 嵌在最后 4 字节；/32~64 时 IPv4 嵌在第 8~11 字节、末 4 字节为 0。
// 这里只取最常见的 /96 与 /64（其余长度极少见，宁可当没有 NAT64 静默跳过 —— 反正拿错前缀
// 拼出来的地址也打不通）。地址必须是纯 v6，IPv4-mapped 的那种不认。
func nat64PrefixFromAAAA(addrs []netip.Addr) netip.Prefix {
	for _, addr := range addrs {
		if !addr.Is6() || addr.Is4In6() || addr.Zone() != "" {
			continue
		}
		raw := addr.As16()
		last := netip.AddrFrom4([4]byte{raw[12], raw[13], raw[14], raw[15]})
		if isNat64KnownV4(last) {
			return netip.PrefixFrom(addr, 96).Masked()
		}
		mid := netip.AddrFrom4([4]byte{raw[8], raw[9], raw[10], raw[11]})
		tailZero := raw[12] == 0 && raw[13] == 0 && raw[14] == 0 && raw[15] == 0
		if tailZero && isNat64KnownV4(mid) {
			return netip.PrefixFrom(addr, 64).Masked()
		}
	}
	return netip.Prefix{}
}

// DiscoverNAT64Prefix 查 ipv4only.arpa 的 AAAA 推断 NAT64 前缀。
//
// resolver 传 nil 时用 net.DefaultResolver。没有 NAT64（解析失败、超时、记录里没有已知 IPv4）
// 时安静回一个无效 Prefix，调用方用 IsValid 判断即可，不必处理错误。
func DiscoverNAT64Prefix(ctx context.Context, resolver NAT64Resolver) netip.Prefix {
	if resolver == nil {
		resolver = net.DefaultResolver
	}
	if ctx == nil {
		ctx = context.Background()
	}
	addrs, err := resolver.LookupNetIP(ctx, "ip6", "ipv4only.arpa")
	if err != nil {
		return netip.Prefix{}
	}
	return nat64PrefixFromAAAA(addrs)
}

// Nat64Endpoint 把一个 IPv4:port 候选映射成 NAT64 前缀下的 IPv6:port 候选。
//
// 只对 /96 与 /64 两个长度做映射（与 nat64PrefixFromAAAA 的形状一一对应）；其它形状回无效
// 地址，让调用方安心跳过。
func Nat64Endpoint(prefix netip.Prefix, addr netip.AddrPort) netip.AddrPort {
	if !prefix.IsValid() || !prefix.Addr().Is6() || !addr.IsValid() || !addr.Addr().Is4() {
		return netip.AddrPort{}
	}
	raw := prefix.Addr().As16()
	v4 := addr.Addr().As4()
	switch prefix.Bits() {
	case 96:
		copy(raw[12:16], v4[:])
	case 64:
		copy(raw[8:12], v4[:])
	default:
		return netip.AddrPort{}
	}
	return netip.AddrPortFrom(netip.AddrFrom16(raw), addr.Port())
}

// DiscoverNAT64Endpoint 一步到位：探前缀并把 IPv4 候选拼成 IPv6 候选。无 NAT64 回固定错误码。
func DiscoverNAT64Endpoint(ctx context.Context, resolver NAT64Resolver, addr netip.AddrPort) (netip.AddrPort, error) {
	prefix := DiscoverNAT64Prefix(ctx, resolver)
	if !prefix.IsValid() {
		return netip.AddrPort{}, errNat64None
	}
	out := Nat64Endpoint(prefix, addr)
	if !out.IsValid() {
		return netip.AddrPort{}, errNat64None
	}
	return out, nil
}

// ============================================================================
// UPnP IGD v1
// ============================================================================

const (
	upnpTotalBudget = 2 * time.Second // 整段发现的总预算，绝不拖慢起隧道
	upnpPhaseBudget = 600 * time.Millisecond
	upnpMaxBody     = 1 << 20
	upnpLease       = 3600 // 映射租期（秒）
	upnpST          = "urn:schemas-upnp-org:device:InternetGatewayDevice:1"
	upnpWANIP       = "urn:schemas-upnp-org:service:WANIPConnection:1"
	upnpWANPPP      = "urn:schemas-upnp-org:service:WANPPPConnection:1"
)

// 四个外部交互点都是函数变量：测试里换成假的，不碰真多播、真 HTTP。
type (
	upnpDiscoverFn func(ctx context.Context) []string
	upnpFetchFn    func(ctx context.Context, location string) ([]byte, error)
	upnpParseFn    func(location string, data []byte) (string, error)
	upnpSOAPFn     func(ctx context.Context, controlURL, serviceType, action string, args map[string]string) ([]byte, error)
)

var (
	upnpDiscover upnpDiscoverFn = ssdpDiscoverLocations
	upnpFetch    upnpFetchFn    = httpFetchDescription
	upnpParse    upnpParseFn    = parseUpnpControlURL
	upnpSOAP     upnpSOAPFn     = upnpSOAPRequest
)

// ssdpDiscoverLocations 往默认多播地址发一次 M-SEARCH，收 LOCATION 头。
//
// 只收少数几条就够：IGD 一般就在默认网关上。读超时受 ctx 控制，收不到静默回空。
func ssdpDiscoverLocations(ctx context.Context) []string {
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4zero, Port: 0})
	if err != nil {
		return nil
	}
	defer func() { _ = conn.Close() }()

	searchCtx, cancel := context.WithTimeout(ctx, upnpPhaseBudget)
	defer cancel()
	msg := "M-SEARCH * HTTP/1.1\r\n" +
		"HOST: 239.255.255.250:1900\r\n" +
		"MAN: \"ssdp:discover\"\r\n" +
		"MX: 1\r\n" +
		"ST: " + upnpST + "\r\n\r\n"
	target := &net.UDPAddr{IP: net.IPv4(239, 255, 255, 250), Port: 1900}
	if _, err := conn.WriteToUDP([]byte(msg), target); err != nil {
		return nil
	}
	deadline, ok := searchCtx.Deadline()
	if !ok {
		deadline = time.Now().Add(upnpPhaseBudget)
	}
	_ = conn.SetReadDeadline(deadline)
	var out []string
	buf := make([]byte, 4096)
	for len(out) < 4 {
		n, err := conn.Read(buf)
		if err != nil {
			break
		}
		for _, line := range strings.Split(string(buf[:n]), "\n") {
			line = strings.TrimSpace(line)
			if len(line) >= 9 && strings.EqualFold(line[:9], "LOCATION:") {
				if loc := strings.TrimSpace(line[9:]); loc != "" {
					out = append(out, loc)
				}
			}
		}
	}
	return out
}

// httpFetchDescription 取 LOCATION 指向的设备描述 XML，限长防止把内存吃光。
func httpFetchDescription(ctx context.Context, location string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, location, nil)
	if err != nil {
		return nil, err
	}
	client := &http.Client{Timeout: upnpPhaseBudget}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, errUpnpUnavailable
	}
	return io.ReadAll(io.LimitReader(resp.Body, upnpMaxBody))
}

// upnpServiceDesc / upnpDeviceDesc / upnpRoot 只挑解析 controlURL 需要的字段。
// IGD v1 的 WANIPConnection 常嵌在深层 deviceList 里，所以递归收集所有 service。
type upnpServiceDesc struct {
	ServiceType string `xml:"serviceType"`
	ControlURL  string `xml:"controlURL"`
}

type upnpDeviceDesc struct {
	ServiceList struct {
		Services []upnpServiceDesc `xml:"service"`
	} `xml:"serviceList"`
	DeviceList struct {
		Devices []upnpDeviceDesc `xml:"device"`
	} `xml:"deviceList"`
}

type upnpRoot struct {
	Device upnpDeviceDesc `xml:"device"`
}

func collectUpnpServices(device upnpDeviceDesc) []upnpServiceDesc {
	out := append([]upnpServiceDesc(nil), device.ServiceList.Services...)
	for _, child := range device.DeviceList.Devices {
		out = append(out, collectUpnpServices(child)...)
	}
	return out
}

// parseUpnpControlURL 从设备描述 XML 里取 WANIPConnection（没有就 WANPPPConnection）的
// controlURL，并相对于 LOCATION 解析成绝对 URL。畸形 XML、没有对应服务都回错误。
func parseUpnpControlURL(location string, data []byte) (string, error) {
	var root upnpRoot
	if err := xml.Unmarshal(data, &root); err != nil {
		return "", err
	}
	services := collectUpnpServices(root.Device)
	for _, want := range []string{upnpWANIP, upnpWANPPP} {
		for _, service := range services {
			if !strings.Contains(service.ServiceType, want) || service.ControlURL == "" {
				continue
			}
			base, err := url.Parse(location)
			if err != nil {
				return "", err
			}
			ref, err := url.Parse(service.ControlURL)
			if err != nil {
				return "", err
			}
			return base.ResolveReference(ref).String(), nil
		}
	}
	return "", errUpnpUnavailable
}

func xmlEscape(text string) string {
	var b strings.Builder
	_ = xml.EscapeText(&b, []byte(text))
	return b.String()
}

// upnpSOAPRequest 发一次 SOAP 动作。返回响应体；网关回 Fault 或非 2xx 都当失败。
func upnpSOAPRequest(ctx context.Context, controlURL, serviceType, action string, args map[string]string) ([]byte, error) {
	var body strings.Builder
	body.WriteString(`<?xml version="1.0"?>`)
	body.WriteString(`<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">`)
	body.WriteString(`<s:Body>`)
	fmt.Fprintf(&body, `<u:%s xmlns:u="%s">`, action, serviceType)
	keys := make([]string, 0, len(args))
	for key := range args {
		keys = append(keys, key)
	}
	sort.Strings(keys) // 参数顺序固定，拼出来的报文可复现
	for _, key := range keys {
		fmt.Fprintf(&body, "<%s>%s</%s>", key, xmlEscape(args[key]), key)
	}
	fmt.Fprintf(&body, `</u:%s>`, action)
	body.WriteString(`</s:Body></s:Envelope>`)

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, controlURL, strings.NewReader(body.String()))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", `text/xml; charset="utf-8"`)
	req.Header.Set("SOAPACTION", `"`+serviceType+`#`+action+`"`)
	client := &http.Client{Timeout: upnpPhaseBudget}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, errUpnpUnavailable
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, upnpMaxBody))
	if err != nil {
		return nil, err
	}
	if bytes.Contains(raw, []byte("<s:Fault")) || bytes.Contains(raw, []byte("<Fault")) {
		return nil, errUpnpUnavailable
	}
	return raw, nil
}

// extractUpnpExternalIP 从 GetExternalIPAddress 响应里取 NewExternalIPAddress 的文本。
func extractUpnpExternalIP(data []byte) string {
	text := string(data)
	const tag = "NewExternalIPAddress"
	index := strings.Index(text, tag)
	if index < 0 {
		return ""
	}
	rest := text[index+len(tag):]
	open := strings.IndexByte(rest, '>')
	if open < 0 {
		return ""
	}
	rest = rest[open+1:]
	close := strings.IndexByte(rest, '<')
	if close < 0 {
		return ""
	}
	return strings.TrimSpace(rest[:close])
}

func upnpInternalIP() string {
	for _, addr := range localPrivateAddrs() {
		if addr.Is4() {
			return addr.String()
		}
	}
	return "127.0.0.1"
}

// DiscoverUPnPMapping 用 UPnP IGD v1 向默认网关要一条 UDP 映射，回公网 ip:port。
//
// SSDP 找到网关 → 取描述 XML → 解析 controlURL → SOAP 问外部 IP → SOAP 加 UDP 映射，
// 任何一步失败就换下一个 LOCATION / 安静回 false。总预算 upnpTotalBudget 封顶。
// 私网 / 回环的外部 IP 直接丢掉 —— 端口映射要的是公网入口，拿到私网地址等于没拿到。
func DiscoverUPnPMapping(internalPort int) (netip.AddrPort, bool) {
	if internalPort <= 0 || internalPort > 65535 {
		return netip.AddrPort{}, false
	}
	ctx, cancel := context.WithTimeout(context.Background(), upnpTotalBudget)
	defer cancel()

	for _, location := range upnpDiscover(ctx) {
		raw, err := upnpFetch(ctx, location)
		if err != nil {
			continue
		}
		controlURL, err := upnpParse(location, raw)
		if err != nil || controlURL == "" {
			continue
		}
		service := upnpWANIP
		reply, err := upnpSOAP(ctx, controlURL, service, "GetExternalIPAddress", nil)
		if err != nil {
			service = upnpWANPPP
			reply, err = upnpSOAP(ctx, controlURL, service, "GetExternalIPAddress", nil)
			if err != nil {
				continue
			}
		}
		external, err := netip.ParseAddr(extractUpnpExternalIP(reply))
		if err != nil || !external.Is4() || external.IsPrivate() || external.IsLoopback() {
			continue
		}
		portText := strconv.Itoa(internalPort)
		args := map[string]string{
			"NewRemoteHost":             "",
			"NewExternalPort":           portText,
			"NewProtocol":               "UDP",
			"NewInternalPort":           portText,
			"NewInternalClient":         upnpInternalIP(),
			"NewEnabled":                "1",
			"NewPortMappingDescription": "dsh-p2p",
			"NewLeaseDuration":          strconv.Itoa(upnpLease),
		}
		if _, err := upnpSOAP(ctx, controlURL, service, "AddPortMapping", args); err != nil {
			continue
		}
		return netip.AddrPortFrom(external.Unmap(), uint16(internalPort)), true
	}
	return netip.AddrPort{}, false
}

// ============================================================================
// TCP STUN
// ============================================================================

// tcpStunTimeout 是一次 TCP 绑定的预算；做成变量只为测试缩短，正式代码不碰。
var tcpStunTimeout = 800 * time.Millisecond

// NewStunTransactionID 生成 12 字节随机事务 ID。
func NewStunTransactionID() ([12]byte, error) {
	var id [12]byte
	_, err := rand.Read(id[:])
	return id, err
}

// buildTcpStunRequest 拼一条 20 字节 Binding Request（无属性、无 RFC 4571 长度前缀）。
func buildTcpStunRequest(txID [12]byte) []byte {
	req := make([]byte, stunHeaderLen)
	binary.BigEndian.PutUint16(req[0:2], stunBinding)
	binary.BigEndian.PutUint32(req[4:8], stunMagic)
	copy(req[8:20], txID[:])
	return req
}

// decodeTcpXorMapped 按 RFC 5389 解 XOR-MAPPED-ADDRESS：IPv4 与 cookie 异或，IPv6 与
// cookie||事务 ID 异或（这一点与 stun.go 的 UDP 版不同，那里只异或了 cookie 的 4 字节）。
func decodeTcpXorMapped(value []byte, cookie uint32, txID [12]byte) (netip.AddrPort, bool) {
	if len(value) < 4 {
		return netip.AddrPort{}, false
	}
	family := value[1]
	port := binary.BigEndian.Uint16(value[2:4]) ^ uint16(cookie>>16)
	var raw []byte
	switch family {
	case 0x01:
		if len(value) < 8 {
			return netip.AddrPort{}, false
		}
		raw = append([]byte(nil), value[4:8]...)
		var mask [4]byte
		binary.BigEndian.PutUint32(mask[:], cookie)
		for i := range raw {
			raw[i] ^= mask[i]
		}
	case 0x02:
		if len(value) < 20 {
			return netip.AddrPort{}, false
		}
		raw = append([]byte(nil), value[4:20]...)
		var mask [16]byte
		binary.BigEndian.PutUint32(mask[0:4], cookie)
		copy(mask[4:], txID[:])
		for i := range raw {
			raw[i] ^= mask[i]
		}
	default:
		return netip.AddrPort{}, false
	}
	addr, ok := netip.AddrFromSlice(raw)
	if !ok {
		return netip.AddrPort{}, false
	}
	return netip.AddrPortFrom(addr.Unmap(), port), true
}

// parseTcpStunResponse 解一条 Binding Success Response；事务 ID 必须对得上，否则拒绝。
func parseTcpStunResponse(packet []byte, wantTxID [12]byte) (netip.AddrPort, error) {
	if len(packet) < stunHeaderLen {
		return netip.AddrPort{}, errTcpStunMalformed
	}
	if binary.BigEndian.Uint16(packet[0:2]) != stunSuccess {
		return netip.AddrPort{}, errTcpStunMalformed
	}
	cookie := binary.BigEndian.Uint32(packet[4:8])
	if cookie != stunMagic {
		return netip.AddrPort{}, errTcpStunMalformed
	}
	if !bytes.Equal(packet[8:20], wantTxID[:]) {
		return netip.AddrPort{}, errTcpStunTxID
	}
	length := int(binary.BigEndian.Uint16(packet[2:4]))
	if stunHeaderLen+length > len(packet) {
		return netip.AddrPort{}, errTcpStunMalformed
	}
	for offset := stunHeaderLen; offset+4 <= stunHeaderLen+length; {
		kind := binary.BigEndian.Uint16(packet[offset:])
		size := int(binary.BigEndian.Uint16(packet[offset+2:]))
		if offset+4+size > len(packet) {
			break
		}
		if kind == attrXor {
			if addr, ok := decodeTcpXorMapped(packet[offset+4:offset+4+size], cookie, wantTxID); ok {
				return addr, nil
			}
		}
		offset += 4 + size + ((4 - size%4) % 4)
	}
	return netip.AddrPort{}, errTcpStunMalformed
}

// TcpStunBinding 在调用方给的 conn 上发一次 Binding Request，解 XOR-MAPPED-ADDRESS。
//
// 超时由 conn 的 deadline 控制（tcpStunTimeout），返回前会清掉自己设的 deadline —— 这块
// conn 可能还要被调用方接着用（net.Pipe 的测试里尤其明显）。conn 为 nil 回固定错误码。
func TcpStunBinding(conn net.Conn, txID [12]byte) (netip.AddrPort, error) {
	if conn == nil {
		return netip.AddrPort{}, errTcpStunClosed
	}
	deadline := time.Now().Add(tcpStunTimeout)
	if err := conn.SetDeadline(deadline); err != nil {
		return netip.AddrPort{}, err
	}
	defer func() { _ = conn.SetDeadline(time.Time{}) }()

	req := buildTcpStunRequest(txID)
	if _, err := conn.Write(req); err != nil {
		return netip.AddrPort{}, err
	}
	header := make([]byte, stunHeaderLen)
	if _, err := io.ReadFull(conn, header); err != nil {
		return netip.AddrPort{}, err
	}
	length := int(binary.BigEndian.Uint16(header[2:4]))
	if length > 1500 {
		return netip.AddrPort{}, errTcpStunMalformed
	}
	body := make([]byte, length)
	if _, err := io.ReadFull(conn, body); err != nil {
		return netip.AddrPort{}, err
	}
	return parseTcpStunResponse(append(header, body...), txID)
}
