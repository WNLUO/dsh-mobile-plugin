// 回查分批推进、重读新尾页并校验原目标，旧协议缺证明和子代理重编号均保持未知。
// 子会话回查须带父地址，不能把未覆盖发送水位的窗口当成未投递。
// 2026-12-30：桌面未报 Agent 身份时，有权威日志覆盖仍可证明未投递，不再一律回 409。
'use strict';

/**
 * 「这一发到底进没进」（GET /api/mobile/v1/session/delivery）的契约。
 *
 * 它是 App 那条离线发件箱的安全绳：手机在「宿主已经收下、还没等到回包」那一刻被杀掉时，
 * 重启后会拿着同一个 `clientMessageId` 问一句 —— 答「进过了」就不再重发。答错的两种方向
 * 代价不一样：
 *   · 明明进了却说没进 → 用户看到同一条消息说了两遍（模型也跑两遍）；
 *   · 明明没进却说进了 → 那条消息永久消失，而界面把它划掉了。
 * 所以这里两组都要钉：按 `source.rpcId`（`mobile:<id>`）认得出，别的 id 一条都不认。
 *
 * 另外两条：参数不全会 400 且不打宿主；宿主说「没有这条会话」要回 404，让 App 把发件箱
 * 里那条标成失败，而不是永远重试。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { handleSessionDelivery } = require('../lib/mobile/session-delivery.js');
const { handleSubagentPrompt } = require('../lib/mobile/subagents.js');
const { lookupDelivery, PAGES_PER_READ } = require('../lib/mobile/delivery-history.js');

function okValue(value) {
  return { result: { ok: true, value } };
}

function errValue(error) {
  return { result: { ok: false, error } };
}

function page(request, events, cursor, hasMore, source = 'paired-host') {
  const { sessionId, parentSessionId = '', beforeSeq = null } = request.payload;
  return okValue({ events, cursor, hasMore,
    deliveryPage: { kind: 'session-log-page-v1', source, sessionId, parentSessionId, beforeSeq, availableAfter: -1 } });
}

/** 起一个只挂 handleSessionDelivery 的真 http 服务，并记下宿主收到的每一次 history 调用。 */
async function serve(historyImpl) {
  const calls = [];
  const ctx = {
    apiProxy: {
      sessions: {
        history: async (request, signal) => {
          calls.push(request);
          return historyImpl(request, signal);
        },
      },
    },
  };
  const server = http.createServer((req, res) => {
    Promise.resolve(handleSessionDelivery(ctx, req, res)).catch((error) => {
      if (res.headersSent || res.writableEnded) return;
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'internal', message: String((error && error.message) || error) } }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    calls,
    base: `http://127.0.0.1:${port}/session/delivery`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** 一条 user/message 事件：正文随便，关键是 source.rpcId 里的投递 id。 */
function userEvent({ seq, rpcId, text = '在吗' }) {
  return {
    event: {
      type: 'user/message',
      seq,
      time: 1_700_000_000_000 + seq,
      data: {
        id: `msg-${seq}`,
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: 'user', rpcId },
      },
    },
  };
}

test('缺参数 → 400，且一次都不打宿主', async () => {
  const host = await serve(() => okValue({ events: [] }));
  try {
    for (const suffix of ['', '?sessionId=s1', '?clientMessageId=c1', '?sessionId=&clientMessageId=']) {
      const res = await fetch(`${host.base}${suffix}`);
      assert.equal(res.status, 400, `suffix=${suffix}`);
      const body = await res.json();
      assert.equal(body.ok, false);
      assert.equal(body.error.code, 'bad-request');
    }
    assert.equal(host.calls.length, 0, '参数不全不该消耗宿主一次历史扫描');
  } finally {
    await host.close();
  }
});

test('正文里认得到同一个投递 id → delivered:true 并带上 seq', async () => {
  const host = await serve(() => okValue({
    events: [userEvent({ seq: 3, rpcId: 'mobile:c1' }), userEvent({ seq: 4, rpcId: 'mobile:other' })],
  }));
  try {
    const res = await fetch(`${host.base}?sessionId=s1&clientMessageId=c1`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.delivered, true);
    assert.equal(body.seq, 3, '认到了就把那一发的位置一起回，省得 App 再猜');
    assert.equal(host.calls.length, 1);
    assert.equal(host.calls[0].payload.sessionId, 's1');
    assert.equal(host.calls[0].payload.maxMessages, 200, '每次只读有限一页');
  } finally {
    await host.close();
  }
});

test('带原父地址查子会话；缺页只在覆盖发送水位后能答未投递', async () => {
  const host = await serve(request => page(request, [{ seq: 17, type: 'turn/start', data: { turn: 2 } }], 17, true));
  try {
    const query = host.base + '?sessionId=child&parentSessionId=parent&clientMessageId=c1';
    assert.equal((await fetch(query + '&afterSeq=9')).status, 409);
    const response = await fetch(query + '&afterSeq=16');
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, delivered: false, coverage: { kind: 'session-log-v1',
      sessionId: 'child', parentSessionId: 'parent', clientMessageId: 'c1', fromExclusive: 16, throughSeq: 17 } });
    assert.equal(host.calls[0].payload.parentSessionId, 'parent');
    assert.equal(host.calls[0].payload.mode, 'continuable');
  } finally { await host.close(); }
});

