// 2026-12-01：按轮分页取过程步骤摘要；正文仍走 /session/step，这里一步都不带。
'use strict';

/**
 * `GET /api/mobile/v1/session/turn-steps`：一整轮的步骤清单，按游标往前翻。
 *
 * 消息入口（`turnProcess.steps`）只随正文带最近 24 条摘要，长轮次的更早步骤由这条端点取。
 * 这里 folded 出来的每一步与那份清单**同一形状、同一口径**：`kind` / `callId` / `name` /
 * `summary` / `state` / `seq` / `resultSeq` / `index`，由 `step-index` 的纯函数算摘要与状态。
 * 正文（思考全文、工具参数、输出、diff）一个字节都不进 `steps` —— `publicStep` 按字段白名单
 * 收口，取详情仍走 `/session/step`。
 *
 * 游标是不透明串：`JSON.stringify([kind, callId ?? '', seq ?? '', index ?? ''])`，标识「已经
 * 取到的最老那一步」。带上游标返回它**之前**（更老）的 `limit` 步，不带就返回这一轮最新的
 * `limit` 步。`nextCursor` 是返回数组最老一步的同一编码，空页不给。`count` 是这一轮总步数，
 * `bytes` 是 `JSON.stringify(steps).length`（App 据此校准下一页大小）。
 *
 * 数据源与 run-timeline 同源：还在跑的轮优先读 live-steps 的内存副本（它只代表当前一轮，
 * 轮号对不上就老老实实走历史）；落定的轮按 `turn` 有界翻历史窗口，把这一轮全部事件收齐再
 * 折步骤 —— 这样 `count` / `hasMore` 都是权威的，不会因为窗口只翻了一半就乱报。
 *
 * 只读：history RPC 与直播副本都是对话页本来就在读的东西，不碰 shell / 系统设置 / 文件写。
 */

const { sendJson } = require('../shared/http-util');
const { unwrap } = require('./envelope.js');
const { callSessions } = require('./rpc.js');
const { requestSignal } = require('../shared/fresh-request');
const { liveStepsOf, liveStepsTurnOf } = require('./live-steps.js');
const { stepsFromEvents } = require('./run-timeline.js');

/** 一次历史窗口读多少条消息（与 session-changes 同一量级）。 */
const HISTORY_MESSAGES = 200;

/** 最多翻几页：长轮次也不能无界翻，翻到上限就照实说还有更老的。 */
const HISTORY_PAGES = 20;

const DEFAULT_LIMIT = 24;
const MAX_LIMIT = 200;

/** App 认的四档步骤状态；认不出的不写（页面按「没有就不画」处理）。 */
const STEP_STATE = new Set(['running', 'ok', 'error', 'stopped']);

/** 步骤对外字段白名单：正文与直播内部字段（`key` / `at` / `argsRaw` …）一律不带出去。 */
const STEP_FIELDS = ['kind', 'callId', 'name', 'summary', 'state', 'seq', 'resultSeq', 'index', 'subSteps'];

function intParam(url, name) {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === '') return null;
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

function strParam(url, name) {
  const raw = url.searchParams.get(name);
  return typeof raw === 'string' && raw !== '' ? raw : null;
}

function badRequest(message) {
  return { ok: false, error: { code: 'bad-request', message } };
}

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

function normalizeError(error, fallback) {
  return {
    code: error && typeof error.code === 'string' ? error.code : 'host-call-failed',
    message: error && typeof error.message === 'string' && error.message ? error.message : fallback,
  };
}

function abortedError() {
  return Object.assign(new Error('请求已中断'), { code: 'aborted' });
}

/** 一步的身份四元组，与游标编码同一口径。 */
function identityTuple(step) {
  const src = step && typeof step === 'object' ? step : {};
  return [
    src.kind === 'think' ? 'think' : 'tool',
    typeof src.callId === 'string' && src.callId !== '' ? src.callId : '',
    Number.isSafeInteger(src.seq) ? src.seq : '',
    Number.isSafeInteger(src.index) ? src.index : '',
  ];
}

function stepIdentity(step) {
  return JSON.stringify(identityTuple(step));
}

