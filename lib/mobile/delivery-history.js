// 命中原投递的注册命令回执时，连同处理方式一并返回。
// 回查游标按 ctx 挂在 session-cache.js 的发送幂等表里，与其它宿主进程状态同源。
// 投递回查按原地址、宿主实例和不可移动的日志切面向前翻页，只缓存读到的位置。
'use strict';

const { unwrap } = require('./envelope.js');
const { callSessions } = require('./rpc.js');
const { clientMessageIdFromSource } = require('./history-derive.js');
const { sendIdempotencyStateOf, deliveryScansOf } = require('./session-cache.js');
const { deliveryKeyOf, deliverySourceOf, hostAcceptedReceipt, wasHostAccepted, legacyDispatchPending, confirmLegacyDispatch } = require('./delivery-receipts.js');
const { SYNTHETIC_DEADLINE_MS } = require('./host-bridge/transport.js');

const DELIVERY_HISTORY_WINDOW = 200;
const PAGES_PER_READ = 3;
const MAX_SCANS = 128;
const unknown = { error: { code: 'delivery-unknown', message: '历史尚未确认这一发的投递结果' } };

function inputMessages(event) {
  if (event?.type === 'user/message') return [event.data];
  if (event?.type === 'agent/inbox/spliced') return Array.isArray(event.data?.inserted) ? event.data.inserted : [null];
  return [];
}

function readEvidence(value, target, scan) {
  const proof = value?.deliveryPage;
  if (scan.source && proof?.source !== scan.source) return null;
  if (proof && (proof.sessionId !== target.sessionId || proof.parentSessionId !== target.parentSessionId
    || proof.beforeSeq !== scan.before)) return null;
  const cursor = value?.cursor;
  const authoritative = proof?.kind === 'session-log-page-v1' && typeof proof.source === 'string' && proof.source.length > 0
    && Number.isSafeInteger(proof.availableAfter) && proof.availableAfter >= -1 && proof.availableAfter <= cursor;
  let valid = (!proof || authoritative) && Number.isSafeInteger(cursor) && cursor >= scan.floor
    && (scan.through === null || cursor === scan.through) && Array.isArray(value?.events) && typeof value.hasMore === 'boolean';
  let first = null, last = -1, ambiguous = false, hit = null;
  for (const record of Array.isArray(value?.events) ? value.events : []) {
    if (record?.event && record.type && record.type !== 'event') { valid = false; continue; }
    const event = record?.event ?? record;
    const seq = event?.seq;
    if (typeof event?.type !== 'string' || !Number.isSafeInteger(seq) || seq <= last || seq > cursor
      || (scan.before !== null && seq >= scan.before)) valid = false;
    first ??= seq;
    last = seq;
    for (const message of inputMessages(event)) {
      const userSource = !message?.source || message.source.kind === 'user';
      const id = userSource ? clientMessageIdFromSource(message?.source, message) : undefined;
      const childRpc = target.parentSessionId && userSource && !message?.clientMessageId && message?.source?.rpcId;
      if (message?.role === 'user' && (id === target.clientMessageId || childRpc === target.clientMessageId)) {
        hit = { delivered: true, ...(Number.isSafeInteger(seq) && seq >= 0 ? { seq } : {}) };
      } else if (seq > scan.floor && (target.parentSessionId || !id || message?.role !== 'user')) {
        // 旧子代理会另编一个看似正式的 ID；正文、相同文本或一个陌生号都无法排除原投递。
        ambiguous = true;
      }
    }
  }
  if (value?.hasMore === true && !(first > 0)) valid = false;
  if (scan.before !== null && first === null) valid = false;
  return { hit, valid, ambiguous, first, cursor, authoritative, source: proof?.source };
}

async function readPage(ctx, target, scan, signal) {
  const payload = { sessionId: target.sessionId, maxMessages: DELIVERY_HISTORY_WINDOW,
    ...(target.parentSessionId ? { parentSessionId: target.parentSessionId, mode: 'continuable' } : {}),
    ...(scan.before !== null ? { beforeSeq: scan.before, throughSeq: scan.through } : {}) };
  const read = async args => unwrap(await callSessions(ctx, 'history', args, 'mobile', signal));
  const result = await read({ ...payload, deliveryProbe: true });
  // 老宿主拒绝扩展的读参数时仍可以用原接口认领精确命中，不能给它补造覆盖证明。
  if (!signal.aborted && !scan.source && ['bad-request', 'arguments-invalid', 'input-invalid', 'gateway/bad-request',
    'gateway/arguments-invalid', 'gateway/input-invalid'].includes(result.error?.code)) return read(payload);
  return result;
}

