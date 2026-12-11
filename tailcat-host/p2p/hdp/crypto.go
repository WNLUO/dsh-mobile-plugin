// 2026-12-09：hdp 的会话密钥派生与握手报文字节。
//
// 身份沿用现有的 X25519 那一对（手机公钥已经登记在电脑侧），每次会话再各生一把临时
// 密钥。三组 DH（临时×临时、身份×临时、临时×身份）拼成 IKM，HKDF-SHA256 派生出
// 两个方向的 AES-256-GCM 密钥和一个确认标签密钥。这里只用标准库与 x/crypto，
// 没有自造的密码学结构。

package hdp

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"io"

	"golang.org/x/crypto/curve25519"
)

const (
	// helloBodyLen = 临时公钥 32 + 身份公钥 32 + 盐 16。
	helloBodyLen = 32 + 32 + 16
	// helloAckBodyLen = 临时公钥 32 + 确认标签 16。
	helloAckBodyLen = 32 + 16
	// confirmLabel 是确认标签的域分隔串；派生密钥的 info 也各有一段。
	confirmLabel = "hdp-v1 confirm"
)

type role uint8

const (
	roleClient role = 1
	roleServer role = 2
)

// sessionKeys 是一条已建立会话的双向 AEAD 与确认密钥。
type sessionKeys struct {
	c2h     cipher.AEAD
	h2c     cipher.AEAD
	confirm [32]byte
}

// hello 是客户端第一发。里面没有端口字段：电脑拨哪个本机端口由会话创建时固定，
// 协议层没有任何输入能改它。
type hello struct {
	Ephemeral [32]byte
	Identity  [32]byte
	Salt      [16]byte
}

func (h hello) marshal() []byte {
	out := make([]byte, 0, helloBodyLen)
	out = append(out, h.Ephemeral[:]...)
	out = append(out, h.Identity[:]...)
	return append(out, h.Salt[:]...)
}

func parseHello(payload []byte) (hello, error) {
	if len(payload) != helloBodyLen {
		return hello{}, ErrMalformed
	}
	var h hello
	copy(h.Ephemeral[:], payload[0:32])
	copy(h.Identity[:], payload[32:64])
	copy(h.Salt[:], payload[64:80])
	return h, nil
}

// helloAck 是电脑侧回包。
type helloAck struct {
	Ephemeral [32]byte
	Confirm   [16]byte
}

func (a helloAck) marshal() []byte {
	out := make([]byte, 0, helloAckBodyLen)
	out = append(out, a.Ephemeral[:]...)
	return append(out, a.Confirm[:]...)
}

func parseHelloAck(payload []byte) (helloAck, error) {
	if len(payload) != helloAckBodyLen {
		return helloAck{}, ErrMalformed
	}
	var a helloAck
	copy(a.Ephemeral[:], payload[0:32])
	copy(a.Confirm[:], payload[32:48])
	return a, nil
}

// deriveKeys 按角色算出同一组会话密钥。
//
// IKM 的顺序在两端必须一致，所以这里按「客户端视角」拼：
//
//	DH(ephC, ephH) || DH(staticC, ephH) || DH(ephC, staticH)
//
// 服务端手里是 staticH/ephH 私钥，它算的是同样三组值的另一侧，因此拼出来逐字节相同。
func deriveKeys(r role, salt [16]byte, staticPriv, peerStatic, ephPriv, peerEph [32]byte) (*sessionKeys, error) {
	ee, err := curve25519.X25519(ephPriv[:], peerEph[:])
	if err != nil {
		return nil, err
	}
	var a, b []byte
	if r == roleClient {
		// 客户端拿自己的身份私钥去乘电脑的临时公钥；再拿自己的临时私钥乘电脑的身份公钥。
		a, err = curve25519.X25519(staticPriv[:], peerEph[:])
		if err != nil {
			return nil, err
		}
		b, err = curve25519.X25519(ephPriv[:], peerStatic[:])
		if err != nil {
			return nil, err
		}
	} else {
		// 服务端反过来：先算 ephH×staticC，再算 staticH×ephC，位置对应客户端的后两段。
		a, err = curve25519.X25519(ephPriv[:], peerStatic[:])
		if err != nil {
			return nil, err
		}
		b, err = curve25519.X25519(staticPriv[:], peerEph[:])
		if err != nil {
			return nil, err
		}
	}
	ikm := make([]byte, 0, 96)
	ikm = append(ikm, ee...)
	ikm = append(ikm, a...)
	ikm = append(ikm, b...)

	c2h, err := hkdf.Key(sha256.New, ikm, salt[:], "hdp-v1 c2h", 32)
	if err != nil {
		return nil, err
	}
	h2c, err := hkdf.Key(sha256.New, ikm, salt[:], "hdp-v1 h2c", 32)
	if err != nil {
		return nil, err
	}
	confirm, err := hkdf.Key(sha256.New, ikm, salt[:], "hdp-v1 confirm", 32)
	if err != nil {
		return nil, err
	}
	c2hAEAD, err := newAEAD(c2h)
	if err != nil {
		return nil, err
	}
	h2cAEAD, err := newAEAD(h2c)
	if err != nil {
		return nil, err
	}
	keys := &sessionKeys{c2h: c2hAEAD, h2c: h2cAEAD}
	copy(keys.confirm[:], confirm)
	return keys, nil
}

func newAEAD(key []byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

// confirmTag 是电脑侧给「我算出了同一把钥匙」的证明：对握手转录做 HMAC，取前 16 字节。
//
// 客户端验证通过才发第一帧加密数据；电脑侧则靠「第一帧能解开」确认手机持有身份私钥。
func confirmTag(key [32]byte, clientEph, hostEph [32]byte, salt [16]byte) [16]byte {
	mac := hmac.New(sha256.New, key[:])
	mac.Write([]byte(confirmLabel))
	mac.Write(clientEph[:])
	mac.Write(hostEph[:])
	mac.Write(salt[:])
	sum := mac.Sum(nil)
	var tag [16]byte
	copy(tag[:], sum[:16])
	return tag
}

// sameTag 做常数时间比较。差别只在时序，不影响结论。
func sameTag(a, b [16]byte) bool {
	return subtle.ConstantTimeCompare(a[:], b[:]) == 1
}

// sameKey 比较两把 32 字节公钥是否相同。
func sameKey(a, b [32]byte) bool {
	return subtle.ConstantTimeCompare(a[:], b[:]) == 1
}

// randomEphemeral 读 32 字节临时私钥；调用方（curve25519）会自己钳位。
func randomEphemeral(reader io.Reader) ([32]byte, error) {
	var key [32]byte
	if _, err := io.ReadFull(reader, key[:]); err != nil {
		return key, err
	}
	return key, nil
}

func randomSalt(reader io.Reader) ([16]byte, error) {
	var salt [16]byte
	if _, err := io.ReadFull(reader, salt[:]); err != nil {
		return salt, err
	}
	return salt, nil
}

func defaultReader(r io.Reader) io.Reader {
	if r == nil {
		return rand.Reader
	}
	return r
}

// publicKey 由私钥推公钥。curve25519 会在内部钳位，这里不用重复。
func publicKey(private [32]byte) ([32]byte, error) {
	raw, err := curve25519.X25519(private[:], curve25519.Basepoint)
	if err != nil {
		return [32]byte{}, err
	}
	var public [32]byte
	copy(public[:], raw)
	return public, nil
}
