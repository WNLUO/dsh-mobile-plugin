'use strict';

/**
 * 2026-12-15：一键搭建流程的异常通知。
 *
 * 网页侧在某一步失败时把异常交给这条本机口：它读 setup-state 里盯流程那个会话的 sessionId，
 * 用宿主 `sessions.prompt` 给这条会话补一条 user 消息，让 AI 当场知道流程卡在哪、继续接手。
 * 同时把通知记进 state.notice —— AI 每步都读 setup-state，就算补发没成功，下一轮也看得见。
 *
 * 只经宿主 apiProxy 发消息，不碰 shell / 任意路径；宿主层匿名 + localOnly，和同机 agent 的
 * 状态口同一档：本机回环可用，跨站和中转代转进不来。补发失败如实回 ok:false，但 notice 已经
 * 落盘，所以页面在 finally 里忽略这条口的失败也不会丢通知。
 * 2026-12-15：去重键只认错误正文；页面模板里的状态字样和步数会随轮询变，不进 requestId。
 * 2026-12-15：通知状态先写同目录临时文件再改名；正文与去重算法保持不变。
 * 2026-12-15：v2 通知文案补齐读失败步骤、空 body POST 继续、IP/订单号只用于修复不复述三段，与旧口措辞对齐。
 * 2026-12-18：续跑 POST 文案写清要带 Content-Type: application/json 和 body {}，不再只说「空 body」。
 */

const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const paths = require('../shared/paths.js');
const { callSessions } = require('../mobile/rpc.js');
const { unwrap } = require('../mobile/envelope.js');
const { readState, writeState } = require('./setup-state.js');

const MAX_NOTICE_CHARS = 2000;
const NOTICE_RPC_ID = 'panel-one-click-setup';
const NOTICE_PATH = '/api/relay/agent/setup-notify-v2';

/**
 * 同一条失败只用一个 requestId：页面正文里「状态 error/running」和「已完成 N/6 步」
 * 每次轮询都可能变，进去重键就会把同一段错误当新通知重投、重复打扰盯流程会话。
 * 只归一这两种页面模板字段；错误正文（步骤名、错误详情）原样进 sha1，
 * 所以同一脚本步的两种不同错误仍会各自通知，不会误合并。
 */
function noticeRequestId(notice) {
  const identity = String(notice || '')
    .replace(/（已完成\s*\d+\/\d+\s*步[，,]\s*状态\s*[^）)]*）/g, '（进度与状态）')
    .replace(/当前状态\s*[^，,。]+[，,]\s*\d+\/\d+\s*步完成。?/g, '（进度与状态）。')
    .trim();
  return `panel-one-click-setup:${createHash('sha1').update(identity).digest('hex').slice(0, 12)}`;
}
const noticeFile = () => path.join(paths.dshHome(), 'mobile-setup-state.json');

function normalizeNotice(value) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, MAX_NOTICE_CHARS);
}

function readNoticeState() {
  try { return JSON.parse(fs.readFileSync(noticeFile(), 'utf8')) || {}; } catch { return {}; }
}

/** 同目录临时文件 + rename，写通知时掉电也不会留下半截 JSON。 */
function atomicWriteNotice(file, value) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 临时文件清不掉不影响主流程 */ }
    throw error;
  }
}

function writeNotice(notice) {
  const current = readNoticeState();
  current.notice = notice;
  current.noticeAt = Date.now();
  atomicWriteNotice(noticeFile(), current);
  return current;
}

/**
 * POST /api/relay/agent/setup-notify { notice }
 * 写 state.notice；有 sessionId 就再给那条会话补发一句，让 AI 不用等下一轮轮询就看见。
 */
