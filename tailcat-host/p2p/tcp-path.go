// 客户端 TCP 打洞通路：只做客户端，不依赖服务端中继。
//
// 取舍：原有数据面是 WireGuard over 双栈 UDP，UDP 被拦的网络里一个包都过不去。这条 TCP
// 直连只解决「两端能互相拨到」那一段——同时打开时两端绑同一个本地端口往外拨，谁先连上
// 谁赢，全程不需要目录服务或任何第三方转发一个字节。代价是它不接管 WireGuard、不碰
// device.go，接入由调用方完成；本文件只交付可独立测试的传输层原语。
//
// 加密这一层的现实约束：Go 的 crypto/tls 至今没有公开 external PSK API（1.27 的
// Config 仍无 PreSharedKeys 字段）。这里先反射探测该字段，未来工具链提供就走原生
// TLS 1.3 PSK；当前版本把 PSK 当成确定性自签证书的种子，靠 TLS 1.3 的双向证书校验
// 实现同等语义——双方必须持有同一把密钥才能握手，明文不可见，不匹配直接握手失败。
//
// Windows 兼容：SO_REUSEADDR 用标准库 syscall 反射调用，fd 的类型在 Unix 是 int、
// Windows 是 syscall.Handle，按实际签名自动转换；选项设不上时安静降级，不引入
// build tag，也不拉只支持 Unix 的 x/sys/unix。

package p2p

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/binary"
	"errors"
	"io"
	"math/big"
	"net"
	"net/netip"
	"reflect"
	"sync"
	"syscall"
	"time"
)

const (
	// tcpMaxFrame 是单帧载荷上限：4 字节大端长度 + 最多 64KiB 数据。
	tcpMaxFrame = 64 * 1024
	// tcpPSKIdentity 是原生 external PSK 的标识，固定值，绝不从密钥派生（标识是明文的）。
	tcpPSKIdentity = "dsh-p2p-tcp"
	// tcpPSKServerName 是 PSK 派生证书固定的域名，客户端按它校验证书。
	tcpPSKServerName = "tcp-path.p2p.dsh"
)

var (
	errTCPNoPeers        = errors.New("tcp-path: no peer candidates")
	errTCPFrameTooLarge  = errors.New("tcp-path: frame exceeds 64KiB")
	errTCPFrameMalformed = errors.New("tcp-path: malformed frame length")
	errTCPPSKEmpty       = errors.New("tcp-path: empty PSK")
)

// 可注入点：超时、拨号、加密封装。测试替换这些变量即可，不必碰真网络。
type tcpDialFunc func(ctx context.Context, localPort int, addr netip.AddrPort) (net.Conn, error)
type tcpWrapFunc func(raw net.Conn, psk []byte, serverSide bool) (net.Conn, error)

var (
	tcpConnectTimeout                  = 3 * time.Second
	tcpTLSHandshakeTimeout             = 5 * time.Second
	tcpDial                tcpDialFunc = dialTCPWithReuse
	tcpWrapTLS             tcpWrapFunc = wrapTLS13PSK
)

