// 内置组件下载：流式落盘、边写边算哈希、按 Range 续传，空闲才计时。
// 本次改动：把「校验过的暂存目录换进正式缓存」收成一份共享实现：落盘被安全软件/索引短暂占着时先短重试，
// 仍失败按 cache-busy / cache-install-failed 上报，由 frpc 与 cloudflared 各自给一句人话，不混进「源失败」。
// 2026-12-09：反馈 3113 —— 暂存按版本/平台固定并保留半截包，续传能跨 ensure 接上；回传已下载/总字节。
// 本次改动：硬上限触发时报真实等待时长，别再把硬上限说成空闲时限。
// 本次改动：可选把流式下载的字节一并带回内存（returnBuffer），调用方下载完直接用，不必再开一次盘。
// 2026-12-21：反馈 6012 —— 下载请求改走本模块自带的 IPv4 优先传输，GitHub 那条不因 IPv6 不通长时间挂着。
// 2026-12-28：反馈 8614:24871 —— 续传被 416 拒绝时先校验已有 .download，完整就直接用，不完整清掉后同源无 Range 重下一次。
'use strict';

/**
 * 把一份资产流式写到文件，边写边算 sha256。
 *
 * 为什么不再整包 arrayBuffer：frpc/cloudflared 有二三十 MB，旧实现把整包读进内存再校验，
 * 弱网下每源只有总预算的几分之一，慢一点的包永远下不完。现在：
 *   · 时限是**空闲**时限（每次收到数据就续时），另有一道硬上限防止慢速滴漏无限拖着；
 *   · 字节先进暂存文件并增量算哈希，最后仍用整包 sha256 兜底，坏字节绝不落进正式缓存；
 *   · 已有半截文件时先试 Range，服务端必须明确回 206 且 Content-Range 从断点开始才续写；
 *     回 200 或缺 Content-Range 就从头重写，绝不把两份响应拼成一个包。
 *   · 续传被 416 拒绝时，已有文件可能早已写完整（例如安全软件拦了落盘/读取）：先按
 *     expectedSha256（没有预期哈希时看 416 给出的总大小）校验，完整直接当成功；不完整就清掉，
 *     同一源不带 Range 从头重下一次，绝不把越界 Range 留给后面的源。
 *
 * 只依赖 Node 自带模块，不碰系统 tar/unzip；解包由调用方从落盘文件读。
 * 需要省掉下载后的二次读盘时传 returnBuffer：成功结果里带 buffer，不传不多占内存。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { ipv4FirstFetch } = require('./ipv4-first-fetch.cjs');

/** undici 把真正的 syscall 错塞在 cause 里，表层只有一句没信息的 fetch failed。 */
function fetchErrorMessage(error) {
  let cursor = error;
  let generic = '';
  for (let depth = 0; depth < 4 && cursor; depth += 1) {
    const message = typeof cursor.message === 'string' ? cursor.message.trim() : '';
    if (message && message.toLowerCase() !== 'fetch failed') return message;
    if (message) generic = message;
    cursor = cursor.cause;
  }
  return generic || (error && error.message ? error.message : String(error));
}

function statusOf(response) {
  const raw = response && response.status;
  return Number.isInteger(raw) && raw > 0 ? raw : 200;
}

function headerOf(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    try { return String(headers.get(name) || ''); } catch { return ''; }
  }
  const key = Object.keys(headers).find((item) => item.toLowerCase() === name.toLowerCase());
  return key ? String(headers[key] || '') : '';
}

function sizeOf(targetPath) {
  try { return fs.statSync(targetPath).size; } catch { return 0; }
}

/** 本次响应对应的资产总字节：206 只看 Content-Range 的总量，缺了就不猜。 */
function totalBytesOf(headers, status, contentRange) {
  if (status === 206) {
    const match = /^bytes\s+\d+-\d+\/(\d+)/.exec(String(contentRange || '').trim());
    return match ? Number(match[1]) || 0 : 0;
  }
  const length = Number.parseInt(headerOf(headers, 'content-length'), 10);
  return Number.isFinite(length) && length > 0 ? length : 0;
}

/** 某个版本 + 平台的固定暂存目录：跨 ensure 复用，半截包才能接上。 */
function partialDirOf(root, version, platform) {
  return path.join(root, '.partial', version, platform);
}

/**
 * 准备暂存目录：资产（文件名 + sha256）变了就丢弃旧半截，绝不把它当本次的。
 * 返回 `partialBytes` 供底层发 Range；`.meta` 留在盘上，失败后下次还能认出这是哪份资产。
 */
