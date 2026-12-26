// 单测假体：全内存 net.Conn（支持真正的 CloseWrite 半关）、假 Tailcat Client
// 与假本地拨号器；所有测试都不连真实网络。

package reverse

import (
	"context"
	"errors"
	"io"
	"net"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"dshmobile.local/tailcat-host/region"
	"github.com/hashicorp/yamux"
	"github.com/tailscale/tailcat"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/types/key"
)

type memAddr string

func (a memAddr) Network() string { return "mem" }
func (a memAddr) String() string  { return string(a) }

type memConn struct {
	r    *io.PipeReader
	w    *io.PipeWriter
	addr memAddr
	once sync.Once

	mu        sync.Mutex
	readGen   uint64
	readTimer *time.Timer
}

// memPipe 返回一对支持 CloseWrite 半关的全双工内存 net.Conn。
func memPipe() (net.Conn, net.Conn) {
	aToB, bFromA := io.Pipe()
	bToA, aFromB := io.Pipe()
	a := &memConn{
		r: aToB, w: aFromB,
		addr: "device-local",
	}
	b := &memConn{
		r: bToA, w: bFromA,
		addr: "backend",
	}
	return a, b
}

func (c *memConn) Read(p []byte) (int, error)  { return c.r.Read(p) }
func (c *memConn) Write(p []byte) (int, error) { return c.w.Write(p) }
func (c *memConn) CloseWrite() error           { return c.w.Close() }
func (c *memConn) LocalAddr() net.Addr         { return c.addr }
func (c *memConn) RemoteAddr() net.Addr        { return memAddr("peer") }

func (c *memConn) Close() error {
	c.once.Do(func() {
		_ = c.r.Close()
		_ = c.w.Close()
	})
	return nil
}

func (c *memConn) SetDeadline(t time.Time) error {
	return c.SetReadDeadline(t)
}

// SetReadDeadline 用计时器关闭读端来模拟超时；桥只读错误即可结束该流。
func (c *memConn) SetReadDeadline(t time.Time) error {
	c.mu.Lock()
	if c.readTimer != nil {
		c.readTimer.Stop()
		c.readTimer = nil
	}
	c.readGen++
	gen := c.readGen
	c.mu.Unlock()
	if !t.IsZero() {
		timer := time.AfterFunc(time.Until(t), func() {
			c.mu.Lock()
			same := c.readGen == gen
			c.mu.Unlock()
			if same {
				_ = c.r.Close()
			}
		})
		c.mu.Lock()
		c.readTimer = timer
		c.mu.Unlock()
	}
	return nil
}

func (c *memConn) SetWriteDeadline(time.Time) error { return nil }

type fakeClient struct {
	dial      func(context.Context, uint16) (net.Conn, net.Conn, error)
	ping      func(context.Context) (tailcat.PingResult, error)
	discoPing func(context.Context) (*ipnstate.PingResult, error)
	onClose   func()
	once      sync.Once
}

func (f *fakeClient) DialTCPPort(ctx context.Context, port uint16) (net.Conn, error) {
	if f.dial == nil {
		return nil, errors.New("no-dial")
	}
	deviceConn, _, err := f.dial(ctx, port)
	return deviceConn, err
}

func (f *fakeClient) Ping(ctx context.Context) (tailcat.PingResult, error) {
	if f.ping == nil {
		return tailcat.PingResult{}, nil
	}
	return f.ping(ctx)
}

func (f *fakeClient) DiscoPing(ctx context.Context) (*ipnstate.PingResult, error) {
	if f.discoPing == nil {
		return &ipnstate.PingResult{Endpoint: "203.0.113.9:41520"}, nil
	}
	return f.discoPing(ctx)
}

func (f *fakeClient) Close() error {
	f.once.Do(func() {
		if f.onClose != nil {
			f.onClose()
		}
	})
	return nil
}

func testConfig() Config {
	priv, err := key.NewNode().MarshalText()
	if err != nil {
		panic(err)
	}
	return Config{
		TailcatAddr: string((&tailcat.ConnInfo{
			ServerPublic:      tailcat.NodePublic{NodePublic: key.NewNode().Public()},
			ServerDiscoPublic: tailcat.DiscoPublic{DiscoPublic: key.NewDisco().Public()},
			PresharedKey:      tailcat.NewPresharedKey(),
			Region:            []*tailcfg.DERPRegion{region.BuiltinRegion()},
		}).Addr()),
		ClientPrivateKey: string(priv),
		RemotePort:       48941,
		LocalPort:        18765,
		Epoch:            "epoch-1",
	}
}

