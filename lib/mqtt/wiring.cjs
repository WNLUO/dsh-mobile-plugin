// MQTT 保底线路装配：把 WSS 运行器挂进装配层，就绪状态写回 relay.json 随心跳上报。
// 稳定门面同 zeronews：就地重载换的是 globalThis 上那份实现，路由/控制面持有的引用不变。
// 2026-12-11：加 rebind——换号后强制重连，让订阅 topic 按新 instanceId 重算（旧连接一直不断会永远听旧 topic）。
// 2026-12-11：接远端 broker 清单——装配后异步拉、定时拉、全断拉；拉到就换表重连，拉不到用内置表。
// 2026-12-14：enabled:false 是显式 opt-out —— 不建 runner、不拉清单、不连公共 broker，并清掉上次残留的线路状态。
'use strict';

const { createMqttRunner } = require('./runner.cjs');
const { brokerGroupsOf, brokersOf, BROKERS } = require('./provision.cjs');
const { createBrokerListSource } = require('./remote-brokers.cjs');

const GLOBAL_KEY = '__dshMqttCurrent';
const readCurrent = () => globalThis[GLOBAL_KEY] || null;

/**
 * 远端 broker 清单源，按序回退，覆盖国内海外：
 *   1. GitHub `mqtt` release 资产（主源，gh 发布，不抢 latest；海外直连）
 *   2. gh-proxy 加速同一资产（国内 GitHub 直连不稳时）
 *   3. 官网静态副本（ai-hub.wnluo.com，全球兜底备份）
 * 清单没发布 / 拉不到 / 坏数据时回退内置表，保底线路不会因为清单服务挂掉而消失。
 * 用户在中国还是海外、走的是哪条 broker，都不需要关心——这张表对用户不可见。
 * 发布/更新清单走 tools/mqtt-brokers-release.mjs，发完逐条回读这三个地址验证。
 */
const BROKERS_RELEASE = 'https://github.com/WNLUO/dsh-mobile-plugin/releases/download/mqtt/mqtt-brokers.json';
const DEFAULT_BROKER_SOURCES = [
  BROKERS_RELEASE,
  `https://gh-proxy.org/${BROKERS_RELEASE}`,
  'https://ai-hub.wnluo.com/mqtt-brokers.json',
];
/** 清单刷新间隔：6 小时。清单很少变，没必要更频繁。 */
const REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;

const facade = {
  start: () => (readCurrent() ? readCurrent().start() : { phase: 'off', ready: false, brokerUrl: '' }),
  stop: () => (readCurrent() ? readCurrent().stop() : { phase: 'off', ready: false, brokerUrl: '' }),
  status: () => (readCurrent() ? readCurrent().status() : { phase: 'off', ready: false, brokerUrl: '', connectedAt: 0 }),
  reconcile: () => (readCurrent() ? readCurrent().reconcile() : { phase: 'off', ready: false, brokerUrl: '' }),
  // 换号后强制重连：reconcile 在已连接时直接返回，不会按新号重订阅；只有 stop+start 才会用新 instanceId 重算 topic。
  rebind: () => (readCurrent() ? readCurrent().rebind() : { phase: 'off', ready: false, brokerUrl: '' }),
};

/**
 * @param {object} options
 * @param {Function} options.mount 装配层逐块兜住挂载
 * @param {Function} options.warn
 * @param {object} options.settings createConfigStore 出来的那份（update 会落盘 + 通知上报）
 * @param {(notice:object)=>void} [options.onWakeup] 去重后的新通知；正文补拉由接线层负责，这里不碰本机 API
 * @param {() => object} options.getState
 * @param {object} options.ctx
 * @param {string} options.name
 * @param {string[]} [options.brokers] 可替换的 broker 表（内置/测试用）
 * @param {string[]} [options.brokerSources] 远端清单源；传空数组可关掉远端拉取（守卫用）
 * @param {boolean} [options.enabled] 显式 false = 关掉这条保底线路；缺省 / true 照旧装配
 * @param {number} [options.refreshIntervalMs] 清单刷新间隔（守卫用）
 * 其余 WebSocketImpl / setTimer / clearTimer / now / random 原样转给 runner（守卫注入）。
 */
