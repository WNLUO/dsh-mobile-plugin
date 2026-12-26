// 反向 Tailcat 实验通道的设备侧入口（契约 docs/reverse-tailcat-contract.md §1）：
// 重建 tailcat.Client 强制重新 meow 以自愈 #159，两条 Tailcat 连接分别承载交互与批量
// yamux.Server 会话；Status 字段只含状态与路径事实，绝不含 tc… 地址或私钥。

package reverse

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"sync"
	"time"

	"dshmobile.local/tailcat-host/region"
	"github.com/hashicorp/yamux"
	"github.com/tailscale/tailcat"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/types/key"
)

// Config 是设备侧启动反向桥的全部输入；LocalPort 只由配置传入。
type Config struct {
	TailcatAddr      string // 手机 tc… 地址
	ClientPrivateKey string // 设备反向 client privkey:…
	RemotePort       uint16 // 手机 Tailcat Server 唯一开放虚拟口，固定 48941
	LocalPort        int    // 设备侧落点：插件下发的 ingress/forwarder 端口，只许 127.0.0.1
	Epoch            string // 手机 server 代次；变化即重建 Client（#159 自愈）
}

// Status 与 Go 助手 IPC 事件字段逐字一致。
type Status struct {
	State    string `json:"state"` // stopped | starting | connected | retrying | error
	Path     string `json:"path"`  // unknown | direct | relay
	Relay    string `json:"relay,omitempty"`
	Epoch    string `json:"epoch"`
	Sessions int    `json:"sessions"` // 交互 + 批量两条 session 的存活数
	Streams  int    `json:"streams"`
	Error    string `json:"error,omitempty"`
}

const (
	stateStopped   = "stopped"
	stateStarting  = "starting"
	stateConnected = "connected"
	stateRetrying  = "retrying"
	stateError     = "error"

	pathUnknown = "unknown"
	pathDirect  = "direct"
	pathRelay   = "relay"

	errInvalidAddress    = "invalid-reverse-address"
	errInvalidClientKey  = "invalid-reverse-client-key"
	errInvalidRemotePort = "invalid-reverse-remote-port"
	errInvalidLocalPort  = "invalid-reverse-local-port"
	errNotStarted        = "reverse-not-started"
	errDialFailed        = "reverse-dial-failed"
	errStartFailed       = "reverse-start-failed"
	errProbeFailed       = "reverse-probe-failed"

	dialTimeout       = 15 * time.Second
	probeTimeout      = 12 * time.Second
	probeFailureLimit = 2
)

// tailcatConn 把 *tailcat.Client 的真实 API 抽成接口，测试可注入假实现。
type tailcatConn interface {
	DialTCPPort(ctx context.Context, port uint16) (net.Conn, error)
	Ping(ctx context.Context) (tailcat.PingResult, error)
	DiscoPing(ctx context.Context) (*ipnstate.PingResult, error)
	Close() error
}

type instance struct {
	cfg      Config
	client   tailcatConn
	sessions [2]*bridgeSession
	ctx      context.Context
	cancel   context.CancelFunc
	once     sync.Once

	mu            sync.Mutex
	path          string
	relay         string
	probeFailures int
}

func (in *instance) alive() bool {
	if in == nil || in.ctx.Err() != nil {
		return false
	}
	for _, s := range in.sessions {
		if s == nil || s.session == nil || s.session.IsClosed() {
			return false
		}
	}
	return true
}

func (in *instance) close() {
	if in == nil {
		return
	}
	in.once.Do(func() {
		in.cancel()
		for _, s := range in.sessions {
			if s != nil {
				s.close()
			}
		}
		if in.client != nil {
			_ = in.client.Close()
		}
	})
}

// Manager 持有一代反向桥；所有 Start/Stop/Probe 串行，GetStatus 只读。
type Manager struct {
	opMu sync.Mutex
	mu   sync.Mutex

	cfg         Config
	inst        *instance
	state       string
	path        string
	relay       string
	errMsg      string
	generation  uint64
	opCancel    context.CancelFunc
	retryCancel context.CancelFunc

	newClient             func(Config) (tailcatConn, error)
	dialLocal             localDialer
	dialTimeout           time.Duration
	probeTimeout          time.Duration
	probeFailureLimit     int
	responseHeaderTimeout time.Duration
	idleTimeoutFor        func(uint32) time.Duration
	retryDelay            func(int) time.Duration
}

var defaultManager = NewManager()

