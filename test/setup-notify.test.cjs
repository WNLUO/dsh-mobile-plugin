// 本次改动：反馈 5762:17391 —— runNext 收尾返回落盘后的最新快照（成功 idle/done、失败 error），空 body 的 POST 才能一路推到停，补回归守卫。
// 本次改动：反馈 5740:17311 —— 长步骤心跳与全部完成的进度通知不占 setup 的 notice 格，补回归守卫。
// 2026-12-15：一键搭建同一失败的状态字样变化不得换 requestId，否则宿主去重失效、重复打扰。
// 2026-12-18：进度通知不占 setup 的 notice 格；真失败仍然写，避免退回上一步后旧文案留在那一格。
// 2026-12-19：六步全 done 的成功收尾要清掉 setup 里上一轮失败留下的 notice/noticeAt，done 不再带失败文案。
// 2026-12-20：续跑进入 running 时也要清掉上一轮的 notice/noticeAt 与去重标记，running 期间不再露出旧失败文案。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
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

async function mountDeploy(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-progress-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  });
  let handler = null;
  let body = {};
  let sent = null;
  const { registerAgentDeployRoutes } = await import('../lib/agent/setup-deploy.js');
  registerAgentDeployRoutes({
    registerRoute: (entry) => { handler = entry.handler; },
    localOnly: (_methods, fn) => fn,
    sendJson: (_res, status, payload) => { sent = { status, payload }; },
    ctx: {},
  });
  const setup = () => {
    try { return JSON.parse(fs.readFileSync(path.join(home, 'mobile-setup-state.json'), 'utf8')); }
    catch (error) {
      if (error && error.code === 'ENOENT') return {};
      throw error;
    }
  };
  return {
    post: async (next) => {
      body = next;
      sent = null;
      // 协议 v2 已解好信封的那条路径：路由直接读 req.body，不再碰请求流。
      await handler({ method: 'POST', body }, {});
      return sent;
    },
    setup,
  };
}

test('进度通知只发消息，不写 setup 的 notice 格（那一格只留给失败原因）', async (t) => {
  const { post, setup } = await mountDeploy(t);
  fs.writeFileSync(path.join(process.env.DSH_HOME, 'mobile-setup-state.json'), JSON.stringify({ step: 7 }));
  const res = await post({ action: 'progress', step: 7, label: '付款或充值' });
  assert.equal(res.status, 200);
  assert.equal(setup().notice, undefined, '进度不能占失败通知那一格');
  assert.equal(setup().noticeAt, undefined, '进度不能写 noticeAt');
});

