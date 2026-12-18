// 预览连接归属随本机换号迁移，宿主网页版逐请求标记可信转发来源。
// QUIC 试点：注册帧带本次请求的设备凭据；宿主还没开始回应（首个下行字节之前）且请求是只读的
// （GET/HEAD/OPTIONS）才回落一次 TCP 并重投请求，非只读不重投；内层流不再二次拨 QUIC。
'use strict';

/**
 * 预览字节管道（宿主侧）。
 *
 * 手机 App 的内置浏览器要看到桌面机上「开发中的网页」，而那些 dev server 只在某块网卡的某个
 * 端口，手机、中转、局域网代理都够不着，所以链路上有一段跑在宿主进程里的搬运工。
 *
 * 是字节管道而不是 HTTP 代理：一个页面是几百次请求加一条活着的 HMR WebSocket，目标在建立管道时
 * 协商一次、之后完全不解析内容；于是地址栏与实际 Host 都是 `localhost:3001`，dev server 生成的
 * 绝对地址自动闭环、零配置，做路径改写反而会立刻全 404。
 *
 * 目标（`host` / `scheme` / `port`）由手机从查询串带来，解析与拨号都在电脑这侧：手机只跟自己的
 * localhost 说明文，证书、ATS、明文限制就与它无关；https 的 TLS 也在这里发起（目标是本机或私网，
 * 自签证书是常态）。环回目标要双栈试（macOS 上不少 dev server 只监听 `::1`），别的只拨那一个。
 *
 * 代价是宿主无法审查内容，边界只有「端口」与「目标主机」两道：前者由 `protectedPorts()` 按身份
 * 拒绝（DSH 自身的 web 端口平时不许从预览进来），后者由 `isAllowedPreviewHost` 收到本机、私网与
 * 保留域名 —— 放开公网，这条管道就等于一台任意目标的连接中转，移动 API 的能力面就扩了。
 *
 * 网页版那一档（`?mode=webapp`）是推翻「不把桌面 GUI 搬进手机」那条刻意设计的唯一入口，边界
 * 随之收窄成三条：目标端口必须就是宿主自己的 web 端口、目标主机必须是环回或恰好等于宿主实际
 * 绑定地址、拨号也跟着那个绑定地址走（App 固定传环回，宿主却可能绑在局域网地址上）。放行别的
 * 端口等于把预览变回任意本机服务的中转，放行别的主机等于把网页版端给别的机器；Host 头固定成
 * `localhost`，不随拨号地址变化。
 */

const net = require('node:net');
const tls = require('node:tls');
const { WebSocketServer } = require('ws');
const { ipv4Number, ipv6Number } = require('./lan-network.cjs');
const { openWebappPipe } = require('./preview-webapp.cjs');

/**
 * 同一个宿主上同时在跑的预览连接上限。
 *
 * 浏览器对单个源本就有 6 条左右的并发连接限制（HTTP 与 WebSocket 各算），所以一个
 * 正常页面根本到不了这个数；这个上限只是防止某个页面失控时把宿主的 fd 吃光。
 */
const MAX_PREVIEW_STREAMS = 32;

/** 单条 WS 消息上限，与中转侧 MAX_WS_MESSAGE_BYTES / MAX_FRAME_BYTES 对齐。 */
const MAX_PREVIEW_MESSAGE_BYTES = 8 * 1024 * 1024;

/** 往手机方向的水位：缓冲超了就把 dev server 那头按住，落下来再放开。 */
const SEND_HIGH_WATER_BYTES = 4 * 1024 * 1024;
const SEND_LOW_WATER_BYTES = 1 * 1024 * 1024;
const SEND_RESUME_POLL_MS = 20;

/** 连上游的一发超时：只覆盖「还没握上」这一段；握上之后是长连接，不能有读超时。 */
const UPSTREAM_CONNECT_TIMEOUT_MS = 10_000;

/**
 * QUIC 试点注册窗口：3 秒内没拿到 helper 的 ready 标记就回落现有 WSS/TCP 管道。
 * 回落是逐管道的，不重试 QUIC——试点握手失败重试没意义，还会把首字节拖过 3 秒。
 */
const QUIC_REGISTER_TIMEOUT_MS = 3_000;

/**
 * 回落 TCP 时允许重投的请求方法。
 *
 * 回落意味着把已经交给 QUIC 的那份请求字节再交给 dev server 一次。只有只读请求能承受
 * 这种重复（GET/HEAD/OPTIONS）；POST/PUT/DELETE 之类重投一次就是两次副作用，宁可断开
 * 让浏览器自己决定，也不替它重发。
 */
const IDEMPOTENT_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * QUIC 数据面回到宿主时，注册路径上带的标记。
 *
 * 中转把 QUIC 流桥回宿主的方式就是再发一条 `WS_UPGRADE`，目标正是宿主自己的
 * `/api/mobile/v1/preview`：这条本地 WS 会再次进 `handleUpgrade`。不拦住就是同路径递归
 * （每条连接再拨一个 helper，activeStreams 到上限后 503）。所以外层的 QUIC 注册路径多带
 * 这一个查询参数，内层看清它就直接拨普通 TCP，不再问 QUIC。它不是客户端的档位，只是
 * 「这一跳已经是 QUIC 数据面」的记号，值取什么都一样，只认 `1`。
 */
const QUIC_LEG_PARAM = 'dsh-quic';

/** 助手正常收尾时 dialer 报的关闭原因（见 `lib/quic/dialer.js` 的断流出口）。 */
const QUIC_CLEAN_EXIT = 'stream-exit:0';

/**
 * WS 握手已成、但上游还没连上的那几百微秒里，手机已经发出来的字节
 * 最多攒这么多。浏览器不会等我们连好上游才发请求，所以这段字节必须存住；攒过头说明
 * 上游根本连不上，这时宁可断掉这条管道，也不能无限吃内存。
 */
