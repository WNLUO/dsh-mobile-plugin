// 2026-12-15：一键搭建第八步换代存活心跳：旧代还在跑时新代不误判卡死重跑，真中断仍按 15 分钟恢复。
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