// tcpSimultaneousOpen 并发拨所有候选，第一个连上的胜出，其余立刻叫停并收掉。
//
// localPort 必须是两端预先约定的同一个端口：NAT 上的洞是按端口开的，换了源端口就白打。
// ctx 取消时立刻退出，不等待任何在途拨号完成。
func tcpSimultaneousOpen(ctx context.Context, localPort int, peers []netip.AddrPort) (net.Conn, error) {
	if len(peers) == 0 {
		return nil, errTCPNoPeers
	}

	// 先抓一份注入点的快照：本函数返回后仍有拨号协程在跑，不能让它们再去读
	// 可能被测试改回的全局变量。
	dial := tcpDial
	connectTimeout := tcpConnectTimeout

	type attempt struct {
		conn net.Conn
		err  error
	}
	outcomes := make(chan attempt, len(peers))
	dialCtx, cancelDial := context.WithCancel(ctx)

	var wg sync.WaitGroup
	for _, peer := range peers {
		peer := peer
		wg.Add(1)
		go func() {
			defer wg.Done()
			oneCtx, cancelOne := context.WithTimeout(dialCtx, connectTimeout)
			defer cancelOne()
			conn, err := dial(oneCtx, localPort, peer)
			if err != nil {
				select {
				case outcomes <- attempt{err: err}:
				case <-dialCtx.Done():
				}
				return
			}
			select {
			case outcomes <- attempt{conn: conn}:
			case <-dialCtx.Done():
				conn.Close()
			}
		}()
	}
	go func() {
		wg.Wait()
		close(outcomes)
	}()

	// 无论从哪条路退出，都叫停剩余拨号，并把迟到的连接收掉，别漏 socket。
	defer func() {
		cancelDial()
		go func() {
			for a := range outcomes {
				if a.conn != nil {
					a.conn.Close()
				}
			}
		}()
	}()

	var lastErr error
	for range peers {
		select {
		case a := <-outcomes:
			if a.conn != nil {
				return a.conn, nil
			}
			lastErr = a.err
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
	if lastErr == nil {
		lastErr = errTCPNoPeers
	}
	return nil, lastErr
}

// dialTCPWithReuse 绑定指定本地端口往外拨，并尽量打开 SO_REUSEADDR。
func dialTCPWithReuse(ctx context.Context, localPort int, addr netip.AddrPort) (net.Conn, error) {
	d := &net.Dialer{
		LocalAddr: &net.TCPAddr{Port: localPort},
		Timeout:   tcpConnectTimeout,
		Control: func(network, address string, c syscall.RawConn) error {
			return enableTCPReuseAddr(c)
		},
	}
	return d.DialContext(ctx, "tcp", addr.String())
}

// enableTCPReuseAddr 跨平台打开 SO_REUSEADDR；设不上不报错，只是少了同端口复用能力。
func enableTCPReuseAddr(c syscall.RawConn) error {
	return c.Control(func(fd uintptr) {
		// SetsockoptInt 的首参在 Unix 是 int、Windows 是 syscall.Handle。
		// 反射按实际签名把 fd 转成目标类型，一份代码覆盖三端。
		fn := reflect.ValueOf(syscall.SetsockoptInt)
		args := []reflect.Value{
			reflect.ValueOf(fd).Convert(fn.Type().In(0)),
			reflect.ValueOf(int(syscall.SOL_SOCKET)),
			reflect.ValueOf(int(syscall.SO_REUSEADDR)),
			reflect.ValueOf(1),
		}
		_ = fn.Call(args)
	})
}

// tcpFramer 是 4 字节大端长度 + payload 的分帧器，单帧上限 64KiB。
// 读写各有一把锁：同一条连接上双向同时发帧不应该互相踩长度头。
type tcpFramer struct {
	conn    net.Conn
	readMu  sync.Mutex
	writeMu sync.Mutex
}

func newTCPFramer(conn net.Conn) *tcpFramer {
	return &tcpFramer{conn: conn}
}

// WriteFrame 写一帧；超长载荷直接拒绝，不做截断。
func (f *tcpFramer) WriteFrame(payload []byte) error {
	if len(payload) > tcpMaxFrame {
		return errTCPFrameTooLarge
	}
	var header [4]byte
	binary.BigEndian.PutUint32(header[:], uint32(len(payload)))
	f.writeMu.Lock()
	defer f.writeMu.Unlock()
	if err := writeTCPAll(f.conn, header[:]); err != nil {
		return err
	}
	return writeTCPAll(f.conn, payload)
}

// ReadFrame 读一帧；长度头超过上限时立刻拒绝，不分配大块内存。
func (f *tcpFramer) ReadFrame() ([]byte, error) {
	f.readMu.Lock()
	defer f.readMu.Unlock()
	var header [4]byte
	if _, err := io.ReadFull(f.conn, header[:]); err != nil {
		return nil, err
	}
	n := binary.BigEndian.Uint32(header[:])
	if n > tcpMaxFrame {
		return nil, errTCPFrameMalformed
	}
	payload := make([]byte, int(n))
	if _, err := io.ReadFull(f.conn, payload); err != nil {
		return nil, err
	}
	return payload, nil
}

// net.Conn.Write 允许短写，分帧必须把每个字节都送出去。
func writeTCPAll(conn net.Conn, data []byte) error {
	for len(data) > 0 {
		n, err := conn.Write(data)
		if err != nil {
			return err
		}
		if n == 0 {
			return io.ErrShortWrite
		}
		data = data[n:]
	}
	return nil
}

// newTLSConn 在原始 TCP 连接上包一层 TLS 1.3，用 PSK 做双向认证。
func newTLSConn(raw net.Conn, psk []byte, serverSide bool) (net.Conn, error) {
	return tcpWrapTLS(raw, psk, serverSide)
}

// wrapTLS13PSK 先尝试 stdlib 原生 external PSK，没有该字段时用 PSK 派生证书。
func wrapTLS13PSK(raw net.Conn, psk []byte, serverSide bool) (net.Conn, error) {
	if len(psk) == 0 {
		return nil, errTCPPSKEmpty
	}
	cfg, err := tlsConfigForPSK(psk, serverSide)
	if err != nil {
		return nil, err
	}

	// 握手要有界；握手成功后把 deadline 清掉，后续帧读写不该受它影响。
	_ = raw.SetDeadline(time.Now().Add(tcpTLSHandshakeTimeout))
	var conn *tls.Conn
	if serverSide {
		conn = tls.Server(raw, cfg)
	} else {
		conn = tls.Client(raw, cfg)
	}
	err = conn.Handshake()
	_ = raw.SetDeadline(time.Time{})
	if err != nil {
		return nil, err
	}
	return conn, nil
}

// tlsConfigForPSK 优先填 Config.PreSharedKeys（未来版本），否则用确定性证书。
func tlsConfigForPSK(psk []byte, serverSide bool) (*tls.Config, error) {
	cfg := &tls.Config{MinVersion: tls.VersionTLS13, MaxVersion: tls.VersionTLS13}
	if setConfigExternalPSK(cfg, psk) {
		if !serverSide {
			cfg.InsecureSkipVerify = true // PSK 本身就是凭据，没有服务端证书可验
		}
		return cfg, nil
	}

	cert, pool, err := tcpPSKMaterial(psk)
	if err != nil {
		return nil, err
	}
	cfg.Certificates = []tls.Certificate{cert}
	if serverSide {
		cfg.ClientAuth = tls.RequireAndVerifyClientCert
		cfg.ClientCAs = pool
	} else {
		cfg.RootCAs = pool
		cfg.ServerName = tcpPSKServerName
	}
	return cfg, nil
}

// setConfigExternalPSK 探测并填 tls.Config 的 PreSharedKeys 字段；字段不存在返回 false。
// 当前所有已知 Go 版本都会返回 false，这条路留给将来实现 external PSK 的工具链。
func setConfigExternalPSK(cfg *tls.Config, psk []byte) bool {
	field := reflect.ValueOf(cfg).Elem().FieldByName("PreSharedKeys")
	if !field.IsValid() || !field.CanSet() || field.Kind() != reflect.Slice || field.Type().Elem().Kind() != reflect.Struct {
		return false
	}
	elem := field.Type().Elem()
	id, okID := elem.FieldByName("Identity")
	secret, okSecret := elem.FieldByName("Secret")
	if !okID || !okSecret || id.Type.Kind() != reflect.Slice || secret.Type.Kind() != reflect.Slice {
		return false
	}
	entry := reflect.New(elem).Elem()
	entry.FieldByName("Identity").Set(reflect.ValueOf([]byte(tcpPSKIdentity)).Convert(id.Type))
	entry.FieldByName("Secret").Set(reflect.ValueOf(psk).Convert(secret.Type))
	slice := reflect.MakeSlice(field.Type(), 1, 1)
	slice.Index(0).Set(entry)
	field.Set(slice)
	return true
}

// tcpPSKMaterial 由 PSK 确定性地造一张自签 CA 证书和只含它的根池。
// 两端同一把 PSK 会算出同一张证书，因此 TLS 的证书校验就是 PSK 校验。
func tcpPSKMaterial(psk []byte) (tls.Certificate, *x509.CertPool, error) {
	seed := sha256.Sum256(append([]byte("dsh-p2p-tcp-cert-v1|"), psk...))
	priv := ed25519.NewKeyFromSeed(seed[:])
	pub := priv.Public().(ed25519.PublicKey)

	template := &x509.Certificate{
		SerialNumber: new(big.Int).SetBytes(seed[8:16]).Add(new(big.Int).SetBytes(seed[8:16]), big.NewInt(1)),
		Subject:      pkix.Name{CommonName: tcpPSKServerName},
		DNSNames:     []string{tcpPSKServerName},
		NotBefore:    time.Unix(0, 0),
		NotAfter:     time.Unix(4102444800, 0), // 2100 年，避免部署环境的时钟边界
		KeyUsage:     x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage: []x509.ExtKeyUsage{
			x509.ExtKeyUsageServerAuth,
			x509.ExtKeyUsageClientAuth,
		},
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, pub, priv)
	if err != nil {
		return tls.Certificate{}, nil, err
	}
	parsed, err := x509.ParseCertificate(der)
	if err != nil {
		return tls.Certificate{}, nil, err
	}
	pool := x509.NewCertPool()
	pool.AddCert(parsed)
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: priv}, pool, nil
}
