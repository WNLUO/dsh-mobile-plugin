'use strict';

/**
 * 2026-12-15：一键搭建第八步的自动化执行器（真实 CLI）。
 *
 * 网页只显示进度，确定性的活都在这里分步跑：预检 → 镜像 → 建机器 → 绑 EIP →
 * 装 frps → 写回插件。SSH 命令和 token 都在固定模块里生成，网页不传命令、不传密钥。
 * 出错才通知盯流程的 AI；AI 修好后回到这里继续跑，实在跑不通才由 AI 手工收尾。
 *
 * 每步写独立的本机状态文件，页面轮询读取；失败停在失败那步并写 notice，交给 AI 接手。
 * 包年包月创建未支付订单后轮询实例状态，检测到付款就自动接着跑，不用用户回来点按钮。
 * 只经固定参数调 aliyun，不接受页面传来的任意命令或路径；宿主层匿名 + localOnly。
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import paths from '../shared/paths.js';
import { stepFrps, stepWriteback } from './setup-deploy-server.js';

const { dshHome } = paths;
const PROFILE = 'opc-test';
const INSTANCE_TYPE = 'ecs.t6-c4m1.large';
const DISK_CATEGORY = 'cloud_essd';
const DISK_LEVEL = 'PL0';
const DISK_SIZE = 1;
const TUNNEL_PORT = 51887;
const CLI_TIMEOUT = 90_000;
const TERM_MONTHS = { '1m': 1, '1y': 12, '2y': 24, '3y': 36, '5y': 60 };
const OPEN_PORTS = [22, 7000, 51887];

// Alpine 官方 cloud 镜像（带 cloud-init，x86_64，BIOS），走国内清华源下载。
// ISO 安装盘不能导进 ECS，必须用 qcow2；sha512 来自镜像目录同名的校验文件。
const IMAGE_URL = 'https://mirrors.tuna.tsinghua.edu.cn/alpine/v3.24/releases/cloud/alpine-3.24.3-x86_64-cloudinit-r0.qcow2';
const IMAGE_SHA512 = 'cf1b95fb4b77d32a9e5c3d02290e203f24907550192fe21819e1abaa28541dab3fe025aa2afa1b952773e3d8e6ea5593bc2e6bfcf398bff886fe5c6f2785f308';

const STEPS = [
  { id: 'precheck', label: '检查参数与库存' },
  { id: 'image', label: '准备系统镜像' },
  { id: 'instance', label: '创建云服务器' },
  { id: 'network', label: '绑定公网 IP 与端口' },
  { id: 'frps', label: '安装并启动 frps' },
  { id: 'writeback', label: '写回插件配置' },
];

function deployFile() { return path.join(dshHome(), 'mobile-deploy-state.json'); }
function setupFile() { return path.join(dshHome(), 'mobile-setup-state.json'); }
function keyFile() { return path.join(dshHome(), 'mobile-deploy-key.pem'); }

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) || fallback; } catch { return fallback; }
}
function state() { return readJson(deployFile(), null) || fresh(); }
function fresh() {
  return {
    status: 'idle', step: 0,
    steps: STEPS.map((s) => ({ id: s.id, label: s.label, status: 'pending' })),
    error: '', notice: '', updatedAt: Date.now(),
  };
}
function save(next) {
  fs.mkdirSync(dshHome(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(deployFile(), `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
}
function patch(next, changes) { Object.assign(next, changes, { updatedAt: Date.now() }); save(next); }
function readSetup() { return readJson(setupFile(), {}); }
function writeSetup(next) { fs.writeFileSync(setupFile(), `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 }); }
function region() { return readSetup().region || 'cn-chengdu'; }
function chargeType() { return readSetup().billing === 'payg' ? 'PostPaid' : 'PrePaid'; }

async function paymentDone() {
  const current = readSetup();
  if (!current.instanceId || chargeType() !== 'PrePaid') return false;
  const result = await run(['ecs', 'DescribeInstances', '--RegionId', region(), '--InstanceIds', `["${current.instanceId}"]`]);
  const status = result?.Instances?.Instance?.[0]?.Status || '';
  if (!status) return false;
  return !/^(NotPaid|Unpaid)$/i.test(status);
}

function run(args, timeout = CLI_TIMEOUT) {
  return new Promise((resolve, reject) => {
    execFile('aliyun', [...args, '--profile', PROFILE],
      { encoding: 'utf8', timeout, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) return reject(new Error(String(stderr || error.message || error).trim().slice(0, 600)));
        try { resolve(JSON.parse(stdout)); } catch {
          reject(new Error(`${args.slice(0, 2).join(' ')} 返回不是 JSON：${stdout.trim().slice(0, 300)}`));
        }
      });
  });
}

/** OSS 的上传/建桶命令输出的是文本，不是 API JSON，不能走 run。 */
function runText(args, timeout = CLI_TIMEOUT) {
  return new Promise((resolve, reject) => {
    execFile('aliyun', [...args, '--profile', PROFILE],
      { encoding: 'utf8', timeout, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) return reject(new Error(`${args.slice(0, 2).join(' ')} 失败：${String(stderr || error.message || error).trim().slice(0, 600)}`));
        resolve(stdout.trim());
      });
  });
}

