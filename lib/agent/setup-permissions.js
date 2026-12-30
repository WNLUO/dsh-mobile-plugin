// 2026-12-29：反馈 9015:26504 —— OSS 建桶/删桶单独放宽到 30 秒超时，慢地域下不再被 10 秒误杀成网络不通。
// 2026-12-29：反馈 8396:24606 —— 未实名错误码优先归 realname-required，并补只读实名状态预检（拿不到结果一律按未知放行）。
// 2026-12-26：AccessKey 失效与签名错归 denied 给重新授权入口，不再被 "not found" 误判没装 CLI。
// 2026-12-23：OAuth 凭证失效信号归 denied 给重新授权入口，不再按网络类重试。
// 2026-12-23：ECS DescribeRegions 显式带资源地域；profile 缺地域的 endpoint 错不再归网络类。
// 2026-12-21：余额查询固定计费地域 cn-hangzhou，profile 默认地域是资源地域时不再误报账单权限失败。
// 2026-12-20：OSS 改成写侧探测（建临时空桶再删），只读的 ls 在新账号上也能过，探不出没开通。
// 2026-12-20：RAM 账号侧服务未开通（Inactive）单独分类，不再误归网络类重试。
// 2026-12-19：权限自检按失败原因分类，网络/超时不再算 CDT 未开通；三条一批跑，网络类失败重试一次。
// 2026-12-17：权限自检的 OSS ls 显式 V4 签名，新账号禁 V1 时不再 403「V1 signature is forbidden」。
// 本次改动：反馈 9229 —— 参数不兼容（旧 CLI 报 Bad flag 等，stderr 空、用法打在 stdout）归 param-incompatible 而非 network，不按网络类重试。
'use strict';

/**
 * 2026-12-17：一键搭建主账号授权后的权限自检。
 *
 * 页面在主账号授权完成后点「下一步」时调这里：用写进本机 CLI 的 opc-test profile 各发一条只读请求，
 * 覆盖部署会用到的七个产品权限。只读、不下单、不改任何资源；缺哪个就回哪个，
 * 让用户回授权步换有权限的账号重新授权，而不是等自动配置时才在某个步骤上炸。
 *
 * 宿主层匿名 + localOnly，和同机 agent 的其它口同一档。
 */

const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { aliyunBin } = require('./aliyun-bin.js');
const PROFILE = 'opc-test';
const TIMEOUT_MS = 10_000;
// OSS 写侧探测在慢地域建桶/删桶常超 10 秒，单独放宽，避免超时误归 network 卡死权限页。
const OSS_PROBE_TIMEOUT_MS = 30_000;
// 七条 check 一起并发会让同一台机器上的 CLI 互相挤 DNS / 网络，三条一批足够快也留得开。
const BATCH_SIZE = 3;
const NETWORK_RETRY = 1;
const REGION_RE = /^[a-z0-9-]{2,40}$/;
// 实名预检只读调用；单次 4 秒，只有网络/超时才重试一次，明确失败或解析不明都不重试。
const REALNAME_TIMEOUT_MS = 4_000;
const REALNAME_RETRY = 1;
// BSS 只在中国站计费中心受理，资源地域（ap-southeast-1 等）会回 AuthSiteFail；
// 与部署里 QueryOrders 的 BILLING_REGION 同一口径，不跟 CLI profile 的默认地域走。
const BILLING_REGION = 'cn-hangzhou';
// 探测桶名带随机段：同名桶删不掉时不会挡住下一次自检，也不会撞上别的用户。
const OSS_PROBE_PREFIX = 'dsh-setup-probe-';

