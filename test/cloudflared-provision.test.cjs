// 2026-12-19：反馈 5520/5521 —— 缺落盘记录的旧缓存按钉死 sha256 复核，对得上就补记录继续用；
// 换缓存目录被占用单独报「先关掉兜底隧道」，不再混进「N 个源均失败」。
// 2026-12-18：缓存命中先复核落盘时记下的尺寸与 sha256，截断/内容不符/无记录都要删掉重下。
// CLOUDFLARED 镜像坏响应逐源隔离，首源与响应体超时不能吃掉后源预算。
'use strict';

/**
 * cloudflared 获取这一层的守卫：平台映射、已装优先（env / PATH）、缓存命中、下载+校验+解包、
 * 各种失败（校验不符 / 全源不通 / 平台不支持）。
 *
 * 这里不连真网：.tgz 在测试里现造，下载用注入的 fetch 假体，落盘用一次性临时目录。
 * 要保证的是「各种情况下都能给出一个明确结论」，而不是去验 cloudflare 官方那份二进制。
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const zlib = require('node:zlib');

const {
  CLOUDFLARED_VERSION,
  ASSETS,
  DEFAULT_BASE_URL,
  MIRROR_BASE_URLS,
  baseUrlsOf,
  fetchErrorMessage,
  platformId,
  findOnPath,
  resolveInstalled,
  extractTarGzEntry,
  ensureCloudflared,
} = require('../lib/cloudflared/provision.cjs');

/** 造一个 ustar 头。 */
function tarHeader(name, size, mode = 0o755, type = '0') {
  const buf = Buffer.alloc(512, 0);
  const oct = (off, len, value) => {
    const text = value.toString(8).padStart(len - 1, '0');
    buf.write(text, off, 'ascii');
    buf[off + len - 1] = 0;
  };
  buf.write(name, 0, 'utf8');
  oct(100, 8, mode);
  oct(108, 8, 0);
  oct(116, 8, 0);
  oct(124, 12, size);
  oct(136, 12, 0);
  buf.fill(0x20, 148, 156); // 校验和字段先按空格算
  buf.write(type, 156, 'ascii');
  buf.write('ustar', 257, 'ascii');
  buf[262] = 0;
  buf.write('00', 263, 'ascii');
  let sum = 0;
  for (const byte of buf) sum += byte;
  buf.write(sum.toString(8).padStart(6, '0'), 148, 'ascii');
  buf[154] = 0;
  buf[155] = 0x20;
  return buf;
}