async function stepPrecheck() {
  await run(['ecs', 'DescribeAvailableResource',
    '--RegionId', region(), '--DestinationResource', 'InstanceType',
    '--InstanceType', INSTANCE_TYPE, '--InstanceChargeType', chargeType()]);
}

async function stepImage() {
  const current = readSetup();
  if (current.imageId) {
    const images = await run(['ecs', 'DescribeImages', '--RegionId', region(), '--ImageId', current.imageId]);
    if (images?.Images?.Image?.[0]?.Status === 'Available') return;
  }

  // 没有现成镜像就从公开源下载并导入。临时文件放本机私有目录，校验不过立即删除。
  const workDir = path.join(dshHome(), 'mobile-deploy-image');
  fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const local = path.join(workDir, path.basename(IMAGE_URL));
  await new Promise((resolve, reject) => {
    execFile('curl', ['-fsSL', '-o', local, IMAGE_URL], { timeout: 10 * 60_000 }, (error) => error ? reject(error) : resolve());
  });
  const digest = await new Promise((resolve, reject) => {
    execFile('shasum', ['-a', '512', local], { encoding: 'utf8' }, (error, stdout) => error ? reject(error) : resolve(stdout.trim().split(/\s+/)[0]));
  });
  if (digest !== IMAGE_SHA512) {
    fs.rmSync(local, { force: true });
    throw new Error('镜像 sha512 校验失败，已删除下载文件');
  }

  const bucket = `dsh-mobile-${Date.now().toString(36)}`;
  await runText(['oss', 'mb', `oss://${bucket}`, '--region', region()]);
  const object = path.basename(IMAGE_URL);
  await runText(['oss', 'cp', local, `oss://${bucket}/${object}`, '--region', region()], 10 * 60_000);
  await ensureImageImportRole();
  let imported;
  try {
    imported = await run(['ecs', 'ImportImage', '--RegionId', region(),
      '--ImageName', `dsh-mobile-${Date.now().toString(36)}`,
      '--Platform', 'Others Linux', '--Architecture', 'x86_64',
      '--DiskDeviceMapping.1.Format', 'qcow2',
      '--DiskDeviceMapping.1.OSSBucket', bucket,
      '--DiskDeviceMapping.1.OSSObject', object,
      '--DiskDeviceMapping.1.DiskImageSize', String(DISK_SIZE)]);
  } catch (error) {
    if (/NoSetRoletoECSServiceAccount|CloudBoxImageImportRoleRequired/i.test(error.message)) {
      throw new Error('需要先由主账号在 RAM 控制台「云资源访问授权」建 AliyunECSImageImportDefaultRole 服务角色并挂 AliyunECSImageImportRolePolicy，再重试');
    }
    throw error;
  }
  if (!imported?.ImageId) throw new Error('导入镜像没返回 ImageId');
  current.imageId = imported.ImageId;
  current.imageBucket = bucket;
  current.imageObject = object;
  fs.rmSync(local, { force: true });
  writeSetup(current);
}

/** 镜像导入靠固定服务角色读 OSS；子账号有 RAMFullAccess 就能脚本化建好。 */
async function ensureImageImportRole() {
  const ROLE = 'AliyunECSImageImportDefaultRole';
  try {
    await run(['ram', 'GetRole', '--RoleName', ROLE]);
    return;
  } catch { /* 不存在就建 */ }
  const trust = JSON.stringify({
    Statement: [{ Action: 'sts:AssumeRole', Effect: 'Allow', Principal: { Service: ['ecs.aliyuncs.com'] } }],
    Version: '1',
  });
  await run(['ram', 'CreateRole', '--RoleName', ROLE, '--AssumeRolePolicyDocument', trust,
    '--Description', 'dsh-mobile image import']);
  await run(['ram', 'AttachPolicyToRole', '--PolicyType', 'System', '--PolicyName', 'AliyunECSImageImportRolePolicy', '--RoleName', ROLE]);
}

async function ensureKeyPair() {
  const current = readSetup();
  if (current.keyPairName) return current.keyPairName;
  const name = `dsh-mobile-${Date.now().toString(36)}`;
  const created = await run(['ecs', 'CreateKeyPair', '--RegionId', region(), '--KeyPairName', name]);
  const privateKey = created?.PrivateKeyBody;
  if (!privateKey) throw new Error('创建 SSH 密钥对没返回私钥');
  fs.writeFileSync(keyFile(), privateKey.endsWith('\n') ? privateKey : `${privateKey}\n`, { mode: 0o600 });
  current.keyPairName = name;
  current.keyFile = keyFile();
  writeSetup(current);
  return name;
}

