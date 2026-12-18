// 2026-12-18：删掉改配置的两条 save 路由（App 没有改中转地址的入口，写了也没人调）。
// 2026-12-18：吊销全部授权时把总控的推送登记一起撤掉，被吊销的手机不再收这台电脑的通知。
// 手机主动重连在回执发出后调用独立隧道动作，普通配置同步保持幂等。
// 既有中转配置复用有界健康判据与出网诊断，保留本实例吊销回执收尾。
'use strict';

/**
 * 移动端「这台设备的中转与连接配置」：只读投影、配对码、吊销、重连、端口自检、地址候选。
 *
 * 这些项不会让插件代码变，最坏只是电脑从网上找不到，而重连主动权在手机侧，所以有意放开给已配对
 * 手机；控制面的 `localOnly` 防的是「中转进来的人」，不能复用，这里复用同一份 settings 与 schema。
 *
 * **改配置只走电脑面板**（控制面 `/api/relay/*`）。手机这一侧只有只读配置口（`GET /relay/config`）：
 * 没有改中转地址的输入框，也没有对应的写入口。
 *
 * 关遥控 / 吊销 / 重连 / 重启后台服务会掐断当前隧道，所以先把响应吐完再动手，200 只代表
 * 「已受理」，结果靠重连后读状态；失败台账在 `/diagnostics`。
 */

const { randomBytes } = require('node:crypto');
const { afterResponse: afterResponseFinished } = require('../shared/fresh-request.js');

const core = require('../relay/core.js');
const pairingApproval = require('../relay/pairing-policy.js');
const applyLedger = require('../relay/apply-ledger.cjs');
const { probeRelayHealth, relayFailureMessage } = require('../relay/relay-probe.js');
const { canListen } = require('../relay/port-allocator.cjs');
const { lanCandidates, publicCandidates, ipv6Candidates, withManualIpv6Candidate } = require('../relay/lan-network.cjs');
const { normalizeIpVersionPolicy } = require('../relay/net-family.cjs');
const { controlPushTargetOf } = require('../relay/control-token.js');
const { revokePushToken } = require('./push-notify.js');
const { sendJson, readJsonBody } = require('../shared/http-util');

/** 请求体上限：几个短字符串，4KB 很宽。 */
const CONFIG_BODY_MAX = 4 * 1024;

/** 「先回包、再动手」的延迟：装/换一次隧道要几百毫秒，留一点让响应真正写完。 */
const AFTER_RESPONSE_MS = 120;

/** 测速的单条上限，与控制面 `/probe-relays` 同一档（6 秒）。 */
const PROBE_TIMEOUT_MS = 6000;

/** 一次最多测几条：手机只会问它自己存着的那几条，8 条已经很宽。 */
const PROBE_MAX_URLS = 8;

/** 离线故障台账只搬最近几条，且**不搬堆栈**：那是宿主内部路径，手机上没用。 */
const FAULT_TAIL = 5;

/**
 * 配置投影：手机要看到的每一项。
 *
 * `registerSecret` **只报设没设**，不回值 —— 理由见文件头。
 * `pairingTicket` 同理不出：它是配对票据，只该活在二维码与配对流程里。
 */
