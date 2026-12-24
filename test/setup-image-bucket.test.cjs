// 本次改动：反馈 5752:17351 —— 清桶改两阶段（先删对象并清未完成分片、再删空桶），守卫钉住分片清理参数与带真原因的失败文案。
// 2026-12-18：导入镜像的临时 OSS 桶在建桶成功时就要落盘，上传断线后重试要能按记录清掉，
// 不能等 ImportImage 成功才记——否则旧桶和残留分片留在用户账号里没人知道。
// 本次改动：反馈 7123:21417 —— 建桶落盘改为只合入本步字段，钉住落盘顺序与步骤级地域。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { IMAGE_SOURCES } = require('../lib/agent/setup-image.js');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-image-bucket-'));
const BIN = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-image-bucket-bin-'));
const CALLS = path.join(HOME, 'cli-calls.log');
process.env.DSH_HOME = HOME;
const oldPath = process.env.PATH;
process.env.PATH = `${BIN}${path.delimiter}${oldPath || ''}`;

const SETUP_FILE = path.join(HOME, 'mobile-setup-state.json');
const DEPLOY_FILE = path.join(HOME, 'mobile-deploy-state.json');
const STEP_IDS = ['precheck', 'image', 'instance', 'network', 'frps', 'writeback'];

/** 下载走 IPv4 优先传输，测试把镜像源临时指到本机只回 503 的服务，既断真网也让下载必然失败。 */
async function withFetch(_stub, run) {
  const original = IMAGE_SOURCES.slice();
  const server = http.createServer((_req, res) => { res.writeHead(503); res.end('not available'); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  IMAGE_SOURCES.length = 0;
  IMAGE_SOURCES.push(`http://127.0.0.1:${server.address().port}/alpine.qcow2`);
  try { return await run(); } finally {
    IMAGE_SOURCES.length = 0;
    IMAGE_SOURCES.push(...original);
    await new Promise((resolve) => server.close(resolve));
  }
}

// rm 假体：ok 全成功；objects 清对象/分片就失败；bucket 只在删桶那一步报 BucketNotEmpty。
// 其余命令只记录不执行，避免测试碰真的阿里云。
function writeFakeCli({ rm = 'ok' } = {}) {
  const bodies = {
    ok: '  exit 0',
    objects: "  printf 'Forbidden.RAM: denied\\n' >&2\n  exit 1",
    bucket: [
      '  case "$*" in',
      "    *-b*) printf 'BucketNotEmpty: The bucket you tried to delete is not empty\\n' >&2; exit 1 ;;",
      '    *) exit 0 ;;',
      '  esac',
    ].join('\n'),
  };
  const cli = [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> "${CALLS}"`,
    'if [ "$1" = "oss" ] && [ "$2" = "rm" ]; then',
    bodies[rm],
    'fi',
    "printf '{}\\n'",
    '',
  ].join('\n');
  fs.writeFileSync(path.join(BIN, 'aliyun'), cli);
  fs.chmodSync(path.join(BIN, 'aliyun'), 0o755);
  const curl = ['#!/bin/sh', `printf '%s\\n' "curl $*" >> "${CALLS}"`, 'exit 1', ''].join('\n');
  fs.writeFileSync(path.join(BIN, 'curl'), curl);
  fs.chmodSync(path.join(BIN, 'curl'), 0o755);
}

function calls() {
  try { return fs.readFileSync(CALLS, 'utf8'); } catch { return ''; }
}

function seedSetup(overrides = {}) {
  const setup = {
    region: 'cn-shanghai',
    workspace: '/tmp/workspace',
    model: 'test-model',
    imageBucket: 'dsh-mobile-old',
    imageBucketRegion: 'cn-chengdu',
    imageObject: 'alpine.qcow2',
    ...overrides,
  };
  fs.writeFileSync(SETUP_FILE, `${JSON.stringify(setup, null, 2)}\n`);
}

function seedDeploy() {
  fs.writeFileSync(DEPLOY_FILE, `${JSON.stringify({
    status: 'idle', step: 0,
    steps: STEP_IDS.map((id) => ({ id, label: id, status: id === 'precheck' ? 'done' : 'pending' })),
    error: '', notice: '', updatedAt: Date.now(), generation: 3,
  }, null, 2)}\n`);
}

function readSetup() {
  return JSON.parse(fs.readFileSync(SETUP_FILE, 'utf8'));
}

test.after(() => {
  process.env.PATH = oldPath;
  fs.rmSync(HOME, { recursive: true, force: true });
  fs.rmSync(BIN, { recursive: true, force: true });
});

test('上次上传断线留下的桶：重跑镜像步骤先按记录的地域删掉，再走下载', async () => {
  writeFakeCli();
  fs.rmSync(CALLS, { force: true });
  seedSetup();
  seedDeploy();
  const deploy = await import('../lib/agent/setup-deploy.js');

  await withFetch(async () => tinyHtml(), () => deploy.runNext());

  assert.match(calls(), /oss rm .*dsh-mobile-old/, '重跑要按记录删掉旧临时桶');
  assert.match(calls(), /oss rm .*--region cn-chengdu/, '删桶要用建桶时记的地域，不能拿当前地域');
  const lines = calls().split('\n').filter((line) => /oss rm .*dsh-mobile-old/.test(line));
  assert.equal(lines.length, 2, '两阶段：先删对象和分片，再删桶');
  assert.match(lines[0], / -a( |$)/, '第一阶段要带 --all-type 清掉未完成分片');
  assert.match(lines[0], / -r( |$)/, '第一阶段递归删对象');
  assert.doesNotMatch(lines[0], / -b( |$)/, '第一阶段不删桶，桶里还没清空');
  assert.match(lines[1], / -b( |$)/, '第二阶段单独删空桶');
  assert.doesNotMatch(calls(), /oss mb /, '旧桶清掉之前不许再建新桶');
  assert.equal(deploy.state().status, 'error', '清完旧桶后才开始下载镜像（假体下载必然失败）');
  assert.match(deploy.state().error, /系统镜像/, '失败点落在镜像下载');
  const setup = readSetup();
  assert.equal(setup.imageBucket, undefined, '桶删掉后记录也要清');
  assert.equal(setup.imageBucketRegion, undefined);
});

test('旧桶清不掉就停下并保留记录，不新建桶也不继续下载', async () => {
  writeFakeCli({ rm: 'objects' });
  fs.rmSync(CALLS, { force: true });
  seedSetup();
  seedDeploy();
  const deploy = await import('../lib/agent/setup-deploy.js');

  await deploy.runNext();
  const next = deploy.state();

  assert.equal(next.status, 'error');
  assert.match(next.notice, /临时 OSS 桶没清掉/);
  assert.match(next.notice, /未完成分片/, '失败要说清卡在清分片这一步');
  assert.match(next.notice, /Forbidden\.RAM/, 'CLI 的真实原因要带给用户');
  assert.doesNotMatch(calls(), /oss mb /, '清不掉旧桶时不能再建一个');
  assert.doesNotMatch(calls(), /^curl /m, '清桶失败应停在下载之前');
  const setup = readSetup();
  assert.equal(setup.imageBucket, 'dsh-mobile-old', '记录要留着让下一次重试接着清');
  assert.equal(setup.imageBucketRegion, 'cn-chengdu');
});

test('删空桶仍报 BucketNotEmpty：区分子片已清过并带上桶里的残留原因', async () => {
  writeFakeCli({ rm: 'bucket' });
  fs.rmSync(CALLS, { force: true });
  seedSetup();
  seedDeploy();
  const deploy = await import('../lib/agent/setup-deploy.js');

  await deploy.runNext();
  const next = deploy.state();

  assert.equal(next.status, 'error');
  assert.match(next.notice, /临时 OSS 桶没清掉/);
  assert.match(next.notice, /未完成分片都已清过/, '要说明分片不是原因，别再指回重试分片');
  assert.match(next.notice, /BucketNotEmpty/, '桶非空的真实原因要带给用户');
  assert.equal(readSetup().imageBucket, 'dsh-mobile-old');
});

test('镜像还在导入时不动它正在读的临时桶', async () => {
  writeFakeCli();
  fs.rmSync(CALLS, { force: true });
  seedSetup({ imageId: 'm-pending' });
  seedDeploy();
  const deploy = await import('../lib/agent/setup-deploy.js');

  await withFetch(async () => tinyHtml(), () => deploy.runNext());

  assert.doesNotMatch(calls(), /oss rm /, '导入中的镜像还要读桶，不能提前删');
  const setup = readSetup();
  assert.equal(setup.imageBucket, 'dsh-mobile-old', '记录留着，等镜像导入完再清');
});

test('reset 只清部署状态，临时桶记录留给下一次镜像步骤清', async () => {
  writeFakeCli();
  fs.rmSync(CALLS, { force: true });
  seedSetup();
  seedDeploy();
  const deploy = await import('../lib/agent/setup-deploy.js');

  deploy.resetState();

  const setup = readSetup();
  assert.equal(setup.imageBucket, 'dsh-mobile-old', 'reset 不能把临时桶记录一起丢掉');
  assert.equal(setup.imageBucketRegion, 'cn-chengdu');
});

test('建桶成功立刻落桶名与地域，且在上传命令之前', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy.js'), 'utf8');
  const mb = source.indexOf("ossArgs('mb'");
  const record = source.indexOf('patchSetup({ imageBucket: bucket', mb);
  const regionAt = source.indexOf('imageBucketRegion: stepRegion', record);
  const write = source.indexOf('})', regionAt);
  const cp = source.indexOf("ossArgs('cp'", mb);
  assert.ok(mb >= 0, '镜像步骤要先建临时桶');
  assert.ok(record > mb, '建桶成功后立刻落桶名');
  assert.ok(regionAt > record, '同一处记下建桶地域');
  assert.ok(write > regionAt, '两个字段写回前都要赋值');
  assert.ok(cp > write, '必须在上传分片之前落盘，上传断线才会留下记录');
});