function preparePartial(dir, identity) {
  fs.mkdirSync(dir, { recursive: true });
  const partial = path.join(dir, '.download');
  const metaPath = path.join(dir, '.meta');
  let same = false;
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    same = Boolean(meta && meta.identity === identity);
  } catch { same = false; }
  if (!same) {
    try { fs.rmSync(partial, { force: true }); } catch { /* 旧半截不属于本次资产 */ }
  }
  fs.writeFileSync(metaPath, JSON.stringify({ identity }));
  return { partial, partialBytes: same ? sizeOf(partial) : 0 };
}

/** 安装成功后清掉不属于当前版本/平台的旧暂存；失败不影响主流程。 */
function prunePartials(root, version, platform) {
  const dir = path.join(root, '.partial');
  let names;
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    const target = path.join(dir, name);
    if (name === version) {
      let platforms;
      try { platforms = fs.readdirSync(target); } catch { continue; }
      for (const item of platforms) {
        if (item === platform) continue;
        try { fs.rmSync(path.join(target, item), { recursive: true, force: true }); } catch { /* 占着就下次再清 */ }
      }
      try { fs.rmdirSync(target); } catch { /* 当前平台还在下或目录非空 */ }
      continue;
    }
    if (!/^\d+\.\d+\.\d+/.test(name)) continue;
    try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* 占着就下次再清 */ }
  }
  try { fs.rmdirSync(dir); } catch { /* 还有别的批次在用 */ }
}

/**
 * 416 时检查已有 .download 是否已是一份完整资产。
 * 有 expectedSha256 就以哈希为准；没有时才退回 416 响应里 Content-Range 的总大小。
 * 读到的字节留着给 returnBuffer 复用，别为了校验和返回再读一遍盘。
 */
function completePartialOf(targetPath, expectedSha256, contentRange) {
  let data;
  try {
    const stat = fs.statSync(targetPath);
    if (!stat.isFile() || stat.size <= 0) return null;
    data = fs.readFileSync(targetPath);
  } catch { return null; }
  const got = crypto.createHash('sha256').update(data).digest('hex');
  if (expectedSha256) {
    if (got !== expectedSha256) return null;
  } else {
    const match = /^bytes\s+\*\/(\d+)/.exec(String(contentRange || '').trim());
    const total = match ? Number(match[1]) : 0;
    if (!(total > 0) || data.length !== total) return null;
  }
  return { bytes: data.length, sha256: got, data };
}

/**
 * @returns {Promise<{ok:true,path:string,bytes:number,sha256:string}
 *   |{ok:false,code:string,message:string,partialBytes:number,timedOut:boolean}>}
 */
