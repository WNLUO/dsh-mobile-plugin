// 2026-11-30：手机配置口放出 Bonjour 广播单独开关，老配置缺项按开。
// 2026-11-27：「立即同步」的上报半段只认「自动上报网络地址」开关，中转 / 远程控制关着也能催报一次（与 control.js 解耦口径一致）。
// 手机主动重连在回执发出后调用独立隧道动作，普通配置同步保持幂等。
// 既有中转配置复用有界健康判据与出网诊断，保留本实例吊销回执收尾。
// 2026-11-21：「立即同步」只上报不等查询 —— 查询归手机，宿主没有比自己更新的上游可查。
'use strict';

/**
 * 移动端「这台设备的中转与连接配置」：读写、配对码、吊销、重连、端口自检、地址候选。
 *
 * 这些项不会让插件代码变，最坏结果只是这台电脑从网上找不到，而重连的主动权在手机这一侧，
 * 所以能力面有意放开给已配对手机；控制面那条 `localOnly` 路由防的是「中转进来的人」，不能
 * 复用，这里直接持有同一份 settings 与 schema 校验，两个入口写同一份真值。
 *
 * 改地址 / 关遥控 / 吊销 / 重连 / 重启后台服务会掐断承载当前请求的隧道，所以一律先把响应
 * 吐完再动手，手机看到 200 只代表「已受理」，结果靠重连后读状态。
 *
 * 换中转地址是唯一**不能**「先落盘再重建」的一项：填错地址的后果就是这台电脑从网上消失，
 * 而改地址的入口正挂在要被拆掉的那条隧道上。所以它分成两阶段 —— `stage:"prepare"` 拿新
 * 地址真连一次（不落盘），`stage:"commit"` 才改，并在旧隧道上先发 `MIGRATE` 再重建
 * （顺序见 lib/relay/migrate.js）。失败台账（`apply-ledger`）在 `/diagnostics` 里报出来。
 *
 * 注册密钥只进不出：状态里只报「设没设」，手机看不到它。
 */

const { randomBytes } = require('node:crypto');
const { afterResponse: afterResponseFinished } = require('../shared/fresh-request.js');

const core = require('../relay/core.js');
const pairingApproval = require('../relay/pairing-policy.js');
const applyLedger = require('../relay/apply-ledger.cjs');
const { probeInstanceId, verifyRelayRegistration } = require('../relay/verify.js');
const { probeRelayHealth, relayFailureMessage } = require('../relay/relay-probe.js');
const { canListen } = require('../relay/port-allocator.cjs');
const { lanCandidates, publicCandidates, ipv6Candidates, withManualIpv6Candidate } = require('../relay/lan-network.cjs');
const { POLICIES: IP_VERSION_POLICIES, normalizeIpVersionPolicy, outboundAgentFor } = require('../relay/net-family.cjs');
// 地址分栏校验与面板保存路径共用同一份实现和文案（面板那条路曾只挡类型 / 长度，Tailscale
// 这类存了也不生效的地址能被默默存下）。
const { addressSlotProblem } = require('../relay/address-slot.cjs');
const { sendJson, readJsonBody } = require('../shared/http-util');
const WebSocket = require('ws');
const { controlWsUrl } = require('../relay/control.js');
const { openHistoryBlob } = require('../mirror/history-blob.cjs');

/**
 * 让**电脑自己**去总控取一份「总控此刻存着的地址」并解开（用本机 HK），供「立即同步」直接比。
 *
 * 手机原来是自己连总控取这份——那就得先攥着总控令牌，重开 / 令牌换了就取不到，于是「立即同步」
 * 恰在最需要它的场景失灵。电脑本来就握着令牌和 HK，让它顺手取回来交给手机比，手机就只需要
 * 能连上插件这一件事。
 *
 * 取不到（没开上报 / 没令牌 / 没 HK / 暂离线 / 解不开）一律回 null，由上层如实说「没比成」。
 */