function configView(state) {
  // 两格一致（`relayUrls[0] === relayUrl`）：手机用这一格回显「主用哪条、还有哪几条」。
  const relay = core.relayAddressesOf(state)
  return {
    enabled: state.enabled === true,
    relayUrl: relay.relayUrl,
    relayUrls: relay.relayUrls,
    name: typeof state.name === 'string' ? state.name : '',
    lanEnabled: state.lanEnabled === true,
    // Bonjour 广播开关：只有显式 false 才算关，老配置与坏值都按开。
    lanDiscoveryEnabled: state.lanDiscoveryEnabled !== false,
    lanPort: Number.isInteger(state.lanPort) ? state.lanPort : 51887,
    lanPortFixed: state.lanPortFixed === true,
    pairingPolicy: pairingApproval.normalize(state.pairingPolicy),
    // 出站协议族策略：auto / ipv4-first / ipv4-only（口径见 relay/net-family.cjs）。
    ipVersionPolicy: normalizeIpVersionPolicy(state.ipVersionPolicy),
    preferredLanAddress: typeof state.preferredLanAddress === 'string' ? state.preferredLanAddress : '',
    manualLanUrl: typeof state.manualLanUrl === 'string' ? state.manualLanUrl : '',
    manualIpv6Url: typeof state.manualIpv6Url === 'string' ? state.manualIpv6Url : '',
    manualTcpUrl: typeof state.manualTcpUrl === 'string' ? state.manualTcpUrl : '',
    /** 注册密钥设没设（值本身不回）。 */
    registerSecretSet: typeof state.registerSecret === 'string' && state.registerSecret !== '',
  };
}

/** 响应写完再动手：这几条都会掐掉承载本请求的那条隧道。 */
function afterResponse(fn) {
  setTimeout(() => { void fn(); }, AFTER_RESPONSE_MS);
}

/**
 * 构造这组 handler。依赖由装配层注入，**只用取值器**：
 * `settings` 是 relay.json 的 config store（会随 watch 整体替换），
 * `state` 是内存真值（就地改），`syncSidecar` 让旁路重读配置。
 */
