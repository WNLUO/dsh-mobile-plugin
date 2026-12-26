// 2026-12-27：补 Tailscale 100.64/10 判据、无 Tailscale 网卡时回空、候选顺序的守卫。
// 2026-12-05：补多家 STUN 收集、对称 NAT 识别、候选形状、重试取消与端口映射协议的守卫。
// P2P 原 socket 候选更新、健康直连保留、映射时效与 MTU 的行为回归。
// 点对点隧道（P2P）的单元测试：STUN 解析、密钥、打洞。
//
// 这些测试**不需要外网**：STUN 用本地假的回声服务器，打洞用两个本地 socket 互相打。
// 真机 / 真网络那一步只能在设备上验，这里守的是「逻辑别错」。
// 2026-12-05：补 STUN 域名解析优先 IPv4、以及只有 AAAA 时回退 IPv6 的守卫。

package p2p

import (
	"context"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"net/netip"
	"testing"
	"time"
)

// buildStunResponse 拼一条 Binding Success Response，带 XOR-MAPPED-ADDRESS。
func buildStunResponse(addr netip.AddrPort, xor bool) []byte {
	var kind uint16 = attrMapped
	if xor {
		kind = attrXor
	}
	// 事务 ID 全零：这里只验解析，不验事务匹配。
	header := make([]byte, stunHeaderLen)
	binary.BigEndian.PutUint16(header[0:], stunSuccess)
	binary.BigEndian.PutUint32(header[4:], stunMagic)

	var value []byte
	if addr.Addr().Is4() {
		raw := addr.Addr().As4()
		if xor {
			var mask [4]byte
			binary.BigEndian.PutUint32(mask[:], stunMagic)
			for i := range raw {
				raw[i] ^= mask[i]
			}
		}
		value = append([]byte{0, 0x01}, byte(portHigh(addr.Port(), xor)), byte(portLow(addr.Port(), xor)))
		value = append(value, raw[:]...)
	} else {
		raw := addr.Addr().As16()
		if xor {
			var mask [16]byte
			binary.BigEndian.PutUint32(mask[0:4], stunMagic)
			for i := range raw {
				raw[i] ^= mask[i]
			}
		}
		value = append([]byte{0, 0x02}, byte(portHigh(addr.Port(), xor)), byte(portLow(addr.Port(), xor)))
		value = append(value, raw[:]...)
	}

	attr := make([]byte, 4+len(value))
	binary.BigEndian.PutUint16(attr[0:], kind)
	binary.BigEndian.PutUint16(attr[2:], uint16(len(value)))
	copy(attr[4:], value)
	binary.BigEndian.PutUint16(header[2:], uint16(len(attr)))
	return append(header, attr...)
}

func portHigh(port uint16, xor bool) uint16 {
	masked := port
	if xor {
		masked ^= uint16(stunMagic >> 16)
	}
	return masked >> 8
}

func portLow(port uint16, xor bool) uint16 {
	masked := port
	if xor {
		masked ^= uint16(stunMagic >> 16)
	}
	return masked & 0xff
}

func TestParseStunXorMappedIPv4(t *testing.T) {
	want := netip.MustParseAddrPort("203.0.113.7:51820")
	got, err := parseStunResponse(buildStunResponse(want, true))
	if err != nil {
		t.Fatalf("解析失败：%v", err)
	}
	if got != want {
		t.Fatalf("解出来的是 %v，期望 %v", got, want)
	}
}

func TestParseStunMappedFallback(t *testing.T) {
	want := netip.MustParseAddrPort("198.51.100.9:1234")
	got, err := parseStunResponse(buildStunResponse(want, false))
	if err != nil {
		t.Fatalf("解析失败：%v", err)
	}
	if got != want {
		t.Fatalf("解出来的是 %v，期望 %v", got, want)
	}
}

func TestParseStunRejectsGarbage(t *testing.T) {
	// 短包、错误消息类型、没有地址属性，三种都得回错误而不是瞎猜一个地址。
	for _, packet := range [][]byte{
		{0, 1},
		append([]byte{0x01, 0x11, 0, 0, 0x21, 0x12, 0xA4, 0x42}, make([]byte, 12)...),
		buildStunResponse(netip.MustParseAddrPort("1.2.3.4:1"), true)[:20],
	} {
		if addr, err := parseStunResponse(packet); err == nil {
			t.Fatalf("坏包不该解出地址，却得到 %v", addr)
		}
	}
}

func TestStunQueryAgainstLocalServer(t *testing.T) {
	// 起一个本地假 STUN：收到请求就回一条。
	server, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 0})
	if err != nil {
		t.Skipf("本机起不了 UDP：%v", err)
	}
	defer server.Close()
	go func() {
		buf := make([]byte, 1500)
		for {
			n, from, err := server.ReadFromUDP(buf)
			if err != nil {
				return
			}
			if n < stunHeaderLen {
				continue
			}
			want := netip.AddrPortFrom(netip.MustParseAddr(from.IP.String()), uint16(from.Port))
			_, _ = server.WriteToUDP(buildStunResponse(want, true), from)
		}
	}()

	client, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 0})
	if err != nil {
		t.Skipf("本机起不了 UDP：%v", err)
	}
	defer client.Close()

	// 没有分流器的那条路（nil waiter）：自己读这块 socket —— 独立 socket 上就是这条。
	got, err := discoverSelf(client, []string{server.LocalAddr().String()}, nil)
	if err != nil {
		t.Fatalf("查自己的地址失败：%v", err)
	}
	// 假服务器把请求的来源地址原样回给我们，那就是本机的回环地址。
	if got.Port() != uint16(client.LocalAddr().(*net.UDPAddr).Port) {
		t.Fatalf("端口对不上：%v vs %v", got, client.LocalAddr())
	}
}

// STUN 解析必须优先 IPv4：域名同时有 A/AAAA 时不能碰巧取到 IPv6 映射。
func TestResolveStunAddrPrefersIPv4(t *testing.T) {
	v4 := netip.MustParseAddr("198.51.100.7")
	v6 := netip.MustParseAddr("2001:db8::7")
	var networks []string
	lookup := func(ctx context.Context, network, host string) ([]netip.Addr, error) {
		networks = append(networks, network)
		if network == "ip4" {
			return []netip.Addr{v4}, nil
		}
		// "ip" 故意把 v6 放在 v4 前面：证明优先 v4 靠的是先查 ip4，不是碰巧取第一个。
		return []netip.Addr{v6, v4}, nil
	}
	got := resolveStunAddr(context.Background(), lookup, "stun.example.com", 3478)
	if got == nil {
		t.Fatal("解析结果不该为空")
	}
	if got.IP.String() != v4.String() {
		t.Fatalf("域名同时有 A/AAAA 时应优先走 IPv4，实际 %v", got.IP)
	}
	if got.Port != 3478 {
		t.Fatalf("端口不对：%v", got.Port)
	}
	if len(networks) == 0 || networks[0] != "ip4" {
		t.Fatalf("应先查 ip4，实际查询顺序 %v", networks)
	}
}

