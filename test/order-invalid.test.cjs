// 本次改动：反馈 5820 —— 付款超时文案改为指向账单页并明说重试会重新下单，测试假体与断言同步。
// 本次改动：补海外地域回归——资源地域为 ap-southeast-1 时，账单查单仍走 cn-hangzhou，ECS 查询仍用资源地域。
// 2026-12-15：订单取消/失效后重试不能复用已取消实例；正常待付款不受影响。
// 假体写法照抄仓内用例：临时 DSH_HOME + 状态文件见 setup-deploy-heartbeat.test.cjs，
// 真命令经 PATH 查找见 git-api.test.cjs；这里在 PATH 前放一个假 aliyun 顶掉真 CLI。
// 2026-12-16：等付款超时保留订单与实例 ID（用户可能已经付款，清掉就对不上那台机器），
// 补「重进时先核实、确认真没有机器才清并重新下单」的回归守卫。
// 2026-12-18：补时间窗回归——老订单超出默认 1 小时窗口也要能判成已付，缺实例创建时间时保持旧行为。
// 2026-12-18：重进实例步骤先向云端核实，连续几次查不到才清 ID 重新下单；机器还在就报清楚、不重复下单。
// 2026-12-20：反馈 5566 —— 等付款超时后点「我已付款，重新检查」也必须查单；已付续跑，
// 失效保留订单/实例 ID 并提示去账单页核对，不让按钮空点。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-order-invalid-home-'));
const BIN = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-order-invalid-bin-'));
process.env.DSH_HOME = HOME;

const SETUP_FILE = path.join(HOME, 'mobile-setup-state.json');
const DEPLOY_FILE = path.join(HOME, 'mobile-deploy-state.json');
const CALLS = path.join(HOME, 'aliyun-calls.log');
const STEP_IDS = ['precheck', 'image', 'instance', 'network', 'frps', 'writeback'];

