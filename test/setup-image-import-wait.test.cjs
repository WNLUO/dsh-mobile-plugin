// 本次改动：反馈 5847/5846 —— 等镜像导入的回归：超过旧 2 分钟窗口仍等到 Available、等待期间有进度日志、单次查询失败接着等、连续失败才报错、换代立刻退出、超时文案带已等时长与下一步。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-image-wait-'));
process.env.DSH_HOME = HOME;

const DEPLOY_FILE = path.join(HOME, 'mobile-deploy-state.json');
const DEPLOY_LOG = path.join(HOME, 'mobile-deploy.log');
const IMAGE_ID = 'm-test-import';

function readLog() {
  try { return fs.readFileSync(DEPLOY_LOG, 'utf8'); } catch { return ''; }
}

function seedDeploy(generation) {
  fs.writeFileSync(DEPLOY_FILE, JSON.stringify({
    status: 'running', step: 2,
    steps: [
      { id: 'precheck', label: 'precheck', status: 'done' },
      { id: 'image', label: 'image', status: 'done' },
      { id: 'instance', label: 'instance', status: 'running' },
    ],
    error: '', notice: '', updatedAt: Date.now(), generation,
  }));
}

/** 假时钟：sleep 不真等，只把时间往前推，测试按真实预算跑但瞬间结束。 */
function fakeClock() {
  const clock = { now: 0 };
  return {
    clock,
    nowFn: () => clock.now,
    sleepFn: async (ms) => { clock.now += ms; },
  };
}

/** 依序返回 DescribeImages 结果；元素是 Error 时抛出，是字符串时当状态，是函数时现算。 */
function sequenceRun(steps) {
  let index = 0;
  const runFn = async () => {
    const step = steps[Math.min(index, steps.length - 1)];
    index += 1;
    if (step instanceof Error) throw step;
    if (typeof step === 'function') return step(index);
    return { Images: { Image: [{ Status: step, ImageId: IMAGE_ID }] } };
  };
  return { runFn, calls: () => index };
}

test.after(() => {
  fs.rmSync(HOME, { recursive: true, force: true });
});

test('导入耗时超过旧 2 分钟窗口时仍然等到 Available，不误判失败', async () => {
  fs.rmSync(DEPLOY_LOG, { force: true });
  seedDeploy(0);
  const deploy = await import('../lib/agent/setup-deploy.js');
  const { clock, nowFn, sleepFn } = fakeClock();
  // 30 次 Pending 再 Available：按 5 秒一次是 150 秒，旧预算 120 秒在到达前就会超时。
  const { runFn, calls } = sequenceRun([...Array(30).fill('Creating'), 'Available']);

  const outcome = await deploy.waitImageAvailable(IMAGE_ID, { runFn, sleepFn, nowFn });

  assert.equal(outcome, 'available');
  assert.equal(calls(), 31, 'Pending 期间要继续轮询，Available 才返回');
  assert.equal(clock.now, 150_000, '已等 150 秒，超过旧的 2 分钟窗口');
});

test('等待期间每隔一分钟写一行真实进度', async () => {
  fs.rmSync(DEPLOY_LOG, { force: true });
  seedDeploy(0);
  const deploy = await import('../lib/agent/setup-deploy.js');
  const { nowFn, sleepFn } = fakeClock();
  // 13 次 Pending（65 秒）后 Available：第 60 秒应写一行「已等 1 分钟」。
  const { runFn } = sequenceRun([...Array(13).fill('Creating'), 'Available']);

  const outcome = await deploy.waitImageAvailable(IMAGE_ID, { runFn, sleepFn, nowFn });

  assert.equal(outcome, 'available');
  assert.match(readLog(), /镜像导入中，已等 1 分钟/, '等待期间要有进度日志');
  assert.equal(readLog().match(/镜像导入中，已等/g).length, 1, '一分钟只写一行，别刷屏');
});

test('单次 DescribeImages 失败吞掉接着轮询，后续成功照常返回', async () => {
  fs.rmSync(DEPLOY_LOG, { force: true });
  seedDeploy(0);
  const deploy = await import('../lib/agent/setup-deploy.js');
  const { nowFn, sleepFn } = fakeClock();
  const { runFn, calls } = sequenceRun([new Error('RequestTimeout'), 'Available']);

  const outcome = await deploy.waitImageAvailable(IMAGE_ID, { runFn, sleepFn, nowFn });

  assert.equal(outcome, 'available');
  assert.equal(calls(), 2);
  assert.match(readLog(), /查询镜像导入状态失败（第 1 次）/, '单次失败只记一行，不抛错');
});

test('连续多次 DescribeImages 失败才报错，并说清下一步', async () => {
  fs.rmSync(DEPLOY_LOG, { force: true });
  seedDeploy(0);
  const deploy = await import('../lib/agent/setup-deploy.js');
  const { nowFn, sleepFn } = fakeClock();
  const { runFn, calls } = sequenceRun([new Error('RequestTimeout')]);

  await assert.rejects(
    deploy.waitImageAvailable(IMAGE_ID, { runFn, sleepFn, nowFn }),
    (error) => {
      assert.match(error.message, /连续 3 次查不到镜像导入状态/);
      assert.match(error.message, /重试这一步/);
      return true;
    },
  );
  assert.equal(calls(), 3, '达到阈值就停，不再无限重试');
});

test('超时文案带已等时长与下一步，不再只说稍后重试', async () => {
  fs.rmSync(DEPLOY_LOG, { force: true });
  seedDeploy(0);
  const deploy = await import('../lib/agent/setup-deploy.js');
  const { nowFn, sleepFn } = fakeClock();
  const { runFn } = sequenceRun(['Creating']);

  await assert.rejects(
    deploy.waitImageAvailable(IMAGE_ID, { runFn, sleepFn, nowFn }),
    (error) => {
      assert.match(error.message, /已等 10 分钟/);
      assert.match(error.message, /重试这一步/);
      assert.match(error.message, /AI 续跑/);
      assert.doesNotMatch(error.message, /稍后重试/);
      return true;
    },
  );
});

test('页面重置/换代把 generation 抬走后立刻退出，不再接着建机器', async () => {
  fs.rmSync(DEPLOY_LOG, { force: true });
  seedDeploy(7);
  const deploy = await import('../lib/agent/setup-deploy.js');
  const { nowFn, sleepFn } = fakeClock();
  const steps = [...Array(3).fill('Creating')];
  let index = 0;
  const runFn = async () => {
    const status = steps[index] || 'Creating';
    index += 1;
    if (index === 3) seedDeploy(8);
    return { Images: { Image: [{ Status: status, ImageId: IMAGE_ID }] } };
  };

  const outcome = await deploy.waitImageAvailable(IMAGE_ID, { runFn, sleepFn, nowFn });

  assert.equal(outcome, 'stale');
  assert.equal(index, 3, '换代后下一轮就退出，不把 10 分钟预算耗完');
});
