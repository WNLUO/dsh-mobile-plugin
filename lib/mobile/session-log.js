'use strict';

/**
 * 会话日志导出（GET /api/mobile/v1/session-log）。
 *
 * 桌面端的导出走宿主 `GET /api/session.export`，由浏览器下载管理器落盘；那个端点绑在宿主
 * 127.0.0.1 上，手机直连不到、也没有 `<a download>`，所以这里代取并转发
 * `apiProxy.downloads.sessionLog` 的 zip 流。0.2.x 兼容桥没有这条端点（直接回 `host-unsupported`），
 * 这一代只能如实回 502；`includeDescendants` 缺省 true，导出整棵会话树（含子会话与附件）。
 *
 * **封过包的请求回分块信封，明文请求照旧回 zip**。判据 `req.__dshE2ee` 由守卫解封时挂上，
 * 只有 `X-Dsh-Proto: 2` 才有，老 App 不用改。守卫对「v2 凭据 + 明文请求」回 `e2ee-required`，
 * 而导出是绕开传输内核直发的明文请求，封包后**响应也得封**，否则明文 zip 又打开加密出口；
 * 分块格式与 `session-file.js` 共用一套（`[4 字节长度][nonce][密文+tag]`，AAD 绑路径 /
 * 请求 nonce / 块序号），App 用同一个原生解密口读。
 */

const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { sendJson } = require('../shared/http-util.js');
const { chunksHeaders, pipeEncrypted } = require('../shared/e2ee-chunks.js');

/**
 * 与桌面 sessionLogZipFilename 同口径的下载文件名。
 * @param {string} sessionId 会话 id（可能含路径分隔符等，需折叠成安全字符）
 * @returns {string} dsh-session-<安全 id>.zip
 */
function sessionLogZipFilename(sessionId) {
  return `dsh-session-${String(sessionId).replace(/[^A-Za-z0-9_-]/g, '_')}.zip`;
}

/**
 * 导出会话日志 ZIP 并写回响应。
 * @param {object} ctx 插件上下文（用 ctx.apiProxy.downloads）
 * @param {object} req node:http IncomingMessage
 * @param {object} res node:http ServerResponse
 */
async function handleSessionLog(ctx, req, res) {
  const url = new URL(req.url, 'http://x');
  const sessionId = url.searchParams.get('sessionId');
  if (!sessionId) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '缺少 sessionId' } });
  }
  // 与宿主 sessionLogQuerySchema 同口径：只接受 true/false/缺省。拼错的取值宁可
  // 报错也不能按缺省放过去 —— 否则一次笔误就悄悄少导出了子会话。
  const raw = url.searchParams.get('includeDescendants');
  if (raw !== null && raw !== 'true' && raw !== 'false') {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'includeDescendants 只接受 true 或 false' } });
  }
  const includeDescendants = raw !== 'false';

  const ac = new AbortController();
  res.on('close', () => ac.abort());

  let upstream;
  try {
    upstream = await ctx.apiProxy.downloads.sessionLog(
      { sessionId, ...(includeDescendants ? { includeDescendants: true } : {}) },
      ac.signal,
    );
  } catch (error) {
    if (ac.signal.aborted) return;
    return sendJson(res, 502, { ok: false, error: { code: 'export-failed', message: String(error?.message || error) } });
  }
  if (!upstream || !upstream.ok) {
    const status = Number(upstream?.status) || 502;
    // 宿主的失败体是纯文本原因（404 session not found / 500 未准备好 / 501 后端不
    // 支持原始产物）。原样透出，否则移动端只会看到一个没有信息量的状态码。
    let detail = '';
    try { detail = (await upstream.text()).slice(0, 300); } catch { /* 读取失败按状态码报 */ }
    return sendJson(res, status === 200 ? 502 : status, {
      ok: false,
      error: { code: 'export-failed', message: detail || `会话日志导出失败：HTTP ${status}` },
    });
  }

  const headers = {
    'content-type': upstream.headers.get('content-type') || 'application/zip',
    'content-disposition': upstream.headers.get('content-disposition') || `attachment; filename="${sessionLogZipFilename(sessionId)}"`,
    'cache-control': 'no-store',
    'content-encoding': 'identity',
  };
  const length = upstream.headers.get('content-length');
  if (length) headers['content-length'] = length;

  const opened = req && req.__dshE2ee;
  if (opened && opened.keys && opened.req && upstream.body) {
    // 真类型单独给一条头：解密之后按它认「这是一份 zip」。
    res.writeHead(200, chunksHeaders({
      'content-disposition': headers['content-disposition'],
      'x-dsh-content-type': headers['content-type'],
    }));
    await pipeEncrypted(req, res, Readable.fromWeb(upstream.body));
    return;
  }

  res.writeHead(200, headers);
  if (!upstream.body) return res.end();
  try {
    // 边收边写，不在插件进程里整包缓冲：会话树的附件可能很大，缓冲等于把宿主的
    // 导出体积搬进内存。
    await pipeline(Readable.fromWeb(upstream.body), res);
  } catch {
    // 已经写出 200 与部分字节，改不了状态码，只能断开让客户端按截断处理。
    try { res.destroy(); } catch { /* 连接已关闭 */ }
  }
}

module.exports = { handleSessionLog, sessionLogZipFilename };
