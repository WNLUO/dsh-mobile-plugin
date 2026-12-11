// 2026-12-09：hdp 握手的离线向量：RFC 7748 的 X25519、RFC 5869 的 HKDF、
// 固定临时密钥下的双向派生与确认标签，以及错身份 / 错端口 / 重发 HELLO 的行为。
package hdp

import (
	"bytes"
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"testing"
	"time"

	"golang.org/x/crypto/curve25519"
)

func mustHex(t *testing.T, text string) []byte {
	t.Helper()
	raw, err := hex.DecodeString(text)
	if err != nil {
		t.Fatalf("hex: %v", err)
	}
	return raw
}

// X25519 的冻结向量（私钥为 32 个连续字节 00..1f，另一侧为 32 个 0x42；
// 公钥与共享秘密由 openssl 3 独立算出）。用来钉住「钳位、参数顺序、basepoint」没有被写反。
// 用来钉住「钳位、参数顺序、basepoint」没有被写反。
func TestX25519KnownAnswer(t *testing.T) {
	priv := bytesFrom(0, 32)
	privPub := mustHex(t, "8f40c5adb68f25624ae5b214ea767a6ec94d829d3d7b5e1ad1ba6f3e2138285f")
	other := bytes.Repeat([]byte{0x42}, 32)
	otherPub := mustHex(t, "132c442be010fbd57e72603328aa76e71fccc1503aae219327d14d9c9993f472")
	shared := mustHex(t, "df74fb6774ff4580846b253ea7883bdb1e09e708f0dc675cc207f4617a40f27a")

	gotPub, err := curve25519.X25519(priv, curve25519.Basepoint)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(gotPub, privPub) {
		t.Fatalf("公钥不对: %x", gotPub)
	}
	gotShared, err := curve25519.X25519(priv, otherPub)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(gotShared, shared) {
		t.Fatalf("共享秘密不对: %x", gotShared)
	}
	reverse, err := curve25519.X25519(other, privPub)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(reverse, shared) {
		t.Fatalf("两侧共享秘密不相等: %x", reverse)
	}
}

// bytesFrom 生成 start,start+1,... 共 n 字节。
func bytesFrom(start, n byte) []byte {
	out := make([]byte, n)
	for i := range out {
		out[i] = start + byte(i)
	}
	return out
}

// RFC 5869 A.1：HKDF-SHA256 的 extract + expand 标准答案。
func TestHKDFRFC5869(t *testing.T) {
	ikm := bytes.Repeat([]byte{0x0b}, 22)
	salt := mustHex(t, "000102030405060708090a0b0c")
	info := mustHex(t, "f0f1f2f3f4f5f6f7f8f9")
	prk, err := hkdf.Extract(sha256.New, ikm, salt)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := hex.EncodeToString(prk), "077709362c2e32df0ddc3f0dc47bba6390b6c73bb50f9c3122ec844ad7c2b3e5"; got != want {
		t.Fatalf("PRK: %s != %s", got, want)
	}
	okm, err := hkdf.Expand(sha256.New, prk, string(info), 42)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := hex.EncodeToString(okm), "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865"; got != want {
		t.Fatalf("OKM: %s != %s", got, want)
	}
}

