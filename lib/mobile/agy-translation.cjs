// 2026-12-14：可选的 dsh-agy-link 译文显示（relay.json 的 agyTranslationEnabled，默认关）。打开后，宿主里
// dsh-agy-link 写下的 `plugin:agy-link/translation` 事件（{ messageId, text }）会把对应回复的正文换成译文，
// 原文作为本轮「过程」里的一步「查看原文」随时可展开；移动协议改不了已发出的消息，所以在投影
// assistant/message 时替换（历史、快照、直播与回放同一套），收到新译文时让手机按 resync 重取。
// 关着时所有入口原样放行：不登记、不改写、不触发 resync，与没有这个模块时逐字一致。
'use strict';

/** 开关取值器：装配层在 apply 时注入（读 relay.json 状态），没注入就当关。 */
let enabledOf = () => false;
function configureTranslation({ enabled } = {}) { enabledOf = typeof enabled === 'function' ? enabled : () => false; }
function translationEnabled() { try { return enabledOf() === true; } catch { return false; } }

const TRANSLATION_EVENT = 'plugin:agy-link/translation';
const TRANSLATION_MARK = '\n\n✦ Gemini 译文 · 原文：展开本轮「过程」中的「查看原文」';
// A reserved process index avoids shifting real reasoning/tool block locations.
const ORIGINAL_INDEX = 2147483647;
const MAX_PER_SESSION = 500, MAX_SESSIONS = 256;
const sessions = new Map();
// Numeric high-water marks outlive body/session eviction; no translation text is retained here.
const latestSeqs = new Map();
// 本页译文挂在页内事件副本的不可枚举 Symbol 上：随副本一起回收，不进 JSON、不被展开复制；
// 不用模块级 WeakMap，因为 mobile/ 下的 WeakMap 只许出现在 session-cache.js / rpc.js（module-split 守卫）。
const PAGE_TRANSLATION = Symbol('agy-page-translation');
const savedOf = event => (event && typeof event === 'object' ? event[PAGE_TRANSLATION] : undefined);
function saveOn(target, saved) {
  if (target && typeof target === 'object' && Object.isExtensible(target)) Object.defineProperty(target, PAGE_TRANSLATION, { value: saved, configurable: true, writable: true, enumerable: false });
}
let revision = 0;

function validTranslation(event) {
  return translationEnabled() && event?.type === TRANSLATION_EVENT && Number.isSafeInteger(event.seq) && event.seq >= 0
    && typeof event.data?.messageId === 'string' && event.data.messageId !== ''
    && typeof event.data.text === 'string' && event.data.text.trim() !== '';
}

function noteTranslation(sessionId, event, page) {
  if (!validTranslation(event)) return false;
  const { messageId, text } = event.data;
  const knownSeq = latestTranslationSeq(sessionId, messageId);
  if (knownSeq !== undefined && event.seq < knownSeq) return false;
  const value = { seq: event.seq, text };
  if (page && !(page.get(messageId)?.seq >= event.seq)) page.set(messageId, value);
  if (!sessionId) return false;
  let latest = latestSeqs.get(sessionId);
  if (!latest) latestSeqs.set(sessionId, latest = new Map());
  latest.set(messageId, event.seq);
  let bucket = sessions.get(sessionId);
  if (!bucket) bucket = { entries: new Map() };
  sessions.delete(sessionId);
  sessions.set(sessionId, bucket);
  while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
  if (bucket.entries.get(messageId)?.seq >= event.seq) return false;
  bucket.entries.set(messageId, value);
  if (bucket.entries.size > MAX_PER_SESSION) {
    let oldestId, oldestSeq = Infinity;
    for (const [id, item] of bucket.entries) {
      if (item.seq < oldestSeq) { oldestId = id; oldestSeq = item.seq; }
    }
    bucket.entries.delete(oldestId);
  }
  if (!bucket.entries.has(messageId) && !(knownSeq !== undefined && event.seq > knownSeq)) return false;
  latest.version = ++revision;
  return true;
}

function noteTranslations(sessionId, events) {
  if (!translationEnabled()) return new Map();
  // Keep the entire current page even when it exceeds the persistent cache cap.
  const page = new Map(sessions.get(sessionId)?.entries);
  for (const entry of events || []) noteTranslation(sessionId, entry?.event || entry, page);
  for (const entry of events || []) {
    const event = entry?.event || entry;
    const saved = savedOf(event);
    if (saved && saved.sessionId === sessionId && saved.messageId === event?.data?.message?.id
      && !(page.get(saved.messageId)?.seq >= saved.value.seq)) page.set(saved.messageId, saved.value);
  }
  for (const [id, value] of page) {
    if (value.seq < latestTranslationSeq(sessionId, id)) page.delete(id);
  }
  return page;
}

function latestTranslationSeq(sessionId, messageId) { return latestSeqs.get(sessionId)?.get(messageId); }

function rememberPageTranslations(sessionId, events, values) {
  return events.map(entry => {
    const event = entry?.event || entry;
    const messageId = event?.type === 'assistant/message' ? event.data?.message?.id : null;
    const value = values.get(messageId);
    if (!value) return entry;
    // Page-owned keys cannot pin text for the lifetime of a host's durable event object.
    const copy = { ...event };
    saveOn(copy, { sessionId, messageId, value });
    return entry?.event ? { ...entry, event: copy } : copy;
  });
}

// Attachment resolution can clone an event; keep page-local recovery without touching its wire data.
function carryTranslation(source, target) {
  const saved = savedOf(source);
  if (saved) saveOn(target, saved);
  return target;
}

function pageTranslationVersion(events, values) {
  return events.map(entry => {
    const event = entry?.event || entry;
    return event?.type === 'assistant/message' ? (values.get(event.data?.message?.id)?.seq ?? -1) : '';
  }).join(',');
}

function translationVersion(sessionId) { return translationEnabled() ? latestSeqs.get(sessionId)?.version || 0 : 0; }
function originalText(content) {
  return content.filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text).join('');
}

function translateEvent(sessionId, event, page = sessions.get(sessionId)?.entries) {
  if (!translationEnabled()) return event;
  const message = event?.type === 'assistant/message' ? event.data?.message : null;
  let value = page?.get(message?.id);
  const saved = savedOf(event);
  if (saved && saved.sessionId === sessionId && saved.messageId === message?.id
    && !(value?.seq >= saved.value.seq)) value = saved.value;
  if (value && value.seq < latestTranslationSeq(sessionId, message?.id)) return event;
  if (!value || !Array.isArray(message?.content)) return event;
  const original = originalText(message.content);
  const at = message.content.findIndex(block => block?.type === 'text');
  if (at < 0 || !original) return event;
  // Preserve real block indices with null slots; wire-cut and parseBlocks omit them.
  const content = message.content.map((block, index) => block?.type === 'text'
    ? (index === at ? { ...block, text: value.text + TRANSLATION_MARK } : null) : block);
  content.push({ type: 'reasoning', text: original, agyOriginal: true });
  return { ...event, data: { ...event.data, message: { ...message, content } } };
}

module.exports = { configureTranslation, translationEnabled, TRANSLATION_EVENT, TRANSLATION_MARK, ORIGINAL_INDEX, MAX_PER_SESSION, MAX_SESSIONS,
  validTranslation, noteTranslation, noteTranslations, translationVersion, originalText, translateEvent,
  latestTranslationSeq, rememberPageTranslations, carryTranslation, pageTranslationVersion };
