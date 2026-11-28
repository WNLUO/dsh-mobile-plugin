'use strict';

/**
 * 后处理流水线：provider 给的文本 → 能直接进草稿的文本。全部在本机跑，纯函数为主。
 *
 * 顺序固定（`docs/voice-input-plan.md` 5.4）：标点补全 → 数字/单位 ITN → 口语清理 →
 * 术语纠正 →（可选）轻量改写。每步都能关，默认全开：
 *
 *   normalize(raw, { lang, hotwords, options })              // 开关放 options
 *   normalize(raw, { lang, hotwords, punctuation, itn, ... }) // 也认契约里平铺的写法
 *
 * 几个边界，写死在这里：
 *  - **标点只在 provider 没给标点时才补**：只要原文里有任何一个句读标点就认为它自带标点，
 *    规则补出来的逗号一定不如人家的准；
 *  - **ITN 只转有把握的形态**：日期、金额、百分比、数量词，以及数字后面跟着单位的；
 *    光秃秃的「一」「三」不动 —— 中文里「一起」「一样」比数量多；
 *  - **口语清理只清明确的赘词和口吃重复**：「看看」「谢谢」「慢慢」这类正常叠词不碰，
 *    「那个文件」里的「那个」是实义词，只有它后面跟标点时才算语气词；
 *  - **术语纠正只改高置信**：用户改错学到的映射可信度最高；拉丁标识符只在「字母一致、
 *    只差大小写/连字符/空格」时换成词库写法；中文近音替换要求词库词 ≥3 字、只差一个字、
 *    且差的那对字在已知的易混表里 —— 宁可漏改，不改坏；
 *  - **轻量改写只留注入点**：这里不发任何网络请求，调用方传进来的函数跑失败就保留原文。
 */

const { detectLang } = require('./lang.js');

// ---------------------------------------------------------------------------
// 数字与单位（ITN）
// ---------------------------------------------------------------------------

const CN_DIGITS = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
};
const CN_SMALL_UNITS = { 十: 10, 百: 100, 千: 1000 };
const CN_BIG_UNITS = { 万: 1e4, 亿: 1e8 };

/** 中文数字串 → 数值；认不出返回 null（认不出就保留原文，不猜）。 */
function cnNumeralToNumber(raw) {
  const chars = [...raw];
  if (!chars.length) return null;
  // 逐位读法：年份、号码（「二零二六」→ 2026）。只要全是数字字就按位读。
  if (chars.every((ch) => ch in CN_DIGITS)) {
    return Number(chars.map((ch) => CN_DIGITS[ch]).join(''));
  }
  let total = 0;
  let section = 0;
  let num = 0;
  let seen = false;
  for (const ch of chars) {
    if (ch in CN_DIGITS) {
      num = CN_DIGITS[ch];
      seen = true;
    } else if (ch in CN_SMALL_UNITS) {
      section += (num || 1) * CN_SMALL_UNITS[ch];
      num = 0;
      seen = true;
    } else if (ch in CN_BIG_UNITS) {
      section = (section + num) * CN_BIG_UNITS[ch];
      total += section;
      section = 0;
      num = 0;
      seen = true;
    } else {
      return null;
    }
  }
  return seen ? total + section + num : null;
}

/** 「三点五」→ 3.5；整数部分按中文数字读，小数部分逐位读。 */
function cnDecimalToNumber(integerPart, fractionPart) {
  const whole = cnNumeralToNumber(integerPart);
  if (whole === null) return null;
  if (!/^[零〇一二三四五六七八九]+$/.test(fractionPart)) return null;
  const fraction = [...fractionPart].map((ch) => CN_DIGITS[ch]).join('');
  return Number(`${whole}.${fraction}`);
}

const CN_NUMERAL = '[零〇一二三四五六七八九十百千万亿两]+';
const CN_YEAR_DIGITS = '[零〇一二三四五六七八九]{2,4}';

/**
 * 中文 ITN：日期、金额、百分比、数量词。
 * 顺序有讲究：先长形态（百分之 / 小数 / 日期），再短形态（数量词），否则「三十」会被
 * 数量词规则先吃掉一半。
 */
