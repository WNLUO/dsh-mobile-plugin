// 设备侧反向桥：Tailcat 全双工 net.Conn 上跑 yamux.Server（偶数流），
// 把手机开出的每条逻辑流固定转发到本机 127.0.0.1:<LocalPort>。
// 落点只由配置给出，绝不接受对端指定主机或端口；FIN 半关双向传播。

package reverse

import (
	"context"
	"errors"
	"io"
	"net"
	"strconv"
	"sync"
	"time"

	"github.com/hashicorp/yamux"
)

const (
	acceptBacklog          = 64
	interactiveMaxStreams  = 16
	bulkMaxStreams         = 4
	maxStreamWindowSize    = 256 * 1024
	keepAliveInterval      = 30 * time.Second
	connectionWriteTimeout = 15 * time.Second
	streamOpenTimeout      = 25 * time.Second
	streamCloseTimeout     = 5 * time.Minute
	responseHeaderTimeout  = 30 * time.Second
	localDialTimeout       = 10 * time.Second
	keepAliveIdleMin       = 2 * time.Minute
	keepAliveIdleMax       = 5 * time.Minute

	roleInteractive = "interactive"
	roleBulk        = "bulk"
)

type localDialer func(ctx context.Context, localPort int) (net.Conn, error)

// loopbackAddr 是唯一的目标地址构造：字面量 127.0.0.1 + 配置端口，绝不含对端输入。
func loopbackAddr(localPort int) string {
	return net.JoinHostPort("127.0.0.1", strconv.Itoa(localPort))
}

// dialLoopback 是唯一的生产落点。
func dialLoopback(ctx context.Context, localPort int) (net.Conn, error) {
	if localPort < 1 || localPort > 65535 {
		return nil, errors.New(errInvalidLocalPort)
	}
	return (&net.Dialer{}).DialContext(ctx, "tcp", loopbackAddr(localPort))
}

// yamuxConfig 按契约 §1 固定全部参数；设备侧必须是 Server（手机为 Client）。
func yamuxConfig() *yamux.Config {
	cfg := yamux.DefaultConfig()
	cfg.AcceptBacklog = acceptBacklog
	cfg.EnableKeepAlive = true
	cfg.KeepAliveInterval = keepAliveInterval
	cfg.ConnectionWriteTimeout = connectionWriteTimeout
	cfg.MaxStreamWindowSize = maxStreamWindowSize
	cfg.StreamOpenTimeout = streamOpenTimeout
	cfg.StreamCloseTimeout = streamCloseTimeout
	cfg.LogOutput = io.Discard
	cfg.Logger = nil
	return cfg
}

type bridgeSession struct {
	role           string
	maxStreams     int
	session        *yamux.Session
	conn           net.Conn
	ctx            context.Context
	cancel         context.CancelFunc
	dialLocal      localDialer
	localPort      int
	headerTimeout  time.Duration
	idleTimeoutFor func(uint32) time.Duration

	mu        sync.Mutex
	active    int
	closed    bool
	wg        sync.WaitGroup
	closeOnce sync.Once
}

func newBridgeSession(role string, maxStreams int, conn net.Conn, parent context.Context, cfg Config, m *Manager) (*bridgeSession, error) {
	session, err := yamux.Server(conn, yamuxConfig())
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithCancel(parent)
	b := &bridgeSession{
		role:           role,
		maxStreams:     maxStreams,
		session:        session,
		conn:           conn,
		ctx:            ctx,
		cancel:         cancel,
		dialLocal:      m.dialLocal,
		localPort:      cfg.LocalPort,
		headerTimeout:  m.responseHeaderTimeout,
		idleTimeoutFor: m.idleTimeoutFor,
	}
	b.wg.Add(1)
	go b.acceptLoop()
	return b, nil
}

func (b *bridgeSession) acceptLoop() {
	defer b.wg.Done()
	for {
		stream, err := b.session.AcceptStreamWithContext(b.ctx)
		if err != nil {
			return
		}
		if !b.acquire() {
			// 会话级 NumStreams 硬闸或活跃流已满：直接 FIN 拒绝，不拨本机。
			b.reject(stream)
			continue
		}
		go func(st *yamux.Stream) {
			defer b.wg.Done()
			defer b.release()
			b.serveStream(st)
		}(stream)
	}
}

// acquire 同时守住自身活跃流计数与 yamux NumStreams；wg.Add 在锁内完成，
// 保证与 close 的 wg.Wait 有确定的先后顺序。
func (b *bridgeSession) acquire() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.closed || b.active >= b.maxStreams || b.session.NumStreams() > b.maxStreams {
		return false
	}
	b.active++
	b.wg.Add(1)
	return true
}