/** 造一个 .tar.gz。entries: [{ name, content }] */
function makeTarGz(entries) {
  const parts = [];
  for (const entry of entries) {
    const data = Buffer.from(entry.content, 'utf8');
    parts.push(tarHeader(entry.name, data.length));
    parts.push(data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(parts));
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cloudflared-provision-'));
}

const noPath = { PATH: '' };

test('平台映射：认得出的才给 id，认不出返回 undefined', () => {
  assert.equal(platformId('darwin', 'arm64'), 'darwin-arm64');
  assert.equal(platformId('darwin', 'x64'), 'darwin-x64');
  assert.equal(platformId('linux', 'x64'), 'linux-x64');
  assert.equal(platformId('linux', 'arm64'), 'linux-arm64');
  assert.equal(platformId('win32', 'x64'), 'win32-x64');
  // Windows on ARM 没有原生 cloudflared，归到 x64 资产（Windows 能跑 x64）。
  assert.equal(platformId('win32', 'arm64'), 'win32-x64');
  assert.equal(platformId('freebsd', 'x64'), undefined);
  assert.equal(platformId('linux', 'ia32'), undefined);
  assert.equal(platformId('linux', 'arm'), undefined);
});

test('资产表：四平台产物名、解包方式与真实 sha256 都填全', () => {
  assert.equal(CLOUDFLARED_VERSION, '2026.11.0');
  assert.deepEqual(Object.keys(ASSETS).sort(), ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64', 'win32-x64']);
  assert.equal(ASSETS['darwin-x64'].file, 'cloudflared-darwin-amd64.tgz');
  assert.equal(ASSETS['darwin-arm64'].file, 'cloudflared-darwin-arm64.tgz');
  assert.equal(ASSETS['linux-x64'].file, 'cloudflared-linux-amd64');
  assert.equal(ASSETS['linux-arm64'].file, 'cloudflared-linux-arm64');
  assert.equal(ASSETS['win32-x64'].file, 'cloudflared-windows-amd64.exe');
  // macOS 两个是 .tgz，Linux/Windows 是裸二进制。
  assert.equal(ASSETS['darwin-x64'].archive, 'tar.gz');
  assert.equal(ASSETS['darwin-arm64'].archive, 'tar.gz');
  assert.equal(ASSETS['linux-x64'].archive, 'binary');
  assert.equal(ASSETS['linux-arm64'].archive, 'binary');
  assert.equal(ASSETS['win32-x64'].archive, 'binary');
  // 校验值必须是 64 位十六进制、且互不相同（占位/复制粘贴会在这里露馅）。
  const seen = new Set();
  for (const [id, asset] of Object.entries(ASSETS)) {
    assert.match(asset.sha256, /^[0-9a-f]{64}$/, `${id} 的 sha256 不是合法值`);
    assert.equal(seen.has(asset.sha256), false, `${id} 的 sha256 与别的平台重复`);
    seen.add(asset.sha256);
    // .tgz 的资产 sha256 校验的是压缩包，落盘的是解包后的二进制；缺记录复核要用后者，必须一起填。
    if (asset.archive === 'tar.gz') {
      assert.match(asset.binSha256 || '', /^[0-9a-f]{64}$/, `${id} 缺解包后二进制的 sha256`);
      assert.notEqual(asset.binSha256, asset.sha256, `${id} 的解包 sha256 不该等于压缩包的`);
    }
  }
});

test('findOnPath / resolveInstalled：env 显式路径最高优先', () => {
  const dir = tempDir();
  const bin = path.join(dir, 'my-cloudflared');
  fs.writeFileSync(bin, 'x');
  const r = resolveInstalled({ env: { DSHM_CLOUDFLARED_BIN: bin, PATH: '' }, platform: 'linux' });
  assert.deepEqual(r, { path: bin, source: 'env' });
});

test('findOnPath / resolveInstalled：PATH 里已有就认', () => {
  const dir = tempDir();
  const bin = path.join(dir, 'cloudflared');
  fs.writeFileSync(bin, 'x');
  assert.equal(findOnPath('cloudflared', { env: { PATH: dir }, platform: 'linux' }), bin);
  assert.equal(findOnPath('cloudflared', { env: { PATH: '' }, platform: 'linux' }), null);
  const r = resolveInstalled({ env: { PATH: dir }, platform: 'linux' });
  assert.deepEqual(r, { path: bin, source: 'path' });
});

test('tar.gz 解包：挑出 cloudflared，不碰别的', () => {
  const archive = makeTarGz([
    { name: 'cloudflared', content: 'CLOUDFLARED-BIN' },
    { name: 'README.md', content: 'DOC' },
  ]);
  assert.equal(extractTarGzEntry(archive, 'cloudflared').toString('utf8'), 'CLOUDFLARED-BIN');
  assert.throws(() => extractTarGzEntry(archive, 'nope'), /没有找到/);
});

test('不支持平台：抛 unsupported-platform，不去下载', async () => {
  let called = 0;
  const fetchImpl = async () => { called += 1; throw new Error('不该联网'); };
  await assert.rejects(
    () => ensureCloudflared({ platform: 'freebsd', arch: 'x64', env: noPath, cacheRoot: tempDir(), fetchImpl }),
    (error) => error.code === 'unsupported-platform',
  );
  assert.equal(called, 0);
});

test('自带命中（env）：最高优先，绝不联网', async () => {
  const dir = tempDir();
  const bin = path.join(dir, 'cloudflared');
  fs.writeFileSync(bin, 'x');
  let called = 0;
  const fetchImpl = async () => { called += 1; throw new Error('不该联网'); };
  const r = await ensureCloudflared({ platformId: 'linux-x64', env: { DSHM_CLOUDFLARED_BIN: bin, PATH: '' }, cacheRoot: dir, fetchImpl });
  assert.equal(r.source, 'env');
  assert.equal(r.path, bin);
  assert.equal(called, 0);
});

test('PATH 命中：不联网，直接给路径', async () => {
  const dir = tempDir();
  const bin = path.join(dir, 'cloudflared');
  fs.writeFileSync(bin, 'x');
  let called = 0;
  const fetchImpl = async () => { called += 1; throw new Error('不该联网'); };
  const r = await ensureCloudflared({ platformId: 'linux-x64', env: { PATH: dir }, cacheRoot: tempDir(), fetchImpl });
  assert.equal(r.source, 'path');
  assert.equal(r.path, bin);
  assert.equal(called, 0);
});

test('缓存命中：不联网，直接给路径', async () => {
  const root = tempDir();
  const cachedDir = path.join(root, CLOUDFLARED_VERSION, 'linux-x64');
  fs.mkdirSync(cachedDir, { recursive: true });
  const cached = path.join(cachedDir, 'cloudflared');
  const body = Buffer.from('cached');
  fs.writeFileSync(cached, body);
  fs.writeFileSync(path.join(cachedDir, 'cloudflared.json'), JSON.stringify({ bytes: body.length, sha256: sha256(body) }));
  let called = 0;
  const fetchImpl = async () => { called += 1; throw new Error('不该联网'); };
  const r = await ensureCloudflared({ platformId: 'linux-x64', env: noPath, cacheRoot: root, fetchImpl });
  assert.equal(r.source, 'cache');
  assert.equal(r.path, cached);
  assert.equal(r.version, CLOUDFLARED_VERSION);
  assert.equal(called, 0);
});

for (const [label, corrupt] of [
  ['被截断（尺寸不符）', (body) => body.subarray(0, 3)],
  ['内容不符（尺寸一致）', (body) => Buffer.from(body).fill(0x58)],
]) {
  test(`缓存${label}：删掉并重新下载`, async () => {
    const root = tempDir();
    const cachedDir = path.join(root, CLOUDFLARED_VERSION, 'linux-x64');
    fs.mkdirSync(cachedDir, { recursive: true });
    const cached = path.join(cachedDir, 'cloudflared');
    const good = Buffer.from('GOOD-CACHED-BIN');
    fs.writeFileSync(cached, corrupt(good));
    fs.writeFileSync(path.join(cachedDir, 'cloudflared.json'), JSON.stringify({ bytes: good.length, sha256: sha256(good) }));
    const archive = makeTarGz([{ name: 'cloudflared', content: 'FRESH-BIN' }]);
    const asset = { file: 'x.tgz', archive: 'tar.gz', bin: 'cloudflared', sha256: sha256(archive) };
    let called = 0;
    const fetchImpl = async () => { called += 1; return { ok: true, status: 200, arrayBuffer: async () => archive }; };
    const r = await ensureCloudflared({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, baseUrl: 'https://example.invalid/v', fetchImpl });
    assert.equal(called, 1, '坏缓存必须触发重新下载');
    assert.equal(r.source, 'download');
    assert.equal(fs.readFileSync(r.path, 'utf8'), 'FRESH-BIN', '坏文件要被新下的一份替换');
  });
}

// 反馈 5520/5521：老版本落盘的缓存没有 cloudflared.json，判坏等于让每台升级上来的机器重下整包。
async function recordlessCacheKept({ ensure = ensureCloudflared } = {}) {
  const root = tempDir();
  const cachedDir = path.join(root, CLOUDFLARED_VERSION, 'linux-x64');
  fs.mkdirSync(cachedDir, { recursive: true });
  const body = Buffer.from('RECORDLESS-CACHED-BIN');
  const cached = path.join(cachedDir, 'cloudflared');
  fs.writeFileSync(cached, body);
  const asset = { file: 'cloudflared-linux-amd64', archive: 'binary', bin: 'cloudflared', sha256: sha256(body) };
  let called = 0;
  const fetchImpl = async () => { called += 1; return { ok: true, status: 200, arrayBuffer: async () => body }; };
  const r = await ensure({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, fetchImpl });
  assert.equal(called, 0, '缺记录但内容对得上钉死 sha256 时不该重下');
  assert.equal(r.source, 'cache');
  assert.equal(r.path, cached);
  const meta = JSON.parse(fs.readFileSync(path.join(cachedDir, 'cloudflared.json'), 'utf8'));
  assert.deepEqual(meta, { bytes: body.length, sha256: sha256(body) }, '复核通过要补写记录，下次不用再读整份');
}

test('缓存缺落盘记录但内容匹配钉死 sha256：补写记录继续用，不重下', () => recordlessCacheKept());

test('缓存缺落盘记录且内容对不上钉死 sha256：删掉重新下载', async () => {
  const root = tempDir();
  const cachedDir = path.join(root, CLOUDFLARED_VERSION, 'linux-x64');
  fs.mkdirSync(cachedDir, { recursive: true });
  fs.writeFileSync(path.join(cachedDir, 'cloudflared'), 'TAMPERED-OLD-BIN');
  const fresh = Buffer.from('FRESH-BIN');
  const asset = { file: 'cloudflared-linux-amd64', archive: 'binary', bin: 'cloudflared', sha256: sha256(fresh) };
  let called = 0;
  const fetchImpl = async () => { called += 1; return { ok: true, status: 200, arrayBuffer: async () => fresh }; };
  const r = await ensureCloudflared({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, baseUrl: 'https://example.invalid/v', fetchImpl });
  assert.equal(called, 1, '内容确实不符才该重下');
  assert.equal(r.source, 'download');
  assert.equal(fs.readFileSync(r.path, 'utf8'), 'FRESH-BIN');
});

test('缓存缺落盘记录 + .tgz 资产：按解包后二进制的钉死 sha256 复核，不重下', async () => {
  const root = tempDir();
  const cachedDir = path.join(root, CLOUDFLARED_VERSION, 'darwin-arm64');
  fs.mkdirSync(cachedDir, { recursive: true });
  const binary = Buffer.from('MAC-CACHED-BIN');
  fs.writeFileSync(path.join(cachedDir, 'cloudflared'), binary);
  // .tgz 的 asset.sha256 是压缩包的，跟落盘的二进制对不上；缺记录时只能按 binSha256 复核。
  const asset = {
    file: 'cloudflared-darwin-arm64.tgz', archive: 'tar.gz', bin: 'cloudflared',
    sha256: 'b'.repeat(64), binSha256: sha256(binary),
  };
  let called = 0;
  const fetchImpl = async () => { called += 1; return { ok: true, status: 200, arrayBuffer: async () => Buffer.alloc(0) }; };
  const r = await ensureCloudflared({ platformId: 'darwin-arm64', env: noPath, cacheRoot: root, asset, fetchImpl });
  assert.equal(called, 0);
  assert.equal(r.source, 'cache');
  assert.equal(JSON.parse(fs.readFileSync(path.join(cachedDir, 'cloudflared.json'), 'utf8')).sha256, sha256(binary));
});

test('下载成功（.tgz）：校验 + 解包 + 落盘 + 可执行位', async () => {
  const root = tempDir();
  const archive = makeTarGz([{ name: 'cloudflared', content: 'FRESH-BIN' }]);
  const asset = { file: 'x.tgz', archive: 'tar.gz', bin: 'cloudflared', sha256: sha256(archive) };
  const fetchImpl = async () => ({ ok: true, status: 200, arrayBuffer: async () => archive });
  const r = await ensureCloudflared({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, baseUrl: 'https://example.invalid/v', fetchImpl });
  assert.equal(r.source, 'download', JSON.stringify(r));
  assert.equal(r.version, CLOUDFLARED_VERSION);
  assert.equal(fs.readFileSync(r.path, 'utf8'), 'FRESH-BIN');
  assert.equal((fs.statSync(r.path).mode & 0o777).toString(8), '755', '应带上可执行位');
  // 第二次走缓存。
  const again = await ensureCloudflared({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, fetchImpl });
  assert.equal(again.source, 'cache');
});

test('下载成功（裸二进制，Linux/Windows 形态）：原样落盘', async () => {
  const root = tempDir();
  const raw = Buffer.from('RAW-BINARY-BYTES');
  const asset = { file: 'cloudflared-linux-amd64', archive: 'binary', bin: 'cloudflared', sha256: sha256(raw) };
  const fetchImpl = async () => ({ ok: true, status: 200, arrayBuffer: async () => raw });
  const r = await ensureCloudflared({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, baseUrl: 'https://example.invalid/v', fetchImpl });
  assert.equal(r.source, 'download', JSON.stringify(r));
  assert.equal(fs.readFileSync(r.path, 'utf8'), 'RAW-BINARY-BYTES');
});

test('校验不符：抛 checksum，不留半装', async () => {
  const root = tempDir();
  const archive = makeTarGz([{ name: 'cloudflared', content: 'BIN' }]);
  const asset = { file: 'x.tgz', archive: 'tar.gz', bin: 'cloudflared', sha256: 'f'.repeat(64) };
  const fetchImpl = async () => ({ ok: true, status: 200, arrayBuffer: async () => archive });
  await assert.rejects(
    () => ensureCloudflared({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, baseUrl: 'https://example.invalid/v', fetchImpl }),
    (error) => error.code === 'checksum',
  );
  assert.equal(fs.existsSync(path.join(root, CLOUDFLARED_VERSION, 'linux-x64', 'cloudflared')), false, '校验失败不该留下文件');
});

test('全源都不通：抛 download-failed，原因列出每条源的底层真话', async () => {
  const root = tempDir();
  const asset = { file: 'x.tgz', archive: 'tar.gz', bin: 'cloudflared', sha256: 'a'.repeat(64) };
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    throw Object.assign(new Error('fetch failed'), { cause: new Error(`connect ENOTFOUND source-${calls}`) });
  };
  await assert.rejects(
    () => ensureCloudflared({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, fetchImpl }),
    (error) => {
      assert.equal(error.code, 'download-failed');
      assert.equal(calls, baseUrlsOf().length, '每条源都要给一次机会');
      for (let i = 1; i <= calls; i += 1) assert.match(error.message, new RegExp(`ENOTFOUND source-${i}`));
      assert.doesNotMatch(error.message, /^下载 cloudflared 失败：fetch failed$/);
      return true;
    },
  );
});

test('下载源顺序：官方在前，镜像在后；显式钉死只试一条', () => {
  const bases = baseUrlsOf();
  assert.equal(bases[0], DEFAULT_BASE_URL);
  assert.deepEqual(bases.slice(1), MIRROR_BASE_URLS);
  assert.ok(MIRROR_BASE_URLS.length > 0, '得有镜像可退');
  for (const url of bases) assert.match(url, /^https:\/\//);
  assert.deepEqual(baseUrlsOf({ baseUrl: 'https://example.invalid/v' }), ['https://example.invalid/v']);
});

test('fetchErrorMessage：跳过表层的 fetch failed，挖出 cause 里的真话', () => {
  const buried = Object.assign(new Error('fetch failed'), {
    cause: Object.assign(new Error('connect ETIMEDOUT 140.82.112.4:443'), { cause: new Error('whatever') }),
  });
  assert.equal(fetchErrorMessage(buried), 'connect ETIMEDOUT 140.82.112.4:443');
  assert.equal(fetchErrorMessage(new Error('HTTP 503')), 'HTTP 503');
  assert.equal(fetchErrorMessage(new Error('fetch failed')), 'fetch failed');
});

test('官方不通时自动换镜像：后源成功就落盘，且确实按序试过官方', async () => {
  const root = tempDir();
  const raw = Buffer.from('MIRROR-BIN');
  const asset = { file: 'cloudflared-linux-amd64', archive: 'binary', bin: 'cloudflared', sha256: sha256(raw) };
  const tried = [];
  const fetchImpl = async (url) => {
    tried.push(url);
    if (tried.length === 1) throw Object.assign(new Error('fetch failed'), { cause: new Error('connect ETIMEDOUT') });
    return { ok: true, status: 200, arrayBuffer: async () => raw };
  };
  const r = await ensureCloudflared({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, fetchImpl });
  assert.equal(r.source, 'download', JSON.stringify(r));
  assert.equal(fs.readFileSync(r.path, 'utf8'), 'MIRROR-BIN');
  assert.equal(tried.length, 2, '第一条不通就该换第二条，不用试便停');
  assert.match(tried[0], /github\.com/);
  assert.equal(tried[1], `${MIRROR_BASE_URLS[0]}/cloudflared-linux-amd64`);
});

test('本机到点掐断报「没下完」，不再把 AbortError 当成连不上', async () => {
  const root = tempDir();
  const asset = { file: 'x.tgz', archive: 'tar.gz', bin: 'cloudflared', sha256: 'a'.repeat(64) };
  let aborted = false;
  await assert.rejects(
    () => ensureCloudflared({
      platformId: 'linux-x64', env: noPath, cacheRoot: root, asset,
      baseUrl: 'https://example.invalid/v', timeoutMs: 60,
      fetchImpl: async (_url, { signal }) => ({
        ok: true,
        arrayBuffer: () => new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('This operation was aborted'));
          }, { once: true });
        }),
      }),
    }),
    (error) => {
      assert.equal(aborted, true, '确实走到了本机 abort');
      assert.equal(error.code, 'download-failed');
      assert.match(error.message, /没下完（本机时限，不是连不上）/);
      assert.doesNotMatch(error.message, /This operation was aborted/);
      return true;
    },
  );
});

