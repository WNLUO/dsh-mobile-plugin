// 2026-12-20：反馈 5684/5685 —— 续跑绑 EIP 时先查云端状态，已绑到本机就补标记不再重绑；
// AssociateEipAddress 报 IncorrectEipStatus 时回查确认已绑本机也按成功收尾。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-network-'));
const BIN = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-network-bin-'));
const CALLS = path.join(HOME, 'cli-calls.log');
const DESCRIBE_COUNT = path.join(HOME, 'describe-eip-count');
process.env.DSH_HOME = HOME;
const oldPath = process.env.PATH;
process.env.PATH = `${BIN}${path.delimiter}${oldPath || ''}`;

const SETUP_FILE = path.join(HOME, 'mobile-setup-state.json');
const DEPLOY_FILE = path.join(HOME, 'mobile-deploy-state.json');
const STEP_IDS = ['precheck', 'image', 'instance', 'network', 'frps', 'writeback'];

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

// DescribeEipAddresses 按响应列表依次返回，用来模拟串行两次查询（先 Available 后 InUse）。
function writeFakeCli({ eipResponses, associateFails = false }) {
  const branches = eipResponses.map((response, index) => `  ${index + 1}) printf '%s\\n' ${shellQuote(response)} ;;`).join('\n');
  const last = eipResponses[eipResponses.length - 1];
  const cli = [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> ${shellQuote(CALLS)}`,
    'case "$1 $2" in',
    '  "ecs DescribeInstances")',
    `    printf '%s\\n' ${shellQuote('{"Instances":{"Instance":[{"Status":"Running"}]}}')}`,
    '    ;;',
    '  "vpc DescribeEipAddresses")',
    `    n=0; [ -f ${shellQuote(DESCRIBE_COUNT)} ] && n=$(cat ${shellQuote(DESCRIBE_COUNT)})`,
    '    n=$((n + 1))',
    `    printf '%s' "$n" > ${shellQuote(DESCRIBE_COUNT)}`,
    '    case "$n" in',
    branches,
    `    *) printf '%s\\n' ${shellQuote(last)} ;;`,
    '    esac',
    '    ;;',
    '  "vpc AssociateEipAddress")',
    associateFails
      ? `    printf '%s\\n' 'IncorrectEipStatus: eip is already in use' >&2; exit 1`
      : `    printf '{}\\n'`,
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
    workspace: '/tmp/workspace',
    model: 'test-model',
    imageId: 'm-shanghai',
    keyPairName: 'dsh-mobile-key',
    vpcId: 'vpc-shanghai',
    vSwitchId: 'vsw-shanghai',
    securityGroupId: 'sg-shanghai',
    instanceId: 'i-shanghai',
    serverIp: '198.51.100.10',
    allocationId: 'eip-shanghai',
    ...overrides,
  };
  fs.writeFileSync(SETUP_FILE, `${JSON.stringify(setup, null, 2)}\n`);
}

function seedDeploy() {
  fs.writeFileSync(DEPLOY_FILE, `${JSON.stringify({
    status: 'idle', step: 3,
    steps: STEP_IDS.map((id) => ({
      id, label: id, status: ['precheck', 'image', 'instance'].includes(id) ? 'done' : 'pending',
    })),
    error: '', notice: '', updatedAt: Date.now(), generation: 3,
  }, null, 2)}\n`);
}

function readSetup() {
  return JSON.parse(fs.readFileSync(SETUP_FILE, 'utf8'));
}

function calls() {
  try { return fs.readFileSync(CALLS, 'utf8'); } catch { return ''; }
}

function resetCalls() {
  fs.rmSync(CALLS, { force: true });
  fs.rmSync(DESCRIBE_COUNT, { force: true });
}

test.after(() => {
  process.env.PATH = oldPath;
  fs.rmSync(HOME, { recursive: true, force: true });
  fs.rmSync(BIN, { recursive: true, force: true });
});

test('有 EIP 但缺已绑标记：云端已绑本机时补标记，不再发起绑定', async () => {
  writeFakeCli({ eipResponses: ['{"EipAddresses":{"EipAddress":[{"Status":"InUse","InstanceId":"i-shanghai"}]}}'] });
  resetCalls();
  seedSetup();
  seedDeploy();
  const deploy = await import('../lib/agent/setup-deploy.js');

  await deploy.runNext();

  assert.match(calls(), /DescribeEipAddresses .*--AllocationId eip-shanghai/, '绑之前要先查 EIP 状态');
  assert.doesNotMatch(calls(), /AssociateEipAddress/, '已绑本机时不能再绑一次');
  assert.equal(readSetup().eipAssociated, true, '确认已绑后要补上标记');
  assert.equal(deploy.state().steps.find((step) => step.id === 'network').status, 'done');
});

test('EIP 还在 Available：照常发起绑定并落标记', async () => {
  writeFakeCli({ eipResponses: ['{"EipAddresses":{"EipAddress":[{"Status":"Available","InstanceId":""}]}}'] });
  resetCalls();
  seedSetup();
  seedDeploy();
  const deploy = await import('../lib/agent/setup-deploy.js');

  await deploy.runNext();

  assert.match(calls(), /AssociateEipAddress .*--AllocationId eip-shanghai/);
  assert.equal(readSetup().eipAssociated, true);
  assert.equal(deploy.state().steps.find((step) => step.id === 'network').status, 'done');
});

test('绑定报 IncorrectEipStatus 但回查已绑本机：按成功收尾并落标记', async () => {
  writeFakeCli({
    eipResponses: [
      '{"EipAddresses":{"EipAddress":[{"Status":"Available","InstanceId":""}]}}',
      '{"EipAddresses":{"EipAddress":[{"Status":"InUse","InstanceId":"i-shanghai"}]}}',
    ],
    associateFails: true,
  });
  resetCalls();
  seedSetup();
  seedDeploy();
  const deploy = await import('../lib/agent/setup-deploy.js');

  await deploy.runNext();

  assert.match(calls(), /AssociateEipAddress/, '状态未占用时仍要尝试绑定');
  assert.equal(readSetup().eipAssociated, true, '回查确认已绑本机后要补标记');
  assert.equal(deploy.state().steps.find((step) => step.id === 'network').status, 'done');
  assert.equal(deploy.state().error, '', '不应把 IncorrectEipStatus 报给页面');
});
