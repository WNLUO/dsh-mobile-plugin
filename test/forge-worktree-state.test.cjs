'use strict';

/**
 * 工作树状态读在「这台电脑没装 Forge 面板」时的口径。
 *
 * 没装是绝大多数电脑的常态，不是故障：App 每次打开对话都会问一次这条状态，若这里回 5xx，
 * 传输层会把它当成线路坏了 —— 逐条候选换路、记线路失败、往诊断环里写三条 503，紧接着那次
 * 大一点的读（已归档列表整份重建）就可能撞在刚被判可疑的短预算上超时。所以这里必须回
 * 200 + `capabilities.available === false`，让 App 安静跳过。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { handleWorktreeState } = require('../lib/mobile/forge-worktree.js');

function makeCtx(services) {
  return { get: (name) => services[name] || null };
}

function makeRes() {
  const res = {
    status: 0,
    body: null,
    headers: null,
    writeHead(status, headers) { res.status = status; res.headers = headers; },
    end(raw) { res.body = JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw)); },
  };
  return res;
}

function request(sessionId = 's1') {
  return { url: `/api/mobile/v1/git/worktree/state?sessionId=${encodeURIComponent(sessionId)}`, method: 'GET' };
}

test('宿主没挂 Forge 面板：状态读取回 200「没有工作树」，不回 5xx', async () => {
  const res = makeRes();
  await handleWorktreeState(makeCtx({}), request(), res);
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.worktree, null);
  assert.equal(res.body.capabilities.available, false);
});

test('面板在但工作树服务没挂：同样是「没有这个功能」，回 200', async () => {
  const res = makeRes();
  await handleWorktreeState(makeCtx({
    forgePanel: { requestWorktree() {} },
    typertGateway: { invoke() {}, stream() {} },
  }), request(), res);
  assert.equal(res.status, 200);
  assert.equal(res.body.worktree, null);
  assert.equal(res.body.capabilities.available, false);
});

test('缺 sessionId 仍是 400：参数错不能混进「没有这个功能」', async () => {
  const res = makeRes();
  await handleWorktreeState(makeCtx({}), { url: '/api/mobile/v1/git/worktree/state', method: 'GET' }, res);
  assert.equal(res.status, 400);
  assert.equal(res.body.ok, false);
});
