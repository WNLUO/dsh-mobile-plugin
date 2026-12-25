// 2026-12-23：OAuth 凭证失效信号归 invalid-credential，余额查询不再当网络异常放行。
// 2026-12-22：余额查询显式固定计费地域，海外地域下不再被误判成查不到余额。
'use strict';

/**
 * 2026-12-15：一键搭建第七步的账户余额检查。
 *
 * 抢占式实例同属按量付费，要先保证账户有钱，否则建机器会卡在余额不足。这里用网页写进 CLI 的 opc-test profile
 * 调 `BssOpenApi QueryAccountBalance` 查可用余额（主账号授权后即可查），只回余额数字，
 * 不碰订单、不付款、不下单。包年包月的订单创建与付款仍是页面上的事。
 *
 * 宿主层匿名 + localOnly，和同机 agent 的其它口同一档。
 * 2026-12-17：失败分成 cli-missing / invalid-credential / forbidden / network 四种，页面据此
 *   决定是拦下还是提示可继续；不再把所有原因压成一句「余额查询失败」。
 * 2026-12-17：cli-missing 只由「CLI 跑不起来」决定（真发 aliyun version 探一次），不再靠
 *   业务命令报错里的裸 "not found"/"AccessKey" 文本猜——那会把「凭证无效」误报成「没装 CLI」，
 *   页面收到就卡在授权/余额步不让走。
 */

const { execFile } = require('node:child_process');
const { aliyunBin } = require('./aliyun-bin.js');
const PROFILE = 'opc-test';
// 余额是账号级数据，必须固定计费地域查：跟着 CLI profile 的默认地域跑到海外会返回
// AuthSiteFail，被误判成「查不到余额」。与部署里 QueryOrders 的计费地域保持同一口径。
const BILLING_REGION = 'cn-hangzhou';
const TIMEOUT_MS = 8000;

const MESSAGES = {
  'cli-missing': '本机还没装好阿里云 CLI，已自动重新开始准备；稍等它就绪后再点验证，一直不行就回 DSH 工作区让 AI 处理。',
  'invalid-credential': '阿里云授权已失效，回第 5 步用主账号重新授权一次。',
  forbidden: '凭证能登录，但没有查询余额的权限（缺 AliyunBSSReadOnlyAccess）。',
  network: '查询余额失败（网络或阿里云暂时异常），可以先继续。',
};

// OAuth 授权凭证失效的明确信号：只认错误码、刷新令牌失效、要求重新授权的动作，不误伤网络抖动。
const OAUTH_EXPIRED_RE = /invalid[_-]?grant|\breauthenticate\b|(?:invalid|expired|revoked|失效|过期)[^\n]{0,60}\brefresh[ _-]?token\b|\brefresh[ _-]?token\b[^\n]{0,60}(?:invalid|expired|revoked|失效|过期)/i;

/**
 * 业务命令的报错归类：只认明确的错误码，不再用裸 "not found"、"AccessKey" 这种
 * 到处都可能出现的词。阿里云 CLI 把错误 JSON 打在 stderr，error_code 是可靠依据。
 * CLI 本身在不在由 cliRunnable() 单独判，不在这里混。
 */
function classify(text) {
  const s = typeof text === 'string' ? text : '';
  if (/InvalidAccessKeyId|SignatureDoesNotMatch|InvalidAccessKey\.NotFound|Unauthorized/i.test(s) || OAUTH_EXPIRED_RE.test(s)) return 'invalid-credential';
  if (/Forbidden|NoPermission|no permission|not authorized/i.test(s)) return 'forbidden';
  return 'network';
}

/** CLI 到底能不能跑：真发一条 aliyun version，跑不起来才算 cli-missing。 */
function cliRunnable() {
  return new Promise((resolve) => {
    execFile(aliyunBin(), ['version'], { timeout: TIMEOUT_MS, stdio: 'ignore' }, (error) => resolve(!error));
  });
}

/**
 * 业务命令失败时的归类：先探 CLI，跑不起来就是 cli-missing；能跑再按错误码分。
 * 这样「凭证无效」「没权限」不会再被 "not found" 误判成没装 CLI。
 */
async function failureCode(error, stdout, stderr) {
  if (!(await cliRunnable())) return 'cli-missing';
  return classify(stderr || (error && error.message) || stdout || '');
}

/** 只验凭证本身：GetCallerIdentity 不需要任何业务权限，主账号授权后直接可过。 */
async function callerIdentity() {
  if (!(await cliRunnable())) return { code: 'cli-missing' };
  return new Promise((resolve) => {
    execFile(aliyunBin(), ['sts', 'GetCallerIdentity', '--profile', PROFILE],
      { encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) { void failureCode(error, stdout, stderr).then((code) => resolve({ code })); return; }
        try {
          const data = JSON.parse(stdout);
          if (data?.AccountId) { resolve({ ok: true, accountId: data.AccountId }); return; }
        } catch { /* 解析失败按网络类处理 */ }
        resolve({ code: classify(stderr || stdout) });
      });
  });
}

async function availableBalance() {
  if (!(await cliRunnable())) return { code: 'cli-missing' };
  return new Promise((resolve) => {
    execFile(aliyunBin(), ['BssOpenApi', 'QueryAccountBalance', '--region', BILLING_REGION, '--profile', PROFILE],
      { encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) { void failureCode(error, stdout, stderr).then((code) => resolve({ code })); return; }
        try {
          const data = JSON.parse(stdout)?.Data;
          const amount = data && Number(data.AvailableAmount);
          if (Number.isFinite(amount)) { resolve({ balance: amount }); return; }
        } catch { /* 解析失败按网络类处理 */ }
        resolve({ code: classify(stderr || stdout) });
      });
  });
}

function registerAgentBillingRoutes({ registerRoute, localOnly, sendJson }) {
  registerRoute({
    kind: 'exact',
    path: '/api/relay/agent/setup-balance',
    auth: 'anonymous',
    handler: localOnly('GET', async (req, res) => {
      const mode = new URL(req.url || '/', 'http://127.0.0.1').searchParams.get('mode');
      const result = mode === 'identity' ? await callerIdentity() : await availableBalance();
      if (result.ok) return sendJson(res, 200, { ok: true, identity: true });
      if (result.code) {
        return sendJson(res, 200, {
          ok: false,
          code: result.code,
          error: { message: MESSAGES[result.code] || MESSAGES.network },
        });
      }
      sendJson(res, 200, { ok: true, balance: result.balance, currency: 'CNY' });
    }),
  });
}

module.exports = { registerAgentBillingRoutes, classify, availableBalance };
