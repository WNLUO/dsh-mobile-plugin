// frpc 实现指纹：本机路径纳入哈希 —— 路径变了换代必须换新 runner，不再靠改源码注释骗指纹（缺陷 3903）。
'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

/** 造一个够 installTransportHosts 跑起来的最小 ctx（照 transport-host-frp-adopt.test.cjs）。 */
function fakeCtx() {
  const services = {};
  return {
    services,
    ctx: {
      logger: { warn() {}, info() {}, debug() {} },
      reflect: { provide: (name, obj) => { services[name] = obj; } },
      effect: (fn) => {
        let cleanup;
        try { cleanup = fn(); } catch { cleanup = undefined; }
        return () => { if (typeof cleanup === 'function') { try { cleanup(); } catch { /* ignore */ } } };
      },
      get: () => null,
      webServer: { port: 19387, register: () => () => {}, registerUpgrade: () => () => {} },
    },
  };
}

test('frpc 指纹：localFrpcPath 相同 → 指纹相同，不同 → 指纹不同', () => {
  const { frpcFingerprint } = require('../lib/frpc/runner.cjs');
  const a = frpcFingerprint(undefined, '/opt/frpc/frpc');
  const b = frpcFingerprint(undefined, '/opt/frpc/frpc');
  const c = frpcFingerprint(undefined, '/opt/frpc/frpc-safe');
  assert.equal(a, b, '同一路径两次算出的指纹必须一致，否则换代会被误判成「变了」而重连');
  assert.notEqual(a, c, 'localFrpcPath 改了指纹必须变，否则外壳沿用旧 runner、仍按旧路径启动');
  assert.match(a, /^[0-9a-f]{16}$/, '指纹应是 16 位十六进制');
});

test('frpc 指纹：老调用点不传路径与传空串等价', () => {
  const { frpcFingerprint } = require('../lib/frpc/runner.cjs');
  assert.equal(frpcFingerprint(), frpcFingerprint(undefined, ''), '不传路径应与空串一致，兼容老调用点');
});

test('路径变化经外壳 adopt：沿用 / 换新并 dispose 旧 runner（缺陷 3903 回归）', async () => {
  const { installTransportHosts } = await import('../lib/shell/transport-host.js');
  const { frpcFingerprint } = require('../lib/frpc/runner.cjs');
  const { services, ctx } = fakeCtx();
  installTransportHosts(ctx);
  const frp = services.dshMobileTransportFrp;
  assert.ok(frp && typeof frp.adopt === 'function', '外壳应暴露 adopt 给这一代交出 runner');

  const disposed = [];
  const create = ({ portOf }) => {
    const runner = { portOf, shouldAutoStart: () => false, start() {}, dispose() { disposed.push(runner); } };
    return runner;
  };

  const oldPath = frpcFingerprint(undefined, '/opt/frpc/frpc');
  const newPath = frpcFingerprint(undefined, '/opt/frpc/frpc-safe');
  const a = frp.adopt({ fingerprint: oldPath, create });
  const b = frp.adopt({ fingerprint: oldPath, create });
  assert.equal(b, a, '同路径（同指纹）必须沿用同一个 runner，换代不断 FRP');
  assert.equal(disposed.length, 0, '沿用不能 dispose');

  const c = frp.adopt({ fingerprint: newPath, create });
  assert.notEqual(c, a, '路径变了要换新 runner（这条线路短暂重连）');
  assert.equal(disposed.length, 1, '换新时旧 runner 要被 dispose，否则仍按旧路径启动');
  assert.equal(frp.runner, c, '外壳持有的要换成新的那个');
});
