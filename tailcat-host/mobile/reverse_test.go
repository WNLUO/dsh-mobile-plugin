// 反向 Server 的离线单测：假 conn / 假 yamux / 假 Tailcat Server，不连 DERP、不连真网。
package dshmobile

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"strings"
	"sync"
	"testing"
	"time"

	"dshmobile.local/tailcat-host/region"

	"github.com/hashicorp/yamux"
	"github.com/tailscale/tailcat"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/types/key"
)

// ---------- 内存全双工 conn（支持 CloseWrite，便于验半关） ----------

type memAddr string

func (a memAddr) Network() string { return "mem" }
func (a memAddr) String() string  { return string(a) }

type memConn struct {
	r       *io.PipeReader
	w       *io.PipeWriter
	once    sync.Once
	mu      sync.Mutex
	wClosed bool
	closed  bool
}

func memPipe(name string) (*memConn, *memConn) {
	ra, wa := io.Pipe()
	rb, wb := io.Pipe()
	return &memConn{r: ra, w: wb}, &memConn{r: rb, w: wa}
}

func (c *memConn) Read(b []byte) (int, error)       { return c.r.Read(b) }
func (c *memConn) Write(b []byte) (int, error)      { return c.w.Write(b) }
func (c *memConn) LocalAddr() net.Addr              { return memAddr("127.0.0.1:0") }
func (c *memConn) RemoteAddr() net.Addr             { return memAddr("127.0.0.1:0") }
func (c *memConn) SetDeadline(time.Time) error      { return nil }
func (c *memConn) SetReadDeadline(time.Time) error  { return nil }
func (c *memConn) SetWriteDeadline(time.Time) error { return nil }

func (c *memConn) CloseWrite() error {
	c.mu.Lock()
	c.wClosed = true
	c.mu.Unlock()
	return c.w.Close()
}

func (c *memConn) Close() error {
	c.once.Do(func() {
		c.mu.Lock()
		c.closed = true
		c.mu.Unlock()
		_ = c.r.Close()
		_ = c.w.Close()
	})
	return nil
}

func (c *memConn) isClosed() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.closed
}

func readWithTimeout(t *testing.T, conn net.Conn) (string, error) {
	t.Helper()
	type result struct {
		text string
		err  error
	}
	ch := make(chan result, 1)
	go func() {
		buf := make([]byte, 64)
		n, err := conn.Read(buf)
		ch <- result{string(buf[:n]), err}
	}()
	select {
	case got := <-ch:
		return got.text, got.err
	case <-time.After(3 * time.Second):
		t.Fatal("读取超时（半关或转发可能挂住）")
		return "", nil
	}
}