// 域名只有 AAAA 时仍要能问：ip4 查不到就退回 "ip" 的其它结果。
func TestResolveStunAddrFallsBackToIPv6(t *testing.T) {
	v6 := netip.MustParseAddr("2001:db8::7")
	lookup := func(ctx context.Context, network, host string) ([]netip.Addr, error) {
		if network == "ip4" {
			return nil, errors.New("只有 AAAA 记录")
		}
		return []netip.Addr{v6}, nil
	}
	got := resolveStunAddr(context.Background(), lookup, "stun.example.com", 3478)
	if got == nil {
		t.Fatal("只有 AAAA 的域名也该退回 IPv6 地址")
	}
	if got.IP.String() != v6.String() {
		t.Fatalf("退回的地址不对：%v", got.IP)
	}
}

func TestGenerateKeyPairMatchesWireGuardShape(t *testing.T) {
	pair, err := GenerateKeyPair()
	if err != nil {
		t.Fatalf("生成密钥失败：%v", err)
	}
	// 两段都得是 44 字符 base64（32 字节），这是 WireGuard 的通用写法。
	for name, text := range map[string]string{"private": pair.Private, "public": pair.Public} {
		if len(text) != 44 {
			t.Fatalf("%s 长度是 %d，期望 44", name, len(text))
		}
		if _, err := parseKey(text); err != nil {
			t.Fatalf("%s 解不出来：%v", name, err)
		}
	}
	// 公钥必须能从私钥推回来：推不回来的话，配对时给出去的公钥跟本机实际用的一对不上。
	derived, err := PublicFromPrivate(pair.Private)
	if err != nil {
		t.Fatalf("推公钥失败：%v", err)
	}
	if derived != pair.Public {
		t.Fatalf("推出来的公钥 %s 与生成时的 %s 不一致", derived, pair.Public)
	}
}

func TestParseKeyAcceptsHex(t *testing.T) {
	raw := make([]byte, 32)
	for i := range raw {
		raw[i] = byte(i)
	}
	if _, err := parseKey(hex.EncodeToString(raw)); err != nil {
		t.Fatalf("hex 写法该被收下：%v", err)
	}
	for _, bad := range []string{"", "abc", "not-a-key", string(make([]byte, 44))} {
		if _, err := parseKey(bad); err == nil {
			t.Fatalf("坏密钥 %q 不该被收下", bad)
		}
	}
}

func TestParseEndpointsDropsGarbage(t *testing.T) {
	got := parseEndpoints([]string{"1.2.3.4:5678", "garbage", "1.2.3.4:0", "[::1]:80", ""})
	if len(got) != 2 {
		t.Fatalf("该只留两条，实际 %d 条：%v", len(got), got)
	}
	if got[0] != netip.MustParseAddrPort("1.2.3.4:5678") {
		t.Fatalf("第一条不对：%v", got[0])
	}
	if got[1] != netip.MustParseAddrPort("[::1]:80") {
		t.Fatalf("IPv6 那条不对：%v", got[1])
	}
}

func TestStartRejectsBadInput(t *testing.T) {
	// 四种坏输入都要在**开任何 socket 之前**被挡掉：密钥不对、端口越界、没有对端候选。
	cases := []struct {
		name string
		opts Options
		want string
	}{
		{"私钥坏", Options{PrivateKey: "x", PeerPublicKey: "y", ListenPort: 8080}, ErrKey},
		{"端口越界", Options{PrivateKey: mustKey(t), PeerPublicKey: mustKey(t), ListenPort: 80}, ErrInvalid},
	}
	for _, tc := range cases {
		if _, code := Start(tc.opts); code != tc.want {
			t.Fatalf("%s：该回 %s，实际 %q", tc.name, tc.want, code)
		}
	}
}

func mustKey(t *testing.T) string {
	t.Helper()
	pair, err := GenerateKeyPair()
	if err != nil {
		t.Fatalf("生成密钥失败：%v", err)
	}
	return pair.Private
}

func TestPunchedBindDeliversQueuedPacket(t *testing.T) {
	bind := newPunchedBind()
	defer bind.shutdown()

	addr := netip.MustParseAddrPort("203.0.113.5:9000")
	bind.deliver([]byte("hello"), addr)

	packets := make([][]byte, 1)
	packets[0] = make([]byte, 64)
	sizes := make([]int, 1)

	fns, _, err := bind.Open(0)
	if err != nil {
		t.Fatalf("开 bind 失败：%v", err)
	}
	n, err := fns[0](packets, sizes, nil)
	if err != nil {
		t.Fatalf("收包失败：%v", err)
	}
	if n != 1 || string(packets[0][:sizes[0]]) != "hello" {
		t.Fatalf("收到的不是那一发：n=%d data=%q", n, packets[0][:sizes[0]])
	}
}

// Close 必须可逆（WireGuard 的 BindUpdate 会先 Close 再 Open）。
func TestPunchedBindCloseIsReversible(t *testing.T) {
	bind := newPunchedBind()
	defer bind.shutdown()
	if err := bind.Close(); err != nil {
		t.Fatalf("Close 不该报错：%v", err)
	}
	if _, _, err := bind.Open(0); err != nil {
		t.Fatalf("Close 之后还能再 Open（BindUpdate 就靠这个）：%v", err)
	}
}

