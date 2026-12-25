// 覆盖 Host-wide Schedule v2 的目标、投递记录、精确状态和 CAS 契约。
'use strict';

/**
 * 定时任务四条移动端路由的契约（catalog / list / history / delete）。
 *
 * 手机端要在对话之外看到「这个会话排了什么、上次跑到什么时候、删掉一条排错的任务」，
 * 数据全在宿主的 `ScheduleService` 里。这个代理最容易写错的地方不是转发，而是**形状**：
 *
 *  1. 宿主 `catalog()` 的每项是「裸记录 + sessionId + status + 可选 lastDelivery」，
 *     而 `list()` 只回裸记录。手机只认一种 `ScheduleEntry` —— list 出来的条目必须补上
 *     请求里的 sessionId、`state` 恒为 active，否则 App 拿到的两批数据没法共用一套渲染。
 *  2. 宿主没有这个服务（老宿主）时必须回 503 `schedule-unavailable`，**不能**回空列表：
 *     App 要能分辨「这台电脑没有这个功能」和「一条任务都没有」。
 *  3. 收敛按 jobs.js 的口径：必填坏了丢整条，可选字段坏了只丢字段，超长截断不丢整条。
 *  4. `history` 的 `limit` 缺省 20、只收 1–100；两类宿主结果码（任务不存在 / 游标失效）
 *     分别是 404 与 409，`delete` 的 not_found 反而是 2xx —— 删一条已经不存在的任务
 *     不算失败，App 刷新一下就行。
 *
 * 本测试驱动真实 handler（起一个只挂这四条的 http 服务、走真 req/res），宿主那一侧
 * 换成假对象，不连真宿主。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const {
  handleScheduleCatalog,
  handleScheduleList,
  handleScheduleView,
  handleScheduleHistory,
  handleScheduleDelete,
} = require('../lib/mobile/schedule.js');
const { readWiring } = require('./lib/wiring.cjs');

const BASE = '/api/mobile/v1/schedule';

const HANDLERS = {
  [`${BASE}/catalog`]: handleScheduleCatalog,
  [`${BASE}/list`]: handleScheduleList,
  [`${BASE}/view`]: handleScheduleView,
  [`${BASE}/history`]: handleScheduleHistory,
  [`${BASE}/delete`]: handleScheduleDelete,
};

/** 宿主 history 的空结果（字段与真宿主一致）。 */
const emptyHistory = (id) => ({
  id,
  records: [],
  earlierRecordsUnavailable: false,
  earlierRecordsPruned: false,
  retention: { days: 7, records: 100 },
});

/**
 * 起一个只挂四条路由的真 http 服务；宿主一侧是假 `schedule` 服务。
 *
 * `options.missing` 让 `ctx.get('schedule')` 回 undefined（老宿主）；否则四个方法各自
 * 调 `options.*` 的实现，缺省给合法空值。所有调用参数都记在 `calls` 里。
 */
