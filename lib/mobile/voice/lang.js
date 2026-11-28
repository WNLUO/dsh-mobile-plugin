'use strict';

/**
 * 语言判断：只回答「这段字是什么语言」，不碰 provider、不碰网络。
 *
 * 口径见 `docs/voice-input-contract.md` 第四节与 `docs/voice-input-plan.md` 5.3：
 *  ① provider 自带的自动判断优先 —— 网关拿得到就别再判，那比任何本地启发式都准；
 *  ② 拿不到就按**文字脚本比例**判：数汉字 / 假名 / 谚文 / 拉丁字母的个数，标点、数字、空白不算；
 *  ③ 混说不硬塞成「整段一个语言」：按句给结论，`mixed` 标出来，后处理再按句选规则。
 *
 * 判不出来（纯数字、纯符号、只有 emoji）返回 `unknown`，让调用方去问 provider，
 * 不在这里猜一个默认值 —— 猜错的语言标记会被 provider 当成硬约束，比 `auto` 更糟。
 *
 * 端侧 LID（SenseVoice 之类）只留**注入点**，不硬依赖：注入了也只在本地脚本判不出
 * （`unknown`）或调用方点名 `preferLid` 时才用；注入的东西抛错或形状不对，一律当没注。
 *
 * `pickProviderLang` 的取舍：provider 明说自己能自动检测就给 `auto`（它的模型见过声学特征，
 * 比拿文本反推准）；不能自动检测就只给**它声明支持**的标记，绝不把不支持的语言硬塞过去 ——
 * 塞过去的结果通常是识别出乱码而不是报错。
 */

/** 汉字（含扩展 A、兼容区）。 */
const HAN = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
/** 平假名 / 片假名（含片假名长音与半角片假名）。 */
const KANA = /[\u3040-\u309f\u30a0-\u30ff\uff66-\uff9f]/;
/** 谚文（音节 + 字母 + 兼容字母）。 */
const HANGUL = /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/;
/** 拉丁字母，带变音符的也算。 */
const LATIN = /[A-Za-z\u00c0-\u024f]/;

/** 句末标点。分号、省略号、换行都当断句，和手机侧上屏的观感一致。 */
const SENTENCE_PUNCT = new Set(['。', '！', '？', '!', '?', '…', '；', ';', '\n']);

/** 拉丁句点不断句的缩写。 */
const ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'dr', 'prof', 'st', 'vs', 'etc', 'e.g', 'i.e', 'fig', 'no', 'approx',
]);

/** 取拉丁句点前面那个「词」（含内部和末尾的点），用来认缩写。 */
function wordBefore(text, index) {
  const match = text.slice(0, index).match(/[A-Za-z.]+$/);
  return match ? match[0].replace(/\.$/, '').toLowerCase() : '';
}

/** 认可「自动检测」的标记写法：不同 provider 用词不一样。 */
const AUTO_TAGS = new Set(['auto', 'automatic', 'multilingual', 'multi', 'detect', 'mixed']);

/** provider 没声明语言时，按请求的 ISO 639-2/3 写法折算回常用两字母标记。 */
const LANG_ALIASES = { cmn: 'zh', zho: 'zh', chi: 'zh', eng: 'en', jpn: 'ja', kor: 'ko' };

/** 主语言判定时认的三字母顺序：票数打平时靠它定，保证结果稳定。 */
const LANG_ORDER = ['zh', 'en', 'ja', 'ko'];

let injectedLid = null;

/**
 * 拆分句子：中英文标点都认，句末标点与紧随的引号/括号留在句子里，拼回去就是原文。
 *
 * 拉丁句点只在「后面是空白 + 大写/引号」或句尾时断句：`file.js`、`e.g. foo` 这类
 * 开发场景里高频的写法不能被切碎；常见缩写（Mr. / etc.）也放过。
 *
 * @param {string} text
 * @returns {string[]} 去掉首尾空白的句子；空输入返回空数组。
 */