// 固定私钥下重新走一遍「三组 DH → HKDF → 两个方向 AEAD」，证明两端的派生顺序一致。
func TestDeriveKeysBothRoles(t *testing.T) {
	clientStaticPriv := repeatedKey(0x11)
	hostStaticPriv := repeatedKey(0x22)
	clientEphPriv := [32]byte(sequenceBytes(1, 32))
	hostEphPriv := [32]byte(sequenceBytes(0x80, 32))
	clientStaticPub, _ := publicKey(clientStaticPriv)
	hostStaticPub, _ := publicKey(hostStaticPriv)
	clientEphPub, _ := publicKey(clientEphPriv)
	hostEphPub, _ := publicKey(hostEphPriv)
	var salt [16]byte
	copy(salt[:], sequenceBytes(0x41, 16))

	clientKeys, err := deriveKeys(roleClient, salt, clientStaticPriv, hostStaticPub, clientEphPriv, hostEphPub)
	if err != nil {
		t.Fatal(err)
	}
	serverKeys, err := deriveKeys(roleServer, salt, hostStaticPriv, clientStaticPub, hostEphPriv, clientEphPub)
	if err != nil {
		t.Fatal(err)
	}
	if clientKeys.confirm != serverKeys.confirm {
		t.Fatal("两端确认密钥不一致")
	}

	// 独立重算：顺序写在测试里，避免「两边一起写错」。
	ee, _ := curve25519.X25519(clientEphPriv[:], hostEphPub[:])
	cs, _ := curve25519.X25519(clientStaticPriv[:], hostEphPub[:])
	es, _ := curve25519.X25519(clientEphPriv[:], hostStaticPub[:])
	ikm := append(append(append([]byte{}, ee...), cs...), es...)
	c2hRaw, err := hkdf.Key(sha256.New, ikm, salt[:], "hdp-v1 c2h", 32)
	if err != nil {
		t.Fatal(err)
	}
	h2cRaw, err := hkdf.Key(sha256.New, ikm, salt[:], "hdp-v1 h2c", 32)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Equal(c2hRaw, h2cRaw) {
		t.Fatal("两个方向必须是不同的密钥")
	}
	expectedC2H, err := newAEAD(c2hRaw)
	if err != nil {
		t.Fatal(err)
	}
	packet, err := SealFrame(expectedC2H, Header{Type: TypeData, FrameSeq: 77, StreamID: 1, StreamSeq: 1}, []byte("x"))
	if err != nil {
		t.Fatal(err)
	}
	// 电脑侧的收包密钥必须是测试里独立算出的那一把。
	nonce := nonceFor(77)
	if _, err := serverKeys.c2h.Open(nil, nonce[:], packet[HeaderLen:], packet[:HeaderLen]); err != nil {
		t.Fatalf("独立重算的 c2h 打不开电脑侧收包: %v", err)
	}
	expectedConfirm := confirmTag(mustBytes(t, hkdfMust(t, ikm, salt[:], "hdp-v1 confirm")),
		clientEphPub, hostEphPub, salt)
	gotConfirm := confirmTag(clientKeys.confirm, clientEphPub, hostEphPub, salt)
	if gotConfirm != expectedConfirm {
		t.Fatal("确认标签与独立重算不一致")
	}
}

