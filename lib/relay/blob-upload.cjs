// blob 分片逐片等落盘回执，背压保留当前片，关闭时拒绝未决上传。
// 新一轮先查中转保留的 offset，命中就从该片续发；老端不认查询帧则按超时从零开始。
// creds-only 续期在新中转上等一条 `credsOnly` 回执：ok:false 就是「中转上没有这条」。
'use strict';
const { performance } = require('node:perf_hooks');
const { T } = require('./protocol.js');

const CHUNK_BYTES = 48 * 1024;
const ACK_TIMEOUT_MS = 90_000;
// creds-only 回执的期限：一帧元数据往返，正常几百毫秒；等太久说明那条回执丢了。
const META_ACK_TIMEOUT_MS = 20_000;
const QUERY_TIMEOUT_MS = 2_000;
// 查询用独立的 id 段，避免和上传 id 撞号时被当成该片的 ack。
const QUERY_ID_BASE = 0x7000_0000;
const BUFFER_WAIT_MS = 30_000;
const LOW_WATER_BYTES = 8 * 1024 * 1024;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

class BlobUpload {
  constructor(tunnel) {
    this.tunnel = tunnel;
    this.capability = null;
    this.active = null;
    /** 等 creds-only 回执的那一发（注册回执里说 `credsAck` 的中转才有）。 */
    this.meta = null;
    this.nextId = 0;
    this.generation = 0;
    this.query = null;
    this.querySeq = 0;
  }
  configure(value) {
    this.close('blob connection changed');
    this.capability = value && Number.isSafeInteger(value.maxChunkBytes) && value.maxChunkBytes > 0
      && Number.isSafeInteger(value.maxBlobBytes) && value.maxBlobBytes > 0
      ? {
        maxChunkBytes: Math.min(CHUNK_BYTES, value.maxChunkBytes),
        maxBlobBytes: value.maxBlobBytes,
        // 中转说 creds-only 会回执：空 cipher 那一发要等它，才知道那条 blob 还在不在。
        credsAck: value.credsAck === true,
      } : null;
  }
  close(reason = 'blob tunnel closed') {
    this.generation += 1;
    this.capability = null;
    const pending = this.query;
    if (pending) { this.query = null; clearTimeout(pending.timer); pending.resolve(null); }
    const meta = this.meta;
    if (meta) { this.meta = null; clearTimeout(meta.timer); meta.reject(new Error(reason)); }
    this.active?.reject?.(new Error(reason));
    this.active = null;
  }
  onAck(id, value) {
    // creds-only 的回执借用同一个帧型，id 是这一发自己的：先认它，再走分片那套。
    // 认 id 就够了：等 creds-only 回执期间不可能有别的上传在途（`send` 单飞），id 又是逐发递增的。
    const meta = this.meta;
    if (meta && id === meta.id) {
      this.meta = null;
      clearTimeout(meta.timer);
      if (value && value.ok === true) meta.resolve({ ok: true, credsOnly: true });
      else if (value && value.credsOnly === true) meta.resolve({ ok: false, credsOnly: true, miss: true });
      // 队列满之类的中转回包不是 miss：这条 blob 可能还在，只是这次没确认。交给下一轮重试。
      else meta.resolve({ ok: false, credsOnly: true, miss: false, error: String(value && value.error ? value.error : 'unexpected acknowledgement') });
      return;
    }
    const query = this.query;
    if (query && query.id === id && value && value.query === true) {
      this.query = null;
      clearTimeout(query.timer);
      query.resolve(value);
      return;
    }
    const active = this.active;
    if (!active || active.id !== id || !active.resolve) return;
    if (!value || value.ok !== true) {
      active.reject(new Error(value?.error || 'blob upload rejected'));
    } else if (value.nextOffset !== active.expected || value.done !== active.final) {
      active.reject(new Error('invalid blob upload acknowledgement'));
    } else active.resolve(value);
  }
  /** 查中转保留的进度；无进度、老端不认帧、背压或关闭都回 null（调用方从零开始）。 */
  queryOffset() {
    if (!this.tunnel.connected) return Promise.resolve(null);
    this.querySeq = (this.querySeq + 1) % 0x1_0000;
    const id = QUERY_ID_BASE + this.querySeq;
    return new Promise(resolve => {
      const timeout = Number(this.tunnel.queryTimeoutMs) || QUERY_TIMEOUT_MS;
      const timer = setTimeout(() => {
        if (this.query && this.query.id === id) { this.query = null; resolve(null); }
      }, timeout);
      if (timer.unref) timer.unref();
      this.query = { id, resolve, timer };
      let result;
      try { result = this.tunnel.trySendJson(T.blobOffsetQuery, id, {}); }
      catch { result = 'error'; }
      if (result !== 'sent') {
        clearTimeout(timer);
        if (this.query && this.query.id === id) this.query = null;
        resolve(null);
      }
    });
  }
  async send(frame) {
    if (this.active || this.meta) throw new Error('blob upload already in progress');
    if (!this.tunnel.connected) throw new Error('blob tunnel not connected');
    // 旧节点没有能力回执：整包与续期都按原 id0 语义扔出去，sent 只表示进了 socket。
    if (!this.capability) {
      if (this.tunnel.trySendJson(T.blobPut, 0, frame) !== 'sent') throw new Error('blob send backpressure or closed');
      return { ok: true, legacy: true };
    }
    // 空 cipher 是 creds-only 续期。新中转会回一条 `credsOnly` 回执（见 sendCredsOnly），
    // 老中转没有这一格，照旧发完就算数。
    if (frame.cipher === '') {
      if (!this.capability.credsAck) {
        if (this.tunnel.trySendJson(T.blobPut, 0, frame) !== 'sent') throw new Error('blob send backpressure or closed');
        return { ok: true, legacy: true };
      }
      return this.sendCredsOnly(frame);
    }
    if (typeof frame.cipher !== 'string' || !/^[A-Za-z0-9_-]+={0,2}$/.test(frame.cipher)) throw new Error('invalid blob cipher');
    const bytes = Buffer.from(frame.cipher, 'base64url');
    const capability = this.capability;
    if (!bytes.length || bytes.length > capability.maxBlobBytes) throw new Error('blob exceeds relay limit');
    const generation = this.generation;
    const progress = await this.queryOffset();
    if (generation !== this.generation || !this.tunnel.connected) throw new Error('blob tunnel closed');
    let start = 0;
    let resumeId = null;
    if (progress && progress.ok === true && progress.scope === frame.scope && progress.key === frame.key
      && progress.total === bytes.length && Number.isSafeInteger(progress.offset)) {
      // done 的记录 offset 已等于 total，落到下面的从零开始：新一轮可能带更新过的 creds。
      if (progress.offset > 0 && progress.offset < bytes.length
        && Number.isSafeInteger(progress.id) && progress.id > 0 && progress.id <= 0xffffffff) {
        start = progress.offset;
        resumeId = progress.id;
      }
    }
    if (resumeId !== null) this.nextId = Math.max(this.nextId, resumeId >>> 0);
    this.nextId = this.nextId >= 0xffffffff ? 1 : this.nextId + 1;
    const active = { id: resumeId ?? this.nextId, resolve: null, reject: null };
    this.active = active;
    try {
      let first = true;
      for (let offset = start; offset < bytes.length;) {
        const end = Math.min(bytes.length, offset + capability.maxChunkBytes);
        const final = end === bytes.length;
        const chunk = { offset, total: bytes.length, final, cipher: bytes.subarray(offset, end).toString('base64url') };
        if (first) { Object.assign(chunk, { scope: frame.scope, key: frame.key, creds: frame.creds }); first = false; }
        await this.sendChunk(active, chunk, end, final, generation);
        offset = end;
        // 每片交还事件循环，HTTP/WS泵和控制帧都有发送机会。
        await delay(0);
      }
      return { ok: true, done: true, resumed: start > 0 };
    } finally {
      if (this.active === active) this.active = null;
    }
  }
  /**
   * 只换元数据的投放：等一条 `credsOnly` 回执。
   *
   * 用**非零 id** 发：中转只把 `blobPut` 里 id≠0 的回执路由给上传机（id=0 是旧协议整包投放，
   * 那边照旧没有回执）。空 cipher + 任意 id 在中转眼里就是「只换元数据、要一条回执」。
   *
   * 回执 `ok:false`（中转上没有这条：被 TTL 收了 / 重启过）**正常返回** `{ok:false,miss:true}`，
   * 不抛错——它是「正文该重推」的约定信号，不是链路故障；上层据此清掉已推指纹。
   * 等不到回执才抛错（老中转不回、或回执丢了），下一轮续期会重来。
   */
  sendCredsOnly(frame) {
    this.nextId = this.nextId >= 0xffffffff ? 1 : this.nextId + 1;
    const id = this.nextId;
    return new Promise((resolve, reject) => {
      const pending = { id, resolve, reject, timer: null };
      pending.timer = setTimeout(() => {
        if (this.meta === pending) { this.meta = null; reject(new Error('blob creds-only acknowledgement timeout')); }
      }, META_ACK_TIMEOUT_MS);
      if (pending.timer.unref) pending.timer.unref();
      this.meta = pending;
      let result;
      try { result = this.tunnel.trySendJson(T.blobPut, id, frame); }
      catch { result = 'error'; }
      if (result === 'sent') return;
      if (this.meta === pending) this.meta = null;
      clearTimeout(pending.timer);
      reject(new Error(result === 'backpressure' ? 'blob send backpressure or closed' : 'blob send failed'));
    });
  }
  async sendChunk(active, chunk, expected, final, generation) {
    const deadline = performance.now() + BUFFER_WAIT_MS;
    active.waiting = true;
    while (true) {
      if (generation !== this.generation || !this.tunnel.connected) throw new Error('blob tunnel closed');
      if (performance.now() >= deadline) throw new Error('blob send backpressure timeout');
      if (Number(this.tunnel.ws?.bufferedAmount || 0) > LOW_WATER_BYTES) { await delay(25); continue; }
      // 先挂回执再发，允许同进程测试/快速回执；未发送的片没有丢失或前移offset。
      let timer;
      const ack = new Promise((resolve, reject) => {
        active.expected = expected;
        active.final = final;
        active.resolve = resolve;
        active.reject = reject;
        timer = setTimeout(() => reject(new Error('blob acknowledgement timeout')), ACK_TIMEOUT_MS);
      });
      const result = this.tunnel.trySendJson(T.blobPut, active.id, chunk);
      if (result === 'sent') {
        active.waiting = false;
        try { return await ack; }
        finally { clearTimeout(timer); active.resolve = null; active.reject = null; }
      }
      clearTimeout(timer);
      active.resolve = null;
      active.reject = null;
      if (result !== 'backpressure') throw new Error('blob send failed');
      await delay(25);
    }
  }
}
module.exports = { BlobUpload, CHUNK_BYTES, QUERY_TIMEOUT_MS };
