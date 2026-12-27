// 2026-12-27 需求变更：GitHub Release 资产分发替代冻结的 npm 平台包（docs/reverse-tailcat-design.md §11）。
// 钉版本 + sha256 + 清单交叉校验 + 镜像/自有节点按序回退，失败不抛、不放松校验。
'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const {
  ASSETS, CHECKSUMS_NAME, MANIFEST_NAME, RELEASE_TAG, TAILCAT_VERSION,
  baseUrlsOf, cachedBinary, ensureTailcatHelper, findProvisionedBinary, platformId, validatePin,
} = require('../lib/tailcat/provision.cjs');

const PLATFORM = 'linux-x64';

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function fixture(platform = PLATFORM, version = TAILCAT_VERSION) {
  const asset = ASSETS[platform];
  const binary = Buffer.from(`fake-dsh-tailcat-host-${version}-${platform}`);
  const sha256 = sha256Hex(binary);
  const manifest = {
    version,
    tag: RELEASE_TAG,
    assets: { [platform]: { asset: asset.file, sha256, size: binary.length } },
  };
  const sums = `${sha256}  ${asset.file}\n`;
  const response = body => ({ ok: true, status: 200, text: async () => body, arrayBuffer: async () => Buffer.from(body), body });
  const makeFetch = (overrides = {}) => {
    const { failBases = [], badVersion = '', badSum = false, badBinary = false, omitChecksums = false } = overrides;
    return async (url) => {
      const base = String(url).slice(0, String(url).lastIndexOf('/'));
      if (failBases.includes(base)) return { ok: false, status: 404 };
      if (url.endsWith(`/${MANIFEST_NAME}`)) {
        return response(JSON.stringify(badVersion ? { ...manifest, version: badVersion } : manifest));
      }
      if (url.endsWith(`/${CHECKSUMS_NAME}`)) {
        if (omitChecksums) return { ok: false, status: 404 };
        return response(badSum ? `${'0'.repeat(64)}  ${asset.file}\n` : sums);
      }
      if (url.endsWith(`/${asset.file}`)) {
        const bytes = badBinary ? Buffer.from('tampered-asset') : binary;
        return { ok: true, status: 200, headers: { get: () => String(bytes.length) }, body: ReadableStream.from([bytes]) };
      }
      return { ok: false, status: 404 };
    };
  };
  return { asset, binary, sha256, manifest, sums, makeFetch };
}

function tempHome() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tailcat-provision-'));
}

test('资产表钉住 1.1.16 六平台裸二进制，回退顺序为 GitHub → 自有节点 → 公共代理', () => {
  assert.equal(TAILCAT_VERSION, '1.1.16');
  assert.equal(platformId('win32', 'arm64'), 'win32-arm64');
  assert.equal(platformId('linux', 'ia32'), undefined);
  const bases = baseUrlsOf();
  assert.match(bases[0], /^https:\/\/github\.com\/WNLUO\/dsh-mobile-plugin\/releases\/download\/tailcat-latest$/);
  // 自有源必须全部排在公共代理之前：第三方会失效 / 限速，而自建源与自己同一条发版动作推上去。
  const firstProxy = bases.findIndex(url => url.includes('gh-proxy.com') || url.includes('ghfast.top') || url.includes('ghproxy.net'));
  const lastSelfHosted = Math.max(
    bases.findIndex(url => url.includes('ai-hub-app-download-r2.uxu.me/tailcat-helper')),
    bases.findIndex(url => url.includes('ai-hub-app-download-us-1.uxu.me/tailcat-helper')),
    bases.findIndex(url => url.includes('ai-hub-app-download-jp-1.uxu.me/tailcat-helper')),
  );
  assert.ok(lastSelfHosted > 0 && firstProxy > lastSelfHosted, `自有源应排在公共代理之前：${bases.join(' , ')}`);
  assert.ok(bases.length >= 6, '四条源（GitHub / R2 / us / jp）加代理都要在表里');
  assert.ok(ASSETS['win32-x64'].file.endsWith('.exe'));
});

test('版本 pin 与 SHA256SUMS 交叉校验：版本不符 / 校验和冲突 / 非法 hex 一律拒', () => {
  const { asset, sha256, manifest, sums } = fixture();
  assert.ok(validatePin({ manifest: JSON.parse(JSON.stringify(manifest)), checksumsText: sums, platform: PLATFORM, version: TAILCAT_VERSION }));
  assert.equal(validatePin({ manifest, checksumsText: sums, platform: PLATFORM, version: '1.1.15' }), null, '版本不对不收');
  assert.equal(validatePin({ manifest: { ...manifest, tag: 'plugin-latest' }, checksumsText: sums, platform: PLATFORM, version: TAILCAT_VERSION }), null, 'tag 不对不收');
  assert.equal(validatePin({ manifest, checksumsText: '', platform: PLATFORM, version: TAILCAT_VERSION }), null, '缺 SHA256SUMS 行必须拒收，不许退化成单清单校验');
  assert.equal(validatePin({ manifest, checksumsText: `other-asset  ${sha256}\n`, platform: PLATFORM, version: TAILCAT_VERSION }), null, 'SHA256SUMS 没有本资产行必须拒收');
  assert.equal(validatePin({ manifest, checksumsText: `${'0'.repeat(64)}  ${asset.file}`, platform: PLATFORM, version: TAILCAT_VERSION }), null);
  assert.equal(validatePin({ manifest: { ...manifest, assets: { [PLATFORM]: { asset: asset.file, sha256: 'short' } } }, checksumsText: sums, platform: PLATFORM, version: TAILCAT_VERSION }), null);
  assert.equal(sha256.length, 64);
});

