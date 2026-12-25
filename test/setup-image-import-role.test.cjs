// 本次改动：镜像导入服务角色已存在时补挂 AliyunECSImageImportRolePolicy，已挂载报错按成功处理；守卫钉住 GetRole/CreateRole 两条路径都走同一挂载出口与错误边界。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-image-import-role-'));
const BIN = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-image-import-role-bin-'));
const CALLS = path.join(HOME, 'cli-calls.log');
const SETUP_FILE = path.join(HOME, 'mobile-setup-state.json');
const DEPLOY_FILE = path.join(HOME, 'mobile-deploy-state.json');
process.env.DSH_HOME = HOME;
const oldPath = process.env.PATH;
process.env.PATH = `${BIN}${path.delimiter}${oldPath || ''}`;

const setupImage = require('../lib/agent/setup-image.js');
setupImage.imageReady = async () => true;
setupImage.ensureImageFile = async () => ({ ok: true, cached: true });

const ROLE = 'AliyunECSImageImportDefaultRole';
const ATTACH_PREFIX = 'ram AttachPolicyToRole --PolicyType System --PolicyName AliyunECSImageImportRolePolicy --RoleName ' + ROLE;

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function seedSetup() {
  writeJson(SETUP_FILE, {
    region: 'cn-chengdu',
    workspace: '/tmp/workspace',
    model: 'test-model',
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

function calls() {
  try { return fs.readFileSync(CALLS, 'utf8').trim().split('\n').filter(Boolean); } catch { return []; }
}

/** 假 CLI：按场景让 GetRole / AttachPolicyToRole 成败，其余命令只记录不碰真阿里云。 */
function writeFakeCli({ getRole = 'ok', attach = 'ok' } = {}) {
  const getRoleBody = getRole === 'missing'
    ? "    printf 'EntityNotExist.Role: Role not found\\n' >&2\n    exit 1 ;;"
    : "    printf '{}\\n'\n    exit 0 ;;";
  const attachBodies = {
    ok: "    printf '{}\\n'\n    exit 0 ;;",
    exists: "    printf 'EntityAlreadyExists: policy already attached\\n' >&2\n    exit 1 ;;",
    'exists-cn': "    printf '策略已存在\\n' >&2\n    exit 1 ;;",
    denied: "    printf 'Forbidden.RAM: no AttachPolicyToRole permission\\n' >&2\n    exit 1 ;;",
  };
  const cli = [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> "${CALLS}"`,
    'case "$*" in',
    `  *"ram GetRole "*)`,
    getRoleBody,
    '  *"ram AttachPolicyToRole "*)',
    attachBodies[attach],
    '  *"ecs DescribeImages"*)',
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

test('角色已存在时也会调用 AttachPolicyToRole 补挂系统策略，再导入镜像', async () => {
  writeFakeCli({ getRole: 'ok', attach: 'ok' });
  fs.rmSync(CALLS, { force: true });
  seedSetup();
  seedDeploy();
  const deploy = await import('../lib/agent/setup-deploy.js');

  await deploy.runNext();

  const lines = calls();
  assert.equal(lines.filter((line) => line.startsWith(`ram GetRole --RoleName ${ROLE} `)).length, 1, '先查角色是否存在');
  assert.equal(lines.filter((line) => /^ram CreateRole /.test(line)).length, 0, '角色已存在就不再建角色');
  assert.equal(lines.filter((line) => line.startsWith(ATTACH_PREFIX)).length, 1, '角色已存在也要补挂 AliyunECSImageImportRolePolicy');
  const attachAt = lines.findIndex((line) => line.startsWith(ATTACH_PREFIX));
  const importAt = lines.findIndex((line) => /^ecs ImportImage /.test(line));
  assert.ok(importAt >= 0 && attachAt >= 0 && attachAt < importAt, '补挂策略要在 ImportImage 之前');
  assert.equal(deploy.state().steps.find((step) => step.id === 'image').status, 'done', '镜像导入照常完成');
});

test('重复挂载报 EntityAlreadyExists 按成功处理，不中断导入', async () => {
  writeFakeCli({ getRole: 'ok', attach: 'exists' });
  fs.rmSync(CALLS, { force: true });
  seedSetup();
  seedDeploy();
  const deploy = await import('../lib/agent/setup-deploy.js');

  await deploy.runNext();

  const lines = calls();
  assert.equal(lines.filter((line) => line.startsWith(ATTACH_PREFIX)).length, 1, '仍发起一次挂载尝试');
  assert.ok(lines.some((line) => /^ecs ImportImage /.test(line)), '已挂载报错不能挡住 ImportImage');
  assert.equal(deploy.state().steps.find((step) => step.id === 'image').status, 'done');
  assert.equal(JSON.parse(fs.readFileSync(SETUP_FILE, 'utf8')).imageId, 'm-imported');
});

test('重复挂载报中文「已存在」按成功处理，不中断导入', async () => {
  writeFakeCli({ getRole: 'ok', attach: 'exists-cn' });
  fs.rmSync(CALLS, { force: true });
  seedSetup();
  seedDeploy();
  const deploy = await import('../lib/agent/setup-deploy.js');

  await deploy.runNext();

  assert.ok(calls().some((line) => /^ecs ImportImage /.test(line)), '中文已存在报错同样不中断');
  assert.equal(deploy.state().steps.find((step) => step.id === 'image').status, 'done');
});

test('GetRole 失败新建角色后同样走公共出口补挂策略', async () => {
  writeFakeCli({ getRole: 'missing', attach: 'ok' });
  fs.rmSync(CALLS, { force: true });
  seedSetup();
  seedDeploy();
  const deploy = await import('../lib/agent/setup-deploy.js');

  await deploy.runNext();

  const lines = calls();
  const createAt = lines.findIndex((line) => /^ram CreateRole /.test(line));
  const attachAt = lines.findIndex((line) => line.startsWith(ATTACH_PREFIX));
  const importAt = lines.findIndex((line) => /^ecs ImportImage /.test(line));
  assert.ok(createAt >= 0 && attachAt > createAt && importAt > attachAt, '新建角色后仍按顺序补挂策略再导入');
  assert.equal(deploy.state().steps.find((step) => step.id === 'image').status, 'done');
});

test('非已存在类的挂载失败照常中断部署，不误吞权限错误', async () => {
  writeFakeCli({ getRole: 'ok', attach: 'denied' });
  fs.rmSync(CALLS, { force: true });
  seedSetup();
  seedDeploy();
  const deploy = await import('../lib/agent/setup-deploy.js');

  await deploy.runNext();

  assert.equal(deploy.state().status, 'error');
  assert.match(deploy.state().notice || '', /Forbidden\.RAM/);
  assert.doesNotMatch(calls().join('\n'), /^ecs ImportImage /m, '真权限错误应停在导入之前');
});
