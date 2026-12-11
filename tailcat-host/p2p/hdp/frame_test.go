// 2026-12-09：hdp 帧格式与 AEAD 的离线守卫：往返、畸形、超长、截断、篡改、重放窗口。
package hdp

import (
	"bytes"
	"crypto/rand"
	"encoding/binary"
	"errors"
	"testing"
)

func TestFrameRoundTrip(t *testing.T) {
	aead, err := newAEAD(bytes.Repeat([]byte{7}, 32))
	if err != nil {
		t.Fatal(err)
	}
	types := []FrameType{TypeOpen, TypeData, TypeAck, TypeFin, TypeRst, TypePing, TypePong}
	for _, typ := range types {
		h := Header{
			Type:      typ,
			Flags:     ResetTimeout,
			StreamID:  3,
			FrameSeq:  42,
			StreamSeq: 7,
			Ack:       9,
			Window:    60,
		}
		payload := []byte("the quick brown fox")
		pkt, err := SealFrame(aead, h, payload)
		if err != nil {
			t.Fatalf("%v: seal: %v", typ, err)
		}
		if len(pkt) > MaxFrameLen {
			t.Fatalf("%v: 帧长 %d 超过上限", typ, len(pkt))
		}
		got, pt, err := OpenFrame(aead, pkt)
		if err != nil {
			t.Fatalf("%v: open: %v", typ, err)
		}
		if got.Type != typ || got.StreamID != 3 || got.FrameSeq != 42 ||
			got.StreamSeq != 7 || got.Ack != 9 || got.Window != 60 || got.Flags != ResetTimeout {
			t.Fatalf("%v: 帧头往返不一致: %+v", typ, got)
		}
		if !bytes.Equal(pt, payload) {
			t.Fatalf("%v: 载荷往返不一致", typ)
		}
	}
}

func TestHandshakeFrameLayout(t *testing.T) {
	h := hello{
		Ephemeral: [32]byte{1},
		Identity:  [32]byte{2},
		Salt:      [16]byte{3},
	}
	body := h.marshal()
	if len(body) != helloBodyLen {
		t.Fatalf("HELLO body 长度 %d，期望 %d", len(body), helloBodyLen)
	}
	if !bytes.Equal(body[64:80], h.Salt[:]) {
		t.Fatalf("盐不在约定偏移")
	}
	pkt, err := MarshalFrame(Header{Type: TypeHello}, body)
	if err != nil {
		t.Fatal(err)
	}
	got, payload, err := ParsePacket(pkt)
	if err != nil {
		t.Fatal(err)
	}
	if got.Type != TypeHello || got.FrameSeq != 0 || !bytes.Equal(payload, body) {
		t.Fatalf("HELLO 帧头不对: %+v", got)
	}
	parsed, err := parseHello(payload)
	if err != nil || parsed.Salt != h.Salt || parsed.Ephemeral != h.Ephemeral {
		t.Fatalf("HELLO 解析不一致: %+v %v", parsed, err)
	}
	if _, err := MarshalFrame(Header{Type: TypeHello}, make([]byte, MaxFrameLen-HeaderLen+1)); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("明文超长应回 ErrTooLarge，得到 %v", err)
	}
}

func TestFrameMalformed(t *testing.T) {
	aead, err := newAEAD(bytes.Repeat([]byte{7}, 32))
	if err != nil {
		t.Fatal(err)
	}
	valid, err := SealFrame(aead, Header{Type: TypeData, StreamID: 1, FrameSeq: 1, StreamSeq: 1}, []byte("x"))
	if err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		name string
		pkt  []byte
		want error
	}{
		{"空包", nil, ErrMalformed},
		{"短于帧头", valid[:HeaderLen-1], ErrMalformed},
		{"magic 不对", flip(valid, 0), ErrNotHDP},
		{"版本不对", flip(valid, 2), ErrMalformed},
		{"保留位非零", flip(valid, 5), ErrMalformed},
		{"未知类型", flip(valid, 3), ErrMalformed},
		{"长度字段偏大", bumpLength(valid, 1), ErrMalformed},
		{"长度字段偏小", bumpLength(valid, -1), ErrMalformed},
		{"截断一字节", valid[:len(valid)-1], ErrMalformed},
	}
	for _, tc := range cases {
		if _, _, err := ParsePacket(tc.pkt); !errors.Is(err, tc.want) {
			t.Errorf("%s: 期望 %v，得到 %v", tc.name, tc.want, err)
		}
	}
	// 总长超过 MaxFrameLen：帧头自称的长度与实际一致，也要在超长这一步挡住。
	huge := make([]byte, MaxFrameLen+1)
	binary.BigEndian.PutUint16(huge[0:2], Magic)
	huge[2] = Version
	huge[3] = byte(TypeData)
	binary.BigEndian.PutUint16(huge[28:30], uint16(MaxFrameLen+1-HeaderLen))
	if _, _, err := ParsePacket(huge); !errors.Is(err, ErrTooLarge) {
		t.Errorf("超长帧: 期望 ErrTooLarge，得到 %v", err)
	}
}

