// 2026-11-29：语音词库的电脑侧落盘——自动学到的热词与「听错→改对」映射，供识别后纠正用。
'use strict';

/**
 * 语音词库的电脑侧存储（自动学习的那一层）。
 *
 * 词的来源全部在本机：用户实际说/发出去的内容里整理出的术语（热词），以及明确的
 * 「听错 → 改对」映射。**不往外传整份词库**：网关每次只把当次用得上的前若干条并进 hints，
 * 交给 provider / 后处理（见 `gateway.js` 的 `buildHints` 与 `postprocess.correctTerms`）。
 *
 * 落点与语音配置同一处：`<DSH_HOME>/storages/mobile-plugin/voice-lexicon.json`，0600，
 * 写临时文件再 rename。形状只许加字段、不许改含义：
 *
 * ```json
 * { "version": 1, "hotwords": ["dsh-mobile", "火山引擎"], "corrections": [{ "heard": "火山", "corrected": "火山引擎" }] }
 * ```
 *
 * 上限写死在这里，不靠调用方自觉：热词与映射都各有条数上限，超过就丢最旧的 —— 学习是长跑，
 * 不能让词库无限长，否则每句话都要带上千条热词，性能反而拖垮（这正是需求里提醒的那点）。
 */

const fs = require('node:fs');
const path = require('node:path');

const { dshHome } = require('../../shared/paths.js');

const LEXICON_VERSION = 1;
const MAX_HOTWORDS = 200;
const MAX_CORRECTIONS = 200;
const MAX_WORD_CHARS = 32;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function defaultFile() {
  return path.join(dshHome(), 'storages', 'mobile-plugin', 'voice-lexicon.json');
}

function cleanWord(value) {
  if (typeof value !== 'string') return '';
  const word = value.trim();
  if (!word || word.length > MAX_WORD_CHARS) return '';
  return word;
}

function cleanCorrection(pair) {
  if (!isPlainObject(pair)) return null;
  const heard = cleanWord(pair.heard);
  const corrected = cleanWord(pair.corrected);
  if (!heard || !corrected || heard === corrected) return null;
  return { heard, corrected };
}

/** 把盘上读到的任意形状收敛成可用状态；脏值就地丢弃，不报错。 */
function normalizeState(raw) {
  const state = { version: LEXICON_VERSION, hotwords: [], corrections: [] };
  if (!isPlainObject(raw)) return state;
  const seen = new Set();
  for (const item of Array.isArray(raw.hotwords) ? raw.hotwords : []) {
    const word = cleanWord(item);
    if (!word) continue;
    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    state.hotwords.push(word);
    if (state.hotwords.length >= MAX_HOTWORDS) break;
  }
  const seenPairs = new Set();
  for (const item of Array.isArray(raw.corrections) ? raw.corrections : []) {
    const pair = cleanCorrection(item);
    if (!pair) continue;
    const key = `${pair.heard.toLowerCase()}\u0000${pair.corrected.toLowerCase()}`;
    if (seenPairs.has(key)) continue;
    seenPairs.add(key);
    state.corrections.push(pair);
    if (state.corrections.length >= MAX_CORRECTIONS) break;
  }
  return state;
}

/** 按 key 去重，保留首次出现（调用方已把顺序摆好）。 */
function dedupeBy(items, keyOf) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = keyOf(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/**
 * 建一个词库存储。
 *
 * @param {{ file?: string }} [options] `file` 只给测试指到临时目录。
 */
function createVoiceLexiconStore(options = {}) {
  const file = typeof options.file === 'string' && options.file ? options.file : defaultFile();
  let cached = null;

  function read() {
    if (!cached) {
      let raw = null;
      try {
        raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch { /* 没文件 / 读坏都从空词库开始 */ }
      cached = normalizeState(raw);
    }
    return cached;
  }

  function save() {
    const state = read();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  /** 新词进、老词出：已有的先去掉（大小写不敏感），新的放最前，最后按上限截断。 */
  function addHotwords(words) {
    const state = read();
    const incoming = dedupeBy((Array.isArray(words) ? words : []).map(cleanWord).filter(Boolean).reverse(), (word) => word.toLowerCase());
    if (!incoming.length) return state.hotwords.slice();
    const incomingKeys = new Set(incoming.map((word) => word.toLowerCase()));
    const kept = state.hotwords.filter((word) => !incomingKeys.has(word.toLowerCase()));
    state.hotwords = incoming.concat(kept).slice(0, MAX_HOTWORDS);
    save();
    return state.hotwords.slice();
  }

  function addCorrections(pairs) {
    const state = read();
    const incoming = dedupeBy(
      (Array.isArray(pairs) ? pairs : []).map(cleanCorrection).filter(Boolean).reverse(),
      (pair) => pair.heard.toLowerCase(),
    );
    if (!incoming.length) return state.corrections.slice();
    const incomingKeys = new Set(incoming.map((pair) => pair.heard.toLowerCase()));
    const kept = state.corrections.filter((pair) => !incomingKeys.has(pair.heard.toLowerCase()));
    state.corrections = incoming.concat(kept).slice(0, MAX_CORRECTIONS);
    save();
    return state.corrections.slice();
  }

  return {
    file,
    /** 给识别用的那一份（只是内存拷贝，落盘时机由写操作决定）。 */
    snapshot() {
      const state = read();
      return { hotwords: state.hotwords.slice(), corrections: state.corrections.map((pair) => ({ ...pair })) };
    },
    addHotwords,
    addCorrections,
    /** 一次写入热词与映射（学习接口用）。 */
    learn({ hotwords, corrections } = {}) {
      if (Array.isArray(hotwords) && hotwords.length) addHotwords(hotwords);
      if (Array.isArray(corrections) && corrections.length) addCorrections(corrections);
      return this.snapshot();
    },
    reset() {
      cached = null;
      try { fs.unlinkSync(file); } catch { /* 没文件就算了 */ }
    },
  };
}

/** 进程内单例：网关与学习接口共用同一份（都读同一个文件，分两份会互相盖掉）。 */
let singleton = null;
function lexiconStore() {
  if (!singleton) singleton = createVoiceLexiconStore();
  return singleton;
}

/** 只给测试：丢掉单例，下一次 `lexiconStore()` 重建（可先设 DSH_HOME 指到临时目录）。 */
function resetLexiconStoreForTests() {
  singleton = null;
}

module.exports = {
  createVoiceLexiconStore,
  lexiconStore,
  resetLexiconStoreForTests,
  MAX_HOTWORDS,
  MAX_CORRECTIONS,
};
