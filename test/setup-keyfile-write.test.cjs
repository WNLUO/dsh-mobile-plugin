// 本次改动：反馈 6260 —— 假 CLI 只认 DeleteKeyPairs 且校验 --KeyPairNames 是合法 JSON 数组，断言同步收紧。
// 本次改动：反馈 7347:22093 —— 需求变更：按地域/密钥对分文件避免回切覆盖旧私钥，守卫从钉死默认路径改为钉住独立私钥文件与 keyFiles 映射。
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

test('换地域清掉密钥记录后，新地域另写一份私钥，旧私钥原样留着', async () => {
  useHome();
  writeSetup({
    region: 'cn-shanghai',
    deployRegion: 'cn-chengdu',
    workspace: '/tmp/workspace',
    keyPairName: 'dsh-mobile-old',
  });
  const oldKeyPath = keyPath();
  fs.writeFileSync(oldKeyPath, 'old-private-key\n', { mode: 0o600 });
  fs.chmodSync(oldKeyPath, 0o400);
  const deploy = compile('lib/agent/setup-deploy.js', ['ensureKeyPair', 'reconcileRegion']);

  assert.equal(await deploy.reconcileRegion(), true);
  assert.equal(readSetup().keyPairName, undefined, '换地域必须清掉旧地域的密钥记录');

  const name = await deploy.ensureKeyPair();
  assert.match(name, /^dsh-mobile-/);
  // 需求变更：按地域/密钥对分文件避免回切覆盖旧私钥，老私钥一份不动。
  assert.equal(fs.readFileSync(oldKeyPath, 'utf8'), 'old-private-key\n', '旧私钥不能被新地域覆盖');
  const keyFile = path.join(process.env.DSH_HOME, `mobile-deploy-key-${name}.pem`);
  // 需求变更：按地域/密钥对分文件避免回切覆盖旧私钥，新地域写自己的私钥文件。
  assert.equal(fs.readFileSync(keyFile, 'utf8'), 'fake-private-key\n', '新密钥对写进独立私钥文件');
  assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600, '写完的私钥是 0600，不是原来的只读');
  const setup = readSetup();
  assert.equal(setup.keyPairName, name);
  assert.equal(setup.keyFile, keyFile);
  assert.deepEqual(setup.keyFiles['cn-chengdu'], { keyPairName: 'dsh-mobile-old', keyFile: oldKeyPath },
    '换地域前记下旧地域的密钥对与私钥路径，回切才能复用');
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
    // 需求变更：按地域/密钥对分文件避免回切覆盖旧私钥，私钥不再固定落在默认路径。
    if (String(file).endsWith('.pem')) events.push({ write: true });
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

  assertUnlockBeforeWrite(events);
});

function assertUnlockBeforeWrite(events) {
  const acl = windowAclCalls(events);
  assert.equal(acl.length, 2, '写前解锁一次、写后收紧一次');
  const unlockAt = events.findIndex((event) => event.bin === 'icacls' && event.args.some((arg) => arg.endsWith(':F')));
  const writeAt = events.findIndex((event) => event.write === true);
  assert.ok(unlockAt >= 0, '写前要恢复完全控制');
  assert.ok(writeAt > unlockAt, 'icacls 必须在写私钥之前跑完');
  assert.equal(events[unlockAt].sync, true, '解锁必须同步完成，不能异步挂起后与写入竞态');
  assert.ok(acl[1].args.includes('SYSTEM:R') && acl[1].args.includes('Administrators:R'), '写完必须收回只读');
  assert.ok(acl[1].args.some((arg) => arg.endsWith(':R') && !/^(SYSTEM|Administrators)/.test(arg)), '只留当前用户读');
}

test('变异：去掉写前恢复写权限，写前解锁断言转红', async () => {
  // 需求变更：按地域/密钥对分文件避免回切覆盖旧私钥，不再有「重写只读私钥」的场景，改钉写前解锁本身。
  useHome();
  writeSetup({ region: 'cn-shanghai', deployRegion: 'cn-shanghai' });
  const REMOVE_UNLOCK = (src) => {
    assert.ok(src.includes('    unlockKeyFile(file);\n'), '变异点必须命中当前实现');
    return src.replace('    unlockKeyFile(file);\n', '');
  };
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
    if (String(file).endsWith('.pem')) events.push({ write: true });
    return originalWrite.call(fs, file, ...rest);
  };

  try {
    await withExecFile(fake, () => withPlatform('win32', async () => {
      const deploy = compile('lib/agent/setup-deploy.js', ['ensureKeyPair'], REMOVE_UNLOCK);
      await deploy.ensureKeyPair();
    }), fakeSync);
  } finally {
    fs.writeFileSync = originalWrite;
  }

  assert.throws(() => assertUnlockBeforeWrite(events), /写前解锁一次、写后收紧一次/, '去掉解锁后写前解锁断言必须红');
});

