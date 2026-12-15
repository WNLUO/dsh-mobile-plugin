'use strict';

/**
 * 2026-12-15：同机 agent 的一键搭建状态文件接口。
 *
 * 只存流程续接需要的非敏感字段：阶段、地域、实例 / 订单 / 镜像 ID、公网 IP、frp 端口，
 * 加上盯流程那个会话的 sessionId 与网页侧丢给 AI 的 notice（流程出错时页面写进来，AI 每步
 * 读状态就看见）。AccessKey、token、私钥、密码、验证码一律不落这里。宿主层匿名 + localOnly，
 * 和 agent 网络配置口同一档：本机回环可用，跨站和中转代转进不来。
 */

import fs from 'node:fs';
import path from 'node:path';
import paths from '../shared/paths.js';

const { dshHome } = paths;

const FIELDS = [
  'step', 'scope', 'billing', 'region', 'workspace', 'model',
  'instanceId', 'orderId', 'imageId', 'serverIp', 'frpPorts', 'bandwidth', 'term',
  'sessionId', 'notice', 'noticeAt', 'done',
];

function stateFile() {
  return path.join(dshHome(), 'mobile-setup-state.json');
}

function readState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeState(next) {
  fs.writeFileSync(stateFile(), `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
}

function pick(next, input) {
  for (const key of FIELDS) {
    if (Object.prototype.hasOwnProperty.call(input, key)) next[key] = input[key];
  }
  next.updatedAt = Date.now();
  return next;
}

function registerAgentSetupStateRoutes({ registerRoute, localOnly, readJson, sendJson }) {
  registerRoute({
    kind: 'exact',
    path: '/api/relay/agent/setup-state',
    auth: 'anonymous',
    handler: localOnly('GET', async (_req, res) => {
      sendJson(res, 200, { ok: true, state: readState() });
    }),
  });
  registerRoute({
    kind: 'exact',
    path: '/api/relay/agent/setup-state',
    auth: 'anonymous',
    handler: localOnly('POST', async (req, res) => {
      const body = await readJson(req);
      const unknown = Object.keys(body || {}).filter((key) => key !== 'updatedAt' && !FIELDS.includes(key));
      if (unknown.length) {
        return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: `不接受的字段：${unknown.join(', ')}` } });
      }
      try {
        const next = pick(readState(), body || {});
        writeState(next);
        sendJson(res, 200, { ok: true, state: next });
      } catch (error) {
        sendJson(res, 500, { ok: false, error: { code: 'write-failed', message: String(error?.message || error) } });
      }
    }),
  });
}

export { registerAgentSetupStateRoutes, FIELDS, stateFile, readState, writeState };
