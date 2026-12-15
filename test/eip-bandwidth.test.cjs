// 2026-12-15：一键搭建两处确认缺陷的回归守卫。
// a) 页面选了 EIP 带宽，申请时却写死 100；b) 宿主只听局域网时控制面探测只打回环，判成找不到端口。
// 假体写法照抄仓内现有用例：globalThis.fetch 计数桩见 feedback.test.cjs，
// os.networkInterfaces 替换见 relay-control.test.cjs，源码断言见 setup-deploy-heartbeat.test.cjs。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DEPLOY = path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy.js');
const SERVER = path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy-server.js');

function withFetch(fake, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = fake;
  return Promise.resolve(fn()).finally(() => { globalThis.fetch = original; });
}

async function withNetworkInterfaces(fake, fn) {
  const original = os.networkInterfaces;
  os.networkInterfaces = fake;
  try { return await fn(); } finally { os.networkInterfaces = original; }
}

test('EIP 带宽取页面所选，没选或非法退回 100', async () => {
  const { eipBandwidth } = await import('../lib/agent/setup-deploy.js');
  assert.equal(eipBandwidth({ bandwidth: 200 }), 200);
  assert.equal(eipBandwidth({ bandwidth: '200' }), 200);
  assert.equal(eipBandwidth({}), 100);
  assert.equal(eipBandwidth({ bandwidth: '' }), 100);
  assert.equal(eipBandwidth({ bandwidth: 'abc' }), 100);
  assert.equal(eipBandwidth({ bandwidth: 0 }), 100);
});

test('申请 EIP 用的是所选带宽，不再写死 100', () => {
  const source = fs.readFileSync(DEPLOY, 'utf8');
  assert.match(source, /AllocateEipAddress[^\n]*eipBandwidth\(current\)/);
  assert.doesNotMatch(source, /'--Bandwidth',\s*'100'/);
});

test('控制面探测只列回环和本机网卡，不含 IPv6 与任意远程主机', async () => {
  const { localProbeHosts } = await import('../lib/agent/setup-deploy-server.js');
  await withNetworkInterfaces(() => ({
    lo0: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    en0: [{ address: '192.168.1.5', family: 'IPv4', internal: false }],
    en1: [{ address: 'fe80::1%en1', family: 'IPv6', internal: false }],
  }), async () => {
    assert.deepEqual(localProbeHosts(), ['127.0.0.1', '192.168.1.5']);
  });
});

test('宿主只听局域网时，探测能找到端口并记下该本机地址', async () => {
  const { controlEndpoint } = await import('../lib/agent/setup-deploy-server.js');
  await withNetworkInterfaces(() => ({
    en0: [{ address: '192.168.1.5', family: 'IPv4', internal: false }],
  }), async () => {
    const calls = [];
    await withFetch(async (url) => {
      const target = String(url);
      calls.push(target);
      if (target === 'http://192.168.1.5:52772/api/relay/status') {
        return { ok: true, json: async () => ({ localPort: 52772 }) };
      }
      throw new Error('connect ECONNREFUSED');
    }, async () => {
      assert.deepEqual(await controlEndpoint(), { host: '192.168.1.5', port: 52772 });
    });
    assert.ok(calls.includes('http://127.0.0.1:52772/api/relay/status'), '回环仍然先探');
    assert.ok(calls.includes('http://192.168.1.5:52772/api/relay/status'), '回环不通时要接着探本机网卡');
    for (const target of calls) {
      assert.match(target, /^http:\/\/(127\.0\.0\.1|192\.168\.1\.5):\d+\/api\/relay\/status$/, '不许探测远程主机');
    }
  });
});

test('写回沿用探到的本机地址，不退回回环重打一次', () => {
  const source = fs.readFileSync(SERVER, 'utf8');
  assert.match(source, /const \{ host, port \} = await controlEndpoint\(\)/);
  assert.match(source, /http:\/\/\$\{host\}:\$\{port\}\/api\/relay\/agent\/frp/);
  assert.match(source, /http:\/\/\$\{host\}:\$\{port\}\/api\/relay\/status/);
  assert.doesNotMatch(source, /http:\/\/127\.0\.0\.1:\$\{port\}\/api\/relay\/agent\/frp/);
});
