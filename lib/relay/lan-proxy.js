// 2026-12-29：反馈 8396:24606 —— 实名预检口只放进本机操作白名单，仍不接受远程设备调用。
// 2026-12-22：一键搭建只读白名单只放行 GET/HEAD，setup-state 的写方法改走本机来源校验（issue #160）。
// 2026-12-19：搭建白名单拆成两组——页面与只读状态对可信局域网放行，操作类只认本机来源（用户拍板）。
// 2026-12-18：搭建白名单口只对本机 / 同网直连免凭据裸转发；反代转发来的落回鉴权。
// 2026-12-17：白名单加主账号浏览器授权口 /api/relay/agent/aliyun-oauth。
// 2026-12-16：配对换码挪到凭据回包写出之后，回包没送出去就留着二维码供手机重扫。
// 2026-12-16：上游 HTTPS 为 opt-in，证书由使用者经环境变量指定；默认明文行为不变。
// 2026-12-15：转发手机同源请求时把 Origin 对齐到上游 Host，避免宿主同源校验回 403（issue #105）。
// 2026-12-15：一键搭建网络放行——精确白名单内的页面与 agent 口无需配对凭据、裸转发（不写 via），
//   让浏览器能直接打开并操作；名单与边界见下方 SETUP_NETWORK_VIEW_PATHS / SETUP_NETWORK_OPERATION_PATHS。
// 2026-12-06：回环入口鉴权前放行 /api/mobile/v1/pair——手机经命名隧道配对走这条，漏放行被误报「二维码已失效」。
// 2026-12-02：畸形请求行在 URL 解析处抛错会穿透成进程级未捕获异常，收进 try 后回 400。
// 2026-11-30：Windows 上系统服务持有首选端口时 listen 抛 EACCES/EPERM，专属回环入口同样退到内核另分端口。
// 2026-11-30：需求变为不接老配对——/__lan_pair 的六位码入口直接拒掉，带票据的二维码照常配。
// 代理已授权移动请求，独立绑定双栈监听并透传 mux 手机端存活证明。
'use strict';
// 只绑定指定入口；换号决策交给带发现能力保护的生命周期。
// 电脑加密配对与隧道透传仅按精确路径放行，身份由上游独立协议校验。
// 浏览器是跨源客户端，仅这两条精确路径回 CORS 并接住预检；其余未出示凭据的请求一律回不带身份的
// 404（与中转同口径），出示了凭据但没通过才回可识别的 401。

/**
 * 局域网直连代理：手机在同一个 Wi-Fi 下直接访问
 * http://<电脑IP>:<lanPort>，带上配对拿到的令牌后代理到本机 dsh web。
 *
 * 只服务 App：不给任何网页（网页版配对页与网页本体已删除）。未出示凭据的请求回一个不带身份的
 * 404，出示了凭据但没通过才回可识别的 401 —— 直连口可能直接暴露在公网，扫描器不该能从回包里
 * 认出这是什么。
 *
 * 2026-12-15 起多一类例外：一键搭建网络的页面与它用的 agent 口走精确白名单，在鉴权前放行、
 * 转发时不写 via 头。白名单是精确路径集合，不含中转链路、不含别的控制面写口。
 *
 * 2026-12-19 用户拍板收窄了这道豁免：同一局域网里的其他设备只剩下「看页面、读只读状态」，
 * 部署、frp 配置（含 token）、阿里云凭据写入这些操作口只让本机浏览器与面板调。没有改成
 * 「一律要配对凭据」，是因为浏览器手里拿不到配对凭据，那样会把这整页直接做成死路。
 *
 * 与中转隧道的关系：同网走本代理（零延迟、不依赖公网），异地走 dsh-mobile-server 中转；
 * 两者互不影响，可同时开启。
 *
 * 镜像快照那条捷径的响应体 gzip 是异步压的（见 `shared/http-util.js`）：头要等压缩回来
 * 再写，`content-encoding` 一旦在 `writeHead` 之后补就再也标不上去。
 */

const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const { WebSocketServer, WebSocket } = require('ws');
const core = require('./core.js');
const { webUpstreamOf, requestOptions, wsOptions, wsProtocolOf } = require('./upstream-tls.cjs');
const { advertisedCandidatesWithPublicFallback, ipv6Candidates, isGlobalUnicastV6 } = require('./lan-network.cjs');
const { isFreshRequest } = require('../shared/fresh-request');
const { encodeJsonBody } = require('../shared/http-util');
const { withViaHeader, stripHeader } = require('../shared/via-header');
const { createPairThrottle } = require('../shared/pair-throttle');
const { openSealedPairRequest, sealPairResponse } = require('../shared/e2ee-pair');
const permissions = require('../mobile/permissions.js');
const credentials = require('../shared/credentials-entry.js').credentialsEntry();
const { trustedLocalNetworkUi, isLoopbackAddress } = require('../http/routing.js');

const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'content-length',
]);

// 上游 WS 握手的一发超时：连上之后这条连接就是长连接（HMR、SSE 都从它过），
// 所以只在「还没握上」这段时间里计时。
const WS_UPSTREAM_HANDSHAKE_MS = 10_000;
// 上游已经握上、手机的握手还没完成的这一瞬间，上游先推过来的字节最多攒这么多。
// 它兜的是一个**停不下来的源头**（页面在自增、在循环 push，而手机那头永远不来握手），
// 不是「一轮推送有多大」：预览页面一次推几 MB 很正常，按 1MiB 判超限只会把正常的页面
// 判成 502。
const WS_UPSTREAM_PENDING_MAX_BYTES = 32 * 1024 * 1024;
// 局域网直连允许同时活着的上游 SSE 条数。它兜的是**半开连接**：手机走了但 TCP 还没
// 被拆掉（飞机模式、睡死、拔线都不会发 FIN），只有这种情况才需要一道闸。
// 与中转路的上限（tunnel.js 的 MAX_UPSTREAM_SSE_CONNECTIONS，同为 64）取同一个数：两条路
// 通向同一个宿主、同一种资源，一台手机的几个被丢弃连接不该把另一条路挡在 429 外面。
// 这边每台设备各有自己的 TCP，实测 3 台设备正常十来条，所以这个数只当失控闸——正常使用
// 不该碰到它。
const MAX_UPSTREAM_SSE_CONNECTIONS = 64;

// 局域网配对请求体的线上上限：配对体只有码 + 设备元信息（与宿主那条 `/pair` 同档），
// 24KB 已经很宽。这条入口未认证，超限立即断开，不能先攒满整个 body 再谈限流。
const LAN_PAIR_MAX_BODY = 24 * 1024;

// 电脑加密配对那条精确路径。浏览器跨源发它必然带一次预检，而预检带不了任何自定义头，
// 所以它必须能在未认证分支之前被接下来（见 handleCorsPreflight）。
const REMOTE_PAIR_PATH = '/api/mobile/v1/remote-computers/pair';
// 一键搭建网络（2026-12-19 用户拍板收窄）：同一局域网里的其他设备只能看页面、读只读状态。
// 只读白名单只放行 GET/HEAD；setup-state 同时列在操作口里，它的 POST 等写方法要过本机来源校验。
// 所有条目都是本项目自己的固定端点，不接受路径参数；前缀不匹配一律不放行。
// 转发时省略 via 头，否则宿主控制面的「仅本机」守卫会把它们当远程请求挡掉。
const SETUP_NETWORK_VIEW_PATHS = new Set([
  '/setup-network',
  '/network',
  '/api/relay/panel/setup-network',
  '/api/relay/panel/network',
  '/api/relay/agent/setup-state',
  '/api/relay/status',
]);
// 操作类口：部署、服务商线路（frp 配置里带 token）、阿里云凭据写入等。这些只让本机浏览器与
// 面板调——同网其他设备拿到同一个页面也调不动。没有改成「一律要配对凭据」：浏览器拿不到配对
// 凭据，那样会把「打开这一页就能操作」这条路直接做死；本机来源的门槛刚好只挡住别的设备。
const SETUP_NETWORK_OPERATION_PATHS = new Set([
  '/api/relay/agent/setup-regions',
  '/api/relay/agent/setup-balance',
  '/api/relay/agent/setup-deploy',
  '/api/relay/agent/setup-notify',
  '/api/relay/agent/setup-notify-v2',
  '/api/relay/agent/setup-session-archive',
  '/api/relay/agent/setup-prepare',
  '/api/relay/agent/setup-permissions',
  '/api/relay/agent/setup-realname',
  '/api/relay/agent/setup-frpc',
  '/api/relay/agent/setup-frpc-check',
  // 与只读白名单共用的状态口：GET/HEAD 走上面的只读放行，POST 只认本机来源。
  '/api/relay/agent/setup-state',
  '/api/relay/agent/ai-options',
  '/api/relay/agent/ai-launch',
  '/api/relay/agent/aliyun-credential',
  '/api/relay/agent/aliyun-oauth',
  '/api/relay/agent/frp',
  // 一键搭建页上的「打开远程访问并重试」按钮：改成总开关本身，同样只让本机调。
  '/api/relay/toggle',
]);

/** 对端地址归一：去方括号与 IPv6 zone 后缀，`::ffff:a.b.c.d` 还原成 IPv4。 */
function normalizePeerAddress(value) {
  if (typeof value !== 'string') return '';
  let address = value.trim().toLowerCase().replace(/^\[|\]$/g, '');
  const zone = address.indexOf('%');
  if (zone !== -1) address = address.slice(0, zone);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(address);
  return mapped ? mapped[1] : address;
}

