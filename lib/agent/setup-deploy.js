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
 * 2026-12-15：在跑的步骤定时刷新独立心跳文件，换代后新代码据此认出旧代仍在执行，不误判卡死重跑。
 * 2026-12-15：镜像校验改用 node crypto，不再依赖 Windows 没有的 shasum；本机 CLI 安装提示补 Windows；
 *   重置时把订单 / 实例等云侧状态一并清掉，避免取消首单后卡在 error。
 * 2026-12-15：EIP 带宽按页面所选申请，没选或非法才用缺省 100，不再写死。
 * 2026-12-15：通知去重键只认错误正文，页面状态字样变化不换 requestId。
 * 2026-12-15：订单取消/失效时清掉实例与订单 ID，重试重新下单，不再复用已取消实例。
 * 2026-12-15：交换机按支持该规格与 cloud_essd 的可用区挑，不再取第一个就在错可用区下单。
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import paths from '../shared/paths.js';
import { stepFrps, stepWriteback } from './setup-deploy-server.js';
import { noticeRequestId } from './setup-notify.js';

const require = createRequire(import.meta.url);
const { callSessions } = require('../mobile/rpc.js');
const { unwrap } = require('../mobile/envelope.js');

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
const HEARTBEAT_INTERVAL_MS = 10_000;
const HEARTBEAT_STALE_MS = 60_000;
const LONG_STEP_NOTIFY_MS = 5 * 60_000;
const PAYMENT_POLL_MS = 60_000;
const PAYMENT_TIMEOUT_MS = 30 * 60_000;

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
function heartbeatFile() { return path.join(dshHome(), 'mobile-deploy-heartbeat'); }

function touchHeartbeat() {
  try { fs.writeFileSync(heartbeatFile(), String(Date.now()), { mode: 0o600 }); } catch { /* 心跳写不进去不挡部署 */ }
}

