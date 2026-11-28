'use strict';

/**
 * 内置词库：所有词都在**本机**生成，只把当次真正需要的几个热词交给 provider。
 *
 * 三层来源（`docs/voice-input-plan.md` 5.3）：
 *  ① 工作区术语 —— 文件名 / 目录名 / 包名 / `package.json` 的 keywords / `AGENTS.md` 里
 *     被反引号或首字母大写的专有名词。扫描只走到浅层、有上限，不读源码正文；
 *  ② 用户改错学习 —— App 上报的「听错 → 改对」映射，是唯一带真值的一层，优先级最高；
 *  ③ 当前会话最近消息的关键词 —— 只取最近几条，按出现次数挑，不把原句搬走。
 *
 * 三条约束写死在这里，不靠调用方自觉：
 *  - **绝不外传整份名单**：`hotwords` 有上限，`context` 是压缩过的提示串（长度另设上限），
 *    原始消息、文件内容、源码一概不进返回值；
 *  - **去重**：三层合并后同一个词只出现一次，大小写不敏感；
 *  - **排序稳定**：分数相同时按长度、再按字典序，结果不随 `readdir` 顺序漂移 ——
 *    否则同一段话每次生成的热词顺序不同，缓存和测试都稳不住。
 *
 * 语言判断不在这里做：中文词、英文标识符混在同一张表里，按 provider 的能力原样注入即可。
 */

const fs = require('node:fs');
const path = require('node:path');

const DEFAULTS = {
  maxHotwords: 40,
  maxWorkspace: 24,
  maxSession: 12,
  maxUserDict: 12,
  maxFiles: 300,
  maxScanDepth: 2,
  maxContextChars: 240,
  minSessionCount: 2,
  maxSessionMessages: 8,
  maxHotwordChars: 32,
};

/** 扫描时整目录跳过的名字：词库用不上，扫进去只会把额度耗光。 */
const SKIP_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt',
  '.cache', '.turbo', '.parcel-cache', 'vendor', 'Pods', '.idea', '.vscode', '__pycache__',
  '.venv', 'venv', 'target', 'DerivedData', '.gradle', '.expo', 'tmp', 'temp',
]);

/** 文件扩展名不是词，别让它们占热词额度。 */
const EXT_TOKENS = new Set([
  'js', 'ts', 'cjs', 'mjs', 'jsx', 'tsx', 'json', 'md', 'txt', 'yml', 'yaml', 'toml', 'ini',
  'css', 'scss', 'sass', 'less', 'html', 'htm', 'xml', 'svg', 'png', 'jpg', 'jpeg', 'gif', 'webp',
  'ico', 'lock', 'sh', 'bash', 'zsh', 'py', 'rb', 'go', 'rs', 'swift', 'kt', 'java', 'c', 'h',
  'cc', 'cpp', 'hpp', 'm', 'mm', 'gradle', 'plist', 'xcodeproj', 'bundle', 'keep', 'example',
]);

