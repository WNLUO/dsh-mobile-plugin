// 多路径常驻下的选路决策：只记样本、估 RTT、判切换，不碰网络 I/O，也不依赖 WireGuard 类型。
//
// 为什么要单独收成一层：现有 engine 用「谁先回洞包用谁」，demux 又会把后到探测包的来源
// 改写成 WireGuard endpoint，于是首选路径会跟着先到的包来回抖。这里把判定做成纯逻辑：
// 每条路径留最近 8 个样本，取其中成功样本的中位数当 RTT；换路要「快至少 20% 且连续两轮
// 都成立」，当前路径连续两次失败才立刻让位。engine 拿到新的 pathKey 后原地改 endpoint，
// 不重建隧道。所有时间都走注入的 clock（ShouldSwitch 的 now 由调用方喂 clock 的读数），
// 测试不必依赖真实时钟。

package p2p

import (
	"net/netip"
	"sort"
	"sync"
	"time"
)

const (
	pathSampleWindow = 8                // 每条路径保留的最近样本数
	pathSampleTTL    = 30 * time.Second // 样本超过这个年纪就不算数
	pathMinSamples   = 2                // 少于两个成功样本不足以判快慢（单样本不选）
	pathFailLimit    = 2                // 当前路径连续失败到这个数就立刻让位
	pathSwitchRounds = 2                // 快 20% 要连续成立这么多轮才真切
)

// pathKey 是一条候选路径的身份。Addr 是探测包来源，Kind 是通路类型（ipv4 / ipv6 /
// tcp / relay）；同一个地址换一种走法也算两条路，所以 Kind 参与身份。
type pathKey struct {
	Addr netip.AddrPort
	Kind string
}

// pathSample 是一次探测的结果。OK=false 时 RTT 没有意义，只记失败。
type pathSample struct {
	At  time.Time
	RTT time.Duration
	OK  bool
}

// pathStat 是 Snapshot 递给观测模块的一条只读记录。
// 只有地址和通路类型，没有任何密钥材料，可以放心往外递。
type pathStat struct {
	Key      pathKey
	RTT      time.Duration // 成功样本的中位数；样本不够时为 0
	Samples  int           // 窗口内有效样本数
	Failures int           // 末尾连续失败数
	Last     time.Time     // 最近一个样本的时间
	Healthy  bool          // 样本够且末尾没有连续失败
}

// pathState 是单条路径的内部状态，samples 按插入顺序存成一个定长窗口。
type pathState struct {
	samples []pathSample
}

// add 记一个样本，窗口满了就丢最老的。
func (st *pathState) add(sample pathSample) {
	if len(st.samples) >= pathSampleWindow {
		copy(st.samples, st.samples[1:])
		st.samples[len(st.samples)-1] = sample
		return
	}
	st.samples = append(st.samples, sample)
}

// recent 取窗口内没过期的样本，保持插入顺序。
func (st *pathState) recent(now time.Time) []pathSample {
	var out []pathSample
	for _, s := range st.samples {
		if now.Sub(s.At) <= pathSampleTTL {
			out = append(out, s)
		}
	}
	return out
}

// medianRTT 用成功样本的中位数估 RTT；不够 pathMinSamples 个就返回 false。
func (st *pathState) medianRTT(now time.Time) (time.Duration, bool) {
	values := make([]time.Duration, 0, pathSampleWindow)
	for _, s := range st.recent(now) {
		if s.OK {
			values = append(values, s.RTT)
		}
	}
	if len(values) < pathMinSamples {
		return 0, false
	}
	sort.Slice(values, func(i, j int) bool { return values[i] < values[j] })
	mid := len(values) / 2
	if len(values)%2 == 1 {
		return values[mid], true
	}
	return (values[mid-1] + values[mid]) / 2, true
}

// failStreak 数末尾连续失败的个数。
func (st *pathState) failStreak(now time.Time) int {
	recent := st.recent(now)
	n := 0
	for i := len(recent) - 1; i >= 0; i-- {
		if recent[i].OK {
			break
		}
		n++
	}
	return n
}

// lastAt 返回最近一个样本的时间。
func (st *pathState) lastAt() time.Time {
	if len(st.samples) == 0 {
		return time.Time{}
	}
	return st.samples[len(st.samples)-1].At
}

// pathSelector 是选路的全部状态。order 固定插入顺序，用来在同 RTT 时稳定破平局。
type pathSelector struct {
	mu        sync.Mutex
	clock     func() time.Time
	paths     map[pathKey]*pathState
	order     []pathKey
	last      pathKey // 上一次 ShouldSwitch 收到的当前路径
	candidate pathKey // 正在计数的更优候选
	streak    int     // 候选连续满足「快 20%」的轮数
}