// NewManager 构造使用真实 tailcat.Client 与 127.0.0.1 落点的管理器。
func NewManager() *Manager {
	return &Manager{
		state:                 stateStopped,
		path:                  pathUnknown,
		newClient:             realClient,
		dialLocal:             dialLoopback,
		dialTimeout:           dialTimeout,
		probeTimeout:          probeTimeout,
		probeFailureLimit:     probeFailureLimit,
		responseHeaderTimeout: responseHeaderTimeout,
		idleTimeoutFor:        defaultIdleTimeout,
		retryDelay:            defaultRetryDelay,
	}
}

// Start 幂等：同 Epoch 且会话存活直接复用；Epoch 变化或会话已死先停旧 Client 再重建。
func (m *Manager) Start(cfg Config) (Status, error) {
	if err := validateConfig(cfg); err != nil {
		return m.GetStatus(), err
	}
	m.cancelInFlight()
	m.opMu.Lock()
	defer m.opMu.Unlock()

	m.mu.Lock()
	same := m.inst != nil && m.state == stateConnected && m.inst.cfg.Epoch == cfg.Epoch && m.inst.alive()
	m.mu.Unlock()
	if same {
		return m.GetStatus(), nil
	}

	m.stopLocked()
	m.mu.Lock()
	m.cfg = cfg
	m.state = stateStarting
	m.errMsg = ""
	opCtx, opCancel := context.WithCancel(context.Background())
	m.opCancel = opCancel
	m.mu.Unlock()

	inst, err := m.bringUp(cfg, opCtx)
	if err != nil {
		m.mu.Lock()
		m.state = stateRetrying
		m.errMsg = err.Error()
		m.mu.Unlock()
		m.launchRetry(cfg)
		return m.GetStatus(), err
	}
	m.install(cfg, inst)
	return m.GetStatus(), nil
}

// Stop 关掉旧 Client、两条 yamux session、活跃流与重试循环；重复调用是空操作。
func (m *Manager) Stop() error {
	m.cancelInFlight()
	m.opMu.Lock()
	defer m.opMu.Unlock()
	m.stopLocked()
	return nil
}

// GetStatus 返回当前只读快照（契约的只读 getter 命名，避免与 Status 类型重名）。
func (m *Manager) GetStatus() Status {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.statusLocked()
}

// StatusJSON 便于 Go 助手 IPC 直接输出状态行。
func (m *Manager) StatusJSON() ([]byte, error) {
	return json.Marshal(m.GetStatus())
}

// Probe 做 Tailcat Ping/DiscoPing + 两条 yamux keepalive；连续失败时重建 Client
// 触发重新 meow，覆盖 #159（手机 Server 重启后旧 Client 失联）。
func (m *Manager) Probe() (Status, error) {
	m.opMu.Lock()
	defer m.opMu.Unlock()

	m.mu.Lock()
	inst := m.inst
	cfg := m.cfg
	m.mu.Unlock()
	if inst == nil {
		return m.GetStatus(), errors.New(errNotStarted)
	}

	path, relay, err := m.probeInstance(inst)
	if err == nil {
		inst.mu.Lock()
		inst.path, inst.relay, inst.probeFailures = path, relay, 0
		inst.mu.Unlock()
		m.mu.Lock()
		m.state, m.path, m.relay, m.errMsg = stateConnected, path, relay, ""
		m.mu.Unlock()
		return m.GetStatus(), nil
	}

	inst.mu.Lock()
	inst.probeFailures++
	failures := inst.probeFailures
	inst.path, inst.relay = pathUnknown, ""
	inst.mu.Unlock()
	m.mu.Lock()
	m.state = stateRetrying
	m.path, m.relay = pathUnknown, ""
	m.errMsg = err.Error()
	m.mu.Unlock()
	if failures < m.probeFailureLimit {
		return m.GetStatus(), err
	}

	// 连续失败：停旧 Client 与两条 yamux session，新建 tailcat.Client 强制重新 meow。
	m.stopLocked()
	m.mu.Lock()
	m.cfg = cfg
	m.state = stateStarting
	opCtx, opCancel := context.WithCancel(context.Background())
	m.opCancel = opCancel
	m.mu.Unlock()
	fresh, startErr := m.bringUp(cfg, opCtx)
	if startErr != nil {
		m.mu.Lock()
		m.state = stateRetrying
		m.errMsg = startErr.Error()
		m.mu.Unlock()
		m.launchRetry(cfg)
		return m.GetStatus(), err
	}
	m.install(cfg, fresh)
	return m.GetStatus(), nil
}

