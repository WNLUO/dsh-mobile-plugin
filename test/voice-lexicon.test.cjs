'use strict';

// 内置词库的口径：三层来源、去重、上限、排序稳定，全部只在本机生成。
//
// 钉住四件事：
//  ① 用户改错学到的是真值，排在最前；工作区术语其次；近期话题最后；
//  ② 同一个词只出现一次（大小写不敏感），排序不随文件系统返回顺序漂移；
//  ③ 上限真的生效：热词条数、单条长度、上下文长度都有硬顶；
//  ④ 会话里只取关键词，原句、文件内容不往回传 —— 这是「不外传名单」那条边界的代码侧表达。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { buildLexicon, learnCorrection } = require('../lib/mobile/voice/lexicon.js');

/** 造一个临时工作区，用完整目录删掉（只删自己这一轮建的）。 */
function makeWorkspace(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-lex-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(dir, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return dir;
}

test('三层来源合并：用户改错学到的排最前，工作区术语其次，近期话题最后，重复的只留一次', () => {
  const lexicon = buildLexicon({
    files: ['lib/mobile/voice-gateway.js', 'docs/voice-input-contract.md', 'lib/mobile/voice/lang.js'],
    sessionMessages: ['语音网关坏了。', '语音网关重启一下。', '适配器，适配器也看。'],
    userDict: [{ heard: '语音网管', corrected: '语音网关' }],
  });
  assert.equal(lexicon.hotwords[0], '语音网关');
  assert.ok(lexicon.hotwords.includes('voice-gateway'));
  assert.ok(lexicon.hotwords.includes('voice-input-contract'));
  assert.ok(lexicon.hotwords.includes('适配器'));
  assert.equal(lexicon.hotwords.filter((word) => word === '语音网关').length, 1);
  assert.deepEqual(lexicon.corrections, [{ heard: '语音网管', corrected: '语音网关', weight: 1 }]);
});

test('用户词库三种形状都认：{heard,corrected} / {from,to} / 「听错→改对」映射', () => {
  const fromArray = buildLexicon({ userDict: [{ from: '网管', to: '网关' }] });
  assert.deepEqual(fromArray.hotwords, ['网关']);

  const fromMap = buildLexicon({ userDict: { 网管: '网关' } });
  assert.deepEqual(fromMap.corrections.map((pair) => pair.heard), ['网管']);

  const withContext = buildLexicon({ userDict: [{ heard: '语音网管', corrected: '语音网关' }] });
  assert.equal(withContext.hotwords[0], '语音网关');
});

test('上限真的生效：热词条数、单条长度、上下文长度都有硬顶', () => {
  const lexicon = buildLexicon({
    files: [
      'lib/mobile/very-long-identifier-name-that-should-be-truncated-out.js',
      'lib/a.js', 'lib/b.js', 'lib/c.js', 'lib/d.js',
    ],
    sessionMessages: ['alpha 和 beta 还有 gamma。', 'alpha beta gamma。'],
    limits: { maxHotwords: 3, maxHotwordChars: 12, maxContextChars: 30 },
  });
  assert.ok(lexicon.hotwords.length <= 3);
  for (const word of lexicon.hotwords) assert.ok(word.length <= 12, word);
  assert.ok(lexicon.context.length <= 30, lexicon.context);
});

test('工作区扫描：包名 / keywords / AGENTS.md 专有名词都进，node_modules 与隐藏目录不进', (t) => {
  const dir = makeWorkspace(t, {
    'package.json': JSON.stringify({ name: '@wnluo/dsh-mobile-plugin', keywords: ['voice-input', 'speech'] }),
    'AGENTS.md': '# 文档\n用 `dsh-relay` 做隧道，Cordis 插件，`语音网关` 在这里。\n',
    'lib/mobile/voice-gateway.js': 'x',
    'lib/mobile/speech-utils.js': 'x',
    'node_modules/junk/secret-package.js': 'x',
    '.cache/hidden-file.js': 'x',
    'README.md': 'x',
  });
  const lexicon = buildLexicon({ cwd: dir });

  assert.ok(lexicon.hotwords.includes('dsh-mobile-plugin'));
  assert.ok(lexicon.hotwords.includes('dsh-relay'));
  assert.ok(lexicon.hotwords.includes('语音网关'));
  assert.ok(lexicon.hotwords.includes('voice-input'));
  assert.ok(lexicon.hotwords.includes('voice-gateway'));
  assert.ok(!lexicon.hotwords.includes('secret-package'));
  assert.ok(!lexicon.hotwords.includes('hidden-file'));
  assert.ok(lexicon.context.startsWith(`工作区 ${path.basename(dir)}`));
});

test('排序稳定：同样的输入跑两次结果完全一致', (t) => {
  const dir = makeWorkspace(t, {
    'package.json': JSON.stringify({ name: 'demo-plugin' }),
    'lib/zeta.js': 'x',
    'lib/alpha.js': 'x',
    'lib/mid.js': 'x',
  });
  const first = buildLexicon({ cwd: dir, sessionMessages: ['zeta alpha mid', 'zeta alpha'] });
  const second = buildLexicon({ cwd: dir, sessionMessages: ['zeta alpha mid', 'zeta alpha'] });
  assert.deepEqual(first, second);
});

test('会话消息只留关键词：原句、长句子不进热词也不进上下文', () => {
  const longSentence = '这是一个非常长的句子，里面有很多不该被原样带走的细节，比如某个具体的路径和一大段说明文字。';
  const lexicon = buildLexicon({
    sessionMessages: [longSentence, `${longSentence} 语音网关。`, { role: 'user', content: '语音网关。' }],
    limits: { maxHotwords: 20, maxContextChars: 60, maxHotwordChars: 12 },
  });
  for (const word of lexicon.hotwords) {
    assert.ok(word.length <= 12, word);
    assert.ok(!word.includes('非常长的句子'), word);
  }
  assert.ok(!lexicon.context.includes('不该被原样带走'));
  assert.ok(lexicon.context.length <= 60);
  // 会话消息对象形状（{role, content}）也认，分隔符不会混进候选词。
  assert.ok(lexicon.hotwords.includes('语音网关'));
});

test('learnCorrection：听错改对学成「带上下文的两字映射」，正常改写不学', () => {
  // 单字听错会扩到两字窗口：管 → 关 落盘成「网管 → 网关」，而不是会把「管理」改坏的单字映射。
  assert.deepEqual(learnCorrection('把语音网管接上', '把语音网关接上').map(({ heard, corrected }) => ({ heard, corrected })),
    [{ heard: '网管', corrected: '网关' }]);

  // 拉丁词扩到整词。
  const latin = learnCorrection('把 adaptor 换成适配器', '把 adapter 换成适配器');
  assert.deepEqual(latin.map(({ heard, corrected }) => ({ heard, corrected })),
    [{ heard: 'adaptor', corrected: 'adapter' }]);
  assert.equal(latin[0].lang, 'en');

  // 整句改写不是听错：日期改了、追加了内容，都不学。
  assert.deepEqual(learnCorrection('今天下午三点开会', '明天上午十点开会'), []);
  assert.deepEqual(learnCorrection('打开设置页面', '打开设置页面然后保存'), []);
  assert.deepEqual(learnCorrection('同一句话', '同一句话'), []);
  assert.deepEqual(learnCorrection('', '新的'), []);
  assert.deepEqual(learnCorrection(null, '新的'), []);

  // 调用方要时间戳就传 now，不传就不塞。
  const stamped = learnCorrection('把语音网管接上', '把语音网关接上', { now: '2026-11-28T00:00:00Z' });
  assert.equal(stamped[0].at, '2026-11-28T00:00:00Z');
  assert.equal(learnCorrection('把语音网管接上', '把语音网关接上')[0].at, undefined);
});
