// 客户端 TCP 打洞通路的单元测试：并发拨号胜出、取消、分帧、TLS 1.3 PSK 双向认证。
//
// 全部用本地 net.Pipe 和注入的拨号器，不需要外网、不需要真对端。握手和分帧跑的是真实
// crypto/tls，验的是「两端同一把 PSK 才能互发帧、明文不外泄」这条传输层契约。
// 接不接 WireGuard 不在这里验，那是调用方的事。

package p2p

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/netip"
	"sync"
	"testing"
	"time"
)

// withTCPPathDial 临时替换拨号器，用例结束自动还原。
func withTCPPathDial(t *testing.T, fn tcpDialFunc) {
	t.Helper()
	old := tcpDial
	tcpDial = fn
	t.Cleanup(func() { tcpDial = old })
}

// tcpSniffConn 记录写出去的字节，用来证明 TLS 之上没有明文。
type tcpSniffConn struct {
	net.Conn
	mu   *sync.Mutex
	seen *bytes.Buffer
}

func (c *tcpSniffConn) Write(p []byte) (int, error) {
	c.mu.Lock()
	_, _ = c.seen.Write(p)
	c.mu.Unlock()
	return c.Conn.Write(p)
}

func TestTCPPathSimultaneousOpenConcurrentWinner(t *testing.T) {
	winnerLocal, winnerRemote := net.Pipe()
	defer winnerRemote.Close()
	slowLocal, slowRemote := net.Pipe()
	defer slowRemote.Close()

	winnerAddr := netip.MustParseAddrPort("10.0.0.1:1234")
	slowAddr := netip.MustParseAddrPort("10.0.0.2:1234")
	started := make(chan struct{}, 1)

	withTCPPathDial(t, func(ctx context.Context, localPort int, addr netip.AddrPort) (net.Conn, error) {
		if localPort != 1234 {
			t.Errorf("本地端口传错了：%d", localPort)
		}
		if addr == winnerAddr {
			return winnerLocal, nil
		}
		select {
		case started <- struct{}{}:
		default:
		}
		<-ctx.Done() // 慢候选等被叫停，然后才交出连接
		return slowLocal, nil
	})

	got, err := tcpSimultaneousOpen(context.Background(), 1234, []netip.AddrPort{slowAddr, winnerAddr})
	if err != nil {
		t.Fatalf("并发打洞失败：%v", err)
	}
	if got != winnerLocal {
		t.Fatalf("胜出连接不对：拿到 %p，期望 %p", got, winnerLocal)
	}
	defer got.Close()

	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("慢候选根本没启动")
	}
	_ = slowRemote.SetReadDeadline(time.Now().Add(time.Second))
	buf := make([]byte, 1)
	if _, err := slowRemote.Read(buf); err != io.EOF {
		t.Fatalf("输家的连接没被收掉：%v", err)
	}
}

func TestTCPPathSimultaneousOpenCancel(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	withTCPPathDial(t, func(ctx context.Context, _ int, _ netip.AddrPort) (net.Conn, error) {
		<-ctx.Done()
		return nil, ctx.Err()
	})

	_, err := tcpSimultaneousOpen(ctx, 1234, []netip.AddrPort{netip.MustParseAddrPort("127.0.0.1:1")})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("ctx 取消后错误不对：%v", err)
	}
}