function splitSentences(text) {
  if (typeof text !== 'string' || !text) return [];
  const out = [];
  const push = (start, end) => {
    const piece = text.slice(start, end).trim();
    if (piece) out.push(piece);
  };
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    let cut = false;
    if (SENTENCE_PUNCT.has(ch)) cut = true;
    else if (ch === '.') {
      if (!ABBREVIATIONS.has(wordBefore(text, i))) {
        const next = text[i + 1];
        const nextVisible = next === ' ' ? text[i + 2] : next;
        cut = i === text.length - 1
          || (next === ' ' && nextVisible !== undefined
            && /[A-Z"'“\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(nextVisible));
      }
    }
    if (!cut) continue;
    // 连续标点（「你好？！」「等等……」）并进同一句。
    let j = i + 1;
    while (j < text.length && '。！？!?…；;.，,、'.includes(text[j])) j += 1;
    // 句末引号 / 括号归上一句。
    while (j < text.length && '”"』」）)'.includes(text[j])) j += 1;
    push(start, j);
    start = j;
    i = j - 1;
  }
  push(start, text.length);
  return out;
}

/** 数脚本个数；标点、数字、emoji 都不计入任何一类。 */
function countScripts(text) {
  const counts = { han: 0, kana: 0, hangul: 0, latin: 0 };
  for (const ch of text) {
    if (KANA.test(ch)) counts.kana += 1;
    else if (HANGUL.test(ch)) counts.hangul += 1;
    else if (HAN.test(ch)) counts.han += 1;
    else if (LATIN.test(ch)) counts.latin += 1;
  }
  return counts;
}

/** 比例保留两位小数，不做花哨的置信度模型 —— 这就是脚本占比，别叫得更玄。 */
function ratio(part, total) {
  if (!total) return 0;
  return Math.round((part / total) * 100) / 100;
}

/**
 * 单句判定。
 *
 * 三条规则：
 *  - 有假名就是日语（日语里夹汉字是常态，汉字数不能压过假名的存在）；
 *  - 有谚文就是韩语；
 *  - 只有汉字就是中文；纯拉丁按英文处理（其他拉丁语言这里分不出来，见文件尾的局限说明）。
 * 拉丁字母占到绝对多数（>80% 且 ≥6 个字母）时主语言翻成英文 ——「deploy 到 production」
 * 这种句子主语言其实是英语，硬判成中文会让标点和 ITN 走错规则。
 *
 * @param {string} sentence
 * @returns {{lang:string, confidence:number, mixed:boolean, total:number}}
 */
function analyzeSentence(sentence) {
  const counts = countScripts(sentence);
  const cjk = counts.han + counts.kana + counts.hangul;
  const total = cjk + counts.latin;
  if (!total) return { lang: 'unknown', confidence: 0, mixed: false, total: 0 };

  let lang = 'en';
  if (counts.kana > 0) lang = 'ja';
  else if (counts.hangul > 0) lang = 'ko';
  else if (counts.han > 0) lang = 'zh';

  const latinShare = counts.latin / total;
  if (cjk > 0 && latinShare > 0.8 && counts.latin >= 6) lang = 'en';

  let dominant;
  if (lang === 'ja') dominant = counts.kana + counts.han;
  else if (lang === 'ko') dominant = counts.hangul + counts.han;
  else if (lang === 'zh') dominant = counts.han;
  else dominant = counts.latin;

  const confidence = ratio(dominant, total);
  const minorShare = 1 - dominant / total;
  const mixed = lang === 'en' ? cjk > 0 : latinShare >= 0.2 && counts.latin >= 2;
  return { lang, confidence, mixed: mixed && minorShare > 0, total };
}

/** 把注入的 LID 结果收拾成统一形状；认不出来就返回 null，绝不让形状问题冒到调用方。 */
function applyLid(lid, text, lang) {
  if (typeof lid !== 'function') return null;
  let raw;
  try {
    raw = lid(text);
  } catch {
    return null;
  }
  if (raw && typeof raw.then === 'function') return null; // 同步管线里不等 promise，异步结果留给调用方自己接
  const candidate = typeof raw === 'string' ? { lang: raw } : raw && typeof raw === 'object' ? raw : null;
  if (!candidate) return null;
  const tag = typeof candidate.lang === 'string' ? candidate.lang : candidate.language;
  if (typeof tag !== 'string' || !tag.trim()) return null;
  const confidence = typeof candidate.confidence === 'number' && Number.isFinite(candidate.confidence)
    ? Math.max(0, Math.min(1, Math.round(candidate.confidence * 100) / 100))
    : 0.5;
  return { lang: tag.trim().toLowerCase(), confidence, mixed: false, total: 0, source: 'lid' };
}

/**
 * 注册端侧 LID 注入点（宿主有 SenseVoice 之类时由网关调）。
 * 传 `null` 撤销注入。只在本地判不出或调用方点名 `preferLid` 时被用到。
 *
 * @param {((text:string)=>string|{lang?:string, language?:string, confidence?:number})|null} detector
 */
function setLidDetector(detector) {
  injectedLid = typeof detector === 'function' ? detector : null;
}

/**
 * 判语言。返回契约里的 `{ lang, confidence, mixed }`，另附按句结论 `sentences`，
 * 后处理拿它按句选规则（契约字段是下限，多的字段只增不改）。
 *
 * @param {string} text
 * @param {{lid?:Function, preferLid?:boolean, defaultLang?:string}} [options]
 * @returns {{lang:string, confidence:number, mixed:boolean, source:string,
 *   sentences:Array<{text:string, lang:string, confidence:number, mixed:boolean}>}}
 */
function detectLang(text, options = {}) {
  const source = typeof text === 'string' ? text : '';
  const pieces = splitSentences(source);
  const list = pieces.length ? pieces : source.trim() ? [source.trim()] : [];
  const analysed = list.map((sentence) => ({ sentence, ...analyzeSentence(sentence) }));

  const mass = { zh: 0, en: 0, ja: 0, ko: 0 };
  for (const item of analysed) {
    if (item.lang !== 'unknown') mass[item.lang] += item.total;
  }
  const sum = LANG_ORDER.reduce((acc, lang) => acc + mass[lang], 0);

  let lang = 'unknown';
  let confidence = 0;
  for (const code of LANG_ORDER) {
    if (mass[code] > (mass[lang] || 0)) {
      lang = code;
      confidence = ratio(mass[code], sum);
    }
  }
  if (!sum) lang = 'unknown';

  const knownLangs = new Set(analysed.map((item) => item.lang).filter((code) => code !== 'unknown'));
  const mixed = analysed.some((item) => item.mixed) || knownLangs.size > 1;

  const lid = options.lid !== undefined ? options.lid : injectedLid;
  const wanted = typeof options.defaultLang === 'string' && options.defaultLang.trim()
    ? options.defaultLang.trim().toLowerCase()
    : '';
  let sourceTag = 'script';
  if (lang === 'unknown' && wanted) {
    lang = wanted;
    confidence = 0.3;
    sourceTag = 'default';
  }
  const lidHit = applyLid(lid, source, lang);
  if (lidHit && (options.preferLid === true || lang === 'unknown')) {
    return {
      lang: lidHit.lang,
      confidence: lidHit.confidence,
      mixed: false,
      source: 'lid',
      sentences: analysed.map((item) => ({
        text: item.sentence, lang: item.lang, confidence: item.confidence, mixed: item.mixed,
      })),
    };
  }

  return {
    lang,
    confidence: lang === 'unknown' ? 0 : confidence,
    mixed: lang === 'unknown' ? false : mixed,
    source: sourceTag,
    sentences: analysed.map((item) => ({
      text: item.sentence, lang: item.lang, confidence: item.confidence, mixed: item.mixed,
    })),
  };
}

/**
 * 取声明的语言列表：字符串、`languages` / `language` / `lang` 三种键都认。
 * 传**一组 provider 能力**（网关的 `capabilities()` 就是这种形状）时取并集 ——
 * 调用方拿整张能力表来问，问的是「这些 provider 合起来能不能满足」。
 */
function languageListOf(capabilities) {
  if (!capabilities) return [];
  if (typeof capabilities === 'string') {
    return capabilities.split(',').map((tag) => tag.trim()).filter(Boolean);
  }
  if (Array.isArray(capabilities)) {
    const out = [];
    for (const item of capabilities) out.push(...languageListOf(item));
    return [...new Set(out)];
  }
  const raw = capabilities.languages !== undefined
    ? capabilities.languages
    : capabilities.language !== undefined ? capabilities.language : capabilities.lang;
  if (Array.isArray(raw)) return raw.filter((tag) => typeof tag === 'string' && tag.trim());
  if (typeof raw === 'string') return raw.split(',').map((tag) => tag.trim()).filter(Boolean);
  return [];
}

/** provider 是否声称能自动检测（不同适配器写法不一，都认成同一件事）。 */
function supportsAuto(capabilities) {
  if (!capabilities) return false;
  if (Array.isArray(capabilities)) return capabilities.some((item) => supportsAuto(item));
  if (typeof capabilities === 'string') {
    return capabilities.split(',').some((tag) => AUTO_TAGS.has(tag.trim().toLowerCase()));
  }
  if (typeof capabilities !== 'object') return false;
  if (languageListOf(capabilities).some((tag) => AUTO_TAGS.has(tag.toLowerCase()))) return true;
  return capabilities.autoDetect === true
    || capabilities.langDetect === true
    || capabilities.lid === true
    || capabilities.multilingual === true;
}

/** 请求的语言标记归一：`auto` / 空 / 非字符串都当「没点名」，交给 provider 自己判。 */
function normalizeRequested(requested) {
  if (typeof requested !== 'string') return '';
  const tag = requested.trim();
  if (!tag || AUTO_TAGS.has(tag.toLowerCase())) return '';
  return tag;
}

/** 在 provider 的语言表里找准标记：先精确、再按主语言前缀（`zh-CN` ↔ `zh`）、最后折算别名。 */
function findSupportedTag(list, wanted) {
  const lower = wanted.toLowerCase();
  const exact = list.find((tag) => tag.toLowerCase() === lower);
  if (exact) return exact;
  const base = lower.split(/[-_]/)[0];
  const prefix = list.find((tag) => tag.toLowerCase().split(/[-_]/)[0] === base);
  if (prefix) return prefix;
  const alias = LANG_ALIASES[base];
  if (alias) {
    const hit = list.find((tag) => tag.toLowerCase().split(/[-_]/)[0] === alias);
    if (hit) return hit;
  }
  return '';
}

/**
 * 选出该 provider 能接受的语言标记：能接受请求的就用它自己声明的写法，
 * 不能就 `auto`（它自己判），再不行用它列表里的第一个 —— 绝不返回它没声明的标记。
 *
 * @param {object|string[]|string} capabilities provider 能力对象（或语言列表）
 * @param {string} [requested] 调用方想要的语言，`auto` / 空表示不限
 * @returns {string} provider 的语言标记，或 `'auto'`
 */
function pickProviderLang(capabilities, requested) {
  const list = languageListOf(capabilities);
  const auto = supportsAuto(capabilities);
  const wanted = normalizeRequested(requested);
  if (!wanted) {
    if (auto) return 'auto';
    if (!list.length) return 'auto';
    return findSupportedTag(list, 'zh') || list[0] || 'auto';
  }
  const hit = findSupportedTag(list, wanted);
  if (hit) return hit;
  if (auto) return 'auto';
  // provider 没声明语言列表 = 不限制语言，按请求原样转；声明了但不支持，用它列表里的第一个。
  if (!list.length) return wanted;
  return list[0] || 'auto';
}

module.exports = {
  detectLang,
  splitSentences,
  pickProviderLang,
  setLidDetector,
};
