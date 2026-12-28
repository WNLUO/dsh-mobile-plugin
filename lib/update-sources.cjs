/**
 * 2026-12-23：移动端插件的双源更新清单（npm 主、GitHub 备）。
 * 2026-12-23：备源扩成「自有 R2 / 下载节点 → GitHub 直连与代理」，清单和安装包同源优先。
 * 2026-12-28：后台查清单按 AUTO_CHECK_INTERVAL_MS 节流并复用结果（含失败），手动检查传 force 绕过。
 *
 * 两处发布同一份包：npm 上的 `dsh-mobile-plugin` 与 GitHub 固定 tag
 * `plugin-latest` 下的 `dsh-mobile-plugin-<版本>.tgz` + `plugin-release.json`。
 * 查更新时两边都问，取版本更高的那份；同版本按 npm 优先，于是 npm 账号冻结期间
 * GitHub 能顶上，解封后恢复 npm 分发都不需要改客户端或拨开关。
 *
 * GitHub 直连在国内经常超时或被重置，同一份清单与 tgz 还发到自有 R2 与 us/jp
 * 下载节点，排在公共代理前面；拿到清单的那个源的地址也作为首个安装包候选，
 * 接不上的再按 GitHub 直连与镜像逐个回退。这里只查不装、不碰 profile、不写盘。
 */
'use strict';

/** 默认 npm 源；私有镜像 / 测试用 `DSHM_NPM_REGISTRY` 覆盖。 */
const DEFAULT_REGISTRY = 'https://registry.npmjs.org';

/** 本插件的 npm 包名。 */
const DEFAULT_NAME = 'dsh-mobile-plugin';

/** 备源固定 tag：每次发版覆盖，始终指向最新一份 GitHub 资产。 */
const DEFAULT_GITHUB_RELEASE_BASE = 'https://github.com/WNLUO/dsh-mobile-plugin/releases/download/plugin-latest';

/** 备源清单与安装包的全部落点：自有 R2 / 下载节点在前，GitHub 固定 tag 兜底。 */
const BACKUP_BASES = Object.freeze([
  'https://ai-hub-app-download-r2.uxu.me/plugin-update',
  'https://ai-hub-app-download-us-1.uxu.me/plugin-update',
  'https://ai-hub-app-download-jp-1.uxu.me/plugin-update',
  DEFAULT_GITHUB_RELEASE_BASE,
]);

/** 与桌面端核心包回退保持同一批 GitHub 镜像。 */
const GITHUB_MIRROR_PREFIXES = Object.freeze([
  'https://gh-proxy.com/',
  'https://gh-proxy.org/',
  'https://ghproxy.net/',
  'https://ghfast.top/',
]);

/** 单次查询上限：背景动作，超时就如实报，别挂住面板。 */
const REQUEST_TIMEOUT_MS = 15000;
/** 备源清单候选有八处，单处给 5 秒：自有节点正常远快于此，全断也不至于拖两分钟。 */
const BACKUP_MANIFEST_TIMEOUT_MS = 5000;
/**
 * 自动更新后台查远端清单的间隔：外壳的本地定时器每 2 分钟一拍，但查一次要依次问 npm 与
 * 多个备用源（R2 在前），每拍都问等于每台在线宿主每天打这些域名 720 轮。清单不是实时数据，
 * 30 分钟复用一次结果（含失败）已足够发现新版，手动检查另走 force，不受这条约束。
 */
const AUTO_CHECK_INTERVAL_MS = 30 * 60 * 1000;

/**
 * 模块级缓存。外壳查新版时用 `?v=Date.now()` 动态 import 盘上那一代的 `update-registry.cjs`，
 * 但它内部 `require` 的这一份走 CJS require 缓存，跨拍仍是同一个模块对象 —— 缓存放这里才留得住，
 * 而且不用改任何稳定外壳文件。
 * 形状：`{ key, at, result }` 或 `{ key, at, error }`（失败同样在窗口内复用，断网时不把源打得更密）。
 */
let cached = null;

/** 安装完新版或需要立即重新问源时清掉缓存；正常换代时 key 变了也会自动失效。 */
function clearUpdateCheckCache() {
  cached = null;
}

/** 版本号比较：只认 `x.y.z` 三段数字，正数表示 a 比 b 新；预发布后缀按主段比。 */
function compareVersion(a, b) {
  const left = String(a || '0').split('-')[0].split('.').map(Number);
  const right = String(b || '0').split('-')[0].split('.').map(Number);
  for (let i = 0; i < 3; i += 1) {
    const l = Number.isFinite(left[i]) ? left[i] : 0;
    const r = Number.isFinite(right[i]) ? right[i] : 0;
    if (l !== r) return l - r;
  }
  return 0;
}