/** 本机所有网卡上的地址，用来判「这一发是不是这台机器自己发起的」。 */
function localInterfaceAddresses() {
  const out = new Set();
  for (const rows of Object.values(os.networkInterfaces())) {
    for (const row of rows || []) {
      const address = normalizePeerAddress(row && row.address);
      if (address) out.add(address);
    }
  }
  return out;
}

// CORS 只给这一条路径（升级那条约定的 101 不用 CORS 也不做预检），且只回显请求的 Origin：
// 这里不是鉴权边界，配对本身有一次票据 + E2EE 证明，回显就够了。
const CORS_ALLOW_METHODS = 'POST, OPTIONS';
const CORS_ALLOW_HEADERS = 'content-type, x-dsh-instance';
const CORS_MAX_AGE = '600';

function createLanProxy(opts) {
  const {
    lanPort,
    // 专属回环入口的首选端口（落盘值）。0 = 让内核分配；被占时也退到内核分配，实绑值对外报出去。
    ingressPort = 0,
    ipv4Enabled = true,
    pairingCode,
    pairingTicket = '',
    instanceId,
    // 换身份过渡期的旧实例号：本机此刻同时认新号和旧号（见 core.rotateIdentity）。
    previousInstanceId = '',
    lanSecret,
    upstreamPort,
    upstreamHost = '127.0.0.1',
    // 用户手填的直连地址（穿透域名 / 公网 IP）：经第三方穿透落到本代理的请求用它判通道。
    manualLanUrl = '',
    onLog = () => {},
    /**
     * 桌面用户授权回调：async (device) => ({ approved, platform? })。
     * 默认**拒绝**。旧实现默认 `{ approved: true }`，任何忘了传 onApprove 的调用方
     * 都会退化成「知道 6 位配对码即可直连」的 fail-open——授权判断必须显式给出。
     */
    onApprove = async () => ({ approved: false }),
    /**
     * 配对成功之后调一次：换码 + 换票据（§5.1）。来回调交回装配层，因为「换」这件事要
     * 同时写宿主状态并让旁路重读配置，不是这个代理的职责。
     */
    onPaired = null,
    /**
     * 向主进程现取「当前配对码 / 票据 / 实例号」的回调：async () => ({ pairingCode, pairingTicket, instanceId }) | null。
     * 二维码是主进程按它手里那份画的，局域网配对却跑在旁车里；旁车缓存的那份一旦和主进程错开，
     * 手机扫了完全正常的码也会被判「对不上」。有它就每次配对前现取一份（唯一真源）；取不到再退回
     * 自己缓存的那份，别把配对彻底卡死。
     */
    authoritativePairing = null,
    /** 读取隔离：本地镜像快照读取回调，命中时直接回（不再连主进程）。 */
    readSnapshot = () => null,
    /** 上游 SSE 的失控闸，默认见 MAX_UPSTREAM_SSE_CONNECTIONS。 */
    maxUpstreamSse = MAX_UPSTREAM_SSE_CONNECTIONS,
    /** 本机网卡地址表（测试注入用）：不给就现取 os.networkInterfaces()。 */
    localNetworkAddresses = null,
  } = opts;
  const webUpstream = webUpstreamOf();
  const upstreamRequest = webUpstream.enabled ? https.request : http.request;
  // 操作类白名单的「本机」判据：回环来源，或本机任一网卡地址（浏览器用局域网 IP 打开这一页时
  // 对端就是本机那块网卡）。测试注入一份地址表就能模拟「同网另一台设备」。
  //
  // 地址表按需刷新：笔记本换 Wi-Fi、DHCP 换租约后本机地址会变，代理进程不会重启；只在启动
  // 那一刻取一次的话，用户在新地址上打开这一页会被当成别的设备。刷新只在没命中时做一次，
  // 操作类请求本来就少，不用每发都扫一遍网卡。注入的地址表不刷新（测试要固定场景）。
  const injectedAddresses = Array.isArray(localNetworkAddresses)
  const readOwnMachineAddresses = () => new Set(
    (injectedAddresses ? localNetworkAddresses : [...localInterfaceAddresses()])
      .map(normalizePeerAddress)
      .filter(Boolean),
  );
  let ownMachineAddresses = readOwnMachineAddresses();

  // 手填直连地址的 host。经第三方穿透（frpc 等）落到本代理的请求，Host 是穿透域名而不是
  // 局域网那台的 IP；不区分就会把「外网穿透」在设备列表里显示成「局域网」，排查直接被带偏。
  const manualDirectHost = (() => {
    try { return manualLanUrl ? new URL(manualLanUrl).hostname.toLowerCase() : '' } catch { return '' }
  })();
  /** 这条请求实际从哪条通道来：命中手填直连的 Host 记 direct，回环来源记 tunnel，否则按监听族分 ipv6 / lan。 */
  const channelFor = (req) => {
    if (manualDirectHost) {
      const host = String(req?.headers?.host || '').trim();
      if (host) {
        try {
          if (new URL(`http://${host}`).hostname.toLowerCase() === manualDirectHost) return 'direct';
        } catch { /* 非法 Host 当没命中 */ }
      }
    }
    // 反馈 1562：第三方穿透（节点小宝等）从回环把流量转进本代理，本机监听是 IPv4、
    // Host 又不命中手填域名，旧判据会记成 lan，把「外网穿透」在设备列表里显示成「局域网」。
    // 回环来源一律记 tunnel（白名单内、面板有文案、控制面只看标记非空），不冒充局域网。
    const remote = String(req?.socket?.remoteAddress || '').toLowerCase();
    if (remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1') return 'tunnel';
    return req?.socket?.localFamily === 'IPv6' ? 'ipv6' : 'lan';
  };

  const inboundSockets = new Set();
  const trackSocket = socket => {
    inboundSockets.add(socket);
    // 手机切网/睡死时 TCP 可能半开无 FIN。开保活让内核在空闲后主动探测对端，
    // 别让一条僵尸连接一直占着订阅与内存直到 OS 的分钟级重传超时。
    try { socket.setKeepAlive(true, 30_000) } catch { /* 已关闭/老运行时忽略 */ }
    socket.once('close', () => inboundSockets.delete(socket));
  };
  let server = null;
  // IPv6 那条监听（`::`，ipv6Only）。它可能压根没建立（机器没有 IPv6），所以单独存一份。
  let v6Server = null;
  // 专属回环入口那条监听；它只听 127.0.0.1，实绑端口单独报给宿主落盘。
  let ingressServer = null;
  let actualIngressPort = 0;
  let wss = null;
  // 活着的上游请求计数（自检台账与失控闸消费）：见 proxyToUpstream 的拆除注释。
  let upstreamOpen = 0;
  let upstreamSseOpen = 0;
  // 实际监听的端口。首选端口被占时（见 lib/relay/port-allocator.cjs）会退到内核
  // 分配的空闲端口，这时对外必须报 `actualPort` 而不是 `lanPort`，否则状态接口和
  // 配对二维码里带的都是那个根本没在监听的死端口。
  let actualPort = 0;
  // 配对失败限流：ip -> { fails, lockedUntil }（与 relay 侧策略一致：5 次失败锁 60s）
  /**
   * 配对闸门（§10.4）。局域网这条**不用分来源**：来源就是手机真实的局域网地址，
   * 而按来源分桶只解决「一个人打错把所有人锁死」；这里换成不看来源的全局令牌桶，
   * 与宿主那条完全同口径（`shared/pair-throttle.js`）。
   *
   * 两份状态各自独立：这条跑在旁路子进程里、那条跑在主进程里，跨进程共享要么加锁
   * 要么走 RPC，而两条路的网络含义本来就不同。
   */
  const pairThrottle = createPairThrottle();

  /**
   * 签发凭据。**在旁路子进程里必须走 IPC**（§3.7）：这个进程拿的是凭据库的只读副本，
   * 自己写盘只会和主进程那份互相覆盖（旁路签的吊销会被回滚、主进程签的在旁路查不到，
   * 经中转配上的手机回局域网就是 401）。装配层传进来就走它，测试里不传就用本地库。
   */
  /** 本机此刻认的实例号列表（当前号在前，过渡期旧号在后，去重）。 */
  const acceptedInstanceIds = (() => {
    const ids = [];
    if (typeof instanceId === 'string' && instanceId) ids.push(instanceId);
    if (typeof previousInstanceId === 'string' && previousInstanceId && previousInstanceId !== instanceId) ids.push(previousInstanceId);
    return ids;
  })();

  /** 按凭据原串查记录：新旧号各试一次（换身份过渡期，还没换过来的手机凭据仍挂在旧号下）。 */
  const lookupKnown = (presented) => {
    for (const id of acceptedInstanceIds) {
      const found = credentials.lookup(presented, id);
      if (found) return found;
    }
    return null;
  };

  /** 无状态令牌验签：新旧号各试一次。 */
  const verifyLanAnyId = (token) => acceptedInstanceIds.some((id) => core.verifyLanToken(lanSecret, token, id));

  const issueCredential = typeof opts.issueCredential === 'function'
    ? opts.issueCredential
    : (device, extra) => credentials.issue(instanceId, device, '', undefined, extra);

  /**
   * 当前配对码与票据。
   *
   * **必须是取值而不是快照**：配对成功之后宿主会立刻换码 + 换票据（§5.1），而重建局域网
   * 代理会把刚握上的连接全掐掉。传入的是取值器就只换值、不动监听。
   */
  const currentPairing = typeof opts.currentPairing === 'function'
    ? opts.currentPairing
    : () => ({ code: pairingCode, ticket: pairingTicket });

  /**
   * 这一发校验用的配对码 / 票据 / 实例号，**以主进程为准**。
   *
   * 二维码由主进程按它手里的配对码与票据生成；局域网配对跑在旁车里，旁车缓存的那份只要和主
   * 进程错开（刚换码换票还没下发到旁车、旁车就地更新留了旧代、旁车启动早于当前状态），手机
   * 扫了完全正常的二维码也会被判「票 / 实例号对不上 → 拒绝新设备」。所以每次配对前现向主进程
   * 要一份。取不到（老宿主没有这条内部路由、或一时没答上）再退回旁车缓存的那份，别把配对卡死。
   */
  async function resolvePairing() {
    if (typeof authoritativePairing === 'function') {
      try {
        const next = await authoritativePairing();
        if (next && typeof next === 'object' && typeof next.pairingTicket === 'string') {
          return {
            code: typeof next.pairingCode === 'string' && next.pairingCode ? next.pairingCode : (currentPairing().code || ''),
            ticket: next.pairingTicket,
            instanceId: typeof next.instanceId === 'string' && next.instanceId ? next.instanceId : instanceId,
          };
        }
      } catch { /* 退回缓存那份 */ }
    }
    const cached = currentPairing();
    return { code: cached.code || '', ticket: cached.ticket || '', instanceId };
  }

  function log(...args) {
    onLog('[lan-proxy]', ...args);
  }
  /** 日志里的监听地址：IPv6 按 URL 习惯套方括号（`[::]`），IPv4 原样。 */
  function formatHost(host) {
    const text = String(host);
    return text.includes(':') ? `[${text}]` : text;
  }

  /**
   * 转给上游前对齐 Origin：手机页同源请求写的 Origin 是它访问代理用的那个地址，上游 Host
   * 已经换成回环/绑定地址，原样带过去宿主的同源校验会回 403。只在 Origin 与请求 Host 的
   * 主机端口一致（确实是同源请求）时改写；跨源 Origin 原样留，交给宿主照旧拒绝；没有不动。
   */
  function alignOrigin(req, headers, authority) {
    const origin = req.headers.origin;
    const requestHost = req.headers.host;
    if (typeof origin !== 'string' || !origin || typeof requestHost !== 'string' || !requestHost) return;
    try {
      const parsed = new URL(origin);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
      // 按 Origin 自己的协议解析 Host，默认端口归一化才和浏览器看到的一致（宿主也是这么比的）。
      if (parsed.host !== new URL(`${parsed.protocol}//${requestHost}`).host) return;
    } catch {
      return;
    }
    headers.origin = `http://${authority}`;
  }

  /** 闸门状态重置（测试用）。 */
  function resetPairThrottle() {
    pairThrottle.noteSuccess();
  }

  /**
   * 请求出示的凭据原文，取不到返回 null。
   *
   * 接受**任意非空串**，不再只认 `dshc_` 前缀（§3.2）：T1 是 `<实例号>.<exp>.<随机>`，
   * 旧版是 `dshc_…`，升级前的老 App 还有 HMAC Bearer —— 三种都从这里过，由查库结果决定
   * 走哪条路。App 把设备凭据放在独立的 `X-Dsh-Device-Credential` 头里，`Authorization`
   * 留给宿主 token；`Authorization` 分支是给「只有一枚 Bearer 的旧客户端」的兜底。
   *
   * 旧实现只在这两处找 `dshc_`，于是本函数对真实 App 的 T1 流量恒为 null，
   * 「吊销能作用于局域网直连」永远落不了地。
   */
  function presentedCredential(req) {
    const raw = req.headers['x-dsh-device-credential'];
    const header = Array.isArray(raw) ? raw[0] : raw;
    if (typeof header === 'string' && header.trim()) return header.trim();
    const m = /^Bearer\s+([^\s]+)$/.exec(req.headers.authorization || '');
    return m ? m[1] : null;
  }
  /**
   * 这条请求对应的凭据记录（可能来自凭据头、Bearer 或 cookie）。
   *
   * 换上游令牌用（§3.3）：
   *  - 新 T1 记录**不带 `hostToken`**，代理把请求里出示的那一枚原样设成上游 `Authorization`；
   *  - 旧的 HMAC 记录仍用存下来的 `hostToken`（它那一枚是宿主的无状态令牌，规整不了）。
   * 只有 cookie、没有 Bearer/头的请求（预览这类）也要能从 cookie 查记录，否则那条路径
   * 换不到上游令牌，只能拿无状态 token 硬顶。
   */
  function credential(req) {
    const presented = presentedCredential(req);
    if (presented) {
      const found = lookupKnown(presented);
      if (found) return { record: found, presented };
      // 本机不认识这一枚（中转签的 / 升级前的 HMAC），往下按 cookie 再找一次。
    }
    const m = /dsh_lan=([^;]+)/.exec(req.headers.cookie || '');
    const token = m ? m[1] : '';
    if (!token) return null;
    const byCookie = lookupKnown(token);
    return byCookie ? { record: byCookie, presented: token } : null;
  }
  /** 上游要带的 `Authorization` 值：新记录用出示的那一枚，旧记录用存下的宿主令牌。 */
  function upstreamTokenOf(found) {
    if (!found) return null;
    if (found.record && found.record.hostToken) return found.record.hostToken;
    return found.presented || null;
  }
  /**
   * 无状态凭据校验：dsh_lan cookie 或 `Authorization: Bearer <token>`。两者同源
   * 同格式，均为 lanSecret 签名的 HMAC token；RN 在部分平台会丢弃手动 Cookie
   * 头，故 Bearer 兜底。**只在凭据库查不到之后才走这里**：新配对发的是 T1，
   * 而 T1 不是 HMAC 签名，验签必然不过。
   */
  function cookieValid(req) {
    const m = /dsh_lan=([^;]+)/.exec(req.headers.cookie || '');
    return m ? verifyLanAnyId(m[1]) : false;
  }
  function bearerValid(req) {
    const m = /^Bearer\s+([^\s]+)$/.exec(req.headers.authorization || '');
    return !!m && verifyLanAnyId(m[1]);
  }
  /**
   * 鉴权结果，**带上被拒原因**（§3.8）：被吊销 / 已过期 / 只是没有凭据。
   *
   * 顺序是这里唯一要紧的东西（§3.3）：**凭据头 → Bearer → cookie → 旧 HMAC**。前三种
   * 都按「整串拿去查库」处理 —— 查到就按记录判（吊销/过期立即拒绝、绝不回退），查不到才
   * 往下走。
   *
   * 「本机不认识这一枚」必须能回退：公网配对时凭据可能是中转签的（那条库在中转那边），
   * 宿主这里查不到；升级前的老 App 手上还有一枚 HMAC token。两种都靠无状态校验兜住，
   * 若一律拒绝，「公网配对后回到局域网直连」这个主要用法会直接 401。
   *
   * 局域网这条也要分原因：被踢的手机回家连局域网，只回一句 401 的话用户看到的还是
   * 「请求失败」，而它其实已经不能做任何事了。
   */
  function authOutcome(req) {
    const candidates = [];
    const headerRaw = req.headers['x-dsh-device-credential'];
    const header = Array.isArray(headerRaw) ? headerRaw[0] : headerRaw;
    if (typeof header === 'string' && header.trim()) candidates.push(header.trim());
    const bearer = /^Bearer\s+([^\s]+)$/.exec(req.headers.authorization || '');
    if (bearer) candidates.push(bearer[1]);
    const cookie = /dsh_lan=([^;]+)/.exec(req.headers.cookie || '');
    if (cookie) candidates.push(cookie[1]);
    // 候选里有**任何一枚**是本机签发过的，就以它为准：三种出示方式里只要有一枚能查到记录，
    // 「这台设备被吊销了」就是答案，不能靠另外两枚里更宽松的那个绕过它。
    for (const candidate of candidates) {
      const known = lookupKnown(candidate);
      if (!known) continue;
      if (known.revokedAt) return { ok: false, reason: 'revoked' };
      if (known.expiresAt && known.expiresAt <= Date.now()) return { ok: false, reason: 'expired' };
      // 还剩不到一半就顺手续期（§3.9）。
      try { credentials.renew(known); } catch { /* 续期失败不影响这一次 */ }
      return { ok: true, record: known };
    }
    if (cookieValid(req) || bearerValid(req)) return { ok: true };
    return { ok: false, reason: 'unauthorized' };
  }

  function authorized(req) {
    return authOutcome(req).ok;
  }
  /**
   * 配对失败的统一响应。
   *
   * 旧实现把「配对码错误」答成 401、把「配对码正确但桌面端拒绝」答成 403，
   * 于是 `deny` 策略下任何人都能拿状态码逐位试探出真实配对码。两种情况现在
   * 返回完全相同的状态码与响应体，配对码不再可被探测。
   */
  function pairDenied(res) {
    try {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: '配对码错误或桌面端已拒绝' }));
    } catch { /* 客户端已断开 */ }
  }

  /**
   * 下发 cookie。**值必须是请求里要返回的那一枚凭据**（§3.3）：新配对发 T1，
   * 一边 T1 一边 HMAC 会让「浏览器侧」与「App 侧」拿到两种不同身份的东西。
   *
   * `Max-Age` 是浏览器侧的事，服务端一律以记录的到期为准，所以这里沿用 30 天；
   * App 不受它影响（它自己带着 Bearer）。
   */
  function setCookie(res, credentialValue) {
    res.setHeader(
      'set-cookie',
      `dsh_lan=${credentialValue}`
      + `; Path=/; HttpOnly; SameSite=Lax; Max-Age=${core.MOBILE_TOKEN_TTL_SEC}`,
    );
  }
  /**
   * 手里一枚凭据都没有时的统一出口：404，正文只有 `{"ok":false}`。
   *
   * 直连口会被用户直接放到公网上（IPv6 直连、DDNS、反代），扫描器打根路径或随便一条路径时，
   * 回一句带产品味道的 401 等于告诉对方这里跑的是什么。中转对未认领路径早就统一回「not found」
   * （见 dsh-mobile-server 的 `NOT_FOUND`），这里跟同一个口径：路径存在与否、是不是给外人的，
   * 都不再是一个可探测的比特。正文仍用 JSON 而不是纯文本：App 的响应解析只认 JSON 对象，纯文本
   * 会被判成「响应无效」并记一次通道失败；`{"ok":false}` 对扫描器同样没有信息量。
   *
   * 浏览器导航也走这条路：这里**不再**提供网页版的配对页与配对后进入的网页本体，手机端只有 App
   * 一条路。给网页回 200 HTML 曾是刻意行为，但 App 的 `response.ok` 会当成功、把连接通道钉在
   * 局域网并重置熔断，随后解析失败就永久卡住 —— 这点便利不值那条风险。
   */
  function sendNotFound(res) {
    try {
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end('{"ok":false}');
    } catch { /* 客户端已断开 */ }
  }

  /**
   * 这条请求有没有出示任何一枚凭据（独立凭据头 / Bearer / dsh_lan cookie 三种出示方式都算）。
   *
   * 只用来分「手里什么都没有」与「手里有一枚但没通过」：前者是扫描器与浏览器，后者才是
   * 手机上真正的鉴权失败。
   */
  function hasCredential(req) {
    const raw = req.headers['x-dsh-device-credential'];
    const header = Array.isArray(raw) ? raw[0] : raw;
    if (typeof header === 'string' && header.trim()) return true;
    if (/^Bearer\s+[^\s]+$/.test(req.headers.authorization || '')) return true;
    return /dsh_lan=([^;]+)/.test(req.headers.cookie || '');
  }

  /**
   * 出示了凭据但没通过的出口。
   *
   * **绝不能回 200 HTML**：App 的 `response.ok` 会为真、把连接通道永久钉在局域网并重置
   * 熔断，随后 `res.json()` 失败报「请求失败 (HTTP 200)」，既不回退中转也不提示重配。
   *
   * 被吊销 / 已过期的要说清是哪一种（§3.8）：只回一句「缺少或无效的移动 token」时，
   * 用户看到的还是「请求失败」，而它其实已经不能做任何事了。这一档的前提是「手里有凭据」，
   * 扫描器没有，所以它不构成可被整片搜出来的指纹。
   */
  function sendUnauthorized(res, reason = 'unauthorized') {
    const body = reason === 'revoked'
      ? { ok: false, error: { code: 'device-revoked', message: '这台设备已被解除绑定，请重新扫码' } }
      : reason === 'expired'
        ? { ok: false, error: { code: 'device-expired', message: '这台设备的授权已过期，请重新扫码' } }
        : { ok: false, error: { code: 'unauthorized', message: '缺少或无效的移动 token' } };
    try {
      res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    } catch { /* 客户端已断开 */ }
  }

  /**
   * 回显请求的 Origin。跨源请求只有拿到与自己一字不差的这一条，浏览器才把响应的字节交回页面。
   *
   * 这里**不是**鉴权边界：配对那一次有票据 + E2EE 证明，这条路径之外的请求走不到这个
   * 分支（未出示凭据的落到 `sendNotFound`）。所以按请求回显，不做来源白名单、也不加开关 ——
   * 白名单只会把「官网域名换了」变成一次静默的配对失败。
   */
  function allowOrigin(req) {
    const origin = req.headers.origin;
    return typeof origin === 'string' ? origin : '';
  }

  /**
   * 浏览器对 `/pair` 这一次 POST 必然先发一次预检（它带 `content-type: application/json`），
   * 而预检本身带不了 `x-dsh-instance`，所以它只能在鉴权之前按**精确路径**接下来 ——
   * 别的路径（含同一个前缀下的其它子路径）一律照旧落到未认证的 JSON 401。
   *
   * 预检里没有凭据、也没有配对体，答它一页空响应即可：真正的配对仍要过票据与证明。
   *
   * @returns {boolean} 这条请求已经被答掉（调用方直接 return）
   */
  function handleCorsPreflight(req, url, res) {
    if (req.method !== 'OPTIONS' || url.pathname !== REMOTE_PAIR_PATH) return false;
    try {
      res.writeHead(204, {
        'access-control-allow-origin': allowOrigin(req),
        'access-control-allow-methods': CORS_ALLOW_METHODS,
        'access-control-allow-headers': CORS_ALLOW_HEADERS,
        'access-control-max-age': CORS_MAX_AGE,
        // 官网是公网 HTTPS，从它直接打本机局域网地址会被浏览器当成「本地网络访问」拦下：
        // 预检里会带 Access-Control-Request-Private-Network，这里必须显式放行，否则请求根本到不了设备。
        'access-control-allow-private-network': 'true',
      });
      res.end();
    } catch { /* 客户端已断开 */ }
    return true;
  }

  // omitVia：一键搭建网络白名单口走裸转发——仍覆盖 Host 为本机上游（否则宿主 trustedHosts 挡），
  // 但不写 x-dsh-via，让宿主控制面把它们当本机请求放行。别的流量一律不传这个参数。
  function proxyToUpstream(req, res, omitVia = false) {
    // 读取隔离：命中本地镜像快照时直接回，不再连主进程。
    // 例外：带 ?fresh=1 的写后刷新必须回源——镜像最多旧 500ms，撞上写操作会把刚做完的
    // 事显示成没生效（判定与实测见 lib/shared/fresh-request.js）。
    // 带上请求头：工人侧靠 `x-dsh-proto` 判「这条会话是不是加密的」，加密的必须回源主进程
    // （快照那把捷径不封信封，见 sidecar-facade-worker 的 snapshotRead）。
    const body = isFreshRequest(req.url) ? null : readSnapshot({ method: req.method, path: req.url, headers: req.headers });
    if (body && body.ok) {
      // 与中转那条同一条捷径：列表 / 工作区 / 消息 / 统计都在这里回，压缩才省得下来。
      // 压缩异步（见 shared/http-util.js），所以头要等 gzip 回来再写 —— `content-encoding`
      // 只能在 writeHead 之前定，先发头就再也标不上去，客户端会把压缩字节当明文解析。
      const text = JSON.stringify(body);
      const acceptEncoding = req.headers['accept-encoding'];
      void encodeJsonBody(text, acceptEncoding).then((encoded) => {
        try {
          if (res.headersSent || res.writableEnded) return;
          res.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            vary: 'accept-encoding',
            ...(encoded.gzip ? { 'content-encoding': 'gzip' } : {}),
          });
          res.end(encoded.body);
        } catch { /* 已关闭 */ }
      });
      return;
    }
    const authority = `${formatHost(upstreamHost)}:${upstreamPort}`;
    let headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !HOP_BY_HOP.has(k)));
    if (omitVia) {
      // 与 withViaHeader 同一口径：删掉客户端自带的 via / host（大小写不敏感），覆盖 Host 为本机上游，
      // 只是不写 via。否则控制面的「仅本机」守卫会把它当远程请求挡掉——那正是要放掉的边界。
      stripHeader(headers, 'x-dsh-via');
      stripHeader(headers, 'host');
      headers.host = authority;
    } else {
      headers = withViaHeader(headers, channelFor(req), authority);
    }
    alignOrigin(req, headers, authority);
    const isSse = String(req.headers.accept || '').toLowerCase().includes('text/event-stream');
    if (isSse && upstreamSseOpen >= maxUpstreamSse) {
      // 留一行日志：否则事后只看到手机端「连不上」，看不出是被这道闸挡的。
      log(`上游 SSE 已达上限 ${maxUpstreamSse}，拒绝新流（手机侧会重连）`);
      try {
        res.writeHead(429, { 'content-type': 'text/plain; charset=utf-8', 'retry-after': '2' });
        res.end('局域网直连的上游长流已达上限，请稍后重连\n');
      } catch { /* 已关闭 */ }
      return;
    }
    upstreamOpen += 1;
    if (isSse) upstreamSseOpen += 1;
    const up = upstreamRequest(
      {
        hostname: upstreamHost, port: upstreamPort, method: req.method, path: req.url, headers,
        ...requestOptions(webUpstream, upstreamHost),
      },
      (ures) => {
        const out = {};
        for (const [k, v] of Object.entries(ures.headers)) {
          // `content-length` 照原样转出去（**它不是逐跳头**，见 `HOP_BY_HOP` 上面那条说明）：
          // 丢了它，每一发响应都退化成 chunked，客户端拿不到长度 —— 小到进度条、大到
          // 「这份文件收完了没有」都无从判断。中转那条路早就这么处理了
          //（`dsh-mobile-server` 的 `headers.rs` 里那个 `forwardable_response_header`），
          // 两条路对同一个宿主必须给同一份头，否则同一个文件在 Wi-Fi 下和在外面表现不一样。
          if (!HOP_BY_HOP.has(k) || k === 'content-length') out[k] = v;
        }
        res.writeHead(ures.statusCode, out);
        // SSE 的第一段（`: connected` 与响应头）要立刻到手机，别等内核攒够一个段。
        // 少了这一下，弱网 / 代理缓冲会把「流建好了」拖到十几秒之后。
        if (typeof res.flushHeaders === 'function') res.flushHeaders();
        ures.pipe(res);
      },
    );
    // 计数只在这里退：ClientRequest 的 close 一定会来（正常收尾、报错、被 destroy 都算）。
    up.on('close', () => {
      upstreamOpen -= 1;
      if (isSse) upstreamSseOpen -= 1;
    });
    up.on('error', (err) => {
      // 手机端已断开：res 随之销毁/结束，上游的 socket hang up 属于正常收尾，别再刷错误。
      if (res.destroyed || res.writableEnded || req.socket?.destroyed) return;
      log('proxy error:', err.message);
      try {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(`upstream error: ${err.message}`);
      } catch { /* 已关闭 */ }
    });
    /**
     * 手机走了，必须把上游这条请求一起拆掉。
     *
     * 只挂 `error` 的话，手机断开后上游请求还活着，宿主那边的响应永远等不到 `close`，events
     * 流与每条会话流的订阅就永不退订，宿主继续往一条没人读的连接上生成帧与正文。中转路径有
     * `httpCancel` 帧负责拆，局域网这条路同样要有。
     *
     * 判据是 `res.writableEnded`：正常活完的响应结束时就已置位，只有客户端提前走才落到 false。
     */
    res.on('close', () => {
      if (res.writableEnded) return;
      try { up.destroy() } catch { /* 已断开 */ }
    });
    // GET/HEAD 没有请求体：直接收尾发出去，不要依赖 `req` 的 `end` 事件 —— SSE 客户端的
    // 那条连接未必会像普通 fetch 一样把请求流收掉，`pipe` 一直不 end，上游就永远不处理。
    if (req.method === 'GET' || req.method === 'HEAD') up.end();
    else req.pipe(up);
  }

  /**
   * 内部通道断了时的兜底：把这一发配对原样转给电脑本机那条配对接口（`/api/mobile/v1/pair`）。
   *
   * 那条接口整个跑在主进程里——用主进程自己那份配对码 / 票据、自己审策略、自己签发凭据，
   * 完全不经过「旁车问主进程」这条内部通道。中转配对走的就是它，日常手机请求也都经这条上游
   * 转发，可靠性有保障。旁车只在内部那两步（问放行 / 签发）没答上时才落到这里；平时成功那
   * 一路照旧在本地完成，保留 Set-Cookie 等局域网原有行为。
   */
  function forwardPairToUpstream(req, res, rawBody) {
    if (res.headersSent || res.writableEnded) return;
    const baseHeaders = { 'content-type': 'application/json' };
    for (const key of ['x-dsh-instance', 'x-dsh-proto']) {
      if (req.headers[key]) baseHeaders[key] = req.headers[key];
    }
    const headers = withViaHeader(baseHeaders, 'lan', `${formatHost(upstreamHost)}:${upstreamPort}`);
    const payload = Buffer.from(String(rawBody || '{}'), 'utf8');
    headers['content-length'] = String(payload.length);
    const up = upstreamRequest(
      {
        hostname: upstreamHost, port: upstreamPort, method: 'POST', path: '/api/mobile/v1/pair', headers,
        ...requestOptions(webUpstream, upstreamHost),
      },
      (ures) => {
        const chunks = [];
        ures.on('data', (chunk) => chunks.push(chunk));
        ures.on('end', () => {
          if (res.headersSent || res.writableEnded) return;
          const raw = Buffer.concat(chunks);
          // 宿主那个「浏览器访问被禁」的 403 是批准通道没准备好，不是电脑拒绝这台手机。
          // 在这里就换成可区分的结果，别让它一路穿到手机、被读成「配对码不对或电脑拒绝」。
          if (ures.statusCode === 403 && /Browser access is disabled/i.test(raw.toString('utf8'))) {
            res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, code: 'approval-unavailable', error: '配对通道暂时没准备好' }));
            return;
          }
          const out = {};
          for (const [k, v] of Object.entries(ures.headers)) {
            if (k.toLowerCase() === 'content-length') continue;
            if (!HOP_BY_HOP.has(k)) out[k] = v;
          }
          res.writeHead(ures.statusCode, out);
          res.end(raw);
        });
      },
    );
    up.on('error', (error) => {
      log('pair fallback upstream error:', error && error.message);
      try { res.writeHead(502, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: 'internal error' })); } catch { /* 已关闭 */ }
    });
    res.on('close', () => { if (!res.writableEnded) { try { up.destroy() } catch { /* 已断开 */ } } });
    up.end(payload);
  }

  /** 升级还没被 ws 接管时的普通 HTTP 应答（对方看到的是握手失败与状态码）。 */
  function refuseSocket(socket, status, message) {
    const safe = String(message).replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));
    const body = Buffer.from(
      `<!doctype html><meta charset="utf-8"><title>预览未建立</title><p>${safe}</p>`,
      'utf8',
    );
    try {
      socket.write(
        `HTTP/1.1 ${status} ${http.STATUS_CODES[status] || 'Error'}\r\n`
        + 'Content-Type: text/html; charset=utf-8\r\n'
        + `Content-Length: ${body.length}\r\n`
        + 'Connection: close\r\n\r\n',
      );
      socket.end(body);
    } catch { /* 对端可能已经走了 */ }
  }

  /**
   * 局域网里的 WebSocket 升级。
   *
   * 两条与 HTTP 路径（`proxyToUpstream`）必须一致的规则，缺一条内置浏览器就打不开：
   * **转发头**——丢掉逐跳头、补 host，并按本机为该设备保存的凭据补上宿主 token（什么都不带地连
   * 上游，宿主的预览管道会判「没有移动端凭据」直接回 401）；**先连上游、连上再对手机回 101**
   * ——手机侧原生管道只在握手根本没成时才换下一条候选（见 `PreviewModule.kt` 的 `Pipe.connect`），
   * 回了 101 就把这条当可用，之后再断只会关掉整个内置浏览器、永不回退到中转；上游拒绝时状态码
   * 必须原样回给手机。
   *
   * 上游在手机收到 101 之前推来的字节只能暂存在 `pending`，凡是这条连接已废（手机走了、上游断了、
   * 攒不下）的地方都必须清空它 —— 少一次，这份缓冲就永久留在闭包里，几小时后宿主整进程 OOM。
   */
  function handleUpgrade(req, socket, head) {
    const mux = req.method === 'GET' && String(req.url || '').split('?')[0] === '/api/mobile/v1/mux';
    const remoteComputer = req.method === 'GET'
      && String(req.url || '').split('?')[0] === '/api/mobile/v1/remote-computers/tunnel';
    if (!remoteComputer && !authorized(req)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const authority = `${formatHost(upstreamHost)}:${upstreamPort}`;
    const headers = withViaHeader(
      Object.fromEntries(Object.entries(req.headers).filter(([key, value]) => !HOP_BY_HOP.has(key) && value !== undefined)),
      channelFor(req),
      authority,
    );
    alignOrigin(req, headers, authority);
    // 上游要认得这条请求：新 T1 记录没有存下来的宿主令牌，就把请求里出示的那一枚
    // 原样带上去；旧 HMAC 记录仍用它自己的 hostToken。
    const upstreamToken = upstreamTokenOf(credential(req));
    if (upstreamToken) headers.authorization = `Bearer ${upstreamToken}`;

    let up;
    try {
      up = new WebSocket(`${wsProtocolOf(webUpstream)}//${formatHost(upstreamHost)}:${upstreamPort}${req.url}`, {
        headers,
        handshakeTimeout: WS_UPSTREAM_HANDSHAKE_MS,
        ...(mux ? { autoPong: false } : {}),
        ...wsOptions(webUpstream, upstreamHost),
      });
    } catch (err) {
      refuseSocket(socket, 502, `无法连接上游：${err.message}`);
      return;
    }

    /** 是否已经给手机回过响应（成功或失败），保证只回一次。 */
    let settled = false;
    let phoneWs = null;
    let closeMux = null;
    let upstreamReady = false;
    let pendingBytes = 0;
    /** 上游已连上、手机握手还没完成时先到达的字节。 */
    const pending = [];

    const dropUpstream = () => { try { up.terminate(); } catch { /* 可能还没连上 */ } };

    /**
     * 丢暂存：这条路已经废了（手机走了、上游断了、攒不下）。
     *
     * 少这一次释放，每失败一次预览就永久留一份这份缓冲——手机那头不来握手的窗口里它
     * 能涨到上限。凡是「这段窗口结束且不再交出去」的地方都必须走这里。
     */
    const dropPending = () => {
      pending.length = 0;
      pendingBytes = 0;
    };

    const fail = (status, message) => {
      if (settled) return;
      settled = true;
      log(`ws 升级未建立：${status} ${message}`);
      dropPending();
      dropUpstream();
      refuseSocket(socket, status, message);
    };

    // 手机在等上游的时候先走了：别白连上游。这两个监听还兼着兜底 socket 错误——
    // 这段窗口里 socket 是我们在拿着，没有人接 'error' 会冒泡成未捕获异常。
    const abandon = () => {
      if (settled) return;
      settled = true;
      dropPending();
      dropUpstream();
    };
    socket.on('error', abandon);
    socket.on('close', abandon);

    up.on('unexpected-response', (_req, res) => {
      const status = res.statusCode || 502;
      try { res.resume(); } catch { /* 读掉就走 */ }
      fail(status, `上游拒绝了这次升级（${status}）`);
    });

    up.on('message', (data, isBinary) => {
      const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (phoneWs) {
        if (phoneWs.readyState === WebSocket.OPEN) phoneWs.send(chunk, { binary: isBinary });
        return;
      }
      pendingBytes += chunk.length;
      if (pendingBytes > WS_UPSTREAM_PENDING_MAX_BYTES) {
        fail(502, '上游数据积压超过上限');
        return;
      }
      pending.push({ chunk, isBinary });
    });

    up.on('open', () => {
      upstreamReady = true;
      if (settled) return;
      // 暂停并**同步**把握手交给 `ws` 办：它是先读掉握手响应、再在 socket 上回调，上游
      // 紧跟着推的第一帧此刻已经在缓冲里。中间插一次 await 或 setTimeout，`message` 就
      // 可能先于握手回调到达，那一帧落进暂存分支之后再没人发出去。预览页面刚加载正是
      // 这种推送节奏。
      up.pause();
      wss.handleUpgrade(req, socket, head, (ws) => {
        settled = true;
        phoneWs = ws;
        if (mux) {
          let closed = false;
          const pingPhone = (data) => {
            if (closed || ws.readyState !== WebSocket.OPEN) return;
            try { ws.ping(data); } catch { closeMux(true); }
          };
          const pongUpstream = (data) => {
            if (closed || up.readyState !== WebSocket.OPEN) return;
            try { up.pong(data); } catch { closeMux(true); }
          };
          closeMux = (terminate = false) => {
            if (closed) return;
            closed = true;
            up.off('ping', pingPhone);
            ws.off('pong', pongUpstream);
            socket.off('error', abandon);
            socket.off('close', abandon);
            dropPending();
            if (terminate) {
              try { ws.terminate(); } catch { /* 已断开 */ }
              dropUpstream();
            } else {
              try { ws.close(); } catch { /* 已断开 */ }
              try { up.close(); } catch { /* 已断开 */ }
            }
          };
          // 本机不代答宿主心跳；只有真实手机的协议 pong 才能证明这条 mux 仍可用。
          up.on('ping', pingPhone);
          ws.on('pong', pongUpstream);
        }
        try {
          // 先补发暂存、再放行上游：暂停期间挂监听不会丢，恢复才一次性派发。
          for (const entry of pending) {
            if (ws.readyState !== WebSocket.OPEN) break;
            ws.send(entry.chunk, { binary: entry.isBinary });
          }
          dropPending();
          up.resume();
        } catch { /* 已断开 */ }
        ws.on('message', (data, isBinary) => {
          if (up.readyState === WebSocket.OPEN) up.send(data, { binary: isBinary });
        });
        ws.on('close', (code) => { if (mux) closeMux(code === 1006); else { try { up.close(); } catch { /* ignore */ } } });
        ws.on('error', () => { if (mux) closeMux(true); else { try { up.terminate(); } catch { /* ignore */ } } });
        up.on('close', (code) => { if (mux) closeMux(code === 1006); else { try { ws.close(); } catch { /* ignore */ } } });
      });
    });

    up.on('error', (err) => {
      const code = (err && err.code) || (err && err.message) || 'unknown';
      if (!upstreamReady) {
        const status = /timeout/i.test(String(code)) ? 504 : 502;
        fail(status, `连不上上游 ${upstreamHost}:${upstreamPort}（${code}）`);
        return;
      }
      log(`ws 上游中断：${code}`);
      if (mux && closeMux) { closeMux(true); return; }
      // 上游已经出局，暂存再没有去处。
      dropPending();
      if (phoneWs && phoneWs.readyState === WebSocket.OPEN) {
        try { phoneWs.close(1011, 'upstream error'); } catch { /* ignore */ }
      }
    });
  }

  /**
   * 「这一发是不是这台机器自己发起的」：回环来源，或本机任一网卡地址。同网另一台设备的
   * 来源是它自己的私网地址，不在这张表里。走反代时来源是回环或反代机地址，`trustedLocalNetworkUi`
   * 那层已经把转发头挡掉，这里不重复判断。
   */
  function isOwnMachineRequest(req) {
    const remote = req && (req.socket || req.connection) && (req.socket || req.connection).remoteAddress;
    if (isLoopbackAddress(remote)) return true;
    const address = normalizePeerAddress(remote);
    if (address === '') return false;
    if (ownMachineAddresses.has(address)) return true;
    // 没命中：网络可能刚换过地址，刷一次再判。注入地址表的场景不刷新。
    if (injectedAddresses) return false;
    ownMachineAddresses = readOwnMachineAddresses();
    return ownMachineAddresses.has(address);
  }

  function start() {
    return new Promise((resolve, reject) => {
      /**
       * v4 / v6 两条监听共用的请求处理器。协议族只影响 `req.socket.remoteAddress` 的
       * 形状（IPv4 是 `::ffff:a.b.c.d` 或 `a.b.c.d`，IPv6 是原生地址），路由与鉴权完全一致。
       */
      const handleRequest = (req, res) => {
        try {
          const url = new URL(req.url, 'http://lan.local');
          // 预检要在鉴权之前接住（它带不了任何自定义头），且只认那一条精确路径。
          if (handleCorsPreflight(req, url, res)) return;
          if (url.pathname === '/__lan_pair' && req.method === 'POST') {
            const ip = req.socket.remoteAddress || '';
            // 2026-11-29：公网 IPv6 来源不再单独拒。原来那条「全球单播 IPv6 一律按码错回」
            // 的判据，理由是「这个口不要凭据、限流按源地址算，放公网 IPv6 上等于没限流」；
            // 限流十月底就换成了不看来源的全局令牌桶（`createPairThrottle`），这条理由已经
            // 不成立，剩下的只是把「只有 IPv6 的电脑」挡在配对之外 —— 而二维码与心跳一直在
            // 把 IPv6 当可用线路报给手机，自相矛盾。现在公网 IPv6 与公网 IPv4 同一条口、
            // 同一套代价：全局令牌桶 + 一次性票 + 成功即换码。
            let b = '';
            let tooLarge = false;
            req.on('data', (c) => {
              if (tooLarge) return;
              b += c;
              if (b.length > LAN_PAIR_MAX_BODY) {
                // 未认证入口：body 无上限的话，任何人先灌满内存才轮到限流与解析。
                // 超限当场回 413 并断开，不再进限流与 JSON 解析。
                tooLarge = true;
                try {
                  res.writeHead(413, { 'content-type': 'application/json', connection: 'close' });
                  res.end(JSON.stringify({ ok: false, error: '请求体过大' }), () => req.destroy());
                } catch {
                  req.destroy();
                }
              }
            });
            req.on('end', async () => {
              if (tooLarge) return;
              try {
                const gate = pairThrottle.take();
                if (!gate.allowed) {
                  res.writeHead(429, { 'content-type': 'application/json', 'retry-after': String(gate.retryAfterSec) });
                  res.end(JSON.stringify({ ok: false, error: '尝试过于频繁，请稍后再试' }));
                  return;
                }
                const input = JSON.parse(b || '{}')
                // 校验用的码 / 票据 / 实例号以主进程为准（旁车缓存那份可能和二维码错开）。
                const pairing = await resolvePairing();
                // 协议 v2 的形状：带 `sealed`。没有 sealed 的六位码入口不再受理
                //（需求变为不接老配对），带 `proto` 的过期旧图在上面按重扫当前二维码收口。
                const sealed = typeof input?.sealed === 'string' ? input.sealed.trim() : '';
                // 与 `/pair` 同一条收口（§10.4(d)）：认得协议（请求里带 `proto`）却还带
                // 六位码，只可能是过期的旧二维码 —— 那条形状逐位可试，不值得继续开门。
                if (!sealed && input?.proto !== undefined) {
                  res.writeHead(400, { 'content-type': 'application/json' });
                  res.end(JSON.stringify({
                    ok: false,
                    code: 'legacy-pairing-retired',
                    error: '这张二维码已过期，请重新扫一下电脑面板上当前的二维码',
                  }));
                  return;
                }
                let suppliedDevice;
                let issuedExtra;
                let pairKey = null;
                if (sealed) {
                  const opened = openSealedPairRequest({
                    ticket: pairing.ticket || '',
                    instanceId: pairing.instanceId,
                    sealed,
                    claimedInstanceId: typeof input.instanceId === 'string' ? input.instanceId : '',
                  });
                  if (!opened.ok) {
                    // 解不开就是「配对失败」，与「配对码错误」同形，不给探测空间。
                    // 但为了能查：这条路失败 = 票据 / 实例号对不上或密文坏了；「真被策略拒」不走
                    // 这里（那条在下面 onApprove）。只记判别位，不落票据与实例号本身。
                    const claimed = typeof input.instanceId === 'string' ? input.instanceId.trim() : '';
                    log(`lan pair: sealed open failed ticketSet=${pairing.ticket ? 1 : 0} claimedSet=${claimed ? 1 : 0} instanceSet=${pairing.instanceId ? 1 : 0} claimedMatches=${!claimed || claimed === pairing.instanceId ? 1 : 0}`)
                    pairThrottle.noteFail();
                    pairDenied(res);
                    return;
                  }
                  suppliedDevice = opened.device;
                  issuedExtra = { deviceKey: opened.deviceKey, keyId: opened.keyId };
                  pairKey = opened.pairKey;
                } else {
                  // 需求变为不接老配对：无 proto 的六位码入口会新产生明文会话，官方二维码
                  // 都带票据，这个入口直接拒掉，提示用当前二维码重新扫。码的真假不再校验。
                  res.writeHead(400, { 'content-type': 'application/json' });
                  res.end(JSON.stringify({
                    ok: false,
                    code: 'pairing-code-retired',
                    error: '六位配对码已停用，请用电脑面板上当前的二维码重新扫',
                  }));
                  return;
                }
                // 票据解得开 → 桌面端授权（TeamViewer 模型）。透传手机端完整设备元数据。
                // 注意：这里**不**清限流计数——被拒绝的尝试同样要计数，否则
                // 拿得到票据但被拒的一方可以无限次重试。
                const device = {
                  ...Object.fromEntries(Object.entries(suppliedDevice || {}).filter(([, value]) => value !== undefined)),
                  ip: (suppliedDevice && suppliedDevice.ip) || ip,
                }
                onApprove(device)
                  .then(({ approved, platform }) => {
                    if (!approved) {
                      // 走到这里才是「电脑真的放行策略拒绝了它」；内部没答上那条已在
                      // onApprove 里抛成 5xx，不会冒充这句。与「解不开票据」返回同一响应，
                      // 授权结果不再可通过状态码探测。
                      log('lan pair: approval denied by host policy')
                      pairDenied(res);
                      return;
                    }
                    pairThrottle.noteSuccess();
                    // 新签发的是每设备凭据本身，它同时当 Bearer、cookie 与 deviceCredential
                    // （§3.2）。旁路子进程里这一步要打到主进程（唯一写方，§3.7）。
                    // 权限位按电脑侧选定的档位展开（缺省 full），与中转那条配对入口同一口径。
                    return Promise.resolve(issueCredential(device, { ...(issuedExtra || {}), permissions: permissions.permissionsForTier('full') })).then((issued) => {
                      const credentialValue = issued.credential;
                      // 只有明文老路才用 Set-Cookie 下发凭据；协议 v2 的加密回包已经把
                      // token / cookie 放进密文 body，再加一条明文 Set-Cookie 等于把一枚
                      // 一年期凭据从响应头漏出去。
                      if (!pairKey) setCookie(res, credentialValue);
                      /**
                       * 配对成功才换码 + 换票据（§5.1）：以凭据回包真的写出去为准。
                       *
                       * 原来在写回包前就调 onPaired，且它是 fire-and-forget（见 sidecar 的
                       * 注入），手机在回包前断开时凭据没到手、码却换了，只剩面板说配好了、
                       * 手机干等。现在等这条响应 finish 再换，客户端提前断开只有 close 不换，
                       * 留着二维码让手机拿同一张码重扫；2026-12-31 顺带修掉 sendJson 异步 gzip
                       * 下同步判 writableEnded 仍为 false 的误判。
                       */
                      const markPaired = () => {
                        if (typeof res.once === 'function') {
                          let done = false;
                          const settle = (written) => {
                            if (done) return;
                            done = true;
                            if (written && typeof onPaired === 'function') {
                              try { onPaired(); } catch (error) { log('rotate pair failed:', error && error.message); }
                            }
                          };
                          res.once('finish', () => settle(true));
                          res.once('close', () => settle(false));
                          return;
                        }
                        if (typeof onPaired === 'function') {
                          try { onPaired(); } catch (error) { log('rotate pair failed:', error && error.message); }
                        }
                      };
                      // 宿主自己那批直连候选一起回给手机：手输公网地址（域名 / 公网 IP）配对时，
                      // 二维码那条路没有、也就只有这一处能拿到内网地址。回家后如果那个公网地址
                      // 打不通（路由器不支持回环 / 域名只在外网解析），手机还能靠这批候选找到这台
                      // 机器，否则只能删设备重配。App 的 `doPair` 本来就合并响应里的 `lanUrls`
                      // 与 `ipv6Candidates`，这里不回它就只能记住手输的那一个地址。
                      const directCandidates = advertisedCandidatesWithPublicFallback(actualPort).map((candidate) => candidate.url).filter(Boolean);
                      const v6Candidates = ipv6Candidates(actualPort).map((candidate) => candidate.url).filter(Boolean);
                      const payload = {
                        ok: true,
                        proto: pairKey ? 2 : 1,
                        instanceId,
                        token: credentialValue,
                        cookie: `dsh_lan=${credentialValue}`,
                        // 手机拿它对一次时钟（§8.3(7)）：时钟偏太多会被当成重放，
                        // 而用户完全不知道「这个 App 连不上」的原因是手机时间不准。
                        serverTime: Date.now(),
                        ...(directCandidates.length ? { lanUrls: directCandidates } : {}),
                        ...(v6Candidates.length ? { ipv6Candidates: v6Candidates } : {}),
                        deviceId: issued.deviceId,
                        deviceCredential: issued.credential,
                        permissions: Array.isArray(issued.permissions) ? issued.permissions : permissions.permissionsForTier('full'),
                        credentialExpiresAt: issued.expiresAt,
                        // 宿主自己的系统标识，不是手机的。手机把它存进设备记录，
                        // 好让设备行在第一次 status 轮询之前就画得出图标。
                        ...(platform ? { hostPlatform: platform } : {}),
                      };
                      // 新协议的回包必须加密：里面有 token / cookie / deviceCredential，
                      // 明文回包等于让链路上的任何人顺手拿到这台设备未来一年的通行证。
                      if (pairKey) {
                        try {
                          res.writeHead(200, { 'content-type': 'application/json' });
                          res.end(JSON.stringify(sealPairResponse(pairKey, instanceId, payload)));
                          markPaired();
                          return;
                        } catch (error) {
                          log('pair seal failed:', error && error.message);
                          res.writeHead(500, { 'content-type': 'application/json' });
                          res.end(JSON.stringify({ ok: false, error: 'internal error' }));
                          return;
                        }
                      }
                      res.writeHead(200, { 'content-type': 'application/json' });
                      // cookie 同时放进 body：RN fetch 读不到 Set-Cookie 响应头，App 需自行携带
                      res.end(JSON.stringify(payload));
                      markPaired();
                      })
                  })
                  .catch((err) => {
                    // 走到这里 = 旁车问主进程「放不放行」或「签发凭据」这两步没答上（内部通道
                    // 断了 / 路由没挂上）。这不该让用户看到 500：改走电脑本机那条配对接口兜底 ——
                    // 它整个跑在主进程里，用主进程自己那份配对码/票据并自己签发，不依赖这条内部
                    // 通道；中转与日常手机请求走的都是它，可靠。
                    log('approve error（内部通道没答上，改走本机配对接口兜底）:', err && err.message);
                    forwardPairToUpstream(req, res, b);
                  });
              } catch (err) {
                log('pair error（改走本机配对接口兜底）:', err && err.message);
                forwardPairToUpstream(req, res, b);
              }
            });
            return;
          }
          if (url.pathname === '/healthz') {
            res.writeHead(200, { 'content-type': 'text/plain' });
            res.end('ok');
            return;
          }
          // 地址体检要和 /healthz 一样在鉴权之前放行：手机在配对之前就要问「这个地址上
          // 是宿主还是中转」，那时候它没有任何 token（上游那一条也没有 guarded）。
          // 它只回服务名与版本，不是能力面。
          if (url.pathname === '/api/mobile/v1/health') {
            proxyToUpstream(req, res);
            return;
          }
          // 一键搭建网络（2026-12-19 用户拍板）：页面与只读状态（GET/HEAD）对可信局域网放行，操作口只认本机。
          // 两组都裸转发（不写 via，宿主控制面才不当成远程请求挡掉）；精确路径白名单，不含中转链路，
          // 也不含别的控制面口；其余请求照旧走下面的凭据校验。
          // 2026-12-18：免凭据只给直连。反代把 51887 转到公网时 socket 对端是回环或反代 IP，
          // 光看来源分不出来；沿用控制面那份 trustedLocalNetworkUi（拒绝各种转发头、公网来源
          // 与非本机 Host）。命中的不再裸转发，落回下面的凭据校验，公网调用者手里没有凭据。
          if (SETUP_NETWORK_VIEW_PATHS.has(url.pathname) && trustedLocalNetworkUi(req)
            && (req.method === 'GET' || req.method === 'HEAD')) {
            proxyToUpstream(req, res, true);
            return;
          }
          // 操作类口在可信局域网的基础上再收一层：只有本机浏览器 / 面板能调，同网其他设备
          // 落回凭据校验（手里没有凭据，结果与未命中白名单一致）。
          if (SETUP_NETWORK_OPERATION_PATHS.has(url.pathname)
            && trustedLocalNetworkUi(req) && isOwnMachineRequest(req)) {
            proxyToUpstream(req, res, true);
            return;
          }
          // 手机经第三方穿透（Cloudflare 命名隧道等）打进回环入口换凭据时走的是
          // POST /api/mobile/v1/pair，和局域网那条的 /__lan_pair 是两个入口、同一件配对。
          // 配对前手机没有任何会话令牌，这条必须和 health 一样在鉴权之前放行：上游那条
          // 配对路由本就不包 guarded（自带一次性票据 + E2EE + 全局令牌桶，见
          // routes/mobile-api.js 与 mobile/pairing.js），转发过去不扩能力面。漏放行时这里
          // 回匿名 404，App 把「路径没通」一律显示成「二维码已失效」（issue #82）。
          if (req.method === 'POST' && url.pathname === '/api/mobile/v1/pair') {
            proxyToUpstream(req, res);
            return;
          }
          if (req.method === 'POST' && url.pathname === REMOTE_PAIR_PATH) {
            // 预检已经放行，真请求这条同样要回 CORS，否则浏览器拿到了 200 也不把字节交给页面。
            // 在转发之前设上：上游那批响应头是按对象整体写出去的，同名头会把它盖掉。
            const origin = allowOrigin(req);
            if (origin) res.setHeader('access-control-allow-origin', origin);
            proxyToUpstream(req, res);
            return;
          }
          const auth = authOutcome(req);
          if (!auth.ok) {
            // 手里一枚凭据都没有（扫描器 / 浏览器直接打开 / 凭据整个丢了）：回「不存在」。
            // 只有出示了凭据却没通过的，才回可识别的那三种 401 —— 那是手机自己要读的。
            if (!hasCredential(req)) {
              sendNotFound(res);
              return;
            }
            sendUnauthorized(res, auth.reason);
            return;
          }
          const upstreamToken = upstreamTokenOf(credential(req));
          if (upstreamToken) req.headers.authorization = `Bearer ${upstreamToken}`;
          proxyToUpstream(req, res);
        } catch (err) {
          // 畸形请求行（`//%2e%2e%2f%2eenv` 之类）在 URL 解析处抛 ERR_INVALID_URL。
          // 解析在 try 外时这是进程级未捕获异常：公网扫一次就打死整个 sidecar worker，
          // 三条入口一起没人监听。这种输入回 400，正文不回显原始路径。
          if (err && err.code === 'ERR_INVALID_URL') {
            log('request error: invalid url');
            try {
              res.writeHead(400, { 'content-type': 'text/plain' });
              res.end('bad request');
            } catch { /* ignore */ }
            return;
          }
          log('request error:', err.message);
          try {
            res.writeHead(500);
            res.end('internal error');
          } catch { /* ignore */ }
        }
      };

      /**
       * 专属回环入口：只听 127.0.0.1，和主入口共用同一个 handleRequest —— 鉴权、令牌、路由
       * 与配对都只有这一份实现。首选端口被占（别人抢走了那个号）就让内核另分一次，把实绑端口
       * 报上去保存，之后稳定；局域网 18787 与 0.0.0.0 那条绑定完全不动。
       */
      const bindIngress = (port) => new Promise((onDone) => {
        const ingress = http.createServer(handleRequest);
        ingress.on('connection', trackSocket);
        ingress.on('upgrade', handleUpgrade);
        ingress.once('error', (err) => {
          try { ingress.close(); } catch { /* 没监听成 */ }
          onDone({ error: err });
        });
        ingress.once('listening', () => {
          ingress.on('error', (err) => log('回环入口 server error:', err.message));
          ingressServer = ingress;
          const address = ingress.address();
          actualIngressPort = address && typeof address.port === 'number' ? address.port : 0;
          log(`回环入口 listening on 127.0.0.1:${actualIngressPort}`);
          onDone({ port: actualIngressPort });
        });
        try { ingress.listen(port, '127.0.0.1'); }
        catch (err) { onDone({ error: err }); }
      });
      const startIngress = async () => {
        const preferred = Number.isInteger(ingressPort) && ingressPort > 0 ? ingressPort : 0;
        let result = await bindIngress(preferred);
        // Windows 上端口被系统级服务（如 PID 4 services.exe）持有时，listen 抛的是 EACCES/EPERM，
        // 不是 EADDRINUSE。三者都按「首选端口不可用」处理，让内核另分一次；实绑端口照旧回写落盘。
        // 其它错误码仍只记日志、返回 0。
        if (result.error && preferred > 0 && (result.error.code === 'EADDRINUSE' || result.error.code === 'EACCES' || result.error.code === 'EPERM')) {
          log(`回环入口 ${preferred} 被占或权限不足（${result.error.code}），改由内核另分一次`);
          result = await bindIngress(0);
        }
        if (result.error) {
          log(`回环入口未建立（${result.error.code || result.error.message}），只保留局域网入口`);
          actualIngressPort = 0;
          return 0;
        }
        return actualIngressPort;
      };

      server = http.createServer(handleRequest);
      server.on('connection', trackSocket);

      wss = new WebSocketServer({ noServer: true });
      server.on('upgrade', handleUpgrade);

      // 每次绑定只结算一次，实际端口只在 listening 后可见。
      const bind = (port) => new Promise((onBound, onFailed) => {
        let settled = false
        const onError = (err) => {
          if (settled) return
          settled = true
          server.off('error', onError)
          onFailed(err)
        }
        const onListening = () => {
          if (settled) return
          settled = true
          server.off('error', onError)
          server.on('error', (err) => log('server error:', err.message))
          const address = server.address()
          actualPort = address && typeof address.port === 'number' ? address.port : port
          const boundHost = address && address.address ? address.address : '0.0.0.0'
          log(`listening on ${formatHost(boundHost)}:${actualPort}`)
          onBound()
        }
        server.once('error', onError)
        server.once('listening', onListening)
        if (ipv4Enabled) server.listen(port, '0.0.0.0')
        else server.listen({ port, host: '::', ipv6Only: true })
      })

      /**
       * IPv6 那条监听：拿 IPv4 实绑的端口，`::` + 显式 `ipv6Only: true`。
       *
       * IPv4 与 IPv6 显式分开，避免两条监听互相占用。
       *
       * 它是软的：只有「手机不在同一 Wi-Fi、只有 IPv6」时才用得上，绑不上就记一行、只留 IPv4。
       */
      const startV6 = () => new Promise((onDone) => {
        const v6 = http.createServer(handleRequest);
        v6.on('connection', trackSocket);
        v6.on('upgrade', handleUpgrade);
        v6.once('error', (err) => {
          log(`IPv6 监听未建立（${err.code || err.message}），只保留 IPv4 直连`);
          onDone();
        });
        v6.once('listening', () => {
          v6.on('error', (err) => log('IPv6 server error:', err.message));
          v6Server = v6;
          const address = v6.address();
          log(`listening on ${formatHost(address.address)}:${address.port}`);
          onDone();
        });
        try {
          // options 必须整个作为**第一个**参数传：`listen(port, host, backlog)` 的第三位
          // 是 backlog（数字），传对象进去会被忽略 —— 于是 `ipv6Only` 从来没生效过。
          // macOS / BSD 的 v6 套接字默认就是 v6only，所以这条在本机一直"看着正常"；
          // Linux 默认是双栈，它会跟上面那条 `0.0.0.0` 撞成 EADDRINUSE，整条 IPv6
          // 监听静默不建立（GitHub Actions 上就是这么红的）。
          v6.listen({ port: actualPort, host: '::', ipv6Only: true });
        } catch (err) {
          log(`IPv6 监听未建立（${err.code || err.message}），只保留 IPv4 直连`);
          onDone();
        }
      });

      bind(lanPort).then(async () => {
        await startIngress();
        if (ipv4Enabled) await startV6();
        resolve();
      }, reject);
    });
  }

  async function stop() {
    if (wss) {
      for (const client of wss.clients) { try { client.terminate(); } catch { /* 已断开 */ } }
      try { wss.close(); } catch { /* 已关闭 */ }
      wss = null;
    }
    for (const socket of inboundSockets) socket.destroy();
    inboundSockets.clear();
    const servers = [server, v6Server, ingressServer].filter(Boolean);
    server = null;
    v6Server = null;
    ingressServer = null;
    actualPort = 0;
    actualIngressPort = 0;
    await Promise.all(servers.map(item => new Promise(resolve => {
      try {
        item.close(resolve);
        item.closeAllConnections?.();
      } catch { resolve(); }
    })));
  }

  // 对外只暴露「实际在监听的端口」。配置端口仍是 `lanPort`（那只是首选值）。
  const port = () => actualPort;
  /** 专属回环入口实际在听的端口；没建起来就是 0，宿主据此重新分配并落盘。 */
  const ingressPortOf = () => actualIngressPort;

  return {
    start,
    stop,
    port,
    ingressPort: ingressPortOf,
    /**
     * 自检用：此刻活着的上游请求数，以及其中 SSE 的条数。
     * 两个数都该跟着手机连接一起涨落；只涨不落就说明拆除那一环又断了。
     */
    stats: () => ({ upstreamOpen, sseOpen: upstreamSseOpen }),
  };
}

module.exports = { createLanProxy };
