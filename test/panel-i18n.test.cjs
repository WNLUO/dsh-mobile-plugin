// 2026-12-10：首次下载组件那档文案与判定单独钉住：十一门齐全、带百分比、连接卡不许并进「正在重试」。
// 2026-12-10：隧道 error 档文案钉成「连接失败」义，且不许与 off（未启用）撞成同一句。
// 2026-12-05：抽键值的正则只认单引号与 [\w.] 键名，双引号写的值和带连字符的键整行漏网；改为单双引号都认、键名允许连字符，转义按字面量还原。其余断言不放宽。
// 2026-12-03：用户要求撤掉群码入口，位置与字典断言跟着改，其余断言不放宽。
// 2026-11-28：用户确认扩大范围——日语问诊词里不许再夹中文网络术语；其余断言不放宽。
// 2026-11-27：用户要求加一条「外语文案照抄中文」守卫；日韩汉字合法，只钉与中文源逐字相同的。
// 2026-11-26：两档版日夜按钮与永不渲染的外壳按钮组一并清掉，守卫跟着改，其余断言不放宽。
// 2026-11-26：用户要求顶栏三颗按钮从前端撤掉，位置断言跟着改，字典与其余断言不放宽。
// 2026-11-26：需求变更——面板语言由 10 门扩到 11 门（补 tr），LANGUAGES 随之加一门；其余断言不放宽。
// 2026-11-24：总开关那两条提示单独钉住（shell.ts 不进领域字典检查）。
'use strict';

/**
 * 面板多语言的守卫：字典对称性 + 「界面不再直接写中文」。
 *
 * 面板（`React/src`）与手机 App 是两套构建，各有各的字典，但**规矩一样**：
 *   · `zh-Hans` 是键集真源，其余四门逐键对齐，多一个少一个都算错；
 *   · 每条文案里的 `{占位符}` 集合必须与源语言一致 —— 漏一个占位符不会报错，
 *     只会在界面上少一块字；
 *   · 不许有空串（空串等于静默丢文案）；
 *   · 同一个键不许落在两个领域文件里（那会让「这页的文案跑到那页去」）。
 *
 * 另外钉一条「不留硬编码中文」：组件里再冒出中文，海外用户就会在那一处看到中文。
 * 只查**字符串字面量**，不查注释 —— 这个仓库的注释全是中文，查了就是一片红。
 *
 * 为什么这条守卫值得存在：面板的字典是 2026-10-11 删过一次、2026-10-24 整页重建的。
 * 重建之后最容易发生的退化是「新加一行文案时直接写中文」，而它不会有任何报错。
 */

const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const SRC = path.join(__dirname, '..', 'React', 'src');
const I18N = path.join(SRC, 'lib', 'i18n');
const MESSAGES = path.join(I18N, 'messages');

const LANGUAGES = ['zh-Hans', 'zh-Hant', 'en', 'ja', 'ko', 'de', 'es', 'fr', 'pt', 'ru', 'tr'];