function applyChineseItn(text) {
  let out = text;

  // 百分比：百分之三十点五 → 30.5%
  out = out.replace(new RegExp(`百分之(${CN_NUMERAL}(?:点[零〇一二三四五六七八九]+)?)`, 'g'), (match, body) => {
    const [whole, fraction] = body.split('点');
    const value = fraction === undefined ? cnNumeralToNumber(whole) : cnDecimalToNumber(whole, fraction);
    return value === null ? match : `${value}%`;
  });

  // 小数：三点五 → 3.5（「一点」单独出现没有小数位，不会被这条吃掉）
  out = out.replace(new RegExp(`(${CN_NUMERAL})点([零〇一二三四五六七八九]+)`, 'g'), (match, whole, fraction) => {
    const value = cnDecimalToNumber(whole, fraction);
    return value === null ? match : String(value);
  });

  // 年：二零二六年 → 2026年（逐位读）
  out = out.replace(new RegExp(`(${CN_YEAR_DIGITS})年`, 'g'), (match, digits) => {
    const value = Number([...digits].map((ch) => CN_DIGITS[ch]).join(''));
    return Number.isFinite(value) ? `${value}年` : match;
  });

  // 月 / 日（号）
  out = out.replace(/(十[一二]?|[一二三四五六七八九十])月/g, (match, body) => {
    const value = cnNumeralToNumber(body);
    return value === null ? match : `${value}月`;
  });
  out = out.replace(/(三十一|三十[一二三四五六七八九]?|二十[一二三四五六七八九]?|十[一二三四五六七八九]?|[一二三四五六七八九])(日|号)/g,
    (match, body, unit) => {
      const value = cnNumeralToNumber(body);
      return value === null ? match : `${value}${unit}`;
    });

  // 金额：一百二十块 → 120块（单位照原样保留，「块」「元」都有口语场景）
  out = out.replace(new RegExp(`(${CN_NUMERAL})(美元|美金|港币|欧元|日元|块钱|元|块)`, 'g'), (match, body, unit) => {
    const value = cnNumeralToNumber(body);
    return value === null ? match : `${value}${unit}`;
  });

  // 数量词：「三个」→ 3个；「一个月」不动（「一个」在口语里常是虚指）。
  const measure = '个月|分钟|小时|个|次|条|篇|行|页|秒|天|周|倍|遍|台|名|位|套|份|张|只|件|年';
  out = out.replace(new RegExp(`(${CN_NUMERAL})(${measure})`, 'g'), (match, body, unit) => {
    if (body === '一') return match;
    const value = cnNumeralToNumber(body);
    return value === null ? match : `${value}${unit}`;
  });

  return out;
}

const EN_SMALL = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
  seventeen: 17, eighteen: 18, nineteen: 19,
};
const EN_TENS = {
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};
const EN_SCALE = { hundred: 100, thousand: 1000, million: 1000000 };

/** 英文数字词 → 数值。没有 hundred/thousand 时按「两位一组」拼（twenty twenty six → 2026）。 */
function enWordsToNumber(words) {
  const list = words.filter((word) => word !== 'and');
  if (!list.length) return null;
  const hasScale = list.some((word) => word in EN_SCALE);
  if (!hasScale) {
    let digits = '';
    let pendingTens = null;
    for (const word of list) {
      const value = EN_SMALL[word] !== undefined ? EN_SMALL[word] : EN_TENS[word];
      if (value === undefined) return null;
      if (value >= 20 && value % 10 === 0) {
        if (pendingTens !== null) {
          digits += String(pendingTens);
          pendingTens = value;
        } else {
          pendingTens = value;
        }
      } else if (pendingTens !== null) {
        const pair = pendingTens + value;
        if (pair >= 100) return null;
        digits += String(pair);
        pendingTens = null;
      } else {
        digits += String(value);
      }
    }
    if (pendingTens !== null) digits += String(pendingTens);
    return digits ? Number(digits) : null;
  }
  let total = 0;
  let current = 0;
  for (const word of list) {
    if (word in EN_SMALL) current += EN_SMALL[word];
    else if (word in EN_TENS) current += EN_TENS[word];
    else if (word === 'hundred') current = (current || 1) * 100;
    else if (word === 'thousand' || word === 'million') {
      total += (current || 1) * EN_SCALE[word];
      current = 0;
    } else return null;
  }
  return total + current;
}