test('残缺的历史响应不能授权重投', async () => {
  const host = await serve(() => okValue({}));
  try {
    assert.equal((await fetch(host.base + '?sessionId=s1&clientMessageId=c1')).status, 409);
  } finally { await host.close(); }
});

test('显式零水位可证明从头覆盖；旧记录没有水位及快照仍落后时均保持未知', async () => {
  const host = await serve(request => page(request, [userEvent({ seq: 1, rpcId: 'mobile:other' })], 1, true));
  try {
    const url = host.base + '?sessionId=s1&clientMessageId=missing';
    assert.equal((await fetch(url)).status, 409);
    assert.equal((await fetch(url + '&afterSeq=0')).status, 200);
    assert.equal((await fetch(url + '&afterSeq=2')).status, 409);
  } finally { await host.close(); }
});

test('只认 id，别的 rpcId 一概不算进', async () => {
  // 老宿主用户行的无原编号部分只有在首投水位以前才能排除；有效覆盖内仍要逐号查验。
  const host = await serve(request => page(request, [
    userEvent({ seq: 1, rpcId: 'desktop' }), userEvent({ seq: 2, rpcId: 'mobile:c2' }),
  ], 2, false));
  try {
    const res = await fetch(`${host.base}?sessionId=s1&clientMessageId=c1&afterSeq=1`);
    const body = await res.json();
    assert.equal(body.delivered, false);
    assert.equal(Object.prototype.hasOwnProperty.call(body, 'seq'), false, '没认到时不许摆一个假 seq');
  } finally {
    await host.close();
  }
});

test('跨多次回查固定同一日志切面；能找到末页以前的原号，缺失前也会重看新尾部', async () => {
  const count = 200 * (PAGES_PER_READ + 1) + 3;
  for (const outcome of ['older', 'new-tail', 'absent']) {
    // 全局 seq 有跳号，翻页用本页首个实际 seq 作为排他游标。
    const rows = Array.from({ length: count }, (_, index) => ({ type: 'turn/start', seq: index * 3, data: { turn: index } }));
    if (outcome === 'older') rows[1] = userEvent({ seq: 3, rpcId: 'mobile:long-id' }).event;
    const firstCut = rows.at(-1).seq;
    const host = await serve(request => {
      const { throughSeq = rows.at(-1).seq, beforeSeq = Infinity, maxMessages } = request.payload;
      const eligible = rows.filter(row => row.seq <= throughSeq && row.seq < beforeSeq);
      return page(request, eligible.slice(-maxMessages), throughSeq, eligible.length > maxMessages);
    });
    try {
      const url = host.base + '?sessionId=child&parentSessionId=parent&clientMessageId=long-id';
      const initial = await fetch(url);
      assert.equal(initial.status, 409);
      assert.equal(host.calls.length, PAGES_PER_READ);
      if (outcome === 'new-tail') rows.push(userEvent({ seq: firstCut + 9, rpcId: 'long-id' }).event);
      let response;
      for (let round = 0; round < 4; round++) {
        response = await fetch(url);
        if (response.status !== 409) break;
      }
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.delivered, outcome !== 'absent');
      if (outcome === 'absent') {
        assert.equal(result.coverage.fromExclusive, -1);
        assert.equal(result.coverage.throughSeq, firstCut);
      } else {
        assert.equal(result.seq, outcome === 'older' ? 3 : firstCut + 9);
      }
      const older = host.calls.map(call => call.payload).filter(call => 'beforeSeq' in call);
      assert(older.length >= PAGES_PER_READ);
      assert(older.every((call, i) => call.throughSeq === firstCut && (!i || call.beforeSeq < older[i - 1].beforeSeq)));
      assert(host.calls.every(({ payload }) => payload.sessionId === 'child' && payload.parentSessionId === 'parent'));
    } finally { await host.close(); }
  }
});

