// 本次改动：一键搭建三处非交互 SSH/SCP 补 -o IdentitiesOnly=yes 的守卫与变异证明，避免 ssh-agent 身份耗尽 MaxAuthTries。
// 本次改动：反馈 8087:23833 —— 非交互 ssh 不再用 -n 关 stdin（Windows OpenSSH 7.7p1 带 -n 跑完不退出），改由 exec 主动 end stdin；守卫相应改成「不许带 -n + stdin 必须被关」。
// 本次改动：反馈 7237:21741 —— 补非交互 ssh 的 -n 守卫与去 -n 变异证明，stdin 上传路径不许带 -n。
// 本次改动：反馈 5843 —— prepareFiles 不再把 frps 写进本机部署目录，清理用例改成断言二进制不落盘、校验过的归档留作缓存。
// 2026-12-20：反馈 5661:17007 —— 清理用例的假包换成真 tar.gz，跟着 prepareFiles 的内存解包走，不再造 tar 假体。
// 2026-12-18：known_hosts 路径含单引号会让 OpenSSH 解析失败；残留清理被占用不能中断已校验的安装。
// 2026-12-18：把参数构造与 EPERM 容错钉在真实函数行为上，变异掉就红。
// 2026-12-18：frps 下载改走 provision 多源后，清理用例改用注入的 fetch/asset，不再依赖 curl 假体。
// 2026-12-18：反馈 4955/4959/4061 族 —— Windows 用私钥前收紧 ACL，ssh 报私钥权限时给中文和可照抄命令。
// 2026-12-18：反馈 4970/4973 —— Win32-OpenSSH 不认 none，守卫改钉平台空设备；Host key 失败不再被 ConnectTimeout 误判成超时。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Module = require('node:module');
const childProcess = require('node:child_process');
const zlib = require('node:zlib');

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
  const closedStdin = [];
  const original = childProcess.execFile;
  childProcess.execFile = (bin, args, _opts, cb) => {
    calls.push({ bin, args });
    const child = { stdin: { on() {}, end() { closedStdin.push(bin); } } };
    if (onExec && onExec(bin, args, cb)) return child;
    cb(null, 'alpine', '');
    return child;
  };
  try {
    const extra = exportNames.map((name) => `module.exports.${name} = ${name};`).join('\n');
    const compiled = compile(relative, (src) => `${transform(src)}\n${extra}\n`);
    return { ...compiled, calls, closedStdin };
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

const CURRENT_KNOWN_HOSTS = process.platform === 'win32' ? 'NUL' : '/dev/null';

/** 只看 -o 值：-i 的 identityfile 路径含单引号不受影响，不能一起禁掉。 */
function assertSafeKnownHosts(args, label, expected = CURRENT_KNOWN_HOSTS) {
  const values = optionValues(args).filter((value) => value.startsWith('UserKnownHostsFile='));
  assert.deepEqual(values, [`UserKnownHostsFile=${expected}`], `${label}：known_hosts 按平台取空设备 ${expected}`);
  assert.ok(!optionValues(args).some((value) => value.includes(QUOTE_MARK)), `${label}：-o 选项不能带含单引号的用户目录`);
}

/**
 * 非交互 ssh 的 stdin 要关，但不能用 -n：Windows 自带的 OpenSSH 7.7p1 带 -n 时命令跑完不退出，
 * 只能等超时（反馈 8087:23833）。现在由 exec() 主动 end stdin，参数里不许再出现 -n。
 */
function assertClosedStdin(args, label) {
  assert.ok(!args.includes('-n'), `${label}：不许带 -n（7.7p1 会卡到超时），stdin 改由 exec 主动关闭`);
}

/** stdin 必须真的被关掉：假体记录 exec 有没有调 child.stdin.end()。 */
function assertStdinEnded(closed, label) {
  assert.ok(closed.length >= 1, `${label}：exec 必须主动关闭子进程 stdin（等价 -n，但不触发 7.7p1 的卡死）`);
}

/** 只认 -i 指定的部署私钥：agent 里多身份时 OpenSSH 默认全试，会在真正私钥前耗尽服务端 MaxAuthTries。 */
function assertIdentitiesOnly(args, label) {
  assert.equal(optionValues(args).filter((value) => value === 'IdentitiesOnly=yes').length, 1,
    `${label}：必须只带一个 -o IdentitiesOnly=yes，按 -o 值传入`);
}

/** known_hosts 取值直接读 process.platform，切一下就能验 Windows 分支，不改实现。 */
async function withPlatform(platform, fn) {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...descriptor, value: platform });
  try { return await fn(); } finally { Object.defineProperty(process, 'platform', descriptor); }
}