/** 通用词：出现在文件名里不代表是这个项目的术语。 */
const GENERIC_WORDS = new Set([
  'index', 'main', 'src', 'lib', 'libs', 'test', 'tests', 'spec', 'specs', 'dist', 'build',
  'readme', 'license', 'licence', 'changelog', 'package', 'packages', 'config', 'configs',
  'utils', 'util', 'helper', 'helpers', 'common', 'core', 'types', 'type', 'interface', 'docs',
  'doc', 'scripts', 'script', 'assets', 'public', 'static', 'app', 'apps', 'ios', 'android',
  'mobile', 'the', 'and', 'for', 'with', 'from', 'this', 'that', 'these', 'those', 'your',
  'our', 'you', 'are', 'was', 'were', 'will', 'would', 'can', 'could', 'should', 'must', 'not',
  'into', 'onto', 'when', 'then', 'than', 'also', 'all', 'any', 'each', 'more', 'most', 'some',
  'only', 'other', 'others', 'use', 'used', 'using', 'via', 'per', 'one', 'two', 'new', 'old',
  'get', 'set', 'add', 'remove', 'update', 'make', 'done', 'step', 'steps', 'path', 'paths',
  'name', 'names', 'value', 'values', 'data', 'time', 'user', 'users', 'http', 'https', 'www',
  'com', 'org', 'net', 'io', 'dev', 'default', 'options', 'option', 'version', 'info', 'error',
  'errors', 'true', 'false', 'null', 'self', 'node', 'npm', 'pnpm', 'yarn', 'eslint', 'prettier',
  'tsconfig', 'gitignore', 'editorconfig', 'dockerfile', 'makefile', 'env', 'local', 'global',
  'agents', 'contributing', 'codeowners', 'authors', 'notice', 'faq',
  'server', 'client', 'api', 'apis', 'read', 'write', 'file', 'files', 'line', 'lines', 'list',
]);

/** 会话关键词里过滤掉的口语词：它们出现次数最高，但一点信息量都没有。 */
const CJK_STOPWORDS = new Set([
  '这个', '那个', '这些', '那些', '这里', '那里', '这样', '那样', '什么', '怎么', '为什么',
  '然后', '就是', '所以', '但是', '因为', '而且', '还是', '或者', '如果', '已经', '现在',
  '可以', '应该', '需要', '我们', '你们', '他们', '她们', '它们', '自己', '一下', '一点',
  '时候', '问题', '东西', '地方', '可能', '开始', '继续', '不用', '不要', '没有', '不是',
  '还有', '以及', '之后', '之前', '上面', '下面', '里面', '外面', '今天', '明天', '昨天',
]);

/** 中文断词用的虚词/代词：会话里没有分词器，靠它们把长串切成候选词。 */
const CJK_SEPARATORS = /[的地得了是在和与就也都吧呢吗啊把被让给这那那我你他她它们]/;