/** 读一个领域文件，返回 `{ 键: { 语言: 文案 } }`。 */
function loadDomain(file) {
  const text = fs.readFileSync(path.join(MESSAGES, file), 'utf8');
  // 不引 TS 运行时：用正则把「语言块 → 键值对」抽出来，够这条守卫用。
  const out = {};
  const blocks = [...text.matchAll(/^  (?:'([\w-]+)'|(\w+)): \{\n([\s\S]*?)^  \},$/gm)];
  for (const block of blocks) {
    const language = block[1] || block[2];
    if (!LANGUAGES.includes(language)) continue;
    // 单双引号都认、键名允许连字符：`'a-b': "…"` 这种混着写的条目以前整行漏网。
    // 反斜杠转义在这里一次性收掉，抽出来的值与 TS 求值后的字符串逐字相同。
    const ENTRY = /^\s*(?:'([\w.-]+)'|"([\w.-]+)")\s*:\s*(?:'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)")\s*,?\s*$/gm;
    const unescape = (text) =>
      text.replace(/\\(u[\da-fA-F]{4}|x[\da-fA-F]{2}|['"\\nrt])/g, (_, esc) => {
        if (esc.length > 1) return String.fromCharCode(parseInt(esc.slice(1), 16));
        return { n: '\n', r: '\r', t: '\t' }[esc] ?? esc;
      });
    for (const line of block[3].matchAll(ENTRY)) {
      const key = line[1] ?? line[2];
      out[key] = out[key] || {};
      out[key][language] = unescape(line[3] ?? line[4]);
    }
  }
  return out;
}

const DOMAIN_FILES = fs
  .readdirSync(MESSAGES)
  .filter((name) => name.endsWith('.ts') && name !== 'shell.ts')
  .sort();

/** 所有领域文件合起来：键 → 语言 → 文案。 */
const ALL = {};
const OWNER = {};
for (const file of DOMAIN_FILES) {
  for (const [key, byLang] of Object.entries(loadDomain(file))) {
    ALL[key] = byLang;
    OWNER[key] = OWNER[key] || [];
    OWNER[key].push(file);
  }
}

/** 一条文案里的占位符集合。 */
function placeholders(text) {
  return [...new Set([...String(text || '').matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]))].sort();
}

test('字典里至少有一批键（守卫本身没读空）', () => {
  assert.ok(Object.keys(ALL).length > 100, `只读到 ${Object.keys(ALL).length} 个键，抽取逻辑可能坏了`);
});

test('每门语言都有全部键，且没有空串', () => {
  for (const language of LANGUAGES) {
    const missing = [];
    const empty = [];
    for (const [key, byLang] of Object.entries(ALL)) {
      const value = byLang[language];
      if (value === undefined) missing.push(key);
      else if (value.length === 0) empty.push(key);
    }
    assert.deepEqual(missing, [], `${language} 缺这些键`);
    assert.deepEqual(empty, [], `${language} 这些键是空串`);
  }
});

test('占位符集合与源语言一致', () => {
  const mismatched = [];
  for (const [key, byLang] of Object.entries(ALL)) {
    const want = placeholders(byLang['zh-Hans']).join(',');
    for (const language of LANGUAGES) {
      if (placeholders(byLang[language]).join(',') !== want) {
        mismatched.push(`${key}[${language}: ${placeholders(byLang[language]).join(' ')} vs ${want}]`);
      }
    }
  }
  assert.deepEqual(mismatched.slice(0, 20), [], '占位符对不上（漏一个就是运行期少一块字）');
});

/**
 * 2026-11-27 需求变更：用户要求挡住「外语字典里直接写中文」这种退化。
 * 日语、韩语正文里本来就有大量汉字（kanji / hanja），一刀切的 CJK 正则会误报，
 * 所以这两种语言只在「整条与 zh-Hans 或 zh-Hant 逐字相同且含汉字」时才算没翻。
 * 即便如此，别的领域里还有日中同形的正常词（中国 / 保存 / 管理 / 自動更新……），
 * 所以 ja、ko 这条只钉本次在补的「远程电脑」字典；新加的键同样在检查范围内。
 */
test('外语文案不许照抄中文（拉丁与西里尔全量，日韩只钉远程电脑字典）', () => {
  const latinCyrillic = ['en', 'de', 'es', 'fr', 'pt', 'ru', 'tr'];
  const cjk = /[\u4e00-\u9fff]/;
  const copied = [];

  for (const [key, byLang] of Object.entries(ALL)) {
    for (const language of latinCyrillic) {
      const value = byLang[language];
      if (typeof value === 'string' && cjk.test(value)) copied.push(`${key}[${language}]: ${value}`);
    }
  }

  for (const [key, byLang] of Object.entries(loadDomain('remote-computers.ts'))) {
    for (const language of ['ja', 'ko']) {
      const value = byLang[language];
      if (typeof value !== 'string' || !cjk.test(value)) continue;
      if (value === byLang['zh-Hans'] || value === byLang['zh-Hant']) {
        copied.push(`${key}[${language}] 与中文源逐字相同: ${value}`);
      }
    }
  }

  assert.deepEqual(copied.slice(0, 20), [], '这些外语文案还是中文');
});

/**
 * 2026-11-28 用户确认扩大范围：日语正文里汉字合法，但「公网 / 映射 / 自建 / 排查」这批
 * 中文网络术语不是日语，之前就混在问诊提示词里。这里只钉这几个词，不做一刀切 CJK 检查。
 */
test('日语问诊提示词不夹中文网络术语', () => {
  const table = loadDomain('ai-diagnosis.ts')
  const jargon = ['公网', '映射', '自建', '排查', '第一步', '第二步', '第三步']
  const found = []
  for (const key of ['panel.aiDiagnosis.prompt', 'panel.aiDiagnosis.hint']) {
    const text = table[key]?.ja || ''
    for (const term of jargon) if (text.includes(term)) found.push(`${key}: ${term}`)
  }
  assert.deepEqual(found, [], '这些中文术语还留在日语问诊词里');
});

test('同一个键不许落在两个领域文件里', () => {
  const dupes = Object.entries(OWNER).filter(([, files]) => files.length > 1);
  assert.deepEqual(dupes.map(([key, files]) => `${key}: ${files.join(' + ')}`), []);
});

test('键名带 panel. 前缀（与 App 的 key 不会撞）', () => {
  const stray = Object.keys(ALL).filter((key) => !key.startsWith('panel.'));
  assert.deepEqual(stray.slice(0, 20), []);
});

/**
 * shell.ts 里 COMMON 与 SHELL 同文件，没进上面的领域字典对称检查。
 * 总开关那两条提示单独钉住：失败提示每门语言都要有，停用提示不能承诺它做不到的事。
 */
const SHELL_TABLES = loadDomain('shell.ts');

test('总开关下发失败提示每门语言都有，且带 {message}', () => {
  for (const language of LANGUAGES) {
    const text = SHELL_TABLES['panel.shell.toggleApplyFailed']?.[language];
    assert.ok(text, `${language} 缺总开关下发失败提示`);
    assert.deepEqual(placeholders(text), ['message'], `${language} 的提示占位符不对`);
  }
});

test('停用总开关的提示只说关掉中转与局域网，不承诺手机一定断开', () => {
  const zh = SHELL_TABLES['panel.shell.remoteDisabled']['zh-Hans'];
  assert.match(zh, /中转/);
  assert.match(zh, /局域网/);
  assert.ok(!/手机将断开/.test(zh));
});

/**
 * 2026-12-10：隧道连不上（ECONNREFUSED、注册超时、准入被拒）时宿主给 `error`，
 * 文案以前与「用户自己关掉开关」共用一句「被关闭」，用户以为自己关了。
 * error 档必须是「连接失败」义，并且与 off 档（未启用）不是同一句；逐门语言钉住。
 */
test('隧道 error 档文案是连接失败义，且与 off 档不同', () => {
  const CLOSE = /关闭|關閉|[Ss]hut down|閉じられ|종료|Beendet|Cerrado|Fermé|Fechado|Закрыто|Kapatıldı/;
  const found = [];
  for (const language of LANGUAGES) {
    const error = SHELL_TABLES['panel.status.error']?.[language];
    const off = SHELL_TABLES['panel.status.off']?.[language];
    assert.ok(error, `${language} 缺 panel.status.error`);
    assert.ok(off, `${language} 缺 panel.status.off`);
    if (CLOSE.test(error)) found.push(`${language} 写成了关闭义: ${error}`);
    if (error === off) found.push(`${language} 与 off 档同一句: ${error}`);
  }
  assert.deepEqual(found, [], 'error 档又写回关闭义，或与 off（未启用）撞了');
});

/**
 * 2026-12-10：首次要下楼组件（cloudflared）时，界面以前只剩「正在启动 / 正在重试」，
 * 十几分钟的下载看着像坏了。这三档文案逐门钉住：都有、不空、百分比那档带 `{percent}`、
 * 不与「正在重试」撞成同一句；判定链也照源码钉住，下载档不许再并进 retrying。
 */
test('组件下载三档文案十一门齐全，且不与重试档撞句', () => {
  const downloading = ['panel.cloudflare.downloading', 'panel.cloudflare.downloadingUnknown', 'panel.cloudflare.preparing'];
  const found = [];
  for (const language of LANGUAGES) {
    const retry = ALL['panel.cloudflare.retrying']?.[language];
    for (const key of downloading) {
      const text = ALL[key]?.[language];
      if (!text) found.push(`${language} 缺 ${key}`);
      else if (text === retry) found.push(`${language} 的 ${key} 与正在重试同一句`);
    }
    assert.deepEqual(placeholders(ALL['panel.cloudflare.downloading']?.[language]), ['percent'], `${language} 的下载进度文案没有 {percent}`);
    assert.deepEqual(placeholders(ALL['panel.cloudflare.downloadingUnknown']?.[language]), [], `${language} 的无总大小文案不该带占位符`);
    assert.deepEqual(placeholders(ALL['panel.cloudflare.preparing']?.[language]), [], `${language} 的准备文案不该带占位符`);
  }
  assert.deepEqual(found, []);
});

test('下载档不再并进「正在重试」：连接卡与面板都看下载字节数', () => {
  const card = fs.readFileSync(path.join(SRC, 'components', 'ConnectionCard.tsx'), 'utf8');
  const fn = card.match(/function cloudflareTextKey\(cf: CloudflareStatus\): string \{[\s\S]*?\n\}/);
  assert.ok(fn, 'ConnectionCard 里找不到 cloudflareTextKey');
  const body = fn[0];
  assert.match(body, /cf\.downloadedBytes|cf\.totalBytes/, '连接卡的下载档没看宿主报的下载字节数');
  assert.match(body, /'panel\.cloudflare\.preparing'/, '连接卡的下载档文案不是「准备组件」');
  const retryAt = body.indexOf("'panel.cloudflare.retrying'");
  const downloadAt = body.indexOf('cf.downloadedBytes');
  assert.ok(downloadAt > 0 && downloadAt < retryAt, '下载判定要排在 retrying 前面，否则首次下载还是显示「正在重试」');

  const panel = fs.readFileSync(path.join(SRC, 'components', 'CloudflarePanel.tsx'), 'utf8');
  assert.match(panel, /cf\.downloadedBytes > 0 \|\| cf\.totalBytes > 0/, '面板没按下载字节数判「正在下载」');
  assert.match(panel, /cf\.downloadedBytes \/ cf\.totalBytes/, '面板没拿已下字节算百分比');
  assert.match(panel, /'panel\.cloudflare\.downloading', \{ percent:/, '面板没把百分比传进下载文案');
  assert.match(panel, /'panel\.cloudflare\.downloadingUnknown'/, '面板拿不到总大小时没有兜底文案');
});

/** 组件与 lib 里的源码（排除字典自身）。 */
function sourceFiles() {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'i18n' || entry.name === 'demo') continue;
        walk(full);
      } else if (/\.tsx?$/.test(entry.name)) {
        out.push(full);
      }
    }
  };
  walk(SRC);
  return out;
}

