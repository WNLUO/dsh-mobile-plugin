// 2026-12-24：正文裸盘符链接的 URL 编码与 #L 行号锚先在归一里剥掉，再走原放行判定。
// 2026-12-25：收件目录按会话分桶，只放行本会话那份；别的会话/工作区的附件不再串进来。
// 2026-12-23：收件目录按日期放行，另一台设备发上来的附件也取得到（不拓宽到整个收件根）。
// 2026-12-18：正文链接的 file:// 来源路径先归一成本机路径，再走原白名单。
// 2026-12-16：取过字节的路径让交付统计失效，避免卡片停在旧 size/mtime。
// 约束会话文件读取权限与有界字节段，声明历史扫描随客户端断开取消。
'use strict';

/**
 * 2026-12-25：收件目录按会话分桶放行（跨设备同会话的附件要能取回、视频要能边下边播）。
 * 交付文件的字节（POST /api/mobile/v1/session/file）。
 *
 * 轮尾「交付文件」卡在桌面点一下就打开；手机没有那条路，App 必须先取回字节。
 *
 * 三条边界：放行面 = 本会话工作区里的文件 ∪ 本会话 present 声明过的路径 ∪ 本会话的收件桶
 * （`$DSH_HOME/mobile-inbox/<会话>`，转发上来的附件）—— 前者判「解析后的落点是否在 cwd 之下」（再对
 * `realpath` 判一次堵软链），`../x` 落在外面就退回白名单，不在声明里 403；
 * 后者是字符串全等的显式声明，用于工作区之外的文件。放开工作区不等于能读任意文件。相对路径按
 * 会话工作区解析，没有 cwd 的会话只能走 present 白名单。流式回写，不在插件进程里缓冲。
 *
 * 请求体可带 `offset`（按 64KiB 对齐）与 `length`（最多 2MiB），省略长度取到尾；响应那一半在
 * `sendFileBytes` 里，`/session/file` 与 `/file/read` 共用。两种失败分开：都不认 403，认了但没了 404。
 *
 * 放行判定与按块加密都在这一个文件，只导出**一份**：产出清单 stat / 打包用同一个
 * `createSessionFileScope`，加密流用同一个 `writeEncryptedStream`；抄第二份就是给能力面扩大留后门。
 */

const fs = require('node:fs');
const { stat, realpath } = require('node:fs/promises');
const path = require('node:path');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { sendJson, readJsonBody } = require('../shared/http-util');
const { FILE_CHUNK_BYTES, E2EE_CHUNKS_TYPE, pipeEncrypted } = require('../shared/e2ee-chunks.js');
const { unwrap } = require('./envelope.js');
const { callSessions } = require('./rpc.js');
const { requestSignal } = require('../shared/fresh-request');
const { cwdOf } = require('./session-cwd.js');
const { presentedPathsOf } = require('./history-derive.js');
const { inboxSessionDir } = require('./allowed-zone.js');
const { forgetPresentedFileStatsForPath } = require('./session-cache.js');

/** 单文件上限：手机内存与中转链路都不适合再大的东西（超出如实报 413）。 */
const SESSION_FILE_MAX_BYTES = 512 * 1024 * 1024;

/**
 * 找声明时读的历史窗口。宿主 history 按**消息条数**取尾页；交付声明挂在消息上，
 * 所以窗口要盖得住「用户还能滚到的那几屏」。取不到更早的声明就回 403，让 App 说清。
 */
const PRESENTED_WINDOW_MESSAGES = 600;

/** 扩展名 → 内容类型：App 用不到全部，但 `<video>` / `<img>` 这类要看它。 */
const MEDIA_TYPES = Object.freeze({
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', flac: 'audio/flac',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', heic: 'image/heic', bmp: 'image/bmp', svg: 'image/svg+xml',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip', gz: 'application/gzip', tar: 'application/x-tar',
  json: 'application/json', csv: 'text/csv', html: 'text/html', htm: 'text/html',
});

