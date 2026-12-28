// 注册命令单独保留处理方式与状态，丢失回包后按同一投递键读取。
// 在途编号与兼容桥回落索引按 ctx 挂在 session-cache.js，不另立模块级 WeakMap。
// 子代理按原父子地址和客户端投递号保存受理回执，兼容宿主重编号和空值回执。
// 宿主收下的回执落盘：插件重启后，回查仍认得出「收下了、正文还没写出」那一发。
// 从 session-cache.js 拆出来，让那份按 ctx 隔离的状态表保持零依赖的叶子。
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { dshHome } = require('../shared/paths.js');
const { sendIdempotencyStateOf, deliveryPendingOf, deliveryFallbacksOf } = require('./session-cache.js');
const { sessionListSource } = require('./agent-identity.js');

const DELIVERY_RECEIPT_VERSION = 1;
const DELIVERY_RECEIPT_TTL_MS = 3 * 24 * 60 * 60 * 1000;
const DELIVERY_RECEIPT_FILE = 'session-delivery-receipts.json';
const legacyRejections = new Set(['bad-request', 'unauthorized', 'forbidden', 'host-unsupported', 'agent-busy', 'session-busy',
  'gateway-arguments-invalid', 'gateway-input-invalid', 'gateway-bad-request', 'subagent-not-found', 'subagent-not-resumable',
  'subagent-parent-unavailable', 'subagent-prompt-unsupported', 'subagent-busy']);

function sessionDeliveryKey(sessionId, clientMessageId) {
  // 保留可无歧义拆开的旧键；其余用二元组，与子代理三元组互不相撞。
  return !sessionId.startsWith('[') && !sessionId.includes(':') && !clientMessageId.includes(':')
    ? `${sessionId}:${clientMessageId}` : JSON.stringify([sessionId, clientMessageId]);
}

function subagentDeliveryKey(parentSessionId, childSessionId, clientMessageId) {
  return JSON.stringify([parentSessionId, childSessionId, clientMessageId]);
}

function deliverySourceOf(ctx) {
  try { return sessionListSource(ctx); } catch { return ''; }
}

function deliveryKeyOf(ctx, sessionId, clientMessageId, parentSessionId = '', source = deliverySourceOf(ctx)) {
  if (source !== 'dsh') return JSON.stringify(['session-delivery', source, parentSessionId, sessionId, clientMessageId]);
  return parentSessionId ? subagentDeliveryKey(parentSessionId, sessionId, clientMessageId) : sessionDeliveryKey(sessionId, clientMessageId);
}

// 兼容桥可能在新请求被明确拒于派发前才回落到旧调用。按同一 signal 找回原号，不改宿主请求体。
function trackChildFallback(signal, ctx, key) {
  const fallbacks = deliveryFallbacksOf(ctx);
  fallbacks.set(signal, { ctx, key });
  signal?.addEventListener?.('abort', () => fallbacks.delete(signal), { once: true });
}
function callChildFallback(ctx, signal, call) {
  const fallbacks = deliveryFallbacksOf(ctx);
  const original = signal && fallbacks.get(signal);
  if (original) fallbacks.delete(signal);
  return original ? callLegacyChild(original.ctx, original.key, call) : call();
}

/** 回执落盘位置：沿用插件其它状态的 `<DSH_HOME>/storages/mobile-plugin/` 约定。 */
function deliveryReceiptFile() {
  return path.join(dshHome(), 'storages', 'mobile-plugin', DELIVERY_RECEIPT_FILE);
}

/** 从未建账可读作空；坏档或读权限暂失不能擦掉可能存在的旧子代理在途记录。 */
function readReceipts(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const entries = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.entries : null;
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return null;
    return entries;
  } catch (error) {
    return error.code === 'ENOENT' ? {} : null;
  }
}

/** 原子写：同目录临时文件 + rename，写一半断电也不留半份 JSON。 */
function saveReceipts(file, entries) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({ version: DELIVERY_RECEIPT_VERSION, entries })}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** 只留收下时刻还在保留期内的条目；每次写顺手清掉过期的，文件不无限长。 */
function liveReceipts(entries, now) {
  const cutoff = now - DELIVERY_RECEIPT_TTL_MS;
  const live = {};
  for (const [key, entry] of Object.entries(entries)) {
    if (entry?.legacyPending === true || (Number.isFinite(entry?.acceptedAt) && entry.acceptedAt > cutoff)) {
      live[key] = entry;
    }
  }
  return live;
}