async function downloadAssetToFile({
  url,
  targetPath,
  fetchImpl,
  returnBuffer = false,
  idleMs = 120_000,
  hardMs = 600_000,
  partialBytes = 0,
  expectedSha256 = '',
  describeError = fetchErrorMessage,
  onProgress = null,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
}) {
  const doFetch = fetchImpl || ipv4FirstFetch;
  if (typeof doFetch !== 'function') {
    return { ok: false, code: 'no-fetch', message: '当前环境没有可用的 fetch', partialBytes: 0, timedOut: false };
  }
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timedOut = false;
  let timeoutKind = '';
  let idleTimer = null;
  let hardTimer = null;
  let totalBytes = 0;
  // 进度只给面板看，回调出错不能打断下载。
  const report = (downloadedBytes, total) => {
    if (typeof onProgress !== 'function') return;
    try { onProgress({ downloadedBytes, totalBytes: total }); } catch { /* 面板不该影响下载 */ }
  };
  // 只有调用方明确要字节时才攒内存，其它资产（frpc/cloudflared）保持原来的零额外占用。
  const parts = returnBuffer ? [] : null;
  const armIdle = () => {
    if (!controller) return;
    clearTimeoutImpl(idleTimer);
    idleTimer = setTimeoutImpl(() => { timedOut = true; timeoutKind = 'idle'; controller.abort(); }, idleMs);
  };
  if (controller) {
    armIdle();
    hardTimer = setTimeoutImpl(() => { timedOut = true; timeoutKind = 'hard'; controller.abort(); }, hardMs);
  }
  // 两个分支共用一个文案：空闲超时报 idleMs，硬上限报 hardMs，别让慢链路排查按错的时长找原因。
  const timeoutMessage = () => (timeoutKind === 'hard'
    ? `本源 ${Math.max(1, Math.round(hardMs / 1000))} 秒内没下完（本机硬上限，不是连不上）`
    : `本源 ${Math.max(1, Math.round(idleMs / 1000))} 秒内没下完（本机时限，不是连不上）`);
  try {
    let resumeBytes = partialBytes;
    let response = null;
    let status = 0;
    let append = false;
    // 最多两次：正常一次；416 校验出暂存不完整时，同源无 Range 重下一次。
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const resume = resumeBytes > 0 && sizeOf(targetPath) === resumeBytes;
      const init = controller ? { signal: controller.signal } : {};
      if (resume) init.headers = { Range: `bytes=${resumeBytes}-` };
      response = await doFetch(url, init);
      if (!response) throw new Error('无响应');
      status = statusOf(response);
      append = false;
      if (resume) {
        if (status === 206) {
          const range = headerOf(response.headers, 'content-range');
          const match = /^bytes\s+(\d+)-/.exec(range.trim());
          append = Boolean(match && Number(match[1]) === partialBytes);
        } else if (status === 200) {
          append = false; // 服务端忽略 Range：从头重写，不拼字节。
        } else if (status === 416) {
          response.body?.cancel?.().catch?.(() => {});
          const complete = completePartialOf(targetPath, expectedSha256, headerOf(response.headers, 'content-range'));
          if (complete) {
            report(complete.bytes, complete.bytes);
            return {
              ok: true, path: targetPath, bytes: complete.bytes, sha256: complete.sha256,
              ...(returnBuffer ? { buffer: complete.data } : {}),
            };
          }
          // 暂存不是完整资产：清掉它，同一源不带 Range 从头重下一次，别把越界 Range 带下去。
          try { fs.rmSync(targetPath, { force: true }); } catch { /* 重试会整体重写 */ }
          resumeBytes = 0;
          continue;
        } else {
          response.body?.cancel?.().catch?.(() => {});
          throw new Error(`HTTP ${status}`);
        }
      } else if (!(status >= 200 && status < 300)) {
        response.body?.cancel?.().catch?.(() => {});
        throw new Error(`HTTP ${status}`);
      }
      break;
    }
    totalBytes = totalBytesOf(response.headers, status, headerOf(response.headers, 'content-range'));
    report(append ? partialBytes : 0, totalBytes);
    armIdle();
    const existing = append ? fs.readFileSync(targetPath) : Buffer.alloc(0);
    if (parts && append) parts.push(existing);
    const hash = crypto.createHash('sha256');
    if (append) hash.update(existing);
    let written = existing.length;
    const fd = fs.openSync(targetPath, append ? 'a' : 'w');
    try {
      const body = response.body;
      if (body && typeof body[Symbol.asyncIterator] === 'function') {
        for await (const chunk of body) {
          if (timedOut) break;
          const bytes = Buffer.from(chunk);
          if (!bytes.length) continue;
          fs.writeSync(fd, bytes);
          hash.update(bytes);
          if (parts) parts.push(bytes);
          written += bytes.length;
          report(written, totalBytes);
          armIdle();
        }
      } else if (typeof response.arrayBuffer === 'function') {
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length) {
          fs.writeSync(fd, bytes);
          hash.update(bytes);
          if (parts) parts.push(bytes);
          written += bytes.length;
          report(written, totalBytes);
        }
      } else {
        throw new Error('响应既没有流也没有字节体');
      }
    } finally {
      try { fs.closeSync(fd); } catch { /* 句柄已关 */ }
    }
    if (timedOut) {
      report(written, totalBytes);
      return {
        ok: false,
        code: 'download-failed',
        message: timeoutMessage(),
        partialBytes: written,
        timedOut: true,
      };
    }
    const got = hash.digest('hex');
    if (expectedSha256 && got !== expectedSha256) {
      try { fs.rmSync(targetPath, { force: true }); } catch { /* 半截坏字节也不留 */ }
      return {
        ok: false,
        code: 'checksum',
        message: `下载内容的 sha256 与预期不一致（预期 ${expectedSha256}，实际 ${got}）`,
        partialBytes: 0,
        timedOut: false,
      };
    }
    return { ok: true, path: targetPath, bytes: written, sha256: got, ...(parts ? { buffer: Buffer.concat(parts) } : {}) };
  } catch (error) {
    report(sizeOf(targetPath), totalBytes);
    return {
      ok: false,
      code: 'download-failed',
      message: timedOut ? timeoutMessage() : describeError(error),
      partialBytes: sizeOf(targetPath),
      timedOut,
    };
  } finally {
    clearTimeoutImpl(idleTimer);
    clearTimeoutImpl(hardTimer);
  }
}

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** 换缓存目录时「目标被占用」这类系统码：Windows 上安全软件、文件索引会短占刚写出的文件。 */
const BUSY_FS_CODES = ['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY', 'EEXIST', 'EXDEV'];