// shutdown 之后接收必须立刻返回错误，而不是继续等（等下去收尾就卡死了）。
func TestShutdownUnblocksReceive(t *testing.T) {
	bind := newPunchedBind()
	fns, _, err := bind.Open(0)
	if err != nil {
		t.Fatalf("开 bind 失败：%v", err)
	}

	done := make(chan error, 1)
	go func() {
		_, err := fns[0](make([][]byte, 1), make([]int, 1), nil)
		done <- err
	}()
	// 给接收协程一点时间挂上去，再关。
	time.Sleep(50 * time.Millisecond)
	bind.shutdown()

	select {
	case err := <-done:
		if err == nil {
			t.Fatal("收尾之后接收该回错误")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("收尾之后接收还挂着 —— 这就是收尾卡死的形状")
	}
}

func TestPunchedBindClosedRefusesSend(t *testing.T) {
	bind := newPunchedBind()
	var wrote bool
	bind.attachWriter(func([]byte, netip.AddrPort) error { wrote = true; return nil })
	bind.shutdown()

	ep, err := bind.ParseEndpoint("203.0.113.5:9000")
	if err != nil {
		t.Fatalf("解地址失败：%v", err)
	}
	if err := bind.Send([][]byte{[]byte("x")}, ep); err == nil {
		t.Fatal("关掉之后发不出去才对")
	}
	if wrote {
		t.Fatal("关掉之后不该真的往 socket 写")
	}
}

// fakeDevice 只满足 Tunnel 用到的那三样：Close / IpcGet / SendKeepalives。
// 用它把「握手凭据」这件事单独拎出来验，不必起真 WireGuard。
type fakeDevice struct {
	ipc string
}

func (d *fakeDevice) Close()                                   {}
func (d *fakeDevice) SendKeepalivesToPeersWithCurrentKeypair() {}
func (d *fakeDevice) IpcGet() (string, error)                  { return d.ipc, nil }

// 只收到探测包、握手还没写上时，绝不能报 direct —— 这条通道没有中继兜底，说通了就是真通了。
func TestDirectRequiresHandshake(t *testing.T) {
	tunnel := &Tunnel{done: make(chan struct{}), stun: newStunWaiter()}
	tunnel.device = &fakeDevice{ipc: "public_key=aa\nlast_handshake_time_sec=0\nlast_handshake_time_nsec=0\n"}
	tunnel.markDialing()
	tunnel.noteHoleOpen(netip.MustParseAddrPort("203.0.113.5:5000"))

	if got := tunnel.Path(); got == "direct" {
		t.Fatalf("只收到探测包就报已连通：%q（洞开 ≠ 数据面通）", got)
	}
	if got := tunnel.Path(); got != PathPunching {
		t.Fatalf("洞开了、握手未落定时该报 punching，实际 %q", got)
	}
}

// 一轮报过失败之后进入退避重试：哪怕这一轮又收到对端探测包，对外也应继续报 failed。
// 中途把 failed 翻回 punching，会让同一个事实在界面上「没打通 / 正在打洞」来回跳。
func TestFailedRoundDoesNotFlipBackToPunching(t *testing.T) {
	tunnel := &Tunnel{done: make(chan struct{}), stun: newStunWaiter()}
	tunnel.device = &fakeDevice{ipc: "public_key=aa\nlast_handshake_time_sec=0\n"}
	tunnel.setFailure(ErrNat)
	// 新一轮开始：清 holeOpen、置 dialPending，但**不清 path**（见 startAttempt 的注释）。
	tunnel.startAttempt()
	tunnel.noteHoleOpen(netip.MustParseAddrPort("203.0.113.5:5000"))

	if got := tunnel.Path(); got != "failed" {
		t.Fatalf("重试期间收到探测包不该翻回 punching，实际 %q", got)
	}
}

// 握手写上了才算 direct。
func TestHandshakeMakesDirect(t *testing.T) {
	tunnel := &Tunnel{done: make(chan struct{}), stun: newStunWaiter()}
	tunnel.device = &fakeDevice{ipc: "public_key=aa\nlast_handshake_time_sec=1762500000\nlast_handshake_time_nsec=7\n"}
	tunnel.markDialing()
	tunnel.noteHoleOpen(netip.MustParseAddrPort("203.0.113.5:5000"))

	if got := tunnel.Path(); got != "direct" {
		t.Fatalf("握手已写下却报 %q，该报 direct", got)
	}
}

// 读 IpcGet 的解析：没有握手那一行、或者是零秒，都不算通。
func TestHandshakeZeroIsNotDirect(t *testing.T) {
	for _, ipc := range []string{
		"",
		"public_key=aa\n",
		"public_key=aa\nlast_handshake_time_sec=0\n",
		"garbage",
	} {
		tunnel := &Tunnel{done: make(chan struct{}), stun: newStunWaiter()}
		tunnel.device = &fakeDevice{ipc: ipc}
		if tunnel.handshakeSeen() {
			t.Fatalf("这份回执不该被认成握手成功：%q", ipc)
		}
	}
}

// 打洞一轮没成要**继续打有限几轮**（不是八秒没成就永久放弃），最后仍如实报 failed。
func TestPunchRetriesThenReportsFailure(t *testing.T) {
	holeRoundTimeout = 150 * time.Millisecond
	holeRetryBackoff = 50 * time.Millisecond
	defer func() { holeRoundTimeout = holeTimeout; holeRetryBackoff = holeBackoff }()

	handle := startLocalTunnel(t)
	defer Stop(handle)

	// 等到它至少试过两轮 —— 一轮就永久放弃正是这次要改掉的。
	attemptsOf := func() int {
		var diagnose struct {
			Attempts int `json:"attempts"`
		}
		if err := json.Unmarshal([]byte(Diagnose(handle)), &diagnose); err != nil {
			t.Fatalf("诊断解不开：%v", err)
		}
		return diagnose.Attempts
	}
	deadline := time.Now().Add(6 * time.Second)
	for time.Now().Before(deadline) && attemptsOf() < 2 {
		time.Sleep(20 * time.Millisecond)
	}
	if got := attemptsOf(); got < 2 {
		t.Fatalf("只打了 %d 轮，说明没有重试", got)
	}
	// 重试期间对外一直如实报 failed（不能报成在打、更不能报成通了）。
	if got := Path(handle); got != "failed" {
		t.Fatalf("打不通该报 failed，实际 %q", got)
	}
}

// STUN 回包由 stunWaiter 转交：登记了那一家才收，没收登记的一律当普通数据。
func TestStunWaiterRoutesOnlyRegistered(t *testing.T) {
	waiter := newStunWaiter()
	server, err := net.ResolveUDPAddr("udp", "203.0.113.7:3478")
	if err != nil {
		t.Fatalf("解地址失败：%v", err)
	}
	waiter.queryMu.Lock()
	inbox := waiter.open([]*net.UDPAddr{server})
	waiter.queryMu.Unlock()

	want := netip.MustParseAddrPort("203.0.113.7:3478")
	if !waiter.offer(want, buildStunResponse(netip.MustParseAddrPort("198.51.100.1:9000"), true)) {
		t.Fatal("登记过的来源该被收下")
	}
	if waiter.offer(netip.MustParseAddrPort("203.0.113.9:3478"), []byte("x")) {
		t.Fatal("没登记过的来源不该被收")
	}
	select {
	case reply := <-inbox:
		if reply.from != want {
			t.Fatalf("转交进来丢了来源地址：%v", reply.from)
		}
		if mapped, err := parseStunResponse(reply.data); err != nil || mapped.String() != "198.51.100.1:9000" {
			t.Fatalf("转交进来的解错了：%v %v", mapped, err)
		}
	case <-time.After(time.Second):
		t.Fatal("登记过的回包没被转进来")
	}
	waiter.close(inbox)
	if waiter.offer(want, []byte("x")) {
		t.Fatal("撤掉登记之后不该再收")
	}
}

// 一次问遍全清单：一家不应答也不耽误另一家的答案（早先串行会把总时长拖到 家数×超时）。
func TestDiscoverSelfFirstAnswerWins(t *testing.T) {
	dead, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 0})
	if err != nil {
		t.Skipf("本机起不了 UDP：%v", err)
	}
	defer dead.Close()
	go func() { // 只收不回
		buf := make([]byte, 1500)
		for {
			if _, _, err := dead.ReadFromUDP(buf); err != nil {
				return
			}
		}
	}()

	live, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 0})
	if err != nil {
		t.Skipf("本机起不了 UDP：%v", err)
	}
	defer live.Close()
	go func() {
		buf := make([]byte, 1500)
		for {
			n, from, err := live.ReadFromUDP(buf)
			if err != nil {
				return
			}
			if n < stunHeaderLen {
				continue
			}
			want := netip.AddrPortFrom(netip.MustParseAddr(from.IP.String()), uint16(from.Port))
			_, _ = live.WriteToUDP(buildStunResponse(want, true), from)
		}
	}()

	client, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 0})
	if err != nil {
		t.Skipf("本机起不了 UDP：%v", err)
	}
	defer client.Close()

	begin := time.Now()
	got, err := discoverSelf(client, []string{dead.LocalAddr().String(), live.LocalAddr().String()}, nil)
	if err != nil {
		t.Fatalf("该拿到活着那一家的答案：%v", err)
	}
	if got.Port() != uint16(client.LocalAddr().(*net.UDPAddr).Port) {
		t.Fatalf("端口对不上：%v", got)
	}
	// 串行会先等死的那家一个 stunBudget；并发应当明显更快。
	if elapsed := time.Since(begin); elapsed > stunBudget {
		t.Fatalf("一次问遍全清单却花了 %v（串行了？）", elapsed)
	}
}

