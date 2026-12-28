// 2026-12-28：入口级失败（网络 / 超时 / 429 / 5xx）整队共用一个退避窗口，不再按队列条数放大请求。
// 2026-12-26：同 eventId 重复入队不再续 24h 期限，保留原 createdAt / expiresAt。
// 2026-12-26：补一份只读 status（积压条数 / 最老时间 / 最近一次错误），供推送状态路由与诊断读取。
// 2026-12-25：推送发件箱——总控未就绪 / 5xx / 超时的通知落盘后按退避重放，eventId 幂等。
'use strict';

/**
 * 推送发件箱：把「这次没送到」的通知留在本机，等总控目标就绪或网络恢复后再发。
 *
 * 为什么需要落盘：完成 / 失败 / 待处理卡只靠一次内存重试的话，插件重启、总控令牌还没拿到、
 * 或者重试窗口恰好全撞在断网上，这一帧就永久丢了。手机的本地提醒只能在它回到前台时补，
 * 叫不醒正在后台的人。
 *
 * 存储：默认由装配层给 `<DSH_HOME>/mobile-push-outbox.json`（与 relay.json 同一个数据目录，
 * 不写仓库）。文件是 `{version, entries}`，每条 `{eventId, instanceId, payload, attempts,
 * nextAt, createdAt, expiresAt}`。写盘走「同目录临时文件 + rename」，权限 0600。
 *
 * 有界：最多 200 条、每条 24 小时；到期与超限都在入队/加载时清掉，不会无限增长。同一个
 * eventId 只有一条（后来同 id 的载荷覆盖前一条，但保留最初的入队时间与到期时间 —— 反复
 * 入队不能把这条的 TTL 一直往后推）；卡片内容升级会换 eventId，由推送出口在入队前淘汰
 * 同一张卡的旧条目，队列里也只留最新那一份。
 *
 * 退避：首次失败 2s，之后 10s / 30s / 1min / 5min；目标一直不就绪也照这个阶梯重试，
 * 直到 TTL 把这条清掉。入口级失败（网络 / 超时 / 限流 / 5xx 等）由整队共用一个退避窗口，
 * 一次只探一条；成功一次即清零，并接着补发其余到期条目。`send` 由调用方提供，这里只认
 * `{ok, reason}`，不关心是 HTTP 还是 fetch 抛错。
 */

const fs = require('node:fs');
const path = require('node:path');

const OUTBOX_VERSION = 1;
/** 一条通知最多留一天：再久的「任务跑完了」对用户已经不是提醒，是噪音。 */
const OUTBOX_TTL_MS = 24 * 60 * 60 * 1000;
/** 条数上限：通知是低频事件，200 条已经覆盖「总控断了一整天」的极端情况。 */
const MAX_OUTBOX_ENTRIES = 200;
/** 后台重试间隔（毫秒）：指数退避，封顶 5 分钟。 */
const DEFAULT_RETRY_DELAYS_MS = [2_000, 10_000, 30_000, 60_000, 5 * 60_000];

/** 退避抖动（±20%）：几百台机器同时醒来重试，等于自己再造一次流量尖峰。 */
function jitterOf(delayMs) {
  return Math.max(0, Math.round(delayMs * (0.8 + Math.random() * 0.4)));
}

/**
 * 入口级失败：网络不通、超时、限流、服务端 5xx 或整条路由不可用。
 * 这类失败换一条通知重试也一样，应该让整队共用一个退避窗口；400/409/413/422 这类
 * 只跟某条载荷有关的失败仍按条退避，不能因为一条坏通知把其它通知一起卡住。
 */
function isSharedFailure(reason) {
  if (typeof reason !== 'string') return false;
  if (reason === 'timeout' || reason.startsWith('fetch-error') || reason.startsWith('send-error')) return true;
  const match = /^http-(\d{3})$/.exec(reason);
  if (!match) return false;
  const status = Number(match[1]);
  return status === 401 || status === 403 || status === 404 || status === 408 || status === 429 || status >= 500;
}
/** 一次 flush 最多试几条：目标一直连不上时不能把事件循环按在 200 个 10 秒超时里。 */
const MAX_SENDS_PER_FLUSH = 8;
/** 定时器最长睡多久就醒一次：手机 / 总控状态变化没有事件可订阅，靠这个粒度兜住。 */
const MAX_TIMER_MS = 30_000;
/** 总控目标未就绪只是读本地状态：退避封顶 30 秒，令牌一到就能很快补上。 */
const TARGET_NOT_READY_MAX_MS = 30_000;

