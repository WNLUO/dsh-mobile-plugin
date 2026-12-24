'use strict';

// 2026-12-20：设备提示的移动入口：宿主给什么就搬什么，宿主没有这个服务时读操作回 null，
// 动作只收两个 id、不接受路径或命令；App 侧靠这张形状决定画不画。

/**
 * `/host-notice` 与 `/host-notice/action` 的契约。
 *
 * 守三件事：
 *  1. 宿主没有 hostNotice 服务（老 desktop / 普通 DSH 宿主）时，读回来是 `notice: null`，
 *     不是 5xx —— 没有提示不是故障，App 据此什么都不画；
 *  2. 宿主给什么就原样搬什么（标题、正文、按钮名、确认文案、动作 id），插件不认识具体动作；
 *  3. 写入口只收 `{noticeId, actionId}`，路径 / 命令一类的入参根本进不来。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { handleHostNotice, handleHostNoticeAction, normalizeNotice } = require('../lib/mobile/host-notice.js');

/** 假响应：只记账，够 `sendJson` 用。 */
function fakeRes() {
  const res = { status: 0, raw: '', headersSent: false };
  res.writeHead = (status) => { res.status = status; res.headersSent = true; };
  res.setHeader = () => {};
  res.write = () => true;
  res.end = (chunk) => { res.raw = String(chunk == null ? '' : chunk); res.writableEnded = true; };
  return res;
}

/** 宿主 ctx：只提供 typertGateway，形状与真宿主一致（`ctx.get`）。 */
function ctxWith(gateway) {
  return { get: (name) => (name === 'typertGateway' ? gateway : null) };
}

function bodyOf(res) {
  return JSON.parse(res.raw);
}

const NOTICE = {
  id: 'codex-restart',
  tone: 'warning',
  title: 'Codex 桌面端要重启一次',
  body: '这台电脑上 Codex 正在运行，接入前要先重启它。',
  action: {
    id: 'restart-codex-desktop',
    label: '重启 Codex 桌面端',
    confirm: { title: '重启 Codex 桌面端？', body: '它正在跑的任务会被中断。', confirmLabel: '重启', destructive: true },
  },
};

function gatewayReturning(value) {
  const calls = [];
  return {
    calls,
    invoke: async (request) => { calls.push(request); return value; },
  };
}

test('宿主没有 hostNotice 服务：读操作回 notice null，不报错', async () => {
  const res = fakeRes();
  await handleHostNotice(ctxWith(null), { method: 'GET' }, res);
  assert.equal(res.status, 200);
  assert.deepEqual(bodyOf(res), { ok: true, notice: null });
});

test('宿主网关说没这个服务（invocation-unavailable）：同样回 notice null', async () => {
  const gateway = { invoke: async () => { throw Object.assign(new Error('no such service'), { code: 'gateway/invocation-unavailable' }); } };
  const res = fakeRes();
  await handleHostNotice(ctxWith(gateway), { method: 'GET' }, res);
  assert.equal(res.status, 200);
  assert.equal(bodyOf(res).notice, null);
});

test('宿主给什么就搬什么：标题、正文、按钮名、确认文案与动作 id 原样回来', async () => {
  const gateway = gatewayReturning({ notice: NOTICE });
  const res = fakeRes();
  await handleHostNotice(ctxWith(gateway), { method: 'GET' }, res);
  assert.equal(res.status, 200);
  assert.deepEqual(bodyOf(res).notice, NOTICE);
  assert.equal(gateway.calls[0].namespace, 'hostNotice');
  assert.equal(gateway.calls[0].method, 'current');
});

test('宿主只回一条 notice 本体（少一层 {notice} 壳）也认', async () => {
  const res = fakeRes();
  await handleHostNotice(ctxWith(gatewayReturning(NOTICE)), { method: 'GET' }, res);
  assert.equal(bodyOf(res).notice.id, 'codex-restart');
});

test('桌面核心网关回 {result:{ok,value}} 信封时，读操作照样解出提示', async () => {
  const gateway = gatewayReturning({ result: { ok: true, value: { notice: NOTICE } } });
  const res = fakeRes();
  await handleHostNotice(ctxWith(gateway), { method: 'GET' }, res);
  assert.equal(res.status, 200);
  assert.deepEqual(bodyOf(res).notice, NOTICE);
});

test('桌面核心网关信封里的失败不吞成「没有提示」，原话透出', async () => {
  const gateway = gatewayReturning({ result: { ok: false, error: { code: 'host-notice-failed', message: 'Codex 没在运行' } } });
  const res = fakeRes();
  await handleHostNotice(ctxWith(gateway), { method: 'GET' }, res);
  assert.equal(res.status, 502);
  assert.match(bodyOf(res).error.message, /Codex 没在运行/);
});

