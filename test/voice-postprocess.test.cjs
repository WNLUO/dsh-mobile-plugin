'use strict';

// 后处理流水线的口径：标点 → ITN → 口语清理 → 术语纠正 →（可选）改写，每步可关、默认开。
//
// 钉住这些行为：
//  ① 标点只在 provider 没给标点时才补，已经带标点的原文一个字不动；
//  ② 中文日期 / 金额 / 百分比 / 小数 / 数量词、英文数字词 / 百分数 / 货币都转成阿拉伯数字；
//  ③ 语气词、口吃重复、口误重说清掉；正常的叠词与实义词（「看看」「那个文件」）保留；
//  ④ 术语纠正只改高置信：用户改错映射、拉丁标识符写法差异、中文近音且词库里有词；
//  ⑤ 每一步都能单独关，改写只走注入函数，失败保留原文。

const test = require('node:test');
const assert = require('node:assert/strict');

const { normalize } = require('../lib/mobile/voice/postprocess.js');

const run = (raw, params) => normalize(raw, params).text;

test('标点补全：provider 没给标点才补，中文补句号、英文补句点并大写首字母', () => {
  assert.equal(run('你好世界'), '你好世界。');
  assert.equal(run('好的'), '好的。');
  assert.equal(run('hello world'), 'Hello world.');
  // 已经带标点的原文不重排。
  const punctuated = normalize('你好，世界。');
  assert.equal(punctuated.text, '你好，世界。');
  assert.equal(punctuated.corrected, false);
  assert.equal(normalize('Hello world.').text, 'Hello world.');
});

test('中文 ITN：日期 / 金额 / 百分比 / 小数 / 数量词', () => {
  assert.equal(run('二零二六年十一月二十八日'), '2026年11月28日。');
  assert.equal(run('两千零二十六年十一月二十八号'), '2026年11月28号。');
  assert.equal(run('花了三十块钱'), '花了30块钱。');
  assert.equal(run('一百二十元'), '120元。');
  assert.equal(run('涨了百分之三十'), '涨了30%。');
  assert.equal(run('涨了百分之三十点五'), '涨了30.5%。');
  assert.equal(run('三点五'), '3.5。');
  assert.equal(run('三个文件'), '3个文件。');
  // 「一个」在口语里多是虚指，不转。
  assert.equal(run('一个文件'), '一个文件。');
});

test('英文 ITN：数字词 / 百分数 / 货币', () => {
  assert.equal(run('twenty twenty six'), '2026.');
  assert.equal(run('three hundred and twenty'), '320.');
  assert.equal(run('thirty percent'), '30%.');
  assert.equal(run('five dollars'), '$5.');
  assert.equal(run('three hundred dollars'), '$300.');
  // 数字后跟单位时保留空格，不把两个词粘在一起。
  assert.equal(run('three hundred and twenty items'), '320 items.');
  // 孤零零一个数字词多数是代词或冠词，不动。
  assert.equal(run('one of them'), 'One of them.');
});

test('口语清理：语气词、赘词、口吃重复清掉，正常叠词和实义词保留', () => {
  assert.equal(run('嗯，那个，我觉得可以'), '我觉得可以');
  assert.equal(run('啊，收到'), '收到');
  assert.equal(run('我们我们去看一下'), '我们去看一下。');
  assert.equal(run('这个这个文件有问题'), '这个文件有问题。');
  assert.equal(run('um, you know, open the file'), 'open the file');
  // 正常叠词、实义词不动。
  assert.equal(run('看看这个谢谢'), '看看这个谢谢。');
  assert.equal(run('那个文件在哪'), '那个文件在哪。');
});

test('口误重说：取「我是说」之后那半段，中英文都认', () => {
  assert.equal(run('不对，我是说把部署改到周五'), '把部署改到周五');
  assert.equal(run('不是，我是说重新打开'), '重新打开');
  assert.equal(run('说错了，我是想说先看日志'), '先看日志');
  assert.equal(run('no, I mean open the file'), 'open the file');
});