func writeWithTimeout(t *testing.T, conn net.Conn, text string) {
	t.Helper()
	ch := make(chan error, 1)
	go func() {
		_, err := conn.Write([]byte(text))
		ch <- err
	}()
	select {
	case err := <-ch:
		if err != nil {
			t.Fatalf("写入失败：%v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("写入超时（对端未读）")
	}
}

// memPipe 的 io.Pipe 写是同步的，读写要并发起来；先验数据确实穿过了指定 session。
func writeAndReadWithTimeout(t *testing.T, writer, reader net.Conn, text string) string {
	t.Helper()
	written := make(chan error, 1)
	go func() {
		_, err := writer.Write([]byte(text))
		written <- err
	}()
	got, err := readWithTimeout(t, reader)
	if err != nil {
		t.Fatalf("读取 %q 失败：%v", text, err)
	}
	if err := <-written; err != nil {
		t.Fatalf("写入 %q 失败：%v", text, err)
	}
	return got
}

// ---------- 假 listener / 假 yamux ----------

type fakeListener struct {
	conns chan net.Conn
	done  chan struct{}
	once  sync.Once
}

func newFakeListener() *fakeListener {
	return &fakeListener{conns: make(chan net.Conn, 8), done: make(chan struct{})}
}

func (l *fakeListener) Accept() (net.Conn, error) {
	select {
	case c := <-l.conns:
		return c, nil
	case <-l.done:
		return nil, net.ErrClosed
	}
}
func (l *fakeListener) Close() error {
	l.once.Do(func() { close(l.done) })
	return nil
}
func (l *fakeListener) Addr() net.Addr {
	return &net.TCPAddr{IP: net.ParseIP("127.0.0.1"), Port: 49731}
}

type fakeYamuxSession struct {
	mu       sync.Mutex
	opens    int
	streams  []net.Conn
	openFn   func() (net.Conn, error)
	wentAway bool
	closed   bool
	closeCh  chan struct{}
}

func newFakeYamuxSession(openFn func() (net.Conn, error)) *fakeYamuxSession {
	return &fakeYamuxSession{openFn: openFn, closeCh: make(chan struct{})}
}

func (s *fakeYamuxSession) Open() (net.Conn, error) {
	if s.openFn == nil {
		return nil, errors.New("no openFn")
	}
	conn, err := s.openFn()
	s.mu.Lock()
	if err == nil {
		s.opens++
		s.streams = append(s.streams, conn)
	}
	s.mu.Unlock()
	return conn, err
}
func (s *fakeYamuxSession) GoAway() error {
	s.mu.Lock()
	s.wentAway = true
	s.mu.Unlock()
	return nil
}
func (s *fakeYamuxSession) Close() error {
	s.mu.Lock()
	if !s.closed {
		s.closed = true
		close(s.closeCh)
	}
	s.mu.Unlock()
	return nil
}
func (s *fakeYamuxSession) CloseChan() <-chan struct{} { return s.closeCh }
func (s *fakeYamuxSession) NumStreams() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.opens
}
func (s *fakeYamuxSession) state() (int, bool, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.opens, s.wentAway, s.closed
}

// ---------- 假 Tailcat Server ----------

type fakeTailServer struct {
	addr     tailcat.Addr
	status   *ipnstate.Status
	mu       sync.Mutex
	closes   int
	closeErr error
}

func (s *fakeTailServer) TailcatAddr() tailcat.Addr { return s.addr }
func (s *fakeTailServer) Status() *ipnstate.Status {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.status
}
func (s *fakeTailServer) Close() error {
	s.mu.Lock()
	s.closes++
	err := s.closeErr
	s.mu.Unlock()
	return err
}
func (s *fakeTailServer) setCloseErr(err error) {
	s.mu.Lock()
	s.closeErr = err
	s.mu.Unlock()
}
func (s *fakeTailServer) setStatus(st *ipnstate.Status) {
	s.mu.Lock()
	s.status = st
	s.mu.Unlock()
}
func (s *fakeTailServer) closeCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closes
}

type reverseHooks struct {
	listener *fakeListener
	session  *fakeYamuxSession
	sessions []*fakeYamuxSession
	server   *fakeTailServer
	cfg      *yamux.Config
	conn     io.ReadWriteCloser
	starts   int
	captured *tailcat.Server
	mu       sync.Mutex
}

func installReverseHooks(t *testing.T, openFn func() (net.Conn, error)) *reverseHooks {
	t.Helper()
	_ = StopReverseServer()
	h := &reverseHooks{
		listener: newFakeListener(),
		server:   &fakeTailServer{},
	}
	oldListen, oldYamux, oldStart := listenReverseLoopback, newReverseYamuxClient, startReverseTailServer
	listenReverseLoopback = func() (net.Listener, error) { return h.listener, nil }
	newReverseYamuxClient = func(conn io.ReadWriteCloser, cfg *yamux.Config) (yamuxSession, error) {
		sess := newFakeYamuxSession(openFn)
		h.mu.Lock()
		h.conn, h.cfg, h.session = conn, cfg, sess
		h.sessions = append(h.sessions, sess)
		h.mu.Unlock()
		return sess, nil
	}
	startReverseTailServer = func(server *tailcat.Server) (tailServerHandle, error) {
		h.mu.Lock()
		h.starts++
		h.captured = server
		h.mu.Unlock()
		h.server.addr = tailcat.Addr(reverseAddress(server.Key, server.PresharedKey))
		return h.server, nil
	}
	t.Cleanup(func() {
		_ = StopReverseServer()
		listenReverseLoopback, newReverseYamuxClient, startReverseTailServer = oldListen, oldYamux, oldStart
	})
	return h
}

