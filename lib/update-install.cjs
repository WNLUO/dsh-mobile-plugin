/** 2026-12-28：装完新版立即清掉后台查清单缓存，下一次 tick 重新问源。 */
/** 2026-12-26：hoisted workspace 下 `pnpm add` 会发一次 filtered install，装完补一次全量 install 重建聚合包顶层链接。 */
/** 2026-12-14：旧代留在进程上的失败账是 Set，新代按 Map 读会把每一拍自动更新打成 TypeError；不是 Map 就重建。 */
/** 2026-12-23：双源更新——查到 GitHub 备源时直接用清单里的 tarball 交给包管理器安装。 */
/** 2026-12-24：需求变更——自更新不再全局关 pnpm 冷静期，装前只把本次目标精确版本与清单声明的可选依赖预登记进排除清单。 */
/** 2026-12-12：自动更新失败改为退避重试（30 分钟起、逐次翻倍、封顶 6 小时、6 次后停手），不再一次失败就永久放弃这一版。 */
/** 2026-12-07：市场/手工装的插件不走自更新那一步，装载时补登记冷静期白名单，不让我们的包挡住别插件的安装。 */
/** 2026-12-04：排除清单里的规则被 pnpm 折成两行时，按整条规则合并追加、新条目落在整块之后。 */
/** 2026-11-28：装前停不掉隧道助手时不跑包管理器，报可重试，避免 Windows 上失败重装再回滚。 */
/** 更新后核对插件依赖，失败时通过原包管理器恢复上一版完整安装。 */
/**
 * 失败结论里给「文件被占用」附一句能照着做的提示：手机与面板只显示这一句话。
 */
'use strict';

/**
 * 自己装新版：在 profile 里跑它自己的包管理器，把本插件换到指定版本；不借道插件市场，也不自己实现包管理。
 * 必要开关（auto-install-peers / ignore-workspace-root-check / strict-dep-builds）命令行与环境变量各带一份，因为 pnpm 12 会静默忽略部分 --config。最后那一格管的是 profile 里别的插件批没批安装脚本：那件事与这一版装没装上无关，不关掉的话 pnpm 在装完之后仍以 ERR_PNPM_IGNORED_BUILDS 非零退出，更新被当成失败还回滚。
 * 需求变更：改为只放行本次目标版本，不再全局置 0 —— 装前把目标精确版本与清单声明的可选依赖版本预写进 profile 的 minimumReleaseAgeExclude，让 profile 自己的 minimumReleaseAge 继续约束其它插件的 latest 浮动依赖；装后再按实际装上的清单补一次（幂等）。包管理器优先用宿主发布的那份（PATH 版本不同会 ERR_PNPM_UNEXPECTED_STORE）。
 * 环境对不上时按 ERR_PNPM_*_DIFF / store 不一致各修一次再重试；装前先看有没有 agent 在跑（force 与 auto 跳过这道闸）；失败要带出包管理器自己的报错正文；Windows 上是 .cmd，见 `cmdInvocation`。
 */

/**
 * 依赖自检要绕开 Node 的模块解析缓存：`Module._pathCache` 存的是「请求 + 查找路径 → 绝对路径」，
 * 只记路径、不再看盘。装前那次自检刚把旧布局（插件内嵌套的 node_modules）写进去，pnpm 升级后
 * 把嵌套目录删掉、改成顶层 hoist，同一个 package.json 的查找路径没变，缓存仍返回已删的嵌套路径，
 * `accessSync` 抛 ENOENT，一次正常升级就被判成安装不完整并回退。这是进程级缓存，不重启 DSH
 * 会每轮更新复现，所以每次自检解析依赖前清空。
 *
 * 自动更新同一版本真装失败后退避重试（30 分钟起、逐次翻倍、封顶 6 小时，6 次后停下等下一版）：
 * 失败账挂在进程上（见 AUTO_FAILED_KEY），临时故障（刚发版 tarball 还没传好）下一拍就能装上，
 * 真坏的包也不会每两分钟重装回滚一直占着写锁。面板手动点更新与下一版发布都不受影响；默认仍自动更新。
 * 更新每一步与最终结果落在 <DSH_HOME>/logs/mobile-plugin-update-<日期>.log（保留 7 天），
 * 供面板「查看更新日志」读取；写日志失败不影响更新本身。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const Module = require('node:module');
const { createRequire } = Module;

const { checkForUpdate } = require('./update-registry.cjs');
const { clearUpdateCheckCache } = require('./update-sources.cjs');

/** 本插件的 npm 包名（`package.json` 的 name）。 */
const DEFAULT_NAME = 'dsh-mobile-plugin';

/** tarball 只认 https；本机回环放行明文，供本地镜像与测试使用。 */
function usableTarball(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:'
      || (url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost'));
  } catch {
    return false;
  }
}

/** 一次安装的上限：pnpm 装一个包 + 拉依赖，给足但别无限等。 */
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;

/** 依赖树是旧版 pnpm 建的：这两种报错都只说明「要重建」，不是这一版有问题。 */
const HOIST_DIFF = /ERR_PNPM_PUBLIC_HOIST_PATTERN_DIFF|ERR_PNPM_VIRTUAL_STORE_DIR_MAX_LENGTH_DIFF/;

/** 命令输出留多少字符（日志与错误信息里给个人看得懂的尾巴）。 */
const OUTPUT_TAIL = 4000;

/** 等 profile 写锁的上限：DSH 的插件管理自己最长等 120 秒，这里不跟它比耐心，超时就让出这一轮。 */
const PROFILE_LOCK_WAIT_MS = 30 * 1000;

/**
 * 自动更新失败过的版本账（进程级）：版本 → { attempts, nextRetryAt }。
 *
 * 外壳每一拍都带 `?v=Date.now()` 重新 import 盘上这一代（见 shell/updater.js 的
 * installedInstaller），模块级变量活不过一拍，所以这份账挂在 globalThis 上；重启 DSH 清零，
 * 与外壳 swapAttempts 的口径一致。只记「真装了、而且失败」的那一版：等锁 / 有对话在跑
 * 这类「现在不行」是可重试，不能记成这版坏了，否则新装的 pnpm、刚松开的锁都要重启才恢复。
 *
 * 退避而不是永久放弃：刚发版的包 tarball 偶尔比元数据晚到（元数据说有新版、下载拿到 404），
 * 这种几分钟就自愈的故障不该让用户永远卡在旧版。第一次失败等 30 分钟，之后逐次翻倍、封顶
 * 6 小时；连试 6 次仍不成才停手等下一版。窗口内不动盘，避免每两分钟重装回滚、一直占着 profile
 * 写锁把插件市场拖到超时。手动点更新（force / 面板普通按钮）从不受这道闸影响。
 */
const AUTO_FAILED_KEY = Symbol.for('dsh-mobile-plugin.autoFailedVersions');
const AUTO_RETRY_BASE_MS = 30 * 60 * 1000;
const AUTO_RETRY_MAX_MS = 6 * 60 * 60 * 1000;
const AUTO_RETRY_MAX_ATTEMPTS = 6;
function autoFailedVersions() {
  // 0.5.181 及更早那几代在同一个进程里记的是 Set（只记「哪些版本失败过」）。热更到新代后
  // 它还在进程上：照着 Map 调 .get 会让每一拍自动更新都抛错，而且抛在写更新日志之前，
  // 现场看起来就是「日志停在旧版本、再也没动过」。这份账只是本进程的退避状态，重建没有损失。
  if (!(globalThis[AUTO_FAILED_KEY] instanceof Map)) globalThis[AUTO_FAILED_KEY] = new Map();
  return globalThis[AUTO_FAILED_KEY];
}
function autoFailKey(profileNodeModules, version) {
  return `${profileNodeModules}\n${version}`;
}
/** 第 attempts 次失败之后等多久再试：30 分 → 1 时 → 2 时 → 4 时 → 6 时（封顶）。 */
function autoRetryDelayMs(attempts) {
  return Math.min(AUTO_RETRY_BASE_MS * (2 ** Math.max(0, attempts - 1)), AUTO_RETRY_MAX_MS);
}
/** 记一次真失败，把下一次允许重试的时刻推后。 */
function recordAutoFailure(profileNodeModules, version, now) {
  const key = autoFailKey(profileNodeModules, version);
  const prev = autoFailedVersions().get(key);
  const attempts = (prev?.attempts ?? 0) + 1;
  autoFailedVersions().set(key, { attempts, nextRetryAt: now + autoRetryDelayMs(attempts) });
}
/** 装成了就销账：同一版以后再失败，该从第 1 次重新算退避。 */
function clearAutoFailure(profileNodeModules, version) {
  autoFailedVersions().delete(autoFailKey(profileNodeModules, version));
}
/**
 * 这一拍要不要为这版让路。返回 null = 可以装（没失败过 / 退避到点了）；
 * 否则返回 { exhausted, nextRetryAt, attempts }：窗口内等一会儿，或已到次数上限等下一版。
 */
