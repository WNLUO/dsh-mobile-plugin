// 反向 Server 的 yamux 桥：Tailcat OnTCP 进来的全双工 conn 上跑 yamux.Client
// （手机开逻辑流，奇数 ID），本机 127.0.0.1 每 Accept 一条连接就 session.Open() 一条流。
//
// 设备侧按契约在同一虚拟口顺序拨两次（交互 + 批量），两端各建两个 yamux.Server；
// 手机侧按拨入顺序占「交互」「批量」两个槽位，互不踢掉：交互槽优先承载 APP 请求
// （上限 16 流），满后溢出到批量槽（上限 4 流），避免大上传队头阻塞 SSE/mux WS。
//
// 本机转发的 active 追踪与收尾顺序直接复用 forward.go；Stop 时先关 listener 与全部
// active 连接，再对两条 yamux session 分别 GoAway()+Close()（连带关掉底层 Tailcat conn）。
package dshmobile

import (
	"context"
	"errors"
	"io"
	"net"
	"sync"
	"time"

	"github.com/hashicorp/yamux"
)

const (
	reverseAcceptBacklog   = 64
	reverseMaxStreamWindow = 256 * 1024
	reverseInteractiveMax  = 16
	reverseBulkMax         = 4
	reverseSessionWait     = 50 * time.Millisecond
	reverseSlotCount       = 2
)

var (
	errReverseStopped     = errors.New("reverse-stopped")
	errReverseStreamLimit = errors.New("reverse-stream-limit")
)

// yamuxSession 把 *yamux.Session 收敛成接口，单测可替身，不依赖真实网络。
type yamuxSession interface {
	Open() (net.Conn, error)
	GoAway() error
	Close() error
	CloseChan() <-chan struct{}
	NumStreams() int
}

var newReverseYamuxClient = func(conn io.ReadWriteCloser, cfg *yamux.Config) (yamuxSession, error) {
	return yamux.Client(conn, cfg)
}

// listenReverseLoopback 永远只绑 127.0.0.1，绝不放宽到 0.0.0.0 或系统路由。
var listenReverseLoopback = func() (net.Listener, error) {
	return net.Listen("tcp", "127.0.0.1:0")
}

func reverseYamuxConfig() *yamux.Config {
	return &yamux.Config{
		AcceptBacklog:          reverseAcceptBacklog,
		EnableKeepAlive:        true,
		KeepAliveInterval:      30 * time.Second,
		ConnectionWriteTimeout: 15 * time.Second,
		MaxStreamWindowSize:    reverseMaxStreamWindow,
		StreamOpenTimeout:      25 * time.Second,
		StreamCloseTimeout:     5 * time.Minute,
		LogOutput:              io.Discard,
	}
}

// reverseSlot 是一条 Tailcat conn 上的 yamux session 及其活跃流配额。
type reverseSlot struct {
	session yamuxSession
	streams int
	max     int
}

type reverseBridge struct {
	mu       sync.Mutex
	forward  *forward
	slots    [reverseSlotCount]*reverseSlot
	nextSlot int
	closed   bool
}

func newReverseBridge() (*reverseBridge, error) {
	listener, err := listenReverseLoopback()
	if err != nil {
		return nil, err
	}
	b := &reverseBridge{
		slots: [reverseSlotCount]*reverseSlot{
			{session: nil, max: reverseInteractiveMax},
			{session: nil, max: reverseBulkMax},
		},
	}
	b.forward = startForwardOn(listener, b.open)
	return b, nil
}

func (b *reverseBridge) port() int {
	if b.forward == nil {
		return 0
	}
	return b.forward.port()
}

// onTCP 只认那一个虚拟端口；其余端口回 nil 等于直接 RST。
func (b *reverseBridge) onTCP(virtualPort uint16) func(uint16) func(net.Conn) {
	return func(port uint16) func(net.Conn) {
		if port != virtualPort {
			return nil
		}
		return b.attach
	}
}

