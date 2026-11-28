'use strict';

// 语言判断的口径：按脚本比例判、混说按句给结论、provider 语言标记只给它能接受的。
//
// 这里钉的是「判断依据」而不是概率模型：
//  ① 中 / 英 / 日 / 韩各自认得出，纯数字符号判不出时返回 unknown，不瞎猜；
//  ② 中英混说标 mixed，按句给出的结论要和整段一致；
//  ③ provider 能自动检测就用 auto，声明了不支持的语言不要硬塞；
//  ④ 端侧 LID 只是注入点：注入了才用，抛错 / 异步结果一律当没有。

const test = require('node:test');
const assert = require('node:assert/strict');

const { detectLang, splitSentences, pickProviderLang, setLidDetector } = require('../lib/mobile/voice/lang.js');

test('四种语言各判各的：中文 / 英文 / 日文 / 韩文', () => {
  const zh = detectLang('今天把语音网关的适配器接上');
  assert.equal(zh.lang, 'zh');
  assert.equal(zh.mixed, false);
  assert.ok(zh.confidence > 0.9);

  const en = detectLang('Deploy the gateway adapter today');
  assert.equal(en.lang, 'en');
  assert.equal(en.mixed, false);

  const ja = detectLang('今日は音声ゲートウェイを直します');
  assert.equal(ja.lang, 'ja');
  assert.equal(ja.mixed, false);

  const ko = detectLang('오늘 음성 게이트웨이를 고칩니다');
  assert.equal(ko.lang, 'ko');
  assert.equal(ko.mixed, false);
});

test('纯数字 / 符号 / 空串判不出语言时返回 unknown，不猜默认值', () => {
  for (const text of ['', '   ', '123 456 789', '……！？', '😀😀']) {
    const result = detectLang(text);
    assert.equal(result.lang, 'unknown', `输入 ${JSON.stringify(text)}`);
    assert.equal(result.confidence, 0);
    assert.equal(result.mixed, false);
  }
});

test('中英混说：整段标 mixed，主语言按文字量取，句子级也标 mixed', () => {
  const result = detectLang('今天把 React 组件改一下');
  assert.equal(result.lang, 'zh');
  assert.equal(result.mixed, true);
  assert.equal(result.sentences.length, 1);
  assert.equal(result.sentences[0].lang, 'zh');
  assert.equal(result.sentences[0].mixed, true);

  // 拉丁字母压倒多数时主语言翻成英文，但仍然算混说。
  const mostlyEnglish = detectLang('deploy 到 production');
  assert.equal(mostlyEnglish.lang, 'en');
  assert.equal(mostlyEnglish.mixed, true);
});

test('整段多语言按句判断：不同语言的句子标 mixed，主语言按文字量取', () => {
  const result = detectLang('hello world. 你好。');
  assert.equal(result.mixed, true);
  assert.deepEqual(result.sentences.map((item) => item.lang), ['en', 'zh']);
  assert.equal(result.lang, 'en');
});

test('splitSentences：中英文标点都断句，句末标点留在句子里，拼回去等于原文', () => {
  assert.deepEqual(splitSentences('你好。今天天气不错！'), ['你好。', '今天天气不错！']);
  assert.deepEqual(splitSentences('第一句\n第二句'), ['第一句', '第二句']);
  assert.deepEqual(splitSentences('hello world. 你好。'), ['hello world.', '你好。']);
  assert.deepEqual(splitSentences('等等……然后呢？'), ['等等……', '然后呢？']);
  // 没有句末标点时整段一句，不硬切。
  assert.deepEqual(splitSentences('改一下 file.js 然后部署'), ['改一下 file.js 然后部署']);
  // 开发场景里的文件名、缩写不能被拉丁句点切碎。
  assert.deepEqual(splitSentences('改一下 file.js。然后用 e.g. 这个例子！'), ['改一下 file.js。', '然后用 e.g. 这个例子！']);
  assert.deepEqual(splitSentences(''), []);
});

test('pickProviderLang：能自动检测给 auto，支持请求就用它自己的写法', () => {
  const autoProvider = { languages: ['zh', 'en', 'auto'], langDetect: true };
  assert.equal(pickProviderLang(autoProvider, 'auto'), 'auto');
  assert.equal(pickProviderLang(autoProvider, ''), pickProviderLang(autoProvider, undefined));
  assert.equal(pickProviderLang({ languages: ['zh-CN', 'en'] }, 'ZH-cn'), 'zh-CN');
  assert.equal(pickProviderLang({ languages: ['zh', 'en'] }, 'zh'), 'zh');
  assert.equal(pickProviderLang({ languages: ['en', 'ja'] }, 'ja'), 'ja');
  // 大写主语言标记能折到 provider 的小写写法。
  assert.equal(pickProviderLang({ languages: ['cmn'] }, 'zh'), 'cmn');
});

test('pickProviderLang：不支持请求的语言就不硬塞，退化到 auto 或它列表里的第一个', () => {
  assert.equal(pickProviderLang({ languages: ['zh', 'en'] }, 'ja'), 'zh');
  assert.equal(pickProviderLang({ languages: ['zh', 'en'], autoDetect: true }, 'ja'), 'auto');
  assert.equal(pickProviderLang({ languages: ['en'] }, 'auto'), 'en');
  // provider 没声明语言列表 = 不限制语言，按请求原样转。
  assert.equal(pickProviderLang({ languages: [] }, 'ko'), 'ko');
  assert.equal(pickProviderLang(null, 'zh'), 'zh');
  assert.equal(pickProviderLang(null, 'auto'), 'auto');
  // 语言列表是字符串写法也认。
  assert.equal(pickProviderLang({ languages: 'zh,en' }, 'en'), 'en');
  // 整张能力表（一组 provider 对象）按并集判断，网关就是这样调用的。
  const table = [{ id: 'a', languages: ['zh', 'en'] }, { id: 'b', languages: ['zh', 'en', 'auto'], langDetect: true }];
  assert.equal(pickProviderLang(table, 'zh'), 'zh');
  assert.equal(pickProviderLang(table, 'auto'), 'auto');
  assert.equal(pickProviderLang([{ id: 'a', languages: ['zh'] }], 'ja'), 'zh');
});

test('端侧 LID 只是注入点：判不出时兜底，调用方点名优先时覆盖，撤销后恢复脚本判断', (t) => {
  const fallback = detectLang('2026');
  assert.equal(fallback.lang, 'unknown');

  setLidDetector(() => ({ lang: 'ja', confidence: 0.91 }));
  t.after(() => setLidDetector(null));

  const byLid = detectLang('2026');
  assert.equal(byLid.lang, 'ja');
  assert.equal(byLid.confidence, 0.91);
  assert.equal(byLid.source, 'lid');

  // 脚本判得出来的时候不打扰 LID。
  assert.equal(detectLang('你好世界').lang, 'zh');
  // 点名 preferLid 时以 LID 为准。
  assert.equal(detectLang('你好世界', { preferLid: true }).lang, 'ja');

  // 注入物抛错 / 返回 promise / 形状不对，一律当没有。
  setLidDetector(() => { throw new Error('model not loaded'); });
  assert.equal(detectLang('2026').lang, 'unknown');
  setLidDetector(() => Promise.resolve({ lang: 'ko' }));
  assert.equal(detectLang('2026').lang, 'unknown');
  setLidDetector(() => ({ nope: true }));
  assert.equal(detectLang('2026').lang, 'unknown');
});