test('长步骤心跳与全部完成的进度通知同样不写 setup 的 notice 格（反馈 5740）', async (t) => {
  const { setup } = await mountDeploy(t);
  const mod = await import('../lib/agent/setup-deploy.js');
  fs.writeFileSync(path.join(process.env.DSH_HOME, 'mobile-setup-state.json'), JSON.stringify({ step: 8, sessionId: 's-1' }));
  // 长步骤跑满 5 分钟后发的就是这一条；只有 persist:false，正常进度才不进失败通道。
  const longStep = '第八步第 2 步「准备系统镜像」仍在执行，已等待约 6 分钟。这是长步骤的正常耗时，进度还在走，暂时不用你动手；若心跳中断会自动退回重跑，失败会另外通知你。';
  await mod.notifyAI(longStep, { persist: false });
  assert.equal(setup().notice, undefined, '长步骤进度不能占失败通知那一格');
  assert.equal(setup().noticeAt, undefined, '长步骤进度不能写 noticeAt');

  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy.js'), 'utf8');
  const heartbeat = source.slice(source.indexOf('const heartbeat = setInterval'), source.indexOf('}, HEARTBEAT_INTERVAL_MS);'));
  assert.match(heartbeat, /notifyAI\([\s\S]*?persist: false/, '长步骤心跳必须 persist:false，不能落 setup.notice');
  assert.match(source, /void notifyAI\('第八步全部步骤已完成。', \{ persist: false \}\)/, '全部完成是进度，也不能落 setup.notice');
});

test('真失败仍写 setup 的 notice 格，退回上一步的清理不会把失败原因一起丢掉', async (t) => {
  const { post, setup } = await mountDeploy(t);
  const notice = '第 3 步「创建云服务器」失败：镜像 sha512 校验失败';
  const res = await post({ action: 'notify', notice, manual: true });
  assert.equal(res.status, 200);
  assert.equal(setup().notice, notice, '失败原因必须落盘给 AI 读');
});

test('六步全 done 的成功收尾清掉失败留下的 setup notice/noticeAt，done 与其余字段保留', async (t) => {
  await mountDeploy(t);
  const mod = await import('../lib/agent/setup-deploy.js');
  const home = process.env.DSH_HOME;
  fs.writeFileSync(path.join(home, 'mobile-setup-state.json'), JSON.stringify({
    step: 8, region: 'cn-chengdu', billing: 'subscription', serverIp: '1.2.3.4',
    notice: '写回 fetch failed', noticeAt: 1700000000000,
  }));
  fs.writeFileSync(path.join(home, 'mobile-deploy-state.json'), JSON.stringify({
    status: 'idle', step: 5,
    steps: mod.STEPS.map((s) => ({ id: s.id, label: s.label, status: 'done' })),
    error: '', notice: '', updatedAt: Date.now(), generation: 1,
  }));

  await mod.runNext();

  const saved = JSON.parse(fs.readFileSync(path.join(home, 'mobile-setup-state.json'), 'utf8'));
  assert.equal(saved.done, true, '成功收尾必须置 done');
  assert.equal(saved.notice, undefined, '失败文案不能留在 done 状态里');
  assert.equal(saved.noticeAt, undefined);
  assert.equal(saved.serverIp, '1.2.3.4', '其余字段照旧保留');
  assert.equal(saved.region, 'cn-chengdu');
});

test('续跑进入 running 时清掉上一轮失败留下的 notice/noticeAt 与去重标记', async (t) => {
  await mountDeploy(t);
  const mod = await import('../lib/agent/setup-deploy.js');
  const home = process.env.DSH_HOME;
  const oldNotice = '第 2 步「导入镜像」失败：OSS 403 AccessDenied';
  fs.writeFileSync(path.join(home, 'mobile-setup-state.json'), JSON.stringify({
    step: 8, region: 'cn-chengdu', notice: oldNotice, noticeAt: 1700000000000,
  }));
  fs.writeFileSync(path.join(home, 'mobile-deploy-state.json'), JSON.stringify({
    status: 'error', step: 1, error: 'OSS 403 AccessDenied', notice: oldNotice,
    lastNotifiedNotice: oldNotice, updatedAt: Date.now(), generation: 1,
    steps: mod.STEPS.map((s) => ({ id: s.id, label: s.label, status: 'pending' })),
  }));
  // 用一份必然失败的假 CLI：预检同步抛错，续跑会先落 running，再在 catch 里写新的失败原因。
  const cliDir = path.join(home, 'tools', 'aliyun');
  fs.mkdirSync(cliDir, { recursive: true });
  const cli = path.join(cliDir, process.platform === 'win32' ? 'aliyun.exe' : 'aliyun');
  fs.writeFileSync(cli, '#!/bin/sh\nexit 1\n');
  fs.chmodSync(cli, 0o755);

  const running = mod.runNext();
  const deploy = JSON.parse(fs.readFileSync(path.join(home, 'mobile-deploy-state.json'), 'utf8'));
  const setup = JSON.parse(fs.readFileSync(path.join(home, 'mobile-setup-state.json'), 'utf8'));
  assert.equal(deploy.status, 'running', '续跑应已落 running');
  assert.equal(deploy.notice, undefined, 'running 不能被上一轮失败文案占着');
  assert.equal(deploy.lastNotifiedNotice, undefined, '通知去重标记要跟新一步一起清掉');
  assert.equal(setup.notice, undefined, 'AI 读到的 setup 状态也不能留着旧失败文案');
  assert.equal(setup.noticeAt, undefined);
  await running;
  const failed = JSON.parse(fs.readFileSync(path.join(home, 'mobile-deploy-state.json'), 'utf8'));
  assert.equal(failed.status, 'error', '新一步的真实失败照常写进 error');
  assert.ok(!JSON.stringify(failed).includes(oldNotice), '旧失败文案不得残留');
  assert.ok(!JSON.stringify(JSON.parse(fs.readFileSync(path.join(home, 'mobile-setup-state.json'), 'utf8'))).includes(oldNotice), '旧失败文案不得留在 setup 状态');
});

/** 假 CLI：version / configure list 成功，其余发一条合法 JSON；失败版一律 exit 1。 */
function writeFakeCli(home, { succeeds }) {
  const cliDir = path.join(home, 'tools', 'aliyun');
  fs.mkdirSync(cliDir, { recursive: true });
  const cli = path.join(cliDir, process.platform === 'win32' ? 'aliyun.exe' : 'aliyun');
  fs.writeFileSync(cli, succeeds
    ? [
      '#!/bin/sh',
      'if [ "$1" = "version" ]; then exit 0; fi',
      'if [ "$1" = "configure" ] && [ "$2" = "list" ]; then echo "opc-test | LTAI5tFake | AK"; exit 0; fi',
      'echo "{}"',
      'exit 0',
    ].join('\n')
    : '#!/bin/sh\nexit 1\n');
  fs.chmodSync(cli, 0o755);
}

test('续跑成功后 runNext 返回落盘后的 idle 快照，空 body 的 POST 才能接着推下一步（反馈 5762）', async (t) => {
  await mountDeploy(t);
  const mod = await import('../lib/agent/setup-deploy.js');
  const home = process.env.DSH_HOME;
  fs.writeFileSync(path.join(home, 'mobile-setup-state.json'), JSON.stringify({ step: 8, region: 'cn-chengdu' }));
  fs.writeFileSync(path.join(home, 'mobile-deploy-state.json'), JSON.stringify({
    status: 'idle', step: 0, error: '', notice: '', updatedAt: Date.now(), generation: 1,
    steps: mod.STEPS.map((s) => ({ id: s.id, label: s.label, status: 'pending' })),
  }));
  writeFakeCli(home, { succeeds: true });

  // 只有一步的假 CLI 能跑通：预检成功后状态落 idle，driveToCompletion 才会继续推下一步。
  const res = await mod.runNext();
  assert.equal(res.status, 'idle', '续跑返回的快照必须是落盘后的 idle，不能还是开跑时的 running');
  assert.equal(res.steps[0].status, 'done');
  const saved = JSON.parse(fs.readFileSync(path.join(home, 'mobile-deploy-state.json'), 'utf8'));
  assert.equal(saved.status, 'idle');
  assert.equal(saved.steps[0].status, 'done');
});

test('续跑失败后 runNext 返回 error 快照，而不是开跑时的 running（反馈 5762）', async (t) => {
  await mountDeploy(t);
  const mod = await import('../lib/agent/setup-deploy.js');
  const home = process.env.DSH_HOME;
  fs.writeFileSync(path.join(home, 'mobile-setup-state.json'), JSON.stringify({ step: 8, region: 'cn-chengdu' }));
  fs.writeFileSync(path.join(home, 'mobile-deploy-state.json'), JSON.stringify({
    status: 'idle', step: 0, error: '', notice: '', updatedAt: Date.now(), generation: 1,
    steps: mod.STEPS.map((s) => ({ id: s.id, label: s.label, status: 'pending' })),
  }));
  writeFakeCli(home, { succeeds: false });

  const res = await mod.runNext();
  assert.equal(res.status, 'error', '失败后返回的快照必须是 error，不能是开跑时的 running');
  assert.match(res.error, /阿里云 CLI/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'mobile-deploy-state.json'), 'utf8')).status, 'error');
});
