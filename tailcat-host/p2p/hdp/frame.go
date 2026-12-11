// 2026-12-09：鸿蒙数据面（hdp）的一帧一线格式与 AEAD 封包。
//
// 这一层只认字节：帧头是明文、固定 30 字节，载荷走 AES-256-GCM。头同时作为 AAD，
// 所以 streamId / seq / ack / window 任何一位被改都会在解包时失败。
//
// 为什么不做 WireGuard 兼容：鸿蒙侧没有 BLAKE2s，也没有用户态 IP 栈；我们要的只是
// 「一条 TCP 连接一条流，流到电脑的本机端口」，不需要 IP 层，也不需要和三端的
// WireGuard 互通。帧里没有 IP 地址、没有路由信息，只有流号和序号。

package hdp

import (
	"crypto/cipher"
	"encoding/binary"
	"errors"
)

// 线上常量。改任何一个都要同步改手机侧实现与设计文档。
const (
	// Magic 是每帧头两个字节，用来和同一块 UDP socket 上的 STUN、探针、WireGuard 分流。
	Magic uint16 = 0x4844
	// Version 是协议版本；版本不同直接判畸形，不做兼容协商。
	Version byte = 1
	// HeaderLen 是明文帧头长度。
	HeaderLen = 30
	// TagLen 是 GCM tag 长度。
	TagLen = 16
	// MaxFrameLen 是一个 UDP 数据报的上限。1200 是现有隧道的 MTU：1200 字节的
	// UDP 载荷加上 IPv6/UDP 头仍在 1280 的常见路径 MTU 内，不需要分片。
	MaxFrameLen = 1200
	// MaxPayloadLen 是单帧能带的明文字节数。
	MaxPayloadLen = MaxFrameLen - HeaderLen - TagLen
	// WindowFrames 是每个流固定的收发窗口，单位是帧。64 帧约 72 KB，
	// 在 50 ms RTT 上约 1.4 MB/s；先固定，等真机 RTT 与丢包率出来再调。
	WindowFrames = 64
	// ReplayWindow 是接收侧防重放的位图宽度（帧号）。
	ReplayWindow = 64
)

// FrameType 是帧类型。
type FrameType uint8

const (
	// TypeHello 是客户端第一发：临时公钥、身份公钥、目标端口、盐。不加密。
	TypeHello FrameType = 0x01
	// TypeHelloAck 是电脑侧回包：临时公钥与 16 字节确认标签。不加密。
	TypeHelloAck FrameType = 0x02
	// TypeOpen 开一条流，占用流序号 0。
	TypeOpen FrameType = 0x10
	// TypeData 携带应用字节。
	TypeData FrameType = 0x11
	// TypeAck 只带累积确认和窗口，不占流序号。
	TypeAck FrameType = 0x12
	// TypeFin 半关闭，占一个流序号。
	TypeFin FrameType = 0x13
	// TypeRst 立刻中止，flags 低 4 位是原因码。
	TypeRst FrameType = 0x14
	// TypePing 是会话级保活，走 streamId 0。
	TypePing FrameType = 0x15
	// TypePong 是 TypePing 的应答。
	TypePong FrameType = 0x16
)

// RST 原因码。只用于本地日志与回退判断，不参与重试决策。
const (
	ResetRefused  uint8 = 1 // 电脑侧不愿开这条流（本机拨不通目标端口）
	ResetNoStream uint8 = 2 // 收到了没有对应流的帧
	ResetTimeout  uint8 = 3 // 重传次数用尽
	ResetIdle     uint8 = 4 // 会话空闲超时
	ResetProtocol uint8 = 5 // 对端违反协议
)

