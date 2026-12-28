// 同号会话的旧 Agent 历史迟到时，当前列表不采纳其预览和收尾事件。
'use strict';

// 2026-12-15：同一版本直接复用镜像正文派生的最后一句，不再二次读 history。
/**
 * 会话列表的「最后一条消息」预览：为最近 / 运行中的会话补一次 history 折叠。
 *
 * 会话列表的标题与行数据都来自宿主 `sessions.list` 摘要，只有 `lastMessage` 要读日志，
 * 属于重活，所以只对预览子集做（见 sessions.js 的 SESSIONS_PREVIEW_LIMIT）。
 *
 * 同一份预览按会话指纹复用：运行中的会话 `updatedAt` 几乎每轮都在变，指纹于是每轮都变，
 * 10 秒的列表缓存一到期就要为每个运行中会话重读一次 history；一轮生成里手机侧 15s
 * 轮询会反复撞上「指纹变了但预览内容其实没变」的中间态，所以另加一个更短的窗口。
 * 非运行中的会话仍走指纹判定（它们的 updatedAt 不变，指纹不变，本来就不会重读）。
 */

const { callSessions } = require('./rpc.js');
const { sessionListSource } = require('./agent-identity.js');
const { unwrap } = require('./envelope.js');
const { deriveMessages, lastMessageOf } = require('./history-derive.js');
const {
  sessionPreviewStateOf, sessionPreviewInFlightStateOf, sessionPreviewClockOf, mirrorHistoryStateOf,
} = require('./session-cache.js');

/** 补预览时拉取的消息条数（低到足够取最后一条预览，避免每次重活）。 */
const HISTORY_FOR_ENRICH = 10;
/** 运行中会话的预览重读下限。 */
const RUNNING_PREVIEW_MIN_INTERVAL_MS = 3000;

function sessionPreviewFingerprint(summary) {
  return `${summary.updatedAt || 0}:${summary.running ? 'running' : 'idle'}:${summary.blank ? 'blank' : 'content'}`;
}

/** 把一条已派生消息里的最后一句写进预览缓存；镜像正文与本次 10 条读取共用这一处。 */
function rememberSessionPreview(ctx, summary, messages) {
  const last = lastMessageOf(messages || []);
  const lastMessage = last ? { role: last.role, text: last.text.slice(0, 200), at: last.time } : null;
  sessionPreviewStateOf(ctx, sessionListSource(ctx)).set(summary.sessionId, { fingerprint: sessionPreviewFingerprint(summary), lastMessage });
  return lastMessage;
}

/**
 * Read one preview at most once per unchanged session revision.
 *
 * `options.forceHistory === true` 供 monitor 的完成 / 失败补读使用：跳过预览缓存、镜像正文
 * 复用与运行中节流，真的向宿主读一次历史并返回 events；普通列表路径照旧复用缓存，不扩大
 * 列表的 history 读取量。
 */
async function sessionPreviewFor(ctx, summary, options = {}) {
  const forceHistory = options.forceHistory === true;
  const sessionId = summary.sessionId;
  const fingerprint = sessionPreviewFingerprint(summary);
  const source = sessionListSource(ctx);
  const cache = sessionPreviewStateOf(ctx, source);
  const cached = cache.get(sessionId);
  if (!forceHistory && cached?.fingerprint === fingerprint) return { events: [], lastMessage: cached.lastMessage };

  const inFlight = sessionPreviewInFlightStateOf(ctx, source);
  const existing = inFlight.get(sessionId);
  if (existing?.fingerprint === fingerprint) return existing.promise;
  if (!forceHistory) {
    // 镜像已经为同一版本读过 200 条正文：最后一句直接从那份快照派生，不再另读 10 条。
    // 镜像指纹多一段 limit，前两段（updatedAt:running）就是同一版本的判据。
    const mirror = mirrorHistoryStateOf(ctx, source).get(sessionId);
    const mirrorPrefix = `${summary.updatedAt || 0}:${summary.running ? 'running' : 'idle'}:`;
    if (mirror && mirror.body && mirror.body.ok && typeof mirror.fingerprint === 'string'
      && mirror.fingerprint.startsWith(mirrorPrefix)) {
      return { events: [], lastMessage: rememberSessionPreview(ctx, summary, mirror.body.items) };
    }
    // 运行中会话的节流（见 RUNNING_PREVIEW_MIN_INTERVAL_MS）：窗口内复用上一次预览，
    // 不为「updatedAt 又动了一下」再读一遍日志。返回空 events 与 cache-hit 分支一致
    // ——完成态确认只在真正读回历史时进行，本轮不复用它的边沿判定。
    const clock = sessionPreviewClockOf(ctx, source);
    if (cached && summary.running && Date.now() - (clock.get(sessionId) || 0) < RUNNING_PREVIEW_MIN_INTERVAL_MS) {
      return { events: [], lastMessage: cached.lastMessage };
    }
    clock.set(sessionId, Date.now());
  }

  const promise = Promise.resolve(callSessions(ctx, 'history', {
    sessionId,
    maxMessages: HISTORY_FOR_ENRICH,
  })).then((response) => {
    if (cache !== sessionPreviewStateOf(ctx, sessionListSource(ctx))) return { events: [], lastMessage: null };
    const h = unwrap(response);
    if (h.error) return { events: [], lastMessage: null };
    const events = (h.value && h.value.events) || [];
    const messages = deriveMessages(events);
    const lastMessage = rememberSessionPreview(ctx, summary, messages);
    return { events, lastMessage };
  }).finally(() => {
    if (inFlight.get(sessionId)?.promise === promise) inFlight.delete(sessionId);
  });
  inFlight.set(sessionId, { fingerprint, promise });
  return promise;
}

module.exports = {
  HISTORY_FOR_ENRICH, RUNNING_PREVIEW_MIN_INTERVAL_MS,
  sessionPreviewFingerprint, sessionPreviewFor, rememberSessionPreview,
};