/** 解析游标：形状不对（含 seq / index 是字符串这种近似写法）一律当无效。 */
function parseCursor(raw) {
  if (typeof raw !== 'string' || raw === '') return null;
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(value) || value.length !== 4) return null;
  const [kind, callId, seq, index] = value;
  if (kind !== 'think' && kind !== 'tool') return null;
  if (typeof callId !== 'string') return null;
  if (!(seq === '' || Number.isSafeInteger(seq))) return null;
  if (!(index === '' || Number.isSafeInteger(index))) return null;
  return { kind, callId, seq, index };
}

function sameIdentity(step, cursor) {
  const tuple = identityTuple(step);
  return tuple[0] === cursor.kind && tuple[1] === cursor.callId
    && tuple[2] === cursor.seq && tuple[3] === cursor.index;
}

/** 按白名单投影一步；拿不到就按空摘要的工具步兜底，绝不放正文进来。 */
function publicStep(step) {
  const src = step && typeof step === 'object' ? step : {};
  const out = { kind: src.kind === 'think' ? 'think' : 'tool' };
  for (const field of STEP_FIELDS) {
    if (field === 'kind') continue;
    const value = src[field];
    if (field === 'callId' || field === 'name') {
      if (typeof value === 'string' && value !== '') out[field] = value;
    } else if (field === 'summary') {
      out.summary = typeof value === 'string' ? value : '';
    } else if (field === 'state') {
      if (typeof value === 'string' && STEP_STATE.has(value)) out.state = value;
    } else if (field === 'subSteps') {
      if (Array.isArray(value)) out.subSteps = value;
    } else if (Number.isSafeInteger(value)) {
      out[field] = value;
    }
  }
  return out;
}

/**
 * 有界翻历史，把目标这一轮的事件收齐。
 *
 * 每页按 seq 排序后 unshift 到前面，结果全局按最老→最新。认到这一轮的 `turn/start`、或翻到
 * 更小的轮号、或宿主没有更早页了就停；翻到页数上限还没到轮首就标记 `truncated`。
 * `found` 只看有没有这一轮的事件，没有就交由调用方回 404。
 */
async function loadTurnEvents(ctx, sessionId, turn, address, signal) {
  const events = [];
  let beforeSeq;
  let truncated = false;
  for (let page = 0; page < HISTORY_PAGES; page += 1) {
    if (signal?.aborted) throw abortedError();
    const { value, error } = unwrap(await callSessions(ctx, 'history', {
      sessionId,
      ...address,
      maxMessages: HISTORY_MESSAGES,
      ...(beforeSeq !== undefined ? { beforeSeq } : {}),
    }, 'mobile', signal));
    if (signal?.aborted) throw abortedError();
    if (error) throw error;
    const entries = value && Array.isArray(value.events) ? value.events : [];
    const batch = entries
      .map((entry) => (entry && entry.event ? entry.event : entry))
      .filter(Boolean)
      .sort((a, b) => (a.seq ?? Infinity) - (b.seq ?? Infinity));
    events.unshift(...batch);
    const atStart = batch.some((event) => event && event.type === 'turn/start' && event.data && event.data.turn === turn);
    const beforeTurn = batch.some((event) => event && event.data && typeof event.data.turn === 'number' && event.data.turn < turn);
    if (atStart || beforeTurn) break;
    if (!value || value.hasMore !== true) break;
    const seqs = batch.map((event) => event.seq).filter(Number.isSafeInteger);
    const oldest = seqs.length ? Math.min(...seqs) : null;
    if (oldest === null || oldest === beforeSeq) {
      truncated = true;
      break;
    }
    beforeSeq = oldest;
    if (page === HISTORY_PAGES - 1) truncated = true;
  }
  const found = events.some((event) => event && event.data && typeof event.data.turn === 'number' && event.data.turn === turn);
  return { events, found, truncated };
}

/**
 * 取一页：没有游标就给最新的 `limit` 步；带游标就给它之前那 `limit` 步。
 *
 * `hasMore` 由「这一页之前还有没有步骤」决定 —— 窗口里还有更老的（`start > 0`）或历史没翻完
 * （`truncated`）才算 true；空页恒 false，不给 nextCursor，免得 App 空跑。
 */