/** 这个文件接过取词没有：组件从字典拿词，或外壳订阅了语言。 */
function usesI18n(text) {
  return /i18n\/(index|use-language)\.ts/.test(text);
}

test('已经接过字典的文件里不许残留中文（注释不算，JSX 正文也算）', () => {
  // 判据是「这个文件已经接过取词出口」：那种文件里再冒出中文，就是「同一页里一半
  // 跟着语言走、一半钉死中文」—— 这是最难发现的一种退化。
  //
  // **2026-10-26 收紧**：原来只扫**带引号的字符串**，于是 JSX 正文里那种裸中文
  // （`<Button>查看</Button>`）整片漏网 —— 上一轮「整页翻完」其实有二十来处还钉在中文上，
  // 守卫却是全绿的。现在按「去掉注释之后还剩不剩汉字」判，正文、模板串、属性一视同仁。
  // 注释不算：这个仓库的注释本来就全是中文。
  //
  // 还没接字典的文件不在这里判：面板是**整页分批搬**的，新加的文件可能属于
  // 另一条在途工作（本仓有多个对话并行改同一个工作区）。它们列在下面那份
  // 未迁移清单里，谁接手谁搬，别让这条守卫替别人拍板。
  const migrated = [];
  const strays = [];
  for (const file of sourceFiles()) {
    const text = fs.readFileSync(file, 'utf8');
    if (!usesI18n(text)) continue;
    migrated.push(file);
    const stripped = text
      .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ''))
      .replace(/(^|[^:])\/\/[^\n]*/g, '$1');
    stripped.split('\n').forEach((line, index) => {
      if (/[\u4e00-\u9fff]/.test(line)) {
        strays.push(`${path.relative(SRC, file)}:${index + 1}: ${line.trim().slice(0, 60)}`);
      }
    });
  }
  assert.ok(migrated.length > 8, `只有 ${migrated.length} 个文件接了字典`);
  assert.deepEqual(strays.slice(0, 20), [], '这些已接字典的文件还写着中文，那一处会永远是中文');
});