function autoDeferral(profileNodeModules, version, now) {
  const entry = autoFailedVersions().get(autoFailKey(profileNodeModules, version));
  if (!entry) return null;
  if (entry.attempts >= AUTO_RETRY_MAX_ATTEMPTS) return { exhausted: true, attempts: entry.attempts, nextRetryAt: null };
  if (now < entry.nextRetryAt) return { exhausted: false, attempts: entry.attempts, nextRetryAt: entry.nextRetryAt };
  return null;
}

/**
 * 更新过程日志：每一步与最终结果都落一行到 `<DSH_HOME>/logs/mobile-plugin-update-<日期>.log`，
 * 按天一个文件、保留最近 7 天。写失败绝不影响更新本身；日志里只记事实（版本、命令、失败原因），
 * 不记令牌。路径按调用时的 env 解析（测试可注入 DSH_HOME），不 require 外壳的 shared/paths。
 */
const UPDATE_LOG_PREFIX = 'mobile-plugin-update-';
const UPDATE_LOG_KEEP_DAYS = 7;
function updateLogDir(env = process.env) {
  return path.join(env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'logs');
}
function updateLogDay(now) {
  const d = new Date(now);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function updateLogPath(now, env = process.env) {
  return path.join(updateLogDir(env), `${UPDATE_LOG_PREFIX}${updateLogDay(now)}.log`);
}
function appendUpdateLog(event, { env = process.env, now = Date.now() } = {}) {
  try {
    const file = updateLogPath(now, env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const fields = Object.entries(event)
      .map(([k, v]) => `${k}=${String(v ?? '').replace(/\s+/g, ' ').slice(0, 800)}`)
      .join(' ');
    fs.appendFileSync(file, `${new Date(now).toISOString()} ${fields}\n`);
    // 轮转：只清我们自己这个前缀、且早于保留期的文件，不碰 logs 目录里别人的东西。
    const cutoff = updateLogDay(now - UPDATE_LOG_KEEP_DAYS * 24 * 60 * 60 * 1000);
    for (const name of fs.readdirSync(updateLogDir(env))) {
      if (!name.startsWith(UPDATE_LOG_PREFIX) || !name.endsWith('.log')) continue;
      const day = name.slice(UPDATE_LOG_PREFIX.length, -4);
      if (day < cutoff) { try { fs.rmSync(path.join(updateLogDir(env), name)); } catch { /* 清不掉就算了 */ } }
    }
  } catch { /* 日志失败不影响更新 */ }
}
/** 读最近保留期内的更新日志（旧到新拼起来），给面板「查看更新日志」用。 */
function readUpdateLog({ env = process.env, now = Date.now() } = {}) {
  const dir = updateLogDir(env);
  let names;
  try { names = fs.readdirSync(dir); } catch { return ''; }
  const cutoff = updateLogDay(now - UPDATE_LOG_KEEP_DAYS * 24 * 60 * 60 * 1000);
  const days = names
    .filter(name => name.startsWith(UPDATE_LOG_PREFIX) && name.endsWith('.log'))
    .map(name => name.slice(UPDATE_LOG_PREFIX.length, -4))
    .filter(day => /^\d{4}-\d{2}-\d{2}$/.test(day) && day >= cutoff)
    .sort();
  const out = [];
  for (const day of days) {
    try { out.push(fs.readFileSync(path.join(dir, `${UPDATE_LOG_PREFIX}${day}.log`), 'utf8').trimEnd()); } catch { /* 跳过读不到的 */ }
  }
  return out.filter(Boolean).join('\n');
}

/** 锁记录里那个 `pid\n` 进程还在不在；认不出来的一律当「活着」，不抢。 */
function holderProcessExited(record) {
  if (!/^\d+\n$/.test(record)) return false;
  const pid = Number(record.trim());
  if (pid === 0 || pid > 0x7fffffff) return false;
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

/**
 * 拿 profile 的包写锁再干活，和 DSH 插件管理抢**同一个锁文件**（`<profile>/package.json.lock`）。
 *
 * 本插件自己会跑 `pnpm add` 换包，DSH 的插件管理在更新/卸载时也会跑。两边同时改同一个 profile，
 * 轻则锁文件、依赖目录装坏，重则插件起不来、手机断连。DSH 那边已经用这个 `<package.json>.lock`
 * 串行化它所有的包操作；我们抢同一把锁就自然和它排上队 —— 不用它配合，也不用它知道我们。
 * 抢不到就认输（抛 `PROFILE_BUSY`），绝不硬装。
 *
 * 锁的格式和 @deepseek-ai/dsh-atomic-write 的 withFileLock 一致：`wx` 建同名 `.lock`、写入持有者
 * pid；持有者进程没了（`ESRCH`）就清掉残留锁重来，免得一次崩溃把自动更新永久卡死。pid 只在本机
 * 可比，跨机共享同一个 profile 不在支持范围。
 */
async function withProfileLock(profileDir, operation, { waitMs = PROFILE_LOCK_WAIT_MS } = {}) {
  const lockPath = path.join(profileDir, 'package.json.lock');
  const deadline = Date.now() + waitMs;
  let delay = 20;
  for (;;) {
    try {
      fs.writeFileSync(lockPath, `${process.pid}\n`, { flag: 'wx', mode: 0o600 });
      break;
    } catch (error) {
      if (!error || (error.code !== 'EEXIST' && error.code !== 'EPERM')) throw error;
      let record = null;
      try { record = fs.readFileSync(lockPath, 'utf8'); } catch { /* 刚被释放，下一轮再抢 */ }
      if (record !== null && holderProcessExited(record)) {
        try { fs.rmSync(lockPath, { force: true }); } catch { /* 别人也在清，下一轮再抢 */ }
        continue;
      }
      if (Date.now() >= deadline) {
        const busy = new Error('profile 的包目录正被另一个安装/卸载操作占用（可能 DSH 正在装别的插件），这次先不动盘，稍后再试。');
        busy.code = 'PROFILE_BUSY';
        throw busy;
      }
      await new Promise(resolve => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, 200);
    }
  }
  try {
    return await operation();
  } finally {
    try { fs.rmSync(lockPath, { force: true }); } catch { /* 释放失败不掩盖真正的结果 */ }
  }
}

/**
 * 去哪儿找包管理器。
 *
 * 与市场那份（dshmarket 的 `dsh-cli.js` `toolSearchDirs`）**故意保持一致**：桌面端由 GUI
 * 或 Dock 拉起时继承不到 shell 的 PATH，pnpm 常常不在其中，而这一组目录覆盖了官方安装器
 * 与 Homebrew / npm -g 的落点。`PNPM_HOME` 放最前面：安装器设了它，那是最准的答案。
 */
function toolSearchDirs({ platform = process.platform, env = process.env, home = os.homedir(), execDir = path.dirname(process.execPath) } = {}) {
  const dirs = [];
  const pnpmHome = typeof env.PNPM_HOME === 'string' ? env.PNPM_HOME.trim() : '';
  if (pnpmHome) dirs.push(pnpmHome);
  if (platform === 'win32') {
    const local = typeof env.LOCALAPPDATA === 'string' ? env.LOCALAPPDATA.trim() : '';
    const roaming = typeof env.APPDATA === 'string' ? env.APPDATA.trim() : '';
    if (local) dirs.push(path.join(local, 'pnpm'));
    if (roaming) dirs.push(path.join(roaming, 'npm'));
  } else {
    dirs.push('/opt/homebrew/bin', '/usr/local/bin', path.join(home, '.local', 'bin'));
    dirs.push(path.join(home, 'Library', 'pnpm'), path.join(home, '.local', 'share', 'pnpm'));
    dirs.push(path.join(home, '.npm-global', 'bin'));
  }
  dirs.push(execDir);
  return [...new Set(dirs.filter(dir => typeof dir === 'string' && dir.trim() !== ''))];
}

/** 找一个能跑的可执行文件：先给的那几组目录，再 PATH。Windows 上认 `.cmd` 后缀。 */
function resolveExecutable(command, dirs, { platform = process.platform, env = process.env } = {}) {
  const names = platform === 'win32' ? [`${command}.cmd`, `${command}.exe`, command] : [command];
  const fromPath = String(env.PATH || '')
    .split(path.delimiter)
    .filter(Boolean);
  for (const dir of [...dirs, ...fromPath]) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        const stat = fs.statSync(candidate);
        if (stat.isFile()) return candidate;
      } catch {
        // 不存在就下一个。
      }
    }
  }
  return null;
}

/** 把补出来的目录接在 PATH 前面（子进程里的 pnpm 还要再 spawn 它自己的东西）。 */
function spawnEnv(dirs, env = process.env) {
  const existing = String(env.PATH || '').split(path.delimiter).filter(Boolean);
  return { ...env, PATH: [...dirs, ...existing].join(path.delimiter), CI: env.CI || '1' };
}

