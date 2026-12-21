'use strict';

/**
 * 2026-12-17：一键搭建“重新走一遍”前结束上一轮盯流程会话。
 *
 * 页面不带会话 id：要归档的那条从 setup-state 读，这个本机口因此不能拿来归档任意会话。
 * 先 cancel 再 archive：cancel 停掉可能还在跑的旧一轮，archive 把它从会话列表里收起来；
 * 两步都是尽力而为，任何一步失败都不挡页面重置。
 * 2026-12-22：归档必须带 stopActivity:true——cancel 已表明停手意图，宿主不带它就按遗留活动拒写。
 */

const { readState } = require('./setup-state.js');
const { callSessions } = require('../mobile/rpc.js');
const { unwrap } = require('../mobile/envelope.js');

const RPC_ID = 'panel-one-click-setup';

function registerAgentSetupSessionRoutes({ registerRoute, localOnly, sendJson, ctx }) {
  registerRoute({
    kind: 'exact',
    path: '/api/relay/agent/setup-session-archive',
    auth: 'anonymous',
    handler: localOnly('POST', async (_req, res) => {
      const state = readState();
      const sessionId = typeof state.sessionId === 'string' ? state.sessionId.trim() : '';
      if (!sessionId) {
        sendJson(res, 200, { ok: true, archived: false, reason: 'no-session' });
        return;
      }
      let cancelError = null;
      try {
        const cancelled = unwrap(await callSessions(ctx, 'cancel', { sessionId }, RPC_ID));
        if (cancelled.error) cancelError = cancelled.error;
      } catch (error) {
        cancelError = { message: String(error?.message || error) };
      }
      try {
        const archived = unwrap(await ctx.apiProxy.workspace.archiveSession({
          rpcId: RPC_ID, method: 'workspace.archiveSession', payload: { sessionId, stopActivity: true },
        }));
        if (archived.error) {
          sendJson(res, 200, { ok: false, archived: false, error: archived.error, cancelError });
          return;
        }
        sendJson(res, 200, { ok: true, archived: true, cancelError });
      } catch (error) {
        sendJson(res, 200, { ok: false, archived: false, error: { message: String(error?.message || error) }, cancelError });
      }
    }),
  });
}

module.exports = { registerAgentSetupSessionRoutes };
