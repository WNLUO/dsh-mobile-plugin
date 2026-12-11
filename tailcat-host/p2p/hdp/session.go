// 2026-12-09：hdp 的流层状态机。纯协议层：不认识 socket，也不认识 net.Conn。
//
// 一个会话 = 一条打洞后的 UDP 四元组。会话里跑多条流，一条流对应手机上的一个本机
// TCP 连接。所有时间由调用方传入（Tick / ReadPacket 的 now），所以离线测试可以用
// 假时钟把超时、重传、窗口推进到任意时刻，不需要等真实时间。
//
// 可靠传输只做到「够用」：每流固定 64 帧窗口、累积确认、超时重传、乱序缓存。
// 没有拥塞控制、没有 SACK、没有 RTT 估计，重传间隔从 300 ms 起翻倍封顶 3 秒。

package hdp

import (
	"crypto/cipher"
	"errors"
	"math"
	"sort"
	"time"
)

const (
	// handshakeRetry 是客户端重发 HELLO 的间隔；三次没回音判握手失败。
	handshakeRetry    = 500 * time.Millisecond
	handshakeAttempts = 3
	// handshakeTimeout 是服务端发出 HELLO_ACK 后等第一帧加密数据的时间。
	handshakeTimeout = 5 * time.Second
	// initialRTO / maxRTO 是重传间隔的起点与上限。
	initialRTO = 300 * time.Millisecond
	maxRTO     = 3 * time.Second
	// maxRetries 是同一帧重传几次后放弃这条流。
	maxRetries = 5
	// pingInterval 是空闲保活周期；sessionTimeout 是收不到任何包多久判会话死亡。
	pingInterval   = 20 * time.Second
	sessionTimeout = 60 * time.Second
)

// State 是会话状态。
type State uint8

const (
	// StateIdle 是服务端还没收到 HELLO、客户端还没 Start。
	StateIdle State = iota
	// StateHandshaking 是客户端已发 HELLO、等 HELLO_ACK。
	StateHandshaking
	// StateConfirming 是服务端已回 HELLO_ACK、等手机的第一帧加密数据。
	StateConfirming
	// StateEstablished 是双向密钥都已验证，可以开流。
	StateEstablished
	// StateClosed 是会话已收尾，之后不收不发。
	StateClosed
)

// Transport 只负责把一整帧发出去。UDP 单发失败不算会话失败，由调用方决定。
type Transport interface {
	Send(packet []byte) error
}

// Handler 是流层向上交付的事件。实现方通常是回环 TCP 转发那一层：
// OnOpen 时拨本机端口，OnData 时写 socket，OnRemoteFIN 时半关，OnReset 时全关。
type Handler interface {
	// OnOpen 在电脑侧收到 OPEN 时调用，targetPort 是会话创建时固定的那个值。
	OnOpen(id uint32, targetPort uint16) error
	// OnData 按流内顺序交付应用字节。
	OnData(id uint32, data []byte)
	// OnRemoteFIN 表示对端不再发数据，本端仍可继续写。
	OnRemoteFIN(id uint32)
	// OnReset 表示流被中止，code 是 Reset* 之一。
	OnReset(id uint32, code uint8)
}

// nopHandler 让 Handler 可选。
type nopHandler struct{}

func (nopHandler) OnOpen(uint32, uint16) error { return nil }
func (nopHandler) OnData(uint32, []byte)       {}
func (nopHandler) OnRemoteFIN(uint32)          {}
func (nopHandler) OnReset(uint32, uint8)       {}

// Config 是拉起一个会话需要的一切。
type Config struct {
	// Identity 是本端 X25519 私钥（与现有 P2P 身份同一对）。
	Identity [32]byte
	// PeerIdentity 是对端 X25519 公钥：手机侧是电脑公钥，电脑侧是已登记的手机公钥。
	PeerIdentity [32]byte
	// TargetPort 是电脑侧要拨的本机端口。仅服务端用，且是唯一值：协议里没有第二个
	// 端口来源，手机也不能在会话中途改它。客户端不需要填。
	TargetPort uint16
	Transport  Transport
	Handler    Handler
	// Now 与 Rand 可注入，测试用；不填就是 time.Now 与 crypto/rand。
	Now  func() time.Time
	Rand interface {
		Read(p []byte) (int, error)
	}
}

