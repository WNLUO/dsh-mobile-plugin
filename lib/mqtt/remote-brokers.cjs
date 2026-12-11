// MQTT broker 远端清单：从若干 https 源拉一份可更新的 broker 表，校验/去重/限条后交给装配层。
// 不在稳定外壳清单里（lib/mqtt/* 都是可热更的「代」），改它不需重启 DSH。
// 拉不到、脏数据、revision 没变都按「用内置表」处理——保底线路宁可用旧清单，也不能没有清单。
'use strict';

const { normalizeBrokerUrl } = require('./provision.cjs');
const { stableRevision } = require('../shared/list-revision.js');

/** 清单很少变，6 小时内复用内存结果；清单更新要生效，重启插件或等 TTL 过期即可。 */
const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000;
/** 单次拉取等待上限，慢网络也留够，但不无限等。 */
const DEFAULT_TIMEOUT_MS = 15 * 1000;
/** 清单再大也不全下发给手机：与二维码 8 条 / App 16 条对齐并留余量。 */
const MAX_BROKERS = 32;

/**
 * 解析一份远端清单文本。形状：{ schema: 1, brokers: ["wss://...", ...] }
 * 只收 wss 且带主机名的地址（normalizeBrokerUrl 的判据），去重、限条；一条都不合法按坏清单抛错。
 * 不认 name/group/order——清单就是一份有序的等价候选，选哪条由连接层按连通性决定。
 */
function parseBrokerList(text) {
  let doc;
  try { doc = JSON.parse(String(text)); } catch { throw new Error('清单不是合法 JSON'); }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('清单不是对象');
  if (doc.schema !== 1) throw new Error(`清单 schema 不支持：${String(doc.schema)}`);
  const raw = Array.isArray(doc.brokers) ? doc.brokers : [];
  const out = [];
  for (const item of raw) {
    const url = normalizeBrokerUrl(item);
    if (url && !out.includes(url)) out.push(url);
    if (out.length >= MAX_BROKERS) break;
  }
  if (!out.length) throw new Error('清单里没有合法的 wss broker');
  return out;
}

/**
 * @param {object} options
 * @param {string[]} options.sources 按顺序试的 https 清单地址（只认 https，其余丢弃）
 * @param {Function} [options.fetchImpl] fetch 假体（守卫注入），缺省 globalThis.fetch
 * @param {Function} [options.now] 时钟假体（守卫注入）
 * @param {number} [options.ttlMs] 内存缓存有效期
 * @param {number} [options.timeoutMs] 单次拉取超时
 * @param {Function} [options.warn] 日志
 */
function createBrokerListSource(options = {}) {
  const sources = (Array.isArray(options.sources) ? options.sources : [])
    .filter((url) => typeof url === 'string' && /^https:\/\//i.test(url.trim()))
    .map((url) => url.trim());
  const doFetch = typeof options.fetchImpl === 'function' ? options.fetchImpl : (...args) => globalThis.fetch(...args);
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const ttlMs = Number(options.ttlMs) > 0 ? Number(options.ttlMs) : DEFAULT_TTL_MS;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const warn = typeof options.warn === 'function' ? options.warn : () => {};

  let cache = null; // { brokers, revision, source, fetchedAt }
  let inFlight = null;

  async function fetchOne(url) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    let response;
    try {
      response = await doFetch(url, {
        headers: { accept: 'application/json' },
        signal: controller ? controller.signal : undefined,
      });
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!response || response.ok !== true) throw new Error(`HTTP ${response && response.status ? response.status : '?'}`);
    const text = typeof response.text === 'function'
      ? await response.text()
      : JSON.stringify(await response.json());
    return parseBrokerList(text);
  }

  async function doLoad() {
    for (const url of sources) {
      try {
        const brokers = await fetchOne(url);
        const revision = stableRevision(brokers);
        if (cache && cache.revision === revision) {
          // 内容没变：刷新时间戳，别让每次定时都把「没变」当新清单重接一轮。
          cache.fetchedAt = now();
          return { ...cache };
        }
        cache = { brokers, revision, source: url, fetchedAt: now() };
        return { ...cache };
      } catch (error) {
        warn('拉 MQTT broker 清单失败 %s：%s', url, error && error.message ? error.message : error);
      }
    }
    // 全失败：有旧清单就继续用（保底线路用旧清单比没有强），从没成功过就回 null 让调用方用内置表。
    return cache ? { ...cache } : null;
  }

  /**
   * @param {boolean} [force] 强制真拉：全断那一刻缓存再新也可能是失效地址，必须绕过 TTL。
   *   并发去重（inFlight）仍然保留，多个触发点同时来只拉一次。
   */
  function load(force = false) {
    if (!force && cache && now() - cache.fetchedAt < ttlMs) return Promise.resolve({ ...cache });
    if (inFlight) return inFlight;
    inFlight = doLoad().then(
      (result) => { inFlight = null; return result; },
      (error) => { inFlight = null; throw error; },
    );
    return inFlight;
  }

  function status() {
    return cache
      ? { source: cache.source, revision: cache.revision, count: cache.brokers.length, fetchedAt: cache.fetchedAt }
      : null;
  }

  return { load, status };
}

module.exports = { parseBrokerList, createBrokerListSource, DEFAULT_TTL_MS, DEFAULT_TIMEOUT_MS, MAX_BROKERS };
