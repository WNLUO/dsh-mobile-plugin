'use strict';

// Local host capability, used only below the existing authenticated /send and
// /delivery routes. No API key, pairing changes, Codex process or sockets here.
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const DESKTOP_DELIVERY = Symbol.for('dsh-mobile-plugin.codex-desktop.delivery-v1');

const digest = x => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const problem = (code, message, stage = 'admission') =>
  Object.assign(new Error(message), { code, stage, ambiguous: false, desktopPublic: true });
const unknown = () => Object.assign(problem('delivery-unknown',
  'Codex 是否收下这一条尚未确认。请按原消息查询投递状态，不要另发一条。', 'receipt'), { ambiguous: true });
const badDisk = () => problem('receipt-storage-unavailable', '电脑投递记录暂时不可读写，本次没有再次提交。', 'receipt');

function fingerprint({ content, mode, modelSelection: m }) {
  return digest([mode || 'queue', m ? [m.provider, m.model, m.reasoningEffort || null] : null,
    content.map(b => b.type === 'text' ? ['text', b.text] : [b.type, b.mediaType, b.data || b.uploadId])]);
}
function receipt(r) {
  if (!r) return null;
  if (r.disposition === 'queued' && typeof r.queueItemId === 'string' && r.queueItemId) {
    return { disposition: 'queued', queueItemId: r.queueItemId };
  }
  if (['started', 'steered', 'observed'].includes(r.disposition) && typeof r.turnId === 'string' && r.turnId) {
    return { disposition: r.disposition, turnId: r.turnId };
  }
  return null;
}

// One small record per stable logical message. An exclusive reservation is
// durable before the write; a timeout/crash never reopens it for another
// mutation. Files contain a fingerprint, state, timestamp and native receipt,
// not chat text, attachment data, credentials or raw device/session keys.
function fileLedger(directory) {
  const file = k => path.join(directory, k + '.json');
  function save(p, v) {
    const fd = fs.openSync(p, 'wx', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(v)); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
  }
  return {
    get(k) {
      try {
        const v = JSON.parse(fs.readFileSync(file(k), 'utf8'));
        if (v && typeof v.fp === 'string' && (v.state === 'uncertain' ||
            (v.state === 'accepted' && receipt(v.receipt)))) return v;
        throw badDisk();
      } catch (e) { if (e.code === 'ENOENT') return null; throw badDisk(); }
    },
    reserve(k, fp) {
      try {
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        save(file(k), { state: 'uncertain', fp, at: Date.now() });
        return true;
      } catch (e) { if (e.code === 'EEXIST') return false; throw badDisk(); }
    },
    accept(k, fp, ack) {
      const p = file(k), tmp = p + '.' + randomUUID() + '.tmp';
      try {
        save(tmp, { state: 'accepted', fp, at: Date.now(), receipt: ack });
        fs.renameSync(tmp, p);
      } catch { throw badDisk(); }
      finally { try { fs.unlinkSync(tmp); } catch { /* renamed or never created */ } }
    },
    release(k) { try { fs.unlinkSync(file(k)); } catch (e) { if (e.code !== 'ENOENT') throw badDisk(); } },
  };
}