const SERVER_KNOWN_HOSTS_NEEDLE = "'-o', `UserKnownHostsFile=${knownHostsFile()}`, '-o', 'ConnectTimeout=15'";

const REVERT_SERVER_TO_NONE = (src) => {
  assert.ok(src.includes(SERVER_KNOWN_HOSTS_NEEDLE), '变异点必须命中当前实现');
  return src.replaceAll(SERVER_KNOWN_HOSTS_NEEDLE, "'-o', 'UserKnownHostsFile=none', '-o', 'ConnectTimeout=15'");
};
const REVERT_SERVER_TO_PATH = (src) => {
  assert.ok(src.includes(SERVER_KNOWN_HOSTS_NEEDLE), '变异点必须命中当前实现');
  return src.replaceAll(SERVER_KNOWN_HOSTS_NEEDLE, "'-o', `UserKnownHostsFile=${path.join(paths.dshHome(), 'mobile-deploy-known_hosts')}`, '-o', 'ConnectTimeout=15'");
};

const FRPC_KNOWN_HOSTS_NEEDLE = "'-o', `UserKnownHostsFile=${knownHostsFile()}`,"

const SERVER_NO_STDIN_NEEDLE = 'return exec(bin, sshArgs(ip, command), timeout)';
const FRPC_NO_STDIN_NEEDLE = 'const child = execFile(bin, [\n      \'-i\', keyFile(),';
const SERVER_STDIN_END_NEEDLE = 'try { child.stdin.end(); } catch';
const FRPC_STDIN_END_NEEDLE = 'child.stdin.end();';
const SERVER_IDENTITIES_NEEDLE = "'-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes'";
const FRPC_IDENTITIES_NEEDLE = "      '-o', 'IdentitiesOnly=yes',\n";

const REVERT_SERVER_IDENTITIES = (src) => {
  assert.ok(src.includes(SERVER_IDENTITIES_NEEDLE), '变异点必须命中当前实现');
  return src.replaceAll(SERVER_IDENTITIES_NEEDLE, "'-o', 'BatchMode=yes'");
};
const REVERT_FRPC_IDENTITIES = (src) => {
  assert.ok(src.includes(FRPC_IDENTITIES_NEEDLE), '变异点必须命中当前实现');
  return src.replace(FRPC_IDENTITIES_NEEDLE, '');
};

const REVERT_FRPC_TO_NONE = (src) => {
  assert.ok(src.includes(FRPC_KNOWN_HOSTS_NEEDLE), '变异点必须命中当前实现');
  return src.replace(FRPC_KNOWN_HOSTS_NEEDLE, "'-o', 'UserKnownHostsFile=none',");
};
const REVERT_FRPC_TO_PATH = (src) => {
  assert.ok(src.includes(FRPC_KNOWN_HOSTS_NEEDLE), '变异点必须命中当前实现');
  return src.replace(FRPC_KNOWN_HOSTS_NEEDLE, "'-o', `UserKnownHostsFile=${path.join(paths.dshHome(), 'mobile-deploy-known_hosts')}`,");
};

test('ssh 参数构造：known_hosts 取平台空设备，含单引号的用户目录不进 OpenSSH', async () => {
  const loaded = loadWithExecFile('lib/agent/setup-deploy-server.js', (src) => src, ['ssh']);
  await loaded.exports.ssh('192.0.2.10', 'id -un');
  const call = loaded.calls[0];
  assert.equal(call.bin, 'ssh');
  assertClosedStdin(call.args, 'ssh');
  assertStdinEnded(loaded.closedStdin, 'ssh');
  assertSafeKnownHosts(call.args, 'ssh');
  assertIdentitiesOnly(call.args, 'ssh');
  assert.ok(call.args.includes('StrictHostKeyChecking=no'));
  assert.ok(call.args.includes(path.join(process.env.DSH_HOME, 'mobile-deploy-key.pem')), 'identityfile 仍走真实私钥路径');
});

