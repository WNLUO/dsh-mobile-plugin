// 重启恢复上一轮事实时保留厂商未确认的结束原因。
// 2026-12-15：桌面读过的全局水位单独记账，手机自己的已读水位不再冒充它。
'use strict';

/**
 * 「已读回执」台账：哪个会话在什么时候被读过，桌面端据此清掉自己的未读绿点。
 *
 * 两端的绿点来自两份互不相干的状态：手机端是宿主按设备保存的已读水位（completion.js 现算），
 * 桌面端是渲染进程内存里的 `UiSession.completionUnread`（不落盘、不过服务端），所以手机上点开
 * 一个会话，桌面那份完全不知情。这里补那条通道：有人在任一端读过，宿主就记一条
 * `sessionId → readAt` 水位；客户端半边每 2 秒拉一次，对水位前进过的会话做瞬时 retain +
 * release，借桌面自己的 `reconcileStatus()` 把绿点摘掉。
 *
 * 宿主自己也读这本账：`readAtOf` 让进程重启后的已读水位从盘上补回来，「读过」不随进程消失。
 * 存 readAt 而不是布尔：冲突策略是 last-write-wins；「读完又来一轮」由 completion.js 的条目
 * 重建语义保证能重新亮起来。
 */

const fs = require('node:fs');
const path = require('node:path');
const paths = require('./shared/paths');
const { MAX_FAILED_TURNS } = require('./mobile/recent-failures.js');

/** 单个 sessionId 长度上限；超长的一律丢弃（真实 id 只有十几字节）。 */
const MAX_ID_LENGTH = 200;
/** 台账条目数上限：超出时按 readAt 保留最新的，防止文件无限增长。 */
const MAX_ENTRIES = 512;

/** 「上一轮事实」的条目上限，与已读水位同量级。 */
const MAX_TURN_ENTRIES = 512;

/** 台账文件：$DSH_HOME/read-receipts.json（DSH_HOME 在调用时解析，便于测试注入）。 */
function stateFile() {
  return path.join(paths.dshHome(), 'read-receipts.json');
}

/** null = 台账还没写过任何一条；否则 { readAt, allReadAt, lastTurn } 三段。 */
let cached = null;
let loaded = false;

/**
 * 归一化台账：只保留「合法的 sessionId → 有限正数 readAt」，并按 readAt 截到 MAX_ENTRIES。
 * 形状不对返回 null（调用方按「还没有台账」处理，不报错）。
 */
function normalizeReceipts(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const entries = [];
  for (const rawKey of Object.keys(input)) {
    const value = input[rawKey];
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) continue;
    const key = rawKey.trim();
    if (!key || key.length > MAX_ID_LENGTH) continue;
    entries.push([key, value]);
  }
  entries.sort((a, b) => b[1] - a[1]);
  const out = {};
  for (const [key, value] of entries.slice(0, MAX_ENTRIES)) out[key] = value;
  return out;
}

function load() {
  if (loaded) return cached;
  loaded = true;
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    const readAt = normalizeReceipts(raw && raw.readAt);
    const allReadAt = normalizeReceipts(raw && raw.allReadAt);
    const lastTurn = normalizeTurns(raw && raw.lastTurn);
    if (!readAt && !allReadAt && !lastTurn) {
      cached = null;
      return cached;
    }
    cached = { readAt: readAt || {}, allReadAt: allReadAt || {}, lastTurn: lastTurn || {} };
  } catch {
    // 文件不存在 / 损坏都按「还没有台账」处理：客户端半边这轮就什么都不做。
    cached = null;
  }
  return cached;
}

/**
 * 归一化「上一轮事实」：`sessionId → { turn, endedAt, status, code?, message? }`。
 *
 * 为什么它也要落盘：手机侧补投的判据是「这一轮什么时候结束的、成没成」，而宿主那张
 * `lastTurnFacts` 只在内存里。电脑一重启（更新插件、断电、宿主换代）事实就没了，
 * `/monitor` 不再带 `lastTurn`，手机那条补投判据整段失效 —— 电脑和手机一起重启正是
 * 最常见的组合。存的是事实，不是「谁看过」：与设备无关，所以不按设备分键。
 */
