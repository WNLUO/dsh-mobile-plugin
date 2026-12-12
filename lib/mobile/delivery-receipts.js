// 宿主收下的回执落盘：插件重启后，回查仍认得出「收下了、正文还没写出」那一发。
// 从 session-cache.js 拆出来，让那份按 ctx 隔离的状态表保持零依赖的叶子。
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { dshHome } = require('../shared/paths.js');
const { sendIdempotencyStateOf } = require('./session-cache.js');

const DELIVERY_RECEIPT_VERSION = 1;
const DELIVERY_RECEIPT_TTL_MS = 3 * 24 * 60 * 60 * 1000;
const DELIVERY_RECEIPT_FILE = 'session-delivery-receipts.json';

/** 回执落盘位置：沿用插件其它状态的 `<DSH_HOME>/storages/mobile-plugin/` 约定。 */
function deliveryReceiptFile() {
  return path.join(dshHome(), 'storages', 'mobile-plugin', DELIVERY_RECEIPT_FILE);
}

/** 读整份回执表：文件不在、读不动、形状不对都当空表，异常不交给回查。 */
function readReceipts(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const entries = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.entries : null;
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return {};
    return entries;
  } catch {
    return {};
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
    if (entry && typeof entry === 'object' && Number.isFinite(entry.acceptedAt) && entry.acceptedAt > cutoff) {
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
function rememberHostAccepted(key, at = Date.now()) {
  try {
    const file = deliveryReceiptFile();
    const entries = liveReceipts(readReceipts(file), at);
    entries[key] = { acceptedAt: at };
    saveReceipts(file, entries);
  } catch {
    /* 第三道防线写不进去，不改变这次发送的结果 */
  }
}

/**
 * 回查用：这一投递身份是不是已经被宿主收下过（按 ctx 看内存表 + 看盘）。
 *
 * 内存表只认拿到成功信封的那一条（`accepted`），还在飞的不算 —— 那种时候把手机端的发件箱
 * 划掉，请求一失败就真丢了。盘上的回执是同一件事的持久副本，插件重启后靠它接手。
 * 文件坏 / 不存在 / 过期都当没收到，绝不抛给回查路由。
 */
function wasHostAccepted(ctx, key, at = Date.now()) {
  try {
    const record = sendIdempotencyStateOf(ctx).get(key);
    if (record && record.accepted === true) return true;
    const entry = readReceipts(deliveryReceiptFile())[key];
    return Boolean(entry && typeof entry === 'object' && Number.isFinite(entry.acceptedAt) && entry.acceptedAt > at - DELIVERY_RECEIPT_TTL_MS);
  } catch {
    return false;
  }
}

module.exports = {
  rememberHostAccepted,
  wasHostAccepted,
  DELIVERY_RECEIPT_TTL_MS,
};
