// 手机侧反向 Tailcat Server：给 iOS/Android 的 gomobile 导出，跨语言边界只有 string/int/error。
//
// 稳定身份沿用 state.go 同口径（version + privateKey + presharedKey + region），再加 epoch
// 供设备侧 #159 自愈：手机 Server 重启或白名单变化即换 epoch，设备据此重建 Client 重新 meow。
// AllowedClients 为空绝不起节点；只绑 127.0.0.1；tc…/私钥不进日志或错误串。
package dshmobile

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"sort"
	"strings"
	"sync"
	"time"

	"dshmobile.local/tailcat-host/region"

	"github.com/tailscale/tailcat"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tailcfg"
	"tailscale.com/types/key"
	"tailscale.com/wgengine/filter"
)

const (
	reverseStateVersion = 1
	reverseStartTimeout = 20 * time.Second
)

// reverseState 与 tailcat-host/state.go 的 state 字段形状一致，额外持久化 epoch。
type reverseState struct {
	Version    int             `json:"version"`
	PrivateKey string          `json:"privateKey"`
	Preshared  string          `json:"presharedKey"`
	Region     json.RawMessage `json:"region"`
	Epoch      string          `json:"epoch"`
}

type reverseIdentity struct {
	state   reverseState
	private key.NodePrivate
	psk     tailcat.PresharedKey
	epoch   string
	address string
}

type tailServerHandle interface {
	TailcatAddr() tailcat.Addr
	Status() *ipnstate.Status
	Close() error
}

// startReverseTailServer 是真实 tailcat.Server 的启动器；单测替换它以避免连真实 DERP。
var startReverseTailServer = func(server *tailcat.Server) (tailServerHandle, error) {
	errs := make(chan error, 1)
	go func() { errs <- server.Start() }()
	timer := time.NewTimer(reverseStartTimeout)
	defer timer.Stop()
	select {
	case err := <-errs:
		if err != nil {
			return nil, err
		}
		info, err := tailcat.ParseAddr(server.TailcatAddr())
		if err != nil || len(info.Region) != 1 || info.Region[0] == nil || info.Region[0].RegionID == 0 {
			_ = server.Close()
			return nil, errors.New("reverse-start-failed")
		}
		return server, nil
	case <-timer.C:
		go func() {
			if err := <-errs; err == nil {
				_ = server.Close()
			}
		}()
		return nil, context.DeadlineExceeded
	}
}

type reverseInstance struct {
	identity reverseIdentity
	allowed  []string
	port     uint16
	bridge   *reverseBridge
	server   tailServerHandle
}

var (
	reverseMu      sync.Mutex
	reverseCurrent *reverseInstance
	reverseGen     uint64
)

type reverseGeneratedJSON struct {
	State   string `json:"state"`
	Address string `json:"address"`
	Epoch   string `json:"epoch"`
}

type reverseStartedJSON struct {
	Address string `json:"address"`
	Epoch   string `json:"epoch"`
	Port    int    `json:"port"`
}

type reverseStatusJSON struct {
	Running bool   `json:"running"`
	Address string `json:"address"`
	Epoch   string `json:"epoch"`
	State   string `json:"state"`
	Path    string `json:"path"`
	Relay   string `json:"relay"`
	Error   string `json:"error"`
	Port    int    `json:"port"`
}

// GenerateReverseServerState 生成并持久化手机 Server 身份（由调用方存 stateJSON）。
func GenerateReverseServerState() (string, error) {
	private := key.NewNode()
	psk := tailcat.NewPresharedKey()
	epoch, err := newReverseEpoch()
	if err != nil {
		return "", errors.New("reverse-state-failed")
	}
	regionText, err := json.Marshal(region.BuiltinRegion())
	if err != nil {
		return "", errors.New("reverse-state-failed")
	}
	privText, err := private.MarshalText()
	if err != nil {
		return "", errors.New("reverse-state-failed")
	}
	pskText, err := psk.MarshalText()
	if err != nil {
		return "", errors.New("reverse-state-failed")
	}
	body, err := json.Marshal(reverseState{
		Version:    reverseStateVersion,
		PrivateKey: string(privText),
		Preshared:  string(pskText),
		Region:     regionText,
		Epoch:      epoch,
	})
	if err != nil {
		return "", errors.New("reverse-state-failed")
	}
	out, err := json.Marshal(reverseGeneratedJSON{
		State:   string(body),
		Address: reverseAddress(private, psk),
		Epoch:   epoch,
	})
	if err != nil {
		return "", errors.New("reverse-state-failed")
	}
	return string(out), nil
}