test('未接字典的文件登记在册（新加的界面文案要有人接手）', () => {
  // 只报不判：列出还没接过取词出口的界面文件。清单是给人看的，
  // 用来确认「新加的那一屏有没有人负责翻」。
  const pending = sourceFiles()
    .filter((file) => !usesI18n(fs.readFileSync(file, 'utf8')))
    .map((file) => path.relative(SRC, file))
    .sort();
  if (pending.length > 0) {
    console.log(`  还没接字典的界面文件（${pending.length}）：${pending.join(', ')}`);
  }
  assert.ok(Array.isArray(pending));
});

test('组件里取词走统一的出口', () => {
  const files = sourceFiles();
  const usingT = files.filter((file) => {
    const text = fs.readFileSync(file, 'utf8');
    return text.includes("from '../lib/i18n/index.ts'") || text.includes("from './i18n/index.ts'")
      || text.includes("from './lib/i18n/index.ts'");
  });
  assert.ok(usingT.length > 8, `只有 ${usingT.length} 个文件接了字典，看起来没接完`);
});

// ── 手动切换语言（2026-10-26）────────────────────────────────────────────────
//
// 这一段**真跑** `core.ts`：语言偏好是模块级状态，读盘 / 落盘 / 通知三件事全在里面，
// 用源码文本断言钉不住「选了没生效」这种退化。Node 26 能直接加载 .ts（类型擦除），
// 所以每个用例都 `import` 一份新模块，再往 `globalThis` 上装一套假的浏览器环境。

