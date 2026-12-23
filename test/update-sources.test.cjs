/**
 * 2026-12-23：双源更新清单的守卫。
 *
 * 冻结期 npm 发不了新版、自有 R2 / 下载节点与 GitHub 顶上；解封后 npm 恢复主源。
 * 这条切换不允许人去拨开关，所以判据全在这里钉死：取两源中更高的版本、
 * 同版本主源优先、单源不可达不算失败、自有源排在公共代理前面且包与清单同源。
 */
'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');

const { resolveSources, githubManifestUrl, githubUrls, DEFAULT_GITHUB_RELEASE_BASE, BACKUP_BASES, GITHUB_MIRROR_PREFIXES } = require('../lib/update-sources.cjs');
const { checkForUpdate } = require('../lib/update-registry.cjs');

const PLUGIN = 'dsh-mobile-plugin';

/** 一个假源：同时回答 npm 的 `/<name>/latest` 和 GitHub 的 `/plugin-release.json`。 */
async function startSource(handlers) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    const handler = handlers[req.url];
    if (!handler) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(handler));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    seen,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

test('备源清单地址：固定 tag 下的 plugin-release.json', () => {
  assert.equal(githubManifestUrl(), `${DEFAULT_GITHUB_RELEASE_BASE}/plugin-release.json`);
  assert.equal(githubManifestUrl('https://example.test/release/', 'dsh-other'), 'https://example.test/release/dsh-other-release.json');
});

test('npm 主源可用、备源没有清单：照旧用 npm，不因备源 404 报错', async () => {
  const source = await startSource({ [`/${PLUGIN}/latest`]: { version: '0.5.209', dist: { tarball: 'https://registry.npmjs.org/dsh-mobile-plugin/-/dsh-mobile-plugin-0.5.209.tgz' } } });
  try {
    const result = await resolveSources({ base: source.base, githubBase: source.base });
    assert.equal(result.source, 'npm');
    assert.equal(result.version, '0.5.209');
    assert.match(result.tarball, /0\.5\.209\.tgz$/);
    assert.deepEqual(result.attempts.map(a => [a.source, a.ok]), [['npm', true], ['github', false]]);
  } finally {
    await source.close();
  }
});

test('npm 挂了、GitHub 有新版：自动切到备源，带出镜像候选', async () => {
  const npm = await startSource({});
  const github = await startSource({
    '/plugin-release.json': {
      version: '0.5.213',
      dist: { tarball: 'https://github.com/WNLUO/dsh-mobile-plugin/releases/download/plugin-latest/dsh-mobile-plugin-0.5.213.tgz' },
      dshMobileReleaseNotes: { version: '0.5.213', kinds: ['fix'], notes: { 'zh-Hans': '双源分发' } },
    },
  });
  try {
    const result = await checkForUpdate({ base: npm.base, githubBase: github.base, installedVersion: '0.5.209', source: 'npm' });
    assert.equal(result.updateSource, 'github');
    assert.equal(result.latestVersion, '0.5.213');
    assert.equal(result.updateAvailable, true);
    assert.equal(result.source, 'npm', '安装来源照旧透传，别和分发源混在一起');
    assert.match(result.tarball, /0\.5\.213\.tgz$/);
    // 需求变更（2026-12-23）：备源新增自有源同源包作首候选，其后仍是 GitHub 直连 + 四个镜像。
    assert.equal(result.tarballCandidates.length, 6, '自有源 + GitHub 直连 + 四个镜像都要给安装环节');
    assert.equal(result.releaseNotes.notes['zh-Hans'], '双源分发');
    assert.equal(result.sha256, undefined, '客户端不读 sha256，清单里就不该留没人校验的字段');
  } finally {
    await npm.close();
    await github.close();
  }
});

