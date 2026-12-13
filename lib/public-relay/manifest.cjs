// 2026-12-13：公用中转保底线路的服务器清单——https 多源拉取、Ed25519 验签、6h 刷新、全断强拉。
// 拉不到/坏表/验签不过一律回退内置空表；空表 = 休眠，一条服务器都不连，用户完全无感。
// 清单形状/签名载荷与清单侧、App 侧逐字一致（见 docs/public-relay.md），不许另起一套。
'use strict';

const crypto = require('node:crypto');
const { PUBLIC_RELAY_PUBLIC_KEY } = require('./public-key.js');

const SCHEMA = 1;
/** 清单很少变，6 小时内复用内存结果。 */
const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000;
/** 单次拉取等待上限。 */
const DEFAULT_TIMEOUT_MS = 15 * 1000;
/** 一条清单 = 一台服务器，最多收几条（总控信封/二维码有上限）。 */
const MAX_LINES = 32;
/** Ed25519 SPKI DER 的固定前缀（12 字节头 + 32 字节裸 key）。 */
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
/** 未签名的模板占位值：见到它一律按没拉到处理，绝不把占位当有效清单。 */
const PLACEHOLDER = 'SIGN_BEFORE_RELEASE';

/**
 * 清单源：按序试，内容全相同；用 version / updated_at 在多源之间取最新。
 * 首版 lines=[]（休眠），清单没发布时全部走不到 → 内置空表。
 */
const DEFAULT_SOURCES = [
  'https://github.com/WNLUO/dsh-mobile-plugin/releases/download/public-relay/public-relay-lines.json',
  'https://ai-hub-app-download-r2.uxu.me/public-relay-lines.json',
  'https://ai-hub-app-download-de.uxu.me:18443/public-relay-lines.json',
  'https://ai-hub-app-download-us-1.uxu.me/public-relay-lines.json',
  'https://ai-hub-app-download-jp-1.uxu.me/public-relay-lines.json',
  'https://ai-hub.wnluo.com/public-relay-lines.json',
];

/** 服务器地址：只收 wss:// 或 https:// 且带主机名，别把脏值塞进连接流程。 */
function normalizeRelayUrl(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!/^(wss|https):\/\/[^\s/]+/i.test(raw)) return '';
  try { return new URL(raw).hostname ? raw : ''; } catch { return ''; }
}

/** version = sha256(JSON.stringify({ lines, updated_at }))，不含 signature/schema。 */
function versionOf(lines, updatedAt) {
  return crypto.createHash('sha256').update(JSON.stringify({ lines, updated_at: updatedAt })).digest('hex');
}

/** 验签载荷逐字固定：键序 lines→updated_at→version，不用 replacer 数组。 */
function signatureBytes(lines, updatedAt, version) {
  return Buffer.from(JSON.stringify({ lines, updated_at: updatedAt, version }), 'utf8');
}

function publicKeyObject(key) {
  const raw = key === undefined ? PUBLIC_RELAY_PUBLIC_KEY : key;
  if (!raw) throw new Error('验签公钥不可用');
  let der = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw).trim(), 'base64');
  if (der.length === 44) der = der.subarray(-32); // 接受 SPKI DER：取末尾 32 字节裸 key
  if (der.length !== 32) throw new Error('验签公钥长度不对');
  return crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, der]), format: 'der', type: 'spki' });
}

/**
 * 解析并验签一份清单文本，返回规整后的 lines（一条 = 一台服务器）。
 * 空 lines 是一份合法的「关停」清单（验签通过即可），返回空表 → 休眠。
 * 非空 lines 里一条合法且 enabled 的服务器都没有则按坏表抛错。
 */
