// MQTT 保底线路装配：把 WSS 运行器挂进装配层，就绪状态写回 relay.json 随心跳上报。
// 稳定门面同 zeronews：就地重载换的是 globalThis 上那份实现，路由/控制面持有的引用不变。
'use strict';

const { createMqttRunner } = require('./runner.cjs');
const { brokerGroupsOf, brokersOf } = require('./provision.cjs');

const GLOBAL_KEY = '__dshMqttCurrent';
const readCurrent = () => globalThis[GLOBAL_KEY] || null;

const facade = {
  start: () => (readCurrent() ? readCurrent().start() : { phase: 'off', ready: false, brokerUrl: '' }),
  stop: () => (readCurrent() ? readCurrent().stop() : { phase: 'off', ready: false, brokerUrl: '' }),
  status: () => (readCurrent() ? readCurrent().status() : { phase: 'off', ready: false, brokerUrl: '', connectedAt: 0 }),
  reconcile: () => (readCurrent() ? readCurrent().reconcile() : { phase: 'off', ready: false, brokerUrl: '' }),
};

/**
 * @param {object} options
 * @param {Function} options.mount 装配层逐块兜住挂载
 * @param {Function} options.warn
 * @param {object} options.settings createConfigStore 出来的那份（update 会落盘 + 通知上报）
 * @param {() => object} options.getState
 * @param {object} options.ctx
 * @param {string} options.name
 * @param {() => number} [options.portOf] 本机移动 API 的实绑端口
 * @param {string[]} [options.brokers] 可替换的 broker 表
 * 其余 WebSocketImpl / upstream / setTimer / clearTimer / now / random 等原样转给 runner（守卫注入）。
 */
function mountMqtt(options) {
  const { mount, warn, settings, getState, ctx, name } = options;
  const portOf = typeof options.portOf === 'function'
    ? () => Number(options.portOf()) || Number(getState().lanPort) || 0
    : () => Number(getState().lanPort) || 0;
  // 同一个公共平台内部节点是互通的（EMQX 国内与海外实测互相收得到），一组只连一个，
  // 否则一条请求会被转发两遍；不同平台各连一条，互不相通，坏了还有别的。
  const groups = brokerGroupsOf(options.brokers);
  const items = []; // { runner, state }
  let lastKey = '';

  const connectionsOf = () => items
    .filter((item) => item.state && item.state.ready === true)
    .map((item) => ({ url: String(item.state.brokerUrl || ''), connectedAt: Number(item.state.connectedAt) || 0 }))
    .filter((line) => line.url);

  // 就绪状态写回状态层：providerLinesOf 从同一份 state 取 MQTT 线路，心跳/配对随即带上。
  // 某个平台断了只摘它自己那条，别把其它平台一起清掉。
  const writeStatus = () => {
    const lines = connectionsOf();
    const primary = lines[0] || null;
    const next = {
      mqttConnected: lines.length > 0,
      mqttUrl: primary ? primary.url : '',
      mqttConnectedAt: primary ? primary.connectedAt : 0,
      mqttLines: lines,
    };
    const key = JSON.stringify(next);
    if (key === lastKey) return;
    lastKey = key;
    const state = getState() || {};
    if (state.mqttConnected === next.mqttConnected && state.mqttUrl === next.mqttUrl
      && state.mqttConnectedAt === next.mqttConnectedAt
      && JSON.stringify(state.mqttLines || []) === JSON.stringify(lines)) return;
    void settings.update(next)
      .catch((error) => warn('写回 MQTT 线路状态失败：%s', error && error.message ? error.message : error));
  };

  const injection = {
    ...(typeof options.WebSocketImpl === 'function' ? { WebSocketImpl: options.WebSocketImpl } : {}),
    ...(typeof options.upstream === 'function' ? { upstream: options.upstream } : {}),
    ...(typeof options.setTimer === 'function' ? { setTimer: options.setTimer } : {}),
    ...(typeof options.clearTimer === 'function' ? { clearTimer: options.clearTimer } : {}),
    ...(typeof options.now === 'function' ? { now: options.now } : {}),
    ...(typeof options.random === 'function' ? { random: options.random } : {}),
    ...(Array.isArray(options.retryDelays) ? { retryDelays: options.retryDelays } : {}),
    ...(Number(options.connectTimeoutMs) > 0 ? { connectTimeoutMs: options.connectTimeoutMs } : {}),
  };

  for (const group of groups) {
    const item = { runner: null, state: null };
    item.runner = createMqttRunner({
      brokers: group,
      instanceIdOf: () => String((getState() || {}).instanceId || ''),
      portOf,
      onStatus: (st) => { item.state = st; writeStatus(); },
      warn,
      ...injection,
    });
    items.push(item);
  }

  /** 对外状态：`connections` 是各平台当前这条活动会话，计数每次现取。 */
  const status = () => {
    const lines = connectionsOf();
    const first = lines[0] || null;
    const stats = items.map((item) => item.runner.status());
    const failed = stats.find((st) => st.error);
    const sum = (key) => stats.reduce((n, st) => n + (Number(st[key]) || 0), 0);
    const max = (key) => stats.reduce((n, st) => Math.max(n, Number(st[key]) || 0), 0);
    return {
      phase: first ? 'connected' : (stats.some((st) => st.phase === 'connecting') ? 'connecting' : 'error'),
      running: Boolean(first),
      ready: Boolean(first),
      brokerUrl: first ? first.url : '',
      connectedAt: first ? first.connectedAt : 0,
      connections: lines,
      brokers: groups.flat(),
      groups,
      error: first ? '' : (failed ? failed.error : ''),
      retrying: stats.some((st) => st.retrying),
      requestCount: sum('requestCount'),
      lastForwardMs: max('lastForwardMs'),
      avgForwardMs: sum('requestCount') > 0 ? Math.round(sum('totalForwardMs') / sum('requestCount')) : 0,
      peers: items.map((item) => {
        const st = item.runner.status();
        return { ready: st.ready === true, url: st.brokerUrl || '', requestCount: st.requestCount, lastForwardMs: st.lastForwardMs, avgForwardMs: st.avgForwardMs };
      }),
    };
  };

  // 热重载时先把上一代停掉：旧 runner 不 stop 就会继续占着 broker 订阅，一条请求被转两遍。
  const previous = readCurrent();
  if (previous && typeof previous.stop === 'function') {
    try { previous.stop(); } catch { /* 上一代已经没了 */ }
  }

  const startAll = () => { for (const item of items) item.runner.start(); return status(); };
  const stopAll = () => { for (const item of items) item.runner.stop(); return status(); };
  const reconcileAll = () => { for (const item of items) item.runner.reconcile(); return status(); };
  globalThis[GLOBAL_KEY] = { start: startAll, stop: stopAll, status, reconcile: reconcileAll };

  // 自动档的队尾保底：装配即在，连不上只退避重试、不阻塞其它线路，也不开手机配置口。
  mount('MQTT 保底线路', () => ctx.effect(() => {
    startAll();
    return () => { stopAll(); };
  }, `${name}: mqtt fallback runner`));

  return facade;
}

module.exports = { mountMqtt, GLOBAL_KEY, facade };
