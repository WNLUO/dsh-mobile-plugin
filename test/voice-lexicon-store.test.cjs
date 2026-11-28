'use strict';

// 自动学习词库的电脑侧落盘：去重、上限、持久化，以及「听错→改对」映射的形状。
//
// 钉住三件事：
//  ① 热词与映射都去重（大小写不敏感的键），新词排在前，超过上限截断；
//  ② 写完落盘、换一个实例从同一个文件读回来一致（重启/重载不丢）；
//  ③ 脏数据（空串、超长、heard===corrected、非对象）就地丢弃，不报错。

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { createVoiceLexiconStore, MAX_HOTWORDS, MAX_CORRECTIONS } = require('../lib/mobile/voice/lexicon-store.js');

function tempFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'voice-lexstore-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'voice-lexicon.json');
}

test('热词去重（大小写不敏感）、新词在前', (t) => {
  const store = createVoiceLexiconStore({ file: tempFile(t) });
  store.addHotwords(['DSH', '火山引擎']);
  store.addHotwords(['dsh', '通义千问']);
  const snap = store.snapshot();
  assert.deepEqual(snap.hotwords, ['通义千问', 'dsh', '火山引擎']);
});

test('映射去重（按 heard）、忽略无效项', (t) => {
  const store = createVoiceLexiconStore({ file: tempFile(t) });
  store.addCorrections([
    { heard: '语音网管', corrected: '语音网关' },
    { heard: '语音网管', corrected: '语音网关' },
    { heard: '', corrected: 'x' },
    { heard: 'a', corrected: 'a' },
    { heard: '适配器', corrected: 'adapter' },
  ]);
  const snap = store.snapshot();
  assert.equal(snap.corrections.length, 2);
  const heard = snap.corrections.map((p) => p.heard);
  assert.ok(heard.includes('适配器') && heard.includes('语音网管'));
});

test('超过上限截断到 MAX_HOTWORDS / MAX_CORRECTIONS', (t) => {
  const store = createVoiceLexiconStore({ file: tempFile(t) });
  const many = Array.from({ length: MAX_HOTWORDS + 40 }, (_, i) => `词${i}号`);
  store.addHotwords(many);
  assert.equal(store.snapshot().hotwords.length, MAX_HOTWORDS);
  const pairs = Array.from({ length: MAX_CORRECTIONS + 20 }, (_, i) => ({ heard: `错${i}`, corrected: `对${i}` }));
  store.addCorrections(pairs);
  assert.equal(store.snapshot().corrections.length, MAX_CORRECTIONS);
});

test('落盘后换实例读回一致（重启不丢）', (t) => {
  const file = tempFile(t);
  const first = createVoiceLexiconStore({ file });
  first.learn({ hotwords: ['dsh-mobile'], corrections: [{ heard: 'dsh', corrected: 'DSH' }] });
  const second = createVoiceLexiconStore({ file });
  const snap = second.snapshot();
  assert.deepEqual(snap.hotwords, ['dsh-mobile']);
  assert.deepEqual(snap.corrections, [{ heard: 'dsh', corrected: 'DSH' }]);
});

test('读坏 / 不存在的文件按空词库处理', (t) => {
  const file = tempFile(t);
  fs.writeFileSync(file, '{ not json');
  const store = createVoiceLexiconStore({ file });
  assert.deepEqual(store.snapshot(), { hotwords: [], corrections: [] });
});
