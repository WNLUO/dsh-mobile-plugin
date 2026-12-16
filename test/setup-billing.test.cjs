// 2026-12-17：凭证校验的错误分类回归守卫。
// 报告「本机没装 CLI」必须靠真的跑 aliyun version，不能拿业务报错里的 "not found" 猜——
// 否则「凭证无效」会被误报成没装 CLI，页面收到就卡在凭证第 6 张图不让走。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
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