/** 双源查询的错误：带稳定 code 供路由与面板说人话。 */
class SourcesError extends Error {
  constructor(code, message, attempts = []) {
    super(message);
    this.name = 'SourcesError';
    this.code = code;
    this.attempts = attempts;
  }
}

/** 备源基址：默认 GitHub 固定 tag，可用 `DSHM_GITHUB_RELEASE_BASE` 覆盖（只认 https / 本机回环）。 */
function githubBaseOf(env = process.env) {
  const value = env && typeof env.DSHM_GITHUB_RELEASE_BASE === 'string' ? env.DSHM_GITHUB_RELEASE_BASE.trim() : '';
  if (!value) return DEFAULT_GITHUB_RELEASE_BASE;
  const base = value.replace(/\/+$/, '');
  try {
    const url = new URL(base);
    if (url.protocol === 'https:') return base;
    if (url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === 'localhost')) return base;
  } catch { /* 落到下面的报错 */ }
  throw new SourcesError('sources-insecure', `DSHM_GITHUB_RELEASE_BASE 指向的不是 https 源（${base}）`);
}

/** 备源清单地址：默认包叫 `plugin-release.json`，别的包名各自一份。 */
function githubManifestUrl(base = DEFAULT_GITHUB_RELEASE_BASE, name = DEFAULT_NAME) {
  const root = String(base || DEFAULT_GITHUB_RELEASE_BASE).replace(/\/+$/, '');
  const file = name === DEFAULT_NAME ? 'plugin-release.json' : `${name}-release.json`;
  return `${root}/${file}`;
}

/** 一条 GitHub 地址展开成「直连 + 镜像」，自定义 / 测试地址不生成镜像。 */
function githubUrls(url, prefixes = GITHUB_MIRROR_PREFIXES) {
  const text = String(url || '');
  const list = [text];
  if (/^https:\/\/github\.com\//.test(text)) {
    for (const raw of prefixes) {
      const prefix = String(raw || '').trim();
      if (prefix) list.push(`${prefix.replace(/\/+$/, '')}/${text}`);
    }
  }
  return [...new Set(list)];
}

