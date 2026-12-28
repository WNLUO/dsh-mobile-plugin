// 2026-12-27：反向 Tailcat 实验通道的助手分发（GitHub Release 资产 + sha256 pin + 镜像回退）。
// 2026-12-28：后台下载落盘成功后通知正在等助手的会话，避免会话一直停在 helper-missing。
// 资产约定与 .github/workflows/tailcat-helper.yml 对齐：固定 tag tailcat-latest，
// 六平台裸二进制 dsh-tailcat-host-<platform>-<version>[.exe]，清单 tailcat-release.json + SHA256SUMS。
'use strict';

/**
 * 助手二进制的 GitHub Release 分发层（不新增 npm 依赖，不走 npm 冻结的平台包）。
 *
 * 优先用随插件安装的 `dsh-mobile-tailcat-<平台>`；平台包没装上的机器（含 npm 只读冻结期间）
 * 按钉死的版本从 GitHub Release 取资产，再按清单里的 sha256 校验后原子落到
 * `$DSH_HOME/tailcat/<platform>-<version>/`（复用 `runtime.cjs` 的 materializeTailcatBinary，
 * Windows 上不会占住包目录导致 pnpm EPERM）。清单与资产都按 `version === TAILCAT_VERSION`
 * 与 `SHA256SUMS` 双重校验；换源只换传输路径，绝不放松校验。
 *
 * 国内 GitHub 常连不上，按顺序回退：GitHub 直连 → 三条公开 GitHub 代理 → 自有下载节点
 * `.../tailcat-helper` 镜像；任何一条给出错字节都会在 sha256 那步被拒，继续试下一条。
 *
 * 这一层只管「拿到可执行文件」：失败一律返回 `{ ok:false, reason, message }`，不抛给调用方，
 * 不影响插件启动；`findProvisionedBinary` 同步看缓存并触发后台下载，供 `resolveBinary` 调用。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { dshHome } = require('../shared/paths.js');
const {
  downloadAssetToFile, fetchErrorMessage, partialDirOf, preparePartial, prunePartials,
} = require('../shared/binary-download.cjs');
const { ipv4FirstFetch } = require('../shared/ipv4-first-fetch.cjs');
const { materializeTailcatBinary, runtimeDir } = require('./runtime.cjs');

/** 助手版本 pin：与 tailcat-host/runtime-version.json 一致；换版本要同步发六平台资产与清单。 */
const TAILCAT_VERSION = '1.1.17';

/** GitHub Release 固定 tag（URL 稳定，资产文件名含版本）。 */
const RELEASE_TAG = 'tailcat-latest';

const REPO = 'WNLUO/dsh-mobile-plugin';
const MANIFEST_NAME = 'tailcat-release.json';
const CHECKSUMS_NAME = 'SHA256SUMS';
const DEFAULT_BASE_URL = `https://github.com/${REPO}/releases/download/${RELEASE_TAG}`;

/**
 * 镜像只换传输路径：同一份版本、同一份资产名、同一份 sha256。
 *
 * 顺序（2026-12-27 调整）：GitHub 直连 → **自有 us / jp** → 三条公开 GitHub 代理。
 * R2 已不再承载隧道助手（2026-12-27 定位调整：R2 只放高频、缺了就断的东西），
 * 所以这里把它从镜像表里摘掉，免得每次配对先白跑一次 403。
 * 自有源排到公共代理之前的理由：公共代理是第三方服务，会限速、失效、甚至改返回内容
 * （实测 ghfast.top 直接连不上、ghproxy.net 单次 11.8 秒），而自有源与新版本是同一条发版
 * 动作推上去的、可用性在自己手上；万一它们全挂，后面还有代理兜底。任何一源给的字节都要过
 * 同一份 sha256，换源绝不放松校验（见 `tools/release-tailcat-helper.mjs` 的四源回读）。
 */
const MIRROR_BASE_URLS = [
  'https://ai-hub-app-download-us-1.uxu.me/tailcat-helper',
  'https://ai-hub-app-download-jp-1.uxu.me/tailcat-helper',
  `https://gh-proxy.com/https://github.com/${REPO}/releases/download/${RELEASE_TAG}`,
  `https://ghfast.top/https://github.com/${REPO}/releases/download/${RELEASE_TAG}`,
  `https://ghproxy.net/https://github.com/${REPO}/releases/download/${RELEASE_TAG}`,
];

