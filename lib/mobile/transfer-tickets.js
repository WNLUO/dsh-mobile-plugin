// 2026-12-19：券记签发者；吊销设备时按签发者连带作废它还没用掉的券。
'use strict';

/**
 * 一次性入场券（transfer ticket）的进程内 TTL 表。
 *
 * 手机 A 申领一张券、塞进二维码给 B；B 走一次正常配对（`/pair` 带 `ticketId`），成功后券即作废。券
 * 与配对票据同一原语（32 字节 base64url），**不进 state、不落盘**，只活在本机内存（默认 10 分钟）。
 *
 * 一次性 + 短 TTL：券等价于「可以配一次对」的资格，二维码长显在屏上，截图 / 偷看都可能发生；配对
 * 成功立刻 `consume`，短 TTL 让没用掉的券自己过期 —— 拿「可用窗口」换「被截屏后的暴露面」。重载即清空。
 */

const crypto = require('node:crypto');

/** 默认有效期：10 分钟。够用户扫完码、走完配对，又不至于让一张漏出去的券长期可用。 */
const DEFAULT_TTL_MS = 10 * 60 * 1000;

/** 单次最多发几张：一张码换一台新手机，一次导出最多扩 8 台，再多该分批或先看是不是刷券。 */
const MAX_COUNT = 8;

/** 单张券有效期上限（24 小时）：自动同步收件箱里的券要活到后开 App 的手机来取，封顶一天。 */
const MAX_TTL_MS = 24 * 60 * 60 * 1000;

/** 键的分隔符：instanceId 与 ticketId 都来自内部生成，用不可见字符只为拼出唯一键。 */
const SEP = '\u0000';

/**
 * 建一张券表。默认用真实时钟与 10 分钟 TTL；测试可注入 `now` / `ttlMs` 观察过期。
 *
 * @param {object} [options]
 * @param {number} [options.ttlMs]  券的有效期（毫秒）
 * @param {() => number} [options.now] 当前时刻的取值器（测试用）
 */
function createTransferTickets(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : DEFAULT_TTL_MS;

  /** 键 → { ticket, expiresAt }。键把实例号也编进去：两张不同宿主的券不会互相顶掉。 */
  const table = new Map();
  const keyOf = (instanceId, ticketId) => `${String(instanceId || '')}${SEP}${ticketId}`;

  /**
   * 发券：返回 [{ ticket, ticketId }]，`count` 默认 1、封顶 `MAX_COUNT`。
   *
   * `opts.ttlMs` 覆盖单张券的有效期（封顶 `MAX_TTL_MS`）；`opts.reusable` 为真时这张券
   * **可被多台手机各用一次、配对成功后不作废**（到期才失效）。两种券用途不同：
   *  · 导出二维码里的是**一次性短券**（默认），防截图；
   *  · 自动同步收件箱里的是**可复用长券**（24h 内多台组内手机各领一次），因为它只经 SGK
   *    密文投递、不暴露给外人，短 TTL 反而会让后开 App 的手机永远配不上、多台手机只有
   *    第一台抢得到。
   *
   * `opts.issuedBy` 记下这张券是哪台已配对设备领的：吊销那台设备时按它把券一起作废
   * （见 `revokeIssuedBy`）。缺省为 null，这样的券没有签发者、吊销不会碰它。
   */
  function mint(instanceId, count, opts = {}) {
    prune();
    const n = Number.isInteger(count) && count > 0 ? Math.min(count, MAX_COUNT) : 1;
    const wantTtl = Number.isFinite(opts.ttlMs) && opts.ttlMs > 0 ? opts.ttlMs : ttlMs;
    const life = Math.min(wantTtl, MAX_TTL_MS);
    const reusable = opts.reusable === true;
    const issuedBy = typeof opts.issuedBy === 'string' && opts.issuedBy ? opts.issuedBy : null;
    const issued = [];
    const expiresAt = now() + life;
    for (let i = 0; i < n; i += 1) {
      const ticket = crypto.randomBytes(32).toString('base64url');
      const ticketId = crypto.randomBytes(16).toString('base64url');
      table.set(keyOf(instanceId, ticketId), { instanceId: String(instanceId || ''), ticket, expiresAt, reusable, issuedBy });
      issued.push({ ticket, ticketId });
    }
    return issued;
  }

  /**
   * 取券的完整条目（不存在或已过期返回 null，过期的顺手清掉）。
   *
   * 配对那条路要用 `issuedBy` 再确认一次签发设备还在：单台吊销与「撤销全部设备」
   * 都可能在券到期前把签发者踢掉，券本身不能因此继续有效。
   */
  function resolveEntry(instanceId, ticketId) {
    if (typeof ticketId !== 'string' || !ticketId) return null;
    const key = keyOf(instanceId, ticketId);
    const entry = table.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= now()) {
      table.delete(key);
      return null;
    }
    return { ticket: entry.ticket, issuedBy: entry.issuedBy };
  }

  /** 取券：不存在或已过期都返回 null（过期的顺手清掉）。 */
  function resolve(instanceId, ticketId) {
    const entry = resolveEntry(instanceId, ticketId);
    return entry ? entry.ticket : null;
  }

  /** 用掉一张券：一次性券直接删除；可复用券不动它（到期由 prune 清）。 */
  function consume(instanceId, ticketId) {
    if (typeof ticketId !== 'string' || !ticketId) return;
    const key = keyOf(instanceId, ticketId);
    const entry = table.get(key);
    if (entry && entry.reusable) return;
    table.delete(key);
  }

  /**
   * 作废某台已配对设备签出的全部未用券（吊销设备时连带收掉）。
   *
   * 撤销一台手机时它已经领走的券还在有效期内，不一起删就等于「设备被踢了，它手里那张
   * 二维码照样能把新手机配进来」。只按签发者删，同一实例里别的设备签出的券不受影响。
   *
   * @returns {number} 实际删掉的张数
   */
  function revokeIssuedBy(instanceId, deviceId) {
    if (typeof deviceId !== 'string' || !deviceId) return 0;
    const owner = String(instanceId || '');
    let removed = 0;
    for (const [key, entry] of table) {
      if (entry.instanceId !== owner || entry.issuedBy !== deviceId) continue;
      table.delete(key);
      removed += 1;
    }
    return removed;
  }

  /** 清掉所有过期券；每次 mint / 可在别处定期调用。 */
  function prune(at = now()) {
    for (const [key, entry] of table) {
      if (entry.expiresAt <= at) table.delete(key);
    }
  }

  return { mint, resolve, resolveEntry, consume, revokeIssuedBy, prune, size: () => table.size };
}

module.exports = { createTransferTickets, DEFAULT_TTL_MS, MAX_COUNT };