test('setup 记下独立私钥路径后，ssh / scp / sshLogin 三处 identityfile 一致走这份私钥', async () => {
  const setupFile = path.join(process.env.DSH_HOME, 'mobile-setup-state.json');
  const custom = path.join(process.env.DSH_HOME, 'mobile-deploy-key-dsh-mobile-beijing.pem');
  fs.writeFileSync(setupFile, JSON.stringify({ keyPairName: 'dsh-mobile-beijing', keyFile: custom }));
  try {
    const server = loadWithExecFile('lib/agent/setup-deploy-server.js', (src) => src, ['ssh', 'scp']);
    await server.exports.ssh('192.0.2.10', 'id -un');
    await server.exports.scp('192.0.2.10', ['frps']);
    const frpc = loadWithExecFile('lib/agent/setup-frpc.js', (src) => src, ['sshLogin']);
    await frpc.exports.sshLogin('192.0.2.10');
    for (const call of [...server.calls, ...frpc.calls]) {
      assert.ok(call.args.includes(custom), `${call.bin} 的 identityfile 必须走 setup 当前私钥`);
      assertIdentitiesOnly(call.args, call.bin);
    }
  } finally {
    fs.rmSync(setupFile, { force: true });
  }
});

test('scp 参数构造：同样不把含单引号的 known_hosts 路径交给 OpenSSH', async () => {
  const loaded = loadWithExecFile('lib/agent/setup-deploy-server.js', (src) => src, ['scp']);
  await loaded.exports.scp('192.0.2.10', ['frps']);
  const call = loaded.calls[0];
  assert.equal(call.bin, 'scp');
  assertSafeKnownHosts(call.args, 'scp');
  assertIdentitiesOnly(call.args, 'scp');
});

test('sshLogin 参数构造：设备接入握手也不受单引号用户目录影响', async () => {
  const loaded = loadWithExecFile('lib/agent/setup-frpc.js', (src) => src, ['sshLogin']);
  const result = await loaded.exports.sshLogin('192.0.2.10');
  assert.deepEqual(result, { ok: true });
  const call = loaded.calls[0];
  assert.equal(call.bin, 'ssh');
  assertClosedStdin(call.args, 'sshLogin');
  assertStdinEnded(loaded.closedStdin, 'sshLogin');
  assertSafeKnownHosts(call.args, 'sshLogin');
  assertIdentitiesOnly(call.args, 'sshLogin');
});

test('变异：给 ssh 塞回 -n，关闭 stdin 断言转红（7.7p1 会卡死）', async () => {
  const loaded = loadWithExecFile('lib/agent/setup-deploy-server.js', (src) => {
    assert.ok(src.includes(SERVER_NO_STDIN_NEEDLE), '变异点必须命中当前实现');
    return src.replace(SERVER_NO_STDIN_NEEDLE, "return exec(bin, ['-n', ...sshArgs(ip, command)], timeout)");
  }, ['ssh']);
  await loaded.exports.ssh('192.0.2.10', 'id -un');
  assert.throws(() => assertClosedStdin(loaded.calls[0].args, 'ssh 变异'), /不许带 -n/);
});

test('变异：给 sshLogin 塞回 -n，关闭 stdin 断言转红', async () => {
  const loaded = loadWithExecFile('lib/agent/setup-frpc.js', (src) => {
    assert.ok(src.includes(FRPC_NO_STDIN_NEEDLE), '变异点必须命中当前实现');
    return src.replace(FRPC_NO_STDIN_NEEDLE, "const child = execFile(bin, [\n      '-n',\n      '-i', keyFile(),");
  }, ['sshLogin']);
  await loaded.exports.sshLogin('192.0.2.10');
  assert.throws(() => assertClosedStdin(loaded.calls[0].args, 'sshLogin 变异'), /不许带 -n/);
});

test('变异：ssh 不再关 stdin，stdin 关闭断言转红', async () => {
  const loaded = loadWithExecFile('lib/agent/setup-deploy-server.js', (src) => {
    assert.ok(src.includes(SERVER_STDIN_END_NEEDLE), '变异点必须命中当前实现');
    return src.replace(SERVER_STDIN_END_NEEDLE, 'try { } catch');
  }, ['ssh']);
  await loaded.exports.ssh('192.0.2.10', 'id -un');
  assert.throws(() => assertStdinEnded(loaded.closedStdin, 'ssh 变异'), /必须主动关闭子进程 stdin/);
});