// attach 是 OnTCP 的落点：设备拨入的全双工 Tailcat conn 交给 yamux.Client。
// 两条拨入连接分别落在交互/批量槽位，互不踢掉；换网/DERP→直连切换只替换同一槽位的旧 session。
func (b *reverseBridge) attach(conn net.Conn) {
	sess, err := newReverseYamuxClient(conn, reverseYamuxConfig())
	if err != nil {
		_ = conn.Close()
		return
	}
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		_ = sess.GoAway()
		_ = sess.Close()
		return
	}
	slotIndex := b.pickSlotLocked()
	slot := b.slots[slotIndex]
	previous := slot.session
	slot.session = sess
	slot.streams = 0 // 旧 session 的在飞流随旧连接一起失效
	b.mu.Unlock()

	if previous != nil {
		_ = previous.GoAway()
		_ = previous.Close()
	}
	go func() {
		<-sess.CloseChan()
		b.mu.Lock()
		if b.slots[slotIndex].session == sess {
			b.slots[slotIndex].session = nil
			b.slots[slotIndex].streams = 0
		}
		b.mu.Unlock()
	}()
}

// pickSlotLocked 选本次拨入应占的槽位：先填交互、再填批量；两条都在时轮转替换。
func (b *reverseBridge) pickSlotLocked() int {
	if b.slots[0].session == nil {
		b.nextSlot = 1
		return 0
	}
	if b.slots[1].session == nil {
		b.nextSlot = 0
		return 1
	}
	index := b.nextSlot % reverseSlotCount
	b.nextSlot++
	return index
}

// open 给 forward.serve 当拨号器：交互槽优先，满后溢出到批量槽；
// 两条 session 都未就绪或都满时等重连/释放，等待受 forward 的 dialTimeout 约束。
func (b *reverseBridge) open(ctx context.Context) (net.Conn, error) {
	ticker := time.NewTicker(reverseSessionWait)
	defer ticker.Stop()
	for {
		b.mu.Lock()
		if b.closed {
			b.mu.Unlock()
			return nil, errReverseStopped
		}
		slot, sess := b.pickStreamSlotLocked()
		if slot != nil {
			slot.streams++
			b.mu.Unlock()
			stream, err := sess.Open()
			if err != nil {
				b.releaseSlot(slot, sess)
				return nil, err
			}
			// 不包装 CloseWrite：yamux.Stream.Close() 本身就是 FIN 半关。
			return &reverseStream{Conn: stream, release: func() { b.releaseSlot(slot, sess) }}, nil
		}
		b.mu.Unlock()
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-ticker.C:
		}
	}
}

func (b *reverseBridge) pickStreamSlotLocked() (*reverseSlot, yamuxSession) {
	if s0 := b.slots[0]; s0.session != nil && s0.streams < s0.max {
		return s0, s0.session
	}
	if s1 := b.slots[1]; s1.session != nil && s1.streams < s1.max {
		return s1, s1.session
	}
	return nil, nil
}

func (b *reverseBridge) releaseSlot(slot *reverseSlot, sess yamuxSession) {
	b.mu.Lock()
	if slot.session == sess && slot.streams > 0 {
		slot.streams--
	}
	b.mu.Unlock()
}

// reverseStream 在 Close 时归还所属槽位的活跃流计数；sync.Once 保证只归还一次。
type reverseStream struct {
	net.Conn
	once    sync.Once
	release func()
}

func (s *reverseStream) Close() error {
	err := s.Conn.Close()
	s.once.Do(s.release)
	return err
}

func (b *reverseBridge) close() {
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return
	}
	b.closed = true
	var sessions []yamuxSession
	for _, slot := range b.slots {
		if slot.session != nil {
			sessions = append(sessions, slot.session)
			slot.session = nil
			slot.streams = 0
		}
	}
	f := b.forward
	b.mu.Unlock()

	if f != nil {
		f.close()
	}
	for _, sess := range sessions {
		_ = sess.GoAway()
		_ = sess.Close()
	}
}
