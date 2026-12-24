// 2026-12-20：多镜像 + 断点续传 + 分片并发的整包下载，镜像与阿里云 CLI 共用。
// 2026-12-20：一个镜像返回网页/半截包时按大小与 sha512 当场否掉，换下一个源，不再一源卡到超时。
// 2026-12-21：反馈 6012 —— 下载请求改走本模块自带的 IPv4 优先传输，镜像跑在只通 IPv4 的机器上不再干等。
// 本次改动：反馈 7277:21880 —— sources 可逐项带 expectedSize，可变 latest 地址按 0 现场探测大小。
'use strict';

/**
 * 大文件下载：按顺序试多个镜像，每个镜像支持 Range 续传；超过阈值时开多路分片并发。
 *
 * 为什么不用系统 curl：curl 单连接、没有跨源续传，慢网下十分钟一到整包作废（镜像 150MB 的
 * 反馈基本都是这个形状）。这里用 Node fetch 自己管字节，断点留在盘上，换源也能接着下。
 *
 * 安全边界与既有 binary-download 一致：只接受调用方给的固定源；落盘先写暂存，校验不过当场删；
 * 服务端忽略 Range（回 200）时不拼接两份响应，直接整份重下。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { once } = require('node:events');
const { ipv4FirstFetch } = require('./ipv4-first-fetch.cjs');

const PROGRESS_INTERVAL_MS = 400;
const CHUNK_ATTEMPTS = 3;
const IDLE_TIMEOUT_MS = 120_000;
// 小于这个体积不值得开分片：多一路握手和拼接，收益不如单连接稳定。
const PARALLEL_THRESHOLD = 32 * 1024 * 1024;

/** 空闲计时：定时器 unref，别因为一次下载把进程钉住（测试里尤其明显）。 */
function idleSignal(ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('下载空闲超时')), ms);
  if (typeof timer.unref === 'function') timer.unref();
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

function sizeOf(file) {
  try { return fs.statSync(file).size; } catch { return 0; }
}

function removeQuietly(file) {
  try { fs.rmSync(file, { recursive: true, force: true }); } catch { /* 删不掉不影响主流程 */ }
}

function fetchError(error) {
  let cursor = error;
  for (let depth = 0; depth < 3 && cursor; depth += 1) {
    const message = typeof cursor.message === 'string' ? cursor.message.trim() : '';
    if (message && message.toLowerCase() !== 'fetch failed') return message;
    cursor = cursor.cause;
  }
  return error && error.message ? error.message : String(error);
}

/** 进度只用于页面展示，抛错不影响下载。 */
function reporter(onProgress) {
  if (typeof onProgress !== 'function') return () => {};
  let last = 0;
  let lastBytes = -1;
  return (downloadedBytes, totalBytes) => {
    const now = Date.now();
    if (now - last < PROGRESS_INTERVAL_MS && downloadedBytes !== totalBytes) return;
    if (downloadedBytes === lastBytes && downloadedBytes !== totalBytes) return;
    last = now;
    lastBytes = downloadedBytes;
    try { onProgress({ downloadedBytes, totalBytes }); } catch { /* 展示层的问题不打断下载 */ }
  };
}

/** 先要 1 个字节探总大小：只认 206 的 Content-Range 或 200 的 Content-Length。 */
async function probeSize(url, fetchImpl) {
  const timer = idleSignal(20_000);
  try {
    const res = await fetchImpl(url, { headers: { Range: 'bytes=0-0' }, signal: timer.signal });
    const range = res.headers.get('content-range') || '';
    const match = /^bytes\s+\d+-\d+\/(\d+)/.exec(range.trim());
    if (match) {
      res.body?.cancel?.().catch?.(() => {});
      return Number(match[1]) || 0;
    }
    const length = Number.parseInt(res.headers.get('content-length') || '', 10);
    res.body?.cancel?.().catch?.(() => {});
    return Number.isFinite(length) && length > 0 ? length : 0;
  } finally { timer.clear(); }
}

function chunkPaths(partPath, parts) {
  return Array.from({ length: parts }, (_, index) => `${partPath}.chunk-${index}`);
}

function metaPath(partPath) { return `${partPath}.meta.json`; }

/**
 * 分片下载：每个分片独立 Range、独立续传；镜像换源时只要总大小一致就沿用已下字节。
 * 返回 false 表示这个源不支持 Range（服务端回 200），调用方改用单连接整份下。
 */
async function downloadChunks(url, partPath, { size, parts, fetchImpl, onProgress }) {
  const meta = { size, parts };
  let saved = null;
  try { saved = JSON.parse(fs.readFileSync(metaPath(partPath), 'utf8')); } catch { /* 没下过 */ }
  if (!saved || saved.size !== size || saved.parts !== parts) {
    for (const file of chunkPaths(partPath, parts)) removeQuietly(file);
    fs.writeFileSync(metaPath(partPath), JSON.stringify(meta));
  }
  const paths = chunkPaths(partPath, parts);
  const chunkSize = Math.ceil(size / parts);
  const report = reporter(onProgress);
  const progress = () => report(paths.reduce((sum, file) => sum + Math.min(sizeOf(file), chunkSize), 0), size);

  const worker = async (index) => {
    const start = index * chunkSize;
    const end = Math.min(size, start + chunkSize) - 1;
    const expected = end - start + 1;
    const file = paths[index];
    // 分片文件比预期长说明上次写坏了：截回预期长度再续，别把多出来的字节拼进整包。
    if (sizeOf(file) > expected) {
      try { fs.truncateSync(file, expected); } catch { removeQuietly(file); }
    }
    let have = Math.min(sizeOf(file), expected);
    for (let attempt = 0; have < expected; attempt += 1) {
      if (attempt >= CHUNK_ATTEMPTS) throw new Error(`分片 ${index + 1}/${parts} 连续 ${CHUNK_ATTEMPTS} 次没下完`);
      const timer = idleSignal(IDLE_TIMEOUT_MS);
      try {
        const res = await fetchImpl(url, {
          headers: { Range: `bytes=${start + have}-${end}` },
          signal: timer.signal,
        });
        if (res.status === 200) {
          res.body?.cancel?.().catch?.(() => {});
          return false;
        }
        if (res.status !== 206 || !res.body) {
          res.body?.cancel?.().catch?.(() => {});
          throw new Error(`分片请求失败（HTTP ${res.status}）`);
        }
        const counter = new Transform({
          transform(chunk, _encoding, done) {
            have += chunk.length;
            progress();
            done(null, chunk);
          },
        });
        await pipeline(Readable.fromWeb(res.body), counter, fs.createWriteStream(file, { flags: 'a' }));
      } finally { timer.clear(); }
    }
    progress();
    return true;
  };

  const results = await Promise.all(paths.map((_, index) => worker(index)));
  return results.every(Boolean);
}

