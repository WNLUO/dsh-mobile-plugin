// 2026-12-13：公用中转保底线路的装配层——挂清单源与空连接、就绪写回 relay.json、换号 rebind。
// 与 MQTT 同构但绝对排在它之后：清单空/没连上就不上报线路、不写用户配置、用户完全无感。
// 稳定门面同 zeronews：热重载换 globalThis 上那份实现，路由/控制面持有的引用不变。
'use strict';

const { createManifestSource } = require('./manifest.cjs');
const { createConnectionManager } = require('./connection.cjs');
const { deviceLimiter } = require('./rate-limit.cjs');

const GLOBAL_KEY = '__dshPublicRelayCurrent';
const readCurrent = () => globalThis[GLOBAL_KEY] || null;
const REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;

const facade = {
  start: () => (readCurrent() ? readCurrent().start() : dormantStatus()),
  stop: () => (readCurrent() ? readCurrent().stop() : dormantStatus()),
  status: () => (readCurrent() ? readCurrent().status() : dormantStatus()),
  reconcile: () => (readCurrent() ? readCurrent().reconcile() : dormantStatus()),
  rebind: () => (readCurrent() ? readCurrent().rebind() : dormantStatus()),
};

function dormantStatus() {
  return { phase: 'off', connected: false, url: '', id: '', capabilities: [], connectedAt: 0, candidates: 0 };
}

/**
 * @param {object} options
 * @param {Function} options.mount 装配层逐块兜住挂载
 * @param {Function} options.warn
 * @param {object} options.settings createConfigStore 出来的那份（update 会落盘 + 通知上报）
 * @param {() => object} options.getState
 * @param {object} options.ctx
 * @param {string} options.name
 * @param {string[]} [options.manifestSources] 清单源；传空数组可关掉远端拉取（守卫用）
 * @param {Function} [options.fetchImpl] / [options.now] / [options.setTimer] / [options.clearTimer]
 * @param {string} [options.publicKey] 验签公钥（守卫注入测试公钥）
 * @param {number} [options.refreshIntervalMs] 清单刷新间隔（守卫用）
 * @param {number} [options.idleMs] 连接空闲断开时长（守卫用）
 * @param {Function} [options.WebSocketImpl] WSS 构造器（守卫注入假体）
 */
