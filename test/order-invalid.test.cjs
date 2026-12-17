// 2026-12-15：订单取消/失效后重试不能复用已取消实例；正常待付款不受影响。
// 假体写法照抄仓内用例：临时 DSH_HOME + 状态文件见 setup-deploy-heartbeat.test.cjs，
// 真命令经 PATH 查找见 git-api.test.cjs；这里在 PATH 前放一个假 aliyun 顶掉真 CLI。
// 2026-12-16：等付款超时也清实例/订单 ID，补超时后重试重新下单的回归守卫。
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
  `    printf '{"Data":{"OrderList":{"Order":[{"ProductCode":"ecs","OrderId":"order-1","PaymentStatus":"%s","CreateTime":"2026-12-15T10:00:00Z"}]}}}' "\${FAKE_PAYMENT_STATUS:-Unpaid}"`,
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
  const realSetInterval = global.setInterval;
  const realClearInterval = global.clearInterval;
  const intervals = [];
  global.setInterval = (fn, ms) => {
    const handle = { fn, ms, cleared: false, unref() { return this; } };
    intervals.push(handle);
    return handle;
  };
  global.clearInterval = (handle) => { if (handle) handle.cleared = true; };
  try {
    writeDeploy(Date.now() - 31 * 60_000);
    writeSetup({ instanceCreatedAt: Date.now() - 31 * 60_000 });
    fs.rmSync(CALLS, { force: true });

    // 挂路由时会按 awaiting-payment 状态拉起付款轮询；手动点火那根定时器触发超时分支。
    mod.registerAgentDeployRoutes({
      registerRoute() {},
      localOnly: (_methods, fn) => fn,
      readJson: async () => ({}),
      sendJson() {},
      ctx: {},
    });
    const watch = intervals.find((h) => h.ms === 60_000 && !h.cleared);
    assert.ok(watch, '应挂上等付款定时器');
    await watch.fn();

    const afterTimeout = JSON.parse(fs.readFileSync(path.join(HOME, 'mobile-deploy-state.json'), 'utf8'));
    assert.equal(afterTimeout.status, 'error');
    assert.match(afterTimeout.error, /等待付款超时/);
    const cleared = readSetup();
    // 需求变更（2026-12-17）：订单取消才清实例 / 订单 ID；付款超时改为保留，
    // 因为用户可能刚好在这笔上付了钱，清掉就再也对不上那台机器。只重置状态为 error。
    assert.equal(cleared.instanceId, 'i-dead', '超时保留实例 ID，供已付款时核对');
    assert.equal(cleared.orderId, 'order-1', '超时保留订单 ID，供已付款时核对');
    assert.equal(cleared.imageId, 'm-1', '镜像导入过，保留可复用');
    assert.equal(cleared.vSwitchId, 'vsw-1', '交换机与密钥等共享资源不误清');
    assert.equal(cleared.keyPairName, 'kp-1');

    fs.rmSync(CALLS, { force: true });
    process.env.FAKE_PAYMENT_STATUS = 'Paid';
    const retried = await mod.runNext();

    // 需求变更（2026-12-17）：超时保留实例 / 订单 ID（用户可能已付款，清掉就对不上账），
    // 付款成功后复用这笔订单已建的实例继续往下跑，而不是重新下单建机器。
    assert.equal(retried.status, 'running', '付款成功后继续往下跑，不再停在等付款');
    assert.ok(!cliCalls().includes('RunInstances'), '已付订单的实例要复用，不能重复建机器造成二次扣费');
    const fresh = readSetup();
    assert.equal(fresh.instanceId, 'i-dead', '复用超时时保留的实例 ID');
    assert.equal(fresh.orderId, 'order-1');
    assert.equal(fresh.imageId, 'm-1');
  } finally {
    global.setInterval = realSetInterval;
    global.clearInterval = realClearInterval;
  }
});

test.after(() => {
  process.env.PATH = ORIGINAL_PATH;
  fs.rmSync(HOME, { recursive: true, force: true });
  fs.rmSync(BIN, { recursive: true, force: true });
});
