// 2026-12-19：出码时滤掉已退役的官方公用中转——只影响二维码，配置一个字不动，自建线路照旧。
// 清单与面板 `React/src/lib/format.ts` 的 RETIRED_RELAY_HOSTS 保持同一份，别处不要再抄一遍。
'use strict';

/**
 * 已退役的官方公用中转 host（2026-11-29 退役提交 b980b00）。
 *
 * 只在出配对码时用：老配置里残留的这些地址手机拨过去是死路（权威解析指向 127.0.0.1），
 * 留在码里只会让扫码先撞一次超时。**不清理配置文件**——用户可能把自建中转搭在同名域名上，
 * 11-29 撤掉「按域名清理配置」的决定继续有效，这里只是不写进二维码。
 *
 * 精确匹配 host、不认后缀 / 子串：`x.ai-hub-de-1.wnluo.com` 是用户自己的域名，不算退役。
 */
const RETIRED_PUBLIC_RELAY_HOSTS = new Set([
  'ai-hub-de-1.wnluo.com',
  'ai-hub-jd-1.wnluo.com',
  'dsh.iouf.cn',
  'dsh.yfyidc.cn',
]);

/** 这条中转地址是不是已退役的官方公用中转：读不动的地址算不是。 */
function isRetiredRelayUrl(url) {
  if (typeof url !== 'string' || !url.trim()) return false;
  try {
    return RETIRED_PUBLIC_RELAY_HOSTS.has(new URL(url.trim()).hostname.toLowerCase());
  } catch {
    return false;
  }
}

module.exports = { RETIRED_PUBLIC_RELAY_HOSTS, isRetiredRelayUrl };
