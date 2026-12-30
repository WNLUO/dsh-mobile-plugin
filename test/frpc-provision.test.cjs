// 本次改动：反馈 9337:27084 —— 0 字节缓存视作缺失重下（下载路径与 inspect 均不认空文件）。
// 本次改动：钉住备用名只在同目录落一个固定名字、只复制已落盘字节。
// 本次改动：换入缓存被安全软件/索引占着（EACCES 等）时短重试、不换源重下，仍失败报「缓存装不进去」。
// 本次改动：硬上限触发时报硬上限时长；把文案改回空闲时长必须转红。
// FRP 镜像坏响应逐源隔离，首源与响应体超时不能吃掉后源预算。
// 2026-12-21：反馈 6012 —— 下载链路优先 IPv4；去掉这个偏好，新断言必须转红。
// 2026-12-28：反馈 8614:24871 —— 416 续传被拒时校验暂存：完整直接用，不完整清掉后同源无 Range 重下一次。
'use strict';

/**
 * frpc 获取这一层的守卫：平台映射、已装优先、缓存命中、下载+校验+解包、各种失败。
 *
 * 这里不连真网：tar.gz / zip 两种包都在测试里现造，下载用注入的 fetch 假体。要保证的是
 * 「各种情况下都能给出一个明确结论」，而不是去验 frp 官方那份二进制。
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const zlib = require('node:zlib');
const http = require('node:http');

const {
  FRP_VERSION,
  DEFAULT_BASE_URL,
  MIRROR_BASE_URLS,
  baseUrlsOf,
  fetchErrorMessage,
  platformId,
  findOnPath,
  resolveInstalled,
  extractTarGzEntry,
  extractZipEntry,
  alternateBinaryPath,
  prepareAlternateBinary,
  ensureFrpc,
  inspectFrpc,
} = require('../lib/frpc/provision.cjs');
const { partialDirOf, preparePartial, downloadAssetToFile } = require('../lib/shared/binary-download.cjs');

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

/** 造一个 store（不压缩）的 .zip。entries: [{ name, content }] */
function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const data = Buffer.from(entry.content, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 8); // 存储方式
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    const localOffset = offset;
    locals.push(local, name, data);
    offset += 30 + name.length + data.length;
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(localOffset, 42);
    centrals.push(central, name);
  }
  const localBuf = Buffer.concat(locals);
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(localBuf.length, 16);
  return Buffer.concat([localBuf, centralBuf, eocd]);
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'frpc-provision-'));
}

const noPath = { PATH: '' };

test('平台映射：认得出的才给 id，认不出返回 undefined', () => {
  assert.equal(platformId('darwin', 'arm64'), 'darwin-arm64');
  assert.equal(platformId('darwin', 'x64'), 'darwin-x64');
  assert.equal(platformId('linux', 'x64'), 'linux-x64');
  assert.equal(platformId('linux', 'arm64'), 'linux-arm64');
  assert.equal(platformId('win32', 'x64'), 'win32-x64');
  assert.equal(platformId('win32', 'arm64'), 'win32-arm64');
  assert.equal(platformId('freebsd', 'x64'), undefined);
  assert.equal(platformId('linux', 'ia32'), undefined);
  assert.equal(platformId('linux', 'arm'), undefined);
});

test('findOnPath / resolveInstalled：PATH 里已有就直接认', () => {
  const dir = tempDir();
  const bin = path.join(dir, 'frpc');
  fs.writeFileSync(bin, 'x');
  assert.equal(findOnPath('frpc', { env: { PATH: dir }, platform: 'linux' }), bin);
  assert.equal(findOnPath('frpc', { env: { PATH: '' }, platform: 'linux' }), null);
  const r = resolveInstalled({ env: { PATH: dir }, platform: 'linux' });
  assert.deepEqual(r, { path: bin, source: 'system' });
});

test('resolveInstalled：显式路径优先', () => {
  const dir = tempDir();
  const bin = path.join(dir, 'my-frpc');
  fs.writeFileSync(bin, 'x');
  const r = resolveInstalled({ env: { DSHM_FRPC_BIN: bin, PATH: '' }, platform: 'linux' });
  assert.deepEqual(r, { path: bin, source: 'configured' });
});

test('tar.gz 解包：挑出 frpc，不碰别的', () => {
  const archive = makeTarGz([
    { name: `frp_${FRP_VERSION}_linux_amd64/frps`, content: 'SERVER' },
    { name: `frp_${FRP_VERSION}_linux_amd64/frpc`, content: 'CLIENT-BIN' },
    { name: `frp_${FRP_VERSION}_linux_amd64/LICENSE`, content: 'L' },
  ]);
  assert.equal(extractTarGzEntry(archive, 'frpc').toString('utf8'), 'CLIENT-BIN');
  assert.throws(() => extractTarGzEntry(archive, 'nope'), /没有找到/);
});

test('zip 解包：挑出 frpc.exe', () => {
  const archive = makeZip([
    { name: `frp_${FRP_VERSION}_windows_amd64/frps.exe`, content: 'SERVER' },
    { name: `frp_${FRP_VERSION}_windows_amd64/frpc.exe`, content: 'WIN-BIN' },
  ]);
  assert.equal(extractZipEntry(archive, 'frpc.exe').toString('utf8'), 'WIN-BIN');
  assert.throws(() => extractZipEntry(archive, 'nope'), /没有找到/);
});

test('不支持平台：直接回不可用，不去下载', async () => {
  const r = await ensureFrpc({ platform: 'freebsd', arch: 'x64', env: noPath, cacheRoot: tempDir() });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'unsupported-platform');
});

test('用户已装：最高优先，绝不联网', async () => {
  const dir = tempDir();
  const bin = path.join(dir, 'frpc');
  fs.writeFileSync(bin, 'x');
  let called = 0;
  const fetchImpl = async () => { called += 1; throw new Error('不该联网'); };
  const r = await ensureFrpc({ platformId: 'linux-x64', env: { DSHM_FRPC_BIN: bin, PATH: '' }, cacheRoot: dir, fetchImpl });
  assert.equal(r.ok, true);
  assert.equal(r.source, 'configured');
  assert.equal(called, 0);
});

