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
 */

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { callSessions } = require('../mobile/rpc.js');
const { unwrap } = require('../mobile/envelope.js');
const { readState, writeState } = require('./setup-state.js');

const MAX_NOTICE_CHARS = 2000;
const NOTICE_RPC_ID = 'panel-one-click-setup';

function normalizeNotice(value) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, MAX_NOTICE_CHARS);
}

/**
 * POST /api/relay/agent/setup-notify { notice }
 * 写 state.notice；有 sessionId 就再给那条会话补发一句，让 AI 不用等下一轮轮询就看见。
 */
function registerAgentSetupNotifyRoutes({ registerRoute, localOnly, readJson, sendJson, ctx }) {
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
        const text = `一键搭建流程出现异常，请接着处理。详情：${notice}\n处理时按 config/agent-presets/standard/skills/dsh-mobile-kb/references/aliyun-cn-1g-frp-guide.md 的流程走，并把结果写回 /api/relay/agent/setup-state。`;
        const reply = unwrap(await callSessions(ctx, 'prompt', {
          sessionId,
          requestId: `${NOTICE_RPC_ID}:${state.noticeAt}`,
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

export { registerAgentSetupNotifyRoutes };
