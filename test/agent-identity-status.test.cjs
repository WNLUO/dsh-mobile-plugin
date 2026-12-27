// 2026-12-27：状态心跳里的 Agent 身份（DSH 默认、桌面 Agent、未连接）走一遍真实路由。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 插件模块可能在 require 时按 DSH_HOME 找状态文件，先隔离到临时目录。
process.env.DSH_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-agent-identity-'));

const { registerMobileRoutes } = require('../lib/routes/mobile-api.js');

function fakeRes() {
  const res = { status: 0, raw: '', headersSent: false, writableEnded: false };
  res.writeHead = (status) => { res.status = status; res.headersSent = true; };
  res.setHeader = () => {};
  res.write = () => true;
  res.end = (chunk) => {
    res.raw = String(chunk == null ? '' : chunk);
    res.writableEnded = true;
  };
  return res;
}

async function readStatus(extraDeps = {}, ctx = {}) {
  const routes = [];
  registerMobileRoutes({
    registerRoute: (route) => routes.push(route),
    registerUpgradeRoute: () => {},
    guarded: (handler) => handler,
    state: { enabled: true, instanceId: 'inst-agent', relayUrl: '' },
    hostMetadata: () => ({}),
    getSidecarSnapshot: () => ({}),
    safeLanCandidates: () => [],
    safeIpv6Candidates: () => [],
    lanPortInUse: () => 18787,
    preview: { handleUpgrade() {} },
    pairingApproval: null,
    ...extraDeps,
  });
  const route = routes.find((item) => item.path === '/api/mobile/v1/status');
  assert.ok(route);
  const res = fakeRes();
  await route.handler(ctx, { url: '/api/mobile/v1/status', method: 'GET', headers: {} }, res);
  return { status: res.status, body: JSON.parse(res.raw) };
}

test('DSH 宿主模式：默认报 DSH 身份，团队能力取宿主服务是否真的存在', async () => {
  const withTeams = await readStatus({}, { get: (name) => (name === 'agentTeams' ? {} : null) });
  assert.equal(withTeams.status, 200);
  assert.deepEqual(withTeams.body.agent, {
    id: 'dsh',
    name: 'DSH',
    vendor: 'dsh',
    capabilities: { team: true },
  });
  const withoutTeams = await readStatus({}, {});
  assert.equal(withoutTeams.body.agent.capabilities.team, false);
  assert.equal(withoutTeams.body.teamAvailable, false);
});

test('桌面适配层：报当前 Agent；还没连上 Agent 时不冒充 DSH', async () => {
  const codex = await readStatus({
    agentInfo: () => ({ id: 'codex-desktop', name: 'Codex 桌面端', vendor: 'codex-desktop' }),
  });
  assert.deepEqual(codex.body.agent, {
    id: 'codex-desktop',
    name: 'Codex 桌面端',
    vendor: 'codex-desktop',
    capabilities: { team: false },
  });
  assert.equal(codex.body.teamAvailable, false);
  const missing = await readStatus({ agentInfo: () => null });
  assert.equal(Object.hasOwn(missing.body, 'agent'), false);
});
