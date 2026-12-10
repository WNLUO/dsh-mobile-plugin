// 2026-12-11：默认项按模式分——实时听写（live）照旧，语音消息（note）只落到能整段的那家。
// 2026-11-29：端侧离线撤掉，只读 provider 目录清空（能力表 / 面板不再列本机离线）。
// 2026-11-28：语音 provider 注册表——扫描 cn/intl 适配器目录 + 内置 host，算出能力表与默认项。
// 2026-11-28：local/** 以只读能力条目进能力表（不进可用项 / 默认项 / 调用路径）。
'use strict';

/**
 * provider 注册表：**发现**（扫目录）、**校验**（丢掉不合格的）、**判状态**（已配置 / 可用）。
 *
 * 目录约定（`docs/voice-input-contract.md` §1）：
 *  - `providers/cn/**`：国内厂商，国内组负责；
 *  - `providers/intl/**`：国外厂商，国外组负责；
 *  - 加上内置的 `host`（委托宿主语音包）与 `local/**`（端侧模型）：后者是**只读条目**，
 *    只在能力表 / 面板里显示「手机上有这条能力」，不参与网关的 provider 选择。
 *
 * 为什么扫描目录而不是逐个 `require` 文件名：两组适配器是并行开发的，谁先落地、落地几个
 * 都不该让网关改代码；扫描 + 校验的组合能让「文件还没来」= 能力表里少一行，而不是启动就崩。
 * 扫描顺序按文件名字典序（Node 的 readdir 顺序依文件系统而变，不排序会让能力表每次启动
 * 顺序都不同，App 那边的「上次选的 provider」就可能漂）。
 *
 * 每个适配器各是一个文件、`module.exports = provider 对象`；`index.js` / 以 `_` 开头的文件
 * 不算适配器（按 Node 的惯用约定当私有模块）。
 */

const fs = require('node:fs');
const path = require('node:path');

const { validateProvider, capabilityOf, statusOf, PROVIDER_STATUS } = require('../voice-provider.js');
const { createHostBridge, createHostProvider } = require('./host.js');

const PROVIDER_DIRS = Object.freeze(['cn', 'intl']);
/**
 * 两个语音模式的 id：`live` = 实时听写，`note` = 语音消息（整段录音）。
 * 能力表、面板与网关都用这一对常量，不各写各的字符串。
 */
const MODE_LIVE = 'live';
const MODE_NOTE = 'note';
/**
 * 这家能不能承接「语音消息」：必须自己会整段识别。
 *
 * 实时听写那档允许降级（网关把 PCM 攒成 WAV 再整段送，`openStream` 里那条），所以
 * `streaming:false` 的 provider 照样能当实时默认；语音消息没有降级路——它本来就是整段，
 * 落到一家只支持流式的 provider 上只会在识别时报「不支持整段识别」。
 */
function canTranscribeBatch(provider) {
  return Boolean(provider)
    && provider.capabilityOnly !== true
    && provider.batch === true
    && typeof provider.transcribe === 'function';
}
/**
 * 只读目录：里面的适配器必须自带 `capabilityOnly: true` 才收，且只出现在能力表 / 面板里。
 * 端侧识别跑在手机上，插件这侧没有可调用的执行体；放进 `PROVIDER_DIRS` 会让它变成可选项，
 * 网关就会去「调用」一个不存在的远端。
 */
// 2026-11-29：端侧离线识别撤掉，能力表 / 面板不再列本机离线这条只读 provider。
const READONLY_DIRS = Object.freeze([]);
const PROVIDERS_ROOT = __dirname;

