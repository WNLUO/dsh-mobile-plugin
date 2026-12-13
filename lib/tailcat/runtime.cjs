'use strict';

/**
 * 助手二进制的运行时副本：把平台包里的那份落到 `$DSH_HOME/tailcat/<platform>-<version>/` 再执行。
 *
 * 为什么要复制：pnpm 的 `importPackage` 先写临时目录再 rename，而 Windows 不允许 rename 内部有
 * **已映射映像文件**的目录；助手常驻、映像就在平台包里，于是桌面端运行期间任何插件安装 / 卸载都
 * 会 `ERR_PNPM_EPERM`。`lib/shell/tailcat-gate.js` 的规避只护自更新，宿主插件管理器走上游 pnpm
 * 流程不过那道闸。把映像搬出包目录更彻底；外置失败回落包内二进制时，那道闸仍是唯一保护。
 * 与 cloudflared 同一套约定：落在 `dshHome()` 下、按版本分目录、只保留当前版本（见
 * `lib/cloudflared/provision.cjs` 的 `cacheRoot` / `pruneOldVersions`）；区别是来源——它按平台
 * 下载，这里复用 npm 平台包、只复制不联网。纯文件操作，失败返回 `null` 由调用方回落：这条通道
 * 装不上就不具备，不能影响插件启动。
 */

const fs = require('node:fs');
const path = require('node:path');
const { dshHome } = require('../shared/paths.js');

/** 运行时根目录：`$DSH_HOME/tailcat`。 */
function runtimeRoot(home) {
  return path.join(home || dshHome(), 'tailcat');
}

/** 某个平台与平台包版本对应的目录：`$DSH_HOME/tailcat/<platform>-<version>`。 */
function runtimeDir(options = {}) {
  return path.join(runtimeRoot(options.home), `${options.platform}-${options.version}`);
}

/** 已有副本是否就是当前这份：大小一致、且不比来源旧。 */
function isCurrent(candidate, dest) {
  try {
    const source = fs.statSync(candidate);
    const copy = fs.statSync(dest);
    return copy.size === source.size && copy.mtimeMs >= source.mtimeMs;
  } catch {
    return false;
  }
}

/** 只保留当前版本，旧版本目录顺手清掉（失败不影响运行）。 */
function pruneOldVersions(options = {}) {
  const { platform, keep, log = () => {} } = options;
  const root = runtimeRoot(options.home);
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(`${platform}-`)) continue;
    const target = path.join(root, entry.name);
    if (path.resolve(target) === path.resolve(keep)) continue;
    try {
      fs.rmSync(target, { recursive: true, force: true });
    } catch (error) {
      log('warn', 'dsh-mobile-plugin: 清理旧版隧道助手失败：%s', error?.message || error);
    }
  }
}

/**
 * 把 `candidate` 复制到运行时目录并返回副本路径；拿不准或失败时返回 `null`。
 *
 * 复用判定按「大小 + mtime 不旧于来源」：平台包被 pnpm 重新导入后来源会更新，此时重拷一份；
 * 否则直接复用，避免每次启动都写 17 MB。
 *
 * @param {{candidate?: string, platform?: string, version?: string, name?: string,
 *   home?: string, log?: (level: string, message: string, ...rest: any[]) => void}} [options]
 * @returns {string|null}
 */
function materializeTailcatBinary(options = {}) {
  const { candidate, platform, version, name, log = () => {} } = options;
  if (!candidate || !platform || !version || !name) return null;
  if (!fs.existsSync(candidate)) return null;

  const dir = runtimeDir(options);
  const dest = path.join(dir, name);
  const staging = `${dest}.staging-${process.pid}-${Date.now().toString(36)}`;
  try {
    if (isCurrent(candidate, dest)) return dest;
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(candidate, staging);
    // npm 包里的可执行位不保证跨包管理器存活，POSIX 上显式补一次。
    if (process.platform !== 'win32') fs.chmodSync(staging, 0o755);
    fs.renameSync(staging, dest); // 同目录 rename，原子替换
    pruneOldVersions({ ...options, keep: dir });
    return dest;
  } catch (error) {
    try {
      fs.rmSync(staging, { force: true });
    } catch {
      /* 残留的 staging 下次 rename 会覆盖，忽略 */
    }
    log('warn', 'dsh-mobile-plugin: 隧道助手外置失败，回落到包内二进制：%s', error?.message || error);
    return null;
  }
}

module.exports = {
  runtimeRoot,
  runtimeDir,
  materializeTailcatBinary,
};