func TestTCPPathFramerRoundTrip(t *testing.T) {
	a, b := net.Pipe()
	defer a.Close()
	defer b.Close()
	fa, fb := newTCPFramer(a), newTCPFramer(b)

	payload := []byte("客户端 TCP 打洞：帧往返")
	errCh := make(chan error, 2)
	go func() { errCh <- fb.WriteFrame(payload) }()
	got, err := fa.ReadFrame()
	if err != nil {
		t.Fatalf("读帧失败：%v", err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatalf("帧内容不对：%q", got)
	}
	if err := <-errCh; err != nil {
		t.Fatalf("写帧失败：%v", err)
	}

	back := []byte("ack")
	go func() { errCh <- fa.WriteFrame(back) }()
	got, err = fb.ReadFrame()
	if err != nil {
		t.Fatalf("反向读帧失败：%v", err)
	}
	if !bytes.Equal(got, back) {
		t.Fatalf("反向帧内容不对：%q", got)
	}
	if err := <-errCh; err != nil {
		t.Fatalf("反向写帧失败：%v", err)
	}
}

func TestTCPPathFramerRejectOversize(t *testing.T) {
	a, b := net.Pipe()
	defer a.Close()
	defer b.Close()
	fa := newTCPFramer(a)

	if err := fa.WriteFrame(make([]byte, tcpMaxFrame+1)); !errors.Is(err, errTCPFrameTooLarge) {
		t.Fatalf("超长帧没被拒绝：%v", err)
	}

	var header [4]byte
	binary.BigEndian.PutUint32(header[:], tcpMaxFrame+1)
	go func() { _, _ = b.Write(header[:]) }()
	if _, err := fa.ReadFrame(); !errors.Is(err, errTCPFrameMalformed) {
		t.Fatalf("畸形长度没被拒绝：%v", err)
	}
}

func TestTCPPathFramerMaxBoundary(t *testing.T) {
	a, b := net.Pipe()
	defer a.Close()
	defer b.Close()
	payload := bytes.Repeat([]byte{0xab}, tcpMaxFrame)
	errCh := make(chan error, 1)
	go func() { errCh <- newTCPFramer(a).WriteFrame(payload) }()

	got, err := newTCPFramer(b).ReadFrame()
	if err != nil {
		t.Fatalf("读 64KiB 帧失败：%v", err)
	}
	if !bytes.Equal(got, payload) {
		t.Fatal("64KiB 帧内容不一致")
	}
	if err := <-errCh; err != nil {
		t.Fatalf("写 64KiB 帧失败：%v", err)
	}
}

func TestTCPPathTLSPskBothEnds(t *testing.T) {
	psk := bytes.Repeat([]byte{0x5a}, 32)
	clientRaw, serverRaw := net.Pipe()
	defer clientRaw.Close()
	defer serverRaw.Close()
	var mu sync.Mutex
	var clientSeen, serverSeen bytes.Buffer
	clientSniff := &tcpSniffConn{Conn: clientRaw, mu: &mu, seen: &clientSeen}
	serverSniff := &tcpSniffConn{Conn: serverRaw, mu: &mu, seen: &serverSeen}

	type result struct {
		conn net.Conn
		err  error
	}
	serverCh := make(chan result, 1)
	go func() {
		conn, err := newTLSConn(serverSniff, psk, true)
		serverCh <- result{conn, err}
	}()

	client, err := newTLSConn(clientSniff, psk, false)
	if err != nil {
		t.Fatalf("客户端握手失败：%v", err)
	}
	sr := <-serverCh
	if sr.err != nil {
		t.Fatalf("服务端握手失败：%v", sr.err)
	}
	server := sr.conn

	secret := []byte("这是一段不能出现在明文里的载荷")
	errCh := make(chan error, 1)
	go func() { errCh <- newTCPFramer(server).WriteFrame(secret) }()
	got, err := newTCPFramer(client).ReadFrame()
	if err != nil {
		t.Fatalf("加密链路上读帧失败：%v", err)
	}
	if !bytes.Equal(got, secret) {
		t.Fatalf("加密链路上的帧内容不对：%q", got)
	}
	if err := <-errCh; err != nil {
		t.Fatalf("加密链路上写帧失败：%v", err)
	}

	mu.Lock()
	clientLeak := bytes.Contains(clientSeen.Bytes(), secret)
	serverLeak := bytes.Contains(serverSeen.Bytes(), secret)
	mu.Unlock()
	if clientLeak || serverLeak {
		t.Fatal("TLS 链路上看到了明文")
	}
}

func TestTCPPathTLSPskMismatch(t *testing.T) {
	oldTimeout := tcpTLSHandshakeTimeout
	tcpTLSHandshakeTimeout = 300 * time.Millisecond // net.Pipe 上告警写会被对端阻塞，别等满默认超时
	t.Cleanup(func() { tcpTLSHandshakeTimeout = oldTimeout })

	a, b := net.Pipe()
	defer a.Close()
	defer b.Close()

	type result struct {
		conn net.Conn
		err  error
	}
	serverCh := make(chan result, 1)
	go func() {
		conn, err := newTLSConn(b, bytes.Repeat([]byte{0x11}, 32), true)
		serverCh <- result{conn, err}
	}()

	_, clientErr := newTLSConn(a, bytes.Repeat([]byte{0x22}, 32), false)
	_ = a.Close() // 客户端一失败就断开，服务端不用等满握手超时
	sr := <-serverCh
	if clientErr == nil && sr.err == nil {
		t.Fatal("PSK 不匹配却两端都握手成功")
	}
}

func TestTCPPathInjectedDialerFails(t *testing.T) {
	boom := errors.New("注入的拨号器失败")
	withTCPPathDial(t, func(context.Context, int, netip.AddrPort) (net.Conn, error) {
		return nil, boom
	})

	_, err := tcpSimultaneousOpen(context.Background(), 1234, []netip.AddrPort{
		netip.MustParseAddrPort("127.0.0.1:1"),
	})
	if !errors.Is(err, boom) {
		t.Fatalf("注入的拨号错误没传出来：%v", err)
	}
}
