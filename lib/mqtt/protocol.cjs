// MQTT 保底线路的纯函数：topic 派生、信封编解码、MQTT 3.1.1 报文编解码。
// 三端共用的形状都收在这里，守卫直接测这些函数，不连真 broker。
'use strict';

/** 请求 / 响应 topic 各自从 instanceId 派生：不下发、不重新配对，两端算出来必须一致。 */
function reqTopicOf(instanceId) { return `dsh/${instanceId}/mqtt/req`; }
function respTopicOf(instanceId) { return `dsh/${instanceId}/mqtt/resp`; }

/** 会话正文是 v2 密文，broker 只看到 base64 字节；这里只做字节与 base64 的互转，不加密。 */
function encodeBody(buffer) { return Buffer.from(buffer || Buffer.alloc(0)).toString('base64'); }
function decodeBody(text) {
  if (typeof text !== 'string' || !text) return Buffer.alloc(0);
  return Buffer.from(text, 'base64');
}

/**
 * 手机→电脑的请求信封。v 不是 1、id / method / path 缺形状就判坏包丢掉——
 * 半截包转发到本机 API 只会得到一个莫名其妙的 400，不如在入口就说清。
 */
function decodeRequest(text) {
  let obj;
  try { obj = JSON.parse(String(text || '')); } catch { return null; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) || obj.v !== 1) return null;
  if (typeof obj.id !== 'string' || !obj.id) return null;
  if (typeof obj.method !== 'string' || !obj.method) return null;
  if (typeof obj.path !== 'string' || !obj.path.startsWith('/')) return null;
  if (obj.headers !== undefined && (!obj.headers || typeof obj.headers !== 'object' || Array.isArray(obj.headers))) return null;
  if (obj.body !== undefined && typeof obj.body !== 'string') return null;
  return {
    v: 1, id: obj.id, method: obj.method, path: obj.path,
    headers: obj.headers || {},
    body: decodeBody(obj.body),
  };
}

/**
 * 电脑→手机的响应信封。SSE 时同一 id 多条：seq 递增、最后一条 final:true 且 body 为空；
 * 非 SSE 就是一条 seq:0 / final:true 的整段。多个请求靠 id 分开，互不串。
 */
function responseEnvelope({ id, status, headers, body, seq = 0, final = true }) {
  return JSON.stringify({
    v: 1,
    id,
    status: Number.isInteger(status) ? status : 502,
    headers: headers && typeof headers === 'object' && !Array.isArray(headers) ? headers : {},
    body: encodeBody(body),
    seq: Number.isInteger(seq) && seq >= 0 ? seq : 0,
    final: final === true,
  });
}

/** 把任意 ws 事件数据归一成 Buffer：ws 包给 Buffer，浏览器全局 WebSocket 给 ArrayBuffer/Blob。 */
function toBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return Buffer.from(String(data == null ? '' : data));
}

/* ---------------- MQTT 3.1.1 报文（QoS 0、clean session） ---------------- */

/** 剩余长度是可变字节整数，高位 1 表示后面还有。 */
function encodeRemainingLength(length) {
  let value = Number(length) || 0;
  const bytes = [];
  do {
    let digit = value % 128;
    value = Math.floor(value / 128);
    if (value > 0) digit |= 0x80;
    bytes.push(digit);
  } while (value > 0);
  return Buffer.from(bytes);
}

/** 解剩余长度：返回 `{ length, bytes }`，报文没收全返回 null 让调用方等下一帧。 */
function decodeRemainingLength(buffer, offset) {
  let multiplier = 1;
  let length = 0;
  let index = offset;
  for (; index < buffer.length && index - offset < 4; index += 1) {
    const digit = buffer[index];
    length += (digit & 0x7f) * multiplier;
    if ((digit & 0x80) === 0) return { length, bytes: index - offset + 1 };
    multiplier *= 128;
  }
  return null;
}

/** MQTT 字符串：两字节大端长度 + UTF-8 字节。 */
function encodeString(text) {
  const bytes = Buffer.from(String(text || ''), 'utf8');
  const head = Buffer.alloc(2);
  head.writeUInt16BE(bytes.length, 0);
  return Buffer.concat([head, bytes]);
}