const EN_NUMBER_WORDS = [...Object.keys(EN_SMALL), ...Object.keys(EN_TENS), ...Object.keys(EN_SCALE), 'and'];
const EN_NUMBER_RUN = new RegExp(
  `\\b((?:(?:${EN_NUMBER_WORDS.join('|')})\\b[\\s-]*)+)(?:\\s*(percent|dollars?|bucks?|euros?|pounds?|yuan|rmb|usd)\\b)?`,
  'gi',
);

const EN_UNIT = {
  percent: '%', dollar: '$', dollars: '$', buck: '$', bucks: '$', usd: '$',
  euro: '€', euros: '€', pound: '£', pounds: '£', yuan: '元', rmb: '元',
};

/** 英文 ITN：数字词换成阿拉伯数字；带 percent / 货币单位的单个词也换。 */
function applyEnglishItn(text) {
  return text.replace(EN_NUMBER_RUN, (match, run, unitRaw) => {
    const words = (run.match(/[A-Za-z]+/g) || []).map((word) => word.toLowerCase());
    if (!words.length || words.every((word) => word === 'and')) return match;

    // 「and」只在 hundred/thousand/million 之后是同一个数的连接词（three hundred and twenty）；
    // 其余位置是「两个数并列」（twenty twenty six and three hundred），断开分别转。
    const segments = [];
    let current = [];
    for (const word of words) {
      if (word === 'and') {
        const prev = current[current.length - 1];
        if (prev && prev in EN_SCALE) continue;
        segments.push(current);
        current = [];
        continue;
      }
      current.push(word);
    }
    segments.push(current);

    const unit = unitRaw ? EN_UNIT[unitRaw.toLowerCase()] : '';
    const last = segments.length - 1;
    const values = segments.map((segment, index) => {
      // 单个数字词只有带单位时才有把握转（「five dollars」→ $5，「one of them」不动）
      if (!segment.length) return null;
      if (segment.length < 2 && !(unit && index === last)) return null;
      const value = enWordsToNumber(segment);
      return value === null || !Number.isFinite(value) ? null : value;
    });
    if (values.some((value) => value === null)) return match;

    // 匹配串把数字词后面的空格也吃进来了；没有单位时补回一个，别把「320 items」粘成「320items」。
    const trailing = !unitRaw && /[\s-]$/.test(run) ? ' ' : '';
    return values
      .map((value, index) => {
        if (index !== last || !unit) return String(value);
        return unit === '%' ? `${value}%` : `${unit}${value}`;
      })
      .join(' and ') + trailing;
  });
}

/** ITN 总入口：中文规则和英文规则互不重叠，一起跑。 */
function applyItn(text) {
  return applyEnglishItn(applyChineseItn(text));
}

// ---------------------------------------------------------------------------
// 标点补全
// ---------------------------------------------------------------------------

/** 有任何句读标点就认为 provider 自带标点，不再画蛇添足。 */
const ANY_PUNCT = /[。！？，、；：,.!?;:]/;
/** 口语里天然断句的连接词：插一个逗号，长句可读性立刻不一样。 */
const DISCOURSE = /(然后|接着|另外|不过|但是|所以|而且|因为|也就是|还有一点)/g;
const HAS_CJK = /[\u3040-\u30ff\uac00-\ud7af\u4e00-\u9fff]/;

/**
 * 补标点：provider 没给标点时的兜底。
 *
 * 没有时间轴就不知道真正的停顿在哪，这里只做两件有把握的事：在口语连接词前断一次，
 * 句末补一个句号（中文）或句点（英文，首字母大写）。
 *
 * @param {string} text
 * @returns {string}
 */
function completePunctuation(text) {
  const trimmed = text.trim();
  if (!trimmed || ANY_PUNCT.test(trimmed)) return trimmed;
  // 极短的一句话（「好的」「收到」）不插逗号，补个句号就够。
  let out = trimmed.replace(DISCOURSE, (match, word, offset) => (offset === 0 ? match : `，${word}`));
  const cjk = HAS_CJK.test(out);
  if (!/[。！？.!?…]$/.test(out)) out += cjk ? '。' : '.';
  if (!cjk) out = out.charAt(0).toUpperCase() + out.slice(1);
  return out;
}