test('能分页却不会证明覆盖的旧宿主也能找回旧页精确原号，读尽无命中保持未知', async () => {
  const rows = [1, 3, 5, 7, 9].map(seq => ({ seq, type: 'turn/start' }));
  rows[0] = userEvent({ seq: 1, rpcId: 'mobile:earlier' }).event;
  const ctx = { apiProxy: { sessions: { history: async ({ payload }) => {
    const preceding = rows.filter(row => row.seq < (payload.beforeSeq ?? Infinity));
    return okValue({ cursor: 9, hasMore: preceding.length > 1, events: preceding.slice(-1) });
  } } } };
  const target = { sessionId: 's', parentSessionId: '', clientMessageId: 'earlier', afterSeq: null };
  const signal = new AbortController().signal;
  for (const id of ['earlier', 'absent']) {
    const request = { ...target, clientMessageId: id };
    assert.equal((await lookupDelivery(ctx, request, signal)).error.code, 'delivery-unknown');
    const result = await lookupDelivery(ctx, request, signal);
    if (id === 'earlier') assert.equal(result.seq, 1);
    else assert.equal(result.error.code, 'delivery-unknown');
  }
});

test('旧宿主短页、假终点、无原号、子代理重编号与读到别的宿主都不能授权重投', async () => {
  const old = userEvent({ seq: 8, rpcId: 'desktop-generated' });
  for (const reply of [
    () => okValue({ events: [], cursor: 8, hasMore: false }),
    request => page(request, [old], 8, false),
    request => page(request, [userEvent({ seq: 8, rpcId: 'mobile:replacement' })], 8, false),
    request => page(request, [old], 8, 'false'),
    request => {
      const response = page(request, [{ seq: 8, type: 'turn/start' }], 8, false);
      response.result.value.deliveryPage.availableAfter = 5;
      return response;
    },
    request => page(request, [{ seq: 8, type: 'turn/start' }], 8, true, 'a'),
    request => request.payload.beforeSeq === undefined ? page(request, [{ seq: 8, type: 'turn/start' }], 8, true, 'a')
      : page(request, [{ seq: 1, type: 'turn/start' }], 8, false, 'b'),
  ]) {
    const host = await serve(reply);
    try {
      const res = await fetch(host.base + '?sessionId=child&parentSessionId=parent&clientMessageId=original&afterSeq=0');
      assert.equal(res.status, 409);
      assert.equal((await res.json()).error.code, 'delivery-unknown');
    } finally { await host.close(); }
  }
});

