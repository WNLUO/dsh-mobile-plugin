// 2026-12-15：Linux 改为下载版本无关的裸可执行文件——厂商会下架旧版本 tar（4.1.1 已 404）。
// 2026-12-01：自定义入口是 shebang 脚本时不再追加 --workdir，尊重脚本自带的 workdir（feedback 2179:6212）。
// 2026-12-18：首次安装的下载加显式超时，同一时刻只跑一发（面板重试、自动重连共用这次结果）。
// 2026-12-25：Windows 优先复用 %USERPROFILE%\zeronews\zeronews.exe，与 macOS 一致只跑用户手动安装那份（7335:22070）。
// ZeroNews 客户端获取层：自带 → 系统 PATH → 缓存 → 官方地址下载，四平台固定路径。
'use strict';

/**
 * 在用户电脑上弄到一份能用的 zeronews 可执行文件。像 cloudflared 那样单独一层：
 * 用户不用自己装——插件按平台从官方地址下载、落到自己的运行目录。
 *
 * 官方下载地址（2026-11-22 实测 HEAD 均为 200；Linux 直链 2026-12-15 实测 200）：
 *   macOS arm64   https://download.zeronews.cc/macos/arm/zeronews
 *   macOS x64     https://download.zeronews.cc/macos/amd/zeronews
 *   Windows x64   https://download.zeronews.cc/windows/x64/zeronews.exe
 *   Linux x64     https://download.v2.zeronews.cc/linux/x86_x64/zeronews
 *   Linux arm64   https://download.v2.zeronews.cc/linux/arm64/zeronews
 *
 * 三条来源按优先级：环境变量 / PATH 里已有 → 缓存 → 下载。四个平台下载的都是裸可执行文件；
 * Linux 也不再用带版本号的 tar（官方只保留当前版本的包，旧版本会变成 404）。
 * 所有 I/O 都可注入，守卫用假体走完整条分支。
 */

const fs = require('node:fs');
const path = require('node:path');
const { dshHome } = require('../shared/paths.js');

// 客户端最低版本（换代目标）；下载地址不再拼接它——官方只保留最新版本的 tar，旧版本会 404。
const VERSION = '4.1.1';
const DOWNLOADS = {
  'darwin-arm64': 'https://download.zeronews.cc/macos/arm/zeronews',
  'darwin-x64': 'https://download.zeronews.cc/macos/amd/zeronews',
  'win32-x64': 'https://download.zeronews.cc/windows/x64/zeronews.exe',
  'linux-x64': 'https://download.v2.zeronews.cc/linux/x86_x64/zeronews',
  'linux-arm64': 'https://download.v2.zeronews.cc/linux/arm64/zeronews',
};

function platformId(platform, arch) {
  const p = platform || process.platform;
  const a = arch || process.arch;
  const key = `${p}-${a}`;
  return DOWNLOADS[key] ? key : '';
}

function downloadUrlOf(platform, arch) {
  return DOWNLOADS[platformId(platform, arch)] || '';
}

function runDir(root) {
  return root || path.join(dshHome(), 'zeronews-run');
}

/**
 * 客户端的工作目录沿用仓库既有惯例：可执行文件所在目录就是它的运行目录（各处 cwd 一直这么设，
 * config.yml 也从这里读）。插件自带 / 下载的客户端落在 runDir()（dshHome()/zeronews-run），普通
 * 用户可写；显式传 --workdir 后客户端不会再退回默认的 /etc/zeronews（那儿普通用户建不了）。
 */
function workDirOf(binary) {
  return path.dirname(String(binary || ''));
}

/**
 * 自定义入口可能是包装脚本（DSHM_ZERONEWS_BIN 指过去的那份），脚本自己 exec 真客户端时已带
 * --workdir；插件再追加一项，客户端按最后一项解析就会去错目录读不到 config.yml。
 * 只读文件头两个字节判断 #!；读不到 / 读失败都当普通二进制，保持既有行为。
 */
function isShebangScript(binary) {
  let fd;
  try {
    fd = fs.openSync(binary, 'r');
    const head = Buffer.alloc(2);
    return fs.readSync(fd, head, 0, 2, 0) === 2 && head[0] === 0x23 && head[1] === 0x21;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* 关不掉也不影响判断 */ } }
  }
}

/** 给一条 CLI 参数追加上 --workdir，所有子命令统一走这里，别漏；脚本入口自带 workdir 时不追加。 */
function withWorkDir(args, binary) {
  if (isShebangScript(binary)) return [...args];
  return [...args, '--workdir', workDirOf(binary)];
}

