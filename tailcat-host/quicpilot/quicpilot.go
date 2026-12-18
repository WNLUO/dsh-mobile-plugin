// QUIC 试点客户端：在 relay 的 UDP 旁挂同端口上拨号，专用 ALPN，首条双向流走 register/registered。
//
// 安全边界：服务端当前用自签证书，这里显式设置 InsecureSkipVerify 仅用于试点；它不做证书链
// 校验，绝不能复制到生产链路（生产仍走 WSS）。不开 0-RTT，也不做连接迁移。注册 3 秒超时就
// 关链并返回 timeout，由上层决定是否回落 WSS。
//
// 注册帧里的 headers 会随数据流一起交给宿主（中转只做白名单转发）。预览回到宿主自己的
// 路由时还要再判一次设备凭据，所以调用方要把手机这条升级请求出示的凭据头传进来。
//
// 助手源码以根仓 tailcat-host 为准：插件包里那份 tailcat-host 是发版时同步的镜像，不单独维护。
package quicpilot

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"net"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/quic-go/quic-go"
)

const (
	ALPN            = "dsh-quic-pilot/1"
	RegisterTimeout = 3 * time.Second
)

// Kind 是错误分类，上层据此决定是否回落 WSS。
type Kind uint8

const (
	KindArgs Kind = iota + 1
	KindDial
	KindTimeout
	KindRejected
	KindStream
	KindProtocol
)

// Code 是可打印的稳定错误码，不含密钥材料，也不回显服务端原文。
const (
	CodeArgs             = "invalid-args"
	CodeDial             = "dial-failed"
	CodeRegisterTimeout  = "register-timeout"
	CodeRegisterRejected = "register-rejected"
	CodeRegisterFrame    = "register-frame-error"
	CodeStream           = "stream-error"
)

// Error 带分类与稳定码；cause 只用于 errors.Is/As，打印时只看 Code/Detail。
type Error struct {
	Kind   Kind
	Code   string
	Detail string
	cause  error
}

func (e *Error) Error() string {
	if e.Detail != "" {
		return "quic-pilot: " + e.Code + ": " + e.Detail
	}
	return "quic-pilot: " + e.Code
}

func (e *Error) Unwrap() error { return e.cause }

func IsTimeout(err error) bool  { return isKind(err, KindTimeout) }
func IsRejected(err error) bool { return isKind(err, KindRejected) }
func IsStream(err error) bool   { return isKind(err, KindStream) }

func isKind(err error, k Kind) bool {
	var e *Error
	return errors.As(err, &e) && e.Kind == k
}

// CodeOf 给 CLI/上层打印用，未知错误一律归到 stream-error。
func CodeOf(err error) string {
	var e *Error
	if errors.As(err, &e) && e.Code != "" {
		return e.Code
	}
	return CodeStream
}

// 服务端 code 只在形如小写标识符时才带进 Detail，避免把对端原文直接打到日志。
var safeCode = regexp.MustCompile(`^[a-z0-9_]{1,64}$`)

// Conn 是一条完成注册的试点连接。并发安全：Close 可多次调用。
type Conn struct {
	qc        *quic.Conn
	closeOnce sync.Once
}

// DataStream 是一条可读写的试点数据双向流。
type DataStream interface {
	io.Reader
	io.Writer
	io.Closer
	SetReadDeadline(time.Time) error
}

// Dial 拨号并完成注册；path 留空。需要 WS 升级路径时用 DialWithPath。
func Dial(ctx context.Context, addr, instanceID, secret string) (*Conn, error) {
	return DialWithPath(ctx, addr, instanceID, secret, "")
}

// DialWithPath 拨 UDP 地址、校验 ALPN，在首条双向流上发 register 帧并等 registered。
// 3 秒内没拿到 registered 就关链返回 timeout；被拒返回 rejected，帧异常返回 protocol。
func DialWithPath(ctx context.Context, addr, instanceID, secret, path string) (*Conn, error) {
	return DialWithPathHeaders(ctx, addr, instanceID, secret, path, nil)
}

