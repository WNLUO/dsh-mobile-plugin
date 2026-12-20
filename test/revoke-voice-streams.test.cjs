// 本次改动：钉住吊销凭据时语音流真的被断开、回包仍是 200（反馈 5723:17256）。
'use strict';

/**
 * 设备凭据吊销与语音流的接线。
 *
 * 语音流和 SSE、mux 一样是「只有连接、没有请求」的长连接：凭据吊销后必须主动断，否则那条线
 * 会带着已经作废的身份继续读下去。装配层调用 `dropVoiceDeviceStreams` 时一度从移动端路由表
 * 解构，而那个模块并不导出它：凭据已经吊销、随后在收流这一步 TypeError，手机收到的是 500。
 *
 * 这里按 `lib/impl.js` 自己的 require 行取函数，走真实的吊销路由，语音流服务换成假体——
 * 换掉那行 require，用例就会以 500 转红。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-revoke-voice-'));
process.env.DSH_HOME = home;
process.env.DEVICE_CREDENTIALS_FILE = path.join(home, 'credentials.json');

const LIB = path.join(__dirname, '..', 'lib');
const INDEX = path.join(LIB, 'impl.js');
const read = (file) => fs.readFileSync(file, 'utf8');

const core = require('../lib/relay/core.js');
const { credentialsEntry } = require('../lib/shared/credentials-entry.js');
const { permissionsForTier } = require('../lib/mobile/permissions.js');
const { registerMobileRoutes } = require('../lib/routes/mobile-api.js');
const voice = require('../lib/mobile/voice/routes.js');

const store = credentialsEntry();

/** `impl.js` 解构某个名字时用的那条 require 指向哪个模块（按源码现状取，不在测试里另写一份）。 */
function implSourceOf(name, source = read(INDEX)) {
  for (const match of source.matchAll(/const\s*\{([^}]+)\}\s*=\s*require\(['"]([^'"]+)['"]\)/g)) {
    const names = match[1].split(',').map((raw) => raw.split(':')[0].trim());
    if (names.includes(name)) return match[2];
  }
  return null;
}

function fakeRes() {
  return {
    statusCode: null,
    body: '',
    writeHead(status) { this.statusCode = status; return this; },
    end(chunk) {
      this.body = String(chunk ?? '');
      this.writableEnded = true;
      this.writableFinished = true;
    },
    setHeader() {},
    getHeader() { return undefined; },
  };
}

/**
 * 按 impl.js 现在的接线起一套最小装配，然后打一次手机自己解绑那条路由。
 *
 * `dropDeviceStreams` 与 impl.js 里那个闭包同形：直接调 `dropVoiceDeviceStreams`，不兜
 * undefined —— 兜住的话这条用例就永远绿，缺陷也永远不会被它看见。
 */
async function revokeWithVoiceStream({ source = read(INDEX) } = {}) {
  const instanceId = `revoke-voice-${Math.random().toString(36).slice(2)}`;
  const state = { ...core.defaultState(), instanceId, enabled: true };
  const record = store.issue(instanceId, { deviceId: 'voice-phone' }, '', undefined, {
    permissions: permissionsForTier('full'),
  });

  const spec = implSourceOf('dropVoiceDeviceStreams', source);
  assert.ok(spec, 'lib/impl.js 没有解构 dropVoiceDeviceStreams');
  const dropVoiceDeviceStreams = require(path.resolve(LIB, spec)).dropVoiceDeviceStreams;

  const dropped = [];
  voice._setStreamServiceForTests({
    dropDevice(deviceId, id) { dropped.push({ deviceId, instanceId: id }); return 1; },
    dropAll(id) { dropped.push({ deviceId: '', instanceId: id }); return 1; },
  });

  const routes = new Map();
  const dropDeviceStreams = (deviceId) => dropVoiceDeviceStreams(deviceId, instanceId);
  const dropAllDeviceStreams = () => dropVoiceDeviceStreams('', instanceId);
  registerMobileRoutes({
    registerRoute: (route) => routes.set(route.path, route.handler),
    registerUpgradeRoute: () => {},
    guarded: (handler) => handler,
    state,
    credentials: store,
    hostMetadata: () => ({}),
    getSidecarSnapshot: () => ({}),
    safeLanCandidates: () => [],
    safeIpv6Candidates: () => [],
    lanPortInUse: () => 0,
    core,
    pairingApproval: null,
    preview: { handleUpgrade() {}, dropDevice: () => 0, dropAll: () => 0 },
    mux: { handleUpgrade() {}, dropDevice: () => 0, dropAll: () => 0 },
    dropDeviceStreams,
    dropAllDeviceStreams,
    relayControl: {
      state,
      settings: {},
      credentials: store,
      syncSidecar: async () => {},
      status: () => ({}),
      getSidecar: () => ({ request: async () => ({ revoked: 0 }) }),
      dropDeviceStreams,
      dropAllDeviceStreams,
    },
  });

  const handler = routes.get('/api/mobile/v1/device-credential/revoke');
  assert.equal(typeof handler, 'function', '吊销路由没有挂上');
  const req = { method: 'POST', headers: { 'x-dsh-device-credential': record.credential } };
  const res = fakeRes();
  let status = null;
  let body = null;
  try {
    await handler(null, req, res);
    status = res.statusCode;
    body = JSON.parse(res.body || '{}');
  } catch (error) {
    // 真实宿主对没兜住的 handler 异常回 500（不再有 JSON 信封）。
    status = 500;
    body = { error: String(error?.message || error) };
  } finally {
    voice._setStreamServiceForTests(null);
  }
  return { status, body, dropped, record, instanceId };
}

test('吊销凭据时语音流还在：回 200 并收掉那条流', async () => {
  const result = await revokeWithVoiceStream();
  assert.equal(result.status, 200, `吊销回了 ${result.status}：${JSON.stringify(result.body)}`);
  assert.deepEqual(result.body, { ok: true, revoked: true, count: 1 });
  assert.deepEqual(
    result.dropped,
    [{ deviceId: 'voice-phone', instanceId: result.instanceId }],
    '吊销要按这台设备的 deviceId 断语音流',
  );
  const live = store.lookup(result.record.credential, result.instanceId);
  assert.ok(!live || live.revokedAt, '凭据本身也要真的吊销');
});

test('变异：把语音流断开解构回移动端路由表，吊销会以 500 转红', async () => {
  const src = read(INDEX);
  const mutated = src
    .replace(
      "const { registerMobileRoutes } = require('./routes/mobile-api.js')",
      "const { registerMobileRoutes, dropVoiceDeviceStreams } = require('./routes/mobile-api.js')",
    )
    .replace("const { dropVoiceDeviceStreams } = require('./mobile/voice/routes.js')", '');
  assert.notEqual(mutated, src, '变异必须命中源码');
  const result = await revokeWithVoiceStream({ source: mutated });
  assert.equal(result.status, 500, '错名解构应当让吊销假 500');
  assert.match(String(result.body.error), /dropVoiceDeviceStreams is not a function/);
  assert.deepEqual(result.dropped, [], '流没断成，说明异常发生在收流这一步');
});