// current() must identify this host generation's active desktop peer.
// authorize(peer, id) verifies the current account's visible original ID;
// submit uses only that peer. onAccepted() means positive mutation response,
// not an ID generated locally, a history preview, a notification or end of turn.
function createDesktopDelivery({ directory, current, authorize, submit, reconcile, legacyAccepted, report }) {
  const ledger = fileLedger(directory), inFlight = new Map();
  function trace(stage, state, err) {
    // No peer responses, messages or unknown RPC text in diagnostics.
    const safe = v => typeof v === 'string' && /^[a-z][a-z0-9_/-]{0,63}$/i.test(v);
    try { report?.({ at: new Date().toISOString(), stage: safe(stage) ? stage : 'submit', state,
      ...(safe(err?.code) ? { code: err.code } : {}),
      ...(Number.isInteger(err?.rpcCode) ? { rpcCode: err.rpcCode } : {}) }); } catch { /* observational */ }
  }
  async function visible(sessionId) {
    const p = current();
    if (!p) throw problem('host-unavailable', '电脑上的 Codex 后端未连接。', 'attach');
    let row;
    try { row = await authorize(p, sessionId); }
    catch (e) {
      if (e?.code === 'session-not-found') throw problem('session-not-found', '原会话不在当前账号的可见目录中。', 'authorize');
      throw problem('host-unavailable', '无法核对当前账号的原会话，本次没有提交。', 'authorize');
    }
    if (p !== current()) throw problem('host-unavailable', '电脑端已切换连接，请刷新后重试。', 'attach');
    return { peer: p, row };
  }
  // A mobile journal entry from before the upgrade is evidence of an
  // attempt, not a native ACK. Positive evidence must originate in Codex.
  const nativeStatus = async (p, sessionId, id) => {
    if (!reconcile) throw unknown();
    let ack;
    try { ack = receipt(await reconcile(p, sessionId, id)); } catch { throw unknown(); }
    if (p !== current()) throw unknown();
    return ack;
  };
  const existing = async (p, sessionId, id, key, record) => {
    if (record.state === 'accepted') return record.receipt;
    const ack = await nativeStatus(p, sessionId, id);
    if (!ack) throw unknown(); // never authorize a second mutation by absence
    try { ledger.accept(key, record.fp, ack); } catch (e) { trace('receipt', 'evidence-not-saved', e); }
    return ack;
  };
  async function send(q) {
    const { sessionId } = q;
    if (!sessionId || !Array.isArray(q.content) || !q.content.length) throw problem('bad-request', '原生 Codex 发送需要明确的消息内容。');
    const { peer, row } = await visible(sessionId);
    // Old clients without a message ID get one for correlation; only clients
    // which reuse their ID can deduplicate separate HTTP requests.
    const id = q.clientMessageId || randomUUID(), key = digest([sessionId, id]), fp = fingerprint(q);
    const conflict = () => problem('delivery-id-conflict', '同一个消息编号已经用于不同内容，未重复提交。', 'admission');
    const flying = inFlight.get(key);
    if (flying) { if (flying.fp !== fp) throw conflict(); return flying.promise; }
    const record = ledger.get(key);
    if (record) {
      if (record.fp !== fp) throw conflict();
      return { ...await existing(peer, sessionId, id, key, record), clientMessageId: id };
    }
    const legacy = legacyAccepted?.(sessionId, id);
    if (!ledger.reserve(key, fp)) {
      const other = ledger.get(key);
      if (!other) throw unknown();
      if (other.fp !== fp) throw conflict();
      return { ...await existing(peer, sessionId, id, key, other), clientMessageId: id };
    }
    if (legacy) {
      // Keep the reservation even if the old receipt expires: only reconcile
      // this logical operation, never submit it again on client reconnect.
      return { ...await existing(peer, sessionId, id, key, { state: 'uncertain', fp }), clientMessageId: id };
    }
    let accepted = null;
    const take = r => {
      if (accepted) return accepted;
      accepted = receipt(r);
      if (!accepted) throw unknown();
      try { ledger.accept(key, fp, accepted); } catch (e) { trace('receipt', 'ack-not-saved', e); }
      trace('receipt', accepted.disposition);
      return accepted;
    };
    const work = Promise.resolve().then(async () => {
      try {
        if (current() !== peer) throw problem('host-unavailable', '电脑端连接已切换，本次没有提交。', 'attach');
        trace('submit', 'submitting');
        const out = await submit(peer, { ...q, clientMessageId: id }, row, take);
        return { ...take(out), clientMessageId: id };
      } catch (err) {
        if (accepted) return { ...accepted, clientMessageId: id }; // a projection failure cannot revoke native acceptance
        if (err?.ambiguous !== false) {
          const e = unknown(); e.stage = err?.stage || 'submit'; e.rpcCode = err?.rpcCode;
          trace(e.stage, 'uncertain', e); throw e;
        }
        ledger.release(key); trace(err.stage, 'rejected', err);
        throw err;
      } finally { inFlight.delete(key); }
    });
    inFlight.set(key, { fp, promise: work });
    return work;
  }
  async function status(sessionId, id) {
    const key = digest([sessionId, id]), { peer } = await visible(sessionId);
    const record = ledger.get(key);
    if (!record) {
      const ack = await nativeStatus(peer, sessionId, id);
      if (ack) return { delivered: true, ...ack };
      if (legacyAccepted?.(sessionId, id)) throw unknown();
      return { delivered: false };
    }
    if (record.state === 'uncertain' && inFlight.has(key)) throw unknown(); // false means Absent to the mobile outbox
    return { delivered: true, ...await existing(peer, sessionId, id, key, record) };
  }
  return { send, status };
}

function deliveryError(e) {
  const code = typeof e?.code === 'string' && /^[a-z][a-z0-9/-]{0,63}$/i.test(e.code) ? e.code : 'host-call-failed';
  const stage = typeof e?.stage === 'string' && /^[a-z][a-z0-9-]{0,31}$/i.test(e.stage) ? e.stage : 'submit';
  const message = e?.desktopPublic === true && typeof e.message === 'string' ? e.message : 'Codex 未确认本次投递，请查看电脑端投递状态。';
  // Android's background outbox treats most 4xx as a definitive rejection,
  // not a request to check delivery. Never give an unconfirmed write a 409 or
  // a 200/false: keep the ID reserved while the client queries its receipt.
  const status = e?.ambiguous === true || ['delivery-unknown', 'host-unavailable',
    'receipt-storage-unavailable', 'disconnected'].includes(code) ? 503 :
    ['session-not-found', 'not-found'].includes(code) ? 404 :
    ['bad-request', 'invalid-input', 'unsupported', 'session/model-unavailable'].includes(code) ||
      e?.rpcCode === -32602 ? 400 :
    ['delivery-id-conflict', 'owner-conflict', 'not-shared', 'busy'].includes(code) ? 409 : 502;
  return { status, error: { code, message, details: { stage, ambiguous: e?.ambiguous === true,
    ...(Number.isInteger(e?.rpcCode) ? { rpcCode: e.rpcCode } : {}) } } };
}

module.exports = { DESKTOP_DELIVERY, createDesktopDelivery, deliveryError };
