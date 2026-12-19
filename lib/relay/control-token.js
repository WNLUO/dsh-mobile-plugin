// 2026-12-19：内置总控入口下线——地址改由 relay.json 的 controlUrl 给，留空即关闭：不拨号、不下发令牌、不发推送。
// 2026-12-18：identity_conflict 连续出现就调 onIdentityConflict 换身份自愈，不再当普通错误无限退避。
// 2026-12-17：恢复离线推送最小链路——只连总控 /ws/device 取设备令牌，不恢复地址上报。
'use strict';

/**
 * 总控（地址目录）设备令牌客户端（最小集）。
 *
 * 离线推送只需要两样东西：总控入口与这台实例的设备令牌。宿主连上
 * `wss://<总控>/ws/device`、报一条**空载荷**的注册帧，总控回执里带着写令牌与读令牌；
 * 令牌落盘在 `relay.json`（`controlToken` / `controlReadToken`），插件重启后照样带得上，
 * 并经手机心跳与配对回包交给 App —— App 用它登记推送令牌（`POST /push/token`），
 * 宿主自己用它请求发通知（`POST /push/send`）。
 *
 * 地址目录上报（把本机连接地址加密上报、手机换网后反查、线路切换、总控转达的「请自检」）
 * 已由产品下线，这里**不做**：注册帧载荷固定为空串，不计算地址、不加密、不发 update，
 * 也不回应 `ask`。总控照旧会建一条设备记录，但里面没有可用的连接地址。
 *
 * 断开按 1/2/4/…/30 秒指数退避重连（±20% 抖动）；心跳用协议层 ping，45 秒没 pong 就重连。
 * 唯一的例外是 `identity_conflict`：那是「这台实例号的令牌和总控存的对不上」（本机令牌丢了、
 * 或同一 instanceId 被别处先占），退避重试一万次也还是同一个答案，只能换身份（见
 * `relay/identity-rotate.cjs`）。连续收到几次就走 `onIdentityConflict`，换完立刻用新号重拨。
 * 拿不到令牌时手机那三格 `control` 就不下发，App 安静跳过 —— 推送是增强，不是唯一通道。
 */

const WebSocket = require('ws');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { outboundAgentFor } = require('./net-family.cjs');

/**
 * 内置总控入口。地址目录已经下线，插件里不再留它的地址：入口由 `relay.json` 的 `controlUrl` 给，
 * 空串 = 关闭（不拨号、不下发令牌、不发推送）。以后换新的总控，把地址填进配置即可，代码不用动。
 * `DSH_CONTROL_URL` 只作本机覆盖（调试 / 自建）。
 */
const CONTROL_BASE_URL = normalizeControlBaseUrl(process.env.DSH_CONTROL_URL);
const HANDSHAKE_TIMEOUT_MS = 10_000;
const HEARTBEAT_INTERVAL_MS = 15_000;
const PONG_TIMEOUT_MS = 45_000;
// 连续几次 identity_conflict 才换身份：换号会把已配对手机的实例号迁走，不是一次网络抖动
// 该触发的动作。窗口按 15 分钟算：总控对未授权注册按 IP 记账（burst 5、每 300 秒补 1），
// 额度耗尽时握手在升级前就被 429 挡掉，冲突帧得等额度补上才拿得到，三次冲突因此可能隔好
// 几分钟——1 分钟窗口会把它们冲散，永远攒不够。
const IDENTITY_CONFLICT_THRESHOLD = 3;
const IDENTITY_CONFLICT_WINDOW_MS = 15 * 60_000;
// 换完若还冲突，10 分钟内不再换，避免在冲突里反复换号放大。
const IDENTITY_CONFLICT_COOLDOWN_MS = 10 * 60_000;

/** 只认 http(s) 且有主机名的入口；其余一律当没配。末尾斜杠去掉，拼接时统一。 */
function normalizeControlBaseUrl(value) {
  const raw = typeof value === 'string' ? value.trim().replace(/\/+$/, '') : '';
  if (!/^https?:\/\/[^\s/]+/i.test(raw)) return '';
  try { return new URL(raw).hostname ? raw : ''; } catch { return ''; }
}

/** 这台宿主此刻该连的总控入口：环境变量优先，其次若 `controlReportEnabled !== false` 且有 `relay.json` 的 `controlUrl`；空 = 关闭。 */
function controlBaseUrlOf(state) {
  if (state && state.controlReportEnabled === false) return '';
  return normalizeControlBaseUrl(process.env.DSH_CONTROL_URL || (state && state.controlUrl));
}