// ---------------------------------------------------------------------------
// 口语清理
// ---------------------------------------------------------------------------

/** 「不对，我是说……」这类口误重说：标记之后才是用户真正要说的。 */
const RESTATEMENTS = [
  /(?:不对不对|不对|不是|不不|说错了|说错|抱歉|不好意思|我重新说|重新说|重说|改口)[，,、\s]*(?:我是想说|我意思是|我是想|我是说|我想说|应该说|也就是说|也就是|是说)/g,
  /\b(?:no|sorry|actually|wait)[,\s]+(?:i mean|i meant|i should say)\b[,\s]*/gi,
];

/** 取最后一个重说标记之后的文本：用户可能改口好几次。 */
function cutRestatement(text) {
  let out = text;
  for (const pattern of RESTATEMENTS) {
    pattern.lastIndex = 0;
    const matches = [...out.matchAll(pattern)];
    if (!matches.length) continue;
    const last = matches[matches.length - 1];
    out = out.slice(last.index + last[0].length);
  }
  return out.trim();
}

/** 相邻重复词（口吃）：「我们我们」→「我们」；正常叠词（看看/谢谢/慢慢）不在表里，不动。 */
const STUTTER_WORDS = /(我们|你们|他们|这个|那个|然后|就是|所以|但是|因为|可以|应该|需要|项目|文件|问题|功能|模块)\1/g;

/**
 * 口语清理：语气词、赘词、口吃重复、口误重说。
 *
 * 语气词只清「明确是语气词」的位置：句首、标点后、被标点夹住的那些；
 * 「好啊」句尾的「啊」是语气不是废话，留着。金额的「额」、余额的「额」同理不碰。
 *
 * @param {string} text
 * @returns {string}
 */
function cleanFillers(text) {
  let out = cutRestatement(text);

  // 嗯 / 呃 几乎只作语气词，直接清；啊 / 哦 / 唉 / 呀 只在句首或标点旁清。
  out = out.replace(/(^|[，。！？、,.!?；;：:\n\s])[啊哦噢唉呀]+[，、,.\s]*/gu, '$1');
  out = out.replace(/[嗯呃]+[，、,.\s]*/gu, '');
  // 「那个，」「这个，」「那么，」是赘词；「那个文件」里的「那个」保留。
  out = out.replace(/(^|[，。！？、,.!?\s])(?:那个|这个|那么|然后)[，,、\s]+/gu, '$1');
  // 口吃重复
  out = out.replace(STUTTER_WORDS, '$1');
  out = out.replace(/([我你他她它])\1+/g, '$1');
  // 英文语气词
  out = out.replace(/\b(?:um+|uh+|erm+|hmm+)\b[,\s]*/gi, '');
  out = out.replace(/\byou know\b[,\s]*/gi, '');

  // 清理后留下的空标点与多余空格
  out = out.replace(/[ \t]{2,}/g, ' ');
  out = out.replace(/\s+([，。！？、；：,.!?;:])/g, '$1');
  out = out.replace(/([，、,;；])\1+/g, '$1');
  return out.replace(/^[，,、。.；;：:\s]+/u, '').trim();
}

// ---------------------------------------------------------------------------
// 术语纠正
// ---------------------------------------------------------------------------

/** 语音识别里高频的中文近音字对（双向）。只用来给「词库里有的词」做一位纠错。 */
const CONFUSABLE_PAIRS = [
  ['关', '管'], ['网', '往'], ['端', '段'], ['断', '段'], ['是', '事'], ['实', '时'],
  ['试', '识'], ['查', '察'], ['版', '板'], ['账', '帐'], ['付', '副'], ['订', '定'],
  ['码', '马'], ['件', '键'], ['带', '戴'], ['做', '作'], ['那', '哪'], ['已', '以'],
];
const CONFUSABLE = new Set();
for (const [a, b] of CONFUSABLE_PAIRS) {
  CONFUSABLE.add(a + b);
  CONFUSABLE.add(b + a);
}

