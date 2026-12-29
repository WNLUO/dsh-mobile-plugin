// 本次改动：反馈 7763:23095 —— 放弃购买后后端自动续跑入口（空 body POST / runNext / 付款复核）必须停在放弃态，不再重建订单或推进步骤。
// 本次改动：反馈 8795:25798 —— 放弃购买后切到按量付费仍显示「已放弃购买」与「重新下单」，两种计费共用同一入口且点完能解除放弃态。
// 假体写法照抄仓内用例：临时 DSH_HOME + 状态文件见 setup-deploy-heartbeat.test.cjs，
// 真命令经 PATH 查找见 git-api.test.cjs；这里在 PATH 前放一个假 aliyun 顶掉真 CLI（同 order-invalid.test.cjs）。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const STEP_IDS = ['precheck', 'image', 'instance', 'network', 'frps', 'writeback'];

function mount(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-abandoned-'));
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-abandoned-bin-'));
  const calls = path.join(home, 'aliyun-calls.log');
  const previousHome = process.env.DSH_HOME;
  const previousPath = process.env.PATH;
  process.env.DSH_HOME = home;
  process.env.FAKE_PAYMENT_STATUS = 'Paid';
  const fakeCli = [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> "${calls}"`,
    'case "$1 $2" in',
    '  "bssopenapi QueryOrders")',
    '    printf \'{"Data":{"OrderList":{"Order":[{"ProductCode":"ecs","OrderId":"order-1","PaymentStatus":"%s","CreateTime":"2026-12-15T10:00:00Z"}]}}}\' "${FAKE_PAYMENT_STATUS:-Unpaid}"',
    '    ;;',
    '  "ecs DescribeImages")',
    "    printf '{\"Images\":{\"Image\":[{\"Status\":\"Available\"}]}}'",
    '    ;;',
    '  "ecs DescribeInstances")',
    "    printf '{}'",
    '    ;;',
    '  "ecs RunInstances")',
    "    printf '{\"InstanceIdSets\":{\"InstanceIdSet\":[\"i-fresh-1\"]}}'",
    '    ;;',
    '  "vpc DescribeVpcs")',
    "    printf '{\"Vpcs\":{\"Vpc\":[{\"VpcId\":\"vpc-1\"}]}}'",
    '    ;;',
    '  "vpc DescribeVSwitches")',
    "    printf '{\"VSwitches\":{\"VSwitch\":[{\"VSwitchId\":\"vsw-1\"}]}}'",
    '    ;;',
    '  "ecs CreateKeyPair")',
    "    printf '{\"PrivateKeyBody\":\"-----BEGIN PRIVATE KEY-----\\nfixture\\n-----END PRIVATE KEY-----\\n\"}'",
    '    ;;',
    '  "ecs CreateSecurityGroup")',
    "    printf '{\"SecurityGroupId\":\"sg-1\"}'",
    '    ;;',
    '  *)',
    "    printf '{}'",
    '    ;;',
    'esac',
    '',
  ].join('\n');
  const cli = path.join(bin, 'aliyun');
  fs.writeFileSync(cli, fakeCli);
  fs.chmodSync(cli, 0o755);
  process.env.PATH = `${bin}${path.delimiter}${previousPath || ''}`;
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    delete process.env.FAKE_PAYMENT_STATUS;
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(bin, { recursive: true, force: true });
  });
  const setupFile = path.join(home, 'mobile-setup-state.json');
  const deployFile = path.join(home, 'mobile-deploy-state.json');
  return {
    home, setupFile, deployFile,
    setup: () => JSON.parse(fs.readFileSync(setupFile, 'utf8')),
    deploy: () => JSON.parse(fs.readFileSync(deployFile, 'utf8')),
    calls: () => fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8') : '',
    writeSetup(extra = {}) {
      fs.writeFileSync(setupFile, JSON.stringify({
        step: 7, region: 'cn-chengdu', deployRegion: 'cn-chengdu',
        billing: 'subscription', done: false,
        imageId: 'm-1', keyPairName: 'kp-1', vSwitchId: 'vsw-1',
        securityGroupId: 'sg-1', instanceId: 'i-dead', orderId: 'order-1',
        ...extra,
      }));
    },
    writeDeploy(extra = {}) {
      fs.writeFileSync(deployFile, JSON.stringify({
        status: 'idle', step: 0,
        steps: STEP_IDS.map((id, index) => ({
          id, label: id, status: index === 0 ? 'done' : 'pending',
        })),
        error: '', notice: '', updatedAt: Date.now(), generation: 7,
        ...extra,
      }));
    },
  };
}

function mountRoutes(mod) {
  let handler = null;
  let sent = null;
  mod.registerAgentDeployRoutes({
    registerRoute: (entry) => { handler = entry.handler; },
    localOnly: (_methods, fn) => fn,
    sendJson: (_res, status, payload) => { sent = { status, payload }; },
    ctx: {},
  });
  return {
    post: async (body) => {
      sent = null;
      await handler({ method: 'POST', body }, {});
      return sent;
    },
  };
}

async function resetWhenIdle(mod) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    try { mod.resetState(); return; } catch (err) {
      if (!/有步骤正在执行/.test(String(err && err.message))) throw err;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  mod.resetState();
}

test('空 body POST 撞上放弃标记：停在放弃态，不重新下单也不推进步骤', async (t) => {
  const fixture = mount(t);
  fixture.writeSetup({ abandoned: true });
  fixture.writeDeploy();
  const before = fixture.deploy();
  const mod = await import('../lib/agent/setup-deploy.js');
  const { post } = mountRoutes(mod);

  const res = await post({});

  assert.equal(res.status, 200);
  assert.equal(res.payload.ok, true);
  assert.equal(res.payload.state.abandoned, true, '返回放弃态');
  assert.equal(res.payload.state.status, 'idle');
  assert.equal(res.payload.state.generation, before.generation, '代次不因续跑变化');
  assert.deepEqual(res.payload.state.steps, before.steps, '一步也不推进');
  assert.equal(fixture.calls(), '', '不能发任何云命令，尤其不能重建订单');
  assert.deepEqual(fixture.deploy(), before, '部署状态不被改写');
  mod.resetState();
});

test('runNext 撞上放弃标记：不启动步骤、不写 running', async (t) => {
  const fixture = mount(t);
  fixture.writeSetup({ abandoned: true });
  fixture.writeDeploy();
  const before = fixture.deploy();
  const mod = await import('../lib/agent/setup-deploy.js');

  const after = await mod.runNext();

  assert.equal(after.abandoned, true);
  assert.equal(after.status, 'idle');
  assert.deepEqual(after.steps, before.steps);
  assert.equal(fixture.calls(), '', '不能进入实例步骤或下单');
  assert.deepEqual(fixture.deploy(), before);
  mod.resetState();
});

test('付款复核撞上放弃标记：即使云端已付也不查单、不触发自动续跑', async (t) => {
  const fixture = mount(t);
  fixture.writeSetup({ abandoned: true, orderChargeType: 'PrePaid', orderRegion: 'cn-chengdu' });
  fixture.writeDeploy({ status: 'awaiting-payment', step: 2 });
  const before = fixture.deploy();
  const mod = await import('../lib/agent/setup-deploy.js');

  const after = await mod.resumeAfterPayment();

  assert.equal(after.abandoned, true, '返回放弃态');
  assert.match(after.notice, /已放弃购买/, '带出放弃提示');
  assert.deepEqual(after.steps, before.steps, '步骤不推进');
  assert.equal(fixture.calls(), '', '连 QueryOrders 都不该发，更不能续跑下单');
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(fixture.calls(), '', '不能有异步 driveToCompletion 在背后下单');
  assert.deepEqual(fixture.deploy(), before);
  mod.resetState();
});

test('放弃后页面显式「重新下单」仍能解除标记并进入下单', async (t) => {
  const fixture = mount(t);
  fixture.writeSetup({ abandoned: true });
  fixture.writeDeploy();
  const mod = await import('../lib/agent/setup-deploy.js');
  const { post } = mountRoutes(mod);

  const res = await post({ action: 'order', explicit: true });

  assert.equal(res.status, 200);
  assert.equal(fixture.setup().abandoned, undefined, '显式下单解除放弃标记');
  assert.equal(res.payload.state.abandoned, false);
  assert.ok(fixture.calls().includes('ecs DescribeImages'), '解除后照常往镜像步骤推进');
  await resetWhenIdle(mod);
});

test('非 abandoned 的付款复核仍照常查单，不受新守卫影响', async (t) => {
  const fixture = mount(t);
  process.env.FAKE_PAYMENT_STATUS = 'Unpaid';
  fixture.writeSetup({ orderChargeType: 'PrePaid', orderRegion: 'cn-chengdu' });
  fixture.writeDeploy({ status: 'awaiting-payment', step: 2 });
  const mod = await import('../lib/agent/setup-deploy.js');

  const after = await mod.resumeAfterPayment();

  assert.equal(after.status, 'awaiting-payment', '未付款仍停在等付款');
  assert.ok(fixture.calls().includes('bssopenapi QueryOrders'), '仍要查单');
  mod.resetState();
});

test('非 abandoned 的空 body 续跑仍照常推进步骤，不受新守卫影响', async (t) => {
  const fixture = mount(t);
  fixture.writeSetup();
  fixture.writeDeploy();
  const mod = await import('../lib/agent/setup-deploy.js');
  const { post } = mountRoutes(mod);

  const res = await post({});

  assert.equal(res.status, 200);
  assert.notEqual(res.payload.state.status, 'running', '续跑应跑到停止态');
  assert.equal(res.payload.state.steps.find((s) => s.id === 'image').status, 'done', '镜像步骤照常推进');
  assert.ok(fixture.calls().includes('ecs DescribeImages'), '仍要查镜像状态');
  await resetWhenIdle(mod);
});

test('包年包月放弃后切到按量：页面仍显示放弃态与「重新下单」，且显式下单解除标记', async (t) => {
  const fixture = mount(t);
  fixture.writeSetup({ billing: 'subscription', abandoned: true });
  fixture.writeDeploy({ abandoned: true, notice: '已放弃购买：未支付订单与本轮临时资源已清理，自动下单已停止。' });
  const mod = await import('../lib/agent/setup-deploy.js');
  const { post } = mountRoutes(mod);

  const abandoned = await post({});

  assert.equal(abandoned.payload.state.abandoned, true, '切计费前后端仍在放弃态');
  assert.equal(fixture.calls(), '', '放弃态不能被自动续跑拉起');

  fixture.writeSetup({ billing: 'payg', abandoned: true });
  const page = fs.readFileSync(path.join(__dirname, '..', 'React', 'src', 'components', 'AISetupPage.tsx'), 'utf8');
  const step7 = page.slice(page.indexOf('{state.step === 7 && ('), page.indexOf('{state.step === 8 && ('));
  const branchStart = step7.indexOf(") : state.billing === 'five-years' ? (");
  assert.ok(branchStart > 0, '放弃块必须位于计费分支之前，与包年包月/按量共用同一入口');
  const abandonedBlock = step7.slice(step7.indexOf('{abandoned ? ('), branchStart);
  assert.match(abandonedBlock, /已放弃购买/, '放弃态在计费分支之外展示，切按量也看得见');
  assert.match(abandonedBlock, /\{deployState\?\.notice \|\| '自动下单已停止，本轮云侧临时资源已清理。'\}/, '沿用原 notice 与兜底文案');
  assert.match(abandonedBlock, /onClick=\{retryOrder\} disabled=\{orderRunning\}>重新下单</, '沿用原「重新下单」按钮与禁用条件');
  assert.match(abandonedBlock, /rounded-lg border border-border p-4 text-sm/, '沿用原容器与按钮样式类名');
  assert.equal((step7.match(/已放弃购买/g) || []).length, 1, '两种计费共用一份放弃块，不重复 JSX');
  const retryOrder = page.slice(page.indexOf('const retryOrder'), page.indexOf('/** 用户主动放弃购买'));
  assert.match(retryOrder, /setAbandoned\(false\)/, '重新下单先清本地放弃标记');
  assert.match(retryOrder, /setDeployState\(\(prev\) => prev && prev\.abandoned \? \{ \.\.\.prev, abandoned: false, notice: '' \} : prev\)/,
    '同步清掉部署状态里的放弃标记与旧 notice，避免轮询把放弃态弹回来');
  assert.match(retryOrder, /void startOrder\(\)/, '重新下单走显式下单口');

  const resumed = await post({ action: 'order', explicit: true });

  assert.equal(resumed.status, 200);
  assert.equal(fixture.setup().abandoned, undefined, '按量下显式「重新下单」解除后端放弃标记');
  assert.equal(resumed.payload.state.abandoned, false);
  await resetWhenIdle(mod);
});

test('非放弃态按量分支保持原余额检查，不显示放弃块', async (t) => {
  const fixture = mount(t);
  fixture.writeSetup({ billing: 'payg' });
  fixture.writeDeploy();
  const page = fs.readFileSync(path.join(__dirname, '..', 'React', 'src', 'components', 'AISetupPage.tsx'), 'utf8');
  const step7 = page.slice(page.indexOf('{state.step === 7 && ('), page.indexOf('{state.step === 8 && ('));
  const branchStart = step7.indexOf(") : state.billing === 'five-years' ? (");
  assert.ok(branchStart > 0, '放弃块必须位于计费分支之前');
  const abandonedBlock = step7.slice(step7.indexOf('{abandoned ? ('), branchStart);
  const paygCheck = step7.slice(step7.indexOf('{!balanceChecked ? ('));
  assert.match(paygCheck, /正在检查账户余额…/, '非放弃态按量仍先查余额');
  assert.match(paygCheck, /余额充足（\{balance\} 元），可以继续了。/, '余额充足文案与入口不变');
  assert.doesNotMatch(paygCheck, /已放弃购买|onClick=\{retryOrder\}/, '非放弃态按量不误显放弃块');
  assert.match(abandonedBlock, /^\{abandoned \? \(/, '仅 abandoned 为真才渲染放弃块');
  assert.equal(fixture.setup().abandoned, undefined);
});