/** https→wss、http→ws。总控的 WebSocket 端点挂在同一前缀下（测试用本地 http 端口）。 */
function controlWsUrl(base = CONTROL_BASE_URL) {
  return String(base).replace(/^https:/i, 'wss:').replace(/^http:/i, 'ws:');
}

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * 手机心跳 / 配对回包里的 `control` 三格：`{url, token, readToken?}`。
 *
 * 没有设备令牌（还没连上总控、或总控拒了注册）就回 `null`：App 见到空值保持原样，
 * 不会拿中转凭据硬凑一个推送登记。
 */
function controlSnapshotOf(state, baseUrl = controlBaseUrlOf(state)) {
  const token = trimmed(state && state.controlToken);
  const url = normalizeControlBaseUrl(baseUrl);
  // 没配入口（总控已下线）就没有可下发的地址：与「还没拿到令牌」同一种形状，App 安静跳过。
  if (!token || !url) return null;
  const readToken = trimmed(state && state.controlReadToken);
  return {
    url,
    token,
    ...(readToken ? { readToken } : {}),
  };
}

/** 打 `POST /push/send` 的目标：没有令牌或实例号回 `null`，调用方据此安静跳过。 */
function controlPushTargetOf(state, baseUrl = controlBaseUrlOf(state)) {
  const snapshot = controlSnapshotOf(state, baseUrl);
  const instanceId = trimmed(state && state.instanceId);
  return snapshot && instanceId ? { baseUrl: snapshot.url, token: snapshot.token, instanceId } : null;
}

/**
 * @param {object} options
 * @param {() => object} options.getState 宿主状态取值器（令牌就地写进它）
 * @param {() => void} [options.persist] 令牌变了之后落盘（通常是 `core.saveState(state)`）
 * @param {(message: string) => void} [options.log] 失败日志；不抛错
 * @param {() => number} [options.random] 退避抖动来源，测试可注入固定值
 * @param {string} [options.baseUrl] 总控入口覆盖（测试用本地端口）
 * @param {() => string} [options.baseUrlOf] 现读总控入口（配置改了不必重建客户端）；空串 = 关闭
 * @param {() => unknown} [options.onIdentityConflict] 连续身份冲突时调一次（装配层接换身份）
 */