// StartReverseServer 用 stateJSON 起的稳定身份 + 非空 AllowedClients 启动手机 Server。
// 返回 {"address":"tc…","epoch":"…","port":<本机 127.0.0.1 随机回环端口>}。
func StartReverseServer(stateJSON string, allowedClientsJSON string, virtualPort int) (string, error) {
	identity, err := parseReverseState(stateJSON)
	if err != nil {
		return "", err
	}
	allowed, keys, err := parseReverseClients(allowedClientsJSON)
	if err != nil {
		return "", err
	}
	if virtualPort < 1 || virtualPort > 65535 {
		return "", errors.New("invalid-reverse-port")
	}
	reverseMu.Lock()
	defer reverseMu.Unlock()
	_ = stopReverseLocked()
	instance, err := startReverse(identity, allowed, keys, uint16(virtualPort))
	if err != nil {
		return "", err
	}
	reverseCurrent = instance
	reverseGen++
	out, err := json.Marshal(reverseStartedJSON{
		Address: instance.identity.address,
		Epoch:   instance.identity.epoch,
		Port:    instance.bridge.port(),
	})
	if err != nil {
		_ = stopReverseLocked()
		return "", errors.New("reverse-start-failed")
	}
	return string(out), nil
}

// StopReverseServer 关掉回环 listener、全部 active 连接、yamux session 与 Tailcat Server。
func StopReverseServer() error {
	reverseMu.Lock()
	defer reverseMu.Unlock()
	return stopReverseLocked()
}

// ReverseServerStatus 回 {"running":bool,"address":"","epoch":"","state":"","path":"","relay":"","error":"","port":int}。
// path/relay 来自 Server.Status() 里的 magicsock/disco ping 路径事实，绝不按区域硬猜。
func ReverseServerStatus() string {
	reverseMu.Lock()
	current := reverseCurrent
	reverseMu.Unlock()
	out := reverseStatusJSON{State: "stopped", Path: "unknown"}
	if current != nil {
		out.Running = true
		out.State = "running"
		out.Address = current.identity.address
		out.Epoch = current.identity.epoch
		out.Port = current.bridge.port()
		out.Path, out.Relay = reversePath(current.server)
	}
	body, err := json.Marshal(out)
	if err != nil {
		return `{"running":false,"state":"error","path":"unknown","error":"status-failed","port":0}`
	}
	return string(body)
}

// SetReverseAllowedClients 在白名单变化时重启 Server 并抬高 epoch；
// 调用方应从 ReverseServerStatus() 读取新 epoch 同步给设备侧。空名单直接报错、绝不起节点。
func SetReverseAllowedClients(allowedClientsJSON string) error {
	allowed, keys, err := parseReverseClients(allowedClientsJSON)
	if err != nil {
		return err
	}
	reverseMu.Lock()
	defer reverseMu.Unlock()
	current := reverseCurrent
	if current == nil {
		return errors.New("reverse-not-running")
	}
	if equalReverseClients(current.allowed, allowed) {
		return nil
	}
	identity := current.identity
	identity.epoch, err = newReverseEpoch()
	if err != nil {
		return errors.New("reverse-allowed-failed")
	}
	port := current.port
	_ = stopReverseLocked()
	instance, err := startReverse(identity, allowed, keys, port)
	if err != nil {
		return err
	}
	reverseCurrent = instance
	reverseGen++
	return nil
}

func startReverse(identity reverseIdentity, allowed []string, keys []key.NodePublic, port uint16) (*reverseInstance, error) {
	bridge, err := newReverseBridge()
	if err != nil {
		return nil, errors.New("reverse-bind-failed")
	}
	server := &tailcat.Server{
		Key:            identity.private,
		PresharedKey:   identity.psk,
		Region:         region.BuiltinRegion(),
		AllowedClients: keys,
		OnTCP:          bridge.onTCP(port),
		ServedTCPPorts: []filter.PortRange{{First: port, Last: port}},
		Logf:           func(string, ...any) {},
	}
	handle, err := startReverseTailServer(server)
	if err != nil {
		bridge.close()
		return nil, errors.New("reverse-start-failed")
	}
	info, err := tailcat.ParseAddr(handle.TailcatAddr())
	if err != nil || info.ServerPublic.NodePublic != identity.private.Public() || len(info.Region) != 1 {
		_ = handle.Close()
		bridge.close()
		return nil, errors.New("reverse-start-failed")
	}
	return &reverseInstance{identity: identity, allowed: allowed, port: port, bridge: bridge, server: handle}, nil
}