function mountPublicRelay(options) {
  const { mount, warn, settings, getState, ctx, name } = options;
  const injection = {
    ...(typeof options.WebSocketImpl === 'function' ? { WebSocketImpl: options.WebSocketImpl } : {}),
    ...(typeof options.setTimer === 'function' ? { setTimer: options.setTimer } : {}),
    ...(typeof options.clearTimer === 'function' ? { clearTimer: options.clearTimer } : {}),
    ...(typeof options.now === 'function' ? { now: options.now } : {}),
    ...(typeof options.TunnelImpl === 'function' ? { TunnelImpl: options.TunnelImpl } : {}),
    ...(typeof options.upstreamPortOf === 'function' ? { upstreamPortOf: options.upstreamPortOf } : {}),
    ...(typeof options.upstreamHostOf === 'function' ? { upstreamHostOf: options.upstreamHostOf } : {}),
    ...(typeof options.ipVersionPolicy === 'string' ? { ipVersionPolicy: options.ipVersionPolicy } : {}),
  };

  const sources = options.manifestSources === undefined
    ? undefined
    : (Array.isArray(options.manifestSources) ? options.manifestSources : []);
  const listSource = sources && sources.length > 0
    ? createManifestSource({
      sources,
      warn,
      ...(typeof options.fetchImpl === 'function' ? { fetchImpl: options.fetchImpl } : {}),
      ...(typeof options.now === 'function' ? { now: options.now } : {}),
      ...(typeof options.publicKey === 'string' ? { publicKey: options.publicKey } : {}),
    })
    : null;

  let lines = []; // 空表 = 休眠
  let manager = null;
  let lastStatusKey = '';
  let lastManifestKey = '';
  let wasConnected = false;
  let wasStarted = false;
  let onAllDisconnected = () => {};

  const buildManager = () => {
    if (manager) manager.stop();
    manager = createConnectionManager({
      lines,
      deviceIdOf: () => String((getState() || {}).instanceId || ''),
      onStatus: (st) => writeStatus(st),
      rateLimiter: deviceLimiter,
      warn,
      ...injection,
    });
  };
  buildManager();

  // 就绪状态写回运行时五格：providerLinesOf 从同一份 state 取公用中转线路，心跳/配对随即带上。
  // 只写这几格，绝不碰 relayUrl / relayUrls，也不进手机配置口。
  const writeStatus = (st) => {
    const next = {
      publicRelayConnected: st.connected === true,
      publicRelayUrl: st.connected === true ? String(st.url || '') : '',
      publicRelayConnectedAt: st.connected === true ? Number(st.connectedAt) || 0 : 0,
      publicRelayId: st.connected === true ? String(st.id || '') : '',
      publicRelayCapabilities: st.connected === true && Array.isArray(st.capabilities) ? st.capabilities.slice() : [],
    };
    const key = JSON.stringify(next);
    if (key === lastStatusKey) return;
    lastStatusKey = key;
    if (wasConnected && !next.publicRelayConnected) { try { onAllDisconnected(); } catch { /* 刷新失败不影响写回 */ } }
    wasConnected = next.publicRelayConnected;
    const state = getState() || {};
    if (state.publicRelayConnected === next.publicRelayConnected && state.publicRelayUrl === next.publicRelayUrl
      && state.publicRelayConnectedAt === next.publicRelayConnectedAt && state.publicRelayId === next.publicRelayId
      && JSON.stringify(state.publicRelayCapabilities || []) === JSON.stringify(next.publicRelayCapabilities)) return;
    void settings.update(next).catch((error) => warn('写回公用中转状态失败：%s', error && error.message ? error.message : error));
  };

  const status = () => (manager ? manager.status() : dormantStatus());

  /** 内容真变了才停旧起新；空表也是一次有效变更（从有服务器退回休眠）。 */
  const refreshManifest = async (force = false) => {
    if (!listSource || !wasStarted) return false;
    const result = await listSource.load(force);
    const nextLines = result && Array.isArray(result.lines) ? result.lines : [];
    const nextKey = JSON.stringify(nextLines);
    if (nextKey === lastManifestKey && !force) return false;
    lastManifestKey = nextKey;
    lines = nextLines;
    buildManager();
    if (wasStarted) manager.start();
    return true;
  };
  onAllDisconnected = () => { void refreshManifest(true); };

  const previous = readCurrent();
  if (previous && typeof previous.stop === 'function') {
    try { previous.stop(); } catch { /* 上一代已经没了 */ }
  }
  globalThis[GLOBAL_KEY] = {
    start: () => { if (manager) manager.start(); return status(); },
    stop: () => { if (manager) manager.stop(); return status(); },
    status,
    reconcile: () => { if (manager) manager.reconcile(); return status(); },
    rebind: () => { if (manager) manager.rebind(); return status(); },
  };

  mount('公用中转保底线路', () => ctx.effect(() => {
    wasStarted = true;
    void refreshManifest();
    const setTimer = typeof options.setTimer === 'function' ? options.setTimer : (fn, ms) => setTimeout(fn, ms);
    const clearTimer = typeof options.clearTimer === 'function' ? options.clearTimer : (t) => clearTimeout(t);
    const intervalMs = Number(options.refreshIntervalMs) > 0 ? options.refreshIntervalMs : REFRESH_INTERVAL_MS;
    let refreshTimer = null;
    let disposed = false;
    const scheduleRefresh = () => {
      if (!listSource || disposed) return;
      refreshTimer = setTimer(() => {
        refreshTimer = null;
        if (disposed) return;
        void refreshManifest();
        scheduleRefresh();
      }, intervalMs);
    };
    scheduleRefresh();
    return () => {
      wasStarted = false;
      disposed = true;
      if (refreshTimer !== null) clearTimer(refreshTimer);
      if (manager) manager.stop();
    };
  }, `${name}: public relay fallback`));

  return facade;
}

module.exports = { mountPublicRelay, GLOBAL_KEY, facade, dormantStatus, REFRESH_INTERVAL_MS };