func (m *Manager) cancelInFlight() {
	m.mu.Lock()
	cancel := m.opCancel
	m.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// stopLocked 调用方必须持有 opMu。
func (m *Manager) stopLocked() {
	m.mu.Lock()
	m.generation++
	opCancel, retryCancel := m.opCancel, m.retryCancel
	m.opCancel, m.retryCancel = nil, nil
	inst := m.inst
	m.inst = nil
	m.cfg = Config{}
	m.state = stateStopped
	m.path = pathUnknown
	m.relay = ""
	m.errMsg = ""
	m.mu.Unlock()
	if opCancel != nil {
		opCancel()
	}
	if retryCancel != nil {
		retryCancel()
	}
	if inst != nil {
		inst.close()
	}
}

func (m *Manager) install(cfg Config, inst *instance) {
	m.mu.Lock()
	m.generation++
	m.opCancel = nil
	m.retryCancel = nil
	m.inst = inst
	m.cfg = cfg
	m.state = stateConnected
	m.path, m.relay = inst.path, inst.relay
	m.errMsg = ""
	m.mu.Unlock()
}

// launchRetry 后台按退避重试；epoch 变化或 Stop 会取消它，防双活。
func (m *Manager) launchRetry(cfg Config) {
	m.mu.Lock()
	if m.opCancel != nil {
		m.opCancel()
	}
	ctx, cancel := context.WithCancel(context.Background())
	m.retryCancel = cancel
	m.opCancel = cancel
	gen := m.generation
	m.mu.Unlock()

	go func() {
		for attempt := 1; ; attempt++ {
			timer := time.NewTimer(m.retryDelay(attempt))
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-timer.C:
			}
			m.opMu.Lock()
			m.mu.Lock()
			stale := ctx.Err() != nil || m.generation != gen || m.cfg.Epoch != cfg.Epoch ||
				m.state == stateStopped || m.state == stateConnected
			m.mu.Unlock()
			if stale {
				m.opMu.Unlock()
				return
			}
			inst, err := m.bringUp(cfg, ctx)
			if err == nil {
				m.install(cfg, inst)
				m.opMu.Unlock()
				return
			}
			m.mu.Lock()
			m.state = stateRetrying
			m.errMsg = err.Error()
			m.mu.Unlock()
			m.opMu.Unlock()
		}
	}()
}

func (m *Manager) bringUp(cfg Config, parent context.Context) (*instance, error) {
	client, err := m.newClient(cfg)
	if err != nil {
		return nil, errors.New(errStartFailed)
	}
	inst := &instance{
		cfg:    cfg,
		client: client,
		path:   pathUnknown,
	}
	inst.ctx, inst.cancel = context.WithCancel(parent)
	installed := false
	defer func() {
		if !installed {
			inst.close()
		}
	}()

	roles := [2]struct {
		name       string
		maxStreams int
	}{
		{roleInteractive, interactiveMaxStreams},
		{roleBulk, bulkMaxStreams},
	}
	for i, role := range roles {
		dialCtx, cancel := context.WithTimeout(inst.ctx, m.dialTimeout)
		conn, err := client.DialTCPPort(dialCtx, cfg.RemotePort)
		cancel()
		if err != nil {
			return nil, errors.New(errDialFailed)
		}
		bridge, err := newBridgeSession(role.name, role.maxStreams, conn, inst.ctx, cfg, m)
		if err != nil {
			_ = conn.Close()
			return nil, errors.New(errStartFailed)
		}
		inst.sessions[i] = bridge
	}

	path, relay, err := m.probeInstance(inst)
	if err != nil {
		return nil, errors.New(errProbeFailed)
	}
	inst.mu.Lock()
	inst.path, inst.relay = path, relay
	inst.mu.Unlock()
	installed = true
	return inst, nil
}

// probeInstance 并行做 Ping / DiscoPing / 两条 yamux keepalive ping。
// 全部有界：Tailcat Ping 内部 10s，ctx 由 probeTimeout 限制。
func (m *Manager) probeInstance(inst *instance) (string, string, error) {
	ctx, cancel := context.WithTimeout(inst.ctx, m.probeTimeout)
	defer cancel()

	errs := make([]error, 4)
	var disco *ipnstate.PingResult
	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, errs[0] = inst.client.Ping(ctx)
	}()
	go func() {
		defer wg.Done()
		disco, errs[1] = inst.client.DiscoPing(ctx)
	}()
	for i, s := range inst.sessions {
		if s == nil {
			continue
		}
		idx := i + 2
		wg.Add(1)
		go func(idx int, s *bridgeSession) {
			defer wg.Done()
			errs[idx] = yamuxPingContext(ctx, s.session)
		}(idx, s)
	}
	wg.Wait()
	if err := errors.Join(errs...); err != nil {
		return "", "", errors.New(errProbeFailed)
	}
	path, relay := pathFromDisco(disco)
	return path, relay, nil
}