/** 六平台资产表（与 build-tailcat-helper.mjs 的 platform id 一致），sha256 由版本清单 pin。 */
const ASSETS = {
  'darwin-arm64': { file: `dsh-tailcat-host-darwin-arm64-${TAILCAT_VERSION}`, bin: 'dsh-tailcat-host' },
  'darwin-x64': { file: `dsh-tailcat-host-darwin-x64-${TAILCAT_VERSION}`, bin: 'dsh-tailcat-host' },
  'linux-x64': { file: `dsh-tailcat-host-linux-x64-${TAILCAT_VERSION}`, bin: 'dsh-tailcat-host' },
  'linux-arm64': { file: `dsh-tailcat-host-linux-arm64-${TAILCAT_VERSION}`, bin: 'dsh-tailcat-host' },
  'win32-x64': { file: `dsh-tailcat-host-win32-x64-${TAILCAT_VERSION}.exe`, bin: 'dsh-tailcat-host.exe' },
  'win32-arm64': { file: `dsh-tailcat-host-win32-arm64-${TAILCAT_VERSION}.exe`, bin: 'dsh-tailcat-host.exe' },
};

const DOWNLOAD_TIMEOUT_MS = 120_000;
const MANIFEST_TIMEOUT_MS = 15_000;
const PROVISION_COOLDOWN_MS = 60_000;

/** 同一平台同一时刻只拉一次；失败冷却期内不再反复碰网络。 */
const inflight = new Map();
const cooldown = new Map();

/** 成功落盘后的唤醒回调：会话只在自己仍缺助手时订阅，拿到通知就重新 locate/start。 */
const provisionListeners = new Set();

/**
 * 订阅「助手已成功落盘」。返回取消订阅函数；回调异常不影响下载结果，也不影响其他订阅者。
 */
function onHelperProvisioned(listener) {
  if (typeof listener !== 'function') return () => {};
  provisionListeners.add(listener);
  return () => provisionListeners.delete(listener);
}

function notifyHelperProvisioned(result) {
  for (const listener of [...provisionListeners]) {
    try { listener(result); } catch { /* 会话唤醒失败不影响下载成功 */ }
  }
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function isFile(target) {
  try { return fs.statSync(target).isFile(); } catch { return false; }
}

function fail(reason, message) {
  return { ok: false, reason, message };
}

function platformId(platform = process.platform, arch = process.arch) {
  const os = platform === 'win32' ? 'win32' : platform;
  const cpu = arch === 'x64' ? 'x64' : arch === 'arm64' ? 'arm64' : arch;
  const id = `${os}-${cpu}`;
  return Object.prototype.hasOwnProperty.call(ASSETS, id) ? id : undefined;
}

/** 这一轮要试的下载根：显式 baseUrl 只试这一条（部署方 / 测试）。 */
function baseUrlsOf(options = {}) {
  if (typeof options.baseUrl === 'string' && options.baseUrl) return [options.baseUrl];
  return [DEFAULT_BASE_URL, ...MIRROR_BASE_URLS];
}

/** 缓存元数据文件名（与二进制同目录，落盘校验通过后写入）。 */
function cacheMetaPath(dir) {
  return path.join(dir, MANIFEST_NAME);
}

/** 读一份小清单 / 校验文件，带空闲超时；失败返回 null，不抛。 */
async function readText(url, fetchImpl, timeoutMs = MANIFEST_TIMEOUT_MS, setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout) {
  const doFetch = fetchImpl;
  if (typeof doFetch !== 'function') return null;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeoutImpl(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await doFetch(url, controller ? { signal: controller.signal } : undefined);
    if (!res || typeof res.ok === 'boolean' && !res.ok) return null;
    if (typeof res.text === 'function') return await res.text();
    if (typeof res.arrayBuffer === 'function') return Buffer.from(await res.arrayBuffer()).toString('utf8');
    return null;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeoutImpl(timer);
  }
}

/** SHA256SUMS 每行 `<64位小写hex>  <文件名>`，只收本次需要的那条。 */
function checksumEntryOf(text, name) {
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})\s+\*?(\S+)\s*$/.exec(line.trim());
    if (match && path.basename(match[2]) === name) return match[1];
  }
  return '';
}

/** 校验清单里的版本、tag、平台资产名与 sha256（与 SHA256SUMS 交叉比对）。 */
function validatePin({ manifest, checksumsText, platform, version }) {
  const asset = ASSETS[platform];
  if (!asset || !manifest || typeof manifest !== 'object') return null;
  if (manifest.version !== version) return null;
  if (manifest.tag !== RELEASE_TAG) return null;
  const entry = manifest.assets && manifest.assets[platform];
  if (!entry || typeof entry !== 'object') return null;
  if (entry.asset !== asset.file) return null;
  if (typeof entry.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(entry.sha256)) return null;
  // SHA256SUMS 必须有这一行且与清单逐字一致：缺行 / 错值都拒收，不许退化成单清单校验。
  const checksum = checksumEntryOf(checksumsText, asset.file);
  if (checksum !== entry.sha256) return null;
  return { ...asset, sha256: entry.sha256 };
}

