// 反向桥核心守卫：半关传播、流上限与角色、Epoch 重建、#159 自愈、Stop 清理。
// 全部走内存假体，不连真实网络。

package reverse

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"sync/atomic"
	"testing"
	"time"

	"dshmobile.local/tailcat-host/region"
	"github.com/tailscale/tailcat"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/types/key"
)

func TestYamuxConfigAndRoleReversal(t *testing.T) {
	cfg := yamuxConfig()
	if cfg.AcceptBacklog != 64 || cfg.MaxStreamWindowSize != 256*1024 ||
		!cfg.EnableKeepAlive || cfg.KeepAliveInterval != 30*time.Second ||
		cfg.ConnectionWriteTimeout != 15*time.Second || cfg.StreamOpenTimeout != 25*time.Second ||
		cfg.StreamCloseTimeout != 5*time.Minute || cfg.LogOutput != io.Discard {
		t.Fatalf("yamux 参数与契约 §1 不一致：%+v", cfg)
	}

	h := newHarness(t, testConfig(), nil)
	st, err := h.m.Start(h.cfg)
	if err != nil || st.State != stateConnected || st.Sessions != 2 {
		t.Fatalf("Start = %+v, %v", st, err)
	}
	// 手机侧 Client 开奇数流；设备侧 Server 开偶数流，角色写反会流 ID 碰撞。
	phoneStream, err := h.phone(0).OpenStream()
	if err != nil {
		t.Fatal(err)
	}
	defer phoneStream.Close()
	if phoneStream.StreamID()%2 != 1 {
		t.Fatalf("手机侧流 ID 应为奇数，实际 %d", phoneStream.StreamID())
	}
	h.m.mu.Lock()
	inst := h.m.inst
	h.m.mu.Unlock()
	deviceStream, err := inst.sessions[0].session.OpenStream()
	if err != nil {
		t.Fatal(err)
	}
	defer deviceStream.Close()
	if deviceStream.StreamID()%2 != 0 {
		t.Fatalf("设备侧流 ID 应为偶数，实际 %d", deviceStream.StreamID())
	}
	// 拨入的端口必须固定为手机 Server 虚拟口，且两个 session 各拨一次。
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.remotePorts) != 2 || h.remotePorts[0] != h.cfg.RemotePort || h.remotePorts[1] != h.cfg.RemotePort {
		t.Fatalf("DialTCPPort 端口不对：%v，想要两次 %d", h.remotePorts, h.cfg.RemotePort)
	}
}

func TestBridgeHalfClosePropagation(t *testing.T) {
	h := newHarness(t, testConfig(), nil)
	if _, err := h.m.Start(h.cfg); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(3 * time.Second)

	// A：本机侧先 FIN（本地响应结束）→ 手机读到 EOF，但手机仍可继续上行。
	ps, err := h.phone(0).Open()
	if err != nil {
		t.Fatal(err)
	}
	_ = ps.SetDeadline(deadline)
	backend := h.waitLocalPeer(t, 0).(*memConn)
	_ = backend.SetDeadline(deadline)
	if _, err := ps.Write([]byte("body")); err != nil {
		t.Fatal(err)
	}
	readExact(t, backend, "body")
	if _, err := backend.Write([]byte("resp")); err != nil {
		t.Fatal(err)
	}
	_ = backend.CloseWrite()
	readExact(t, ps, "resp")
	readEOF(t, ps)
	if _, err := ps.Write([]byte("tail")); err != nil {
		t.Fatalf("本机 FIN 后手机应能继续写: %v", err)
	}
	readExact(t, backend, "tail")
	_ = ps.Close()
	readEOF(t, backend)

	// B：手机侧先 FIN（上行结束）→ 本机读到 EOF，但本机仍可继续下行。
	ps2, err := h.phone(0).Open()
	if err != nil {
		t.Fatal(err)
	}
	_ = ps2.SetDeadline(deadline)
	backend2 := h.waitLocalPeer(t, 1).(*memConn)
	_ = backend2.SetDeadline(deadline)
	if _, err := ps2.Write([]byte("req2")); err != nil {
		t.Fatal(err)
	}
	_ = ps2.Close()
	readExact(t, backend2, "req2")
	readEOF(t, backend2)
	if _, err := backend2.Write([]byte("resp2")); err != nil {
		t.Fatalf("手机 FIN 后本机应能继续写: %v", err)
	}
	_ = backend2.CloseWrite()
	readExact(t, ps2, "resp2")
	readEOF(t, ps2)
}

