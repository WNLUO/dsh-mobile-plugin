// 2026-12-18：known_hosts 路径含单引号会让 OpenSSH 解析失败；残留清理被占用不能中断已校验的安装。
// 2026-12-18：把参数构造与 EPERM 容错钉在真实函数行为上，变异掉就红。
// 2026-12-18：frps 下载改走 provision 多源后，清理用例改用注入的 fetch/asset，不再依赖 curl 假体。
// 2026-12-18：反馈 4955/4959/4061 族 —— Windows 用私钥前收紧 ACL，ssh 报私钥权限时给中文和可照抄命令。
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
const { FRP_VERSION, ASSETS } = require('../lib/frpc/provision.cjs');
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

const KEY_PATH = path.join(process.env.DSH_HOME, 'mobile-deploy-key.pem');

function assertKeyAcl(calls) {
  const call = calls.find((entry) => entry.bin === 'icacls');
  assert.ok(call, 'Windows 上用私钥前要跑一次 icacls');
  assert.equal(call.args[0], KEY_PATH, '收紧的必须是这把私钥');
  assert.deepEqual(call.args.slice(1, 3), ['/inheritance:r', '/grant:r'], '先去继承再授权');
  assert.ok(call.args.includes('SYSTEM:R') && call.args.includes('Administrators:R'), '保留系统与服务账号');
  assert.ok(call.args.some((arg) => arg.endsWith(':R') && !/^(SYSTEM|Administrators)/.test(arg)), '只留当前用户读');
}

/** 只把平台判断改成 Windows，其余逻辑保持真实：真机上 macOS 不会跑 icacls。 */
const FORCE_WINDOWS_ACL = (src) => {
  const needle = "if (platform !== 'win32' || keyFileLocked === file) return;";
  assert.ok(src.includes(needle), '变异点必须命中当前实现');
  return src.replace(needle, 'if (keyFileLocked === file) return;');
};

test('Windows 上用私钥前 best-effort 收紧 ACL：去继承、只留当前用户读 + SYSTEM + Administrators', async () => {
  const loaded = loadWithExecFile('lib/agent/setup-deploy-server.js', FORCE_WINDOWS_ACL, ['ssh']);
  await loaded.exports.ssh('192.0.2.10', 'id -un');
  assertKeyAcl(loaded.calls);
  assert.equal(loaded.calls.filter((entry) => entry.bin === 'icacls').length, 1, '同一份私钥只收紧一次');
});

test('变异：拿掉用私钥前的 ACL 收紧，icacls 断言转红', async () => {
  const loaded = loadWithExecFile('lib/agent/setup-deploy-server.js', (src) => {
    const forced = FORCE_WINDOWS_ACL(src);
    assert.ok(forced.includes('lockDownKeyFile(keyFile());'), '变异点必须命中当前实现');
    return forced.replaceAll('lockDownKeyFile(keyFile());', ';');
  }, ['ssh']);
  await loaded.exports.ssh('192.0.2.10', 'id -un');
  assert.equal(loaded.calls.some((entry) => entry.bin === 'icacls'), false);
  assert.throws(() => assertKeyAcl(loaded.calls), /icacls/);
});

test('icacls 失败静默继续：不阻断 ssh 连接', async () => {
  const loaded = loadWithExecFile('lib/agent/setup-deploy-server.js', (src) => src, ['lockDownKeyFile']);
  assert.doesNotThrow(() => loaded.exports.lockDownKeyFile(KEY_PATH, {
    platform: 'win32',
    run: () => { throw new Error('icacls 不存在'); },
  }));
});

test('ssh 报私钥权限过宽：补中文说明和可照抄的 icacls 命令，无关错误原样返回', async () => {
  const loaded = loadWithExecFile('lib/agent/setup-deploy-server.js', (src) => src, ['sshFailure']);
  const friendly = loaded.exports.sshFailure(new Error('Bad permissions. Try removing permissions for user: S-1-5-32-545 @@@\nUNPROTECTED PRIVATE KEY FILE!'));
  assert.match(friendly.message, /Windows 的 OpenSSH 认为这份私钥权限太宽/);
  assert.match(friendly.message, /icacls ".*mobile-deploy-key\.pem" \/inheritance:r \/grant:r/);
  assert.match(friendly.message, /管理员身份打开 PowerShell/, '要说清怎么执行');
  const plain = new Error('Connection closed by 22');
  assert.equal(loaded.exports.sshFailure(plain), plain, '无关错误不额外加戏');
});

test('ssh 失败原文含私钥权限时，抛出的错误带中文说明', async () => {
  const loaded = loadWithExecFile('lib/agent/setup-deploy-server.js', (src) => src, ['ssh'], (bin, args, cb) => {
    if (bin !== 'ssh') return false;
    cb(new Error('Bad permissions'), '', 'Bad permissions @@@ UNPROTECTED PRIVATE KEY FILE!');
    return true;
  });
  await assert.rejects(loaded.exports.ssh('192.0.2.10', 'id -un'), /OpenSSH 认为这份私钥权限太宽[\s\S]*icacls/);
});

const FAKE_ARCHIVE = Buffer.from('fake-frps-archive-for-cleanup-guard');
const FAKE_HASH = crypto.createHash('sha256').update(FAKE_ARCHIVE).digest('hex');

/** 这一轮只盯清理：注入一份同哈希的假包给真正的下载与 verifyArchive，不碰公网、也不绕过校验函数。 */
const FAKE_ASSET = { ...ASSETS['linux-x64'], sha256: FAKE_HASH };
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

  const onExec = (bin, args, cb) => {
    if (bin !== 'tar') return false;
    const extracted = path.join(work, `frp_${FRP_VERSION}_linux_amd64`);
    fs.mkdirSync(extracted, { recursive: true });
    fs.writeFileSync(path.join(extracted, 'frps'), 'fake-frps-binary');
    cb(null, '', '');
    return true;
  };
  const loaded = loadWithExecFile('lib/agent/setup-deploy-server.js', transform, ['prepareFiles'], onExec);

  const rmTargets = [];
  const originalRmSync = fs.rmSync;
  fs.rmSync = (target, _opts) => {
    rmTargets.push(String(target));
    const error = new Error('EPERM: operation not permitted, unlink');
    error.code = 'EPERM';
    throw error;
  };
  try {
    const secret = await loaded.exports.prepareFiles({
      asset: FAKE_ASSET,
      fetchImpl: async () => ({ ok: true, status: 200, arrayBuffer: async () => FAKE_ARCHIVE }),
    });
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
