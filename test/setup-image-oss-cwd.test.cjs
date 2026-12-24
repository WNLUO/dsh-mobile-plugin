// 本次改动：反馈 7261:21829 —— 上传镜像的 aliyun oss cp 子进程改以镜像私有目录为 cwd，
// 宿主进程 cwd 不可写时 ossutil 仍能建 .ossutil_checkpoint；守卫钉住 cwd 与原命令参数不变。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-image-oss-cwd-'));
const BIN = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-image-oss-cwd-bin-'));
const HOST_CWD = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-image-oss-cwd-host-'));
const CALLS = path.join(HOME, 'cli-calls.log');
const SETUP_FILE = path.join(HOME, 'mobile-setup-state.json');
const DEPLOY_FILE = path.join(HOME, 'mobile-deploy-state.json');
const IMAGE_DIR = path.join(HOME, 'mobile-deploy-image');
process.env.DSH_HOME = HOME;
const oldPath = process.env.PATH;
const oldCwd = process.cwd();
process.env.PATH = `${BIN}${path.delimiter}${oldPath || ''}`;
process.chdir(HOST_CWD);
fs.chmodSync(HOST_CWD, 0o500);

const setupImage = require('../lib/agent/setup-image.js');
setupImage.imageReady = async () => true;
setupImage.ensureImageFile = async () => ({ ok: true, cached: true });

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function seedSetup(overrides = {}) {
  writeJson(SETUP_FILE, {
    region: 'cn-chengdu',
    workspace: '/tmp/workspace',
    model: 'test-model',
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

/** 假 CLI：oss cp 在 cwd 建/删 .ossutil_checkpoint 复现 ossutil 行为；其余命令照常记录。 */
function writeFakeCli() {
  const cli = [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> "${CALLS}"`,
    `printf 'cwd=%s\\n' "$PWD" >> "${CALLS}"`,
    'case "$*" in',
    '  *"oss cp "*)',
    '    mkdir .ossutil_checkpoint 2>/dev/null || {',
    "      printf 'ERROR: mkdir .ossutil_checkpoint: Access is denied.\\n' >&2; exit 1;",
    '    }',
    '    rmdir .ossutil_checkpoint ;;',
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
  fs.chmodSync(HOST_CWD, 0o700);
  process.chdir(oldCwd);
  process.env.PATH = oldPath;
  fs.rmSync(HOME, { recursive: true, force: true });
  fs.rmSync(BIN, { recursive: true, force: true });
  fs.rmSync(HOST_CWD, { recursive: true, force: true });
});

test('宿主 cwd 不可写时 oss cp 在私有镜像目录建检查点，命令参数不变', async () => {
  writeFakeCli();
  fs.rmSync(CALLS, { force: true });
  seedSetup();
  seedDeploy();
  const deploy = await import('../lib/agent/setup-deploy.js');

  await deploy.runNext();

  const lines = fs.readFileSync(CALLS, 'utf8').trim().split('\n');
  const cpAt = lines.findIndex((line) => /^oss cp /.test(line));
  assert.ok(cpAt >= 0, '镜像步骤要跑到 oss cp');
  assert.equal(lines[cpAt + 1], `cwd=${fs.realpathSync(IMAGE_DIR)}`, 'oss cp 的 cwd 必须是可写的镜像私有目录');
  assert.equal(deploy.state().steps.find((step) => step.id === 'image').status, 'done', 'ossutil 在 cwd 建检查点必须成功，镜像步骤走完');

  const bucket = JSON.parse(fs.readFileSync(SETUP_FILE, 'utf8')).imageBucket;
  assert.equal(lines[cpAt], [
    'oss', 'cp', path.join(IMAGE_DIR, setupImage.IMAGE_NAME),
    `oss://${bucket}/${setupImage.IMAGE_NAME}`,
    '--region', 'cn-chengdu', '--sign-version', 'v4', '--profile', 'opc-test',
  ].join(' '), 'oss cp 的命令参数与 V4 签名保持不变');
  assert.doesNotMatch(lines[cpAt], /--checkpoint-dir/, '不靠额外参数绕开检查点目录');

  const mbAt = lines.findIndex((line) => /^oss mb /.test(line));
  assert.ok(mbAt >= 0, '建桶仍照常执行');
  assert.equal(lines[mbAt + 1], `cwd=${fs.realpathSync(HOST_CWD)}`, '只有 oss cp 传可写 cwd，其余命令语义不变');
});
