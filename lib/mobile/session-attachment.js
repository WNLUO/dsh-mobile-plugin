// 单图与批量宽高重取按附件域单列，发送主流程只转出路由入口。
// 单张图片附件重取：按 attachmentId 从盘上直读或向宿主取字节，不重装整个消息列表。
// 批量宽高先看盘上对象文件头，量不出来的才退回问宿主，避免一屏十几张图逐张跨中转往返。
'use strict';

const { Readable } = require('node:stream');
const { sendJson, readJsonBody } = require('../shared/http-util');
const { chunksHeaders, pipeEncrypted } = require('../shared/e2ee-chunks.js');
const { unwrap } = require('./envelope.js');
const { callSessions } = require('./rpc.js');
const { imageSizeOf } = require('./local-images.js');
const attachmentStore = require('./attachment-store.js');

/**
 * POST /api/mobile/v1/session/attachment（token）{sessionId, attachmentId}
 * → {ok, mediaType, data, name?}
 *
 * App 在「认得出这张图、但上一次没取回字节」时给一个重试按钮，按 attachmentId 只补这一张。
 * 不复用 /session/messages 重拉历史：那条按游标重装整个消息列表，会把用户已经向上翻出去的
 * 更早几页丢掉。
 */
async function handleSessionAttachment(ctx, req, res) {
  const body = await readJsonBody(req);
  // 批量宽高走同一条路由（`attachmentIds`）：一次一屏，不再逐张发（见 handleAttachmentDimsBatch）。
  if (body && Array.isArray(body.attachmentIds)) {
    if (typeof body.sessionId !== 'string' || !body.sessionId) {
      return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要 { sessionId, attachmentIds }' } });
    }
    return handleAttachmentDimsBatch(ctx, body, res);
  }
  if (!body || typeof body.sessionId !== 'string' || !body.sessionId
    || typeof body.attachmentId !== 'string' || !body.attachmentId) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要 { sessionId, attachmentId }' } });
  }
  // 直读宿主附件库（2026-10-31）：登记过的 id 直接从本地盘流给手机，省掉「等宿主把整张读成
  // base64 再返回」那段（宿主主线程忙时手机一个字节都收不到）。回退见 `streamIfRemembered`。
  if (body.raw === true && await attachmentStore.streamIfRemembered(req, res, body.sessionId, body.attachmentId)) return;
  // 要递一份**和盘上字节对得上**的引用：宿主会逐字段比对类型 / 字节数 / 宽高，占位值会被
  // 挡回 `Stored attachment metadata does not match its reference.`。拼不出来（对象不在）回 404。
  const ref = attachmentStore.refFor(body.sessionId, body.attachmentId);
  if (!ref) return sendJson(res, 404, { ok: false, error: { code: 'not-found', message: '附件已不可读' } });
  const { value, error } = unwrap(await callSessions(ctx, 'attachment', { sessionId: body.sessionId, attachment: ref }));
  if (error) return sendJson(res, 400, { ok: false, error });
  const data = value && typeof value.data === 'string' ? value.data : '';
  // 宿主回空字节＝附件已被会话清理掉：如实回 404，别让 App 那边的重试按钮转圈到超时。
  if (!data) return sendJson(res, 404, { ok: false, error: { code: 'not-found', message: '附件已不可读' } });
  const attachment = (value && value.attachment) || {};
  const mediaType = typeof attachment.mediaType === 'string' && attachment.mediaType ? attachment.mediaType : 'image/png';
  // `dims: true` = 只要原始宽高，不要字节：老会话里宿主没存宽高，手机得先按兜底盒占位、等字节
  // 到了再变高（那一行一跳，上面整截就被推走）。回给它的只有两格数字，base64 不出这台电脑。
  // `raw: true` = 要原始字节（2026-10-30）：宿主给的仍是 base64，这里解成 Buffer 后按分块信封
  // 流出去，手机那边靠原生解盘口边解边写，整张图的 base64 不进 JS 堆。
  // **不封包不许走这一档**：那就成了明文传输，如实回 400。
  if (body.raw === true) {
    const opened = req && req.__dshE2ee;
    if (!opened || !opened.keys || !opened.req) {
      return sendJson(res, 400, { ok: false, error: { code: 'e2ee-required', message: '这条会话是加密的，请用信封重发' } });
    }
    res.writeHead(200, chunksHeaders({ 'x-dsh-content-type': mediaType }));
    await pipeEncrypted(req, res, Readable.from([Buffer.from(data, 'base64')]));
    return;
  }
  if (body.dims === true) {
    const size = imageSizeOf(Buffer.from(data, 'base64'));
    if (!size || !(size.width > 0) || !(size.height > 0)) {
      return sendJson(res, 404, { ok: false, error: { code: 'no-dims', message: '这张图的文件头里量不出宽高' } });
    }
    return sendJson(res, 200, { ok: true, mediaType, width: size.width, height: size.height });
  }
  sendJson(res, 200, {
    ok: true,
    mediaType,
    data,
    ...(typeof attachment.name === 'string' ? { name: attachment.name } : {}),
  });
}

/**
 * 一次问一批附件图的宽高：`{ sessionId, attachmentIds: [...] }` → `{ ok, dims: { <id>: {width, height} } }`。
 *
 * 三条口径：
 *  - **先盘上、后宿主**：`attachmentStore.localDims` 直接读文件头；量不出来的才退回问宿主；
 *  - **量不出来的就是没有**：不进结果表，App 那边按兜底盒画 —— 与单张那档的 404 同一个语义；
 *  - **条数封顶**：`DIMS_BATCH_MAX` 与 App 侧「一屏最多补几张」同一量级，多出来的等下一批。
 */
const DIMS_BATCH_MAX = 64;

async function handleAttachmentDimsBatch(ctx, body, res) {
  const ids = Array.isArray(body.attachmentIds)
    ? [...new Set(body.attachmentIds.filter((id) => typeof id === 'string' && id))]
    : [];
  if (ids.length === 0) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要 { sessionId, attachmentIds }' } });
  }
  const dims = {};
  const misses = [];
  for (const attachmentId of ids.slice(0, DIMS_BATCH_MAX)) {
    const local = attachmentStore.localDims(attachmentId);
    if (local) dims[attachmentId] = local;
    else misses.push(attachmentId);
  }
  // 盘上量不出来的：照单张那条老路问一次宿主（拼不出引用 / 宿主读不到就跳过这张）。
  for (const attachmentId of misses) {
    const ref = attachmentStore.refFor(body.sessionId, attachmentId);
    if (!ref) continue;
    try {
      const { value, error } = unwrap(await callSessions(ctx, 'attachment', { sessionId: body.sessionId, attachment: ref }));
      if (error) continue;
      const data = value && typeof value.data === 'string' ? value.data : '';
      if (!data) continue;
      const size = imageSizeOf(Buffer.from(data, 'base64'));
      if (size && size.width > 0 && size.height > 0) dims[attachmentId] = { width: size.width, height: size.height };
    } catch {
      // 这一张量不到就当没有：整批照旧回，别让一张坏图拖垮一屏。
    }
  }
  sendJson(res, 200, { ok: true, dims });
}

module.exports = { handleSessionAttachment, handleAttachmentDimsBatch, DIMS_BATCH_MAX };
