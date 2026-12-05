// 整会话轮次大纲：投影来源、轮号游标、搜索只看预览、缺投影时的降级。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DEFAULT_LIMIT,
  MAX_LIMIT,
  normalizeTurn,
  outlineFromProjection,
  filterTurns,
  pageOf,
  handleTurnOutline,
} = require('../lib/mobile/turn-outline.js');

const envelope = (value) => ({ result: { ok: true, value } });
const projection = (turns) => envelope({ values: { turnOutline: turns }, asOfSeq: 42 });

test('normalizeTurn 只收安全整数的轮号与序号；预览坏了退空串不影响导航', () => {
  assert.deepEqual(normalizeTurn({ turn: 3, seq: 9, prompt: '你好', response: '回答' }),
    { turn: 3, seq: 9, prompt: '你好', response: '回答' });
  assert.deepEqual(normalizeTurn({ turn: 0, seq: 1, prompt: 5, response: null }),
    { turn: 0, seq: 1, prompt: '', response: '' });
  for (const bad of [null, { turn: -1, seq: 1 }, { turn: 1.5, seq: 1 }, { turn: 1, seq: '1' }, { seq: 1 }]) {
    assert.equal(normalizeTurn(bad), null);
  }
});

test('outlineFromProjection 排序去重；没有投影单元时标 available=false', () => {
  const outline = outlineFromProjection(projection([
    { turn: 2, seq: 20, prompt: 'b', response: '' },
    { turn: 1, seq: 10, prompt: 'a', response: '' },
    { turn: 2, seq: 21, prompt: 'dup', response: '' },
    { turn: 9, seq: NaN, prompt: 'bad', response: '' },
  ]));
  assert.equal(outline.available, true);
  assert.deepEqual(outline.turns.map((item) => item.turn), [1, 2]);
  assert.equal(outline.turns[1].prompt, 'b');
  assert.equal(outline.asOfSeq, 42);
  assert.deepEqual(outlineFromProjection(envelope({ values: {} })), { available: false, turns: [] });
  assert.equal(outlineFromProjection({ result: { ok: false, error: { code: 'x' } } }).error.code, 'x');
});

test('filterTurns 文本只看预览，纯数字按轮号精确', () => {
  const turns = [
    { turn: 1, seq: 1, prompt: '修复网络', response: '完成' },
    { turn: 12, seq: 2, prompt: '图片', response: '' },
  ];
  assert.deepEqual(filterTurns(turns, '网络').map((item) => item.turn), [1]);
  assert.deepEqual(filterTurns(turns, '12').map((item) => item.turn), [12]);
  assert.equal(filterTurns(turns, '不存在的词').length, 0);
  assert.equal(filterTurns(turns, ''), turns);
});

test('pageOf 用轮号游标翻页，hasMore 与末轮号接得上', () => {
  const turns = [1, 2, 3, 4, 5].map((turn) => ({ turn, seq: turn, prompt: '', response: '' }));
  const first = pageOf(turns, null, 2);
  assert.deepEqual(first.turns.map((item) => item.turn), [1, 2]);
  assert.equal(first.hasMore, true);
  assert.equal(first.nextCursor, 2);
  const second = pageOf(turns, first.nextCursor, 2);
  assert.deepEqual(second.turns.map((item) => item.turn), [3, 4]);
  const last = pageOf(turns, second.nextCursor, 2);
  assert.deepEqual(last.turns.map((item) => item.turn), [5]);
  assert.equal(last.hasMore, false);
  assert.deepEqual(pageOf(turns, 9, 2), { turns: [], hasMore: false, nextCursor: 9 });
});

test('handleTurnOutline 从宿主投影分页回包；限制每页条数', async () => {
  const turns = Array.from({ length: 250 }, (_, i) => ({
    turn: i + 1, seq: i + 1, prompt: `第 ${i + 1} 轮`, response: '',
  }));
  let requestArgs = null;
  const ctx = {
    apiProxy: { sessions: { projections: async (args) => { requestArgs = args; return projection(turns); } } },
  };
  const call = (query) => new Promise((resolve) => {
    const chunks = [];
    const res = {
      writeHead() {},
      end(body) { resolve({ body: JSON.parse(body) }); },
      write(chunk) { chunks.push(chunk); },
    };
    void handleTurnOutline(ctx, { url: `/api/mobile/v1/session/turn-outline?${query}` }, res);
  });

  const first = await call('sessionId=s1&limit=10');
  assert.equal(first.body.ok, true);
  assert.equal(first.body.available, true);
  assert.equal(first.body.total, 250);
  assert.equal(first.body.turns.length, 10);
  assert.equal(first.body.turns[0].turn, 1);
  assert.equal(first.body.nextCursor, 10);
  assert.equal(first.body.hasMore, true);
  assert.deepEqual(requestArgs, { rpcId: 'mobile', method: 'session.projections', payload: { sessionId: 's1' } });

  const capped = await call('sessionId=s1&limit=9999');
  assert.equal(capped.body.turns.length, MAX_LIMIT);
  assert.equal(DEFAULT_LIMIT, 100);

  const searched = await call(`sessionId=s1&q=${encodeURIComponent('第 250 轮')}`);
  assert.deepEqual(searched.body.turns.map((item) => item.turn), [250]);

  const bad = await call('');
  assert.equal(bad.body.ok, false);
});