test('旧子代理无消息 ID 的成功回执在插件重启后仍按原父子地址认领', async t => {
  const previous = process.env.DSH_HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-child-delivery-'));
  process.env.DSH_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const target = { parentSessionId: 'original-parent', sessionId: 'child', clientMessageId: 'original-id', afterSeq: 1 };
  const req = { headers: {}, body: { ...target, childSessionId: target.sessionId, text: '继续' } };
  const sender = { apiProxy: { subagents: { prompt: async () => okValue({}) } } };
  let result;
  await handleSubagentPrompt(sender, req, { req, writeHead() {}, end(body) { result = JSON.parse(body); } });
  assert.deepEqual(result, { ok: true, accepted: true });
  const reader = { apiProxy: { sessions: { history: async () => errValue({ code: 'host-unavailable' }) } } };
  const signal = new AbortController().signal;
  assert.deepEqual(await lookupDelivery(reader, target, signal), { delivered: true });
  assert.equal((await lookupDelivery(reader, { ...target, parentSessionId: 'other-parent' }, signal)).error.code, 'host-unavailable');
  const { deliveryKeyOf, rememberHostAccepted } = require('../lib/mobile/delivery-receipts.js');
  rememberHostAccepted(deliveryKeyOf(reader, 'a:b', 'id'));
  const plain = { apiProxy: { sessions: { history: async request => page(request, [], 1, false) } } };
  assert.equal((await lookupDelivery(plain, { ...target, sessionId: 'a', clientMessageId: 'b:id', parentSessionId: '' }, signal)).delivered, false);
  rememberHostAccepted('child:legacy-id');
  const stale = await lookupDelivery(plain, { ...target, parentSessionId: 'other-parent', clientMessageId: 'legacy-id' }, signal);
  assert.equal(stale.error.code, 'delivery-unknown');
  let dispatches = 0;
  const uncertain = { ...target, clientMessageId: 'legacy-without-ack' };
  const pendingRequest = { headers: {}, body: { ...req.body, clientMessageId: uncertain.clientMessageId } };
  const legacy = () => ({ apiProxy: { subagents: { prompt: async () => {
    dispatches++;
    return errValue({ code: 'timeout', message: '等待受理回包超时' });
  } } } });
  const pendingRes = { req: pendingRequest, writeHead() {}, end() {} };
  await handleSubagentPrompt(legacy(), pendingRequest, pendingRes);
  assert.equal((await lookupDelivery(plain, uncertain, signal)).error.code, 'delivery-unknown');
  await handleSubagentPrompt(legacy(), pendingRequest, pendingRes);
  assert.equal(dispatches, 1, '不确定时即使原样再 POST 也不能重复派发');
  const file = path.join(home, 'storages', 'mobile-plugin', 'session-delivery-receipts.json');
  fs.writeFileSync(file, '{broken');
  rememberHostAccepted('other:message');
  assert.equal(fs.readFileSync(file, 'utf8'), '{broken');
  assert.equal((await lookupDelivery(plain, { ...uncertain, clientMessageId: 'unreadable' }, signal)).error.code, 'delivery-unknown');
});

test('桌面切换实际 Agent 时丢弃旧页，同一设备下的收据也按原 Agent 隔开', async () => {
  let agent = 'first';
  const ctx = { currentAgentInfo: () => ({ id: agent }), apiProxy: { sessions: { history: async request => {
    agent = 'second';
    return page(request, [], 8, false);
  } } } };
  const target = { parentSessionId: '', sessionId: 's', clientMessageId: 'id', afterSeq: 4 };
  const { deliveryKeyOf } = require('../lib/mobile/delivery-receipts.js');
  const initial = deliveryKeyOf(ctx, 's', 'id');
  assert.equal((await lookupDelivery(ctx, target, new AbortController().signal)).error.code, 'delivery-unknown');
  assert.notEqual(deliveryKeyOf(ctx, 's', 'id'), initial);
});

test('已写宿主收件队列、尚未出现用户正文的原号可认领', async () => {
  const host = await serve(request => page(request, [{ seq: 9, type: 'agent/inbox/spliced',
    data: { inserted: [userEvent({ seq: 9, rpcId: 'mobile:queued' }).event.data] } }], 9, false));
  try {
    const response = await fetch(host.base + '?sessionId=child&parentSessionId=parent&clientMessageId=queued&afterSeq=6');
    assert.deepEqual(await response.json(), { ok: true, delivered: true, seq: 9 });
  } finally { await host.close(); }
});

test('宿主说没有这条会话 → 404（App 据此把发件箱那条标成失败，而不是永远重试）', async () => {
  const host = await serve(() => errValue({ code: 'session-not-found', message: '找不到会话' }));
  try {
    const res = await fetch(`${host.base}?sessionId=s1&clientMessageId=c1`);
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.code, 'session-not-found');
  } finally {
    await host.close();
  }
});

