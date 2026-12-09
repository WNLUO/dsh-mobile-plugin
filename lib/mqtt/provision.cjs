// MQTT 保底线路的 broker 清单：有序、可替换；逐个连，第一个连上的作为当前线路。
// 第一版内置两家公共 EMQX WSS 端点，后续配置化只换这张表，不动协议与接线。
'use strict';

/**
 * 内置 broker（顺序即重试顺序）：国内节点在前、海外节点在后。
 * 每条都是 MQTT over WSS 的订阅地址；手机端用同一张表派生 topic，不需要下发。
 */
const BROKERS = [
  'wss://broker-cn.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
  'wss://test.mosquitto.org:8081/mqtt',
  'wss://broker.emqx.io:8084/mqtt',
];

/**
 * 网络页上的显示名：多个节点同时上报时，用户得能分清走的是哪一家。
 * 表里没有的自建地址统一叫「MQTT」，由界面的主机名兜底区分。
 */
const BROKER_LABELS = {
  'wss://broker-cn.emqx.io:8084/mqtt': 'MQTT EMQX',
  'wss://broker.hivemq.com:8884/mqtt': 'MQTT HiveMQ',
  'wss://test.mosquitto.org:8081/mqtt': 'MQTT Mosquitto',
  'wss://broker.emqx.io:8084/mqtt': 'MQTT EMQX 海外',
};

/** 节点显示名；未知地址回 `MQTT`。 */
function labelOf(value) {
  return BROKER_LABELS[normalizeBrokerUrl(value)] || 'MQTT';
}

/**
 * 按「平台」分组：同一组里的节点是互通的（EMQX 国内与海外实测互相收得到），
 * 一组只连一个；不同组各连一条，互不重复。池子多开就是为了「一条坏了还有别的」。
 */
const BROKER_GROUPS = [
  ['wss://broker-cn.emqx.io:8084/mqtt', 'wss://broker.emqx.io:8084/mqtt'],
  ['wss://broker.hivemq.com:8884/mqtt'],
  ['wss://test.mosquitto.org:8081/mqtt'],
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

/**
 * 把候选表拆成「每组一条」的平台列表。显式传进来的地址表按已知分组归位，
 * 表里没有的地址各自成一组（自建 broker 不会被并进公共平台那组）。
 */
function brokerGroupsOf(list) {
  const wanted = new Set(brokersOf(list));
  const groups = [];
  for (const group of BROKER_GROUPS) {
    const kept = group.filter((url) => wanted.has(url));
    if (kept.length) groups.push(kept);
  }
  for (const url of wanted) {
    if (!groups.some((group) => group.includes(url))) groups.push([url]);
  }
  return groups;
}

module.exports = { BROKERS, BROKER_GROUPS, BROKER_LABELS, labelOf, normalizeBrokerUrl, brokersOf, brokerGroupsOf };