test('缓存命中：不联网，直接给路径', async () => {
  const root = tempDir();
  const cachedDir = path.join(root, FRP_VERSION, 'linux-x64');
  fs.mkdirSync(cachedDir, { recursive: true });
  const cached = path.join(cachedDir, 'frpc');
  fs.writeFileSync(cached, 'cached');
  let called = 0;
  const fetchImpl = async () => { called += 1; throw new Error('不该联网'); };
  const r = await ensureFrpc({ platformId: 'linux-x64', env: noPath, cacheRoot: root, fetchImpl });
  assert.equal(r.ok, true);
  assert.equal(r.source, 'cache');
  assert.equal(r.path, cached);
  assert.equal(called, 0);
});

test('缓存被清成 0 字节：视作缺失重下，不给空文件', async () => {
  const root = tempDir();
  const cachedDir = path.join(root, FRP_VERSION, 'linux-x64');
  fs.mkdirSync(cachedDir, { recursive: true });
  const cached = path.join(cachedDir, 'frpc');
  fs.writeFileSync(cached, '');
  const archive = makeTarGz([{ name: `frp_${FRP_VERSION}_linux_amd64/frpc`, content: 'FRESH-BIN' }]);
  const asset = { file: 'x.tar.gz', archive: 'tar.gz', bin: 'frpc', sha256: sha256(archive) };
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return { ok: true, status: 200, arrayBuffer: async () => archive };
  };
  const r = await ensureFrpc({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, baseUrl: 'https://example.invalid/v', fetchImpl });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.source, 'downloaded');
  assert.equal(r.path, cached);
  assert.equal(fs.readFileSync(cached, 'utf8'), 'FRESH-BIN');
  assert.equal(calls, 1);
  const after = inspectFrpc({ platformId: 'linux-x64', env: noPath, cacheRoot: root });
  assert.equal(after.available, true);
  assert.equal(after.source, 'cache');
  fs.writeFileSync(cached, '');
  const empty = inspectFrpc({ platformId: 'linux-x64', env: noPath, cacheRoot: root });
  assert.equal(empty.available, false);
  assert.equal(empty.source, null);
});

test('备用名固定在同目录且只复制已落盘字节：不新增文件、不重新下载', () => {
  const root = tempDir();
  const bin = path.join(root, 'frpc');
  fs.writeFileSync(bin, 'VERIFIED-BYTES');
  assert.equal(alternateBinaryPath(bin), path.join(root, 'frpc-alt'));
  assert.equal(alternateBinaryPath(path.join(root, 'frpc.exe')), path.join(root, 'frpc-alt.exe'));
  const alt = prepareAlternateBinary(bin);
  assert.equal(alt, path.join(root, 'frpc-alt'));
  assert.equal(fs.readFileSync(alt, 'utf8'), 'VERIFIED-BYTES', '备用名必须是同一份字节');
  // 同一路径再次自愈只覆盖这个固定名字，不按失败次数堆新文件。
  assert.equal(prepareAlternateBinary(bin), alt);
  assert.deepEqual(fs.readdirSync(root).sort(), ['frpc', 'frpc-alt']);
  assert.equal(prepareAlternateBinary(path.join(root, 'missing')), '', '没有已落盘字节就不造备用名');
});

test('下载 + 校验 + 解包 + 落盘：拿到可执行文件', async () => {
  const root = tempDir();
  const archive = makeTarGz([{ name: `frp_${FRP_VERSION}_linux_amd64/frpc`, content: 'FRESH-BIN' }]);
  const asset = { file: 'x.tar.gz', archive: 'tar.gz', bin: 'frpc', sha256: sha256(archive) };
  const fetchImpl = async () => ({ ok: true, status: 200, arrayBuffer: async () => archive });
  const r = await ensureFrpc({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, baseUrl: 'https://example.invalid/v', fetchImpl });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.source, 'downloaded');
  assert.equal(fs.readFileSync(r.path, 'utf8'), 'FRESH-BIN');
  // 第二次走缓存。
  const again = await ensureFrpc({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, fetchImpl });
  assert.equal(again.source, 'cache');
});

test('zip 也能下（Windows 形态）', async () => {
  const root = tempDir();
  const archive = makeZip([{ name: `frp_${FRP_VERSION}_windows_amd64/frpc.exe`, content: 'WIN-FRESH' }]);
  const asset = { file: 'x.zip', archive: 'zip', bin: 'frpc.exe', sha256: sha256(archive) };
  const fetchImpl = async () => ({ ok: true, status: 200, arrayBuffer: async () => archive });
  const r = await ensureFrpc({ platformId: 'win32-x64', env: noPath, cacheRoot: root, asset, baseUrl: 'https://example.invalid/v', fetchImpl });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(fs.readFileSync(r.path, 'utf8'), 'WIN-FRESH');
});

test('校验不符：拒绝、不当成可用', async () => {
  const root = tempDir();
  const archive = makeTarGz([{ name: 'frp/frpc', content: 'BIN' }]);
  const asset = { file: 'x.tar.gz', archive: 'tar.gz', bin: 'frpc', sha256: 'f'.repeat(64) };
  const fetchImpl = async () => ({ ok: true, status: 200, arrayBuffer: async () => archive });
  const r = await ensureFrpc({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, baseUrl: 'https://example.invalid/v', fetchImpl });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'checksum');
  assert.equal(fs.existsSync(path.join(root, FRP_VERSION, 'linux-x64', 'frpc')), false, '校验失败不该留下文件');
});

test('下载失败：回明确原因，不留半装', async () => {
  const root = tempDir();
  const asset = { file: 'x.tar.gz', archive: 'tar.gz', bin: 'frpc', sha256: 'a'.repeat(64) };
  const fetchImpl = async () => ({ ok: false, status: 503 });
  const r = await ensureFrpc({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, baseUrl: 'https://example.invalid/v', fetchImpl });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'download-failed');
});

test('不允许联网又没缓存：回 offline', async () => {
  const r = await ensureFrpc({ platformId: 'linux-x64', env: noPath, cacheRoot: tempDir(), offline: true });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'offline');
});

test('并发触发只下一次', async () => {
  const root = tempDir();
  const archive = makeTarGz([{ name: 'frp/frpc', content: 'ONCE' }]);
  const asset = { file: 'x.tar.gz', archive: 'tar.gz', bin: 'frpc', sha256: sha256(archive) };
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 15));
    return { ok: true, status: 200, arrayBuffer: async () => archive };
  };
  const options = { platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, baseUrl: 'https://example.invalid/v', fetchImpl };
  const [a, b] = await Promise.all([ensureFrpc(options), ensureFrpc(options)]);
  assert.equal(calls, 1, '同一平台同一时刻只该下载一次');
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
});