async function lookupDelivery(ctx, target, signal) {
  const { sessionId, parentSessionId, clientMessageId, afterSeq } = target;
  const owner = deliverySourceOf(ctx);
  if (!owner || signal.aborted) return unknown;
  const legacyKey = `${sessionId}:${clientMessageId}`;
  const receiptKey = deliveryKeyOf(ctx, sessionId, clientMessageId, parentSessionId, owner);
  const accepted = hostAcceptedReceipt(ctx, receiptKey);
  if (accepted) return accepted;
  const key = JSON.stringify([owner, parentSessionId, sessionId, clientMessageId, afterSeq]);
  const scans = deliveryScansOf(ctx);
  let scan = scans.get(key);
  if (scan?.busy) return unknown;
  if (!scan) {
    if (scans.size >= MAX_SCANS) {
      const idle = [...scans].find(([, item]) => !item.busy);
      if (!idle) return unknown;
      scans.delete(idle[0]);
    }
    scan = { before: null, through: null, source: null, legacyHost: null, floor: afterSeq ?? -1, availableAfter: -1, ambiguous: false };
  }
  // 最近得到进展的条目排在后面。同一投递在多条线路上并发查时只有一个读者推进游标。
  scans.delete(key);
  scans.set(key, scan);
  scan.busy = true;
  const reader = new AbortController();
  const cancel = () => reader.abort();
  signal.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(cancel, SYNTHETIC_DEADLINE_MS);
  timer.unref?.();
  const cancelled = new Promise(resolve => reader.signal.addEventListener('abort', () => resolve(null), { once: true }));
  let retain = false;
  try {
    for (let page = 0; page < PAGES_PER_READ && !reader.signal.aborted; page++) {
      const backend = ctx.apiProxy.sessions;
      if (scan.legacyHost && scan.legacyHost !== backend) return unknown;
      retain = true;
      const result = await Promise.race([readPage(ctx, target, scan, reader.signal), cancelled]);
      if (!result || reader.signal.aborted) return unknown;
      const { value, error } = result;
      retain = false;
      if (deliverySourceOf(ctx) !== owner) return unknown;
      const latestReceipt = hostAcceptedReceipt(ctx, receiptKey);
      if (latestReceipt) return latestReceipt;
      if (error) {
        retain = !/bad-request|arguments-invalid|input-invalid|not-found|unauthorized|delivery-unknown/.test(error.code || '');
        return { error };
      }
      if (scan.legacyHost && (value?.deliveryPage || ctx.apiProxy.sessions !== backend)) return unknown;
      const evidence = readEvidence(value, target, scan);
      if (evidence?.hit) {
        if (parentSessionId && legacyDispatchPending(ctx, receiptKey)) confirmLegacyDispatch(ctx, receiptKey);
        return evidence.hit;
      }
      if (!evidence?.valid) return unknown;
      if (evidence.authoritative) {
        scan.source = evidence.source;
        scan.availableAfter = Math.max(scan.availableAfter, value.deliveryPage.availableAfter);
      } else {
        // 固定旧提供者与快照后也能往前找确切原号，翻到底仍不能凭旧协议授权重投。
        if (ctx.apiProxy.sessions !== backend) return unknown;
        scan.legacyHost = backend;
      }
      scan.ambiguous ||= evidence.ambiguous;
      if (value.hasMore && (scan.floor < 0 || evidence.first > scan.floor + 1)) {
        scan.before = evidence.first;
        scan.through = evidence.cursor;
        continue;
      }
      if (scan.legacyHost || scan.ambiguous || scan.floor < scan.availableAfter) return unknown;
      if (scan.before !== null) {
        // 翻完旧切面后补看新尾部；跨多次请求期间新出现的回执也必须算在内。
        scan.floor = evidence.cursor;
        scan.before = scan.through = null;
        continue;
      }
      if (sendIdempotencyStateOf(ctx).has(receiptKey)) return unknown;
      if (parentSessionId && legacyDispatchPending(ctx, receiptKey)) return unknown;
      // 旧收据没有父地址，或分隔符有多种拆法。只可阻止重投，不可代替当前目标的肯定回执。
      if (legacyKey !== receiptKey && (wasHostAccepted(ctx, legacyKey) || sendIdempotencyStateOf(ctx).has(legacyKey))) return unknown;
      return { delivered: false, coverage: { kind: 'session-log-v1', sessionId, parentSessionId, clientMessageId,
        fromExclusive: afterSeq ?? -1, throughSeq: evidence.cursor } };
    }
    retain = true;
    return unknown;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    scan.busy = false;
    if (!retain) scans.delete(key);
  }
}

module.exports = { lookupDelivery, DELIVERY_HISTORY_WINDOW, PAGES_PER_READ };