var (
	// ErrNotHDP 表示这不是 hdp 的包；分流器据此交给别的处理者。
	ErrNotHDP = errors.New("hdp: not an hdp frame")
	// ErrMalformed 表示帧头或长度不合法，整包丢弃。
	ErrMalformed = errors.New("hdp: malformed frame")
	// ErrTooLarge 表示单帧或单段载荷超过上限。
	ErrTooLarge = errors.New("hdp: frame too large")
	// ErrAuth 表示 GCM 解包失败：密钥不对、密文被改、或头被改。
	ErrAuth = errors.New("hdp: authentication failed")
	// ErrProtocol 表示对端发了这个状态不该出现的帧。
	ErrProtocol = errors.New("hdp: protocol violation")
	// ErrHandshake 表示会话还没建立或握手已失败。
	ErrHandshake = errors.New("hdp: handshake not established")
	// ErrStream 表示流不存在、已关闭或方向已关。
	ErrStream = errors.New("hdp: stream not writable")
	// ErrClosed 表示会话已经收尾。
	ErrClosed = errors.New("hdp: session closed")
)

// Header 是明文帧头。Length 是密文长度（明文 + 16 字节 tag），由 Seal 填写。
type Header struct {
	Type     FrameType
	Flags    uint8
	StreamID uint32
	// FrameSeq 是发送方向内单调递增的帧号，从 1 起，只用于 nonce 与防重放。
	// 重传必须换一个新帧号，否则 GCM 会复用 nonce。
	FrameSeq uint64
	// StreamSeq 是流内序号，累计确认与重传都以它为准。
	StreamSeq uint32
	// Ack 是「下一个期望的流内序号」，即累积确认。
	Ack uint32
	// Window 是本流接收方还能收多少帧。
	Window uint16
	// Length 是密文长度。
	Length uint16
}

func (t FrameType) valid() bool {
	switch t {
	case TypeHello, TypeHelloAck, TypeOpen, TypeData, TypeAck,
		TypeFin, TypeRst, TypePing, TypePong:
		return true
	}
	return false
}

// appendBinary 把帧头按大端写到 dst 后面。
func (h Header) appendBinary(dst []byte) []byte {
	var buf [HeaderLen]byte
	binary.BigEndian.PutUint16(buf[0:2], Magic)
	buf[2] = Version
	buf[3] = byte(h.Type)
	buf[4] = h.Flags
	buf[5] = 0 // 保留位，必须为 0
	binary.BigEndian.PutUint32(buf[6:10], h.StreamID)
	binary.BigEndian.PutUint64(buf[10:18], h.FrameSeq)
	binary.BigEndian.PutUint32(buf[18:22], h.StreamSeq)
	binary.BigEndian.PutUint32(buf[22:26], h.Ack)
	binary.BigEndian.PutUint16(buf[26:28], h.Window)
	binary.BigEndian.PutUint16(buf[28:30], h.Length)
	return append(dst, buf[:]...)
}

// Handles 判断一个数据报是不是 hdp 帧。分流器在解析之前先用它，避免把非 hdp 的包
// 送进解密路径。
func Handles(pkt []byte) bool {
	return len(pkt) >= 2 && binary.BigEndian.Uint16(pkt[0:2]) == Magic
}

// ParsePacket 拆帧头并做全部静态校验，返回的载荷仍是密文（若 Type 是加密帧）。
//
// 校验顺序：长度、magic、版本、类型、载荷长度、总长上限。先认 magic 再认其余，
// 是为了让同一块 socket 上的其它协议包能以 ErrNotHDP 原样退回去。
func ParsePacket(pkt []byte) (Header, []byte, error) {
	// 先认 magic：非 hdp 的包（探针、WireGuard、甚至短串）要被分流器原样退回去。
	if len(pkt) >= 2 && binary.BigEndian.Uint16(pkt[0:2]) != Magic {
		return Header{}, nil, ErrNotHDP
	}
	if len(pkt) < HeaderLen {
		return Header{}, nil, ErrMalformed
	}
	if pkt[2] != Version {
		return Header{}, nil, ErrMalformed
	}
	if pkt[5] != 0 {
		return Header{}, nil, ErrMalformed
	}
	h := Header{
		Type:      FrameType(pkt[3]),
		Flags:     pkt[4],
		StreamID:  binary.BigEndian.Uint32(pkt[6:10]),
		FrameSeq:  binary.BigEndian.Uint64(pkt[10:18]),
		StreamSeq: binary.BigEndian.Uint32(pkt[18:22]),
		Ack:       binary.BigEndian.Uint32(pkt[22:26]),
		Window:    binary.BigEndian.Uint16(pkt[26:28]),
		Length:    binary.BigEndian.Uint16(pkt[28:30]),
	}
	if !h.Type.valid() {
		return Header{}, nil, ErrMalformed
	}
	if len(pkt) > MaxFrameLen {
		return Header{}, nil, ErrTooLarge
	}
	if int(h.Length) != len(pkt)-HeaderLen {
		return Header{}, nil, ErrMalformed
	}
	return h, pkt[HeaderLen:], nil
}