function createControlTokenClient(options = {}) {
  const getState = typeof options.getState === 'function' ? options.getState : () => options.state || {};
  const persist = typeof options.persist === 'function' ? options.persist : () => {};
  const log = typeof options.log === 'function' ? options.log : () => {};
  const random = typeof options.random === 'function' ? options.random : Math.random;
  const onIdentityConflict = typeof options.onIdentityConflict === 'function' ? options.onIdentityConflict : null;
  // 入口每次现读：配置里改地址 / 清空都立刻生效，不用重建客户端。
  const baseUrlOf = typeof options.baseUrlOf === 'function'
    ? options.baseUrlOf
    : () => (options.baseUrl !== undefined ? options.baseUrl : controlBaseUrlOf(getState()));
  const currentBaseUrl = () => normalizeControlBaseUrl(baseUrlOf());

  let sock = null;
  let dialedBaseUrl = '';
  let running = false;
  let connected = false;
  let attempt = 0;
  let reconnectTimer = null;
  let releaseSocket = null;
  // 身份冲突的连续计数与冷却：只在这一条错误码上累计；registered 清零 —— 对端认下了这个身份，
  // 之前那串冲突账就作废，别让它顺着很久以后的一次冲突接着数。
  let identityConflictStreak = 0;
  let identityConflictWindowStart = 0;
  let identityConflictCooldownUntil = 0;

  /** 记一次身份冲突；这一串的第一次到现在还在窗口内、攒够阈值就调一次换身份，并进入冷却。 */
  function noteIdentityConflict() {
    if (!onIdentityConflict) return;
    const now = Date.now();
    if (now < identityConflictCooldownUntil) return;
    // 距这一串的第一次已经超出窗口就从这一次重新起算；只看相邻两次的间隔会把拖得很长的
    // 冲突串一直数下去。
    if (!identityConflictStreak || now - identityConflictWindowStart > IDENTITY_CONFLICT_WINDOW_MS) {
      identityConflictStreak = 0;
      identityConflictWindowStart = now;
    }
    identityConflictStreak += 1;
    if (identityConflictStreak < IDENTITY_CONFLICT_THRESHOLD) return;
    identityConflictStreak = 0;
    identityConflictCooldownUntil = now + IDENTITY_CONFLICT_COOLDOWN_MS;
    try { onIdentityConflict(); } catch { /* 换身份失败照旧按退避重连，下一轮再记 */ }
  }

  function snapshot() {
    return controlSnapshotOf(getState(), currentBaseUrl());
  }

  /** 拨号前从当前状态现读：外壳注入状态 / 换身份都晚于建客户端，建时读一次会一直用空令牌。 */
  function connect() {
    if (!running || sock) return;
    // 没配入口（总控已下线）就一次都不拨：这里不是「连不上」，是这台宿主根本没开这一路。
    const baseUrl = currentBaseUrl();
    if (!baseUrl) return;
    const state = getState();
    const instanceId = trimmed(state.instanceId);
    if (!instanceId) return;
    const token = trimmed(state.controlToken);
    const query = `instanceId=${encodeURIComponent(instanceId)}${token ? `&token=${encodeURIComponent(token)}` : ''}`;
    const url = `${controlWsUrl(baseUrl)}/ws/device?${query}`;
    dialedBaseUrl = baseUrl;
    let ws;
    try {
      const agent = outboundAgentFor(state.ipVersionPolicy, /^wss:/i.test(url));
      ws = agent ? new WebSocket(url, { agent }) : new WebSocket(url);
    } catch {
      log('control: dial failed');
      scheduleReconnect();
      return;
    }
    sock = ws;
    connected = false;
    let handshakeTimer = null;
    let heartbeatTimer = null;
    let lastPong = 0;
    const send = (message) => {
      if (sock === ws && ws.readyState === 1) {
        try { ws.send(JSON.stringify(message)); } catch { /* 发送失败交给 close 事件重连 */ }
      }
    };
    const retire = (retry = true) => {
      clearTimeout(handshakeTimer);
      clearTimeout(heartbeatTimer);
      handshakeTimer = null;
      heartbeatTimer = null;
      if (sock !== ws) return;
      connected = false;
      sock = null;
      releaseSocket = null;
      try { ws.terminate(); } catch { /* 已关闭 */ }
      if (retry) scheduleReconnect();
    };
    releaseSocket = retire;
    handshakeTimer = setTimeout(() => { if (sock === ws) retire(); }, HANDSHAKE_TIMEOUT_MS);
    handshakeTimer.unref?.();
    const scheduleHeartbeat = () => {
      heartbeatTimer = setTimeout(() => {
        heartbeatTimer = null;
        if (!running || sock !== ws) return;
        if (ws.readyState !== 1 || performance.now() - lastPong >= PONG_TIMEOUT_MS) { retire(); return; }
        try { ws.ping(); } catch { retire(); return; }
        scheduleHeartbeat();
      }, HEARTBEAT_INTERVAL_MS);
      heartbeatTimer.unref?.();
    };
    ws.on('pong', () => { if (sock === ws && connected) lastPong = performance.now(); });
    ws.addEventListener('open', () => {
      if (sock !== ws || !running) return;
      clearTimeout(handshakeTimer);
      handshakeTimer = null;
      connected = true;
      lastPong = performance.now();
      scheduleHeartbeat();
      // 注册帧的载荷固定为空串：本客户端只取令牌，不上报任何地址。
      // 退避不在这里清零——连接可能刚 open 就被总控拒掉，收到 registered 才算真成功。
      send({ type: 'register', payload: '' });
    });
    ws.addEventListener('message', (event) => {
      if (sock !== ws) return;
      let message;
      try {
        const text = typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8');
        message = JSON.parse(text);
      } catch {
        return;
      }
      if (message && message.type === 'registered') {
        // 真正注册成功，链路可用，退避清零。
        attempt = 0;
        // 身份也已经被对端认下：之前那串冲突账作废，别让隔很久的下一次冲突接着数。
        identityConflictStreak = 0;
        const current = getState();
        let changed = false;
        const token = trimmed(message.token);
        if (token && token !== current.controlToken) {
          current.controlToken = token;
          changed = true;
        }
        const readToken = trimmed(message.read_token);
        if (readToken && readToken !== current.controlReadToken) {
          current.controlReadToken = readToken;
          changed = true;
        }
        // 落盘失败下次注册还会拿到同一枚，不必打断这条连接。
        if (changed) { try { persist(); } catch { /* ignore */ } }
      } else if (message && message.type === 'error') {
        // 原文进日志：没有它，现场只有一句「control: server error」，排障的人看不到
        // 「identity_conflict」这个词，也就不知道该换号而不是等。
        const detail = typeof message.message === 'string' ? message.message.trim() : '';
        log(detail ? `control: server error: ${detail}` : 'control: server error');
        // 令牌对不上是确定性的：退避重连只会一直撞同一面墙。累计够次数就换身份，
        // 换号那一刻由装配层（identity-rotate）用新号重连。
        if (detail === 'identity_conflict') noteIdentityConflict();
        retire();
      }
      // `updated` / `ask` 不处理：本客户端不上报地址，也没有要回的自检答案。
    });
    ws.addEventListener('close', () => retire());
    ws.addEventListener('error', () => retire());
  }

  function scheduleReconnect() {
    if (!running) return;
    attempt += 1;
    // 基数按 1/2/4/…/30 秒封顶；加 ±20% 抖动，避免全网宿主在总控重启时齐步撞门。
    const base = Math.min(30_000, 1_000 * 2 ** Math.min(attempt - 1, 5));
    const delay = Math.max(0, Math.round(Math.min(30_000, base * (0.8 + random() * 0.4))));
    clearTimeout(reconnectTimer);
    const timer = setTimeout(() => {
      if (reconnectTimer !== timer) return;
      reconnectTimer = null;
      connect();
    }, delay);
    reconnectTimer = timer;
    timer.unref?.();
  }

  function start() {
    // 关闭状态（没配入口）下 start 不拨号：外壳换代时会无条件调它一次，这里必须自己拦。
    if (!currentBaseUrl()) {
      stop();
      return null;
    }
    running = true;
    if (!sock && !reconnectTimer) connect();
    return snapshot();
  }

  function stop() {
    running = false;
    connected = false;
    dialedBaseUrl = '';
    attempt = 0;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    releaseSocket?.(false);
  }

  /** 配置变更后复核：没在跑就起，连不上就补拨一发。 */
  function sync() {
    const baseUrl = currentBaseUrl();
    // 入口被清空 / 还没配：断开已有连接、取消退避，别再拨。
    if (!baseUrl) {
      stop();
      return null;
    }
    if (!running) {
      start();
      return snapshot();
    }
    // 换了入口：现有那条拨的是旧地址，先收掉再按新地址重拨。
    if (sock && dialedBaseUrl && dialedBaseUrl !== baseUrl) {
      releaseSocket?.(false);
    }
    if (sock) return;
    // 换身份 / 配置变更之后不等退避到点：清掉待触发的定时器，用新的实例号与令牌立刻重拨。
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    attempt = 0;
    connect();
    return snapshot();
  }

  return { start, stop, sync, snapshot, get targetUrl() { return currentBaseUrl(); } };
}