// stream 是一条流的两端状态。
type stream struct {
	id   uint32
	port uint16

	// 发送侧。
	sendNext    uint32 // 下一个可用的流内序号
	opened      bool   // OPEN 已被对端确认，之后才放数据
	sendBuf     []*outFrame
	unsent      []byte
	wantFin     bool
	finSent     bool
	localClosed bool
	peerWindow  uint16

	// 接收侧。
	recvNext     uint32
	recvBuf      map[uint32]recvItem
	remoteClosed bool

	reset bool
}

type recvItem struct {
	data []byte
	fin  bool
}

type outFrame struct {
	typ      FrameType
	seq      uint32
	payload  []byte
	code     uint8
	frameSeq uint64
	sentAt   time.Time
	retries  int
}

func newStream(id uint32, port uint16) *stream {
	return &stream{
		id:         id,
		port:       port,
		peerWindow: WindowFrames,
		recvBuf:    make(map[uint32]recvItem),
	}
}

// recvWindow 是本流还能收多少帧。
func (st *stream) recvWindow() int {
	n := WindowFrames - len(st.recvBuf)
	if n < 0 {
		return 0
	}
	return n
}

// sendWindow 是本流当前允许在途的帧数。
func (st *stream) sendWindow() int {
	if st.peerWindow == 0 {
		return 0
	}
	if int(st.peerWindow) > WindowFrames {
		return WindowFrames
	}
	return int(st.peerWindow)
}

// Session 是一条 hdp 会话。
type Session struct {
	role      role
	cfg       Config
	transport Transport
	handler   Handler
	now       func() time.Time
	rand      interface {
		Read(p []byte) (int, error)
	}

	state   State
	lastErr error
	keys    *sessionKeys
	idPub   [32]byte

	// 客户端握手。
	hello         hello
	ephPriv       [32]byte
	helloPacket   []byte
	helloAt       time.Time
	helloAttempts int

	// 服务端握手。
	peerHello   hello
	ackPacket   []byte
	handshakeAt time.Time

	sendSeq  uint64
	recvWin  replayWindow
	lastRecv time.Time
	lastPing time.Time

	streams       map[uint32]*stream
	closedStreams map[uint32]bool
	nextStreamID  uint32
}

// NewClient 建客户端会话（手机侧）。握手由 Start 发起。
func NewClient(cfg Config) (*Session, error) {
	return newSession(roleClient, cfg)
}

// NewServer 建服务端会话（电脑侧）。TargetPort 是本会话唯一允许拨的本机端口。
func NewServer(cfg Config) (*Session, error) {
	if cfg.TargetPort == 0 {
		return nil, ErrProtocol
	}
	return newSession(roleServer, cfg)
}

func newSession(r role, cfg Config) (*Session, error) {
	if cfg.Transport == nil {
		return nil, errors.New("hdp: nil transport")
	}
	if cfg.Handler == nil {
		cfg.Handler = nopHandler{}
	}
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	s := &Session{
		role:          r,
		cfg:           cfg,
		transport:     cfg.Transport,
		handler:       cfg.Handler,
		now:           cfg.Now,
		rand:          defaultReader(cfg.Rand),
		streams:       make(map[uint32]*stream),
		closedStreams: make(map[uint32]bool),
	}
	pub, err := publicKey(cfg.Identity)
	if err != nil {
		return nil, err
	}
	s.idPub = pub
	switch r {
	case roleClient:
		s.nextStreamID = 1
	case roleServer:
		s.nextStreamID = 2
	default:
		return nil, ErrProtocol
	}
	return s, nil
}

// Start 让客户端发出 HELLO。只允许调一次。
func (s *Session) Start(now time.Time) error {
	if s.role != roleClient {
		return ErrProtocol
	}
	if s.state != StateIdle {
		return ErrProtocol
	}
	ephPriv, err := randomEphemeral(s.rand)
	if err != nil {
		return err
	}
	pub, err := publicKey(ephPriv)
	if err != nil {
		return err
	}
	salt, err := randomSalt(s.rand)
	if err != nil {
		return err
	}
	s.ephPriv = ephPriv
	s.hello = hello{Ephemeral: pub, Identity: s.idPub, Salt: salt}
	packet, err := MarshalFrame(Header{Type: TypeHello}, s.hello.marshal())
	if err != nil {
		return err
	}
	s.helloPacket = packet
	s.state = StateHandshaking
	s.helloAt = now
	s.helloAttempts = 1
	return s.transport.Send(packet)
}

// Established 报告会话是否已经双向验证过。
func (s *Session) Established() bool { return s.state == StateEstablished }