// ── 每源完整时限 + 空闲续时 + 断点续传（2026-12-04）─────────────────────────
test('空闲时限按数据到达续时：慢但一直在动的包能下完', async () => {
  const root = tempDir();
  const raw = Buffer.from('SLOW-CLOUDFLARED');
  const asset = { file: 'cloudflared-linux-amd64', archive: 'binary', bin: 'cloudflared', sha256: sha256(raw) };
  const cut = Math.ceil(raw.length / 2);
  const fetchImpl = async () => ({
    ok: true, status: 200,
    body: {
      async *[Symbol.asyncIterator]() {
        for (const chunk of [raw.subarray(0, cut), raw.subarray(cut)]) {
          await new Promise((resolve) => setTimeout(resolve, 80));
          yield chunk;
        }
      },
    },
  });
  const r = await ensureCloudflared({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, timeoutMs: 150, fetchImpl });
  assert.equal(r.source, 'download', JSON.stringify(r));
  assert.equal(fs.readFileSync(r.path, 'utf8'), 'SLOW-CLOUDFLARED');
});

test('半截包按 Range 续传：206 对上才拼，整包校验通过', async () => {
  const root = tempDir();
  const raw = Buffer.from('RESUMED-CLOUDFLARED');
  const asset = { file: 'cloudflared-linux-amd64', archive: 'binary', bin: 'cloudflared', sha256: sha256(raw) };
  const cut = Math.floor(raw.length / 2);
  let calls = 0;
  let range = '';
  const fetchImpl = async (_url, init) => {
    calls += 1;
    if (calls === 1) {
      return {
        ok: true, status: 200,
        body: {
          async *[Symbol.asyncIterator]() {
            yield raw.subarray(0, cut);
            await new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('halt')), { once: true }));
          },
        },
      };
    }
    range = init.headers && init.headers.Range ? init.headers.Range : '';
    return {
      ok: true, status: 206,
      headers: { 'content-range': `bytes ${cut}-${raw.length - 1}/${raw.length}` },
      body: { async *[Symbol.asyncIterator]() { yield raw.subarray(cut); } },
    };
  };
  const r = await ensureCloudflared({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, timeoutMs: 120, fetchImpl });
  assert.equal(r.source, 'download', JSON.stringify(r));
  assert.equal(calls, 2);
  assert.equal(range, `bytes=${cut}-`);
  assert.equal(fs.readFileSync(r.path, 'utf8'), 'RESUMED-CLOUDFLARED');
});