type harness struct {
	m           *Manager
	cfg         Config
	created     atomic.Int32
	closed      atomic.Int32
	mu          sync.Mutex
	phones      [2]*yamux.Session
	localConns  []net.Conn
	localPorts  []int
	remotePorts []uint16
}

// newHarness 安装假 Client 与假本地拨号器；手机侧 yamux.Client 跑在 net.Pipe 上。
func newHarness(t *testing.T, cfg Config, makeClient func(int) *fakeClient) *harness {
	t.Helper()
	h := &harness{cfg: cfg}
	m := NewManager()
	m.dialTimeout = time.Second
	m.probeTimeout = time.Second
	m.probeFailureLimit = 2
	m.responseHeaderTimeout = 300 * time.Millisecond
	m.idleTimeoutFor = func(uint32) time.Duration { return 2 * time.Second }
	m.retryDelay = func(int) time.Duration { return 5 * time.Millisecond }
	m.newClient = func(Config) (tailcatConn, error) {
		gen := int(h.created.Add(1)) - 1
		if gen > 0 {
			// 新代次 Client 的拨号要登记到新的手机侧 yamux.Session。
			h.mu.Lock()
			for _, old := range h.phones {
				if old != nil {
					_ = old.Close()
				}
			}
			h.phones = [2]*yamux.Session{}
			h.mu.Unlock()
		}
		var client *fakeClient
		if makeClient != nil {
			client = makeClient(gen)
		}
		if client == nil {
			client = &fakeClient{}
		}
		prevClose := client.onClose
		client.onClose = func() {
			h.closed.Add(1)
			if prevClose != nil {
				prevClose()
			}
		}
		prevDial := client.dial
		client.dial = func(ctx context.Context, port uint16) (net.Conn, net.Conn, error) {
			h.mu.Lock()
			h.remotePorts = append(h.remotePorts, port)
			h.mu.Unlock()
			var deviceConn, phoneConn net.Conn
			var err error
			if prevDial != nil {
				deviceConn, phoneConn, err = prevDial(ctx, port)
				if err != nil {
					return nil, nil, err
				}
			} else {
				deviceConn, phoneConn = net.Pipe()
			}
			h.mu.Lock()
			if phoneConn != nil {
				for i := 0; i < len(h.phones); i++ {
					if h.phones[i] == nil {
						s, err := yamux.Client(phoneConn, yamuxConfig())
						if err == nil {
							h.phones[i] = s
						}
						break
					}
				}
			}
			h.mu.Unlock()
			return deviceConn, phoneConn, nil
		}
		return client, nil
	}
	m.dialLocal = func(ctx context.Context, localPort int) (net.Conn, error) {
		deviceConn, backendConn := memPipe()
		h.mu.Lock()
		h.localConns = append(h.localConns, backendConn)
		h.localPorts = append(h.localPorts, localPort)
		h.mu.Unlock()
		return deviceConn, nil
	}
	h.m = m
	t.Cleanup(func() {
		_ = m.Stop()
		h.mu.Lock()
		for _, s := range h.phones {
			if s != nil {
				_ = s.Close()
			}
		}
		for _, c := range h.localConns {
			_ = c.Close()
		}
		h.mu.Unlock()
	})
	return h
}

func (h *harness) phone(i int) *yamux.Session {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.phones[i]
}

func (h *harness) localPeer(i int) net.Conn {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.localConns[i]
}

func (h *harness) waitLocalPeer(t *testing.T, i int) net.Conn {
	t.Helper()
	waitUntil(t, 2*time.Second, func() bool {
		h.mu.Lock()
		defer h.mu.Unlock()
		return len(h.localConns) > i
	}, "等待本机假拨号超时")
	return h.localPeer(i)
}

func (h *harness) dialCount() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.localConns)
}

func waitUntil(t *testing.T, timeout time.Duration, cond func() bool, msg string) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal(msg)
}

func readExact(t *testing.T, r io.Reader, want string) {
	t.Helper()
	buf := make([]byte, len(want))
	if _, err := io.ReadFull(r, buf); err != nil {
		t.Fatalf("读取 %q 失败: %v", want, err)
	}
	if string(buf) != want {
		t.Fatalf("读到 %q，想要 %q", string(buf), want)
	}
}

func readEOF(t *testing.T, r io.Reader) {
	t.Helper()
	buf := make([]byte, 16)
	n, err := r.Read(buf)
	if err != io.EOF || n != 0 {
		t.Fatalf("期望 EOF，实际 n=%d err=%v", n, err)
	}
}