test('写私钥失败不静默：报错并登记待清理密钥对，下次先删掉它再重建', async () => {
  useHome();
  writeSetup({ region: 'cn-shanghai', deployRegion: 'cn-shanghai' });
  // 需求变更：按地域/密钥对分文件避免回切覆盖旧私钥，写失败钉在真正的私钥文件上而不是默认路径。
  const originalWrite = fs.writeFileSync;
  let failOnce = true;
  fs.writeFileSync = function failPemWrite(file, ...rest) {
    if (failOnce && String(file).endsWith('.pem')) {
      failOnce = false;
      const error = new Error('EISDIR: illegal operation on a directory, open');
      error.code = 'EISDIR';
      throw error;
    }
    return originalWrite.call(fs, file, ...rest);
  };
  let deploy;
  try {
    deploy = compile('lib/agent/setup-deploy.js', ['ensureKeyPair']);
    await assert.rejects(deploy.ensureKeyPair(), /私钥写入失败[\s\S]*(EISDIR|EACCES|EPERM)/);
  } finally {
    fs.writeFileSync = originalWrite;
  }
  const failed = readSetup();
  assert.equal(failed.keyPairName, undefined, '没写成私钥不能把密钥对记成可用');
  assert.match(failed.keyPairPending?.name || '', /^dsh-mobile-/, '已创建的密钥对要登记，别留在云上没人知道');
  assert.equal(failed.keyPairPending?.region, 'cn-shanghai');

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
  // 需求变更：按地域/密钥对分文件避免回切覆盖旧私钥，权限断言改钉新建的独立私钥文件。
  assert.equal(fs.statSync(path.join(process.env.DSH_HOME, `mobile-deploy-key-${name}.pem`)).mode & 0o777, 0o600);
});

