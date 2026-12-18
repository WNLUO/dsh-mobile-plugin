// 2026-12-15：订单取消/失效后重试不能复用已取消实例；正常待付款不受影响。
// 假体写法照抄仓内用例：临时 DSH_HOME + 状态文件见 setup-deploy-heartbeat.test.cjs，
// 真命令经 PATH 查找见 git-api.test.cjs；这里在 PATH 前放一个假 aliyun 顶掉真 CLI。
// 2026-12-16：等付款超时也清实例/订单 ID，补超时后重试重新下单的回归守卫。
// 2026-12-18：补时间窗回归——老订单超出默认 1 小时窗口也要能判成已付，缺实例创建时间时保持旧行为。
// 2026-12-18：等付款超时重新按「订单作废」处理——清掉失效实例/订单 ID，重试必须重新下单。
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

function writeDeploy(updatedAt = Date.now()) {
  fs.writeFileSync(DEPLOY_FILE, JSON.stringify({
    status: 'awaiting-payment', step: 2,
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

  // 需求变更（2026-12-17）：空 body POST 与付款成功后一路跑到停止态，runNext 在
  // awaiting-payment 时会自行 resumeAfterPayment 继续推进，返回的是在跑的 running。
  assert.equal(retried.status, 'running', '重试应重新建机器并继续往下跑，不再停在等付款');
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

test('等付款超时后清掉实例与订单 ID，重试重新下单', async () => {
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
    assert.match(afterTimeout.notice, /重新下单/, '要告诉用户重试会重新下单');
    assert.match(afterTimeout.notice, /控制台/, '云端可能还有资源，提示用户去控制台确认');
    const cleared = readSetup();
    // 需求变更（2026-12-18）：超时后订单已不可付，保留死 ID 会让重试永远卡在等付款；
    // 改为清掉实例 / 订单 ID 与创建时间，重试重新下单。云端资源不自动删，让用户去控制台确认。
    assert.ok(!('instanceId' in cleared), '超时后失效实例 ID 必须清掉');
    assert.ok(!('orderId' in cleared), '超时后失效订单 ID 必须清掉');
    assert.ok(!('instanceCreatedAt' in cleared), '下单时间快照随订单一起清掉');
    assert.equal(cleared.imageId, 'm-1', '镜像导入过，保留可复用');
    assert.equal(cleared.vSwitchId, 'vsw-1', '交换机与密钥等共享资源不误清');
    assert.equal(cleared.keyPairName, 'kp-1');

    fs.rmSync(CALLS, { force: true });
    process.env.FAKE_PAYMENT_STATUS = 'Paid';
    await mod.runNext();

    const waiting = JSON.parse(fs.readFileSync(DEPLOY_FILE, 'utf8'));
    assert.equal(waiting.status, 'awaiting-payment', '重新下单后停在新订单的等付款，不再无限重试死订单');
    assert.ok(cliCalls().includes('RunInstances'), '超时后重试必须真的重新下单，不能沿用失效实例');
    const fresh = readSetup();
    assert.equal(fresh.instanceId, 'i-fresh-1', '拿新实例继续，不再用超时前的死实例');
    assert.notEqual(fresh.instanceId, 'i-dead');
    assert.equal(fresh.imageId, 'm-1');
  } finally {
    global.setTimeout = realSetTimeout;
    global.clearTimeout = realClearTimeout;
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

test.after(() => {
  process.env.PATH = ORIGINAL_PATH;
  for (const key of ['FAKE_ENFORCE_WINDOW', 'FAKE_ORDER_CREATE_TIME', 'FAKE_ONE_HOUR_AGO', 'FAKE_PAYMENT_STATUS']) delete process.env[key];
  fs.rmSync(HOME, { recursive: true, force: true });
  fs.rmSync(BIN, { recursive: true, force: true });
});