const { pathToFileURL } = require('node:url');

const CORE = path.join(I18N, 'core.ts');
const LANGUAGE_KEY = 'dsh-mobile-panel-language';

/** 一份全新的模块：模块级状态（选择 / 探测结果）因此不串用例。 */
function freshCore() {
  return import(`${pathToFileURL(CORE).href}?case=${Math.random()}`);
}

/** 假的浏览器：localStorage 走内存，navigator 只给语言列表。 */
function fakeBrowser({ languages = [], stored = null } = {}) {
  const memory = new Map();
  if (stored !== null) memory.set(LANGUAGE_KEY, stored);
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (key) => (memory.has(key) ? memory.get(key) : null),
      setItem: (key, value) => memory.set(key, String(value)),
      removeItem: (key) => memory.delete(key),
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, 'navigator', {
    value: { languages },
    configurable: true,
    writable: true,
  });
  return memory;
}

test('语言标签归一：繁体的四种写法与认不出', async () => {
  const core = await freshCore();
  const cases = [
    ['zh-Hans-CN', 'zh-Hans'],
    ['zh', 'zh-Hans'],
    ['zh_TW', 'zh-Hant'],
    ['zh-Hant-TW', 'zh-Hant'],
    ['zh-HK', 'zh-Hant'],
    ['zh-MO', 'zh-Hant'],
    ['en-GB', 'en'],
    ['ja', 'ja'],
    ['ko-KR', 'ko'],
    ['de-DE', 'de'],
    ['es-419', 'es'],
    ['fr-CA', 'fr'],
    ['pt-BR', 'pt'],
    ['ru-RU', 'ru'],
    ['tr-TR', 'tr'],
    ['it-IT', null],
    ['', null],
  ];
  for (const [tag, want] of cases) assert.equal(core.normalizeLocale(tag), want, `认错了：${tag}`);
});

