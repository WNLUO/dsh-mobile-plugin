// MQTT 保底线路装配：把 WSS 运行器挂进装配层，就绪状态写回 relay.json 随心跳上报。
// 稳定门面同 zeronews：就地重载换的是 globalThis 上那份实现，路由/控制面持有的引用不变。
'use strict';

const { createMqttRunner } = require('./runner.cjs');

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

  // 就绪状态写回状态层：providerLinesOf 从同一份 state 取 MQTT 线路，心跳/配对随即带上。
  // 掉线、全断、主动停都把三格一起清，别让手机拨一个已经没连着的 broker。
  const writeStatus = (st) => {
    const state = getState() || {};
    const connected = st.ready === true;
    const url = connected ? String(st.brokerUrl || '') : '';
    const at = connected ? Number(st.connectedAt) || 0 : 0;
    if (state.mqttConnected === connected && state.mqttUrl === url && state.mqttConnectedAt === at) return;
    void settings.update({ mqttConnected: connected, mqttUrl: url, mqttConnectedAt: at })
      .catch((error) => warn('写回 MQTT 线路状态失败：%s', error && error.message ? error.message : error));
  };

  const runner = createMqttRunner({
    brokers: options.brokers,
    instanceIdOf: () => String((getState() || {}).instanceId || ''),
    portOf,
    onStatus: writeStatus,
    warn,
    ...(typeof options.WebSocketImpl === 'function' ? { WebSocketImpl: options.WebSocketImpl } : {}),
    ...(typeof options.upstream === 'function' ? { upstream: options.upstream } : {}),
    ...(typeof options.setTimer === 'function' ? { setTimer: options.setTimer } : {}),
    ...(typeof options.clearTimer === 'function' ? { clearTimer: options.clearTimer } : {}),
    ...(typeof options.now === 'function' ? { now: options.now } : {}),
    ...(typeof options.random === 'function' ? { random: options.random } : {}),
    ...(Array.isArray(options.retryDelays) ? { retryDelays: options.retryDelays } : {}),
    ...(Number(options.connectTimeoutMs) > 0 ? { connectTimeoutMs: options.connectTimeoutMs } : {}),
  });

  globalThis[GLOBAL_KEY] = { start: runner.start, stop: runner.stop, status: runner.status, reconcile: runner.reconcile };

  // 自动档的队尾保底：装配即在，连不上只退避重试、不阻塞其它线路，也不开手机配置口。
  mount('MQTT 保底线路', () => ctx.effect(() => {
    runner.start();
    return () => { runner.stop(); };
  }, `${name}: mqtt fallback runner`));

  return facade;
}

module.exports = { mountMqtt, GLOBAL_KEY, facade };
