// 2026-12-18：known_hosts 路径含单引号会让 OpenSSH 解析失败；残留清理被占用不能中断已校验的安装。
// 2026-12-18：把参数构造与 EPERM 容错钉在真实函数行为上，变异掉就红。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');
const childProcess = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const { FRP_VERSION } = require('../lib/frpc/provision.cjs');
const REAL_RM_SYNC = fs.rmSync;
const TEMP_DIRS = [];
const QUOTE_MARK = "o'brien";

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

test.after(() => {
  for (const dir of TEMP_DIRS) {
    try { REAL_RM_SYNC(dir, { recursive: true, force: true }); } catch { /* 清不掉不影响别处 */ }
  }
});

// DSH_HOME 故意带单引号：复现 O'Brien 这类 Windows 用户目录，dshHome() 按调用时读 env。
const PREVIOUS_HOME = process.env.DSH_HOME;
process.env.DSH_HOME = tempDir(`dsh-knownhosts-${QUOTE_MARK}-`);
test.after(() => {
  if (PREVIOUS_HOME === undefined) delete process.env.DSH_HOME;
  else process.env.DSH_HOME = PREVIOUS_HOME;
});

function compile(relative, transform) {
  const filename = path.join(ROOT, relative);
  const source = fs.readFileSync(filename, 'utf8');
  const changed = transform(source);
  const mod = new Module(filename, module);
  mod.filename = filename;
  mod.paths = Module._nodeModulePaths(path.dirname(filename));
  mod._compile(changed, filename);
  return { changed, exports: mod.exports };
}

/** 模块在加载时就把 execFile 抄进局部常量，所以要在加载前挂假体，加载后立刻还原。 */
function loadWithExecFile(relative, transform, exportNames, onExec) {
  const calls = [];
  const original = childProcess.execFile;
  childProcess.execFile = (bin, args, _opts, cb) => {
    calls.push({ bin, args });
    if (onExec && onExec(bin, args, cb)) return;
    cb(null, 'alpine', '');
  };
  try {
    const extra = exportNames.map((name) => `module.exports.${name} = ${name};`).join('\n');
    const compiled = compile(relative, (src) => `${transform(src)}\n${extra}\n`);
    return { ...compiled, calls };
  } finally {
    childProcess.execFile = original;
  }
}

function optionValues(args) {
  const values = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '-o' && i + 1 < args.length) values.push(args[i + 1]);
  }
  return values;
}

/** 只看 -o 值：-i 的 identityfile 路径含单引号不受影响，不能一起禁掉。 */
function assertSafeKnownHosts(args, label) {
  const values = optionValues(args).filter((value) => value.startsWith('UserKnownHostsFile='));
  assert.deepEqual(values, ['UserKnownHostsFile=none'], `${label}：known_hosts 只给标准 none`);
  assert.ok(!optionValues(args).some((value) => value.includes(QUOTE_MARK)), `${label}：-o 选项不能带含单引号的用户目录`);
}

const REVERT_SERVER_KNOWN_HOSTS = (src) => {
  const needle = "'-o', 'UserKnownHostsFile=none', '-o', 'ConnectTimeout=15'";
  assert.ok(src.includes(needle), '变异点必须命中当前实现');
  return src.replaceAll(needle, "'-o', `UserKnownHostsFile=${knownHostsFile()}`, '-o', 'ConnectTimeout=15'");
};
const REVERT_FRPC_KNOWN_HOSTS = (src) => {
  const needle = "'-o', 'UserKnownHostsFile=none',";
  assert.ok(src.includes(needle), '变异点必须命中当前实现');
  return src.replace(needle, "'-o', `UserKnownHostsFile=${path.join(paths.dshHome(), 'mobile-deploy-known_hosts')}`,");
};

test('ssh 参数构造：known_hosts 固定 none，含单引号的用户目录不进 OpenSSH', async () => {
  const loaded = loadWithExecFile('lib/agent/setup-deploy-server.js', (src) => src, ['ssh']);
  await loaded.exports.ssh('192.0.2.10', 'id -un');
  const call = loaded.calls[0];
  assert.equal(call.bin, 'ssh');
  assertSafeKnownHosts(call.args, 'ssh');
  assert.ok(call.args.includes('StrictHostKeyChecking=no'));
  assert.ok(call.args.includes(path.join(process.env.DSH_HOME, 'mobile-deploy-key.pem')), 'identityfile 仍走真实私钥路径');
});

test('scp 参数构造：同样不把含单引号的 known_hosts 路径交给 OpenSSH', async () => {
  const loaded = loadWithExecFile('lib/agent/setup-deploy-server.js', (src) => src, ['scp']);
  await loaded.exports.scp('192.0.2.10', ['frps']);
  const call = loaded.calls[0];
  assert.equal(call.bin, 'scp');
  assertSafeKnownHosts(call.args, 'scp');
});

test('sshLogin 参数构造：设备接入握手也不受单引号用户目录影响', async () => {
  const loaded = loadWithExecFile('lib/agent/setup-frpc.js', (src) => src, ['sshLogin']);
  const result = await loaded.exports.sshLogin('192.0.2.10');
  assert.deepEqual(result, { ok: true });
  const call = loaded.calls[0];
  assert.equal(call.bin, 'ssh');
  assertSafeKnownHosts(call.args, 'sshLogin');
});

