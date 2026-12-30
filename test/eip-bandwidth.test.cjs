// 2026-12-31：写回守卫兼容 endpoint() 先接结果再解构的写法，仍钉死「沿用探到的地址、不退回回环」。
// 2026-12-25：反馈 7652 —— 所选 5 Mbps 必须先尝试 5，降档日志只在所选带宽真的失败后出现。
// 2026-12-21：反馈 5953 —— 按流量计费上限夹到 200、账号开不出时逐档降、实际带宽写回状态；
// 页面回写只在没分配机器时带带宽，第 8→9 步读回云端实际值。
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

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-eip-bandwidth-'));
process.env.DSH_HOME = HOME;

const DEPLOY = path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy.js');
const SERVER = path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy-server.js');
const PAGE = path.join(__dirname, '..', 'React', 'src', 'components', 'AISetupPage.tsx');
const SETUP_FILE = path.join(HOME, 'mobile-setup-state.json');
const LOG_FILE = path.join(HOME, 'mobile-deploy.log');

function readDeployLog() {
  return fs.existsSync(LOG_FILE) ? fs.readFileSync(LOG_FILE, 'utf8') : '';
}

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
  // 按流量计费上限 200：海外线路页面能拉到 2000，申请前必须夹住。
  assert.equal(eipBandwidth({ bandwidth: 218 }), 200);
  assert.equal(eipBandwidth({ bandwidth: 2000 }), 200);
});

test('申请 EIP 用的是所选带宽，不再写死 100', () => {
  const source = fs.readFileSync(DEPLOY, 'utf8');
  assert.match(source, /AllocateEipAddress[^\n]*eipBandwidth\(current\)/);
  assert.doesNotMatch(source, /'--Bandwidth',\s*'100'/);
});

test('账号开不出所选带宽时按 200→100→50→10→1 逐档降，降到能开的档位就成功', async () => {
  const { allocateEipAddress } = await import('../lib/agent/setup-deploy.js');
  const attempted = [];
  const fakeRun = async (args) => {
    const bandwidth = Number(args[args.indexOf('--Bandwidth') + 1]);
    attempted.push(bandwidth);
    if (bandwidth > 100) {
      const error = new Error('InvalidBandwidth.ValueNotSupported: The specified bandwidth is not supported by your account');
      error.code = 'InvalidBandwidth.ValueNotSupported';
      throw error;
    }
    return { AllocationId: 'eip-ladder', EipAddress: '198.51.100.7' };
  };
  const eip = await allocateEipAddress({ instanceId: 'i-test', bandwidth: 218 }, fakeRun);
  assert.deepEqual(attempted, [200, 100], '先夹到 200，再按档位降到 100');
  assert.equal(eip.AllocationId, 'eip-ladder');
  assert.equal(eip.EipAddress, '198.51.100.7');
});

test('所选 5 Mbps 先按 5 申请，只有 5 真失败后才降 1 并写降档日志', async () => {
  const { eipBandwidthLadder, allocateEipAddress } = await import('../lib/agent/setup-deploy.js');
  assert.deepEqual(eipBandwidthLadder(5), [5, 1]);
  assert.deepEqual(eipBandwidthLadder(20), [20, 10, 1]);
  assert.deepEqual(eipBandwidthLadder(200), [200, 100, 50, 10, 1]);
  assert.deepEqual(eipBandwidthLadder(1), [1]);
  const unavailable = () => {
    const error = new Error('InvalidBandwidth.ValueNotSupported: The specified bandwidth is not supported by your account');
    error.code = 'InvalidBandwidth.ValueNotSupported';
    return error;
  };

  // 账号开得出 5：先试 5 就成功，不许出现「账号开不出 5 Mbps」的误导日志。
  fs.rmSync(LOG_FILE, { force: true });
  const accepted = [];
  const eip = await allocateEipAddress({ instanceId: 'i-test', bandwidth: 5 }, async (args) => {
    const bandwidth = Number(args[args.indexOf('--Bandwidth') + 1]);
    accepted.push(bandwidth);
    return { AllocationId: 'eip-5', EipAddress: '198.51.100.9' };
  });
  assert.deepEqual(accepted, [5], '先按所选 5 Mbps 申请，不直接降到 1');
  assert.equal(eip.AllocationId, 'eip-5');
  assert.equal(JSON.parse(fs.readFileSync(SETUP_FILE, 'utf8')).bandwidth, 5);
  assert.doesNotMatch(readDeployLog(), /账号开不出 5 Mbps/);

  // 账号只开得出 1：5 真失败后才降到 1，这时才写降档日志。
  fs.rmSync(LOG_FILE, { force: true });
  const rejected = [];
  await allocateEipAddress({ instanceId: 'i-test', bandwidth: 5 }, async (args) => {
    const bandwidth = Number(args[args.indexOf('--Bandwidth') + 1]);
    rejected.push(bandwidth);
    if (bandwidth > 1) throw unavailable();
    return { AllocationId: 'eip-1', EipAddress: '198.51.100.10' };
  });
  assert.deepEqual(rejected, [5, 1], '5 失败后按梯次降到 1');
  assert.match(readDeployLog(), /账号开不出 5 Mbps 的 EIP，实际按 1 Mbps 开通/);
});

