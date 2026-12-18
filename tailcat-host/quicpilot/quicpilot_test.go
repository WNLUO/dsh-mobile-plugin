// 试点客户端测试：UDP 回环上的 fake QUIC server，覆盖注册帧字节、3 秒超时关链与数据回显。
package quicpilot

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"math/big"
	"net"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/quic-go/quic-go"
)

func serverTLSConfig(t *testing.T, alpn string) *tls.Config {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "quic-pilot-test"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
		DNSNames:     []string{"localhost"},
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, &tmpl, &tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return &tls.Config{
		Certificates: []tls.Certificate{{Certificate: [][]byte{der}, PrivateKey: key}},
		NextProtos:   []string{alpn},
		MinVersion:   tls.VersionTLS13,
	}
}

// startFakeServer 在 UDP 回环上起一个真 QUIC listener；handler 每条连接一个 goroutine。
func startFakeServer(t *testing.T, alpn string, handler func(context.Context, *quic.Conn)) string {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	ln, err := quic.ListenAddr("127.0.0.1:0", serverTLSConfig(t, alpn), &quic.Config{})
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	go func() {
		for {
			conn, err := ln.Accept(ctx)
			if err != nil {
				return
			}
			go handler(ctx, conn)
		}
	}()
	t.Cleanup(func() {
		cancel()
		_ = ln.Close()
	})
	return ln.Addr().String()
}

func TestRegisterFrameBytes(t *testing.T) {
	want := registerPayload{
		InstanceID: "inst-7",
		Secret:     "s3cret",
		Path:       "/api/mobile/v1/preview?port=5173",
		Headers: map[string]string{
			"x-dsh-device-credential": "t1.1234.abcd",
			"authorization":           "Bearer t1.1234.abcd",
		},
	}
	payload, err := json.Marshal(want)
	if err != nil {
		t.Fatal(err)
	}
	wire := encodeFrame(frameRegister, 0, payload)
	if wire[0] != 0x01 {
		t.Fatalf("type = %#x, want 0x01", wire[0])
	}
	if id := binary.BigEndian.Uint32(wire[1:5]); id != 0 {
		t.Fatalf("id = %d, want 0", id)
	}
	if n := binary.BigEndian.Uint32(wire[5:9]); n != uint32(len(payload)) {
		t.Fatalf("length = %d, want %d", n, len(payload))
	}
	if len(wire) != frameHeaderLen+len(payload) {
		t.Fatalf("frame len = %d, want %d", len(wire), frameHeaderLen+len(payload))
	}
	var back registerPayload
	if err := json.Unmarshal(wire[frameHeaderLen:], &back); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(back, want) {
		t.Fatalf("payload round trip = %+v, want %+v", back, want)
	}

	bare, err := json.Marshal(registerPayload{InstanceID: "i", Secret: "s"})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(bare), "path") {
		t.Fatalf("empty path must be omitted, got %s", bare)
	}
	if strings.Contains(string(bare), "headers") {
		t.Fatalf("empty headers must be omitted, got %s", bare)
	}

	replyWire := encodeFrame(frameRegistered, 0, []byte(`{"ok":true}`))
	f, err := readFrame(bytes.NewReader(replyWire))
	if err != nil {
		t.Fatal(err)
	}
	if f.typ != frameRegistered || f.id != 0 || string(f.payload) != `{"ok":true}` {
		t.Fatalf("reply frame = %+v", f)
	}
}

