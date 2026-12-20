// 2026-12-20：反馈 5684/5685 —— 创建实例时打 dsh-mobile-setup 标签，续跑按标签认领云端已付款并运行的
// 同镜像、同密钥对实例，不再重复下单；密钥对不匹配或标签查不到时保持原来的新建流程。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-reclaim-'));
const BIN = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-reclaim-bin-'));
const CALLS = path.join(HOME, 'cli-calls.log');
process.env.DSH_HOME = HOME;
const oldPath = process.env.PATH;
process.env.PATH = `${BIN}${path.delimiter}${oldPath || ''}`;

const SETUP_FILE = path.join(HOME, 'mobile-setup-state.json');
const DEPLOY_FILE = path.join(HOME, 'mobile-deploy-state.json');
const STEP_IDS = ['precheck', 'image', 'instance', 'network', 'frps', 'writeback'];

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function writeFakeCli({ tagInstances = [], runInstances = { InstanceIdSets: { InstanceIdSet: ['i-created'] } } }) {
  const cli = [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> ${shellQuote(CALLS)}`,
    'case "$1 $2" in',
    '  "ecs DescribeImages")',
    `    printf '%s\\n' ${shellQuote('{"Images":{"Image":[{"Status":"Available"}]}}')}`,
    '    ;;',
    '  "ecs DescribeInstances")',
    '    case "$*" in',
    '      *--Tag.1.Key*)',
    `        printf '%s\\n' ${shellQuote(JSON.stringify({ Instances: { Instance: tagInstances } }))}`,
    '        ;;',
    '      *)',
    `        printf '%s\\n' ${shellQuote('{"Instances":{"Instance":[]}}')}`,
    '        ;;',
    '    esac',
    '    ;;',
    '  "ecs DescribeSecurityGroupAttribute")',
    `    printf '%s\\n' ${shellQuote('{"VpcId":"vpc-shanghai"}')}`,
    '    ;;',
    '  "ecs RunInstances")',
    `    printf '%s\\n' ${shellQuote(JSON.stringify(runInstances))}`,
    '    ;;',
    '  "bssopenapi QueryOrders")',
    `    printf '%s\\n' ${shellQuote('{"Data":{"OrderList":{"Order":[]}}}')}`,
    '    ;;',
    '  *)',
    `    printf '{}\\n'`,
    '    ;;',
    'esac',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(BIN, 'aliyun'), cli);
  fs.chmodSync(path.join(BIN, 'aliyun'), 0o755);
}

function seedSetup(overrides = {}) {
  const setup = {
    region: 'cn-shanghai',
    deployRegion: 'cn-shanghai',
    imageId: 'm-shanghai',
    keyPairName: 'dsh-mobile-key',
    vpcId: 'vpc-shanghai',
    vSwitchId: 'vsw-shanghai',
    securityGroupId: 'sg-shanghai',
    ...overrides,
  };
  fs.writeFileSync(SETUP_FILE, `${JSON.stringify(setup, null, 2)}\n`);
}

function seedDeploy() {
  fs.writeFileSync(DEPLOY_FILE, `${JSON.stringify({
    status: 'idle', step: 2,
    steps: STEP_IDS.map((id) => ({
      id, label: id, status: ['precheck', 'image'].includes(id) ? 'done' : 'pending',
    })),
    error: '', notice: '', updatedAt: Date.now(), generation: 2,
  }, null, 2)}\n`);
}

function readSetup() {
  return JSON.parse(fs.readFileSync(SETUP_FILE, 'utf8'));
}

function calls() {
  try { return fs.readFileSync(CALLS, 'utf8'); } catch { return ''; }
}

function resetOutput() {
  fs.rmSync(CALLS, { force: true });
  fs.rmSync(path.join(HOME, 'mobile-deploy.log'), { force: true });
}

test.after(() => {
  process.env.PATH = oldPath;
  fs.rmSync(HOME, { recursive: true, force: true });
  fs.rmSync(BIN, { recursive: true, force: true });
});

test('本地漂到未付款旧订单：按标签认领 Running 同镜像同密钥对实例，不再下单', async () => {
  writeFakeCli({
    tagInstances: [
      {
        InstanceId: 'i-running', Status: 'Running', ImageId: 'm-shanghai',
        KeyPairName: 'dsh-mobile-key', CreationTime: '2026-12-20T08:00:00Z',
      },
      {
        InstanceId: 'i-stopped', Status: 'Stopped', ImageId: 'm-shanghai',
        KeyPairName: 'dsh-mobile-key', CreationTime: '2026-12-21T08:00:00Z',
      },
      {
        InstanceId: 'i-wrong-image', Status: 'Running', ImageId: 'm-other',
        KeyPairName: 'dsh-mobile-key', CreationTime: '2026-12-21T09:00:00Z',
      },
    ],
  });
  resetOutput();
  seedSetup({
    setupId: 'setup-a',
    instanceId: 'i-unpaid',
    orderId: '202612200000001',
    orderChargeType: 'PrePaid',
    orderRegion: 'cn-shanghai',
    instanceCreatedAt: 1766100000000,
  });
  seedDeploy();
  const deploy = await import('../lib/agent/setup-deploy.js');

  await deploy.runNext();

  const setup = readSetup();
  assert.equal(setup.instanceId, 'i-running', '认领云端那台 Running 实例');
  assert.equal(setup.orderId, undefined, '旧订单号属于另一笔单，必须删掉');
  assert.equal(setup.instanceCreatedAt, Date.parse('2026-12-20T08:00:00Z'));
  assert.doesNotMatch(calls(), /RunInstances/, '认领到实例后不能再下单');
  assert.notEqual(deploy.state().status, 'awaiting-payment', 'Running 的已付款实例不再等付款');
  assert.equal(deploy.state().error, '');
  assert.match(fs.readFileSync(path.join(HOME, 'mobile-deploy.log'), 'utf8'), /接回本地状态/);
});

test('云端没有标签匹配：照常 RunInstances，并带上本次 setupId 标签', async () => {
  writeFakeCli({ tagInstances: [] });
  resetOutput();
  seedSetup({ setupId: 'setup-b' });
  seedDeploy();
  const deploy = await import('../lib/agent/setup-deploy.js');

  await deploy.runNext();

  assert.match(calls(), /DescribeInstances .*--Tag\.1\.Key dsh-mobile-setup --Tag\.1\.Value setup-b/);
  assert.match(calls(), /RunInstances .*--Tag\.1\.Key dsh-mobile-setup --Tag\.1\.Value setup-b/);
});

test('云端 Running 但密钥对不同：不认领，仍按原流程新建', async () => {
  writeFakeCli({
    tagInstances: [{
      InstanceId: 'i-other-key', Status: 'Running', ImageId: 'm-shanghai',
      KeyPairName: 'dsh-mobile-other-key', CreationTime: '2026-12-20T08:00:00Z',
    }],
  });
  resetOutput();
  seedSetup({ setupId: 'setup-c' });
  seedDeploy();
  const deploy = await import('../lib/agent/setup-deploy.js');

  await deploy.runNext();

  assert.match(calls(), /RunInstances/);
  assert.equal(readSetup().instanceId, 'i-created', '私钥对不上，接了也登不上，必须新建');
});

test('首次运行没有 setupId：生成并落盘，RunInstances 用这个值打标签', async () => {
  writeFakeCli({ tagInstances: [] });
  resetOutput();
  seedSetup();
  seedDeploy();
  const deploy = await import('../lib/agent/setup-deploy.js');

  await deploy.runNext();

  const setup = readSetup();
  assert.ok(setup.setupId, '首次运行要生成 setupId 并落盘');
  assert.match(calls(), new RegExp(`RunInstances .*--Tag\\.1\\.Key dsh-mobile-setup --Tag\\.1\\.Value ${setup.setupId}`));
});