// ── 反馈 3113：暂存跨 ensure 保留，慢链路下次接着续传 ──────────────────────
async function crossEnsureResume({ ensure = ensureCloudflared } = {}) {
  const root = tempDir();
  const raw = Buffer.from('CROSS-ENSURE-CLOUDFLARED-BYTES');
  const asset = { file: 'cloudflared-linux-amd64', archive: 'binary', bin: 'cloudflared', sha256: sha256(raw) };
  const cut = Math.floor(raw.length / 2);
  let calls = 0;
  let range = '';
  const fetchImpl = async (_url, init) => {
    calls += 1;
    if (calls === 1) {
      return {
        ok: true, status: 200,
        body: {
          async *[Symbol.asyncIterator]() {
            yield raw.subarray(0, cut);
            await new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('halt')), { once: true }));
          },
        },
      };
    }
    range = init.headers && init.headers.Range ? init.headers.Range : '';
    return {
      ok: true, status: 206,
      headers: { 'content-range': `bytes ${cut}-${raw.length - 1}/${raw.length}` },
      body: { async *[Symbol.asyncIterator]() { yield raw.subarray(cut); } },
    };
  };
  await assert.rejects(
    () => ensure({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, baseUrl: 'https://example.invalid/v', timeoutMs: 80, fetchImpl }),
    (error) => error.code === 'download-failed',
  );
  const staging = path.join(root, '.partial', CLOUDFLARED_VERSION, 'linux-x64');
  assert.equal(fs.existsSync(path.join(staging, '.download')), true, '失败后必须留下半截包');
  assert.equal(fs.statSync(path.join(staging, '.download')).size, cut, '半截包必须正好是断点处');
  assert.equal(fs.existsSync(path.join(staging, '.meta')), true, '失败后必须留下资产标记');

  const r = await ensure({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, baseUrl: 'https://example.invalid/v', timeoutMs: 500, fetchImpl });
  assert.equal(r.source, 'download', JSON.stringify(r));
  assert.equal(calls, 2);
  assert.equal(range, `bytes=${cut}-`, '下一次必须从半截处续传，而不是从 0 开始');
  assert.equal(fs.readFileSync(r.path, 'utf8'), raw.toString('utf8'));
  assert.equal(fs.existsSync(staging), false, '成功后清掉暂存目录');
}

