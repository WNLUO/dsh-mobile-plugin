// 原轮分页只保留目标附近的事件，遇到不前进的宿主游标回报未读全。
// 定向读取轮次变更，在连接取消时终止分页历史扫描。
'use strict';

/** 按需读取某轮的已证实前后文本，只读会话事件/直播副本，不读工作区或 Git。 */
const { sendJson } = require('../shared/http-util');
const { callSessions } = require('./rpc.js');
const { requestSignal } = require('../shared/fresh-request');
const { unwrap } = require('./envelope.js');
const { foldTurnFacts, turnChangesSnapshot } = require('./turn-facts.js');
const { liveTurnChangesOf } = require('./live-steps.js');

const HISTORY_MESSAGES = 200;
const HISTORY_PAGES = 20;

function historyStatus(error) {
  switch (error && error.code) {
    case 'bad-request': return 400;
    case 'session-not-found':
    case 'subagent-not-found': return 404;
    case 'subagent-unauthorized': return 403;
    case 'host-unavailable': return 503;
    default: return 502;
  }
}

/** 有界、定向地向前翻到目标轮起点；第一发同时验证现有读会话/子代理权限。 */
async function readTurnEvents(ctx, sessionId, wantedTurn, address = {}, signal, maxPages = HISTORY_PAGES, pageSize = HISTORY_MESSAGES) {
  const pages = [];
  let beforeSeq;
  let turn = wantedTurn;
  for (let page = 0; page < maxPages; page += 1) {
    if (signal?.aborted) throw Object.assign(new Error('请求已中断'), { code: 'aborted' });
    const { value, error } = unwrap(await callSessions(ctx, 'history', {
      sessionId, ...address, maxMessages: pageSize,
      ...(beforeSeq !== undefined ? { beforeSeq } : {}),
    }, 'mobile', signal));
    if (signal?.aborted) throw Object.assign(new Error('请求已中断'), { code: 'aborted' });
    if (error) throw error;
    if (!Array.isArray(value?.events)) break;
    const entries = value.events;
    const batch = entries.map((entry) => entry && entry.event ? entry.event : entry).filter(Boolean)
      .sort((a, b) => (a.seq ?? Infinity) - (b.seq ?? Infinity));
    if (turn === null || turn === undefined) {
      for (const event of batch) {
        if (typeof event.data?.turn === 'number' && (turn == null || event.data.turn > turn)) turn = event.data.turn;
      }
    }
    const later = wantedTurn == null ? -1 : batch.findIndex((event) => event.data?.turn > wantedTurn);
    // 下一轮的大段正文不用留在内存；跨轮迟到但明确点名原轮的结束日志仍属于原轮。
    const selected = later < 0 ? batch : batch.filter((event, index) => index < later || event.data?.turn === wantedTurn);
    if (selected.length) pages.push(selected);
    const atStart = batch.some((event) => event.type === 'turn/start' && event.data && event.data.turn === turn);
    const beforeTurn = batch.some((event) => event.data && typeof event.data.turn === 'number' && event.data.turn < turn);
    if (atStart || beforeTurn || value.hasMore !== true) return { events: pages.reverse().flat(), turn, truncated: false };
    const seqs = batch.map((event) => event.seq).filter(Number.isSafeInteger);
    const oldest = seqs.length ? Math.min(...seqs) : null;
    if (oldest === null || (beforeSeq !== undefined && oldest >= beforeSeq)) break;
    beforeSeq = oldest;
  }
  return { events: pages.reverse().flat(), turn, truncated: true };
}

/** GET sessionId/turn + 可选 parentSessionId/mode；返回 files:[{path,oldText?,newText?}]。 */
async function handleSessionChanges(ctx, req, res) {
  const url = new URL(req.url, 'http://x');
  const sessionId = url.searchParams.get('sessionId');
  const rawTurn = url.searchParams.get('turn');
  const turn = rawTurn !== null && /^\d+$/.test(rawTurn) ? Number(rawTurn) : null;
  if (!sessionId || !Number.isSafeInteger(turn)) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '需要 sessionId 和有效 turn' } });
  }
  const parentSessionId = url.searchParams.get('parentSessionId');
  const mode = url.searchParams.get('mode');
  const hasAddress = parentSessionId !== null || mode !== null;
  if (hasAddress && (!parentSessionId || !parentSessionId.trim() || (mode !== 'one-shot' && mode !== 'continuable'))) {
    return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '子代理会话需要 parentSessionId 和有效 mode' } });
  }
  const address = hasAddress ? { parentSessionId, mode } : {};
  const signal = requestSignal(res);
  try {
    const history = await readTurnEvents(ctx, sessionId, turn, address, signal);
    if (signal.aborted) return;
    const facts = foldTurnFacts(history.events).get(turn);
    const live = liveTurnChangesOf(ctx, sessionId, turn, history.events);
    const details = live || (facts ? turnChangesSnapshot(facts) : { files: [] });
    return sendJson(res, 200, {
      ok: true, ...details,
      ...(history.truncated ? { truncated: true } : {}),
    });
  } catch (error) {
    if (signal.aborted) return;
    const normalized = {
      code: error && typeof error.code === 'string' ? error.code : 'host-call-failed',
      message: error && typeof error.message === 'string' && error.message ? error.message : '读取这一轮的改动失败',
    };
    return sendJson(res, historyStatus(normalized), { ok: false, error: normalized });
  }
}

module.exports = { handleSessionChanges, readTurnEvents, historyStatus, HISTORY_MESSAGES, HISTORY_PAGES };
