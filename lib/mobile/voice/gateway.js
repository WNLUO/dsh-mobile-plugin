// 2026-12-11：默认项按模式分（实时听写 / 语音消息）——选路、限额、能力表与面板都带上模式；
//   能力表与面板多回 `defaultBatch` / `limitsBatch`，`default` 与 `limits` 语义不变。
// 2026-11-29：把自动学到的词库（热词 + 听错→改对）叠进 hints，见 lexicon-store.js。
// 2026-11-28：语音网关编排——能力表、整段识别、流式会话（含批量 provider 的降级）、限额与错误映射。
// 2026-11-28：只读能力条目（端侧）只显示、不可选；选择路径明确拒绝，不把它当远端 provider。
// 2026-11-28：能力表新增 `features.streamE2ee`，声明流式帧支持逐帧加密（见 `frames.js`）。
'use strict';

/**
 * 语音网关：手机只跟它说话，它负责挑 provider、判限额、映射错误、挂语言 / 词库 / 后处理。
 *
 * 三件事按契约分开：
 *  1. `capabilities()`：唯一让 App 做分支的依据。provider 不支持流式也照旧出现在表里，
 *     `/stream` 仍然可用 —— 网关内部攒整段、只发 final，App 按「没有部分结果」自然降级。
 *  2. `transcribe()`：整段入口。body 是 WAV 字节，这里校验格式 / 时长 / 大小 / 配额，
 *     再交给适配器。适配器抛出的码优先，裸错统一收成 `voice-failed`。
 *  3. `openStream()`：一条流式会话。**会话对象归连接所有**，不挂模块级单例；断开就 cancel。
 *
 * 语言 / 词库 / 后处理由语言组负责，可能还没落地：这里用可选加载，缺了就整段跳过，
 * 绝不因为某个可选模块不在就让识别失败。
 */

const path = require('node:path');

const protocol = require('./protocol.js');
const { PROVIDER_STATUS, providerConfigView } = require('./voice-provider.js');
const { MODE_LIVE, MODE_NOTE, canTranscribeBatch } = require('./providers/registry.js');

const { VOICE_ERRORS, voiceError, httpStatusOf, buildWav, parseWav, errorPayload, DEFAULT_MAX_SECONDS, DEFAULT_MAX_BYTES } = protocol;

/**
 * 可选模块加载器。
 *
 * 只加载「存在才用」的三个模块（`lang.js` / `lexicon.js` / `postprocess.js`）。它们属于语言组，
 * 与网关并行开发，任何时刻都可能还不存在；这里缓存**成功**结果，缺失时每次重试一次
 * require（Node 的 require 失败很便宜，且文件落地后下一次请求就能用上，不用等插件重载）。
 */
const optionalCache = new Map();
function optionalModule(relative) {
  const key = relative;
  if (optionalCache.has(key)) return optionalCache.get(key);
  try {
    const mod = require(path.join(__dirname, relative));
    if (mod && typeof mod === 'object') { optionalCache.set(key, mod); return mod; }
  } catch { /* 还没落地 / 形状不对：跳过 */ }
  return null;
}

/**
 * 网关的硬上限（安全阀，不是产品默认）：只挡「某家声明一个荒唐的数字」。
 * 单次真正能用多少由 **provider 自己的 maxSeconds / maxBytes** 决定（官方云端是 120 秒 /
 * 8 MiB，写在 host 适配器里；各家云厂商各有自己的边界），这里只是总闸。
 */
const GLOBAL_MAX_SECONDS = 600;
const GLOBAL_MAX_BYTES = 25 * 1024 * 1024;
/** 单次调用上游的超时：官方云端 ASR 就是 30 秒，适配器都不做重试（弱网重连归 App / 网关）。 */
const DEFAULT_TRANSCRIBE_TIMEOUT_MS = 30_000;
/** 每个 provider 每分钟最多几次请求。默认宽松，挡的是失控客户端不是正常用户。 */
const RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_RATE_LIMIT_PER_MINUTE = Number(process.env.DSH_MOBILE_VOICE_RPM) || 30;

/**
 * 一次识别的实际上限：取 provider 自己的上限与全局上限的较小者。
 * （比如 tencent 一句话识别 60 秒，就在 120 秒的全局口径内再收一次。）
 */
function limitsOf(provider) {
  return {
    maxSeconds: Math.min(
      Number.isFinite(provider && provider.maxSeconds) ? provider.maxSeconds : GLOBAL_MAX_SECONDS,
      GLOBAL_MAX_SECONDS,
    ),
    maxBytes: Math.min(
      Number.isFinite(provider && provider.maxBytes) ? provider.maxBytes : GLOBAL_MAX_BYTES,
      GLOBAL_MAX_BYTES,
    ),
  };
}

