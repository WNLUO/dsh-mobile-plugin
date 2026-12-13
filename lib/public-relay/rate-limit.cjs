// 2026-12-13：公用中转保底线路的按设备限流——1Mbps 令牌桶，插件端这一道闸（服务端另有一道）。
// 一口径：1Mbps = 1,000,000 bit/s = 125,000 byte/s；桶容量 = 1 秒量，按字节消耗；按设备分桶。
// 只在这里定义常量，服务端子代理按同一口径接；改口径要先跟四边对齐，别偷偷改一个数。
'use strict';

/** 1Mbps（十进制比特），与服务端同一口径。 */
const RATE_LIMIT_BPS = 1_000_000;
/** 每秒可发的字节数：1,000,000 / 8 = 125,000。 */
const BYTES_PER_SECOND = RATE_LIMIT_BPS / 8;
/** 桶容量取 1 秒量：突发最多 1 秒，之后只能按速率补。 */
const BUCKET_BYTES = BYTES_PER_SECOND;

function positiveNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * 单个令牌桶。`take(bytes)` 一次要取 n 字节，不够就整条拒（不部分放行），
 * 这样一条消息不会半截进隧道；`status()` 给当前余量，供状态/守卫读。
 */
function createTokenBucket(options = {}) {
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const capacity = positiveNumber(options.capacityBytes, BUCKET_BYTES);
  const refillPerSec = positiveNumber(options.refillPerSec, BYTES_PER_SECOND);
  let tokens = capacity;
  let last = now();

  function refill() {
    const at = now();
    const elapsed = Math.max(0, at - last);
    last = at;
    if (elapsed > 0) tokens = Math.min(capacity, tokens + (elapsed / 1000) * refillPerSec);
  }

  /** @returns {boolean} 够字节就扣下放行，否则一条都不发。 */
  function take(bytes) {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n <= 0) return true;
    refill();
    if (tokens < n) return false;
    tokens -= n;
    return true;
  }

  function status() {
    refill();
    return {
      capacityBytes: capacity,
      refillPerSec,
      availableBytes: Math.floor(tokens),
    };
  }

  return { take, status };
}

/**
 * 按设备分桶：同一个 deviceId 共用一个桶（一台设备 1Mbps，不是每条连接 1Mbps）。
 * 桶懒创建，设备换号后旧桶自然不再被访问；`reset` 只给守卫/换号收口用。
 */
function createDeviceRateLimiter(options = {}) {
  const factory = options.bucketFactory || createTokenBucket;
  const buckets = new Map();
  function bucketOf(deviceId) {
    const key = typeof deviceId === 'string' && deviceId ? deviceId : 'unknown';
    if (!buckets.has(key)) buckets.set(key, factory(options));
    return buckets.get(key);
  }
  return {
    take: (deviceId, bytes) => bucketOf(deviceId).take(bytes),
    status: (deviceId) => bucketOf(deviceId).status(),
    reset: (deviceId) => { buckets.delete(typeof deviceId === 'string' ? deviceId : 'unknown'); },
  };
}

/** 模块级单例：热重载换代时同一台设备的额度不重置（模块在内存里不卸载）。 */
const deviceLimiter = createDeviceRateLimiter();

module.exports = {
  RATE_LIMIT_BPS, BYTES_PER_SECOND, BUCKET_BYTES,
  createTokenBucket, createDeviceRateLimiter, deviceLimiter,
};