func TestDialAndDataRoundTrip(t *testing.T) {
	got := make(chan registerPayload, 1)
	addr := startFakeServer(t, ALPN, func(ctx context.Context, c *quic.Conn) {
		reg, err := c.AcceptStream(ctx)
		if err != nil {
			return
		}
		f, err := readFrame(reg)
		if err != nil {
			return
		}
		if f.typ != frameRegister || f.id != 0 {
			return
		}
		var rp registerPayload
		if json.Unmarshal(f.payload, &rp) != nil {
			return
		}
		got <- rp
		_, _ = reg.Write(encodeFrame(frameRegistered, 0, []byte(`{"ok":true}`)))
		_ = reg.Close()

		data, err := c.AcceptStream(ctx)
		if err != nil {
			return
		}
		_, _ = io.Copy(data, data) // 服务端回显
		_ = data.Close()
	})

	want := registerPayload{
		InstanceID: "inst-7",
		Secret:     "s3cret",
		Path:       "/api/mobile/v1/preview?port=5173",
		Headers: map[string]string{
			"x-dsh-device-credential": "t1.1234.abcd",
			"authorization":           "Bearer t1.1234.abcd",
		},
	}
	conn, err := DialWithPathHeaders(context.Background(), addr, want.InstanceID, want.Secret, want.Path, want.Headers)
	if err != nil {
		t.Fatalf("DialWithPathHeaders: %v", err)
	}
	defer conn.Close()

	select {
	case rp := <-got:
		if !reflect.DeepEqual(rp, want) {
			t.Fatalf("server saw register %+v, want %+v", rp, want)
		}
		// 宿主侧预览路由要再判一次鉴权，凭据头没到就等于这条流必 401。
		if rp.Headers["x-dsh-device-credential"] != "t1.1234.abcd" {
			t.Fatalf("凭据头没有到注册帧里：%+v", rp.Headers)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("server never saw register frame")
	}

	stream, err := conn.OpenDataStream(context.Background())
	if err != nil {
		t.Fatalf("OpenDataStream: %v", err)
	}
	msg := []byte("hello quic pilot 中文\x00\xff")
	if _, err := stream.Write(msg); err != nil {
		t.Fatal(err)
	}
	if err := stream.Close(); err != nil { // 关发送方向，等服务端回显
		t.Fatal(err)
	}
	echo, err := io.ReadAll(stream)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(echo, msg) {
		t.Fatalf("echo = %q, want %q", echo, msg)
	}
}

func TestRegisterTimeoutClosesConnection(t *testing.T) {
	sawClose := make(chan struct{}, 1)
	addr := startFakeServer(t, ALPN, func(_ context.Context, c *quic.Conn) {
		_, _ = c.AcceptStream(context.Background()) // 收下注册流但故意不回 registered
		<-c.Context().Done()
		select {
		case sawClose <- struct{}{}:
		default:
		}
	})

	start := time.Now()
	_, err := Dial(context.Background(), addr, "inst", "sec")
	if !IsTimeout(err) {
		t.Fatalf("Dial error = %v, want timeout", err)
	}
	if code := CodeOf(err); code != CodeRegisterTimeout {
		t.Fatalf("code = %q, want %q", code, CodeRegisterTimeout)
	}
	if elapsed := time.Since(start); elapsed < 2500*time.Millisecond {
		t.Fatalf("timed out after %s, want ~3s", elapsed)
	}
	select {
	case <-sawClose:
	case <-time.After(2 * time.Second):
		t.Fatal("client did not close the connection on register timeout")
	}
}

func TestRegisterRejected(t *testing.T) {
	addr := startFakeServer(t, ALPN, func(ctx context.Context, c *quic.Conn) {
		s, err := c.AcceptStream(ctx)
		if err != nil {
			return
		}
		_, _ = readFrame(s)
		_, _ = s.Write(encodeFrame(frameRegistered, 0, []byte(`{"ok":false,"code":"bad_register_secret"}`)))
		_ = s.Close()
	})
	_, err := Dial(context.Background(), addr, "inst", "wrong")
	if !IsRejected(err) {
		t.Fatalf("Dial error = %v, want rejected", err)
	}
	if code := CodeOf(err); code != CodeRegisterRejected {
		t.Fatalf("code = %q, want %q", code, CodeRegisterRejected)
	}
	var pe *Error
	if !errors.As(err, &pe) || pe.Detail != "bad_register_secret" {
		t.Fatalf("server code detail = %+v", pe)
	}
}

func TestALPNMismatchFailsDial(t *testing.T) {
	addr := startFakeServer(t, "dsh-other/1", func(context.Context, *quic.Conn) {})
	_, err := Dial(context.Background(), addr, "inst", "sec")
	if err == nil {
		t.Fatal("dial with wrong ALPN must fail")
	}
	if code := CodeOf(err); code != CodeDial {
		t.Fatalf("code = %q, want %q (err: %v)", code, CodeDial, err)
	}
}
