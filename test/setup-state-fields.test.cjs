// 2026-12-16：一键搭建状态口白名单要收 vSwitchId，手工建好交换机后经接口写回即可续跑。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-state-fields-'));
process.env.DSH_HOME = HOME;

async function post(body) {
  const mod = await import('../lib/agent/setup-state.js');
  let handler;
  let result;
  mod.registerAgentSetupStateRoutes({
    registerRoute: (route) => { handler = route.handler; },
    localOnly: (_methods, fn) => fn,
    readJson: async () => body,
    sendJson: (_res, status, payload) => { result = { status, payload }; },
  });
  await handler({}, {});
  return result;
}

test('状态口可写 vSwitchId，手工建好交换机后经接口写回而不是只靠改本机文件', async () => {
  const res = await post({ vSwitchId: 'vsw-manual', vpcId: 'vpc-1' });
  assert.equal(res.status, 200);
  assert.equal(res.payload.state.vSwitchId, 'vsw-manual');
  assert.equal(res.payload.state.vpcId, 'vpc-1');
  const saved = JSON.parse(fs.readFileSync(path.join(HOME, 'mobile-setup-state.json'), 'utf8'));
  assert.equal(saved.vSwitchId, 'vsw-manual');
});

test('状态口仍拒其它未知字段，加白名单只放交换机 ID 不整体敞开', async () => {
  const { FIELDS } = await import('../lib/agent/setup-state.js');
  assert.ok(FIELDS.includes('vSwitchId'), '白名单含交换机 ID');
  const res = await post({ totallyUnknownField: 1 });
  assert.equal(res.status, 400);
  assert.equal(res.payload.error.code, 'bad-request');
});