const CAPITALIZED = /(?:^|[\s（(「“"'*>-])([A-Z][A-Za-z0-9_.-]{2,})/g;
const BACKTICK = /`([^`\n]{1,40})`/g;

/** 合并用户传进来的上限，非法值一律回落到默认，别让 `NaN` 变成「不限」。 */
function mergeLimits(limits) {
  const merged = { ...DEFAULTS };
  if (!limits || typeof limits !== 'object') return merged;
  for (const key of Object.keys(DEFAULTS)) {
    const value = limits[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) merged[key] = Math.floor(value);
  }
  return merged;
}

/** 一个候选词值不值得进词库：长度、字符集、占位符都过一遍。 */
function usableTerm(term, limits) {
  if (typeof term !== 'string') return false;
  const trimmed = term.trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
  if (!trimmed || trimmed.length > limits.maxHotwordChars) return false;
  if (!/[\p{L}]/u.test(trimmed)) return false;
  if (/^[\d\s._-]+$/.test(trimmed)) return false;
  if (/^[\d.]+$/.test(trimmed)) return false;
  return true;
}

/** CJK 串按虚词切段，丢掉单字和通用词。 */
function cjkSegments(text) {
  const out = [];
  for (const run of text.match(/[\u3400-\u4dbf\u4e00-\u9fff]{2,}/g) || []) {
    for (const piece of run.split(CJK_SEPARATORS)) {
      if (piece.length >= 2 && piece.length <= 8 && !CJK_STOPWORDS.has(piece)) out.push(piece);
    }
  }
  return out;
}

/** 拉丁标识符切词：驼峰、下划线、连字符、点都拆开；整词本身也有价值（`dsh-relay`）。 */
function latinTokens(text) {
  const tokens = [];
  for (const raw of text.match(/[A-Za-z][A-Za-z0-9_.-]*/g) || []) {
    const words = raw.split(/[._-]+/).filter(Boolean);
    if (words.length > 1) tokens.push(raw.replace(/^[._-]+|[._-]+$/g, ''));
    for (const word of words) {
      const split = word
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .split(/\s+/)
        .filter(Boolean);
      tokens.push(...split);
    }
  }
  return tokens.filter((token) => token.length >= 3 && !EXT_TOKENS.has(token.toLowerCase())
    && !GENERIC_WORDS.has(token.toLowerCase()) && !/^\d+$/.test(token));
}

/** 读文本，读不到就当没有 —— 词库是锦上添花，不能因为少一个文件就抛错。 */
function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/** 浅层列目录：深度、条数都有上限，跳过大目录。返回 `{ name, dir }`。 */
function scanWorkspace(cwd, limits) {
  const entries = [];
  const walk = (dir, depth) => {
    if (entries.length >= limits.maxFiles || depth > limits.maxScanDepth) return;
    let items;
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const item of items) {
      if (entries.length >= limits.maxFiles) return;
      if (item.name.startsWith('.')) continue;
      if (item.isDirectory()) {
        if (SKIP_DIRS.has(item.name)) continue;
        entries.push({ name: item.name, dir: true });
        walk(path.join(dir, item.name), depth + 1);
      } else if (item.isFile()) {
        entries.push({ name: item.name, dir: false });
      }
    }
  };
  walk(cwd, 0);
  return entries;
}

/**
 * 工作区术语：文件/目录名、包名、keywords、`AGENTS.md` 里的专有名词。
 * 分数只用于排序，口径是「越像专有名词分越高」：包名 > AGENTS.md 反引号 > 文件名复合词 > 单词。
 */
function workspaceTerms({ cwd, files, limits }) {
  const scores = new Map();
  const bump = (term, score) => {
    if (!usableTerm(term, limits)) return;
    const key = term.toLowerCase();
    const current = scores.get(key);
    if (current) current.score += score;
    else scores.set(key, { term: term.trim(), score });
  };

  const names = Array.isArray(files) && files.length
    ? files.map((entry) => {
      const raw = typeof entry === 'string' ? entry : entry && (entry.path || entry.name);
      if (typeof raw !== 'string' || !raw) return null;
      const base = path.basename(raw);
      return base ? { name: base, dir: false } : null;
    }).filter(Boolean)
    : cwd ? scanWorkspace(cwd, limits) : [];

  for (const entry of names) {
    const stem = entry.dir ? entry.name : entry.name.replace(/\.[^.]+$/, '');
    for (const token of latinTokens(stem)) bump(token, 1);
    for (const segment of cjkSegments(stem)) bump(segment, 1);
    // `voice-input-contract` 这种复合名整词保留：热词里它比拆开的三个单词更有用。
    if (/[-_.]/.test(stem) && stem.length >= 4) bump(stem, 2);
  }

  if (cwd) {
    const pkgText = readText(path.join(cwd, 'package.json'));
    if (pkgText) {
      try {
        const pkg = JSON.parse(pkgText);
        if (typeof pkg.name === 'string') {
          const bare = pkg.name.replace(/^@[^/]+\//, '');
          bump(bare, 6);
          for (const token of latinTokens(bare)) bump(token, 3);
          const scope = /^@([^/]+)\//.exec(pkg.name);
          if (scope) bump(scope[1], 4);
        }
        if (Array.isArray(pkg.keywords)) {
          for (const keyword of pkg.keywords) {
            if (typeof keyword === 'string') bump(keyword, 4);
          }
        }
      } catch {
        // package.json 坏了不拦词库生成。
      }
    }

    const agents = readText(path.join(cwd, 'AGENTS.md'));
    if (agents) {
      for (const match of agents.matchAll(BACKTICK)) {
        const value = match[1].trim();
        if (/[\u3400-\u4dbf\u4e00-\u9fff]/.test(value)) bump(value, 5);
        else if (/^[A-Za-z][A-Za-z0-9_.-]{2,}$/.test(value)) bump(value, 5);
      }
      for (const match of agents.matchAll(CAPITALIZED)) {
        const word = match[1].replace(/[._-]+$/, '');
        if (!GENERIC_WORDS.has(word.toLowerCase())) bump(word, 3);
      }
    }
  }

  return [...scores.values()]
    .sort((a, b) => b.score - a.score
      || b.term.length - a.term.length
      || (a.term.toLowerCase() < b.term.toLowerCase() ? -1 : a.term.toLowerCase() > b.term.toLowerCase() ? 1 : 0))
    .map((item) => item.term);
}

/** 会话消息归一：字符串、`{content}`、`{text}`、内容分段数组都认，取最后一小段。 */
function messageText(message) {
  if (typeof message === 'string') return message;
  if (!message || typeof message !== 'object') return '';
  const content = message.content !== undefined ? message.content : message.text;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : part && typeof part.text === 'string' ? part.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/**
 * 会话关键词：在最近几条消息里出现 ≥ `minSessionCount` 次的候选词。
 * 只留词，不留句 —— 上下文提示可以送 provider，原话不行。
 */
function sessionTerms(sessionMessages, limits) {
  if (!Array.isArray(sessionMessages) || !sessionMessages.length) return [];
  const texts = sessionMessages
    .map(messageText)
    .filter(Boolean)
    .slice(-limits.maxSessionMessages);

  const counts = new Map();
  const bump = (term) => {
    if (!usableTerm(term, limits)) return;
    const key = term.toLowerCase();
    const current = counts.get(key);
    if (current) current.count += 1;
    else counts.set(key, { term, count: 1 });
  };
  for (const text of texts) {
    for (const segment of cjkSegments(text)) bump(segment);
    for (const token of latinTokens(text)) bump(token);
  }

  return [...counts.values()]
    .filter((item) => item.count >= limits.minSessionCount)
    .sort((a, b) => b.count - a.count
      || b.term.length - a.term.length
      || (a.term.toLowerCase() < b.term.toLowerCase() ? -1 : a.term.toLowerCase() > b.term.toLowerCase() ? 1 : 0))
    .map((item) => item.term);
}

/**
 * 归一用户词库：接受 `[{heard, corrected}]`、`[{from, to}]`、`[{raw, fixed}]` 或 `{听错: 改对}` 映射。
 * 输出统一形状，后续层只认这一种。
 */
function normalizeUserDict(userDict, limits) {
  const pairs = [];
  const add = (heard, corrected) => {
    if (typeof heard !== 'string' || typeof corrected !== 'string') return;
    const from = heard.trim();
    const to = corrected.trim();
    if (!from || !to || from === to) return;
    if (from.length > limits.maxHotwordChars || to.length > limits.maxHotwordChars) return;
    pairs.push({ heard: from, corrected: to, weight: 1 });
  };
  if (Array.isArray(userDict)) {
    for (const entry of userDict) {
      if (!entry || typeof entry !== 'object') continue;
      add(entry.heard !== undefined ? entry.heard : entry.from !== undefined ? entry.from : entry.raw,
        entry.corrected !== undefined ? entry.corrected : entry.to !== undefined ? entry.to : entry.fixed);
    }
  } else if (userDict && typeof userDict === 'object') {
    for (const [heard, corrected] of Object.entries(userDict)) add(heard, corrected);
  }
  const seen = new Set();
  return pairs.filter((pair) => {
    const key = `${pair.heard}\u0000${pair.corrected}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, limits.maxUserDict);
}