/** 从一个源取版本清单与 SHA256SUMS，校验不过返回 null（换下一源）。 */
async function fetchPinFrom({ base, platform, version, fetchImpl, setTimeoutImpl, clearTimeoutImpl }) {
  const root = String(base).replace(/\/+$/, '');
  const doFetch = fetchImpl || ipv4FirstFetch;
  const [manifestText, checksumsText] = await Promise.all([
    readText(`${root}/${MANIFEST_NAME}`, doFetch, MANIFEST_TIMEOUT_MS, setTimeoutImpl, clearTimeoutImpl),
    readText(`${root}/${CHECKSUMS_NAME}`, doFetch, MANIFEST_TIMEOUT_MS, setTimeoutImpl, clearTimeoutImpl),
  ]);
  if (!manifestText || !checksumsText) return null;
  let manifest;
  try { manifest = JSON.parse(manifestText); } catch { return null; }
  return validatePin({ manifest, checksumsText, platform, version });
}

/** 原子写缓存元数据，缓存命中时据此复核二进制 sha256。 */
function writeCacheMeta(dir, meta) {
  const target = cacheMetaPath(dir);
  const staging = `${target}.staging-${process.pid}-${Date.now().toString(36)}`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(staging, JSON.stringify(meta));
    fs.renameSync(staging, target);
  } catch {
    try { fs.rmSync(staging, { force: true }); } catch { /* 下次覆盖 */ }
  }
}

/**
 * 同步查一份已校验过的运行时副本；没有或校验不过返回 null。
 *
 * 缓存目录里同时记下版本与 sha256，命中前复核二进制字节 —— 半截文件、旧版本或被换掉的
 * 文件一律不当可用。cacheMetaPath 缺失时不猜 sha256，直接重新获取。
 */
function cachedBinary(options = {}) {
  const platform = options.platformId || platformId(options.platform, options.arch);
  const version = options.version || TAILCAT_VERSION;
  const asset = platform ? ASSETS[platform] : null;
  if (!asset) return null;
  const dir = runtimeDir({ ...options, platform, version });
  const binary = path.join(dir, asset.bin);
  if (!isFile(binary)) return null;
  let meta;
  try { meta = JSON.parse(fs.readFileSync(cacheMetaPath(dir), 'utf8')); } catch { return null; }
  if (!meta || meta.version !== version || meta.platform !== platform || meta.asset !== asset.file) return null;
  if (typeof meta.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(meta.sha256)) return null;
  let digest;
  try { digest = sha256Hex(fs.readFileSync(binary)); } catch { return null; }
  return digest === meta.sha256 ? binary : null;
}

/** 并发合并 + 失败冷却，避免面板/会话每次入口都把七个源打一遍。 */
function withLock(key, task) {
  const existing = inflight.get(key);
  if (existing) return existing;
  const promise = Promise.resolve().then(task).finally(() => inflight.delete(key));
  inflight.set(key, promise);
  return promise;
}

/**
 * 获取一份可用的助手二进制；不抛错，失败返回 `{ ok:false, reason, message }`。
 *
 * 可注入（测试用）：platform/platformId、arch、home、version、baseUrl、fetchImpl、offline、
 * timeoutMs、maxMs、setTimeoutImpl、clearTimeoutImpl、log。
 */