/** 另一代（换代前那代）还有步骤在跑：它每 10 秒刷一次，60 秒内都算活着。 */
function runnerAlive() {
  try {
    const at = Number(fs.readFileSync(heartbeatFile(), 'utf8'));
    return Number.isFinite(at) && Date.now() - at < HEARTBEAT_STALE_MS;
  } catch { return false; }
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) || fallback; } catch { return fallback; }
}
export async function sha512File(file) {
  const hash = createHash('sha512');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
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
let activeStep = null;
let deployedCtx = null;
let paymentWatch = null;
const longStepNotified = new Set();

/** 错误会写进状态并可能被人复制进反馈，先抹掉地址 / 本机路径 / 长订单号。 */
function sanitizeError(value) {
  return String(value || '')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '<IP>')
    .replace(/\/Users\/[^\s"']+/g, '<本机路径>')
    .replace(/\b\d{12,}\b/g, '<订单号>')
    .slice(0, 600);
}

/** 进程中断时状态会卡在 running；超过 15 分钟就退回同一步重跑。 */
function recoverStuck() {
  const current = state();
  // 本进程还在跑那一步时不判卡死：镜像下载 + 上传可能合法超过 15 分钟。
  // 换代后新代码的 activeStep 是空的，靠心跳认旧代那一步还在跑。
  if (current.status !== 'running' || activeStep || runnerAlive() || Date.now() - current.updatedAt < 15 * 60_000) return current;
  const running = current.steps.find((s) => s.status === 'running');
  if (running) running.status = 'pending';
  patch(current, { status: 'idle', error: '', notice: '上一次执行中断，已从当前步骤自动恢复' });
  void notifyAI('第八步检测到上一代执行中断，已退回当前步骤自动恢复。');
  return current;
}
function readSetup() { return readJson(setupFile(), {}); }
function writeSetup(next) { fs.writeFileSync(setupFile(), `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 }); }
function markSetupDone() {
  const setup = readSetup();
  setup.done = true;
  setup.serverIp = setup.serverIp || '';
  setup.frpPorts = [7000, TUNNEL_PORT];
  writeSetup(setup);
}
function writeNotice(notice) {
  const current = readSetup();
  current.notice = String(notice).trim().slice(0, 2000);
  current.noticeAt = Date.now();
  writeSetup(current);
  return current;
}

/** 流程自己给盯流程会话补消息：不再只靠页面轮询，关掉页面也能知道卡在哪。 */
async function notifyAI(notice) {
  const text = String(notice || '').trim().slice(0, 2000);
  if (!text) return { delivered: false, reason: 'empty' };
  const current = writeNotice(text);
  const sessionId = typeof current.sessionId === 'string' ? current.sessionId.trim() : '';
  if (!sessionId || !deployedCtx) return { delivered: false, reason: 'no-session' };
  const message = `一键搭建流程有更新（卡住或异常都看一眼）：${text}\n从 GET /api/relay/agent/setup-deploy 读失败步骤，按 aliyun-cn-1g-frp-guide.md 处理；能修就修好后用空 body 的 POST /api/relay/agent/setup-deploy 继续，只能你手工补完时用 action=complete。详情里的 IP / 订单号只用于修复，不要复述进对话或反馈。`;
  try {
    const reply = unwrap(await callSessions(deployedCtx, 'prompt', {
      sessionId,
      requestId: noticeRequestId(text),
      content: [{ type: 'text', text: message }],
    }, 'panel-one-click-setup'));
    return { delivered: !reply.error, error: reply.error };
  } catch (error) {
    return { delivered: false, error: { message: String(error?.message || error) } };
  }
}

function stopPaymentWatch() {
  if (!paymentWatch) return;
  clearInterval(paymentWatch);
  paymentWatch = null;
}

/** 等付款也要有界：每分钟自查一次，超时写 error 并叫 AI，不让页面一关就没人知道。 */
function ensurePaymentWatch() {
  if (paymentWatch) return;
  paymentWatch = setInterval(async () => {
    const current = state();
    if (current.status !== 'awaiting-payment') { stopPaymentWatch(); return; }
    if (Date.now() - current.updatedAt > PAYMENT_TIMEOUT_MS) {
      stopPaymentWatch();
      patch(current, { status: 'error', error: '等待付款超时', notice: '等待付款超时，请到账单页确认后重新下单。' });
      await notifyAI('第八步等待付款超时，请到账单页确认后重新下单。');
      return;
    }
    await resumeAfterPayment();
  }, PAYMENT_POLL_MS);
  if (typeof paymentWatch.unref === 'function') paymentWatch.unref();
}
function region() { return readSetup().region || 'cn-chengdu'; }
function chargeType() { return readSetup().billing === 'payg' ? 'PostPaid' : 'PrePaid'; }

/** 实例状态没有 NotPaid；包年包月只认订单的 PaymentStatus=Paid。 */
async function fillOrderId(current) {
  try {
    const orders = await run(['bssopenapi', 'QueryOrders', '--region', region(),
      '--SubscriptionType', 'Subscription', '--OrderType', 'New',
      '--PageNum', '1', '--PageSize', '20']);
    const newest = (orders?.Data?.OrderList?.Order || [])
      .filter((item) => item?.ProductCode === 'ecs' && item?.OrderId)
      .sort((a, b) => Date.parse(b.CreateTime || '') - Date.parse(a.CreateTime || ''))[0];
    if (newest) { current.orderId = newest.OrderId; writeSetup(current); }
  } catch { /* 账单侧稍后再试 */ }
}

async function paymentState() {
  const current = readSetup();
  if (!current.instanceId || chargeType() !== 'PrePaid') return { status: 'paid' };
  if (!current.orderId) await fillOrderId(current);
  try {
    const orders = await run(['bssopenapi', 'QueryOrders', '--region', region(),
      '--SubscriptionType', 'Subscription', '--OrderType', 'New',
      '--PageNum', '1', '--PageSize', '20']);
    const order = (orders?.Data?.OrderList?.Order || []).find((item) => item?.OrderId === current.orderId);
    if (order) return { status: String(order.PaymentStatus || '').toLowerCase() };
  } catch { /* 查询失败就继续等，不把实例 Pending 当付款成功 */ }
  return { status: 'unknown' };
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
  try {
    execFileSync('aliyun', ['version'], { timeout: 8000, stdio: 'ignore' });
  } catch {
    const hint = process.platform === 'win32'
      ? 'Windows 可从阿里云官网下载 aliyun-cli-windows-latest-amd64.zip，把 aliyun.exe 放进 PATH 目录'
      : 'macOS 可运行 brew install aliyun-cli，或执行 /bin/bash -c "$(curl -fsSL https://aliyuncli.alicdn.com/install.sh)"';
    throw new Error(`本机未安装阿里云 CLI：${hint}；装好后重试`);
  }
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
  const digest = await sha512File(local);
  if (digest !== IMAGE_SHA512) {
    fs.rmSync(local, { force: true });
    throw new Error('镜像 sha512 校验失败，已删除下载文件');
  }

  const bucket = `dsh-mobile-${Date.now().toString(36)}`;
  try {
    await runText(['oss', 'mb', `oss://${bucket}`, '--region', region()]);
  } catch (error) {
    if (/UserDisable/i.test(error.message)) {
      throw new Error('阿里云账号还没开通 OSS 服务：请主账号到 OSS 控制台开通后再重试（RAM 子账号有权限也不行）');
    }
    throw error;
  }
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
    fs.rmSync(local, { force: true });
    if (/NoSetRoletoECSServiceAccount|CloudBoxImageImportRoleRequired/i.test(error.message)) {
      throw new Error('需要先由主账号在 RAM 控制台「云资源访问授权」建 AliyunECSImageImportDefaultRole 服务角色并挂 AliyunECSImageImportRolePolicy，再重试');
    }
    throw error;
  }
  if (!imported?.ImageId) {
    fs.rmSync(local, { force: true });
    throw new Error('导入镜像没返回 ImageId');
  }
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

/**
 * RunInstances 在 VSwitch 所在可用区建实例，t6 + cloud_essd 只在部分可用区有货。
 * 从 DescribeVSwitches 里挑落在这些可用区的交换机；挑不到由调用方给出明确引导。
 */
function pickVSwitchId(switches, available) {
  const zones = new Set();
  for (const zone of available?.AvailableZones?.AvailableZone || []) {
    if (!zone?.ZoneId) continue;
    const zoneOk = zone.Status === 'Available' && zone.StatusCategory === 'WithStock';
    const diskOk = (zone.AvailableResources?.AvailableResource || []).some((resource) =>
      (resource?.SupportedResources?.SupportedResource || []).some((item) =>
        item?.Value === DISK_CATEGORY && item?.Status === 'Available' && item?.StatusCategory === 'WithStock'));
    if (zoneOk || diskOk) zones.add(zone.ZoneId);
  }
  return (switches?.VSwitches?.VSwitch || [])
    .find((item) => item?.VSwitchId && zones.has(item.ZoneId))?.VSwitchId || null;
}

async function ensureVSwitch() {
  const current = readSetup();
  if (current.vSwitchId) return current.vSwitchId;
  const vpcs = await run(['vpc', 'DescribeVpcs', '--RegionId', region()]);
  const vpcId = vpcs?.Vpcs?.Vpc?.[0]?.VpcId;
  if (!vpcId) throw new Error('没有可用的 VPC');
  const [switches, available] = await Promise.all([
    run(['vpc', 'DescribeVSwitches', '--RegionId', region(), '--VpcId', vpcId]),
    run(['ecs', 'DescribeAvailableResource', '--RegionId', region(),
      '--DestinationResource', 'SystemDisk', '--ResourceType', 'instance',
      '--InstanceType', INSTANCE_TYPE, '--SystemDiskCategory', DISK_CATEGORY,
      '--InstanceChargeType', chargeType()]),
  ]);
  const id = pickVSwitchId(switches, available);
  if (!id) throw new Error('当前 VPC 的交换机都不在支持该规格与 cloud_essd 的可用区，请到控制台在支持的可用区新建交换机后重试（也可把新交换机 ID 写入 setup 状态）');
  current.vSwitchId = id;
  writeSetup(current);
  return id;
}

async function stepInstance() {
  let current = readSetup();
  let imageReady = false;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const result = await run(['ecs', 'DescribeImages', '--RegionId', region(), '--ImageId', current.imageId]);
    const image = result?.Images?.Image?.[0];
    if (image?.Status === 'Available') { imageReady = true; break; }
    if (image?.Status === 'Error') throw new Error(`镜像导入失败：${image?.ErrorMessage || '未知错误'}`);
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  if (!imageReady) throw new Error('镜像仍在导入，尚未 Available，稍后重试');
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
  const prepaid = chargeType() === 'PrePaid';
  if (current.instanceId) {
    if (prepaid && !current.orderId) await fillOrderId(current);
    return;
  }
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
  if (prepaid) {
    args.push('--PeriodUnit', 'Month', '--Period', String(TERM_MONTHS[current.term] || 60), '--AutoPay', 'false');
  }
  const created = await run(args);
  const id = created?.InstanceIdSets?.InstanceIdSet?.[0];
  if (!id) throw new Error('创建实例没返回实例 ID');
  current.instanceId = id;
  if (prepaid) await fillOrderId(current);
  writeSetup(current);
  if (prepaid) {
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

/** 页面选了带宽就用页面值（字符串或数字都行），没选或非法退到 100。 */
function eipBandwidth(setup) {
  const chosen = Number(setup?.bandwidth);
  return Number.isFinite(chosen) && chosen > 0 ? Math.trunc(chosen) : 100;
}

async function stepNetwork() {
  const current = readSetup();
  if (current.serverIp && current.eipAssociated) return;
  await waitInstanceRunning();
  if (!current.allocationId || !current.serverIp) {
    const eip = await run(['vpc', 'AllocateEipAddress', '--region', region(), '--Bandwidth', String(eipBandwidth(current)), '--InternetChargeType', 'PayByTraffic']);
    if (!eip.AllocationId || !eip.EipAddress) throw new Error('申请 EIP 失败');
    // 申请到就先落盘，绑定失败时重试只做绑定，不留孤儿 EIP。
    current.allocationId = eip.AllocationId;
    current.serverIp = eip.EipAddress;
    writeSetup(current);
  }
  await run(['vpc', 'AssociateEipAddress', '--region', region(), '--AllocationId', current.allocationId, '--InstanceId', current.instanceId]);
  current.eipAssociated = true;
  writeSetup(current);
}

const HANDLERS = {
  precheck: stepPrecheck, image: stepImage, instance: stepInstance,
  network: stepNetwork, frps: stepFrps, writeback: stepWriteback,
};

async function resumeAfterPayment() {
  const current = recoverStuck();
  if (current.status !== 'awaiting-payment') return current;
  let info;
  try { info = await paymentState(); } catch { return current; }
  // await 期间状态可能被另一个轮询 / AI 改掉，先重读再写。
  const latest = state();
  if (latest.status !== 'awaiting-payment') return latest;
  if (/cancel|invalid|fail|expire/i.test(info.status)) {
    patch(latest, {
      status: 'error',
      error: `订单状态 ${info.status || '失效'}，付款未完成`,
      notice: '订单已失效或未支付成功，请到账单页确认后重新下单。',
    });
    // 订单已取消，对应实例不会再起来；只清这两个 ID，镜像导入过可复用，密钥/安全组/交换机也能沿用。
    // 不清就会在重试时被 stepInstance 当成已有实例直接返回，再拿死实例去绑 EIP（IncorrectVpcStatus / 一直等）。
    const setup = readSetup();
    delete setup.instanceId;
    delete setup.orderId;
    writeSetup(setup);
    stopPaymentWatch();
    await notifyAI('第八步订单已失效或未支付成功，请到账单页确认后重新下单。');
    return latest;
  }
  if (info.status !== 'paid') return latest;
  stopPaymentWatch();
  const index = latest.steps.findIndex((s) => s.id === 'instance');
  if (index >= 0 && latest.steps[index].status === 'error') latest.steps[index].status = 'pending';
  patch(latest, { status: 'idle', error: '', notice: '已检测到付款，继续自动部署。' });
  await notifyAI('第八步已检测到付款，继续自动部署。');
  return runNext();
}

function completeStep(stepId, note) {
  const current = state();
  const step = current.steps.find((s) => s.id === stepId);
  if (!step) throw new Error(`未知步骤：${stepId}`);
  if (current.status === 'running') throw new Error('部署正在执行，不能手工标记完成');
  if (step.status !== 'error' && step.status !== 'pending') throw new Error('只有失败或待执行步骤能标记完成');
  step.status = 'done';
  const allDone = current.steps.every((s) => s.status === 'done');
  patch(current, {
    status: allDone ? 'done' : 'idle',
    error: allDone ? '' : current.error,
    notice: note ? `AI 接手完成「${step.label}」：${sanitizeError(note)}` : `${step.label} 已完成`,
  });
  if (allDone) markSetupDone();
  return current;
}

function resetState() {
  stopPaymentWatch();
  save(fresh());
  const current = readSetup();
  for (const key of ['done', 'orderId', 'imageId', 'imageBucket', 'imageObject',
    'keyPairName', 'keyFile', 'securityGroupId', 'vSwitchId', 'instanceId',
    'allocationId', 'serverIp', 'eipAssociated', 'frpPorts', 'notice', 'noticeAt']) delete current[key];
  writeSetup(current);
  return state();
}

async function runNext() {
  const next = recoverStuck();
  if (next.status === 'done' || next.status === 'running') return next;
  if (next.status === 'awaiting-payment') return resumeAfterPayment();
  patch(next, { status: 'running', error: '', stepStartedAt: Date.now() });
  const index = next.steps.findIndex((s) => s.status !== 'done');
  if (index < 0) {
    markSetupDone();
    patch(next, { status: 'done', notice: '全部步骤已完成' });
    return next;
  }
  const step = next.steps[index];
  step.status = 'running';
  save(next);
  activeStep = step.id;
  touchHeartbeat();
  const heartbeat = setInterval(() => {
    touchHeartbeat();
    const elapsed = Date.now() - (state().stepStartedAt || Date.now());
    const key = `${step.id}:${next.stepStartedAt}`;
    if (elapsed > LONG_STEP_NOTIFY_MS && !longStepNotified.has(key)) {
      longStepNotified.add(key);
      void notifyAI(`第八步第 ${index + 1} 步「${step.label}」仍在执行，已等待约 ${Math.round(elapsed / 60000)} 分钟；若需要你处理请接手。`);
    }
  }, HEARTBEAT_INTERVAL_MS);
  if (typeof heartbeat.unref === 'function') heartbeat.unref();
  try {
    await HANDLERS[step.id]();
    step.status = 'done';
    const allDone = next.steps.every((s) => s.status === 'done');
    if (allDone) markSetupDone();
    if (allDone) stopPaymentWatch();
    patch(next, { status: allDone ? 'done' : 'idle', notice: allDone ? '全部步骤已完成' : '' });
  } catch (error) {
    const waiting = error.message === 'WAITING_PAYMENT';
    const detail = waiting ? '' : sanitizeError(error.message || error);
    step.status = waiting ? 'pending' : 'error';
    patch(next, {
      status: waiting ? 'awaiting-payment' : 'error',
      error: detail,
      notice: waiting ? '未支付订单已创建，等待阿里云确认付款' : `第 ${index + 1} 步「${step.label}」失败：${detail}`,
    });
    if (waiting) ensurePaymentWatch();
    await notifyAI(waiting ? '第八步未支付订单已创建，等待阿里云确认付款；超时会再通知。' : `第八步第 ${index + 1} 步「${step.label}」失败：${detail}`);
  } finally {
    activeStep = null;
    clearInterval(heartbeat);
  }
  return next;
}

function registerAgentDeployRoutes({ registerRoute, localOnly, readJson, sendJson, ctx }) {
  deployedCtx = ctx;
  if (state().status === 'awaiting-payment') ensurePaymentWatch();
  registerRoute({
    kind: 'exact', path: '/api/relay/agent/setup-deploy', auth: 'anonymous',
    handler: localOnly(['GET', 'POST'], async (req, res) => {
      if (req.method === 'GET') {
        sendJson(res, 200, { ok: true, state: await resumeAfterPayment(), labels: STEPS.map((s) => s.label) });
        return;
      }
      const body = await readJson(req);
      if (body && body.action === 'reset') { sendJson(res, 200, { ok: true, state: resetState() }); return; }
      if (body && body.action === 'notify') {
        const notice = String(body.notice || '').trim().slice(0, 2000);
        if (!notice) { sendJson(res, 400, { ok: false, error: { message: '需要非空的 notice' } }); return; }
        const result = await notifyAI(notice);
        sendJson(res, 200, {
          ok: true, delivered: result.delivered, reason: result.reason, error: result.error,
        });
        return;
      }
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

export { registerAgentDeployRoutes, STEPS, state, runNext, resumeAfterPayment, completeStep, resetState, heartbeatFile, eipBandwidth, noticeRequestId, pickVSwitchId };
