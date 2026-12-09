// MQTT 保底线路的 broker 清单：有序、可替换；逐个连，第一个连上的作为当前线路。
// 第一版内置两家公共 EMQX WSS 端点，后续配置化只换这张表，不动协议与接线。
'use strict';

/**
 * 内置 broker（顺序即重试顺序）：国内节点在前、海外节点在后。
 * 每条都是 MQTT over WSS 的订阅地址；手机端用同一张表派生 topic，不需要下发。
 */
const BROKERS = [
  'wss://broker-cn.emqx.io:8084/mqtt',
  'wss://broker.emqx.io:8084/mqtt',
];

/** WSS 地址的形状校验：只收 wss:// 且带主机名，别把脏值塞进连接流程。 */
function normalizeBrokerUrl(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!/^wss:\/\/[^\s/]+/i.test(raw)) return '';
  try { return new URL(raw).hostname ? raw : ''; } catch { return ''; }
}

/**
 * 实际要试的 broker 列表：显式给的（逐个规整、去重）优先，否则用内置表。
 * 全被规整掉时回内置表——「一个都没有」比「连不上」更难查，别让配置写空把线路悄悄没了。
 */
function brokersOf(list) {
  if (Array.isArray(list)) {
    const out = [];
    for (const item of list) {
      const url = normalizeBrokerUrl(item);
      if (url && !out.includes(url)) out.push(url);
    }
    if (out.length) return out;
  }
  return BROKERS.slice();
}

module.exports = { BROKERS, normalizeBrokerUrl, brokersOf };