test('inspect 不联网：报当前平台与可用性', () => {
  const root = tempDir();
  const before = inspectFrpc({ platformId: 'linux-x64', env: noPath, cacheRoot: root });
  assert.equal(before.available, false);
  assert.equal(before.platform, 'linux-x64');
  const cachedDir = path.join(root, FRP_VERSION, 'linux-x64');
  fs.mkdirSync(cachedDir, { recursive: true });
  fs.writeFileSync(path.join(cachedDir, 'frpc'), 'x');
  const after = inspectFrpc({ platformId: 'linux-x64', env: noPath, cacheRoot: root });
  assert.equal(after.available, true);
  assert.equal(after.source, 'cache');
});

// ── 国内镜像回退（2026-11-18）────────────────────────────────────────────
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
    cause: Object.assign(new Error('connect ETIMEDOUT 140.82.112.4:443'), {
      cause: new Error('whatever'),
    }),
  });
  assert.equal(fetchErrorMessage(buried), 'connect ETIMEDOUT 140.82.112.4:443');
  assert.equal(fetchErrorMessage(new Error('HTTP 503')), 'HTTP 503');
  assert.equal(fetchErrorMessage(new Error('fetch failed')), 'fetch failed');
});

test('官方不通时自动换镜像：后面那条成功就落盘，且确实按序试过官方', async () => {
  const root = tempDir();
  const archive = makeTarGz([{ name: `frp_${FRP_VERSION}_linux_amd64/frpc`, content: 'MIRROR-BIN' }]);
  const asset = { file: 'x.tar.gz', archive: 'tar.gz', bin: 'frpc', sha256: sha256(archive) };
  const tried = [];
  const fetchImpl = async (url) => {
    tried.push(url);
    if (tried.length === 1) {
      throw Object.assign(new Error('fetch failed'), { cause: new Error('connect ETIMEDOUT') });
    }
    return { ok: true, status: 200, arrayBuffer: async () => archive };
  };
  const r = await ensureFrpc({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, fetchImpl, registry: false });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.source, 'downloaded');
  assert.equal(fs.readFileSync(r.path, 'utf8'), 'MIRROR-BIN');
  assert.equal(tried.length, 2, '第一条不通就该换第二条，不用试便停');
  assert.match(tried[0], /github\.com/);
  assert.equal(tried[1], `${MIRROR_BASE_URLS[0]}/x.tar.gz`);
});

test('所有源都不通：原因列出每条源的底层真话，不是一句 fetch failed 了事', async () => {
  const root = tempDir();
  const asset = { file: 'x.tar.gz', archive: 'tar.gz', bin: 'frpc', sha256: 'a'.repeat(64) };
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    throw Object.assign(new Error('fetch failed'), { cause: new Error(`connect ENOTFOUND source-${calls}`) });
  };
  const r = await ensureFrpc({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, fetchImpl, registry: false });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'download-failed');
  assert.equal(calls, baseUrlsOf().length, '每条源都要给一次机会');
  for (let i = 1; i <= calls; i += 1) assert.match(r.message, new RegExp(`ENOTFOUND source-${i}`));
  assert.doesNotMatch(r.message, /^下载 frpc 失败：fetch failed$/);
});

// PLUG-27 明确改变失败范围：坏字节仍拒绝，但不能替其它源下结论。
test('所有镜像字节校验不符：每源均尝试，坏字节绝不落盘', async () => {
  const root = tempDir();
  const archive = makeTarGz([{ name: 'frp/frpc', content: 'BAD' }]);
  const asset = { file: 'x.tar.gz', archive: 'tar.gz', bin: 'frpc', sha256: 'f'.repeat(64) };
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return { ok: true, status: 200, arrayBuffer: async () => archive }; };
  const r = await ensureFrpc({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, fetchImpl, registry: false });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'download-failed');
  assert.equal(calls, baseUrlsOf().length, '每源都必须独立校验');
  assert.match(r.message, /校验失败/);
  assert.equal(fs.existsSync(path.join(root, FRP_VERSION, 'linux-x64', 'frpc')), false);
});

test('首源门户坏校验后，镜像好字节仍可安装且只安装好内容', async () => {
  const root = tempDir();
  const archive = makeTarGz([{ name: 'frp/frpc', content: 'VERIFIED' }]);
  const asset = { file: 'x.tar.gz', archive: 'tar.gz', bin: 'frpc', sha256: sha256(archive) };
  let calls = 0;
  const r = await ensureFrpc({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset,
    fetchImpl: async () => ({ ok: true, arrayBuffer: async () => ++calls === 1 ? Buffer.from('<html>login</html>') : archive }),
  });
  assert.equal(r.ok, true);
  assert.equal(calls, 2);
  assert.equal(fs.readFileSync(r.path, 'utf8'), 'VERIFIED');
});

for (const phase of ['headers', 'body']) {
  test(`首源 ${phase} 挂起被本源时限中止，后源仍拿到预算并安装`, async () => {
    const root = tempDir();
    const archive = makeTarGz([{ name: 'frp/frpc', content: 'AFTER-TIMEOUT' }]);
    const asset = { file: 'x.tar.gz', archive: 'tar.gz', bin: 'frpc', sha256: sha256(archive) };
    let calls = 0;
    let aborted = false;
    const r = await ensureFrpc({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, timeoutMs: 800,
      fetchImpl: async (_url, { signal }) => {
        if (++calls > 1) return { ok: true, arrayBuffer: async () => archive };
        const hang = () => new Promise((_resolve, reject) => signal.addEventListener('abort', () => { aborted = true; reject(new Error('source timeout')); }, { once: true }));
        return phase === 'headers' ? hang() : { ok: true, arrayBuffer: hang };
      },
    });
    assert.equal(aborted, true);
    assert.equal(calls, 2, '首源不能独占整轮预算');
    assert.equal(r.ok, true, r.message);
    assert.equal(fs.readFileSync(r.path, 'utf8'), 'AFTER-TIMEOUT');
  });
}