const fakeCli = [
  '#!/bin/sh',
  `printf '%s\\n' "$*" >> "${CALLS}"`,
  'case "$1 $2" in',
  '  "bssopenapi QueryOrders")',
  '    start=""; end=""; prev=""',
  '    for arg in "$@"; do',
  '      case "$prev" in',
  '        --CreateTimeStart) start="$arg" ;;',
  '        --CreateTimeEnd) end="$arg" ;;',
  '      esac',
  '      prev="$arg"',
  '    done',
  '    ct="${FAKE_ORDER_CREATE_TIME:-2026-12-15T10:00:00Z}"',
  '    ok=1',
  '    if [ "${FAKE_ENFORCE_WINDOW:-0}" = "1" ]; then',
  '      if [ -n "$start" ] && [ -n "$end" ]; then',
  '        ok=$(awk -v s="$start" -v e="$end" -v t="$ct" \'BEGIN { print (s <= t && t <= e) ? 1 : 0 }\')',
  '      else',
  '        ok=$(awk -v ago="${FAKE_ONE_HOUR_AGO}" -v t="$ct" \'BEGIN { print (ago <= t) ? 1 : 0 }\')',
  '      fi',
  '    fi',
  '    if [ "$ok" = "1" ]; then',
  '      printf \'{"Data":{"OrderList":{"Order":[{"ProductCode":"ecs","OrderId":"order-1","PaymentStatus":"%s","CreateTime":"%s"}]}}}\' "${FAKE_PAYMENT_STATUS:-Unpaid}" "$ct"',
  '    else',
  '      printf \'{"Data":{"OrderList":{"Order":[]}}}\'',
  '    fi',
  '    ;;',
  '  "ecs DescribeImages")',
  "    printf '{\"Images\":{\"Image\":[{\"Status\":\"Available\"}]}}'",
  '    ;;',
  '  "ecs DescribeInstances")',
  '    if [ "${FAKE_INSTANCE_EXISTS:-0}" = "1" ]; then',
  "      printf '{\"Instances\":{\"Instance\":[{\"InstanceId\":\"i-dead\",\"Status\":\"Pending\"}]}}'",
  '    else',
  "      printf '{}'",
  '    fi',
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
const FAKE_CLI = path.join(BIN, 'aliyun');
fs.writeFileSync(FAKE_CLI, fakeCli);
fs.chmodSync(FAKE_CLI, 0o755);
const ORIGINAL_PATH = process.env.PATH;
process.env.PATH = `${BIN}${path.delimiter}${ORIGINAL_PATH || ''}`;

function writeDeploy(updatedAt = Date.now(), status = 'awaiting-payment') {
  fs.writeFileSync(DEPLOY_FILE, JSON.stringify({
    status, step: 2,
    steps: STEP_IDS.map((id, index) => ({
      id, label: id,
      status: index < 2 ? 'done' : id === 'instance' ? 'pending' : 'pending',
    })),
    error: '', notice: '', updatedAt,
  }));
}

function writeSetup(extra = {}) {
  fs.writeFileSync(SETUP_FILE, JSON.stringify({
    region: 'cn-chengdu', billing: 'subscription', done: false,
    imageId: 'm-1', keyPairName: 'kp-1', keyFile: '/tmp/kp.pem',
    securityGroupId: 'sg-1', vSwitchId: 'vsw-1',
    instanceId: 'i-dead', orderId: 'order-1',
    ...extra,
  }));
}

function readSetup() { return JSON.parse(fs.readFileSync(SETUP_FILE, 'utf8')); }
function cliCalls() { return fs.existsSync(CALLS) ? fs.readFileSync(CALLS, 'utf8') : ''; }
function writeTimeoutDeploy(updatedAt = Date.now()) {
  writeDeploy(updatedAt, 'error');
  const current = JSON.parse(fs.readFileSync(DEPLOY_FILE, 'utf8'));
  current.error = '等待付款超时';
  current.notice = '等待付款超时：已停止自动检测。请到阿里云账单页付款；没付款不要点重试，重试会重新下单；付完点『我已付款，重新检查』。';
  current.updatedAt = updatedAt;
  fs.writeFileSync(DEPLOY_FILE, JSON.stringify(current));
}
async function waitForCli(match, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (match.test(cliCalls())) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail(`等待云命令超时：${match}\n${cliCalls()}`);
}
/**
 * 上一轮续跑可能还在收尾（runNext 的 finally 才清 activeStep），resetState 会抛「有步骤正在执行」。
 * 等到那一轮真的收干净再重置，别把上一个用例的尾巴算成这个用例的失败。
 */
async function resetWhenIdle(mod, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { mod.resetState(); return; } catch (err) {
      if (!/有步骤正在执行/.test(String(err && err.message))) throw err;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  mod.resetState();
}

async function waitForDriveStop(timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const current = JSON.parse(fs.readFileSync(DEPLOY_FILE, 'utf8'));
    if (current.status !== 'running') return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('订单取消后清掉实例与订单 ID、保留镜像，重试重新下单', async () => {
  const mod = await import('../lib/agent/setup-deploy.js');
  writeDeploy();
  writeSetup();
  fs.rmSync(CALLS, { force: true });
  process.env.FAKE_PAYMENT_STATUS = 'Canceled';

  const afterCancel = await mod.resumeAfterPayment();

  assert.equal(afterCancel.status, 'error');
  const cleared = readSetup();
  assert.ok(!('instanceId' in cleared), '已取消实例 ID 必须清掉');
  assert.ok(!('orderId' in cleared), '已取消订单 ID 必须清掉');
  assert.equal(cleared.imageId, 'm-1', '镜像导入过，保留可复用');
  assert.equal(cleared.billing, 'subscription');
  assert.equal(cleared.vSwitchId, 'vsw-1', '交换机与密钥等共享资源不误清');
  assert.equal(cleared.keyPairName, 'kp-1');

  fs.rmSync(CALLS, { force: true });
  process.env.FAKE_PAYMENT_STATUS = 'Paid';
  const retried = await mod.runNext();

  // 2026-12-20：续跑语义变了——空 body POST 不再交回开跑那一刻的 running，而是落盘后的最新
  // 快照（反馈 5762）。重新下单那一刻的真实状态是等付款，不能拿开跑时的 running 冒充。
  assert.notEqual(retried.status, 'running', '不能交回开跑时的 running 快照');
  assert.equal(retried.status, 'awaiting-payment', '重新下单后应停在等付款，等阿里云确认');
  assert.ok(cliCalls().includes('RunInstances'), '重试必须真的重新建机器，不能沿用死实例');
  const fresh = readSetup();
  assert.equal(fresh.instanceId, 'i-fresh-1');
  assert.notEqual(fresh.instanceId, 'i-dead');
  assert.equal(fresh.orderId, 'order-1');
  assert.equal(fresh.imageId, 'm-1');
});

test('正常待付款订单不被误清，状态仍在等付款', async () => {
  const mod = await import('../lib/agent/setup-deploy.js');
  writeDeploy();
  writeSetup();
  fs.rmSync(CALLS, { force: true });
  process.env.FAKE_PAYMENT_STATUS = 'Unpaid';

  const state = await mod.resumeAfterPayment();

  assert.equal(state.status, 'awaiting-payment');
  const kept = readSetup();
  assert.equal(kept.instanceId, 'i-dead');
  assert.equal(kept.orderId, 'order-1');
  assert.equal(kept.imageId, 'm-1');
  assert.ok(!cliCalls().includes('RunInstances'), '没失效就不该重新下单');
});

test('等付款超时只置 error，保留实例与订单 ID', async () => {
  const mod = await import('../lib/agent/setup-deploy.js');
  mod.resetState(); // 清掉前面用例留下的 paymentWatch，确保这次能挂上可点火的定时器
  const realSetTimeout = global.setTimeout;
  const realClearTimeout = global.clearTimeout;
  const timers = [];
  global.setTimeout = (fn, ms) => {
    const handle = { fn, ms, cleared: false, unref() { return this; } };
    timers.push(handle);
    return handle;
  };
  global.clearTimeout = (handle) => { if (handle) handle.cleared = true; };
  try {
    writeDeploy(Date.now() - 31 * 60_000);
    writeSetup({ instanceCreatedAt: Date.now() - 31 * 60_000 });
    fs.rmSync(CALLS, { force: true });

    // 挂路由时会按 awaiting-payment 状态拉起付款轮询；手动点火第一根 5 秒定时器触发超时分支。
    mod.registerAgentDeployRoutes({
      registerRoute() {},
      localOnly: (_methods, fn) => fn,
      readJson: async () => ({}),
      sendJson() {},
      ctx: {},
    });
    const watch = timers.find((h) => h.ms === 5_000 && !h.cleared);
    assert.ok(watch, '应挂上等付款的快速定时器');
    await watch.fn();

    const afterTimeout = JSON.parse(fs.readFileSync(path.join(HOME, 'mobile-deploy-state.json'), 'utf8'));
    assert.equal(afterTimeout.status, 'error');
    assert.match(afterTimeout.error, /等待付款超时/);
    assert.match(afterTimeout.notice, /我已付款，重新检查/, '要告诉已付款的用户点按钮复核');
    assert.match(afterTimeout.notice, /账单页/, '要告诉用户先去阿里云账单页付款');
    assert.match(afterTimeout.notice, /没付款不要点重试，重试会重新下单/, '没付款就点重试会重新下单，必须说清楚，别让人白等一轮');
    assert.doesNotMatch(afterTimeout.notice, /核实这笔订单/, '不再暗示重试只是核实订单');
    assert.doesNotMatch(afterTimeout.notice, /订单已作废/);
    const kept = readSetup();
    // 用户拍板（2026-12-18）：保留订单与实例 ID——用户可能已经把这笔钱付了，清掉就再也对不上那台机器。
    // 真失效由重进实例步骤时向云端核实后再清，超时本身不动这些 ID。
    assert.equal(kept.instanceId, 'i-dead', '超时后实例 ID 必须保留');
    assert.equal(kept.orderId, 'order-1', '超时后订单 ID 必须保留');
    assert.ok(kept.instanceCreatedAt, '下单时间快照也要保留');
    assert.equal(kept.imageId, 'm-1', '镜像导入过，保留可复用');
    assert.equal(kept.vSwitchId, 'vsw-1', '交换机与密钥等共享资源不误清');
    assert.equal(kept.keyPairName, 'kp-1');
  } finally {
    global.setTimeout = realSetTimeout;
    global.clearTimeout = realClearTimeout;
  }
});

test('重进时实例连续查不到：确认真没有机器才清 ID 并按当前配置重新下单', async () => {
  const mod = await import('../lib/agent/setup-deploy.js');
  mod.resetState(); // 清掉超时用例挂上的 paymentWatch
  writeDeploy(Date.now(), 'error');
  writeSetup({ orderChargeType: 'PrePaid', orderRegion: 'cn-chengdu', instanceCreatedAt: Date.now() - 31 * 60_000 });
  fs.rmSync(CALLS, { force: true });
  process.env.FAKE_PAYMENT_STATUS = 'Unpaid';
  delete process.env.FAKE_INSTANCE_EXISTS;

  await mod.runNext();

  const describes = cliCalls().split('\n').filter((line) => line.includes('ecs DescribeInstances'));
  assert.ok(describes.length >= 3, '要连续核实几次空结果才判失效，不能一次查不到就清');
  const waiting = JSON.parse(fs.readFileSync(DEPLOY_FILE, 'utf8'));
  assert.equal(waiting.status, 'awaiting-payment', '确认真没有机器后按当前配置重新下单，回到新订单的等付款');
  assert.ok(cliCalls().includes('RunInstances'), '旧实例确认不存在后必须重新下单');
  const fresh = readSetup();
  assert.equal(fresh.instanceId, 'i-fresh-1', '拿新实例继续，不再用超时前的死实例');
  assert.notEqual(fresh.instanceId, 'i-dead');
  assert.equal(fresh.imageId, 'm-1');
});

test('重进时实例仍在且订单未付款：保留 ID、不重复下单，报清楚让人去控制台支付', async () => {
  const mod = await import('../lib/agent/setup-deploy.js');
  mod.resetState();
  writeDeploy(Date.now(), 'error');
  writeSetup({ orderChargeType: 'PrePaid', orderRegion: 'cn-chengdu', instanceCreatedAt: Date.now() - 31 * 60_000 });
  fs.rmSync(CALLS, { force: true });
  process.env.FAKE_PAYMENT_STATUS = 'Unpaid';
  process.env.FAKE_INSTANCE_EXISTS = '1';
  try {
    await mod.runNext();
    const after = JSON.parse(fs.readFileSync(DEPLOY_FILE, 'utf8'));

    assert.equal(after.status, 'error');
    assert.match(after.error, /机器已在云端/, '机器还在就要说清楚，不能静默退回再等 30 分钟');
    assert.match(after.notice, /控制台/, '要让人去控制台确认并支付');
    assert.match(after.notice, /我已付款，重新检查/, '付完款要走复核入口，不能重复下单');
    const kept = readSetup();
    assert.equal(kept.instanceId, 'i-dead', '机器还在时实例 ID 必须保留');
    assert.equal(kept.orderId, 'order-1', '订单 ID 也要保留才能对上这台机器');
    assert.ok(!cliCalls().includes('RunInstances'), '机器还在就绝不重复下单');
  } finally {
    delete process.env.FAKE_INSTANCE_EXISTS;
  }
});

function isoNoMs(ms) { return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z'); }
function orderQueryLine() {
  return cliCalls().split('\n').find((line) => line.includes('bssopenapi QueryOrders')) || '';
}
function timeArg(line, flag) {
  const m = line.match(new RegExp(`${flag} (\\S+)`));
  return m ? m[1] : null;
}

test('有实例创建时间时 QueryOrders 带以该时间为锚点的时间窗', async () => {
  const mod = await import('../lib/agent/setup-deploy.js');
  mod.resetState();
  const createdAt = Date.now() - 3 * 60 * 60_000;
  writeDeploy();
  writeSetup({ instanceCreatedAt: createdAt, orderChargeType: 'PrePaid', orderRegion: 'cn-chengdu' });
  fs.rmSync(CALLS, { force: true });
  process.env.FAKE_PAYMENT_STATUS = 'Unpaid';
  delete process.env.FAKE_ENFORCE_WINDOW;

  await mod.resumeAfterPayment();

  const line = orderQueryLine();
  assert.ok(line, '应发出 QueryOrders 调用');
  const start = timeArg(line, '--CreateTimeStart');
  const end = timeArg(line, '--CreateTimeEnd');
  assert.ok(start && end, 'QueryOrders 应带 --CreateTimeStart/--CreateTimeEnd');
  const startMs = Date.parse(start);
  assert.ok(Number.isFinite(startMs), '起点应是 ISO 时间戳');
  assert.ok(startMs <= createdAt && startMs >= createdAt - 2 * 60 * 60_000,
    `起点 ${start} 应锚定在实例创建时间 ${isoNoMs(createdAt)} 之前两小时内，而不是跟着当前时间漂移`);
  assert.ok(Date.parse(end) >= createdAt, '终点应覆盖实例创建时间');
});

test('缺实例创建时间时 QueryOrders 不带时间窗，保持旧行为', async () => {
  const mod = await import('../lib/agent/setup-deploy.js');
  mod.resetState();
  writeDeploy();
  writeSetup(); // 不带 instanceCreatedAt
  fs.rmSync(CALLS, { force: true });
  process.env.FAKE_PAYMENT_STATUS = 'Unpaid';
  delete process.env.FAKE_ENFORCE_WINDOW;

  await mod.resumeAfterPayment();

  const line = orderQueryLine();
  assert.ok(line, '应发出 QueryOrders 调用');
  assert.doesNotMatch(line, /--CreateTimeStart|--CreateTimeEnd/, '旧状态不应带时间窗');
});

test('超过默认 1 小时窗口的已付订单仍能判成已付并继续部署', async () => {
  const mod = await import('../lib/agent/setup-deploy.js');
  mod.resetState();
  const createdAt = Date.now() - 3 * 60 * 60_000;
  writeDeploy();
  writeSetup({ instanceCreatedAt: createdAt, orderChargeType: 'PrePaid', orderRegion: 'cn-chengdu' });
  fs.rmSync(CALLS, { force: true });
  process.env.FAKE_ENFORCE_WINDOW = '1';
  process.env.FAKE_ORDER_CREATE_TIME = isoNoMs(createdAt);
  process.env.FAKE_ONE_HOUR_AGO = isoNoMs(Date.now() - 60 * 60_000);
  process.env.FAKE_PAYMENT_STATUS = 'Paid';

  const after = await mod.resumeAfterPayment();

  assert.notEqual(after.status, 'awaiting-payment', '老订单已付应被识别，不再卡在等付款');
});

test('等付款超时后点重新检查：查到已付就离开 error 自动推进，不重复下单', async () => {
  const mod = await import('../lib/agent/setup-deploy.js');
  mod.resetState();
  writeTimeoutDeploy();
  writeSetup({
    step: 6, orderChargeType: 'PrePaid', orderRegion: 'cn-chengdu',
    instanceCreatedAt: Date.now() - 31 * 60_000,
  });
  fs.rmSync(CALLS, { force: true });
  process.env.FAKE_PAYMENT_STATUS = 'Paid';
  delete process.env.FAKE_ENFORCE_WINDOW;
  delete process.env.FAKE_ORDER_CREATE_TIME;
  delete process.env.FAKE_ONE_HOUR_AGO;
  try {
    const after = await mod.resumeAfterPayment();

    assert.notEqual(after.status, 'error', '超时后查到已付应离开 error 继续部署');
    // 2026-12-20：续跑会立刻开跑并要求清掉「当前这一步的失败原因」notice（反馈 5681），
    // 所以不再断言 after.notice，只保证续跑提示仍在源码里、状态已离开 error。
    assert.match(
      fs.readFileSync(path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy.js'), 'utf8'),
      /已检测到付款，正在自动继续部署/,
      '已付应走原有续跑路径',
    );
    assert.ok(orderQueryLine(), '超时后点按钮必须真的查单');
    assert.ok(!cliCalls().includes('RunInstances'), '实例仍在云端，不能重复下单');

    await waitForCli(/ecs DescribeImages/);
    assert.ok(!cliCalls().includes('RunInstances'), '自动推进到实例步骤也不能重复下单');
  } finally {
    await waitForDriveStop();
  }
});

test('等付款超时后点重新检查：订单失效仍保留 ID、保持 error 并提示去账单页', async () => {
  const mod = await import('../lib/agent/setup-deploy.js');
  await resetWhenIdle(mod);
  writeTimeoutDeploy();
  writeSetup({
    step: 6, orderChargeType: 'PrePaid', orderRegion: 'cn-chengdu',
    instanceCreatedAt: Date.now() - 31 * 60_000,
  });
  fs.rmSync(CALLS, { force: true });
  process.env.FAKE_PAYMENT_STATUS = 'Canceled';
  delete process.env.FAKE_ENFORCE_WINDOW;
  delete process.env.FAKE_ORDER_CREATE_TIME;
  delete process.env.FAKE_ONE_HOUR_AGO;

  const after = await mod.resumeAfterPayment();

  assert.equal(after.status, 'error', '订单失效仍保持 error');
  assert.match(after.error, /等待付款超时/, '保留超时标识，用户稍后再点仍能继续复核');
  assert.match(after.notice, /账单页/, '要让人去账单页核对付款状态');
  assert.match(after.notice, /我已付款，重新检查/, '刚付款状态未同步时仍走复核入口');
  assert.ok(orderQueryLine(), '超时后点按钮必须真的查单');
  assert.ok(!cliCalls().includes('RunInstances'), '不能因为查单失效就重新下单');
  const kept = readSetup();
  assert.equal(kept.instanceId, 'i-dead', '超时取舍：实例 ID 必须保留');
  assert.equal(kept.orderId, 'order-1', '超时取舍：订单 ID 必须保留');
  assert.ok(kept.instanceCreatedAt, '下单时间快照也要保留');
});

test('海外地域 ap-southeast-1：查单固定走 cn-hangzhou，ECS 查询仍用资源地域', async () => {
  const mod = await import('../lib/agent/setup-deploy.js');
  await resetWhenIdle(mod);
  writeDeploy(Date.now(), 'error');
  // 不带 orderId：先走 fillOrderId 的查单，再走 paymentState 的查单，两处都要锁住地域。
  writeSetup({
    region: 'ap-southeast-1', orderRegion: 'ap-southeast-1',
    orderChargeType: 'PrePaid', orderId: undefined,
    instanceCreatedAt: Date.now() - 31 * 60_000,
  });
  fs.rmSync(CALLS, { force: true });
  process.env.FAKE_PAYMENT_STATUS = 'Unpaid';
  delete process.env.FAKE_INSTANCE_EXISTS;
  delete process.env.FAKE_ENFORCE_WINDOW;
  delete process.env.FAKE_ORDER_CREATE_TIME;
  delete process.env.FAKE_ONE_HOUR_AGO;

  await mod.runNext();

  const lines = cliCalls().split('\n').filter(Boolean);
  const orderLines = lines.filter((line) => line.includes('bssopenapi QueryOrders'));
  assert.ok(orderLines.length >= 2, `fillOrderId 与 paymentState 都应查单：\n${orderLines.join('\n')}`);
  for (const line of orderLines) {
    assert.match(line, /--region cn-hangzhou(\s|$)/,
      `账单查询地域必须是 cn-hangzhou，不能跟着资源地域走：${line}`);
    assert.doesNotMatch(line, /ap-southeast-1/, `账单查询不该带海外资源地域：${line}`);
  }

  const describes = lines.filter((line) => line.includes('ecs DescribeInstances'));
  assert.ok(describes.length >= 3, '核实实例在不在云端应仍按资源地域查');
  for (const line of describes) {
    assert.match(line, /--RegionId ap-southeast-1(\s|$)/,
      `ECS 实例查询仍要用资源地域：${line}`);
  }
  const runInstances = lines.find((line) => line.includes('ecs RunInstances')) || '';
  assert.match(runInstances, /--RegionId ap-southeast-1(\s|$)/, '重新下单仍用资源地域');
});

test.after(() => {
  process.env.PATH = ORIGINAL_PATH;
  for (const key of ['FAKE_ENFORCE_WINDOW', 'FAKE_ORDER_CREATE_TIME', 'FAKE_ONE_HOUR_AGO', 'FAKE_PAYMENT_STATUS', 'FAKE_INSTANCE_EXISTS']) delete process.env[key];
  fs.rmSync(HOME, { recursive: true, force: true });
  fs.rmSync(BIN, { recursive: true, force: true });
});
