// 路径级日志观测：把候选收集、打洞、握手、路径上下线这些节点记成一行一条的 JSON。
//
// 助手的 stdout 只留给事件回执，日志一律走这里（默认 stderr），两条流不能混。
// 每条日志都带固定的六个字段（ts/event/attempt/path/rttMs/reason），其余字段按事件
// 补齐；reason 只接受固定码，调用方塞进来的原始错误串会被换成 unspecified，免得把
// 私钥、公钥或别的敏感内容带进日志 —— 日志结构里根本没有密钥的位置。
//
// 写失败只吞掉错误，不往主流程返回：观测不能把一条本来能用的路径拖垮。
package p2p

import (
	"encoding/json"
	"io"
	"net/netip"
	"os"
	"sync"
	"time"
)

// 事件名：日志与计数器共用这一套词，改了下游解析就得跟着改。
const (
	eventCandidateGathered = "candidate_gathered"
	eventPunchAttempt      = "punch_attempt"
	eventHoleOpen          = "hole_open"
	eventHandshakeOK       = "handshake_ok"
	eventPathUp            = "path_up"
	eventPathDown          = "path_down"
	eventEndpointChanged   = "endpoint_changed"
	eventPathSelected      = "path_selected"
	eventPunchFailed       = "punch_failed"
)

// reason 只允许下面这些固定码；空串落 none，不认识的输入落 unspecified。
const (
	reasonNone         = "none"
	reasonNatBlocked   = "nat-blocked"
	reasonHandshake    = "handshake-failed"
	reasonTimeout      = "timeout"
	reasonClosed       = "closed"
	reasonNoCandidates = "no-candidates"
	reasonInvalid      = "invalid-request"
	reasonUnspecified  = "unspecified"
)

// allEvents 既是计数表的初值，也是合法事件名的全集。
var allEvents = [...]string{
	eventCandidateGathered,
	eventPunchAttempt,
	eventHoleOpen,
	eventHandshakeOK,
	eventPathUp,
	eventPathDown,
	eventEndpointChanged,
	eventPathSelected,
	eventPunchFailed,
}

// p2pLogLine 是一条路径日志。前六个字段永远出现，其余按事件填，保持每行结构一致。
type p2pLogLine struct {
	TS      string `json:"ts"`
	Event   string `json:"event"`
	Attempt int    `json:"attempt"`
	Path    string `json:"path"`
	RTTMs   int64  `json:"rttMs"`
	Reason  string `json:"reason"`
	Kind    string `json:"kind"`
	Addr    string `json:"addr"`
	Count   int    `json:"count"`
	Targets int    `json:"targets"`
	From    string `json:"from"`
	To      string `json:"to"`
}

// p2pLogger 是包内共用的路径日志器。mu 同时护住写入与计数，保证并发下不丢不重。
type p2pLogger struct {
	mu     sync.Mutex
	w      io.Writer
	clock  func() time.Time
	counts map[string]uint64
}

// newP2PLogger 造一个日志器：w 为空走 stderr，clock 为空走系统时间。
func newP2PLogger(w io.Writer, clock func() time.Time) *p2pLogger {
	if w == nil {
		w = os.Stderr
	}
	if clock == nil {
		clock = time.Now
	}
	l := &p2pLogger{w: w, clock: clock, counts: make(map[string]uint64, len(allEvents))}
	for _, event := range allEvents {
		l.counts[event] = 0
	}
	return l
}

// sanitizeReason 只放行固定码：其余一律换成 unspecified，绝不回显调用方给的原串。
func sanitizeReason(reason string) string {
	if reason == "" {
		return reasonNone
	}
	switch reason {
	case reasonNatBlocked, reasonHandshake, reasonTimeout,
		reasonClosed, reasonNoCandidates, reasonInvalid, reasonUnspecified:
		return reason
	default:
		return reasonUnspecified
	}
}

// emit 落一行日志。写失败直接吞掉；计数在写之前加，次数代表「记过几次」而不是「写成功几次」。
func (l *p2pLogger) emit(line p2pLogLine) {
	line.TS = l.clock().Format(time.RFC3339Nano)
	line.Reason = sanitizeReason(line.Reason)
	data, _ := json.Marshal(line)
	data = append(data, '\n')

	l.mu.Lock()
	l.counts[line.Event]++
	_, _ = l.w.Write(data)
	l.mu.Unlock()
}

// CandidateGathered 记一组候选被收集到：kind 是来源（local / stun / …），count 是条数。
func (l *p2pLogger) CandidateGathered(kind string, count int) {
	l.emit(p2pLogLine{Event: eventCandidateGathered, Kind: kind, Count: count})
}

// PunchAttempt 记一轮打洞：attempt 是轮次，targets 是本轮要打的地址数。
func (l *p2pLogger) PunchAttempt(attempt int, targets int) {
	l.emit(p2pLogLine{Event: eventPunchAttempt, Attempt: attempt, Targets: targets})
}

// HoleOpen 记收到对端探测包：洞开了，数据面通没通还要看握手。
func (l *p2pLogger) HoleOpen(addr netip.AddrPort) {
	l.emit(p2pLogLine{Event: eventHoleOpen, Addr: addr.String()})
}

// HandshakeOK 记 WireGuard 握手落定。
func (l *p2pLogger) HandshakeOK() {
	l.emit(p2pLogLine{Event: eventHandshakeOK})
}

// PathUp 记一条路径起来了；addr 按字符串原样落盘。
func (l *p2pLogger) PathUp(kind, addr string, rtt time.Duration) {
	l.emit(p2pLogLine{Event: eventPathUp, Path: kind, Kind: kind, Addr: addr, RTTMs: rtt.Milliseconds()})
}

// PathDown 记一条路径掉了；reason 只接受固定码。
func (l *p2pLogger) PathDown(reason string) {
	l.emit(p2pLogLine{Event: eventPathDown, Reason: reason})
}

// EndpointChanged 记对端地址变了：from / to 按字符串原样落盘。
func (l *p2pLogger) EndpointChanged(from, to string) {
	l.emit(p2pLogLine{Event: eventEndpointChanged, From: from, To: to})
}

// PathSelected 记最终选中的那条路径；addr 按字符串原样落盘。
func (l *p2pLogger) PathSelected(kind, addr string, rtt time.Duration) {
	l.emit(p2pLogLine{Event: eventPathSelected, Path: kind, Kind: kind, Addr: addr, RTTMs: rtt.Milliseconds()})
}

// PunchFailed 记一轮打洞失败；reason 只接受固定码。
func (l *p2pLogger) PunchFailed(reason string) {
	l.emit(p2pLogLine{Event: eventPunchFailed, Reason: reason})
}

// Counters 返回各事件的累计次数。返回的是拷贝，改它不会动到内部计数。
func (l *p2pLogger) Counters() map[string]uint64 {
	l.mu.Lock()
	defer l.mu.Unlock()
	out := make(map[string]uint64, len(l.counts))
	for event, n := range l.counts {
		out[event] = n
	}
	return out
}