function mountMqtt(options) {
  const { mount, warn, settings, getState, ctx, name } = options;
  // 显式关掉：停掉上一代（热重载时可能还在跑）、不建 runner / 定时器、不拉远端清单，门面报 off。
  // 上次连着留下的线路状态要清掉，否则手机仍会收到一条拨不通的 MQTT 候选。
  if (options.enabled === false) {
    const previous = readCurrent();
    if (previous && typeof previous.stop === 'function') {
      try { previous.stop(); } catch { /* 上一代已经没了 */ }
    }
    delete globalThis[GLOBAL_KEY];
    const state = getState() || {};
    if (state.mqttConnected === true || state.mqttUrl || state.mqttConnectedAt
      || (Array.isArray(state.mqttLines) && state.mqttLines.length > 0)) {
      void settings.update({ mqttConnected: false, mqttUrl: '', mqttConnectedAt: 0, mqttLines: [] })
        .catch((error) => warn('关闭 MQTT 保底后清理线路状态失败：%s', error && error.message ? error.message : error));
    }
    return facade;
  }
  const injection = {
    ...(typeof options.WebSocketImpl === 'function' ? { WebSocketImpl: options.WebSocketImpl } : {}),
    ...(typeof options.setTimer === 'function' ? { setTimer: options.setTimer } : {}),
    ...(typeof options.clearTimer === 'function' ? { clearTimer: options.clearTimer } : {}),
    ...(typeof options.now === 'function' ? { now: options.now } : {}),
    ...(typeof options.random === 'function' ? { random: options.random } : {}),
    ...(Array.isArray(options.retryDelays) ? { retryDelays: options.retryDelays } : {}),
    ...(Number(options.connectTimeoutMs) > 0 ? { connectTimeoutMs: options.connectTimeoutMs } : {}),
  };

  // 同一个公共平台内部节点互通，一组只连一个（否则一条请求被转两遍）；不同平台各连一条互为备份。
  // 这张表可被远端清单替换；替换时停旧起新，只对 MQTT 这一组动手。
  let groups = brokerGroupsOf(options.brokers);
  let items = []; // { runner, state }
  let lastKey = '';
  let currentListKey = JSON.stringify(groups); // 当前表的指纹，用来判断远端清单是否真变了
  let wasConnected = false; // 上一次有没有连上，用来抓「连通→全断」那一瞬触发一次清单刷新
  let onAllDisconnected = () => {}; // 装配后再接上刷新函数

  const buildRunners = () => {
    items = [];
    for (const group of groups) {
      const item = { runner: null, state: null };
      item.runner = createMqttRunner({
        brokers: group,
        instanceIdOf: () => String((getState() || {}).instanceId || ''),
        onWakeup: (notice) => { if (typeof options.onWakeup === 'function') options.onWakeup(notice); },
        onStatus: (st) => { item.state = st; writeStatus(); },
        warn,
        ...injection,
      });
      items.push(item);
    }
  };
  buildRunners();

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
    // 从「有线路连着」跌到「一条都没有」：此刻旧地址很可能已失效，触发一次远端清单刷新。
    if (wasConnected && !next.mqttConnected) { try { onAllDisconnected(); } catch { /* 刷新失败不影响状态写回 */ } }
    wasConnected = next.mqttConnected;
    const state = getState() || {};
    if (state.mqttConnected === next.mqttConnected && state.mqttUrl === next.mqttUrl
      && state.mqttConnectedAt === next.mqttConnectedAt
      && JSON.stringify(state.mqttLines || []) === JSON.stringify(lines)) return;
    void settings.update(next)
      .catch((error) => warn('写回 MQTT 线路状态失败：%s', error && error.message ? error.message : error));
  };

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
      notificationCount: sum('notificationCount'),
      duplicateCount: sum('duplicateCount'),
      lastWakeupAt: max('lastWakeupAt'),
      lastSessionId: stats.find((st) => st.lastSessionId)?.lastSessionId || '',
      lastSeq: stats.find((st) => st.lastSeq !== null)?.lastSeq ?? null,
      peers: items.map((item) => {
        const st = item.runner.status();
        return { ready: st.ready === true, url: st.brokerUrl || '', notificationCount: st.notificationCount, duplicateCount: st.duplicateCount };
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
  // 换号专用：先停后起。stop 断掉旧 topic 的订阅、作废旧 generation 的重连，start 用当前
  // instanceIdOf() 重算 topic 并重连。只重来 MQTT 这一组，不碰其它线路。
  const rebindAll = () => { stopAll(); return startAll(); };
  globalThis[GLOBAL_KEY] = { start: startAll, stop: stopAll, status, reconcile: reconcileAll, rebind: rebindAll };

  // 远端清单：没显式传源时用默认两份（生产）；传空数组关掉（守卫保持确定性）。
  const sources = options.brokerSources === undefined
    ? DEFAULT_BROKER_SOURCES
    : (Array.isArray(options.brokerSources) ? options.brokerSources : []);
  const listSource = sources.length > 0 ? createBrokerListSource({
    sources,
    warn,
    ...(typeof options.fetchImpl === 'function' ? { fetchImpl: options.fetchImpl } : {}),
    ...(typeof options.now === 'function' ? { now: options.now } : {}),
  }) : null;
  let wasStarted = false;

  /**
   * 拉一次远端清单；内容真变了才停旧起新，没变/拉失败都不动当前连接。
   * @param {boolean} [force] 全断那一刻传 true，绕过远端模块的 TTL 缓存真去拉一次。
   */
  const refreshBrokers = async (force = false) => {
    if (!listSource || !wasStarted) return false;
    const result = await listSource.load(force);
    if (!result || !Array.isArray(result.brokers) || result.brokers.length === 0) return false;
    const nextGroups = brokerGroupsOf(result.brokers);
    const nextKey = JSON.stringify(nextGroups);
    if (nextKey === currentListKey) return false;
    currentListKey = nextKey;
    groups = nextGroups;
    stopAll();
    buildRunners();
    startAll();
    return true;
  };
  onAllDisconnected = () => { void refreshBrokers(true); };

  // 自动档的队尾保底：装配即在，连不上只退避重试、不阻塞其它线路，也不开手机配置口。
  mount('MQTT 保底线路', () => ctx.effect(() => {
    wasStarted = true;
    startAll();
    // 装配后异步拉一次；定时再拉；从连通跌到全断也拉一次。刷新失败一律静默、保留当前表。
    void refreshBrokers();
    const intervalMs = Number(options.refreshIntervalMs) > 0 ? options.refreshIntervalMs : REFRESH_INTERVAL_MS;
    // 循环定时：回调里再排下一次（一次性定时器只刷新一次就停）。disposed 后不再续排。
    const setTimer = typeof options.setTimer === 'function' ? options.setTimer : (fn, ms) => setTimeout(fn, ms);
    const clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer : (t) => clearTimeout(t);
    let refreshTimer = null;
    let disposed = false;
    const scheduleRefresh = () => {
      if (!listSource || disposed) return;
      refreshTimer = setTimer(() => {
        refreshTimer = null;
        if (disposed) return;
        void refreshBrokers();
        scheduleRefresh();
      }, intervalMs);
    };
    scheduleRefresh();
    return () => {
      wasStarted = false;
      disposed = true;
      if (refreshTimer !== null) clearTimer(refreshTimer);
      stopAll();
    };
  }, `${name}: mqtt fallback runner`));

  return facade;
}

module.exports = { mountMqtt, GLOBAL_KEY, facade, DEFAULT_BROKER_SOURCES };
