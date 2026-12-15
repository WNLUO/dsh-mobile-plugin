'use strict';

/**
 * 2026-12-15：一键搭建第七步的账户余额检查。
 *
 * 按量付费要先保证账户有钱，否则建机器会卡在余额不足。这里用网页写进 CLI 的 opc-test profile
 * 调 `BssOpenApi QueryAccountBalance` 查可用余额（RAM 子账号的 BSS 只读权限就够），只回余额数字，
 * 不碰订单、不付款、不下单。包年包月的订单创建与付款仍是第 8 步 AI + 用户本人的事。
 *
 * 宿主层匿名 + localOnly，和同机 agent 的其它口同一档。
 * 2026-12-15：复用 update-install 的 resolveExecutable 解析 aliyun 绝对路径，GUI/Dock 拉起继承不到终端 PATH 时也能查到余额。
 */

import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { resolveExecutable, toolSearchDirs } = require('../update-install.cjs');
// PATH 里的优先：用户显式配的、测试前置的假 CLI 都排在固定备选目录之前；
// 固定目录仍保留，供 GUI/Dock 拉起继承不到终端 PATH 时兜底。
const PATH_DIRS = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
const ALIYUN_BIN = resolveExecutable('aliyun', [...PATH_DIRS, ...toolSearchDirs()]) || 'aliyun';

const PROFILE = 'opc-test';
const TIMEOUT_MS = 8000;

function availableBalance() {
  return new Promise((resolve) => {
    execFile(ALIYUN_BIN, ['BssOpenApi', 'QueryAccountBalance', '--profile', PROFILE],
      { encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (error, stdout) => {
        if (error) return resolve(null);
        try {
          const data = JSON.parse(stdout)?.Data;
          const amount = data && Number(data.AvailableAmount);
          resolve(Number.isFinite(amount) ? amount : null);
        } catch {
          resolve(null);
        }
      });
  });
}

function registerAgentBillingRoutes({ registerRoute, localOnly, sendJson }) {
  registerRoute({
    kind: 'exact',
    path: '/api/relay/agent/setup-balance',
    auth: 'anonymous',
    handler: localOnly('GET', async (_req, res) => {
      const balance = await availableBalance();
      if (balance === null) {
        return sendJson(res, 200, { ok: false, error: { message: '余额查询失败，请确认 CLI 凭证或稍后重试' } });
      }
      sendJson(res, 200, { ok: true, balance, currency: 'CNY' });
    }),
  });
}

export { registerAgentBillingRoutes };
