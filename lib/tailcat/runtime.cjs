'use strict';

/**
 * 助手二进制的运行时副本：把平台包里的那份落到 `$DSH_HOME/tailcat/<platform>-<version>/`
 * 再执行，不再从 pnpm 管理的包目录里拉起。
 *
 * 为什么要复制：pnpm 的 `importPackage` 是「先写 `<pkg>_tmp_*`、再 rename 到正式目录」，
 * 而 Windows 不允许 rename 一个内部存在**已映射映像文件**的目录。助手是常驻进程，映像就在
 * `dsh-mobile-tailcat-<platform>/` 里，于是桌面端运行期间任何插件安装 / 卸载都会
 * `ERR_PNPM_EPERM`。`lib/shell/tailcat-gate.js` 为自更新做过同一现象的规避（装包前停助手），
 * 但宿主插件管理器走的是上游 pnpm 流程，不经过那道闸；把映像搬出包目录是更彻底的解法。
 * 那道闸仍然保留：外置失败（目录不可写、磁盘满、被杀软拦住）回落包内二进制时，它是唯一保护。
 *
 * 与 cloudflared 同一套约定：都落在 `dshHome()` 下、按版本分目录、只保留当前版本
 * （见 `lib/cloudflared/provision.cjs` 的 `cacheRoot` / `pruneOldVersions`）。区别是来源——
 * cloudflared 要按平台下载，这里直接复用 npm 平台包里随包分发的那份，所以只复制、不联网。
 *
 * 纯文件操作，失败一律返回 `null` 由调用方回落包内二进制：这条通道装不上就不具备，
 * 不能因为外置失败影响插件启动。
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
