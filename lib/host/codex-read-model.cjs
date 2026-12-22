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

async function* pages(request, method, params, signal) {
  let cursor = null;
  const cursors = new Set();
  do {
    signal?.throwIfAborted?.();
    const page = await request(method, { ...params, ...(cursor ? { cursor } : {}) }, signal);
    signal?.throwIfAborted?.();
    if (!Array.isArray(page?.data)) throw failure('host-unavailable', '会话数据源没有返回有效分页');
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

module.exports = { listDesktopSessions };