test('本机到点掐断报「没下完」，不再把 AbortError 当成连不上', async () => {
  const root = tempDir();
  const asset = { file: 'x.tar.gz', archive: 'tar.gz', bin: 'frpc', sha256: 'a'.repeat(64) };
  let aborted = false;
  const r = await ensureFrpc({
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
  });
  assert.equal(aborted, true, '确实走到了本机 abort');
  assert.equal(r.ok, false);
  assert.match(r.message, /没下完（本机时限，不是连不上）/);
  assert.doesNotMatch(r.message, /This operation was aborted/);
});

// ── 每源完整时限 + 空闲续时 + 断点续传（2026-12-04）─────────────────────────
test('空闲时限按数据到达续时：慢但一直在动的包能下完', async () => {
  const root = tempDir();
  const archive = makeTarGz([{ name: 'frp/frpc', content: 'SLOW-BUT-ALIVE' }]);
  const asset = { file: 'x.tar.gz', archive: 'tar.gz', bin: 'frpc', sha256: sha256(archive) };
  const cut = Math.ceil(archive.length / 2);
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    body: {
      async *[Symbol.asyncIterator]() {
        for (const chunk of [archive.subarray(0, cut), archive.subarray(cut)]) {
          await new Promise((resolve) => setTimeout(resolve, 80));
          yield chunk;
        }
      },
    },
  });
  // 两段各 80ms，总时长超过 120ms 的旧绝对时限；按空闲续时则应成功。
  const r = await ensureFrpc({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, timeoutMs: 150, fetchImpl });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(fs.readFileSync(r.path, 'utf8'), 'SLOW-BUT-ALIVE');
});

for (const [label, second] of [
  ['206 且 Content-Range 对上才续写', (cut, bytes) => ({
    ok: true, status: 206, headers: { 'content-range': `bytes ${cut}-${bytes.length - 1}/${bytes.length}` },
    body: { async *[Symbol.asyncIterator]() { yield bytes.subarray(cut); } },
  })],
  ['服务端忽略 Range 回 200 就从头重写', (_cut, bytes) => ({
    ok: true, status: 200,
    body: { async *[Symbol.asyncIterator]() { yield bytes; } },
  })],
]) {
  test(`半截包跨源续传：${label}，整包校验通过`, async () => {
    const root = tempDir();
    const archive = makeTarGz([{ name: 'frp/frpc', content: 'RESUMED-BIN' }]);
    const asset = { file: 'x.tar.gz', archive: 'tar.gz', bin: 'frpc', sha256: sha256(archive) };
    const cut = Math.floor(archive.length / 2);
    let calls = 0;
    let range = '';
    const fetchImpl = async (_url, init) => {
      calls += 1;
      if (calls === 1) {
        return {
          ok: true, status: 200,
          body: {
            async *[Symbol.asyncIterator]() {
              yield archive.subarray(0, cut);
              await new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('halt')), { once: true }));
            },
          },
        };
      }
      range = init.headers && init.headers.Range ? init.headers.Range : '';
      return second(cut, archive);
    };
    const r = await ensureFrpc({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, timeoutMs: 120, fetchImpl });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(calls, 2, '首源中断后第二源接手');
    assert.equal(range, `bytes=${cut}-`, '确实按断点发了 Range');
    assert.equal(fs.readFileSync(r.path, 'utf8'), 'RESUMED-BIN', '拼出来的字节必须正好是原包');
  });
}

test('首源按完整时限被掐断，不再被均分成四份', async () => {
  const root = tempDir();
  const archive = makeTarGz([{ name: 'frp/frpc', content: 'AFTER-FULL-BUDGET' }]);
  const asset = { file: 'x.tar.gz', archive: 'tar.gz', bin: 'frpc', sha256: sha256(archive) };
  let calls = 0;
  const started = Date.now();
  let firstEnded = 0;
  const r = await ensureFrpc({
    platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, timeoutMs: 220,
    fetchImpl: async (_url, init) => {
      calls += 1;
      if (calls > 1) {
        firstEnded = firstEnded || Date.now() - started;
        return { ok: true, arrayBuffer: async () => archive };
      }
      return { ok: true, body: { async *[Symbol.asyncIterator]() {
        await new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('halt')), { once: true }));
        yield Buffer.alloc(0);
      } } };
    },
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.ok(firstEnded >= 160, `首源应拿到接近 220ms 的完整时限，实际 ${firstEnded}ms`);
});

// ── 反馈 8614:24871：续传被 416 拒绝时先校验已有 .download ─────────────────
async function completePartial416({ ensure = ensureFrpc, expectSuccess = true } = {}) {
  const root = tempDir();
  const archive = makeTarGz([{ name: 'frp/frpc', content: 'ALREADY-COMPLETE-FRPC' }]);
  const asset = { file: 'x.tar.gz', archive: 'tar.gz', bin: 'frpc', sha256: sha256(archive) };
  const staging = partialDirOf(root, FRP_VERSION, 'linux-x64');
  preparePartial(staging, `${asset.file}:${asset.sha256}`);
  fs.writeFileSync(path.join(staging, '.download'), archive);
  let calls = 0;
  const ranges = [];
  const r = await ensure({
    platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, registry: false,
    fetchImpl: async (_url, init) => {
      calls += 1;
      ranges.push(init.headers && init.headers.Range ? init.headers.Range : '');
      return {
        ok: false, status: 416,
        headers: { 'content-range': `bytes */${archive.length}` },
        body: { async *[Symbol.asyncIterator]() { yield Buffer.from('range not satisfiable'); } },
      };
    },
  });
  if (!expectSuccess) return { r, calls, ranges };
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.source, 'downloaded');
  assert.equal(calls, 1, '完整暂存应当直接用掉，不能再请求其它源');
  assert.deepEqual(ranges, [`bytes=${archive.length}-`], '第一次仍按暂存末尾发 Range');
  assert.equal(fs.readFileSync(r.path, 'utf8'), 'ALREADY-COMPLETE-FRPC');
  return { r, calls, ranges };
}

test('416 且已有 .download 完整：直接当下载成功装好，不再请求四源', async () => {
  await completePartial416();
});

test('变异：去掉 416 分支后，完整暂存又会四源全报 HTTP 416', async () => {
  const mutatedDownloader = loadDownloader((source) => source.replace(
    '} else if (status === 416) {', '} else if (status === 4160) {'));
  const mutated = loadFrpcProvision(undefined, { '../shared/binary-download.cjs': mutatedDownloader });
  const { r, calls } = await completePartial416({ ensure: mutated.ensureFrpc, expectSuccess: false });
  assert.equal(r.ok, false, '去掉 416 分支就该回到旧行为');
  assert.equal(calls, baseUrlsOf().length, '四个源每个都白白挨一次 416');
  assert.match(r.message, /HTTP 416/);
});

