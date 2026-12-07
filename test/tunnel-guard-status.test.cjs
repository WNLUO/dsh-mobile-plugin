// 2026-12-08：中转是否校验隧道注册密钥要能在宿主状态里看见（enforced/open/unknown）。
'use strict';

/**
 * 隧道注册守卫的观测字段：中转注册回执 `tunnelAuth: 'secret'|'none'` → `tunnelGuard`。
 *
 * 三种取值都必须能测：`secret` → enforced、`none` → open、字段缺失（老中转）→ unknown。
 * 它只是状态字段，不改任何路由行为；但「自建中转没配注册密钥」这件事只有这里能看出来。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const { tunnelGuardOf, createStatusView } = require('../lib/relay/status.js');

const read = (...parts) => fs.readFileSync(path.join(__dirname, '..', ...parts), 'utf8');

test('tunnelGuardOf：secret → enforced，none → open，缺失/未知 → unknown', () => {
  assert.equal(tunnelGuardOf({ tunnelGuard: 'enforced' }), 'enforced');
  assert.equal(tunnelGuardOf({ tunnelGuard: 'open' }), 'open');
  assert.equal(tunnelGuardOf({}), 'unknown');
  assert.equal(tunnelGuardOf({ tunnelGuard: 'bogus' }), 'unknown');
  assert.equal(tunnelGuardOf(null), 'unknown');
});

test('status() 原样带出 sidecar 快照里的 tunnelGuard，老快照不报时是 unknown', () => {
  const deps = (tunnelGuard) => ({
    state: { enabled: true, instanceId: 'i1', pairingCode: 'C', relayUrl: '', name: 'h' },
    webServerPort: 3080,
    getSidecarSnapshot: () => ({ tunnel: { state: 'connected', error: null, ...(tunnelGuard ? { tunnelGuard } : {}) }, lan: {} }),
    lanPortInUse: () => 18787,
    getLanPortAdjusted: () => false,
    getSidecarState: () => 'healthy',
    getSidecarRestarts: () => 0,
    getSidecarRestartedAt: () => 0,
    getSidecarRestartError: () => null,
    getMirrorPush: () => ({ pushedAt: 0, ok: null, error: null }),
  });
  assert.equal(createStatusView(deps('enforced'))().tunnelGuard, 'enforced');
  assert.equal(createStatusView(deps('open'))().tunnelGuard, 'open');
  assert.equal(createStatusView(deps())().tunnelGuard, 'unknown');
});

test('隧道客户端把 tunnelAuth 映射成三档，worker 把它塞进状态快照', () => {
  const tunnel = read('lib', 'relay', 'tunnel.js');
  assert.match(tunnel, /registered\.tunnelAuth === 'secret'/, 'secret 要映射成 enforced');
  assert.match(tunnel, /registered\.tunnelAuth === 'none'/, 'none 要映射成 open');
  assert.match(tunnel, /this\.tunnelGuard = 'unknown'/, '老中转缺字段默认 unknown');
  const worker = read('lib', 'sidecar-facade-worker.cjs');
  assert.match(worker, /tunnelGuard = current\.tunnelGuard \|\| 'unknown'/, '注册成功要把对端的能力记下来');
});

test('两条 status 出口都只加 tunnelGuard，不改已有字段', () => {
  const status = read('lib', 'relay', 'status.js');
  assert.match(status, /tunnelGuard: tunnelGuardOf\(sidecarSnapshot\?\.tunnel\)/);
  const mobile = read('lib', 'routes', 'mobile-api.js');
  assert.match(mobile, /tunnelGuard:/, '手机端 status 也要能读到');
});
