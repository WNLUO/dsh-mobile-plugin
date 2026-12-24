// 2026-12-20：反馈 5684/5685 —— 续跑绑 EIP 时先查云端状态，已绑到本机就补标记不再重绑；
// AssociateEipAddress 报 IncorrectEipStatus 时回查确认已绑本机也按成功收尾。
// 本次改动：反馈 7265:21840 —— 网络步跨 await 后走 patchSetup 局部合并，不反盖页面 step/updatedAt/region。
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
const PAGE_STATE = path.join(HOME, 'page-state.json');
const CHANGE_SCRIPT = path.join(BIN, 'page-write.js');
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
// changeOn 指定的命令执行期间用 page-write.js 落一份页面 step/updatedAt/region，模拟跨 await 的外部写入。
function writeFakeCli({ eipResponses, associateFails = false, changeOn = '' }) {
  const branches = eipResponses.map((response, index) => `  ${index + 1}) printf '%s\\n' ${shellQuote(response)} ;;`).join('\n');
  const last = eipResponses[eipResponses.length - 1];
  const change = [`    "${process.execPath}" "${CHANGE_SCRIPT}"`];
  const cli = [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> ${shellQuote(CALLS)}`,
    'case "$1 $2" in',
    '  "ecs DescribeInstances")',
    ...(changeOn === 'ecs DescribeInstances' ? change : []),
    `    printf '%s\\n' ${shellQuote('{"Instances":{"Instance":[{"Status":"Running"}]}}')}`,
    '    ;;',
    '  "vpc AllocateEipAddress")',
    ...(changeOn === 'vpc AllocateEipAddress' ? change : []),
    `    printf '%s\\n' ${shellQuote('{"AllocationId":"eip-new","EipAddress":"198.51.100.9"}')}`,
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

function writePageStateScript() {
  fs.writeFileSync(CHANGE_SCRIPT, [
    "'use strict';",
    "const fs = require('node:fs');",
    `const p = ${JSON.stringify(SETUP_FILE)};`,
    'const s = JSON.parse(fs.readFileSync(p, "utf8"));',
    `Object.assign(s, JSON.parse(fs.readFileSync(${JSON.stringify(PAGE_STATE)}, "utf8")));`,
    'fs.writeFileSync(p, JSON.stringify(s, null, 2) + String.fromCharCode(10));',
    '',
  ].join('\n'));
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

function seedPageWrite(updatedAt) {
  writePageStateScript();
  fs.writeFileSync(PAGE_STATE, `${JSON.stringify({ step: 8, region: 'cn-hangzhou', updatedAt }, null, 2)}\n`);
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

test('等实例运行期间页面推进到 step 8 并改地域：绑 EIP 落标记但不反盖页面 step/updatedAt/region', async () => {
  const pageUpdatedAt = Date.now() - 60_000;
  writeFakeCli({
    eipResponses: ['{"EipAddresses":{"EipAddress":[{"Status":"Available","InstanceId":""}]}}'],
    changeOn: 'ecs DescribeInstances',
  });
  seedPageWrite(pageUpdatedAt);
  resetCalls();
  seedSetup();
  seedDeploy();
  const deploy = await import('../lib/agent/setup-deploy.js');

  await deploy.runNext();

  const setup = readSetup();
  assert.match(calls(), /AssociateEipAddress/);
  assert.equal(setup.eipAssociated, true, '绑定成功的标记仍要落盘');
  assert.equal(setup.allocationId, 'eip-shanghai', 'EIP 记录不能丢');
  assert.equal(setup.step, 8, '不能把页面刚写的 step=8 反盖回旧值');
  assert.equal(setup.region, 'cn-hangzhou', '不能把外部改的新地域反盖回旧值');
  assert.ok(setup.updatedAt >= pageUpdatedAt, 'updatedAt 不能退回旧快照');
  assert.equal(deploy.state().steps.find((step) => step.id === 'network').status, 'done');
});

test('申请 EIP 期间页面推进到 step 8 并改地域：实际带宽与 EIP 落盘但不反盖页面字段', async () => {
  const pageUpdatedAt = Date.now() - 60_000;
  writeFakeCli({ eipResponses: [], changeOn: 'vpc AllocateEipAddress' });
  seedPageWrite(pageUpdatedAt);
  resetCalls();
  seedSetup({ allocationId: undefined, serverIp: undefined });
  seedDeploy();
  const deploy = await import('../lib/agent/setup-deploy.js');

  await deploy.runNext();

  const setup = readSetup();
  assert.equal(setup.bandwidth, 100, '实际开出的带宽要落盘');
  assert.equal(setup.allocationId, 'eip-new');
  assert.equal(setup.serverIp, '198.51.100.9');
  assert.equal(setup.eipAssociated, true);
  assert.equal(setup.step, 8, '不能把页面刚写的 step=8 反盖回旧值');
  assert.equal(setup.region, 'cn-hangzhou', '不能把外部改的新地域反盖回旧值');
  assert.ok(setup.updatedAt >= pageUpdatedAt, 'updatedAt 不能退回旧快照');
  assert.equal(deploy.state().steps.find((step) => step.id === 'network').status, 'done');
});