func generateTestState(t *testing.T) (state, address, epoch, pub string) {
	t.Helper()
	raw, err := GenerateReverseServerState()
	if err != nil {
		t.Fatalf("GenerateReverseServerState: %v", err)
	}
	var gen reverseGeneratedJSON
	if err := json.Unmarshal([]byte(raw), &gen); err != nil {
		t.Fatalf("生成结果不是 JSON：%v", err)
	}
	pub = PublicKey(NewClientKey())
	return gen.State, gen.Address, gen.Epoch, pub
}

func startJSON(t *testing.T, state, address, epoch, pub string, port int) string {
	t.Helper()
	allowed, _ := json.Marshal([]string{pub})
	answer, err := StartReverseServer(state, string(allowed), port)
	if err != nil {
		t.Fatalf("StartReverseServer: %v", err)
	}
	var started reverseStartedJSON
	if err := json.Unmarshal([]byte(answer), &started); err != nil {
		t.Fatalf("启动回包不是 JSON：%v", err)
	}
	if started.Address != address || started.Epoch != epoch || started.Port <= 0 {
		t.Fatalf("启动回包不对：%s", answer)
	}
	return answer
}

// ---------- 用例 ----------

func TestGenerateReverseServerStateShape(t *testing.T) {
	state1, addr1, epoch1, _ := generateTestState(t)
	_, addr2, epoch2, _ := generateTestState(t)
	if epoch1 == "" || epoch1 == epoch2 || addr1 == addr2 {
		t.Fatal("两次生成必须给出不同的 epoch 与地址")
	}
	var doc reverseState
	if err := json.Unmarshal([]byte(state1), &doc); err != nil {
		t.Fatalf("stateJSON 解析失败：%v", err)
	}
	if doc.Version != reverseStateVersion || !strings.HasPrefix(doc.PrivateKey, "privkey:") || doc.Preshared == "" || doc.Epoch != epoch1 {
		t.Fatalf("stateJSON 字段形状不对：%+v", doc)
	}
	wantRegion, _ := json.Marshal(region.BuiltinRegion())
	if string(doc.Region) != string(wantRegion) {
		t.Fatalf("stateJSON 的 region 必须是 BuiltinRegion：%s", string(doc.Region))
	}
	info, err := tailcat.ParseAddr(tailcat.Addr(addr1))
	if err != nil || info.ServerPublic.IsZero() || len(info.Region) != 1 || len(info.Region[0].Nodes) != 6 {
		t.Fatalf("地址自包含信息不对：%q, %v", addr1, err)
	}
	parsed, err := parseReverseState(state1)
	if err != nil || parsed.epoch != epoch1 || parsed.address != addr1 {
		t.Fatalf("parseReverseState 与生成结果不一致：%v", err)
	}
	// 老状态没有 epoch 时也能稳定派生一个，不阻塞升级。
	var noEpoch reverseState
	if err := json.Unmarshal([]byte(state1), &noEpoch); err != nil {
		t.Fatal(err)
	}
	noEpoch.Epoch = ""
	raw, _ := json.Marshal(noEpoch)
	derived, err := parseReverseState(string(raw))
	if err != nil || derived.epoch == "" || derived.epoch != deriveReverseEpoch(parsed.private, parsed.psk) {
		t.Fatalf("缺 epoch 时应稳定派生：%v", err)
	}
}