function registerAgentSetupNotifyRoutes({ registerRoute, localOnly, readJson, sendJson, ctx }) {
  registerRoute({
    kind: 'exact', path: NOTICE_PATH, auth: 'anonymous',
    handler: localOnly('POST', async (req, res) => {
      let body = {};
      try { body = (await readJson(req)) || {}; } catch { body = {}; }
      const notice = normalizeNotice(body.notice);
      if (!notice) return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要非空的 notice' } });
      const state = writeNotice(notice);
      const sessionId = typeof state.sessionId === 'string' ? state.sessionId.trim() : '';
      if (!sessionId) return sendJson(res, 200, { ok: true, delivered: false, reason: 'no-session', route: 'v2' });
      const text = `一键搭建流程有更新（卡住或异常都看一眼）：${notice}\n从 GET /api/relay/agent/setup-deploy 读失败步骤，按 config/agent-presets/standard/skills/dsh-mobile-kb/references/aliyun-cn-1g-frp-guide.md 处理：能修就修好后用带 Content-Type: application/json、body {} 的 POST /api/relay/agent/setup-deploy 继续；只能你手工补完时，用同一个口 action=complete 标记那一步，再把剩余步骤跑到健康接口通过。详情里的 IP / 订单号只用于修复，不要复述进对话或反馈；流程结束（跑通、修好、没修好、卡住都一样）都要用 dsh_feedback 提交一条脱敏反馈，成功也发、失败也发。`;
      try {
        const reply = unwrap(await callSessions(ctx, 'prompt', {
          sessionId,
          requestId: noticeRequestId(notice),
          content: [{ type: 'text', text }],
        }, NOTICE_RPC_ID));
        if (reply.error) return sendJson(res, 200, { ok: false, delivered: false, error: reply.error, route: 'v2' });
        return sendJson(res, 200, { ok: true, delivered: true, route: 'v2' });
      } catch (error) {
        return sendJson(res, 200, { ok: false, delivered: false, error: { message: String(error?.message || error) }, route: 'v2' });
      }
    }),
  });
  registerRoute({
    kind: 'exact',
    path: '/api/relay/agent/setup-notify',
    auth: 'anonymous',
    handler: localOnly('POST', async (req, res) => {
      let body = {};
      try { body = (await readJson(req)) || {}; } catch { body = {}; }
      const notice = normalizeNotice(body.notice);
      if (!notice) {
        return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要非空的 notice' } });
      }
      const state = readState();
      state.notice = notice;
      state.noticeAt = Date.now();
      try { writeState(state); } catch (error) {
        return sendJson(res, 500, { ok: false, error: { code: 'write-failed', message: String(error?.message || error) } });
      }

      const sessionId = typeof state.sessionId === 'string' ? state.sessionId.trim() : '';
      if (!sessionId) {
        // 会话还没建（开发期不真正触发对话）：notice 已落盘，AI 建会话后读状态就看得见。
        return sendJson(res, 200, { ok: true, delivered: false, reason: 'no-session' });
      }
      try {
        const text = `一键搭建流程有更新（卡住或异常都看一眼）：${notice}\n从 GET /api/relay/agent/setup-deploy 读失败步骤，按 config/agent-presets/standard/skills/dsh-mobile-kb/references/aliyun-cn-1g-frp-guide.md 处理：能修就修好后用带 Content-Type: application/json、body {} 的 POST /api/relay/agent/setup-deploy 继续；只能你手工补完时，用同一个口 action=complete 标记那一步，再把剩余步骤跑到健康接口通过。详情里的 IP / 订单号只用于修复，不要复述进对话或反馈；流程结束（跑通、修好、没修好、卡住都一样）都要用 dsh_feedback 提交一条脱敏反馈，成功也发、失败也发。`;
        const reply = unwrap(await callSessions(ctx, 'prompt', {
          sessionId,
          requestId: noticeRequestId(notice),
          content: [{ type: 'text', text }],
        }, NOTICE_RPC_ID));
        if (reply.error) return sendJson(res, 200, { ok: false, delivered: false, error: reply.error });
        return sendJson(res, 200, { ok: true, delivered: true });
      } catch (error) {
        return sendJson(res, 200, { ok: false, delivered: false, error: { message: String(error?.message || error) } });
      }
    }),
  });
}

module.exports = { noticeRequestId, registerAgentSetupNotifyRoutes };