async function ensureTailcatHelper(options = {}) {
  const platform = options.platformId || platformId(options.platform, options.arch);
  const version = options.version || TAILCAT_VERSION;
  const asset = platform ? ASSETS[platform] : null;
  if (!platform || !asset) {
    return fail('unsupported-platform', `这台机器（${options.platform || process.platform}/${options.arch || process.arch}）不在助手支持的平台上`);
  }
  const cached = cachedBinary(options);
  if (cached) return { ok: true, path: cached, source: 'cache', version, platform };
  if (options.offline) return fail('offline', '本机没有缓存的隧道助手，且当前不允许联网下载');

  const home = options.home || dshHome();
  const key = `${platform}:${version}:${home}`;
  return withLock(key, async () => {
    const cachedNow = cachedBinary(options);
    if (cachedNow) return { ok: true, path: cachedNow, source: 'cache', version, platform };

    const root = options.cacheRoot
      ? path.join(options.cacheRoot, version, platform)
      : runtimeDir({ ...options, home, platform, version });
    const staging = options.cacheRoot
      ? path.join(options.cacheRoot, '.partial', version, platform)
      : partialDirOf(root, version, platform);
    const idleMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DOWNLOAD_TIMEOUT_MS;
    const hardMs = Number(options.maxMs) > 0 ? Number(options.maxMs) : Math.max(idleMs * 5, 60_000);
    const bases = baseUrlsOf(options);
    const attempts = [];
    for (const base of bases) {
      let pinned;
      try {
        pinned = await fetchPinFrom({
          base, platform, version,
          fetchImpl: options.fetchImpl,
          setTimeoutImpl: options.setTimeoutImpl,
          clearTimeoutImpl: options.clearTimeoutImpl,
        });
      } catch (error) {
        attempts.push(`清单：${fetchErrorMessage(error)}`);
        continue;
      }
      if (!pinned) {
        attempts.push('清单版本或校验和不符');
        continue;
      }
      const prepared = preparePartial(staging, `${pinned.file}:${pinned.sha256}`);
      const url = `${String(base).replace(/\/+$/, '')}/${pinned.file}`;
      let result;
      try {
        result = await downloadAssetToFile({
          url,
          targetPath: prepared.partial,
          fetchImpl: options.fetchImpl,
          idleMs,
          hardMs,
          partialBytes: prepared.partialBytes,
          expectedSha256: pinned.sha256,
          setTimeoutImpl: options.setTimeoutImpl,
          clearTimeoutImpl: options.clearTimeoutImpl,
        });
      } catch (error) {
        attempts.push(fetchErrorMessage(error));
        continue;
      }
      if (!result.ok) {
        attempts.push(result.message || result.code || '下载失败');
        continue;
      }
      const dest = materializeTailcatBinary({
        candidate: result.path,
        platform,
        version,
        name: pinned.bin,
        home,
        log: options.log,
      });
      if (!dest) return fail('install-failed', '助手已校验，但写入运行时目录失败（检查磁盘空间或安全软件占用）');
      writeCacheMeta(path.dirname(dest), {
        version, platform, asset: pinned.file, sha256: pinned.sha256, tag: RELEASE_TAG,
      });
      try { fs.rmSync(prepared.partial, { force: true }); } catch { /* 成功落盘后不留半截包 */ }
      try { prunePartials(options.cacheRoot || path.join(home, 'tailcat'), version, platform); } catch { /* 清理失败不影响 */ }
      const provisioned = { ok: true, path: dest, source: 'downloaded', version, platform };
      notifyHelperProvisioned(provisioned);
      return provisioned;
    }
    return fail('download-failed', `获取隧道助手失败：${attempts.length} 个源均不可用（${attempts.join('；')}）`);
  });
}

/** 后台触发一次获取，带失败冷却；任何异常都吞掉，绝不影响插件启动。 */
function scheduleProvision(options = {}) {
  const platform = options.platformId || platformId(options.platform, options.arch);
  const version = options.version || TAILCAT_VERSION;
  if (!platform || options.offline) return;
  const home = options.home || dshHome();
  const key = `${platform}:${version}:${home}`;
  const until = cooldown.get(key) || 0;
  if (Date.now() < until) return;
  void ensureTailcatHelper(options).then((result) => {
    if (!result.ok) cooldown.set(key, Date.now() + PROVISION_COOLDOWN_MS);
    else cooldown.delete(key);
  }).catch(() => {
    cooldown.set(key, Date.now() + PROVISION_COOLDOWN_MS);
  });
}

/**
 * `resolveBinary` 用的同步入口：命中已校验的缓存就返回路径，否则后台启动一次获取，
 * 本次返回 null（等下一次入口 `locate()` 再拿到路径）。
 */
function findProvisionedBinary(options = {}) {
  const found = cachedBinary(options);
  if (found) return found;
  scheduleProvision(options);
  return null;
}

module.exports = {
  TAILCAT_VERSION,
  RELEASE_TAG,
  DEFAULT_BASE_URL,
  MIRROR_BASE_URLS,
  ASSETS,
  MANIFEST_NAME,
  CHECKSUMS_NAME,
  platformId,
  baseUrlsOf,
  validatePin,
  checksumEntryOf,
  cachedBinary,
  ensureTailcatHelper,
  findProvisionedBinary,
  onHelperProvisioned,
  scheduleProvision,
};
