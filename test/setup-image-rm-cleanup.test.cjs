// 本次改动：反馈 8942:25970 —— 锁住镜像导入成功后先落盘 imageId/deployRegion 再尽力清理本地 qcow2，rmSync 抛 EPERM 不丢导入结果，错误路径清理异常不盖原错误。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-image-rm-'));
process.env.DSH_HOME = HOME;

const IMAGE_NAME = 'fake-qcow2-rm.qcow2';
const SETUP_FILE = path.join(HOME, 'mobile-setup-state.json');
const DEPLOY_FILE = path.join(HOME, 'mobile-deploy-state.json');
const CLI = path.join(HOME, 'tools', 'aliyun');

let importMode = 'success';
let rmAttempts = 0;
let rmFail = true;

// 拦下 setup-deploy 启动时拿走的那份 execFile，用假 CLI 响应驱动真实 stepImage / runNext。
childProcess.execFile = (file, args, options, callback) => {
  const cb = typeof options === 'function' ? options : callback;
  const argv = Array.isArray(args) ? args : [];
  const key = `${argv[0]} ${argv[1]}`;
  const fail = (message) => process.nextTick(() => cb(Object.assign(new Error('CLI failed'), { code: 1 }), '', message));
  const ok = (stdout) => process.nextTick(() => cb(null, stdout, ''));
  assert.equal(file, CLI, '镜像步骤只走固定的 aliyun CLI');
  if (key === 'oss mb' || key === 'oss cp' || key === 'oss rm') return ok('');
  if (key === 'ram GetRole') return ok(JSON.stringify({ RoleName: 'AliyunECSImageImportDefaultRole' }));
  if (key === 'ram AttachPolicyToRole') return ok('{}');
  if (key === 'ecs DescribeImages') return ok(JSON.stringify({ Images: { Image: [] } }));
  if (key === 'ecs ImportImage') {
    if (importMode === 'role-error') return fail('NoSetRoletoECSServiceAccount: missing import role');
    if (importMode === 'no-image-id') return ok('{}');
    return ok(JSON.stringify({ ImageId: 'm-imported-fake' }));
  }
  return fail(`未预期的命令：${key}`);
};

// 模拟 Windows 上本地 qcow2 被别的进程占用：rmSync 抛 EPERM。
const realRmSync = fs.rmSync;
fs.rmSync = (target, options) => {
  if (String(target).endsWith(IMAGE_NAME)) {
    rmAttempts += 1;
    if (rmFail) {
      const error = new Error(`EPERM: operation not permitted, unlink '${target}'`);
      error.code = 'EPERM';
      throw error;
    }
  }
  return realRmSync(target, options);
};

// 注入固定镜像名与已就绪缓存，避免测试真实下载 150MB qcow2。
function injectModule(relative, exports) {
  const filename = require.resolve(path.join(__dirname, '..', 'lib', 'agent', relative));
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}
injectModule('setup-image.js', {
  IMAGE_NAME,
  imageReady: async () => true,
  ensureImageFile: async () => ({ ok: true, cached: true }),
});
injectModule('aliyun-bin.js', { aliyunBin: () => CLI, preparedCliPath: () => CLI });

const deploy = require('../lib/agent/setup-deploy.js');
const SOURCE = path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy.js');