// MarshalFrame 拼一个不加密的帧，只用于 HELLO / HELLO_ACK。
func MarshalFrame(h Header, payload []byte) ([]byte, error) {
	if len(payload) > MaxFrameLen-HeaderLen {
		return nil, ErrTooLarge
	}
	h.Length = uint16(len(payload))
	out := h.appendBinary(make([]byte, 0, HeaderLen+len(payload)))
	return append(out, payload...), nil
}

// SealFrame 加密一帧。帧头里除 Length 外的字段都由调用方填好。
func SealFrame(aead cipher.AEAD, h Header, plaintext []byte) ([]byte, error) {
	if len(plaintext) > MaxPayloadLen {
		return nil, ErrTooLarge
	}
	h.Length = uint16(len(plaintext) + TagLen)
	header := h.appendBinary(make([]byte, 0, HeaderLen))
	out := make([]byte, HeaderLen, HeaderLen+int(h.Length))
	copy(out, header)
	nonce := nonceFor(h.FrameSeq)
	return aead.Seal(out, nonce[:], plaintext, header), nil
}

// OpenFrame 校验并解密一帧。失败只说明这一包不能用，调用方不应因此拆会话。
func OpenFrame(aead cipher.AEAD, pkt []byte) (Header, []byte, error) {
	h, ciphertext, err := ParsePacket(pkt)
	if err != nil {
		return Header{}, nil, err
	}
	nonce := nonceFor(h.FrameSeq)
	plaintext, err := aead.Open(nil, nonce[:], ciphertext, pkt[:HeaderLen])
	if err != nil {
		return Header{}, nil, ErrAuth
	}
	return h, plaintext, nil
}

// nonceFor 用帧号拼 12 字节 nonce：高 4 字节为 0，低 8 字节大端。
//
// 两个方向用不同的密钥，所以同一个帧号在两边各用一次也不会撞 nonce。加密帧的
// 帧号从 1 起、单调递增，重传换新号，因此一帧一个 nonce。
func nonceFor(seq uint64) [12]byte {
	var nonce [12]byte
	binary.BigEndian.PutUint64(nonce[4:], seq)
	return nonce
}

// replayWindow 是一个 64 位的滑动位图：位 0 是见过的最大帧号，往高位是更旧的帧。
// 超出窗口的旧帧一律拒绝。乱序在新窗口内的帧照收。
type replayWindow struct {
	max  uint64
	bits uint64
	seen bool
}

func (w *replayWindow) accept(seq uint64) bool {
	if seq == 0 {
		return false
	}
	if !w.seen {
		w.seen = true
		w.max = seq
		w.bits = 1
		return true
	}
	if seq > w.max {
		shift := seq - w.max
		if shift >= ReplayWindow {
			w.bits = 1
		} else {
			w.bits = w.bits<<shift | 1
		}
		w.max = seq
		return true
	}
	delta := w.max - seq
	if delta >= ReplayWindow {
		return false
	}
	mask := uint64(1) << delta
	if w.bits&mask != 0 {
		return false
	}
	w.bits |= mask
	return true
}

// isHandshake 判断是不是明文握手帧。
func (t FrameType) isHandshake() bool {
	return t == TypeHello || t == TypeHelloAck
}