function queryControlDirectory(url, token, instanceId, historyKey, timeoutMs = 4000, ipVersionPolicy) {
  return new Promise((resolve) => {
    if (!url || !token || !instanceId || !historyKey) return resolve(null);
    let settled = false;
    let ws = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws?.close(); } catch { /* 已关 */ }
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    timer.unref?.();
    try {
      const base = controlWsUrl(url);
      const target = `${base}/ws/app?instanceId=${encodeURIComponent(instanceId)}&token=${encodeURIComponent(token)}`;
      const agent = outboundAgentFor(ipVersionPolicy, /^wss:/i.test(target));
      ws = agent ? new WebSocket(target, { agent }) : new WebSocket(target);
      ws.on('open', () => { try { ws.send(JSON.stringify({ type: 'watch' })); } catch { finish(null); } });
      ws.on('message', (raw) => {
        let msg;
        try { msg = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8')); } catch { return; }
        if (msg && msg.type === 'snapshot' && msg.online === false) return finish(null);
        if (!msg || (msg.type !== 'snapshot' && msg.type !== 'update')) return;
        const payload = typeof msg.payload === 'string' ? msg.payload : '';
        if (!payload) return finish(null);
        try { finish(openHistoryBlob(historyKey, 'control', instanceId, payload)); } catch { finish(null); }
      });
      ws.on('error', () => finish(null));
      ws.on('close', () => finish(null));
    } catch { finish(null); }
  });
}

/** 改配置的请求体上限：几个短字符串，4KB 很宽。 */
const CONFIG_BODY_MAX = 4 * 1024;

/** 「先回包、再动手」的延迟：装/换一次隧道要几百毫秒，留一点让响应真正写完。 */
const AFTER_RESPONSE_MS = 120;

/** 换中转地址的两个阶段（见文件头）。不传 `stage` 的老客户端按 `commit` 走。 */
const STAGES = ['prepare', 'commit'];

/** 测速的单条上限，与控制面 `/probe-relays` 同一档（6 秒）。 */
const PROBE_TIMEOUT_MS = 6000;

/** 一次最多测几条：手机只会问它自己存着的那几条，8 条已经很宽。 */
const PROBE_MAX_URLS = 8;

/** 「立即同步」等总控回执的窗口：一次握手 + 一发 ack，6 秒够；超时就把当下的结论如实回。 */
const CONTROL_SYNC_WAIT_MS = 6000;

/** 等回执时复核快照的间隔。 */
const CONTROL_SYNC_POLL_MS = 120;

/** 离线故障台账只搬最近几条，且**不搬堆栈**：那是宿主内部路径，手机上没用。 */
const FAULT_TAIL = 5;

/** 名字最长多少字：与 `RemoteControlSettingsSchema` 的 `name` 同一条口径（不限长，但挡个糊话）。 */
const NAME_MAX_CHARS = 200;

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
    // 「自动上报网络地址」（总控上报）开关。非 false 一律当开，与宿主 configOf 同一口径。
    controlReportEnabled: state.controlReportEnabled !== false,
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

/**
 * 把请求体收敛成一个可以交给 `settings.update` 的 patch。
 *
 * 逐项都按控制面 `/api/relay/config` 的判据来：**空串对 `preferredLanAddress` 是合法值**
 * （那是「清掉这次选择」的唯一方式），对 `name` 不是（改成一个没名字的宿主没有意义）。
 * 任何一项形状不对就整次拒绝 —— 部分写入会让用户以为全都改好了。
 */