func TestStartReverseServerRejectsEmptyAllowlist(t *testing.T) {
	h := installReverseHooks(t, nil)
	state, _, _, pub := generateTestState(t)
	valid, _ := json.Marshal([]string{pub})
	for name, clients := range map[string]string{
		"空串":   "",
		"空数组":  "[]",
		"null": "null",
		"空公钥":  `[""]`,
		"坏公钥":  `["nodekey:zz"]`,
		"重复公钥": `["` + pub + `","` + pub + `"]`,
	} {
		if _, err := StartReverseServer(state, clients, 48941); err == nil {
			t.Fatalf("%s：空白名单必须拒绝", name)
		}
	}
	if _, err := StartReverseServer("{}", string(valid), 48941); err == nil {
		t.Fatal("坏 stateJSON 必须拒绝")
	}
	if _, err := StartReverseServer(state, string(valid), 0); err == nil {
		t.Fatal("非法虚拟端口必须拒绝")
	}
	if h.starts != 0 {
		t.Fatalf("校验失败时绝不能起节点，实际起了 %d 次", h.starts)
	}
	st := reverseStatusJSON{}
	if err := json.Unmarshal([]byte(ReverseServerStatus()), &st); err != nil || st.Running || st.State != "stopped" || st.Port != 0 {
		t.Fatalf("拒绝启动后状态应为 stopped：%+v", st)
	}
}

func TestStartReverseServerConfigAndOnTCPRole(t *testing.T) {
	h := installReverseHooks(t, nil)
	state, address, epoch, pub := generateTestState(t)
	startJSON(t, state, address, epoch, pub, 48941)

	h.mu.Lock()
	cfg, server := h.cfg, h.captured
	h.mu.Unlock()
	if h.starts != 1 || server == nil {
		t.Fatal("应只起一次 Tailcat Server")
	}
	if server.Region == nil || server.Region.RegionID != region.BuiltinRegion().RegionID || len(server.Region.Nodes) != 6 {
		t.Fatal("Server.Region 必须是 6 节点的 BuiltinRegion")
	}
	if server.PresharedKey.IsZero() || server.Key.IsZero() || len(server.AllowedClients) != 1 || server.AllowedClients[0].String() != pub {
		t.Fatalf("Server 身份或白名单不对: got=%q want=%q", server.AllowedClients[0].String(), pub)
	}
	if len(server.ServedTCPPorts) != 1 || server.ServedTCPPorts[0].First != 48941 || server.ServedTCPPorts[0].Last != 48941 {
		t.Fatal("ServedTCPPorts 只应开放虚拟口")
	}
	if server.OnTCP == nil || server.OnTCP(48940) != nil || server.OnTCP(48941) == nil {
		t.Fatal("OnTCP 只认虚拟端口")
	}
	device, _ := memPipe("device")
	server.OnTCP(48941)(device)

	h.mu.Lock()
	gotCfg, gotConn := h.cfg, h.conn
	h.mu.Unlock()
	if cfg != nil || gotCfg == nil || gotConn != device {
		t.Fatal("OnTCP 必须把设备拨入的全双工 conn 交给 yamux.Client")
	}
	if !gotCfg.EnableKeepAlive || gotCfg.KeepAliveInterval != 30*time.Second ||
		gotCfg.ConnectionWriteTimeout != 15*time.Second || gotCfg.MaxStreamWindowSize != 256*1024 ||
		gotCfg.StreamOpenTimeout != 25*time.Second || gotCfg.StreamCloseTimeout != 5*time.Minute ||
		gotCfg.AcceptBacklog != 64 || gotCfg.LogOutput != io.Discard {
		t.Fatalf("yamux 配置不符合契约：%+v", gotCfg)
	}
}