/** 某个目录里像适配器的文件名（排序后）。目录不存在回空数组——「还没人落地」不是错误。 */
function adapterFilesIn(dir) {
  let names;
  try {
    names = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return names
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js') && !entry.name.startsWith('_') && entry.name !== 'index.js')
    .map((entry) => entry.name)
    .sort();
}

/**
 * 扫一个目录并加载适配器。
 *
 * 单个文件 require 抛错只记一行日志、跳过那个文件：并行开发时那份可能正在写，半个文件
 * 不该让整张能力表消失。require 缓存是正常的（同一进程里多次建网关不需要重读磁盘）。
 *
 * @returns {Array<object>} 已经通过形状校验的适配器
 */
function scanProviderDirectory(dir, log = () => {}) {
  const out = [];
  for (const name of adapterFilesIn(dir)) {
    const full = path.join(dir, name);
    let def;
    try {
      def = require(full);
    } catch (error) {
      log(`语音：适配器 ${path.relative(PROVIDERS_ROOT, full)} 加载失败`, error && error.message ? error.message : error);
      continue;
    }
    const check = validateProvider(def);
    if (!check.ok) {
      log(`语音：适配器 ${path.relative(PROVIDERS_ROOT, full)} 形状不合格`, check.errors.join('；'));
      continue;
    }
    if (out.some((item) => item.id === def.id)) {
      log(`语音：适配器 ${def.id} 重复，后者被忽略`);
      continue;
    }
    out.push(def);
  }
  return out;
}

/**
 * 扫描全部适配器目录，返回数组（不含 host）。
 * `root` 只给测试指到临时目录；生产就是本文件所在的 `providers/`。
 */
function loadAdapterProviders(options = {}) {
  const root = typeof options.root === 'string' && options.root ? options.root : PROVIDERS_ROOT;
  const dirs = Array.isArray(options.dirs) ? options.dirs : PROVIDER_DIRS;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const out = [];
  for (const dir of dirs) {
    for (const def of scanProviderDirectory(path.join(root, dir), log)) {
      if (out.some((item) => item.id === def.id)) {
        log(`语音：适配器 ${def.id} 在多个目录里重复，只保留先扫到的那份`);
        continue;
      }
      out.push(def);
    }
  }
  return out;
}

/**
 * 扫只读目录，返回**只**带 `capabilityOnly: true` 的适配器。
 *
 * 没标这一位的文件直接跳过并记一行日志：本地目录以后可能放真正的手机端执行适配器，但把
 * 一个没声明「只读」的东西塞进能力表会让 App 以为电脑能调用它。`root` 只给测试用。
 */
function loadReadonlyProviders(options = {}) {
  const root = typeof options.root === 'string' && options.root ? options.root : PROVIDERS_ROOT;
  const dirs = Array.isArray(options.dirs) ? options.dirs : READONLY_DIRS;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const out = [];
  for (const dir of dirs) {
    for (const def of scanProviderDirectory(path.join(root, dir), log)) {
      if (def.capabilityOnly !== true) {
        log(`语音：只读目录里的适配器 ${def.id} 没标 capabilityOnly，按可调用条目处理会更危险，跳过`);
        continue;
      }
      if (out.some((item) => item.id === def.id)) {
        log(`语音：只读适配器 ${def.id} 重复，后者被忽略`);
        continue;
      }
      out.push(def);
    }
  }
  return out;
}

/**
 * 建注册表。
 *
 * @param {object} options
 * @param {object} [options.ctx] 插件 ctx：host 适配器靠它取 `ctx.speechToText`
 * @param {{ configFor: (id: string) => object, defaultProvider: () => string }} options.store 配置存储
 * @param {Array<object>} [options.providers] 直接给定适配器（测试用，跳过目录扫描）
 * @param {object} [options.hostProvider] 直接给定 host 适配器（测试用）
 * @param {() => void} [options.log]
 */
function createProviderRegistry(options = {}) {
  const store = options.store;
  const log = typeof options.log === 'function' ? options.log : () => {};
  const injected = Array.isArray(options.providers) ? options.providers : null;
  let providers = null;
  let readonlyProviders = null;
  let host = options.hostProvider || null;

  /** 懒加载：第一次问能力时才扫目录（插件启动路径上不做磁盘枚举）。 */
  function ensure() {
    if (providers) return providers;
    if (!host) host = createHostProvider(createHostBridge(options.ctx, log));
    const prepared = [];
    for (const def of injected || loadAdapterProviders({ log })) {
      const check = validateProvider(def);
      if (!check.ok) { log(`语音：注入的适配器 ${def && def.id} 形状不合格`, check.errors.join('；')); continue; }
      if (prepared.some((item) => item.id === def.id)) { log(`语音：适配器 ${def.id} 重复，后者被忽略`); continue; }
      prepared.push(def);
    }
    // host 永远排第一：它是「零配置开箱可用」的那一家，也是缺省项。
    providers = [host, ...prepared];
    return providers;
  }

  /**
   * 只读条目（端侧能力等）：能力表 / 面板要显示，但**不进** `get()` 的可用项选择。
   * 与 `ensure()` 分开加载，免得一次磁盘枚举把「可调用」和「只显示」混成一张表。
   */
  function ensureReadonly() {
    if (readonlyProviders) return readonlyProviders;
    const injectedReadonly = Array.isArray(options.readonlyProviders) ? options.readonlyProviders : null;
    readonlyProviders = [];
    for (const def of injectedReadonly || loadReadonlyProviders({ log })) {
      const check = validateProvider(def);
      if (!check.ok) { log(`语音：只读适配器 ${def && def.id} 形状不合格`, check.errors.join('；')); continue; }
      if (def.capabilityOnly !== true) { log(`语音：只读适配器 ${def && def.id} 没标 capabilityOnly，跳过`); continue; }
      if (readonlyProviders.some((item) => item.id === def.id)) { log(`语音：只读适配器 ${def.id} 重复，后者被忽略`); continue; }
      readonlyProviders.push(def);
    }
    return readonlyProviders;
  }

  function configOf(id) {
    if (!store || typeof store.configFor !== 'function') return {};
    try {
      return store.configFor(id) || {};
    } catch {
      return {};
    }
  }

  /**
   * 一个 provider 此刻的状态。
   * host 用适配器自己的 `status()`（去问宿主有没有那个服务），其余按配置判。
   */
  function statusOfId(id) {
    const provider = get(id);
    if (!provider) return PROVIDER_STATUS.UNAVAILABLE;
    if (typeof provider.status === 'function') {
      try {
        const status = provider.status();
        if (status === PROVIDER_STATUS.AVAILABLE || status === PROVIDER_STATUS.UNAVAILABLE) return status;
      } catch { /* 探宿主失败按不可用处理 */ }
      return PROVIDER_STATUS.UNAVAILABLE;
    }
    const required = Array.isArray(provider.configFields) ? provider.configFields : [];
    const config = configOf(provider.id);
    const missing = required.some((field) => {
      if (!field || field.required !== true) return false;
      const value = config[field.key];
      return value === undefined || value === null || value === '';
    });
    return missing ? PROVIDER_STATUS.UNCONFIGURED : statusOf(provider, config);
  }

  /** 按 id 找条目（含只读条目：面板 / 能力表要显示它们；网关调用前会再判 capabilityOnly）。 */
  function get(id) {
    if (typeof id !== 'string' || !id) return null;
    return ensure().find((provider) => provider.id === id)
      || ensureReadonly().find((provider) => provider.id === id)
      || null;
  }

  /**
   * 能力表：可调用 provider + 只读条目。只读条目排在最后——App 的旧版解析在缺 `default`
   * 时会挑「第一个 batch / streaming 的行」，端侧那条永远不能成为那个兜底。
   */
  function capabilities() {
    return [...ensure(), ...ensureReadonly()].map((provider) => capabilityOf(provider, statusOfId(provider.id)));
  }

  /** 现在能用的那些 id（按注册顺序）：只读条目不算——它们没法被网关调用。 */
  function availableIds() {
    return ensure().filter((provider) => statusOfId(provider.id) === PROVIDER_STATUS.AVAILABLE).map((provider) => provider.id);
  }

  /**
   * 当前默认 provider 的 id。
   *
   * 规则：配置里选的那家**现在可用**就它是默认；否则退到第一个可用的；一个可用的都没有
   * 就回配置里的值（面板据此显示「你选的那家现在不可用」，而不是静默换一家识别 ——
   * 契约要求「不支持的组合直接报能力缺失，不做静默换家」）。
   *
   * @param {'live'|'note'} [mode] `live` = 实时听写（缺省，老调用照旧）；`note` = 语音消息。
   *   两者的差别只在**回退**上：语音消息没有流式那条降级路，落到一家只支持流式的 provider
   *   会在识别时报「不支持整段」；所以它必须退到 `batch:true` 的那家，而不是第一个可用的。
   */
  function defaultId(mode) {
    const note = mode === MODE_NOTE;
    const configuredLive = store && typeof store.defaultProvider === 'function'
      ? String(store.defaultProvider() || '')
      : '';
    if (!note) {
      const available = availableIds();
      if (configuredLive && available.includes(configuredLive)) return configuredLive;
      if (available.length > 0) return available[0];
      // 一个可用的都没有就交空：`default` 是「现在能用的那一家」，不是「上次配过的那一家」。
      // 把不可用的配置项回给 App，会让它画出麦克风然后在识别时失败（契约要求这时是 null）。
      // 面板要显示「选中的那家」自己另拿 `store.defaultProvider()`，不靠这一格。
      return '';
    }
    // 语音消息：先看专门那一格，没配（空串）就跟随实时那一档的选择。
    const configuredNote = store && typeof store.defaultBatchProvider === 'function'
      ? String(store.defaultBatchProvider() || '')
      : '';
    const batchable = availableIds().filter((id) => canTranscribeBatch(get(id)));
    const preferred = configuredNote || configuredLive;
    if (preferred && batchable.includes(preferred)) return preferred;
    if (batchable.length > 0) return batchable[0];
    return '';
  }

  /** 列表（面板 / 能力表用）：可调用在前、只读在后。 */
  function list() {
    return [...ensure(), ...ensureReadonly()];
  }

  return { list, get, capabilities, availableIds, defaultId, statusOf: statusOfId, configOf };
}

module.exports = {
  PROVIDER_DIRS,
  READONLY_DIRS,
  MODE_LIVE,
  MODE_NOTE,
  canTranscribeBatch,
  adapterFilesIn,
  scanProviderDirectory,
  loadAdapterProviders,
  loadReadonlyProviders,
  createProviderRegistry,
};