const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'log', 'json', 'csv', 'tsv', 'html', 'htm', 'css',
  'js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'py', 'rb', 'go', 'rs', 'java', 'kt',
  'swift', 'c', 'h', 'cpp', 'sh', 'bash', 'zsh', 'yml', 'yaml', 'toml', 'ini',
  'conf', 'sql', 'xml', 'svg', 'patch', 'diff',
]);

/** 取扩展名（小写、不含点）；没有扩展名回空串。 */
function extensionOf(filePath) {
  const dot = filePath.lastIndexOf('.');
  if (dot <= 0 || dot === filePath.length - 1) return '';
  return filePath.slice(dot + 1).toLowerCase();
}

/** 回给响应的内容类型：认得出的按表，认不出的按扩展名落 text/* 或 octet-stream。 */
function mediaTypeOf(filePath) {
  const ext = extensionOf(filePath);
  if (MEDIA_TYPES[ext]) return MEDIA_TYPES[ext];
  if (TEXT_EXTENSIONS.has(ext)) {
    // json / csv / html 在表里已经定死了，走到这里的是其余纯文本。
    return 'text/plain; charset=utf-8';
  }
  return 'application/octet-stream';
}

/**
 * content-disposition 的文件名：头里只能放 ASCII，中文名按 RFC 5987 的 `filename*`
 * 另给一份。App 侧并不读它（卡片上本来就有文件名），留着是为了别人抓包时能认出是哪份。
 */