// State 报会话状态。
func (s *Session) State() State { return s.state }

// Err 报会话最后一次失败原因。
func (s *Session) Err() error { return s.lastErr }

// Open 开一条流，回流的编号。只有客户端能开流；编号从 1 起、每次加 2。
//
// 首帧数据要等 OPEN 被累积确认后才发：丢一个 OPEN 就整条 TCP 连接作废，
// 多等半个往返换掉隐式建流的歧义。
func (s *Session) Open(now time.Time) (uint32, error) {
	if s.state != StateEstablished {
		return 0, ErrHandshake
	}
	if s.role != roleClient {
		return 0, ErrProtocol
	}
	if s.nextStreamID > math.MaxUint32-2 {
		return 0, ErrTooLarge
	}
	id := s.nextStreamID
	s.nextStreamID += 2
	st := newStream(id, s.cfg.TargetPort)
	st.sendNext = 1 // OPEN 占流序号 0
	s.streams[id] = st
	f := &outFrame{typ: TypeOpen, seq: 0}
	if err := s.transmit(st, f, now); err != nil {
		delete(s.streams, id)
		return 0, err
	}
	st.sendBuf = append(st.sendBuf, f)
	return id, nil
}

// Write 把应用字节排进流里。窗口满时先缓存，等 ACK 开了窗口由 Tick 或后续事件推进。
func (s *Session) Write(id uint32, data []byte, now time.Time) error {
	st, ok := s.streams[id]
	if !ok {
		return ErrStream
	}
	if s.state != StateEstablished {
		return ErrHandshake
	}
	if st.localClosed || st.reset {
		return ErrStream
	}
	if len(data) == 0 {
		return nil
	}
	st.unsent = append(st.unsent, data...)
	return s.pump(st, now)
}

// CloseWrite 半关闭：把已写的数据发完后发 FIN，本端不再写，但仍可读。
func (s *Session) CloseWrite(id uint32, now time.Time) error {
	st, ok := s.streams[id]
	if !ok {
		return ErrStream
	}
	if st.localClosed || st.reset {
		return nil
	}
	if s.state != StateEstablished {
		return ErrHandshake
	}
	st.localClosed = true
	st.wantFin = true
	return s.pump(st, now)
}

// ResetStream 立即中止一条流，对端收到 RST 后不再有数据。
func (s *Session) ResetStream(id uint32, code uint8, now time.Time) error {
	st, ok := s.streams[id]
	if !ok {
		return ErrStream
	}
	st.reset = true
	delete(s.streams, id)
	s.closedStreams[id] = true
	return s.sendRst(id, code, now)
}

// Close 收掉会话。不发 RST：调用方决定是否先逐流 ResetStream。
func (s *Session) Close() {
	if s.state == StateClosed {
		return
	}
	s.state = StateClosed
	s.lastErr = ErrClosed
	s.keys = nil
	for id := range s.streams {
		s.closedStreams[id] = true
	}
	s.streams = make(map[uint32]*stream)
}