/**
 * 宿主回成功信封之后落盘：同步写，保证回包前账已经在盘上。
 *
 * 写不进去只放弃这一道防重，内存去重与会话历史照旧，不把一次落盘失败变成发送失败。
 */
function rememberHostAccepted(key, at = Date.now(), receipt) {
  try {
    const file = deliveryReceiptFile();
    const entries = liveReceipts(readReceipts(file), at);
    entries[key] = { acceptedAt: at, ...receipt };
    saveReceipts(file, entries);
  } catch {
    /* 第三道防线写不进去，不改变这次发送的结果 */
  }
}

function rememberCommandAccepted(ctx, key, receipt) {
  const record = sendIdempotencyStateOf(ctx).get(key);
  if (record) record.commandReceipt = receipt;
  rememberHostAccepted(key, Date.now(), receipt);
}

function legacyDispatchPending(ctx, key) {
  if (deliveryPendingOf(ctx).has(key)) return true;
  const entries = readReceipts(deliveryReceiptFile());
  return entries === null || entries[key]?.legacyPending === true;
}

function confirmLegacyDispatch(ctx, key) {
  deliveryPendingOf(ctx).delete(key);
  rememberHostAccepted(key);
}

// 老入口可能先入队、过后才写一条另编号的正文。派发前记原号，未知结果不能凭一张空页重投。
async function callLegacyChild(ctx, key, call) {
  if (wasHostAccepted(ctx, key)) return { result: { ok: true, value: {} } };
  if (legacyDispatchPending(ctx, key)) return { result: { ok: false,
    error: { code: 'response-unknown', message: '上一次子代理投递尚未确认' } } };
  const pending = deliveryPendingOf(ctx);
  pending.add(key);
  const file = deliveryReceiptFile();
  try {
    const entries = liveReceipts(readReceipts(file), Date.now());
    entries[key] = { legacyPending: true };
    saveReceipts(file, entries);
  } catch {
    pending.delete(key);
    return { result: { ok: false, error: { code: 'delivery-tracking-unavailable', message: '无法保存旧子代理的投递编号' } } };
  }
  const response = await call();
  if (response?.result?.ok === true) {
    pending.delete(key); // promptOnceFor 随即用成功回执替换盘上的在途记录。
  } else if (legacyRejections.has(String(response?.result?.error?.code).replaceAll('/', '-'))) {
    pending.delete(key);
    try {
      const entries = readReceipts(file);
      if (entries[key]?.legacyPending) { delete entries[key]; saveReceipts(file, entries); }
    } catch { /* 下一次回查仍按未确定处理 */ }
  }
  return response;
}

/**
 * 回查用：这一投递身份是不是已经被宿主收下过（按 ctx 看内存表 + 看盘）。
 *
 * 内存表只认拿到成功信封的那一条（`accepted`），还在飞的不算 —— 那种时候把手机端的发件箱
 * 划掉，请求一失败就真丢了。盘上的回执是同一件事的持久副本，插件重启后靠它接手。
 * 文件坏 / 不存在 / 过期都当没收到，绝不抛给回查路由。
 */
function hostAcceptedReceipt(ctx, key, at = Date.now()) {
  try {
    const record = sendIdempotencyStateOf(ctx).get(key);
    if (record?.accepted === true) return { delivered: true, ...record.commandReceipt };
    const entry = readReceipts(deliveryReceiptFile())[key];
    if (!Number.isFinite(entry?.acceptedAt) || entry.acceptedAt <= at - DELIVERY_RECEIPT_TTL_MS) return null;
    if (entry.handledAs !== 'command') return { delivered: true };
    const kind = entry.commandResult;
    return { delivered: true, handledAs: 'command', ...(kind === 'success' || kind === 'error' ? { commandResult: kind } : {}) };
  } catch {
    return null;
  }
}

function wasHostAccepted(ctx, key, at) {
  return hostAcceptedReceipt(ctx, key, at) !== null;
}

module.exports = {
  deliverySourceOf,
  deliveryKeyOf,
  trackChildFallback,
  callChildFallback,
  callLegacyChild,
  legacyDispatchPending,
  confirmLegacyDispatch,
  rememberHostAccepted,
  rememberCommandAccepted,
  hostAcceptedReceipt,
  wasHostAccepted,
  DELIVERY_RECEIPT_TTL_MS,
};