test('跨 ensure 续传：超时失败保留半截，下一次从断点接上', () => crossEnsureResume());

function loadCloudflaredProvision(mutate = (source) => source, modules = {}) {
  const vm = require('node:vm');
  const { createRequire } = require('node:module');
  const file = path.join(__dirname, '../lib/cloudflared/provision.cjs');
  const realRequire = createRequire(file);
  const module = { exports: {} };
  vm.runInNewContext(mutate(fs.readFileSync(file, 'utf8')), {
    module,
    exports: module.exports,
    require: (id) => (Object.prototype.hasOwnProperty.call(modules, id) ? modules[id] : realRequire(id)),
    process,
    Buffer,
    AbortController,
    setTimeout,
    clearTimeout,
  });
  return module.exports;
}

test('变异：缺记录直接判坏时，缺记录缓存复用的断言必须红', async () => {
  const mutated = loadCloudflaredProvision((source) => source.replace(
    'const pinned = pinnedBinarySha(asset);',
    "const pinned = '';",
  ));
  await assert.rejects(recordlessCacheKept({ ensure: mutated.ensureCloudflared }), assert.AssertionError);
});

// 反馈 5521：换缓存目录被占用（EPERM/EXDEV 一类）是本地问题，换哪条镜像都一样，不能算「源失败」。
async function cacheDirBusyFails({ ensure = ensureCloudflared } = {}) {
  const root = tempDir();
  const raw = Buffer.from('BUSY-CLOUDFLARED');
  const asset = { file: 'cloudflared-linux-amd64', archive: 'binary', bin: 'cloudflared', sha256: sha256(raw) };
  let called = 0;
  const fetchImpl = async () => { called += 1; return { ok: true, status: 200, arrayBuffer: async () => raw }; };
  await assert.rejects(
    () => ensure({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, fetchImpl }),
    (error) => {
      assert.equal(error.code, 'cache-busy');
      assert.match(error.message, /先关掉兜底隧道再重试/);
      assert.doesNotMatch(error.message, /个源均失败/);
      assert.equal(called, 1, '换目录失败就别再白试后面的源');
      return true;
    },
  );
}