func TestFrameTamper(t *testing.T) {
	aead, err := newAEAD(bytes.Repeat([]byte{7}, 32))
	if err != nil {
		t.Fatal(err)
	}
	pkt, err := SealFrame(aead, Header{Type: TypeData, StreamID: 3, FrameSeq: 1, StreamSeq: 1}, []byte("payload"))
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := OpenFrame(aead, flip(pkt, len(pkt)-1)); !errors.Is(err, ErrAuth) {
		t.Errorf("密文改一位应回 ErrAuth，得到 %v", err)
	}
	if _, _, err := OpenFrame(aead, flip(pkt, 8)); !errors.Is(err, ErrAuth) {
		t.Errorf("帧头改一位（AAD）应回 ErrAuth，得到 %v", err)
	}
	other, err := newAEAD(bytes.Repeat([]byte{8}, 32))
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := OpenFrame(other, pkt); !errors.Is(err, ErrAuth) {
		t.Errorf("换一把钥匙应回 ErrAuth，得到 %v", err)
	}
}

func TestSealRejectsOversize(t *testing.T) {
	aead, err := newAEAD(bytes.Repeat([]byte{7}, 32))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := SealFrame(aead, Header{Type: TypeData, FrameSeq: 1}, make([]byte, MaxPayloadLen+1)); !errors.Is(err, ErrTooLarge) {
		t.Fatalf("超长明文应回 ErrTooLarge，得到 %v", err)
	}
	if _, err := SealFrame(aead, Header{Type: TypeData, FrameSeq: 1}, make([]byte, MaxPayloadLen)); err != nil {
		t.Fatalf("刚好装满应成功: %v", err)
	}
}

func TestNonceHygiene(t *testing.T) {
	aead, err := newAEAD(bytes.Repeat([]byte{7}, 32))
	if err != nil {
		t.Fatal(err)
	}
	a, _ := SealFrame(aead, Header{Type: TypeData, FrameSeq: 1}, []byte("same"))
	b, _ := SealFrame(aead, Header{Type: TypeData, FrameSeq: 2}, []byte("same"))
	if bytes.Equal(a, b) {
		t.Fatal("不同帧号必须得到不同密文（nonce 不复用）")
	}
	n := nonceFor(0x0102030405060708)
	if binary.BigEndian.Uint64(n[4:]) != 0x0102030405060708 {
		t.Fatal("nonce 低 8 字节应是帧号")
	}
	if n[0] != 0 || n[1] != 0 || n[2] != 0 || n[3] != 0 {
		t.Fatal("nonce 高 4 字节应固定为 0")
	}
}

func TestReplayWindow(t *testing.T) {
	var w replayWindow
	for _, seq := range []uint64{1, 2, 3} {
		if !w.accept(seq) {
			t.Fatalf("顺序帧 %d 应被接受", seq)
		}
	}
	if w.accept(2) {
		t.Fatal("重复帧必须被拒")
	}
	if !w.accept(5) {
		t.Fatal("窗口内乱序帧应被接受")
	}
	if !w.accept(4) {
		t.Fatal("窗口内的空洞（4）应被接受")
	}
	if w.accept(3) {
		t.Fatal("已经收过的 3 必须被拒")
	}
	if !w.accept(6) {
		t.Fatal("新帧应被接受")
	}
	if w.accept(1) {
		t.Fatal("超出 64 位窗口的旧帧必须被拒")
	}
	var fresh replayWindow
	if fresh.accept(0) {
		t.Fatal("帧号 0 保留给握手，不能进加密窗口")
	}
	var far replayWindow
	far.accept(1)
	if !far.accept(1 + ReplayWindow + 10) {
		t.Fatal("远超窗口的新帧应接受并把位图重置")
	}
}

func TestHandles(t *testing.T) {
	aead, _ := newAEAD(bytes.Repeat([]byte{7}, 32))
	pkt, _ := SealFrame(aead, Header{Type: TypeData, FrameSeq: 1}, []byte("x"))
	if !Handles(pkt) {
		t.Fatal("hdp 帧应被认出")
	}
	if Handles([]byte("dsh-p2p-hole")) || Handles(nil) || Handles([]byte{0x48}) {
		t.Fatal("非 hdp 包不应被认出")
	}
}

func TestRandomKeySource(t *testing.T) {
	var key [32]byte
	if _, err := rand.Read(key[:]); err != nil {
		t.Fatalf("系统随机不可用: %v", err)
	}
}

// flip 改一位后返回新切片，避免污染原包。
func flip(pkt []byte, at int) []byte {
	out := append([]byte(nil), pkt...)
	out[at] ^= 0xff
	return out
}

// bumpLength 把帧头里的长度字段加减 delta，实际长度不变。
func bumpLength(pkt []byte, delta int) []byte {
	out := append([]byte(nil), pkt...)
	length := int(binary.BigEndian.Uint16(out[28:30])) + delta
	binary.BigEndian.PutUint16(out[28:30], uint16(length))
	return out
}
