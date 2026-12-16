'use strict';

/**
 * 2026-12-17：一键搭建页右侧的对话预览。
 *
 * 页面第二步把盯流程的会话开起来后，用这条只读口把最近几条消息拿回来，显示在搭建页的悬浮窗里，
 * 让人在页面上就能看见「AI 已经在盯着」；要追问仍然回 DSH 的对话页，这里不写消息、不带附件。
 * 只认 setup-state 里那一条会话 id，不接受页面指定别的会话。
 */

import { createRequire } from 'node:module';
import { readState } from './setup-state.js';

const require = createRequire(import.meta.url);
const { callSessions } = require('../mobile/rpc.js');
const { unwrap } = require('../mobile/envelope.js');
const { deriveMessages } = require('../mobile/history-derive.js');

const RPC_ID = 'panel-one-click-setup';
const STEP_RPC_ID = 'panel-one-click-setup';
/** 与页面「只看最近几条」一致：读一小段尾巴就够，不拉全量历史。 */
const HISTORY_WINDOW = 40;
const MAX_MESSAGES = 6;
const MAX_TEXT = 240;

/** 悬浮窗一行放不下长文：压空白、截断，保留开头那句有用的。 */
function clip(text) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > MAX_TEXT ? `${flat.slice(0, MAX_TEXT)}…` : flat;
}

function registerAgentSetupChatRoutes({ registerRoute, localOnly, readJson, sendJson, ctx }) {
  registerRoute({
    kind: 'exact',
    path: '/api/relay/agent/setup-chat',
    auth: 'anonymous',
    handler: localOnly('GET', async (_req, res) => {
      const state = readState();
      const sessionId = typeof state.sessionId === 'string' ? state.sessionId.trim() : '';
      if (!sessionId) {
        sendJson(res, 200, { ok: true, sessionId: '', messages: [] });
        return;
      }
      try {
        const { value, error } = unwrap(await callSessions(ctx, 'history', { sessionId, maxMessages: HISTORY_WINDOW }, RPC_ID));
        if (error) {
          sendJson(res, 200, {
            ok: false,
            sessionId,
            messages: [],
            error: { message: typeof error.message === 'string' ? error.message : '读取对话失败' },
          });
          return;
        }
        const events = value && Array.isArray(value.events) ? value.events : [];
        const messages = deriveMessages(events)
          .filter((message) => message && (message.role === 'user' || message.role === 'assistant'))
          .map((message) => ({ role: message.role, text: clip(message.text), time: message.time || 0 }))
          .filter((message) => message.text)
          .slice(-MAX_MESSAGES);
        sendJson(res, 200, { ok: true, sessionId, messages });
      } catch (error) {
        sendJson(res, 200, {
          ok: false,
          sessionId,
          messages: [],
          error: { message: String(error?.message || error) },
        });
      }
    }),
  });

  // 用户每进一页就给会话补一句进度：AI 回一两句话，页面右侧那块就能看见它在接话。
  // 正文明确写「不是异常、不要动部署」，避免它把这句当成故障通知去查状态或继续跑。
  registerRoute({
    kind: 'exact',
    path: '/api/relay/agent/setup-step',
    auth: 'anonymous',
    handler: localOnly('POST', async (req, res) => {
      let body = {};
      try { body = (await readJson(req)) || {}; } catch { body = {}; }
      const step = Number(body.step);
      const label = typeof body.label === 'string' ? body.label.trim().slice(0, 40) : '';
      if (!Number.isInteger(step) || step < 0) {
        sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要整数的 step' } });
        return;
      }
      const state = readState();
      const sessionId = typeof state.sessionId === 'string' ? state.sessionId.trim() : '';
      if (!sessionId) {
        sendJson(res, 200, { ok: true, delivered: false, reason: 'no-session' });
        return;
      }
      const text = `一键搭建进度：用户刚进入第 ${step + 1} 步「${label}」，正在按页面指引操作。这不是异常，不要执行部署动作，也不要去查部署状态；只用一两句话说说这一步要注意什么，不要列清单。`;
      try {
        const reply = unwrap(await callSessions(ctx, 'prompt', {
          sessionId,
          // 同一步只投一次：页面切回来、状态重放都不重复打扰。
          requestId: `panel-setup-step:${sessionId}:${step}`,
          content: [{ type: 'text', text }],
        }, STEP_RPC_ID));
        if (reply.error) return sendJson(res, 200, { ok: false, delivered: false, error: reply.error });
        return sendJson(res, 200, { ok: true, delivered: true });
      } catch (error) {
        return sendJson(res, 200, { ok: false, delivered: false, error: { message: String(error?.message || error) } });
      }
    }),
  });
}

export { registerAgentSetupChatRoutes };