function normalizeFailedTurns(input) {
  if (!Array.isArray(input)) return [];
  const byTurn = new Map();
  for (const value of input) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const turn = Number(value.turn);
    const endedAt = Number(value.endedAt);
    if (!Number.isInteger(turn) || turn < 0 || !Number.isFinite(endedAt) || endedAt <= 0) continue;
    const entry = { turn, endedAt };
    if (typeof value.code === 'string') entry.code = value.code;
    if (typeof value.message === 'string') entry.message = value.message;
    byTurn.set(turn, entry);
  }
  return [...byTurn.values()].sort((a, b) => a.endedAt - b.endedAt).slice(-MAX_FAILED_TURNS);
}

function normalizeTurns(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const entries = [];
  for (const rawKey of Object.keys(input)) {
    const value = input[rawKey];
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const key = rawKey.trim();
    if (!key || key.length > MAX_ID_LENGTH) continue;
    const turn = Number(value.turn);
    if (!Number.isInteger(turn) || turn < 0) continue;
    const endedAt = Number(value.endedAt);
    if (!Number.isFinite(endedAt) || endedAt <= 0) continue;
    const status = typeof value.status === 'string' ? value.status : '';
    if (!status) continue;
    const entry = { turn, endedAt, status };
    if (value.endReason === 'unconfirmed') entry.endReason = value.endReason;
    if (typeof value.code === 'string') entry.code = value.code;
    if (typeof value.message === 'string') entry.message = value.message;
    const failedTurns = normalizeFailedTurns(value.failedTurns);
    if (failedTurns.length > 0) entry.failedTurns = failedTurns;
    const lastSuccessAt = Number(value.lastSuccessAt);
    if (Number.isFinite(lastSuccessAt) && lastSuccessAt > 0) entry.lastSuccessAt = lastSuccessAt;
    entries.push([key, entry]);
  }
  // 只留结束时刻最新的那些：事实表的用处是「最近一轮」，旧的不值得占位。
  entries.sort((a, b) => b[1].endedAt - a[1].endedAt);
  const out = {};
  for (const [key, value] of entries.slice(0, MAX_TURN_ENTRIES)) out[key] = value;
  return out;
}

/** 当前台账的副本；从未写过时返回 null。 */
function snapshot() {
  const value = load();
  if (!value) return null;
  return { readAt: { ...value.readAt } };
}

function persist(readAt) {
  persistAll(readAt, load()?.lastTurn || {}, load()?.allReadAt || {});
}

/** 三段账一起落盘：它们住在同一个文件里，各写各的会把别的段抹掉。 */
function persistAll(readAt, lastTurn, allReadAt) {
  const file = stateFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ readAt, allReadAt, lastTurn }, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  cached = { readAt, allReadAt, lastTurn };
  loaded = true;
}

/**
 * 这条会话最近一次被读的时刻；台账里没有就是 0。
 *
 * 宿主自己也读这份台账：`lib/mobile/session-last-turn.js` 在进程重启后靠它把设备无关的
 * 已读水位补回内存（那张表按 ctx 隔离、进程一换就空）。所以这本台账记的必须是「谁读过
 * 都算」—— 手机点开与桌面点开两条路都要走到 `recordRead`。
 */
function readAtOf(sessionId) {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!id) return 0;
  const current = load();
  const value = current ? current.readAt[id] : undefined;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** 桌面读过的水位：手机上的旧提醒按它一起清，手机自己读不推进它。 */
function allReadAtOf(sessionId) {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!id) return 0;
  const current = load();
  const value = current ? current.allReadAt[id] : undefined;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * 记一条已读：`sessionId` 在 `now` 被读过。返回 `{ sessionId, readAt, changed }`。
 *
 * 水位**只前进不后退**：`now` 不比已记的小就保留原值，`changed` 为 false。
 * 这样客户端半边可以拿「本地见过的最大 readAt」当游标，重复读同一个会话不会
 * 反复触发桌面侧的清除动作。
 */