/** CONNECT：协议名 MQTT / level 4 / clean session(0x02) / keepalive。 */
function connectPacket(clientId, keepaliveSec = 60) {
  const payload = encodeString(clientId);
  const head = Buffer.concat([
    encodeString('MQTT'),
    Buffer.from([0x04, 0x02]),
  ]);
  const keepalive = Buffer.alloc(2);
  keepalive.writeUInt16BE(Number(keepaliveSec) > 0 ? Number(keepaliveSec) : 60, 0);
  const body = Buffer.concat([head, keepalive, payload]);
  return Buffer.concat([Buffer.from([0x10]), encodeRemainingLength(body.length), body]);
}

/** SUBSCRIBE（QoS 0）：包 id + 每条 topic 后面跟一个 0x00 的 requested QoS。 */
function subscribePacket(packetId, topics) {
  const variable = Buffer.alloc(2);
  variable.writeUInt16BE(Number(packetId) || 1, 0);
  const payload = Buffer.concat((topics || []).map(topic => Buffer.concat([encodeString(topic), Buffer.from([0x00])])));
  const body = Buffer.concat([variable, payload]);
  return Buffer.concat([Buffer.from([0x82]), encodeRemainingLength(body.length), body]);
}

/** PUBLISH（QoS 0，无包 id）：topic + 载荷。 */
function publishPacket(topic, payload) {
  const body = Buffer.concat([encodeString(topic), toBuffer(payload)]);
  return Buffer.concat([Buffer.from([0x30]), encodeRemainingLength(body.length), body]);
}

function pingreqPacket() { return Buffer.from([0xc0, 0x00]); }
function disconnectPacket() { return Buffer.from([0xe0, 0x00]); }

/**
 * 从一个 WebSocket 消息流里切出完整的 MQTT 报文。
 * 一帧可能含多条报文，也可能只含半条——剩余字节要留给下一帧，不能丢。
 */
function parsePackets(buffer) {
  let raw = toBuffer(buffer);
  const packets = [];
  while (raw.length >= 2) {
    const decoded = decodeRemainingLength(raw, 1);
    if (!decoded) break;
    const headerSize = 1 + decoded.bytes;
    const total = headerSize + decoded.length;
    if (raw.length < total) break;
    packets.push({
      type: raw[0] >> 4,
      flags: raw[0] & 0x0f,
      payload: raw.subarray(headerSize, total),
    });
    raw = raw.subarray(total);
  }
  return { packets, rest: Buffer.from(raw) };
}

/** CONNACK 的返回码必须是 0（已接受），否则这次连接作废。 */
function connackOk(packet) {
  return Boolean(packet) && packet.type === 2 && packet.payload.length >= 2 && packet.payload[1] === 0;
}

/** SUBACK：每条返回码都不能是 0x80（失败）。 */
function subackOk(packet) {
  if (!packet || packet.type !== 9 || packet.payload.length < 3) return false;
  for (let i = 2; i < packet.payload.length; i += 1) {
    if (packet.payload[i] === 0x80) return false;
  }
  return true;
}

/** 从 PUBLISH 报文里取 `{ topic, payload }`，其它类型返回 null。 */
function publishOf(packet) {
  if (!packet || packet.type !== 3 || packet.payload.length < 2) return null;
  const length = packet.payload.readUInt16BE(0);
  if (packet.payload.length < 2 + length) return null;
  return {
    topic: packet.payload.subarray(2, 2 + length).toString('utf8'),
    payload: packet.payload.subarray(2 + length),
  };
}

module.exports = {
  reqTopicOf, respTopicOf, encodeBody, decodeBody, decodeRequest, responseEnvelope, toBuffer,
  encodeRemainingLength, decodeRemainingLength, encodeString,
  connectPacket, subscribePacket, publishPacket, pingreqPacket, disconnectPacket,
  parsePackets, connackOk, subackOk, publishOf,
};
