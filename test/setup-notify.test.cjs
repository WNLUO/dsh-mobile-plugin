// 2026-12-15：一键搭建同一失败的状态字样变化不得换 requestId，否则宿主去重失效、重复打扰。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PAGE_ERROR = '第八步自动化更新（已完成 2/6 步，状态 error）：第 3 步「创建云服务器」失败：订单状态 invalid，付款未完成。详情里的 IP / 订单号只用于修复，不要复述进对话或反馈。';
const PAGE_RUNNING = PAGE_ERROR.replace('状态 error', '状态 running');
const PAGE_OTHER_ERROR = PAGE_ERROR.replace('订单状态 invalid', '订单状态 expired');
const PAGE_OTHER_STEP = PAGE_ERROR.replace('第 3 步「创建云服务器」', '第 4 步「绑定公网 IP 与端口」');
const PAGE_STUCK = '第八步自动化卡住（已完成 2/6 步，状态 error），请看一眼。';
const PAGE_STUCK_RUNNING = PAGE_STUCK.replace('状态 error', '状态 running');
const MANUAL = '请 AI 看一下第八步：当前状态 error，2/6 步完成。第 3 步「创建云服务器」失败：镜像 sha512 校验失败';
const MANUAL_RUNNING = MANUAL.replace('当前状态 error', '当前状态 running');

async function ids() {
  const { noticeRequestId: notifyId } = await import('../lib/agent/setup-notify.js');
  const { noticeRequestId: deployId } = await import('../lib/agent/setup-deploy.js');
  return { notifyId, deployId };
}

test('同一段失败的状态字样 error→running 不换 requestId，宿主按 requestId 只投递一次', async () => {
  const { notifyId, deployId } = await ids();
  assert.equal(notifyId(PAGE_RUNNING), notifyId(PAGE_ERROR));
  assert.equal(deployId(PAGE_RUNNING), deployId(PAGE_ERROR));
  const seen = new Set([
    notifyId(PAGE_ERROR), deployId(PAGE_ERROR),
    notifyId(PAGE_RUNNING), deployId(PAGE_RUNNING),
  ]);
  assert.equal(seen.size, 1, '页面补发与兜底口补发必须共用一个去重键');
});

test('卡住与手动呼救模板也不因状态字样变化换 requestId，两个通知口一致', async () => {
  const { notifyId, deployId } = await ids();
  for (const [before, after] of [[PAGE_STUCK, PAGE_STUCK_RUNNING], [MANUAL, MANUAL_RUNNING]]) {
    assert.equal(notifyId(after), notifyId(before));
    assert.equal(deployId(after), deployId(before));
  }
});

test('不同错误、不同步骤仍各有 requestId，状态归一不会把它们误合并', async () => {
  const { notifyId, deployId } = await ids();
  const otherIds = [
    notifyId(PAGE_OTHER_ERROR), deployId(PAGE_OTHER_ERROR),
    notifyId(PAGE_OTHER_STEP), deployId(PAGE_OTHER_STEP),
  ];
  const baseIds = [notifyId(PAGE_ERROR), deployId(PAGE_ERROR)];
  assert.equal(new Set([...baseIds, ...otherIds]).size, 3, '同一脚本步的两种错误、同错误的两个步骤都要分别通知（两个通知口共用同一键）');
});

test('页面重试时正文固定取 state.notice，不以 error→notice 切换制造新错误正文', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'React', 'src', 'components', 'AISetupPage.tsx'), 'utf8');
  assert.match(page, /const detail = deployState\.notice \|\| deployState\.error/);
  assert.doesNotMatch(page, /\$\{deployState\.error \|\| deployState\.notice\}/);
});