func TestStreamLimitsAndNumStreamsGate(t *testing.T) {
	h := newHarness(t, testConfig(), nil)
	if _, err := h.m.Start(h.cfg); err != nil {
		t.Fatal(err)
	}
	for sess, limit := range []int{interactiveMaxStreams, bulkMaxStreams} {
		for i := 0; i <= limit; i++ {
			stream, err := h.phone(sess).Open()
			if err != nil {
				t.Fatalf("session %d 开第 %d 条流失败: %v", sess, i, err)
			}
			_ = stream.SetDeadline(time.Now().Add(2 * time.Second))
			if _, err := stream.Write([]byte("x")); err != nil {
				t.Fatal(err)
			}
			if i < limit {
				index := sess*interactiveMaxStreams + i
				back := h.waitLocalPeer(t, index).(*memConn)
				_ = back.SetDeadline(time.Now().Add(2 * time.Second))
				readExact(t, back, "x")
			} else {
				// 超额流被会话级 NumStreams 硬闸直接 FIN，不拨本机。
				buf := make([]byte, 8)
				_, err := stream.Read(buf)
				if err != io.EOF {
					t.Fatalf("session %d 第 %d 条超额流应被 FIN 拒绝，实际读 err=%v", sess, i, err)
				}
				_ = stream.Close()
				h.m.mu.Lock()
				inst := h.m.inst
				h.m.mu.Unlock()
				waitUntil(t, 2*time.Second, func() bool {
					return inst.sessions[sess].session.NumStreams() <= limit
				}, "被拒流未从 NumStreams 回收")
			}
		}
	}
	wantDials := interactiveMaxStreams + bulkMaxStreams
	if got := h.dialCount(); got != wantDials {
		t.Fatalf("本机 Dial 次数 %d，超额流不应触发拨号，期望 %d", got, wantDials)
	}
	st := h.m.GetStatus()
	if st.Sessions != 2 || st.Streams > wantDials {
		t.Fatalf("状态不对：%+v", st)
	}
}

func TestEpochChangeRebuildsClient(t *testing.T) {
	h := newHarness(t, testConfig(), nil)
	st, err := h.m.Start(h.cfg)
	if err != nil || st.Epoch != "epoch-1" || st.Sessions != 2 {
		t.Fatalf("首次 Start = %+v, %v", st, err)
	}
	if h.created.Load() != 1 {
		t.Fatalf("首次应创建 1 个 Client，实际 %d", h.created.Load())
	}
	st, err = h.m.Start(h.cfg)
	if err != nil || st.Epoch != "epoch-1" {
		t.Fatalf("同 Epoch Start 应幂等：%+v, %v", st, err)
	}
	if h.created.Load() != 1 || h.closed.Load() != 0 {
		t.Fatalf("同 Epoch 不应重建：created=%d closed=%d", h.created.Load(), h.closed.Load())
	}

	next := h.cfg
	next.Epoch = "epoch-2"
	st, err = h.m.Start(next)
	if err != nil || st.Epoch != "epoch-2" || st.Sessions != 2 {
		t.Fatalf("Epoch 变化 Start = %+v, %v", st, err)
	}
	if h.created.Load() != 2 || h.closed.Load() != 1 {
		t.Fatalf("Epoch 变化应停旧建新：created=%d closed=%d", h.created.Load(), h.closed.Load())
	}
	if st, err := h.m.StatusJSON(); err != nil || string(st) == "" {
		t.Fatalf("StatusJSON 失败: %v", err)
	} else {
		var decoded Status
		if err := json.Unmarshal(st, &decoded); err != nil || decoded.Epoch != "epoch-2" {
			t.Fatalf("StatusJSON 内容不对: %s", st)
		}
	}
}

