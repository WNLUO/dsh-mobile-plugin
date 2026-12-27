// 2026-12-27：反馈 8127:23931 —— 缺 SSH 客户端的 Error 带 SSH_CLIENT_MISSING 码，探活层据此立刻失败、不再空转重试。
'use strict';

/**
 * 2026-12-18：系统自带 SSH 客户端（ssh / scp）的定位。
 *
 * 启动器拉起的宿主常常继承不到完整 PATH：Windows 上没带 System32\OpenSSH，execFile('ssh')
 * 直接 ENOENT，用户只能把 ssh.exe 拷到别处。先按 PATH 找；PATH 里没有就去各平台固定目录兜底。
 * PATH 命中时仍返回裸命令名（保持 execFile 原有解析方式），兜底命中返回绝对路径。
 */

const fs = require('node:fs');
const path = require('node:path');

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/** Windows 的 OpenSSH 两种装法：系统组件在 System32\OpenSSH，独立安装器在 Program Files。 */
function systemDirs({ platform = process.platform, env = process.env } = {}) {
  if (platform === 'win32') {
    const root = env.SystemRoot || env.windir || 'C:\\Windows';
    const programFiles = env.ProgramFiles || 'C:\\Program Files';
    return [path.join(root, 'System32', 'OpenSSH'), path.join(programFiles, 'OpenSSH')];
  }
  return ['/usr/bin', '/usr/local/bin', '/opt/homebrew/bin', '/bin', '/usr/sbin'];
}

/**
 * 找一个能直接交给 execFile 的 ssh / scp；都找不到返回 null。
 * `exists` 可注入，测试用它按固定目录顺序验兜底，不碰真实文件系统。
 */
function sshBin(name = 'ssh', { platform = process.platform, env = process.env, exists = isFile } = {}) {
  const names = platform === 'win32' ? [`${name}.exe`, name] : [name];
  const has = (file) => {
    try {
      return exists(file) === true;
    } catch {
      return false;
    }
  };
  const fromPath = String(env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of fromPath) {
    if (names.some((candidate) => has(path.join(dir, candidate)))) return name;
  }
  for (const dir of systemDirs({ platform, env })) {
    for (const candidate of names) {
      const file = path.join(dir, candidate);
      if (has(file)) return file;
    }
  }
  return null;
}

/** 全都没找到时的提示：说清缺什么、怎么补，不把 spawn ENOENT 甩给用户。 */
function missingSshClient(name = 'ssh', { platform = process.platform } = {}) {
  const exe = platform === 'win32' ? `${name}.exe` : name;
  const error = new Error(`这台机器没找到系统自带的 SSH 客户端（${exe}）。装上 OpenSSH，或把它所在的目录加进环境变量 PATH 后重试。`);
  error.code = 'SSH_CLIENT_MISSING';
  return error;
}

module.exports = { sshBin, missingSshClient };