/** 一次 GET JSON，带超时；失败原因留给 attempts 如实上报。 */
async function fetchJson(url, { fetchImpl, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') throw new SourcesError('sources-unavailable', '这个运行时里没有 fetch，问不了更新源');
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  let response;
  try {
    response = await doFetch(url, { headers: { accept: 'application/json' }, signal: controller ? controller.signal : undefined });
  } catch (error) {
    throw new SourcesError('sources-unreachable', `连不上 ${url}：${error && error.message ? error.message : error}`);
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!response || response.ok !== true) {
    const status = response && Number.isFinite(response.status) ? response.status : 0;
    throw new SourcesError(`sources-http-${status || 'unknown'}`, `${url} 返回 HTTP ${status || '未知'}`);
  }
  let body = null;
  try { body = await response.json(); } catch { body = null; }
  if (!body || typeof body !== 'object') throw new SourcesError('sources-bad-response', `${url} 没给出 JSON`);
  return body;
}

/**
 * 把两种来源的清单收敛成同一形状。
 *
 * npm 的 `latest` 和 GitHub 的 `plugin-release.json` 都用 `version` + `dist.tarball`，
 * 更新说明都盖在 `dshMobileReleaseNotes` 上。tarball 先取「给出这份清单的源」同名包，
 * 再按 GitHub 直连与镜像展开成候选列表，
 * 交给包管理器逐一尝试；客户端不另读 sha256，完整性由 https 与包管理器负责。
 */
function normalizeManifest(raw, source, name, manifestBase = '') {
  const version = typeof raw?.version === 'string' ? raw.version.trim() : '';
  if (!version) throw new SourcesError('sources-bad-response', `${source} 清单没有版本号`);
  const tarball = typeof raw?.dist?.tarball === 'string' ? raw.dist.tarball.trim() : '';
  const fileName = tarball ? tarball.split('/').pop() : '';
  const sameHostTarball = source === 'github' && manifestBase && fileName
    ? `${String(manifestBase).replace(/\/+$/, '')}/${fileName}`
    : '';
  const fallbackCandidates = source === 'github' ? githubUrls(tarball) : (tarball ? [tarball] : []);
  const tarballCandidates = [...new Set([sameHostTarball, ...fallbackCandidates].filter(Boolean))];
  return {
    version,
    source,
    tarball: tarballCandidates[0] || null,
    tarballCandidates,
    manifest: raw,
    releaseNotes: raw && typeof raw === 'object' ? raw.dshMobileReleaseNotes : null,
  };
}

/**
 * 问完两条源，选出该装的那一份。
 *
 * 主源问 npm 一次；备源清单按「自有 R2 / 下载节点 → GitHub 直连 → 镜像」逐个问，只要一个通就够了。
 * 两源都通时取版本更高的；同版本 npm 在前，所以 npm 恢复分发后自然回到主源，
 * 而不是一直挂在 GitHub 备源上。只在一个源不可达时不算失败——那正是主备的意义。
 */
async function resolveSources({
  base = DEFAULT_REGISTRY,
  name = DEFAULT_NAME,
  githubBase,
  fetchImpl,
  timeoutMs = REQUEST_TIMEOUT_MS,
  now = Date.now,
  force = false,
  cacheIntervalMs = AUTO_CHECK_INTERVAL_MS,
  cacheKey = '',
} = {}) {
  const key = JSON.stringify([base, name, githubBase || '', cacheKey]);
  const at = now();
  if (!force && cached && cached.key === key && at - cached.at < cacheIntervalMs) {
    if ('error' in cached) throw cached.error;
    return cached.result;
  }
  try {
    const result = await querySources({ base, name, githubBase, fetchImpl, timeoutMs, now });
    cached = { key, at: now(), result };
    return result;
  } catch (error) {
    cached = { key, at: now(), error };
    throw error;
  }
}

/** 真正打远端源的那一轮，与缓存策略分开，方便单独读懂失败口径。 */
async function querySources({
  base = DEFAULT_REGISTRY,
  name = DEFAULT_NAME,
  githubBase,
  fetchImpl,
  timeoutMs = REQUEST_TIMEOUT_MS,
  now = Date.now,
} = {}) {
  const resolvedGithub = githubBase || githubBaseOf();
  // 显式指定了备源（参数或环境变量）就只问那一处；否则自有 R2 / 下载节点在前，GitHub 与代理兜底。
  const customBase = githubBase || (process.env.DSHM_GITHUB_RELEASE_BASE || '').trim();
  const bases = customBase ? [resolvedGithub] : BACKUP_BASES;
  const backupEntries = bases.flatMap(item =>
    githubUrls(githubManifestUrl(item, name)).map(url => ({ url, base: String(item).replace(/\/+$/, '') })),
  );
  const groups = [
    { source: 'npm', urls: [`${String(base || DEFAULT_REGISTRY).replace(/\/+$/, '')}/${name}/latest`] },
    { source: 'github', urls: backupEntries },
  ];
  const attempts = [];
  const candidates = [];
  for (const group of groups) {
    for (const entry of group.urls) {
      const url = typeof entry === 'string' ? entry : entry.url;
      const manifestBase = typeof entry === 'string' ? '' : entry.base;
      try {
        const urlTimeoutMs = group.source === 'github'
          ? Math.min(timeoutMs, BACKUP_MANIFEST_TIMEOUT_MS)
          : timeoutMs;
        const raw = await fetchJson(url, { fetchImpl, timeoutMs: urlTimeoutMs });
        const normalized = normalizeManifest(raw, group.source, name, manifestBase);
        candidates.push(normalized);
        attempts.push({ source: group.source, ok: true, version: normalized.version, url });
        break;
      } catch (error) {
        attempts.push({ source: group.source, ok: false, error: error.message, url });
      }
    }
  }
  if (!candidates.length) {
    const message = attempts.filter(a => !a.ok).slice(0, 2).map(a => `${a.source}: ${a.error}`).join('；');
    throw new SourcesError('sources-unreachable', `两条更新源都连不上（${message}）`, attempts);
  }
  // 主源在前，只有备源严格更新时才选备源。
  let chosen = candidates[0];
  for (let i = 1; i < candidates.length; i += 1) {
    if (compareVersion(candidates[i].version, chosen.version) > 0) chosen = candidates[i];
  }
  return {
    ...chosen,
    installedVersion: null,
    updateAvailable: false,
    checkedAt: new Date(now()).toISOString(),
    attempts,
  };
}

module.exports = {
  resolveSources,
  clearUpdateCheckCache,
  AUTO_CHECK_INTERVAL_MS,
  normalizeManifest,
  githubManifestUrl,
  githubUrls,
  githubBaseOf,
  compareVersion,
  SourcesError,
  DEFAULT_REGISTRY,
  DEFAULT_NAME,
  DEFAULT_GITHUB_RELEASE_BASE,
  BACKUP_BASES,
  GITHUB_MIRROR_PREFIXES,
  REQUEST_TIMEOUT_MS,
  BACKUP_MANIFEST_TIMEOUT_MS,
};
