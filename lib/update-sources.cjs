/**
 * 2026-12-23：移动端插件的双源更新清单（npm 主、GitHub 备）。
 *
 * 两处发布同一份包：npm 上的 `dsh-mobile-plugin` 与 GitHub 固定 tag
 * `plugin-latest` 下的 `dsh-mobile-plugin-<版本>.tgz` + `plugin-release.json`。
 * 查更新时两边都问，取版本更高的那份；同版本按 npm 优先，于是 npm 账号冻结期间
 * GitHub 能顶上，解封后恢复 npm 分发都不需要改客户端或拨开关。
 *
 * 这里只查不装、不碰 profile、不写盘：查与装共用同一份清单（含 tarball 地址），
 * 避免「检查说有新版本、装的时候却去另一个源」。
 */
'use strict';

/** 默认 npm 源；私有镜像 / 测试用 `DSHM_NPM_REGISTRY` 覆盖。 */
const DEFAULT_REGISTRY = 'https://registry.npmjs.org';

/** 本插件的 npm 包名。 */
const DEFAULT_NAME = 'dsh-mobile-plugin';

/** 备源固定 tag：每次发版覆盖，始终指向最新一份 GitHub 资产。 */
const DEFAULT_GITHUB_RELEASE_BASE = 'https://github.com/WNLUO/dsh-mobile-plugin/releases/download/plugin-latest';

/** 单次查询上限：背景动作，超时就如实报，别挂住面板。 */
const REQUEST_TIMEOUT_MS = 15000;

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

/** 备源清单地址：默认包叫 `plugin-release.json`，别的包名各自一份。 */
function githubManifestUrl(base = DEFAULT_GITHUB_RELEASE_BASE, name = DEFAULT_NAME) {
  const root = String(base || DEFAULT_GITHUB_RELEASE_BASE).replace(/\/+$/, '');
  const file = name === DEFAULT_NAME ? 'plugin-release.json' : `${name}-release.json`;
  return `${root}/${file}`;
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
 * 更新说明都盖在 `dshMobileReleaseNotes` 上；`dist.sha256` 只在 GitHub 清单里有，
 * 有就一并带上，装的时候可以校验字节。
 */
function normalizeManifest(raw, source, name) {
  const version = typeof raw?.version === 'string' ? raw.version.trim() : '';
  if (!version) throw new SourcesError('sources-bad-response', `${source} 清单没有版本号`);
  const tarball = typeof raw?.dist?.tarball === 'string' ? raw.dist.tarball.trim() : '';
  const sha256 = typeof raw?.dist?.sha256 === 'string' ? raw.dist.sha256.trim().toLowerCase() : null;
  return {
    version,
    source,
    tarball: tarball || null,
    sha256: sha256 && /^[0-9a-f]{64}$/.test(sha256) ? sha256 : null,
    manifest: raw,
    releaseNotes: raw && typeof raw === 'object' ? raw.dshMobileReleaseNotes : null,
  };
}

/**
 * 问完两条源，选出该装的那一份。
 *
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
} = {}) {
  const resolvedGithub = githubBase || githubBaseOf();
  const definitions = [
    { source: 'npm', url: `${String(base || DEFAULT_REGISTRY).replace(/\/+$/, '')}/${name}/latest` },
    { source: 'github', url: githubManifestUrl(resolvedGithub, name) },
  ];
  const attempts = [];
  const candidates = [];
  for (const item of definitions) {
    try {
      const raw = await fetchJson(item.url, { fetchImpl, timeoutMs });
      const normalized = normalizeManifest(raw, item.source, name);
      candidates.push(normalized);
      attempts.push({ source: item.source, ok: true, version: normalized.version });
    } catch (error) {
      attempts.push({ source: item.source, ok: false, error: error.message });
    }
  }
  if (!candidates.length) {
    const message = attempts.map((item) => `${item.source}: ${item.error}`).join('；');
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
  normalizeManifest,
  githubManifestUrl,
  githubBaseOf,
  compareVersion,
  SourcesError,
  DEFAULT_REGISTRY,
  DEFAULT_NAME,
  DEFAULT_GITHUB_RELEASE_BASE,
  REQUEST_TIMEOUT_MS,
};
