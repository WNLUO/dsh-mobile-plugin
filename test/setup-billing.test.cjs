// 2026-12-23：OAuth 凭证失效信号归 invalid-credential，余额查询不再落 network 放行。
// 2026-12-17：凭证校验的错误分类回归守卫。
// 报告「本机没装 CLI」必须靠真的跑 aliyun version，不能拿业务报错里的 "not found" 猜——
// 否则「凭证无效」会被误报成没装 CLI，页面收到就卡在凭证第 6 张图不让走。
// 2026-12-18：补一键搭建的凭证预检——本机没写入 profile 时只给页面口径的人话，不直出 CLI 原始报错。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'agent', 'setup-billing.js'), 'utf8');

test('凭证无效的错误不再被 "not found" 误判成没装 CLI', async () => {
  const { classify } = await import('../lib/agent/setup-billing.js');
  // 这是实测本机 GetCallerIdentity 的真实报错：错误码 InvalidAccessKeyId，正文含 "not found"。
  const real = '{"message":"Specified access key is not found or invalid.","error_code":"InvalidAccessKeyId","status_code":404}';
  assert.equal(classify(real), 'invalid-credential');
  assert.equal(classify('InvalidAccessKeyId.NotFound: specified key does not exist'), 'invalid-credential');
  assert.equal(classify('SignatureDoesNotMatch'), 'invalid-credential');
});

test('裸 "not found" / "AccessKey" 不再触发 cli-missing 或无效凭证', async () => {
  const { classify } = await import('../lib/agent/setup-billing.js');
  // CLI 跑得起来，但业务命令报了某个资源/产品 not found：应落 network，交给后续提示，不能拦死。
  assert.equal(classify('product not found'), 'network');
  assert.equal(classify('the requested resource was not found'), 'network');
  // 只提 AccessKey 但没有明确无效错误码，不该判成无效凭证让人回去重填。
  assert.equal(classify('AccessKey config loaded'), 'network');
});

test('OAuth 凭证失效归 invalid-credential，不误伤网络抖动与缺权限', async () => {
  const { classify } = await import('../lib/agent/setup-billing.js');
  for (const detail of [
    '{"error":"invalid_grant","error_description":"refresh token expired"}',
    '{"recovery":{"action":"reauthenticate"},"message":"authorization expired"}',
    'RefreshToken 失效，请重新授权',
    'ERROR: invalid refresh token (not found)',
  ]) {
    assert.equal(classify(detail), 'invalid-credential', `${detail}：余额查询要提示回第 5 步重新授权`);
  }
  assert.equal(classify('getaddrinfo ENOTFOUND cdt.aliyuncs.com'), 'network', 'DNS 抖动不误伤');
  assert.equal(classify('timed out'), 'network', '超时不误伤');
  assert.equal(classify('product not found'), 'network', '普通资源 not found 不误伤');
  assert.equal(classify('Forbidden.RAM: user has no permission'), 'forbidden', '缺权限仍按 forbidden');
});

test('缺权限仍按 Forbidden 分类，排在无效凭证之后也不被吃掉', async () => {
  const { classify } = await import('../lib/agent/setup-billing.js');
  assert.equal(classify('Forbidden.RAM: user has no permission'), 'forbidden');
  assert.equal(classify('NoPermission: denied'), 'forbidden');
});

test('cli-missing 只由 CLI 跑不起来决定：进业务命令前先探 version', () => {
  assert.match(source, /function cliRunnable\(\)/, '要有单独探测 CLI 的函数');
  assert.match(source, /\['version'\]/, '探测要用 aliyun version');
  // 两个业务命令在开跑前都要先探一次，跑不起来直接回 cli-missing。
  const beforeIdentity = source.indexOf('async function callerIdentity');
  const beforeBalance = source.indexOf('async function availableBalance');
  const identityBody = source.slice(beforeIdentity, beforeBalance);
  const balanceBody = source.slice(beforeBalance, source.indexOf('function registerAgentBillingRoutes'));
  assert.match(identityBody, /if \(!\(await cliRunnable\(\)\)\) return \{ code: 'cli-missing' \}/);
  assert.match(balanceBody, /if \(!\(await cliRunnable\(\)\)\) return \{ code: 'cli-missing' \}/);
  // 失败归类里也要先探 CLI，再按错误码分。
  assert.match(source, /async function failureCode[\s\S]*?await cliRunnable\(\)[\s\S]*?return classify/);
  // classify 里不许再用裸 not found / ENOENT 判 cli-missing。
  assert.doesNotMatch(source, /if \([^\n]*ENOENT[^\n]*not found[^\n]*\) return 'cli-missing'/);
});

