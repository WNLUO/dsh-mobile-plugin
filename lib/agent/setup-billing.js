'use strict';

/**
 * 2026-12-15：一键搭建第七步的账户余额检查。
 *
 * 按量付费要先保证账户有钱，否则建机器会卡在余额不足。这里用网页写进 CLI 的 opc-test profile
 * 调 `BssOpenApi QueryAccountBalance` 查可用余额（RAM 子账号的 BSS 只读权限就够），只回余额数字，
 * 不碰订单、不付款、不下单。包年包月的订单创建与付款仍是页面上的事。
 *
 * 宿主层匿名 + localOnly，和同机 agent 的其它口同一档。
 * 2026-12-17：失败分成 cli-missing / invalid-credential / forbidden / network 四种，页面据此
 *   决定是拦下还是提示可继续；不再把所有原因压成一句「余额查询失败」。
 */

import { execFile } from 'node:child_process';
import { aliyunBin } from './aliyun-bin.js';

const PROFILE = 'opc-test';
const TIMEOUT_MS = 8000;

const MESSAGES = {
  'cli-missing': '本机还没装好阿里云 CLI，稍等几秒再试；一直失败就回 DSH 工作区让 AI 处理。',
  'invalid-credential': 'AccessKey 无效或已被删除，回上一页重新填一份。',
  forbidden: '凭证能登录，但没有查询余额的权限（缺 AliyunBSSReadOnlyAccess）。',
  network: '查询余额失败（网络或阿里云暂时异常），可以先继续。',
};

function classify(text) {
  if (/spawn .*aliyun.*ENOENT|ENOENT|not found|未安装|not recognized/i.test(text)) return 'cli-missing';
  if (/InvalidAccessKeyId|SignatureDoesNotMatch|Unauthorized|AccessKey|InvalidAccessKey/i.test(text)) return 'invalid-credential';
  if (/Forbidden|NoPermission|no permission|not authorized/i.test(text)) return 'forbidden';
  return 'network';
}

/** 只验凭证本身：GetCallerIdentity 不需要任何业务权限，新建子账号也能过。 */
function callerIdentity() {
  return new Promise((resolve) => {
    execFile(aliyunBin(), ['sts', 'GetCallerIdentity', '--profile', PROFILE],
      { encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) return resolve({ code: classify(String(stderr || error.message || error)) });
        try {
          const data = JSON.parse(stdout);
          if (data?.AccountId) return resolve({ ok: true });
        } catch { /* 解析失败按网络类处理 */ }
        resolve({ code: 'network' });
      });
  });
}

function availableBalance() {
  return new Promise((resolve) => {
    execFile(aliyunBin(), ['BssOpenApi', 'QueryAccountBalance', '--profile', PROFILE],
      { encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) return resolve({ code: classify(String(stderr || error.message || error)) });
        try {
          const data = JSON.parse(stdout)?.Data;
          const amount = data && Number(data.AvailableAmount);
          if (Number.isFinite(amount)) return resolve({ balance: amount });
        } catch { /* 解析失败按网络类处理 */ }
        resolve({ code: classify(String(stderr || '')) });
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

export { registerAgentBillingRoutes };