test('416 且已有 .download 校验不对：清掉后同源无 Range 重下一次成功', async () => {
  const root = tempDir();
  const archive = makeTarGz([{ name: 'frp/frpc', content: 'RECOVERED-AFTER-416' }]);
  const asset = { file: 'x.tar.gz', archive: 'tar.gz', bin: 'frpc', sha256: sha256(archive) };
  const staging = partialDirOf(root, FRP_VERSION, 'linux-x64');
  preparePartial(staging, `${asset.file}:${asset.sha256}`);
  const broken = Buffer.from('not-the-archive');
  fs.writeFileSync(path.join(staging, '.download'), broken);
  const seen = [];
  const r = await ensureFrpc({
    platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, registry: false,
    fetchImpl: async (url, init) => {
      const range = init.headers && init.headers.Range ? init.headers.Range : '';
      seen.push({ url, range });
      if (seen.length === 1) {
        return {
          ok: false, status: 416,
          headers: { 'content-range': `bytes */${archive.length}` },
          body: { async *[Symbol.asyncIterator]() { yield Buffer.from('range not satisfiable'); } },
        };
      }
      return {
        ok: true, status: 200, headers: { 'content-length': String(archive.length) },
        arrayBuffer: async () => archive,
      };
    },
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(seen.length, 2, '只对同一源补一次无 Range 请求，不换源');
  assert.equal(seen[0].url, seen[1].url, '重试仍打同一源');
  assert.equal(seen[0].range, `bytes=${broken.length}-`);
  assert.equal(seen[1].range, '', '重试必须去掉 Range 从头下');
  assert.equal(fs.readFileSync(r.path, 'utf8'), 'RECOVERED-AFTER-416');
});

test('416 完整暂存 + returnBuffer：按需读盘，字节与校验都对', async () => {
  const full = Buffer.from('COMPLETE-PARTIAL-BYTES');
  const target = path.join(tempDir(), '.download');
  fs.writeFileSync(target, full);
  let calls = 0;
  const result = await downloadAssetToFile({
    url: 'https://example.invalid/x', targetPath: target,
    partialBytes: full.length, expectedSha256: sha256(full), returnBuffer: true,
    idleMs: 1000, hardMs: 60_000,
    fetchImpl: async () => {
      calls += 1;
      return {
        ok: false, status: 416,
        headers: { 'content-range': `bytes */${full.length}` }, body: null,
      };
    },
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(calls, 1, '完整包不该再发第二个请求');
  assert.equal(result.bytes, full.length);
  assert.equal(result.sha256, sha256(full));
  assert.deepEqual(result.buffer, full, 'returnBuffer 要带回盘上那份完整字节');
  assert.equal(fs.existsSync(target), true, '完整暂存保留给调用方换入缓存');
});

test('非 416 的续传拒绝保持原行为：不重试、不清暂存', async () => {
  const full = Buffer.from('FULL-ASSET-BYTES');
  const partial = full.subarray(0, 4);
  const target = path.join(tempDir(), '.download');
  fs.writeFileSync(target, partial);
  let calls = 0;
  const result = await downloadAssetToFile({
    url: 'https://example.invalid/x', targetPath: target,
    partialBytes: partial.length, expectedSha256: sha256(full),
    idleMs: 1000, hardMs: 60_000,
    fetchImpl: async () => {
      calls += 1;
      return { ok: false, status: 403, headers: {}, body: null };
    },
  });
  assert.equal(result.ok, false);
  assert.match(result.message, /HTTP 403/);
  assert.equal(calls, 1, '只有 416 才走校验/重试分支');
  assert.deepEqual(fs.readFileSync(target), partial, '其它状态仍把暂存留给下一次续传');
  assert.equal(result.partialBytes, partial.length);
});

// 变异证明：把新行为改坏，下面两条守卫必须转红。
function loadDownloader(mutate = (source) => source) {
  const vm = require('node:vm');
  const { createRequire } = require('node:module');
  const file = path.join(__dirname, '../lib/shared/binary-download.cjs');
  const module = { exports: {} };
  vm.runInNewContext(mutate(fs.readFileSync(file, 'utf8')), {
    module, exports: module.exports, require: createRequire(file), process, Buffer, AbortController, setTimeout, clearTimeout,
  });
  return module.exports;
}

test('变异：收到数据不续时会被慢包契约拒绝', async () => {
  const { downloadAssetToFile } = loadDownloader((source) => source.replace('          armIdle();\n', ''));
  const target = path.join(tempDir(), 'part');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, '');
  const bytes = Buffer.from('X'.repeat(500));
  const result = await downloadAssetToFile({
    url: 'https://example.invalid/x', targetPath: target, idleMs: 150, hardMs: 60_000,
    setTimeoutImpl: setTimeout, clearTimeoutImpl: clearTimeout,
    fetchImpl: async () => ({
      ok: true, status: 200,
      body: {
        async *[Symbol.asyncIterator]() {
          for (const chunk of [bytes.subarray(0, 250), bytes.subarray(250)]) {
            await new Promise((resolve) => setTimeout(resolve, 80));
            yield chunk;
          }
        },
      },
    }),
  });
  assert.equal(result.ok, false, '掐掉续时后，第二块到达前就该被本机时限中止');
});

test('变异：206 不按断点续写会被整包校验拒绝', async () => {
  const { downloadAssetToFile } = loadDownloader((source) => source.replace(
    'append = Boolean(match && Number(match[1]) === partialBytes);', 'append = false;'));
  const full = Buffer.from('ORIGINAL-BYTES');
  const cut = 5;
  const target = path.join(tempDir(), 'part');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, full.subarray(0, cut));
  const result = await downloadAssetToFile({
    url: 'https://example.invalid/x', targetPath: target, idleMs: 1000, hardMs: 60_000,
    setTimeoutImpl: setTimeout, clearTimeoutImpl: clearTimeout,
    partialBytes: cut, expectedSha256: sha256(full),
    fetchImpl: async () => ({
      ok: true, status: 206,
      headers: { 'content-range': `bytes ${cut}-${full.length - 1}/${full.length}` },
      body: { async *[Symbol.asyncIterator]() { yield full.subarray(cut); } },
    }),
  });
  assert.equal(result.ok, false, '不续写就拼不出原包');
  assert.equal(result.code, 'checksum');
});

// 反馈 5821：硬上限与空闲时限是两回事，报错写错时长会把慢链路排查带偏。
async function hardTimeoutResult(mutate) {
  const { downloadAssetToFile } = loadDownloader(mutate);
  const target = path.join(tempDir(), 'part');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const timers = [];
  const pending = downloadAssetToFile({
    url: 'https://example.invalid/x', targetPath: target,
    idleMs: 120_000, hardMs: 600_000,
    setTimeoutImpl: (fn) => { timers.push(fn); return timers.length; },
    clearTimeoutImpl: () => {},
    fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(new Error('halt')), { once: true });
    }),
  });
  assert.equal(timers.length, 2, '应当先挂空闲计时、再挂硬上限');
  timers[1]();
  return pending;
}

