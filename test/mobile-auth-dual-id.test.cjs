// 2026-12-17：旧凭据兼容通道收口——认旧号仍保留（与 sync-identity/envelope 共用，且有 3476 活案例），
// 本文件断言不变；Bearer 兜底删除的断言移到 credential-upgrade.test.cjs。
// 2026-12-08：补未知凭据 401 与 HMAC 回退删除的断言。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 凭据库与 relay.json 都在 require 时按 env 定路径，先设好。
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-auth-dual-'));
process.env.DEVICE_CREDENTIALS_FILE = path.join(DIR, 'relay-device-credentials.json');
process.env.DSH_HOME = DIR;

const NEW_ID = '11111111111111111111111111111111';
const OLD_ID = '22222222222222222222222222222222';
const OTHER_ID = '33333333333333333333333333333333';

fs.writeFileSync(
  path.join(DIR, 'relay.json'),
  JSON.stringify({ instanceId: NEW_ID, previousInstanceId: OLD_ID, lanSecret: 'sekret' }),
);

const credentials = require('../dsh-mobile-credentials/lib/credentials.js');
const auth = require('../lib/mobile/auth.js');
const guard = require('../lib/mobile/guarded.js');
const core = require('../lib/relay/core.js');

function reqWith(cred) {
  return { headers: { 'x-dsh-device-credential': cred } };
}

test.after(() => { fs.rmSync(DIR, { recursive: true, force: true }); });

test('过渡期鉴权：新号、旧号的凭据都认，别的号不认', () => {
  credentials.resetForTest();
  const oldCred = credentials.issue(OLD_ID, { deviceId: 'd1' }, '').credential;
  const newCred = credentials.issue(NEW_ID, { deviceId: 'd1' }, '').credential;
  const otherCred = credentials.issue(OTHER_ID, { deviceId: 'd9' }, '').credential;

  assert.deepEqual(auth.instanceIdsOf({ instanceId: NEW_ID, previousInstanceId: OLD_ID }), [NEW_ID, OLD_ID]);
  assert.equal(auth.authOutcome(reqWith(newCred)).ok, true, '新号凭据应通过');
  assert.equal(auth.authOutcome(reqWith(oldCred)).ok, true, '过渡期旧号凭据也应通过');
  assert.equal(auth.authOutcome(reqWith(otherCred)).ok, false, '不认识的号应拒绝');
});

test('未知凭据不再回退 HMAC：cert 库里查不到就是 credential-unknown', () => {
  credentials.resetForTest();
  const known = credentials.issue(NEW_ID, { deviceId: 'd-lan' }, '').credential;
  // 局域网配对签发的也是这种每设备凭据（T1），必须照常通过。
  assert.equal(auth.authOutcome(reqWith(known)).ok, true);

  // 旧的无状态 HMAC 令牌（lanSecret 签的）不再被接受。
  const hmac = core.signLanToken('sekret', NEW_ID, 3600);
  assert.equal(auth.authOutcome(reqWith(hmac)).ok, false);
  assert.equal(auth.authOutcome(reqWith(hmac)).reason, 'credential-unknown');
  assert.equal(auth.authOutcome({ headers: {} }).reason, 'unauthorized');
});

test('守卫把未知凭据回成 401 credential-unknown（老 App 能提示重新配对）', async () => {
  credentials.resetForTest();
  const res = {
    status: 0,
    body: null,
    writeHead(status) { this.status = status; },
    setHeader() {},
    end(raw) { try { this.body = JSON.parse(String(raw)); } catch { this.body = raw; } },
  };
  const wrapped = guard.createGuarded({}, auth.authOutcome)(async (_ctx, _req, r) => { r.writeHead(200); r.end('{"ok":true}'); });
  await wrapped({ headers: { 'x-dsh-device-credential': 'never-issued' }, method: 'GET', url: '/api/mobile/v1/status' }, res);
  assert.equal(res.status, 401);
  assert.equal(res.body.error.code, 'credential-unknown');
});
