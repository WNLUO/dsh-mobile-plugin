// 2026-12-17：权限自检的 OSS ls 显式 V4 签名，新账号禁 V1 时不再 403「V1 signature is forbidden」。
'use strict';

/**
 * 2026-12-17：一键搭建主账号授权后的权限自检。
 *
 * 页面在主账号授权完成后点「下一步」时调这里：用写进本机 CLI 的 opc-test profile 各发一条只读请求，
 * 覆盖部署会用到的六个产品权限。只读、不下单、不改任何资源；缺哪个就回哪个，
 * 让用户回授权步换有权限的账号重新授权，而不是等第 8 步部署时才在某个步骤上炸。
 *
 * 宿主层匿名 + localOnly，和同机 agent 的其它口同一档。
 */

const { execFile } = require('node:child_process');
const { aliyunBin } = require('./aliyun-bin.js');
const PROFILE = 'opc-test';
const TIMEOUT_MS = 10_000;
const REGION_RE = /^[a-z0-9-]{2,40}$/;

/** 每条都是能代表对应策略的只读调用，参数固定，不接受页面传来的命令。 */
const CHECKS = [
  { id: 'ecs', label: '云服务器 ECS', args: () => ['ecs', 'DescribeRegions'] },
  { id: 'vpc', label: '专有网络 VPC', args: (region) => ['vpc', 'DescribeVpcs', '--RegionId', region] },
  { id: 'eip', label: '弹性公网 IP', args: (region) => ['vpc', 'DescribeEipAddresses', '--RegionId', region] },
  { id: 'oss', label: '对象存储 OSS', args: () => ['oss', 'ls', '--sign-version', 'v4'] },
  { id: 'ram', label: 'RAM 访问控制', args: () => ['ram', 'ListUsers'] },
  { id: 'bss', label: '费用与成本', args: () => ['BssOpenApi', 'QueryAccountBalance'] },
];

/** 失败按原因分四类：没权限 / OSS 没开通 / 没装 CLI / 网络问题，页面据此给对下一步。 */
function classify(detail) {
  if (/ENOENT|spawn .*aliyun|not found|not recognized|未安装/i.test(detail)) return 'cli-missing';
  if (/UserDisable/i.test(detail)) return 'oss-disabled';
  if (/Forbidden|NoPermission|not authorized|AccessDenied/i.test(detail)) return 'denied';
  return 'network';
}

function runCheck(args) {
  return new Promise((resolve) => {
    execFile(aliyunBin(), [...args, '--profile', PROFILE],
      { encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (error, _stdout, stderr) => {
        if (!error) return resolve({ ok: true, detail: '' });
        const detail = String(stderr || error.message || error).trim().slice(0, 300);
        resolve({ ok: false, code: classify(detail), detail });
      });
  });
}

function registerAgentPermissionsRoutes({ registerRoute, localOnly, sendJson }) {
  registerRoute({
    kind: 'exact',
    path: '/api/relay/agent/setup-permissions',
    auth: 'anonymous',
    handler: localOnly('GET', async (req, res) => {
      const raw = new URL(req.url || '/', 'http://127.0.0.1').searchParams.get('region') || '';
      const region = REGION_RE.test(raw) ? raw : 'cn-chengdu';
      const checks = await Promise.all(CHECKS.map(async (check) => ({
        id: check.id,
        label: check.label,
        ...(await runCheck(check.args(region))),
      })));
      sendJson(res, 200, { ok: checks.every((check) => check.ok), region, checks });
    }),
  });
}

module.exports = { CHECKS, registerAgentPermissionsRoutes };