test('缓存目录被占用（EPERM）：报「先关掉兜底隧道」并终止，不再试后面的源', async () => {
  const busy = () => { throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' }); };
  const fakeFs = { ...fs, renameSync: busy, cpSync: busy };
  const mutated = loadCloudflaredProvision(undefined, { 'node:fs': fakeFs });
  await cacheDirBusyFails({ ensure: mutated.ensureCloudflared });
});

test('变异：暂存目录每次随机时，跨 ensure 续传的断言必须红', async () => {
  const mutated = loadCloudflaredProvision((source) => source.replace(
    'partialDirOf(root, version, platform)',
    'partialDirOf(root, version, `${platform}-${Math.random()}`)',
  ));
  await assert.rejects(crossEnsureResume({ ensure: mutated.ensureCloudflared }), assert.AssertionError);
});

async function assetChangeDropsPartial({ ensure = ensureCloudflared } = {}) {
  const root = tempDir();
  const first = Buffer.from('OLD-ASSET-CLOUDFLARED');
  const second = Buffer.from('NEW-ASSET-CLOUDFLARED-BYTES');
  const file = 'cloudflared-linux-amd64';
  const cut = Math.floor(first.length / 2);
  const oldAsset = { file, archive: 'binary', bin: 'cloudflared', sha256: sha256(first) };
  const newAsset = { file, archive: 'binary', bin: 'cloudflared', sha256: sha256(second) };
  let calls = 0;
  let range = 'sent';
  const fetchImpl = async (_url, init) => {
    calls += 1;
    if (calls === 1) {
      return {
        ok: true, status: 200,
        body: {
          async *[Symbol.asyncIterator]() {
            yield first.subarray(0, cut);
            await new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('halt')), { once: true }));
          },
        },
      };
    }
    range = init.headers && init.headers.Range ? init.headers.Range : '';
    return { ok: true, status: 200, headers: { 'content-length': String(second.length) }, arrayBuffer: async () => second };
  };
  await assert.rejects(
    () => ensure({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset: oldAsset, baseUrl: 'https://example.invalid/v', timeoutMs: 80, fetchImpl }),
    (error) => error.code === 'download-failed',
  );
  const r = await ensure({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset: newAsset, baseUrl: 'https://example.invalid/v', timeoutMs: 500, fetchImpl });
  assert.equal(r.source, 'download', JSON.stringify(r));
  assert.equal(range, '', '换了资产就不能再拿旧半截发 Range');
  assert.equal(fs.readFileSync(r.path, 'utf8'), second.toString('utf8'));
}