function prepare(mode) {
  importMode = mode;
  rmAttempts = 0;
  rmFail = true;
  fs.writeFileSync(SETUP_FILE, `${JSON.stringify({ region: 'cn-shanghai', step: 7 }, null, 2)}\n`);
  const ids = ['precheck', 'image', 'instance', 'network', 'frps', 'writeback'];
  fs.writeFileSync(DEPLOY_FILE, `${JSON.stringify({
    status: 'idle', step: 0,
    steps: ids.map((id) => ({ id, label: id, status: id === 'precheck' ? 'done' : 'pending' })),
    error: '', notice: '', updatedAt: Date.now(), generation: 1,
  }, null, 2)}\n`);
  const local = path.join(HOME, 'mobile-deploy-image', IMAGE_NAME);
  fs.mkdirSync(path.dirname(local), { recursive: true });
  fs.writeFileSync(local, 'fake-qcow2');
  return local;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

test('源码契约：成功路径先 patchSetup 落导入结果，再尽力删本地 qcow2', () => {
  const source = fs.readFileSync(SOURCE, 'utf8');
  const image = source.indexOf('imageId: imported.ImageId');
  const patch = source.lastIndexOf('patchSetup({', image);
  const cleanup = source.indexOf('removeLocalImageBestEffort(local);', image);
  const helper = source.slice(source.indexOf('function removeLocalImageBestEffort'), source.indexOf('async function stepImage'));
  assert.ok(patch >= 0 && image > patch && cleanup > image, '导入结果落盘早于本地缓存清理');
  assert.match(helper, /try \{ fs\.rmSync\(local, \{ force: true \}\); \} catch/, '本地缓存清理要吞掉 EPERM 等异常');
  assert.equal((source.match(/fs\.rmSync\(local/g) || []).length, 1, '三处本地镜像清理都走尽力删除助手');
});

test('rmSync 抛 EPERM 时：imageId/deployRegion 已落盘且 image 步不失败', async () => {
  const local = prepare('success');
  const result = await deploy.runNext();

  assert.equal(rmAttempts, 1, '仍尝试清理本地 qcow2');
  assert.equal(result.status, 'idle', '清理失败不能让 image 步报错');
  assert.equal(result.error, '');
  assert.equal(result.steps.find((s) => s.id === 'image').status, 'done');
  const setup = readJson(SETUP_FILE);
  assert.equal(setup.imageId, 'm-imported-fake', '导入结果必须已落盘');
  assert.equal(setup.deployRegion, 'cn-shanghai');
  assert.equal(setup.imageObject, IMAGE_NAME);
  assert.equal(setup.imageBucketRegion, 'cn-shanghai');
  assert.equal(fs.existsSync(local), true, '被占用文件保持原样，未影响已导入结果');
});

test('ImportImage 报 RAM 角色错误且 rmSync 抛 EPERM：原角色提示不被清理异常盖掉', async () => {
  const local = prepare('role-error');
  const result = await deploy.runNext();

  assert.equal(rmAttempts, 1, '失败路径也尝试清理本地 qcow2');
  assert.equal(result.status, 'error');
  assert.equal(result.steps.find((s) => s.id === 'image').status, 'error');
  assert.match(result.error, /AliyunECSImageImportDefaultRole/, '原 RAM 角色提示要保留');
  assert.doesNotMatch(result.error, /EPERM/, '清理异常不能覆盖原错误');
  assert.equal(readJson(SETUP_FILE).imageId, undefined, '导入没成功不能落 imageId');
  assert.equal(fs.existsSync(local), true);
});

test('ImportImage 没返回 ImageId 且 rmSync 抛 EPERM：原错误不被清理异常盖掉', async () => {
  const local = prepare('no-image-id');
  const result = await deploy.runNext();

  assert.equal(rmAttempts, 1, '缺 ImageId 路径也尝试清理本地 qcow2');
  assert.equal(result.status, 'error');
  assert.match(result.error, /导入镜像没返回 ImageId/, '原错误要保留');
  assert.doesNotMatch(result.error, /EPERM/);
  assert.equal(readJson(SETUP_FILE).imageId, undefined);
  assert.equal(fs.existsSync(local), true);
});

test('本地 qcow2 可删时，导入结果落盘后照常清掉缓存', async () => {
  const local = prepare('success');
  rmFail = false;
  const result = await deploy.runNext();

  assert.equal(rmAttempts, 1);
  assert.equal(result.steps.find((s) => s.id === 'image').status, 'done');
  assert.equal(readJson(SETUP_FILE).imageId, 'm-imported-fake');
  assert.equal(fs.existsSync(local), false, '正常情况下缓存还是会被删掉');
});
