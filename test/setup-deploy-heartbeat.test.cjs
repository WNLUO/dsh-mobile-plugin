// 2026-12-15：一键搭建第八步换代存活心跳：旧代还在跑时新代不误判卡死重跑，真中断仍按 15 分钟恢复。
// 2026-12-15：重置把订单/实例等云侧状态一并清掉；镜像 sha512 校验不再依赖 Windows 没有的 shasum。
// 2026-12-15：写回不再调用发布包里没有的 scripts/agent-network.mjs，改在 lib 内联走本机匿名口。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-heartbeat-'));
process.env.DSH_HOME = HOME;

const STEP_IDS = ['precheck', 'image', 'instance', 'network', 'frps', 'writeback'];

function runningState(updatedAt) {
  return {
    status: 'running', step: 1,
    steps: STEP_IDS.map((id, index) => ({
      id, label: id, status: index === 0 ? 'done' : index === 1 ? 'running' : 'pending',
    })),
    error: '', notice: '', updatedAt,
  };
}

test('旧代还在跑（心跳新鲜）时，新代不把超时的 running 判成卡死重跑', async () => {
  const mod = await import('../lib/agent/setup-deploy.js');
  fs.writeFileSync(path.join(HOME, 'mobile-deploy-state.json'), JSON.stringify(runningState(Date.now() - 2 * 60 * 60_000)));
  fs.writeFileSync(mod.heartbeatFile(), String(Date.now()));

  const state = await mod.resumeAfterPayment();

  assert.equal(state.status, 'running');
  assert.equal(state.steps[1].status, 'running');
  assert.equal(state.notice, '');
});

test('心跳过期（真中断）时，仍按原规则退回当前步骤重跑', async () => {
  const mod = await import('../lib/agent/setup-deploy.js');
  fs.writeFileSync(path.join(HOME, 'mobile-deploy-state.json'), JSON.stringify(runningState(Date.now() - 2 * 60 * 60_000)));
  fs.writeFileSync(mod.heartbeatFile(), String(Date.now() - 60 * 60_000));

  const state = await mod.resumeAfterPayment();

  assert.equal(state.status, 'idle');
  assert.equal(state.steps[1].status, 'pending');
  assert.match(state.notice, /自动恢复/);
});

test('重置清掉订单与实例状态，保留用户选的区域与计费档', async () => {
  const mod = await import('../lib/agent/setup-deploy.js');
  const setup = {
    region: 'cn-chengdu', billing: 'subscription', done: true,
    orderId: 'order-1', instanceId: 'i-1', imageId: 'm-1',
    securityGroupId: 'sg-1', vSwitchId: 'vsw-1', serverIp: '1.2.3.4',
    notice: '上次失败', noticeAt: 1,
  };
  fs.writeFileSync(path.join(HOME, 'mobile-setup-state.json'), JSON.stringify(setup));
  const after = mod.resetState();
  const saved = JSON.parse(fs.readFileSync(path.join(HOME, 'mobile-setup-state.json'), 'utf8'));
  assert.equal(after.status, 'idle');
  assert.equal(saved.region, 'cn-chengdu');
  assert.equal(saved.billing, 'subscription');
  for (const key of ['done', 'orderId', 'instanceId', 'imageId', 'securityGroupId', 'vSwitchId', 'serverIp', 'notice', 'noticeAt']) {
    assert.ok(!(key in saved), `${key} 应随重置清掉`);
  }
});

test('镜像 sha512 用 node crypto，与平台命令无关', async () => {
  const mod = await import('../lib/agent/setup-deploy.js');
  const file = path.join(HOME, 'sha512-input.bin');
  fs.writeFileSync(file, 'abc');
  assert.equal(await mod.sha512File(file),
    'ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a' +
    '2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f');
});

test('写回不再依赖发布包外的脚本，直接打本机匿名口', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy-server.js'), 'utf8');
  assert.doesNotMatch(source, /agent-network\.mjs/, '发布包不带 scripts/，写回不能再 exec 那个脚本');
  assert.match(source, /\/api\/relay\/agent\/frp/, '写回要走已有的本机匿名口');
});