test('凭证 / 地域这类错误照原样抛，不因为降档把真原因埋掉', async () => {
  const { allocateEipAddress } = await import('../lib/agent/setup-deploy.js');
  const attempted = [];
  const fakeRun = async (args) => {
    attempted.push(Number(args[args.indexOf('--Bandwidth') + 1]));
    throw new Error('InvalidAccessKeyId.NotFound: Specified access key is not found');
  };
  await assert.rejects(
    () => allocateEipAddress({ instanceId: 'i-test', bandwidth: 200 }, fakeRun),
    /InvalidAccessKeyId/,
  );
  assert.deepEqual(attempted, [200], '只试一次，不降档');
  // 权限类 Forbidden 同样照原样报，别把账号权限问题降成带宽问题。
  await assert.rejects(
    () => allocateEipAddress({ instanceId: 'i-test', bandwidth: 200 }, async () => {
      throw new Error('Forbidden.RAM: User not authorized to operate on the specified resource');
    }),
    /Forbidden\.RAM/,
  );
});

test('降档成功后把实际开出的带宽写回 setup 状态', async () => {
  const { allocateEipAddress } = await import('../lib/agent/setup-deploy.js');
  const fakeRun = async (args) => {
    const bandwidth = Number(args[args.indexOf('--Bandwidth') + 1]);
    if (bandwidth > 100) throw new Error('InvalidBandwidth.ValueNotSupported: bandwidth too large');
    return { AllocationId: 'eip-writeback', EipAddress: '198.51.100.8' };
  };
  await allocateEipAddress({ instanceId: 'i-test', bandwidth: 200 }, fakeRun);
  const saved = JSON.parse(fs.readFileSync(SETUP_FILE, 'utf8'));
  assert.equal(saved.bandwidth, 100, '实际开出的 100 必须落盘，不能留页面选的 200');
  assert.equal(saved.allocationId, 'eip-writeback');
  assert.equal(saved.serverIp, '198.51.100.8');
});

test('部署完成后页面回写不会用申请前的旧带宽覆盖云端实际值', () => {
  const page = fs.readFileSync(PAGE, 'utf8');
  assert.doesNotMatch(page, /^\s*bandwidth: state\.bandwidth,\s*$/m, '带宽不能在回写里无条件带上');
  assert.match(page, /if \(!state\.allocationId\) payload\.bandwidth = state\.bandwidth/, '带宽只在还没分配机器时由页面写');
  assert.match(page, /bandwidth: saved\.bandwidth \|\| state\.bandwidth/, '第 8→9 步读回云端实际带宽');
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
  assert.match(source, /await endpoint\(\)/);
  assert.match(source, /const \{ host, port \} = (?:await endpoint\(\)|endpointResult)/);
  assert.match(source, /http:\/\/\$\{host\}:\$\{port\}\/api\/relay\/agent\/frp/);
  assert.match(source, /http:\/\/\$\{host\}:\$\{port\}\/api\/relay\/status/);
  assert.doesNotMatch(source, /http:\/\/127\.0\.0\.1:\$\{port\}\/api\/relay\/agent\/frp/);
});