func stopReverseLocked() error {
	current := reverseCurrent
	reverseCurrent = nil
	if current == nil {
		return nil
	}
	// 先收 listener + active 连接 + yamux session，再关 Tailcat Server。
	current.bridge.close()
	if current.server != nil {
		if err := current.server.Close(); err != nil {
			return errors.New("reverse-stop-failed")
		}
	}
	return nil
}

func reversePath(server tailServerHandle) (string, string) {
	if server == nil {
		return "unknown", ""
	}
	st := server.Status()
	if st == nil {
		return "unknown", ""
	}
	for _, peer := range st.Peer {
		if peer == nil {
			continue
		}
		if peer.CurAddr != "" {
			return "direct", ""
		}
		if peer.Relay != "" {
			return "relay", peer.Relay
		}
	}
	return "unknown", ""
}

func reverseAddress(private key.NodePrivate, psk tailcat.PresharedKey) string {
	ci := tailcat.ConnInfo{
		ServerPublic:      tailcat.NodePublic{NodePublic: private.Public()},
		ServerDiscoPublic: tailcat.DiscoPublicForNode(private),
		PresharedKey:      psk,
		Region:            []*tailcfg.DERPRegion{region.BuiltinRegion()},
	}
	return string(ci.Addr())
}

func parseReverseState(raw string) (reverseIdentity, error) {
	var doc reverseState
	if err := json.Unmarshal([]byte(raw), &doc); err != nil || doc.Version != reverseStateVersion {
		return reverseIdentity{}, errors.New("invalid-reverse-state")
	}
	var private key.NodePrivate
	if err := private.UnmarshalText([]byte(doc.PrivateKey)); err != nil || private.IsZero() {
		return reverseIdentity{}, errors.New("invalid-reverse-state")
	}
	var psk tailcat.PresharedKey
	if err := psk.UnmarshalText([]byte(doc.Preshared)); err != nil || psk.IsZero() {
		return reverseIdentity{}, errors.New("invalid-reverse-state")
	}
	var reg tailcfg.DERPRegion
	if len(doc.Region) == 0 || json.Unmarshal(doc.Region, &reg) != nil {
		return reverseIdentity{}, errors.New("invalid-reverse-region")
	}
	want, _ := json.Marshal(region.BuiltinRegion())
	got, _ := json.Marshal(&reg)
	if string(got) != string(want) {
		return reverseIdentity{}, errors.New("invalid-reverse-region")
	}
	epoch := doc.Epoch
	if epoch == "" {
		epoch = deriveReverseEpoch(private, psk)
	} else if len(epoch) > 64 || strings.TrimSpace(epoch) != epoch {
		return reverseIdentity{}, errors.New("invalid-reverse-epoch")
	}
	return reverseIdentity{
		state:   doc,
		private: private,
		psk:     psk,
		epoch:   epoch,
		address: reverseAddress(private, psk),
	}, nil
}

// parseReverseClients 把 JSON 字符串数组解析为非空、去重后的公钥列表；空名单一律拒。
func parseReverseClients(raw string) ([]string, []key.NodePublic, error) {
	var texts []string
	if err := json.Unmarshal([]byte(raw), &texts); err != nil || len(texts) == 0 {
		return nil, nil, errors.New("empty-reverse-allowlist")
	}
	seen := make(map[string]struct{}, len(texts))
	canonical := make([]string, 0, len(texts))
	keys := make([]key.NodePublic, 0, len(texts))
	for _, text := range texts {
		var pub key.NodePublic
		if err := pub.UnmarshalText([]byte(text)); err != nil || pub.IsZero() {
			return nil, nil, errors.New("invalid-reverse-client")
		}
		name := pub.String()
		if _, ok := seen[name]; ok {
			return nil, nil, errors.New("duplicate-reverse-client")
		}
		seen[name] = struct{}{}
		canonical = append(canonical, name)
		keys = append(keys, pub)
	}
	sort.Strings(canonical)
	return canonical, keys, nil
}

func equalReverseClients(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func newReverseEpoch() (string, error) {
	var raw [8]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(raw[:]), nil
}

func deriveReverseEpoch(private key.NodePrivate, psk tailcat.PresharedKey) string {
	privRaw := private.Raw32()
	pskRaw, _ := psk.MarshalBinary()
	sum := sha256.Sum256(append(privRaw[:], pskRaw...))
	return hex.EncodeToString(sum[:8])
}