function recordRead(sessionId, now = Date.now()) {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!id || id.length > MAX_ID_LENGTH) {
    return { sessionId: id, readAt: 0, changed: false };
  }
  const at = Number.isFinite(now) && now > 0 ? now : Date.now();
  const current = load();
  const previous = current ? current.readAt[id] : undefined;
  if (typeof previous === 'number' && previous >= at) {
    return { sessionId: id, readAt: previous, changed: false };
  }
  const next = { ...(current ? current.readAt : {}), [id]: at };
  const pruned = normalizeReceipts(next);
  persist(pruned || { [id]: at });
  return { sessionId: id, readAt: at, changed: true };
}

/**
 * 桌面读过：同时记任一端回执（桌面客户端半边要看到）和「所有设备都读过」的水位。
 * 返回「所有设备水位」是否前进。
 */
function recordAllRead(sessionId, now = Date.now()) {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!id || id.length > MAX_ID_LENGTH) return false;
  const at = Number.isFinite(now) && now > 0 ? now : Date.now();
  const current = load();
  recordRead(id, at);
  const previous = current ? current.allReadAt[id] : undefined;
  if (typeof previous === 'number' && previous >= at) return false;
  const next = normalizeReceipts({ ...(load()?.allReadAt || {}), [id]: at });
  const latest = load() || { readAt: {}, lastTurn: {} };
  persistAll(latest.readAt, latest.lastTurn, next || { [id]: at });
  return true;
}

/**
 * 这条会话的「上一轮事实」；台账里没有就返回 undefined。
 *
 * 用途与 `readAtOf` 同一条理由：宿主那张 `lastTurnFacts` 按 ctx 隔离、进程一换就空，
 * 而手机侧的补投判据要的正是「这一轮什么时候结束的、成没成」。电脑重启之后从这份台账
 * 补回内存，`/monitor` 才继续带 `lastTurn`。
 */
function turnOf(sessionId) {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!id) return undefined;
  const current = load();
  const value = current ? current.lastTurn[id] : undefined;
  if (!value || typeof value !== 'object') return undefined;
  return { ...value };
}

/** 同一个结束时刻只允许给旧版 incomplete 补上明确的原因待核对标志。 */
function acceptsTurnFact(previous, fact) {
  if (!previous || fact.turn > previous.turn) return true;
  return fact.turn === previous.turn && (fact.endedAt > previous.endedAt ||
    (fact.endedAt === previous.endedAt && fact.status === 'incomplete' && previous.status === 'incomplete' &&
      previous.endReason !== 'unconfirmed' && fact.endReason === 'unconfirmed'));
}

/**
 * 记一条「上一轮事实」。只前进不后退：轮次更小、或同一轮结束时刻更早的一律丢弃
 * （同一轮会被列表折叠、监控折叠、事件流三条路各记一次）。
 */
function recordTurn(sessionId, fact) {
  const id = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!id || id.length > MAX_ID_LENGTH || !fact || typeof fact !== 'object') return false;
  const turn = Number(fact.turn);
  const endedAt = Number(fact.endedAt);
  const status = typeof fact.status === 'string' ? fact.status : '';
  if (!Number.isInteger(turn) || turn < 0 || !Number.isFinite(endedAt) || endedAt <= 0 || !status) return false;
  const current = load();
  const previous = current ? current.lastTurn[id] : undefined;
  if (!acceptsTurnFact(previous, { ...fact, turn, endedAt })) return false;
  const entry = { turn, endedAt, status };
  if (fact.endReason === 'unconfirmed') entry.endReason = fact.endReason;
  if (typeof fact.code === 'string') entry.code = fact.code;
  if (typeof fact.message === 'string') entry.message = fact.message;
  const failedTurns = normalizeFailedTurns(fact.failedTurns);
  if (failedTurns.length > 0) entry.failedTurns = failedTurns;
  const lastSuccessAt = Number(fact.lastSuccessAt);
  if (Number.isFinite(lastSuccessAt) && lastSuccessAt > 0) entry.lastSuccessAt = lastSuccessAt;
  const next = normalizeTurns({ ...(current ? current.lastTurn : {}), [id]: entry });
  persistAll(current ? { ...current.readAt } : {}, next || { [id]: entry }, current ? { ...current.allReadAt } : {});
  return true;
}

module.exports = { stateFile, snapshot, recordRead, readAtOf, recordAllRead, allReadAtOf, turnOf, recordTurn, acceptsTurnFact };
