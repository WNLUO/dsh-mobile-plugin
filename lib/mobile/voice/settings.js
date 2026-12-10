// 2026-12-11：加第二格默认 defaultBatch（语音消息模式用；空串 = 跟随 default），老文件读到缺这格按空串。
// 2026-11-28：语音 provider 选择、各家配置与每日用量的电脑侧落盘（密钥只在这里）。
'use strict';

/**
 * 语音网关的配置存储：**只在电脑侧**。
 *
 * 落点跟插件其它本机偏好一致：`<DSH_HOME>/storages/mobile-plugin/voice-settings.json`，
 * 权限 0600、写临时文件再 rename（与 `relay.json` / 过程播报同一个写法）。手机永远拿不到
 * 这里的原文：能力接口只回 provider 名单，面板配置接口对 secret 字段只回 `set: true/false`。
 *
 * 为什么单独一份、不塞进 `relay.json`：那份是「远程连接」的状态机，有严格的 schema 与
 * 一小撮会重配隧道的订阅者；语音配置写进去等于让每次填个 key 都触发隧道重配，还会让
 * 两个功能共用一条写路径互相牵连。
 *
 * 文件形状（v1，往后只许加字段、不许改含义）：
 *
 * ```json
 * {
 *   "version": 1,
 *   "enabled": true,
 *   "default": "host",
 *   "defaultBatch": "",
 *   "providers": { "volc": { "apiKey": "…" } },
 *   "usage": { "day": "2026-11-28", "seconds": 0, "requests": 0 }
 * }
 * ```
 *
 * `default` 是「实时听写」那一档（老 App 只读它，语义一个字都不许变）；`defaultBatch` 是
 * 「语音消息」那一档，空串表示跟随 `default`。两个模式能选的 provider 不同（语音消息没有
 * 降级路径，必须有一条能整段识别），所以默认项也分成两格。
 */

const fs = require('node:fs');
const path = require('node:path');

const { dshHome } = require('../../shared/paths.js');

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const SETTINGS_VERSION = 1;
/** 每日额度：按音频秒数算，另加一条请求数上限（防小段请求刷爆上游次数）。可用环境变量调。 */
const DEFAULT_DAILY_SECONDS = Number(process.env.DSH_MOBILE_VOICE_DAILY_SECONDS) || 3600;
const DEFAULT_DAILY_REQUESTS = Number(process.env.DSH_MOBILE_VOICE_DAILY_REQUESTS) || 500;
/** 单个配置值的长度上限：key / endpoint 都远小于它，挡的是往配置里灌正文。 */
const MAX_CONFIG_VALUE_CHARS = 4096;

function defaultFile() {
  return path.join(dshHome(), 'storages', 'mobile-plugin', 'voice-settings.json');
}

