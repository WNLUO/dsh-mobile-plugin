'use strict';

/**
 * 2026-12-23：查新版改走 npm + GitHub 双源（见 `update-sources.cjs`）；`latestVersion`
 * 仍只问 npm，供发版脚本与旧调用方使用。
 * 2026-12-24：查更新结果带上目标清单，供安装前预登记冷静期排除项。
 * 2026-12-28：后台查询按 `update-sources.cjs` 的 30 分钟窗口复用；手动检查传 force 绕过。
 *
 * 「有没有新版」由插件自己回答：主源问 npm 注册表（`<registry>/<name>/latest`），
 * 备源问 GitHub 固定 tag 下的 `plugin-release.json`，取两源中版本更高的那份。
 *
 * 更新分「查」和「装」：查不需要市场（公开包一个 GET 就够），装由 `update-install.cjs` 在
 * profile 里自己跑包管理器，用这同一份清单里的 tarball。绕开市场的理由很具体：市场没装、
 * 太老或坏了，「检查更新」就整个答不出来。
 *
 * 边界：这里只查不装，不碰 profile、不写盘；`source` 由调用方给（盘上依赖声明或上次问到的
 * 市场结果），本模块只透传，不会为它去敲市场。判据是「线上版本严格大于盘上版本」，线上
 * 更旧一律报没有新版——「这次更新会降级」必须由版本比较判定。
 */

const { resolveSources, compareVersion } = require('./update-sources.cjs');

/** 默认注册表：官方源。私有镜像 / 测试用 `DSHM_NPM_REGISTRY` 覆盖。 */
const DEFAULT_REGISTRY = 'https://registry.npmjs.org';

/** 本插件的 npm 包名（`package.json` 的 name）。 */
const DEFAULT_NAME = 'dsh-mobile-plugin';

/**
 * 一次查询的上限。查更新是背景动作，宁可如实报「连不上」也不要挂住面板。
 *
 * 8 秒对直连 npm 官方源或慢镜像常常不够：TCP 连上了、对端迟迟不回，到点被我们自己
 * abort，报出来就是「连不上 npm 注册表：This operation was aborted」——那是超时，
 * 不是对方明确拒绝。放宽到 15 秒，慢但能到的源就有机会查到；真连不上也只是多等几秒。
 */
const REQUEST_TIMEOUT_MS = 15000;

/**
 * 一个源能不能用：只认 https；本机回环（127.0.0.1 / localhost）允许明文，用于本地测试 / 镜像。
 *
 * 明文 http 源没有完整性，中转 / 网络里谁都能把它换掉，所以不认。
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

/** 注册表地址（去掉末尾斜杠；空串当没设）。非 https 的显式覆盖直接拒绝，不回退、不静默使用。 */
function registryBase(env = process.env) {
  const value = env && typeof env.DSHM_NPM_REGISTRY === 'string' ? env.DSHM_NPM_REGISTRY.trim() : '';
  if (!value) return DEFAULT_REGISTRY;
  const base = value.replace(/\/+$/, '');
  if (!isSecureRegistry(base)) {
    throw new RegistryError('registry-insecure', `DSHM_NPM_REGISTRY 指向的不是 https 源（${base}）；只接受 https，本机回环 127.0.0.1 / localhost 除外`);
  }
  return base;
}

/** 注册表的错误：带上一个稳定 code，路由与面板照着说人话。 */
class RegistryError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'RegistryError';
    this.code = code;
  }
}

/**
 * 问一次「线上最新是几」。
 *
 * `fetchImpl` 注入只为测试（真跑时用全局 fetch）；`timeoutMs` 同理。
 */
async function latestManifest({ base, name = DEFAULT_NAME, fetchImpl, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') {
    throw new RegistryError('registry-unavailable', '这个运行时里没有 fetch，问不了 npm 注册表');
  }
  const url = `${base || registryBase()}/${name}/latest`;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  let response;
  try {
    response = await doFetch(url, { headers: { accept: 'application/json' }, signal: controller ? controller.signal : undefined });
  } catch (error) {
    throw new RegistryError('registry-unreachable', `连不上 npm 注册表：${error && error.message ? error.message : error}`);
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!response || response.ok !== true) {
    const status = response && Number.isFinite(response.status) ? response.status : 0;
    if (status === 404) throw new RegistryError('registry-not-found', `npm 上找不到 ${name}（404）`);
    throw new RegistryError(`registry-http-${status || 'unknown'}`, `npm 注册表返回 HTTP ${status || '未知'}`);
  }
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  const version = body && typeof body.version === 'string' ? body.version.trim() : '';
  if (!version) throw new RegistryError('registry-bad-response', 'npm 注册表没有给出可读的版本号');
  return { version, manifest: body && typeof body === 'object' ? body : null };
}