/** 上下文提示串：只放工作区名和几个词，按长度预算挑词，超出的词整条不进（不切半个词）。 */
function buildContext(cwd, terms, limits) {
  const head = typeof cwd === 'string' && cwd ? `工作区 ${path.basename(cwd)}` : '';
  const picked = [];
  const render = (list) => {
    const parts = [];
    if (head) parts.push(head);
    if (list.length) parts.push(`常用词 ${list.join('、')}`);
    return parts.join('；');
  };
  for (const term of terms) {
    if (render([...picked, term]).length > limits.maxContextChars) break;
    picked.push(term);
  }
  return render(picked);
}

/**
 * 生成词库。
 *
 * @param {{cwd?:string, files?:string[], sessionMessages?:Array, userDict?:Array|object,
 *   limits?:object}} [input]
 * @returns {{hotwords:string[], context:string, corrections:Array<{heard:string,corrected:string,weight:number}>}}
 *   `corrections` 是归一后的用户改错映射，后处理直接拿去做术语纠正（不占热词额度）。
 */
function buildLexicon(input = {}) {
  const limits = mergeLimits(input.limits);
  const corrections = normalizeUserDict(input.userDict, limits);
  const learned = corrections.map((pair) => pair.corrected);

  const workspace = workspaceTerms({
    cwd: typeof input.cwd === 'string' ? input.cwd : '',
    files: Array.isArray(input.files) ? input.files : [],
    limits,
  });
  const session = sessionTerms(input.sessionMessages, limits);

  // 优先级：用户改错学到的是真值 > 工作区专有名词 > 近期话题。合并后大小写不敏感去重。
  const hotwords = [];
  const seen = new Set();
  const push = (term) => {
    if (!usableTerm(term, limits)) return;
    const key = term.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    hotwords.push(term.trim());
  };
  for (const term of learned) push(term);
  for (const term of workspace.slice(0, limits.maxWorkspace)) push(term);
  for (const term of session.slice(0, limits.maxSession)) push(term);

  const contextTerms = [...hotwords];
  return {
    hotwords: hotwords.slice(0, limits.maxHotwords),
    context: buildContext(input.cwd, contextTerms.slice(0, limits.maxWorkspace), limits),
    corrections,
  };
}