const MAX_PREVIEW_PENDING_BYTES = 1024 * 1024;

/**
 * 从升级请求的查询串里取 port。
 *
 * 中转的升级分发（Rust relay 的 upgrade 入口）不看路径，只做鉴权后把
 * `req.url` 原样交给隧道；宿主的 webServer 又只按 pathname 匹配升级路由、忽略查询串
 * ——所以端口只能这么带，也只能这么读。
 *
 * @returns {number|null} 合法端口，或 null（缺参数、非数字、越界都算非法）
 */
function parsePreviewPort(req) {
  let params;
  try {
    params = new URL(req && req.url ? req.url : '/', 'http://preview.invalid').searchParams;
  } catch {
    return null;
  }
  const raw = params.get('port');
  if (raw === null || !/^[0-9]{1,5}$/.test(raw)) return null;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return port;
}

/**
 * 从升级请求的查询串里取 `mode`。
 *
 * 它只用来分辨「这一次是不是要连回宿主自己的网页版」。只认恰好等于 `webapp` 的那种取值，
 * 其余（缺参数、空串、任何别的档位）一律当普通预览：以后再加档位时，老客户端与不认识的
 * 值不该被顺带改掉行为。
 *
 * @returns {'webapp'|null}
 */
function parsePreviewMode(req) {
  let params;
  try {
    params = new URL(req && req.url ? req.url : '/', 'http://preview.invalid').searchParams;
  } catch {
    return null;
  }
  return params.get('mode') === 'webapp' ? 'webapp' : null;
}

/**
 * 这条升级请求出示的设备凭据头，随 QUIC 注册帧一起交给宿主。
 *
 * QUIC 数据流回到的仍是宿主自己的 `/api/mobile/v1/preview`，那条 WS 升级要再过一遍
 * `authorized()`；中转只转发注册帧给它的白名单头（`quic.rs` 的 `FORWARD_HEADER_NAMES`），
 * 没有这枚凭据就是 401。`presentedCredential`（lib/mobile/auth.js）认的正好是
 * `x-dsh-device-credential` 与 `Authorization: Bearer` 两处，有哪枚带哪枚，空值不带。
 */
function previewCredentialHeaders(req) {
  const headers = {};
  const source = req && req.headers && typeof req.headers === 'object' ? req.headers : null;
  if (!source) return headers;
  for (const name of ['x-dsh-device-credential', 'authorization']) {
    const raw = source[name];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value === 'string' && value.trim()) headers[name] = value.trim();
  }
  return headers;
}

/** 这条升级请求是不是 QUIC 数据面桥回来的内层那一跳（见 `QUIC_LEG_PARAM`）。 */
function isQuicLeg(req) {
  let params;
  try {
    params = new URL(req && req.url ? req.url : '/', 'http://preview.invalid').searchParams;
  } catch {
    return false;
  }
  return params.get(QUIC_LEG_PARAM) === '1';
}

/** 外层交给中转的注册路径：原路径原样，末尾多带一个数据面标记。 */
function quicDataPlanePath(path) {
  const raw = String(path || '/');
  return `${raw}${raw.includes('?') ? '&' : '?'}${QUIC_LEG_PARAM}=1`;
}

/**
 * 从发往上游的首批字节里认请求方法（大写；认不出返回空串）。
 *
 * 只读请求行第一个空格前的 token：这里只需要判断「能不能重投」，不解析 URL 与头部。
 * 认不出（还没写完整请求行、或根本不像 HTTP 请求行）时按不能重投处理。
 */
function parsePreviewRequestMethod(bytes) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || '');
  const space = buffer.indexOf(0x20);
  if (space <= 0) return '';
  const token = buffer.subarray(0, space).toString('latin1');
  return /^[A-Z]{3,8}$/.test(token) ? token : '';
}

/** 这个方法能不能在回落后重投（见 `IDEMPOTENT_METHODS`）。 */
function isIdempotentPreviewMethod(method) {
  return IDEMPOTENT_METHODS.has(String(method || '').toUpperCase());
}

/** 环回类主机：这些写法都指「电脑自己」，拨号要走双栈（见 `previewDialTargets`）。 */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1', '::']);

/**
 * 能从预览拨过去的 IPv4 段。
 *
 * 比 `lan-network.cjs` 的「局域网候选」多两段：100.64/10（运营商级 NAT，VPN 与容器网段常用）
 * 与 169.254/16（链路本地）——它们不该当直连候选，但都是开发服务真的会绑上去的地址。
 */
const ALLOWED_IPV4_RANGES = [
  [0x0a000000, 0x0affffff], // 10/8
  [0xac100000, 0xac1fffff], // 172.16/12
  [0xc0a80000, 0xc0a8ffff], // 192.168/16
  [0x64400000, 0x647fffff], // 100.64/10
  [0xa9fe0000, 0xa9feffff], // 169.254/16
  [0x7f000000, 0x7fffffff], // 127/8 回环
];

/**
 * 只有内网 DNS / mDNS 才解析得了的保留后缀。
 *
 * `.test`、`.localhost` 是 RFC 留给本机测试的，`.local` 是 mDNS，`.internal` / `.lan` /
 * `.home.arpa` 是各家路由器与公司内网的惯例。公网域名一律不放，哪怕它此刻解析到私网地址
 * ——解析结果随时会变，白名单必须是静态可判的。
 */
const RESERVED_HOST_SUFFIXES = ['.localhost', '.test', '.local', '.internal', '.lan', '.home.arpa'];

/**
 * 这个主机能不能从预览拨过去（能力边界，和 App 侧「哪条地址该进内置浏览器」是同一条线）。
 *
 * @param {string} host 已经归一化（小写、无方括号）的主机
 */
