// 本次改动：反馈 6260 —— 假 CLI 只认 DeleteKeyPairs 且校验 --KeyPairNames 是合法 JSON 数组，断言同步收紧。
// 2026-12-21：写私钥前的 icacls 必须同步跑完，不能再让异步调用与写入竞态（首次创建实例 EPERM）。
// 2026-12-19：反馈 5546 —— 换地域清掉密钥记录后重写同一份私钥，会被上次收紧的只读 ACL 挡住（EPERM）。
// 这里锁住：写前恢复写权限、写完仍收紧、写失败登记待清理密钥对且不静默。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const childProcess = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const BIN = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-keyfile-write-bin-'));
const CALLS = path.join(BIN, 'cli-calls.log');
const TEMP_DIRS = [];
const OLD_PATH = process.env.PATH;
const OLD_PLATFORM = Object.getOwnPropertyDescriptor(process, 'platform');

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

/** 每个用例一份独立 DSH_HOME：私钥路径与 setup 状态互不串。 */
function useHome(prefix = 'dsh-keyfile-write-') {
  const home = tempDir(prefix);
  process.env.DSH_HOME = home;
  fs.rmSync(CALLS, { force: true });
  return home;
}

function keyPath() { return path.join(process.env.DSH_HOME, 'mobile-deploy-key.pem'); }
function setupFile() { return path.join(process.env.DSH_HOME, 'mobile-setup-state.json'); }

function writeSetup(value) {
  fs.writeFileSync(setupFile(), `${JSON.stringify(value, null, 2)}\n`);
}

function readSetup() {
  return JSON.parse(fs.readFileSync(setupFile(), 'utf8'));
}

function readCalls() {
  try { return fs.readFileSync(CALLS, 'utf8').trim().split('\n').filter(Boolean); } catch { return []; }
}