/**
 * 从一次「听错 → 用户改成什么」里学出映射，供调用方自己落盘（本函数不写文件）。
 *
 * 只学**同一句里小段替换**的情况：两段文字相似度（公共前后缀之外）太低就是整句重写，
 * 学进去只会把用户正常的改写当成听错。单字差异不落成单字映射 —— 单字替换命中率太高，
 * 下次会把正常文本改坏；拉丁词扩到整词，中文取错字旁边的一个字凑成两字窗口。
 *
 * @param {string} previous 识别原文
 * @param {string} correction 用户改定后的文本
 * @param {{maxPairs?:number, now?:string|number}} [options]
 * @returns {Array<{heard:string, corrected:string, lang:string, weight:number, at?:string|number}>}
 */
function learnCorrection(previous, correction, options = {}) {
  if (typeof previous !== 'string' || typeof correction !== 'string') return [];
  const before = previous.trim();
  const after = correction.trim();
  if (!before || !after || before === after) return [];
  const maxPairs = Number.isFinite(options.maxPairs) && options.maxPairs > 0
    ? Math.floor(options.maxPairs)
    : 5;

  /** 一句内的差异段：公共前缀 + 公共后缀之外的那截。 */
  const diffPair = (from, to) => {
    if (from === to) return null;
    let prefix = 0;
    while (prefix < from.length && prefix < to.length && from[prefix] === to[prefix]) prefix += 1;
    let suffix = 0;
    while (suffix < from.length - prefix && suffix < to.length - prefix
      && from[from.length - 1 - suffix] === to[to.length - 1 - suffix]) suffix += 1;
    return {
      prefix,
      suffix,
      heard: from.slice(prefix, from.length - suffix),
      corrected: to.slice(prefix, to.length - suffix),
    };
  };

  const pairs = [];

  /** 两句差得太多就是正常改写，不是听错 —— 学进去会拿用户的改写去改以后的正常文本。 */
  const plausible = (from, to) => {
    const pair = diffPair(from, to);
    if (!pair) return false;
    const common = pair.prefix + pair.suffix;
    return common / Math.max(from.length, to.length) >= 0.6;
  };

  /** 差异落在拉丁单词里就扩到整词（`gatewai` → `gateway`），中文没有词边界，另走上下文窗口。 */
  const expandLatinWord = (value, start, end) => {
    const isWordChar = (ch) => /[A-Za-z0-9_.-]/.test(ch);
    let left = start;
    let right = end;
    while (left > 0 && isWordChar(value[left - 1])) left -= 1;
    while (right < value.length && isWordChar(value[right])) right += 1;
    return [left, right];
  };

  const take = (from, to) => {
    const pair = diffPair(from, to);
    if (!pair) return;
    if (!plausible(from, to)) return;
    let heard = pair.heard.trim();
    let corrected = pair.corrected.trim();
    const diffStart = pair.prefix;
    const diffEnd = from.length - pair.suffix;
    // 只差一个字（「网管」被听成「网关」的典型情形）时，单字映射会把所有用到这个字的词改坏，
    // 必须带上上下文：拉丁词扩到整词；中文取「前一个字 + 错字」这个两字窗口（词首则取「错字 + 后一个字」）。
    if (heard.length === 1) {
      if (/[A-Za-z0-9]/.test(pair.heard) || /[A-Za-z0-9]/.test(pair.corrected)) {
        const [fromLeft, fromRight] = expandLatinWord(from, diffStart, diffEnd);
        const [toLeft, toRight] = expandLatinWord(to, diffStart, diffEnd);
        heard = from.slice(fromLeft, fromRight).trim();
        corrected = to.slice(toLeft, toRight).trim();
      } else if (pair.prefix > 0) {
        heard = from.slice(pair.prefix - 1, pair.prefix + 1).trim();
        corrected = to.slice(pair.prefix - 1, pair.prefix + 1).trim();
      } else if (pair.suffix > 0) {
        heard = from.slice(0, 2).trim();
        corrected = to.slice(0, 2).trim();
      }
    }
    if (heard.length < 2 || heard.length > 12) return;
    if (corrected.length < 1 || corrected.length > 32) return;
    if (/^[\s\p{P}\p{S}]+$/u.test(heard) || /^[\s\p{P}\p{S}]+$/u.test(corrected)) return;
    if (pairs.some((item) => item.heard === heard && item.corrected === corrected)) return;
    pairs.push({ heard, corrected });
  };

  const fromSentences = splitSentencesSafe(before);
  const toSentences = splitSentencesSafe(after);
  if (fromSentences.length === toSentences.length && fromSentences.length > 1) {
    for (let i = 0; i < fromSentences.length && pairs.length < maxPairs; i += 1) {
      take(fromSentences[i], toSentences[i]);
    }
  } else {
    take(before, after);
  }

  // 语言标记只用于落盘时分类，不影响纠正；按「改对」那个词本身判。
  const langOf = (value) => {
    if (/[\u3040-\u30ff]/.test(value)) return 'ja';
    if (/[\uac00-\ud7af]/.test(value)) return 'ko';
    if (/[\u4e00-\u9fff]/.test(value)) return 'zh';
    return 'en';
  };
  return pairs.slice(0, maxPairs).map((pair) => {
    const entry = { heard: pair.heard, corrected: pair.corrected, lang: langOf(pair.corrected), weight: 1 };
    if (options.now !== undefined) entry.at = options.now;
    return entry;
  });
}

/** 学改错时不想为断句再引一次 lang.js 的完整逻辑，这里只要「按句对齐」。 */
function splitSentencesSafe(text) {
  const pieces = text.match(/[^。！？!?；;\n]+[。！？!?；;\n]?/g) || [];
  return pieces.map((piece) => piece.trim()).filter(Boolean);
}

module.exports = {
  buildLexicon,
  learnCorrection,
};