/** 拉丁标识符比对用：忽略大小写、连字符、下划线、空格。 */
function latinKey(value) {
  return value.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * 术语纠正：只改高置信的三种情况。
 *  ① 用户改错学到的映射（「听错 → 改对」）—— 真值，最长优先替换；
 *  ② 拉丁标识符只差大小写/连字符/空格 —— 换成词库里的写法（`post process` → `postprocess`）；
 *  ③ 中文词库词与原文只差一个易混字 —— 且词库词 ≥3 字，否则不动。
 *
 * @param {string} text
 * @param {string[]} hotwords
 * @param {Array<{heard:string, corrected:string}>} corrections
 * @returns {string}
 */
function correctTerms(text, hotwords, corrections) {
  let out = text;

  // ① 用户改错映射：长句优先，避免短映射先把长映射切碎。
  const pairs = (Array.isArray(corrections) ? corrections : [])
    .filter((pair) => pair && typeof pair.heard === 'string' && typeof pair.corrected === 'string')
    .filter((pair) => pair.heard && pair.corrected && pair.heard !== pair.corrected)
    .slice()
    .sort((a, b) => b.heard.length - a.heard.length);
  for (const pair of pairs) {
    if (!out.includes(pair.heard)) continue;
    out = out.split(pair.heard).join(pair.corrected);
  }

  // ② 拉丁标识符
  const latinMap = new Map();
  for (const hotword of Array.isArray(hotwords) ? hotwords : []) {
    if (typeof hotword !== 'string' || !/^[A-Za-z][A-Za-z0-9_.\- ]*$/.test(hotword)) continue;
    const key = latinKey(hotword);
    if (key.length >= 3 && !latinMap.has(key)) latinMap.set(key, hotword.trim());
  }
  if (latinMap.size) {
    out = out.replace(/[A-Za-z][A-Za-z0-9_.-]*(?:[ \t]+[A-Za-z][A-Za-z0-9_.-]*)?/g, (match) => {
      const direct = latinMap.get(latinKey(match));
      if (direct && direct !== match) return direct;
      const parts = match.split(/[ \t]+/);
      if (parts.length === 2) {
        const joined = latinMap.get(latinKey(parts[0] + parts[1]));
        if (joined) return joined;
      }
      return match;
    });
  }

  // ③ 中文近音一位纠错：只对 ≥3 字、整段都是汉字的窗口做，且差异必须在易混表里。
  const cjkHotwords = (Array.isArray(hotwords) ? hotwords : [])
    .filter((hotword) => typeof hotword === 'string' && /^[\u4e00-\u9fff]{3,}$/.test(hotword));
  if (cjkHotwords.length) {
    for (let i = 0; i < out.length;) {
      let advanced = 0;
      for (const hotword of cjkHotwords) {
        const length = hotword.length;
        if (i + length > out.length) continue;
        const window = out.slice(i, i + length);
        if (window === hotword) {
          advanced = length; // 已经是正确写法，跳过这段，免得被更短的词插进来
          break;
        }
        if (!/^[\u4e00-\u9fff]+$/.test(window)) continue;
        let diffAt = -1;
        let diffCount = 0;
        for (let k = 0; k < length; k += 1) {
          if (window[k] !== hotword[k]) {
            diffCount += 1;
            diffAt = k;
            if (diffCount > 1) break;
          }
        }
        if (diffCount !== 1) continue;
        if (!CONFUSABLE.has(window[diffAt] + hotword[diffAt])) continue;
        out = out.slice(0, i) + hotword + out.slice(i + length);
        advanced = length;
        break;
      }
      i += advanced || 1;
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// 主流水线
// ---------------------------------------------------------------------------

/** 收尾：多余空格、标点前空格、重复标点。 */
function tidy(text) {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([，。！？、；：,.!?;:])/g, '$1')
    .replace(/([，。！？、；：,.!?;:])\1+/g, '$1')
    .trim();
}

/** 调可选的轻量改写：同步回调，抛错或返回空就保留原文；promise 也当没改（管线是同步的）。 */
function applyRewriter(text, hook, context) {
  if (typeof hook !== 'function') return text;
  let result;
  try {
    result = hook(text, context);
  } catch {
    return text;
  }
  if (typeof result === 'string' && result.trim()) return result.trim();
  return text;
}

/** 开关：`options` 里优先，其次认契约里平铺的写法；没写就是开。 */
function resolveFlag(options, params, ...names) {
  for (const name of names) {
    if (options[name] !== undefined) return options[name];
    if (params[name] !== undefined) return params[name];
  }
  return undefined;
}

/** 收集用户改错映射：`corrections` 数组、`userDict`（数组或映射）、词库对象都认。 */
function collectCorrections(params) {
  const fromLexicon = params.hotwords && typeof params.hotwords === 'object' && !Array.isArray(params.hotwords)
    && Array.isArray(params.hotwords.corrections) ? params.hotwords.corrections : [];
  const direct = Array.isArray(params.corrections) ? params.corrections : [];
  const userDict = params.userDict;
  const fromDict = [];
  if (Array.isArray(userDict)) {
    for (const entry of userDict) {
      if (!entry || typeof entry !== 'object') continue;
      const heard = entry.heard !== undefined ? entry.heard : entry.from;
      const corrected = entry.corrected !== undefined ? entry.corrected : entry.to;
      if (typeof heard === 'string' && typeof corrected === 'string') fromDict.push({ heard, corrected });
    }
  } else if (userDict && typeof userDict === 'object') {
    for (const [heard, corrected] of Object.entries(userDict)) {
      if (typeof corrected === 'string') fromDict.push({ heard, corrected });
    }
  }
  return [...fromLexicon, ...direct, ...fromDict];
}

/**
 * 后处理主入口。
 *
 * @param {string} raw provider 识别的原始文本
 * @param {{lang?:string, hotwords?:string[]|{hotwords?:string[], corrections?:Array},
 *   corrections?:Array, userDict?:Array|object, options?:object,
 *   punctuation?:boolean, itn?:boolean, filler?:boolean, term?:boolean,
 *   llm?:Function|boolean, rewrite?:Function|boolean}} [params]
 * @returns {{text:string, corrected:boolean}} `corrected` 表示这条文本被改动过（含标点、ITN 任一步）。
 */
function normalize(raw, params = {}) {
  const options = params && typeof params.options === 'object' && params.options ? params.options : {};
  const input = typeof raw === 'string' ? raw : '';
  const base = input.replace(/\r\n?/g, '\n').trim();
  if (!base) return { text: '', corrected: false };

  const flags = {
    punctuation: resolveFlag(options, params, 'punctuation') !== false,
    itn: resolveFlag(options, params, 'itn') !== false,
    filler: resolveFlag(options, params, 'filler') !== false,
    term: resolveFlag(options, params, 'term', 'terms') !== false,
  };
  // 改写开关：契约叫 llm、任务口径叫 rewrite；任一处显式 false 都关掉，函数优先取 rewrite。
  const llmFlag = resolveFlag(options, params, 'llm');
  const rewriteFlag = resolveFlag(options, params, 'rewrite');
  const rewriteHook = llmFlag === false || rewriteFlag === false
    ? null
    : typeof rewriteFlag === 'function' ? rewriteFlag
      : typeof llmFlag === 'function' ? llmFlag : null;
  const hotwords = Array.isArray(params.hotwords)
    ? params.hotwords
    : params.hotwords && Array.isArray(params.hotwords.hotwords) ? params.hotwords.hotwords : [];
  const corrections = collectCorrections(params);
  const lang = typeof params.lang === 'string' && params.lang && params.lang !== 'auto' ? params.lang : '';

  let text = base;
  if (flags.punctuation) text = completePunctuation(text);
  if (flags.itn) text = applyItn(text);
  if (flags.filler) text = cleanFillers(text);
  if (flags.term) text = correctTerms(text, hotwords, corrections);
  if (rewriteHook) {
    text = applyRewriter(text, rewriteHook, {
      lang: lang || detectLang(text).lang,
      hotwords,
    });
  }
  text = tidy(text);
  return { text, corrected: text !== base };
}

module.exports = {
  normalize,
};
