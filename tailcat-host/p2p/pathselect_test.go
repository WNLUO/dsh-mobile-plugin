// 选路决策的守卫：全是纯逻辑，用假时钟把时间钉死，不碰网络也不碰 WireGuard。
// 覆盖样本门槛、20% + 两轮滞回、失败立即让位、同 RTT 稳定、过期、Kind 身份和快照只读。

package p2p

import (
	"net/netip"
	"sync"
	"testing"
	"time"
)

// pathTestClock 是一只看得见、推得动的假时钟。
type pathTestClock struct {
	mu sync.Mutex
	t  time.Time
}

func newPathTestClock() *pathTestClock {
	return &pathTestClock{t: time.Unix(1_700_000_000, 0)}
}

func (c *pathTestClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.t
}

func (c *pathTestClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.t = c.t.Add(d)
}

func pathK(addr string, kind string) pathKey {
	return pathKey{Addr: netip.MustParseAddrPort(addr), Kind: kind}
}

func newTestSelector(c *pathTestClock) *pathSelector {
	return newPathSelector(c.Now)
}

func observeOK(s *pathSelector, key pathKey, rtt time.Duration, n int) {
	for i := 0; i < n; i++ {
		s.Observe(key, rtt, true)
	}
}

// 单个样本不足以判断 RTT，不能进 Best；凑够两个才选。
func TestPathSelectSingleSampleNotChosen(t *testing.T) {
	c := newPathTestClock()
	s := newTestSelector(c)
	key := pathK("203.0.113.1:51820", "ipv4")
	s.Observe(key, 40*time.Millisecond, true)
	if got, ok := s.Best(); ok {
		t.Fatalf("只有一个样本就选路了：%v", got)
	}
	observeOK(s, key, 40*time.Millisecond, 1)
	got, ok := s.Best()
	if !ok || got != key {
		t.Fatalf("两个样本后该选中 %v，实际 %v / %v", key, got, ok)
	}
}

// 20% 的优势只观察一轮不切；优势没到 20% 时观察两轮也不切。
func TestPathSelectTwentyPercentFasterNoSwitch(t *testing.T) {
	t.Run("一轮不切", func(t *testing.T) {
		c := newPathTestClock()
		s := newTestSelector(c)
		cur := pathK("203.0.113.1:51820", "ipv4")
		fast := pathK("203.0.113.2:51820", "ipv4")
		observeOK(s, cur, 100*time.Millisecond, 3)
		observeOK(s, fast, 80*time.Millisecond, 3) // 正好快 20%
		if got, ok := s.ShouldSwitch(cur, c.Now()); ok {
			t.Fatalf("只观察一轮不该切，却切到 %v", got)
		}
	})
	t.Run("优势不足两成不切", func(t *testing.T) {
		c := newPathTestClock()
		s := newTestSelector(c)
		cur := pathK("203.0.113.1:51820", "ipv4")
		slower := pathK("203.0.113.3:51820", "ipv4")
		observeOK(s, cur, 100*time.Millisecond, 3)
		observeOK(s, slower, 81*time.Millisecond, 3) // 只快 19%
		for i := 0; i < 2; i++ {
			if got, ok := s.ShouldSwitch(cur, c.Now()); ok {
				t.Fatalf("只快 19%% 不该切，第 %d 轮却切到 %v", i+1, got)
			}
		}
	})
}

// 30% 的优势连续观察两轮才切，第一轮按兵不动。
func TestPathSelectThirtyPercentFasterTwoWindowsSwitch(t *testing.T) {
	c := newPathTestClock()
	s := newTestSelector(c)
	cur := pathK("203.0.113.1:51820", "ipv4")
	fast := pathK("203.0.113.2:51820", "ipv4")
	observeOK(s, cur, 100*time.Millisecond, 3)
	observeOK(s, fast, 70*time.Millisecond, 3)
	if got, ok := s.ShouldSwitch(cur, c.Now()); ok {
		t.Fatalf("第一轮不该切，却切到 %v", got)
	}
	got, ok := s.ShouldSwitch(cur, c.Now())
	if !ok || got != fast {
		t.Fatalf("持续两轮该切到 %v，实际 %v / %v", fast, got, ok)
	}
}

// 当前路径连续失败两次立即让位，不必等 20% / 两轮；只失败一次则按兵不动。
func TestPathSelectCurrentFailsTwiceSwitchesImmediately(t *testing.T) {
	c := newPathTestClock()
	s := newTestSelector(c)
	cur := pathK("203.0.113.1:51820", "ipv4")
	alt := pathK("203.0.113.2:51820", "ipv4")
	observeOK(s, alt, 90*time.Millisecond, 3) // 只快 10%，走不了正常的 20% 门槛
	observeOK(s, cur, 100*time.Millisecond, 3)

	s.Observe(cur, 0, false)
	if got, ok := s.ShouldSwitch(cur, c.Now()); ok {
		t.Fatalf("只失败一次不该立即让位，却切到 %v", got)
	}

	s.Observe(cur, 0, false)
	got, ok := s.ShouldSwitch(cur, c.Now())
	if !ok || got != alt {
		t.Fatalf("连续失败两次该立刻让位给 %v，实际 %v / %v", alt, got, ok)
	}
}