test('变异 A：setup-deploy-server 改回裸拼路径，ssh/scp 新断言转红', async () => {
  const loaded = loadWithExecFile('lib/agent/setup-deploy-server.js', REVERT_SERVER_KNOWN_HOSTS, ['ssh', 'scp']);
  await loaded.exports.ssh('192.0.2.10', 'id -un');
  await loaded.exports.scp('192.0.2.10', ['frps']);
  assert.equal(loaded.calls.length, 2);
  assert.throws(() => assertSafeKnownHosts(loaded.calls[0].args, 'ssh 变异'), /known_hosts 只给标准 none|单引号/);
  assert.throws(() => assertSafeKnownHosts(loaded.calls[1].args, 'scp 变异'), /known_hosts 只给标准 none|单引号/);
});

test('变异 A：setup-frpc 改回裸拼路径，sshLogin 新断言转红', async () => {
  const loaded = loadWithExecFile('lib/agent/setup-frpc.js', REVERT_FRPC_KNOWN_HOSTS, ['sshLogin']);
  await loaded.exports.sshLogin('192.0.2.10');
  assert.throws(() => assertSafeKnownHosts(loaded.calls[0].args, 'sshLogin 变异'), /known_hosts 只给标准 none|单引号/);
});

const FAKE_ARCHIVE = Buffer.from('fake-frps-archive-for-cleanup-guard');
const FAKE_HASH = crypto.createHash('sha256').update(FAKE_ARCHIVE).digest('hex');

/** 这一轮只盯清理，传一份同哈希的假包给真正的 verifyArchive，不碰公网、也不绕过校验函数。 */
const KEEP_VERIFY = (src) => {
  const needle = 'verifyArchive(archive, FRP_LINUX_ASSET.sha256);';
  assert.ok(src.includes(needle), '校验调用必须在当前实现里');
  return src.replace(needle, `verifyArchive(archive, '${FAKE_HASH}');`);
};
const REVERT_CLEANUP = (src) => {
  const first = 'try { fs.rmSync(archive, { force: true }); } catch { /* 占着就下次再清 */ }';
  const second = 'try { fs.rmSync(path.join(dir, `frp_${FRP_VERSION}_linux_amd64`), { recursive: true, force: true }); } catch { /* 同上 */ }';
  assert.ok(src.includes(first) && src.includes(second), '变异点必须命中当前实现');
  return src
    .replace(first, 'fs.rmSync(archive, { force: true });')
    .replace(second, 'fs.rmSync(path.join(dir, `frp_${FRP_VERSION}_linux_amd64`), { recursive: true, force: true });');
};

async function prepareWithCleanupError(transform) {
  const home = tempDir('dsh-cleanup-');
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const work = path.join(home, 'mobile-deploy-frp');
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(work, 'frp.tar.gz'), FAKE_ARCHIVE);

  const onExec = (bin, args, cb) => {
    if (bin !== 'tar') return false;
    const extracted = path.join(work, `frp_${FRP_VERSION}_linux_amd64`);
    fs.mkdirSync(extracted, { recursive: true });
    fs.writeFileSync(path.join(extracted, 'frps'), 'fake-frps-binary');
    cb(null, '', '');
    return true;
  };
  const loaded = loadWithExecFile('lib/agent/setup-deploy-server.js',
    (src) => KEEP_VERIFY(transform(src)), ['prepareFiles'], onExec);

  const rmTargets = [];
  const originalRmSync = fs.rmSync;
  fs.rmSync = (target, _opts) => {
    rmTargets.push(String(target));
    const error = new Error('EPERM: operation not permitted, unlink');
    error.code = 'EPERM';
    throw error;
  };
  try {
    const secret = await loaded.exports.prepareFiles();
    return { secret, rmTargets, work };
  } finally {
    fs.rmSync = originalRmSync;
    if (previous === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previous;
  }
}

async function assertPrepareSurvivesCleanupError(transform = (src) => src) {
  const { secret, rmTargets, work } = await prepareWithCleanupError(transform);
  assert.match(secret, /^[0-9a-f]{48}$/);
  assert.ok(rmTargets.some((target) => target.endsWith('frp.tar.gz')), '确实走到了归档清理');
  assert.ok(rmTargets.some((target) => target.includes(`frp_${FRP_VERSION}_linux_amd64`)), '确实走到了解包目录清理');
  assert.ok(fs.existsSync(path.join(work, 'frps')), '已落盘的二进制还在');
  assert.ok(fs.existsSync(path.join(work, 'frps.toml')), '配置照常写完');
}

test('prepareFiles：归档/解包清理抛 EPERM 仍完成安装，不中断已校验的 frps', async () => {
  await assertPrepareSurvivesCleanupError();
});

test('变异 B：清理改回裸 rmSync，EPERM 打断 prepareFiles', async () => {
  await assert.rejects(assertPrepareSurvivesCleanupError(REVERT_CLEANUP), /EPERM/);
});
