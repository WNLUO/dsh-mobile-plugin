// 探针回显的守卫：格式、限流、在真 socket 上的往返，以及「它不参与路径判定」。
// 2026-12-09：随探针回显一起加。
package p2p

import (
	"bytes"
	"errors"
	"net"
	"net/netip"
	"testing"
	"time"
)

// probeAck 的格式就是契约：合法 token 原样回显，其余一概不认。
func TestProbeAckFormat(t *testing.T) {
	cases := []struct {
		payload string
		ack     string
		ok      bool
	}{
		{"dsh-p2p-probe:abc", "dsh-p2p-ack:abc", true},
		{"dsh-p2p-probe:0", "dsh-p2p-ack:0", true},
		{"dsh-p2p-probe:0123456789abcdef", "dsh-p2p-ack:0123456789abcdef", true},
		{"dsh-p2p-probe:", "", false},
		{"dsh-p2p-probe:0123456789abcdef0", "", false}, // 17 个字符，超长
		{"dsh-p2p-probe:ABC", "", false},               // 大写不在 [0-9a-f]
		{"dsh-p2p-probe:xyz", "", false},
		{"dsh-p2p-probe:ab-cd", "", false},
		{"dsh-p2p-probe:abc\n", "", false},
		{"dsh-p2p-ack:abc", "", false},
		{"dsh-p2p-hole", "", false},
		{"dsh-p2p-keepalive", "", false},
		{"", "", false},
	}
	for _, c := range cases {
		ack, ok := probeAck([]byte(c.payload))
		if ok != c.ok {
			t.Fatalf("%q: ok = %v, want %v", c.payload, ok, c.ok)
		}
		if string(ack) != c.ack {
			t.Fatalf("%q: ack = %q, want %q", c.payload, ack, c.ack)
		}
	}
}

// 每秒最多 64 个应答，跨过一秒之后配额重新可用。
func TestProbeLimiterPerSecond(t *testing.T) {
	var limiter probeLimiter
	start := time.Date(2026, 12, 9, 3, 0, 0, 0, time.UTC)
	for i := 0; i < probeRatePerSec; i++ {
		if !limiter.allow(start) {
			t.Fatalf("第 %d 个应答不该被限流", i+1)
		}
	}
	if limiter.allow(start) {
		t.Fatal("第 65 个应答该被丢掉")
	}
	if !limiter.allow(start.Add(time.Second)) {
		t.Fatal("下一秒的配额该重新可用")
	}
}

// 探针在**同一块 socket** 上原路回 ack：两端都用真实的回环 UDP，RTT 由发起方量。
// 这条测试里隧道刚起来、没有任何 WireGuard 握手，ack 照样能往返 —— 要证明的正是这一点。
func TestProbeEchoOverLoopbackWithoutHandshake(t *testing.T) {
	handle, tunnel, target := startProbeTunnel(t)
	peer := newProbePeer(t)

	start := time.Now()
	if _, err := peer.WriteToUDPAddrPort([]byte("dsh-p2p-probe:abc"), target); err != nil {
		t.Fatalf("发探针失败：%v", err)
	}
	ack, rtt := readProbeAck(t, peer)
	if ack != "dsh-p2p-ack:abc" {
		t.Fatalf("应答 = %q，想要 dsh-p2p-ack:abc", ack)
	}
	if measured := time.Since(start); rtt <= 0 || rtt > measured {
		t.Fatalf("RTT 不合理：%v（总耗时 %v）", rtt, measured)
	}
	if Path(handle) == "direct" {
		t.Fatal("只回了一个探针就把隧道报成 direct")
	}
	if tunnel.hasHole() {
		t.Fatal("探针不能算作「收到对端打洞包」")
	}
}