func (m *Manager) statusLocked() Status {
	st := Status{
		State: m.state,
		Path:  m.path,
		Relay: m.relay,
		Epoch: m.cfg.Epoch,
		Error: m.errMsg,
	}
	if st.State == "" {
		st.State = stateStopped
	}
	if st.Path == "" {
		st.Path = pathUnknown
	}
	if inst := m.inst; inst != nil {
		st.Epoch = inst.cfg.Epoch
		inst.mu.Lock()
		st.Path, st.Relay = inst.path, inst.relay
		inst.mu.Unlock()
		for _, s := range inst.sessions {
			if s == nil || s.session == nil || s.session.IsClosed() {
				continue
			}
			st.Sessions++
			st.Streams += s.session.NumStreams()
		}
	}
	return st
}

func realClient(cfg Config) (tailcatConn, error) {
	var private key.NodePrivate
	if err := private.UnmarshalText([]byte(cfg.ClientPrivateKey)); err != nil || private.IsZero() {
		return nil, errors.New(errInvalidClientKey)
	}
	return &tailcat.Client{
		Server: tailcat.Addr(cfg.TailcatAddr),
		Key:    private,
		Logf:   func(string, ...any) {},
	}, nil
}

func validateConfig(cfg Config) error {
	if cfg.TailcatAddr == "" || len(cfg.TailcatAddr) > 8192 {
		return errors.New(errInvalidAddress)
	}
	info, err := tailcat.ParseAddr(tailcat.Addr(cfg.TailcatAddr))
	if err != nil || info.ServerPublic.IsZero() || info.ServerDiscoPublic.IsZero() {
		return errors.New(errInvalidAddress)
	}
	// 手机必须是仓内内置 DERP 区域 + 非零 PSK 的地址；拒绝被替换成任意 DERP 节点的 tc…（受限 SSRF）。
	builtin := region.BuiltinRegion()
	if info.PresharedKey.IsZero() || len(info.Region) != 1 || !sameDERPRegion(info.Region[0], builtin) {
		return errors.New(errInvalidAddress)
	}
	var private key.NodePrivate
	if err := private.UnmarshalText([]byte(cfg.ClientPrivateKey)); err != nil || private.IsZero() {
		return errors.New(errInvalidClientKey)
	}
	if cfg.RemotePort == 0 {
		return errors.New(errInvalidRemotePort)
	}
	if cfg.LocalPort < 1 || cfg.LocalPort > 65535 {
		return errors.New(errInvalidLocalPort)
	}
	return nil
}

func sameDERPRegion(a, b *tailcfg.DERPRegion) bool {
	if a == nil || b == nil || len(a.Nodes) != len(b.Nodes) {
		return false
	}
	for i := range a.Nodes {
		an, bn := a.Nodes[i], b.Nodes[i]
		if an == nil || bn == nil || an.HostName != bn.HostName || an.IPv4 != bn.IPv4 || an.DERPPort != bn.DERPPort {
			return false
		}
	}
	return true
}

func pathFromDisco(res *ipnstate.PingResult) (string, string) {
	if res == nil {
		return pathUnknown, ""
	}
	if res.Endpoint != "" {
		return pathDirect, ""
	}
	return pathRelay, res.DERPRegionCode
}

// yamuxPingContext 让 yamux 的 15s ConnectionWriteTimeout 也受 Probe 总预算约束。
func yamuxPingContext(ctx context.Context, s *yamux.Session) error {
	done := make(chan error, 1)
	go func() {
		_, err := s.Ping()
		done <- err
	}()
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		return ctx.Err()
	}
}

func defaultIdleTimeout(streamID uint32) time.Duration {
	span := int64((keepAliveIdleMax - keepAliveIdleMin) / time.Second)
	return keepAliveIdleMin + time.Duration(int64(streamID)%span)*time.Second
}

func defaultRetryDelay(attempt int) time.Duration {
	if attempt < 1 {
		attempt = 1
	}
	d := time.Duration(attempt) * 2 * time.Second
	if d > 30*time.Second {
		return 30 * time.Second
	}
	return d
}

// 包级入口（契约 §1）；只读 getter 用 GetStatus，原因见文件头。
func Start(cfg Config) (Status, error) { return defaultManager.Start(cfg) }
func Stop() error                      { return defaultManager.Stop() }
func GetStatus() Status                { return defaultManager.GetStatus() }
func StatusJSON() ([]byte, error)      { return defaultManager.StatusJSON() }
func Probe() (Status, error)           { return defaultManager.Probe() }