test('形状坏的提示被丢掉：没有标题就没有可显示的一句话', () => {
  assert.equal(normalizeNotice({ tone: 'warning', body: '只有正文' }), null);
  assert.equal(normalizeNotice(null), null);
  assert.equal(normalizeNotice('文字'), null);
});

test('未知 tone 落回 info；缺 label 的动作整颗按钮不画', () => {
  const notice = normalizeNotice({ id: 'x', tone: 'critical', title: '提示', action: { id: 'a' } });
  assert.equal(notice.tone, 'info');
  assert.equal(notice.action, null);
});

test('超长文案截断而不是整条丢掉', () => {
  const notice = normalizeNotice({ title: '标'.repeat(400), body: '正'.repeat(4000) });
  assert.equal(notice.title.length, 160);
  assert.equal(notice.body.length, 1200);
});

test('读接口只收 GET', async () => {
  const res = fakeRes();
  await handleHostNotice(ctxWith(null), { method: 'POST' }, res);
  assert.equal(res.status, 405);
});

test('写入口只收 POST', async () => {
  const res = fakeRes();
  await handleHostNoticeAction(ctxWith(null), { method: 'GET' }, res);
  assert.equal(res.status, 405);
});

test('写入口只收两个 id：路径 / 命令一类的入参不被转发', async () => {
  const gateway = gatewayReturning({ notice: null });
  const res = fakeRes();
  await handleHostNoticeAction(
    ctxWith(gateway),
    { method: 'POST', body: { noticeId: 'n1', actionId: 'a1', path: '/etc/passwd', command: 'rm -rf /' } },
    res,
  );
  assert.equal(res.status, 200);
  assert.deepEqual(gateway.calls[0].args, { noticeId: 'n1', actionId: 'a1' });
});

test('缺 id 的写请求回 400，不调用宿主', async () => {
  const gateway = gatewayReturning({ notice: null });
  const res = fakeRes();
  await handleHostNoticeAction(ctxWith(gateway), { method: 'POST', body: { actionId: 'a1' } }, res);
  assert.equal(res.status, 400);
  assert.equal(gateway.calls.length, 0);
});

test('动作成功：回执行之后的新提示（宿主说没事了就是 null）', async () => {
  const res = fakeRes();
  await handleHostNoticeAction(
    ctxWith(gatewayReturning({ notice: null })),
    { method: 'POST', body: { noticeId: 'n1', actionId: 'a1' } },
    res,
  );
  assert.equal(res.status, 200);
  assert.deepEqual(bodyOf(res), { ok: true, notice: null });
});

test('桌面核心网关信封里的动作失败回 502，不假装成功', async () => {
  const gateway = gatewayReturning({ result: { ok: false, error: { code: 'notice-stale', message: '提示已经过期' } } });
  const res = fakeRes();
  await handleHostNoticeAction(
    ctxWith(gateway),
    { method: 'POST', body: { noticeId: 'n1', actionId: 'a1' } },
    res,
  );
  assert.equal(res.status, 502);
  assert.match(bodyOf(res).error.message, /提示已经过期/);
});

test('宿主没有这个服务时写入口回 501，说清这台电脑没提供', async () => {
  const res = fakeRes();
  await handleHostNoticeAction(ctxWith(null), { method: 'POST', body: { noticeId: 'n1', actionId: 'a1' } }, res);
  assert.equal(res.status, 501);
  assert.equal(bodyOf(res).error.code, 'host-unsupported');
});

test('宿主执行失败：502 带宿主原话，不假装成功', async () => {
  const gateway = { invoke: async () => { throw new Error('Codex 没在运行'); } };
  const res = fakeRes();
  await handleHostNoticeAction(ctxWith(gateway), { method: 'POST', body: { noticeId: 'n1', actionId: 'a1' } }, res);
  assert.equal(res.status, 502);
  assert.match(bodyOf(res).error.message, /Codex 没在运行/);
});

test('路由表与权限表都挂上了这两条', () => {
  const root = path.join(__dirname, '..');
  const routes = fs.readFileSync(path.join(root, 'lib/routes/mobile-api.js'), 'utf8');
  assert.match(routes, /route\('\/api\/mobile\/v1\/host-notice', hostNotice\.handleHostNotice\)/);
  assert.match(routes, /route\('\/api\/mobile\/v1\/host-notice\/action', hostNotice\.handleHostNoticeAction\)/);
  const permissions = fs.readFileSync(path.join(root, 'lib/mobile/permissions.js'), 'utf8');
  assert.match(permissions, /'\/api\/mobile\/v1\/host-notice': V\.VIEW/);
  // 动作会让电脑侧做事（重启对方的桌面应用），与中继重启同档：只给全权设备。
  assert.match(permissions, /'\/api\/mobile\/v1\/host-notice\/action': V\.MANAGE/);
});