function createRelayControlHandlers(deps) {
  const {
    state,
    settings,
    syncSidecar,
    reconnectTunnel = null,
    status,
    resolveLanPort,
    lanPortInUse,
    getLanPortAdjusted,
    restartSidecar = null,
    getSidecar = null,
    credentials = null,
    dropDeviceStreams = () => 0,
    dropAllDeviceStreams = () => 0,
    activeGuard = () => null,
    probeUrls = null,
  } = deps || {};

  /**
   * 装配层没把真值接进来时（单测里只挂路由表、或某一版装配漏了），统一回 503 而不是让
   * handler 去读 undefined —— 那种错会被守卫兜成 500 `internal`，界面上看不出是「这台没
   * 这个能力」还是「代码坏了」，而这两件事的处置完全不同。
   */
  const unavailable = (res) => sendJson(res, 503, {
    ok: false,
    error: { code: 'relay-control-unavailable', message: '这台宿主的插件没有把中转配置接进来，改不了配置' },
  });
  const wired = Boolean(state && settings);

  /**
   * 把「配置变了」这件事真正推下去。
   *
   * 优先走 config store 的通知：装配层那唯一一个订阅者负责 `saveState` **与**重配 sidecar，
   * 走它才和桌面面板改配置是同一条路。没有 notify（测试里的假 store）才退回收 `syncSidecar`。
   */
  function applyNow() {
    if (typeof settings.notify === 'function') {
      try { settings.notify(); return; } catch { /* 退回收 syncSidecar */ }
    }
    return syncSidecar().catch(() => undefined);
  }

  /** 地址候选：与控制面 `/addresses` 同一份来源，三份分开报（理由见 lan-network.cjs）。 */
  function addressView() {
    const port = typeof lanPortInUse === 'function' ? lanPortInUse() : state.lanPort;
    const preferred = typeof state.preferredLanAddress === 'string' ? state.preferredLanAddress : '';
    return {
      port,
      preferred,
      adjusted: typeof getLanPortAdjusted === 'function' ? getLanPortAdjusted() === true : false,
      lan: lanCandidates(port),
      public: publicCandidates(port),
      // 手填的 IPv6 直连同「优先用这条」无关，只缀在网卡候选最后当兜底：同一个 Wi-Fi 下
      // 网卡地址快一个数量级，排最前就会让手机永远选中手填那条（与 `manualLanUrl` 同一个取舍）。
      ipv6: withManualIpv6Candidate(ipv6Candidates(port), state.manualIpv6Url),
      /** 用户手填的那条直连地址（空串 = 没填）。与上面三份并列给出，界面不用拼。 */
      manual: typeof state.manualLanUrl === 'string' ? state.manualLanUrl : '',
      /** 用户手填的那条 IPv6 直连地址（空串 = 没填），与 `manual` 并列。 */
      manualIpv6: typeof state.manualIpv6Url === 'string' ? state.manualIpv6Url : '',
      /** 用户手填的「TCP 直连」目标（空串 = 没填），与上面两条并列。 */
      manualTcp: typeof state.manualTcpUrl === 'string' ? state.manualTcpUrl : '',
    };
  }

  /** 故障台账摘要：只给最近几条的 kind / 时间 / 一句话，**不带堆栈**。 */
  function faultsView() {
    const guard = typeof activeGuard === 'function' ? activeGuard() : null;
    if (!guard || typeof guard.faults !== 'function') {
      return { installed: false, faults: [], stats: null };
    }
    const all = guard.faults();
    const tail = all.slice(-FAULT_TAIL).map((fault) => ({
      at: typeof fault.at === 'number' ? fault.at : 0,
      kind: typeof fault.kind === 'string' ? fault.kind : 'unknown',
      // 台账里 message 是 `describeError()` 的产物，可能带堆栈首行；只取第一行。
      message: String(fault.message || '').split('\n')[0].slice(0, 300),
      fatal: fault.fatal === true,
    }));
    const stats = typeof guard.stats === 'function' ? guard.stats() : null;
    return {
      installed: true,
      faults: tail,
      total: all.length,
      stats: stats ? {
        total: stats.total,
        consecutive: stats.consecutive,
        lastAt: stats.lastAt,
        fatal: stats.fatal === true,
      } : null,
    };
  }

  /** 手机代测复用宿主健康判据、正文上限与覆盖完整响应的总预算。 */
  async function probeOne(url) {
    return { url, ms: await probeRelayHealth(url, { timeoutMs: PROBE_TIMEOUT_MS }) };
  }

  /**
   * `GET /api/mobile/v1/relay/config` —— 当前配置 + 运行状态 + 地址候选。
   *
   * 一次给全：手机进这一页只要一发就能把「配了什么、现在通不通、有哪些地址候选」都拿到，
   * 不需要连打四五条再自己拼。
   *
   * **只读**：改配置只走电脑面板（控制面 `/api/relay/*`）。手机这一侧没有改中转地址的
   * 输入框，所以也没有写入口。
   */
  async function handleRelayConfig(_ctx, _req, res) {
    if (!wired) return unavailable(res);
    sendJson(res, 200, {
      ok: true,
      config: configView(state),
      addresses: addressView(),
    });
  }

  /**
   * `POST /api/mobile/v1/relay/enabled` —— 远程控制总开关。
   *
   * 单独一条而不是并进 config：它在控制面上也是单独一条（`/toggle`），而且**关掉它等于
   * 手机立刻失去这台电脑**（只能同网用局域网）。所以口径上与其余配置分开，界面上也要
   * 单独确认。
   */
  async function handleRelayToggle(_ctx, req, res) {
    if (!wired) return unavailable(res);
    let body = {};
    try {
      body = (await readJsonBody(req, CONFIG_BODY_MAX)) || {};
    } catch {
      body = {};
    }
    if (typeof body.enabled !== 'boolean') {
      return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'enabled 必须是布尔值' } });
    }
    try {
      await settings.update({ enabled: body.enabled }, { notify: false });
    } catch (error) {
      return sendJson(res, 400, {
        ok: false,
        error: { code: 'config-rejected', message: String(error?.message || error) },
      });
    }
    sendJson(res, 200, { ok: true, enabled: state.enabled === true, config: configView(state) });
    afterResponse(() => applyNow());
  }

  /**
   * `POST /api/mobile/v1/relay/pairing-code` —— 重新生成配对码。
   *
   * 换码**同时也换票据**（`core.rotatePairing`）：只换码不换票据，截图里的票据还能再配
   * 一次；只换票据不换码，旧码在旧形状那条路上还能用。两件必须在同一个动作里。
   */
  async function handleRelayRegenerate(_ctx, _req, res) {
    if (!wired) return unavailable(res);
    try {
      core.rotatePairing(state);
      core.saveState(state);
    } catch (error) {
      return sendJson(res, 500, {
        ok: false,
        error: { code: 'rotate-failed', message: String(error?.message || error) },
      });
    }
    sendJson(res, 200, { ok: true, pairingCode: state.pairingCode });
    afterResponse(() => syncSidecar().catch(() => undefined));
  }

  /**
   * `POST /api/mobile/v1/relay/revoke-all` —— 吊销全部设备授权。
   *
   * **这一发会把这台手机自己也踢掉**（它就在「全部设备」里），所以必须先回包：回包之后
   * 隧道被拆，手机看到的是断线，重连时会发现自己已经没凭据了 —— 那正是用户要的结果。
   *
   * 三处都要做（与 `/api/relay/revoke-all` 同一条口径）：中转侧清授权、本机吊销局域网
   * `dshc_` 凭据、轮换 `lanSecret` 与配对码。只做其中一处都会留下还能用的旧凭据。
   *
   * 另有一处不在凭据里：总控「这台电脑 → 这些手机」的离线推送登记，也要按设备撤掉。留着的话
   * 手机已经没授权，这台电脑每轮收尾 / 卡片还是照推（见 `push-notify.js` 的 revokePushToken）。
   */
  async function handleRelayRevokeAll(_ctx, req, res) {
    if (!wired) return unavailable(res);
    let body = {};
    try {
      body = (await readJsonBody(req, CONFIG_BODY_MAX)) || {};
    } catch {
      body = {};
    }
    if (body.confirm !== true) {
      return sendJson(res, 400, {
        ok: false,
        error: { code: 'confirm-required', message: '吊销全部授权不可撤销，请求需要带 confirm: true' },
      });
    }
    const deviceIds = [...new Set((credentials?.listDevices?.(state.instanceId) || []).map(device => device.deviceId).filter(Boolean))];
    let localRevoked = 0;
    try {
      localRevoked = credentials && typeof credentials.revokeAllByInstance === 'function'
        ? credentials.revokeAllByInstance(state.instanceId)
        : 0;
      state.lanSecret = randomBytes(32).toString('hex');
      core.rotatePairing(state);
      core.saveState(state);
    } catch (error) {
      console.warn('[dsh-mobile-plugin] [relay-control] 吊销后收尾失败：', String(error?.message || error));
    }
    for (const deviceId of deviceIds) dropDeviceStreams(deviceId, res);
    dropAllDeviceStreams(res);
    afterResponseFinished(res, async () => {
      const pushTarget = controlPushTargetOf(state);
      await Promise.all(deviceIds.map((deviceId) => revokePushToken(pushTarget, deviceId)));
      let revoked = 0;
      try {
        const sidecar = typeof getSidecar === 'function' ? getSidecar() : null;
        if (sidecar && typeof sidecar.request === 'function') {
          const result = await sidecar.request('/revoke-all', 'POST', undefined, 20_000);
          revoked = Number(result && result.revoked) || 0;
        }
      } catch { /* 中转不可达不影响本机凭据与连接已经失效 */ }
      console.warn(`[dsh-mobile-plugin] [relay-control] 已吊销全部授权：中转 ${revoked}、本机 ${localRevoked}`);
      await syncSidecar().catch(() => undefined);
    });
    sendJson(res, 200, { ok: true, started: true });
  }

  /** `POST /api/mobile/v1/relay/reconnect` —— 让旁路重读配置并重建隧道。 */
  async function handleRelayReconnect(_ctx, _req, res) {
    if (!wired || typeof reconnectTunnel !== 'function') return unavailable(res);
    sendJson(res, 200, { ok: true, started: true });
    afterResponse(() => Promise.resolve().then(reconnectTunnel).catch(() => undefined));
  }

  /**
   * `POST /api/mobile/v1/relay/restart-sidecar` —— 重启后台服务（worker + facade）。
   *
   * 与 `/api/relay/restart-sidecar` 是同一个动作：换掉 worker 子进程与 facade 模块，
   * 宿主本身不重启。隧道会断一两秒，这也是「先回包再动手」。
   */
  async function handleRelayRestartSidecar(_ctx, _req, res) {
    if (!wired) return unavailable(res);
    if (typeof restartSidecar !== 'function') {
      return sendJson(res, 409, {
        ok: false,
        error: { code: 'restart-unavailable', message: '这台宿主的插件版本不支持重启后台服务' },
      });
    }
    sendJson(res, 200, { ok: true, started: true });
    afterResponse(() => restartSidecar().catch(() => undefined));
  }

  /**
   * `POST /api/mobile/v1/relay/check-port` —— 端口自检。
   *
   * **只读，不写配置**（用户点着玩的动作不该改落盘状态）。用的是局域网代理同一把探针，
   * 所以这里说「可用」、真正 listen 时就不会 EADDRINUSE。
   *
   * 两个必须单独认出来的现场（与控制面同一条经验）：这台宿主自己的网页端口不能当直连
   * 端口；而它**自己正在监听**的那个端口，`canListen` 当然会失败，但那不是「被别的程序
   * 占用」。
   */
  async function handleRelayCheckPort(_ctx, req, res) {
    let body = {};
    try {
      body = (await readJsonBody(req, CONFIG_BODY_MAX)) || {};
    } catch {
      body = {};
    }
    const port = Number(body.port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      return sendJson(res, 200, { ok: true, port: null, available: false, reason: 'out-of-range' });
    }
    const snapshot = typeof status === 'function' ? status() : {};
    const listening = snapshot?.lan?.state === 'listening';
    const currentPort = snapshot?.lan?.port;
    if (snapshot?.localPort === port) {
      return sendJson(res, 200, { ok: true, port, available: false, ours: false, listening, currentPort, reason: 'host-web-port' });
    }
    if (listening && currentPort === port) {
      return sendJson(res, 200, { ok: true, port, available: true, ours: true, listening, currentPort });
    }
    sendJson(res, 200, { ok: true, port, available: await canListen(port, '0.0.0.0'), ours: false, listening, currentPort });
  }

  /**
   * `POST /api/mobile/v1/relay/probe` —— 测中转候选的连通与耗时。
   *
   * **必须由宿主代测**：手机在蜂窝网络下直连那些域名可能被运营商挡、也可能被 CORS 挡住
   * （读到的是浏览器拦截而不是真实耗时）。宿主是出站无 CORS 的本机进程。
   *
   * **只测本机配置里登记过的中转地址**：这条由宿主代测，若放行任意 http(s) 就等于给一台
   * 已配对手机一台内网扫描器（打任意 host:port 的 `/healthz`）。按 host 与配置里的
   * `relayUrls` 比对，正常的「测中转候选」只测自己存着的那几条，不受影响。
   */
  async function handleRelayProbe(_ctx, req, res) {
    let body = {};
    try {
      body = (await readJsonBody(req, CONFIG_BODY_MAX)) || {};
    } catch {
      body = {};
    }
    const allowedHosts = new Set(
      core.relayAddressesOf(state).relayUrls
        .map((url) => { try { return new URL(url).host; } catch { return ''; } })
        .filter(Boolean),
    );
    const list = Array.isArray(body.urls) ? body.urls : [];
    const targets = list
      .filter((url) => typeof url === 'string' && /^https?:\/\//i.test(url.trim()))
      .map((url) => url.trim().replace(/\/+$/, ''))
      .filter((url) => { try { return allowedHosts.has(new URL(url).host); } catch { return false; } })
      .slice(0, PROBE_MAX_URLS);
    const runner = typeof probeUrls === 'function' ? probeUrls : (urls) => Promise.all(urls.map(probeOne));
    const results = await runner(targets);
    sendJson(res, 200, { ok: true, results });
  }

  /**
   * 只读诊断：故障台账 + 地址候选的端口细节。
   *
   * 隧道为什么断、局域网为什么没起来，答案就在这两处。`apply` 那格是「按新配置重建隧道」的失败
   * 台账：以前被 `.catch(() => undefined)` 吞掉，换地址失败表现为「保存成功、然后永久离线」；
   * 只留最近一条（时间 + 一句话 + 要切过去的地址），message 只取第一行、截断 300 字，不带堆栈。
   *
   * 2026-10-27 起多 `host` / `relay` / `sidecar` / `mirror` 四格：手机「诊断」块把这几格抄成几行
   * 人话。**仍然只读、只进不出**：注册密钥、配对码、`lanSecret`、访问 token 一格都不出现。
   */
  function buildDiagnostics() {
    const snapshot = typeof status === 'function' ? status() : {};
    const text = (value) => (typeof value === 'string' ? value : '');
    return {
      ok: true,
      faults: faultsView(),
      /** 最近一次「按新配置重建隧道失败」的错误与时间（见上方说明）。 */
      apply: applyLedger.view(),
      addresses: addressView(),
      /** 端口那两格的来历：「配置里写的」与「真的在监听的」可能不同。 */
      port: {
        requested: Number.isInteger(state.lanPort) ? state.lanPort : null,
        inUse: typeof lanPortInUse === 'function' ? lanPortInUse() : null,
        adjusted: typeof getLanPortAdjusted === 'function' ? getLanPortAdjusted() === true : false,
      },
      /** 隧道为什么被拒那几条判断（宿主那边按中转错误文案推出来的）。 */
      tunnel: snapshot?.tunnel ? { ...snapshot.tunnel, ...(snapshot.tunnel.error ? { error: relayFailureMessage(snapshot.tunnel.error) } : {}) } : null,
      /** 这台电脑上跑着的插件与宿主：版本、平台、网页端口，报障时对方第一句就会问这些。 */
      host: {
        plugin: text(snapshot?.appVersion),
        platform: text(snapshot?.platform),
        arch: text(snapshot?.arch),
        osVersion: text(snapshot?.osVersion),
        webPort: Number.isInteger(snapshot?.localPort) && snapshot.localPort > 0 ? snapshot.localPort : null,
      },
      relay: { enabled: snapshot?.enabled === true },
      /** 后台服务（sidecar）：换配置要重启它，重启失败正是「保存成功却连不上」的那一档。 */
      sidecar: {
        state: text(snapshot?.sidecar?.state),
        restarts: Number.isInteger(snapshot?.sidecar?.restarts) ? snapshot.sidecar.restarts : 0,
        restartedAt: Number.isInteger(snapshot?.sidecar?.restartedAt) ? snapshot.sidecar.restartedAt : 0,
        restartError: text(snapshot?.sidecar?.restartError) || null,
      },
      /** 镜像推送：手机上看到的列表为什么停住不动，答案在这三格里。 */
      mirror: {
        pushedAt: Number.isInteger(snapshot?.mirror?.pushedAt) ? snapshot.mirror.pushedAt : 0,
        ok: snapshot?.mirror?.ok === undefined ? null : snapshot.mirror.ok === true,
        error: text(snapshot?.mirror?.error) || null,
      },
    };
  }

  async function handleRelayDiagnostics(_ctx, _req, res) {
    if (!wired) return unavailable(res);
    sendJson(res, 200, buildDiagnostics());
  }

  return {
    handleRelayConfig,
    handleRelayToggle,
    handleRelayRegenerate,
    handleRelayRevokeAll,
    handleRelayReconnect,
    handleRelayRestartSidecar,
    handleRelayCheckPort,
    handleRelayProbe,
    handleRelayDiagnostics,
  };
}

module.exports = {
  createRelayControlHandlers,
  configView,
  AFTER_RESPONSE_MS,
  CONFIG_BODY_MAX,
  PROBE_MAX_URLS,
  FAULT_TAIL,
};