async function ensureSecurityGroup() {
  const current = readSetup();
  if (current.securityGroupId) return current.securityGroupId;
  // 新建专用安全组，不动用户原有的（放行端口会影响该组下其它实例）。
  const created = await run(['ecs', 'CreateSecurityGroup', '--RegionId', region(), '--Description', 'dsh-mobile frp']);
  const id = created?.SecurityGroupId;
  if (!id) throw new Error('创建安全组没返回 ID');
  for (const port of OPEN_PORTS) {
    try {
      await run(['ecs', 'AuthorizeSecurityGroup', '--RegionId', region(), '--SecurityGroupId', id,
        '--IpProtocol', 'tcp', '--PortRange', `${port}/${port}`, '--SourceCidrIp', '0.0.0.0/0']);
    } catch (error) {
      if (!/Duplicate|already|exists/i.test(error.message)) throw error;
    }
  }
  current.securityGroupId = id;
  writeSetup(current);
  return id;
}

async function ensureVSwitch() {
  const current = readSetup();
  if (current.vSwitchId) return current.vSwitchId;
  const vpcs = await run(['vpc', 'DescribeVpcs', '--RegionId', region()]);
  const vpcId = vpcs?.Vpcs?.Vpc?.[0]?.VpcId;
  if (!vpcId) throw new Error('没有可用的 VPC');
  const switches = await run(['vpc', 'DescribeVSwitches', '--RegionId', region(), '--VpcId', vpcId]);
  const id = switches?.VSwitches?.VSwitch?.[0]?.VSwitchId;
  if (!id) throw new Error('没有可用的交换机');
  current.vSwitchId = id;
  writeSetup(current);
  return id;
}

async function stepInstance() {
  let current = readSetup();
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const result = await run(['ecs', 'DescribeImages', '--RegionId', region(), '--ImageId', current.imageId]);
    const image = result?.Images?.Image?.[0];
    if (image?.Status === 'Available') break;
    if (image?.Status === 'Error') throw new Error(`镜像导入失败：${image?.ErrorMessage || '未知错误'}`);
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  if (current.imageBucket) {
    try {
      await runText(['oss', 'rm', `oss://${current.imageBucket}`, '-r', '-b', '-f', '--region', region()]);
      delete current.imageBucket;
      delete current.imageObject;
      writeSetup(current);
    } catch { /* 桶清不掉不影响机器，收尾时再按 ID 处理 */ }
  }
  const keyPairName = await ensureKeyPair();
  const securityGroupId = await ensureSecurityGroup();
  const vSwitchId = await ensureVSwitch();
  current = readSetup();
  if (current.instanceId) return;
  const args = [
    'ecs', 'RunInstances', '--RegionId', region(),
    '--InstanceType', INSTANCE_TYPE,
    '--ImageId', current.imageId,
    '--SystemDisk.Category', DISK_CATEGORY,
    '--SystemDisk.PerformanceLevel', DISK_LEVEL,
    '--SystemDisk.Size', String(DISK_SIZE),
    '--SecurityGroupId', securityGroupId,
    '--VSwitchId', vSwitchId,
    '--KeyPairName', keyPairName,
    '--InternetMaxBandwidthOut', '0',
    '--InstanceChargeType', chargeType(),
  ];
  const prepaid = chargeType() === 'PrePaid';
  if (prepaid) {
    args.push('--PeriodUnit', 'Month', '--Period', String(TERM_MONTHS[current.term] || 60), '--AutoPay', 'false');
  }
  const created = await run(args);
  const id = created?.InstanceIdSets?.InstanceIdSet?.[0];
  if (!id) throw new Error('创建实例没返回实例 ID');
  current.instanceId = id;
  if (prepaid) {
    try {
      const orders = await run(['bssopenapi', 'QueryOrders', '--region', region(),
        '--SubscriptionType', 'Subscription', '--OrderType', 'New',
        '--PaymentStatus', 'Unpaid', '--ProductCode', 'ecs', '--PageNum', '1', '--PageSize', '5']);
      current.orderId = orders?.Data?.OrderList?.Order?.[0]?.OrderId || '';
    } catch { /* 查询不到订单号不影响下单本身 */ }
  }
  writeSetup(current);
  if (prepaid) {
    patch(state(), { status: 'awaiting-payment', notice: `未支付订单 ${current.orderId || '已创建'}，请在账单页付款。` });
    throw new Error('WAITING_PAYMENT');
  }
}

async function waitInstanceRunning() {
  const current = readSetup();
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const result = await run(['ecs', 'DescribeInstances', '--RegionId', region(), '--InstanceIds', `["${current.instanceId}"]`]);
    if (result?.Instances?.Instance?.[0]?.Status === 'Running') return;
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  throw new Error('实例迟迟没进入运行中，请到控制台确认');
}