function isAllowedPreviewHost(host) {
  if (LOOPBACK_HOSTS.has(host)) return true;
  const v4 = ipv4Number(host);
  if (v4 !== null) return ALLOWED_IPV4_RANGES.some(([start, end]) => v4 >= start && v4 <= end);
  const v6 = ipv6Number(host);
  if (v6 !== null) {
    // fc00::/7 是唯一本地地址（内网自己编的前缀），fe80::/10 只在本链路内通。
    return v6 >> 121n === 0x7en || v6 >> 118n === 0x3fan;
  }
  return RESERVED_HOST_SUFFIXES.some((suffix) => host.length > suffix.length && host.endsWith(suffix));
}

/**
 * 依次要拨的地址。
 *
 * 环回一律**双栈**：macOS 上 Vite 之类的 dev server 默认只监听 `::1`，只连 `127.0.0.1`
 * 必然是 ECONNREFUSED，用户看到的就是「电脑上这个端口没有服务」。两个地址都是电脑自己，
 * 谁在听就用谁。别的目标只拨它自己那一个——换地址重试就是把「连不上」变成「连上了另一台
 * 机器」，那比失败更糟。
 *
 * @returns {string[]} 有顺序的拨号目标，前一个「还没连上就失败」才换下一个
 */
function previewDialTargets(host) {
  return LOOPBACK_HOSTS.has(host) ? ['127.0.0.1', '::1'] : [host];
}

/**
 * 从升级请求的查询串里取 host 与 scheme。
 *
 * 和 `port` 一样只能靠查询串带（中转的升级分发不看路径，宿主的升级匹配又按 pathname 精确、
 * 忽略 query）。缺省是「电脑自己的环回 + 明文」，也就是内置浏览器最常见的那个形状。
 *
 * @returns {{host: string, scheme: 'http'|'https'}|null} host 为空、scheme 认不出都算非法
 */
function parsePreviewTarget(req) {
  let params;
  try {
    params = new URL(req && req.url ? req.url : '/', 'http://preview.invalid').searchParams;
  } catch {
    return null;
  }
  const rawHost = params.get('host');
  // 地址栏那种方括号写法（`[::1]`）会原样带过来，剥掉再判：留着它既不是环回、也拼不出地址。
  const host = (rawHost === null ? 'localhost' : rawHost.trim().toLowerCase()).replace(/^\[|\]$/g, '');
  if (host === '') return null;
  const rawScheme = params.get('scheme');
  const scheme = rawScheme === null || rawScheme === '' ? 'http' : rawScheme.trim().toLowerCase();
  if (scheme !== 'http' && scheme !== 'https') return null;
  return { host, scheme };
}

const HTML_HEAD = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
  + '<meta name="viewport" content="width=device-width,initial-scale=1">'
  + '<title>预览未建立</title><style>'
  + 'body{margin:0;padding:28px 20px;font:15px/1.7 -apple-system,"PingFang SC","Noto Sans CJK SC",sans-serif;'
  + 'background:#14161a;color:#e6e8ec}'
  + 'h1{margin:0 0 10px;font-size:17px;font-weight:600}'
  + 'p{margin:0 0 10px;color:#a9b0bb}'
  + 'code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:#f0b849}'
  + '</style></head><body>';

/**
 * 失败页。由**宿主**生成再借这条字节管道发给内置浏览器——手机原生模块只是个哑管道，
 * 它没有能力编出人话；而原因只有宿主知道（端口没人监听？被拒？）。
 */
function renderFailureHtml({ title, detail, port }) {
  return `${HTML_HEAD}<h1>${title}</h1><p>${detail}</p>`
    + `<p>端口：<code>${port}</code></p>`
    + '</body></html>';
}

/** 升级**之前**的拒绝：握手还没成，所以按普通 HTTP 应答，对方的 WS 客户端会看到状态码。 */
function refuseUpgrade(socket, status, reason, text) {
  if (!socket || socket.destroyed) return;
  const body = Buffer.from(renderFailureHtml({ title: text, detail: '', port: '' }), 'utf8');
  socket.write(
    `HTTP/1.1 ${status} ${reason}\r\n`
    + 'Content-Type: text/html; charset=utf-8\r\n'
    + `Content-Length: ${body.length}\r\n`
    + 'Connection: close\r\n\r\n',
  );
  socket.end(body);
}

/**
 * @param {object} deps `authorized`（移动端鉴权）/ `protectedPorts`（DSH 自身占用的端口，永远不许
 *   从预览进来）/ `onLog`
 * @param {() => (number|null)} [deps.ownWebPort] `mode=webapp` 时唯一允许的目标；必须是取值器而
 *   不是快照（端口会被配置改），缺省表示这台宿主不认这一档
 * @param {() => (string|null)} [deps.ownWebHost] `mode=webapp` 的判据与拨号都跟着它走；同样是
 *   取值器，缺省表示老宿主，退回「目标必须环回、拨环回双栈」
 * @param {object} [deps.permission] 逐路由权限位校验（形状与 `lib/http/routing.js` 同一份）。升级
 *   路由不过 `guarded`，所以只能在这里做；不注入就完全不校验（只给测试用）。
 * @param {object} [deps.quicDialer] QUIC 试点拨号器：缺省 null = 完全走原来的 WSS/TCP。注入后每条
 *   普通预览管道先问它要一条上游流，`ready` resolve 就用、reject 或 3 秒不 settle 立即回落；
 *   拨号时把本次升级的 `path` 与设备凭据头交下去（数据流回到宿主预览路由时要再判一次鉴权）。
 *   注册成功之后断掉时，只有「宿主还没开始回应」（首个下行字节之前）且这次请求是只读的
 *   （GET/HEAD/OPTIONS）才回落 TCP 并把请求重投一次；宿主已经回过字节、或请求不是只读的，
 *   一律不回落——重投会让写请求在 dev server 上出现两遍。回落每条管道至多一次。数据面桥回
 *   宿主的那一跳（带 `QUIC_LEG_PARAM`）只拨 TCP，不再问 QUIC。`close()` 收掉 helper 子进程与
 *   计时器。控制与鉴权始终走 WSS，只换数据管道。
 * @param {number} [deps.quicRegisterTimeoutMs] 注册窗口，测试缝；默认 3 秒。
 */