// newPathSelector 造一个选路器；clock 为空时退化成 time.Now。
func newPathSelector(clock func() time.Time) *pathSelector {
	if clock == nil {
		clock = time.Now
	}
	return &pathSelector{
		clock: clock,
		paths: make(map[pathKey]*pathState),
	}
}

// Observe 记一次探测结果。At 用注入的 clock 打，调用方不用管时间。
func (s *pathSelector) Observe(key pathKey, rtt time.Duration, ok bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	st := s.paths[key]
	if st == nil {
		st = &pathState{}
		s.paths[key] = st
		s.order = append(s.order, key)
	}
	st.add(pathSample{At: s.clock(), RTT: rtt, OK: ok})
}

// Best 返回当前 RTT 最低的可用路径；样本不够、连续失败或都过期时返回 false。
// 同 RTT 时按首次出现顺序取，保证不来回抖。
func (s *pathSelector) Best() (pathKey, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.clock()
	var best pathKey
	var bestRTT time.Duration
	found := false
	for _, key := range s.order {
		st := s.paths[key]
		rtt, ok := st.medianRTT(now)
		if !ok || st.failStreak(now) >= pathFailLimit {
			continue
		}
		if !found || rtt < bestRTT {
			best, bestRTT, found = key, rtt, true
		}
	}
	return best, found
}

// ShouldSwitch 判断该不该从 current 切到别的路径，now 是调用方喂进来的时钟读数。
// 当前路径连续失败到 pathFailLimit 次，立刻让给最好的替代路径；否则要求替代路径
// RTT 至少快 20%，并且连续 pathSwitchRounds 轮都成立才切。
func (s *pathSelector) ShouldSwitch(current pathKey, now time.Time) (pathKey, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.last != current {
		// 当前路径换过就重新计数，避免刚切完又被另一条路抢回去。
		s.last = current
		s.candidate = pathKey{}
		s.streak = 0
	}

	cur := s.paths[current]
	curDead := cur == nil || len(cur.recent(now)) == 0 || cur.failStreak(now) >= pathFailLimit

	best, bestRTT, found := s.bestOther(current, now)
	if curDead {
		if found {
			return best, true
		}
		return pathKey{}, false
	}
	if !found {
		s.resetStreak()
		return pathKey{}, false
	}

	curRTT, ok := cur.medianRTT(now)
	if !ok {
		s.resetStreak()
		return pathKey{}, false
	}
	// 至少快 20%：bestRTT*5 <= curRTT*4。
	if bestRTT*5 > curRTT*4 {
		s.resetStreak()
		return pathKey{}, false
	}
	if s.candidate == best {
		s.streak++
	} else {
		s.candidate, s.streak = best, 1
	}
	if s.streak >= pathSwitchRounds {
		s.resetStreak()
		return best, true
	}
	return pathKey{}, false
}

// bestOther 找除 exclude 之外 RTT 最低的可用路径。
func (s *pathSelector) bestOther(exclude pathKey, now time.Time) (pathKey, time.Duration, bool) {
	var best pathKey
	var bestRTT time.Duration
	found := false
	for _, key := range s.order {
		if key == exclude {
			continue
		}
		st := s.paths[key]
		if st.failStreak(now) >= pathFailLimit {
			continue
		}
		rtt, ok := st.medianRTT(now)
		if !ok {
			continue
		}
		if !found || rtt < bestRTT {
			best, bestRTT, found = key, rtt, true
		}
	}
	return best, bestRTT, found
}

// resetStreak 清掉切换计数器。
func (s *pathSelector) resetStreak() {
	s.candidate = pathKey{}
	s.streak = 0
}

// Snapshot 返回一份新分配的只读快照，改它不会动到内部状态。
// 只带地址和通路类型，不含任何密钥材料。
func (s *pathSelector) Snapshot() []pathStat {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.clock()
	out := make([]pathStat, 0, len(s.order))
	for _, key := range s.order {
		st := s.paths[key]
		recent := st.recent(now)
		rtt, _ := st.medianRTT(now)
		fail := st.failStreak(now)
		out = append(out, pathStat{
			Key:      key,
			RTT:      rtt,
			Samples:  len(recent),
			Failures: fail,
			Last:     st.lastAt(),
			Healthy:  len(recent) >= pathMinSamples && fail < pathFailLimit,
		})
	}
	return out
}