func (b *bridgeSession) release() {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.active > 0 {
		b.active--
	}
}

// reject 发 FIN 并排空对端余下字节，待双方结束立即让 yamux 从 NumStreams 移除该流。
func (b *bridgeSession) reject(stream *yamux.Stream) {
	_ = stream.Close()
	b.wg.Add(1)
	go func() {
		defer b.wg.Done()
		_, _ = io.Copy(io.Discard, stream)
		_ = stream.Close()
	}()
}

func (b *bridgeSession) close() {
	b.closeOnce.Do(func() {
		b.mu.Lock()
		b.closed = true
		b.mu.Unlock()
		b.cancel()
		if b.session != nil {
			// 旧 session GoAway()+Close()，防双活；GoAway 有界等待，不卡住 Stop。
			done := make(chan struct{})
			go func() {
				defer close(done)
				_ = b.session.GoAway()
			}()
			select {
			case <-done:
			case <-time.After(100 * time.Millisecond):
			}
			_ = b.session.Close()
		}
		if b.conn != nil {
			_ = b.conn.Close()
		}
		b.wg.Wait()
	})
}

// serveStream 把一条 yamux 流接到 127.0.0.1:<LocalPort>：
// 活跃 SSE/WS/上传不设读写超时；新流等首字节（响应头）30s；
// 空闲 keep-alive 流 2–5min 主动关；两侧 EOF 各自只传播 FIN。
func (b *bridgeSession) serveStream(stream *yamux.Stream) {
	defer func() {
		_ = stream.Close()
	}()

	dialCtx, cancelDial := context.WithTimeout(b.ctx, localDialTimeout)
	local, err := b.dialLocal(dialCtx, b.localPort)
	cancelDial()
	if err != nil {
		return
	}
	defer func() {
		_ = local.Close()
	}()

	idle := b.idleTimeoutFor(stream.StreamID())
	if idle <= 0 {
		idle = keepAliveIdleMin
	}
	var idleOnce sync.Once
	idleTimer := time.AfterFunc(idle, func() {
		idleOnce.Do(func() {
			_ = stream.Close()
			_ = local.Close()
		})
	})
	defer idleTimer.Stop()

	// 新流等响应头 30s 改为「首响应字节前的静默超时」：上传请求体持续到达时
	// 由 touch 重置读截止，避免公共 DERP 慢速大上传被误杀；首响应字节到达即永久清零。
	var headerMu sync.Mutex
	responseStarted := false
	resetHeaderDeadline := func() {
		if b.headerTimeout <= 0 {
			return
		}
		headerMu.Lock()
		defer headerMu.Unlock()
		if responseStarted {
			return
		}
		_ = local.SetReadDeadline(time.Now().Add(b.headerTimeout))
	}
	touch := func() {
		idleTimer.Reset(idle)
		resetHeaderDeadline()
	}
	resetHeaderDeadline()
	firstByte := &firstByteReader{
		r: local,
		onFirst: func() {
			headerMu.Lock()
			defer headerMu.Unlock()
			responseStarted = true
			_ = local.SetReadDeadline(time.Time{})
		},
	}

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		copyAndFIN(local, stream, touch)
	}()
	go func() {
		defer wg.Done()
		copyAndFIN(stream, firstByte, touch)
	}()
	wg.Wait()
}

type halfCloseWriter interface {
	CloseWrite() error
}

// copyAndFIN 在 EOF 后只传播半关：本机 TCP 用 CloseWrite，yamux Stream 的 Close 即 FIN。
func copyAndFIN(dst io.Writer, src io.Reader, onData func()) {
	_, _ = io.Copy(dst, &touchReader{r: src, onData: onData})
	if c, ok := dst.(halfCloseWriter); ok {
		_ = c.CloseWrite()
		return
	}
	if c, ok := dst.(io.Closer); ok {
		_ = c.Close()
	}
}

type touchReader struct {
	r      io.Reader
	onData func()
}

func (t *touchReader) Read(p []byte) (int, error) {
	n, err := t.r.Read(p)
	if n > 0 && t.onData != nil {
		t.onData()
	}
	return n, err
}

type firstByteReader struct {
	r       io.Reader
	onFirst func()
	once    sync.Once
}

func (f *firstByteReader) Read(p []byte) (int, error) {
	n, err := f.r.Read(p)
	if n > 0 {
		f.once.Do(f.onFirst)
	}
	return n, err
}