// 假 CLI 只认 CreateKeyPair 的私钥和 DeleteKeyPairs 的合法 JSON 数组，其余命令一律报错，不碰真的阿里云。
function writeFakeCli() {
  const check = path.join(BIN, 'check-delete-keypairs.js');
  fs.writeFileSync(check, [
    "const fs = require('node:fs');",
    'const args = process.argv.slice(2);',
    'const i = args.indexOf("--KeyPairNames");',
    'let names;',
    'try { names = JSON.parse(args[i + 1]); } catch { process.exit(1); }',
    'const pending = JSON.parse(fs.readFileSync(process.env.DSH_HOME + "/mobile-setup-state.json", "utf8")).keyPairPending;',
    'if (i < 0 || !Array.isArray(names) || names.length !== 1 || names[0] !== pending?.name) process.exit(1);',
    "console.log('{}');",
    '',
  ].join('\n'));
  const cli = [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> "${CALLS}"`,
    'if [ "$1" = "ecs" ] && [ "$2" = "CreateKeyPair" ]; then',
    "  printf '{\"PrivateKeyBody\":\"fake-private-key\"}\\n'",
    '  exit 0',
    'fi',
    'if [ "$1" = "ecs" ] && [ "$2" = "DeleteKeyPairs" ]; then',
    `  node "${check}" "$@"`,
    '  exit $?',
    'fi',
    "printf '假 CLI 不认命令：%s\\n' \"$2\" >&2",
    'exit 1',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(BIN, 'aliyun'), cli);
  fs.chmodSync(path.join(BIN, 'aliyun'), 0o755);
}

function compile(relative, exportNames, transform = (src) => src) {
  const filename = path.join(ROOT, relative);
  const source = transform(fs.readFileSync(filename, 'utf8'));
  const extra = exportNames.map((name) => `module.exports.${name} = ${name};`).join('\n');
  const mod = new Module(filename, module);
  mod.filename = filename;
  mod.paths = Module._nodeModulePaths(path.dirname(filename));
  mod._compile(`${source}\n${extra}\n`, filename);
  return mod.exports;
}

function withPlatform(platform, fn) {
  Object.defineProperty(process, 'platform', { ...OLD_PLATFORM, value: platform });
  return Promise.resolve().then(fn).finally(() => Object.defineProperty(process, 'platform', OLD_PLATFORM));
}

/** execFile 在 setup-deploy 加载时就被抄走，假体必须在编译前挂上、调用结束后再还原。 */
function withExecFile(fake, fn, syncFake) {
  const original = childProcess.execFile;
  const originalSync = childProcess.execFileSync;
  // 前面的用例已经把 setup-deploy-server 走 require 缓存加载过，它会一直用当时抄下的真 execFile；
  // 这里临时换一份新的，跑完再把原缓存放回去，别影响别的用例。
  const resolved = require.resolve(path.join(ROOT, 'lib', 'agent', 'setup-deploy-server.js'));
  const cached = require.cache[resolved];
  childProcess.execFile = fake;
  if (syncFake) childProcess.execFileSync = syncFake;
  delete require.cache[resolved];
  return Promise.resolve().then(fn).finally(() => {
    childProcess.execFile = original;
    childProcess.execFileSync = originalSync;
    delete require.cache[resolved];
    if (cached) require.cache[resolved] = cached;
  });
}

function windowAclCalls(calls) {
  return calls.filter((call) => call.bin === 'icacls');
}

test.before(() => {
  process.env.PATH = `${BIN}${path.delimiter}${OLD_PATH || ''}`;
  writeFakeCli();
});

test.after(() => {
  process.env.PATH = OLD_PATH;
  delete process.env.DSH_HOME;
  fs.rmSync(BIN, { recursive: true, force: true });
  for (const dir of TEMP_DIRS) {
    try {
      fs.chmodSync(dir, 0o755);
      fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* 清不掉不影响别处 */ }
  }
});

test('POSIX：只读私钥先恢复属主写位再写，落盘后仍是 0600', () => {
  if (process.platform === 'win32') return;
  useHome();
  const server = compile('lib/agent/setup-deploy-server.js', ['unlockKeyFile']);
  fs.writeFileSync(keyPath(), 'old-private-key\n', { mode: 0o600 });
  fs.chmodSync(keyPath(), 0o400);

  server.unlockKeyFile(keyPath(), { platform: 'darwin' });
  assert.doesNotThrow(() => fs.writeFileSync(keyPath(), 'new-private-key\n'), '恢复写权限后才能重写');
  assert.equal(fs.readFileSync(keyPath(), 'utf8'), 'new-private-key\n');
  assert.equal(fs.statSync(keyPath()).mode & 0o777, 0o600, '恢复时就把权限落到 0600，不能放开');
});

test('Windows：恢复写权限会清掉「已收紧」缓存，写完那次收紧仍会再跑', () => {
  const server = compile('lib/agent/setup-deploy-server.js', ['unlockKeyFile', 'lockDownKeyFile']);
  const calls = [];
  const run = (bin, args) => calls.push({ bin, args });
  const file = 'C:\\Users\\tester\\.dsh\\mobile-deploy-key.pem';

  server.lockDownKeyFile(file, { platform: 'win32', run });
  server.unlockKeyFile(file, { platform: 'win32', run });
  server.lockDownKeyFile(file, { platform: 'win32', run });

  assert.equal(calls.length, 3, '解锁后必须重新收紧，不能被 keyFileLocked 缓存跳过');
  assert.deepEqual(calls[1].args.slice(1, 3), ['/inheritance:r', '/grant:r'], '解锁也是先去掉继承再授权');
  assert.ok(calls[1].args.some((arg) => arg.endsWith(':F')), '解锁要恢复写权限');
  assert.ok(calls[2].args.includes('SYSTEM:R') && calls[2].args.includes('Administrators:R'), '写完仍收紧成只读');
});

test('换地域清掉密钥记录后，重写只读私钥不再撞 EPERM', async () => {
  useHome();
  writeSetup({
    region: 'cn-shanghai',
    deployRegion: 'cn-chengdu',
    workspace: '/tmp/workspace',
    keyPairName: 'dsh-mobile-old',
  });
  fs.writeFileSync(keyPath(), 'old-private-key\n', { mode: 0o600 });
  fs.chmodSync(keyPath(), 0o400);
  const deploy = compile('lib/agent/setup-deploy.js', ['ensureKeyPair', 'reconcileRegion']);

  assert.equal(await deploy.reconcileRegion(), true);
  assert.equal(readSetup().keyPairName, undefined, '换地域必须清掉旧地域的密钥记录');

  const name = await deploy.ensureKeyPair();
  assert.match(name, /^dsh-mobile-/);
  assert.equal(fs.readFileSync(keyPath(), 'utf8'), 'fake-private-key\n', '私钥要按新密钥对重写');
  assert.equal(fs.statSync(keyPath()).mode & 0o777, 0o600, '写完的私钥是 0600，不是原来的只读');
  const setup = readSetup();
  assert.equal(setup.keyPairName, name);
  assert.equal(setup.keyPairPending, undefined, '写成功就清掉待清理记录');
});

test('换地域只清密钥记录，待清理的密钥对按原地域留着', async () => {
  useHome();
  writeSetup({
    region: 'cn-shanghai',
    deployRegion: 'cn-chengdu',
    keyPairName: 'dsh-mobile-old',
    keyPairPending: { name: 'dsh-mobile-leaked', region: 'cn-chengdu' },
  });
  const deploy = compile('lib/agent/setup-deploy.js', ['reconcileRegion']);

  assert.equal(await deploy.reconcileRegion(), true);
  const setup = readSetup();
  assert.equal(setup.keyPairName, undefined);
  assert.deepEqual(setup.keyPairPending, { name: 'dsh-mobile-leaked', region: 'cn-chengdu' }, '删它要按建它的地域，不能跟着换地域丢记录');
});

test('Windows：写私钥前 icacls 同步跑完，写完后仍收紧 ACL', async () => {
  useHome();
  writeSetup({ region: 'cn-shanghai', deployRegion: 'cn-shanghai' });
  const events = [];
  const fake = (bin, args, _opts, cb) => {
    if (String(bin).includes('aliyun')) {
      cb(null, JSON.stringify({ PrivateKeyBody: 'fake-private-key' }), '');
      return;
    }
    events.push({ bin, args, sync: false });
    cb(null, '', '');
  };
  const fakeSync = (bin, args) => {
    events.push({ bin, args, sync: true });
    return '';
  };
  const originalWrite = fs.writeFileSync;
  fs.writeFileSync = function writeSpy(file, ...rest) {
    if (file === keyPath()) events.push({ write: true });
    return originalWrite.call(fs, file, ...rest);
  };

  try {
    await withExecFile(fake, () => withPlatform('win32', async () => {
      const deploy = compile('lib/agent/setup-deploy.js', ['ensureKeyPair']);
      await deploy.ensureKeyPair();
    }), fakeSync);
  } finally {
    fs.writeFileSync = originalWrite;
  }

  const acl = windowAclCalls(events);
  assert.equal(acl.length, 2, '写前解锁一次、写后收紧一次');
  const unlockAt = events.findIndex((event) => event.bin === 'icacls' && event.args.some((arg) => arg.endsWith(':F')));
  const writeAt = events.findIndex((event) => event.write === true);
  assert.ok(unlockAt >= 0, '写前要恢复完全控制');
  assert.ok(writeAt > unlockAt, 'icacls 必须在写私钥之前跑完');
  assert.equal(events[unlockAt].sync, true, '解锁必须同步完成，不能异步挂起后与写入竞态');
  assert.ok(acl[1].args.includes('SYSTEM:R') && acl[1].args.includes('Administrators:R'), '写完必须收回只读');
  assert.ok(acl[1].args.some((arg) => arg.endsWith(':R') && !/^(SYSTEM|Administrators)/.test(arg)), '只留当前用户读');
});

test('变异：去掉写前恢复写权限，重写只读私钥必须报错', async () => {
  useHome();
  writeSetup({ region: 'cn-shanghai', deployRegion: 'cn-shanghai' });
  fs.writeFileSync(keyPath(), 'old-private-key\n', { mode: 0o600 });
  fs.chmodSync(keyPath(), 0o400);
  const REMOVE_UNLOCK = (src) => {
    assert.ok(src.includes('    unlockKeyFile(keyFile());\n'), '变异点必须命中当前实现');
    return src.replace('    unlockKeyFile(keyFile());\n', '');
  };
  const deploy = compile('lib/agent/setup-deploy.js', ['ensureKeyPair'], REMOVE_UNLOCK);

  await assert.rejects(deploy.ensureKeyPair(), /私钥写入失败[\s\S]*(EACCES|EPERM)/, '没有写前解锁，只读私钥写不进去');
});

test('写私钥失败不静默：报错并登记待清理密钥对，下次先删掉它再重建', async () => {
  useHome();
  writeSetup({ region: 'cn-shanghai', deployRegion: 'cn-shanghai' });
  fs.mkdirSync(keyPath());
  const deploy = compile('lib/agent/setup-deploy.js', ['ensureKeyPair']);

  await assert.rejects(deploy.ensureKeyPair(), /私钥写入失败[\s\S]*(EISDIR|EACCES|EPERM)/);
  const failed = readSetup();
  assert.equal(failed.keyPairName, undefined, '没写成私钥不能把密钥对记成可用');
  assert.match(failed.keyPairPending?.name || '', /^dsh-mobile-/, '已创建的密钥对要登记，别留在云上没人知道');
  assert.equal(failed.keyPairPending?.region, 'cn-shanghai');

  fs.chmodSync(keyPath(), 0o755);
  fs.rmdirSync(keyPath());
  fs.rmSync(CALLS, { force: true });
  const name = await deploy.ensureKeyPair();

  const calls = readCalls();
  const deletion = `--KeyPairNames ${JSON.stringify([failed.keyPairPending.name])}`;
  const deleted = calls.findIndex((call) => call.startsWith('ecs DeleteKeyPairs ')
    && call.includes(`--RegionId ${failed.keyPairPending.region} `)
    && call.includes(deletion));
  const created = calls.findIndex((call) => call.includes('CreateKeyPair'));
  assert.ok(deleted >= 0, '重试要先删掉上次泄漏的密钥对');
  assert.ok(created > deleted, '删干净再建新的');
  assert.equal(readSetup().keyPairName, name);
  assert.equal(readSetup().keyPairPending, undefined);
  assert.equal(fs.statSync(keyPath()).mode & 0o777, 0o600);
});