test('默认跟着浏览器走，认不出落英文', async () => {
  const japanese = await freshCore();
  fakeBrowser({ languages: ['ja-JP', 'en-US'] });
  assert.equal(japanese.panelLanguage(), 'ja');

  const russian = await freshCore();
  fakeBrowser({ languages: ['it-IT'] });
  assert.equal(russian.panelLanguage(), 'en', '系统语言不是这些语言时该给英文');
});

test('手动选的那一门压过浏览器，并且写进 localStorage', async () => {
  const core = await freshCore();
  const memory = fakeBrowser({ languages: ['en-US'] });
  assert.equal(core.panelLanguagePreference(), 'system');

  let notified = 0;
  const off = core.subscribePanelLanguage(() => { notified += 1; });
  core.setPanelLanguagePreference('ko');

  assert.equal(core.panelLanguage(), 'ko', '选完没生效');
  assert.equal(core.panelLanguagePreference(), 'ko');
  assert.equal(memory.get(LANGUAGE_KEY), 'ko', '没有落盘，下次打开就忘了');
  assert.ok(notified >= 1, '没有通知订阅者，页面不会重绘');

  off();
  core.setPanelLanguagePreference('ja');
  assert.equal(notified, 1, '退订之后还在通知');
});

test('「跟随浏览器」会把盘上的键删掉，并回到浏览器那门', async () => {
  const core = await freshCore();
  const memory = fakeBrowser({ languages: ['ja-JP'], stored: 'en' });
  assert.equal(core.panelLanguage(), 'en', '盘上那条没压过浏览器');

  core.setPanelLanguagePreference('system');
  assert.equal(memory.has(LANGUAGE_KEY), false, '选回默认时应当把键删掉，否则下次又被它盖住');
  assert.equal(core.panelLanguagePreference(), 'system');
  assert.equal(core.panelLanguage(), 'ja');
});

test('盘上存的是认不出的值时，当作跟随浏览器', async () => {
  const core = await freshCore();
  fakeBrowser({ languages: ['ko-KR'], stored: 'klingon' });
  assert.equal(core.panelLanguagePreference(), 'system');
  assert.equal(core.panelLanguage(), 'ko');
});