async function serve(options = {}) {
  const calls = { catalog: 0, list: [], view: [], history: [], delete: [], edit: [] };
  let service;
  if (!options.missing) {
    service = {
      catalog: async () => {
        calls.catalog += 1;
        return options.catalog ? options.catalog() : [];
      },
      view: async (payload) => {
        calls.view.push(payload);
        return options.view ? options.view(payload) : { id: payload.id, code: 'schedule_not_found' };
      },
      list: async (payload) => {
        calls.list.push(payload);
        return options.list ? options.list(payload) : [];
      },
      history: async (payload) => {
        calls.history.push(payload);
        return options.history ? options.history(payload) : emptyHistory(payload.id);
      },
    };
    // v2 宿主把 delete 并进了 edit，服务上没有 delete 这个方法 —— 真宿主就是这样。
    if (options.v2) {
      service.edit = async (payload) => {
        calls.edit.push(payload);
        return options.edit ? options.edit(payload) : { id: payload.id, deleted: true };
      };
    } else {
      service.delete = async (payload) => {
        calls.delete.push(payload);
        return options.delete ? options.delete(payload) : { id: payload.id, deleted: true };
      };
    }
  }
  const ctx = { get: (name) => (name === 'schedule' ? service : undefined) };

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://x').pathname;
    const handler = HANDLERS[pathname];
    if (!handler) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    Promise.resolve(handler(ctx, req, res)).catch((error) => {
      if (res.headersSent || res.writableEnded) return;
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'internal', message: String((error && error.message) || error) } }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    calls,
    get: async (path, query = '') => {
      const response = await fetch(`${origin}${path}${query}`);
      return { status: response.status, body: await response.json() };
    },
    post: async (path, body) => {
      const response = await fetch(`${origin}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() };
    },
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** 起宿主、跑断言、收尾。 */
async function withHost(options, run) {
  const host = await serve(options);
  try {
    return await run(host);
  } finally {
    await host.close();
  }
}

/** 宿主 catalog 里的一条（裸记录 + sessionId + status + lastDelivery）。 */
function weekly(over = {}) {
  return {
    id: 'schedule-weekly',
    kind: 'weekly',
    title: '每周周报',
    prompt: '整理这一周的改动',
    scheduledAt: '2026-10-26T01:00:00.000Z',
    time: '09:00:00.000',
    timeZone: 'Asia/Shanghai',
    weekdays: [1, 3],
    sessionId: 'session-a',
    status: 'active',
    lastDelivery: { scheduledAt: '2026-10-19T01:00:00.000Z', deliveredAt: '2026-10-19T01:00:03.000Z' },
    ...over,
  };
}

test('catalog：手机形状（state 由 status 收敛），并带 serverNow', async () => {
  const cron = {
    id: 'schedule-cron',
    kind: 'cron',
    title: '每天九点',
    prompt: '晨报',
    scheduledAt: '2026-10-22T01:00:00.000Z',
    expression: '0 9 * * *',
    timeZone: 'UTC',
    sessionId: 'session-b',
    status: 'inactive',
  };
  await withHost({ catalog: () => [weekly(), cron] }, async (host) => {
    const before = Date.now();
    const res = await host.get(`${BASE}/catalog`);
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(typeof res.body.serverNow, 'number');
    assert.ok(Math.abs(res.body.serverNow - before) < 10_000, 'serverNow 应该是宿主此刻的时间');
    assert.equal(res.body.records.length, 2);

    const [first, second] = res.body.records;
    // 精确键集合：多一个 status / 少一个 prompt 都算契约破了。
    assert.deepEqual(
      Object.keys(first).sort(),
      ['id', 'involvedSessionIds', 'kind', 'lastDelivery', 'prompt', 'scheduledAt', 'sessionId', 'state', 'status', 'target', 'targetSessionId', 'time', 'timeZone', 'title', 'weekdays'],
    );
    assert.equal(first.id, 'schedule-weekly');
    assert.equal(first.sessionId, 'session-a');
    assert.equal(first.kind, 'weekly');
    assert.equal(first.title, '每周周报');
    assert.equal(first.prompt, '整理这一周的改动');
    assert.equal(first.scheduledAt, '2026-10-26T01:00:00.000Z');
    assert.equal(first.state, 'active');
    assert.equal(first.time, '09:00:00.000');
    assert.equal(first.timeZone, 'Asia/Shanghai');
    assert.deepEqual(first.weekdays, [1, 3]);
    assert.deepEqual(first.lastDelivery, {
      scheduledAt: '2026-10-19T01:00:00.000Z',
      deliveredAt: '2026-10-19T01:00:03.000Z',
    });
    assert.equal(first.status, 'active', 'status 保留宿主精确状态，旧 state 不变');

    assert.equal(second.state, 'inactive');
    assert.equal(second.expression, '0 9 * * *');
    assert.equal(second.timeZone, 'UTC');
    assert.equal('time' in second, false, 'cron 不带 time');
    assert.equal('lastDelivery' in second, false);
  });
});

test('list：从目录里筛出该会话的全部任务（active + inactive 都要）', async () => {
  const every = {
    id: 'schedule-every',
    sessionId: 'session-b',
    status: 'active',
    kind: 'every',
    title: '每小时看一次构建',
    prompt: '看构建',
    scheduledAt: '2026-10-21T03:00:00.000Z',
    everySeconds: 3600,
  };
  // 一次性任务跑完就是 inactive：从前这条被宿主 list 挡掉，手机上等于「任务凭空没了」。
  const done = {
    id: 'schedule-once',
    sessionId: 'session-b',
    status: 'inactive',
    kind: 'at',
    title: '明早提醒我',
    prompt: '提醒',
    scheduledAt: '2026-10-20T01:00:00.000Z',
  };
  const other = {
    id: 'schedule-other',
    sessionId: 'session-a',
    status: 'active',
    kind: 'every',
    title: '别的会话的任务',
    prompt: '无关',
    scheduledAt: '2026-10-21T03:00:00.000Z',
    everySeconds: 600,
  };
  await withHost({ catalog: () => [every, done, other] }, async (host) => {
    const res = await host.get(`${BASE}/list`, '?sessionId=session-b');
    assert.equal(res.status, 200);
    assert.deepEqual(host.calls.list, [], '不再问宿主的 list（它只回还在跑的裸记录）');
    assert.equal(host.calls.catalog, 1);
    assert.deepEqual(res.body.records.map((r) => r.id).sort(), ['schedule-every', 'schedule-once']);
    const byId = Object.fromEntries(res.body.records.map((r) => [r.id, r]));
    assert.equal(byId['schedule-every'].state, 'active');
    assert.equal(byId['schedule-once'].state, 'inactive', '已结束的必须如实标成 inactive');
    assert.equal(byId['schedule-every'].everySeconds, 3600);
    assert.equal(byId['schedule-every'].status, 'active');
    assert.equal(typeof res.body.serverNow, 'number', '按会话看也要带宿主的钟');
  });
});

test('list?brief=1：只回条数与最近要跑的那条，筛选口径与整份清单一致', async () => {
  const a = {
    id: 'schedule-a', sessionId: 'session-b', status: 'active', kind: 'every',
    title: '每小时', prompt: '看构建', scheduledAt: '2026-10-21T03:00:00.000Z', everySeconds: 3600,
  };
  const b = {
    id: 'schedule-b', sessionId: 'session-b', status: 'active', kind: 'at',
    title: '更早那条', prompt: '提醒', scheduledAt: '2026-10-20T01:00:00.000Z',
  };
  const done = { id: 'schedule-done', sessionId: 'session-b', status: 'inactive', kind: 'at', title: '已结束', prompt: 'x' };
  const other = { id: 'schedule-other', sessionId: 'session-a', status: 'active', kind: 'every', title: '别的会话', prompt: 'x' };
  await withHost({ catalog: () => [a, b, done, other] }, async (host) => {
    const res = await host.get(`${BASE}/list`, '?sessionId=session-b&brief=1');
    assert.equal(res.status, 200);
    assert.equal(res.body.brief, true);
    assert.equal(res.body.count, 2, '只数 active；inactive 与别的会话都不算');
    assert.equal(res.body.firstTaskId, 'schedule-b', '下次运行最近的那条（10-20 早于 10-21）');
    assert.equal('records' in res.body, false, 'brief 档不搬每条任务的正文本与规则');
    // 与整份清单同一套筛选：同一条会话、同一种 active 判据。
    const full = await host.get(`${BASE}/list`, '?sessionId=session-b');
    assert.deepEqual(
      full.body.records.filter((r) => r.state === 'active').map((r) => r.id).sort(),
      ['schedule-a', 'schedule-b'],
    );
  });
});

test('list?brief=1：一条活动任务都没有时回 count 0 且不带 firstTaskId', async () => {
  const done = { id: 'schedule-done', sessionId: 'session-c', status: 'inactive', kind: 'at', title: '已结束', prompt: 'x' };
  await withHost({ catalog: () => [done] }, async (host) => {
    const res = await host.get(`${BASE}/list`, '?sessionId=session-c&brief=1');
    assert.equal(res.status, 200);
    assert.equal(res.body.count, 0);
    assert.equal('firstTaskId' in res.body, false);
  });
});

test('history：默认 limit 20，游标 / 保留策略 / 两条标记原样回给手机', async () => {
  const hostResult = () => ({
    id: 'schedule-weekly',
    records: [
      { scheduledAt: '2026-10-19T01:00:00.000Z', deliveredAt: '2026-10-19T01:00:03.000Z', messageId: 'm-3', prompt: '实际跑的内容' },
      { scheduledAt: '2026-10-12T01:00:00.000Z', deliveredAt: '2026-10-12T01:00:02.000Z', messageId: 'm-2' },
    ],
    earlierRecordsUnavailable: true,
    earlierRecordsPruned: false,
    retention: { days: 7, records: 300 },
    nextBefore: 'm-2',
  });
  await withHost({ history: hostResult }, async (host) => {
    const res = await host.get(`${BASE}/history`, '?sessionId=session-a&id=schedule-weekly');
    assert.equal(res.status, 200);
    assert.deepEqual(host.calls.history[0], { sessionId: 'session-a', id: 'schedule-weekly', limit: 20 });
    assert.equal(res.body.ok, true);
    assert.equal(res.body.id, 'schedule-weekly');
    assert.equal(res.body.earlierRecordsUnavailable, true);
    assert.equal(res.body.earlierRecordsPruned, false);
    assert.deepEqual(res.body.retention, { days: 7, records: 300 });
    assert.equal(res.body.nextBefore, 'm-2');
    assert.equal(res.body.records.length, 2);
    assert.deepEqual(
      Object.keys(res.body.records[0]).sort(),
      ['deliveredAt', 'messageId', 'prompt', 'scheduledAt'],
    );
    assert.equal(res.body.records[0].messageId, 'm-3');
    assert.equal('prompt' in res.body.records[1], false, '记录里的 prompt 是可选的');

    // 带游标与显式 limit 时原样转给宿主。
    await host.get(`${BASE}/history`, '?sessionId=session-a&id=schedule-weekly&limit=5&before=m-2');
    assert.deepEqual(host.calls.history[1], { sessionId: 'session-a', id: 'schedule-weekly', limit: 5, before: 'm-2' });
  });
});

test('delete：命中时回 deleted: true，参数原样带给宿主', async () => {
  await withHost({}, async (host) => {
    const res = await host.post(`${BASE}/delete`, { sessionId: 'session-a', id: 'schedule-weekly' });
    assert.equal(res.status, 200);
    assert.deepEqual(host.calls.delete, [{ sessionId: 'session-a', id: 'schedule-weekly' }]);
    assert.deepEqual(res.body, { ok: true, id: 'schedule-weekly', deleted: true });
  });
});

test('宿主没有 schedule 服务：四条都是 503 schedule-unavailable，不是空列表', async () => {
  await withHost({ missing: true }, async (host) => {
    const cases = [
      [`${BASE}/catalog`, ''],
      [`${BASE}/list`, '?sessionId=session-a'],
      [`${BASE}/history`, '?sessionId=session-a&id=schedule-weekly'],
    ];
    for (const [path, query] of cases) {
      const res = await host.get(path, query);
      assert.equal(res.status, 503, `${path} 在无 schedule 服务的宿主上应回 503`);
      assert.deepEqual(res.body, { ok: false, error: { code: 'schedule-unavailable', message: '宿主没有定时任务服务' } });
      assert.equal('records' in res.body, false, '不能回一个看起来像空列表的 200');
    }
    const del = await host.post(`${BASE}/delete`, { sessionId: 'session-a', id: 'schedule-weekly' });
    assert.equal(del.status, 503);
    assert.equal(del.body.error.code, 'schedule-unavailable');
    assert.deepEqual(del.body, { ok: false, error: { code: 'schedule-unavailable', message: '宿主没有定时任务服务' } });
  });
});

test('宿主调用抛错：502 + 原文；带已知码就透传那个码', async () => {
  await withHost({ catalog: () => { throw new Error('宿主磁盘满了'); } }, async (host) => {
    const res = await host.get(`${BASE}/catalog`);
    assert.equal(res.status, 502);
    assert.deepEqual(res.body, { ok: false, error: { code: 'schedule_failed', message: '宿主磁盘满了' } });
  });

  await withHost({
    history: () => {
      throw Object.assign(new Error('limit 不在 1–100'), { code: 'invalid_rule' });
    },
  }, async (host) => {
    const res = await host.get(`${BASE}/history`, '?sessionId=session-a&id=schedule-weekly');
    assert.equal(res.status, 502);
    assert.equal(res.body.error.code, 'invalid_rule');
    assert.equal(res.body.error.message, 'limit 不在 1–100');
    assert.equal(res.body.ok, false);
  });

  await withHost({ delete: () => { throw new Error('写盘失败'); } }, async (host) => {
    const res = await host.post(`${BASE}/delete`, { sessionId: 'session-a', id: 'schedule-weekly' });
    assert.equal(res.status, 502);
    assert.equal(res.body.error.message, '写盘失败');
  });
});

test('缺参数与 limit 越界：400，且压根不往宿主发请求', async () => {
  await withHost({}, async (host) => {
    for (const [path, query] of [
      [`${BASE}/list`, ''],
      [`${BASE}/history`, '?sessionId=session-a'],
    ]) {
      const res = await host.get(path, query);
      assert.equal(res.status, 400, `${path}${query} 应回 400`);
      assert.equal(res.body.error.code, 'invalid_selector');
    }
    for (const limit of ['0', '101', 'abc', '1.5', '-3', '']) {
      const res = await host.get(`${BASE}/history`, `?sessionId=session-a&id=schedule-weekly&limit=${encodeURIComponent(limit)}`);
      assert.equal(res.status, 400, `limit=${JSON.stringify(limit)} 应回 400`);
      assert.equal(res.body.error.code, 'invalid_limit');
    }
    assert.equal(host.calls.list.length, 0, '参数不合法时不该去问宿主');
    assert.equal(host.calls.history.length, 0);

    for (const body of [{}, { sessionId: 'session-a' }, { id: 'schedule-weekly' }]) {
      const res = await host.post(`${BASE}/delete`, body);
      assert.equal(res.status, 400);
      assert.equal(res.body.error.code, 'invalid_selector');
    }
    assert.equal(host.calls.delete.length, 0);

    // 两个端点值必须真的收：1 与 100。
    for (const limit of ['1', '100']) {
      const res = await host.get(`${BASE}/history`, `?sessionId=session-a&id=schedule-weekly&limit=${limit}`);
      assert.equal(res.status, 200, `limit=${limit} 是合法边界`);
    }
    assert.deepEqual(host.calls.history.map((c) => c.limit), [1, 100]);
  });
});

test('history 的两类宿主结果码：任务不存在 404、游标失效 409', async () => {
  await withHost({ history: () => ({ id: 'schedule-weekly', code: 'schedule_not_found' }) }, async (host) => {
    const res = await host.get(`${BASE}/history`, '?sessionId=session-a&id=schedule-weekly');
    assert.equal(res.status, 404);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.error.code, 'schedule_not_found');
  });

  await withHost({ history: () => ({ id: 'schedule-weekly', code: 'delivery_cursor_not_found' }) }, async (host) => {
    const res = await host.get(`${BASE}/history`, '?sessionId=session-a&id=schedule-weekly&before=m-9');
    assert.equal(res.status, 409);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.error.code, 'delivery_cursor_not_found');
  });
});

test('delete 的 not_found 不算失败：200 + deleted: false + 码', async () => {
  await withHost({
    delete: () => ({ id: 'schedule-weekly', deleted: false, code: 'schedule_not_found' }),
  }, async (host) => {
    const res = await host.post(`${BASE}/delete`, { sessionId: 'session-a', id: 'schedule-weekly' });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { ok: true, id: 'schedule-weekly', deleted: false, code: 'schedule_not_found' });
  });
});

test('收敛：必填（id / kind / title / sessionId）坏了丢整条', async () => {
  const rows = [
    weekly(),
    weekly({ id: null }),
    weekly({ id: '   ' }),
    weekly({ kind: 'monthly' }),
    weekly({ kind: undefined }),
    weekly({ title: '   ' }),
    weekly({ sessionId: undefined }),
    null,
    'oops',
    [],
  ];
  await withHost({ catalog: () => rows }, async (host) => {
    const res = await host.get(`${BASE}/catalog`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.records.map((r) => r.id), ['schedule-weekly']);
  });
});

test('收敛：可选字段坏了只丢字段，超长截断不丢整条', async () => {
  const rows = [
    weekly({
      scheduledAt: 1_792_544_544_077,
      weekdays: [1, '3'],
      timeZone: 'T'.repeat(100),
      title: '标'.repeat(300),
      prompt: 'p'.repeat(5000),
    }),
    { id: 'schedule-every', kind: 'every', title: '每小时', prompt: 'p', everySeconds: 0, sessionId: 'session-a', status: 'active' },
    { id: 'schedule-after', kind: 'after', title: '一分钟后', prompt: 'p', afterSeconds: '60', sessionId: 'session-a', status: 'active' },
    // at 没有专有字段：宿主残留的 expression / time 不许顺手转发。
    { id: 'schedule-at', kind: 'at', title: '到点一次', prompt: 'p', expression: '0 9 * * *', time: '09:00:00.000', sessionId: 'session-a', status: 'active' },
  ];
  await withHost({ catalog: () => rows }, async (host) => {
    const res = await host.get(`${BASE}/catalog`);
    assert.equal(res.status, 200);
    assert.equal(res.body.records.length, 4, '可选字段坏掉不该连累整条');
    const [first, every, after, at] = res.body.records;
    assert.equal('scheduledAt' in first, false, 'scheduledAt 不是字符串 → 只丢这个字段');
    assert.equal('weekdays' in first, false, 'weekdays 混字符串 → 只丢这个字段');
    assert.equal(first.timeZone.length, 64);
    assert.equal(first.title.length, 200);
    assert.equal(first.prompt.length, 4000);
    assert.equal('everySeconds' in every, false, 'everySeconds=0 不是正数');
    assert.equal('afterSeconds' in after, false, 'afterSeconds 是字符串不算数');
    assert.equal(after.kind, 'after');
    assert.deepEqual(
      Object.keys(at).sort(),
      ['id', 'involvedSessionIds', 'kind', 'prompt', 'sessionId', 'state', 'status', 'target', 'targetSessionId', 'title'],
      'at 只该有基础字段',
    );
  });
});

test('收敛：按 id 去重、单帧最多 500 条', async () => {
  const many = Array.from({ length: 501 }, (_, i) => weekly({ id: `schedule-${i}` }));
  await withHost({ catalog: () => [weekly(), weekly(), ...many] }, async (host) => {
    const res = await host.get(`${BASE}/catalog`);
    assert.equal(res.status, 200);
    assert.equal(res.body.records.length, 500);
    assert.equal(res.body.records[0].id, 'schedule-weekly');
    assert.equal(res.body.records.at(-1).id, 'schedule-498', '去重后共 501 条，截到 500');
    assert.equal(new Set(res.body.records.map((r) => r.id)).size, 500, '同 id 只留先出现的那条');
  });
});

test('history 记录也收敛：缺 messageId 的丢掉，条数封顶 100', async () => {
  const records = Array.from({ length: 150 }, (_, i) => ({
    scheduledAt: '2026-10-19T01:00:00.000Z',
    deliveredAt: '2026-10-19T01:00:03.000Z',
    messageId: `m-${i}`,
  }));
  await withHost({
    history: () => ({ id: 'schedule-weekly', records: [{ scheduledAt: 'x' }, ...records], retention: { days: 7, records: 300 } }),
  }, async (host) => {
    const res = await host.get(`${BASE}/history`, '?sessionId=session-a&id=schedule-weekly');
    assert.equal(res.status, 200);
    assert.equal(res.body.records.length, 100);
    assert.equal(res.body.records[0].messageId, 'm-0', '缺 messageId 的记录被丢掉，不是占个头');
    assert.equal(res.body.records.at(-1).messageId, 'm-99');
  });
});

test('四条路由真的挂在路由表上，schedule 模块也被引入了', () => {
  const wiring = readWiring();
  for (const path of Object.keys(HANDLERS)) {
    assert.ok(wiring.includes(`route('${path}',`), `路由表里没有 ${path}`);
  }
  assert.match(wiring, /require\(['"](?:\.\.?\/mobile)\/schedule(?:\.js)?['"]\)/);
});

// ── v2 宿主：会话归属挪进 target、状态多了 paused/ended、多一种 rrule ──────────────
//
// 2026-11-07 用户报「电脑上有任务、手机显示 0 条」。根因是 v2 宿主把会话归属从行上的
// `sessionId` 挪进了 `target`，手机这侧只认老位置，于是每条都被当「缺字段」整条丢掉 ——
// 接口 200、清单为空，页面照常写「还没有任务」。下面几条钉住新旧两种形状都能读出来。

test('v2 行：会话归属从 target 里取，不再要求行上有 sessionId', async () => {
  const row = {
    id: 'schedule-v2',
    kind: 'every',
    title: 'v2 任务',
    prompt: 'p',
    everySeconds: 3600,
    scheduledAt: '2026-11-08T01:00:00.000Z',
    status: 'active',
    target: { kind: 'session', sessionId: 'session-v2' },
    involvedSessionIds: ['session-v2'],
  };
  await withHost({ catalog: () => [row] }, async (host) => {
    const res = await host.get(`${BASE}/catalog`);
    assert.equal(res.status, 200);
    assert.equal(res.body.records.length, 1, 'v2 行不能被当成缺 sessionId 丢掉');
    assert.equal(res.body.records[0].sessionId, 'session-v2');
    assert.equal(res.body.records[0].state, 'active');
  });
});

test('v2 目录保留无会话 new 任务，list 按参与会话与实际投递会话筛选', async () => {
  const row = weekly({ id: 'global-new', sessionId: undefined, target: { kind: 'new', create: { cwd: '/project', agentPreset: 'default' } }, involvedSessionIds: [], status: 'paused' });
  await withHost({ catalog: () => [row, { ...row, id: 'delivered', involvedSessionIds: ['creator', 'editor'], lastDelivery: { scheduledAt: '2026-11-01T00:00:00Z', deliveredAt: '2026-11-01T00:00:01Z', messageId: 'm-1', targetSessionId: 'recipient' } }] }, async (host) => {
    const catalog = await host.get(`${BASE}/catalog`);
    assert.equal(catalog.body.records[0].sessionId, '');
    assert.deepEqual(catalog.body.records[0].target, row.target);
    assert.equal(catalog.body.records[0].status, 'paused');
    assert.equal(catalog.body.records[0].state, 'inactive');
    for (const session of ['editor', 'recipient']) {
      const list = await host.get(`${BASE}/list`, `?sessionId=${session}`);
      assert.deepEqual(list.body.records.map((r) => r.id), ['delivered']);
      assert.equal(list.body.records[0].lastDelivery.targetSessionId, 'recipient');
    }
  });
});

test('view 按 id 调宿主，history 不要求目标会话并保留 targetSessionId', async () => {
  const row = weekly({ target: { kind: 'new_once', sessionId: 'reserved', create: {} }, sessionId: undefined, status: 'ended' });
  await withHost({ view: () => row, history: () => ({ ...emptyHistory(row.id), records: [{ messageId: 'm-1', targetSessionId: 'reserved' }] }) }, async (host) => {
    const viewed = await host.get(`${BASE}/view`, `?id=${row.id}`);
    assert.deepEqual(host.calls.view, [{ id: row.id }]);
    assert.equal(viewed.body.record.target.sessionId, 'reserved');
    assert.equal(viewed.body.record.status, 'ended');
    const history = await host.get(`${BASE}/history`, `?id=${row.id}`);
    assert.equal(history.body.records[0].targetSessionId, 'reserved');
  });
});

test('v2 行：target 是 new（没有确定会话）时退回 involvedSessionIds 第一条', async () => {
  const row = {
    id: 'schedule-new',
    kind: 'daily',
    title: '每次新建会话',
    prompt: 'p',
    time: '09:00:00.000',
    timeZone: 'Asia/Shanghai',
    scheduledAt: '2026-11-08T01:00:00.000Z',
    status: 'active',
    target: { kind: 'new', create: {} },
    involvedSessionIds: ['session-first', 'session-other'],
  };
  await withHost({ catalog: () => [row] }, async (host) => {
    const res = await host.get(`${BASE}/catalog`);
    assert.equal(res.body.records[0].sessionId, 'session-first');
  });
});

test('v2 状态：paused / ended 都收成已结束，active 才是已开启', async () => {
  const base = { kind: 'every', prompt: 'p', everySeconds: 60, target: { kind: 'session', sessionId: 'session-a' } };
  const rows = [
    { ...base, id: 'schedule-a', title: 'A', status: 'active' },
    { ...base, id: 'schedule-p', title: 'P', status: 'paused' },
    { ...base, id: 'schedule-e', title: 'E', status: 'ended' },
  ];
  await withHost({ catalog: () => rows }, async (host) => {
    const res = await host.get(`${BASE}/catalog`);
    assert.deepEqual(res.body.records.map((r) => `${r.id}:${r.state}`), [
      'schedule-a:active',
      'schedule-p:inactive',
      'schedule-e:inactive',
    ]);
  });
});

test('v2 的 rrule 行：规则整段转发，时区从 DTSTART 里取出来补上', async () => {
  const row = {
    id: 'schedule-rrule',
    kind: 'rrule',
    title: '工作日早盘',
    prompt: 'p',
    rrule: 'DTSTART;TZID=Asia/Shanghai:20261109T090000\nRRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR',
    scheduledAt: '2026-11-09T01:00:00.000Z',
    status: 'active',
    target: { kind: 'session', sessionId: 'session-a' },
    involvedSessionIds: ['session-a'],
  };
  await withHost({ catalog: () => [row] }, async (host) => {
    const res = await host.get(`${BASE}/catalog`);
    const entry = res.body.records[0];
    assert.equal(entry.kind, 'rrule', 'rrule 不该再被当成不认识的 kind 丢掉');
    assert.match(entry.rrule, /^DTSTART;TZID=Asia\/Shanghai:/);
    assert.equal(entry.timeZone, 'Asia/Shanghai', '时区从 DTSTART 取，详情页那一行才有东西写');
  });
});

test('宿主的可执行状态三格原样透传；宿主没给时不编造', async () => {
  const row = {
    id: 'schedule-rrule',
    kind: 'rrule',
    title: '工作日早盘',
    prompt: 'p',
    rrule: 'DTSTART;TZID=Asia/Shanghai:20261109T090000\nRRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR',
    scheduledAt: '2026-11-09T01:00:00.000Z',
    status: 'active',
    sessionId: 'session-a',
    executable: false,
    executionStatus: 'unsupported',
    unsupportedReason: 'kind-unsupported',
  };
  await withHost({ catalog: () => [row] }, async (host) => {
    const res = await host.get(`${BASE}/catalog`);
    const entry = res.body.records[0];
    assert.equal(entry.executable, false, '可执行与否不能被收敛掉');
    assert.equal(entry.executionStatus, 'unsupported');
    assert.equal(entry.unsupportedReason, 'kind-unsupported');
  });

  const bare = { id: 'schedule-bare', kind: 'every', title: 'B', prompt: 'p', everySeconds: 60, sessionId: 'session-a' };
  await withHost({ catalog: () => [bare] }, async (host) => {
    const res = await host.get(`${BASE}/catalog`);
    const entry = res.body.records[0];
    assert.equal('executable' in entry, false, '旧宿主没给的字段不能编一个默认值');
    assert.equal('executionStatus' in entry, false);
    assert.equal('unsupportedReason' in entry, false);
  });
});

test('list：v2 行按 target 里的会话筛得出来', async () => {
  const rows = [
    { id: 'schedule-a', kind: 'every', title: 'A', prompt: 'p', everySeconds: 60, scheduledAt: '2026-11-08T01:00:00.000Z', status: 'active', target: { kind: 'session', sessionId: 'session-a' } },
    { id: 'schedule-b', kind: 'every', title: 'B', prompt: 'p', everySeconds: 60, scheduledAt: '2026-11-08T01:00:00.000Z', status: 'active', target: { kind: 'session', sessionId: 'session-b' } },
  ];
  await withHost({ catalog: () => rows }, async (host) => {
    const res = await host.get(`${BASE}/list`, '?sessionId=session-a');
    assert.deepEqual(res.body.records.map((r) => r.id), ['schedule-a']);
  });
});

test('delete：v2 宿主走 edit({id, action})，没有 edit 才退回老的 delete', async () => {
  await withHost({ v2: true }, async (host) => {
    const res = await host.post(`${BASE}/delete`, { sessionId: 'session-a', id: 'schedule-weekly' });
    assert.equal(res.status, 200);
    assert.deepEqual(host.calls.edit, [{ id: 'schedule-weekly', action: 'delete' }], 'v2 的删除入口在 edit 上');
    assert.deepEqual(host.calls.delete, [], '有 edit 就不该再问 delete');
    assert.deepEqual(res.body, { ok: true, id: 'schedule-weekly', deleted: true });
  });

  // 老宿主照旧：没有 edit 这个方法时退回 delete({sessionId, id})。
  await withHost({}, async (host) => {
    await host.post(`${BASE}/delete`, { sessionId: 'session-a', id: 'schedule-weekly' });
    assert.deepEqual(host.calls.delete, [{ sessionId: 'session-a', id: 'schedule-weekly' }]);
  });
});