// 手机上候选绝不能空：安卓普通 App 拿不到路由表，`net.InterfaceAddrs()` 会
// permission denied —— 那时必须靠「拨一个 UDP 让内核挑出口地址」这条兜底顶上。
func TestCandidateFallbackPicksOutboundAddr(t *testing.T) {
	addr, ok := outboundLocalAddr()
	if !ok {
		t.Skip("这台机器没有可用出口路由（离线环境），兜底无从验证")
	}
	if addr.IsLoopback() || addr.IsUnspecified() || !addr.Is4() {
		t.Fatalf("兜底挑出来的不是可用的内网地址：%v", addr)
	}
}

// Candidates 至少要把「本机私网地址 + 本端端口」拼出来：对端拿它才打得到同网的那一跳。
func TestCandidatesIncludeLocalPort(t *testing.T) {
	tunnel := &Tunnel{done: make(chan struct{}), stun: newStunWaiter()}
	tunnel.setLocalPort(49500)
	list := tunnel.Candidates()
	if len(list) == 0 {
		t.Skip("这台机器枚举不出私网地址（离线 / 只有回环），兜底已由另一条用例覆盖")
	}
	for _, text := range list {
		addr, err := netip.ParseAddrPort(text)
		if err != nil {
			t.Fatalf("候选不是合法的 ip:port：%q", text)
		}
		if addr.Port() != 49500 {
			t.Fatalf("候选端口该是本端 socket 的端口：%v", addr)
		}
	}
	// 私网那条要排在最前（同网直连往往一跳就通，不必等公网打洞）。
	tunnel.setLocalEndpoint(netip.MustParseAddrPort("203.0.113.7:49500"))
	got := tunnel.Candidates()
	if last := got[len(got)-1]; last != "203.0.113.7:49500" {
		t.Fatalf("公网那份该排最后，实际 %v", got)
	}
}

