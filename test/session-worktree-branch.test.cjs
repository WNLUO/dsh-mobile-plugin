'use strict';

/**
 * 会话列表里插件自建隔离工作树分支字段的守卫。
 *
 * 这个字段只给详情页画「这条会话在哪个分支」用：一次列表构建读一次登记表，按 sessionId
 * 命中才带 `worktree: { branch }`。老登记没有 branch、非会话键（reuse:）都不算；官方
 * Forge 工作树不进这张表，由 App 进详情页时自己读。字段缺失必须按「未知」处理，旧 App
 * 据此忽略 unknowns、不显示。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 登记表落在 DSH_HOME 下：整套指到临时目录，不碰真实家目录。
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-session-worktree-'));
process.env.DSH_HOME = HOME;

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSessionsResponse } = require('../lib/mobile/sessions.js');

function writeRegistry(entries) {
  const file = path.join(HOME, 'storages', 'mobile-plugin', 'worktrees.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ version: 1, entries }, null, 2)}\n`);
}

function makeCtx(sessionIds) {
  return {
    apiProxy: {
      sessions: {
        list: async () => ({
          result: { ok: true, value: { items: sessionIds.map((sessionId, index) => ({
            sessionId, cwd: '/ws/a', updatedAt: 1000 + index, running: false, blank: false,
          })) } },
        }),
        history: async () => ({ result: { ok: true, value: { events: [] } } }),
      },
      workspace: {
        list: async () => ({ result: { ok: true, value: { items: [], archivedSessionIds: [], pinnedSessionIds: [] } } }),
      },
    },
  };
}

async function listed(sessionIds) {
  const response = await buildSessionsResponse(makeCtx(sessionIds));
  assert.equal(response.status, 200);
  return new Map(response.body.items.map(item => [item.sessionId, item]));
}

test('登记表里带分支的会话才带 worktree.branch', async () => {
  writeRegistry({
    'session:s1': { repoRoot: '/repo', cwd: '/repo/.trees/a', sessionId: 's1', branch: 'dsh-iso/a', owner: 'legacy', createdAt: 1 },
  });
  const items = await listed(['s1', 's2', 's3']);
  assert.equal(items.get('s1').worktree.branch, 'dsh-iso/a');
  assert.equal(Object.prototype.hasOwnProperty.call(items.get('s2'), 'worktree'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(items.get('s3'), 'worktree'), false);
});

test('老登记没分支、reuse 键都不算，字段缺席', async () => {
  writeRegistry({
    'session:old': { repoRoot: '/repo', cwd: '/repo/.trees/old', sessionId: 'old', owner: 'legacy', createdAt: 1 },
    'reuse:pending': { repoRoot: '/repo', cwd: '/repo/.trees/pending', branch: 'dsh-iso/pending', createdAt: 2 },
  });
  const items = await listed(['old', 'pending']);
  assert.equal(Object.prototype.hasOwnProperty.call(items.get('old'), 'worktree'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(items.get('pending'), 'worktree'), false);
});

test('登记表更新后下一发列表就看到新分支（不缓存）', async () => {
  writeRegistry({ 'session:s1': { cwd: '/repo/.trees/a', sessionId: 's1', branch: 'dsh-iso/first' } });
  assert.equal((await listed(['s1'])).get('s1').worktree.branch, 'dsh-iso/first');
  writeRegistry({ 'session:s1': { cwd: '/repo/.trees/a', sessionId: 's1', branch: 'dsh-iso/second' } });
  assert.equal((await listed(['s1'])).get('s1').worktree.branch, 'dsh-iso/second');
});

test('登记表读不出来时列表照常返回、只是不带分支', async () => {
  fs.rmSync(path.join(HOME, 'storages', 'mobile-plugin', 'worktrees.json'), { force: true });
  const items = await listed(['s1']);
  assert.equal(items.size, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(items.get('s1'), 'worktree'), false);
});