test('变异：sshLogin 不再关 stdin，stdin 关闭断言转红', async () => {
  const loaded = loadWithExecFile('lib/agent/setup-frpc.js', (src) => {
    assert.ok(src.includes(FRPC_STDIN_END_NEEDLE), '变异点必须命中当前实现');
    return src.replace(FRPC_STDIN_END_NEEDLE, '');
  }, ['sshLogin']);
  await loaded.exports.sshLogin('192.0.2.10');
  assert.throws(() => assertStdinEnded(loaded.closedStdin, 'sshLogin 变异'), /必须主动关闭子进程 stdin/);
});

test('变异：撤掉 setup-deploy-server 的 IdentitiesOnly=yes，ssh/scp 断言转红', async () => {
  const loaded = loadWithExecFile('lib/agent/setup-deploy-server.js', REVERT_SERVER_IDENTITIES, ['ssh', 'scp']);
  await loaded.exports.ssh('192.0.2.10', 'id -un');
  await loaded.exports.scp('192.0.2.10', ['frps']);
  assert.equal(loaded.calls.length, 2);
  assert.throws(() => assertIdentitiesOnly(loaded.calls[0].args, 'ssh 变异'), /IdentitiesOnly=yes/);
  assert.throws(() => assertIdentitiesOnly(loaded.calls[1].args, 'scp 变异'), /IdentitiesOnly=yes/);
});

test('变异：撤掉 setup-frpc 的 IdentitiesOnly=yes，sshLogin 断言转红', async () => {
  const loaded = loadWithExecFile('lib/agent/setup-frpc.js', REVERT_FRPC_IDENTITIES, ['sshLogin']);
  await loaded.exports.sshLogin('192.0.2.10');
  assert.throws(() => assertIdentitiesOnly(loaded.calls[0].args, 'sshLogin 变异'), /IdentitiesOnly=yes/);
});

test('Windows 上 known_hosts 取 NUL：Win32-OpenSSH 不认 none', async () => {
  await withPlatform('win32', async () => {
    const server = loadWithExecFile('lib/agent/setup-deploy-server.js', (src) => src, ['ssh', 'scp']);
    await server.exports.ssh('192.0.2.10', 'id -un');
    await server.exports.scp('192.0.2.10', ['frps']);
    assertSafeKnownHosts(server.calls.find((call) => call.bin === 'ssh').args, 'ssh win32', 'NUL');
    assertSafeKnownHosts(server.calls.find((call) => call.bin === 'scp').args, 'scp win32', 'NUL');
    assertIdentitiesOnly(server.calls.find((call) => call.bin === 'ssh').args, 'ssh win32');
    assertIdentitiesOnly(server.calls.find((call) => call.bin === 'scp').args, 'scp win32');

    const frpc = loadWithExecFile('lib/agent/setup-frpc.js', (src) => src, ['sshLogin']);
    await frpc.exports.sshLogin('192.0.2.10');
    assertSafeKnownHosts(frpc.calls[0].args, 'sshLogin win32', 'NUL');
    assertIdentitiesOnly(frpc.calls[0].args, 'sshLogin win32');
  });
});

test('变异 A：setup-deploy-server 把 known_hosts 改回 none，ssh/scp 断言转红', async () => {
  const loaded = loadWithExecFile('lib/agent/setup-deploy-server.js', REVERT_SERVER_TO_NONE, ['ssh', 'scp']);
  await loaded.exports.ssh('192.0.2.10', 'id -un');
  await loaded.exports.scp('192.0.2.10', ['frps']);
  assert.equal(loaded.calls.length, 2);
  assert.throws(() => assertSafeKnownHosts(loaded.calls[0].args, 'ssh 变异'), /known_hosts 按平台取空设备/);
  assert.throws(() => assertSafeKnownHosts(loaded.calls[1].args, 'scp 变异'), /known_hosts 按平台取空设备/);
});