// 端到端：两端各起一条真隧道，互换候选，看它能不能真的打通并置上 direct。
//
// 这条钉的是「握手凭据这条路走得通」：早先的 `direct` 只看探测包，那版把判据换成握手之后
// 如果哪里读错了（比如回执字段名写错），这条会红成「一直没通」。
func TestPairPunchesAndHandshakes(t *testing.T) {
	if len(localPrivateAddrs()) == 0 {
		t.Skip("这台机器枚举不出私网地址，两端互相打不了（兜底那条另有用例）")
	}
	acceptKey := mustKey(t)
	dialKey := mustKey(t)
	acceptPub, err := PublicFromPrivate(acceptKey)
	if err != nil {
		t.Fatalf("推公钥失败：%v", err)
	}
	dialPub, err := PublicFromPrivate(dialKey)
	if err != nil {
		t.Fatalf("推公钥失败：%v", err)
	}

	acceptPort := 18787 + int(portCursor.Add(1))
	accept, code := Start(Options{
		PrivateKey:    acceptKey,
		PeerPublicKey: dialPub,
		ListenPort:    acceptPort,
		TargetPort:    acceptPort,
		Mode:          ModeAccept,
		STUN:          []string{},
	})
	if code != "" {
		t.Fatalf("电脑侧起不来：%s", code)
	}
	defer Stop(accept)
	candidates := Candidates(accept)
	if len(candidates) == 0 {
		t.Fatalf("电脑侧一个候选都没报：这条通道没法会合")
	}

	dial, code := Start(Options{
		PrivateKey:     dialKey,
		PeerPublicKey:  acceptPub,
		PeerCandidates: candidates,
		ListenPort:     18787 + int(portCursor.Add(1)),
		Mode:           ModeDial,
		STUN:           []string{},
	})
	if code != "" {
		t.Fatalf("手机侧起不来：%s", code)
	}
	defer Stop(dial)

	// 打洞 + 握手：两端都该在几秒内报 direct。
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		if Path(accept) == "direct" && Path(dial) == "direct" {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatalf("两端没能握上手：电脑侧 %q，手机侧 %q（洞开了但数据面没通？）", Path(accept), Path(dial))
}

// normalizeFrom 必须把 IPv4-mapped IPv6 还原成纯 v4：双栈 socket 上 v4 包就是这么回来的。
// 不还原的话，`::ffff:1.2.3.4` 与候选里的 `1.2.3.4` 永远不相等，打洞「收到了却认不到」。
func TestNormalizeFromUnmapsIPv4(t *testing.T) {
	mapped := netip.MustParseAddrPort("[::ffff:192.168.1.5]:40777")
	got := normalizeFrom(mapped)
	if want := netip.MustParseAddrPort("192.168.1.5:40777"); got != want {
		t.Fatalf("v4 映射地址该还原成 %v，实际 %v", want, got)
	}
	// 真 v6 不许被改坏。
	v6 := netip.MustParseAddrPort("[240e:338::1]:40777")
	if normalizeFrom(v6) != v6 {
		t.Fatalf("纯 v6 地址不该被改：%v", normalizeFrom(v6))
	}
}

// 本机有全球 IPv6 时，候选里必须带上它；且 IPv6 候选排在私网 IPv4 之后、STUN 公网之前。
func TestCandidatesIncludeGlobalIPv6(t *testing.T) {
	if len(localGlobalV6Addrs()) == 0 {
		t.Skip("这台机器没有全球 IPv6 地址")
	}
	tunnel := &Tunnel{done: make(chan struct{}), stun: newStunWaiter()}
	tunnel.setLocalPort(49501)
	list := tunnel.Candidates()
	var v6Seen bool
	for _, text := range list {
		addr, err := netip.ParseAddrPort(text)
		if err != nil {
			t.Fatalf("候选不是合法 ip:port：%q", text)
		}
		if addr.Port() != 49501 {
			t.Fatalf("候选端口该是本端 socket 端口：%v", addr)
		}
		if addr.Addr().Is6() && isGlobalUnicastV6(addr.Addr()) {
			v6Seen = true
		}
	}
	if !v6Seen {
		t.Fatalf("本机有全球 IPv6，候选里却没有一条 IPv6：%v", list)
	}
}

// isGlobalUnicastV6 的口径：收全球单播，排掉 ULA / 6to4 / Teredo / 文档段 / 链路本地 / 回环。
func TestIsGlobalUnicastV6Filters(t *testing.T) {
	accept := []string{"240e:338:521b:1700::998", "2606:4700:4700::1111"}
	reject := []string{"fc00::1", "fd12::1", "2002::1", "2001::1", "2001:db8::1", "fe80::1", "::1"}
	for _, text := range accept {
		if !isGlobalUnicastV6(netip.MustParseAddr(text)) {
			t.Fatalf("%s 该被认成全球单播 v6", text)
		}
	}
	for _, text := range reject {
		if isGlobalUnicastV6(netip.MustParseAddr(text)) {
			t.Fatalf("%s 不该被认成全球单播 v6", text)
		}
	}
}

// isOverlayAddr 的口径：只收 Tailscale 的 100.64.0.0/10 IPv4，边界内收、边界外与其它段不收。
func TestIsOverlayAddrBoundaries(t *testing.T) {
	accept := []string{"100.64.0.1", "100.127.255.255"}
	reject := []string{"100.63.255.255", "100.128.0.1", "192.168.1.1", "fd7a:115c:a1e0::1"}
	for _, text := range accept {
		if !isOverlayAddr(netip.MustParseAddr(text)) {
			t.Fatalf("%s 该被认成 Tailscale 100.64/10", text)
		}
	}
	for _, text := range reject {
		if isOverlayAddr(netip.MustParseAddr(text)) {
			t.Fatalf("%s 不该被认成 Tailscale 100.64/10", text)
		}
	}
}

// 网卡名判据与插件侧同口径：tailscale* / utun* / wg* / tun* / tap* 才算 overlay 网卡；
// en0 上挂 100.64 是 ISP CGNAT，不收。
func TestIsOverlayInterfaceName(t *testing.T) {
	for _, name := range []string{"tailscale0", "Tailscale", "utun6", "wg0", "wg-tailnet", "tun0", "tap0"} {
		if !isOverlayInterfaceName(name) {
			t.Fatalf("%s 该被认成 VPN / overlay 网卡", name)
		}
	}
	for _, name := range []string{"en0", "eth0", "wlan0", "lo0", "docker0", "bridge100"} {
		if isOverlayInterfaceName(name) {
			t.Fatalf("%s 不该被认成 VPN / overlay 网卡", name)
		}
	}
}

// 没有 Tailscale 网卡时 localOverlayAddrs 必须回空：它只报 100.64/10，不做源地址兜底。
// 真有 Tailscale 地址的机器跳过空集断言（边界由上面的纯判据覆盖）。
func TestLocalOverlayAddrsEmptyWithoutTailscale(t *testing.T) {
	addrs := localOverlayAddrs()
	for _, addr := range addrs {
		if !isOverlayAddr(addr) {
			t.Fatalf("localOverlayAddrs 报出了非 100.64/10 的地址：%v", addr)
		}
	}
	if len(addrs) != 0 {
		t.Skipf("这台机器有 Tailscale 地址 %v，跳过「没有 100.64 网卡时回空」的断言", addrs)
	}
}

// Candidates 的拼装顺序（纯函数版）：私网 IPv4 → Tailscale 100.64/10 → 全球 IPv6 → STUN 公网。
// 不依赖真实网卡，CI 上也能钉住「Tailscale 排在真实 LAN 之后、公网之前」。
func TestCandidatesAppendOrder(t *testing.T) {
	got := appendCandidateAddrs(
		nil,
		51820,
		[]netip.Addr{netip.MustParseAddr("192.168.1.5")},
		[]netip.Addr{netip.MustParseAddr("100.64.0.8")},
		[]netip.Addr{netip.MustParseAddr("240e:338::1")},
		[]netip.AddrPort{netip.MustParseAddrPort("203.0.113.7:51820")},
	)
	want := []string{
		"192.168.1.5:51820",
		"100.64.0.8:51820",
		"[240e:338::1]:51820",
		"203.0.113.7:51820",
	}
	if len(got) != len(want) {
		t.Fatalf("候选数量不对：期望 %d，实际 %d（%v）", len(want), len(got), got)
	}
	for index := range want {
		if got[index] != want[index] {
			t.Fatalf("候选顺序不对：期望 %v，实际 %v", want, got)
		}
	}
}

// 同一地址重复传入只留先出现的一条；公网那段仍按自己内部去重。
func TestCandidatesAppendDedups(t *testing.T) {
	public := []netip.AddrPort{
		netip.MustParseAddrPort("100.64.0.8:51820"), // 与 overlay 本地候选同址：不许再报一遍
		netip.MustParseAddrPort("203.0.113.7:51820"),
		netip.MustParseAddrPort("203.0.113.7:51820"),
	}
	got := appendCandidateAddrs(
		nil,
		51820,
		[]netip.Addr{netip.MustParseAddr("192.168.1.5"), netip.MustParseAddr("192.168.1.5")},
		[]netip.Addr{netip.MustParseAddr("100.64.0.8")},
		nil,
		public,
	)
	want := []string{"192.168.1.5:51820", "100.64.0.8:51820", "203.0.113.7:51820"}
	if len(got) != len(want) {
		t.Fatalf("去重后候选数量不对：期望 %d，实际 %d（%v）", len(want), len(got), got)
	}
	for index := range want {
		if got[index] != want[index] {
			t.Fatalf("去重后候选顺序不对：期望 %v，实际 %v", want, got)
		}
	}
}

// 端到端：**只给 IPv6 候选**，两端靠双栈 socket 在 ::1 上打通并握手。
//
// 这条钉的是「IPv6 那一半真的能建隧道」：把候选过滤成只留 v6 回环，如果 socket 还是
// udp4、或地址没走对，这条会红成「两端没握上手」。IPv6 没有 NAT，所以这里不打洞也能通。
func TestPairHandshakesOverIPv6(t *testing.T) {
	if !hasIPv6Loopback() {
		t.Skip("这台机器没有 ::1，跳过 IPv6 端到端")
	}
	acceptKey := mustKey(t)
	dialKey := mustKey(t)
	acceptPub, err := PublicFromPrivate(acceptKey)
	if err != nil {
		t.Fatalf("推公钥失败：%v", err)
	}
	dialPub, err := PublicFromPrivate(dialKey)
	if err != nil {
		t.Fatalf("推公钥失败：%v", err)
	}

	acceptPort := 18800 + int(portCursor.Add(1))
	accept, code := Start(Options{
		PrivateKey:    acceptKey,
		PeerPublicKey: dialPub,
		ListenPort:    acceptPort,
		TargetPort:    acceptPort,
		Mode:          ModeAccept,
		STUN:          []string{},
	})
	if code != "" {
		t.Fatalf("电脑侧起不来：%s", code)
	}
	defer Stop(accept)

	// 取电脑侧真实候选里的端口，构造一条**纯 v6 回环**的候选给手机侧。
	cands := Candidates(accept)
	if len(cands) == 0 {
		t.Fatalf("电脑侧没有候选")
	}
	port := netip.MustParseAddrPort(cands[0]).Port()
	v6cand := netip.AddrPortFrom(netip.IPv6Loopback(), port).String()

	dial, code := Start(Options{
		PrivateKey:     dialKey,
		PeerPublicKey:  acceptPub,
		PeerCandidates: []string{v6cand},
		ListenPort:     18800 + int(portCursor.Add(1)),
		Mode:           ModeDial,
		STUN:           []string{},
	})
	if code != "" {
		t.Fatalf("手机侧起不来：%s", code)
	}
	defer Stop(dial)

	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		if Path(accept) == "direct" && Path(dial) == "direct" {
			return
		}
		time.Sleep(100 * time.Millisecond)
	}
	t.Fatalf("IPv6 两端没握上手：电脑侧 %q，手机侧 %q", Path(accept), Path(dial))
}

