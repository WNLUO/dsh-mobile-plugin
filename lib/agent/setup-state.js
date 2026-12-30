// 本次改动：notice 不再只跟着「退回上一步」清——step 只要变了就清掉 notice/noticeAt，权限检查通过后继续往前走也带上旧的失败文案。
// 本次改动：反馈 7347:22093 —— 状态口白名单纳入 keyFiles（地域→密钥对/私钥路径映射，只存文件名不存密钥），与 keyFile 同档。
// 本次改动：反馈 5844 续 —— securityGroupOpen 已没有读写方，从状态口白名单里移除。
// 本次改动：弃购只回收本流程自建网络，createdVpcId / createdVSwitchId 纳入可写白名单。
'use strict';

/**
 * 2026-12-15：同机 agent 的一键搭建状态文件接口。
 *
 * 只存流程续接需要的非敏感字段：阶段、地域、实例 / 订单 / 镜像 ID、公网 IP、frp 端口，
 * 加上盯流程那个会话的 sessionId 与网页侧丢给 AI 的 notice（流程出错时页面写进来，AI 每步
 * 读状态就看见）。AccessKey、token、私钥、密码、验证码一律不落这里。宿主层匿名 + localOnly，
 * 和 agent 网络配置口同一档：本机回环可用，跨站和中转代转进不来。
 * 2026-12-15：实例创建时间字段随前端回写一起保留；写入先落同目录临时文件再改名。
 * 2026-12-16：交换机 ID 纳入可写白名单，手工建好交换机后可经状态口写回续跑，不再只靠直接改本机文件。
 * 2026-12-18：页面退回上一步时清掉 notice，旧步骤的失败/进度文案不会跟着人一起回去。
 * 2026-12-21：step 只要变了就清 notice——权限检查通过、页面继续往前走时，旧的「权限检查未通过」不留在状态里。
 */

const fs = require('node:fs');
const path = require('node:path');
const paths = require('../shared/paths.js');
const { dshHome } = paths;

const FIELDS = [
  'step', 'appStep', 'scope', 'billing', 'region', 'workspace', 'model',
  'instanceId', 'orderId', 'imageId', 'serverIp', 'frpPorts', 'bandwidth', 'term',
  'vpcId', 'vSwitchId', 'createdVpcId', 'createdVSwitchId', 'securityGroupId', 'allocationId', 'keyPairName', 'keyFile', 'keyFiles',
  'instanceCreatedAt',
  'sessionId', 'notice', 'noticeAt', 'done', 'lastDeviceCheck',
];

function stateFile() {
  return path.join(dshHome(), 'mobile-setup-state.json');
}

function readState() {
  let text;
  try {
    text = fs.readFileSync(stateFile(), 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return {};
    return { configError: `状态文件读取失败：${String(error?.message || error).slice(0, 300)}` };
  }
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (error) {
    const broken = { configError: `状态文件损坏：${String(error?.message || error).slice(0, 300)}` };
    writeState(broken);
    return broken;
  }
}

/** 同目录临时文件 + rename：写状态时掉电也不会留下半截 JSON。 */
function writeState(next) {
  const file = stateFile();
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 临时文件清不掉不影响主流程 */ }
    throw error;
  }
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
    handler: localOnly(['GET', 'POST'], async (req, res) => {
      if (req.method === 'GET') {
        sendJson(res, 200, { ok: true, state: readState() });
        return;
      }
      const body = await readJson(req);
      const unknown = Object.keys(body || {}).filter((key) => key !== 'updatedAt' && !FIELDS.includes(key));
      if (unknown.length) {
        return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: `不接受的字段：${unknown.join(', ')}` } });
      }
      try {
        const previous = readState();
        // pick 直接改同一份对象，先把旧步数拿出来，否则比较时已经是新值。
        const previousStep = Number(previous.step);
        const next = pick(previous, body || {});
        // notice 记的是「刚才那一步」的问题：人已经动了、页面也往前走了，留着只会让页面和盯流程
        // 的 AI 把旧文案当成现在卡住。step 只要变了就清；同一步的重复写入不动它。
        const nextStep = Number(next.step);
        if (Number.isFinite(previousStep) && Number.isFinite(nextStep) && nextStep !== previousStep) {
          delete next.notice;
          delete next.noticeAt;
        }
        writeState(next);
        sendJson(res, 200, { ok: true, state: next });
      } catch (error) {
        sendJson(res, 500, { ok: false, error: { code: 'write-failed', message: String(error?.message || error) } });
      }
    }),
  });
}

module.exports = { registerAgentSetupStateRoutes, FIELDS, stateFile, readState, writeState };
