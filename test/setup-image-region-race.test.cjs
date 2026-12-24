// 本次改动：反馈 7123:21417 —— 镜像步骤执行中途页面把地域从 cn-chengdu 改成 cn-hangzhou 时，
//   建桶/上传/ImportImage 与落盘地域必须仍是步骤开始时的 cn-chengdu，外部改的 region 不被旧快照写回盖掉。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-image-region-race-'));
const BIN = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-image-region-race-bin-'));
const CALLS = path.join(HOME, 'cli-calls.log');
const SETUP_FILE = path.join(HOME, 'mobile-setup-state.json');
const DEPLOY_FILE = path.join(HOME, 'mobile-deploy-state.json');
process.env.DSH_HOME = HOME;
const oldPath = process.env.PATH;
process.env.PATH = `${BIN}${path.delimiter}${oldPath || ''}`;

// 和 setup-image-bucket.test.cjs 的 withFetch 一样只在测试进程内替换模块导出，
// 让镜像步骤跳过 150MB 真下载，直接跑到建桶/上传/导入。
const setupImage = require('../lib/agent/setup-image.js');
setupImage.imageReady = async () => true;
setupImage.ensureImageFile = async () => ({ ok: true, cached: true });

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function calls() {
  try { return fs.readFileSync(CALLS, 'utf8'); } catch { return ''; }
}

function seedSetup(overrides = {}) {
  writeJson(SETUP_FILE, {
    region: 'cn-chengdu',
    workspace: '/tmp/workspace',
    model: 'test-model',
    step: 6,
    ...overrides,
  });
}

function seedDeploy() {
  const ids = ['precheck', 'image', 'instance', 'network', 'frps', 'writeback'];
  writeJson(DEPLOY_FILE, {
    status: 'idle', step: 1,
    steps: ids.map((id) => ({ id, label: id, status: id === 'precheck' ? 'done' : 'pending' })),
    error: '', notice: '', updatedAt: Date.now(), generation: 3,
  });
}

/** 假 CLI：在指定命令执行期间模拟页面写新地域；ImportImage 返回镜像 ID，DescribeImages 返回 Available。 */
function writeFakeCli({ changeOn }) {
  const changeRegion = path.join(BIN, 'change-region.js');
  fs.writeFileSync(changeRegion, [
    "'use strict';",
    "const fs = require('node:fs');",
    `const p = ${JSON.stringify(SETUP_FILE)};`,
    'const s = JSON.parse(fs.readFileSync(p, "utf8"));',
    "s.region = 'cn-hangzhou';",
    'fs.writeFileSync(p, JSON.stringify(s, null, 2) + String.fromCharCode(10));',
    '',
  ].join('\n'));
  const change = [`    "${process.execPath}" "${changeRegion}"`];
  const cli = [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> "${CALLS}"`,
    'case "$*" in',
    '  *"oss mb "*)',
    ...(changeOn === 'oss mb' ? change : []),
    '    ;;',
    '  *"ecs DescribeImages"*)',
    ...(changeOn === 'ecs DescribeImages' ? change : []),
    '    printf \'{"Images":{"Image":[{"Status":"Available"}]}}\\n\'',
    '    exit 0 ;;',
    '  *"ecs ImportImage"*)',
    '    printf \'{"ImageId":"m-imported"}\\n\'',
    '    exit 0 ;;',
    'esac',
    "printf '{}\\n'",
    '',
  ].join('\n');
  fs.writeFileSync(path.join(BIN, 'aliyun'), cli);
  fs.chmodSync(path.join(BIN, 'aliyun'), 0o755);
}

test.after(() => {
  process.env.PATH = oldPath;
  fs.rmSync(HOME, { recursive: true, force: true });
  fs.rmSync(BIN, { recursive: true, force: true });
});

test('镜像步骤中途改地域：建桶/上传/导入都留在旧地域，外部 region 更新不被写回盖掉', async () => {
  writeFakeCli({ changeOn: 'oss mb' });
  fs.rmSync(CALLS, { force: true });
  seedSetup();
  seedDeploy();
  const deploy = await import('../lib/agent/setup-deploy.js');

  await deploy.runNext();

  const lines = calls().split('\n').filter(Boolean);
  const cmds = lines.filter((line) => /^(oss (mb|cp)|ecs ImportImage) /.test(line));
  assert.equal(cmds.length, 3, '建桶、上传、导入三步都要真跑到');
  for (const line of cmds) {
    assert.match(line, /cn-chengdu/, `命令必须落在步骤开始时的地域：${line}`);
    assert.doesNotMatch(line, /cn-hangzhou/, `命令不能中途跟着新地域跑：${line}`);
  }
  assert.match(lines.find((line) => /^oss mb /.test(line)), /--region cn-chengdu/);
  assert.match(lines.find((line) => /^oss cp /.test(line)), /--region cn-chengdu/);
  assert.match(lines.find((line) => /^ecs ImportImage /.test(line)), /--RegionId cn-chengdu/);

  const setup = readJson(SETUP_FILE);
  assert.equal(setup.region, 'cn-hangzhou', '外部改的地域不能被本步旧快照写回盖掉');
  assert.equal(setup.deployRegion, 'cn-chengdu', '导入产物记在本步实际地域');
  assert.equal(setup.imageBucketRegion, 'cn-chengdu', '临时桶记在本步实际建桶地域');
  assert.match(setup.imageBucket || '', /^dsh-mobile-/);
  assert.equal(setup.imageId, 'm-imported');
  assert.equal(setup.imageObject, setupImage.IMAGE_NAME);
  assert.equal(deploy.state().steps.find((step) => step.id === 'image').status, 'done');

  assert.equal(deploy.reconcileRegion(), true, '地域变更留到下次入口才对账');
  const reconciled = readJson(SETUP_FILE);
  assert.equal(reconciled.imageId, undefined, '旧地域的镜像产物按新地域清掉');
  assert.equal(reconciled.deployRegion, 'cn-hangzhou');
  assert.equal(reconciled.imageBucket, setup.imageBucket, '临时桶记录留给下一次镜像步骤清');
  assert.equal(reconciled.imageBucketRegion, 'cn-chengdu', '清桶仍按建桶时的旧地域');
});

test('复用已完成镜像时中途改地域：DescribeImages 仍查旧地域，补记 deployRegion 不反盖新 region', async () => {
  writeFakeCli({ changeOn: 'ecs DescribeImages' });
  fs.rmSync(CALLS, { force: true });
  seedSetup({ imageId: 'm-chengdu' });
  seedDeploy();
  const deploy = await import('../lib/agent/setup-deploy.js');

  await deploy.runNext();

  const describe = calls().split('\n').find((line) => /^ecs DescribeImages /.test(line));
  assert.match(describe, /--RegionId cn-chengdu/, '查询已有镜像也要用步骤开始时的地域');
  assert.doesNotMatch(describe, /cn-hangzhou/);
  const setup = readJson(SETUP_FILE);
  assert.equal(setup.region, 'cn-hangzhou', '外部改的地域要留住');
  assert.equal(setup.deployRegion, 'cn-chengdu', '补记的导入地域是镜像实际所在地域');
});