/** 只要版本号（保留原口径）；`checkForUpdate` 用 `latestManifest` 连更新说明一起拿。 */
async function latestVersion(options = {}) {
  return (await latestManifest(options)).version;
}

/**
 * 把包里带出的更新说明收敛成可下发的形状；形状不对、或版本对不上线上最新，就如实丢成 null，
 * 不猜、不错拿别的版本的说明。字段由 `scripts/plugin-release-notes.mjs --stamp` 写入
 * `package.json` 的 `dshMobileReleaseNotes`（`{ version, kinds, notes }`）。
 */
function normalizeReleaseNotes(value, latestVersion) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const version = typeof value.version === 'string' ? value.version.trim() : '';
  if (!version || version !== String(latestVersion)) return null;
  const notes = {};
  if (value.notes && typeof value.notes === 'object' && !Array.isArray(value.notes)) {
    for (const [lang, text] of Object.entries(value.notes)) {
      if (typeof lang === 'string' && typeof text === 'string') notes[lang] = text;
    }
  }
  if (Object.keys(notes).length === 0) return null;
  const kinds = Array.isArray(value.kinds) ? value.kinds.filter((kind) => typeof kind === 'string') : [];
  return { version, kinds, notes };
}

/**
 * 查一次更新。
 *
 * `installedVersion` 由调用方给（外壳的「盘上版本」，没有外壳时是这一代自己的版本号）；
 * 给不出来时如实返回 `installedVersion: null` + `updateAvailable: false` —— 比不出来就
 * 不喊「有新版」，免得把用户引去装一次什么都没变的更新。
 */
async function checkForUpdate({
  installedVersion = null,
  source = null,
  base,
  name = DEFAULT_NAME,
  githubBase,
  fetchImpl,
  timeoutMs = REQUEST_TIMEOUT_MS,
  now = Date.now,
  force = false,
  cacheIntervalMs,
} = {}) {
  const found = await resolveSources({
    base: base || registryBase(), name, githubBase, fetchImpl, timeoutMs, now,
    force, ...(cacheIntervalMs === undefined ? {} : { cacheIntervalMs }),
    // 盘上版本一换（刚装完新版）就换一把缓存钥匙，旧清单不会再把状态机留在「有新版」上。
    cacheKey: installedVersion || '',
  });
  const latest = found.version;
  const installed = typeof installedVersion === 'string' && installedVersion ? installedVersion : null;
  return {
    installedVersion: installed,
    latestVersion: latest,
    updateAvailable: installed !== null && compareVersion(latest, installed) > 0,
    source: typeof source === 'string' && source ? source : null,
    // 真正给出这一版的源与包地址：装的时候直接用它，不重新猜。
    updateSource: found.source,
    tarball: found.tarball,
    tarballCandidates: found.tarballCandidates,
    attempts: found.attempts,
    // 新版随包清单带出的更新说明；读不到 / 版本对不上就是 null，App 显示「这版没提供更新说明」。
    releaseNotes: normalizeReleaseNotes(found.releaseNotes, latest),
    // 目标版本的原始清单：装前预登记它声明的可选依赖版本用。
    manifest: found.manifest,
    // 复用缓存时如实报真正问到源的时刻，别每 2 分钟把「刚查过」刷新一遍。
    checkedAt: found.checkedAt || new Date(now()).toISOString(),
  };
}

module.exports = {
  checkForUpdate,
  compareVersion,
  registryBase,
  latestVersion,
  latestManifest,
  normalizeReleaseNotes,
  RegistryError,
  DEFAULT_REGISTRY,
  DEFAULT_NAME,
  REQUEST_TIMEOUT_MS,
};