async function fetchTurnSteps(ctx, { sessionId, turn, cursor, limit, address, signal }) {
  let steps;
  let truncated = false;
  const liveTurn = liveStepsTurnOf(ctx, sessionId);
  if (liveTurn === turn) {
    steps = liveStepsOf(ctx, sessionId).map((entry) => publicStep(entry.step));
  } else {
    const loaded = await loadTurnEvents(ctx, sessionId, turn, address, signal);
    if (!loaded.found) return null;
    truncated = loaded.truncated;
    steps = stepsFromEvents(loaded.events, turn)
      // 与 history-derive 的 collectSteps 同口径：问一次就落成问答气泡，不算过程步。
      .filter((entry) => !(entry.step && entry.step.name === 'ask_user_question'))
      .map((entry) => publicStep(entry.step));
  }

  const count = steps.length;
  let end = count;
  if (cursor !== null && cursor !== undefined) {
    const parsed = parseCursor(cursor);
    if (!parsed) throw Object.assign(new Error('游标无效'), { code: 'bad-request' });
    const at = steps.findIndex((step) => sameIdentity(step, parsed));
    if (at < 0) throw Object.assign(new Error('游标无效'), { code: 'bad-request' });
    end = at;
  }
  const start = Math.max(0, end - limit);
  const page = steps.slice(start, end);
  const body = {
    steps: page,
    hasMore: page.length > 0 && (start > 0 || truncated),
    count,
    bytes: JSON.stringify(page).length,
  };
  if (page.length > 0) body.nextCursor = stepIdentity(page[0]);
  return body;
}

/**
 * `GET /api/mobile/v1/session/turn-steps?sessionId=…&turn=…&cursor=…&limit=…`。
 *
 * 子代理会话额外带 `parentSessionId` + `mode`，判据与 `/session/step` 完全一致。
 */
async function handleTurnSteps(ctx, req, res) {
  const url = new URL(req.url, 'http://x');
  const sessionId = strParam(url, 'sessionId');
  if (!sessionId) return sendJson(res, 400, badRequest('缺少 sessionId'));
  const turn = intParam(url, 'turn');
  if (turn === null || turn < 1) return sendJson(res, 400, badRequest('需要 sessionId 和有效的正整数 turn'));

  let limit = DEFAULT_LIMIT;
  const rawLimit = url.searchParams.get('limit');
  if (rawLimit !== null && rawLimit !== '') {
    if (!/^\d+$/.test(rawLimit)) return sendJson(res, 400, badRequest('limit 必须是 1..200 的整数'));
    limit = Number(rawLimit);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      return sendJson(res, 400, badRequest('limit 必须是 1..200 的整数'));
    }
  }
  const cursor = url.searchParams.get('cursor');
  const parentSessionId = url.searchParams.get('parentSessionId');
  const mode = url.searchParams.get('mode');
  const hasSubagentAddress = parentSessionId !== null || mode !== null;
  if (hasSubagentAddress && (
    typeof parentSessionId !== 'string' || parentSessionId.trim() === ''
    || (mode !== 'one-shot' && mode !== 'continuable')
  )) {
    return sendJson(res, 400, badRequest('子代理会话需要 parentSessionId 和有效 mode'));
  }
  const address = hasSubagentAddress ? { parentSessionId, mode } : {};
  const signal = requestSignal(res);
  try {
    const result = await fetchTurnSteps(ctx, { sessionId, turn, cursor, limit, address, signal });
    if (signal.aborted) return;
    if (!result) {
      return sendJson(res, 404, {
        ok: false,
        error: { code: 'turn-not-found', message: '这一轮的步骤已经不在电脑上了' },
      });
    }
    return sendJson(res, 200, { ok: true, ...result });
  } catch (error) {
    if (signal.aborted) return;
    const normalized = normalizeError(error, '取这一轮的步骤失败');
    return sendJson(res, historyStatus(normalized), { ok: false, error: normalized });
  }
}

module.exports = {
  DEFAULT_LIMIT,
  MAX_LIMIT,
  HISTORY_MESSAGES,
  HISTORY_PAGES,
  stepIdentity,
  parseCursor,
  publicStep,
  loadTurnEvents,
  fetchTurnSteps,
  handleTurnSteps,
};