function dispositionOf(name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** 一条会话里 present 声明过的全部路径（历史窗口内）。 */
async function declaredPathsOf(ctx, sessionId, signal) {
  const { value, error } = unwrap(await callSessions(ctx, 'history', {
    sessionId,
    maxMessages: PRESENTED_WINDOW_MESSAGES,
  }, 'mobile', signal));
  if (error) throw Object.assign(new Error(error.message || '读会话历史失败'), { code: error.code });
  return presentedPathsOf((value && value.events) || []);
}

/** 当前平台该用的 path 实现：win32 认盘符与反斜杠，其余保持本机 POSIX 语义。 */
function pathForPlatform(platform = process.platform) {
  return platform === 'win32' ? path.win32 : path;
}

/**
 * 把调用方给的「来源路径」归一成本机路径。
 *
 * 正文里的文件链接是 URL 写法（`file:///E:/Documents/…%20…docx`、裸盘符 `E:/…%20…docx#L10-L20`）。
 * 原样交给后面的判定会踩坑：`path.isAbsolute('file:///…')` 为 false，被当成相对路径拼到会话
 * 工作区下（字面落在工作区里、白名单放行，stat 却 ENOENT → 404）；`/E:/…` 在 win32 上又带着一个
 * 多余的前导斜杠；裸盘符的 `%20` 与编辑器行号锚 `#L10-L20` 会让落点字面落在工作区外（403）或
 * 解码之后 stat ENOENT（404）。这里做三件事：剥掉末尾仅编辑器行号锚（普通 `#` 保留）；把
 * `file://` 与裸盘符这两种 URL 形态解码一次；win32 上摘掉盘符前的那个 `/`。解码失败（非法
 * 百分号）退回原串，不抛。
 *
 * 归一不参与放行：白名单判定仍在 `resolve` 里，归一后落在工作区外照样 403。
 */
const EDITOR_LINE_ANCHOR = /#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i;
const BARE_DRIVE_URL = /^\/?[A-Za-z]:[\\/]/;

function normalizeRequestedPath(requested, platform = process.platform) {
  if (typeof requested !== 'string') return requested;
  let local = requested.replace(EDITOR_LINE_ANCHOR, '');
  if (local.startsWith('file://') || BARE_DRIVE_URL.test(local)) {
    try {
      local = decodeURIComponent(local.startsWith('file://') ? local.slice('file://'.length) : local);
    } catch {
      return requested;
    }
  }
  if (platform === 'win32' && /^\/[A-Za-z]:[\\/]/.test(local)) local = local.slice(1);
  return local;
}

/**
 * 落点在不在工作区里。
 *
 * `path.relative` 出来是空的（就是 cwd 本身）或者以 `..` 开头（爬出去了）都算不在，
 * 这样 `../x`、`a/../../x` 这些写法一并挡住 —— 判的是**解析后的真实落点**，不是输入字符串，
 * 所以「看起来没写过 ..」最终指到外面的路径同样过不去。
 */
function isInsideWorkspace(cwd, target, paths = pathForPlatform()) {
  if (!cwd) return false;
  const rel = paths.relative(paths.resolve(cwd), target);
  return rel !== '' && !rel.startsWith('..') && !paths.isAbsolute(rel);
}

/**
 * 落点的物理位置在不在工作区里（`isInsideWorkspace` 的 realpath 版）。
 *
 * 字符串判定只是第一道：工作区里的软链目录字面上在工作区里，realpath 之后可能指到区外。
 * 所以 `realpath(cwd)` 当根、`realpath(target)` 当落点再判一次，与写侧 `file-ops.js` 的
 * `preparePath` 同一条判据。`target` 还不存在（正文里点了一个刚被挪走的文件）时 realpath
 * 会失败 —— 这时按字符串判定放行，交给后面的 `stat` 回 404。
 */
async function isPhysicallyInsideWorkspace(cwd, target, paths = pathForPlatform()) {
  if (!cwd || !isInsideWorkspace(cwd, target, paths)) return false;
  const realRoot = await realpath(paths.resolve(cwd)).catch(() => null);
  // 工作区根不在盘上：交给后面的 stat 报 404，不在这里改判成越界。
  if (!realRoot) return true;
  const realTarget = await realpath(target).catch(() => null);
  if (!realTarget) return true;
  return isInsideWorkspace(realRoot, realTarget, paths);
}

/**
 * 本会话在收件目录里的专属桶：跨设备同会话发上来的文件与本机转发的走同一条放行面。
 *
 * 消息正文里的 `@/…/mobile-inbox/<会话>/x.mp4` 指的就是它 —— 不认这一档，另一台设备发的
 * 视频在手机上就只有一串文件名、没有画面（点开也 403）。判的是 realpath 之后的物理落点，
 * 收件桶里的软链指到区外照样不认；别的会话的桶一律不认。
 */
async function isInsideMobileInbox(target, sessionId) {
  const dir = inboxSessionDir(sessionId);
  if (!dir || !isInsideWorkspace(dir, target)) return false;
  const realTarget = await realpath(target).catch(() => null);
  if (!realTarget) return false;
  // 收件目录这一档要按物理落点判：会话桶里的软链指到区外照样不认。
  const realRoot = await realpath(dir).catch(() => null);
  return Boolean(realRoot && isInsideWorkspace(realRoot, realTarget));
}

/**
 * 一条会话的放行面：工作区目录（相对路径的解析基准）+ 历史窗口内的声明集合 + 手机收件目录。
 *
 * 抽成「作用域」而不是一个布尔函数，是因为 stat 与打包都要对**一长串**路径做同一个判定：
 * 每条都重新读一遍历史等于把 200 次判定变成 200 次宿主 RPC。这里两个值都按需取、只取一次。
 *
 * 这是 `/session/file`、产出清单的 stat 与打包三条路**唯一**的放行判定 —— 手机上能 stat 的
 * 路径必须与本来就能下载的完全重合，抄第二份就是给「能力面悄悄扩大」留后门。
 */
function createSessionFileScope(ctx, sessionId, signal) {
  let cwdPromise = null;
  let declaredPromise = null;
  const cwd = () => {
    if (!cwdPromise) cwdPromise = cwdOf(ctx, sessionId);
    return cwdPromise;
  };
  // 只有「工作区那一侧不认」时才读历史：正文里点的链接不该为了一次判定去拉整窗历史。
  const declared = () => {
    if (!declaredPromise) declaredPromise = declaredPathsOf(ctx, sessionId, signal);
    return declaredPromise;
  };

  /**
   * 判一条路径认不认。
   *
   * 回 `{ ok:true, target }` 或 `{ ok:false, status, code, message }`；历史读不出来时**抛**
   * （调用方决定怎么报：`/session/file` 回 502，清单那两条把这一条当 denied 跳过）。
   *
   * @param {string} requested 调用方给的原始字符串
   */
  async function resolve(requested) {
    // 先把落点算出来：工作区那一侧判的是**解析后的真实路径**，不是输入字符串。
    // 正文链接的 `file:///…` 在这里先归一成本机路径，再走下面同一套判定。
    const requestedPath = normalizeRequestedPath(requested);
    const paths = pathForPlatform();
    const root = await cwd();
    let target = paths.isAbsolute(requestedPath) ? paths.resolve(requestedPath) : '';
    if (!target && root) target = paths.resolve(root, requestedPath);

    // 工作区里的文件直接放行，一次历史都不读 —— 这是正文里点的链接走的那条路。
    // 判的是 realpath 之后的物理落点：工作区里的软链可能指到区外，光比字符串挡不住。
    if (target && await isPhysicallyInsideWorkspace(root, target, paths)) return { ok: true, target };
    // 本会话的附件落在收件目录的会话桶里，不在工作区：这一档也放行（见 `isInsideMobileInbox`）。
    if (target && await isInsideMobileInbox(target, sessionId)) return { ok: true, target };

    // 工作区之外只剩交付声明这一条口子（绝对路径、或 cwd 变了的老会话）。
    const declaredSet = await declared();
    // 声明是按原字符串比的；归一只多认「同一条声明的 URL 写法」，不放宽到任意绝对路径。
    if (!declaredSet.has(requested) && !declaredSet.has(requestedPath)) {
      return {
        ok: false,
        status: 403,
        code: 'outside-workspace',
        message: '这个路径不在本会话的工作区里，手机上打不开',
      };
    }
    if (!target) {
      return {
        ok: false,
        status: 409,
        code: 'no-cwd',
        message: '这条会话没有工作区目录，没法解析相对路径',
      };
    }
    return { ok: true, target };
  }

  return { cwd, resolve };
}

/**
 * 两条取文件路由共用的响应实现：明文 / 分块信封、整份 / 从 `offset` 起读都在这里分岔。
 *
 * **为什么只有这一份**：`/session/file` 与 `/file/read` 给同一个文件必须给出同一组头、同一种块
 * 形状、同一个起始序号口径；抄第二份漂了不会有报错，只会换来「手机上文件打不开」。
 *
 * `offset` 口径见 `docs/streaming-media.md` §1：缺省 0、必须是 `CHUNK` 的整数倍；越界回 bad-range
 * （明文 416、加密档 400）；`offset === size` 合法，回空尾块。
 */
async function sendFileBytes(req, res, { target, size, header, rawOffset, rawLength }) {
  const hasOffset = rawOffset !== undefined && rawOffset !== null;
  const offset = hasOffset ? rawOffset : 0;
  // 对齐是客户端的责任，这一层只如实拒收：不对齐的段起点在块边界上落不下来，硬读会让
  // 第 n 块的 AAD 序号与字节位置对不上。
  if (!Number.isSafeInteger(offset) || offset < 0 || offset % FILE_CHUNK_BYTES !== 0) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-offset', message: '偏移没有对齐' } });
  }

  const opened = req && req.__dshE2ee;
  const encrypted = Boolean(opened && opened.keys && opened.req);
  // 越界：加密档按契约回 400，明文档按 HTTP 的规矩回 416，体是同一份 JSON。
  if (offset > size) {
    return sendJson(res, encrypted ? 400 : 416, {
      ok: false,
      error: { code: 'bad-range', message: '偏移超过了文件大小' },
    });
  }

  const hasLength = rawLength !== undefined;
  if (hasLength && (!Number.isSafeInteger(rawLength) || rawLength <= 0 || rawLength > 2 * 1024 * 1024)) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-length', message: '段长度必须是正整数且不超过 2MiB' } });
  }
  const length = hasLength ? Math.min(rawLength, size - offset) : size - offset;
  if (offset + length < size && length % FILE_CHUNK_BYTES !== 0) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-length', message: '非尾段的结束位置没有对齐' } });
  }
  const rangeHeader = {
    'x-dsh-range-start': String(offset),
    'x-dsh-range-length': String(length),
    'x-dsh-file-size': String(size),
  };

  if (encrypted) {
    res.writeHead(200, {
      ...header,
      ...rangeHeader,
      'content-type': E2EE_CHUNKS_TYPE,
      // **给长度，不发分块**（2026-10-30）：加密后这份响应有多长是算得出来的（见
      // `encryptedLengthOf`），而不给长度的代价很具体 —— 客户端只能「流到哪儿算哪儿」地判
      // 收没收完，Android 那个原生下载器更是按「实收字节数 == content-length」判，
      // 分块响应在它那儿一律判成 `Download interrupted.`，手机上就是「点开文件说网络断了」。
      // 长度顺带还是这份分块信封自己的完整性凭据：被截断的字节数一定对不上。
      'content-length': String(encryptedLengthOf(length)),
      'x-dsh-proto': '2',
      // 真实类型单独给：App 解密之后要拿它决定怎么预览。
      'x-dsh-content-type': header['content-type'],
    });
    await writeEncryptedFile(req, res, target, opened, offset, length);
    return;
  }

  // 明文：没给范围时仍回 200 全量；给了 offset 或 length 就按实际段长回 206。
  if (!hasOffset && !hasLength) {
    res.writeHead(200, { ...header, ...rangeHeader, 'content-length': String(size) });
    if (size === 0) return res.end();
    await pipePlain(target, res, 0, size);
    return;
  }

  // `offset === size`：已经到尾巴了，回 206 + 空体加 `bytes */size`，客户端据此确认
  // 「到这里就是头」—— 这不是 416，416 留给越界。
  if (offset === size) {
    res.writeHead(206, {
      ...header,
      ...rangeHeader,
      'content-range': `bytes */${size}`,
      'content-length': '0',
    });
    return res.end();
  }

  res.writeHead(206, {
    ...header,
    ...rangeHeader,
    'content-range': `bytes ${offset}-${offset + length - 1}/${size}`,
    'content-length': String(length),
  });
  await pipePlain(target, res, offset, length);
}