function configPatch(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, message: '请求体必须是一个对象' };
  const patch = {};
  if (body.relayUrl !== undefined) {
    if (typeof body.relayUrl !== 'string') return { ok: false, message: 'relayUrl 必须是字符串' };
    patch.relayUrl = body.relayUrl.trim();
  }
  // 一组中转地址。与控制面 `/api/relay/config` 同一条口径：两个一起带时以列表为准，
  // 清洗（去空串 / 去重 / 非 http(s) 丢弃）在落盘那一步做，这里只挡形状。
  if (body.relayUrls !== undefined) {
    if (!Array.isArray(body.relayUrls) || body.relayUrls.some(url => typeof url !== 'string' || url.length > 500)) {
      return { ok: false, message: 'relayUrls 必须是地址字符串组成的数组' };
    }
    patch.relayUrls = body.relayUrls.map(url => url.trim());
  }
  if (body.lanEnabled !== undefined) {
    if (typeof body.lanEnabled !== 'boolean') return { ok: false, message: 'lanEnabled 必须是布尔值' };
    patch.lanEnabled = body.lanEnabled;
  }
  if (body.lanDiscoveryEnabled !== undefined) {
    if (typeof body.lanDiscoveryEnabled !== 'boolean') return { ok: false, message: 'lanDiscoveryEnabled 必须是布尔值' };
    patch.lanDiscoveryEnabled = body.lanDiscoveryEnabled;
  }
  if (body.lanPortFixed !== undefined) {
    if (typeof body.lanPortFixed !== 'boolean') return { ok: false, message: 'lanPortFixed 必须是布尔值' };
    patch.lanPortFixed = body.lanPortFixed;
  }
  if (body.lanPort !== undefined) {
    if (!Number.isInteger(body.lanPort) || body.lanPort < 1024 || body.lanPort > 65535) {
      return { ok: false, message: 'lanPort 必须是 1024–65535 之间的整数' };
    }
    patch.lanPort = body.lanPort;
  }
  if (body.name !== undefined) {
    if (typeof body.name !== 'string') return { ok: false, message: 'name 必须是字符串' };
    const name = body.name.trim();
    if (!name) return { ok: false, message: '这台电脑的名字不能为空' };
    if (name.length > NAME_MAX_CHARS) return { ok: false, message: `名字最多 ${NAME_MAX_CHARS} 个字` };
    patch.name = name;
  }
  if (body.pairingPolicy !== undefined) {
    if (!pairingApproval.POLICIES.includes(body.pairingPolicy)) {
      return { ok: false, message: `配对策略只能是 ${pairingApproval.POLICIES.join(' / ')}` };
    }
    patch.pairingPolicy = body.pairingPolicy;
  }
  // 「自动上报网络地址」（总控上报）开关。只认布尔值，别的形状整次拒绝，别把 'false' 静默当成关。
  if (body.controlReportEnabled !== undefined) {
    if (typeof body.controlReportEnabled !== 'boolean') return { ok: false, message: 'controlReportEnabled 必须是布尔值' };
    patch.controlReportEnabled = body.controlReportEnabled;
  }
  // 出站协议族策略：只认三档枚举，别的值整次拒绝。
  if (body.ipVersionPolicy !== undefined) {
    if (!IP_VERSION_POLICIES.includes(body.ipVersionPolicy)) {
      return { ok: false, message: `ipVersionPolicy 只能是 ${IP_VERSION_POLICIES.join(' / ')}` };
    }
    patch.ipVersionPolicy = body.ipVersionPolicy;
  }
  if (body.registerSecret !== undefined) {
    if (typeof body.registerSecret !== 'string' || body.registerSecret.length > 512) {
      return { ok: false, message: '注册密钥必须是 512 字以内的字符串' };
    }
    patch.registerSecret = body.registerSecret;
  }
  if (body.preferredLanAddress !== undefined) {
    if (typeof body.preferredLanAddress !== 'string' || body.preferredLanAddress.length > 64) {
      return { ok: false, message: '优先地址必须是 64 字以内的字符串（空串表示不指定）' };
    }
    patch.preferredLanAddress = body.preferredLanAddress.trim();
  }
  // 用户手填的直连地址：**空串是合法值**（= 清掉这条，回到只认网卡候选）。
  // 与 `relayUrl` 一样只挡类型与长度，格式由 `relay/lan-network.cjs` 的 `manualCandidate`
  // 在产候选那一步判 —— 这里拒掉一条「看着不像地址」的字符串，只会让手机上那句错误提示
  // 指向一个它自己也说不清的规则。
  if (body.manualLanUrl !== undefined) {
    if (typeof body.manualLanUrl !== 'string' || body.manualLanUrl.length > 200) {
      return { ok: false, message: '直连地址必须是 200 字以内的字符串（空串表示清掉）' };
    }
    patch.manualLanUrl = body.manualLanUrl.trim().replace(/\/+$/, '');
  }
  // 用户手填的 IPv6 直连地址：与上一条同一条口径（空串合法 = 清掉），格式由
  // `relay/lan-network.cjs` 的 `manualIpv6Candidate` 在产候选那一步判。
  if (body.manualIpv6Url !== undefined) {
    if (typeof body.manualIpv6Url !== 'string' || body.manualIpv6Url.length > 200) {
      return { ok: false, message: 'IPv6 直连地址必须是 200 字以内的字符串（空串表示清掉）' };
    }
    patch.manualIpv6Url = body.manualIpv6Url.trim().replace(/\/+$/, '');
  }
  // 用户手填的「TCP 直连」目标：空串合法（= 清掉）。格式由 `relay/lan-network.cjs` 的
  // `tcpDirectTarget` 在产二维码 / 连接信息那一步判，这里只挡类型与长度。
  if (body.manualTcpUrl !== undefined) {
    if (typeof body.manualTcpUrl !== 'string' || body.manualTcpUrl.length > 200) {
      return { ok: false, message: 'TCP 直连目标必须是 200 字以内的字符串（空串表示清掉）' };
    }
    patch.manualTcpUrl = body.manualTcpUrl.trim();
  }
  if (Object.keys(patch).length === 0) return { ok: false, message: '没有任何可改的字段' };
  return { ok: true, patch };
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
    verifyRelay = null,
    /** 总控上报：快照取值器 / 催一发上报 / 此刻会报上去的明文清单（见 lib/relay/control.js）。 */
    getControl = null,
    syncControl = null,
    controlAddresses = null,
    getHistoryKey = null,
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

  /**
   * 把配置推下去，并**等它真的落地**（换地址那一发要等新隧道注册完）。
   *
   * 与 `applyNow()` 走同一条路：先让 config store 通知订阅者（桌面面板改配置也是这一条），
   * 再等这次下发的结果。失败会一路抛上来 —— 换地址失败必须如实回给调用方，而不是先回 200
   * 再往台账里记一笔。
   */
  async function applyNowAndWait() {
    if (typeof settings.notify === 'function') {
      try { settings.notify(); } catch { /* 退回收 syncSidecar */ }
    }
    return syncSidecar();
  }

  /**
   * 试连一次新地址：`stage:"prepare"` 的全部实现。
   *
   * **一行都不落盘**，也不碰正在服务的隧道：用临时实例 id（`probeInstanceId`）在一个**新**
   * 连接上注册，成功立刻断开。地址形状不对、连不上、注册被拒都把原因原样带回调用方 ——
   * 手机上那句错误就是它。
   */
  async function verifyTarget(patch) {
    const snapshot = typeof status === 'function' ? status() : {};
    const upstreamPort = Number(snapshot?.localPort);
    if (!Number.isInteger(upstreamPort) || upstreamPort <= 0) {
      return { ok: false, message: '宿主没报出本地网页端口，没法试连' };
    }
    const runner = typeof verifyRelay === 'function' ? verifyRelay : verifyRelayRegistration;
    try {
      await runner({
        relayUrl: patch.relayUrl,
        // 临时 id 必须与正式 id 不同：中转按实例 id 认人，拿正式 id 试连会把正在服务的那条顶掉。
        instanceId: probeInstanceId(state.instanceId),
        upstreamPort,
        name: typeof state.name === 'string' ? state.name : '',
        registerSecret: patch.registerSecret === undefined ? state.registerSecret : patch.registerSecret,
        ipVersionPolicy: state.ipVersionPolicy,
      });
      return { ok: true };
    } catch (error) {
      return { ok: false, message: String(error?.message || error) };
    }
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
   * 一次给全：手机进这一页只要一发就能把「配了什么、现在通不通、能填哪条地址」都拿到，
   * 不需要连打四五条再自己拼。
   */
  async function handleRelayConfig(ctx, req, res) {
    // POST 也收在这一条路径上：契约写的是 `POST /api/mobile/v1/relay/config`，而 App 现在打
    // 的是 `/relay/config/save`（同一件事的两个名字）。宿主的注册器不按方法分派，所以这里
    // 自己分一次 —— 两条入口共用下面同一份实现，不存在第二套「改配置」。
    if (req && req.method === 'POST') return handleRelayConfigSave(ctx, req, res);
    if (!wired) return unavailable(res);
    sendJson(res, 200, {
      ok: true,
      config: configView(state),
      addresses: addressView(),
    });
  }

  /**
   * `POST /api/mobile/v1/relay/config/save`（`POST /relay/config` 同一份）—— 改配置。
   *
   * 三档结果（`stage` 是这次新增的那一格，老客户端不传）：
   *  · `stage:"prepare"` —— **一行都不落盘**，拿新地址用临时实例 id 真连一次中转，注册上了
   *    才回 `{ok:true, verified:true, target}`，否则 400 带原因。填错地址不再等于把自己锁在
   *    门外：先验证，再让用户点保存。
   *  · `stage:"commit"` —— 落盘并**等这次下发真的完成**：换地址时宿主会先在旧隧道上登记
   *    迁移、再重建（顺序见 lib/relay/migrate.js），失败会撤销登记并如实回错误。
   *  · 不传 `stage` —— 老 App 的行为一字不差：先回 200 再让旁路去重配。隧道照旧「先登记
   *    迁移再重建」，只是结果只能靠重连后读状态（`/diagnostics` 里有失败台账）。
   *
   * 只改了不进 sidecar 的项（`preferredLanAddress` / `name` / `manualLanUrl` /
   * `manualIpv6Url`）时当场改完、回新配置，手机不用重连。
   */
  async function handleRelayConfigSave(_ctx, req, res) {
    if (!wired) return unavailable(res);
    let body = {};
    try {
      body = (await readJsonBody(req, CONFIG_BODY_MAX)) || {};
    } catch {
      body = {};
    }
    const parsed = configPatch(body);
    if (!parsed.ok) {
      return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: parsed.message } });
    }
    // 「什么地址能进哪个栏」在宿主这一侧也核一遍：面板前端会核，但 APP 也可以直接推上来，
    // 只靠前端等于没核。两类错误都当场拒：优先的局域网地址不在当前检测到的候选里；直连地址
    // 填成了某条中转（两条是不同通道，串栏正是这个 bug 的根源）。判据与面板保存路径共用
    // `relay/address-slot.cjs`，避免两条路各写一遍又分叉。
    const slotProblem = addressSlotProblem(
      parsed.patch,
      state,
      typeof lanPortInUse === 'function' ? lanPortInUse() : state.lanPort,
    );
    if (slotProblem) {
      return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: slotProblem } });
    }
    const stage = body.stage === undefined ? null : body.stage;
    if (stage !== null && !STAGES.includes(stage)) {
      return sendJson(res, 400, {
        ok: false,
        error: { code: 'bad-request', message: `stage 只能是 ${STAGES.join(' / ')}` },
      });
    }
    // ── 第一段：试连，不落盘 ──
    if (stage === 'prepare') {
      const target = parsed.patch.relayUrl;
      if (target === undefined) {
        return sendJson(res, 400, {
          ok: false,
          error: { code: 'bad-request', message: '试连要带新的 relayUrl（它才是要验证的那个地址）' },
        });
      }
      if (!core.normalizeRelayUrl(target)) {
        return sendJson(res, 400, {
          ok: false,
          verified: false,
          target: '',
          error: { code: 'bad-request', message: '空地址没什么可试连的：要关掉中转请直接提交' },
        });
      }
      const probe = await verifyTarget(parsed.patch);
      if (!probe.ok) {
        return sendJson(res, 400, {
          ok: false,
          verified: false,
          target: core.normalizeRelayUrl(target),
          error: { code: 'relay-unverified', message: `这个地址连不上：${probe.message}` },
        });
      }
      // 到这里为止既没调 settings.update、也没碰压载着本请求的那条隧道。
      return sendJson(res, 200, { ok: true, verified: true, target: core.normalizeRelayUrl(target) });
    }
    // ── 第二段：落盘（`stage:"commit"` 或不传 stage）──
    // 判「换地址了没有」按**主用那条**比：只发 `relayUrls` 时新主用是它的首项（见
    // docs/relay-multi-address.md 第 2 条），只看 `relayUrl` 这一格会漏判，换地址那套
    // 迁移登记与「等新隧道注册上再回包」就都不会跑。
    const nextPrimary = parsed.patch.relayUrls !== undefined
      ? (core.normalizeRelayUrlList(parsed.patch.relayUrls)[0] || '')
      : (parsed.patch.relayUrl !== undefined ? core.normalizeRelayUrl(parsed.patch.relayUrl) : null);
    const urlChanged = nextPrimary !== null && nextPrimary !== core.normalizeRelayUrl(state.relayUrl);
    try {
      // `notify: false` 是关键：订阅者（装配层那个 watch）一跑就会重配隧道，而那一发响应
      // 还没吐完。所以先只落盘，回完包再通知。
      await settings.update(parsed.patch, { notify: false });
    } catch (error) {
      return sendJson(res, 400, {
        ok: false,
        error: { code: 'config-rejected', message: String(error?.message || error) },
      });
    }
    // 改了端口：下一次同步前必须重新探一次（首选端口被占时要让内核换一个），
    // 否则二维码与状态里报的仍是一个没人监听的端口。
    if (parsed.patch.lanPort !== undefined && typeof resolveLanPort === 'function') {
      await resolveLanPort().catch(() => undefined);
    }
    const view = { ok: true, config: configView(state), addresses: addressView() };
    // 显式 commit 且换了地址：必须等这次下发的结果。旧隧道在这期间还开着（见
    // lib/relay/migrate.js 的 linger），所以这一发响应仍然送得回去。
    if (stage === 'commit' && urlChanged) {
      try {
        await applyNowAndWait();
      } catch (error) {
        return sendJson(res, 502, {
          ok: false,
          config: configView(state),
          error: { code: 'relay-switch-failed', message: String(error?.message || error) },
        });
      }
      return sendJson(res, 200, { ...view, migrated: true });
    }
    sendJson(res, 200, view);
    // 推给旁路：改地址 / 端口 / 局域网开关都会重配隧道与直连，这一下多半会断。
    afterResponse(() => applyNow());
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
   * `POST /api/mobile/v1/relay/control-sync` —— 立刻向总控报一次地址，并等它的回执。
   *
   * 手机网络页那颗「立即同步」的**上报那一半**；查询那一半在手机自己身上（连总控 `/ws/app`
   * 拉一份密文、用本机 HK 解开）。这里不做查询是有意为之：总控对这台设备只存它自己发上去的
   * 那份密文，没有比它更新的东西可查 —— 要分辨的只是「总控那份旧不旧」，那只能由手机比。
   *
   * 回执带三样：`control`（连没连上、总控认没认这发）、`addresses`（这台**此刻会报上去的**
   * 明文清单，给手机与总控那份逐条比）、`at`（采样时刻）。那份地址不高出既有能力面：
   * 手机本来就能用同一把 HK 从总控解开它。
   *
   * 只等有界的一小段（`CONTROL_SYNC_WAIT_MS`）：没开上报 / 连不上就当场给结论，不要让人
   * 对着一个转圈等六秒。`sync()` 内部按地址签名判变化，连着点不会多发 —— 没有变化时它
   * 什么都不发，这里如实回「已是最新」。
   */
  async function handleControlSync(_ctx, _req, res) {
    if (typeof syncControl !== 'function' || typeof getControl !== 'function') return unavailable(res);
    // 用户关了自动上报：连都不会连，催也催不动，等也等不出回执，当场给结论。中转关不关不影响这一条。
    const reporting = Boolean(state && state.controlReportEnabled !== false);
    if (reporting) {
      try { syncControl(); } catch { /* 拨号失败会在下面的快照里如实反映 */ }
    }
    let snapshot = getControl() || {};
    const deadline = Date.now() + CONTROL_SYNC_WAIT_MS;
    while (reporting && !snapshot.published && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, CONTROL_SYNC_POLL_MS));
      snapshot = getControl() || {};
    }
    // 让电脑自己把「总控此刻存着的地址」取回来、解开，一并发给手机：手机据此直接比对，
    // 不再需要自己攥着总控令牌（那正是「重开 / 令牌失效就同步不了」的根源）。取不到就 null，
    // 手机回退到老路径（自己连总控），行为不变。
    let stored = null;
    if (snapshot.published === true && snapshot.connected === true && typeof getHistoryKey === 'function') {
      try {
        const historyKey = getHistoryKey() || '';
        const plain = await queryControlDirectory(snapshot.url, snapshot.token, state && state.instanceId, historyKey, 4000, state && state.ipVersionPolicy);
        if (plain && Array.isArray(plain.addresses)) {
          stored = plain.addresses
            .map((item) => ({ kind: typeof item?.kind === 'string' ? item.kind : '', url: String(item?.url || '').trim() }))
            .filter((item) => item.url);
        }
      } catch { stored = null; }
    }
    sendJson(res, 200, {
      ok: true,
      control: {
        url: typeof snapshot.url === 'string' ? snapshot.url : '',
        connected: snapshot.connected === true,
        published: snapshot.published === true,
      },
      addresses: typeof controlAddresses === 'function' ? controlAddresses() : [],
      // 总控此刻存着的地址明文（电脑解好给手机比的）；取不到为 null。
      stored,
      at: Date.now(),
    });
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
   * 只读诊断：故障台账 + 地址候选的端口细节。两张嘴共用这一份 —— 手机上那条链路还通时走
   * `GET /api/mobile/v1/relay/diagnostics`，连不上时由总控转达、经 `lib/relay/control.js`
   * 的 `diagnostics` 出口回给手机。
   *
   * 隧道为什么断、局域网为什么没起来，答案在故障台账与端口自检这两处；两条一起给，
   * 手机上一页就能回答「这台到底怎么了」。
   *
   * `apply` 那一格是「按新配置重建隧道」的失败台账：以前那一发被 `.catch(() => undefined)`
   * 吞掉，换地址失败在手机上表现为「保存成功、然后永久离线」，谁也说不清为什么。它只留最近
   * 一条（时间 + 一句话 + 当时要切过去的地址），不带堆栈 —— 宿主内部路径对手机没用。
   *
   * **不搬堆栈**：台账的 message 只取第一行，截断 300 字。
   *
   * 2026-10-27 起多四格：`host` / `relay` / `sidecar` / `mirror`。手机那个「延迟浮窗」里的
   * 「诊断」块就是把这几格抄成几行人话 —— 用户问「这台电脑到底怎么了」时，光有故障台账
   * 答不了「插件是哪一版、后台服务重启过几回、镜像还推不推得动」。
   * **仍然只读、仍然只进不出**：注册密钥、配对码、`lanSecret`、访问 token 一格都不出现。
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
    handleRelayConfigSave,
    handleRelayToggle,
    handleRelayRegenerate,
    handleRelayRevokeAll,
    handleRelayReconnect,
    handleControlSync,
    handleRelayRestartSidecar,
    handleRelayCheckPort,
    handleRelayProbe,
    handleRelayDiagnostics,
    // 同一份诊断的第二个出口：总控转达的「请自检」（见 lib/relay/control.js）。
    diagnostics: buildDiagnostics,
  };
}

module.exports = {
  createRelayControlHandlers,
  configView,
  configPatch,
  AFTER_RESPONSE_MS,
  CONFIG_BODY_MAX,
  PROBE_MAX_URLS,
  CONTROL_SYNC_WAIT_MS,
  FAULT_TAIL,
  NAME_MAX_CHARS,
  STAGES,
};
