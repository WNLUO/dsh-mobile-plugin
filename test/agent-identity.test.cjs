// 2026-12-27：手机状态里的 Agent 身份/团队能力形状与 DSH 默认值。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { agentIdentityOf, currentAgentIdentity, DSH_AGENT } = require('../lib/mobile/agent-identity.js');

test('Agent 身份收窄字段并按宿主事实给出团队能力', () => {
  assert.deepEqual(
    agentIdentityOf({ id: 'codex-desktop', name: 'Codex 桌面端', vendor: 'codex-desktop', args: ['secret'] }, false),
    {
      id: 'codex-desktop',
      name: 'Codex 桌面端',
      vendor: 'codex-desktop',
      capabilities: { team: false },
    },
  );
  assert.deepEqual(agentIdentityOf({ id: 'dsh' }, true), {
    id: 'dsh',
    name: 'dsh',
    capabilities: { team: true },
  });
  assert.equal(agentIdentityOf(null, true), null);
  assert.equal(agentIdentityOf({ id: '  ' }, true), null);
});

test('DSH 宿主不传 agentInfo；桌面适配层显式传了就必须只信它', () => {
  assert.deepEqual(currentAgentIdentity({}, true), {
    ...DSH_AGENT,
    capabilities: { team: true },
  });
  assert.equal(currentAgentIdentity({ agentInfo: null }, false), null,
    '桌面还没连上 Agent 时返回 null，不能伪装成 DSH');
  assert.equal(currentAgentIdentity({ agentInfo: () => null }, false), null);
  assert.deepEqual(currentAgentIdentity({
    agentInfo: () => ({ id: 'codex-desktop', name: 'Codex 桌面端' }),
  }, false), {
    id: 'codex-desktop',
    name: 'Codex 桌面端',
    capabilities: { team: false },
  });
  assert.equal(currentAgentIdentity({ agentInfo: () => { throw new Error('boom'); } }, false), null);
});
