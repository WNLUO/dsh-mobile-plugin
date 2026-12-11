// 2026-12-09：hdp 离线测试的假传输、假时钟与事件记录器。不碰真实 socket。
package hdp

import (
	"errors"
	"testing"
	"time"
)

// packetQueue 是假传输：只把发出去的帧收进队列，由测试决定什么时候投递给谁。
type packetQueue struct{ out [][]byte }

func (q *packetQueue) Send(packet []byte) error {
	q.out = append(q.out, append([]byte(nil), packet...))
	return nil
}

func (q *packetQueue) take() []byte {
	if len(q.out) == 0 {
		return nil
	}
	packet := q.out[0]
	q.out = q.out[1:]
	return packet
}

// sequenceReader 给出确定的「随机」字节，让握手报文与密钥可以逐字节复算。
type sequenceReader struct{ next byte }

func (r *sequenceReader) Read(p []byte) (int, error) {
	for i := range p {
		p[i] = r.next
		r.next++
	}
	return len(p), nil
}

func repeatedKey(b byte) [32]byte {
	var key [32]byte
	for i := range key {
		key[i] = b
	}
	return key
}

func sequenceBytes(start, n byte) []byte {
	out := make([]byte, n)
	for i := range out {
		out[i] = start + byte(i)
	}
	return out
}

type openedStream struct {
	id   uint32
	port uint16
}

type resetEvent struct {
	id   uint32
	code uint8
}

// recorder 记录上层收到的事件；data 按流拼起来，用来验顺序。
type recorder struct {
	opened []openedStream
	data   map[uint32][]byte
	fins   []uint32
	resets []resetEvent
	refuse bool
}

func newRecorder() *recorder {
	return &recorder{data: make(map[uint32][]byte)}
}

func (r *recorder) OnOpen(id uint32, port uint16) error {
	if r.refuse {
		return errors.New("refused")
	}
	r.opened = append(r.opened, openedStream{id: id, port: port})
	return nil
}

func (r *recorder) OnData(id uint32, data []byte) {
	r.data[id] = append(r.data[id], data...)
}

func (r *recorder) OnRemoteFIN(id uint32) {
	r.fins = append(r.fins, id)
}

func (r *recorder) OnReset(id uint32, code uint8) {
	r.resets = append(r.resets, resetEvent{id: id, code: code})
}

func hasReset(events []resetEvent, id uint32, code uint8) bool {
	for _, event := range events {
		if event.id == id && event.code == code {
			return true
		}
	}
	return false
}

func hasFIN(events []uint32, id uint32) bool {
	for _, event := range events {
		if event == id {
			return true
		}
	}
	return false
}

// pair 是两端会话 + 两条单向队列 + 一个可推进的时钟。
type pair struct {
	t      *testing.T
	now    time.Time
	client *Session
	server *Session
	c2s    *packetQueue
	s2c    *packetQueue
	ch     *recorder
	sh     *recorder
}

func newPair(t *testing.T) *pair {
	t.Helper()
	p := &pair{
		t:   t,
		now: time.Unix(1_700_000_000, 0),
		c2s: &packetQueue{},
		s2c: &packetQueue{},
		ch:  newRecorder(),
		sh:  newRecorder(),
	}
	clientID := repeatedKey(0x11)
	hostID := repeatedKey(0x22)
	clientPub, err := publicKey(clientID)
	if err != nil {
		t.Fatal(err)
	}
	hostPub, err := publicKey(hostID)
	if err != nil {
		t.Fatal(err)
	}
	now := func() time.Time { return p.now }
	client, err := NewClient(Config{
		Identity:     clientID,
		PeerIdentity: hostPub,
		Transport:    p.c2s,
		Handler:      p.ch,
		Now:          now,
		Rand:         &sequenceReader{next: 1},
	})
	if err != nil {
		t.Fatal(err)
	}
	server, err := NewServer(Config{
		Identity:     hostID,
		PeerIdentity: clientPub,
		TargetPort:   8080,
		Transport:    p.s2c,
		Handler:      p.sh,
		Now:          now,
		Rand:         &sequenceReader{next: 0x80},
	})
	if err != nil {
		t.Fatal(err)
	}
	p.client = client
	p.server = server
	return p
}

func (p *pair) advance(d time.Duration) {
	p.now = p.now.Add(d)
}

// deliverOne 投递一条在途帧；expectedErr 为 nil 时必须成功。
func (p *pair) deliverOne(src *packetQueue, dst *Session) error {
	packet := src.take()
	if packet == nil {
		return nil
	}
	return dst.ReadPacket(packet, p.now)
}

func (p *pair) mustDeliver(src *packetQueue, dst *Session) {
	p.t.Helper()
	if err := p.deliverOne(src, dst); err != nil {
		p.t.Fatalf("投递失败: %v", err)
	}
}

// flush 把两个方向在途的帧全部投递完，直到没有新帧产生。
func (p *pair) flush() {
	p.t.Helper()
	for len(p.c2s.out) > 0 || len(p.s2c.out) > 0 {
		for len(p.c2s.out) > 0 {
			p.mustDeliver(p.c2s, p.server)
		}
		for len(p.s2c.out) > 0 {
			p.mustDeliver(p.s2c, p.client)
		}
	}
}

func (p *pair) handshake() {
	p.t.Helper()
	if err := p.client.Start(p.now); err != nil {
		p.t.Fatalf("Start: %v", err)
	}
	p.flush()
	if !p.client.Established() || !p.server.Established() {
		p.t.Fatalf("握手未落定: client=%v server=%v", p.client.State(), p.server.State())
	}
}

func (p *pair) open() uint32 {
	p.t.Helper()
	id, err := p.client.Open(p.now)
	if err != nil {
		p.t.Fatalf("Open: %v", err)
	}
	p.flush()
	if len(p.sh.opened) == 0 {
		p.t.Fatal("电脑侧没有收到 OPEN")
	}
	return id
}

// sealFromServer 直接用电脑侧的发送密钥造一帧，供协议违规与 ACK 测试使用。
func (p *pair) sealFromServer(h Header, payload []byte) []byte {
	p.t.Helper()
	h.FrameSeq = p.server.nextFrameSeq()
	packet, err := SealFrame(p.server.outAEAD(), h, payload)
	if err != nil {
		p.t.Fatalf("sealFromServer: %v", err)
	}
	return packet
}