function parseManifest(text, publicKey = PUBLIC_RELAY_PUBLIC_KEY) {
  let doc;
  try { doc = JSON.parse(String(text)); } catch { throw new Error('清单不是合法 JSON'); }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new Error('清单不是对象');
  if (doc.schema !== SCHEMA) throw new Error(`清单 schema 不支持：${String(doc.schema)}`);
  const { lines, updated_at: updatedAt, version, signature } = doc;
  if (typeof updatedAt !== 'string' || !updatedAt) throw new Error('清单缺少 updated_at');
  if (typeof version !== 'string' || !/^[0-9a-f]{64}$/.test(version)) throw new Error('清单 version 不合法');
  if (typeof signature !== 'string' || !signature || signature === PLACEHOLDER) throw new Error('清单未签名');
  if (!Array.isArray(lines)) throw new Error('清单缺少 lines');
  // 先按原文验签/验 version：签名覆盖的是发布时的原始数组，规整之后再验必然对不上。
  if (versionOf(lines, updatedAt) !== version) throw new Error('清单 version 与内容不符');
  let sig;
  try { sig = Buffer.from(signature, 'base64'); } catch { throw new Error('清单签名编码坏'); }
  if (!crypto.verify(null, signatureBytes(lines, updatedAt, version), publicKeyObject(publicKey), sig)) {
    throw new Error('清单验签失败');
  }

  const out = [];
  const seenId = new Set();
  const seenUrl = new Set();
  for (const row of lines) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || row.enabled !== true) continue;
    const id = typeof row.id === 'string' ? row.id.trim().slice(0, 120) : '';
    const url = normalizeRelayUrl(row.url);
    if (!id || !url || seenId.has(id) || seenUrl.has(url)) continue;
    seenId.add(id);
    seenUrl.add(url);
    // 只认 "text"，其它能力一律忽略——这条线只送文字。
    const capabilities = Array.isArray(row.capabilities) && row.capabilities.includes('text') ? ['text'] : [];
    out.push({
      id,
      url,
      name: typeof row.name === 'string' ? row.name.trim().slice(0, 80) : '',
      capabilities,
    });
    if (out.length >= MAX_LINES) break;
  }
  // 全是 enabled:false 是一项合法的「关停」清单：和空数组一样返回空表＝休眠。
  // 不能当坏表抛错——抛错会让多源拉取走「回退旧缓存」，运营发了关停清单，插件反而继续连旧服务器。
  // 只有「有启用项却全被形状过滤掉」才是坏表：那说明发出来的清单格式坏了，回退旧缓存比断掉保底更安全。
  const anyEnabled = lines.some((row) => row && typeof row === 'object' && !Array.isArray(row) && row.enabled === true);
  if (anyEnabled && out.length === 0) throw new Error('清单里没有可用的服务器');
  return { lines: out, version, updatedAt };
}

function positive(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const BUILTIN_EMPTY = () => ({ lines: [], source: 'builtin', version: 'empty', updatedAt: '', fetchedAt: 0 });

/**
 * @param {object} options
 * @param {string[]} [options.sources] https 清单地址（缺省用 DEFAULT_SOURCES）
 * @param {Function} [options.fetchImpl] fetch 假体（守卫注入），缺省 globalThis.fetch
 * @param {Function} [options.now] 时钟假体
 * @param {string} [options.publicKey] 验签公钥（守卫可注入）
 * @param {number} [options.ttlMs] 缓存有效期
 * @param {number} [options.timeoutMs] 单次拉取超时
 * @param {Function} [options.warn] 日志
 */
function createManifestSource(options = {}) {
  const sources = (Array.isArray(options.sources) ? options.sources : DEFAULT_SOURCES)
    .filter((url) => typeof url === 'string' && /^https:\/\//i.test(url.trim()))
    .map((url) => url.trim());
  const doFetch = typeof options.fetchImpl === 'function' ? options.fetchImpl : (...args) => globalThis.fetch(...args);
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const ttlMs = positive(options.ttlMs, DEFAULT_TTL_MS);
  const timeoutMs = positive(options.timeoutMs, DEFAULT_TIMEOUT_MS);
  const warn = typeof options.warn === 'function' ? options.warn : () => {};
  const publicKey = options.publicKey === undefined ? PUBLIC_RELAY_PUBLIC_KEY : options.publicKey;

  let cache = null; // { lines, version, updatedAt, source, fetchedAt }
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
    return { ...parseManifest(text, publicKey), source: url };
  }

  async function doLoad() {
    let best = null;
    for (const url of sources) {
      try {
        const result = await fetchOne(url);
        // 多源内容全相同，取 updated_at 最新的一份；同刻再按 version 字典序定。
        if (!best || result.updatedAt > best.updatedAt
          || (result.updatedAt === best.updatedAt && result.version > best.version)) best = result;
      } catch (error) {
        warn('拉公用中转清单失败 %s：%s', url, error && error.message ? error.message : error);
      }
    }
    // 全失败：有旧清单继续用（空表也是清单，保底线路用旧的比没有强）；从没成功过回内置空表。
    if (!best) return cache ? { ...cache } : BUILTIN_EMPTY();
    if (cache && cache.version === best.version) {
      cache.fetchedAt = now();
      return { ...cache };
    }
    cache = { ...best, fetchedAt: now() };
    return { ...cache };
  }

  /** @param {boolean} [force] 全断那一刻绕过 TTL 真拉；并发去重仍保留。 */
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
      ? { source: cache.source, version: cache.version, updatedAt: cache.updatedAt, count: cache.lines.length, fetchedAt: cache.fetchedAt }
      : null;
  }

  return { load, status };
}

module.exports = {
  SCHEMA, DEFAULT_TTL_MS, DEFAULT_TIMEOUT_MS, MAX_LINES, DEFAULT_SOURCES, PLACEHOLDER,
  normalizeRelayUrl, versionOf, signatureBytes, publicKeyObject, parseManifest, createManifestSource,
};