// IPv6 与 IPv4 同 RTT 时固定选先出现的那条，不来回抖；同 RTT 也不构成切换理由。
func TestPathSelectStableTieIPv4IPv6(t *testing.T) {
	c := newPathTestClock()
	s := newTestSelector(c)
	v4 := pathK("203.0.113.1:51820", "ipv4")
	v6 := pathK("[2001:db8::1]:51820", "ipv6")
	observeOK(s, v4, 50*time.Millisecond, 3)
	observeOK(s, v6, 50*time.Millisecond, 3)
	for i := 0; i < 20; i++ {
		got, ok := s.Best()
		if !ok || got != v4 {
			t.Fatalf("同 RTT 该稳定选先出现的 %v，第 %d 次拿到 %v / %v", v4, i+1, got, ok)
		}
	}
	if got, ok := s.ShouldSwitch(v4, c.Now()); ok {
		t.Fatalf("同 RTT 不该切，却切到 %v", got)
	}
}

// 样本过期后不再参与选路；补上新样本后恢复。
func TestPathSelectExpiredSamplesIgnored(t *testing.T) {
	c := newPathTestClock()
	s := newTestSelector(c)
	key := pathK("203.0.113.1:51820", "ipv4")
	observeOK(s, key, 40*time.Millisecond, 3)
	if got, ok := s.Best(); !ok || got != key {
		t.Fatalf("样本新鲜时该选中 %v，实际 %v / %v", key, got, ok)
	}
	c.Advance(pathSampleTTL + time.Second)
	if got, ok := s.Best(); ok {
		t.Fatalf("样本过期后不该再选，却选了 %v", got)
	}
	observeOK(s, key, 40*time.Millisecond, 3)
	if got, ok := s.Best(); !ok || got != key {
		t.Fatalf("重新采样后该恢复选中 %v，实际 %v / %v", key, got, ok)
	}
}

// 同一地址换 Kind 算两条路；从 ipv4 切到同地址的 tcp 是真实换路。
func TestPathSelectKindChangeSeparatesPaths(t *testing.T) {
	c := newPathTestClock()
	s := newTestSelector(c)
	addr := netip.MustParseAddrPort("203.0.113.1:51820")
	v4 := pathKey{Addr: addr, Kind: "ipv4"}
	tcp := pathKey{Addr: addr, Kind: "tcp"}
	observeOK(s, v4, 100*time.Millisecond, 3)
	observeOK(s, tcp, 60*time.Millisecond, 3)

	if snap := s.Snapshot(); len(snap) != 2 {
		t.Fatalf("同地址两种 Kind 该算两条路，实际快照 %d 条", len(snap))
	}
	if got, ok := s.Best(); !ok || got != tcp {
		t.Fatalf("该选 RTT 更低的 tcp 路，实际 %v / %v", got, ok)
	}
	if _, ok := s.ShouldSwitch(v4, c.Now()); ok {
		t.Fatal("第一轮不该切")
	}
	got, ok := s.ShouldSwitch(v4, c.Now())
	if !ok || got != tcp {
		t.Fatalf("该切到同地址的 tcp 路，实际 %v / %v", got, ok)
	}
}

// 快照是新分配的副本：改它既不影响内部计数，也不影响后续选路。
func TestPathSelectSnapshotReadOnly(t *testing.T) {
	c := newPathTestClock()
	s := newTestSelector(c)
	a := pathK("203.0.113.1:51820", "ipv4")
	b := pathK("203.0.113.2:51820", "ipv6")
	observeOK(s, a, 100*time.Millisecond, 3)
	observeOK(s, b, 50*time.Millisecond, 3)

	before := s.Snapshot()
	if len(before) != 2 || before[0].Key != a {
		t.Fatalf("快照顺序该跟插入一致：%+v", before)
	}
	before[0].RTT = time.Millisecond
	before[0].Key = b
	before[0].Healthy = false
	before = append(before, pathStat{})

	after := s.Snapshot()
	if len(after) != 2 {
		t.Fatalf("改快照后条数变了：%d", len(after))
	}
	if after[0].Key != a || after[0].RTT != 100*time.Millisecond || !after[0].Healthy {
		t.Fatalf("改快照影响了内部状态：%+v", after[0])
	}
	if got, ok := s.Best(); !ok || got != b {
		t.Fatalf("改快照后选路变了：%v / %v", got, ok)
	}
}
