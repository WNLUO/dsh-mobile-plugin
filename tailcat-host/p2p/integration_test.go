// P2P 四点优化的接线测试：只钉住新模块接进隧道后不能跑偏的那几处。
// 各模块自身的算法测试在 discovery-extra / pathselect / observability / tcp-path 各自的测试文件里。
package p2p

import (
	"bytes"
	"encoding/json"
	"net/netip"
	"strings"
	"testing"
	"time"
)

func TestP2PBindTCPWriterTakesOverAndFallsBack(t *testing.T) {
	bind := newPunchedBind()
	var udpWrote, tcpWrote int
	bind.attachWriter(func(_ []byte, _ netip.AddrPort) error { udpWrote++; return nil })

	ep := &endpoint{addr: netip.MustParseAddrPort("203.0.113.7:9000")}
	if err := bind.Send([][]byte{[]byte("a")}, ep); err != nil {
		t.Fatalf("udp send: %v", err)
	}
	if udpWrote != 1 {
		t.Fatalf("udp writer = %d, want 1", udpWrote)
	}

	bind.attachTCPWriter(func(_ []byte) error { tcpWrote++; return nil })
	if err := bind.Send([][]byte{[]byte("b"), []byte("c")}, ep); err != nil {
		t.Fatalf("tcp send: %v", err)
	}
	if tcpWrote != 2 || udpWrote != 1 {
		t.Fatalf("tcp=%d udp=%d, want 2/1", tcpWrote, udpWrote)
	}

	bind.attachTCPWriter(nil)
	if err := bind.Send([][]byte{[]byte("d")}, ep); err != nil {
		t.Fatalf("fallback send: %v", err)
	}
	if udpWrote != 2 {
		t.Fatalf("udp after fallback = %d, want 2", udpWrote)
	}
}

func TestP2PPathKeyForSeparatesV6FromV4(t *testing.T) {
	v4 := pathKeyFor(netip.MustParseAddrPort("203.0.113.7:9000"))
	v6 := pathKeyFor(netip.MustParseAddrPort("[2001:db8::7]:9000"))
	if v4.Kind != "ipv4" || v6.Kind != "ipv6" {
		t.Fatalf("kinds = %q/%q, want ipv4/ipv6", v4.Kind, v6.Kind)
	}
	if v4 == v6 {
		t.Fatal("same address family must not collapse into one path")
	}
}

func TestP2PTunnelLoggerIsWiredAndRedacts(t *testing.T) {
	var buf bytes.Buffer
	tunnel := &Tunnel{}
	tunnel.setObservability(newP2PLogger(&buf, func() time.Time {
		return time.Date(2026, 12, 5, 7, 0, 0, 0, time.UTC)
	}), newPathSelector(nil))

	log := tunnel.logger()
	log.PathUp("ipv6", "[2001:db8::7]:9000", 42*time.Millisecond)
	log.PathDown("nat-blocked")
	log.PunchFailed("some raw error with secret-key-material")

	lines := strings.Split(strings.TrimSpace(buf.String()), "\n")
	if len(lines) != 3 {
		t.Fatalf("got %d log lines, want 3", len(lines))
	}
	for _, line := range lines {
		var row map[string]any
		if err := json.Unmarshal([]byte(line), &row); err != nil {
			t.Fatalf("bad JSON %q: %v", line, err)
		}
		if row["ts"] == nil || row["event"] == nil {
			t.Fatalf("missing ts/event in %q", line)
		}
		if strings.Contains(line, "secret-key-material") {
			t.Fatalf("raw reason leaked into log: %q", line)
		}
	}
	if counts := tunnel.logger().Counters(); counts["path_up"] != 1 || counts["punch_failed"] != 1 {
		t.Fatalf("unexpected counters: %#v", counts)
	}
}
