// 2026-12-09：hdp 流层的离线场景：正常收发、丢包重传、乱序、窗口满、半关闭、
// 中止、拒绝、非法帧与保活。全部用假传输与可推进时钟，不碰真实 socket。
package hdp

import (
	"bytes"
	"errors"
	"testing"
	"time"
)

func TestNormalExchange(t *testing.T) {
	p := newPair(t)
	p.handshake()
	id := p.open()
	if got := p.sh.opened[0]; got.id != id || got.port != 8080 {
		t.Fatalf("OPEN 事件不对: %+v", got)
	}

	request := []byte("GET / HTTP/1.1\r\nHost: localhost\r\n\r\n")
	if err := p.client.Write(id, request, p.now); err != nil {
		t.Fatal(err)
	}
	p.flush()
	if !bytes.Equal(p.sh.data[id], request) {
		t.Fatalf("电脑侧收到的字节不一致: %q", p.sh.data[id])
	}

	response := []byte("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
	if err := p.server.Write(id, response, p.now); err != nil {
		t.Fatal(err)
	}
	p.flush()
	if !bytes.Equal(p.ch.data[id], response) {
		t.Fatalf("手机侧收到的字节不一致: %q", p.ch.data[id])
	}
	if len(p.client.streams[id].sendBuf) != 0 || len(p.server.streams[id].sendBuf) != 0 {
		t.Fatal("往返完成后不应还有未确认帧")
	}
}

func TestLossRetransmit(t *testing.T) {
	p := newPair(t)
	p.handshake()
	id := p.open()

	if err := p.client.Write(id, []byte("abc"), p.now); err != nil {
		t.Fatal(err)
	}
	if len(p.c2s.out) != 1 {
		t.Fatalf("应发出一帧，实际 %d", len(p.c2s.out))
	}
	first, _, err := ParsePacket(p.c2s.take())
	if err != nil {
		t.Fatal(err)
	}

	p.advance(100 * time.Millisecond)
	if err := p.client.Tick(p.now); err != nil {
		t.Fatal(err)
	}
	if len(p.c2s.out) != 0 {
		t.Fatal("未到重传时间不该重发")
	}
	p.advance(250 * time.Millisecond)
	if err := p.client.Tick(p.now); err != nil {
		t.Fatal(err)
	}
	if len(p.c2s.out) != 1 {
		t.Fatalf("应重传一帧，实际 %d", len(p.c2s.out))
	}
	resent := p.c2s.take()
	second, _, err := ParsePacket(resent)
	if err != nil {
		t.Fatal(err)
	}
	if second.StreamSeq != first.StreamSeq {
		t.Fatal("重传必须保持流序号不变")
	}
	if second.FrameSeq == first.FrameSeq {
		t.Fatal("重传必须换新帧号，否则 GCM 复用 nonce")
	}
	if err := p.server.ReadPacket(resent, p.now); err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(p.sh.data[id], []byte("abc")) {
		t.Fatalf("重传后电脑侧应收到 abc，实际 %q", p.sh.data[id])
	}
}

func TestOutOfOrderDelivery(t *testing.T) {
	p := newPair(t)
	p.handshake()
	id := p.open()
	for _, text := range []string{"a", "b", "c"} {
		if err := p.client.Write(id, []byte(text), p.now); err != nil {
			t.Fatal(err)
		}
	}
	if len(p.c2s.out) != 3 {
		t.Fatalf("应有三帧，实际 %d", len(p.c2s.out))
	}
	first := p.c2s.take()
	second := p.c2s.take()
	third := p.c2s.take()

	if err := p.server.ReadPacket(first, p.now); err != nil {
		t.Fatal(err)
	}
	if err := p.server.ReadPacket(third, p.now); err != nil {
		t.Fatal(err)
	}
	if got := string(p.sh.data[id]); got != "a" {
		t.Fatalf("空洞前的数据应先交付，实际 %q", got)
	}
	if err := p.server.ReadPacket(second, p.now); err != nil {
		t.Fatal(err)
	}
	if got := string(p.sh.data[id]); got != "abc" {
		t.Fatalf("补齐空洞后必须按序交付，实际 %q", got)
	}
}

func TestSendWindowAndCumulativeAck(t *testing.T) {
	p := newPair(t)
	p.handshake()
	id := p.open()

	p.client.streams[id].peerWindow = 2
	chunk := bytes.Repeat([]byte{0x41}, MaxPayloadLen)
	for i := 0; i < 5; i++ {
		if err := p.client.Write(id, chunk, p.now); err != nil {
			t.Fatal(err)
		}
	}
	if len(p.c2s.out) != 2 {
		t.Fatalf("窗口为 2 时最多两帧在途，实际 %d", len(p.c2s.out))
	}

	if err := p.client.ReadPacket(p.sealFromServer(Header{Type: TypeAck, StreamID: id, Ack: 2, Window: 2}, nil), p.now); err != nil {
		t.Fatal(err)
	}
	if len(p.c2s.out) != 3 {
		t.Fatalf("确认一帧后应再放一帧，实际在途 %d", len(p.c2s.out))
	}
	if err := p.client.ReadPacket(p.sealFromServer(Header{Type: TypeAck, StreamID: id, Ack: 3, Window: 2}, nil), p.now); err != nil {
		t.Fatal(err)
	}
	if len(p.c2s.out) != 4 {
		t.Fatalf("确认一帧后应再放一帧，实际 %d", len(p.c2s.out))
	}
	if err := p.client.ReadPacket(p.sealFromServer(Header{Type: TypeAck, StreamID: id, Ack: 4, Window: 2}, nil), p.now); err != nil {
		t.Fatal(err)
	}
	if len(p.c2s.out) != 5 {
		t.Fatalf("应已全部发出，实际 %d", len(p.c2s.out))
	}
	if err := p.client.ReadPacket(p.sealFromServer(Header{Type: TypeAck, StreamID: id, Ack: 6, Window: 2}, nil), p.now); err != nil {
		t.Fatal(err)
	}

	for len(p.c2s.out) > 0 {
		p.mustDeliver(p.c2s, p.server)
	}
	if got, want := len(p.sh.data[id]), 5*len(chunk); got != want {
		t.Fatalf("电脑侧应收满 %d 字节，实际 %d", want, got)
	}
}

func TestHalfClose(t *testing.T) {
	p := newPair(t)
	p.handshake()
	id := p.open()

	if err := p.client.Write(id, []byte("bye"), p.now); err != nil {
		t.Fatal(err)
	}
	if err := p.client.CloseWrite(id, p.now); err != nil {
		t.Fatal(err)
	}
	p.flush()
	if got := string(p.sh.data[id]); got != "bye" {
		t.Fatalf("半关闭前的数据应完整到达，实际 %q", got)
	}
	if !hasFIN(p.sh.fins, id) {
		t.Fatal("电脑侧应收到 FIN")
	}
	if p.client.streams[id] == nil {
		t.Fatal("只关了写方向，流不能整个消失")
	}

	if err := p.server.Write(id, []byte("still here"), p.now); err != nil {
		t.Fatal(err)
	}
	p.flush()
	if got := string(p.ch.data[id]); got != "still here" {
		t.Fatalf("半关闭后反方向仍可写，实际 %q", got)
	}

	if err := p.server.CloseWrite(id, p.now); err != nil {
		t.Fatal(err)
	}
	p.flush()
	if !hasFIN(p.ch.fins, id) {
		t.Fatal("手机侧应收到对方的 FIN")
	}
	if p.client.streams[id] != nil || p.server.streams[id] != nil {
		t.Fatal("两个方向都关了之后流应释放")
	}
	if !p.client.Established() || !p.server.Established() {
		t.Fatal("关一条流不该影响会话")
	}
}

func TestRetryExhaustedResetsStream(t *testing.T) {
	p := newPair(t)
	p.handshake()
	id := p.open()
	if err := p.client.Write(id, []byte("lost"), p.now); err != nil {
		t.Fatal(err)
	}
	p.c2s.out = nil // 这一帧永远不到对端，也不会有 ACK

	for i := 0; i <= maxRetries; i++ {
		p.c2s.out = nil // 之前的重传都当作丢包，最后一拍才该看到 RST
		p.advance(maxRTO + time.Second)
		if err := p.client.Tick(p.now); err != nil {
			t.Fatalf("第 %d 拍不该提前失败: %v", i+1, err)
		}
	}
	if _, ok := p.client.streams[id]; ok {
		t.Fatal("重传用尽后流必须释放")
	}
	if !hasReset(p.ch.resets, id, ResetTimeout) {
		t.Fatal("本地应收到超时的 RST 事件")
	}
	if len(p.c2s.out) == 0 {
		t.Fatal("应给对端留下最后一发 RST")
	}
	h, _, err := ParsePacket(p.c2s.take())
	if err != nil {
		t.Fatal(err)
	}
	if h.Type != TypeRst || h.StreamID != id || h.Flags != ResetTimeout {
		t.Fatalf("RST 形状不对: %+v", h)
	}
	if !p.client.Established() {
		t.Fatal("丢一条流不该拆会话")
	}
}

func TestResetStream(t *testing.T) {
	p := newPair(t)
	p.handshake()
	id := p.open()

	if err := p.client.ResetStream(id, ResetTimeout, p.now); err != nil {
		t.Fatal(err)
	}
	p.flush()
	if !hasReset(p.sh.resets, id, ResetTimeout) {
		t.Fatal("电脑侧应收到 RST 与原因码")
	}
	if _, ok := p.client.streams[id]; ok {
		t.Fatal("本端 RST 后流应立刻释放")
	}
	if err := p.server.Write(id, []byte("x"), p.now); !errors.Is(err, ErrStream) {
		t.Fatalf("中止后的流不可写，得到 %v", err)
	}
}

func TestRefusedOpenClosesStream(t *testing.T) {
	p := newPair(t)
	p.handshake()
	p.sh.refuse = true
	id, err := p.client.Open(p.now)
	if err != nil {
		t.Fatal(err)
	}
	p.flush()
	if len(p.sh.opened) != 0 {
		t.Fatal("被拒绝的 OPEN 不该产生事件")
	}
	if !hasReset(p.ch.resets, id, ResetRefused) {
		t.Fatal("手机侧应收到拒绝的 RST")
	}
	if _, ok := p.client.streams[id]; ok {
		t.Fatal("被拒绝的流必须释放")
	}
}

func TestUnknownStreamGetsReset(t *testing.T) {
	p := newPair(t)
	p.handshake()
	packet := p.sealFromServer(Header{Type: TypeData, StreamID: 99, StreamSeq: 1}, []byte("stray"))
	if err := p.client.ReadPacket(packet, p.now); err != nil {
		t.Fatalf("未知流的数据不应让会话失败: %v", err)
	}
	if len(p.c2s.out) == 0 {
		t.Fatal("收到未知流应回 RST")
	}
	h, _, err := ParsePacket(p.c2s.take())
	if err != nil {
		t.Fatal(err)
	}
	if h.Type != TypeRst || h.StreamID != 99 || h.Flags != ResetNoStream {
		t.Fatalf("RST 形状不对: %+v", h)
	}
	if !p.client.Established() {
		t.Fatal("未知流不该影响会话")
	}
}

func TestProtocolViolations(t *testing.T) {
	p := newPair(t)
	p.handshake()

	// 客户端收到服务端发起的 OPEN：本版本服务端不开流。
	openFromServer := p.sealFromServer(Header{Type: TypeOpen, StreamID: 2}, nil)
	if err := p.client.ReadPacket(openFromServer, p.now); !errors.Is(err, ErrProtocol) {
		t.Fatalf("客户端收 OPEN 应判协议违规，得到 %v", err)
	}
	if p.client.State() != StateClosed {
		t.Fatal("协议违规后会话必须收尾")
	}

	q := newPair(t)
	q.handshake()
	streamID := q.open()
	ackTooFar := q.sealFromServer(Header{Type: TypeAck, StreamID: streamID, Ack: 4096}, nil)
	if err := q.client.ReadPacket(ackTooFar, q.now); !errors.Is(err, ErrProtocol) {
		t.Fatalf("确认未发出的序号应判协议违规，得到 %v", err)
	}
}

func TestMalformedAndAuthStayLocal(t *testing.T) {
	p := newPair(t)
	p.handshake()
	id := p.open()
	if err := p.client.Write(id, []byte("payload"), p.now); err != nil {
		t.Fatal(err)
	}
	packet := p.c2s.take()

	// 认证失败只丢这一包；会话仍可用。
	tampered := append([]byte(nil), packet...)
	tampered[len(tampered)-1] ^= 0xff
	if err := p.server.ReadPacket(tampered, p.now); !errors.Is(err, ErrAuth) {
		t.Fatalf("篡改密文应回 ErrAuth，得到 %v", err)
	}
	if !p.server.Established() {
		t.Fatal("坏包不该拆会话")
	}
	if err := p.server.ReadPacket(packet, p.now); err != nil {
		t.Fatal(err)
	}
	if got := string(p.sh.data[id]); got != "payload" {
		t.Fatalf("原包应照常交付，实际 %q", got)
	}

	// 帧太短：报畸形，不改会话状态。
	if err := p.server.ReadPacket([]byte{0x48, 0x44}, p.now); !errors.Is(err, ErrMalformed) {
		t.Fatalf("短包应回 ErrMalformed，得到 %v", err)
	}
	if !p.server.Established() {
		t.Fatal("畸形帧不该拆会话")
	}
	// 不是 hdp 的包：回 ErrNotHDP，交给分流器的下一个处理者。
	if err := p.server.ReadPacket([]byte("dsh-p2p-hole"), p.now); !errors.Is(err, ErrNotHDP) {
		t.Fatalf("非 hdp 包应回 ErrNotHDP，得到 %v", err)
	}
}

func TestReplayDropped(t *testing.T) {
	p := newPair(t)
	p.handshake()
	id := p.open()
	if err := p.client.Write(id, []byte("once"), p.now); err != nil {
		t.Fatal(err)
	}
	packet := p.c2s.take()
	if err := p.server.ReadPacket(packet, p.now); err != nil {
		t.Fatal(err)
	}
	if err := p.server.ReadPacket(packet, p.now); err != nil {
		t.Fatalf("重放包应被静默丢弃，得到 %v", err)
	}
	if got := string(p.sh.data[id]); got != "once" {
		t.Fatalf("重放不能重复交付，实际 %q", got)
	}
}

func TestKeepaliveAndIdleTimeout(t *testing.T) {
	p := newPair(t)
	p.handshake()

	p.advance(pingInterval)
	if err := p.client.Tick(p.now); err != nil {
		t.Fatal(err)
	}
	if len(p.c2s.out) == 0 {
		t.Fatal("空闲一个周期应发 PING")
	}
	p.mustDeliver(p.c2s, p.server)
	if len(p.s2c.out) == 0 {
		t.Fatal("电脑侧应收 PING 并回 PONG")
	}
	p.mustDeliver(p.s2c, p.client)
	if err := p.client.Tick(p.now); err != nil {
		t.Fatalf("收到 PONG 后不该判死: %v", err)
	}

	p.advance(sessionTimeout + time.Second)
	if err := p.client.Tick(p.now); !errors.Is(err, ErrClosed) {
		t.Fatalf("长时间收不到包应判会话死亡，得到 %v", err)
	}
	if p.client.State() != StateClosed {
		t.Fatal("判死后会话必须收尾")
	}
}