func TestProbeFailureRebuildsClient(t *testing.T) {
	var failPing atomic.Bool
	var relay atomic.Bool
	h := newHarness(t, testConfig(), func(gen int) *fakeClient {
		return &fakeClient{
			ping: func(context.Context) (tailcat.PingResult, error) {
				if gen == 0 && failPing.Load() {
					return tailcat.PingResult{}, errors.New("meow-lost")
				}
				return tailcat.PingResult{}, nil
			},
			discoPing: func(context.Context) (*ipnstate.PingResult, error) {
				if gen == 0 && failPing.Load() {
					return nil, errors.New("meow-lost")
				}
				if relay.Load() {
					return &ipnstate.PingResult{DERPRegionCode: "hk"}, nil
				}
				return &ipnstate.PingResult{Endpoint: "203.0.113.9:41520"}, nil
			},
		}
	})
	st, err := h.m.Start(h.cfg)
	if err != nil || st.Path != pathDirect || st.Relay != "" {
		t.Fatalf("首次启动应为 direct：%+v, %v", st, err)
	}
	failPing.Store(true)
	relay.Store(true)

	st, err = h.m.Probe()
	if err == nil || st.State != stateRetrying || h.created.Load() != 1 {
		t.Fatalf("第一次探活失败应只记失败：%+v, %v, created=%d", st, err, h.created.Load())
	}
	st, err = h.m.Probe()
	if err != nil || st.State != stateConnected || st.Path != pathRelay || st.Relay != "hk" {
		t.Fatalf("连续失败应重建并自愈：%+v, %v", st, err)
	}
	if h.created.Load() != 2 || h.closed.Load() != 1 {
		t.Fatalf("应停旧 Client 并新建 Client 强制重新 meow：created=%d closed=%d", h.created.Load(), h.closed.Load())
	}

	// yamux keepalive 失败也必须让 Probe 报错。
	_ = h.phone(1).Close()
	if _, err := h.m.Probe(); err == nil {
		t.Fatal("批量 yamux session 已断，Probe 应报错")
	}
}

func TestStopCleanup(t *testing.T) {
	h := newHarness(t, testConfig(), nil)
	if _, err := h.m.Start(h.cfg); err != nil {
		t.Fatal(err)
	}
	stream, err := h.phone(0).Open()
	if err != nil {
		t.Fatal(err)
	}
	_ = stream.SetDeadline(time.Now().Add(2 * time.Second))
	backend := h.waitLocalPeer(t, 0).(*memConn)
	_ = backend.SetDeadline(time.Now().Add(2 * time.Second))
	if _, err := stream.Write([]byte("alive")); err != nil {
		t.Fatal(err)
	}
	readExact(t, backend, "alive")

	if err := h.m.Stop(); err != nil {
		t.Fatal(err)
	}
	st := h.m.GetStatus()
	if st.State != stateStopped || st.Path != pathUnknown || st.Sessions != 0 || st.Streams != 0 || st.Epoch != "" {
		t.Fatalf("Stop 后状态未清零：%+v", st)
	}
	if h.created.Load() != 1 || h.closed.Load() != 1 {
		t.Fatalf("Stop 应关掉 Client：created=%d closed=%d", h.created.Load(), h.closed.Load())
	}
	if _, err := backend.Read(make([]byte, 8)); err != io.EOF {
		t.Fatalf("Stop 应切断活跃本机连接，实际 err=%v", err)
	}
	if err := h.m.Stop(); err != nil {
		t.Fatalf("重复 Stop 应空操作: %v", err)
	}
	// Stop 之后可再次 Start。
	st, err = h.m.Start(h.cfg)
	if err != nil || st.State != stateConnected || st.Sessions != 2 || h.created.Load() != 2 {
		t.Fatalf("Stop 后重启失败：%+v, %v, created=%d", st, err, h.created.Load())
	}
}