/**
 * 每次调 pnpm 都带上的那几格开关，**环境变量这一份不是备份，是另一半**。
 *
 * pnpm 11 两种写法都认；pnpm 12 的原生 CLI 会静默忽略部分 `--config.*`（市场在 #600 上实测
 * 过，一次装失败一次白等），但同一个键走 `PNPM_CONFIG_*` 它照读。命令行与环境变量各带一份，
 * 换哪个大版本都不用重新猜。
 */
const POLICY_ENV = {
  PNPM_CONFIG_AUTO_INSTALL_PEERS: 'false',
  PNPM_CONFIG_IGNORE_WORKSPACE_ROOT_CHECK: 'true',
  PNPM_CONFIG_STRICT_DEP_BUILDS: 'false',
};

/** 「配置里这个包用的是哪个注册表」缓存多久：查更新两分钟一轮，源不常换。 */
const REGISTRY_CACHE_MS = 5 * 60 * 1000;

/** profile 目录 → 上一次问到的注册表（问不到也记，省得每轮重跑一次包管理器）。 */
const registryCache = new Map();

/**
 * 一个源能不能用：只认 https；本机回环（127.0.0.1 / localhost）允许明文，用于本地测试 / 镜像。
 *
 * 明文 http 源没有完整性，装的时候谁都能把包换掉，所以不认。
 */
function isSecureRegistry(value) {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:') return true;
    return url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost');
  } catch {
    return false;
  }
}

/** 从 `<pm> config get registry` 的输出里找最后一行 http(s) 地址（升级提示、警告可能在前面）。 */
function lastRegistryLine(output) {
  const lines = String(output || '').split('\n').map(line => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (/^https?:\/\/\S+$/.test(lines[i])) return lines[i].replace(/\/+$/, '');
  }
  return null;
}

/**
 * 从 `<pm> config get registry` 的输出里取地址。
 *
 * pnpm / npm 都只回一行地址；升级提示、警告可能在前面，所以从后往前找第一个 http(s) 行。
 * 只有 https（本机回环例外）才算数：命中明文 http 行时返回 null —— 调用方据此拒绝，绝不静默用它。
 */
function parseRegistryOutput(output) {
  const value = lastRegistryLine(output);
  return value && isSecureRegistry(value) ? value : null;
}

/**
 * 这台机器上 pnpm / npm 真正会用的注册表。
 *
 * 问的是包管理器自己（`config get registry`），不是我们读文件猜：registry 可能来自 profile 的
 * `.npmrc`、用户级 rc、pnpm-workspace.yaml 的 registries，还可以是环境变量改的 —— 只有它自己
 * 的解析链能给出同一个答案。查更新与真正安装因此走同一个源，不会「查得到、装不上」，也是
 * 镜像 / 私有源机器上自动更新还能自己动的前提。
 *
 * 拿不到（没有包管理器、命令超时、输出里没有地址）就回 null，调用方退回官方源：
 * 这条链上多一次探测不该把「检查更新」变成不可用。`DSHM_NPM_REGISTRY` 显式给了值时不探，
 * 那是给人排查 / 私有部署用的最高优先级。
 */
async function profileRegistry({
  profileNodeModules,
  packageManager = null,
  env = process.env,
  platform = process.platform,
  dirs = null,
  timeoutMs = 20000,
  cache = registryCache,
  now = Date.now,
} = {}) {
  // `DSHM_NPM_REGISTRY` 显式给了值就不探：那是给人排查 / 私有部署用的最高优先级，
  // 而且查更新那一半读的是进程环境，这里不能只看子进程那一份。
  const override = String(env.DSHM_NPM_REGISTRY || process.env.DSHM_NPM_REGISTRY || '').trim();
  if (!profileNodeModules || override !== '') return null;
  const profileDir = path.dirname(profileNodeModules);
  const hit = cache.get(profileDir);
  if (hit && now() - hit.at < REGISTRY_CACHE_MS) return hit.registry;
  const searchDirs = dirs ?? toolSearchDirs({ platform, env });
  const childEnv = spawnEnv(searchDirs, env);
  const hostInvocation = normalizeInvocation(packageManager);
  const candidates = [];
  if (hostInvocation) candidates.push({ command: hostInvocation.command, prefix: hostInvocation.args, extraEnv: hostInvocation.env });
  const pnpm = resolveExecutable('pnpm', searchDirs, { platform, env });
  if (pnpm) candidates.push({ command: pnpm, prefix: [], extraEnv: {} });
  const npm = resolveExecutable('npm', searchDirs, { platform, env });
  if (npm) candidates.push({ command: npm, prefix: [], extraEnv: {} });
  let registry = null;
  for (const candidate of candidates) {
    const result = await run(candidate.command, [...candidate.prefix, 'config', 'get', 'registry'], {
      cwd: profileDir,
      env: { ...childEnv, ...candidate.extraEnv },
      timeoutMs,
      platform,
    });
    if (!result.ok) continue;
    registry = parseRegistryOutput(result.output);
    if (registry) break;
    // 有地址但不是 https（也不是本机回环）：这台机器装包就会从这个明文源取，明确拒绝 ——
    // 不能退回官方源查、再让包管理器照样从明文源真装（查与装必须是同一个源）。
    const insecure = lastRegistryLine(result.output);
    if (insecure) {
      throw new Error(
        `这台机器上包管理器用的注册表是明文 http 源（${insecure}），拒绝用它检查更新、也不从它安装；`
        + '只接受 https，本机回环 127.0.0.1 / localhost 除外。换成 https 源（或设置 DSHM_NPM_REGISTRY）后重试。',
      );
    }
  }
  cache.set(profileDir, { at: now(), registry });
  return registry;
}

/** profile 里装着的那份插件包的版本号（读不到返回 null）。 */
function installedVersion(profileNodeModules, name = DEFAULT_NAME) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(profileNodeModules, name, 'package.json'), 'utf8'));
    return typeof raw.version === 'string' && raw.version ? raw.version : null;
  } catch {
    return null;
  }
}

/**
 * pnpm 记在 `node_modules` 里的「上一次安装是不是 filtered」标记。
 *
 * profile 是 hoisted workspace 且装了聚合包时，在根上 `pnpm add` 只覆盖根 importer，
 * pnpm 会先把聚合包通过 `workspace:*` 平铺到顶层的子插件链接清掉，再重铺并把这里写成
 * `true`（见 issue #175）。非 pnpm / 没有这份状态文件返回 null。
 */
function filteredInstallMarker(profileNodeModules) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(profileNodeModules, '.pnpm-workspace-state-v1.json'), 'utf8'));
    return raw && typeof raw === 'object' && raw.filteredInstall === true;
  } catch {
    return null;
  }
}

/** 版本与必需依赖均能从插件目录解析，才是一份完整安装；不执行插件或依赖代码。 */
function installationProblem(profileNodeModules, name, version) {
  const file = path.join(profileNodeModules, name, 'package.json');
  try {
    const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (pkg.version !== version) return `预期 ${version}，盘上是 ${pkg.version ?? '未知版本'}`;
    // 见顶部：缓存的是绝对路径、不再看盘；上面那次自检刚把旧布局写进去，pnpm 一换目录就拿到已删路径。
    Module._pathCache = Object.create(null);
    const fromPlugin = createRequire(fs.realpathSync(file));
    for (const dependency of Object.keys(pkg.dependencies || {})) {
      fs.accessSync(fromPlugin.resolve(dependency));
    }
    return null;
  } catch (error) {
    return String(error.message || error);
  }
}

/** 声明里写的是不是精确版本（`1.1.4` / `1.1.4-rc.1`），不是范围、标签或 git/url。 */
function exactDeclaredVersion(spec) {
  if (typeof spec !== 'string') return null;
  const trimmed = spec.trim();
  return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(trimmed) ? trimmed : null;
}

/**
 * 这次装完后，插件声明的可选依赖（例如 tailcat 平台包）各自要登记进排除清单的版本。
 *
 * 它们和插件本体一样可能刚发布就被装进来，登记排除清单时要一并写 —— 否则这些包自己的
 * 锁条目会把后续的安装挡在 24 小时冷却窗口里。**必须按声明补齐所有平台**：pnpm 11 在任何
 * add / remove 之前校验的是**整份 lockfile**，lockfile 锁了全部 os / cpu 变体，所以
 * 「os / cpu 不匹配、没落到盘上」的平台包，其锁条目照样参与校验 —— 跳过安装不等于跳过校验。
 *
 * 版本取值：声明里是精确版本就直接用（本项目这些平台包就钉死版本）；写的是范围之类解析不出的，
 * 退回读实际装上的那份；两样都拿不到就跳过这条，不猜。读不到插件清单也只跳过、不抛 ——
 * 登记是善后，不该把装好的版本说成没装上。
 */
