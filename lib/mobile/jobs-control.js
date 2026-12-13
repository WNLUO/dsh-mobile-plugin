'use strict';

/**
 * 后台任务的启停控制。
 *
 * 宿主把后台任务拆两半：读是 `session/jobs` 帧与 `jobController` 的流式 `list` / `follow`；
 * 写只有 `kill`（reason 记「cancelled by the user」，owner 仍收通知），任务看不见抛 `job/not-found`。
 *
 * 所以**取消能接，启动接不了**：`ctx.jobs.start()` 是给 bash / PTY 之类生产者用的内部 seam，
 * 放开「启动」等于放开「跑任意命令」，撞上「不暴露 shell」那条边界，这里给显式 501。
 *
 * 服务直查 `ctx.get('jobController')` 而不写进 inject：老宿主没有它时只让这一条路由回 503。
 */

const { sendJson, readJsonBody } = require('../shared/http-util');

const JOB_ID_MAX = 200;
const SESSION_ID_MAX = 200;

/** 宿主没有后台任务控制服务时的统一回答。 */
const UNAVAILABLE = Object.freeze({
  code: 'jobs-unavailable',
  message: '宿主没有后台任务控制服务',
});

/** 启动能力的统一回答：宿主不提供，只能取消。 */
const START_UNSUPPORTED = Object.freeze({
  code: 'jobs-start-unsupported',
  message: '宿主的移动 API 不能启动后台任务，只能查看与取消',
});

/** 必填文本：非字符串或全空白 → ''；超长截断。 */
function requiredText(value, max) {
  if (typeof value !== 'string') return '';
  const text = value.trim();
  if (!text) return '';
  return text.length > max ? text.slice(0, max) : text;
}

/** 错误文字：宿主 reject 的原文，取不到就退回 String()。 */
function errorText(error) {
  if (error === undefined || error === null) return '未知错误';
  if (typeof error.message === 'string' && error.message) return error.message;
  return String(error);
}

/** 同进程直查 `jobController`；拿不到返回 null。 */
function jobControllerService(ctx) {
  try {
    if (!ctx || typeof ctx.get !== 'function') return null;
    return ctx.get('jobController') || null;
  } catch {
    return null;
  }
}

/**
 * POST /api/mobile/v1/jobs/cancel
 * body { sessionId?, jobId }  —— 取消一条后台任务。
 *
 * `sessionId` 取任务那一帧上带的会话（owner fence）：宿主只让会话看得见的任务被取消。
 * 无主任务可以不传；传了也不会错。
 */
async function handleJobsCancel(ctx, req, res) {
  const body = (await readJsonBody(req)) || {};
  const sessionId = requiredText(body.sessionId, SESSION_ID_MAX);
  const jobId = requiredText(body.jobId ?? body.id, JOB_ID_MAX);
  if (!jobId) {
    return sendJson(res, 400, { ok: false, error: { code: 'invalid_selector', message: '需要 jobId' } });
  }

  const service = jobControllerService(ctx);
  if (!service || typeof service.kill !== 'function') {
    return sendJson(res, 503, { ok: false, error: { ...UNAVAILABLE } });
  }

  let result;
  try {
    result = await service.kill({ sessionId, jobId });
  } catch (error) {
    const code = error && typeof error.code === 'string' ? error.code.trim() : '';
    if (code === 'job/not-found' || /not[\s-]?found/i.test(errorText(error))) {
      // 任务已经不在了不算大错：手机刷新一下就没有它了。
      return sendJson(res, 404, { ok: false, error: { code: 'job-not-found', message: '没有这个后台任务' } });
    }
    return sendJson(res, 502, { ok: false, error: { code: 'jobs_failed', message: errorText(error) } });
  }

  const outcome = result && typeof result === 'object' ? result.outcome : result;
  sendJson(res, 200, {
    ok: true,
    id: jobId,
    outcome: typeof outcome === 'string' && outcome ? outcome : 'requested',
  });
}

/**
 * POST /api/mobile/v1/jobs/start —— 宿主不提供这个能力，显式 501。
 *
 * 保留这条是为了让 App 能拿到一个明确答复（据此决定按钮显不显示 / 怎么写提示），
 * 而不是靠 404 猜。真要支持启动，得先改设计：那等于让移动端跑任意命令。
 */
async function handleJobsStart(_ctx, _req, res) {
  sendJson(res, 501, { ok: false, error: { ...START_UNSUPPORTED } });
}

module.exports = {
  handleJobsCancel,
  handleJobsStart,
};