/**
 * 明文档的字节流：从 `offset` 起读 `length` 字节写进 `res`。
 *
 * 只吃长度确定的区间，失败时只能断开（头已经发出去了，改不了状态码）。
 */
async function pipePlain(target, res, offset, length) {
  const stream = fs.createReadStream(target, { start: offset, end: offset + length - 1 });
  res.on('close', () => stream.destroy());
  try {
    await pipeline(stream, res);
  } catch {
    // 已经写出去了一部分，只能断开让对端按截断处理（与会话日志导出一致）。
    try { res.destroy(); } catch { /* 连接已关闭 */ }
  }
}

/**
 * POST { sessionId, path, offset?, length? } → 该文件范围的原始字节。
 *
 * @param {object} ctx 插件上下文
 * @param {object} req node:http IncomingMessage
 * @param {object} res node:http ServerResponse
 */
async function handleSessionFile(ctx, req, res) {
  const body = await readJsonBody(req);
  const sessionId = body && typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
  const declared = body && typeof body.path === 'string' ? body.path : '';
  if (!sessionId || !declared) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要 { sessionId, path }' } });
  }

  const signal = requestSignal(res);
  const scope = createSessionFileScope(ctx, sessionId, signal);
  let decided;
  try {
    decided = await scope.resolve(declared);
    if (signal.aborted) return;
  } catch (error) {
    if (signal.aborted) return;
    return sendJson(res, 502, {
      ok: false,
      error: { code: 'history-failed', message: String((error && error.message) || error) },
    });
  }
  if (!decided.ok) {
    return sendJson(res, decided.status, { ok: false, error: { code: decided.code, message: decided.message } });
  }
  const target = decided.target;

  let info;
  try {
    info = await stat(target);
  } catch {
    return sendJson(res, 404, { ok: false, error: { code: 'missing', message: '文件已经不在这台电脑上了' } });
  }
  if (!info.isFile()) {
    return sendJson(res, 400, { ok: false, error: { code: 'not-a-file', message: '这条路径不是一个文件' } });
  }
  // 这里不再按总长拒收：响应是流出去的（明文 `pipePlain`、加密 `pipeEncrypted`），不吃插件
  // 内存；App 那边边下边存 / 边看边下，用户主动存多大的文件都不该被一个数字挡住。
  // 整份读进内存的那几条路（右栏读文本、打压缩包）另有自己的上限，与这条下载通道无关。

  // 字节真要送出去了：这条路径的同路径补格账失效，下一页消息重新量 size/mtime。
  forgetPresentedFileStatsForPath(ctx, sessionId, declared);

  const name = path.basename(target);
  await sendFileBytes(req, res, {
    target,
    size: info.size,
    header: {
      'content-type': mediaTypeOf(target),
      'content-disposition': dispositionOf(name),
      'cache-control': 'no-store',
    },
    rawOffset: body && body.offset,
    rawLength: body && body.length,
  });
}