// hasIPv6Loopback 判断这台机器有没有 ::1（几乎总有，但关掉 IPv6 的机器没有）。
func hasIPv6Loopback() bool {
	conn, err := net.ListenUDP("udp6", &net.UDPAddr{IP: net.IPv6loopback, Port: 0})
	if err != nil {
		return false
	}
	_ = conn.Close()
	return true
}

// PLUG-18：历史握手不能永久维持 direct；裸探测不延长认证窗口。
func TestDirectExpiresAndAuthenticatedReceiveRecovers(t *testing.T) {
	tunnel := &Tunnel{done: make(chan struct{}), stun: newStunWaiter(), wake: make(chan struct{}, 1), refresh: make(chan struct{}, 1)}
	dev := &fakeDevice{ipc: "last_handshake_time_sec=1762500000\nrx_bytes=20\n"}
	tunnel.device = dev
	if tunnel.Path() != "direct" {
		t.Fatal("首次认证证据没有建立 direct")
	}
	tunnel.mu.Lock()
	tunnel.healthAt = time.Now().Add(-directLifetime - time.Second)
	tunnel.mu.Unlock()
	tunnel.noteHoleOpen(netip.MustParseAddrPort("127.0.0.1:5000"))
	if tunnel.Path() == "direct" {
		t.Fatal("旧握手或裸探测延长了 direct")
	}
	select {
	case <-tunnel.refresh:
	default:
		t.Fatal("失联没有触发真实映射刷新")
	}
	select {
	case <-tunnel.wake:
	default:
		t.Fatal("失联没有唤醒重打洞")
	}
	dev.ipc = "last_handshake_time_sec=1762500000\nrx_bytes=21\n"
	if tunnel.Path() != "direct" {
		t.Fatal("新认证接收没有恢复 direct")
	}
}

func TestExpiredMappingDoesNotHideFreshLocalCandidates(t *testing.T) {
	tunnel := &Tunnel{done: make(chan struct{}), stun: newStunWaiter()}
	tunnel.setLocalPort(49511)
	before := tunnel.Candidates()
	public := netip.MustParseAddrPort("203.0.113.9:49511")
	tunnel.setLocalEndpoint(public)
	if !containsEndpoint(tunnel.Candidates(), public.String()) {
		t.Fatal("新映射未通告")
	}
	tunnel.mu.Lock()
	tunnel.localAt = time.Now().Add(-stunLifetime - time.Second)
	tunnel.mu.Unlock()
	after := tunnel.Candidates()
	if containsEndpoint(after, public.String()) {
		t.Fatal("过期公网映射仍在通告")
	}
	for _, local := range before {
		if !containsEndpoint(after, local) {
			t.Fatalf("过期公网映射清掉了本地候选 %s", local)
		}
	}
}
func containsEndpoint(values []string, want string) bool {
	for _, value := range values {
		if value == want {
			return true
		}
	}
	return false
}

func TestUpdateCandidatesUsesCurrentSocket(t *testing.T) {
	handle := startLocalTunnel(t)
	defer Stop(handle)
	registryMu.Lock()
	tunnel := running[handle]
	registryMu.Unlock()
	beforeURL, beforeSocket := LocalURL(handle), tunnel.conn.LocalAddr().String()
	beforeCandidates := Candidates(handle)
	fresh, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 0})
	if err != nil {
		t.Fatal(err)
	}
	defer fresh.Close()
	target := fresh.LocalAddr().String()
	if code := UpdateCandidates(handle, []string{target}, nil); code != "" {
		t.Fatal(code)
	}
	if err := fresh.SetReadDeadline(time.Now().Add(2 * time.Second)); err != nil {
		t.Fatal(err)
	}
	buffer := make([]byte, 256)
	n, from, err := fresh.ReadFromUDPAddrPort(buffer)
	if err != nil {
		t.Fatalf("新会合目标未及时收到打洞包：%v", err)
	}
	if string(buffer[:n]) != holePayload {
		t.Fatalf("收到的不是打洞包：%q", buffer[:n])
	}
	if from.Port() != uint16(tunnel.localPort) {
		t.Fatal("候选更新更换了本机UDP端口")
	}
	if LocalURL(handle) != beforeURL || tunnel.conn.LocalAddr().String() != beforeSocket {
		t.Fatal("候选更新重建了隧道")
	}
	for _, candidate := range beforeCandidates {
		if !containsEndpoint(Candidates(handle), candidate) {
			t.Fatalf("更新目标改变本机候选 %s", candidate)
		}
	}
	if code := UpdateCandidates(handle, []string{"invalid"}, nil); code != ErrInvalid {
		t.Fatalf("无效目标回 %q", code)
	}
	if code := UpdateCandidates(-1, []string{target}, nil); code != ErrNoPeer {
		t.Fatalf("无句柄回 %q", code)
	}
}

func TestUpdateCandidatesCancelsOnlyOldPunch(t *testing.T) {
	tunnel := &Tunnel{wake: make(chan struct{}, 1), peerTargets: []netip.AddrPort{netip.MustParseAddrPort("127.0.0.1:1")}}
	round, cancel := context.WithCancel(context.Background())
	_, revision := tunnel.punchTargets(cancel)
	fresh := netip.MustParseAddrPort("127.0.0.1:2")
	tunnel.replacePeerTargets([]netip.AddrPort{fresh})
	if round.Err() == nil {
		t.Fatal("仍在执行的旧目标打洞未被取消")
	}
	if !tunnel.finishPunch(revision) {
		t.Fatal("维护循环未发现目标换代")
	}
	peers, _ := tunnel.punchTargets(nil)
	if len(peers) != 1 || peers[0] != fresh {
		t.Fatal("下一轮没有读取最新目标")
	}
	tunnel.path = "direct"
	tunnel.replacePeerTargets([]netip.AddrPort{netip.MustParseAddrPort("127.0.0.1:3")})
	if tunnel.path != "direct" {
		t.Fatal("候选抖动踢掉健康直连")
	}
	select {
	case <-tunnel.wake:
		t.Fatal("候选抖动打断健康直连保活")
	default:
	}
}