test('硬上限触发时报硬上限时长而不是空闲时长', async () => {
  const result = await hardTimeoutResult();
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.match(result.message, /600 秒/, '硬上限 600 秒就得写 600 秒');
  assert.doesNotMatch(result.message, /120 秒/, '不能把空闲时限当成硬上限写出来');
});

test('变异：硬上限报错改回空闲时长必须转红', async () => {
  const result = await hardTimeoutResult((source) => source.replace('hardMs / 1000', 'idleMs / 1000'));
  assert.doesNotMatch(result.message, /600 秒/, '改回 idleMs 后不该再出现硬上限时长');
});

// ── 反馈 6012：下载链路优先 IPv4，宿主全局 DNS 顺序不动 ────────────────────

test('下载连接选项：每条请求自带 IPv4 优先 lookup，全局 DNS 顺序不变', () => {
  const dns = require('node:dns');
  const { ipv4FirstLookup, requestOptionsFor } = require('../lib/shared/ipv4-first-fetch.cjs');
  const orderBefore = dns.getDefaultResultOrder();
  const options = requestOptionsFor(new URL('https://example.invalid/x.tar.gz'));
  assert.equal(options.lookup, ipv4FirstLookup, '连接必须挂这条链路自己的 lookup');
  assert.equal(options.autoSelectFamily, true, 'IPv4 连不上时仍由 Happy Eyeballs 试 IPv6');
  assert.equal(dns.getDefaultResultOrder(), orderBefore, '不许改整个宿主的 DNS 顺序');
});

test('IPv4 优先 lookup：A 记录排最前，AAAA 留着兜底', async () => {
  const { makeIpv4FirstLookup } = require('../lib/shared/ipv4-first-fetch.cjs');
  const asked = [];
  const fakeDns = {
    lookup(hostname, options, callback) {
      asked.push({ hostname, options });
      callback(null, [
        { address: '2001:db8::1', family: 6 },
        { address: '203.0.113.9', family: 4 },
      ]);
    },
  };
  const lookup = makeIpv4FirstLookup(fakeDns);
  const addresses = await new Promise((resolve, reject) => {
    lookup('example.invalid', { all: true, family: 0 }, (error, list) => (error ? reject(error) : resolve(list)));
  });
  assert.deepEqual(addresses.map((item) => item.family), [4, 6], 'IPv4 先试，IPv6 仍留在候选里');
  assert.equal(asked[0].options.all, true);
});

test('没注入 fetch 时下载走 IPv4 优先传输：跟随重定向、不退回全局 fetch', async () => {
  const archive = makeTarGz([{ name: `frp_${FRP_VERSION}_linux_amd64/frpc`, content: 'IPV4-FIRST-BIN' }]);
  const asset = { file: 'x.tar.gz', archive: 'tar.gz', bin: 'frpc', sha256: sha256(archive) };
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    if (requests.length === 1) {
      res.writeHead(302, { location: '/blob' });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-length': archive.length });
    res.end(archive);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const realFetch = globalThis.fetch;
  let globalCalls = 0;
  globalThis.fetch = async () => {
    globalCalls += 1;
    throw new Error('下载链路不该退回全局 fetch');
  };
  try {
    const r = await ensureFrpc({
      platformId: 'linux-x64', env: noPath, cacheRoot: tempDir(), asset,
      baseUrl: `http://127.0.0.1:${port}`,
    });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.source, 'downloaded');
    assert.deepEqual(requests, ['/x.tar.gz', '/blob']);
  } finally {
    globalThis.fetch = realFetch;
    await new Promise((resolve) => server.close(resolve));
  }
  assert.equal(globalCalls, 0, 'IPv4 优先传输必须在下载链路上生效');
});

// ── 反馈 3113：暂存跨 ensure 保留，慢链路下次接着续传 ──────────────────────
async function crossEnsureResume({ ensure = ensureFrpc } = {}) {
  const root = tempDir();
  const archive = makeTarGz([{ name: 'frp_0.72.0_linux_amd64/frpc', content: 'CROSS-ENSURE-FRPC' }]);
  const asset = { file: 'x.tar.gz', archive: 'tar.gz', bin: 'frpc', sha256: sha256(archive) };
  const cut = Math.floor(archive.length / 2);
  let calls = 0;
  let range = '';
  const fetchImpl = async (_url, init) => {
    calls += 1;
    if (calls === 1) {
      return {
        ok: true, status: 200,
        body: {
          async *[Symbol.asyncIterator]() {
            yield archive.subarray(0, cut);
            await new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('halt')), { once: true }));
          },
        },
      };
    }
    range = init.headers && init.headers.Range ? init.headers.Range : '';
    return {
      ok: true, status: 206,
      headers: { 'content-range': `bytes ${cut}-${archive.length - 1}/${archive.length}` },
      body: { async *[Symbol.asyncIterator]() { yield archive.subarray(cut); } },
    };
  };
  const r1 = await ensure({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, baseUrl: 'https://example.invalid/v', timeoutMs: 80, fetchImpl });
  assert.equal(r1.ok, false);
  const staging = path.join(root, '.partial', FRP_VERSION, 'linux-x64');
  assert.equal(fs.existsSync(path.join(staging, '.download')), true, '失败后必须留下半截包');
  assert.equal(fs.statSync(path.join(staging, '.download')).size, cut, '半截包必须正好是断点处');
  assert.equal(fs.existsSync(path.join(staging, '.meta')), true, '失败后必须留下资产标记');

  const r = await ensure({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, baseUrl: 'https://example.invalid/v', timeoutMs: 500, fetchImpl });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(calls, 2);
  assert.equal(range, `bytes=${cut}-`, '下一次必须从半截处续传，而不是从 0 开始');
  assert.equal(fs.readFileSync(r.path, 'utf8'), 'CROSS-ENSURE-FRPC');
  assert.equal(fs.existsSync(staging), false, '成功后清掉暂存目录');
}

