// 2026-12-08：出示凭据已有记录时设备号只认记录，没有记录的老凭据才取请求体。
// 2026-12-08：旧协议记录不再回明文，改为 401 credential-unknown。
'use strict';

/**
 * 旧凭据原地升级（`POST /api/mobile/v1/device-credential/upgrade`）的规格。
 *
 * 这条路的**唯一判据**是：升级之后，手机手上那把钥匙能验过宿主存下的那把。曾经宿主自己
 * 生成一套密钥、只把标识回给手机，于是升级完两端各拿一把钥匙 —— 会话标成加密，之后每一条
 * 请求都是 `e2ee-bad-signature`，比不升级更糟。所以这里的用例不比对字段，而是真的拿升级
 * 回包里那套材料去签一条请求，交给宿主的信封校验。
 *
 * 运行：node --test test/credential-upgrade.test.cjs
 */

const assert = require('node:assert/strict');
const path = require('node:path');
const { Readable } = require('node:stream');
const { test } = require('node:test');

const e2ee = require(path.join(__dirname, '..', 'lib', 'shared', 'e2ee.js'));
const { openRequest } = require(path.join(__dirname, '..', 'lib', 'shared', 'e2ee-request.js'));
const { handleCredentialUpgrade } = require(path.join(__dirname, '..', 'lib', 'mobile', 'credential-upgrade.js'));

const INSTANCE = 'testupgrade1';

function fakeRes() {
  return {
    status: 0,
    body: null,
    writeHead(status) { this.status = status; },
    setHeader() {},
    end(raw) {
      if (this.status === 0) this.status = 200;
      try { this.body = JSON.parse(raw); } catch { this.body = raw; }
    },
  };
}

/** 凭据库最小假体：只实现这条路由用到的那三样。 */
function fakeStore(initial = []) {
  const records = initial.slice();
  return {
    records,
    renewed: [],
    touched: [],
    lookup(credential) {
      return records.find((record) => record.credential === credential) || null;
    },
    /** 宿主真实实现里的按 keyId 找活记录（2026-10-26 起升级那条路靠它判重）。 */
    findByKeyId(_instanceId, keyId) {
      return records.find((record) => record.keyId === keyId) || null;
    },
    touch(record, info) { this.touched.push({ record, info }); return true; },
    renew(record) { this.renewed.push(record); },
    issue(instanceId, device, _hostToken, _ttl, extra = {}) {
      const credential = `${instanceId}.deadbeef.${Math.random().toString(36).slice(2)}`;
      // 身份那几格照宿主 deviceMeta 的口径带进来（空的不写）。
      const meta = {};
      for (const key of ['name', 'platform', 'osVersion', 'appVersion']) {
        const value = device?.[key];
        if (typeof value === 'string' && value) meta[key] = value;
      }
      const record = { credential, instanceId, deviceId: device.deviceId || '', expiresAt: Date.now() + 3600_000, ...meta, ...extra };
      records.push(record);
      return { credential, deviceId: record.deviceId, expiresAt: record.expiresAt, keyId: extra.keyId };
    },
  };
}

/** 一条 T1 记录（凭据 + 已经存好的密钥材料）。 */
function t1Record(credential, keyId, deviceKey) {
  return { credential, instanceId: INSTANCE, deviceId: 'dev-1', keyId, deviceKey };
}

function reqWith(credential, body) {
  return { headers: { 'x-dsh-device-credential': credential }, body };
}

async function upgrade(req, store) {
  const res = fakeRes();
  await handleCredentialUpgrade(req, res, { instanceId: INSTANCE, store });
  return res;
}

/** 用一把设备主密钥签一条 GET，交给宿主的信封校验 —— 能过就说明两边是同一把钥匙。 */
function sealedGetPasses(deviceKey, keyId, store) {
  const keys = e2ee.deriveSessionKeys(Buffer.from(deviceKey, 'base64url'));
  const ts = Date.now();
  const nonce = Buffer.from('0123456789ab', 'utf8').toString('base64url');
  const canonical = e2ee.canonicalString({
    method: 'GET',
    path: '/api/mobile/v1/status',
    query: '',
    ts,
    nonce,
    bodyBytes: Buffer.alloc(0),
  });
  const headers = {
    'x-dsh-proto': '2',
    'x-dsh-key-id': keyId,
    'x-dsh-ts': String(ts),
    'x-dsh-nonce': nonce,
    'x-dsh-sig': e2ee.sign(keys.sig, canonical),
  };
  const req = { headers, method: 'GET', url: '/api/mobile/v1/status' };
  const opened = openRequest(req, { keyFor: (id) => store.records.find((record) => record.keyId === id) || null });
  return opened;
}