function createPreviewService({ authorized, protectedPorts, ownWebPort = () => null, ownWebHost = () => null, onLog, permission = null, quicDialer = null, quicRegisterTimeoutMs = QUIC_REGISTER_TIMEOUT_MS }) {
  /** 权限位三件（见上面 `deps.permission`）：不注入就整段跳过。 */
  const resolvePermission = permission && typeof permission.resolve === 'function' ? permission.resolve : null;
  const hasPermission = permission && typeof permission.has === 'function' ? permission.has : null;
  const recordOf = permission && typeof permission.recordOf === 'function' ? permission.recordOf : null;

  const wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: MAX_PREVIEW_MESSAGE_BYTES,
  });

  /**
   * 走过这道门的端口。这张表是「预览到底碰过什么」的唯一记录，内存态、随宿主重启清空
   * ——端口本身不是长期授权，是一次使用留下的痕迹，用于手机端展示与排查。
   */
  const grants = new Map();
  const deviceConnections = new Map();
  let activeStreams = 0;
  let closed = false;

  /**
   * QUIC 试点诊断：只在注入拨号器时累加。没注入也返回同一形状的全零，老调用方读到的
   * `stats()` / 状态不受影响。回落只有一次/管道，不在这里做重试计数。
   */
  let quicAttempts = 0;
  let quicReady = 0;
  let quicFallbacks = 0;
  let quicLastReason = '';
  const quicStats = () => ({
    enabled: Boolean(quicDialer),
    attempts: quicAttempts,
    ready: quicReady,
    fallbacks: quicFallbacks,
    lastReason: quicLastReason,
  });

  const log = (message) => { try { onLog?.(message); } catch { /* 日志失败不该影响搬运 */ } };

  function noteGrant(port) {
    const now = Date.now();
    const grant = grants.get(port);
    if (grant) {
      grant.streams += 1;
      grant.lastUsedAt = now;
    } else {
      grants.set(port, { port, firstUsedAt: now, lastUsedAt: now, streams: 1 });
    }
  }

  /**
   * 一条管道：完成 WebSocket 握手，然后把它与目标对搬。
   *
   * @param {{port: number, scheme: 'http'|'https', hosts: string[], servername?: string, path: string,
   *   headers: Record<string, string>, quic: boolean}} target 拨号计划
   */
  function openPipe(ws, { port, scheme, hosts, servername, path, headers, quic }) {
    activeStreams += 1;
    noteGrant(port);

    let upstream = null;
    /** 当前在用的 QUIC 试点尝试（注册中或已接通）；回落与关闭都要收掉它的子进程与计时器。 */
    let quicAttempt = null;
    let finished = false;
    let resumeTimer = null;
    let upstreamReady = false;
    let pendingBytes = 0;
    /**
     * 宿主是否已经开始回应（首个下行字节）。
     *
     * 这是「能不能回落 TCP」的判据：dev server 只要回过一个字节，换 TCP 重投就等于让同一个
     * 请求在它那儿出现两遍。宿主内层 WS 是否已开（它给中转发的 wsOpen）比这还早——那只说明
     * 宿主接上了上游；对这条管道来说能观测到的最早回应就是第一个下行字节。
     */
    let responded = false;
    /**
     * 首个下行字节之前写给上游的那份字节。
     *
     * 回落到 TCP 时要把它们原样重投一次（只读请求才可能走到这一步，见 `canFallbackToTcp`）：
     * QUIC 半路断掉时请求往往已经写进流里，重拨一条新的 TCP 却只转发之后的字节，浏览器就会
     * 一直等一个永远到不了的响应。
     */
    const requestHead = [];
    let requestHeadBytes = 0;
    let requestHeadOverflow = false;
    /** 这一次上游是 QUIC 试点流：写给它的字节要留一份，供零回程中断时重投。 */
    let replayArmed = false;
    /** 这一拨是回落后补拨：连上后先把 `requestHead` 补发一遍，再冲 `pending`。 */
    let replayRequestHead = false;
    /** 上游还没连上时手机先发过来的字节，见 MAX_PREVIEW_PENDING_BYTES。 */
    const pending = [];

    const finish = () => {
      if (finished) return;
      finished = true;
      activeStreams -= 1;
      if (resumeTimer) { clearInterval(resumeTimer); resumeTimer = null; }
      pending.length = 0;
      pendingBytes = 0;
      try { ws.close(); } catch { /* 可能已经关了 */ }
      if (quicAttempt) {
        const attempt = quicAttempt;
        quicAttempt = null;
        try { attempt.close(); } catch { /* helper 可能已经退了 */ }
      }
      if (upstream && !upstream.destroyed) upstream.destroy();
    };

    /**
     * 手机 → dev server；`write` 返回 false 表示内核缓冲满了，此时按住 WS 的读端。
     *
     * QUIC 试点流在宿主回应之前要把字节留一份（`requestHead`），供回落 TCP 时重投。
     */
    const writeToUpstream = (chunk) => {
      if (finished || !upstream || upstream.destroyed) return;
      if (replayArmed && !responded) keepRequestHead(chunk);
      if (!upstream.write(chunk)) ws.pause();
    };

    /** 记一份「还没被回应」的请求字节；攒过头就不再做回落（见 `canFallbackToTcp`）。 */
    const keepRequestHead = (chunk) => {
      if (requestHeadOverflow) return;
      if (requestHeadBytes + chunk.length > MAX_PREVIEW_PENDING_BYTES) {
        requestHeadOverflow = true;
        requestHead.length = 0;
        requestHeadBytes = 0;
        return;
      }
      requestHead.push(Buffer.from(chunk));
      requestHeadBytes += chunk.length;
    };

    /**
     * 此刻能不能把这半条 QUIC 流换成 TCP 重投。
     *
     * 两条判据：宿主还没开始回应（`responded` 为假），且这次请求是只读的（GET/HEAD/OPTIONS）。
     * 还没写过任何请求字节时任何方法都安全；请求行认不出、或字节攒过头，一律不回落。
     */
    const canFallbackToTcp = () => {
      if (responded || requestHeadOverflow) return false;
      if (requestHeadBytes === 0) return true;
      return isIdempotentPreviewMethod(parsePreviewRequestMethod(Buffer.concat(requestHead)));
    };

    /** 发往手机方向的水位控制：`ws` 没有 drain 事件，只能轮询 bufferedAmount。 */
    const startResumePoll = () => {
      if (resumeTimer || finished) return;
      resumeTimer = setInterval(() => {
        if (finished || ws.readyState !== ws.OPEN) {
          clearInterval(resumeTimer); resumeTimer = null; return;
        }
        if (ws.bufferedAmount <= SEND_LOW_WATER_BYTES) {
          clearInterval(resumeTimer); resumeTimer = null;
          if (upstream && !upstream.destroyed) upstream.resume();
        }
      }, SEND_RESUME_POLL_MS);
      if (typeof resumeTimer.unref === 'function') resumeTimer.unref();
    };

    // 这两个监听必须**立刻**挂上，不能等 `upstream.on('connect')`：手机在 WS 握手一
    // 完成就会把 HTTP 请求字节发出来，而上游 TCP 往往还在路上。挂晚了这几百微秒内的
    // 字节会被直接丢掉——表现就是「页面时好时坏、偶尔整页空白」，且只在真机上偶发。
    ws.on('message', (data) => {
      if (finished) return;
      const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (chunk.length === 0) return;
      if (upstreamReady) { writeToUpstream(chunk); return; }
      pending.push(chunk);
      pendingBytes += chunk.length;
      if (pendingBytes > MAX_PREVIEW_PENDING_BYTES) finish();
    });
    ws.on('close', finish);
    ws.on('error', finish);

    // 拨号计划在进门时就定好了（见 `previewDialTargets`）：环回两个地址依次试，别的只拨一个。
    let hostIndex = 0;
    let connectTimer = null;
    let lastError = 'ECONNREFUSED';

    /** 失败页与日志里怎么写「拨的是哪儿」：IPv6 带方括号，https 连协议一起写。 */
    const describeTarget = (host) => {
      const address = host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
      return scheme === 'https' ? `https://${address}` : address;
    };

    const clearConnectTimer = () => {
      if (connectTimer) { clearTimeout(connectTimer); connectTimer = null; }
    };

    /** QUIC 试点回落的唯一入口：计数、日志，然后走原来的 WSS/TCP 拨号。 */
    const noteQuicFallback = (reason) => {
      quicFallbacks += 1;
      quicLastReason = String(reason || 'unknown').slice(0, 120);
      log(`preview port ${port}: QUIC 试点回落（${quicLastReason}），改走 WSS/TCP`);
    };

    /**
     * 上游接通后的共用搬运。QUIC 试点流与原来的 TCP/TLS 共用同一个函数，于是字节顺序、
     * 待发缓存的冲刷、两个水位、失败页与关闭清理都是同一份代码，不会各写一套再慢慢走偏。
     *
     * `isQuic` 只多挂一个 error→失败页：TCP 的 error 在拨号阶段就挂了，接上之后由那个监听
     * 负责；QUIC 的子进程流只在接通后才有数据/错误，得在这里补上。
     */
    const attachUpstream = (socketToUpstream, describe, isQuic = false) => {
      clearConnectTimer();
      log(`preview port ${port}: 管道已接通（${describe}）`);
      upstream = socketToUpstream;
      upstreamReady = true;
      // QUIC 试点流的请求字节要留一份备重投；TCP 那头不需要（它的失败直接按失败收场）。
      replayArmed = isQuic;

      socketToUpstream.on('drain', () => { if (!finished && ws.readyState === ws.OPEN) ws.resume(); });

      // dev server → 手机。
      socketToUpstream.on('data', (chunk) => {
        if (finished || ws.readyState !== ws.OPEN) return;
        if (!responded) {
          // 第一个下行字节之后就不存在「还没开始回应」这回事了：判据与重投的那份账一起清掉。
          responded = true;
          requestHead.length = 0;
          requestHeadBytes = 0;
        }
        if (ws.bufferedAmount > SEND_HIGH_WATER_BYTES) {
          socketToUpstream.pause();
          startResumePoll();
        }
        ws.send(chunk, { binary: true });
      });

      // 只有整条流关闭才收管道。QUIC helper 的 stdout 先读到 end 是服务端半关闭，此时
      // stdin 仍可能要收字节；在这里 destroy 会把宿主的半关闭吃掉，所以 end 不当作 close。
      socketToUpstream.on('close', (reason) => onUpstreamGone(socketToUpstream, isQuic, reason));
      if (isQuic) socketToUpstream.on('error', () => onQuicStreamError(socketToUpstream));

      // 冲掉「连上之前」攒下的字节（顺序不变）。回落补拨时先把已经交给 QUIC 的那份请求补发
      // 一遍：QUIC 半路断掉时请求往往已经写进流里，只转发之后的字节会让浏览器一直等响应。
      if (replayRequestHead) {
        replayRequestHead = false;
        replayArmed = false;
        for (const chunk of requestHead) {
          if (finished) break;
          writeToUpstream(chunk);
        }
        requestHead.length = 0;
        requestHeadBytes = 0;
      }
      for (const chunk of pending) {
        if (finished) break;
        writeToUpstream(chunk);
      }
      pending.length = 0;
      pendingBytes = 0;
    };

    /**
     * 上游断了：TCP 直接收管道；QUIC 多一条「宿主还没开始回应就回落」的路。
     *
     * helper 正常收尾（`stream-exit:0`）、宿主已经回过字节、或请求不是只读的，都按原来的失败
     * 收场——换 TCP 重投会让同一个请求在 dev server 上出现两遍（写请求尤其不能重投）。
     */
    const onUpstreamGone = (streamToUpstream, isQuic, reason) => {
      if (finished) return;
      if (!isQuic) { finish(); return; }
      if (reason === QUIC_CLEAN_EXIT) { finish(); return; }
      if (!canFallbackToTcp()) {
        log(`preview port ${port}: QUIC 数据面中断（${reason || 'unknown'}），宿主已开始回应或请求不是只读的，不再回落`);
        finish();
        return;
      }
      noteQuicFallback(reason || 'stream-closed');
      rollbackToTcp(streamToUpstream);
    };

    const onQuicStreamError = (streamToUpstream) => {
      if (finished) return;
      if (!canFallbackToTcp()) { failUpstream(); return; }
      noteQuicFallback('stream-error');
      rollbackToTcp(streamToUpstream);
    };

    /**
     * 丢掉一条宿主还没开始回应的 QUIC 上游，改拨原来的 TCP/TLS。
     *
     * 先摘掉它的监听再收 helper：子进程退出时会再发 close / error，不摘掉会把刚拨上的
     * TCP 管道一起收掉。此时 `pending` 是空的（attachUpstream 已经冲过），手机之后发来的
     * 字节会重新落进 `pending`，接通 TCP 后按原顺序补发；之前已经写进 QUIC 的那份请求留在
     * `requestHead` 里，TCP 一接通就先补发它（见 `attachUpstream`）。
     */
    const rollbackToTcp = (streamToUpstream) => {
      const attempt = quicAttempt;
      quicAttempt = null;
      upstream = null;
      upstreamReady = false;
      replayRequestHead = requestHeadBytes > 0;
      try { streamToUpstream.removeAllListeners(); } catch { /* 可能已经关了 */ }
      if (attempt) { try { attempt.close(); } catch { /* helper 可能已经退了 */ } }
      dialUpstream();
    };

    /** 计划里的地址都连不上：握手已经成了，没法再用 HTTP 状态码，只能借管道送失败页。 */
    const failUpstream = () => {
      log(`preview port ${port}: ${lastError}`);
      // 这条管道本来就是透明的，索性由宿主写一段 502 响应借它送进内置浏览器——比让
      // WebView 显示系统错误页清楚得多。目标要照实写：用户得知道电脑去连的是哪儿。
      if (ws.readyState === ws.OPEN) {
        const unreachable = hosts.map(describeTarget).join('，也连不上 ');
        const body = Buffer.from(renderFailureHtml({
          title: '电脑上这个端口没有服务',
          detail: lastError === 'ECONNREFUSED'
            ? `宿主连不上 ${unreachable}：开发服务可能已经停了。回到 DSH 重新启动它，再刷新这个页面。`
            : `宿主连不上 ${unreachable}（${lastError}）。`,
          port,
        }), 'utf8');
        const head = Buffer.from(
          'HTTP/1.1 502 Bad Gateway\r\n'
          + 'Content-Type: text/html; charset=utf-8\r\n'
          + `Content-Length: ${body.length}\r\n`
          + 'Connection: close\r\n\r\n',
          'utf8',
        );
        try { ws.send(Buffer.concat([head, body]), { binary: true }); } catch { /* 已经断了 */ }
      }
      finish();
    };

    /** 换计划里的下一个地址；都试过了就按失败收场。 */
    const advanceHost = () => {
      if (finished) return;
      hostIndex += 1;
      if (hostIndex < hosts.length) { dialUpstream(); return; }
      failUpstream();
    };

    function dialUpstream() {
      const host = hosts[hostIndex];
      // https 的 TLS 在这里发起，手机那侧始终只看到自己环回上的明文。`rejectUnauthorized`
      // 必须关掉：目标是本机或私网，自签证书是本地开发的常态。SNI 用手机点名的那个主机
      // （见 `servername`）——浏览器访问 `localhost:5173` 发的就是 `localhost`，哪怕实际
      // 拨过去的是 127.0.0.1。
      const socketToUpstream = scheme === 'https'
        ? tls.connect({ host, port, rejectUnauthorized: false, servername })
        : net.connect({ host, port });
      upstream = socketToUpstream;

      // 握上手之前给一发超时；连上之后这条 TCP 就是长连接（SSE、HMR 都从它过），
      // 不能再有任何读超时。
      connectTimer = setTimeout(() => {
        connectTimer = null;
        if (finished || upstreamReady || socketToUpstream !== upstream) return;
        lastError = 'ETIMEDOUT';
        log(`preview port ${port}: ${host} 连接超时`);
        try { socketToUpstream.destroy(); } catch { /* 可能已经断了 */ }
        advanceHost();
      }, UPSTREAM_CONNECT_TIMEOUT_MS);
      if (typeof connectTimer.unref === 'function') connectTimer.unref();

      socketToUpstream.on('error', (error) => {
        if (finished || socketToUpstream !== upstream) return;
        lastError = (error && error.code) || (error && error.message) || 'unknown';
        clearConnectTimer();
        if (!upstreamReady) {
          log(`preview port ${port}: ${host} 连不上（${lastError}）`);
          advanceHost();
          return;
        }
        failUpstream();
      });

      // TLS 的「连上了」以握手完成为准：`connect` 在 TLSSocket 上只代表 TCP 通了。
      socketToUpstream.on(scheme === 'https' ? 'secureConnect' : 'connect', () => {
        attachUpstream(socketToUpstream, describeTarget(host));
      });
    }

    /**
     * 先问 QUIC 拨号器要一条数据管道。注册中手机发来的字节仍落在 `pending`，所以无论最后
     * 走 QUIC 还是回落 TCP，首批字节都不丢、顺序也不变。失败只回落一次，不再重试 QUIC。
     *
     * 注册路径多带 `QUIC_LEG_PARAM`：数据流会以这条路径再回本文件一次，内层看见标记只拨
     * TCP；headers 是手机这次出示的设备凭据，数据流回到宿主预览路由时要再判一次。
     */
    const dialQuic = () => {
      quicAttempts += 1;
      let attempt;
      try {
        attempt = quicDialer({
          port,
          scheme,
          hosts,
          servername,
          path: quicDataPlanePath(path),
          headers: headers || {},
        });
      } catch (error) {
        noteQuicFallback(`dial-failed:${(error && error.message) || 'throw'}`);
        dialUpstream();
        return;
      }
      if (!attempt || !attempt.ready || typeof attempt.ready.then !== 'function' || typeof attempt.close !== 'function') {
        noteQuicFallback('invalid-dialer');
        dialUpstream();
        return;
      }
      quicAttempt = attempt;

      let settled = false;
      const timer = setTimeout(() => {
        if (settled || finished) return;
        settled = true;
        quicAttempt = null;
        try { attempt.close(); } catch { /* 子进程可能已经退了 */ }
        noteQuicFallback('register-timeout');
        dialUpstream();
      }, quicRegisterTimeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      attempt.ready.then((stream) => {
        if (settled || finished) {
          // 已经回落或这条管道已经关了：迟到的成功只收掉 helper，不许它接管。
          try { attempt.close(); } catch { /* 同上 */ }
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (!stream || typeof stream.write !== 'function' || typeof stream.on !== 'function') {
          quicAttempt = null;
          try { attempt.close(); } catch { /* 同上 */ }
          noteQuicFallback('invalid-stream');
          dialUpstream();
          return;
        }
        quicReady += 1;
        attachUpstream(stream, `quic-pilot:${port}`, true);
      }, (reason) => {
        if (settled || finished) return;
        settled = true;
        clearTimeout(timer);
        quicAttempt = null;
        try { attempt.close(); } catch { /* 同上 */ }
        noteQuicFallback(reason && reason.message ? reason.message : reason);
        dialUpstream();
      });
    };

    if (quicDialer && quic) dialQuic();
    else dialUpstream();
  }

  /**
   * 宿主 webServer 的升级处理器（`ctx.webServer.registerUpgrade`）。
   *
   * 拒绝一定要发生在 `handleUpgrade` **之前**：那时 socket 还是一条普通 HTTP 连接，
   * 可以老实回 401/403；一旦完成握手，就只能靠管道里塞失败页了。
   */
  function handleUpgrade(req, socket, head) {
    if (closed) return refuseUpgrade(socket, 503, 'Service Unavailable', '预览管道已关闭');

    const port = parsePreviewPort(req);
    if (port === null) return refuseUpgrade(socket, 400, 'Bad Request', '缺少或非法的 port 参数');

    const target = parsePreviewTarget(req);
    if (target === null) return refuseUpgrade(socket, 400, 'Bad Request', '非法的 host 或 scheme 参数');

    let allowed = false;
    try { allowed = Boolean(authorized(req)); } catch { allowed = false; }
    if (!allowed) return refuseUpgrade(socket, 401, 'Unauthorized', '移动端凭据无效');

    // 逐路由按设备权限位校验（见 lib/mobile/permissions.js）。升级路由不过 `guarded`，
    // 所以这条只能在这里判：没这一位的设备不该能把一条连接接进这台电脑的本地端口。
    if (resolvePermission) {
      const need = resolvePermission(req.url || '', String(req.method || 'GET').toUpperCase());
      if (need === 'unknown') return refuseUpgrade(socket, 403, 'Forbidden', '这条接口没有登记所需权限，暂不放行');
      let record = null;
      try { record = recordOf ? recordOf(req) : null; } catch { record = null; }
      if (need && (!hasPermission || !hasPermission(record, need))) {
        return refuseUpgrade(socket, 403, 'Forbidden', '这台设备没有使用预览的权限');
      }
    }

    // 目标白名单与端口同一个道理：这条管道只负责把手机的一条连接接到电脑这一侧，能拨到
    // 哪儿就是它能做成什么。公网目标在这里掐掉（见文件头与 `isAllowedPreviewHost`）。
    if (!isAllowedPreviewHost(target.host)) {
      return refuseUpgrade(socket, 403, 'Forbidden',
        `目标 ${target.host} 不在预览允许的范围内（只允许本机、私网与保留域名）`);
    }

    // DSH 自身的端口按**身份**拒绝，不是按数字拉黑。3080 是宿主 web 服务的实际端口
    // （`ctx.webServer.port`，可能被配置改过），从预览进来等于把桌面端 GUI/API 搬到了
    // 手机内置浏览器里——那条路刻意不做，所以在这里用同一个真值掐掉。
    //
    // 网页版那一档是这条设计的**唯一例外**（用户显式要求，2026-11-03）：手机上要打开的
    // 网页版里装着全部插件的管理界面，它只能由电脑自己端出来。所以这一档不放宽「端口」，
    // 而是把判据换成三条更窄的：目标端口必须就是宿主自己的 web 端口；目标主机必须是环回，
    // 或恰好等于宿主实际绑定地址；拨号也跟着那个绑定地址走（App 固定传环回）。
    // 放行别的端口等于把预览变回任意本机服务的中转，放行别的主机等于把网页版端给别的机器。
    const webapp = parsePreviewMode(req) === 'webapp';
    /** 宿主绑定地址：老宿主没有这个属性，保持 null，判据与拨号都退回旧行为。 */
    let ownHost = null;
    if (webapp) {
      let ownPort = null;
      try { ownPort = ownWebPort(); } catch { ownPort = null; }
      const ownPortValid = Number.isInteger(ownPort) && ownPort > 0 && ownPort <= 65535;
      if (!ownPortValid || port !== ownPort) {
        return refuseUpgrade(socket, 403, 'Forbidden', '网页版只能连电脑自己的 web 端口');
      }
      let rawOwnHost = null;
      try { rawOwnHost = ownWebHost(); } catch { rawOwnHost = null; }
      if (typeof rawOwnHost === 'string') {
        const normalized = rawOwnHost.trim().toLowerCase().replace(/^\[|\]$/g, '');
        if (normalized !== '') ownHost = normalized;
      }
      // 只放宽到「恰好等于宿主绑定地址」这一个值；别的私网主机照旧 403。
      if (!LOOPBACK_HOSTS.has(target.host) && target.host !== ownHost) {
        return refuseUpgrade(socket, 403, 'Forbidden',
          `网页版只能连电脑自己，${target.host} 不是本机`);
      }
    } else if (protectedPorts().has(port)) {
      return refuseUpgrade(socket, 403, 'Forbidden', `端口 ${port} 属于 DSH 自身，不允许预览`);
    }

    if (activeStreams >= MAX_PREVIEW_STREAMS) {
      return refuseUpgrade(socket, 503, 'Service Unavailable', '预览连接数已达上限');
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      const record = req.__dshRecord;
      deviceConnections.set(ws, { deviceId: record?.deviceId || '', instanceId: record?.instanceId || req.__dshInstanceId || '' });
      ws.once('close', () => deviceConnections.delete(ws));
      // 这条是不是 QUIC 数据面桥回来的内层一跳（见 QUIC_LEG_PARAM）：是就只拨 TCP，
      // 不再要一条新的 QUIC 流——同一个路径再拨一次就是递归。
      const dataPlane = isQuicLeg(req);
      // 宿主绑在非环回地址时拨它；老宿主或宿主仍绑环回时保持原来的双栈拨号。
      const dialHost = webapp && ownHost && !LOOPBACK_HOSTS.has(ownHost) ? ownHost : target.host;
      const plan = {
        port,
        scheme: target.scheme,
        hosts: previewDialTargets(dialHost),
        // SNI 仍用手机点名的那个主机；网页版管道的 Host 头固定成 localhost，不受拨号地址影响。
        servername: net.isIP(target.host) ? undefined : target.host,
        // QUIC 试点 helper 要把这条预览请求交给中转，路径原样带过去（含查询串）；
        // 内层那一跳不再带这条路径去拨 QUIC（见下）。
        path: req.url || '',
        // 手机这次出示的设备凭据：QUIC 数据流回到本路由时要再判一次 authorized()。
        headers: previewCredentialHeaders(req),
        quic: !dataPlane,
      };
      if (!webapp) { openPipe(ws, plan); return; }
      activeStreams += 1;
      noteGrant(port);
      openWebappPipe(ws, { ...plan, onClose: () => { activeStreams -= 1; } });
    });
  }

  const dropConnections = (deviceId, instanceId, deferClose) => {
    const selected = [];
    for (const [ws, identity] of deviceConnections) {
      if (instanceId !== undefined && identity.instanceId !== String(instanceId || '')) continue;
      if (deviceId !== undefined && identity.deviceId !== deviceId) continue;
      deviceConnections.delete(ws);
      if (ws.readyState === 3) continue;
      selected.push(ws);
    }
    const close = () => { for (const ws of selected) { try { ws.terminate(); } catch { /* 已关闭 */ } } };
    if (deferClose) deferClose(close);
    else close();
    return selected.length;
  };

  const reassignInstance = (fromInstanceId, toInstanceId) => {
    const from = String(fromInstanceId || '');
    const to = String(toInstanceId || '');
    for (const identity of deviceConnections.values()) {
      if (identity.instanceId === from) identity.instanceId = to;
    }
  };

  return {
    handleUpgrade,
    reassignInstance,
    dropDevice: (deviceId, instanceId, deferClose) => dropConnections(deviceId, instanceId, deferClose),
    dropAll: (instanceId) => dropConnections(undefined, instanceId),
    /** 「预览碰过哪些端口」的快照，供状态接口展示。 */
    grants: () => [...grants.values()].sort((a, b) => a.port - b.port).map((grant) => ({ ...grant })),
    stats: () => ({ activeStreams, maxStreams: MAX_PREVIEW_STREAMS }),
    /** QUIC 试点的逐通道账：回落次数与最后一次原因，供状态 / 诊断展示。 */
    quicStats,
    close: () => {
      closed = true;
      for (const client of wss.clients) {
        try { client.terminate(); } catch { /* 已经断了 */ }
      }
      wss.close();
    },
  };
}

module.exports = {
  MAX_PREVIEW_STREAMS,
  MAX_PREVIEW_MESSAGE_BYTES,
  QUIC_REGISTER_TIMEOUT_MS,
  createPreviewService,
  isIdempotentPreviewMethod,
  isAllowedPreviewHost,
  parsePreviewRequestMethod,
  parsePreviewPort,
  previewDialTargets,
  renderFailureHtml,
};