func TestConfigValidationAndLoopbackOnly(t *testing.T) {
	m := NewManager()
	var created atomic.Int32
	m.newClient = func(Config) (tailcatConn, error) {
		created.Add(1)
		return &fakeClient{}, nil
	}
	good := testConfig()
	cases := []struct {
		name string
		cfg  Config
		want string
	}{
		{"空地址", func() Config { c := good; c.TailcatAddr = ""; return c }(), errInvalidAddress},
		{"坏地址", func() Config { c := good; c.TailcatAddr = "tc-not-valid"; return c }(), errInvalidAddress},
		{"旧版无 disco 公钥地址", func() Config {
			c := good
			c.TailcatAddr = string((&tailcat.ConnInfo{
				ServerPublic: tailcat.NodePublic{NodePublic: key.NewNode().Public()},
			}).Addr())
			return c
		}(), errInvalidAddress},
		{"无 PSK 地址", func() Config {
			c := good
			c.TailcatAddr = string((&tailcat.ConnInfo{
				ServerPublic:      tailcat.NodePublic{NodePublic: key.NewNode().Public()},
				ServerDiscoPublic: tailcat.DiscoPublic{DiscoPublic: key.NewDisco().Public()},
				Region:            []*tailcfg.DERPRegion{region.BuiltinRegion()},
			}).Addr())
			return c
		}(), errInvalidAddress},
		{"被替换的 DERP 区域", func() Config {
			c := good
			evil := region.BuiltinRegion()
			node := *evil.Nodes[0]
			node.HostName = "evil.example"
			evil.Nodes = []*tailcfg.DERPNode{&node}
			c.TailcatAddr = string((&tailcat.ConnInfo{
				ServerPublic:      tailcat.NodePublic{NodePublic: key.NewNode().Public()},
				ServerDiscoPublic: tailcat.DiscoPublic{DiscoPublic: key.NewDisco().Public()},
				PresharedKey:      tailcat.NewPresharedKey(),
				Region:            []*tailcfg.DERPRegion{evil},
			}).Addr())
			return c
		}(), errInvalidAddress},
		{"坏私钥", func() Config { c := good; c.ClientPrivateKey = "privkey:bad"; return c }(), errInvalidClientKey},
		{"零虚拟口", func() Config { c := good; c.RemotePort = 0; return c }(), errInvalidRemotePort},
		{"零本机口", func() Config { c := good; c.LocalPort = 0; return c }(), errInvalidLocalPort},
		{"超大本机口", func() Config { c := good; c.LocalPort = 65536; return c }(), errInvalidLocalPort},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := m.Start(tc.cfg)
			if err == nil || err.Error() != tc.want {
				t.Fatalf("期望错误 %q，实际 %v", tc.want, err)
			}
		})
	}
	if created.Load() != 0 {
		t.Fatalf("非法配置不许建 Client，实际 %d", created.Load())
	}
	if got := loopbackAddr(good.LocalPort); got != "127.0.0.1:18765" {
		t.Fatalf("落点地址必须是 127.0.0.1:<LocalPort>，实际 %q", got)
	}
	if _, err := dialLoopback(context.Background(), 0); err == nil {
		t.Fatal("非法端口不许拨号")
	}
	if st, err := m.Probe(); err == nil || st.State != stateStopped {
		t.Fatalf("未启动 Probe 应报错：%+v, %v", st, err)
	}
}