/**
 * 按块加密写出去（§8.3(6)）。
 *
 * 每块形状：`[4 字节大端长度][12 字节 nonce][密文 + 16 字节 tag]`，长度写的是**密文 + tag** 的长度
 * （不含 nonce 与长度本身）；块大小 64KB，最后一块可短。AAD 绑请求路径、请求 nonce 与块序号 ——
 * 序号让中转不能把别的文件 / 别的块搬进来，也不能重排或截断。
 *
 * 只吃一个 Readable：文件那条给读文件流，打包那条给读临时 zip 的流。**压缩之后才知道多长**，所以
 * 打包那条不能直接对 `res` 写，得先落临时文件、拿到确定大小再喂进来。长度不在这里收：
 * `content-length` 由调用点按 `encryptedLengthOf(size)` 算，这一层只负责把块写出去。
 */
async function writeEncryptedStream(req, res, source, opened = req && req.__dshE2ee, startOffset = 0) {
  await pipeEncrypted(req, res, source, { opened, startOffset });
}

/**
 * 一个文件按块加密写出去：`writeEncryptedStream` 的薄封装。
 *
 * @param {object} req node:http IncomingMessage
 * @param {object} res node:http ServerResponse
 * @param {string} target 盘上的文件路径
 * @param {object} opened `req.__dshE2ee`
 * @param {number} [startOffset] 从明文的这个偏移起读（块序号跟着推，见 `writeEncryptedStream`）
 * @param {number} [length] 本次段长；缺省到尾，0 也必须发一块空的认证尾
 */