function optionalDepsToExclude(profileNodeModules, name = DEFAULT_NAME) {
  const readVersion = (dir) => {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      return typeof raw.version === 'string' && raw.version ? raw.version : null;
    } catch {
      return null;
    }
  };
  const out = [];
  let optional;
  try {
    optional = JSON.parse(fs.readFileSync(path.join(profileNodeModules, name, 'package.json'), 'utf8')).optionalDependencies;
  } catch {
    return out;
  }
  if (!optional || typeof optional !== 'object') return out;
  for (const depName of Object.keys(optional)) {
    // 精确版本覆盖所有平台（有些平台没装上也照样要登记）；范围类才回落到盘上装的那份。
    const version = exactDeclaredVersion(optional[depName])
      // hoisted 布局在 profile/node_modules 顶层；严格布局下在插件自己的 node_modules 里。
      || readVersion(path.join(profileNodeModules, depName))
      || readVersion(path.join(profileNodeModules, name, 'node_modules', depName));
    if (version) out.push({ name: depName, version });
  }
  return out;
}

/** 从目标清单的 optionalDependencies 里挑出声明为精确版本的条目（所有平台，不只看本机装上的那份）。 */
function declaredOptionalVersions(manifest) {
  const optional = manifest && typeof manifest === 'object' ? manifest.optionalDependencies : null;
  if (!optional || typeof optional !== 'object') return [];
  const out = [];
  for (const [depName, spec] of Object.entries(optional)) {
    const version = exactDeclaredVersion(spec);
    if (version) out.push({ name: depName, version });
  }
  return out;
}

/**
 * 装前把这次目标的精确版本与清单声明的可选依赖版本预写进排除清单。
 *
 * 需求变更：改为只放行本次目标版本，不再把 minimumReleaseAge 全局置 0 —— 全局置 0 会让
 * 其它插件声明 latest 的传递依赖被刷新进 lockfile，随后 pnpm 校验整份 lockfile 报冷静期违规，
 * 整个 profile 都装不了插件。装前预登记让 pnpm 解析这一版时放行它，profile 自己的
 * minimumReleaseAge 照旧管住别的包。失败一律返回 false 不抛：登记是善后，不该挡住安装。
 */
function prerecordReleaseAgeExclusions(profileDir, name, version, optionalDeps) {
  const attempt = (pkg, ver) => {
    try { return recordReleaseAgeExclusion(profileDir, pkg, ver); } catch { return false; }
  };
  let recorded = false;
  if (exactDeclaredVersion(version) && attempt(name, version)) recorded = true;
  for (const dep of Array.isArray(optionalDeps) ? optionalDeps : []) {
    if (attempt(dep.name, dep.version)) recorded = true;
  }
  return recorded;
}

/**
 * profile 的依赖声明里这个包是怎么装的（`profileDir` 是 profile 根，不是它的 node_modules）。
 *
 * 读不到就说不知道（null），不要瞎猜。
 */
function declaredSource(profileDir, name = DEFAULT_NAME) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'));
    const spec = raw?.dependencies?.[name] ?? raw?.devDependencies?.[name];
    if (typeof spec !== 'string') return null;
    if (spec.startsWith('link:')) return 'linked';
    if (spec.startsWith('file:')) return 'file';
    if (spec.startsWith('workspace:')) return 'workspace';
    return 'npm';
  } catch {
    return null;
  }
}

/** 「只有从注册表装的，才由注册表来更新」——其余装法一律不碰盘。 */
const REGISTRY_SOURCES = new Set(['npm']);

/**
 * 一次安装请求能不能动盘：判据是 profile 里**声明的来源**，不是「装没装得上」。
 *
 * `link:` 指向本地目录、`file:` 指向本机打出的 tgz（开发版）、`workspace:` 指向本仓库的包——
 * 都是有人**明确安排**的装法，装一次注册表版会把那个指向悄悄改掉：改完一轮代码，后台自己把 npm
 * 版装回来，然后所有本地改动「明明改了却没生效」。所以非注册表来源连试都不试，如实回一个稳定
 * 错误码，让人知道这台是怎么更新的。
 * 读不到来源（profile 里没这条依赖、或文件坏了）不算已知来源：那通常意味着插件压根不是从
 * profile 装的，装一次反而是「修复」，所以放行。
 * @param {string|null} source - `declaredSource` 的结果。
 * @returns {{ ok: true } | { ok: false, code: string, message: string }}
 */
function installAllowedFor(source) {
  if (source === null || REGISTRY_SOURCES.has(source)) return { ok: true };
  const how = source === 'linked' ? 'link: 一个本地目录'
    : source === 'file' ? 'file: 一个本机打出来的包'
      : source === 'workspace' ? 'workspace: 本仓库里的包'
        : `来源 ${source}`;
  return {
    ok: false,
    code: 'LOCAL_SOURCE',
    message:
      `这个插件在 profile 里是 ${how}（${source}）装的，是有意为之：改成注册表版会把那个指向换掉，`
      + '本地的改动就再也不生效了。所以这里既不检查也不安装 —— 这一台的插件更新由改代码的人来做'
      + '（同步文件后让宿主就地重载）；要换回按版号安装，先在插件市场里按包名重装一次。',
  };
}

/**
 * 把一条「这一版是我故意装的」写进 profile 的 `minimumReleaseAgeExclude`。
 *
 * 为什么非要写：24 小时内的版本是用一次性开关装进去的，开关只对那条命令生效；这一版留在 lockfile
 * 里，pnpm 11 在**任何** add / remove 前都会拿当前策略校验整份 lockfile，于是这台机器上所有插件
 * 安装都要干等到它满 24 小时，报错还点名我们这个包。写进去就是把「我信任这一版」落在配置里。
 * 规则跟市场一致：**同名只读第一条**（pnpm 的 #883），必须并进已有那一行、不能另起一行；单行
 * flow 写法（`minimumReleaseAgeExclude: [a, b]`）不碰——改坏了比不写更贵。一条规则可能**占不止
 * 一行**（pnpm 重写会折开，续行缩进更深、不以 `-` 开头，前半行常断在 `||`），所以按「条目」收集
 * 物理行、拼成逻辑规则再解析与追加；看不懂的形态原样不动并返回 false。
 * 失败一律返回 false 不抛：登记是善后，不该把装好的版本说成没装上。
 */
function recordReleaseAgeExclusion(profileDir, name, version) {
  const file = path.join(profileDir, 'pnpm-workspace.yaml');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    // 没有 workspace 文件就什么都不做：替人发明一个会改掉 pnpm 认的 workspace 根。
    return false;
  }
  const lines = text.split('\n');
  const at = lines.findIndex(line => /^minimumReleaseAgeExclude\s*:/.test(line));
  if (at !== -1) {
    const inline = lines[at].replace(/^minimumReleaseAgeExclude\s*:/, '').trim();
    if (inline !== '' && !inline.startsWith('#')) return false;
    const entries = collectExcludeEntries(lines, at);
    if (entries === null) return false;
    for (const entry of entries) {
      const parsed = parseExcludeEntry(entry.text);
      if (parsed === null || parsed.name !== name) continue;
      // 规则自己断在 `||`（折行被别的工具截断了）：在这上面拼只会再拼出一个空段。
      if (/\|\|$/.test(entry.text)) return false;
      if (parsed.versions.includes(version)) return true;
      // 整条替换成一行：折开的两半就此合上，之后再追加不会插进半条规则里。
      lines.splice(entry.start, entry.end - entry.start + 1, `${entry.indent}- ${addVersionToEntry(entry.text, version)}`);
      fs.writeFileSync(file, lines.join('\n'));
      return true;
    }
    const last = entries[entries.length - 1];
    lines.splice(last ? last.end + 1 : at + 1, 0, `${last ? last.indent : '  '}- ${excludeScalar(name, version)}`);
    fs.writeFileSync(file, lines.join('\n'));
    return true;
  }
  const tail = text.replace(/\s*$/, '');
  fs.writeFileSync(file, `${tail}${tail ? '\n' : ''}minimumReleaseAgeExclude:\n  - ${excludeScalar(name, version)}\n`);
  return true;
}

/**
 * 把 `minimumReleaseAgeExclude` 块按条目分好：`- ` 开头算一条的起点，比它缩进更深的非空
 * 非注释行算这一条的续行（pnpm 折行就是这么写的），空行与注释留在块里但不属于任何条目。
 * 返回 `[{ indent, start, end, text }]`，`text` 是拼起来的整条规则；看不懂的形态回 null。
 */
function collectExcludeEntries(lines, at) {
  const entries = [];
  let current = null;
  for (let i = at + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*$/.test(line) || /^\s*#/.test(line)) {
      current = null;
      continue;
    }
    const item = /^(\s*)-(\s+|$)/.exec(line);
    if (item) {
      current = { indent: item[1], start: i, end: i, text: line.slice(item[0].length).trim() };
      entries.push(current);
      continue;
    }
    // 不缩进的非空行是下一个顶层键：块到头了。
    if (!/^\s/.test(line)) break;
    // 有续行却没有主条目，或者缩进不比条目更深：不是我们认识的样子，别猜。
    if (current === null || line.search(/\S/) <= current.indent.length) return null;
    current.text = `${current.text} ${line.trim()}`.trim();
    current.end = i;
  }
  return entries;
}