/** 让每次 CreateKeyPair 回一份带密钥对名的私钥，A→B→A 才能认出哪份私钥属于哪把密钥对。 */
function writeDistinctKeyCli() {
  const responder = path.join(BIN, 'respond-create-keypair.js');
  fs.writeFileSync(responder, [
    'const args = process.argv.slice(2);',
    "const name = args[args.indexOf('--KeyPairName') + 1];",
    "console.log(JSON.stringify({ PrivateKeyBody: 'private-key-' + name }));",
    '',
  ].join('\n'));
  const cli = [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> "${CALLS}"`,
    'if [ "$1" = "ecs" ] && [ "$2" = "CreateKeyPair" ]; then',
    `  node "${responder}" "$@"`,
    '  exit 0',
    'fi',
    "printf '假 CLI 不认命令：%s\\n' \"$2\" >&2",
    'exit 1',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(BIN, 'aliyun'), cli);
  fs.chmodSync(path.join(BIN, 'aliyun'), 0o755);
}

async function roundTripRegions(transform = (src) => src) {
  useHome();
  writeSetup({ region: 'cn-beijing', deployRegion: 'cn-beijing', workspace: '/tmp/workspace' });
  writeDistinctKeyCli();
  try {
    const deploy = compile('lib/agent/setup-deploy.js', ['ensureKeyPair', 'reconcileRegion'], transform);
    const kpA = await deploy.ensureKeyPair();
    const fileA = path.join(process.env.DSH_HOME, `mobile-deploy-key-${kpA}.pem`);
    const keyA = `private-key-${kpA}\n`;

    writeSetup({ ...readSetup(), region: 'cn-chengdu' });
    assert.equal(deploy.reconcileRegion(), true);
    const kpB = await deploy.ensureKeyPair();
    const fileB = path.join(process.env.DSH_HOME, `mobile-deploy-key-${kpB}.pem`);
    const keyB = `private-key-${kpB}\n`;

    writeSetup({ ...readSetup(), region: 'cn-beijing' });
    assert.equal(deploy.reconcileRegion(), true);
    fs.rmSync(CALLS, { force: true });
    const kpA2 = await deploy.ensureKeyPair();
    return { kpA, kpB, kpA2, fileA, fileB, keyA, keyB, callsAfterReturn: readCalls() };
  } finally {
    writeFakeCli();
  }
}

function assertRoundTrip(result) {
  assert.notEqual(result.kpB, result.kpA, '两个地域各有自己的密钥对');
  assert.equal(result.kpA2, result.kpA, '回切复用旧地域的密钥对，不重新 CreateKeyPair');
  assert.equal(result.callsAfterReturn.filter((call) => call.includes('CreateKeyPair')).length, 0, '回切没有调 CreateKeyPair');
  assert.equal(readSetup().keyFile, result.fileA, '回切后 setup 指回旧地域的私钥文件');
  assert.equal(fs.readFileSync(result.fileA, 'utf8'), result.keyA, '旧私钥文件内容完全没变');
  assert.equal(fs.readFileSync(result.fileB, 'utf8'), result.keyB, 'B 地域的私钥也独立留着');
}

test('A→B→A 回切：两地域各有独立私钥，回切复用旧密钥对且旧私钥内容不变', async () => {
  assertRoundTrip(await roundTripRegions());
});

test('老状态回切：换地域时记下默认私钥，回切复用原密钥对与默认私钥', async () => {
  useHome();
  writeSetup({ region: 'cn-beijing', deployRegion: 'cn-beijing', keyPairName: 'dsh-mobile-legacy' });
  const oldKeyPath = keyPath();
  fs.writeFileSync(oldKeyPath, 'legacy-private-key\n', { mode: 0o600 });
  writeDistinctKeyCli();
  try {
    const deploy = compile('lib/agent/setup-deploy.js', ['ensureKeyPair', 'reconcileRegion']);
    writeSetup({ ...readSetup(), region: 'cn-chengdu' });
    assert.equal(deploy.reconcileRegion(), true);
    const kpB = await deploy.ensureKeyPair();
    assert.equal(fs.readFileSync(oldKeyPath, 'utf8'), 'legacy-private-key\n', '老地域的默认私钥不能被新地域覆盖');

    writeSetup({ ...readSetup(), region: 'cn-beijing' });
    assert.equal(deploy.reconcileRegion(), true);
    fs.rmSync(CALLS, { force: true });
    assert.equal(await deploy.ensureKeyPair(), 'dsh-mobile-legacy', '回切复用老状态的密钥对');
    assert.equal(readCalls().filter((call) => call.includes('CreateKeyPair')).length, 0, '老状态回切也不重建密钥');
    assert.equal(readSetup().keyFile, oldKeyPath, '老状态回退默认私钥路径');
    assert.equal(fs.readFileSync(oldKeyPath, 'utf8'), 'legacy-private-key\n', '老私钥内容不变');
    assert.ok(fs.existsSync(path.join(process.env.DSH_HOME, `mobile-deploy-key-${kpB}.pem`)), '新地域另写独立私钥');
  } finally {
    writeFakeCli();
  }
});

test('三处 keyFile() 一致解析 setup.keyFile，老状态回退默认路径', () => {
  useHome();
  const defaultPath = keyPath();
  const custom = path.join(process.env.DSH_HOME, 'mobile-deploy-key-dsh-mobile-beijing.pem');
  const deploy = compile('lib/agent/setup-deploy.js', ['keyFile']);
  const server = compile('lib/agent/setup-deploy-server.js', ['keyFile', 'sshArgs']);
  const frpc = compile('lib/agent/setup-frpc.js', ['keyFile']);

  assert.equal(deploy.keyFile(), defaultPath);
  assert.equal(server.keyFile(), defaultPath);
  assert.equal(frpc.keyFile(), defaultPath);

  writeSetup({ keyPairName: 'kp-legacy' });
  assert.equal(deploy.keyFile(), defaultPath, '老状态没有 keyFile 时回退默认路径，兼容已部署实例');
  assert.equal(server.keyFile(), defaultPath);
  assert.equal(frpc.keyFile(), defaultPath);

  writeSetup({ keyPairName: 'dsh-mobile-beijing', keyFile: custom });
  assert.equal(deploy.keyFile(), custom);
  assert.equal(server.keyFile(), custom);
  assert.equal(frpc.keyFile(), custom);
  assert.equal(server.sshArgs('192.0.2.10', 'id -un')[1], custom, 'ssh 参数也用解析出的私钥路径');
});

test('变异：去掉 keyFiles 映射，A→B→A 回切重建密钥断言转红', async () => {
  const REMOVE_KEYFILES = (src) => {
    const ensureNeedle = '  latest.keyFiles = { ...(latest.keyFiles || {}), [currentRegion]: { keyPairName: name, keyFile: file } };\n';
    const reconcileNeedle = '    setup.keyFiles = { ...(setup.keyFiles || {}), [deployed]: { keyPairName: setup.keyPairName, keyFile: keyFile(setup) } };\n';
    assert.ok(src.includes(ensureNeedle) && src.includes(reconcileNeedle), '变异点必须命中当前实现');
    return src.replace(ensureNeedle, '').replace(reconcileNeedle, '');
  };
  const result = await roundTripRegions(REMOVE_KEYFILES);
  assert.throws(() => assertRoundTrip(result), /回切复用旧地域的密钥对/, '没有映射就回切不了旧密钥对，断言必须红');
});

test('变异：仍写死单路径私钥，A→B→A 回切覆盖旧私钥断言转红', async () => {
  const HARDCODE_SINGLE_KEYFILE = (src) => {
    const needle = '  const file = path.join(dshHome(), `mobile-deploy-key-${name}.pem`);\n';
    assert.ok(src.includes(needle), '变异点必须命中当前实现');
    return src
      .replace(needle, "  const file = path.join(dshHome(), 'mobile-deploy-key.pem');\n")
      .replace("{ mode: 0o600, flag: 'wx' }", '{ mode: 0o600 }');
  };
  const result = await roundTripRegions(HARDCODE_SINGLE_KEYFILE);
  assert.throws(() => assertRoundTrip(result), /回切后 setup 指回旧地域的私钥文件|旧私钥文件内容完全没变/,
    '写死单路径会覆盖旧私钥，断言必须红');
});