/** 每条都是能代表对应策略的只读调用，参数固定，不接受页面传来的命令。 */
const CHECKS = [
  { id: 'ecs', label: '云服务器 ECS', args: (region) => ['ecs', 'DescribeRegions', '--RegionId', region] },
  { id: 'vpc', label: '专有网络 VPC', args: (region) => ['vpc', 'DescribeVpcs', '--RegionId', region] },
  { id: 'eip', label: '弹性公网 IP', args: (region) => ['vpc', 'DescribeEipAddresses', '--RegionId', region] },
  {
    id: 'cdt',
    label: '云数据传输 CDT',
    // CDT 还没进 CLI 的产品表，但固定 endpoint + --force 可以走通用 RPC；只查公网流量服务是否开通。
    args: () => ['--force', '--endpoint', 'cdt.aliyuncs.com', '--version', '2021-08-13', 'cdt', 'GetCdtInternetServiceStatus'],
    validate: (stdout) => {
      try { return JSON.parse(stdout)?.Enabled === true; } catch { return false; }
    },
  },
  { id: 'oss', label: '对象存储 OSS', probe: ossWriteProbe },
  { id: 'ram', label: 'RAM 访问控制', args: () => ['ram', 'ListUsers'] },
  { id: 'bss', label: '费用与成本', args: () => ['BssOpenApi', 'QueryAccountBalance', '--region', BILLING_REGION] },
];

/** 用一次真实的建桶验证 OSS 服务已开通：只读的 ls 在未开通账号上也可能回空列表。 */
function ossProbeBucket() {
  return `${OSS_PROBE_PREFIX}${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

function ossArgs(op, bucket, region) {
  return ['oss', op, `oss://${bucket}`, ...(op === 'rm' ? ['-b', '-f'] : []), '--region', region, '--sign-version', 'v4'];
}