/** 一条排除规则：包名 + 已列举的版本（拼在 ` || ` 后面）。看不懂就回 null，别猜。 */
function parseExcludeEntry(raw) {
  let body = String(raw || '').trim();
  if (body === '' || body.startsWith('#')) return null;
  const quote = /^(['"])(.*)\1\s*$/.exec(body);
  if (quote) {
    body = quote[2];
  } else {
    const hash = body.search(/\s#/);
    if (hash !== -1) body = body.slice(0, hash).trim();
  }
  const parts = body.split('||').map(part => part.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  const at = parts[0].lastIndexOf('@');
  if (at <= 0) return null;
  return {
    name: parts[0].slice(0, at),
    versions: parts.map(part => part.slice(part.lastIndexOf('@') + 1)),
  };
}

/** 往一条规则后面追版本，引号与行尾注释原样保留。 */
function addVersionToEntry(raw, version) {
  const body = String(raw).trim();
  const quote = /^(['"])(.*)\1\s*$/.exec(body);
  if (quote) return `${quote[1]}${quote[2]} || ${version}${quote[1]}`;
  const hash = body.search(/\s#/);
  if (hash === -1) return `${body} || ${version}`;
  return `${body.slice(0, hash)} || ${version}${body.slice(hash)}`;
}

/** 写进 YAML 的一条新规则；`@scope/...` 这种以 `@` 开头的标量必须带引号。 */
function excludeScalar(name, version) {
  const value = `${name}@${version}`;
  return value.startsWith('@') ? `'${value}'` : value;
}

/**
 * 装载时补登记冷静期排除项：让这台机器上装的这一版和它的全部平台包都不挡后续安装。
 *
 * 为什么需要这一步：登记原本只在**自己装新版**那一步做（见 installLatest 尾部）。走 DSH
 * 插件市场、手工 `pnpm add`、OTA 落盘这些路进来的版本不经过我们的安装函数，清单里就没有
 * 它们。这些包刚发布、还在冷静期里，pnpm 在任何 add / remove 前校验整份 lockfile 时就把
 * 它们拎出来，把这台机器上所有插件的安装 / 卸载都挡住，报错还点名我们 —— 对称地说，
 * 别人挡我们不好受，我们也不该挡别人。
 *
 * 于是插件每次装载都调一次：读盘上**实际装着**的版本，同一个登记函数写进去。已登记过的
 * 版本是幂等的（recordReleaseAgeExclusion 命中就返回 true，不重复追加），市场/手工装上来
 * 的那一版由此补上。读不到或写不进只跳过、不抛：这是善后，不该把插件装载弄失败。
 */
function recordInstalledExclusions(profileNodeModules, name = DEFAULT_NAME) {
  if (typeof profileNodeModules !== 'string' || !profileNodeModules) return null;
  const profileDir = path.dirname(profileNodeModules);
  // 写盘是这里唯一会抛的一步：一条写不进只跳过它，别把装载拖下水。
  const attempt = (pkg, version) => {
    try { return recordReleaseAgeExclusion(profileDir, pkg, version); } catch { return false; }
  };
  const version = installedVersion(profileNodeModules, name);
  if (!version) return null;
  let recorded = attempt(name, version);
  for (const dep of optionalDepsToExclude(profileNodeModules, name)) {
    if (attempt(dep.name, dep.version)) recorded = true;
  }
  return recorded;
}

/**
 * pnpm 说「记录的 store 和现在解析的不是同一个」时，把记录里的那个写回 profile。
 *
 * 这是 pnpm 报错里给的持久修法（`store-dir` 只在命令行那一次有效，改不改写
 * `node_modules/.modules.yaml` 里的记录才是关键）。只加、不改：已经有 `storeDir` 就不动，
 * 那种情况不是我们该替人翻的。
 */
function ensureProfileStoreDir(profileDir, storeDir) {
  const file = path.join(profileDir, 'pnpm-workspace.yaml');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return false;
  }
  if (/^storeDir\s*:/m.test(text)) return false;
  const quoted = /[\s#:'"]/.test(storeDir) ? JSON.stringify(storeDir) : storeDir;
  const tail = text.replace(/\s*$/, '');
  fs.writeFileSync(file, `${tail}${tail ? '\n' : ''}storeDir: ${quoted}\n`);
  return true;
}

/** `child` 是不是 `parent` 以内（用来确认报错里的 node_modules 真是这个 profile 的）。 */
function isInsideDir(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/**
 * 宿主**发布出来的**包管理器调用方式（DSH 桌面版把它挂在 `profileContext.packageManager`
 * 上，形状 `{command, args, env?}`）。
 *
 * 为什么非得用它、而不是 PATH 上那个 pnpm：桌面版由 GUI 拉起时 PATH 很干净，而且**版本
 * 可能对不上** —— 实测这台机器上 PATH 的 pnpm 是 10.x（store v10），而 profile 是宿主自带的
 * pnpm 11.x（store v11）装的，用它装会直接 `ERR_PNPM_UNEXPECTED_STORE`。市场那边也是
 * 「宿主给的那个优先，找不到才退回 PATH 和 corepack」（`dsh-cli.js` 的 `probePnpm`）。
 *
 * 形状有一格不对就整个丢掉（半份调用等于仍然跑不起来的工具）；`env` 只收字符串值。
 */
function normalizeInvocation(published) {
  if (published === null || typeof published !== 'object' || Array.isArray(published)) return null;
  const { command, args, env } = published;
  if (typeof command !== 'string' || command.trim() === '') return null;
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) return null;
  const merged = {};
  for (const [key, value] of Object.entries(env ?? {})) {
    if (typeof value === 'string') merged[key] = value;
  }
  return { command: command.trim(), args: [...args], env: merged };
}

/**
 * 此刻正在跑的 agent（`status === 'running'` 的那些）。
 *
 * 判据与市场那份（`dshmarket` 的 `agents.js`）逐字一致：`agents.list()` 里 `status` 正好是
 * `'running'` 的才算，列表读不到或抛错一律当「没有」—— 守卫宁可放过，也不能因为读不到状态
 * 就把更新整个锁死。**不排除调用者自己**：这正是「有对话在跑就别换插件文件」的意思。
 */
function runningAgentIds(agents) {
  if (agents === null || agents === undefined) return [];
  let listed;
  try {
    listed = typeof agents.list === 'function' ? agents.list() : null;
  } catch {
    return [];
  }
  if (!Array.isArray(listed)) return [];
  const ids = [];
  for (const agent of listed) {
    if (agent === null || typeof agent !== 'object' || agent.status !== 'running') continue;
    const id = typeof agent.id === 'string' && agent.id !== '' ? agent.id : 'agent';
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

/**
 * 给一句失败结论附上包管理器自己说的原因。
 *
 * `failure.message` 是手机、面板与日志**唯一**会显示的那句话，所以它必须自带原因：只写
 * 「跑过的命令 + 退出码」时，排错的人拿着一张只有命令的截图，一点办法都没有。pnpm 的诊断
 * 都在 `ERR_PNPM_*` / `ERROR` 那几行里，优先挑它；一行都没有（被 kill、旧版 pnpm 换了措辞）
 * 就退回最后一行有内容的输出 —— 进度条那种噪声先滤掉。挑不满就不硬凑，也别把整份输出塞进
 * 一句话里：完整的那份一直留在 `output` 里。
 */
function withReason(message, output) {
  const lines = String(output || '')
    .split('\n')
    .map(line => line.trimEnd())
    .filter(line => line.trim() !== '' && !/^Progress:/.test(line.trim()));
  if (lines.length === 0) return message;
  const marked = lines.filter(line => /ERR_PNPM|ERROR/.test(line));
  const reason = (marked.length > 0 ? marked : lines.slice(-1)).slice(0, 3).join('\n').slice(0, 600);
  if (reason === '') return message;
  // 文件被占用是最常见的「装不上、连恢复旧版也一起失败」：给一句能照着做的，别只丢一段日志。
  const hint = /EPERM|EBUSY|operation not permitted/i.test(String(output || ''))
    ? '文件被占用（隧道助手或杀毒软件占着），退出 DSH 再更新一次。\n'
    : '';
  return `${message}\n${hint}${reason}`;
}

/**
 * Windows 上「跑一个 `.cmd` / `.bat`」得先翻译成「让 cmd 去跑它」。
 *
 * 那不是可执行文件，是给 cmd 解释的批处理：`spawn('…\\pnpm.cmd', …)` 在 Windows 上必然失败
 * （`EINVAL`，路径形态再不对一点是 `EFTYPE`）—— 包管理器一次都没跑起来，而用户只看到一句
 * 「更新失败」。所以这里翻成 `cmd /d /s /c "<整行>"`。
 *
 * 引号是这个坑里唯一的细活：`/s /c` 会剥掉命令行的**最外一层**引号，所以整行外面包一层、
 * 每个参数各自再包一层 —— 剥掉外层之后，带空格的路径（`C:\Program Files\…`）才认得出来。
 * 参数仍然是数组、由这里拼，不经过 shell 的变量展开；`windowsVerbatimArguments` 让 Node
 * 原样把这一行递过去，别再替我们补一层引号。
 */
function cmdInvocation(command, args, { env = process.env } = {}) {
  const comspec = typeof env.ComSpec === 'string' && env.ComSpec.trim() !== '' ? env.ComSpec.trim() : 'cmd.exe';
  const quote = (value) => `"${String(value).replace(/"/g, '""')}"`;
  const line = [command, ...args].map(quote).join(' ');
  return {
    command: comspec,
    args: ['/d', '/s', '/c', `"${line}"`],
    // 这些值只有路径、包名和版本号，没有 `%`，不用担心 cmd 把它当变量展开。
    options: { windowsVerbatimArguments: true },
  };
}

/**
 * 超时杀进程树。
 *
 * Windows 上 `child.kill()` 只杀我们自己起的 cmd.exe，包管理器还活着继续改 profile 的依赖
 * 树 —— 界面说「超时失败」，盘还在被人写。所以那边按整棵树杀。
 */
function killTree(child, platform) {
  if (platform === 'win32' && typeof child.pid === 'number') {
    try {
      // 挂一个空的 error 监听：taskkill 不在 PATH 上时，没人收的 error 事件会把宿主进程带崩。
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
      killer.on('error', () => {});
      return;
    } catch {
      // taskkill 起不来就退化成杀自己那一层。
    }
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // 已经退出了。
  }
}

/** 跑一条命令，收 stdout+stderr 的尾巴。超时或非零退出码都如实带出来。 */
function run(command, args, { cwd, env, timeoutMs, platform = process.platform, spawnImpl = spawn }) {
  // `.cmd` / `.bat` 交给 cmd 解释；`.exe` 与别的平台照旧直接起。
  const invocation = platform === 'win32' && /\.(?:cmd|bat)$/i.test(command)
    ? cmdInvocation(command, args, { env })
    : { command, args, options: {} };
  return new Promise(resolve => {
    let child;
    try {
      child = spawnImpl(invocation.command, invocation.args, {
        cwd,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...invocation.options,
      });
    } catch (error) {
      resolve({ ok: false, code: null, output: '', error: String(error?.message || error) });
      return;
    }
    let output = '';
    const collect = chunk => {
      output += String(chunk);
      if (output.length > OUTPUT_TAIL * 2) output = output.slice(-OUTPUT_TAIL);
    };
    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);
    const timer = setTimeout(() => killTree(child, platform), timeoutMs);
    child.on('error', error => {
      clearTimeout(timer);
      resolve({ ok: false, code: null, output, error: String(error?.message || error) });
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ ok: code === 0, code, output: output.slice(-OUTPUT_TAIL), error: null });
    });
  });
}

/**
 * 装一次：把 <name> 换到 <version>。
 *
 * @param {object} options
 * @param {string} options.profileNodeModules profile 的 `node_modules` 目录
 * @param {string} options.version           要装的版本（注册表给的）
 * @param {() => any} [options.beforeInstall] 真正跑包管理器**之前**调一次（外壳用它把正在跑的
 *   那一代复制进回退目录）。包管理器一跑就把旧的 store 目录清掉了，晚一步没得复制。
 * @returns {Promise<{installed, skipped, beforeVersion, installedVersion, source, command,
 *   manager, healed, releaseAgeRecorded, output, failure}>}
 */
async function installLatest({
  profileNodeModules,
  version,
  name = DEFAULT_NAME,
  timeoutMs = INSTALL_TIMEOUT_MS,
  env = process.env,
  platform = process.platform,
  // 双源清单给出的包地址：给了就装这一份（npm 主源 / GitHub 备源同一份 tgz），没给就按包名装。
  tarball = null,
  // 目标版本的清单（查更新时已拿到）：装前预登记它声明的可选依赖版本，不再读旧版清单猜。
  manifest = null,
  // 去哪儿找包管理器。默认那组见 `toolSearchDirs`；注入只为测试。
  dirs = null,
  // 宿主发布的调用方式（`profileContext.packageManager`）。**优先用它**，理由见
  // `normalizeInvocation` 的文件注释（版本对不上会把 profile 的 store 认错）。
  packageManager = null,
  beforeInstall = null,
  onEvent = () => {},
  // 等 profile 写锁的上限；只给守卫注入短等待用，生产走默认。
  lockWaitMs = PROFILE_LOCK_WAIT_MS,
} = {}) {
  // 每一步事件落盘（成功也记，出事时能看到走到哪一步）；调用方传的 onEvent 照旧收到。
  const emit = event => {
    appendUpdateLog(event, { env });
    onEvent(event);
  };
  const beforeVersion = installedVersion(profileNodeModules, name);
  const profileDir = path.dirname(profileNodeModules);
  const searchDirs = dirs ?? toolSearchDirs({ platform, env });
  const hostInvocation = normalizeInvocation(packageManager);
  const childEnv = spawnEnv(searchDirs, env);

  const fail = (code, message) => ({
    installed: false,
    skipped: false,
    beforeVersion,
    installedVersion: installedVersion(profileNodeModules, name),
    source: declaredSource(profileDir, name),
    command: null,
    output: '',
    failure: { code, message },
  });

  /**
   * 来源那道门排在**挑包管理器之前**：非注册表来源连 `pnpm --version` 都不该跑一次 ——
   * 那一步只是探活，但排在前面会让「这台根本不该装」和「这台装不了」混成同一种失败。
   */
  const source = declaredSource(profileDir, name);
  const gate = installAllowedFor(source);
  if (!gate.ok) return fail(gate.code, gate.message);

  /**
   * 挑一个能用的包管理器：**宿主给的那个先试**（探一次 `--version`，跑不起来就当没有），
   * 之后才是 PATH 上的 pnpm / npm。返回 `{command, prefix, manager, kind}`。
   */
  async function pickManager() {
    if (hostInvocation) {
      const probe = await run(hostInvocation.command, [...hostInvocation.args, '--version'], {
        cwd: profileDir,
        env: { ...childEnv, ...hostInvocation.env },
        timeoutMs: 20000,
        platform,
      });
      if (probe.ok) {
        return { command: hostInvocation.command, prefix: hostInvocation.args, manager: 'pnpm', kind: 'host', env: hostInvocation.env };
      }
      emit({ phase: 'host-manager-unusable', output: probe.output });
    }
    const pnpm = resolveExecutable('pnpm', searchDirs, { platform, env });
    if (pnpm) return { command: pnpm, prefix: [], manager: 'pnpm', kind: 'path', env: {} };
    const npm = resolveExecutable('npm', searchDirs, { platform, env });
    if (npm) return { command: npm, prefix: [], manager: 'npm', kind: 'path', env: {} };
    return null;
  }

  const picked = await pickManager();
  if (!picked) {
    return fail(
      'PACKAGE_MANAGER_MISSING',
      '这台机器上找不到能用的包管理器（宿主没发布、PATH 上也没有 pnpm / npm），装不了新版。' +
        '装一个 pnpm（或 npm）之后重试；插件不会自己去下载解包 —— 那等于把包管理器的活抄一遍，' +
        '抄漏一处就是装出半个包。',
    );
  }

  // 真正会改盘的一段（备份 → pnpm add → 核对/回滚 → 登记排除清单）整体在 profile 写锁里跑，
  // 和 DSH 插件管理的装卸操作排同一队，避免两边同时改坏同一份依赖树。
  const performInstall = async () => {
  const previousComplete = beforeVersion !== null && installationProblem(profileNodeModules, name, beforeVersion) === null;
  // 备份正在跑的那一代：包的活就落在下面那一行 spawn 上，它一跑旧目录就没了。
  // 备份失败不该挡住更新（那是多一层保险），所以这里吞掉它的异常，由调用方记日志。
  // 但「装前准备」里停隧道助手停不掉是另一回事：Windows 上平台包被运行中的 exe 占住时，
  // pnpm 换不掉它，装完会被判不完整再回滚，回滚又让下一轮重新发现新版 —— 死循环还长期握着
  // profile 写锁。所以这时**不跑包管理器**，如实报成可重试，下个 tick 再来。
  if (typeof beforeInstall === 'function') {
    let prep = null;
    try {
      prep = await beforeInstall({ beforeVersion, command: null });
    } catch { /* 备份失败不挡更新 */ }
    if (prep && prep.tailcat && prep.tailcat.ok === false) {
      emit({ phase: 'tailcat-busy', version });
      return {
        installed: false,
        skipped: true,
        retryable: true,
        beforeVersion,
        installedVersion: installedVersion(profileNodeModules, name),
        source: declaredSource(profileDir, name),
        command: null,
        output: '',
        failure: {
          code: 'TAILCAT_BUSY',
          message: '更新前停不掉隧道助手（平台包被占用），这一轮先不装，稍后会自动重试；也可以先手动退出隧道助手再点更新。',
        },
      };
    }
  }

  // 需求变更：改为只放行本次目标版本，不再全局置 0。装前预登记让 pnpm 解析这一版时放行它，
  // 同时 profile 自己的 minimumReleaseAge 继续约束别的插件的 latest 浮动依赖。
  if (picked.manager === 'pnpm') {
    const optionalDeps = manifest
      ? declaredOptionalVersions(manifest)
      : optionalDepsToExclude(profileNodeModules, name);
    prerecordReleaseAgeExclusions(profileDir, name, version, optionalDeps);
  }
  // 命令行与环境变量各带一份，pnpm 12 只认后者（见 POLICY_ENV）。
  const policyArgs = ['--config.auto-install-peers=false', '--config.ignore-workspace-root-check=true', '--config.strict-dep-builds=false'];
  // DSH supplies the peers. A profile-local copy can shadow its runtime.
  const installArgs = (target) => picked.manager === 'pnpm'
    ? ['add', target, ...policyArgs]
    : ['install', target, '--legacy-peer-deps', '--no-audit', '--no-fund'];
  // 备源清单给出的是「直连 + 镜像」候选，逐个试到能装上的那一份；没有候选就按包名从注册表装。
  const targets = (Array.isArray(tarball) ? tarball : [tarball]).filter(usableTarball);
  if (!targets.length) targets.push(`${name}@${version}`);

  const runManager = (extraArgs, baseArgs) => run(picked.command, [...picked.prefix, ...baseArgs, ...extraArgs], {
    cwd: profileDir,
    env: { ...childEnv, ...picked.env, ...(picked.manager === 'pnpm' ? POLICY_ENV : {}) },
    // 多个镜像候选时每条单独限时，避免一条挂住的源吃掉整个安装窗口。
    timeoutMs: targets.length > 1 ? Math.min(timeoutMs, 180_000) : timeoutMs,
    platform,
  });

  let result = null;
  let output = '';
  let command = '';
  /**
   * 宿主环境对不上：不是这个包有问题，是这台机器的依赖树跟当前 pnpm 对不上 —— 不修的话，
   * 之后每一次更新都会撞同一堵墙。修一次、重试一次；修不了就如实失败，下个 tick 再来。
   *
   * 两种现场各有各的修法，判据都在 pnpm 自己的报错里：
   *   ① 布局是两个大版本之前建的（PUBLIC_HOIST_PATTERN_DIFF / VIRTUAL_STORE_DIR_MAX_LENGTH_DIFF）
   *      → 用现在这版 pnpm 重建依赖树；
   *   ② 记录的 store 与它现在解析的不是同一个（UNEXPECTED_STORE）→ 把**记录里的那个**写回
   *      profile 的 storeDir。只取报错点名、且确实存在于盘上的那个路径；记录本身就是旧盘 /
   *      不存在的路径时不动 —— 那是另一种坏法，写回去只会换一种失败。
   */
  let healed = null;
  for (const target of targets) {
    const args = installArgs(target);
    command = [picked.manager, ...args].join(' ');
    emit({ phase: 'install-started', command, manager: picked.kind });
    result = await runManager([], args);
    output = result.output;
    healed = null;
    if (!result.ok && picked.manager === 'pnpm') {
      if (HOIST_DIFF.test(output)) {
        const rebuild = await runManager([], ['install', '--no-frozen-lockfile', ...policyArgs]);
        if (rebuild.ok) {
          healed = 'rebuild';
          result = await runManager([], args);
          output = `${output}\n--- node_modules 是旧版 pnpm 建的，已重建依赖树并重试 ---\n${result.output}`;
        } else {
          output = `${output}\n--- 试着重建依赖树，但也没成：${rebuild.output} ---`;
        }
      } else if (/ERR_PNPM_UNEXPECTED_STORE/.test(output)) {
        const linked = /currently linked from the store at "([^"]+)"/.exec(output)?.[1];
        const modules = /The dependencies at "([^"]+)"/.exec(output)?.[1];
        if (linked && modules && isInsideDir(profileDir, modules) && fs.existsSync(linked)
          && ensureProfileStoreDir(profileDir, linked)) {
          healed = 'store';
          result = await runManager([], args);
          output = `${output}\n--- pnpm 记录的 store 与本机解析的不一致，已把记录里的那个写回 storeDir 并重试 ---\n${result.output}`;
        }
      }
    }
    if (result.ok) break;
  }
  // pnpm 11 的 hoisted workspace 下，根上那句 `pnpm add` 是一次 filtered install，会清掉
  // 聚合包间接引入的顶层子插件链接；状态文件标了 true 就补一次全量 install 重建这些入口，
  // 不让它留成「插件本身装上了、别的插件却找不到」的半份依赖树。frozen 保证只重铺、不刷新
  // 无关依赖（冷静期口径不变）。
  if (result.ok && picked.manager === 'pnpm' && filteredInstallMarker(profileNodeModules) === true) {
    const rebuildArgs = ['install', '--frozen-lockfile', ...policyArgs];
    const rebuild = await runManager([], rebuildArgs);
    if (rebuild.ok) {
      output += `\n--- filtered install 后补全 workspace 链接 ---\n${rebuild.output}`;
    } else {
      command = [picked.manager, ...rebuildArgs].join(' ');
      result = rebuild;
      output += `\n--- filtered install 后补全 workspace 链接失败 ---\n${rebuild.output}`;
    }
  }
  let after = installedVersion(profileNodeModules, name);
  const problem = result.ok && (after !== beforeVersion || after === version) ? installationProblem(profileNodeModules, name, version) : null;
  if (!result.ok || problem) {
    let message = result.ok
      ? `安装 ${version} 不完整：${problem}`
      : withReason(`${command} ${result.code === null ? '没能跑完' : `退出码 ${result.code}`}${result.error ? `：${result.error}` : ''}`, output);
    let rollback = null;
    // 只有更新破坏了原本完整的安装才重新装旧版；依赖和锁文件都交给同一个包管理器恢复。
    if (previousComplete && installationProblem(profileNodeModules, name, beforeVersion)) {
      emit({ phase: 'rollback-started', version: beforeVersion });
      const restored = await runManager(['--force'], installArgs(`${name}@${beforeVersion}`));
      const restoreProblem = installationProblem(profileNodeModules, name, beforeVersion);
      after = installedVersion(profileNodeModules, name);
      rollback = { ok: restored.ok && !restoreProblem, toVersion: beforeVersion, installedVersion: after };
      output += `\n--- 恢复 ${beforeVersion} ---\n${restored.output}`;
      message += rollback.ok ? `；已恢复 ${beforeVersion}` : `；恢复 ${beforeVersion} 失败：${restoreProblem || restored.error || restored.output}`;
    }
    return {
      installed: false,
      skipped: false,
      beforeVersion,
      installedVersion: after,
      source: declaredSource(profileDir, name),
      command,
      manager: picked.kind,
      healed,
      releaseAgeRecorded: false,
      output,
      rollback,
      failure: {
        code: result.ok ? 'INSTALL_INCOMPLETE' : result.code === null ? 'INSTALL_ABORTED' : 'INSTALL_FAILED',
        message,
      },
    };
  }
  // 退出码 0 不算数：**盘上版本真的变了**才算装上（市场那份代码吃过这个亏）。
  const changed = after !== null && after !== beforeVersion;
  // 装前预登记的幂等补登：实际装上的清单若带出新的可选依赖版本，在这里一并按盘上真实状态补齐。
  const releaseAgeRecorded = changed ? recordReleaseAgeExclusion(profileDir, name, after) : false;
  // 插件按平台带出来的可选依赖（如 tailcat 平台包）也是刚发就可能刚装上的，同批登记，
  // 否则这些包自己的锁条目会把后续安装挡在冷却窗口里。逐条尽力写，失败不影响主结果。
  if (changed) {
    for (const dep of optionalDepsToExclude(profileNodeModules, name)) {
      recordReleaseAgeExclusion(profileDir, dep.name, dep.version);
    }
  }
  return {
    installed: changed,
    skipped: false,
    beforeVersion,
    installedVersion: after,
    source: declaredSource(profileDir, name),
    command,
    manager: picked.kind,
    healed,
    releaseAgeRecorded,
    output,
    failure: changed
      ? null
      : {
        code: 'VERSION_UNCHANGED',
        message: withReason(`${command} 跑完了，但盘上还是 ${after ?? '读不到版本'}，这一次不算数`, output),
      },
  };
  };

  try {
    return await withProfileLock(profileDir, performInstall, { waitMs: lockWaitMs });
  } catch (error) {
    if (error && error.code === 'PROFILE_BUSY') {
      // 「现在不行」，不是坏了：DSH 的插件管理正握着锁在装/卸别的插件。一行都不写盘，下个 tick 再来。
      return {
        installed: false,
        skipped: true,
        retryable: true,
        beforeVersion,
        installedVersion: beforeVersion,
        source: declaredSource(profileDir, name),
        command: null,
        output: '',
        detail: error.message,
        failure: null,
      };
    }
    throw error;
  }
}

/**
 * 「让我变成最新」：先看这台是不是注册表来源，再看有没有人在干活，最后决定装不装。
 *
 * 面板那颗按钮**与外壳的自动更新**都打这个入口——两处同一套判定，免得出现「手动说有新版、自动
 * 说没有」这种最难查的偏差。已经是最新（`force` 为假）就什么都不做、如实报 `skipped`。
 * 来源排第一：只有从注册表装的包才该由注册表更新。`link:` / `file:` / `workspace:` 是有人**明确
 * 安排**的装法（开发机就这么跑），装一次注册表版会把那个指向悄悄换掉，表现为「明明改了代码却没
 * 生效」，改代码的人还以为是缓存；`force` 也过不去——这不是「现在不行」，是「这台不该这么装」。
 * 装之前先看有没有 agent 在跑：装会**就地换掉插件文件**（profile 里那一份），正在干活的对话可能
 * 正好在装配 / 读取插件目录，换到一半就是「读到半个包」。市场那条路也有同一道闸
 * （`AGENTS_RUNNING`），这条把它搬到插件自己这条路上；判到有人跑就不动盘，如实报「可再试」。
 *
 * `force` 是**用户明说「我知道，装吧」**的那一挡：同时跳过这道闸，且不管有没有新版都装一遍；
 * `auto` 跳过同一道闸，只是仍然「没新版就不动盘」。晾置期不再是「哪一档才跳过」：装时一律跳过，
 * 装完把这一版登记进排除清单（见文件头），三条路的安装条件因此一致。「查」用的是这台机器上
 * pnpm / npm 真正在用的注册表（`profileRegistry`），不是写死的官方源。
 */
async function installLatestIfNeeded(options = {}) {
  const { profileNodeModules, force = false, auto = false, name = DEFAULT_NAME, agents = null } = options;
  const beforeVersion = installedVersion(profileNodeModules, name);
  // 来源那道门排在最前：非注册表来源连「线上最新是几」都不用问 —— 答案再新也不该装，
  // 而且这一条同时管着手动与自动两条路（`force` / `auto` 都过不去）。
  const source = declaredSource(path.dirname(profileNodeModules), name);
  const gate = installAllowedFor(source);
  if (!gate.ok) {
    return {
      installed: false,
      skipped: true,
      beforeVersion,
      installedVersion: beforeVersion,
      source,
      command: null,
      output: '',
      failure: { code: gate.code, message: gate.message },
      check: null,
    };
  }
  // 查与装用同一个源：问一次这台机器上 pnpm / npm 真正在用的注册表（问不到才退回官方源）。
  // 不这样做的话，镜像 / 私有源机器上会出现「检查更新说连不上、手动装却是通的」。
  let registry;
  try {
    registry = await profileRegistry({
      profileNodeModules,
      packageManager: options.packageManager ?? null,
      env: options.env,
      platform: options.platform,
      dirs: options.dirs ?? null,
      cache: options.registryCache,
    });
  } catch (error) {
    // 注册表是明文 http 源：查与装都不做，如实回一句清楚的原因，别当作「没新版」悄悄放过。
    return {
      installed: false,
      skipped: false,
      beforeVersion,
      installedVersion: beforeVersion,
      source,
      command: null,
      output: '',
      failure: { code: 'REGISTRY_INSECURE', message: String((error && error.message) || error) },
      check: null,
    };
  }
  const check = await checkForUpdate({ installedVersion: beforeVersion, source, base: registry ?? undefined });
  // 「有没有新版」排在「有没有人在跑」**前面**：没东西可装的时候，拿一句「有对话在跑」挡住
  // 真正的答案（已经是最新）是误导。
  if (!force && !check.updateAvailable) {
    return {
      installed: false,
      skipped: true,
      beforeVersion,
      installedVersion: beforeVersion,
      source: check.source,
      command: null,
      output: '',
      failure: null,
      check,
    };
  }
  if (!force && !auto) {
    const running = runningAgentIds(agents);
    if (running.length > 0) {
      return {
        installed: false,
        skipped: false,
        beforeVersion,
        installedVersion: beforeVersion,
        source: check.source,
        command: null,
        output: '',
        runningAgents: running,
        retryable: true,
        check,
        failure: {
          code: 'AGENTS_RUNNING',
          message:
            `有 ${running.length} 个 agent 正在运行（${running.slice(0, 4).join(', ')}）。` +
            '装新版会就地替换插件文件，正在干活的对话可能读到半个包；等它完成（或先取消）再更新。' +
            '确定要现在装的话，点面板上的「强制更新」。',
        },
      };
    }
  }
  // 自动那一轮：同一版本真装失败后按退避窗口让路，到点再试一次，不再「一次失败就永久放弃」。
  // 刚发版的包 tarball 偶尔比元数据晚到，几分钟就自愈；永久放弃会让用户一直卡在旧版。但每两分钟
  // 重装回滚也不行 —— 回滚把盘上版本退回旧版、注册表还是这一版，于是每次 check 又说有新版，全程
  // 握着 profile 写锁让插件市场超时。窗口内不动盘，到点才试；手动点更新（force 或面板那颗普通
  // 按钮）都不在这里被挡；下一版发布时 key 变了，也照常装。
  const now = Date.now();
  const deferral = auto && !force ? autoDeferral(profileNodeModules, check.latestVersion, now) : null;
  if (deferral) {
    appendUpdateLog({
      phase: 'auto-deferred', version: check.latestVersion, auto: true,
      attempts: deferral.attempts,
      retryAt: deferral.exhausted ? '' : new Date(deferral.nextRetryAt).toISOString(),
      exhausted: deferral.exhausted,
    }, { env: options.env, now });
    const message = deferral.exhausted
      ? `自动安装 ${check.latestVersion} 连续失败 ${deferral.attempts} 次，本进程不再重试；在面板点一次更新可手动重试，或等下一版。`
      : `自动安装 ${check.latestVersion} 第 ${deferral.attempts} 次失败，退避到 ${new Date(deferral.nextRetryAt).toISOString()} 再试；在面板点一次更新可立即手动重试。`;
    return {
      installed: false,
      skipped: true,
      retryable: false,
      beforeVersion,
      installedVersion: beforeVersion,
      source: check.source,
      command: null,
      output: '',
      check,
      failure: { code: 'AUTO_VERSION_DEFERRED', message },
    };
  }
  const result = await installLatest({ ...options, version: check.latestVersion, manifest: check.manifest, tarball: check.tarballCandidates?.length ? check.tarballCandidates : check.tarball });
  // 结果单独记一行：失败码与原因是这次报告最缺的东西（phase 事件只进控制台，出事时手里没证据）。
  appendUpdateLog({
    phase: 'result', auto: auto === true, force: force === true,
    version: check.latestVersion, before: beforeVersion, after: result.installedVersion,
    installed: result.installed === true, skipped: result.skipped === true,
    failure: result.failure?.code ?? '', reason: result.failure?.message ?? '',
    rollback: result.rollback ? `${result.rollback.toVersion}:${result.rollback.ok}` : '',
  }, { env: options.env, now });
  if (result.installed) clearAutoFailure(profileNodeModules, check.latestVersion);
  if (result.installed) clearUpdateCheckCache();
  // 只记「真跑了包管理器、真没装上、也不是『现在不行』」的失败。等锁、有对话在跑都没动盘，
  // 下个 tick 照常再试，不能记成这版坏了 —— 否则装个 pnpm、锁一松开都得重启 DSH 才恢复。
  if (auto && !force && !result.skipped && result.retryable !== true && result.command && !result.installed) {
    recordAutoFailure(profileNodeModules, check.latestVersion, now);
  }
  return { ...result, check };
}

module.exports = {
  installLatest,
  installLatestIfNeeded,
  installedVersion,
  optionalDepsToExclude,
  declaredSource,
  // 「Windows 上怎么起包管理器」在本机跑不起来，守卫只能验拼好的那一行，所以这两样露出来。
  cmdInvocation,
  runCommand: run,
  toolSearchDirs,
  resolveExecutable,
  normalizeInvocation,
  runningAgentIds,
  profileRegistry,
  recordReleaseAgeExclusion,
  recordInstalledExclusions,
  ensureProfileStoreDir,
  parseRegistryOutput,
  DEFAULT_NAME,
  INSTALL_TIMEOUT_MS,
  OUTPUT_TAIL,
  // profile 写锁单测直接打它：验「拿不到锁就让路、拿到就串行」，比隔着整条安装链路更快更稳。
  withProfileLock,
  // 自动更新退避：单测直接打账本与退避时长，比隔着整条安装链路等真实计时更快更稳。
  autoDeferral,
  recordAutoFailure,
  clearAutoFailure,
  AUTO_RETRY_BASE_MS,
  AUTO_RETRY_MAX_MS,
  AUTO_RETRY_MAX_ATTEMPTS,
  // 更新日志：装包时落盘、面板路由读出来展示。
  appendUpdateLog,
  readUpdateLog,
  UPDATE_LOG_KEEP_DAYS,
};
