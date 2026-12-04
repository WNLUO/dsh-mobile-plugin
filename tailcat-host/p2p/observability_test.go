// 路径日志守卫：每行 JSON 的字段、事件计数、并发不丢不重、写失败不崩、
// 密钥不落盘、时钟注入，外加默认 writer / clock 的兜底。
//
// 全部用内存 writer 与固定时钟，不碰真网络、不碰 stderr。
package p2p

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/netip"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

// decodeP2PLogLine 把一行日志解成结构；解析失败直接让用例红。
func decodeP2PLogLine(t *testing.T, raw []byte) p2pLogLine {
	t.Helper()
	var line p2pLogLine
	if err := json.Unmarshal(raw, &line); err != nil {
		t.Fatalf("日志不是合法 JSON：%q（%v）", raw, err)
	}
	return line
}

// splitP2PLogLines 按行切开，末尾换行不算一行空日志。
func splitP2PLogLines(t *testing.T, got string, want int) []string {
	t.Helper()
	lines := strings.Split(strings.TrimSuffix(got, "\n"), "\n")
	if len(lines) != want {
		t.Fatalf("该有 %d 行日志，实际 %d 行：%q", want, len(lines), got)
	}
	return lines
}

func TestP2PLogJSONFieldsComplete(t *testing.T) {
	var buf bytes.Buffer
	logger := newP2PLogger(&buf, nil)
	logger.CandidateGathered("stun", 3)
	logger.PunchAttempt(2, 4)
	logger.HoleOpen(netip.MustParseAddrPort("203.0.113.9:49500"))
	logger.HandshakeOK()
	logger.PathUp("ipv4", "203.0.113.9:49500", 42*time.Millisecond)
	logger.PathDown(ErrNat)
	logger.EndpointChanged("10.0.0.2:11010", "10.0.0.2:11011")
	logger.PathSelected("ipv6", "[2001:db8::1]:11010", 7*time.Millisecond)
	logger.PunchFailed(ErrHandshake)

	lines := splitP2PLogLines(t, buf.String(), len(allEvents))
	for i, raw := range lines {
		var fields map[string]any
		if err := json.Unmarshal([]byte(raw), &fields); err != nil {
			t.Fatalf("第 %d 行不是 JSON：%q（%v）", i+1, raw, err)
		}
		for _, key := range []string{"ts", "event", "attempt", "path", "rttMs", "reason"} {
			if _, ok := fields[key]; !ok {
				t.Fatalf("第 %d 行缺字段 %s：%q", i+1, key, raw)
			}
		}
		if fields["event"] != allEvents[i] {
			t.Fatalf("第 %d 行事件不对：想 %q，得 %v", i+1, allEvents[i], fields["event"])
		}
	}

	got := make([]p2pLogLine, len(lines))
	for i, raw := range lines {
		got[i] = decodeP2PLogLine(t, []byte(raw))
	}
	if got[0].Kind != "stun" || got[0].Count != 3 {
		t.Fatalf("候选行不对：%+v", got[0])
	}
	if got[1].Attempt != 2 || got[1].Targets != 4 {
		t.Fatalf("打洞行不对：%+v", got[1])
	}
	if got[2].Addr != "203.0.113.9:49500" {
		t.Fatalf("洞开行地址不对：%+v", got[2])
	}
	if got[4].Path != "ipv4" || got[4].Addr != "203.0.113.9:49500" || got[4].RTTMs != 42 {
		t.Fatalf("路径上线行不对：%+v", got[4])
	}
	if got[5].Reason != ErrNat {
		t.Fatalf("路径下线固定码不对：%+v", got[5])
	}
	if got[6].From != "10.0.0.2:11010" || got[6].To != "10.0.0.2:11011" {
		t.Fatalf("地址变更行不对：%+v", got[6])
	}
	if got[7].Kind != "ipv6" || got[7].RTTMs != 7 {
		t.Fatalf("选路行不对：%+v", got[7])
	}
	if got[8].Reason != ErrHandshake {
		t.Fatalf("打洞失败固定码不对：%+v", got[8])
	}
	if _, err := time.Parse(time.RFC3339Nano, got[0].TS); err != nil {
		t.Fatalf("默认时钟写出的 ts 解析不了：%q（%v）", got[0].TS, err)
	}
}

func TestP2PLogCounters(t *testing.T) {
	var buf bytes.Buffer
	logger := newP2PLogger(&buf, nil)
	logger.PathUp("ipv4", "203.0.113.1:1", time.Millisecond)
	logger.PathUp("ipv6", "[2001:db8::1]:1", 2*time.Millisecond)
	logger.PunchFailed(ErrNat)

	counts := logger.Counters()
	if counts[eventPathUp] != 2 || counts[eventPunchFailed] != 1 {
		t.Fatalf("累计次数不对：%v", counts)
	}
	if counts[eventHandshakeOK] != 0 {
		t.Fatalf("没记过的事件该是 0：%v", counts)
	}
	counts[eventPathUp] = 99
	if logger.Counters()[eventPathUp] != 2 {
		t.Fatal("Counters 把内部 map 交出去了，外部能改到计数")
	}
}

