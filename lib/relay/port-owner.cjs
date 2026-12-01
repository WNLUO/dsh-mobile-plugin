// 2026-12-01：占用诊断只认 127.0.0.1 的监听者，不把插件自己的 0.0.0.0 绑定报成占用者。
// 2026-12-01：端口占用诊断——回环已被判成 blocked 时查出占用进程名，只补进 reason 给面板/用户看，不参与切端口判据。
'use strict';

/**
 * 回环被占时「是谁占着」的诊断（只读，不改任何判据或状态）。
 *
 * 端口被抢这件事本身由回环 health 探针判（见 connection-check.js），这里不重新判、
 * 也不给 ingress-guard 提供任何输入——只在那份结论已经是 blocked 之后，用系统命令
 * 查一下 127.0.0.1:<port> 上的监听进程，把名字 / PID 补进给人看的 reason。
 *
 * 为什么不拿它当切换判据：本机网卡绑定方式与别的程序不同（插件绑 0.0.0.0、对方绑
 * 127.0.0.1），端口被占是常态，光看占用就把隧道切走会误伤正常机器；而且查进程归属
 * 在部分系统上要管理员权限、常常查不到。health 探针直接问「回话的是不是我」才准。
 *
 * 命令写死、端口先校验成正整数、不经过 shell；查不到就原样返回，不编造进程名。
 */

const { execFile } = require('node:child_process');

/** 与防火墙探测同一份缓存思路：同一端口几秒内的重复请求共用一次系统命令。 */
const CACHE_TTL_MS = 5000;
const PROBE_TIMEOUT_MS = 3000;
let cache = { port: 0, at: 0, value: null };

/** 测试里换掉时间源，缓存行为可断言。 */
function defaultNow() {
  return Date.now();
}

/** 默认执行器：只跑写死的可执行文件与参数，超时杀进程，输出按 UTF-8 收。 */
function defaultExec(command, args, options) {
  return new Promise((resolve) => {
    execFile(command, args, {
      timeout: options.timeoutMs,
      maxBuffer: 1024 * 1024,
      encoding: 'utf8',
      windowsHide: true,
    }, (error, stdout, stderr) => {
      const failed = Boolean(error);
      resolve({
        code: failed ? (typeof error.code === 'number' ? error.code : -1) : 0,
        stdout: typeof stdout === 'string' ? stdout : '',
        stderr: typeof stderr === 'string' ? stderr : '',
        error: failed ? (error.killed ? 'TIMEOUT' : (error.code === 'ENOENT' ? 'NO_COMMAND' : 'FAILED')) : null,
      });
    });
  });
}

/**
 * Windows `netstat -ano -p TCP`：找 127.0.0.1:<port> 上 LISTENING 的 PID。
 *
 * 只认 127.0.0.1 这一行——插件自己绑的是 0.0.0.0:<port>，把那条也算进来会报成
 * 「被自己占用」。行格式：`TCP  127.0.0.1:18787  0.0.0.0:0  LISTENING  17400`。
 */
function parseWindowsListener(stdout, port) {
  const lines = String(stdout || '').split(/\r?\n/);
  for (const line of lines) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 5) continue;
    if (!/^tcp$/i.test(cols[0])) continue;
    if (cols[1].toLowerCase() !== `127.0.0.1:${port}`) continue;
    if (!/^listening$/i.test(cols[3])) continue;
    const pid = Number(cols[4]);
    if (Number.isInteger(pid) && pid > 0) return pid;
  }
  return 0;
}

/** Windows `tasklist /FI "PID eq N" /FO CSV /NH`：第一列是进程名。查不到返回空串。 */
function parseWindowsName(stdout, pid) {
  const lines = String(stdout || '').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('"')) continue;
    const cols = trimmed.match(/"([^"]*)"/g) || [];
    if (cols.length < 2) continue;
    if (Number(cols[1].slice(1, -1)) !== pid) continue;
    return cols[0].slice(1, -1);
  }
  return '';
}