/**
 * 从外壳持有的 provider 仓库造一个最小客户端：getter 每次现读仓库，换代只更新仓库、不换客户端
 * 引用（外壳在提交成功后才换实例）。
 */
function createAdoptedControlTokenClient(store) {
  const s = () => (store && typeof store === 'object' ? store : {});
  return createControlTokenClient({
    getState: () => (typeof s().getState === 'function' ? s().getState() : {}),
    persist: () => { if (typeof s().persist === 'function') s().persist(); },
    log: (...args) => { if (typeof s().log === 'function') s().log(...args); },
    // 外壳的 store 里那格由装配层在 `setProviders` 时填（见 shell/transport-host.js 与 impl.js）：
    // 每次现读，换代只换 store 里的实现，不换这里这个闭包。
    onIdentityConflict: () => {
      const handler = s().onIdentityConflict;
      if (typeof handler === 'function') return handler();
      return undefined;
    },
  });
}

/** 实现指纹：外壳按它决定换代时是否换客户端（改了本文件才换）。 */
function controlFingerprintFiles() {
  return ['control-token.js', 'net-family.cjs'];
}

function controlFingerprint() {
  const hash = crypto.createHash('sha256');
  for (const rel of controlFingerprintFiles()) {
    try { hash.update(fs.readFileSync(path.join(__dirname, rel))); } catch { hash.update(rel); }
  }
  return hash.digest('hex').slice(0, 16);
}

module.exports = {
  CONTROL_BASE_URL,
  controlBaseUrlOf,
  normalizeControlBaseUrl,
  controlWsUrl,
  controlSnapshotOf,
  controlPushTargetOf,
  createControlTokenClient,
  createAdoptedControlTokenClient,
  controlFingerprint,
  controlFingerprintFiles,
};
