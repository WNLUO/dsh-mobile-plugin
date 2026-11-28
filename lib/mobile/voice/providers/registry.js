// 2026-11-28：语音 provider 注册表——扫描 cn/intl 适配器目录 + 内置 host，算出能力表与默认项。
'use strict';

/**
 * provider 注册表：**发现**（扫目录）、**校验**（丢掉不合格的）、**判状态**（已配置 / 可用）。
 *
 * 目录约定（`docs/voice-input-contract.md` §1）：
 *  - `providers/cn/**`：国内厂商，国内组负责；
 *  - `providers/intl/**`：国外厂商，国外组负责；
 *  - 加上内置的 `host`（委托宿主语音包）与日后可能的 `local`（端侧模型）。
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

  function get(id) {
    if (typeof id !== 'string' || !id) return null;
    return ensure().find((provider) => provider.id === id) || null;
  }

  /** 能力表（含全部已发现的 provider 与状态；App 只挑 `available` 的）。 */
  function capabilities() {
    return ensure().map((provider) => capabilityOf(provider, statusOfId(provider.id)));
  }

  /** 现在能用的那些 id（按注册顺序）。 */
  function availableIds() {
    return ensure().filter((provider) => statusOfId(provider.id) === PROVIDER_STATUS.AVAILABLE).map((provider) => provider.id);
  }

  /**
   * 当前默认 provider 的 id。
   *
   * 规则：配置里选的那家**现在可用**就它是默认；否则退到第一个可用的；一个可用的都没有
   * 就回配置里的值（面板据此显示「你选的那家现在不可用」，而不是静默换一家识别 ——
   * 契约要求「不支持的组合直接报能力缺失，不做静默换家」）。
   */
  function defaultId() {
    const configured = store && typeof store.defaultProvider === 'function'
      ? String(store.defaultProvider() || '')
      : '';
    const available = availableIds();
    if (configured && available.includes(configured)) return configured;
    if (available.length > 0) return available[0];
    return configured || '';
  }

  return { list: ensure, get, capabilities, availableIds, defaultId, statusOf: statusOfId, configOf };
}

module.exports = {
  PROVIDER_DIRS,
  adapterFilesIn,
  scanProviderDirectory,
  loadAdapterProviders,
  createProviderRegistry,
};