test('其余宿主错误 → 502，原话带回来（别把「读不到」说成「没送到」）', async () => {
  const host = await serve(() => errValue({ code: 'host-unavailable', message: '宿主正忙' }));
  try {
    const res = await fetch(`${host.base}?sessionId=s1&clientMessageId=c1`);
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.error.code, 'host-unavailable');
    assert.equal(body.error.message, '宿主正忙');
  } finally {
    await host.close();
  }
});


test('旧宿主忽略取消时，下一次同号回查仍可接手', { timeout: 1200 }, async () => {
  let notify;
  const started = new Promise(resolve => { notify = resolve; });
  let calls = 0;
  const ctx = { apiProxy: { sessions: { history: async request => {
    if (++calls === 1) { notify(); return new Promise(() => {}); }
    return page(request, [], -1, false);
  } } } };
  const target = { sessionId: 'session', clientMessageId: 'abandoned', parentSessionId: '', afterSeq: null };
  const first = new AbortController();
  const pending = lookupDelivery(ctx, target, first.signal);
  await started; first.abort();
  assert.equal((await pending).error.code, 'delivery-unknown');
  assert.equal((await lookupDelivery(ctx, target, new AbortController().signal)).delivered, false);
  assert.equal(calls, 2);
});

test('客户端断开后，正在回查的history收到取消信号', async () => {
  let started;
  let aborted;
  const ready = new Promise((resolve) => { started = resolve; });
  const stopped = new Promise((resolve) => { aborted = resolve; });
  const host = await serve((_request, signal) => {
    assert.ok(signal instanceof AbortSignal);
    started();
    return new Promise((resolve) => signal.addEventListener('abort', () => { aborted(); resolve(okValue({ events: [] })); }, { once: true }));
  });
  const ac = new AbortController();
  try {
    const response = fetch(`${host.base}?sessionId=s1&clientMessageId=c1`, { signal: ac.signal }).catch(() => null);
    await ready;
    ac.abort();
    await stopped;
    await response;
  } finally { await host.close(); }
});

test('桌面尚未报当前 Agent 身份时，权威日志仍可证明未投递 / 已投递', async () => {
  const base = { get: name => name === 'currentAgentInfo' ? () => null : name === 'desktopHistory' ? {} : null };
  const signal = new AbortController().signal;
  const target = { sessionId: 's1', parentSessionId: '', clientMessageId: 'c1', afterSeq: 0 };
  const plain = { ...base, apiProxy: { sessions: { history: async request => page(request, [], 2, false) } } };
  assert.deepEqual(await lookupDelivery(plain, target, signal), {
    delivered: false,
    coverage: { kind: 'session-log-v1', sessionId: 's1', parentSessionId: '', clientMessageId: 'c1', fromExclusive: 0, throughSeq: 2 },
  });
  const hit = { ...base, apiProxy: { sessions: { history: async request => page(request, [userEvent({ seq: 1, rpcId: 'mobile:c1' })], 2, false) } } };
  assert.deepEqual(await lookupDelivery(hit, target, signal), { delivered: true, seq: 1 });
  // 没有日志来源证明时仍保持未知，绝不凭空签发覆盖。
  const blind = { ...base, apiProxy: { sessions: { history: async () => okValue({ events: [], cursor: 2, hasMore: false }) } } };
  assert.equal((await lookupDelivery(blind, target, signal)).error.code, 'delivery-unknown');
});

test('空来源写下的收据在 Agent 身份到位后仍认得出，杜绝同号重投', async t => {
  const previous = process.env.DSH_HOME;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-delivery-source-'));
  process.env.DSH_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const { rememberHostAccepted, deliveryKeyOf } = require('../lib/mobile/delivery-receipts.js');
  const blank = { currentAgentInfo: () => null, desktopHistory: {}, apiProxy: {} };
  rememberHostAccepted(deliveryKeyOf(blank, 's1', 'c1', '', ''));
  const known = { apiProxy: { sessions: { history: async request => page(request, [], 2, false) } } };
  const signal = new AbortController().signal;
  assert.deepEqual(await lookupDelivery(known, { sessionId: 's1', parentSessionId: '', clientMessageId: 'c1', afterSeq: 0 }, signal),
    { delivered: true }, '身份从空到位时不能给已收下的同号签发未投递覆盖');
});
