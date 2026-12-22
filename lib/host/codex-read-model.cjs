'use strict';

// An optional host adapter. The caller supplies its authenticated, account-bound
// app-server transport. No sockets, filesystem, pairing or prompting in this module.
const LIST = { archived: false, currentAccountOnly: true, useStateDbOnly: true, sortKey: 'updated_at' };
const visible = (row) => typeof row?.id === 'string' && row.id !== '' && !row.ephemeral
  && row.threadSource !== 'ambient_suggestions' && row.threadSource !== 'chatgpt_hidden';

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function scope(extra) {
  return { ...LIST, modelProviders: [], sourceKinds: [], ...extra };
}

async function* pages(request, method, params, signal, observe) {
  let cursor = null;
  const cursors = new Set();
  do {
    signal?.throwIfAborted?.();
    const page = await request(method, { ...params, ...(cursor ? { cursor } : {}) }, signal);
    signal?.throwIfAborted?.();
    if (!Array.isArray(page?.data)) throw failure('host-unavailable', '会话数据源没有返回有效分页');
    observe?.(page);
    yield page.data;
    cursor = page.nextCursor ?? null;
    if (cursor !== null) {
      if (typeof cursor !== 'string' || !cursor || cursors.has(cursor)) {
        throw failure('host-unavailable', '会话数据源返回了无效的分页游标');
      }
      cursors.add(cursor);
    }
  } while (cursor !== null);
}

async function listDesktopSessions(request, { signal } = {}) {
  const rows = new Map();
  for await (const page of pages(request, 'thread/list', scope({ limit: 100 }), signal)) {
    for (const t of page) {
      if (!visible(t) || rows.has(t.id)) continue;
      const preview = typeof t.preview === 'string' ? t.preview.trim().slice(0, 160) : '';
      const title = [t.name, t.title, preview, t.cwd, t.id].find(s => typeof s === 'string' && s.trim());
      const seconds = t.recencyAt ?? t.updatedAt;
      rows.set(t.id, { sessionId: t.id, title, cwd: t.cwd || '', source: 'codex-desktop',
        ...(Number.isFinite(seconds) && seconds > 0 ? { updatedAtMs: Math.round(seconds * 1000) } : {}) });
    }
  }
  return [...rows.values()];
}

function dialogue(item, turn) {
  if (typeof item?.id !== 'string' || !item.id) return null;
  const id = JSON.stringify([turn.id, item.id]); // Older threads can reuse item IDs in different turns.
  const time = [item.completedAtMs, item.startedAtMs, Number.isFinite(turn.startedAt) ? turn.startedAt * 1000 : null]
    .find(Number.isFinite) ?? 0;
  if (item.type === 'userMessage') {
    // Only inline, user-facing text. Do not follow file paths, image refs or URLs.
    const content = (Array.isArray(item.content) ? item.content : [])
      .filter(b => b?.type === 'text' && typeof b.text === 'string' && b.text.trim())
      .map(b => ({ type: 'text', text: b.text }));
    return content.length ? { time, type: 'user/message', data: { id, role: 'user', content,
      ...(typeof item.clientId === 'string' && item.clientId ? { clientMessageId: item.clientId } : {}) } } : null;
  }
  if (item.type !== 'agentMessage' || (item.phase != null && item.phase !== 'final_answer')
      || item.moderation?.moderated || (item.moderation?.display && item.moderation.display.mode !== 'show')
      || typeof item.text !== 'string' || !item.text.trim()) return null;
  return { time, type: 'assistant/message', data: { message: { id, role: 'assistant',
    content: [{ type: 'text', text: item.text }] } } };
}

// Use the indexed account-filtered catalog for settings as well as for
// admission to a history read. Do not resume a thread just to render a picker.
async function visibleDesktopThread(transport, sessionId, signal) {
  if (typeof sessionId !== 'string' || !sessionId) throw failure('bad-request', '缺少会话 ID');
  signal?.throwIfAborted?.();
  let check;
  try { check = await transport('thread/list', scope({ limit: 1, includedThreadIds: [sessionId] }), signal); }
  catch {
    signal?.throwIfAborted?.();
    throw failure('host-unavailable', '暂时无法读取 Codex 桌面会话');
  }
  signal?.throwIfAborted?.();
  if (!Array.isArray(check?.data)) throw failure('host-unavailable', '无法核对会话归属');
  const row = check.data.find(t => visible(t) && t.id === sessionId);
  if (!row) throw failure('session-not-found', '该会话不在当前账号的可见目录中');
  return row;
}

async function readDesktopModelSelection(transport, sessionId, signal) {
  const row = await visibleDesktopThread(transport, sessionId, signal);
  return {
    model: typeof row.model === 'string' ? row.model : null,
    reasoningEffort: typeof row.reasoningEffort === 'string' ? row.reasoningEffort : null,
  };
}

// Last fully counted thread per transport. Store no text, paths, IDs of items,
// or saved pagination cursors. A changed/missing revision never reuses the count.
const lastCount = new WeakMap();

function* dialogueRows(turn, seen = new Set()) {
  if (!Array.isArray(turn?.items) || turn.itemsView === 'notLoaded') {
    throw failure('host-unavailable', '会话数据源没有返回消息摘要');
  }
  for (const item of turn.items) {
    const row = dialogue(item, turn);
    if (!row) continue;
    const key = (row.data.message ?? row.data).id;
    if (!seen.has(key)) { seen.add(key); yield row; }
  }
}