test('跨 ensure 续传：超时失败保留半截，下一次从断点接上', () => crossEnsureResume());

function loadFrpcProvision(mutate = (source) => source, modules = {}) {
  const vm = require('node:vm');
  const { createRequire } = require('node:module');
  const file = path.join(__dirname, '../lib/frpc/provision.cjs');
  const realRequire = createRequire(file);
  const module = { exports: {} };
  vm.runInNewContext(mutate(fs.readFileSync(file, 'utf8')), {
    module,
    exports: module.exports,
    require: (id) => (Object.prototype.hasOwnProperty.call(modules, id) ? modules[id] : realRequire(id)),
    process, Buffer, AbortController, setTimeout, clearTimeout,
  });
  return module.exports;
}

test('变异：暂存目录每次随机时，跨 ensure 续传的断言必须红', async () => {
  const mutated = loadFrpcProvision((source) => source.replace(
    'partialDirOf(root, version, platform)',
    'partialDirOf(root, version, `${platform}-${Math.random()}`)',
  ));
  await assert.rejects(crossEnsureResume({ ensure: mutated.ensureFrpc }), assert.AssertionError);
});

async function assetChangeDropsPartial({ ensure = ensureFrpc } = {}) {
  const root = tempDir();
  const first = makeTarGz([{ name: 'frp/frpc', content: 'OLD-ASSET-FRPC' }]);
  const second = makeTarGz([{ name: 'frp/frpc', content: 'NEW-ASSET-FRPC' }]);
  const file = 'x.tar.gz';
  const cut = Math.floor(first.length / 2);
  const oldAsset = { file, archive: 'tar.gz', bin: 'frpc', sha256: sha256(first) };
  const newAsset = { file, archive: 'tar.gz', bin: 'frpc', sha256: sha256(second) };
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
  const r1 = await ensure({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset: oldAsset, baseUrl: 'https://example.invalid/v', timeoutMs: 80, fetchImpl });
  assert.equal(r1.ok, false);
  const r = await ensure({ platformId: 'linux-x64', env: noPath, cacheRoot: root, asset: newAsset, baseUrl: 'https://example.invalid/v', timeoutMs: 500, fetchImpl });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(range, '', '换了资产就不能再拿旧半截发 Range');
  assert.equal(fs.readFileSync(r.path, 'utf8'), 'NEW-ASSET-FRPC');
}

test('资产变了就丢弃旧半截，不把别的资产当成本次的', () => assetChangeDropsPartial());

test('变异：资产身份不校验 sha256 时，资产变更的断言必须红', async () => {
  const mutated = loadFrpcProvision((source) => source.replace('`${asset.file}:${asset.sha256}`', 'asset.file'));
  await assert.rejects(assetChangeDropsPartial({ ensure: mutated.ensureFrpc }), assert.AssertionError);
});

// 反馈 5866：换入缓存被安全软件/索引占着是本地问题，换哪条镜像都一样，不能算「该源下载失败」。
/** 让换入目录时 rename/cpSync 先失败指定次数（Infinity = 一直失败）；成功时走真实文件系统。 */
function installFailsOnMove(failures) {
  const state = { left: failures };
  const failIfNeeded = () => {
    if (state.left <= 0) return;
    state.left -= 1;
    throw Object.assign(new Error('EACCES: permission denied, rename'), { code: 'EACCES' });
  };
  const fakeFs = {
    ...fs,
    renameSync: (from, to) => { failIfNeeded(); fs.renameSync(from, to); },
    cpSync: (from, to, options) => { failIfNeeded(); fs.cpSync(from, to, options); },
  };
  return { fakeFs, state };
}

function installFixture(content) {
  const root = tempDir();
  const archive = makeTarGz([{ name: 'frp/frpc', content }]);
  const asset = { file: 'x.tar.gz', archive: 'tar.gz', bin: 'frpc', sha256: sha256(archive) };
  const calls = { count: 0 };
  const fetchImpl = async () => {
    calls.count += 1;
    return { ok: true, status: 200, arrayBuffer: async () => archive };
  };
  return { root, asset, calls, fetchImpl, staging: path.join(root, '.partial', FRP_VERSION, 'linux-x64') };
}

