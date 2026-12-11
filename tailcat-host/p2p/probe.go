// 探针回显：在隧道那块 UDP socket 上直接答一个往返，用来证明「打洞之后双向真的能过」。
//
// 这一步**不碰数据面**：探针不带密钥、不进 WireGuard、不置 `direct`、不延长或缩短健康
// 窗口，也不参与候选选择与路径切换。它回答的只是「同一个 NAT 映射上，我方发出的一个
// 数据报，对方原路发回来能不能到我」，RTT 由发起方自己量。
//
// 2026-12-09：加探针回显（`dsh-p2p-probe:<token>` → `dsh-p2p-ack:<token>`）与每秒 64 个
// 应答的上限。
package p2p

import (
	"bytes"
	"net"
	"net/netip"
	"time"
)

// 探针的字面量。前缀与 `dsh-p2p-hole` / `dsh-p2p-keepalive` 不同，分流器里是精确串比较，
// 三者互不重叠。
const (
	probePrefix    = "dsh-p2p-probe:"
	probeAckPrefix = "dsh-p2p-ack:"
	// probeTokenMax 是 token 的长度上限（1..16 个 [0-9a-f]）。
	probeTokenMax = 16
	// probeRatePerSec 是单条隧道每秒最多回几个应答：超了就丢，防的是回显风暴，
	// 不是密码学意义上的限流。
	probeRatePerSec = 64
)

var (
	probePrefixBytes    = []byte(probePrefix)
	probeAckPrefixBytes = []byte(probeAckPrefix)
)

// probeLimiter 是一条隧道的探针应答预算：以一秒为窗口，窗口内最多 probeRatePerSec 个。
//
// 固定窗口边界上最多可能多放行一个窗口的量，但这个上限的用途只是不让一块 socket 被
// 回显打爆，不需要精确到滑动窗口。零值可用。
type probeLimiter struct {
	window time.Time
	count  int
}

// allow 在「现在」这个时刻扣一个配额；配额用完回 false。
func (l *probeLimiter) allow(now time.Time) bool {
	if l.window.IsZero() || now.Sub(l.window) >= time.Second {
		l.window = now
		l.count = 0
	}
	if l.count >= probeRatePerSec {
		return false
	}
	l.count++
	return true
}

// probeAck 解析 `dsh-p2p-probe:<token>` 并拼出应答；不是探针、或 token 不合法时回 false。
//
// token 只收 1..16 个 [0-9a-f]：长度与字符集都卡死，大写、空串、超长一律当没看见 ——
// 这类包会按原来的路继续走（通常就是交给 WireGuard，然后被它丢掉）。
func probeAck(data []byte) ([]byte, bool) {
	if !bytes.HasPrefix(data, probePrefixBytes) {
		return nil, false
	}
	token := data[len(probePrefixBytes):]
	if len(token) < 1 || len(token) > probeTokenMax {
		return nil, false
	}
	for _, c := range token {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return nil, false
		}
	}
	ack := make([]byte, 0, len(probeAckPrefixBytes)+len(token))
	ack = append(ack, probeAckPrefixBytes...)
	ack = append(ack, token...)
	return ack, true
}

// echoProbe 处理一发数据报：是合法探针就从**同一块 socket**（同一个本地端口，NAT 映射
// 才对得上）回 `dsh-p2p-ack:<token>` 给来源地址，并回 true 表示这发包已被吃掉。
//
// 非探针、格式不对、或被限流时也照常走原逻辑；只有合法探针（无论回没回出去）返回 true。
// 写失败直接吞掉：这是一条旁路的连通性探测，不能因为它把读循环拖住或打崩。
func (t *Tunnel) echoProbe(socket *net.UDPConn, from netip.AddrPort, data []byte) bool {
	ack, ok := probeAck(data)
	if !ok {
		return false
	}
	t.mu.Lock()
	allowed := t.probe.allow(time.Now())
	t.mu.Unlock()
	if !allowed {
		return true
	}
	_, _ = socket.WriteToUDPAddrPort(ack, from)
	return true
}
