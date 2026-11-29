// 2026-11-29：配对回包只把总控订阅凭据放进密文，明文邀请与原始 HTTP 响应都不泄露。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { fixture } = require('./remote-host-fixture.cjs');
const { pairComputer } = require('../lib/remote/transport.cjs');

const deadline = { timeout: 8000 };
const DIRECTORY = {
  baseUrl: 'https://example.invalid/findme',
  token: 'directory-token-do-not-leak',
  historyKey: 'a'.repeat(43),
};

function rawInvite(payload) {
  return Buffer.from(new URL(payload.invite).searchParams.get('data'), 'base64url').toString('utf8');
}

function postPair(url, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'POST', headers: { 'content-type': 'application/json' } }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

test('总控凭据只进配对密文：邀请串和原始回包都不含令牌与历史密钥', deadline, async () => {
  const f = await fixture({ directoryCredentials: DIRECTORY });
  try {
    const minted = await f.host.mintInvite();
    const invitationText = rawInvite(minted);
    assert.equal(invitationText.includes(DIRECTORY.token), false);
    assert.equal(invitationText.includes(DIRECTORY.historyKey), false);
    assert.equal(invitationText.includes('directory'), false);

    const binding = await pairComputer(minted.invite, { deviceId: 'launcher-1' });
    assert.deepEqual(binding.directory, DIRECTORY);

    const invite = await f.invite();
    const raw = await postPair(`${f.route.url}/api/mobile/v1/remote-computers/pair`, { ticketId: invite.ticketId, instanceId: invite.instanceId, v: 1, sealed: 'x' });
    assert.equal(raw.status, 401);
    assert.equal(raw.text.includes(DIRECTORY.token), false);
    assert.equal(raw.text.includes(DIRECTORY.historyKey), false);
  } finally { await f.close(); }
});

test('凭据缺失或形状不合法时不下发，老客户端配对不受影响', deadline, async () => {
  for (const credentials of [null, { baseUrl: DIRECTORY.baseUrl, token: '', historyKey: DIRECTORY.historyKey }, { baseUrl: 42, token: DIRECTORY.token, historyKey: DIRECTORY.historyKey }]) {
    const f = await fixture({ directoryCredentials: credentials });
    try {
      const binding = await pairComputer(await f.invite(), { deviceId: 'launcher-2' });
      assert.equal(binding.directory, undefined);
      assert.equal(typeof binding.credential, 'string');
      assert.ok(binding.credential.length > 0);
    } finally { await f.close(); }
  }
});