// The dense sequence is a cursor in this
// chronological dialogue, not a sequence from a populated host event journal.
// An appended turn doesn't renumber prior messages. Keep only the requested
// window of text in memory, even when the upstream thread has many pages.
async function readDesktopDialogue(transport, { sessionId, maxMessages = 50, turnWindow, beforeSeq } = {}, signal) {
  await visibleDesktopThread(transport, sessionId, signal);
  const request = async (method, params) => {
    try { return await transport(method, params, signal); }
    catch {
      signal?.throwIfAborted?.();
      throw failure('host-unavailable', '暂时无法读取 Codex 桌面会话');
    }
  };
  // The entry-window ceiling includes thousands of process events. Our window
  // contains only dialogue; use the actual requested screen size for thin=1.
  const limit = turnWindow?.minMessages ?? maxMessages;
  const size = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 2000) : 50;
  const before = beforeSeq == null ? Infinity : beforeSeq;
  if (before !== Infinity && (!Number.isSafeInteger(before) || before < 0)) throw failure('bad-request', '无效的历史游标');
  if (before <= 1) return { events: [], hasMore: false };
  const params = { threadId: sessionId, limit: 24, sortDirection: 'asc', itemsView: 'summary', deferImages: true };
  const saved = lastCount.get(transport);
  // Re-read real rows from the tail using fresh cursors. Only the count is
  // reused, and only if every source page certifies the same persisted items.
  if (saved?.sessionId === sessionId && before > saved.count / 2) {
    const events = [];
    let seq = saved.count, matched = true;
    tail: for await (const page of pages(request, 'thread/turns/list', { ...params, sortDirection: 'desc' }, signal,
      p => { matched = p.itemsRevision === saved.revision; })) {
      if (!matched) break;
      for (const turn of page) {
        if (turn.status !== 'completed') { matched = false; break tail; }
        for (const row of [...dialogueRows(turn)].reverse()) {
          if (seq < before) events.push({ ...row, seq });
          seq--;
          if (events.length === size) break tail;
        }
      }
    }
    if (matched && (events.length === size || seq === 0)) {
      return { events: events.reverse(), hasMore: seq > 0 };
    }
  }
  const window = new Array(size), ids = new Set(), turnIds = new Set();
  let count = 0, revision, reusable = true;
  scan: for await (const page of pages(request, 'thread/turns/list', params, signal, p => {
    if (!revision) revision = p.itemsRevision;
    reusable &&= typeof revision === 'string' && !!revision && p.itemsRevision === revision;
  })) {
    for (const turn of page) {
      reusable &&= turn?.status === 'completed' && !turnIds.has(turn.id);
      if (reusable) turnIds.add(turn.id);
      for (const row of dialogueRows(turn, ids)) {
        window[count % size] = { ...row, seq: count + 1 };
        if (++count >= before - 1) break scan;
      }
    }
  }
  if (before === Infinity && reusable && revision) lastCount.set(transport, { sessionId, revision, count });
  const used = Math.min(size, count);
  return { events: Array.from({ length: used }, (_, i) => window[(count - used + i) % size]),
    hasMore: count > used };
}

// A host journal that already contains events owns its own cursor space. Only
// a truly cold journal may delegate. A missing older page is not a cold journal.
function withColdHistory(readJournal, readOrigin) {
  if (typeof readOrigin !== 'function') return readJournal;
  const empty = r => r?.result?.ok === true && Array.isArray(r.result.value?.events)
    && r.result.value.events.length === 0 && r.result.value.hasMore !== true;
  return async (args, signal) => {
    const local = await readJournal(args, signal);
    const q = args?.payload;
    if (!empty(local) || !q?.sessionId || q.parentSessionId != null || q.mode != null) return local;
    if (q.beforeSeq != null) {
      const head = await readJournal({ ...args, payload: { sessionId: q.sessionId, maxMessages: 1 } }, signal);
      if (head?.result?.ok !== true) return head;
      if (!empty(head)) return local;
    }
    signal?.throwIfAborted?.();
    const history = await readOrigin(q, signal);
    return history === undefined ? local : { result: { ok: true, value: { ...history, [TEXT_ONLY]: true } } };
  };
}

// Only the selected message route consults this capability. A list refresh,
// background mirror sweep or statistics read is never an origin history scan.
const READ_COLD = Symbol.for('dsh-mobile-plugin.codex-desktop.read-cold-dialogue');
const TEXT_ONLY = Symbol('native dialogue, not a host journal');

const NATIVE_AUTHORITY = Symbol.for('dsh-mobile-plugin.codex-desktop.native-authority-v1');

// Never fall back to a journal in a different cursor space when the source is offline.
async function readAuthoritativeHistory(ctx, query, signal) {
  const page = await ctx[READ_COLD]?.(query, signal);
  if (!page) throw failure('host-unavailable', 'Native history unavailable');
  return { ...page, [TEXT_ONLY]: true };
}

function bindDesktopHistory(ctx, currentTransport) {
  Object.defineProperty(ctx, READ_COLD, {
    configurable: true,
    get() {
      const transport = currentTransport();
      if (typeof transport !== 'function') return undefined;
      return async (query, signal) => {
        const page = await readDesktopDialogue(transport, query, signal);
        if (transport !== currentTransport()) throw failure('host-unavailable', '会话数据源已切换，请刷新');
        return page;
      };
    },
  });
}

module.exports = { visibleDesktopThread, NATIVE_AUTHORITY, readAuthoritativeHistory, listDesktopSessions, readDesktopModelSelection, readDesktopDialogue, withColdHistory, bindDesktopHistory, READ_COLD, TEXT_ONLY };