test('术语纠正：用户改错映射优先，其次拉丁写法差异，中文近音只认词库里有的词', () => {
  // 用户改错学到的映射：精确替换。
  assert.equal(run('把语音网管接上', {
    corrections: [{ heard: '语音网管', corrected: '语音网关' }],
  }), '把语音网关接上。');

  // 拉丁标识符只差大小写 / 空格 / 连字符时换成词库写法。
  assert.equal(run('post process 那个模块', { hotwords: ['postprocess'] }), 'postprocess 那个模块。');
  assert.equal(run('dsh relay 配置', { hotwords: ['dsh-relay'] }), 'dsh-relay 配置。');

  // 中文近音一位纠错：词库里有「语音网关」才把「网管」改过来。
  assert.equal(run('把语音网管接上', { hotwords: ['语音网关'] }), '把语音网关接上。');
  // 词库里没有的词不猜。
  assert.equal(run('把语音网管接上'), '把语音网管接上。');
  // 已经是正确写法的不动。
  assert.equal(run('网关管理', { hotwords: ['语音网关'] }), '网关管理。');
});

test('每一步都能单独关：标点 / ITN / 口语 / 术语', () => {
  assert.equal(run('你好世界', { options: { punctuation: false } }), '你好世界');
  assert.equal(run('二零二六年', { itn: false }), '二零二六年。');
  assert.equal(run('嗯我觉得可以', { filler: false }), '嗯我觉得可以。');
  assert.equal(run('把语音网管接上', { term: false, hotwords: ['语音网关'] }), '把语音网管接上。');
  // 契约里平铺的开关写法也认。
  assert.equal(run('二零二六年', { itn: false }), '二零二六年。');
  assert.equal(run('嗯我觉得可以', { filler: false }), '嗯我觉得可以。');
  assert.equal(run('你好世界', { punctuation: false }), '你好世界');
  // 全关时原样返回（只做首尾空白处理）。
  assert.equal(normalize('嗯，那个，hello world', {
    options: { punctuation: false, itn: false, filler: false, term: false },
  }).text, '嗯，那个，hello world');
});

test('轻量改写只走注入函数：拿到前面几步的结果，返回空 / 抛错都保留原文', () => {
  let seen = null;
  const rewritten = normalize('你好世界', {
    rewrite: (text) => {
      seen = text;
      return `${text} 收到`;
    },
  });
  assert.equal(seen, '你好世界。');
  assert.equal(rewritten.text, '你好世界。 收到');
  assert.equal(rewritten.corrected, true);

  // 抛错不炸管线。
  assert.equal(run('你好世界', { rewrite: () => { throw new Error('boom'); } }), '你好世界。');
  // 返回空 / 非字符串都当没改。
  assert.equal(run('你好世界', { rewrite: () => '' }), '你好世界。');
  assert.equal(run('你好世界', { rewrite: () => 42 }), '你好世界。');
  // 契约里的 llm 别名当成同一个注入点。
  assert.equal(run('你好世界', { llm: (text) => text.replace('世界', '世界啊') }), '你好世界啊。');
  // 契约里的 llm:false 关掉改写。
  let called = false;
  normalize('你好世界', {
    llm: false,
    rewrite: () => { called = true; return 'x'; },
  });
  assert.equal(called, false);
});

test('corrected 标记：改过才为 true，原样返回为 false', () => {
  assert.equal(normalize('hello world').corrected, true);
  assert.equal(normalize('Hello world.').corrected, false);
  assert.equal(normalize('你好，世界').corrected, false);
  assert.equal(normalize('').text, '');
  assert.equal(normalize('').corrected, false);
  assert.equal(normalize(null).text, '');
  assert.equal(normalize('  ').text, '');
});

test('词库对象形状混着传也认：{hotwords, corrections}', () => {
  const text = run('把语音网管接上', {
    hotwords: { hotwords: ['语音网关'], corrections: [{ heard: '语音网管', corrected: '语音网关' }] },
  });
  assert.equal(text, '把语音网关接上。');
});