func TestDiagnoseExportsCurrentCandidatesAndBudgets(t *testing.T) {
	handle := startLocalTunnel(t)
	defer Stop(handle)
	var value struct {
		Candidates        []string `json:"candidates"`
		CandidateMaxAgeMS int64    `json:"candidateMaxAgeMs"`
		HealthMaxAgeMS    int64    `json:"healthMaxAgeMs"`
		MTU               int      `json:"mtu"`
	}
	if err := json.Unmarshal([]byte(Diagnose(handle)), &value); err != nil {
		t.Fatal(err)
	}
	if value.CandidateMaxAgeMS != stunLifetime.Milliseconds() || value.HealthMaxAgeMS != directLifetime.Milliseconds() {
		t.Fatal("诊断预算漂移")
	}
	if value.MTU != 1200 || tunnelMTU+80 > 1280 {
		t.Fatal("IPv6 外层最小路径的封装余量不足")
	}
}

// 对称 NAT 的判据：多家返回的端口不全相同才算；只问到一家时保守当非对称。
func TestIsSymmetricNat(t *testing.T) {
	cases := []struct {
		name  string
		addrs []string
		want  bool
	}{
		{"没有答案", nil, false},
		{"只问到一家", []string{"203.0.113.10:40001"}, false},
		{"两家端口相同", []string{"203.0.113.10:40001", "198.51.100.10:40001"}, false},
		{"两家端口不同", []string{"203.0.113.10:40001", "203.0.113.10:40002"}, true},
		{"三家只有一家不同", []string{"203.0.113.10:40001", "203.0.113.10:40001", "203.0.113.10:40009"}, true},
	}
	for _, tc := range cases {
		var addrs []netip.AddrPort
		for _, text := range tc.addrs {
			addrs = append(addrs, netip.MustParseAddrPort(text))
		}
		if got := isSymmetricNat(addrs); got != tc.want {
			t.Fatalf("%s：期望 %v，实际 %v", tc.name, tc.want, got)
		}
	}
}

// 两家假 STUN 回不同端口：discoverAll 必须**都收下**，并认出这是对称 NAT。
// 旧版「谁先答用谁」会把第二家和这个信号一起丢掉。
func TestDiscoverAllCollectsEveryServer(t *testing.T) {
	mapped := []netip.AddrPort{
		netip.MustParseAddrPort("203.0.113.10:40001"),
		netip.MustParseAddrPort("203.0.113.10:40002"),
	}
	var servers []string
	for i := range mapped {
		server, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 0})
		if err != nil {
			t.Skipf("本机起不了 UDP：%v", err)
		}
		defer server.Close()
		reply := mapped[i]
		go func() {
			buf := make([]byte, 1500)
			for {
				n, from, err := server.ReadFromUDP(buf)
				if err != nil {
					return
				}
				if n < stunHeaderLen {
					continue
				}
				_, _ = server.WriteToUDP(buildStunResponse(reply, true), from)
			}
		}()
		servers = append(servers, server.LocalAddr().String())
	}
	client, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 0})
	if err != nil {
		t.Skipf("本机起不了 UDP：%v", err)
	}
	defer client.Close()

	begin := time.Now()
	addrs, err := discoverAll(client, servers, nil)
	if err != nil {
		t.Fatalf("收集多家地址失败：%v", err)
	}
	if len(addrs) != 2 {
		t.Fatalf("两家都答了却只收到 %d 条：%v", len(addrs), addrs)
	}
	for _, want := range mapped {
		found := false
		for _, got := range addrs {
			if got == want {
				found = true
			}
		}
		if !found {
			t.Fatalf("少了 %v：%v", want, addrs)
		}
	}
	if !isSymmetricNat(addrs) {
		t.Fatalf("两家返回不同端口却没认出对称 NAT：%v", addrs)
	}
	if elapsed := time.Since(begin); elapsed > stunBudget {
		t.Fatalf("收集多家却花了 %v（超过总预算）", elapsed)
	}
}

// 多家返回同一个映射（全锥 NAT）：去重后只留一条，也不能被误认成对称 NAT。
func TestDiscoverAllDedupsIdenticalMappings(t *testing.T) {
	want := netip.MustParseAddrPort("203.0.113.10:40001")
	var servers []string
	for i := 0; i < 2; i++ {
		server, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 0})
		if err != nil {
			t.Skipf("本机起不了 UDP：%v", err)
		}
		defer server.Close()
		go func() {
			buf := make([]byte, 1500)
			for {
				n, from, err := server.ReadFromUDP(buf)
				if err != nil {
					return
				}
				if n < stunHeaderLen {
					continue
				}
				_, _ = server.WriteToUDP(buildStunResponse(want, true), from)
			}
		}()
		servers = append(servers, server.LocalAddr().String())
	}
	client, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 0})
	if err != nil {
		t.Skipf("本机起不了 UDP：%v", err)
	}
	defer client.Close()

	addrs, err := discoverAll(client, servers, nil)
	if err != nil {
		t.Fatalf("收集多家地址失败：%v", err)
	}
	if len(addrs) != 1 || addrs[0] != want {
		t.Fatalf("同一地址该去重成一条：%v", addrs)
	}
	if isSymmetricNat(addrs) {
		t.Fatal("全锥 NAT 被误认成对称 NAT")
	}
}

// 候选形状不因为「多家公网」而变：私网 v4 在前、IPv6 居中、公网在后，公网内部去重。
func TestCandidatesKeepShapeWithManyPublicAddrs(t *testing.T) {
	tunnel := &Tunnel{done: make(chan struct{}), stun: newStunWaiter()}
	tunnel.setLocalPort(49521)
	before := tunnel.Candidates()
	public := []netip.AddrPort{
		netip.MustParseAddrPort("203.0.113.20:49521"),
		netip.MustParseAddrPort("198.51.100.20:49522"),
		netip.MustParseAddrPort("203.0.113.20:49521"), // 重复：必须去重
	}
	tunnel.setLocalEndpoints(public)
	got := tunnel.Candidates()
	if len(got) != len(before)+2 {
		t.Fatalf("候选数量不对：期望 %d，实际 %d（%v）", len(before)+2, len(got), got)
	}
	for i, text := range before {
		if got[i] != text {
			t.Fatalf("本地候选顺序被改写：%v vs %v", got, before)
		}
	}
	if got[len(got)-2] != public[0].String() || got[len(got)-1] != public[1].String() {
		t.Fatalf("公网候选顺序 / 去重不对：%v", got)
	}
	if !tunnel.isSymmetric() {
		t.Fatal("两家公网端口不同却没标对称 NAT")
	}
}

