// 2026-12-08：镜像清单信封（所有已配对设备都能解才封）与设备能力位。
'use strict';

/**
 * 镜像清单的信封口径。
 *
 * 只有**所有**已配对设备都发过 `X-Dsh-Mirror-Env: 1`（能力只升不降）且本机有历史密钥时，
 * 才把 `sessions` / `workspaces` 用 `dsh-history-v1|<scope>|<instanceId>` 封进 `env`；
 * 混一台老设备、零设备、没有 HK 都回到明文 —— 老用户行为不变。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mirror-env-'));
process.env.DEVICE_CREDENTIALS_FILE = path.join(DIR, 'credentials.json');

const { allDevicesCanDecodeMirror, sealMirrorPayload } = require('../lib/mirror/pusher.cjs');
const { openHistoryBlob } = require('../lib/mirror/history-blob.cjs');
const { deviceMetaFromHeaders } = require('../lib/shared/device-headers.js');
const credentials = require('../dsh-mobile-credentials/lib/credentials.js');

const HK = crypto.randomBytes(32).toString('base64url');
const INSTANCE = 'inst-mirror-env';

test.after(() => { fs.rmSync(DIR, { recursive: true, force: true }); });

const payload = () => ({
  kind: 'sync',
  at: 1,
  sessions: { ok: true, revision: 'rev-s', generatedAt: 111, items: [{ sessionId: 's1', title: '标题', cwd: '/Users/me/项目' }] },
  workspaces: { ok: true, revision: 'rev-w', generatedAt: 222, items: [{ workspaceId: 'w1', path: '/Users/me/项目' }] },
  messages: { s1: { ok: true, items: [] } },
});

test('只有能解的新设备：sessions / workspaces 各封一层，外层元数据不变', () => {
  assert.equal(allDevicesCanDecodeMirror([{ mirrorEnv: true }, { mirrorEnv: true }]), true);
  const out = sealMirrorPayload(payload(), { eligible: true, historyKey: HK, instanceId: INSTANCE });
  for (const scope of ['sessions', 'workspaces']) {
    const outer = out[scope];
    assert.equal(outer.ok, true);
    assert.equal(typeof outer.revision, 'string');
    assert.ok(Number.isFinite(outer.generatedAt));
    assert.equal(typeof outer.env, 'string', 'env 是信封 JSON 串');
    // 外层不能残留明文 items / 标题 / 绝对路径。
    assert.equal(outer.items, undefined);
    assert.ok(!JSON.stringify(outer).includes('/Users/me/项目'));
  }
  const innerSessions = openHistoryBlob(HK, 'sessions', INSTANCE, out.sessions.env);
  assert.equal(innerSessions.items[0].cwd, '/Users/me/项目');
  const innerWorkspaces = openHistoryBlob(HK, 'workspaces', INSTANCE, out.workspaces.env);
  assert.equal(innerWorkspaces.items[0].path, '/Users/me/项目');
});

test('混一台老设备 / 零设备：能力判定为否，帧回到明文', () => {
  assert.equal(allDevicesCanDecodeMirror([]), false, '零设备不能封');
  assert.equal(allDevicesCanDecodeMirror([{ mirrorEnv: true }, {}]), false, '混一台老设备就不能封');
  const before = payload();
  const out = sealMirrorPayload(before, { eligible: false, historyKey: HK, instanceId: INSTANCE });
  assert.equal(out.sessions, before.sessions, 'eligibility 为否时原样返回');
  assert.equal(out.workspaces, before.workspaces);
});

test('没有历史密钥：即使全都能解也推明文', () => {
  const before = payload();
  const out = sealMirrorPayload(before, { eligible: true, historyKey: '', instanceId: INSTANCE });
  assert.deepEqual(out.sessions, before.sessions);
  assert.equal(out.sessions.env, undefined);
});

test('能力位只升不降：带一次 X-Dsh-Mirror-Env: 1 就记进凭据记录', () => {
  credentials.resetForTest();
  const meta = deviceMetaFromHeaders({ headers: { 'x-dsh-mirror-env': '1' } });
  assert.equal(meta.mirrorEnv, true);
  const issued = credentials.issue(INSTANCE, { deviceId: 'dev-new' }, '', undefined, { permissions: ['view'] });
  const record = credentials.lookup(issued.credential, INSTANCE);
  credentials.touch(record, { meta });
  assert.equal(record.mirrorEnv, true);
  assert.ok(record.mirrorEnvAt > 0);
  // 后续请求不带这个头，不能把能力冲掉。
  credentials.touch(record, { meta: deviceMetaFromHeaders({ headers: {} }) });
  assert.equal(credentials.lookup(issued.credential, INSTANCE).mirrorEnv, true);
  const row = credentials.listDevices(INSTANCE).find((item) => item.deviceId === 'dev-new');
  assert.equal(row.mirrorEnv, true);
});

test('pusher 的出口确实调用封装（源码契约）', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'mirror', 'pusher.cjs'), 'utf8');
  assert.match(src, /getSidecar\(\)\.pushSync\(sealMirrorPayload\(payload, envelopeForPush\(\)\)\)/);
});