test('右上角两颗按钮：同一处渲染，两个入口共用一份外壳', () => {
  const read = (...parts) => fs.readFileSync(path.join(SRC, ...parts), 'utf8');

  // 外壳：页面本体 + 那组按钮，并且**订阅了语言**（不订阅就换不动语言）。
  const shell = read('Shell.tsx');
  assert.match(shell, /<Root \/>/, '外壳里要渲染页面本体');
  // Star / 赞助两颗 2026-11-17 从全局悬浮挪进 Console 顶栏左侧（用户要求），
  // 外壳不再全局挂载。组件仍只有一份 `FloatingActions`，由 Console 的 header 渲染。
  assert.equal(/FloatingActions/.test(shell), false, '外壳不再挂那两颗，顶栏里有了');
  assert.equal(/<SponsorButton|<StarButton/.test(shell), false, '两颗不在外壳里摆坐标');
  const consoleSrc = read('Console.tsx');
  assert.match(consoleSrc, /<FloatingActions compact \/>/, 'Console 顶栏要渲染那排按钮');
  const actions = read('components', 'FloatingActions.tsx');
  assert.match(actions, /<SponsorButton[^>]*>\s*<DownloadAppButton|SponsorButton[\s\S]{0,120}DownloadAppButton/, '下载 APP 紧跟在赞助右边');
  // 2026-11-24 需求变更：配置已铺在首页，顶栏那颗「网络配置」按钮多余、撤掉。
  assert.doesNotMatch(consoleSrc, /extraActions=\{[\s\S]{0,200}panel\.pairing\.openConfig/, '顶栏不再摆网络配置按钮');
  assert.doesNotMatch(consoleSrc, /panel\.pairing\.checkNetwork|SelfCheckDialog/, '检查网络按钮与弹窗入口已撤');
  // 2026-11-26 需求变更：外壳那组按钮的条件写死成永不渲染，连着它用的两档版日夜按钮一起清掉；
  // 语言与日夜由各页顶栏自己挂。
  assert.doesNotMatch(shell, /TopRightActions/, '外壳不再挂永不渲染的按钮组');
  assert.match(shell, /usePanelLanguage\(\)/, '外壳必须订阅语言状态，否则切语言整页不重绘');

  // 两个入口都只渲染外壳，谁也不许自己再挂一颗（那就成了两处坐标）。
  for (const entry of [['main.tsx'], ['demo', 'main.tsx']]) {
    const text = read(...entry);
    assert.match(text, /from '\.{1,2}\/Shell\.tsx'/, `${entry.join('/')} 应当从 Shell 进来`);
    assert.match(text, /<Shell \/>/, `${entry.join('/')} 应当渲染 Shell`);
    assert.equal((text.match(/<ThemeToggle|<LanguageMenu|<StarButton/g) ?? []).length, 0,
      `${entry.join('/')} 里别再单独挂按钮，按钮归各页顶栏`);
  }

  // 2026-11-26 需求变更：两档版日夜按钮（ThemeToggle）的唯一入口已经永不渲染，连按钮组一起撤掉；
  // 三页各挂一份三档版，功能不变。守卫钉住「只剩一份实现」，别再把旧的那份加回来。
  const toggle = read('components', 'ThemeToggle.tsx');
  assert.doesNotMatch(toggle, /export function ThemeToggle\(/, '两档版日夜按钮已撤，别再回来');
  assert.match(toggle, /export function ConsoleThemeToggle\(/, '三档版日夜按钮是现在唯一的实现');
  // 2026-11-26 需求变更：用户要求顶栏那三颗（重启 / 检查更新 / 收件箱）从前端撤掉，
  // 功能逻辑与接口不动——Console 不再给更新卡落脚点，更新卡那份按钮代码留着。
  assert.doesNotMatch(consoleSrc, /setUpdateActionsSlot/, '顶栏不再给更新按钮留落脚点');
  const update = read('components', 'UpdateCard.tsx');
  assert.match(update, /createPortal\(/, '更新按钮借 portal 画到顶栏，逻辑仍归更新卡');
  assert.match(update, /size="icon-md"/, '顶栏那两颗是图标按钮');
  for (const file of ['ThemeToggle.tsx', 'LanguageMenu.tsx']) {
    assert.doesNotMatch(read('components', file), /fixed /, `${file} 不许自己钉坐标，按钮归各页顶栏`);
  }

  // 语言清单只能来自 PANEL_LANGUAGES：手写一份等于第二处真源。
  const menu = read('components', 'LanguageMenu.tsx');
  assert.match(menu, /PANEL_LANGUAGES\.map/, '语言清单必须来自 PANEL_LANGUAGES');
  assert.match(menu, /LANGUAGE_LABELS\[/, '语言自称必须来自 LANGUAGE_LABELS');
  assert.match(menu, /setPanelLanguagePreference/, '选了要落到偏好上');
});

test('公告弹窗只对简体中文打开', () => {
  const read = (...parts) => fs.readFileSync(path.join(SRC, ...parts), 'utf8');

  // 2026-12-07 需求：那扇进门须知讲的是国内网络环境（自己解决连通、没有官方线路），
  // 别的语言用户没有这个前提，整扇都不开。退化起来没有任何报错——界面照样能开，
  // 只是又对全世界弹一次——所以把「订阅语言 + 非简体即不渲染」钉在源码上。
  const dialog = read('components', 'NoticeDialog.tsx');
  assert.match(dialog, /usePanelLanguage\(\)/, '要订阅面板语言，换语言时当场跟着收起来');
  const gate = dialog.match(/if \(language !== 'zh-Hans'\)\s*return null/);
  assert.ok(gate, '非简体中文必须整扇不开（return null），不是只藏一段');
  assert.ok(gate.index < dialog.indexOf('<Dialog'), '这道判断要在渲染之前，别先画出来再藏');
});