func TestResponseHeaderAndIdleTimeouts(t *testing.T) {
	// 30s 等响应头（测试缩短）：新流首字节迟迟不到即关流。
	h := newHarness(t, testConfig(), nil)
	h.m.responseHeaderTimeout = 60 * time.Millisecond
	if _, err := h.m.Start(h.cfg); err != nil {
		t.Fatal(err)
	}
	ps, err := h.phone(0).Open()
	if err != nil {
		t.Fatal(err)
	}
	_ = ps.SetDeadline(time.Now().Add(2 * time.Second))
	readEOF(t, ps)
	_ = h.m.Stop()

	// keep-alive 空闲 2–5min 关流（测试缩短）：有数据时计时器重置，静默后关流。
	h2 := newHarness(t, testConfig(), nil)
	h2.m.responseHeaderTimeout = 0
	h2.m.idleTimeoutFor = func(uint32) time.Duration { return 80 * time.Millisecond }
	if _, err := h2.m.Start(h2.cfg); err != nil {
		t.Fatal(err)
	}
	ps2, err := h2.phone(0).Open()
	if err != nil {
		t.Fatal(err)
	}
	_ = ps2.SetDeadline(time.Now().Add(2 * time.Second))
	_, _ = ps2.Write([]byte("ping"))
	back := h2.waitLocalPeer(t, 0).(*memConn)
	_ = back.SetDeadline(time.Now().Add(2 * time.Second))
	readExact(t, back, "ping")
	readEOF(t, ps2)
}

func TestSlowUploadNotKilledByHeaderTimeout(t *testing.T) {
	h := newHarness(t, testConfig(), nil)
	h.m.responseHeaderTimeout = 80 * time.Millisecond
	h.m.idleTimeoutFor = func(uint32) time.Duration { return 3 * time.Second }
	if _, err := h.m.Start(h.cfg); err != nil {
		t.Fatal(err)
	}
	ps, err := h.phone(0).Open()
	if err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(3 * time.Second)
	_ = ps.SetDeadline(deadline)
	back := h.waitLocalPeer(t, 0).(*memConn)
	_ = back.SetDeadline(deadline)
	// 持续上传请求体超过 headerTimeout（8*20ms=160ms > 80ms），不应被误杀。
	for i := 0; i < 8; i++ {
		if _, err := ps.Write([]byte("u")); err != nil {
			t.Fatalf("第 %d 块上传失败（可能被响应头超时误杀）: %v", i, err)
		}
		readExact(t, back, "u")
		time.Sleep(20 * time.Millisecond)
	}
	// 请求体结束后后端才回响应头，仍应正常送达。
	if _, err := back.Write([]byte("ok")); err != nil {
		t.Fatal(err)
	}
	_ = back.CloseWrite()
	readExact(t, ps, "ok")
	readEOF(t, ps)
}

func TestStartFailEntersRetryingAndRecovers(t *testing.T) {
	var failDial atomic.Bool
	failDial.Store(true)
	h := newHarness(t, testConfig(), func(int) *fakeClient {
		return &fakeClient{
			dial: func(context.Context, uint16) (net.Conn, net.Conn, error) {
				if failDial.Load() {
					return nil, nil, errors.New("dial-failed")
				}
				c1, c2 := net.Pipe()
				return c1, c2, nil
			},
			ping: func(context.Context) (tailcat.PingResult, error) { return tailcat.PingResult{}, nil },
			discoPing: func(context.Context) (*ipnstate.PingResult, error) {
				return &ipnstate.PingResult{Endpoint: "1.2.3.4:5"}, nil
			},
		}
	})
	_, err := h.m.Start(h.cfg)
	if err == nil || err.Error() != errDialFailed {
		t.Fatalf("拨号失败应返回 %q，实际 %v", errDialFailed, err)
	}
	if st := h.m.GetStatus(); st.State != stateRetrying || st.Sessions != 0 {
		t.Fatalf("拨号失败应进入 retrying：%+v", st)
	}
	failDial.Store(false)
	// 让后台重试恢复；这一路 fake dial 不走手机 yamux.Client，仅验证状态恢复。
	waitUntil(t, 2*time.Second, func() bool {
		return h.m.GetStatus().State == stateConnected
	}, "后台重试未恢复 connected")
}
