/**
 * 2026-12-23：双源更新清单的守卫。
 *
 * 冻结期 npm 发不了新版、GitHub 顶上；解封后 npm 恢复主源。这条切换不允许人去拨开关，
 * 所以判据全在这里钉死：取两源中更高的版本、同版本主源优先、单源不可达不算失败。
 */
'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');

const { resolveSources, githubManifestUrl, DEFAULT_GITHUB_RELEASE_BASE } = require('../lib/update-sources.cjs');
const { checkForUpdate } = require('../lib/update-registry.cjs');

const PLUGIN = 'dsh-mobile-plugin';
const SHA = 'a'.repeat(64);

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

test('npm 挂了、GitHub 有新版：自动切到备源，带出 tarball 与 sha256', async () => {
  const npm = await startSource({});
  const github = await startSource({
    '/plugin-release.json': {
      version: '0.5.213',
      dist: { tarball: 'https://github.com/WNLUO/dsh-mobile-plugin/releases/download/plugin-latest/dsh-mobile-plugin-0.5.213.tgz', sha256: SHA },
      dshMobileReleaseNotes: { version: '0.5.213', kinds: ['fix'], notes: { 'zh-Hans': '双源分发' } },
    },
  });
  try {
    const result = await checkForUpdate({ base: npm.base, githubBase: github.base, installedVersion: '0.5.209', source: 'npm' });
    assert.equal(result.updateSource, 'github');
    assert.equal(result.latestVersion, '0.5.213');
    assert.equal(result.updateAvailable, true);
    assert.equal(result.source, 'npm', '安装来源照旧透传，别和分发源混在一起');
    assert.equal(result.sha256, SHA);
    assert.match(result.tarball, /0\.5\.213\.tgz$/);
    assert.equal(result.releaseNotes.notes['zh-Hans'], '双源分发');
  } finally {
    await npm.close();
    await github.close();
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