// Tick 推进所有计时器：握手重发、数据重传、保活、空闲判死。调用方按自己的节拍调。
func (s *Session) Tick(now time.Time) error {
	switch s.state {
	case StateClosed:
		return ErrClosed
	case StateHandshaking:
		if now.Sub(s.helloAt) < handshakeRetry {
			return nil
		}
		if s.helloAttempts >= handshakeAttempts {
			s.fail(ErrHandshake)
			return ErrHandshake
		}
		s.helloAttempts++
		s.helloAt = now
		return s.transport.Send(s.helloPacket)
	case StateConfirming:
		if now.Sub(s.handshakeAt) > handshakeTimeout {
			// 手机没回来确认：丢掉这把钥匙，回到可接新手握的状态。
			s.state = StateIdle
			s.keys = nil
			s.ackPacket = nil
		}
		return nil
	case StateEstablished:
	default:
		return nil
	}

	if now.Sub(s.lastRecv) > sessionTimeout {
		s.fail(ErrClosed)
		return ErrClosed
	}
	if now.Sub(s.lastPing) >= pingInterval {
		if err := s.sendControl(TypePing, now); err != nil {
			return err
		}
		s.lastPing = now
	}
	ids := make([]uint32, 0, len(s.streams))
	for id := range s.streams {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
	for _, id := range ids {
		st := s.streams[id]
		if st == nil || st.reset {
			continue
		}
		for _, f := range st.sendBuf {
			if now.Sub(f.sentAt) < rtoFor(f.retries) {
				continue
			}
			if f.retries >= maxRetries {
				// 先告诉对端这条流死了，再收本地状态；发不出去也不影响本地释放。
				_ = s.sendRst(st.id, ResetTimeout, now)
				s.dropStream(st, ResetTimeout)
				break
			}
			f.retries++
			if err := s.transmit(st, f, now); err != nil {
				return err
			}
		}
	}
	return nil
}

// ReadPacket 处理一个数据报。timeout/空包由调用方丢掉，这里只接整帧。
func (s *Session) ReadPacket(packet []byte, now time.Time) error {
	if s.state == StateClosed {
		return ErrClosed
	}
	h, payload, err := ParsePacket(packet)
	if err != nil {
		switch {
		case errors.Is(err, ErrNotHDP):
			return err
		case errors.Is(err, ErrMalformed), errors.Is(err, ErrTooLarge):
			// 单帧坏了只丢这一包；不因此拆会话。
			return err
		default:
			s.fail(err)
			return err
		}
	}
	if h.Type.isHandshake() {
		switch h.Type {
		case TypeHello:
			return s.onHello(payload, now)
		default:
			return s.onHelloAck(payload, now)
		}
	}
	if s.keys == nil {
		return ErrHandshake
	}
	decoded, plaintext, err := OpenFrame(s.inAEAD(), packet)
	if err != nil {
		return err
	}
	if !s.recvWin.accept(decoded.FrameSeq) {
		return nil
	}
	if s.state == StateConfirming {
		// 第一帧能解开，说明对端确实有身份私钥。
		s.state = StateEstablished
		s.lastPing = now
	}
	if s.state != StateEstablished {
		return nil
	}
	s.lastRecv = now
	switch decoded.Type {
	case TypeOpen:
		return s.onOpen(decoded, now)
	case TypeData:
		return s.onData(decoded, plaintext, now)
	case TypeFin:
		return s.onFin(decoded, now)
	case TypeAck:
		return s.onAck(decoded, now)
	case TypeRst:
		return s.onRst(decoded)
	case TypePing:
		return s.sendControl(TypePong, now)
	case TypePong:
		return nil
	default:
		s.fail(ErrProtocol)
		return ErrProtocol
	}
}

func (s *Session) onHello(payload []byte, now time.Time) error {
	if s.role != roleServer {
		s.fail(ErrProtocol)
		return ErrProtocol
	}
	if s.state == StateEstablished {
		return nil
	}
	h, err := parseHello(payload)
	if err != nil {
		return err
	}
	// 公钥不是登记的那一把：静默丢弃，不回任何东西。
	if !sameKey(h.Identity, s.cfg.PeerIdentity) {
		return nil
	}
	if s.state == StateConfirming && sameHello(h, s.peerHello) {
		return s.transport.Send(s.ackPacket)
	}
	ephPriv, err := randomEphemeral(s.rand)
	if err != nil {
		return err
	}
	hostEph, err := publicKey(ephPriv)
	if err != nil {
		return err
	}
	keys, err := deriveKeys(roleServer, h.Salt, s.cfg.Identity, h.Identity, ephPriv, h.Ephemeral)
	if err != nil {
		return nil
	}
	ack := helloAck{Ephemeral: hostEph, Confirm: confirmTag(keys.confirm, h.Ephemeral, hostEph, h.Salt)}
	packet, err := MarshalFrame(Header{Type: TypeHelloAck}, ack.marshal())
	if err != nil {
		return err
	}
	s.keys = keys
	s.peerHello = h
	s.ackPacket = packet
	s.state = StateConfirming
	s.handshakeAt = now
	s.lastRecv = now
	return s.transport.Send(packet)
}

func (s *Session) onHelloAck(payload []byte, now time.Time) error {
	if s.role != roleClient {
		s.fail(ErrProtocol)
		return ErrProtocol
	}
	if s.state != StateHandshaking {
		return nil
	}
	ack, err := parseHelloAck(payload)
	if err != nil {
		return err
	}
	keys, err := deriveKeys(roleClient, s.hello.Salt, s.cfg.Identity, s.cfg.PeerIdentity, s.ephPriv, ack.Ephemeral)
	if err != nil {
		s.fail(ErrAuth)
		return ErrAuth
	}
	want := confirmTag(keys.confirm, s.hello.Ephemeral, ack.Ephemeral, s.hello.Salt)
	if !sameTag(ack.Confirm, want) {
		s.fail(ErrAuth)
		return ErrAuth
	}
	s.keys = keys
	s.state = StateEstablished
	s.lastRecv = now
	s.lastPing = now
	// 立刻回一帧加密 PING：电脑侧靠「第一帧能解开」确认手机身份。
	return s.sendControl(TypePing, now)
}

func (s *Session) onOpen(h Header, now time.Time) error {
	if s.role != roleServer {
		s.fail(ErrProtocol)
		return ErrProtocol
	}
	if h.StreamID == 0 || h.StreamID%2 == 0 {
		s.fail(ErrProtocol)
		return ErrProtocol
	}
	if _, exists := s.streams[h.StreamID]; exists {
		return s.sendRst(h.StreamID, ResetProtocol, now)
	}
	if s.closedStreams[h.StreamID] {
		return nil
	}
	st := newStream(h.StreamID, s.cfg.TargetPort)
	st.opened = true
	st.recvNext = 1 // OPEN 占客户端→电脑方向的序号 0
	st.peerWindow = h.Window
	s.streams[st.id] = st
	if err := s.handler.OnOpen(st.id, st.port); err != nil {
		delete(s.streams, st.id)
		s.closedStreams[st.id] = true
		return s.sendRst(st.id, ResetRefused, now)
	}
	return s.sendAck(st, now)
}

func (s *Session) onData(h Header, data []byte, now time.Time) error {
	st, ok := s.streams[h.StreamID]
	if !ok {
		if s.closedStreams[h.StreamID] {
			return nil
		}
		return s.sendRst(h.StreamID, ResetNoStream, now)
	}
	seq := h.StreamSeq
	if seq < st.recvNext {
		return s.sendAck(st, now)
	}
	if seq >= st.recvNext+WindowFrames {
		return s.sendAck(st, now)
	}
	if _, exists := st.recvBuf[seq]; !exists {
		st.recvBuf[seq] = recvItem{data: append([]byte(nil), data...)}
	}
	s.drain(st)
	return s.sendAck(st, now)
}

func (s *Session) onFin(h Header, now time.Time) error {
	st, ok := s.streams[h.StreamID]
	if !ok {
		if s.closedStreams[h.StreamID] {
			return nil
		}
		return s.sendRst(h.StreamID, ResetNoStream, now)
	}
	seq := h.StreamSeq
	if seq < st.recvNext {
		return s.sendAck(st, now)
	}
	if seq >= st.recvNext+WindowFrames {
		return s.sendAck(st, now)
	}
	if _, exists := st.recvBuf[seq]; !exists {
		st.recvBuf[seq] = recvItem{fin: true}
	}
	s.drain(st)
	if err := s.sendAck(st, now); err != nil {
		return err
	}
	s.maybeFinish(st)
	return nil
}

func (s *Session) onAck(h Header, now time.Time) error {
	st, ok := s.streams[h.StreamID]
	if !ok {
		return nil
	}
	if h.Ack > st.sendNext {
		s.fail(ErrProtocol)
		return ErrProtocol
	}
	for len(st.sendBuf) > 0 && st.sendBuf[0].seq < h.Ack {
		if st.sendBuf[0].typ == TypeOpen {
			st.opened = true
		}
		st.sendBuf = st.sendBuf[1:]
	}
	st.peerWindow = h.Window
	if err := s.pump(st, now); err != nil {
		return err
	}
	s.maybeFinish(st)
	return nil
}

func (s *Session) onRst(h Header) error {
	st, ok := s.streams[h.StreamID]
	if !ok {
		return nil
	}
	delete(s.streams, h.StreamID)
	s.closedStreams[h.StreamID] = true
	s.handler.OnReset(st.id, h.Flags&0x0f)
	return nil
}

// drain 按序把 recvBuf 里的数据交给上层，直到遇到空洞。
func (s *Session) drain(st *stream) {
	for {
		item, ok := st.recvBuf[st.recvNext]
		if !ok {
			return
		}
		delete(st.recvBuf, st.recvNext)
		st.recvNext++
		if item.fin {
			if !st.remoteClosed {
				st.remoteClosed = true
				s.handler.OnRemoteFIN(st.id)
			}
			continue
		}
		if len(item.data) > 0 {
			s.handler.OnData(st.id, item.data)
		}
	}
}

func (s *Session) pump(st *stream, now time.Time) error {
	if !st.opened || st.reset {
		return nil
	}
	for len(st.sendBuf) < st.sendWindow() {
		if len(st.unsent) > 0 {
			n := len(st.unsent)
			if n > MaxPayloadLen {
				n = MaxPayloadLen
			}
			chunk := append([]byte(nil), st.unsent[:n]...)
			st.unsent = st.unsent[n:]
			f := &outFrame{typ: TypeData, seq: st.sendNext, payload: chunk}
			st.sendNext++
			if err := s.transmit(st, f, now); err != nil {
				return err
			}
			st.sendBuf = append(st.sendBuf, f)
			continue
		}
		if st.wantFin && !st.finSent {
			f := &outFrame{typ: TypeFin, seq: st.sendNext}
			st.sendNext++
			st.finSent = true
			if err := s.transmit(st, f, now); err != nil {
				return err
			}
			st.sendBuf = append(st.sendBuf, f)
			continue
		}
		break
	}
	return nil
}

// transmit 用一个新的帧号发（或重发）一帧。重发换帧号，nonce 才不会复用。
func (s *Session) transmit(st *stream, f *outFrame, now time.Time) error {
	h := Header{
		Type:      f.typ,
		Flags:     f.code,
		StreamID:  st.id,
		FrameSeq:  s.nextFrameSeq(),
		StreamSeq: f.seq,
		Ack:       st.recvNext,
		Window:    uint16(st.recvWindow()),
	}
	packet, err := SealFrame(s.outAEAD(), h, f.payload)
	if err != nil {
		return err
	}
	if err := s.transport.Send(packet); err != nil {
		return err
	}
	f.frameSeq = h.FrameSeq
	f.sentAt = now
	return nil
}

func (s *Session) sendAck(st *stream, now time.Time) error {
	h := Header{
		Type:     TypeAck,
		StreamID: st.id,
		FrameSeq: s.nextFrameSeq(),
		Ack:      st.recvNext,
		Window:   uint16(st.recvWindow()),
	}
	packet, err := SealFrame(s.outAEAD(), h, nil)
	if err != nil {
		return err
	}
	return s.transport.Send(packet)
}

func (s *Session) sendRst(id uint32, code uint8, now time.Time) error {
	h := Header{Type: TypeRst, Flags: code, StreamID: id, FrameSeq: s.nextFrameSeq()}
	packet, err := SealFrame(s.outAEAD(), h, nil)
	if err != nil {
		return err
	}
	return s.transport.Send(packet)
}

func (s *Session) sendControl(t FrameType, now time.Time) error {
	h := Header{Type: t, FrameSeq: s.nextFrameSeq()}
	packet, err := SealFrame(s.outAEAD(), h, nil)
	if err != nil {
		return err
	}
	return s.transport.Send(packet)
}

func (s *Session) nextFrameSeq() uint64 {
	s.sendSeq++
	return s.sendSeq
}

func (s *Session) outAEAD() cipher.AEAD {
	if s.role == roleClient {
		return s.keys.c2h
	}
	return s.keys.h2c
}

func (s *Session) inAEAD() cipher.AEAD {
	if s.role == roleClient {
		return s.keys.h2c
	}
	return s.keys.c2h
}

func (s *Session) maybeFinish(st *stream) {
	if st.remoteClosed && st.localClosed && len(st.sendBuf) == 0 && len(st.unsent) == 0 {
		delete(s.streams, st.id)
		s.closedStreams[st.id] = true
	}
}

func (s *Session) dropStream(st *stream, code uint8) {
	delete(s.streams, st.id)
	s.closedStreams[st.id] = true
	s.handler.OnReset(st.id, code)
}

func (s *Session) fail(err error) {
	if s.state == StateClosed {
		return
	}
	s.state = StateClosed
	s.lastErr = err
	s.keys = nil
	for id, st := range s.streams {
		s.closedStreams[id] = true
		s.handler.OnReset(id, ResetProtocol)
		_ = st
	}
	s.streams = make(map[uint32]*stream)
}

func rtoFor(retries int) time.Duration {
	rto := initialRTO
	for i := 0; i < retries; i++ {
		rto *= 2
		if rto >= maxRTO {
			return maxRTO
		}
	}
	return rto
}

func sameHello(a, b hello) bool {
	return sameKey(a.Ephemeral, b.Ephemeral) && sameKey(a.Identity, b.Identity) && a.Salt == b.Salt
}
