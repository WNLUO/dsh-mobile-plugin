// 撤销和清理绑定开始读取请求时的来源，重放、宿主调用、最终入队前均须核对。
// 桌面归档只认本机登记和该 Agent 的回执；旧桌面缺少归属字段时在同一数据目录补存回执。
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { sessionListProjectionOf } = require('./session-cache.js');
const { sessionListSource } = require('./agent-identity.js');

/** 旧 App 没有预期来源，仍只允许同一来源完成请求。空字段不是旧协议。 */
function archiveWriteGuard(ctx, source, body) {
  const expected = body.expectedSessionSource;
  const current = () => Boolean(source) && (expected === undefined || expected === source)
    && sessionListSource(ctx) === source;
  const conflict = { status: 409, body: { ok: false, error: {
    code: 'session-source-mismatch', message: '会话来源已变更或无法确认，请刷新归档后重试。',
  } } };
  return { current, conflict };
}

function registryOf(ctx) {
  return typeof ctx.get === 'function' ? ctx.get('desktopWorkspaceRegistry') : ctx.desktopWorkspaceRegistry;
}

function receiptFile() {
  const home = process.env.DSH_DESKTOP_HOME || path.join(os.homedir(), '.dsh-desktop');
  return path.join(home, 'storages', 'mobile-plugin', 'archive-owners.json');
}

function readReceipts(file) {
  try {
    const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(rows) && rows.every(row => typeof row?.source === 'string' && row.source.startsWith('desktop:')
      && typeof row.sessionId === 'string' && row.sessionId)) return rows;
  } catch (error) {
    if (error.code === 'ENOENT') return [];
  }
  return null;
}

function noteDesktopArchive(ctx, id, source, archived) {
  if (!source?.startsWith('desktop:')) return;
  const registry = registryOf(ctx);
  if (!registry) {
    const memory = sessionListProjectionOf(ctx).archiveSources;
    let ids = memory.get(source);
    if (!ids) { ids = new Set(); memory.set(source, ids); }
    if (archived) ids.add(id); else ids.delete(id);
    return;
  }
  const file = receiptFile();
  // 新桌面把归属与编号写在同一笔登记中；撤销还需兼容升级前留下的回执。
  if (typeof registry.archivedSessionIdsFor === 'function' && (archived || !fs.existsSync(file))) return;
  const saved = readReceipts(file);
  if (!saved) throw new Error('暂时无法读取本机的归档回执');
  const owns = row => row.source === source && row.sessionId === id;
  const next = archived ? (saved.some(owns) ? saved : saved.concat({ source, sessionId: id })) : saved.filter(row => !owns(row));
  if (saved.length !== next.length) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(temp, JSON.stringify(next), { mode: 0o600 });
    fs.renameSync(temp, file);
  }
  // 旧桌面撤销共享编号时会一并丢掉另一 Agent 的登记，只在有另一笔实际归档回执时补回本机登记。
  if (!archived && typeof registry.archivedSessionIds === 'function' && typeof registry.archiveSession === 'function'
    && !registry.archivedSessionIds().includes(id)) {
    const other = next.find(row => row.sessionId === id);
    if (other && registry.archiveSession(id, other.source)?.ok === false) throw new Error('暂时无法保留另一 Agent 的归档登记');
  }
}

function desktopArchivedIds(ctx, source, registered, summaries) {
  const archived = new Set(summaries.filter(row => row.archived === true).map(row => row.sessionId));
  if (!source?.startsWith('desktop:')) return archived;
  const registry = registryOf(ctx);
  const native = (typeof ctx.get === 'function' ? ctx.get('acpClient') : ctx.acpClient)?.can?.('session/archive') === true;
  const active = native ? new Set(summaries.filter(row => row.archived !== true).map(row => row.sessionId)) : new Set();
  let saved;
  if (registry) {
    const receipts = readReceipts(receiptFile());
    if (!receipts) throw new Error('暂时无法读取本机的归档回执');
    saved = receipts.filter(row => row.source === source).map(row => row.sessionId);
  } else saved = sessionListProjectionOf(ctx).archiveSources.get(source) || [];
  for (const id of [...saved, ...(registry?.archivedSessionIdsFor?.(source) || [])]) {
    if (registered.has(id) && !active.has(id)) archived.add(id);
  }
  return archived;
}

module.exports = { archiveWriteGuard, desktopArchivedIds, noteDesktopArchive };