/** 单连接整份下载：支持从已下字节续传；服务端忽略 Range 时从头覆盖写。 */
async function downloadSingle(url, partPath, { size, fetchImpl, onProgress }) {
  let have = sizeOf(partPath);
  if (size > 0 && have > size) { removeQuietly(partPath); have = 0; }
  if (size > 0 && have === size) return;
  const headers = have > 0 ? { Range: `bytes=${have}-` } : {};
  const timer = idleSignal(IDLE_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { headers, signal: timer.signal });
    if (!res.ok) {
      res.body?.cancel?.().catch?.(() => {});
      throw new Error(`下载失败（HTTP ${res.status}）`);
    }
    const append = res.status === 206 && have > 0;
    const report = reporter(onProgress);
    let downloaded = append ? have : 0;
    if (!append) have = 0;
    const counter = new Transform({
      transform(chunk, _encoding, done) {
        downloaded += chunk.length;
        report(downloaded, size);
        done(null, chunk);
      },
    });
    await pipeline(Readable.fromWeb(res.body), counter, fs.createWriteStream(partPath, { flags: append ? 'a' : 'w' }));
  } finally { timer.clear(); }
}

function sha512(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha512');
    fs.createReadStream(file)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

/** 把各分片按序拼成整包，边拼边删分片；成功返回 true。 */
async function mergeChunks(partPath, size, parts) {
  const paths = chunkPaths(partPath, parts);
  const out = fs.createWriteStream(`${partPath}.merged`, { flags: 'w' });
  try {
    for (const file of paths) {
      for await (const chunk of fs.createReadStream(file)) {
        if (!out.write(chunk)) await once(out, 'drain');
      }
      removeQuietly(file);
    }
    out.end();
    await once(out, 'finish');
    if (size > 0 && sizeOf(`${partPath}.merged`) !== size) throw new Error('分片拼接后大小不对');
    fs.renameSync(`${partPath}.merged`, partPath);
    removeQuietly(metaPath(partPath));
    return true;
  } catch (error) {
    removeQuietly(`${partPath}.merged`);
    throw error;
  }
}

/**
 * 从一组镜像把文件下到 targetPath（先写 targetPath.part，校验通过再改名）。
 *
 * sources 顺序即优先级；每项可以是 URL 字符串，也可以是 { url, expectedSize }（0 表示现场探测）。
 * expectedSize 用来当场否掉返回网页/错误页的镜像（这类响应也常是 200）。
 * 全部源都失败时抛最后一个错误，并把每个源的失败拼进消息，方便页面直接显示换过哪些源。
 */
async function downloadFromSources({
  sources,
  targetPath,
  expectedSize = 0,
  expectedSha512 = '',
  fetchImpl = ipv4FirstFetch,
  onProgress = null,
  parallel = 0,
  label = '文件',
} = {}) {
  if (!Array.isArray(sources) || sources.length === 0) throw new Error(`${label}没有可用的下载源`);
  const part = `${targetPath}.part`;
  const errors = [];
  fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });

  for (const entry of sources) {
    const url = typeof entry === 'string' ? entry : entry.url;
    const sourceSize = typeof entry === 'string' ? expectedSize : (entry.expectedSize ?? expectedSize);
    try {
      let size = sourceSize;
      if (!size) {
        size = await probeSize(url, fetchImpl);
        if (!size) throw new Error('读不到文件大小');
      }
      const parts = parallel > 0 && size >= PARALLEL_THRESHOLD ? parallel : 0;
      if (parts) {
        const ok = await downloadChunks(url, part, { size, parts, fetchImpl, onProgress });
        if (ok) {
          await mergeChunks(part, size, parts);
        } else {
          removeQuietly(part);
          for (const file of chunkPaths(part, parts)) removeQuietly(file);
          removeQuietly(metaPath(part));
          await downloadSingle(url, part, { size, fetchImpl, onProgress });
        }
      } else {
        await downloadSingle(url, part, { size, fetchImpl, onProgress });
      }
      const finalSize = sizeOf(part);
      if (size > 0 && finalSize !== size) throw new Error(`下载大小不符：预期 ${size} 字节，实际 ${finalSize} 字节`);
      if (expectedSha512) {
        const digest = await sha512(part);
        if (digest !== expectedSha512) throw new Error('sha512 校验失败');
      }
      fs.renameSync(part, targetPath);
      return { ok: true, url, bytes: finalSize };
    } catch (error) {
      removeQuietly(part);
      errors.push(`${new URL(url).host}：${fetchError(error)}`);
    }
  }
  throw new Error(`${label}下载失败（已试 ${sources.length} 个源）：${errors.join('；')}`);
}

module.exports = { downloadFromSources, sha512, probeSize, sizeOf };