test('手机带上自己的密钥：宿主存的就是这一把，回包 keyId 与本地一致', async () => {
  // 升级前的样子：只有凭据，没有密钥材料（协议 v1）。
  const store = fakeStore([{ credential: 'old-hmac-token', instanceId: INSTANCE, deviceId: 'dev-1' }]);
  const phoneKey = Buffer.alloc(32, 7).toString('base64url');
  const phoneKeyId = 'a1b2c3d4e5f60718';

  const res = await upgrade(reqWith('old-hmac-token', {
    device: { deviceId: 'dev-1' },
    deviceKey: phoneKey,
    keyId: phoneKeyId,
  }), store);

  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.upgraded, true);
  assert.equal(res.body.keyId, phoneKeyId, '回包必须回手机自己那个 keyId，否则手机按另一个标识去签');
  assert.equal(res.body.proto, 2);

  const stored = store.lookup(res.body.deviceCredential);
  assert.equal(stored.deviceKey, phoneKey, '宿主存的必须是手机那把钥匙');
  assert.equal(stored.keyId, phoneKeyId);

  // 真正的判据：手机按 v2 封一条请求，宿主能验过。
  const opened = sealedGetPasses(phoneKey, phoneKeyId, store);
  assert.equal(opened.ok, true, `升级之后手机那把钥匙必须能验过（实际：${opened.code || '健忘'}）`);
});

/**
 * 明文请求的真形状：守卫只为带信封的请求预先解好 `req.body`，老会话（v1）发的明文请求
 * 必须由 handler 自己把流读完。少了这一步宿主永远看到空对象、永远回「没升级」，App 那边
 * 就一直停在「链路未加密」——这条测试就是钉这个（旧实现只读 `req.body`，这里必红）。
 */
test('明文请求（req.body 没被预解）：从流里读出密钥，照样升级成功', async () => {
  const store = fakeStore([{ credential: 'old-hmac-token', instanceId: INSTANCE, deviceId: 'dev-1' }]);
  const phoneKey = Buffer.alloc(32, 5).toString('base64url');
  const phoneKeyId = '1122334455667788';
  const req = Readable.from([Buffer.from(JSON.stringify({
    device: { deviceId: 'dev-1' },
    deviceKey: phoneKey,
    keyId: phoneKeyId,
  }))]);
  // 只有头，没有 `body`：与守卫交给 handler 的那个请求对象同形。
  req.headers = { 'x-dsh-device-credential': 'old-hmac-token', 'content-type': 'application/json' };

  const res = await upgrade(req, store);

  assert.equal(res.body.upgraded, true, '明文请求的体必须被读出来，否则这条升级永远不生效');
  assert.equal(res.body.keyId, phoneKeyId);
  assert.equal(store.lookup(res.body.deviceCredential).deviceKey, phoneKey);
});

test('旧协议记录没带密钥：不再回明文，401 credential-unknown', async () => {
  const store = fakeStore();
  const res = await upgrade(reqWith('old-hmac-token', { device: { deviceId: 'dev-1' } }), store);

  assert.equal(res.status, 401);
  assert.equal(res.body.error.code, 'credential-unknown');
  assert.equal(store.records.length, 0, '不许替手机生成一把它永远不会知道的钥匙');
});

test('已经是 T1 且没带密钥：只续期，幂等', async () => {
  const phoneKey = Buffer.alloc(32, 3).toString('base64url');
  const store = fakeStore([t1Record('t1-token', '0011223344556677', phoneKey)]);
  const res = await upgrade(reqWith('t1-token', { device: { deviceId: 'dev-1' } }), store);

  assert.equal(res.status, 200);
  assert.equal(res.body.upgraded, false);
  assert.equal(res.body.keyId, '0011223344556677');
  assert.equal(store.renewed.length, 1);
  assert.equal(store.records.length, 1, '幂等调用不许再签一条');
});

test('已经 T1 但手机换了新密钥（重装）：换发一条，新钥匙立刻可用', async () => {
  const store = fakeStore([t1Record('t1-token', '0011223344556677', Buffer.alloc(32, 3).toString('base64url'))]);
  const newKey = Buffer.alloc(32, 9).toString('base64url');
  const newKeyId = 'ffffffffffffffff';

  const res = await upgrade(reqWith('t1-token', { deviceKey: newKey, keyId: newKeyId, device: { deviceId: 'dev-1' } }), store);

  assert.equal(res.body.upgraded, true);
  assert.equal(res.body.keyId, newKeyId);
  const stored = store.lookup(res.body.deviceCredential);
  assert.equal(stored.deviceKey, newKey);
  assert.equal(sealedGetPasses(newKey, newKeyId, store).ok, true);
});

