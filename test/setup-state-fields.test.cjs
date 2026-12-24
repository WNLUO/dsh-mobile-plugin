// 2026-12-16：一键搭建状态口白名单要收 vSwitchId，手工建好交换机后经接口写回即可续跑。
// 2026-12-21：notice 改成 step 只要变了就清，往前走到下一步（含权限检查通过后放行）也不留旧失败文案。
// 2026-12-18：页面退回上一步时状态口清掉 notice，旧步骤的失败/进度提示不跟着回去。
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

test('用户退回上一步时清掉 notice 与 noticeAt，旧步骤的提示不留在现在这一步', async () => {
  await post({ step: 8, notice: '用户已走到第 8 步「付款或充值」。', noticeAt: 1797522608537 });
  const back = await post({ step: 6 });
  assert.equal(back.status, 200);
  assert.equal(back.payload.state.notice, undefined, '退回后 notice 必须清空');
  assert.equal(back.payload.state.noticeAt, undefined);
  const saved = JSON.parse(fs.readFileSync(path.join(HOME, 'mobile-setup-state.json'), 'utf8'));
  assert.equal(saved.notice, undefined, '清空要落盘，不能只在回包里');
});

test('同一步重复写入不清 notice，step 只要变了就清——往前走到下一步也不例外', async () => {
  await post({ step: 6, notice: '第 3 步失败：镜像校验失败', noticeAt: 1 });
  const same = await post({ step: 6, scope: 'cn' });
  assert.equal(same.payload.state.notice, '第 3 步失败：镜像校验失败');
  const forward = await post({ step: 7 });
  assert.equal(forward.payload.state.notice, undefined, '前推也要清掉上一步的失败原因');
  assert.equal(forward.payload.state.noticeAt, undefined);
});

test('权限检查通过后页面继续往前走，权限未通过的旧 notice 不再挂着', async () => {
  fs.rmSync(path.join(HOME, 'mobile-setup-state.json'), { force: true });
  await post({ step: 4, notice: '权限检查未通过：OSS 未开通', noticeAt: 1797522608537 });
  const passed = await post({ step: 5 });
  assert.equal(passed.status, 200);
  assert.equal(passed.payload.state.notice, undefined, '权限通过、进入下一步后旧失败文案必须清掉');
  assert.equal(passed.payload.state.noticeAt, undefined);
  const saved = JSON.parse(fs.readFileSync(path.join(HOME, 'mobile-setup-state.json'), 'utf8'));
  assert.equal(saved.notice, undefined, '清空要落盘');
});