test('GitHub 直连不通时按镜像问清单，tarball 也展开成镜像候选', async () => {
  const github = await startSource({
    '/plugin-release.json': {
      version: '0.5.214',
      dist: { tarball: 'https://github.com/WNLUO/dsh-mobile-plugin/releases/download/plugin-latest/dsh-mobile-plugin-0.5.214.tgz' },
    },
  });
  const mirror = `${GITHUB_MIRROR_PREFIXES[0].replace(/\/+$/, '')}/https://github.com/WNLUO/dsh-mobile-plugin/releases/download/plugin-latest`;
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    if (url.includes(GITHUB_MIRROR_PREFIXES[0])) return fetch(`${github.base}/plugin-release.json`);
    throw new Error('直连不通');
  };
  try {
    const result = await resolveSources({ base: 'http://127.0.0.1:1', fetchImpl });
    assert.equal(result.source, 'github');
    assert.equal(result.version, '0.5.214');
    assert.ok(urls.includes(mirror + '/plugin-release.json'));
    assert.equal(result.tarballCandidates.filter(u => u.startsWith(GITHUB_MIRROR_PREFIXES[0])).length, 1);
    assert.equal(result.tarballCandidates.length, 5);
    assert.deepEqual(githubUrls('https://example.test/a.tgz'), ['https://example.test/a.tgz'], '非 GitHub 地址不套镜像');
  } finally {
    await github.close();
  }
});

test('自有 R2 / 下载节点排在 GitHub 与代理前面，安装包取给出清单的那个源', async () => {
  const npm = await startSource({});
  const tarball = 'https://github.com/WNLUO/dsh-mobile-plugin/releases/download/plugin-latest/dsh-mobile-plugin-0.5.215.tgz';
  const r2 = await startSource({
    '/plugin-update/plugin-release.json': {
      version: '0.5.215',
      dist: { tarball },
    },
  });
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(url);
    if (url.startsWith(BACKUP_BASES[0])) return fetch(`${r2.base}/plugin-update/plugin-release.json`);
    throw new Error('连不上');
  };
  try {
    const result = await resolveSources({ base: npm.base, fetchImpl });
    assert.equal(result.source, 'github');
    assert.equal(result.version, '0.5.215');
    assert.equal(result.tarballCandidates[0], `${BACKUP_BASES[0]}/dsh-mobile-plugin-0.5.215.tgz`, '清单从 R2 来，包就先从 R2 拿');
    assert.equal(result.tarballCandidates.length, 6, '自有源 + GitHub 直连 + 四个代理');
    assert.equal(seen.length, 2, 'npm 与 R2 各问一次就选出来，不必再试后面的源');
  } finally {
    await npm.close();
    await r2.close();
  }
});

test('两条源都通：取更高的版本，同版本时 npm 优先', async () => {
  const npm = await startSource({ [`/${PLUGIN}/latest`]: { version: '0.5.213' } });
  const github = await startSource({ '/plugin-release.json': { version: '0.5.214' } });
  try {
    const higher = await resolveSources({ base: npm.base, githubBase: github.base });
    assert.equal(higher.source, 'github');
    assert.equal(higher.version, '0.5.214');
  } finally {
    await npm.close();
    await github.close();
  }
  const sameNpm = await startSource({ [`/${PLUGIN}/latest`]: { version: '0.5.214' } });
  const sameGithub = await startSource({ '/plugin-release.json': { version: '0.5.214' } });
  try {
    const chosen = await resolveSources({ base: sameNpm.base, githubBase: sameGithub.base });
    assert.equal(chosen.source, 'npm', '解封后 npm 发出同版就自然回到主源');
  } finally {
    await sameNpm.close();
    await sameGithub.close();
  }
});

test('两条源都连不上：如实抛错并带出两边的失败原因', async () => {
  const npm = await startSource({});
  const github = await startSource({});
  try {
    await assert.rejects(
      () => resolveSources({ base: npm.base, githubBase: github.base }),
      error => /两条更新源都连不上/.test(error.message) && error.attempts.length === 2,
    );
  } finally {
    await npm.close();
    await github.close();
  }
});