test('密钥形状不对：400，且不落库', async () => {
  const store = fakeStore();
  const res = await upgrade(reqWith('old-hmac-token', { deviceKey: 'not-a-key', keyId: 'zz' }), store);

  assert.equal(res.status, 400);
  assert.equal(res.body.error.code, 'bad-device-secret');
  assert.equal(store.records.length, 0);
});

/**
 * 同一个 keyId 重复升级不再堆记录（2026-10-26）。
 *
 * 手机那边重试时可能碰上「宿主已经签过了、响应丢在路上」：没有判重的话，每次重试都往凭据账
 * 上多写一条，面板于是出现一串同名的行（实测同一台设备 54 分钟里堆了 39 条）。
 * 判据不是「记了几条」，而是**第二次之后手机那把钥匙照样能验过** —— 判重不能把链路弄坏。
 */
test('同一个 keyId 再升级一次：不新签记录，回包让手机继续用手上那枚凭据', async () => {
  const store = fakeStore([{ credential: 'old-hmac-token', instanceId: INSTANCE, deviceId: 'dev-1' }]);
  const phoneKey = Buffer.alloc(32, 9).toString('base64url');
  const phoneKeyId = 'ffeeddccbbaa9988';

  const first = await upgrade(reqWith('old-hmac-token', {
    device: { deviceId: 'dev-1', name: 'Pixel 9', platform: 'android', osVersion: '34', appVersion: '0.3.24' },
    deviceKey: phoneKey,
    keyId: phoneKeyId,
  }), store);
  assert.equal(first.body.upgraded, true);
  const afterFirst = store.records.length;

  // 重试：手机带着同一把密钥、同一个 old-hmac-token 又来了一次（上次回包丢了）。
  const second = await upgrade(reqWith('old-hmac-token', {
    device: { deviceId: 'dev-1', name: 'Pixel 9', platform: 'android', osVersion: '34', appVersion: '0.3.24' },
    deviceKey: phoneKey,
    keyId: phoneKeyId,
  }), store);

  assert.equal(second.status, 200);
  assert.equal(second.body.upgraded, true, '对手机来说这次依然是「已经换成 T1」');
  assert.equal(second.body.keyId, phoneKeyId);
  assert.equal(second.body.deviceCredential, 'old-hmac-token', '回包里给的应当就是它手上那枚凭据');
  assert.equal(store.records.length, afterFirst, '重试不许再往凭据账上写一条');

  // 真正的判据：判重之后这条链路照样通。
  const opened = sealedGetPasses(phoneKey, phoneKeyId, store);
  assert.equal(opened.ok, true, `判重之后手机那把钥匙必须仍然验得过（实际：${opened.code || '健忘'}）`);
});

test('升级写进来的记录带上手机自报的身份（不再是「未知设备 + 加密」）', async () => {
  const store = fakeStore([{ credential: 'old-hmac-token', instanceId: INSTANCE, deviceId: 'dev-1' }]);
  const res = await upgrade(reqWith('old-hmac-token', {
    device: {
      deviceId: 'dev-1',
      name: 'Pixel 9',
      platform: 'android',
      osVersion: '34',
      appVersion: '0.3.24',
    },
    deviceKey: Buffer.alloc(32, 3).toString('base64url'),
    keyId: '0102030405060708',
  }), store);

  const stored = store.lookup(res.body.deviceCredential);
  assert.equal(stored.name, 'Pixel 9', '升级出来的记录必须带名字，否则面板只能画「未知设备」');
  assert.equal(stored.appVersion, '0.3.24');
  assert.equal(stored.platform, 'android');
  assert.equal(stored.osVersion, '34');
});

test('出示凭据已有记录：请求体改报别人的 deviceId，也只认记录上那台', async () => {
  const store = fakeStore([{ credential: 'old-hmac-token', instanceId: INSTANCE, deviceId: 'dev-1' }]);

  const res = await upgrade(reqWith('old-hmac-token', {
    device: { deviceId: 'someone-else', id: 'someone-else' },
    deviceKey: Buffer.alloc(32, 2).toString('base64url'),
    keyId: 'aabbccddeeff0011',
  }), store);

  assert.equal(res.status, 200);
  assert.equal(res.body.deviceId, 'dev-1');
  const stored = store.lookup(res.body.deviceCredential);
  assert.equal(stored.deviceId, 'dev-1', '新签的凭据必须仍绑在出示凭据那一台名下');
});

test('升级前没有记录：设备号才取请求体', async () => {
  const store = fakeStore();

  const res = await upgrade(reqWith('stateless-pass', {
    device: { deviceId: 'brand-new' },
    deviceKey: Buffer.alloc(32, 4).toString('base64url'),
    keyId: '00112233aabbccdd',
  }), store);

  assert.equal(res.status, 200);
  assert.equal(store.lookup(res.body.deviceCredential).deviceId, 'brand-new');
});
