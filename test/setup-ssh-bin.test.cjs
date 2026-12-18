// 2026-12-18：启动器拉起的宿主可能丢了 System32\OpenSSH，ssh / scp 不能只靠 PATH，找不到时也不能直出 spawn ENOENT。
'use strict';

/**
 * ssh / scp 定位的守卫。
 *
 * 现场：Windows 用户机器上系统自带 OpenSSH，但 DSH 宿主被启动器拉起时 PATH 被改写、没带
 * C:\Windows\System32\OpenSSH，一键搭建第 5 步和「设备接入」的 execFile('ssh') 直接 ENOENT。
 * 这里钉住「PATH 没有就去固定目录兜底」「都没有时给人话」，以及三处调用点都走同一份定位。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const childProcess = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const { sshBin, missingSshClient } = require('../lib/agent/ssh-bin.js');

test('PATH 能命中时仍返回裸命令名，保持 execFile 原来的解析方式', () => {
  const bin = sshBin('ssh', {
    platform: 'linux',
    env: { PATH: ['/nope', '/custom/bin'].join(path.delimiter) },
    exists: (file) => file === path.join('/custom/bin', 'ssh'),
  });
  assert.equal(bin, 'ssh');
});

test('PATH 里没有 ssh 时，Windows 兜底到 %SystemRoot%\\System32\\OpenSSH\\ssh.exe', () => {
  const root = 'C:\\Windows';
  const expected = path.join(root, 'System32', 'OpenSSH', 'ssh.exe');
  const bin = sshBin('ssh', {
    platform: 'win32',
    env: { PATH: 'C:\\Users\\me\\bin', SystemRoot: root },
    exists: (file) => file === expected,
  });
  assert.equal(bin, expected, '启动器没带 System32\\OpenSSH 也能找到系统自带的 ssh');
});

test('PATH 里没有 scp 时，Windows 同样按固定目录兜底', () => {
  const root = 'C:\\Windows';
  const expected = path.join(root, 'System32', 'OpenSSH', 'scp.exe');
  const bin = sshBin('scp', {
    platform: 'win32',
    env: { PATH: '', SystemRoot: root },
    exists: (file) => file === expected,
  });
  assert.equal(bin, expected);
});

test('类 Unix 上 PATH 没有时按常见固定目录兜底', () => {
  const bin = sshBin('scp', {
    platform: 'darwin',
    env: { PATH: '/nothing' },
    exists: (file) => file === '/usr/bin/scp',
  });
  assert.equal(bin, '/usr/bin/scp');
});

test('PATH 和固定目录都没有时返回 null，并给人话而不是 spawn ENOENT', () => {
  const bin = sshBin('ssh', { platform: 'linux', env: { PATH: '/nothing' }, exists: () => false });
  assert.equal(bin, null);
  const error = missingSshClient('ssh');
  assert.ok(error instanceof Error);
  assert.match(error.message, /没找到系统自带的 SSH 客户端/);
  assert.match(error.message, /PATH/);
  assert.match(error.message, /重试/);
  assert.doesNotMatch(error.message, /ENOENT|spawn/);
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

/** 模块加载时就把 execFile 抄进局部常量，所以要在加载前挂假体，加载后立刻还原。 */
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

const USE_LOCATED_BINS = (src) => {
  assert.ok(src.includes("sshBin('ssh')") && src.includes("sshBin('scp')"), '调用点必须命中定位函数');
  return src.replace("sshBin('ssh')", "'/fixed/ssh'").replace("sshBin('scp')", "'/fixed/scp'");
};

test('setup-deploy-server：ssh 与 scp 都用定位函数返回的路径调用', async () => {
  const loaded = loadWithExecFile('lib/agent/setup-deploy-server.js', USE_LOCATED_BINS, ['ssh', 'scp']);
  await loaded.exports.ssh('192.0.2.10', 'id -un');
  await loaded.exports.scp('192.0.2.10', ['frps']);
  const bins = loaded.calls.filter((call) => call.bin !== 'icacls').map((call) => call.bin);
  assert.deepEqual(bins, ['/fixed/ssh', '/fixed/scp']);
});

test('setup-deploy-server：没有 SSH 客户端时 ssh / scp 抛人话，不当成服务器故障', async () => {
  const loaded = loadWithExecFile('lib/agent/setup-deploy-server.js', (src) => src
    .replace("sshBin('ssh')", 'null')
    .replace("sshBin('scp')", 'null'), ['ssh', 'scp']);
  await assert.rejects(loaded.exports.ssh('192.0.2.10', 'id -un'), /没找到系统自带的 SSH 客户端（ssh）/);
  await assert.rejects(loaded.exports.scp('192.0.2.10', ['frps']), /没找到系统自带的 SSH 客户端（scp）/);
  assert.equal(loaded.calls.length, 0, '没找到客户端就不该 spawn，ENOENT 不会出现');
});

test('setup-frpc：设备接入的 sshLogin 用定位函数返回的路径调用', async () => {
  const loaded = loadWithExecFile('lib/agent/setup-frpc.js', (src) => {
    assert.ok(src.includes("sshBin('ssh')"), '调用点必须命中定位函数');
    return src.replace("sshBin('ssh')", "'/fixed/ssh'");
  }, ['sshLogin']);
  const result = await loaded.exports.sshLogin('192.0.2.10');
  assert.deepEqual(result, { ok: true });
  assert.equal(loaded.calls[0].bin, '/fixed/ssh');
});

test('setup-frpc：没有 SSH 客户端时 sshLogin 返回人话，不直出 spawn ENOENT', async () => {
  const loaded = loadWithExecFile('lib/agent/setup-frpc.js', (src) => src.replace("sshBin('ssh')", 'null'), ['sshLogin']);
  const result = await loaded.exports.sshLogin('192.0.2.10');
  assert.equal(result.ok, false);
  assert.match(result.detail, /没找到系统自带的 SSH 客户端（ssh）/);
  assert.match(result.detail, /PATH/);
  assert.doesNotMatch(result.detail, /ENOENT|spawn/);
  assert.equal(loaded.calls.length, 0);
});