func TestP2PLogConcurrentNoLossNoDup(t *testing.T) {
	var buf bytes.Buffer
	logger := newP2PLogger(&buf, nil)
	const total = 100
	var wg sync.WaitGroup
	for i := 0; i < total; i++ {
		wg.Add(1)
		go func(attempt int) {
			defer wg.Done()
			logger.PunchAttempt(attempt, 3)
		}(i)
	}
	wg.Wait()

	lines := splitP2PLogLines(t, buf.String(), total)
	seen := make(map[int]bool, total)
	for _, raw := range lines {
		line := decodeP2PLogLine(t, []byte(raw))
		if line.Event != eventPunchAttempt {
			t.Fatalf("并发写串了事件：%q", raw)
		}
		if seen[line.Attempt] {
			t.Fatalf("第 %d 轮重复落盘", line.Attempt)
		}
		seen[line.Attempt] = true
	}
	for i := 0; i < total; i++ {
		if !seen[i] {
			t.Fatalf("第 %d 轮丢了", i)
		}
	}
	if got := logger.Counters()[eventPunchAttempt]; got != total {
		t.Fatalf("并发后计数 %d，想要 %d", got, total)
	}
}

type failingP2PWriter struct{}

func (failingP2PWriter) Write([]byte) (int, error) { return 0, errors.New("disk-full") }

func TestP2PLogWriteErrorDoesNotPanic(t *testing.T) {
	logger := newP2PLogger(failingP2PWriter{}, nil)
	// 九个方法全过一遍；哪里 panic 这条用例就红。
	logger.CandidateGathered("stun", 1)
	logger.PunchAttempt(1, 1)
	logger.HoleOpen(netip.MustParseAddrPort("127.0.0.1:1"))
	logger.HandshakeOK()
	logger.PathUp("ipv4", "127.0.0.1:1", time.Millisecond)
	logger.PathDown(ErrClosed)
	logger.EndpointChanged("a", "b")
	logger.PathSelected("ipv4", "127.0.0.1:1", time.Millisecond)
	logger.PunchFailed(ErrNat)

	counts := logger.Counters()
	for _, event := range allEvents {
		if counts[event] != 1 {
			t.Fatalf("写失败不该影响计数：%s=%d，计数表 %v", event, counts[event], counts)
		}
	}
}

func TestP2PLogNoKeyLeak(t *testing.T) {
	var buf bytes.Buffer
	logger := newP2PLogger(&buf, nil)
	secret := "private_key=ABCDEF; public_key=GHJKLM"
	logger.PathDown(secret)
	logger.PunchFailed("wireguard private key leaked " + secret)
	logger.PathUp("ipv4", "203.0.113.7:49500", 3*time.Millisecond)
	logger.PunchFailed(ErrNat) // 合法固定码照原样落盘

	out := strings.ToLower(buf.String())
	for _, word := range []string{"abcdef", "ghjklm", "private", "public", "key"} {
		if strings.Contains(out, word) {
			t.Fatalf("日志漏出了 %q：%q", word, buf.String())
		}
	}
	lines := splitP2PLogLines(t, buf.String(), 4)
	for i := 0; i < 2; i++ {
		if got := decodeP2PLogLine(t, []byte(lines[i])).Reason; got != reasonUnspecified {
			t.Fatalf("原始错误串该换成固定码，实际 %q", got)
		}
	}
	if got := decodeP2PLogLine(t, []byte(lines[2])).Addr; got != "203.0.113.7:49500" {
		t.Fatalf("公网地址该按字符串原样写，实际 %q", got)
	}
	if got := decodeP2PLogLine(t, []byte(lines[3])).Reason; got != ErrNat {
		t.Fatalf("合法固定码该原样落盘，实际 %q", got)
	}
	if got := decodeP2PLogLine(t, []byte(lines[2])).Reason; got != reasonNone {
		t.Fatalf("没给 reason 该落 none，实际 %q", got)
	}
}

func TestP2PLogInjectedClock(t *testing.T) {
	fixed := time.Date(2024, 5, 6, 7, 8, 9, 123456789, time.UTC)
	calls := 0
	var buf bytes.Buffer
	logger := newP2PLogger(&buf, func() time.Time {
		calls++
		return fixed
	})
	logger.HandshakeOK()
	if calls != 1 {
		t.Fatalf("时钟该被调用一次，实际 %d 次", calls)
	}
	line := decodeP2PLogLine(t, buf.Bytes())
	got, err := time.Parse(time.RFC3339Nano, line.TS)
	if err != nil {
		t.Fatalf("ts 解析失败：%q（%v）", line.TS, err)
	}
	if !got.Equal(fixed) {
		t.Fatalf("注入的时钟没生效：想 %v，得 %v", fixed, got)
	}
}

func TestP2PLogDefaults(t *testing.T) {
	logger := newP2PLogger(nil, nil)
	if logger.w != os.Stderr {
		t.Fatal("没给 writer 时该走 stderr")
	}
	if logger.clock == nil {
		t.Fatal("没给 clock 时该有默认时钟")
	}
	if got := logger.clock(); time.Since(got) > time.Minute {
		t.Fatalf("默认时钟写出的时间不对：%v", got)
	}
}