async function writeEncryptedFile(req, res, target, opened, startOffset = 0, length) {
  const stream = length === 0 ? Readable.from([]) : fs.createReadStream(target, {
    start: startOffset,
    ...(length === undefined ? {} : { end: startOffset + length - 1 }),
    highWaterMark: FILE_CHUNK_BYTES,
  });
  await writeEncryptedStream(req, res, stream, opened, startOffset);
}

/** 一块除明文字节之外还带多少：`[4 字节长度][12 字节 nonce][16 字节 tag]`。 */
const FILE_BLOCK_OVERHEAD = 4 + 12 + 16;

/**
 * 一份文件按块加密之后在网上会有多少字节。
 *
 * 块数 = `floor(size / FILE_CHUNK_BYTES)` 个满块 + **永远存在的那一块尾块**（空文件也要一块）：
 * 这个数在写之前就得用（响应头的 `content-length`），所以它必须与写块那份逐字对得上 —— 后果
 * 不对称：算少了对端读不满、算多了对端一直等，两种都是「文件打不开」。
 */
function encryptedLengthOf(size) {
  const plain = Math.max(0, Number(size) || 0);
  return plain + (Math.floor(plain / FILE_CHUNK_BYTES) + 1) * FILE_BLOCK_OVERHEAD;
}

module.exports = {
  handleSessionFile,
  // 两条取文件路由共用的响应实现（明文 / 分块信封、整份 / 带 offset 的一段都走它）。
  sendFileBytes,
  SESSION_FILE_MAX_BYTES,
  FILE_CHUNK_BYTES,
  writeEncryptedFile,
  writeEncryptedStream,
  encryptedLengthOf,
  // 放行判定的唯一实现：`/session/file`、产出清单 stat 与打包都用这一份作用域。
  createSessionFileScope,
  isInsideWorkspace,
  normalizeRequestedPath,
  // 下载文件名的口径（RFC 5987 的 `filename*`）：打包那条沿用同一份，别另写一个。
  dispositionOf,
};