/** 本地日期键（按用户所在时区算一天，跨天清零）。 */
function dayKey(now) {
  const date = now instanceof Date ? now : new Date();
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/** provider id 的合法形状：与 `voice-provider.js` 的 `PROVIDER_ID_PATTERN` 同一口径。 */
const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/** 缺省状态：默认 `host`（宿主装了语音包就零配置可用），开关开，用量清零。 */
function defaultState() {
  return {
    version: SETTINGS_VERSION,
    enabled: true,
    default: 'host',
    // 空串 = 语音消息跟随 `default`（老配置与老 App 都落在这条路上）。
    defaultBatch: '',
    providers: {},
    usage: { day: '', seconds: 0, requests: 0 },
  };
}

/** 把盘上读到的任意形状收敛成可用状态；脏值就地丢弃，不报错（与 relay.json 同口径）。 */
function normalizeState(raw, now) {
  const base = defaultState();
  if (!isPlainObject(raw)) return base;
  if (typeof raw.enabled === 'boolean') base.enabled = raw.enabled;
  if (typeof raw.default === 'string' && raw.default.trim()) base.default = raw.default.trim();
  // 第二格默认：只收合法 id 形状；缺这一格（老文件）、脏值、超长都按空串处理（= 跟随 default）。
  if (typeof raw.defaultBatch === 'string' && raw.defaultBatch.trim()) {
    const batch = raw.defaultBatch.trim();
    if (PROVIDER_ID_PATTERN.test(batch)) base.defaultBatch = batch;
  }
  if (isPlainObject(raw.providers)) {
    for (const [id, config] of Object.entries(raw.providers)) {
      // id 的合法性由 settings 调用方（面板）保证；这里只收对象形状，避免脏文件把后续读取带崩。
      if (!/^[a-z][a-z0-9-]{0,31}$/.test(id) || !isPlainObject(config)) continue;
      const clean = {};
      for (const [key, value] of Object.entries(config)) {
        if (typeof value === 'string') clean[key] = value.slice(0, MAX_CONFIG_VALUE_CHARS);
        else if (typeof value === 'number' && Number.isFinite(value)) clean[key] = value;
        else if (typeof value === 'boolean') clean[key] = value;
      }
      base.providers[id] = clean;
    }
  }
  const usage = isPlainObject(raw.usage) ? raw.usage : null;
  const today = dayKey(now);
  if (usage && usage.day === today) {
    base.usage = {
      day: today,
      seconds: Number.isFinite(usage.seconds) && usage.seconds > 0 ? Math.floor(usage.seconds) : 0,
      requests: Number.isFinite(usage.requests) && usage.requests > 0 ? Math.floor(usage.requests) : 0,
    };
  } else {
    base.usage = { day: today, seconds: 0, requests: 0 };
  }
  return base;
}

/**
 * 建一个配置存储。
 *
 * @param {{ file?: string, now?: () => Date }} [options] `file` 只给测试指到临时目录；
 *   `now` 让「跨天」可在测试里构造。
 */
function createVoiceSettingsStore(options = {}) {
  const file = typeof options.file === 'string' && options.file ? options.file : defaultFile();
  const now = typeof options.now === 'function' ? options.now : () => new Date();
  let cached = null;

  /** 读状态。每次调用会顺带做跨天清零（用量过了零点就归零，但**不写盘**）。 */
  function read() {
    if (!cached) {
      let raw = null;
      try {
        raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch { /* 没文件 / 读坏都从缺省开始，用户第一次打开面板不该看到报错 */ }
      cached = normalizeState(raw, now());
    }
    // 跨天：用量归零但不落盘 —— 落盘要等真的用了一次，别让「只是打开面板」写一次盘。
    const today = dayKey(now());
    if (cached.usage.day !== today) cached.usage = { day: today, seconds: 0, requests: 0 };
    return cached;
  }

  /** 落盘：0600（里面有 key），先写 tmp 再 rename，避免半截文件。 */
  function save() {
    const state = read();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  return {
    file,
    /** 完整状态（内部用，含密钥；**不要**把它直接交给面板 / 手机）。 */
    read,
    enabled() {
      return read().enabled === true;
    },
    /** 总开关：关掉后两个入口都回 `voice-disabled`。 */
    setEnabled(enabled) {
      read().enabled = enabled === true;
      save();
      return read().enabled;
    },
    defaultProvider() {
      return read().default;
    },
    setDefault(id) {
      read().default = typeof id === 'string' ? id.trim().slice(0, 64) : '';
      save();
      return read().default;
    },
    /**
     * 语音消息那一档配置的 provider（**可能是空串**，表示跟随 `default`）。
     *
     * 这里只管「用户上次选了哪家」，不管它现在可不可用、能不能整段——那两件事由注册表按
     * 实时状态算（见 `registry.defaultId('note')`），和 `default` 的分工一模一样。
     */
    defaultBatchProvider() {
      return read().defaultBatch;
    },
    setDefaultBatch(id) {
      const next = typeof id === 'string' ? id.trim().slice(0, 64) : '';
      read().defaultBatch = PROVIDER_ID_PATTERN.test(next) ? next : '';
      save();
      return read().defaultBatch;
    },
    /** 某家 provider 的配置（含密钥，只给适配器 / 面板回显逻辑用，别原样回包）。 */
    configFor(id) {
      if (typeof id !== 'string' || !id) return {};
      const config = read().providers[id];
      return isPlainObject(config) ? config : {};
    },
    /** 合并写入某家的配置；值是 `undefined` 表示不动，空串表示清掉该字段。 */
    setConfig(id, patch) {
      if (typeof id !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(id)) return {};
      const state = read();
      const next = { ...(isPlainObject(state.providers[id]) ? state.providers[id] : {}) };
      for (const [key, value] of Object.entries(isPlainObject(patch) ? patch : {})) {
        if (value === undefined) continue;
        if (value === '') { delete next[key]; continue; }
        if (typeof value === 'string') next[key] = value.slice(0, MAX_CONFIG_VALUE_CHARS);
        else if (typeof value === 'number' && Number.isFinite(value)) next[key] = value;
        else if (typeof value === 'boolean') next[key] = value;
      }
      state.providers[id] = next;
      save();
      return next;
    },
    usage() {
      return { ...read().usage };
    },
    limits() {
      return {
        dailySeconds: DEFAULT_DAILY_SECONDS,
        dailyRequests: DEFAULT_DAILY_REQUESTS,
      };
    },
    /**
     * 记一次成功识别。
     *
     * 只记成功的那一次：失败的请求不该吃掉用户额度（上游失败还扣钱是第二重伤害）。
     * 写盘失败不抛：记录用量失败不该让一次已经成功的识别变成报错。
     */
    noteUsage({ seconds = 0, requests = 1 } = {}) {
      const state = read();
      state.usage.seconds += Math.max(0, Math.floor(Number(seconds) || 0));
      state.usage.requests += Math.max(0, Math.floor(Number(requests) || 0));
      try { save(); } catch { /* 用量记账失败不影响识别结果 */ }
      return { ...state.usage };
    },
  };
}

module.exports = {
  createVoiceSettingsStore,
  defaultFile,
  dayKey,
  defaultState,
  normalizeState,
  DEFAULT_DAILY_SECONDS,
  DEFAULT_DAILY_REQUESTS,
};
