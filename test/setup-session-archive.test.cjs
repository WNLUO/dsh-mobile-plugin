// 2026-12-17：重走前只归档 setup-state 里那一条盯流程会话，取消/归档失败都不挡重置。
// 2026-12-22：归档口必须带 stopActivity:true，否则宿主按「会话仍有活动」拒写。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SESSION_ID = 'sess-one-click';

async function mount(t, { state = { sessionId: SESSION_ID }, cancel, archive } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-session-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  fs.writeFileSync(path.join(home, 'mobile-setup-state.json'), JSON.stringify(state));
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const calls = [];
  let handler = null;
  let route = null;
  const { registerAgentSetupSessionRoutes } = await import('../lib/agent/setup-session.js');
  registerAgentSetupSessionRoutes({
    registerRoute: (entry) => { route = entry; handler = entry.handler; },
    localOnly: (_method, fn) => fn,
    sendJson: (res, status, body) => { res.status = status; res.body = body; },
    ctx: {
      apiProxy: {
        sessions: {
          cancel: async (request) => {
            calls.push(['cancel', request]);
            return cancel ? cancel(request) : { result: { ok: true, value: {} } };
          },
        },
        workspace: {
          archiveSession: async (request) => {
            calls.push(['archive', request]);
            return archive ? archive(request) : { result: { ok: true, value: {} } };
          },
        },
      },
    },
  });

  const res = {};
  await handler({}, res);
  return { route, calls, res };
}

test('没有盯流程会话时直接回 no-session，不碰宿主 RPC', async (t) => {
  const { route, calls, res } = await mount(t, { state: {} });
  assert.equal(route.path, '/api/relay/agent/setup-session-archive');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true, archived: false, reason: 'no-session' });
  assert.equal(calls.length, 0);
});

test('先 cancel 再 archive，会话 id 只取 setup-state', async (t) => {
  const { calls, res } = await mount(t);
  assert.deepEqual(res.body, { ok: true, archived: true, cancelError: null });
  assert.deepEqual(calls.map(([kind]) => kind), ['cancel', 'archive']);
  assert.equal(calls[0][1].payload.sessionId, SESSION_ID);
  assert.equal(calls[1][1].payload.sessionId, SESSION_ID);
  assert.equal(calls[1][1].payload.stopActivity, true);
  assert.equal(calls[0][1].method, 'session.cancel');
  assert.equal(calls[1][1].method, 'workspace.archiveSession');
});

test('归档失败如实回 ok:false，cancel 仍然先试过', async (t) => {
  const { calls, res } = await mount(t, {
    archive: async () => ({ result: { ok: false, error: { code: 'host-unavailable', message: '宿主没答上' } } }),
  });
  assert.equal(res.body.ok, false);
  assert.equal(res.body.archived, false);
  assert.equal(res.body.error.message, '宿主没答上');
  assert.equal(calls[0][0], 'cancel');
  assert.equal(calls[1][0], 'archive');
});

test('cancel 抛错也继续归档，错误随回包带回', async (t) => {
  const { res } = await mount(t, { cancel: async () => { throw new Error('取消失败'); } });
  assert.equal(res.body.ok, true);
  assert.equal(res.body.archived, true);
  assert.equal(res.body.cancelError.message, '取消失败');
});

test('会话仍有活动时也归档成功：stopActivity:true 跳过宿主的 session-active 拒绝', async (t) => {
  const { calls, res } = await mount(t, {
    archive: async (request) => {
      // 宿主语义：不带 stopActivity 时，turn/subagent/job/schedule 任一还在跑就拒写。
      if (request.payload.stopActivity !== true) {
        return { result: { ok: false, error: { code: 'workspace/session-active', message: 'the session is active' } } };
      }
      return { result: { ok: true, value: {} } };
    },
  });
  assert.deepEqual(res.body, { ok: true, archived: true, cancelError: null });
  assert.equal(calls[1][1].payload.stopActivity, true);
});

test('部署状态 GET 只读，不再在轮询里查阿里云订单', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy.js'), 'utf8');
  // 需求变更（2026-12-17）：页面新增「我已付款，重新检查」按钮，走 check-payment 的 POST
  // 会调 resumeAfterPayment 即时核单；那只是一次显式点击，不是每轮 GET 轮询。断言收窄到
  // GET 分支本身——它必须只读，用 recoverStuck 取值，不在轮询里问阿里云。
  const getBranch = source.slice(source.indexOf("if (req.method === 'GET')"), source.indexOf("const parsed = await readActionBody(req)"));
  assert.ok(getBranch.length > 0, '找不到 GET 分支');
  assert.doesNotMatch(getBranch, /resumeAfterPayment\(\)/);
  assert.match(getBranch, /state: recoverStuck\(\)/);
});