test('资产变了就丢弃旧半截，不把别的资产当成本次的', () => assetChangeDropsPartial());

test('变异：资产身份不校验 sha256 时，资产变更的断言必须红', async () => {
  const mutated = loadCloudflaredProvision((source) => source.replace('`${asset.file}:${asset.sha256}`', 'asset.file'));
  await assert.rejects(assetChangeDropsPartial({ ensure: mutated.ensureCloudflared }), assert.AssertionError);
});

test('版本变了：旧版本半截不被本次使用，成功后被清掉', async () => {
  const root = tempDir();
  const raw = Buffer.from('VERSIONED-CLOUDFLARED');
  const asset = { file: 'cloudflared-linux-amd64', archive: 'binary', bin: 'cloudflared', sha256: sha256(raw) };
  const cut = Math.floor(raw.length / 2);
  let calls = 0;
  let range = 'sent';
  const fetchImpl = async (_url, init) => {
    calls += 1;
    if (calls === 1) {
      return {
        ok: true, status: 200,
        body: {
          async *[Symbol.asyncIterator]() {
            yield raw.subarray(0, cut);
            await new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('halt')), { once: true }));
          },
        },
      };
    }
    range = init.headers && init.headers.Range ? init.headers.Range : '';
    return { ok: true, status: 200, headers: { 'content-length': String(raw.length) }, arrayBuffer: async () => raw };
  };
  await assert.rejects(
    () => ensureCloudflared({ platformId: 'linux-x64', env: noPath, cacheRoot: root, version: '0.0.1', asset, baseUrl: 'https://example.invalid/v', timeoutMs: 80, fetchImpl }),
    (error) => error.code === 'download-failed',
  );
  assert.equal(fs.existsSync(path.join(root, '.partial', '0.0.1', 'linux-x64', '.download')), true);
  const r = await ensureCloudflared({ platformId: 'linux-x64', env: noPath, cacheRoot: root, version: '0.0.2', asset, baseUrl: 'https://example.invalid/v', timeoutMs: 500, fetchImpl });
  assert.equal(r.source, 'download', JSON.stringify(r));
  assert.equal(range, '', '换版本不能复用旧半截');
  assert.equal(fs.readFileSync(r.path, 'utf8'), raw.toString('utf8'));
  assert.equal(fs.existsSync(path.join(root, '.partial', '0.0.1')), false, '成功后清掉旧版本半截');
});

test('下载进度回传：已下载与总字节都来自本次响应', async () => {
  const root = tempDir();
  const raw = Buffer.from('PROGRESS-CLOUDFLARED');
  const asset = { file: 'cloudflared-linux-amd64', archive: 'binary', bin: 'cloudflared', sha256: sha256(raw) };
  const seen = [];
  const fetchImpl = async () => ({
    ok: true, status: 200,
    headers: { 'content-length': String(raw.length) },
    body: { async *[Symbol.asyncIterator]() {
      yield raw.subarray(0, 5);
      yield raw.subarray(5);
    } },
  });
  const r = await ensureCloudflared({
    platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, fetchImpl,
    onProgress: (progress) => seen.push(progress),
  });
  assert.equal(r.source, 'download', JSON.stringify(r));
  assert.deepEqual(seen.at(-1), { downloadedBytes: raw.length, totalBytes: raw.length });
});