async function cacheInstallRetriesThenSucceeds() {
  const { root, asset, calls, fetchImpl, staging } = installFixture('RETRY-INSTALL-FRPC');
  const { fakeFs, state } = installFailsOnMove(2);
  const mutated = loadFrpcProvision(undefined, { 'node:fs': fakeFs });
  const r = await mutated.ensureFrpc({
    platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, fetchImpl, cacheRetryDelaysMs: [0, 0],
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(state.left, 0, '前两次落盘失败后应当重试到成功');
  assert.equal(calls.count, 1, '落盘重试期间不能换源再下一整包');
  assert.equal(fs.readFileSync(r.path, 'utf8'), 'RETRY-INSTALL-FRPC');
  assert.equal(fs.existsSync(staging), false, '装好后暂存目录应当已经换走');
}

test('换入缓存报 EACCES：短重试成功后照样装上，不换源也不重下', () => cacheInstallRetriesThenSucceeds());

async function cacheInstallAlwaysFails({ ensure = ensureFrpc } = {}) {
  const { root, asset, calls, fetchImpl, staging } = installFixture('KEEP-VERIFIED-FRPC');
  const r = await ensure({
    platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, fetchImpl, cacheRetryDelaysMs: [0, 0],
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'cache-busy');
  assert.match(r.message, /frpc 缓存装不进去/);
  assert.match(r.message, /EACCES/);
  assert.match(r.message, /安全软件|索引/);
  assert.doesNotMatch(r.message, /个源均失败/);
  assert.equal(calls.count, 1, '落盘失败不能换源重下');
  assert.equal(fs.readFileSync(path.join(staging, 'frpc'), 'utf8'), 'KEEP-VERIFIED-FRPC', '已校验的字节要留在暂存里');
}

test('换入缓存一直报 EACCES：报「缓存装不进去」的人话，不出现「N 个源均失败」也不重下', async () => {
  const { fakeFs } = installFailsOnMove(Infinity);
  const mutated = loadFrpcProvision(undefined, { 'node:fs': fakeFs });
  await cacheInstallAlwaysFails({ ensure: mutated.ensureFrpc });
});

test('变异：把换入缓存失败并回下载失败，这条守卫必须红', async () => {
  const { fakeFs } = installFailsOnMove(Infinity);
  const mutated = loadFrpcProvision((source) => source.replace(
    "return fail(error && error.code ? error.code : 'download-failed', error && error.message ? error.message : String(error));",
    "return fail('download-failed', error && error.message ? error.message : String(error));",
  ), { 'node:fs': fakeFs });
  await assert.rejects(cacheInstallAlwaysFails({ ensure: mutated.ensureFrpc }), assert.AssertionError);
});

test('网络失败仍按原语义换源重下：落盘分类没有吞掉源回退', async () => {
  const { root, asset, calls, fetchImpl } = installFixture('SOURCE-FALLBACK-FRPC');
  const firstFetch = fetchImpl;
  const r = await ensureFrpc({
    platformId: 'linux-x64', env: noPath, cacheRoot: root, asset,
    fetchImpl: async (url, init) => {
      if (calls.count === 0) {
        calls.count += 1;
        throw Object.assign(new Error('fetch failed'), { cause: new Error('connect ENOTFOUND') });
      }
      return firstFetch(url, init);
    },
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.source, 'downloaded');
  assert.equal(calls.count, 2, '首源网络失败要换第二条源重下');
  assert.equal(fs.readFileSync(r.path, 'utf8'), 'SOURCE-FALLBACK-FRPC');
});

test('版本变了：旧版本半截不被本次使用，成功后被清掉', async () => {
  const root = tempDir();
  const archive = makeTarGz([{ name: 'frp/frpc', content: 'VERSIONED-FRPC' }]);
  const asset = { file: 'x.tar.gz', archive: 'tar.gz', bin: 'frpc', sha256: sha256(archive) };
  const cut = Math.floor(archive.length / 2);
  let calls = 0;
  let range = 'sent';
  const fetchImpl = async (_url, init) => {
    calls += 1;
    if (calls === 1) {
      return {
        ok: true, status: 200,
        body: {
          async *[Symbol.asyncIterator]() {
            yield archive.subarray(0, cut);
            await new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('halt')), { once: true }));
          },
        },
      };
    }
    range = init.headers && init.headers.Range ? init.headers.Range : '';
    return { ok: true, status: 200, headers: { 'content-length': String(archive.length) }, arrayBuffer: async () => archive };
  };
  const r1 = await ensureFrpc({ platformId: 'linux-x64', env: noPath, cacheRoot: root, version: '0.0.1', asset, baseUrl: 'https://example.invalid/v', timeoutMs: 80, fetchImpl });
  assert.equal(r1.ok, false);
  assert.equal(fs.existsSync(path.join(root, '.partial', '0.0.1', 'linux-x64', '.download')), true);
  const r = await ensureFrpc({ platformId: 'linux-x64', env: noPath, cacheRoot: root, version: '0.0.2', asset, baseUrl: 'https://example.invalid/v', timeoutMs: 500, fetchImpl });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(range, '', '换版本不能复用旧半截');
  assert.equal(fs.readFileSync(r.path, 'utf8'), 'VERSIONED-FRPC');
  assert.equal(fs.existsSync(path.join(root, '.partial', '0.0.1')), false, '成功后清掉旧版本半截');
});

test('下载进度回传：已下载与总字节都来自本次响应', async () => {
  const root = tempDir();
  const archive = makeTarGz([{ name: 'frp/frpc', content: 'PROGRESS-FRPC' }]);
  const asset = { file: 'x.tar.gz', archive: 'tar.gz', bin: 'frpc', sha256: sha256(archive) };
  const seen = [];
  const r = await ensureFrpc({
    platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, baseUrl: 'https://example.invalid/v',
    fetchImpl: async () => ({ ok: true, status: 200, headers: { 'content-length': String(archive.length) }, arrayBuffer: async () => archive }),
    onProgress: (progress) => seen.push(progress),
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(seen.at(-1), { downloadedBytes: archive.length, totalBytes: archive.length });
});

// 2026-12-20：平台包没装上时先从 npm 镜像取同名包，国内默认路径不碰 GitHub。
test('平台包缺失：先从 npm 镜像取，取到就不再走 GitHub', async () => {
  const root = tempDir();
  const content = 'REGISTRY-FRPC';
  const archive = makeTarGz([{ name: 'package/frpc', content }]);
  const asset = { file: 'x.tar.gz', archive: 'tar.gz', bin: 'frpc', sha256: 'a'.repeat(64), binSha256: sha256(Buffer.from(content)) };
  const calls = [];
  const r = await ensureFrpc({
    platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, registry: true,
    fetchImpl: async (url) => { calls.push(url); return { ok: true, status: 200, arrayBuffer: async () => archive }; },
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.source, 'registry');
  assert.equal(fs.readFileSync(r.path, 'utf8'), content);
  assert.equal(calls.length, 1, '取到就不该再试 GitHub');
  assert.match(calls[0], /^https:\/\/registry\.npmmirror\.com\/dsh-mobile-frpc-linux-x64\//);
});

test('npm 镜像包字节不对：当没有，继续走 GitHub 源', async () => {
  const root = tempDir();
  const bad = makeTarGz([{ name: 'package/frpc', content: 'WRONG' }]);
  const good = makeTarGz([{ name: 'frp/frpc', content: 'GOOD' }]);
  const asset = { file: 'x.tar.gz', archive: 'tar.gz', bin: 'frpc', sha256: sha256(good), binSha256: sha256(Buffer.from('GOOD')) };
  const calls = [];
  const r = await ensureFrpc({
    platformId: 'linux-x64', env: noPath, cacheRoot: root, asset, registry: true,
    fetchImpl: async (url) => {
      calls.push(url);
      return url.includes('registry.npmmirror.com')
        ? { ok: true, status: 200, arrayBuffer: async () => bad }
        : { ok: true, status: 200, arrayBuffer: async () => good };
    },
  });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.source, 'downloaded');
  assert.equal(calls[0].includes('registry.npmmirror.com'), true, '先试镜像');
  assert.equal(fs.readFileSync(r.path, 'utf8'), 'GOOD');
});