test('变异 A：setup-deploy-server 改回裸拼路径，ssh/scp 断言转红', async () => {
  const loaded = loadWithExecFile('lib/agent/setup-deploy-server.js', REVERT_SERVER_TO_PATH, ['ssh', 'scp']);
  await loaded.exports.ssh('192.0.2.10', 'id -un');
  await loaded.exports.scp('192.0.2.10', ['frps']);
  assert.equal(loaded.calls.length, 2);
  assert.throws(() => assertSafeKnownHosts(loaded.calls[0].args, 'ssh 变异'), /known_hosts 按平台取空设备|单引号/);
  assert.throws(() => assertSafeKnownHosts(loaded.calls[1].args, 'scp 变异'), /known_hosts 按平台取空设备|单引号/);
});

test('变异 B：setup-frpc 把 known_hosts 改回 none，sshLogin 断言转红', async () => {
  const loaded = loadWithExecFile('lib/agent/setup-frpc.js', REVERT_FRPC_TO_NONE, ['sshLogin']);
  await loaded.exports.sshLogin('192.0.2.10');
  assert.throws(() => assertSafeKnownHosts(loaded.calls[0].args, 'sshLogin 变异'), /known_hosts 按平台取空设备/);
});

test('变异 B：setup-frpc 改回裸拼路径，sshLogin 断言转红', async () => {
  const loaded = loadWithExecFile('lib/agent/setup-frpc.js', REVERT_FRPC_TO_PATH, ['sshLogin']);
  await loaded.exports.sshLogin('192.0.2.10');
  assert.throws(() => assertSafeKnownHosts(loaded.calls[0].args, 'sshLogin 变异'), /known_hosts 按平台取空设备|单引号/);
});

/** 复现现场：error.message 里是「Command failed: <整条 ssh 命令>」，命令里带 ConnectTimeout；stderr 才是真原因。 */
const HOST_KEY_ERROR = (bin, _args, cb) => {
  if (bin !== 'ssh') return false;
  const error = new Error('Command failed: ssh -i key -o UserKnownHostsFile=NUL -o ConnectTimeout=8 -o BatchMode=yes alpine@192.0.2.10 id -un\nHost key verification failed.');
  error.code = 255;
  cb(error, '', 'Host key verification failed.');
  return true;
};

test('sshLogin 失败分类：Host key verification failed 如实报出，不因命令行的 ConnectTimeout 被算成超时', async () => {
  const loaded = loadWithExecFile('lib/agent/setup-frpc.js', (src) => src, ['sshLogin'], HOST_KEY_ERROR);
  const result = await loaded.exports.sshLogin('192.0.2.10');
  assert.equal(result.ok, false);
  assert.match(result.detail, /Host key verification failed/);
  assert.doesNotMatch(result.detail, /超时/);
});

test('sshLogin 失败分类：真正的超时仍报 SSH 连接超时', async () => {
  const killed = loadWithExecFile('lib/agent/setup-frpc.js', (src) => src, ['sshLogin'], (bin, _args, cb) => {
    if (bin !== 'ssh') return false;
    const error = new Error('Command failed: ssh -i key -o ConnectTimeout=8 alpine@192.0.2.10 id -un');
    error.killed = true;
    cb(error, '', '');
    return true;
  });
  assert.equal((await killed.exports.sshLogin('192.0.2.10')).detail, 'SSH 连接超时');

  const timedOut = loadWithExecFile('lib/agent/setup-frpc.js', (src) => src, ['sshLogin'], (bin, _args, cb) => {
    if (bin !== 'ssh') return false;
    const error = new Error('Command failed: ssh -i key -o ConnectTimeout=8 alpine@192.0.2.10 id -un');
    error.code = 255;
    cb(error, '', 'ssh: connect to host 192.0.2.10 port 22: Connection timed out');
    return true;
  });
  assert.equal((await timedOut.exports.sshLogin('192.0.2.10')).detail, 'SSH 连接超时');
});

const LOOSEN_TIMEOUT = (src) => {
  const rawNeedle = "const raw = String(stderr || '').trim() || String(error?.message || error || '');";
  const timedNeedle = "const timedOut = error?.killed === true || error?.code === 'ETIMEDOUT'\n        || /\\b(?:Connection|Operation) timed out\\b/i.test(raw);";
  assert.ok(src.includes(rawNeedle) && src.includes(timedNeedle), '变异点必须命中当前实现');
  return src
    .replace(rawNeedle, "const raw = String(error?.message || error || '');")
    .replace(timedNeedle, 'const timedOut = /timed?\\s*out|timeout/i.test(raw);');
};