async function stepNetwork() {
  const current = readSetup();
  if (current.serverIp) return;
  await waitInstanceRunning();
  const eip = await run(['vpc', 'AllocateEipAddress', '--region', region(), '--Bandwidth', '100', '--InternetChargeType', 'PayByTraffic']);
  if (!eip.AllocationId || !eip.EipAddress) throw new Error('申请 EIP 失败');
  await run(['vpc', 'AssociateEipAddress', '--region', region(), '--AllocationId', eip.AllocationId, '--InstanceId', current.instanceId]);
  current.allocationId = eip.AllocationId;
  current.serverIp = eip.EipAddress;
  writeSetup(current);
}

const HANDLERS = {
  precheck: stepPrecheck, image: stepImage, instance: stepInstance,
  network: stepNetwork, frps: stepFrps, writeback: stepWriteback,
};

async function resumeAfterPayment() {
  const current = state();
  if (current.status !== 'awaiting-payment') return current;
  let paid = false;
  try { paid = await paymentDone(); } catch { return current; }
  if (!paid) return current;
  const index = current.steps.findIndex((s) => s.id === 'instance');
  if (index >= 0 && current.steps[index].status === 'error') current.steps[index].status = 'pending';
  patch(current, { status: 'idle', error: '', notice: '已检测到付款，继续自动部署。' });
  return runNext();
}

function completeStep(stepId, note) {
  const current = state();
  const step = current.steps.find((s) => s.id === stepId);
  if (!step) throw new Error(`未知步骤：${stepId}`);
  step.status = 'done';
  const allDone = current.steps.every((s) => s.status === 'done');
  patch(current, {
    status: allDone ? 'done' : 'idle',
    notice: note ? `AI 接手完成「${step.label}」：${note}` : `${step.label} 已完成`,
  });
  if (allDone) {
    const setup = readSetup();
    setup.done = true;
    writeSetup(setup);
  }
  return current;
}

function resetState() { save(fresh()); return state(); }

async function runNext() {
  const next = state();
  if (next.status === 'done' || next.status === 'running') return next;
  patch(next, { status: 'running', error: '' });
  const index = next.steps.findIndex((s) => s.status !== 'done');
  if (index < 0) {
    const setup = readSetup();
    setup.done = true;
    writeSetup(setup);
    patch(next, { status: 'done', notice: '全部步骤已完成' });
    return next;
  }
  const step = next.steps[index];
  step.status = 'running';
  save(next);
  try {
    await HANDLERS[step.id]();
    step.status = 'done';
    const allDone = next.steps.every((s) => s.status === 'done');
    if (allDone) {
      const setup = readSetup();
      setup.done = true;
      setup.serverIp = setup.serverIp || '';
      setup.frpPorts = [7000, TUNNEL_PORT];
      writeSetup(setup);
    }
    patch(next, { status: allDone ? 'done' : 'idle', notice: allDone ? '全部步骤已完成' : '' });
  } catch (error) {
    const waiting = error.message === 'WAITING_PAYMENT';
    step.status = waiting ? 'pending' : 'error';
    patch(next, {
      status: waiting ? 'awaiting-payment' : 'error',
      error: waiting ? '' : String(error.message || error).slice(0, 600),
      notice: waiting ? '未支付订单已创建，等待阿里云确认付款' : `第 ${index + 1} 步「${step.label}」失败：${error.message || error}`,
    });
  }
  return next;
}

function registerAgentDeployRoutes({ registerRoute, localOnly, readJson, sendJson }) {
  registerRoute({
    kind: 'exact', path: '/api/relay/agent/setup-deploy', auth: 'anonymous',
      handler: localOnly('GET', async (_req, res) => {
        sendJson(res, 200, { ok: true, state: await resumeAfterPayment(), labels: STEPS.map((s) => s.label) });
      }),
  });
  registerRoute({
    kind: 'exact', path: '/api/relay/agent/setup-deploy', auth: 'anonymous',
    handler: localOnly('POST', async (req, res) => {
      const body = await readJson(req);
      if (body && body.action === 'reset') { save(fresh()); sendJson(res, 200, { ok: true, state: state() }); return; }
      if (body && body.action === 'complete') {
        try {
          sendJson(res, 200, { ok: true, state: completeStep(body.step, String(body.note || '').slice(0, 300)) });
        } catch (error) {
          sendJson(res, 400, { ok: false, error: { message: String(error?.message || error) } });
        }
        return;
      }
      sendJson(res, 200, { ok: true, state: await runNext() });
    }),
  });
}

export { registerAgentDeployRoutes, STEPS, state, runNext, resumeAfterPayment, completeStep, resetState };
