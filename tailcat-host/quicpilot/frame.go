// QUIC 试点帧：与 relay-core 隧道 v2 共用线格式 [type 1B][id 4B 大端][len 4B 大端][payload]。
// 试点只复用 register(0x01) / registered(0x02)，不碰其它帧类型。
package quicpilot

import (
	"encoding/binary"
	"fmt"
	"io"
)

const (
	frameRegister   byte = 0x01
	frameRegistered byte = 0x02
	frameHeaderLen       = 9
	maxFramePayload      = 64 * 1024 // 与中转 MAX_FRAME_BYTES 同量级，注册帧远小于此
)

// registerPayload 与中转注册帧的 JSON 字段对齐：secret 是 registerSecret 的对偶值，
// path 是可选的 WS 升级路径（服务端用它给宿主发 WS_UPGRADE）。空值省略，不写空串。
type registerPayload struct {
	InstanceID string `json:"instanceId"`
	Secret     string `json:"secret,omitempty"`
	Path       string `json:"path,omitempty"`
}

type registeredPayload struct {
	OK   bool   `json:"ok"`
	Code string `json:"code,omitempty"`
}

func encodeFrame(typ byte, id uint32, payload []byte) []byte {
	buf := make([]byte, frameHeaderLen+len(payload))
	buf[0] = typ
	binary.BigEndian.PutUint32(buf[1:5], id)
	binary.BigEndian.PutUint32(buf[5:9], uint32(len(payload)))
	copy(buf[frameHeaderLen:], payload)
	return buf
}

type frame struct {
	typ     byte
	id      uint32
	payload []byte
}

// readFrame 从流上读完整一帧；半帧由 io.ReadFull 补齐，多出来的帧留给下一次调用。
func readFrame(r io.Reader) (frame, error) {
	var head [frameHeaderLen]byte
	if _, err := io.ReadFull(r, head[:]); err != nil {
		return frame{}, err
	}
	n := binary.BigEndian.Uint32(head[5:9])
	if n > maxFramePayload {
		return frame{}, fmt.Errorf("quic-pilot: frame too large: %d", n)
	}
	f := frame{typ: head[0], id: binary.BigEndian.Uint32(head[1:5]), payload: make([]byte, n)}
	if _, err := io.ReadFull(r, f.payload); err != nil {
		return frame{}, err
	}
	return f, nil
}