test('本机没写入阿里云凭证：预检给页面口径的人话，且不把原始报错或名字抛给用户', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-precheck-'));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-precheck-bin-'));
  const calls = path.join(home, 'aliyun-calls.log');
  const deployFile = path.join(home, 'mobile-deploy-state.json');
  const fakeCli = [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> "${calls}"`,
    'case "$1 $2" in',
    '  "version ")',
    '    exit 0',
    '    ;;',
    '  "configure list")',
    "    printf 'Profile    | Credential | Valid   | Region | Language\\n'",
    "    printf 'default    |            | Invalid |        | en\\n'",
    '    exit 0',
    '    ;;',
    '  "ecs DescribeAvailableResource")',
    '    printf \'{"error_code":"unknown profile","message":"unknown profile: 用户自填的名字"}\\n\' >&2',
    '    exit 1',
    '    ;;',
    'esac',
    "printf '{}\\n'",
    '',
  ].join('\n');
  const fakePath = path.join(bin, 'aliyun');
  fs.writeFileSync(fakePath, fakeCli);
  fs.chmodSync(fakePath, 0o755);
  fs.writeFileSync(deployFile, JSON.stringify({
    status: 'idle', step: 6, generation: 0, error: '', notice: '', updatedAt: Date.now(),
    steps: ['precheck', 'image', 'instance', 'network', 'frps', 'writeback']
      .map((id) => ({ id, label: id, status: 'pending' })),
  }));

  const oldHome = process.env.DSH_HOME;
  const oldPath = process.env.PATH;
  process.env.DSH_HOME = home;
  process.env.PATH = `${bin}${path.delimiter}${oldPath || ''}`;
  try {
    const deploy = await import('../lib/agent/setup-deploy.js');
    await deploy.runNext();

    const after = JSON.parse(fs.readFileSync(deployFile, 'utf8'));
    assert.equal(after.status, 'error');
    assert.match(after.error, /还没写入阿里云凭证/, '缺凭证要给一句人话');
    assert.match(after.notice, /页面上完成/, '要告诉用户回页面完成填写');
    assert.doesNotMatch(after.error, /unknown profile|用户自填|opc-test/, '不能把 CLI 原始报错或用户填的名字抛出来');
    assert.doesNotMatch(after.notice, /unknown profile|用户自填|opc-test/);
    assert.doesNotMatch(fs.readFileSync(calls, 'utf8'), /DescribeAvailableResource/,
      '凭证预检应在业务请求之前拦下，不是等报错再改写');
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome;
    process.env.PATH = oldPath;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(bin, { recursive: true, force: true });
  }
});

/**
 * 按量付费的余额门槛收在预检：已知余额不足就停在这一步，后续任何建资源的命令都不发；
 * 查不到余额（网络 / 解析失败）仍放行，交给真实的建机器请求去判。
 */
function precheckWorkspace(balanceCommand) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-balance-'));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-balance-bin-'));
  const calls = path.join(home, 'aliyun-calls.log');
  const fakeCli = [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> "${calls}"`,
    'case "$1 $2" in',
    '  "version ")',
    '    exit 0',
    '    ;;',
    '  "configure list")',
    "    printf 'Profile    | Credential | Valid   | Region | Language\\n'",
    "    printf 'opc-test   | AK         | Valid   |        | en\\n'",
    '    exit 0',
    '    ;;',
    '  "BssOpenApi QueryAccountBalance")',
    balanceCommand,
    '    ;;',
    '  "ecs DescribeAvailableResource")',
    "    printf '{}\\n'",
    '    exit 0',
    '    ;;',
    'esac',
    "printf '{}\\n'",
    '',
  ].join('\n');
  const fakePath = path.join(bin, 'aliyun');
  fs.writeFileSync(fakePath, fakeCli);
  fs.chmodSync(fakePath, 0o755);
  fs.writeFileSync(path.join(home, 'mobile-deploy-state.json'), JSON.stringify({
    status: 'idle', step: 0, generation: 0, error: '', notice: '', updatedAt: Date.now(),
    steps: ['precheck', 'image', 'instance', 'network', 'frps', 'writeback']
      .map((id) => ({ id, label: id, status: 'pending' })),
  }));
  fs.writeFileSync(path.join(home, 'mobile-setup-state.json'), JSON.stringify({
    step: 8, billing: 'payg', region: 'cn-chengdu', updatedAt: Date.now(),
  }));
  return { home, bin, calls };
}

async function runPrecheckWith(balanceCommand) {
  const workspace = precheckWorkspace(balanceCommand);
  const oldHome = process.env.DSH_HOME;
  const oldPath = process.env.PATH;
  process.env.DSH_HOME = workspace.home;
  process.env.PATH = `${workspace.bin}${path.delimiter}${oldPath || ''}`;
  try {
    const deploy = await import('../lib/agent/setup-deploy.js');
    const after = await deploy.runNext();
    return {
      after,
      calls: fs.readFileSync(workspace.calls, 'utf8'),
      setup: JSON.parse(fs.readFileSync(path.join(workspace.home, 'mobile-setup-state.json'), 'utf8')),
    };
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = oldHome;
    process.env.PATH = oldPath;
    fs.rmSync(workspace.home, { recursive: true, force: true });
    fs.rmSync(workspace.bin, { recursive: true, force: true });
  }
}

test('按量付费余额已知不足：预检直接失败，不建任何资源', async () => {
  const { after, calls, setup } = await runPrecheckWith("printf '{\"Data\":{\"AvailableAmount\":\"40.00\"}}\\n'\nexit 0");
  assert.equal(after.status, 'error');
  assert.match(after.error, /可用余额不低于 100 元/, '要用现成的余额不足文案');
  assert.equal(after.steps[0].status, 'error', '停在校验参数与库存这一步');
  assert.ok(calls.includes('BssOpenApi QueryAccountBalance'), '预检先查余额');
  assert.match(calls, /BssOpenApi QueryAccountBalance --region cn-hangzhou/, '余额是账号级数据，必须固定计费地域查');
  assert.doesNotMatch(calls, /DescribeAvailableResource|RunInstances|AllocateEipAddress/, '余额不足时后续建资源命令一条都不许发');
  assert.equal(setup.instanceId, undefined, '没有实例');
  assert.equal(setup.serverIp, undefined, '没有公网地址');
});

test('按量付费余额查不到：仍放行预检，不拿网络抖动当余额不足', async () => {
  const { after, calls } = await runPrecheckWith(
    "printf '{\"error_code\":\"InternalError\",\"message\":\"service temporarily unavailable\"}\\n' >&2; exit 1",
  );
  assert.equal(after.status, 'idle', '查不到余额不该把预检判成失败');
  assert.equal(after.steps[0].status, 'done', '预检照常跑完');
  assert.match(calls, /DescribeAvailableResource/, '放行后继续查库存');
});
