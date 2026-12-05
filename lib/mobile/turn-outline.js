'use strict';

/**
 * 整会话轮次大纲（`/session/turn-outline`）：手机「轮次导航」整页的唯一数据源。
 *
 * 数据只有一份来源：宿主的 `turnOutline` 投影（`dsh-session-turn-outline` 单元）折叠出的
 * 全日志轮次表——每项只有轮号、轮首事件序号，以及有界的提问 / 回复预览。插件不自己读日志、
 * 不重算预览，也不下发正文：这里只做「投影值 → App 分页视图」的搬运与切片。
 *
 * 为什么由插件分页而不是把整份大纲一次发给手机：大纲随会话增长（CJK 每轮上限约 600 字节），
 * 几千轮的会话会把回包撑到几 MB。投影在电脑本地一次读到，按页切给手机；搜索也在这一份上做，
 * 于是「搜几千轮里的某一句」是电脑本地一次遍历 + 一页回包，不是把整段历史搬到手机上再筛。
 *
 * 游标是轮号而不是数组下标：大纲按轮号严格递增、只在尾部追加，用轮号翻页时中途新轮进来
 * 也不会把下一页顶偏。取不到投影（老宿主没挂这个单元）时回 `available: false`，App 退回
 * 已加载窗口的轮次并如实说明，不拿空数据冒充完整大纲。
 *
 * 只读、无新增能力面：投影里本来就只有轮号 / 序号 / 预览文字，工具参数、工具结果、正文都不在。
 */
const { sendJson } = require('../shared/http-util');
const { callSessions } = require('./rpc.js');
const { unwrap } = require('./envelope.js');

/** 一页默认 / 上限：手机上列表一屏十几行，100 条够翻几屏又不撑包。 */
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;

/** 查询串里的非负整数；取不到返回 null。 */
function intParam(url, name) {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === '') return null;
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * 一条投影条目 → 手机视图条目。
 *
 * `turn` / `seq` 是跳转载荷，必须安全整数；预览是装饰，坏一个退空串但轮次仍可导航。
 * 轮号 0 合法（宿主轮号从 0 起），seq 0 不会出现但仍按整数收，不为它造特殊规则。
 */
function normalizeTurn(value) {
  if (!value || typeof value !== 'object') return null;
  const { turn, seq } = value;
  if (!Number.isSafeInteger(turn) || turn < 0) return null;
  if (!Number.isSafeInteger(seq) || seq < 0) return null;
  return {
    turn,
    seq,
    prompt: typeof value.prompt === 'string' ? value.prompt : '',
    response: typeof value.response === 'string' ? value.response : '',
  };
}

/**
 * 拆宿主投影回执，取 `turnOutline` 的 wire 值。
 *
 * 投影整值按轮号严格递增；这里仍排一次序、按轮号去重——不是不信任投影，而是让这一层的
 * 分页契约（游标是轮号、页内升序）不依赖消费方记着上游的整值规则。
 * 回 `{ error }` / `{ available: false, turns: [] }` / `{ available: true, turns, asOfSeq }`。
 */
function outlineFromProjection(resp) {
  const { value, error } = unwrap(resp);
  if (error) return { error };
  const values = value && value.values;
  const raw = values && values.turnOutline;
  if (!Array.isArray(raw)) return { available: false, turns: [] };
  const turns = [];
  for (const entry of raw) {
    const turn = normalizeTurn(entry);
    if (turn) turns.push(turn);
  }
  turns.sort((left, right) => left.turn - right.turn);
  const unique = [];
  for (const turn of turns) {
    if (unique.length > 0 && unique[unique.length - 1].turn === turn.turn) continue;
    unique.push(turn);
  }
  return { available: true, turns: unique, asOfSeq: value.asOfSeq };
}

/**
 * 搜索：纯文本匹配提问与回复预览，纯数字额外按轮号精确匹配。
 *
 * 大纲里的预览本来就有界，搜它不会把工具参数或正文带进来；搜不到的轮次不猜测。
 */
function filterTurns(turns, query) {
  if (typeof query !== 'string' || query.trim() === '') return turns;
  const needle = query.trim().toLocaleLowerCase();
  if (/^\d+$/.test(needle)) {
    const turn = Number(needle);
    return turns.filter((item) => item.turn === turn);
  }
  return turns.filter((item) => item.turn.toString().includes(needle)
    || item.prompt.toLocaleLowerCase().includes(needle)
    || item.response.toLocaleLowerCase().includes(needle));
}

/**
 * 按轮号游标切一页。`cursor` 为 null 时从头开始，否则取轮号严格大于它的一段。
 * 游标回本页最后一项的轮号；空页回传入的游标，让调用方不会拿着空页反复重拉同一段。
 */
function pageOf(turns, cursor, limit) {
  let from = 0;
  if (cursor !== null) {
    const found = turns.findIndex((item) => item.turn > cursor);
    from = found < 0 ? turns.length : found;
  }
  const slice = turns.slice(from, from + limit);
  return {
    turns: slice,
    hasMore: from + slice.length < turns.length,
    nextCursor: slice.length > 0 ? slice[slice.length - 1].turn : cursor,
  };
}

async function handleTurnOutline(ctx, req, res) {
  const url = new URL(req.url, 'http://x');
  const sessionId = url.searchParams.get('sessionId');
  const bad = () => sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '缺少 sessionId' } });
  if (!sessionId || sessionId.trim() === '') return bad();

  const requestedLimit = intParam(url, 'limit');
  const limit = Math.max(1, Math.min(MAX_LIMIT, requestedLimit === null ? DEFAULT_LIMIT : requestedLimit));
  const cursor = intParam(url, 'cursor');
  const query = url.searchParams.get('q') || '';

  try {
    const outline = outlineFromProjection(await callSessions(ctx, 'projections', { sessionId }));
    if (outline.error) throw outline.error;
    if (!outline.available) {
      return sendJson(res, 200, {
        ok: true, available: false, total: 0, turns: [], hasMore: false, nextCursor: null,
      });
    }
    const filtered = filterTurns(outline.turns, query);
    const page = pageOf(filtered, cursor, limit);
    return sendJson(res, 200, {
      ok: true,
      available: true,
      total: filtered.length,
      turns: page.turns,
      hasMore: page.hasMore,
      nextCursor: page.nextCursor,
      ...(Number.isSafeInteger(outline.asOfSeq) ? { asOfSeq: outline.asOfSeq } : {}),
    });
  } catch (error) {
    const code = error && typeof error.code === 'string' ? error.code : 'host-call-failed';
    const message = error && typeof error.message === 'string' && error.message
      ? error.message : '读取轮次大纲失败';
    return sendJson(res, 502, { ok: false, error: { code, message } });
  }
}

module.exports = {
  DEFAULT_LIMIT,
  MAX_LIMIT,
  intParam,
  normalizeTurn,
  outlineFromProjection,
  filterTurns,
  pageOf,
  handleTurnOutline,
};