/**
 * 只「找」一份已经在本机的 zeronews，绝不下下载：只读状态 / 账号数据那条路要用它，
 * 面板打开一下不该顺手把几十兆客户端拉下来。来源顺序与 ensure 一致：显式 / PATH / 系统安装 / 缓存。
 *
 * @param {object} options
 * @param {() => string} [options.env] 读环境变量（PATH / DSHM_ZERONEWS_BIN）
 * @param {object} [options.fsImpl] 文件系统注入
 * @param {object} [options.platform] { platform, arch }
 * @param {string} [options.root] 运行目录
 * @returns {{ok:boolean, path:string, source:string, code?:string}}
 */
function locateZeroNews(options = {}) {
  const fsImpl = options.fsImpl || fs;
  const readEnv = typeof options.env === 'function' ? options.env : (key) => process.env[key] || '';
  const plat = options.platform || {};
  const dir = runDir(options.root);
  const binName = (plat.platform || process.platform) === 'win32' ? 'zeronews.exe' : 'zeronews';
  const cached = path.join(dir, binName);
  const exists = (p) => { try { return fsImpl.statSync(p).isFile(); } catch { return false; } };

  const explicit = readEnv('DSHM_ZERONEWS_BIN');
  if (explicit && exists(explicit)) return { ok: true, path: explicit, source: 'env' };
  // 用户自己装的客户端在只读位置时，换代会把它搬到插件目录并在这里记一笔；之后一律用这一份。
  const active = typeof options.active === 'function' ? options.active() : options.active;
  const activePath = typeof active === 'string' && active ? active : (() => {
    try { return String(fsImpl.readFileSync(activeMarkerPath(options), 'utf8')).trim(); } catch { return ''; }
  })();
  if (activePath && exists(activePath)) return { ok: true, path: activePath, source: 'active' };
  // macOS 装到 /Applications/zeronews/zeronews，Windows 装到 %USERPROFILE%\zeronews\zeronews.exe；
  // 那份可能已经登录，优先复用，别另起一份未登录的。
  const platform = plat.platform || process.platform;
  let systemInstalled = '';
  if (platform === 'darwin') systemInstalled = path.join('/Applications/zeronews', binName);
  else if (platform === 'win32') {
    const userProfile = readEnv('USERPROFILE');
    if (userProfile) systemInstalled = path.join(userProfile, 'zeronews', binName);
  }
  if (systemInstalled && exists(systemInstalled)) return { ok: true, path: systemInstalled, source: 'system' };
  for (const entry of String(readEnv('PATH') || '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(entry, binName);
    if (exists(candidate)) return { ok: true, path: candidate, source: 'path' };
  }
  if (exists(cached)) return { ok: true, path: cached, source: 'cache' };
  return { ok: false, path: '', source: '', code: 'not-installed' };
}

function permissionCode(error) {
  const code = error && typeof error.code === 'string' ? error.code : '';
  return code === 'EACCES' || code === 'EPERM' || code === 'EROFS' || code === 'EBUSY' || code === 'ENOTDIR';
}

/** 插件自己那份客户端的落点（换代时搬到这里，位置一定可写）。 */
function ownBinaryPath(options = {}) {
  const binName = (options.platform && options.platform.platform ? options.platform.platform : process.platform) === 'win32' ? 'zeronews.exe' : 'zeronews';
  return path.join(runDir(options.root), binName);
}

/**
 * 插件自己选定的那份客户端（搬到自己目录之后用）：内容是一行绝对路径。
 * 放文件而不是塞进设置，是为了不扩移动端设置契约 —— 它只影响本机用哪个可执行文件。
 */
function activeMarkerPath(options = {}) {
  return path.join(runDir(options.root), '.active-binary');
}

/**
 * 把官方客户端下载到指定路径（换代用：落到 `<bin>.next`，正在跑的那份原样不动）。
 *
 * 先写 `dest.download` 再改名：中途断网只会留下一个临时文件，不会出现半截可执行文件被当成新版。
 * 平台认不出 / 没网 / 下载失败都如实回，绝不覆盖调用方已有的东西。
 *
 * @param {string} dest 目标文件路径
 * @param {object} [options] 与 ensureZeroNews 同一组注入点
 * @returns {Promise<{ok:boolean, path:string, code?:string}>}
 */
async function downloadClientTo(dest, options = {}) {
  const doFetch = typeof options.fetchImpl === 'function'
    ? options.fetchImpl
    : (typeof globalThis.fetch === 'function' ? globalThis.fetch : null);
  const plat = options.platform || {};
  const key = platformId(plat.platform, plat.arch);
  if (!key) return { ok: false, path: '', code: 'unsupported-platform' };
  if (!doFetch || !dest) return { ok: false, path: '', code: 'download-failed' };
  const fsImpl = options.fsImpl || fs;
  const staging = `${dest}.download`;
  // 换代这条路跑在体检定时器里：下载要是挂住，后面的体检也跟着停。给个上限，超时当这次没下成。
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 180_000;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const response = await doFetch(DOWNLOADS[key], controller ? { signal: controller.signal } : undefined);
    if (!response || response.ok !== true) return { ok: false, path: '', code: 'download-failed' };
    const bytes = Buffer.from(await response.arrayBuffer());
    fsImpl.mkdirSync(path.dirname(dest), { recursive: true });
    fsImpl.writeFileSync(staging, bytes, { mode: 0o755 });
    fsImpl.rmSync(dest, { force: true });
    fsImpl.renameSync(staging, dest);
    return { ok: true, path: dest };
  } catch (error) {
    try { fsImpl.rmSync(staging, { force: true }); } catch { /* 清不掉也不影响返回 */ }
    // 只读安装位置（用户自己装在 /usr/local/bin、Program Files 这种）与「没网」要分开：
    // 前者只能换到插件自己的目录去升级，后者等下一轮再试就行。
    return { ok: false, path: '', code: permissionCode(error) ? 'no-permission' : 'download-failed' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 首次安装的下载在飞时就这一个：调用方共用结果，别并发下两遍写同一个缓存文件。 */
let installInFlight = null;

/**
 * @param {object} options
 * @param {() => string} [options.env] 读环境变量（PATH / DSHM_ZERONEWS_BIN）
 * @param {object} [options.fsImpl] 文件系统注入
 * @param {(url: string, init?: object) => Promise<{ok:boolean, arrayBuffer:()=>Promise<ArrayBuffer>}>} [options.fetchImpl]
 * @param {object} [options.platform] { platform, arch }
 * @param {string} [options.root] 运行目录
 * @param {number} [options.timeoutMs] 下载的显式超时（毫秒），缺省 180 秒
 */
async function ensureZeroNews(options = {}) {
  // 同一时刻只跑一发：面板「连接」、自动重连与「开始接入」撞在一起时共用这一次下载。
  // 下载带显式超时（见下），所以这一发一定在时限内落地，等待方不会各自卡满平台的默认超时。
  if (installInFlight) return installInFlight;
  const run = installZeroNews(options);
  installInFlight = run;
  try { return await run; } finally { if (installInFlight === run) installInFlight = null; }
}

async function installZeroNews(options = {}) {
  const doFetch = typeof options.fetchImpl === 'function'
    ? options.fetchImpl
    : (typeof globalThis.fetch === 'function' ? globalThis.fetch : null);
  const plat = options.platform || {};
  const key = platformId(plat.platform, plat.arch);
  const dir = runDir(options.root);
  const binName = (plat.platform || process.platform) === 'win32' ? 'zeronews.exe' : 'zeronews';
  const cached = path.join(dir, binName);
  const fsImpl = options.fsImpl || fs;

  // ① 用户显式指定 / PATH 上已有 / 系统安装 / 缓存，直接用。
  const located = locateZeroNews(options);
  if (located.ok) return located;
  // ② 都不支持或没网，如实说。
  if (!key) return { ok: false, code: 'unsupported-platform', path: '', source: '' };
  if (!doFetch) return { ok: false, code: 'download-failed', path: '', source: '' };

  const url = DOWNLOADS[key];
  // 下载要有显式的头上限：弱网里连接建立了、body 不再回来时，只靠平台默认的超时会静默挂五分钟。
  // 超时当这次没下成，落到退避重连时重来；面板也能拿到一句能看懂的原因，而不是一直转圈。
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 180_000;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timedOut = false;
  let timer = null;
  const deadline = new Promise((resolve) => {
    timer = setTimeout(() => { timedOut = true; if (controller) controller.abort(); resolve(null); }, timeoutMs);
  });
  try {
    const response = await Promise.race([doFetch(url, controller ? { signal: controller.signal } : undefined), deadline]);
    if (!response) return { ok: false, code: 'download-timeout', path: '', source: '' };
    if (!response || response.ok !== true) return { ok: false, code: 'download-failed', path: '', source: '' };
    const body = await Promise.race([response.arrayBuffer(), deadline]);
    if (!body) return { ok: false, code: 'download-timeout', path: '', source: '' };
    const bytes = Buffer.from(body);
    fsImpl.mkdirSync(dir, { recursive: true });
    fsImpl.writeFileSync(cached, bytes, { mode: 0o755 });
    return { ok: true, path: cached, source: 'downloaded' };
  } catch {
    return { ok: false, code: timedOut ? 'download-timeout' : 'download-failed', path: '', source: '' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

module.exports = {
  VERSION, DOWNLOADS, platformId, downloadUrlOf, runDir, workDirOf, withWorkDir, locateZeroNews, ensureZeroNews,
  downloadClientTo, ownBinaryPath, activeMarkerPath,
};