func TestLoopbackAcceptOpensYamuxStreamAndHalfClose(t *testing.T) {
	remoteSide, deviceSide := memPipe("yamux-stream")
	h := installReverseHooks(t, func() (net.Conn, error) { return remoteSide, nil })
	b, err := newReverseBridge()
	if err != nil {
		t.Fatalf("newReverseBridge: %v", err)
	}
	defer b.close()
	deviceConn, _ := memPipe("tailcat")
	b.onTCP(48941)(48941)(deviceConn)

	localAppSide, localForwardSide := memPipe("app")
	h.listener.conns <- localForwardSide
	waitStreams(t, h, 1)
	writeWithTimeout(t, localAppSide, "ping")
	if text, err := readWithTimeout(t, deviceSide); err != nil || text != "ping" {
		t.Fatalf("APP → 设备方向数据不对：%q, %v", text, err)
	}
	writeWithTimeout(t, deviceSide, "pong")
	if text, err := readWithTimeout(t, localAppSide); err != nil || text != "pong" {
		t.Fatalf("设备 → APP 方向数据不对：%q, %v", text, err)
	}
	// 设备半关：APP 读到 EOF，但 APP 仍可继续写（半关不被当成整条连接断开）。
	if err := deviceSide.CloseWrite(); err != nil {
		t.Fatal(err)
	}
	if _, err := readWithTimeout(t, localAppSide); err != io.EOF {
		t.Fatalf("设备 FIN 未传播给 APP：%v", err)
	}
	writeWithTimeout(t, localAppSide, "after")
	if text, err := readWithTimeout(t, deviceSide); err != nil || text != "after" {
		t.Fatalf("半关后的数据不对：%q, %v", text, err)
	}
	// APP 半关：设备读到 EOF。
	if err := localAppSide.CloseWrite(); err != nil {
		t.Fatal(err)
	}
	if _, err := readWithTimeout(t, deviceSide); err != io.EOF {
		t.Fatalf("APP FIN 未传播给设备：%v", err)
	}
	opens, _, _ := h.session.state()
	if opens != 1 {
		t.Fatalf("每次本机 Accept 应 session.Open() 一次，实际 %d", opens)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		b.mu.Lock()
		n := b.slots[0].streams + b.slots[1].streams
		b.mu.Unlock()
		if n == 0 {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("流结束后活跃流计数未归零")
}

func TestReverseBridgeStopCleansEverything(t *testing.T) {
	conns := make([]*memConn, 0, 3)
	h := installReverseHooks(t, func() (net.Conn, error) {
		remote, _ := memPipe("stream")
		return remote, nil
	})
	b, err := newReverseBridge()
	if err != nil {
		t.Fatalf("newReverseBridge: %v", err)
	}
	deviceConn, _ := memPipe("tailcat")
	b.onTCP(48941)(48941)(deviceConn)
	for i := 0; i < 3; i++ {
		_, forward := memPipe("app")
		conns = append(conns, forward)
		h.listener.conns <- forward
	}
	waitStreams(t, h, len(conns))
	b.close()
	b.close() // 重复关闭是空操作
	select {
	case <-h.listener.done:
	default:
		t.Fatal("Stop 未关闭本机 listener")
	}
	for _, c := range conns {
		if !c.isClosed() {
			t.Fatal("Stop 未关掉全部 active 本机连接")
		}
	}
	_, wentAway, closed := h.session.state()
	if !wentAway || !closed {
		t.Fatal("Stop 未对 yamux session 做 GoAway+Close")
	}
	// Stop 之后再有设备拨入，新 session 应立刻 GoAway+Close，不残留。
	late, _ := memPipe("late")
	b.onTCP(48941)(48941)(late)
	h.mu.Lock()
	total := len(h.sessions)
	last := h.sessions[total-1]
	h.mu.Unlock()
	if total != 2 {
		t.Fatalf("Stop 后不应再创建 session，实际创建总数 %d", total)
	}
	_, wentAway, closed = last.state()
	if !wentAway || !closed {
		t.Fatal("Stop 后迟到的 session 必须立刻回收")
	}
}

// 设备侧按契约在同一虚拟口顺序拨两次（交互 + 批量），手机侧必须让两条 session 并存，
// 且各自都能开逻辑流；Stop 时两条一起 GoAway+Close。
func TestReverseBridgeKeepsTwoSessionsAliveAndUsesBoth(t *testing.T) {
	var mu sync.Mutex
	var deviceSides []*memConn
	h := installReverseHooks(t, func() (net.Conn, error) {
		remote, device := memPipe("yamux-stream")
		mu.Lock()
		deviceSides = append(deviceSides, device)
		mu.Unlock()
		return remote, nil
	})
	b, err := newReverseBridge()
	if err != nil {
		t.Fatalf("newReverseBridge: %v", err)
	}
	defer b.close()

	interactiveConn, _ := memPipe("interactive-tailcat")
	bulkConn, _ := memPipe("bulk-tailcat")
	b.onTCP(48941)(48941)(interactiveConn)
	b.onTCP(48941)(48941)(bulkConn)

	h.mu.Lock()
	total := len(h.sessions)
	s0, s1 := h.sessions[0], h.sessions[1]
	h.mu.Unlock()
	if total != 2 {
		t.Fatalf("两次 OnTCP 应建两条 yamux session，实际 %d", total)
	}
	for i, sess := range []*fakeYamuxSession{s0, s1} {
		_, wentAway, closed := sess.state()
		if wentAway || closed {
			t.Fatalf("第 %d 条 session 被另一条拨入踢掉", i)
		}
	}
	b.mu.Lock()
	slot0, slot1 := b.slots[0].session, b.slots[1].session
	b.mu.Unlock()
	if slot0 != s0 || slot1 != s1 {
		t.Fatal("两次拨入必须分别落在交互/批量槽位")
	}

	ctx := context.Background()
	opened := make([]net.Conn, 0, reverseInteractiveMax+1)
	for i := 0; i < reverseInteractiveMax; i++ {
		c, err := b.open(ctx)
		if err != nil {
			t.Fatalf("开第 %d 条交互流失败：%v", i, err)
		}
		opened = append(opened, c)
	}
	if s0.NumStreams() != reverseInteractiveMax || s1.NumStreams() != 0 {
		t.Fatalf("交互槽未满时不应使用批量槽：%d/%d", s0.NumStreams(), s1.NumStreams())
	}
	mu.Lock()
	d0 := deviceSides[0]
	mu.Unlock()
	if text := writeAndReadWithTimeout(t, opened[0], d0, "interactive"); text != "interactive" {
		t.Fatalf("交互 session 数据不对：%q", text)
	}

	mu.Lock()
	before := len(deviceSides)
	mu.Unlock()
	bulkStream, err := b.open(ctx)
	if err != nil {
		t.Fatalf("交互槽满后应溢出到批量槽：%v", err)
	}
	opened = append(opened, bulkStream)
	if s1.NumStreams() != 1 || s0.NumStreams() != reverseInteractiveMax {
		t.Fatalf("溢出流未走批量槽：%d/%d", s0.NumStreams(), s1.NumStreams())
	}
	mu.Lock()
	d1 := deviceSides[before]
	mu.Unlock()
	if text := writeAndReadWithTimeout(t, bulkStream, d1, "bulk"); text != "bulk" {
		t.Fatalf("批量 session 数据不对：%q", text)
	}

	// 释放一条交互流后，新流回到交互槽，批量 session 仍存活。
	if err := opened[0].Close(); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		b.mu.Lock()
		n := b.slots[0].streams
		b.mu.Unlock()
		if n < reverseInteractiveMax {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	back, err := b.open(ctx)
	if err != nil {
		t.Fatalf("释放后应回到交互槽：%v", err)
	}
	opened = append(opened, back)
	if s0.NumStreams() != reverseInteractiveMax+1 || s1.NumStreams() != 1 {
		t.Fatalf("槽位流数不对：%d/%d", s0.NumStreams(), s1.NumStreams())
	}
	for _, c := range opened {
		_ = c.Close()
	}
	b.close()
	for i, sess := range []*fakeYamuxSession{s0, s1} {
		_, wentAway, closed := sess.state()
		if !wentAway || !closed {
			t.Fatalf("Stop 未回收第 %d 条 session", i)
		}
	}
}

func TestStopReverseServerUsesFixedErrorCode(t *testing.T) {
	h := installReverseHooks(t, nil)
	state, address, epoch, pub := generateTestState(t)
	startJSON(t, state, address, epoch, pub, 48941)
	h.server.setCloseErr(errors.New("raw: netmon: unexpected backend failure"))
	if err := StopReverseServer(); err == nil || err.Error() != "reverse-stop-failed" {
		t.Fatalf("Stop 错误码不是固定短码：%v", err)
	}
}

func waitStreams(t *testing.T, h *reverseHooks, want int) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		opens, _, _ := h.session.state()
		if opens >= want {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	opens, _, _ := h.session.state()
	t.Fatalf("应打开 %d 条流，实际 %d", want, opens)
}

func TestReverseServerStatusPathAndSetAllowedClients(t *testing.T) {
	h := installReverseHooks(t, nil)
	state, address, epoch, pub1 := generateTestState(t)
	pub2 := PublicKey(NewClientKey())
	startJSON(t, state, address, epoch, pub1, 48941)

	readStatus := func() reverseStatusJSON {
		t.Helper()
		var st reverseStatusJSON
		if err := json.Unmarshal([]byte(ReverseServerStatus()), &st); err != nil {
			t.Fatalf("ReverseServerStatus 不是 JSON：%v", err)
		}
		return st
	}
	st := readStatus()
	if !st.Running || st.State != "running" || st.Address != address || st.Epoch != epoch || st.Port <= 0 || st.Path != "unknown" {
		t.Fatalf("启动状态不对：%+v", st)
	}
	// path 来自 Server.Status() 的 disco 事实，不是猜的。
	h.server.setStatus(&ipnstate.Status{Peer: map[key.NodePublic]*ipnstate.PeerStatus{
		key.NewNode().Public(): {CurAddr: "203.0.113.9:45678"},
	}})
	if st = readStatus(); st.Path != "direct" || st.Relay != "" {
		t.Fatalf("应报 direct：%+v", st)
	}
	h.server.setStatus(&ipnstate.Status{Peer: map[key.NodePublic]*ipnstate.PeerStatus{
		key.NewNode().Public(): {Relay: "hk"},
	}})
	if st = readStatus(); st.Path != "relay" || st.Relay != "hk" {
		t.Fatalf("应报 relay(hk)：%+v", st)
	}

	// 同名单（顺序不同）不重启、不改 epoch。
	same, _ := json.Marshal([]string{pub1})
	if err := SetReverseAllowedClients(string(same)); err != nil || h.starts != 1 || readStatus().Epoch != epoch {
		t.Fatalf("同名单不应重启：%v", err)
	}
	// 空名单报错，且不影响已在跑的实例。
	if err := SetReverseAllowedClients("[]"); err == nil {
		t.Fatal("空名单必须报错")
	}
	// 名单变化即重启 Server 并抬 epoch。
	changed, _ := json.Marshal([]string{pub1, pub2})
	if err := SetReverseAllowedClients(string(changed)); err != nil {
		t.Fatalf("SetReverseAllowedClients: %v", err)
	}
	st = readStatus()
	if !st.Running || st.Epoch == epoch || st.Address != address || h.starts != 2 || h.server.closeCount() != 1 {
		t.Fatalf("白名单变化后重启/代次不对：%+v, starts=%d, closes=%d", st, h.starts, h.server.closeCount())
	}
	select {
	case <-h.listener.done:
	default:
		t.Fatal("旧 listener 未关闭")
	}
	if err := StopReverseServer(); err != nil {
		t.Fatalf("StopReverseServer: %v", err)
	}
	st = readStatus()
	if st.Running || st.State != "stopped" || st.Address != "" || st.Epoch != "" || st.Port != 0 || st.Path != "unknown" {
		t.Fatalf("停止后状态不对：%+v", st)
	}
	if h.server.closeCount() != 2 {
		t.Fatalf("Tailcat Server 未关闭：%d", h.server.closeCount())
	}
	// 用同一份 stateJSON 重启，epoch 与地址保持稳定。
	startJSON(t, state, address, epoch, pub1, 48941)
	if got := readStatus(); got.Epoch != epoch || got.Address != address {
		t.Fatalf("同 stateJSON 重启应稳定：%+v", got)
	}
}

func TestReverseDefaultListenerBindsLoopbackOnly(t *testing.T) {
	listener, err := listenReverseLoopback()
	if err != nil {
		t.Fatalf("默认监听失败：%v", err)
	}
	defer listener.Close()
	addr, ok := listener.Addr().(*net.TCPAddr)
	if !ok || !addr.IP.IsLoopback() || addr.Port == 0 {
		t.Fatalf("默认监听必须只绑 127.0.0.1:0，实际 %v", listener.Addr())
	}
}