test('首源清单失败时按序回退下一源，并按 sha256 原子落盘到运行时目录', async () => {
  const home = tempHome();
  try {
    const f = fixture();
    const bases = baseUrlsOf().slice(0, 2);
    const fetchImpl = f.makeFetch({ failBases: [bases[0]] });
    const result = await ensureTailcatHelper({ home, platformId: PLATFORM, fetchImpl });
    assert.equal(result.ok, true, `应回退到第二源：${result.message || ''}`);
    assert.equal(result.version, TAILCAT_VERSION);
    assert.equal(result.path, path.join(home, 'tailcat', `${PLATFORM}-${TAILCAT_VERSION}`, f.asset.bin));
    assert.equal(fs.readFileSync(result.path, 'utf8'), f.binary.toString('utf8'));
    const meta = JSON.parse(fs.readFileSync(path.join(path.dirname(result.path), MANIFEST_NAME), 'utf8'));
    assert.equal(meta.sha256, f.sha256, '落盘记录必须写校验过的 sha256');
    assert.equal(cachedBinary({ home, platformId: PLATFORM }), result.path, '缓存命中要复核 sha256');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('坏字节 / 坏校验清单在 sha256 那步被拒，绝不落进正式缓存', async () => {
  const home = tempHome();
  try {
    const f = fixture();
    const fetchImpl = f.makeFetch({ badBinary: true });
    const result = await ensureTailcatHelper({ home, platformId: PLATFORM, baseUrl: 'https://example.test/bad', fetchImpl });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'download-failed');
    assert.equal(cachedBinary({ home, platformId: PLATFORM }), null, '坏字节不能进缓存');

    const badSum = await ensureTailcatHelper({
      home, platformId: PLATFORM, baseUrl: 'https://example.test/sum', fetchImpl: f.makeFetch({ badSum: true }),
    });
    assert.equal(badSum.ok, false, 'SHA256SUMS 与清单冲突必须拒掉');

    const noSumsLine = await ensureTailcatHelper({
      home, platformId: PLATFORM, baseUrl: 'https://example.test/no-sum-line',
      fetchImpl: async (url) => {
        const base = f.makeFetch();
        if (String(url).endsWith(`/${CHECKSUMS_NAME}`)) return { ok: true, status: 200, text: async () => '# empty\n' };
        return base(url);
      },
    });
    assert.equal(noSumsLine.ok, false, 'SHA256SUMS 缺本资产行必须拒掉');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('缓存命中不再联网；篡改后的缓存被复核拒绝并重新获取', async () => {
  const home = tempHome();
  try {
    const f = fixture();
    let calls = 0;
    const fetchImpl = (url, init) => { calls += 1; return f.makeFetch()(url, init); };
    const first = await ensureTailcatHelper({ home, platformId: PLATFORM, fetchImpl });
    assert.equal(first.ok, true);
    const afterFirst = calls;
    assert.ok(afterFirst > 0);
    const second = await ensureTailcatHelper({ home, platformId: PLATFORM, fetchImpl });
    assert.equal(second.path, first.path);
    assert.equal(calls, afterFirst, '缓存命中不该再发任何请求');

    fs.writeFileSync(first.path, 'tampered-on-disk');
    assert.equal(cachedBinary({ home, platformId: PLATFORM }), null, '被改过的缓存不可信');
    const third = await ensureTailcatHelper({ home, platformId: PLATFORM, baseUrl: 'https://example.test/retry', fetchImpl: f.makeFetch() });
    assert.equal(third.ok, true, '坏缓存应重新获取');
    assert.equal(fs.readFileSync(third.path, 'utf8'), f.binary.toString('utf8'));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('离线 / 不支持平台直接失败且不触碰网络', async () => {
  const home = tempHome();
  try {
    const f = fixture();
    let calls = 0;
    const fetchImpl = (url, init) => { calls += 1; return f.makeFetch()(url, init); };
    assert.equal((await ensureTailcatHelper({ home, platformId: PLATFORM, offline: true, fetchImpl })).reason, 'offline');
    assert.equal((await ensureTailcatHelper({ home, platform: 'freebsd', arch: 'x64', fetchImpl })).reason, 'unsupported-platform');
    assert.equal(findProvisionedBinary({ home, platformId: PLATFORM, offline: true }), null);
    assert.equal(calls, 0);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
