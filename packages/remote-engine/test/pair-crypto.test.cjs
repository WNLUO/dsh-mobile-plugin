// 用途：配对加解密的固定向量、密封帧序号与方向校验。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const c = require('../crypto.cjs');
const e2ee = require('../shared/e2ee.cjs');

const KEY = Buffer.alloc(32, 0x11);
const NONCE = Buffer.from('0f0e0d0c0b0a090807060504', 'hex');
const PLAIN = Buffer.from('{"v":1,"hello":"dsh-remote-engine"}');
const AAD = Buffer.from('dsh-computer-pair-v1|vector');
// AES-256-GCM 固定向量：密钥 11×32、nonce 0f0e..04、AAD 见上，密文逐字节锁定。
const SEALED_HEX = '0f0e0d0c0b0a090807060504dcf0fb7cf76bd4fa35f5ad1375b4909e66f2d5be60d658b0a863c5c7b5cb1b6b58d565033ec56f6f6fcf6ec97e05a38e6140ff';

test('密封向量逐字节一致且认证标签绑定 AAD', () => {
  assert.equal(e2ee.sealWithNonce(KEY, NONCE, PLAIN, AAD).toString('hex'), SEALED_HEX);
  assert.equal(e2ee.open(KEY, Buffer.from(SEALED_HEX, 'hex'), AAD).toString(), PLAIN.toString());
  assert.throws(() => e2ee.open(KEY, Buffer.from(SEALED_HEX, 'hex'), Buffer.from('other-aad')));
});

test('配对上下行密钥由票据与实例派生且方向分离', () => {
  const ticket = crypto.randomBytes(32).toString('base64url');
  const left = c.pairKeys(ticket, 'inst-1', 'ticket-1');
  const right = c.pairKeys(ticket, 'inst-1', 'ticket-1');
  assert.deepEqual(left.up, right.up);
  assert.deepEqual(left.down, right.down);
  assert.notDeepEqual(left.up, left.down);
  assert.notDeepEqual(left.up, c.pairKeys(ticket, 'inst-2', 'ticket-1').up);
  assert.throws(() => c.keyBytes('not-a-key'), { code: 'REMOTE_AUTH' });
});

test('sealJson / openJson 往返并拒绝 AAD 不符或密文篡改', () => {
  const aad = JSON.stringify(['dsh-computer-pair-v1', 'inst-1', 'ticket-1', 'up']);
  const token = c.sealJson(KEY, { v: 1, deviceId: 'dev-1' }, aad);
  assert.equal(typeof token, 'string');
  assert.deepEqual(c.openJson(KEY, token, aad), { v: 1, deviceId: 'dev-1' });
  assert.throws(() => c.openJson(KEY, token, `${aad}!`));
  const flipped = token.slice(0, 4) + (token[4] === 'A' ? 'B' : 'A') + token.slice(5);
  assert.throws(() => c.openJson(KEY, flipped, aad));
});

test('双向密封帧校验序号、方向与重放', () => {
  const deviceKey = c.random();
  const context = { instanceId: 'inst-1', keyId: 'aabbccddeeff0011', clientNonce: c.random(), serverNonce: c.random() };
  const keys = c.connectionKeys(deviceKey, context);
  const client = c.codecs(keys, false);
  const server = c.codecs(keys, true);

  const up = client.send.seal(0, Buffer.from('hello'));
  assert.deepEqual(server.receive.open(up), { kind: 0, data: Buffer.from('hello') });
  assert.throws(() => server.receive.open(up), /Replayed/);

  const down = server.send.seal(5, Buffer.alloc(0));
  assert.deepEqual(client.receive.open(down), { kind: 5, data: Buffer.alloc(0) });
  assert.throws(() => client.send.open(down));
});
