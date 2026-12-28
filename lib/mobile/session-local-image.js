// 2026-12-28：正文图取图口改走与附件同一套分块流，撤掉单张 2.5MB 与 413 too-large。
'use strict';

/**
 * 正文图的字节（POST /api/mobile/v1/session/local-image）。
 *
 * 正文里那张图在历史投影时已经被登记成一个短编号（见 `local-images.js`），手机画到它时
 * 拿着编号来取字节。**这不是「按路径读文件」**：只认登记表里的编号，构造一个编号读不到
 * 任何别的文件 —— 能力面与附件那条 `session/attachment` 同一个口径。
 *
 * 只认 `id`、不认 sessionId：授权依据是「这张图在投影这条会话时被登记过」，而不是调用方
 * 自报的会话号。登记表是进程级的，同一个编号从哪条会话取都一样（本来就是同一份文件）。
 *
 * 两种回包：`raw: true` 按 64KiB 分块信封流式下发（加密会话）或直接流式下发（明文会话），
 * 字节不整份进内存、也不受中转单帧上限约束，因此没有单张体积上限；老 App 不带 `raw`
 * 时照旧回 base64 JSON，兼容性不变。大文件（视频 / 交付物）仍走 `session/file` 那条流式路。
 */

const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const { sendJson, readJsonBody } = require('../shared/http-util');
const { chunksHeaders, pipeEncrypted } = require('../shared/e2ee-chunks.js');
const { localImageOf } = require('./local-images.js');

async function handleSessionLocalImage(ctx, req, res) {
  const body = await readJsonBody(req);
  if (!body || typeof body.id !== 'string' || !body.id) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要 { id }' } });
  }
  const entry = localImageOf(body.id);
  // 插件重启、或那条记录被挤出登记表：如实 404，让 App 把重试按钮的失败说清楚。
  if (!entry) {
    return sendJson(res, 404, { ok: false, error: { code: 'not-found', message: '这张图没有登记，或登记已失效' } });
  }
  let stat;
  try {
    stat = await fs.stat(entry.filePath);
  } catch {
    return sendJson(res, 404, { ok: false, error: { code: 'missing', message: '图片文件已经不在了' } });
  }
  if (!stat.isFile()) {
    return sendJson(res, 404, { ok: false, error: { code: 'missing', message: '图片文件已经不在了' } });
  }
  if (body.raw === true) {
    const opened = req && req.__dshE2ee;
    const stream = fsSync.createReadStream(entry.filePath);
    res.on('close', () => stream.destroy());
    if (opened && opened.keys && opened.req) {
      res.writeHead(200, chunksHeaders({
        'x-dsh-content-type': entry.mediaType,
        'x-dsh-file-size': String(stat.size),
      }));
      await pipeEncrypted(req, res, stream);
      return;
    }
    res.writeHead(200, {
      'content-type': entry.mediaType,
      'content-length': String(stat.size),
      'cache-control': 'no-store',
      'x-dsh-content-type': entry.mediaType,
      'x-dsh-file-size': String(stat.size),
    });
    for await (const chunk of stream) {
      if (res.destroyed) break;
      res.write(chunk);
    }
    res.end();
    return;
  }
  const data = await fs.readFile(entry.filePath);
  sendJson(res, 200, {
    ok: true,
    mediaType: entry.mediaType,
    data: data.toString('base64'),
    ...(entry.width && entry.height ? { width: entry.width, height: entry.height } : {}),
  });
}

module.exports = { handleSessionLocalImage };
