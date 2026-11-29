// 用途：配对请求/回包端到端加解密与 sealed 回包里 directory 凭据的解析。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');
const c = require('../crypto.cjs');
const { PAIR_PATH, TUNNEL_PATH, pairComputer } = require('../transport.cjs');

function invitation() {
  return {
    type: 'dsh-computer', version: 1, instanceId: 'inst-1', name: '电脑A',
    ticketId: crypto.randomBytes(16).toString('base64url'),
    ticket: crypto.randomBytes(32).toString('base64url'),
    expiresAt: Date.now() + 60_000,
    routes: [{ url: 'http://127.0.0.1:1', channel: 'lan' }],
  };
}

/** 在本机起一个只监听 127.0.0.1 的假配对宿主，按票据密钥解请求、密封回包。 */
async function withPairHost(directory, run) {
  const invite = invitation();
  const aadUp = JSON.stringify(['dsh-computer-pair-v1', invite.instanceId, invite.ticketId, 'up']);
  const aadDown = JSON.stringify(['dsh-computer-pair-v1', invite.instanceId, invite.ticketId, 'down']);
  const keys = c.pairKeys(invite.ticket, invite.instanceId, invite.ticketId);
  let request;
  let requestPayload;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      try {
        assert.equal(req.url, PAIR_PATH);
        request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        assert.equal(request.v, 1);
        requestPayload = c.openJson(keys.up, request.sealed, aadUp);
        const binding = {
          instanceId: invite.instanceId, name: invite.name,
          deviceId: requestPayload.deviceId, keyId: requestPayload.keyId, nonce: requestPayload.nonce,
          credential: 'test-credential', createdAt: 123,
          routes: [{ url: `ws://127.0.0.1:1${TUNNEL_PATH}`, channel: 'tunnel' }],
          ...(directory === undefined ? {} : { directory }),
        };
        const body = JSON.stringify({ v: 1, ok: true, sealed: c.sealJson(keys.down, binding, aadDown) });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(body);
      } catch {
        res.writeHead(400, { 'content-type': 'text/plain' });
        res.end('bad pair request');
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    invite.routes = [{ url: `http://127.0.0.1:${server.address().port}`, channel: 'lan' }];
    return await run(invite, () => ({ request, requestPayload }));
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

test('配对请求按上行密钥加密，回包按下行密钥解密', async () => {
  await withPairHost({}, async (invite, seen) => {
    const binding = await pairComputer(invite, { deviceId: 'dev-1', name: '启动器侧车' });
    const { request, requestPayload } = seen();
    assert.equal(request.instanceId, invite.instanceId);
    assert.equal(request.ticketId, invite.ticketId);
    assert.equal(requestPayload.deviceId, 'dev-1');
    assert.equal(requestPayload.name, '启动器侧车');
    assert.equal(requestPayload.keyId, binding.keyId);
    assert.equal(requestPayload.nonce.length, 43);
    assert.equal(binding.credential, 'test-credential');
    assert.equal(binding.deviceId, 'dev-1');
    assert.equal(binding.routes[0].channel, 'tunnel');
  });
});

test('sealed 回包解析 directory.baseUrl / token / historyKey 并忽略多余字段', async () => {
  await withPairHost({
    baseUrl: 'https://directory.example.com', token: 'dir-token', historyKey: 'history-key', extra: 'ignored',
  }, async (invite) => {
    const binding = await pairComputer(invite);
    assert.deepEqual(binding.directory, {
      baseUrl: 'https://directory.example.com', token: 'dir-token', historyKey: 'history-key',
    });
  });
});

test('directory 缺字段或类型不对时不带出', async () => {
  await withPairHost({ baseUrl: 'https://directory.example.com', token: 'dir-token' }, async (invite) => {
    assert.equal((await pairComputer(invite)).directory, undefined);
  });
  await withPairHost({ baseUrl: 123, token: 'dir-token', historyKey: 'history-key' }, async (invite) => {
    assert.equal((await pairComputer(invite)).directory, undefined);
  });
});
