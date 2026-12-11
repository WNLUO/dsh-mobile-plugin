// MQTT 保底线路的 broker 清单：有序、可替换；逐个连，第一个连上的作为当前线路。
// 候选池开大只为「总有一条能通」——谁能通用不在这里筛，本机网络不代表用户网络，交给用户侧实际选路判断。
'use strict';

/**
 * 内置 broker（顺序即重试顺序）：远端清单拉不到时的兜底，与 config/mqtt-brokers.json 保持一致。
 * 都是公开、免注册的 MQTT over WSS 端点；某条在某个地区/某个时刻连不上很正常，runner 逐条试、
 * 首通即用，坏地址只吃一次超时就退下一条。不要拿某一台机器的连通性当筛选门槛。
 */
const BROKERS = [
  'wss://broker-cn.emqx.io:8084/mqtt',
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
  'wss://test.mosquitto.org:8081/mqtt',
  'wss://mqtt.eclipseprojects.io:443/mqtt',
  'wss://broker.connectmq.com:8084/mqtt',
  'wss://broker.mqttx.io:8084/mqtt',
  'wss://broker.codenow.cn:8084/mqtt',
];

/**
 * 显示名只报一个中性的「MQTT」：用户不区分国内海外、也不关心走的是哪一家，
 * 保底线路对用户不可见（网络页/侧栏/诊断都已过滤）。表里没有的地址也统一叫 MQTT。
 */
const BROKER_LABELS = {};
/** 节点显示名；一律中性，不暴露平台/国家。 */
function labelOf() {
  return 'MQTT';
}

/**
 * 按「平台」分组：同一组互通只连一条（否则一条请求转两遍），不同组各连一条互为备份。
 * 清单可以很长，但常驻连接恒等于组数（现在 3 条），不随清单膨胀——这是「不能一直连所有节点」的落点。
 * 每组内多条是候选：runner 逐个试、首个连上的为当前线路，断了自动换下一条。
 * 新加的公共 broker 归到「其它」组，不要另起新组，免得常驻连接跟着涨。
 */
const BROKER_GROUPS = [
  ['wss://broker-cn.emqx.io:8084/mqtt', 'wss://broker.emqx.io:8084/mqtt'],
  ['wss://broker.hivemq.com:8884/mqtt'],
  [
    'wss://test.mosquitto.org:8081/mqtt',
    'wss://mqtt.eclipseprojects.io:443/mqtt',
    'wss://broker.connectmq.com:8084/mqtt',
    'wss://broker.mqttx.io:8084/mqtt',
    'wss://broker.codenow.cn:8084/mqtt',
  ],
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
 * 把候选表拆成「每组一条」的平台列表。显式传进来的地址按已知分组归位；
 * 表里没有的地址（新平台/自建）统一归进最后一个组当候选，不再各自成组——
 * 否则清单每加一个新地址就多一条常驻连接，与「常驻恒等于组数」的约定相悖。
 * 新地址进组后排在已知地址之后，runner 逐个试、首通即用，坏了才轮到它。
 */
function brokerGroupsOf(list) {
  const wanted = brokersOf(list);
  const groups = [];
  const placed = new Set();
  for (const group of BROKER_GROUPS) {
    const kept = group.filter((url) => wanted.includes(url));
    for (const url of kept) placed.add(url);
    if (kept.length) groups.push(kept);
  }
  // 表里没有的地址（新平台/自建）统一进一个「其它」组当候选，不各自成组——
  // 否则清单每加一个新地址就多一条常驻连接，违背「常驻恒等于组数」。
  // 同组内 runner 只订阅一条、逐个试、首通即用，不会一请求转两遍。
  const others = wanted.filter((url) => !placed.has(url));
  if (others.length) groups.push(others);
  return groups;
}

module.exports = { BROKERS, BROKER_GROUPS, BROKER_LABELS, labelOf, normalizeBrokerUrl, brokersOf, brokerGroupsOf };