/** 失败正文：stderr 为空时回退 stdout（Bad flag 这类用法错只打在 stdout），统一脱敏并截到 300 字。 */
function failureDetail(error, stdout, stderr) {
  return String(stderr || stdout || error?.message || error || '')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '<IP>')
    .replace(/\/Users\/[^\s"']+/g, '<本机路径>')
    .replace(/[A-Za-z]:\\Users\\[^\s"']+/g, '<本机路径>')
    .replace(/\b\d{12,}\b/g, '<订单号>')
    .trim().slice(0, 300);
}

function runCli(args, timeoutMs = TIMEOUT_MS) {
  return new Promise((resolve) => {
    execFile(aliyunBin(), [...args, '--profile', PROFILE],
      { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
        if (!error) return resolve({ ok: true, detail: '' });
        resolve({ ok: false, detail: failureDetail(error, stdout, stderr) });
      });
  });
}

/** 带 stdout 的 CLI 调用：实名预检要读 JSON，失败原因仍只保留脱敏后的短文本。 */
function runCliCapture(args) {
  return new Promise((resolve) => {
    execFile(aliyunBin(), [...args, '--profile', PROFILE],
      { encoding: 'utf8', timeout: REALNAME_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
        resolve({
          ok: !error,
          stdout: String(stdout || ''),
          detail: String(stderr || error?.message || error || '').trim().slice(0, 300),
          timedOut: Boolean(error && (error.killed || error.signal || error.code === 'ETIMEDOUT')),
        });
      });
  });
}

/**
 * 建一个临时空桶再删掉。UserDisable 说明账号级 OSS 服务没开通（授权再大也替代不了），
 * 其它错误按原有分类交给页面；删桶失败不改变结论，桶是空的、不产生费用。
 */
async function ossWriteProbe(region) {
  const bucket = ossProbeBucket();
  const created = await runCli(ossArgs('mb', bucket, region), OSS_PROBE_TIMEOUT_MS);
  if (!created.ok) {
    const code = classify(created.detail);
    return { ok: false, code: code === 'network' ? 'network' : code, detail: created.detail };
  }
  await runCli(ossArgs('rm', bucket, region), OSS_PROBE_TIMEOUT_MS);
  return { ok: true, detail: '' };
}

/**
 * OAuth 授权凭证失效的明确信号：只认错误码、刷新令牌失效、要求重新授权的动作，
 * 不用宽泛词误伤网络抖动；排在最前，免得正文里的 "not found" 先被判成没装 CLI。
 */
const OAUTH_EXPIRED_RE = /invalid[_-]?grant|\breauthenticate\b|(?:invalid|expired|revoked|失效|过期)[^\n]{0,60}\brefresh[ _-]?token\b|\brefresh[ _-]?token\b[^\n]{0,60}(?:invalid|expired|revoked|失效|过期)/i;
/** 阿里云未实名错误码：ORDER.NO_REAL_NAME_AUTHENTICATION / Order.NoRealNameAuthentication 等。 */
const REALNAME_ERROR_RE = /no[_]?real[_]?name[_]?authentication/i;
/** 本机 CLI 参数/API 不兼容：低版本不认 --profile、--sign-version 等参数时，用法错常只打在 stdout。 */
const PARAM_INCOMPATIBLE_RE = /bad flag|unknown flag|unknown option|invalid flag|flag needs an argument|is not a valid api|flag provided but not defined|unrecognized flag|invalid option/i;

/** 失败按原因分类：OAuth 凭证失效 / 没权限 / 参数不兼容 / OSS 没开通 / RAM 服务没开通 / 没装 CLI / 网络问题，页面据此给对下一步。 */
function classify(detail) {
  // 未实名会让 OSS/CDT/OpenOssService 等后续报错，甚至带 Inactive/Unauthorized；必须最先判掉，
  // 否则会被带去开通具体云产品。只认明确错误码，不拿“没权限”之类泛化文案猜。
  if (REALNAME_ERROR_RE.test(detail)) return 'realname-required';
  // OAuth 授权已失效：重试没用，归到页面已有的 denied 分支给重新授权与控制台入口。
  if (OAUTH_EXPIRED_RE.test(detail)) return 'denied';
  // AccessKey 被删/禁用或签名不匹配：正文常带 "not found"，须先于宽泛 not found 判掉，
  // 让页面走已有的「换有权限的主账号重新授权」，不再误导成没装 CLI 或网络不通。
  if (/InvalidAccessKeyId|SignatureDoesNotMatch|InvalidAccessKey\.NotFound|Unauthorized/i.test(detail)) return 'denied';
  // CLI 版本太低导致的参数/API 不兼容：重试无用，也不能归到 network 去自动重跑。
  if (PARAM_INCOMPATIBLE_RE.test(detail)) return 'param-incompatible';
  if (/ENOENT|spawn .*aliyun|not found|not recognized|未安装/i.test(detail)) return 'cli-missing';
  if (/UserDisable/i.test(detail)) return 'oss-disabled';
  // 账号侧服务未开通不是网络抖动，重试没有用，得让用户去 RAM 控制台开通。
  if (/Inactive|Account is inactive to this service/i.test(detail)) return 'account-inactive';
  if (/Forbidden|NoPermission|not authorized|AccessDenied/i.test(detail)) return 'denied';
  // CLI profile 没写默认地域时 endpoint 解析失败（unknown endpoint for ecs/undefined、
  // missing region for product Ecs），重试没用；归到页面已有的重新授权分支并展示控制台入口。
  if (/unknown endpoint for \S+\/undefined|missing region for product/i.test(detail)) return 'denied';
  return 'network';
}

function runCheckOnce(check, region) {
  if (typeof check.probe === 'function') return check.probe(region);
  return new Promise((resolve) => {
    execFile(aliyunBin(), [...check.args(region), '--profile', PROFILE],
      { encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
        if (!error) {
          if (typeof check.validate === 'function' && !check.validate(stdout)) {
            return resolve({ ok: false, code: 'cdt-disabled', detail: 'CDT 公网流量服务还没开通，或者这个账号还没启用' });
          }
          return resolve({ ok: true, detail: '' });
        }
        const detail = failureDetail(error, stdout, stderr);
        // CDT 也走同一套分类：只有接口明确回 Enabled=false 才算「没开通」，
        // 超时 / DNS 解析失败 / endpoint 不通都属于网络，不能据此报 CDT 未开通。
        resolve({ ok: false, code: classify(detail), detail });
      });
  });
}

/** 网络类失败只重试一次：DNS 抖动、本机 CLI 短暂抢网络都能自己恢复，再失败就把原因交回页面。 */
async function runCheck(check, region) {
  let result = await runCheckOnce(check, region);
  // 只有 network 才自动重试；param-incompatible 靠页面「重试准备」升级 CLI，不能空跑两次。
  for (let attempt = 0; attempt < NETWORK_RETRY && result.code === 'network'; attempt += 1) {
    result = await runCheckOnce(check, region);
  }
  return result;
}

/**
 * 小批跑完 check：并发上限 BATCH_SIZE，结果顺序仍按 CHECKS。
 *
 * `ids` 只给「回到控制台开通完、重查失败的这一项」用；不给就查全部。
 */
async function runAllChecks(region, ids) {
  const wanted = Array.isArray(ids) && ids.length
    ? CHECKS.filter((check) => ids.includes(check.id))
    : CHECKS;
  const checks = [];
  for (let start = 0; start < wanted.length; start += BATCH_SIZE) {
    const batch = wanted.slice(start, start + BATCH_SIZE);
    const done = await Promise.all(batch.map(async (check) => ({
      id: check.id,
      label: check.label,
      ...(await runCheck(check, region)),
    })));
    checks.push(...done);
  }
  return checks;
}

function registerAgentPermissionsRoutes({ registerRoute, localOnly, sendJson }) {
  registerRoute({
    kind: 'exact',
    path: '/api/relay/agent/setup-realname',
    auth: 'anonymous',
    handler: localOnly('GET', async (_req, res) => {
      sendJson(res, 200, await runRealNameCheck());
    }),
  });
  registerRoute({
    kind: 'exact',
    path: '/api/relay/agent/setup-permissions',
    auth: 'anonymous',
    handler: localOnly('GET', async (req, res) => {
      const raw = new URL(req.url || '/', 'http://127.0.0.1').searchParams.get('region') || '';
      const region = REGION_RE.test(raw) ? raw : 'cn-chengdu';
      const checks = await runAllChecks(region);
      sendJson(res, 200, { ok: checks.every((check) => check.ok), region, checks });
    }),
  });
}

/** 只认成功响应里的布尔 IsCertified；缺字段、Success 非 true、JSON 坏了都算解析不明。 */
function parseRealNameOutput(stdout) {
  let parsed;
  try { parsed = JSON.parse(String(stdout || '').trim()); } catch { return { certified: null, code: 'realname-unknown' }; }
  if (!parsed || parsed.Success !== true || !parsed.Data || typeof parsed.Data.IsCertified !== 'boolean') {
    return { certified: null, code: 'realname-unknown' };
  }
  return parsed.Data.IsCertified
    ? { certified: true, code: 'realname-verified' }
    : { certified: false, code: 'realname-required' };
}

/** 明确的网络/超时失败只重试一次；MissingOwnerId、NotAuthorized 等结果直接按未知交回。 */
async function runRealNameCheck() {
  for (let attempt = 0; attempt <= REALNAME_RETRY; attempt += 1) {
    const reply = await runCliCapture(['bssopenapi', 'GetCustomerAccountInfo', '--region', BILLING_REGION]);
    if (reply.ok) {
      const parsed = parseRealNameOutput(reply.stdout);
      return { ok: true, ...parsed, detail: parsed.certified === null ? '实名状态接口返回无法确认，已按未知放行' : '' };
    }
    const transient = reply.timedOut || /ENOTFOUND|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|socket hang up|timed out/i.test(reply.detail);
    if (transient && attempt < REALNAME_RETRY) continue;
    return { ok: true, certified: null, code: 'realname-unknown', detail: '实名状态接口不可用或没有权限，已按未知放行' };
  }
  return { ok: true, certified: null, code: 'realname-unknown', detail: '实名状态接口不可用或没有权限，已按未知放行' };
}

module.exports = { CHECKS, runAllChecks, classify, parseRealNameOutput, runRealNameCheck, registerAgentPermissionsRoutes };