/**
 * Unix `lsof -nP -iTCP:PORT -sTCP:LISTEN -F pc`：输出是 `p<pid>` / `c<command>` 两行一组。
 */
function parseLsof(stdout) {
  let pid = 0;
  let name = '';
  for (const line of String(stdout || '').split(/\r?\n/)) {
    // 一个进程一组 p<pid> / c<command>；可能有多个监听者，取第一个就够回答「谁占着」。
    if (line.startsWith('p') && /^p\d+$/.test(line)) {
      if (pid === 0) pid = Number(line.slice(1));
    } else if (line.startsWith('c') && line.length > 1 && !name) {
      name = line.slice(1);
    }
  }
  return pid > 0 ? { pid, name } : null;
}

/**
 * 查 127.0.0.1:<port> 的监听进程。任何失败都回 null——诊断补不上就补不上，
 * 不抛错、不拖垮回环接口。pid 查得到但进程名查不到时照样回，只把 name 留空。
 */
async function findPortOwner(port, options = {}) {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  const platform = typeof options.platform === 'string' ? options.platform : process.platform;
  const exec = typeof options.exec === 'function' ? options.exec : defaultExec;

  try {
    if (platform === 'win32') {
      const net = await exec('netstat', ['-ano', '-p', 'TCP'], { timeoutMs: PROBE_TIMEOUT_MS });
      if (net.error) return null;
      const pid = parseWindowsListener(net.stdout, port);
      if (!pid) return null;
      const task = await exec('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { timeoutMs: PROBE_TIMEOUT_MS });
      return { pid, name: task.error ? '' : parseWindowsName(task.stdout, pid) };
    }
    // 只认绑在 127.0.0.1 上的监听者：插件自己也绑了 0.0.0.0:<port>，不限定地址就会把
    // 插件自己报成「占用者」。health 探针拨的也是 127.0.0.1，取同一地址才对得上。
    const lsof = await exec('lsof', ['-nP', `-iTCP@127.0.0.1:${port}`, '-sTCP:LISTEN', '-F', 'pc'], { timeoutMs: PROBE_TIMEOUT_MS });
    if (lsof.error) return null;
    return parseLsof(lsof.stdout);
  } catch {
    return null;
  }
}

/** 带短缓存的查询：面板轮询 + 自检可能接连触发，别为同一端口反复起进程。 */
async function readPortOwner(port, options = {}) {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  const now = typeof options.now === 'function' ? options.now : defaultNow;
  const at = now();
  if (cache.port === port && at - cache.at < CACHE_TTL_MS) return cache.value;
  const value = await findPortOwner(port, options);
  cache = { port, at, value };
  return value;
}

/** 测试用：清掉缓存，免得用例互相污染。 */
function resetPortOwnerCache() {
  cache = { port: 0, at: 0, value: null };
}

/**
 * 给一条回环结论补上「谁占着」。只认 state==='blocked'；其余原样返回，一次进程都不起。
 * 查不到占用者时原样返回，不往 reason 里塞「未知进程」之类的空话。
 */
async function enrichLoopback(verdict, port, options = {}) {
  if (!verdict || verdict.state !== 'blocked') return verdict;
  if (!Number.isInteger(port) || port <= 0) return verdict;
  const lookup = typeof options.lookup === 'function' ? options.lookup : readPortOwner;
  let owner = null;
  try {
    owner = await lookup(port);
  } catch {
    return verdict;
  }
  if (!owner || !Number.isInteger(owner.pid) || owner.pid <= 0) return verdict;
  const who = owner.name ? `${owner.name}（PID ${owner.pid}）` : `PID ${owner.pid}（查不到进程名）`;
  return { ...verdict, reason: `${verdict.reason || ''}；占用者：${who}` };
}

module.exports = {
  CACHE_TTL_MS,
  parseWindowsListener,
  parseWindowsName,
  parseLsof,
  findPortOwner,
  readPortOwner,
  resetPortOwnerCache,
  enrichLoopback,
};