func hkdfMust(t *testing.T, ikm, salt []byte, info string) []byte {
	t.Helper()
	out, err := hkdf.Key(sha256.New, ikm, salt, info, 32)
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func mustBytes(t *testing.T, raw []byte) [32]byte {
	t.Helper()
	if len(raw) != 32 {
		t.Fatalf("需要 32 字节，得到 %d", len(raw))
	}
	var out [32]byte
	copy(out[:], raw)
	return out
}

// 固定随机源下的完整握手：HELLO 布局、确认标签、双向落定。
func TestHandshakeDeterministic(t *testing.T) {
	clientID := repeatedKey(0x11)
	hostID := repeatedKey(0x22)
	clientPub, _ := publicKey(clientID)
	hostPub, _ := publicKey(hostID)

	c2s := &packetQueue{}
	s2c := &packetQueue{}
	now := time.Unix(1_700_000_000, 0)
	clock := func() time.Time { return now }
	client, err := NewClient(Config{
		Identity: clientID, PeerIdentity: hostPub,
		Transport: c2s, Now: clock, Rand: &sequenceReader{next: 1},
	})
	if err != nil {
		t.Fatal(err)
	}
	server, err := NewServer(Config{
		Identity: hostID, PeerIdentity: clientPub, TargetPort: 8080,
		Transport: s2c, Now: clock, Rand: &sequenceReader{next: 0x80},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := client.Start(now); err != nil {
		t.Fatal(err)
	}
	helloPacket := c2s.take()
	h, payload, err := ParsePacket(helloPacket)
	if err != nil {
		t.Fatal(err)
	}
	if h.Type != TypeHello || h.StreamID != 0 || h.FrameSeq != 0 || h.Ack != 0 {
		t.Fatalf("HELLO 帧头不对: %+v", h)
	}
	clientEphPriv := [32]byte(sequenceBytes(1, 32))
	clientEphPub, _ := publicKey(clientEphPriv)
	var salt [16]byte
	copy(salt[:], sequenceBytes(33, 16))
	if !bytes.Equal(payload[0:32], clientEphPub[:]) {
		t.Fatal("HELLO 第一段应是客户端临时公钥")
	}
	if !bytes.Equal(payload[32:64], clientPub[:]) {
		t.Fatal("HELLO 第二段应是客户端身份公钥")
	}
	if !bytes.Equal(payload[64:80], salt[:]) {
		t.Fatal("HELLO 末尾 16 字节应是盐")
	}

	if err := server.ReadPacket(helloPacket, now); err != nil {
		t.Fatal(err)
	}
	ackPacket := s2c.take()
	if ackPacket == nil {
		t.Fatal("电脑侧没有回 HELLO_ACK")
	}
	hostEphPriv := [32]byte(sequenceBytes(0x80, 32))
	hostEphPub, _ := publicKey(hostEphPriv)
	ackHeader, ackBody, err := ParsePacket(ackPacket)
	if err != nil {
		t.Fatal(err)
	}
	if ackHeader.Type != TypeHelloAck || ackHeader.FrameSeq != 0 {
		t.Fatalf("HELLO_ACK 帧头不对: %+v", ackHeader)
	}
	ack, err := parseHelloAck(ackBody)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(ack.Ephemeral[:], hostEphPub[:]) {
		t.Fatal("HELLO_ACK 临时公钥不对")
	}
	expectedKeys, err := deriveKeys(roleServer, salt, hostID, clientPub, hostEphPriv, clientEphPub)
	if err != nil {
		t.Fatal(err)
	}
	wantConfirm := confirmTag(expectedKeys.confirm, clientEphPub, hostEphPub, salt)
	if ack.Confirm != wantConfirm {
		t.Fatal("确认标签不对")
	}

	if err := client.ReadPacket(ackPacket, now); err != nil {
		t.Fatal(err)
	}
	if !client.Established() {
		t.Fatal("客户端没有落定")
	}
	// 客户端落定后会立刻发一帧加密 PING，电脑侧收到它才算落定。
	ping := c2s.take()
	if ping == nil {
		t.Fatal("客户端没有发确认帧")
	}
	if err := server.ReadPacket(ping, now); err != nil {
		t.Fatal(err)
	}
	if !server.Established() {
		t.Fatal("电脑侧没有落定")
	}
	if client.keys.confirm != expectedKeys.confirm {
		t.Fatal("客户端派生出的确认密钥与电脑侧不一致")
	}
	// 重放的加密帧必须被丢掉，且不产生错误。
	if err := server.ReadPacket(ping, now); err != nil {
		t.Fatalf("重放帧应被静默丢弃，得到 %v", err)
	}
}

func TestHandshakeRejectsWrongPeer(t *testing.T) {
	clientID := repeatedKey(0x11)
	hostID := repeatedKey(0x22)
	clientPub, _ := publicKey(clientID)
	wrongPub, _ := publicKey(repeatedKey(0x33))

	c2s := &packetQueue{}
	s2c := &packetQueue{}
	now := time.Unix(1_700_000_000, 0)
	clock := func() time.Time { return now }
	client, err := NewClient(Config{
		Identity: clientID, PeerIdentity: wrongPub,
		Transport: c2s, Now: clock, Rand: &sequenceReader{next: 1},
	})
	if err != nil {
		t.Fatal(err)
	}
	server, err := NewServer(Config{
		Identity: hostID, PeerIdentity: clientPub, TargetPort: 8080,
		Transport: s2c, Now: clock, Rand: &sequenceReader{next: 0x80},
	})
	if err != nil {
		t.Fatal(err)
	}
	_ = client.Start(now)
	_ = server.ReadPacket(c2s.take(), now)
	ack := s2c.take()
	if ack == nil {
		t.Fatal("电脑侧应照常回 ACK")
	}
	if err := client.ReadPacket(ack, now); !errors.Is(err, ErrAuth) {
		t.Fatalf("错公钥应回 ErrAuth，得到 %v", err)
	}
	if client.State() != StateClosed {
		t.Fatal("确认失败后会话必须收尾")
	}
}

func TestServerRejectsUnknownIdentity(t *testing.T) {
	clientID := repeatedKey(0x11)
	hostPub, _ := publicKey(repeatedKey(0x22))
	clientPub, _ := publicKey(clientID)
	now := time.Unix(1_700_000_000, 0)
	clock := func() time.Time { return now }

	c2s := &packetQueue{}
	s2c := &packetQueue{}
	server, err := NewServer(Config{
		Identity: repeatedKey(0x22), PeerIdentity: clientPub, TargetPort: 8080,
		Transport: s2c, Now: clock, Rand: &sequenceReader{next: 0x80},
	})
	if err != nil {
		t.Fatal(err)
	}
	// 另一把身份公钥：静默丢弃，不回任何东西，也不落定。
	other, err := NewClient(Config{
		Identity: repeatedKey(0x44), PeerIdentity: hostPub,
		Transport: c2s, Now: clock, Rand: &sequenceReader{next: 1},
	})
	if err != nil {
		t.Fatal(err)
	}
	_ = other.Start(now)
	if err := server.ReadPacket(c2s.take(), now); err != nil {
		t.Fatalf("未知身份应静默丢弃，得到 %v", err)
	}
	if len(s2c.out) != 0 {
		t.Fatal("未知身份不该回包")
	}
}

func TestHelloRetransmitKeepsSameAck(t *testing.T) {
	clientID := repeatedKey(0x11)
	hostID := repeatedKey(0x22)
	clientPub, _ := publicKey(clientID)
	hostPub, _ := publicKey(hostID)
	now := time.Unix(1_700_000_000, 0)
	clock := func() time.Time { return now }
	c2s := &packetQueue{}
	s2c := &packetQueue{}
	client, _ := NewClient(Config{Identity: clientID, PeerIdentity: hostPub,
		Transport: c2s, Now: clock, Rand: &sequenceReader{next: 1}})
	server, _ := NewServer(Config{Identity: hostID, PeerIdentity: clientPub, TargetPort: 8080,
		Transport: s2c, Now: clock, Rand: &sequenceReader{next: 0x80}})
	_ = client.Start(now)
	hello := c2s.take()
	_ = server.ReadPacket(hello, now)
	first := s2c.take()
	if err := server.ReadPacket(hello, now); err != nil {
		t.Fatal(err)
	}
	second := s2c.take()
	if !bytes.Equal(first, second) {
		t.Fatal("重发的 HELLO 必须得到同一份 ACK，不能另生一把临时密钥")
	}
	if len(s2c.out) != 0 {
		t.Fatal("一次重发只该回一份 ACK")
	}
}

func TestClientHelloRetryGivesUp(t *testing.T) {
	clientID := repeatedKey(0x11)
	hostPub, _ := publicKey(repeatedKey(0x22))
	now := time.Unix(1_700_000_000, 0)
	clock := func() time.Time { return now }
	c2s := &packetQueue{}
	client, err := NewClient(Config{Identity: clientID, PeerIdentity: hostPub,
		Transport: c2s, Now: clock, Rand: &sequenceReader{next: 1}})
	if err != nil {
		t.Fatal(err)
	}
	if err := client.Start(now); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < handshakeAttempts-1; i++ {
		now = now.Add(handshakeRetry)
		if err := client.Tick(now); err != nil {
			t.Fatalf("第 %d 次重发不该失败: %v", i+2, err)
		}
	}
	now = now.Add(handshakeRetry)
	if err := client.Tick(now); !errors.Is(err, ErrHandshake) {
		t.Fatalf("三次无回音应判握手失败，得到 %v", err)
	}
	if client.State() != StateClosed {
		t.Fatal("握手失败后会话必须收尾")
	}
}