/** 把上游抛出的错误收敛成契约错误码；裸错一律 `voice-failed`，不把内部细节回给手机。 */
function normalizeProviderError(error, name) {
  if (error && error.cancelled === true) {
    const cancelled = voiceError(VOICE_ERRORS.FAILED, '识别已取消');
    cancelled.cancelled = true;
    return cancelled;
  }
  const code = error && typeof error.code === 'string' && protocol.VOICE_ERROR_HTTP[error.code]
    ? error.code
    : VOICE_ERRORS.FAILED;
  const message = error && typeof error.message === 'string' && error.message
    ? error.message
    : `${name || '语音服务'}识别失败`;
  return voiceError(code, message);
}

/**
 * 建网关。
 *
 * @param {object} options
 * @param {object} options.registry provider 注册表（见 providers/registry.js）
 * @param {object} options.store 配置存储（见 settings.js）
 * @param {() => Date} [options.now]
 * @param {(msg: string, ...rest: any[]) => void} [options.log]
 * @param {object} [options.lang] / [options.lexicon] / [options.postprocess] 显式注入（测试用）
 * @param {object} [options.registry]
 */
function createVoiceGateway(options = {}) {
  const registry = options.registry;
  const store = options.store;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const now = typeof options.now === 'function' ? options.now : () => new Date();
  const transcribeTimeoutMs = Number.isFinite(options.transcribeTimeoutMs) && options.transcribeTimeoutMs > 0
    ? options.transcribeTimeoutMs
    : DEFAULT_TRANSCRIBE_TIMEOUT_MS;
  const rateLimitPerMinute = Number.isFinite(options.rateLimitPerMinute) && options.rateLimitPerMinute > 0
    ? options.rateLimitPerMinute
    : DEFAULT_RATE_LIMIT_PER_MINUTE;
  /** providerId → 最近一分钟的请求时刻。进程内状态，插件重载即清（不需要落盘）。 */
  const rateBuckets = new Map();

  const langModule = options.lang !== undefined ? options.lang : optionalModule('lang.js');
  const lexiconModule = options.lexicon !== undefined ? options.lexicon : optionalModule('lexicon.js');
  const postprocessModule = options.postprocess !== undefined ? options.postprocess : optionalModule('postprocess.js');
  // 自动学习到的词库（电脑侧落盘，单例）。缺模块时按没有学过的词处理，识别照常。
  const lexiconStoreModule = options.lexiconStore !== undefined ? null : optionalModule('lexicon-store.js');
  const learnedStore = options.lexiconStore !== undefined
    ? options.lexiconStore
    : (lexiconStoreModule && typeof lexiconStoreModule.lexiconStore === 'function' ? lexiconStoreModule.lexiconStore() : null);

  if (!registry || typeof registry.capabilities !== 'function') {
    throw new Error('语音网关需要 registry');
  }
  if (!store) throw new Error('语音网关需要配置存储');

  function moduleAvailable(module, names) {
    if (!module || typeof module !== 'object') return false;
    return names.every((name) => typeof module[name] === 'function');
  }

  const features = {
    // 标点与 ITN 都靠后处理模块；它不在时这两格为 false，App 不画对应选项。
    punctuation: moduleAvailable(postprocessModule, ['normalize']),
    itn: moduleAvailable(postprocessModule, ['normalize']),
    langDetect: moduleAvailable(langModule, ['detectLang']),
    // 声纹 / 说话人分离第三阶段才做，当前恒 false（契约允许）。
    diarization: false,
    // 流式帧能不能逐帧加密（`start.enc:"v2"`，字节口径见 `frames.js`）。App 只看这一格决定
    // 加不加密；恒 true —— 这一侧是网关自己的能力，与 provider 无关。
    streamE2ee: true,
  };

  function langView() {
    // 只读条目（端侧）的语种不进聚合：这一格是给「网关能接哪种语言」用的，端侧不由网关执行。
    const providers = registry.capabilities().filter((row) => row.status === PROVIDER_STATUS.AVAILABLE && row.selectable !== false);
    const available = [];
    for (const row of providers) {
      for (const code of row.languages || []) {
        if (code !== 'auto' && !available.includes(code)) available.push(code);
      }
    }
    return { auto: true, available };
  }

  /**
   * 当前限额 + 已用量：面板与 App 都读这一格，不在客户端写死数字。
   *
   * 单次上限取**当前模式下默认 provider** 的那一档：App 拿它决定最长录多久；给全局 600 秒会让
   * host（官方云端 120 秒）那一路录到一半被上游拒掉。一个可用 provider 都没有时才回全局闸。
   *
   * @param {'live'|'note'} [mode] 两个模式的默认项不同，上限也就可能不同（语音消息那档不会
   *   报出一家只支持流式的 provider 的上限）。
   */
  function limitsView(mode) {
    const daily = typeof store.limits === 'function' ? store.limits() : { dailySeconds: 0, dailyRequests: 0 };
    const usage = typeof store.usage === 'function' ? store.usage() : { seconds: 0, requests: 0 };
    const defaultId = mode === MODE_NOTE ? registry.defaultId(MODE_NOTE) : registry.defaultId(MODE_LIVE);
    const provider = defaultId ? registry.get(defaultId) : null;
    const active = provider && registry.statusOf(provider.id) === PROVIDER_STATUS.AVAILABLE ? limitsOf(provider) : null;
    return {
      maxSeconds: active ? active.maxSeconds : GLOBAL_MAX_SECONDS,
      maxBytes: active ? active.maxBytes : GLOBAL_MAX_BYTES,
      dailySecondsUsed: usage.seconds || 0,
      dailySecondsLimit: daily.dailySeconds || 0,
      dailyRequestsUsed: usage.requests || 0,
      dailyRequestsLimit: daily.dailyRequests || 0,
      // 每分钟请求数上限：挡「一句话拆几十段猛刷」把上游次数打爆，与每日额度是两把闸。
      requestsPerMinute: rateLimitPerMinute,
    };
  }

  /**
   * 语音消息（整段录音）那一档的默认项。
   *
   * 口径与 `default` 一致：一家可用的都没有时给 `null`（App 据此不画语音消息入口）；有服务
   * 可用、但没有一家能整段识别时也是 `null` —— 这时**不能**回退成 `default`，那家很可能只
   * 支持流式，语音消息打过去只会报「不支持整段识别」。
   *
   * 两边指向同一家时回**空串**：契约 §8.4 里空串的含义就是「跟随 default」，App 少一个分支。
   */
  function defaultBatchView() {
    if (registry.availableIds().length === 0) return null;
    const note = registry.defaultId(MODE_NOTE);
    if (!note) return null;
    return note === registry.defaultId(MODE_LIVE) ? '' : note;
  }

  /**
   * 能力表。形状严格按契约，另加 lead 要求的一格 `limits`（单次上限 + 每日已用 / 上限）。
   * `providers` 里每一行都带 `status`；不可用的 provider 不进可用项（App 只认 available）。
   */
  function capabilities() {
    return {
      ok: true,
      enabled: store.enabled() === true,
      providers: registry.capabilities(),
      // 一家都可用时 `default` 为 null：App 据此不画语音按钮，而不是画一个点了就 503 的按钮。
      default: registry.availableIds().length > 0 ? (registry.defaultId(MODE_LIVE) || null) : null,
      // 语音消息那一档（`''` = 跟随 `default`，`null` = 这一档没有可用服务）。
      defaultBatch: defaultBatchView(),
      features,
      lang: { auto: true, available: langView().available },
      limits: limitsView(MODE_LIVE),
      // 跟 `defaultBatch` 配套：录音最长能录多久取决于语音消息那档的 provider，不代表实时那档。
      limitsBatch: limitsView(MODE_NOTE),
    };
  }

  /** 配额检查：超了回 `voice-quota`（429）。 */
  function ensureQuota() {
    const limits = limitsView();
    if (limits.dailySecondsLimit > 0 && limits.dailySecondsUsed >= limits.dailySecondsLimit) {
      throw voiceError(VOICE_ERRORS.QUOTA, '今天的语音识别时长已用完');
    }
    if (limits.dailyRequestsLimit > 0 && limits.dailyRequestsUsed >= limits.dailyRequestsLimit) {
      throw voiceError(VOICE_ERRORS.QUOTA, '今天的语音识别次数已用完');
    }
  }

  /**
   * 每分钟请求数限流（按 provider 分开算）。
   *
   * 只有**真正要打上游**的调用才走它：被配额 / 参数挡下的请求不算一次。
   */
  function ensureRateLimit(providerId) {
    if (rateLimitPerMinute <= 0) return;
    const nowMs = now().getTime();
    const hits = (rateBuckets.get(providerId) || []).filter((at) => nowMs - at < RATE_LIMIT_WINDOW_MS);
    if (hits.length >= rateLimitPerMinute) {
      rateBuckets.set(providerId, hits);
      throw voiceError(VOICE_ERRORS.RATE_LIMITED, '语音识别请求太频繁，请稍后再试');
    }
    hits.push(nowMs);
    rateBuckets.set(providerId, hits);
  }

  /**
   * 带超时地调一次上游。
   *
   * 适配器内部不重试（各家的口径），但**必须有上限**：弱网下上游不返回时，不设超时等于把
   * 手机的等待和网关的并发槽一起占住。超时后通知适配器取消（signal），错误收成
   * `voice-timeout`（502），与契约一致。
   */
  async function callProvider(provider, { config, audio, hints, signal }) {
    const controller = new AbortController();
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        try { controller.abort(); } catch { /* ignore */ }
        reject(voiceError(VOICE_ERRORS.TIMEOUT, `${provider.name}识别超时`));
      }, transcribeTimeoutMs);
      timer.unref?.();
    });
    // 适配器可能不认 signal：光 abort 不够，必须让「等太久了」这条自己先把 Promise 判负。
    const running = Promise.resolve().then(() => provider.transcribe({
      config,
      audio,
      hints,
      signal: controller.signal,
      log,
    }));
    // 输了竞速之后 running 仍可能再抛（上游迟到的失败）：吞掉，别变成未处理拒绝。
    running.catch(() => {});
    const onAbort = () => { try { controller.abort(); } catch { /* ignore */ } };
    if (signal && typeof signal.addEventListener === 'function') {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      return await Promise.race([running, timeout]);
    } finally {
      clearTimeout(timer);
      if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
    }
  }

  /**
   * 选 provider：显式指定的必须存在且可用；没指定就用当前模式的默认。
   *
   * 「不静默换家」（契约 §5.2）：手机指定了某家而它不可用时直接报错，不要偷偷改用别家 ——
   * 用户以为在用自己的 key，其实在花官方额度，这种账没人算得清。
   *
   * @param {string} [providerId] 调用方显式点名的 id
   * @param {'live'|'note'} [mode] 缺省（live）= 实时听写，沿用原来的默认项；`note` = 语音消息，
   *   默认项落到能整段识别的那家（见 `registry.defaultId`）。
   */
  function resolveProvider(providerId, mode) {
    const wanted = typeof providerId === 'string' ? providerId.trim() : '';
    const id = wanted || registry.defaultId(mode === MODE_NOTE ? MODE_NOTE : MODE_LIVE);
    if (!id) throw voiceError(VOICE_ERRORS.PROVIDER_MISSING, '还没有可用的语音识别服务');
    const provider = registry.get(id);
    if (!provider) throw voiceError(VOICE_ERRORS.PROVIDER_MISSING, `没有叫 ${id} 的语音服务`);
    // 端侧识别在手机上跑：能力表里有一行只是为了显示，不能把它当远端 provider「调用」。
    // 「不静默换家」同样适用：显式点名它就直接报错，不偷偷改去别家。
    if (provider.capabilityOnly === true) {
      throw voiceError(VOICE_ERRORS.PROVIDER_UNAVAILABLE, `${provider.name}只能在手机本地执行，电脑侧不能调用`);
    }
    const status = registry.statusOf(id);
    if (status === PROVIDER_STATUS.UNCONFIGURED) {
      throw voiceError(VOICE_ERRORS.PROVIDER_UNAVAILABLE, `${provider.name}还没配置好`);
    }
    if (status !== PROVIDER_STATUS.AVAILABLE) {
      throw voiceError(VOICE_ERRORS.PROVIDER_UNAVAILABLE, `${provider.name}现在不可用`);
    }
    return provider;
  }

  /**
   * 语言码归一：按**目标 provider 自己**的 `languages` 折算。
   *
   * 不能用能力表聚合出来的并集：那是给面板渲染用的，聚合后的 `auto` 塞给只认具体语种的
   * 适配器（如 Azure 短音频接口）会被明确拒掉。`lang.pickProviderLang` 支持传单个 provider
   * 对象，这里就传它，不另写一套折算表。
   */
  function pickLang(provider, requested) {
    const wanted = typeof requested === 'string' && requested.trim() ? requested.trim() : 'auto';
    if (langModule && typeof langModule.pickProviderLang === 'function') {
      try {
        return langModule.pickProviderLang(provider, wanted);
      } catch { /* 语言模块自己炸了不该挡住识别，走下面的朴素判定 */ }
    }
    if (wanted === 'auto') return 'auto';
    const languages = Array.isArray(provider.languages) ? provider.languages : [];
    return languages.includes(wanted) ? wanted : 'auto';
  }

  /** 工作区词库的进程内缓存：cwd → { at, value }。按短 TTL 失效，别每句都扫一次盘。 */
  const lexiconCache = new Map();
  const LEXICON_TTL_MS = 60_000;
  const LEXICON_CACHE_MAX = 32;

  /**
   * 取工作区词库（带缓存）。
   *
   * 词库的工作区那一层要枚举目录、读几个文件头，**每句都现场扫太贵**（一次听写可能十几句）。
   * 按 cwd 缓存 60 秒：同一目录里连续说话共用一份；换目录 / 过了 TTL 自然重扫。缓存只存
   * 「工作区术语」这一层 —— 用户改错映射与会话上下文是每句都可能变的，走下面那份即时生成。
   */
  function workspaceLexicon(cwd) {
    if (typeof cwd !== 'string' || !cwd) return null;
    const nowMs = now().getTime();
    const hit = lexiconCache.get(cwd);
    if (hit && nowMs - hit.at < LEXICON_TTL_MS) return hit.value;
    let value = null;
    try {
      value = lexiconModule.buildLexicon({ cwd }) || null;
    } catch { /* 词库生成失败不影响识别 */ }
    if (lexiconCache.size >= LEXICON_CACHE_MAX) {
      // 简单按插入顺序淘汰最老的一条：cwd 数量本来就少，不值得为它做 LRU。
      const oldest = lexiconCache.keys().next().value;
      if (oldest !== undefined) lexiconCache.delete(oldest);
    }
    lexiconCache.set(cwd, { at: nowMs, value });
    return value;
  }

  /** 合并两层词库：去重（大小写不敏感）后限长。 */
  function mergeHotwords(...lists) {
    const out = [];
    const seen = new Set();
    for (const list of lists) {
      if (!Array.isArray(list)) continue;
      for (const word of list) {
        if (typeof word !== 'string' || !word.trim()) continue;
        const key = word.trim().toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(word.trim());
        if (out.length >= 200) return out;
      }
    }
    return out;
  }

  /**
   * 词库：调用方给了生成素材（cwd / 会话消息 / 用户词）才生成；缺模块就原样返回。
   *
   * 返回的 `corrections` 是「听错 → 改对」的精确映射，会原样传给后处理 —— 少了它只能退回
   * 近音纠错，用户自己改过的词下次还会错（语言组的口径，见 `lexicon.buildLexicon`）。
   */
  function buildHints(provider, input) {
    const source = input && typeof input === 'object' ? input : {};
    const hints = {
      lang: pickLang(provider, source.lang),
      hotwords: Array.isArray(source.hotwords) ? source.hotwords.filter((word) => typeof word === 'string').slice(0, 200) : [],
      context: typeof source.context === 'string' ? source.context.slice(0, 4000) : '',
      corrections: [],
      userDict: source.userDict,
    };
    if (!lexiconModule || typeof lexiconModule.buildLexicon !== 'function' || !(source.cwd || source.userDict || source.sessionMessages)) {
      return hints;
    }
    const workspaceLexiconOf = workspaceLexicon(source.cwd);
    let dynamic = null;
    try {
      // 只带会变的那两层：用户改错与会话最近几条消息，不碰磁盘。
      dynamic = lexiconModule.buildLexicon({ userDict: source.userDict, sessionMessages: source.sessionMessages }) || null;
    } catch { /* 词库生成失败不影响识别 */ }
    hints.hotwords = mergeHotwords(
      dynamic && dynamic.hotwords,
      workspaceLexiconOf && workspaceLexiconOf.hotwords,
      hints.hotwords,
    );
    const context = (workspaceLexiconOf && workspaceLexiconOf.context) || (dynamic && dynamic.context) || hints.context;
    if (typeof context === 'string' && context) hints.context = context.slice(0, 4000);
    if (dynamic && Array.isArray(dynamic.corrections)) hints.corrections = dynamic.corrections.slice(0, 200);
    if (!hints.corrections.length && workspaceLexiconOf && Array.isArray(workspaceLexiconOf.corrections)) {
      hints.corrections = workspaceLexiconOf.corrections.slice(0, 200);
    }
    return hints;
  }

  /**
   * 在 `buildHints` 之上叠一层「自动学到的词库」：热词并进 hints，听错→改对映射并进
   * corrections（按 heard 去重，已有优先）。没学过东西时原样返回，与没有这层完全一致。
   */
  function mergeLearnedHints(provider, input) {
    const hints = buildHints(provider, input);
    const learned = learnedStore && typeof learnedStore.snapshot === 'function' ? learnedStore.snapshot() : null;
    if (!learned) return hints;
    if (Array.isArray(learned.hotwords) && learned.hotwords.length) {
      hints.hotwords = mergeHotwords(learned.hotwords, hints.hotwords);
    }
    if (Array.isArray(learned.corrections) && learned.corrections.length) {
      const merged = Array.isArray(hints.corrections) ? hints.corrections.slice() : [];
      const seen = new Set(merged.map((pair) => String(pair && pair.heard || '').toLowerCase()));
      for (const pair of learned.corrections) {
        if (!pair || typeof pair.heard !== 'string' || typeof pair.corrected !== 'string') continue;
        const key = pair.heard.toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        merged.push({ heard: pair.heard, corrected: pair.corrected });
      }
      if (merged.length) hints.corrections = merged.slice(0, 200);
    }
    return hints;
  }

  /** 后处理：有模块才跑；它抛错就用原文（定稿失败不该比没有后处理更糟）。 */
  function postprocess(raw, context) {
    const result = {
      text: typeof raw.text === 'string' ? raw.text : '',
      lang: raw.lang,
      corrected: false,
    };
    if (!postprocessModule || typeof postprocessModule.normalize !== 'function') return result;
    try {
      const normalized = postprocessModule.normalize(result.text, {
        lang: result.lang || context.hints.lang,
        hotwords: context.hints.hotwords,
        // 用户「听错 → 改对」的精确映射必须一起带上，否则只剩近音纠错（见 lexicon 文件头）。
        corrections: Array.isArray(context.hints.corrections) ? context.hints.corrections : [],
        userDict: context.hints.userDict,
        punctuation: true,
        itn: true,
        filler: true,
      });
      if (normalized && typeof normalized.text === 'string') {
        result.text = normalized.text;
        result.corrected = normalized.corrected === true;
        if (!result.lang && typeof normalized.lang === 'string' && normalized.lang) result.lang = normalized.lang;
      }
    } catch { /* 用原文 */ }
    return result;
  }

  /** 语言兜底：provider 没报语种、又有本地判断时补一格（官方云端只报 auto）。 */
  function detectLang(text, current) {
    if (current && current !== 'auto') return current;
    if (!langModule || typeof langModule.detectLang !== 'function') return current;
    try {
      const detected = langModule.detectLang(text);
      if (detected && typeof detected.lang === 'string' && detected.lang && detected.lang !== 'auto') return detected.lang;
      return current;
    } catch {
      return current;
    }
  }

  /**
   * 整段识别。
   *
   * @param {{ audio: Buffer, providerId?: string, mode?: 'live'|'note', lang?: string, hints?: object, signal?: AbortSignal }} request
   *   `mode` 缺省是实时听写：`/voice/transcribe` 那条老路（App 的整段兜底）照旧；语音消息那条
   *   入口传 `note`，默认项才会落到能整段识别的那家。
   * @returns {Promise<{ text: string, lang?: string, provider: string, durationMs: number, corrected: boolean }>}
   */
  async function transcribe(request) {
    if (store.enabled() !== true) throw voiceError(VOICE_ERRORS.DISABLED, '语音输入已关闭');
    if (!request || !Buffer.isBuffer(request.audio)) {
      throw voiceError(VOICE_ERRORS.INVALID_AUDIO, '需要 WAV 音频字节');
    }
    const provider = resolveProvider(request.providerId, request.mode === MODE_NOTE ? MODE_NOTE : MODE_LIVE);
    if (provider.batch !== true || typeof provider.transcribe !== 'function') {
      throw voiceError(VOICE_ERRORS.PROVIDER_UNAVAILABLE, `${provider.name}不支持整段识别`);
    }
    const limits = limitsOf(provider);
    if (request.audio.length > limits.maxBytes) {
      throw voiceError(VOICE_ERRORS.TOO_LARGE, `音频超过上限（${Math.floor(limits.maxBytes / 1024 / 1024)} MiB）`);
    }
    const parsed = parseWav(request.audio);
    if (!parsed.ok) throw voiceError(parsed.code, parsed.message);
    if (parsed.durationMs > limits.maxSeconds * 1000) {
      throw voiceError(VOICE_ERRORS.TOO_LONG, `音频超过上限（${limits.maxSeconds} 秒）`);
    }
    ensureQuota();
    // 流式降级那条路在 openStream 里已经记过一次限流，不要一句话算两次。
    if (request.skipRateLimit !== true) ensureRateLimit(provider.id);
    const hints = mergeLearnedHints(provider, { ...(request.hints || {}), lang: request.lang });
    const config = registry.configOf(provider.id);
    let raw;
    try {
      raw = await callProvider(provider, { config, audio: request.audio, hints, signal: request.signal });
    } catch (error) {
      throw normalizeProviderError(error, provider.name);
    }
    const processed = postprocess(raw, { hints });
    const lang = detectLang(processed.text, processed.lang);
    if (typeof store.noteUsage === 'function') store.noteUsage({ seconds: Math.round(parsed.durationMs / 1000), requests: 1 });
    return {
      text: processed.text,
      ...(lang ? { lang } : {}),
      provider: provider.id,
      durationMs: parsed.durationMs,
      corrected: processed.corrected === true,
    };
  }

  /**
   * 开一条流式会话。
   *
   * provider 支持流式 → 直接把 PCM 塞给适配器，`partial` / `final` 原样转发（final 再过一遍
   * 后处理与用量记账）。
   * provider 只支持整段（宿主官方两家就是这样）→ 网关内部把 PCM 攒起来，`finish()` 时
   * 包成 WAV 走一次 `transcribe`，只发 `final`。这是契约规定的降级，不是错误。
   *
   * @param {object} request
   * @param {string} [request.providerId]
   * @param {string} [request.lang]
   * @param {object} [request.hints]
   * @param {(info: {streaming: boolean, provider: string}) => void} request.onReady
   * @param {(text: string) => void} [request.onPartial]
   * @param {(result: object) => void} [request.onFinal]
   * @param {(error: object) => void} [request.onError]
   * @returns {object} 会话：`{ providerId, streaming, push(pcm, seq), finish(), cancel(), bytes }`
   */
  function openStream(request) {
    if (store.enabled() !== true) throw voiceError(VOICE_ERRORS.DISABLED, '语音输入已关闭');
    const provider = resolveProvider(request && request.providerId, MODE_LIVE);
    ensureRateLimit(provider.id);
    const hints = mergeLearnedHints(provider, { ...(request.hints || {}), lang: request.lang });
    const limits = limitsOf(provider);
    const config = registry.configOf(provider.id);
    const abort = new AbortController();
    let closed = false;
    let bytes = 0;
    let startedAt = now().getTime();
    const chunks = [];
    let adapter = null;

    const fail = (error) => {
      if (closed) return;
      closed = true;
      const normalized = normalizeProviderError(error, provider.name);
      try { request.onError?.(normalized); } catch { /* 回调抛错不该反噬连接 */ }
    };

    const finishBatch = async (seq) => {
      if (closed) return;
      try {
        const pcm = Buffer.concat(chunks);
        if (pcm.length === 0) throw voiceError(VOICE_ERRORS.INVALID_AUDIO, '没有收到音频');
        const wav = buildWav(pcm);
        const result = await transcribe({
          audio: wav,
          providerId: provider.id,
          lang: hints.lang,
          hints: { hotwords: hints.hotwords, context: hints.context, corrections: hints.corrections, userDict: hints.userDict },
          signal: abort.signal,
          skipRateLimit: true,
        });
        if (closed) return;
        closed = true;
        try { request.onFinal?.({ ...result, streaming: false }); } catch { /* ignore */ }
      } catch (error) {
        fail(error);
      }
    };

    if (provider.streaming === true && typeof provider.stream === 'function') {
      adapter = provider.stream({
        config,
        hints,
        signal: abort.signal,
        onPartial: (text) => {
          if (closed || typeof text !== 'string' || !text) return;
          try { request.onPartial?.(text); } catch { /* ignore */ }
        },
        onFinal: (text, info) => {
          if (closed) return;
          const raw = { text: typeof text === 'string' ? text : '', lang: info && typeof info.lang === 'string' ? info.lang : undefined };
          const processed = postprocess(raw, { hints });
          const lang = detectLang(processed.text, processed.lang);
          // 用量按真实收到的 PCM 算，不用墙上时钟：网络慢不等于用户说了那么久。
          const seconds = Math.round(bytes / protocol.BYTES_PER_SECOND);
          if (typeof store.noteUsage === 'function') store.noteUsage({ seconds: Math.max(0, seconds), requests: 1 });
          closed = true;
          try {
            request.onFinal?.({
              text: processed.text,
              ...(lang ? { lang } : {}),
              provider: provider.id,
              durationMs: Math.max(0, now().getTime() - startedAt),
              corrected: processed.corrected === true,
              streaming: true,
            });
          } catch { /* ignore */ }
        },
        onError: (error) => {
          // 取消是客户端主动的：网关层不把它当失败帧（WS 层自己会忽略）。
          if (error && error.cancelled === true) { closed = true; return; }
          fail(error);
        },
      });
    }

    try {
      request.onReady?.({ streaming: provider.streaming === true, provider: provider.id });
    } catch { /* ignore */ }

    return {
      providerId: provider.id,
      streaming: provider.streaming === true,
      limits,
      get bytes() { return bytes; },
      get startedAt() { return startedAt; },
      /**
       * 塞一包 PCM。超时长 / 超体积立刻报错并关会话（不然会一直收，手机那边看着像卡死）。
       */
      push(pcm, seq) {
        if (closed) return;
        const chunk = Buffer.isBuffer(pcm) ? pcm : Buffer.alloc(0);
        if (chunk.length === 0) return;
        bytes += chunk.length;
        if (bytes > limits.maxBytes) { fail(voiceError(VOICE_ERRORS.TOO_LARGE, '音频超过上限')); return; }
        if ((now().getTime() - startedAt) / 1000 > limits.maxSeconds) {
          fail(voiceError(VOICE_ERRORS.TOO_LONG, `音频超过上限（${limits.maxSeconds} 秒）`));
          return;
        }
        if (adapter && typeof adapter.push === 'function') {
          try {
            adapter.push(chunk, seq);
          } catch (error) {
            fail(error);
          }
          return;
        }
        chunks.push(chunk);
      },
      /** 结束：流式适配器走它自己的 finish，整段降级在这里现包 WAV 再识别。 */
      async finish() {
        if (closed) return;
        if (adapter && typeof adapter.finish === 'function') {
          try {
            await adapter.finish();
          } catch (error) {
            fail(error);
          }
          return;
        }
        await finishBatch();
      },
      /** 取消：先安静下来，再通知适配器收资源；之后任何回调都不再发。 */
      cancel() {
        if (closed) return;
        closed = true;
        try { abort.abort(); } catch { /* ignore */ }
        try { adapter?.cancel?.(); } catch { /* ignore */ }
      },
    };
  }

  /**
   * 面板用的总览：provider 列表（含配置字段与回显）+ 当前默认 + 限额用量。
   *
   * 这里会**带上每个 provider 的字段定义**；密钥只回 `set: true/false`（见 providerConfigView），
   * 面板据此画 secret 输入框。
   */
  function panelView() {
    const rows = registry.list().map((provider) => {
      const status = registry.statusOf(provider.id);
      const view = providerConfigView(provider, registry.configOf(provider.id));
      return {
        ...view,
        batch: provider.batch === true,
        streaming: provider.streaming === true,
        languages: Array.isArray(provider.languages) ? provider.languages.slice() : [],
        hotwords: provider.hotwords === true,
        maxSeconds: provider.maxSeconds,
        maxBytes: provider.maxBytes,
        status,
        // 只读条目（端侧）在面板里要标「仅手机本地」：不填配置、不选默认、不能删。
        ...(provider.capabilityOnly === true
          ? {
            capabilityOnly: true,
            selectable: false,
            localOnly: true,
            execution: typeof provider.execution === 'string' && provider.execution ? provider.execution : 'on-device',
            requiresKey: false,
            requiresHostConfig: false,
          }
          : {}),
      };
    });
    return {
      ok: true,
      enabled: store.enabled() === true,
      default: registry.defaultId(MODE_LIVE) || '',
      // 语音消息那档：`''` = 跟随 `default`，`null` = 这档没有可用服务（面板置灰并按这格提示）。
      defaultBatch: defaultBatchView(),
      providers: rows,
      features,
      limits: limitsView(MODE_LIVE),
      limitsBatch: limitsView(MODE_NOTE),
      usage: typeof store.usage === 'function' ? store.usage() : { seconds: 0, requests: 0 },
    };
  }

  return {
    capabilities,
    transcribe,
    openStream,
    panelView,
    resolveProvider,
    features,
    limitsView,
    // 面板写侧用（读侧走 panelView）。校验都收在这里，面板路由只搬结果。
    /**
     * 设某一模式的默认 provider。
     *
     * @param {string} id
     * @param {'live'|'note'} [mode] 缺省 `live`（老调用与老面板照旧只改实时那一档）
     */
    setDefault(id, mode) {
      const provider = registry.get(id);
      if (!provider) throw voiceError(VOICE_ERRORS.PROVIDER_MISSING, '没有这个语音服务');
      if (provider.capabilityOnly === true) {
        throw voiceError(VOICE_ERRORS.PROVIDER_UNAVAILABLE, `${provider.name}只能在手机本地执行，不能设为电脑侧默认`);
      }
      if (mode === MODE_NOTE) {
        // 语音消息没有整段→流式的降级路：一家的默认只对得起「现在能用」这四个字。
        if (!canTranscribeBatch(provider)) {
          throw voiceError(VOICE_ERRORS.PROVIDER_UNAVAILABLE, `${provider.name}不支持整段识别，不能设为语音消息的默认`);
        }
        return store.setDefaultBatch(provider.id);
      }
      return store.setDefault(provider.id);
    },
    setEnabled(enabled) {
      return store.setEnabled(enabled === true);
    },
    setProviderConfig(id, patch) {
      const provider = registry.get(id);
      if (!provider) throw voiceError(VOICE_ERRORS.PROVIDER_MISSING, '没有这个语音服务');
      const { pickConfig } = require('./voice-provider.js');
      return store.setConfig(provider.id, pickConfig(provider, patch));
    },
    store,
    registry,
    // 方便路由层直接转 HTTP 状态。
    httpStatusOf,
    errorPayload,
  };
}

module.exports = { createVoiceGateway, limitsOf, normalizeProviderError, optionalModule, GLOBAL_MAX_SECONDS, GLOBAL_MAX_BYTES };
