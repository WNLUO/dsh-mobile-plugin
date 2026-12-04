// 内置组件下载：流式落盘、边写边算哈希、按 Range 续传，空闲才计时。
// 2026-12-04：每个下载源各拿一份完整预算；数据到达就续时，慢但一直在动的大包能下完。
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
 *
 * 只依赖 Node 自带模块，不碰系统 tar/unzip；解包由调用方从落盘文件读。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');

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

/**
 * @returns {Promise<{ok:true,path:string,bytes:number,sha256:string}
 *   |{ok:false,code:string,message:string,partialBytes:number,timedOut:boolean}>}
 */
async function downloadAssetToFile({
  url,
  targetPath,
  fetchImpl,
  idleMs = 120_000,
  hardMs = 600_000,
  partialBytes = 0,
  expectedSha256 = '',
  describeError = fetchErrorMessage,
  setTimeoutImpl = setTimeout,
  clearTimeoutImpl = clearTimeout,
}) {
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') {
    return { ok: false, code: 'no-fetch', message: '当前环境没有可用的 fetch', partialBytes: 0, timedOut: false };
  }
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timedOut = false;
  let idleTimer = null;
  let hardTimer = null;
  const armIdle = () => {
    if (!controller) return;
    clearTimeoutImpl(idleTimer);
    idleTimer = setTimeoutImpl(() => { timedOut = true; controller.abort(); }, idleMs);
  };
  if (controller) {
    armIdle();
    hardTimer = setTimeoutImpl(() => { timedOut = true; controller.abort(); }, hardMs);
  }
  try {
    const resume = partialBytes > 0 && sizeOf(targetPath) === partialBytes;
    const init = controller ? { signal: controller.signal } : {};
    if (resume) init.headers = { Range: `bytes=${partialBytes}-` };
    const response = await doFetch(url, init);
    if (!response) throw new Error('无响应');
    const status = statusOf(response);
    let append = false;
    if (resume) {
      if (status === 206) {
        const range = headerOf(response.headers, 'content-range');
        const match = /^bytes\s+(\d+)-/.exec(range.trim());
        append = Boolean(match && Number(match[1]) === partialBytes);
      } else if (status === 200) {
        append = false; // 服务端忽略 Range：从头重写，不拼字节。
      } else {
        throw new Error(`HTTP ${status}`);
      }
    } else if (!(status >= 200 && status < 300)) {
      throw new Error(`HTTP ${status}`);
    }
    armIdle();
    const existing = append ? fs.readFileSync(targetPath) : Buffer.alloc(0);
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
          written += bytes.length;
          armIdle();
        }
      } else if (typeof response.arrayBuffer === 'function') {
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length) {
          fs.writeSync(fd, bytes);
          hash.update(bytes);
          written += bytes.length;
        }
      } else {
        throw new Error('响应既没有流也没有字节体');
      }
    } finally {
      try { fs.closeSync(fd); } catch { /* 句柄已关 */ }
    }
    if (timedOut) {
      return {
        ok: false,
        code: 'download-failed',
        message: `本源 ${Math.max(1, Math.round(idleMs / 1000))} 秒内没下完（本机时限，不是连不上）`,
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
    return { ok: true, path: targetPath, bytes: written, sha256: got };
  } catch (error) {
    return {
      ok: false,
      code: 'download-failed',
      message: timedOut
        ? `本源 ${Math.max(1, Math.round(idleMs / 1000))} 秒内没下完（本机时限，不是连不上）`
        : describeError(error),
      partialBytes: sizeOf(targetPath),
      timedOut,
    };
  } finally {
    clearTimeoutImpl(idleTimer);
    clearTimeoutImpl(hardTimer);
  }
}

module.exports = { downloadAssetToFile, fetchErrorMessage };