/** 先等一会儿再试：安全软件扫完一份可执行文件通常几百毫秒就放行。 */
const CACHE_RETRY_DELAYS_MS = [150, 400];

/** 把目录换成目标目录；同盘 rename，跨盘退回复制再删（与 OTA 那条同一套兜底）。 */
function moveDir(src, dst, fsImpl) {
  try {
    fsImpl.renameSync(src, dst);
    return;
  } catch (error) {
    const code = error && error.code;
    if (!['EXDEV', 'EPERM', 'EACCES', 'ENOTEMPTY', 'EEXIST'].includes(code)) throw error;
  }
  fsImpl.rmSync(dst, { recursive: true, force: true });
  fsImpl.cpSync(src, dst, { recursive: true });
  fsImpl.rmSync(src, { recursive: true, force: true });
}

/**
 * 把下好并校验过的暂存目录整目录换到正式缓存目录。
 *
 * 这一步失败和下载源没关系：换几条镜像都是同一个本地目录。落盘被安全软件/索引短暂占着时
 * 先短重试几次；仍不行就带 `cache-busy` / `cache-install-failed` 往上抛，由调用方一句人话交代，
 * 不进「N 个源均失败」那张清单，也不丢掉暂存里已校验的字节。
 *
 * @param {object} [options]
 * @param {string} [options.label] 组件名，给文案用（frpc / cloudflared）。
 * @param {string} [options.verb] 「换不上」还是「装不进去」。
 * @param {string} [options.busyHint] 目标被占用时给出的下一步。
 * @param {string} [options.failedHint] 其它落盘错误时给出的下一步。
 * @param {number[]} [options.retryDelaysMs] 重试间隔，测试里传 [] / [0, 0] 免得真等。
 * @param {object} [options.fsImpl] 测试注入的文件系统。
 */
async function replaceCacheDir(staging, dir, options = {}) {
  const fsImpl = options.fsImpl || fs;
  const label = options.label || '组件';
  const verb = options.verb || '换不上';
  const busyHint = options.busyHint || '稍后重试';
  const failedHint = options.failedHint || '检查磁盘空间和目录权限后重试';
  const retryDelaysMs = Array.isArray(options.retryDelaysMs) ? options.retryDelaysMs : CACHE_RETRY_DELAYS_MS;
  // 下载标记只说明暂存里是哪份资产，不能跟着搬进正式缓存。
  try { fsImpl.rmSync(path.join(staging, '.meta'), { force: true }); } catch { /* 没有就算了 */ }
  let lastError = null;
  let attempts = 0;
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt += 1) {
    attempts += 1;
    try {
      fsImpl.rmSync(dir, { recursive: true, force: true });
      fsImpl.mkdirSync(path.dirname(dir), { recursive: true });
      moveDir(staging, dir, fsImpl);
      return;
    } catch (error) {
      lastError = error;
      // 只重试「被占用」这种短占：磁盘满、权限根本不对，再等也没用，直接报人话。
      const code = (error && error.code) || '';
      if (BUSY_FS_CODES.includes(code) && attempt < retryDelaysMs.length) {
        const delay = Number(retryDelaysMs[attempt]);
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      } else {
        break;
      }
    }
  }
  const code = (lastError && lastError.code) || '';
  const retried = attempts > 1 ? `，已短重试 ${attempts - 1} 次` : '';
  if (BUSY_FS_CODES.includes(code)) {
    throw codedError('cache-busy', `${label} 缓存${verb}（${code}${retried}）：${busyHint}`);
  }
  const detail = lastError && lastError.message ? lastError.message : String(lastError);
  throw codedError('cache-install-failed', `${label} 缓存${verb}（${detail}${retried}）：${failedHint}`);
}

module.exports = {
  downloadAssetToFile,
  fetchErrorMessage,
  partialDirOf,
  preparePartial,
  prunePartials,
  replaceCacheDir,
};