// DialWithPathHeaders 与 DialWithPath 相同，另把 headers 写进注册帧交给中转：
// 中转按白名单挑出 accept / content-type / x-dsh-device / x-dsh-instance 与两枚设备凭据头，
// 随 WS_UPGRADE 一起发给宿主。空名字、空值的项直接丢掉，不改变顺序语义（头本身无序）。
func DialWithPathHeaders(ctx context.Context, addr, instanceID, secret, path string, headers map[string]string) (*Conn, error) {
	if addr == "" || instanceID == "" {
		return nil, &Error{Kind: KindArgs, Code: CodeArgs, Detail: "addr/instanceId required"}
	}
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, &Error{Kind: KindArgs, Code: CodeArgs, Detail: "addr must be host:port"}
	}
	tlsConf := &tls.Config{
		NextProtos: []string{ALPN},
		ServerName: host,
		// 试点专用：服务端自签证书，显式跳过校验。绝不可复制到生产链路，见包注释。
		InsecureSkipVerify: true, // #nosec G402 -- pilot only
		MinVersion:         tls.VersionTLS13,
	}
	qc, err := quic.DialAddr(ctx, addr, tlsConf, &quic.Config{
		HandshakeIdleTimeout: RegisterTimeout,
		MaxIdleTimeout:       30 * time.Second,
		// 不开 0-RTT，也不做连接迁移
	})
	if err != nil {
		return nil, &Error{Kind: KindDial, Code: CodeDial, cause: err}
	}
	c := &Conn{qc: qc}

	regCtx, cancel := context.WithTimeout(ctx, RegisterTimeout)
	defer cancel()
	s, err := qc.OpenStreamSync(regCtx)
	if err != nil {
		return nil, c.abort(registerFail(regCtx, err))
	}
	_ = s.SetReadDeadline(time.Now().Add(RegisterTimeout))
	payload, err := json.Marshal(registerPayload{
		InstanceID: instanceID,
		Secret:     secret,
		Path:       path,
		Headers:    cleanHeaders(headers),
	})
	if err != nil {
		return nil, c.abort(&Error{Kind: KindProtocol, Code: CodeRegisterFrame, cause: err})
	}
	if _, err := s.Write(encodeFrame(frameRegister, 0, payload)); err != nil {
		return nil, c.abort(registerFail(regCtx, err))
	}
	_ = s.Close() // 只关发送方向，让服务端知道注册帧已结束；回读仍在同一条流上
	f, err := readFrame(s)
	if err != nil {
		return nil, c.abort(registerFail(regCtx, err))
	}
	if f.typ != frameRegistered || f.id != 0 {
		return nil, c.abort(&Error{Kind: KindProtocol, Code: CodeRegisterFrame, Detail: "unexpected reply frame"})
	}
	var reply registeredPayload
	if err := json.Unmarshal(f.payload, &reply); err != nil {
		return nil, c.abort(&Error{Kind: KindProtocol, Code: CodeRegisterFrame, cause: err})
	}
	if !reply.OK {
		e := &Error{Kind: KindRejected, Code: CodeRegisterRejected}
		if safeCode.MatchString(reply.Code) {
			e.Detail = reply.Code
		}
		return nil, c.abort(e)
	}
	return c, nil
}

// cleanHeaders 去掉空名字 / 空值那一类没意义的项；不在这里裁剪长度或重排——
// 白名单与上限都在中转，客户端只负责把调用方给的凭据原样带上。
func cleanHeaders(headers map[string]string) map[string]string {
	if len(headers) == 0 {
		return nil
	}
	cleaned := make(map[string]string, len(headers))
	for name, value := range headers {
		name = strings.TrimSpace(name)
		value = strings.TrimSpace(value)
		if name == "" || value == "" {
			continue
		}
		cleaned[name] = value
	}
	if len(cleaned) == 0 {
		return nil
	}
	return cleaned
}

// OpenDataStream 注册成功后开一条新的双向流给试点数据用。
func (c *Conn) OpenDataStream(ctx context.Context) (DataStream, error) {
	s, err := c.qc.OpenStreamSync(ctx)
	if err != nil {
		return nil, &Error{Kind: KindStream, Code: CodeStream, cause: err}
	}
	return s, nil
}

// Close 关闭整条连接。
func (c *Conn) Close() error {
	var err error
	c.closeOnce.Do(func() { err = c.qc.CloseWithError(0, "quic-pilot done") })
	return err
}

// abort 在注册失败时立刻关链：不留半注册的连接占用中转实例，也便于上层马上回落。
func (c *Conn) abort(err error) error {
	_ = c.qc.CloseWithError(1, "register failed")
	return err
}

func registerFail(regCtx context.Context, err error) error {
	if errors.Is(regCtx.Err(), context.DeadlineExceeded) || errors.Is(err, context.DeadlineExceeded) {
		return &Error{Kind: KindTimeout, Code: CodeRegisterTimeout, cause: err}
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return &Error{Kind: KindTimeout, Code: CodeRegisterTimeout, cause: err}
	}
	return &Error{Kind: KindProtocol, Code: CodeRegisterFrame, cause: err}
}