function errorText(error) {
  return error && error.message ? String(error.message) : String(error);
}

function createPushOutbox(deps = {}) {
  const file = typeof deps.file === 'string' && deps.file.trim() ? deps.file.trim() : '';
  const send = typeof deps.send === 'function' ? deps.send : async () => ({ ok: false, reason: 'no-sender' });
  const onDelivered = typeof deps.onDelivered === 'function' ? deps.onDelivered : () => {};
  const warn = typeof deps.warn === 'function'
    ? deps.warn
    : (message, detail) => console.warn(`[dsh-mobile-plugin] ${message}`, detail);
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const ttlMs = Number.isFinite(deps.ttlMs) && deps.ttlMs > 0 ? deps.ttlMs : OUTBOX_TTL_MS;
  const maxEntries = Number.isFinite(deps.maxEntries) && deps.maxEntries > 0
    ? Math.max(1, Math.floor(deps.maxEntries))
    : MAX_OUTBOX_ENTRIES;
  const retryDelaysMs = Array.isArray(deps.retryDelaysMs) && deps.retryDelaysMs.length > 0
    ? deps.retryDelaysMs
    : DEFAULT_RETRY_DELAYS_MS;

  /** eventId -> entry；Map 的插入顺序也参与超限时「留新去旧」。 */
  const entries = new Map();
  /** 已经为哪个 eventId + reason 留过一行日志：重试期间不刷屏。 */
  const failureLogged = new Set();
  let timer = null;
  let stopped = true;
  let flushing = null;
  let writeFailed = false;
  /** 最近一次发送失败的 reason；成功一发后清掉，只反映当前这轮积压的处境。 */
  let lastError = null;
  /** 入口连续失败的档位；一次成功后归零。 */
  let endpointFailures = 0;
  /** 入口级失败后的全队暂停截止时刻；此前不再为队列里的下一条发请求。 */
  let pauseUntil = 0;

  function normalizeEntry(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const eventId = typeof raw.eventId === 'string' ? raw.eventId.trim() : '';
    if (!eventId) return null;
    if (!raw.payload || typeof raw.payload !== 'object' || Array.isArray(raw.payload)) return null;
    const createdAt = Number.isFinite(raw.createdAt) ? raw.createdAt : now();
    return {
      eventId,
      instanceId: typeof raw.instanceId === 'string' ? raw.instanceId : '',
      payload: raw.payload,
      attempts: Number.isFinite(raw.attempts) && raw.attempts > 0 ? Math.floor(raw.attempts) : 0,
      nextAt: Number.isFinite(raw.nextAt) ? raw.nextAt : createdAt,
      createdAt,
      expiresAt: Number.isFinite(raw.expiresAt) ? raw.expiresAt : createdAt + ttlMs,
    };
  }

  /** 删到期与超限的条目；返回是否真的删了。 */
  function prune(at = now()) {
    let changed = false;
    for (const [eventId, entry] of entries) {
      if (entry.expiresAt <= at) {
        entries.delete(eventId);
        failureLogged.delete(eventId);
        changed = true;
      }
    }
    while (entries.size > maxEntries) {
      let oldestId = null;
      let oldestAt = Infinity;
      for (const [eventId, entry] of entries) {
        if (entry.createdAt < oldestAt) {
          oldestAt = entry.createdAt;
          oldestId = eventId;
        }
      }
      if (!oldestId) break;
      entries.delete(oldestId);
      failureLogged.delete(oldestId);
      changed = true;
    }
    return changed;
  }

  function persist() {
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${process.pid}.tmp`;
      const body = { version: OUTBOX_VERSION, entries: [...entries.values()] };
      fs.writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(tmp, file);
      writeFailed = false;
    } catch (error) {
      // 写不进去不能把「该提醒」变成一次抛错：内存里那一份还在，下一次入队/退避会继续试。
      if (!writeFailed) {
        writeFailed = true;
        warn('push outbox write failed', { file, reason: errorText(error) });
      }
    }
  }

  function load() {
    if (!file) return false;
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      if (error && error.code !== 'ENOENT') {
        warn('push outbox read failed', { file, reason: errorText(error) });
      }
      return false;
    }
    const rows = parsed && Array.isArray(parsed.entries) ? parsed.entries : [];
    for (const row of rows) {
      const entry = normalizeEntry(row);
      if (entry) entries.set(entry.eventId, entry);
    }
    return prune();
  }

  function schedule() {
    if (stopped || flushing) return;
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    prune();
    let nextAt = Infinity;
    for (const entry of entries.values()) {
      if (entry.nextAt < nextAt) nextAt = entry.nextAt;
    }
    if (pauseUntil > nextAt) nextAt = pauseUntil;
    if (!Number.isFinite(nextAt)) return;
    const delay = Math.max(0, Math.min(MAX_TIMER_MS, nextAt - now()));
    timer = setTimeout(() => {
      timer = null;
      void flush().catch(() => {});
    }, delay);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  async function attempt(entry) {
    // 发送期间同 eventId 可能被内容升级覆盖（占位 approvalId → 真 id）：成功时只认
    // 发出去的那一份载荷，载荷换过就留着新的一份下一轮再发，别把升级帧吞掉。
    const sentPayload = entry.payload;
    let result;
    try {
      result = await send(entry.payload, entry);
    } catch (error) {
      result = { ok: false, reason: `send-error: ${errorText(error)}` };
    }
    if (result && result.ok === true) {
      lastError = null;
      endpointFailures = 0;
      pauseUntil = 0;
      const current = entries.get(entry.eventId);
      // 发送期间被同一张卡的新帧顶掉（或被显式 remove）：这一发不能再记成功，
      // 否则内存去重账会把「已经过期的占位帧」当成最新内容。
      if (!current) {
        persist();
        return false;
      }
      if (current && current.payload !== sentPayload) {
        current.nextAt = now();
        persist();
        return false;
      }
      entries.delete(entry.eventId);
      failureLogged.delete(entry.eventId);
      try { onDelivered(entry); } catch { /* 记账失败不影响已送出的这一帧 */ }
      persist();
      return true;
    }
    entry.attempts += 1;
    const baseDelay = retryDelaysMs[Math.min(entry.attempts - 1, retryDelaysMs.length - 1)];
    const targetNotReady = result && result.reason === 'target-not-ready';
    const delay = targetNotReady ? Math.min(baseDelay, TARGET_NOT_READY_MAX_MS) : baseDelay;
    entry.nextAt = now() + jitterOf(delay);
    const reason = result && result.reason ? String(result.reason) : 'send-failed';
    lastError = reason;
    if (isSharedFailure(reason)) {
      endpointFailures += 1;
      const sharedDelay = retryDelaysMs[Math.min(endpointFailures - 1, retryDelaysMs.length - 1)];
      pauseUntil = Math.max(pauseUntil, now() + jitterOf(sharedDelay));
    }
    if (entry.expiresAt <= now()) {
      entries.delete(entry.eventId);
      failureLogged.delete(entry.eventId);
      persist();
      return false;
    }
    const logKey = `${entry.eventId}\n${reason}`;
    if (!failureLogged.has(logKey)) {
      failureLogged.add(logKey);
      warn('push outbox retry', { eventId: entry.eventId, reason, attempts: entry.attempts });
    }
    persist();
    return false;
  }

  function flush(options = {}) {
    const force = options === true || options.force === true;
    // 已经有一轮在跑：普通调用共用它；要求强制再跑一遍的，等这一轮收工后补一轮——
    // 否则「启动加载」那一轮会把紧随其后的手动 flush 吞掉，测试与诊断都会看到假的空队列。
    if (flushing) return force ? flushing.then(() => flush({ force: true })) : flushing;
    flushing = (async () => {
      prune();
      const at = now();
      const paused = !force && pauseUntil > at;
      const due = paused ? [] : [...entries.values()]
        .filter((entry) => force || entry.nextAt <= at)
        .sort((a, b) => a.nextAt - b.nextAt);
      let attempts = 0;
      for (const entry of due) {
        if (!entries.has(entry.eventId)) continue;
        if (!force && stopped) break;
        if (attempts >= MAX_SENDS_PER_FLUSH) break;
        if (entry.expiresAt <= now()) {
          entries.delete(entry.eventId);
          continue;
        }
        attempts += 1;
        await attempt(entry);
        // 入口级失败刚给全队定了暂停窗口：这一轮剩下的到期条目留到窗口结束再一起试。
        if (!force && pauseUntil > now()) break;
      }
      persist();
    })().finally(() => {
      flushing = null;
      schedule();
    });
    return flushing;
  }

  return {
    file,

    start() {
      if (!stopped) return;
      stopped = false;
      if (load()) persist();
      schedule();
      void flush().catch(() => {});
    },

    stop() {
      stopped = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    },

    flush,

    enqueue(raw) {
      const entry = normalizeEntry(raw);
      if (!entry) return false;
      const at = now();
      const previous = entries.get(entry.eventId);
      if (previous) {
        // 同一 eventId 只留一条：后来同 id 的载荷覆盖旧的，并把它拉回「马上可发」；
        // 入队时间、到期时间与失败次数都保留 —— 重复入队只换内容，不续 24 小时的期限。
        previous.instanceId = entry.instanceId || previous.instanceId;
        previous.payload = entry.payload;
        previous.nextAt = Math.min(previous.nextAt, at);
      } else {
        entries.set(entry.eventId, {
          ...entry,
          createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : at,
          expiresAt: Number.isFinite(raw.expiresAt) ? raw.expiresAt : (Number.isFinite(raw.createdAt) ? raw.createdAt : at) + ttlMs,
          nextAt: Number.isFinite(raw.nextAt) ? raw.nextAt : at,
        });
      }
      prune(at);
      persist();
      schedule();
      return true;
    },

    remove(eventId) {
      const id = typeof eventId === 'string' ? eventId : '';
      if (!id || !entries.delete(id)) return false;
      failureLogged.delete(id);
      persist();
      schedule();
      return true;
    },

    /** 按内容淘汰：同一张卡升级时把旧的占位帧从盘上拿掉，一个槽只留最新一帧。 */
    removeWhere(predicate) {
      if (typeof predicate !== 'function') return 0;
      let removed = 0;
      for (const [eventId, entry] of entries) {
        if (!predicate(entry)) continue;
        entries.delete(eventId);
        failureLogged.delete(eventId);
        removed += 1;
      }
      if (removed > 0) {
        persist();
        schedule();
      }
      return removed;
    },

    has(eventId) {
      return entries.has(typeof eventId === 'string' ? eventId : '');
    },

    size() {
      return entries.size;
    },

    /** 测试与诊断用：一份浅拷贝，改它不会动队列。 */
    snapshot() {
      return [...entries.values()].map((entry) => ({ ...entry }));
    },

    /**
     * 只读状态快照：不 prune、不落盘、不触发发送，只把此刻内存里的队列折成三格。
     *
     * `oldestAt` 是最早一条的入队时间（毫秒），队列空时为 null；`lastError` 是最近一次
     * 发送失败的 reason，成功一发后清空 —— 它回答的是「这轮积压为什么没走」，不是历史账。
     */
    status() {
      let oldestAt = null;
      for (const entry of entries.values()) {
        if (!Number.isFinite(entry.createdAt)) continue;
        if (oldestAt === null || entry.createdAt < oldestAt) oldestAt = entry.createdAt;
      }
      return { size: entries.size, oldestAt, lastError };
    },
  };
}

module.exports = {
  createPushOutbox,
  OUTBOX_VERSION,
  OUTBOX_TTL_MS,
  MAX_OUTBOX_ENTRIES,
  DEFAULT_RETRY_DELAYS_MS,
  MAX_SENDS_PER_FLUSH,
};
