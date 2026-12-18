// 2026-12-18：反馈 4990 —— 包年包月付款成功但实例没创建出来（多半库存不足被阿里云自动退款），
// 原来还空等 40×3 秒再给一句「实例迟迟没进入运行中」，用户只能 reset。
// 这里锁住：付款后连续几次查不到实例就按自动退款报清楚并清掉失效订单/交换机；
// 实例存在但一直 Pending 仍走原来的通用错误、不清状态。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-instance-missing-'));
process.env.DSH_HOME = HOME;

const SOURCE = path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy.js');
const SETUP_FILE = path.join(HOME, 'mobile-setup-state.json');

const deploy = import('../lib/agent/setup-deploy.js');

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function paidSetup(overrides = {}) {
  return {
    region: 'cn-shanghai',
    deployRegion: 'cn-shanghai',
    imageId: 'm-shanghai',
    keyPairName: 'dsh-mobile-key',
    vpcId: 'vpc-shanghai',
    vSwitchId: 'vsw-shanghai',
    securityGroupId: 'sg-shanghai',
    instanceId: 'i-refunded',
    serverIp: '192.0.2.20',
    allocationId: 'eip-refunded',
    eipAssociated: false,
    orderId: '202612180000002',
    orderChargeType: 'PrePaid',
    orderRegion: 'cn-shanghai',
    instanceCreatedAt: 1766000000000,
    ...overrides,
  };
}

test('付款后连续查不到实例：按自动退款报清楚，并清掉失效的订单/交换机/EIP', async () => {
  const { waitInstanceRunning } = await deploy;
  writeJson(SETUP_FILE, paidSetup());
  const calls = [];
  const sleeps = [];

  await assert.rejects(waitInstanceRunning({
    runFn: async (args) => { calls.push(args); return { Instances: { Instance: [] } }; },
    sleepFn: async (ms) => { sleeps.push(ms); },
    attempts: 10,
    interval: 9,
    regionId: 'cn-shanghai',
  }), (error) => {
    assert.match(error.message, /自动退款/);
    assert.match(error.message, /旧订单与交换机已清/);
    assert.match(error.message, /重新挑可用区下单/);
    assert.doesNotMatch(error.message, /迟迟没进入运行中/);
    return true;
  });

  assert.equal(calls.length, 3, '连续 3 次空结果就判定退款，不再空等');
  assert.deepEqual(calls[0], ['ecs', 'DescribeInstances', '--RegionId', 'cn-shanghai', '--InstanceIds', '["i-refunded"]']);
  assert.deepEqual(sleeps, [9, 9], '判定后不再多等一轮');

  const setup = readJson(SETUP_FILE);
  for (const key of ['instanceId', 'orderId', 'orderChargeType', 'orderRegion', 'instanceCreatedAt',
    'vSwitchId', 'serverIp', 'allocationId', 'eipAssociated']) {
    assert.equal(setup[key], undefined, `${key} 已失效，必须清掉`);
  }
  assert.equal(setup.vpcId, 'vpc-shanghai', 'VPC 按地域复用，不清');
  assert.equal(setup.imageId, 'm-shanghai', '镜像、密钥、安全组仍可复用，不白白重做');
  assert.equal(setup.keyPairName, 'dsh-mobile-key');
  assert.equal(setup.securityGroupId, 'sg-shanghai');
});

test('实例一直 Pending：仍走原来的通用错误，且不动任何状态', async () => {
  const { waitInstanceRunning } = await deploy;
  writeJson(SETUP_FILE, paidSetup());
  let calls = 0;

  await assert.rejects(waitInstanceRunning({
    runFn: async () => { calls += 1; return { Instances: { Instance: [{ Status: 'Pending' }] } }; },
    sleepFn: async () => {},
    attempts: 5,
    interval: 9,
    regionId: 'cn-shanghai',
  }), /实例迟迟没进入运行中/);

  assert.equal(calls, 5, '实例存在就一直观察到上限，不误判退款');
  const setup = readJson(SETUP_FILE);
  assert.equal(setup.instanceId, 'i-refunded');
  assert.equal(setup.orderId, '202612180000002');
  assert.equal(setup.orderChargeType, 'PrePaid');
  assert.equal(setup.vSwitchId, 'vsw-shanghai');
  assert.equal(setup.instanceCreatedAt, 1766000000000, '有效订单的时间快照不能清');
});

test('实例中途 Running：立刻返回，不再多发请求', async () => {
  const { waitInstanceRunning } = await deploy;
  writeJson(SETUP_FILE, paidSetup());
  const statuses = ['Pending', 'Running'];
  let calls = 0;
  const sleeps = [];

  await waitInstanceRunning({
    runFn: async () => { calls += 1; return { Instances: { Instance: [{ Status: statuses.shift() }] } }; },
    sleepFn: async (ms) => { sleeps.push(ms); },
    attempts: 10,
    interval: 9,
    regionId: 'cn-shanghai',
  });

  assert.equal(calls, 2);
  assert.deepEqual(sleeps, [9]);
  assert.equal(readJson(SETUP_FILE).instanceId, 'i-refunded', '正常运行不清实例');
});

test('等待实例的运行/间隔/上限都是可注入参数，默认值写在常量里', () => {
  const source = fs.readFileSync(SOURCE, 'utf8');
  assert.match(source, /async function waitInstanceRunning\(\{/);
  assert.match(source, /runFn = run/);
  assert.match(source, /sleepFn = \(ms\) => new Promise/);
  assert.match(source, /attempts = INSTANCE_WAIT_ATTEMPTS/);
  assert.match(source, /interval = INSTANCE_WAIT_INTERVAL_MS/);
  assert.match(source, /const INSTANCE_WAIT_ATTEMPTS = 40;/);
  assert.match(source, /const INSTANCE_WAIT_INTERVAL_MS = 3000;/);
  assert.match(source, /const INSTANCE_MISSING_LIMIT = 3;/);
});