// 格式不对的探针不动状态、不回包，仍按原来的逻辑落给 WireGuard；打洞包与保活包也照旧。
func TestProbeDoesNotDisturbPunchTraffic(t *testing.T) {
	handle, tunnel, target := startProbeTunnel(t)
	peer := newProbePeer(t)

	// 先发一个畸形探针：不能有 ack，也不能置 holeOpen / direct。
	writeProbe(t, peer, target, "dsh-p2p-probe:NOT-HEX")
	expectNoProbeAck(t, peer)
	if tunnel.hasHole() {
		t.Fatal("畸形探针不该被当成打洞包")
	}
	if Path(handle) == "direct" {
		t.Fatal("畸形探针不该把隧道报成 direct")
	}

	// hole / keepalive 是精确串匹配的另一条分支：只回包就说明串比较被探针前缀带偏了。
	for _, payload := range []string{livePayload, holePayload} {
		writeProbe(t, peer, target, payload)
		expectNoProbeAck(t, peer)
	}
	if !tunnel.hasHole() {
		t.Fatal("收到 hole/keepalive 之后 holeOpen 仍应置上（现有行为不能变）")
	}
	if got := Path(handle); got == "direct" {
		t.Fatalf("没有握手却报 direct：%q", got)
	}
}

// 配额用完时 echoProbe 仍然吃掉这发包（不回落给 WireGuard），但不再写应答。
func TestProbeLimiterDropsExcessReplies(t *testing.T) {
	server := newProbePeer(t)
	peer := newProbePeer(t)
	tunnel := &Tunnel{}
	tunnel.probe = probeLimiter{window: time.Now(), count: probeRatePerSec}

	if !tunnel.echoProbe(server, peer.LocalAddr().(*net.UDPAddr).AddrPort(), []byte("dsh-p2p-probe:ff")) {
		t.Fatal("合法探针即使被限流也该被吃掉")
	}
	expectNoProbeAck(t, peer)
}

// startProbeTunnel 起一条本地隧道，回句柄、隧道对象与它的回环 socket 地址。
func startProbeTunnel(t *testing.T) (int64, *Tunnel, netip.AddrPort) {
	t.Helper()
	handle := startLocalTunnel(t)
	t.Cleanup(func() { Stop(handle) })

	registryMu.Lock()
	tunnel := running[handle]
	registryMu.Unlock()
	if tunnel == nil {
		t.Fatal("隧道不在登记表里")
	}
	if tunnel.localPort <= 0 {
		t.Fatalf("隧道没记下本地端口：%d", tunnel.localPort)
	}
	return handle, tunnel, netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), uint16(tunnel.localPort))
}

// newProbePeer 开一块回环上的真实 UDP socket 扮演对端。
func newProbePeer(t *testing.T) *net.UDPConn {
	t.Helper()
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatalf("开回环 socket 失败：%v", err)
	}
	t.Cleanup(func() { _ = conn.Close() })
	return conn
}

func writeProbe(t *testing.T, conn *net.UDPConn, target netip.AddrPort, payload string) {
	t.Helper()
	if _, err := conn.WriteToUDPAddrPort([]byte(payload), target); err != nil {
		t.Fatalf("发 %q 失败：%v", payload, err)
	}
}

// readProbeAck 在 2 秒内等一个探针应答，跳过同一块 socket 上顺带收到的其它包（比如
// WireGuard 的握手重传），回 ack 文本与从发出到收到的耗时。
func readProbeAck(t *testing.T, conn *net.UDPConn) (string, time.Duration) {
	t.Helper()
	buf := make([]byte, 2048)
	start := time.Now()
	_ = conn.SetReadDeadline(start.Add(2 * time.Second))
	for {
		n, _, err := conn.ReadFromUDPAddrPort(buf)
		if err != nil {
			t.Fatalf("等探针应答超时：%v", err)
		}
		if bytes.HasPrefix(buf[:n], probeAckPrefixBytes) {
			return string(buf[:n]), time.Since(start)
		}
	}
}

// expectNoProbeAck 确认在 400 毫秒内没有探针应答（其它包一律忽略）。
func expectNoProbeAck(t *testing.T, conn *net.UDPConn) {
	t.Helper()
	buf := make([]byte, 2048)
	deadline := time.Now().Add(400 * time.Millisecond)
	for {
		_ = conn.SetReadDeadline(deadline)
		n, _, err := conn.ReadFromUDPAddrPort(buf)
		if err != nil {
			var netErr net.Error
			if errors.As(err, &netErr) && netErr.Timeout() {
				return
			}
			t.Fatalf("读对端包失败：%v", err)
		}
		if bytes.HasPrefix(buf[:n], probeAckPrefixBytes) {
			t.Fatalf("不该收到探针应答，实际收到 %q", buf[:n])
		}
	}
}
