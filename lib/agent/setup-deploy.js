'use strict';

/**
 * 2026-12-15：一键搭建第八步的自动化执行器（真实 CLI）。
 *
 * 网页只显示进度，确定性的活都在这里分步跑：预检 → 镜像 → 建机器 → 绑 EIP。
 * 装 frps 与写回插件涉及 SSH 动态命令与 token，继续交给 AI 用本机脚本按教程执行，
 * 不在这里拼 shell —— 动态命令/密钥不进 agent 口，保持能力面不扩。
 *
 * 每步写独立的本机状态文件，页面轮询读取；失败停在失败那步并写 notice，交给 AI 接手。
 * 只支持按量付费：包年包月要先由用户付款，这里只创建未支付订单后停住等付款。
 * 只经固定参数调 aliyun，不接受页面传来的任意命令或路径；宿主层匿名 + localOnly。
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import paths from '../shared/paths.js';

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
  { id: 'frps', label: '安装并启动 frps（AI 接手）' },
  { id: 'writeback', label: '写回插件配置（AI 接手）' },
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

function run(args, timeout = CLI_TIMEOUT) {
  return new Promise((resolve, reject) => {
    execFile('aliyun', [...args, '--profile', PROFILE],
      { encoding: 'utf8', timeout, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) return reject(new Error(String(stderr || error.message || error).trim().slice(0, 600)));
        try { resolve(JSON.parse(stdout)); } catch { reject(new Error('CLI 返回不是 JSON')); }
      });
  });
}

async function stepPrecheck() {
  await run(['ecs', 'DescribeAvailableResource',
    '--RegionId', region(), '--DestinationResource', 'InstanceType',
    '--InstanceType', INSTANCE_TYPE, '--InstanceChargeType', chargeType()]);
}

async function stepImage() {
  const images = await run(['ecs', 'DescribeImages', '--RegionId', region(), '--ImageOwnerAlias', 'self']);
  const list = images?.Images?.Image || [];
  const usable = list.find((image) => image.Status === 'Available' && Number(image.Size) === DISK_SIZE);
  const current = readSetup();
  if (usable) { current.imageId = usable.ImageId; writeSetup(current); return; }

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
  await run(['oss', 'mb', `oss://${bucket}`, '--region', region()]);
  const object = path.basename(IMAGE_URL);
  await run(['oss', 'cp', local, `oss://${bucket}/${object}`, '--region', region()], 10 * 60_000);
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
  const current = readSetup();
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const result = await run(['ecs', 'DescribeImages', '--RegionId', region(), '--ImageId', current.imageId]);
    const image = result?.Images?.Image?.[0];
    if (image?.Status === 'Available') break;
    if (image?.Status === 'Error') throw new Error(`镜像导入失败：${image?.ErrorMessage || '未知错误'}`);
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  const keyPairName = await ensureKeyPair();
  const securityGroupId = await ensureSecurityGroup();
  const vSwitchId = await ensureVSwitch();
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
  writeSetup(current);
  if (prepaid) {
    patch(state(), { status: 'awaiting-payment', notice: '未支付订单已创建，请到阿里云账单页付款后继续。' });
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

const HANDLERS = { precheck: stepPrecheck, image: stepImage, instance: stepInstance, network: stepNetwork };

async function runNext() {
  const next = state();
  if (next.status === 'done' || next.status === 'running') return next;
  patch(next, { status: 'running', error: '' });
  const index = next.steps.findIndex((s) => s.status !== 'done' && s.id !== 'frps' && s.id !== 'writeback');
  if (index < 0) { patch(next, { status: 'awaiting-ai' }); return next; }
  const step = next.steps[index];
  step.status = 'running';
  save(next);
  try {
    await HANDLERS[step.id]();
    step.status = 'done';
    patch(next, { status: 'idle' });
  } catch (error) {
    step.status = 'error';
    const waiting = error.message === 'WAITING_PAYMENT';
    patch(next, {
      status: waiting ? 'awaiting-payment' : 'error',
      error: waiting ? '' : String(error.message || error).slice(0, 600),
      notice: waiting ? '等待用户付款' : `第 ${index + 1} 步「${step.label}」失败：${error.message || error}`,
    });
  }
  return next;
}

function registerAgentDeployRoutes({ registerRoute, localOnly, readJson, sendJson }) {
  registerRoute({
    kind: 'exact', path: '/api/relay/agent/setup-deploy', auth: 'anonymous',
    handler: localOnly('GET', async (_req, res) => {
      sendJson(res, 200, { ok: true, state: state(), labels: STEPS.map((s) => s.label) });
    }),
  });
  registerRoute({
    kind: 'exact', path: '/api/relay/agent/setup-deploy', auth: 'anonymous',
    handler: localOnly('POST', async (req, res) => {
      const body = await readJson(req);
      if (body && body.action === 'reset') { save(fresh()); sendJson(res, 200, { ok: true, state: state() }); return; }
      sendJson(res, 200, { ok: true, state: await runNext() });
    }),
  });
}

export { registerAgentDeployRoutes, STEPS, state, runNext };