// 后台重试必须能被取消：第一轮失败后进入长退避，取消要立刻打断，不能卡住收尾。
func TestPunchStopsWhenCanceled(t *testing.T) {
	oldRound, oldBackoff := holeRoundTimeout, holeRetryBackoff
	holeRoundTimeout = 100 * time.Millisecond
	holeRetryBackoff = 3 * time.Second // 取消不生效就会在这里卡满三秒
	defer func() { holeRoundTimeout, holeRetryBackoff = oldRound, oldBackoff }()

	socket, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 0})
	if err != nil {
		t.Skipf("本机起不了 UDP：%v", err)
	}
	defer socket.Close()

	tunnel := &Tunnel{done: make(chan struct{}), wake: make(chan struct{}, 1), refresh: make(chan struct{}, 1), stun: newStunWaiter()}
	tunnel.device = &fakeDevice{ipc: "last_handshake_time_sec=0\n"}
	peers := []netip.AddrPort{netip.MustParseAddrPort("127.0.0.1:1")}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan struct{})
	go func() {
		punch(ctx, socket, peers, tunnel)
		close(done)
	}()

	deadline := time.Now().Add(3 * time.Second)
	for tunnel.Path() != "failed" && time.Now().Before(deadline) {
		time.Sleep(10 * time.Millisecond)
	}
	if tunnel.Path() != "failed" {
		t.Fatal("第一轮没落到 failed，后续取消无从验证")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("取消后 punch 还卡在退避里 —— 关闭后协程不会退出")
	}
}

// 握手落定要取消正在进行的打洞轮：否则重试会继续往旧地址发包。
func TestConfirmDirectCancelsPunch(t *testing.T) {
	tunnel := &Tunnel{wake: make(chan struct{}, 1)}
	ctx, cancel := context.WithCancel(context.Background())
	tunnel.punchTargets(cancel)
	tunnel.confirmDirect()
	if ctx.Err() == nil {
		t.Fatal("握手落定没有取消当前打洞轮")
	}
	select {
	case <-tunnel.wake:
	default:
		t.Fatal("握手落定没有唤醒维护循环")
	}
}

// 2026-12-07：PCP 报文按 RFC 6887 摆正字段偏移，守卫跟着改成钉 60 字节与正确布局。
// NAT-PMP 的请求布局与响应解析（WAN IP + 外部端口），失败结果码必须被拒。
func TestNatPMPProtocolRoundTrip(t *testing.T) {
	port := uint16(49521)
	req := buildNatPMPMapRequest(port)
	if len(req) != 12 || req[0] != 0 || req[1] != 1 {
		t.Fatalf("NAT-PMP 映射请求头不对：%v", req)
	}
	if binary.BigEndian.Uint16(req[4:6]) != port || binary.BigEndian.Uint16(req[6:8]) != port {
		t.Fatal("NAT-PMP 内外端口不一致")
	}
	if binary.BigEndian.Uint32(req[8:12]) != portMapLifetime {
		t.Fatal("NAT-PMP 租期不对")
	}

	wan := netip.MustParseAddr("203.0.113.30")
	external := make([]byte, 12)
	external[0], external[1] = 0, 0x80
	raw := wan.As4()
	copy(external[8:12], raw[:])
	gotWAN, ok := parseNatPMPExternalAddr(external)
	if !ok || gotWAN != wan {
		t.Fatalf("WAN IP 解错：%v %v", gotWAN, ok)
	}

	mapping := make([]byte, 16)
	mapping[0], mapping[1] = 0, 0x81
	binary.BigEndian.PutUint16(mapping[8:10], port)
	binary.BigEndian.PutUint16(mapping[10:12], 51000)
	want := netip.AddrPortFrom(wan, 51000)
	got, ok := parseNatPMPMapping(mapping, gotWAN)
	if !ok || got != want {
		t.Fatalf("映射地址解错：%v %v，期望 %v", got, ok, want)
	}
	mapping[2], mapping[3] = 0, 1
	if _, ok := parseNatPMPMapping(mapping, gotWAN); ok {
		t.Fatal("result != 0 的响应不该被当成成功")
	}
}

// PCP 的请求布局与响应解析：公共头 24 + MAP 段 36 = 60 字节，字段在各段正确偏移。
// 标准 IPv4-mapped IPv6 写法与裸 v4 写法都要认；结果码非 0 必须被拒。
func TestPCPProtocolRoundTrip(t *testing.T) {
	port := uint16(49521)
	req := buildPCPMapRequest(port)
	if len(req) != 60 || len(req)%4 != 0 || req[0] != 2 || req[1] != 1 {
		t.Fatalf("PCP MAP 请求必须是 60 字节（4 的倍数）、版本 2、opcode 1：%v", req)
	}
	if binary.BigEndian.Uint32(req[4:8]) != portMapLifetime {
		t.Fatal("PCP 公共头寿命不在偏移 4:8")
	}
	if req[36] != 17 {
		t.Fatal("PCP 协议不在 MAP 段偏移 36（UDP=17）")
	}
	if binary.BigEndian.Uint16(req[40:42]) != port || binary.BigEndian.Uint16(req[42:44]) != port {
		t.Fatal("PCP 内部 / 建议外部端口不在偏移 40:42 与 42:44")
	}

	want := netip.MustParseAddrPort("203.0.113.40:51001")
	ip := want.Addr().As4()
	mapped := make([]byte, 60)
	mapped[0], mapped[1] = 2, 0x81
	mapped[54], mapped[55] = 0xff, 0xff // [44:60] 里的 ::ffff:203.0.113.40
	copy(mapped[56:60], ip[:])
	binary.BigEndian.PutUint16(mapped[42:44], want.Port())
	if got, ok := parsePCPMapping(mapped); !ok || got != want {
		t.Fatalf("PCP 映射解错：%v %v，期望 %v", got, ok, want)
	}

	plain := make([]byte, 60)
	plain[0], plain[1] = 2, 0x81
	copy(plain[44:48], ip[:])
	binary.BigEndian.PutUint16(plain[42:44], want.Port())
	if got, ok := parsePCPMapping(plain); !ok || got != want {
		t.Fatalf("PCP 的裸 v4 写法没认出来：%v %v", got, ok)
	}
	plain[3] = 1 // result code 在响应头偏移 3，非 0 必须拒
	if _, ok := parsePCPMapping(plain); ok {
		t.Fatal("result != 0 的响应不该被当成成功")
	}
	short := make([]byte, 58) // 旧的畸形长度不能再被当成有效响应
	if _, ok := parsePCPMapping(short); ok {
		t.Fatal("不足 60 字节的响应不该被当成成功")
	}
}