test('变异：把超时匹配放宽回 /timeout/，Host key 失败被误报超时，断言必须红', async () => {
  const loaded = loadWithExecFile('lib/agent/setup-frpc.js', LOOSEN_TIMEOUT, ['sshLogin'], HOST_KEY_ERROR);
  const result = await loaded.exports.sshLogin('192.0.2.10');
  assert.equal(result.detail, 'SSH 连接超时', '变异后命令行里的 ConnectTimeout 被当成超时，说明守卫依赖的正是精确匹配');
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

/** 造一个真的 frp.tar.gz（含 frps 条目），内存解包用例用；照 frpc-provision.test.cjs 的同类写法。 */
function tarHeader(name, size, mode = 0o755, type = '0') {
  const buf = Buffer.alloc(512, 0);
  const oct = (off, len, value) => {
    const text = value.toString(8).padStart(len - 1, '0');
    buf.write(text, off, 'ascii');
    buf[off + len - 1] = 0;
  };
  buf.write(name, 0, 'utf8');
  oct(100, 8, mode);
  oct(108, 8, 0);
  oct(116, 8, 0);
  oct(124, 12, size);
  oct(136, 12, 0);
  buf.fill(0x20, 148, 156);
  buf.write(type, 156, 'ascii');
  buf.write('ustar', 257, 'ascii');
  buf[262] = 0;
  buf.write('00', 263, 'ascii');
  let sum = 0;
  for (const byte of buf) sum += byte;
  buf.write(sum.toString(8).padStart(6, '0'), 148, 'ascii');
  buf[154] = 0;
  buf[155] = 0x20;
  return buf;
}

function makeTarGz(entries) {
  const parts = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.content, 'utf8');
    parts.push(tarHeader(entry.name, data.length));
    parts.push(data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(parts));
}

const FAKE_ARCHIVE = makeTarGz([{ name: `frp_${FRP_VERSION}_linux_amd64/frps`, content: 'fake-frps-binary' }]);
const FAKE_HASH = crypto.createHash('sha256').update(FAKE_ARCHIVE).digest('hex');

/** 这一轮只盯清理：注入一份同哈希的假包给真正的下载与 verifyArchive，不碰公网、也不绕过校验函数。 */
const FAKE_ASSET = { ...ASSETS['linux-x64'], sha256: FAKE_HASH };
const REVERT_CLEANUP = (src) => {
  const second = 'try { fs.rmSync(path.join(dir, `frp_${FRP_VERSION}_linux_amd64`), { recursive: true, force: true }); } catch { /* 同上 */ }';
  assert.ok(src.includes(second), '变异点必须命中当前实现');
  return src.replace(second, 'fs.rmSync(path.join(dir, `frp_${FRP_VERSION}_linux_amd64`), { recursive: true, force: true });');
};

async function prepareWithCleanupError(transform) {
  const home = tempDir('dsh-cleanup-');
  const previous = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const work = path.join(home, 'mobile-deploy-frp');
  fs.mkdirSync(work, { recursive: true });

  const loaded = loadWithExecFile('lib/agent/setup-deploy-server.js', transform, ['prepareFiles']);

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
  assert.ok(rmTargets.some((target) => target.includes(`frp_${FRP_VERSION}_linux_amd64`)), '确实走到了解包目录清理');
  assert.ok(fs.existsSync(path.join(work, 'frp.tar.gz')), '校验过的归档留着当预取缓存');
  assert.ok(!fs.existsSync(path.join(work, 'frps')), 'frps 只留在内存，本机部署目录没有可被删的二进制');
  assert.ok(fs.existsSync(path.join(work, 'frps.toml')), '配置照常写完');
}

test('prepareFiles：解包残留清理抛 EPERM 仍完成安装，不中断已校验的 frps', async () => {
  await assertPrepareSurvivesCleanupError();
});

test('变异 B：清理改回裸 rmSync，EPERM 打断 prepareFiles', async () => {
  await assert.rejects(assertPrepareSurvivesCleanupError(REVERT_CLEANUP), /EPERM/);
});
