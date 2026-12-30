// 2026-12-31：用户拍板默认精简配对码：无 ?include= 时只带 relay,lan，没地址则回退全量；显式 ?include= 行为不变。
// 2026-12-27：电脑面板更新开关/查询/检查口（check/log/auto/ota status+check）补 auth: 'anonymous'，apply 类仍 required；本机守卫仍为 localOnly（反馈 8230:24219）。
// 2026-12-28：手动「检查更新」传 force 绕过后台 30 分钟节流，点一次就真问一次源。
// 2026-12-27：/api/relay/tailcat/enabled 接受 reverseEnabled 开关；吊销设备清白名单并停反向通道。
// 2026-12-27：设备吊销 / 清空历史 / 撤销全部授权补 auth: 'anonymous'，本机守卫仍为 localOnly。
// 2026-12-27（Tailscale 兼容）：/api/relay/addresses 的 lan 清单并入 overlayCandidates ——
//   面板地址库里能看到 Tailscale 的 100.x，也能把它选成「手机优先」；public / ipv6 口径没动。
// 2026-12-26：状态与热重载回包里带面板产物 revision，内嵌控制台自动重载新产物。
// 2026-12-23：一键搭建/配对卡依赖的九条本机路由补 auth:anonymous，穿过宿主登录网关；本机守卫仍是 localOnly（反馈 6678:20045）。
// 本次改动：裸 TCP 探测的 Host 头改用真实目标主机名；按域名分站的反代不再答成别的站点。
// 2026-12-18：/api/relay/config 收 license（激活码，空串合法=清掉），只存不读回。
// 2026-12-17：出码失败时按 FRP 是否已拿到公网地址给区分文案，新用户不会再对着笼统的「没地址」干等。
// 2026-12-16：补上 /api/relay/tailcat 状态口漏掉的 auth:anonymous，浏览器无登录 Cookie 读面板不再被宿主挡 401。
// 2026-12-15：补上 Cloudflare 启停/命名隧道与 Tailcat 开关这些面板管理口漏掉的 auth:anonymous（反馈 3994）。
// 2026-12-15：ZeroNews 六条与面板管理入口（配对/设备/P2P/故障/配置）补 auth:anonymous：
//   新版宿主把未声明的路由按 required 挡成 401；本机守卫仍只是 localOnly。
// 2026-12-15：地址分栏校验改拿同一发落地后的中转地址比对，堵住「新中转地址同时填进手填直连栏」的静默失效。
// 2026-12-15：同机 agent 的本机网络配置口（FRP 导入 / 中继与直连地址）走匿名+localOnly 的新路由；同日稍后按宿主 0.3 兼容把面板管理口也统一补匿名。
// 2026-12-15：桌面读过推进设备无关水位，手机提醒按事实与水位现算。
// 2026-12-14：出码前按 relay.json 的 pairingAllowedUrls 收窄二维码（默认不限制）。
// 开发机热重载脚本依赖的三条本机路由、面板五条（含远程电脑页）带 auth:anonymous：新版宿主按
// required 处理会把管理入口挡成 401；本机守卫仍是 localOnly。
// 回环探针解析 HTTP 状态行，把状态码连同正文交给判据，宿主「禁止浏览器访问」的 403 不算端口
// 被抢；health 探针超时/出错时已收到的数据按已应答结算，纯静默超时才是 unknown。
// 装载时补登记冷静期排除项（市场/手工装进来的版本不走自更新）；config 的 ipVersionPolicy 三档
// 枚举与手机端同一句拒绝文案；出码判定调 pairingHasAddress，只接服务商也算得出码。
// 面板中转检测与 APP 同判据——不跟跳、回包必须 ok 且服务名正确，别再给假绿灯。
// 二维码是一次性门票：隧道段只在唯一通路时进码，点对点只带身份不带候选清单；出码取隧道窗口
// 就绪后的状态并复核票据与身份。自检把回环判据 note 给 ingress-guard，判定变了才重同步。
'use strict';

/**
 * 控制面路由（`/api/relay/*`）：桌面设置页与宿主本机运维动作走这里。
 *
 * 控制面不校验来源（跨站也放行），只拦经中转 / 局域网代理转发来的请求与错误 method；移动端校验 token。
 * 依赖以取值器 / 函数注入、不捕获对象：闭包里那些 let（sidecar 等）会被整体替换，`getSidecar` 拿到实例就等于拿到旧 facade 快照。
 * 改中转地址与手机端读的是同一份配置、走同一条下发路径（手机侧只读）；「先登记迁移、再重建隧道」在 worker 的 configure 里（见 ../relay/migrate.js），这里只把失败原因如实带回面板。
 * 设备清单一条路径回两份内容（活着的设备 / 已解绑的历史），按 query 分叉：路径进了白名单与路由清单，为一次多带的内容再开一条要两处跟着动。
 * 配对与管理也不按来源限制：任何能打开面板的浏览器都能用，只拒绝经中转 / 局域网代理转发来的请求。
 * 桌面侧边栏两颗图标的显示开关写进同一份配置，只认布尔值；手机端配置口不收这两格。
 */

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const QRCode = require('qrcode');
const { isLoopbackAddress, isLocalNetworkAddress } = require('../http/routing.js');
const { pairingText, pairingHasAddress, restrictPairingPayload } = require('../relay/pairing-payload.cjs');
// 出码前先拨一遍：码里那几条地址到底通不通（口径见 ../relay/pairing-check.cjs 的文件头）。
const { pairingCheck } = require('../relay/pairing-check.cjs');
const { randomBytes } = require('node:crypto');

const core = require('../relay/core.js');
const traffic = require('../relay/traffic-stats.cjs');
const pairingApproval = require('../relay/pairing-policy.js');
// 出站协议族策略的合法三档与手机端共用一份（auto / ipv4-first / ipv4-only）。
const { POLICIES: IP_VERSION_POLICIES } = require('../relay/net-family.cjs');
// 端口自检用的是局域网代理**同一把探针**（见 `../relay/port-allocator.cjs` 的文件头）：
// 这里说「可用」，真正 listen 时就不会 EADDRINUSE，两边不会各说各话。
const { canListen } = require('../relay/port-allocator.cjs');
// 面板的「手机该填哪个地址」要三份：私网 + overlay（lanCandidates + overlayCandidates）、
// 公网（publicCandidates）与 IPv6 全球单播（ipv6Candidates）。三者刻意分开，理由写在
// lan-network.cjs 里那几个函数头上。
//
// ⚠️ 面板里**能被选中的**那份仍然只能是 `lan`（没有私网时才退 `public`）——它与
// `advertisedCandidates` 同口径；overlay（Tailscale 的 100.64/10）跟着 `lan` 一栏走，因为
// `advertisedCandidates` 也是「LAN 在前、overlay 缀后」同一条清单。IPv6 那份只**显示**、
// 不进那个选择：它由手机侧实测择优（和公网中转比速度），做成可选中等于骗人（同 A3-40 的刻意设计）。
const { lanCandidates, overlayCandidates, publicCandidates, ipv6Candidates, withManualIpv4Candidate, withManualIpv6Candidate, tcpDirectTarget } = require('../relay/lan-network.cjs');
// 「什么地址能进哪一栏」的判据与文案只此一份（手机只读，不写这一格）：面板先前只挡类型 / 长度，
// Tailscale 这类不在候选里的地址能默默存下却永远不生效（反馈 1086）。
const { addressSlotProblem } = require('../relay/address-slot.cjs');
// 面板 IPv4 那一格的自动候选：网卡枚举读不到 NAT 后面的公网地址，只能由本机去问一次回显
// 服务（顺序、校验与缓存的口径见 ../relay/public-ip.cjs 的文件头）。
const { detectPublicIpv4 } = require('../relay/public-ip.cjs');
// 「手机连不上时哪一环断了」这份连接自检：本机只读、不改任何东西（口径见
// connection-check.js 与 firewall-probe.js 的文件头）。
const { createConnectionCheck, loopbackVerdictOf } = require('../relay/connection-check.js');
const { enrichLoopback } = require('../relay/port-owner.cjs');
// 回环入口判据：自检只负责把回环 health 的结论记进来，落点 / 兜底原因由状态视图同一份判据读。
const ingressGuard = require('../relay/ingress-guard.cjs');
const readReceipt = require('../read-receipt.cjs');
// 客户端半边的活体台账：两条绿点同步通道都是「单向轮询 + 无回执」，不记账就永远分不开
// 「那半边根本没在跑」和「跑了但没清掉」（详见 lib/desktop-half-stats.cjs 的文件头）。
const desktopHalf = require('../desktop-half-stats.cjs');
// 内存自检台账：两个进程的内存、活着的流数、镜像缓存与凭据库规模。口径（「宿主进程」
// 不等于「插件内存」）与各字段的来源写在 lib/mobile/self-check.cjs 的文件头。
const { createSelfCheck } = require('../mobile/self-check.cjs');
// 「查有没有新版」与「装新版」这两格都归插件自己：查直接问 npm 注册表，装在 profile 里跑
// 它自己的包管理器（见 `../update-registry.cjs` / `../update-install.cjs`）。不再借道市场。
const { checkForUpdate } = require('../update-registry.cjs');
const { declaredSource, profileRegistry, readUpdateLog, UPDATE_LOG_KEEP_DAYS, recordInstalledExclusions } = require('../update-install.cjs');
const { invalidateSessionList } = require('../mobile/session-cache.js');
const { recordSessionRead } = require('../mobile/session-last-turn.js');
// 单台吊销成功后按 deviceId 撤总控的推送登记：与移动端那条吊销共用同一份收尾
// （见 `mobile/paired-devices.js` 的 `revokePushedNotifications`）。
const { revokePushedNotifications } = require('../mobile/paired-devices.js');
const { afterResponse } = require('../shared/fresh-request.js');
// 收件目录的占用与清理：和移动端那条路由是同一份实现（`lib/mobile/inbox-clean.js`）。
const { scanInbox, clearInbox, usageView, setAutoClear } = require('../mobile/inbox-clean.js');
const { handleFeedback } = require('./feedback.cjs');
const { handlePanelFeedback } = require('../mobile/feedback.js');
// 语音面板「语音」页的本机配置口（见 mobile/voice/panel-api.js）：provider 列表 / 默认项 /
// 填 key / 限额用量。与其它本机面板接口同一档来源限制（外层 localOnly）。
const voicePanel = require('../mobile/voice/panel-api.js');
// 面板全局悬浮 AI 问诊按钮：读工作区 / 模型目录、建会话并发第一句，纯函数在本机控制面之外。
const { buildAiDiagnosisOptions, launchAiDiagnosis } = require('../ai-diagnosis.js');
// ZeroNews 公网地址一键读取：本机 node 进程去问 ZeroNews 客户端的本地 API（面板跨域读不到），
// 只读、不建隧道、不碰账号。详见 ../zeronews/probe.cjs 的文件头。
const { readZeroNewsEndpoints } = require('../zeronews/probe.cjs');
// 节点小宝设备端的状态与绑定链接：同样只读它的本地管理口，不启停它的进程（它以系统服务自装自启）。
const { readStatus: readJdxbStatus, readBindUrl: readJdxbBindUrl, lineOf: jdxbLineOf } = require('../jdxb/probe.cjs');
// 安装与启动：它必须装成系统服务（身份要写进系统目录才扛得住重启），这一步绕不开一次系统授权。
const { install: installJdxb, installedSync: jdxbInstalledSync } = require('../jdxb/provision.cjs');

/** 一次 desktop-read 上报最多带多少个会话 id（防灌爆；客户端半边一次最多也就几个）。 */
const MAX_DESKTOP_READ_IDS = 200;
/** 中转测速的单项超时：远端多半在境外，给足 6 秒但别让整页干等。 */
const RELAY_PROBE_TIMEOUT_MS = 6000;
/** 本机回环 health 的超时：正常几十毫秒，1.5 秒足够，别拖住自检。 */
const LOOPBACK_PROBE_TIMEOUT_MS = 1500;

/**
 * 裸 TCP 目标的回环体检：连上 `host:port` 后手发一条 `GET /api/mobile/v1/health`，读回 JSON。
 *
 * TCP 直连这一路没有 TLS，手机也是裸 TCP 拨进来的；这里用同一层协议证明「这条通道绕回来
 * 就是本机插件」。连不上 / 超时 / 响应不是 JSON 一律回 null（与 http 那路同口径）。
 *
 * 正文得按 HTTP 自己的分帧取：插件答这条健康请求时是 `Transfer-Encoding: chunked`
 * （`res.end(JSON)` 不带 content-length 就是这样），把整段响应直接喂给 `JSON.parse`
 * 必然失败 —— 那会让「TCP 直连」这颗检测永远报不通，地址完全正确也一样。
 */
function probeTcpHealth(host, port, timeoutMs) {
  return probeTcpResponse(host, port, timeoutMs).then(result => result.answered ? result.body : null);
}

/**
 * 与 probeTcpHealth 同一条裸 TCP 请求，但把「没人答」和「答的不是 JSON」分开。
 *
 * 回环自动体检每 30 秒无人值守地跑：一次超时只是没证据，绝不能判成端口被抢、
 * 触发落点重连和云端改写；只有真收到别人的应答才算被抢。面板手动探针同用这一份。
 *
 * 回包把状态码与原始正文一起交给判据：宿主「禁止浏览器访问」时回的是 403 纯文本，
 * 那是设置没开，不是端口被占 —— 判据得看得见状态码才分得开这两件事。
 */
async function probeLoopbackVerdict(port, timeoutMs = LOOPBACK_PROBE_TIMEOUT_MS) {
  const result = await probeTcpResponse('127.0.0.1', port, timeoutMs);
  if (!result.answered) return { state: 'unknown', reason: '回环 health 没回应，无法判断端口是否被抢占' };
  return loopbackVerdictOf(result);
}

/** 裸 TCP health 探针的底层：answered 说明收到过应答（哪怕解析失败），body 是解析出的 JSON 或 null，text 是原始正文。 */
function probeTcpResponse(host, port, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const chunks = [];
    const finish = (value) => { if (settled) return; settled = true; try { socket.destroy(); } catch { /* 已关 */ } resolve(value); };
    const socket = net.connect({ host, port });
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => {
      // Host 必须是真实目标：前面有按域名分站的反代时，写死 `probe` 会让它答成默认站点。
      const hostHeader = host.includes(':') ? `[${host}]` : host;
      socket.write(`GET /api/mobile/v1/health HTTP/1.1\r\nHost: ${hostHeader}\r\nAccept: application/json\r\nConnection: close\r\n\r\n`);
    });
    socket.on('data', (chunk) => { chunks.push(chunk); });
    const settleAnswered = () => {
      const raw = Buffer.concat(chunks);
      const status = probeStatusOf(raw);
      const text = probeBodyOf(raw);
      try { finish({ answered: true, status, body: JSON.parse(text), text }); }
      catch { finish({ answered: true, status, body: null, text }); }
    };
    // 超时/出错时若已经收到字节，那就是一份应答（哪怕对方拖着不关 socket、连接被 RST），
    // 不能按「没人答」清掉判据；一个字节都没收到才继续留 unknown。
    socket.once('timeout', () => chunks.length ? settleAnswered() : finish({ answered: false, status: 0, body: null, text: '' }));
    socket.once('error', () => chunks.length ? settleAnswered() : finish({ answered: false, status: 0, body: null, text: '' }));
    socket.once('close', settleAnswered);
  });
}

/** 从响应头第一行取状态码；不是标准状态行就回 0，判据按原口径继续看正文。 */
function probeStatusOf(raw) {
  const sep = raw.indexOf('\r\n');
  const line = (sep < 0 ? raw : raw.subarray(0, sep)).toString('latin1');
  const matched = /^HTTP\/\d+(?:\.\d+)?\s+(\d{3})\b/.exec(line);
  return matched ? Number.parseInt(matched[1], 10) : 0;
}

/**
 * 从裸 TCP 收回来的一整段 HTTP 响应里取出正文，按 `Content-Length` / chunked 分好帧。
 *
 * 两个分帧头都没有时就当「读到连接关闭为止」，与大多数一次性响应一致。
 */
function probeBodyOf(raw) {
  const sep = raw.indexOf('\r\n\r\n');
  if (sep < 0) return '';
  const head = raw.subarray(0, sep).toString('latin1').toLowerCase();
  let body = raw.subarray(sep + 4);
  if (/transfer-encoding:\s*chunked/.test(head)) {
    const parts = [];
    let offset = 0;
    while (offset < body.length) {
      const eol = body.indexOf('\r\n', offset);
      if (eol < 0) break;
      const size = Number.parseInt(body.subarray(offset, eol).toString('latin1').trim(), 16);
      if (!Number.isFinite(size) || size <= 0) break;
      const start = eol + 2;
      parts.push(body.subarray(start, start + size));
      offset = start + size + 2;
    }
    body = Buffer.concat(parts);
  } else {
    const length = /content-length:\s*(\d+)/.exec(head);
    if (length) body = body.subarray(0, Number(length[1]));
  }
  return body.toString('utf8');
}

/**
 * `preferredLanAddress` 是不是其实是一枚中转地址的 host。
 *
 * 面板「网络配置」的局域网地址栏回显它。户外选路曾把中转地址误写进手机的局域网地址、手机再
 * 存成 preferred 传回来，于是面板会显示出一枚用户没填过的中转地址。这里认出「它是个中转地址」
 * 就不再回显，让界面退回网卡候选；判据只认会话里那组中转地址，不碰别的配置。
 */
function preferredIsRelayHost(preferred, state) {
  const text = typeof preferred === 'string' ? preferred.trim().toLowerCase() : '';
  if (!text) return false;
  const endpoints = [...core.relayAddressesOf(state).relayUrls, state.relayUrl || ''];
  return endpoints.some((url) => {
    try { return new URL(String(url).trim()).host.toLowerCase() === text; } catch { return false; }
  });
}

/**
 * 面板页（`React/` 构建成的单文件 HTML）在包里的位置。
 *
 * 用 `__dirname` 而不是包根：HTML 是提交物，和 `lib/` 在同一份安装里，装哪个版本就带哪个
 * 版本的页面。改版式只有一条路：`React/` 里重建 → 提交产物 → 发新版本 → 完整重启 DSH。
 */
const PANEL_FILE = path.join(__dirname, '..', 'panel', 'index.html');
/** 插件包根（`<pkg>/lib/routes` 往上两级）：诊断时读它的 `package.json` 与 `React/`。 */
const PACKAGE_DIR = path.join(__dirname, '..', '..');

/**
 * 这一代（`lib/` 所在的那份包）自己的版本号。
 *
 * 「检查更新」在**没有外壳**的宿主上（无头部署、或那一版没装外壳）也要能答，而盘上版本
 * 是外壳的 `manager.js` 才知道的事；拿不到就退回这一代的版本号 —— 它至少是「这台机器上
 * 正在跑的实现」的真实版本，比空着或回一句「问不了」有用。
 */
function generationVersion() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(PACKAGE_DIR, 'package.json'), 'utf8'));
    return typeof raw.version === 'string' && raw.version ? raw.version : null;
  } catch {
    return null;
  }
}

/** 按 mtime 缓存：文件被换掉之后内容变了，缓存自然失效，不必手工清。 */
let panelCache = { file: '', mtime: -1, html: '' };
/** 上面那一份产物的 ETag，与 `panelCache` 同一份身份（同样是 mtime）。 */
let panelEtag = { file: '', mtime: -1, value: '' };

function panelHtml() {
  try {
    const stat = fs.statSync(PANEL_FILE);
    if (panelCache.file === PANEL_FILE && panelCache.mtime === stat.mtimeMs) return panelCache.html;
    const html = fs.readFileSync(PANEL_FILE, 'utf8');
    panelCache = { file: PANEL_FILE, mtime: stat.mtimeMs, html };
    return html;
  } catch {
    return '';
  }
}
/** 面板产物此刻的身份（mtime）：热重载换了 index.html 就变，客户端据此重开内嵌窗。 */
function panelRevision() {
  try { return fs.statSync(PANEL_FILE).mtimeMs || 0 } catch { return 0 }
}

/**
 * 面板读不到时，说清楚是哪一种读不到。
 *
 * 两种情形解法完全不同，所以分开报，并把路径与版本一起带上：
 * 1. 安装目录整个不见了——市场里装/更新过、DSH 还没完整重启，跑着的仍是旧实例，而旧实例
 *    所在的目录已被这次安装删掉。代码在内存里所以路由照常响应，`fs` 一读就 ENOENT。解法是
 *    重启 DSH，不是去跑构建。
 * 2. 这份安装里根本没有产物——老版本还没有这一页。解法是更新到当前版本。
 *
 * 三种情形由 `test/panel-artifact.test.cjs` 钉住。
 *
 * @param {{panelFile?: string, packageDir?: string}} [paths] 只给测试喂临时目录用；运行时走默认路径
 * @returns {{reason: 'install-gone'|'artifact-missing'|'unreadable', message: string}}
 */
function panelDiagnosis(paths) {
  const panelFile = paths?.panelFile ?? PANEL_FILE;
  const packageDir = paths?.packageDir ?? PACKAGE_DIR;
  let version = '';
  try {
    version = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8')).version || '';
  } catch {}
  const versionOf = version ? `v${version}` : '版本读不到';

  if (!fs.existsSync(packageDir)) {
    return {
      reason: 'install-gone',
      message: `插件的安装目录已经不在了（${packageDir}）：多半是刚在插件市场里装/更新过、但 DSH 还没完整重启 —— 跑着的旧实例还挂在这次安装删掉的那个目录上。完整重启 DSH 即可恢复。`,
    };
  }
  if (!fs.existsSync(panelFile)) {
    // 有没有 `React/src` 是「源码树 vs 装进来的包」唯一可靠的判据：`files` 不收 React/。
    const sourceTree = fs.existsSync(path.join(packageDir, 'React', 'src'));
    return {
      reason: 'artifact-missing',
      message: sourceTree
        ? `面板产物还没构建（${panelFile}）：在 dsh-mobile-plugin/React 里跑一次 pnpm run build（产物是提交物，构建完要跟源码一起提交）。`
        : `这份安装（${versionOf}）里没有面板产物（${panelFile}）：0.1.47 及更早的版本还没有这一页。在 DSH 的插件市场里更新到当前版本，再完整重启 DSH。`,
    };
  }
  let cause = '';
  try {
    fs.readFileSync(panelFile);
  } catch (error) {
    cause = `：${error && error.message ? error.message : error}`;
  }
  return { reason: 'unreadable', message: `面板产物读不出来（${panelFile}，${versionOf}）${cause}` };
}

/**
 * 面板页的绝对地址，给客户端半边那个「打开配置页面」的链接用。
 *
 * **必须是绝对 http(s) 地址**：桌面版把前端挂在 `dsh-app://app/` 下，页面里写相对
 * 地址会被解析成那个自定义协议，而 Electron 的 `setWindowOpenHandler` 只把 http(s)
 * 交给系统浏览器，其它协议一律静默丢弃（devmap 的面板入口踩过这个坑）。
 * 拿不到 Host 头就回空串，让客户端半边退成「还没就绪」而不是给一个点不开的链接。
 */
function panelUrlOf(req) {
  const host = typeof req?.headers?.host === 'string' ? req.headers.host : '';
  if (!host) return '';
  const forwarded = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  return `${forwarded || 'http'}://${host}/api/relay/panel`;
}

/**
 * 面板地址落在哪一类网络上：`loopback` / `private` / `public`（判不出来时算 `public`）。
 *
 * 侧边栏那颗手机图标（现在它是进入网页的唯一入口）据此决定点下去要不要先弹一句公网确认：
 *
 *   - `loopback`：本机回环界面，直接进入；
 *   - `private`：标准局域网直连界面，直接进入；
 *   - `public`：公网部署，地址谁都能拨，所以先弹一句确认再进。
 *
 * **域名一律按 `public` 算**：内网域名、内网穿透域名长得跟公网域名一样，这里分不出来。
 * 猜错的代价只是多弹一次确认。
 */
function panelScopeOf(req) {
  const host = typeof req?.headers?.host === 'string' ? req.headers.host : '';
  if (!host) return 'public';
  let hostname = '';
  try {
    hostname = new URL(`http://${host}`).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return 'public';
  }
  if (hostname === 'localhost' || isLoopbackAddress(hostname)) return 'loopback';
  return isLocalNetworkAddress(hostname) ? 'private' : 'public';
}

/**
 * @param {object} deps 见 `lib/impl.js` 里 registerControlPlaneRoutes({...}) 的调用点
 */
function registerControlPlaneRoutes(deps) {
  const {
    registerRoute,
    localOnly: baseLocalOnly,
    readJson,
    sendJson,
    sendHtml,
    htmlEtag,
    state,
    sidecarToken,
    status: rawStatus,
    settings,
    syncSidecar,
    reconnectTunnel,
    getSidecar,
    credentials,
    activeGuard,
    resolveLanPort,
    lanPortInUse,
    getLanPortAdjusted,
    pairingPayload,
    tailcat,
    // FRP 直连：面板导入配置后真正拉起本地 frpc 的进程管理器（见 lib/frpc/runner.cjs）。
    // 缺省 null：单独挂 impl 的测试里没有它，那几条路由如实报不可用。
    frp = null,
    restartSidecar,
    // 「手机上最近来过没有」。**只往本机这条状态路由上补**（和 panelUrl 一样），
    // 不动 createStatusView——那份 JSON 手机端也在读，给它加字段是另一个决定。
    // 缺省回 0：没有记账的宿主（老版本 / 测试里单独挂 impl）如实报「从来没来过」。
    mobileActivity = () => ({ lastMobileAt: 0 }),
    // 插件 ctx。只给「桌面端说它读过了」那条路由用：它要清掉宿主侧的完成提醒。
    // 缺省 null 时那条路由降级为「只回 200、什么都不清」。
    ctx = null,
    // 内存自检台账的取值器（`/api/relay/status` 的 `selfCheck` 字段）。
    // `getSidecarSnapshot` 是 worker 的 `/status` 快照——侧车内存与中转路 SSE 数只有
    // 这一条既有通道；`getLanProxyStats` 是局域网代理的 `stats()`，约定形状
    // `() => ({ upstreamOpen, sseOpen })`。拿不到就报 null（`unavailable` 里说明原因），
    // 不拿 0 顶替：0 是「一条流都没有」，与「不知道」是两件事。
    getSidecarSnapshot = () => null,
    getMirrorPush = () => null,
    getMirrorPushFailures = () => null,
    getLanProxyStats = () => null,
    // **外壳**暴露的换代服务（`dshMobilePluginRuntime`）。更新的机制住在外壳里，而这几条
    // 路由住在代里 —— 代被换掉之后服务还在，接口也就跟着活下来。
    // 缺省返回 null：`lib/impl.js` 单独挂载时（测试 / 老宿主）没有外壳，如实报不可用。
    getPluginRuntime = () => null,
    /**
     * 收掉某台设备已经开着的 SSE 流（吊销时用）。
     *
     * token 换了只保证「下一次请求」被拒，已经开着的流不会自己停。缺省返回 0（老宿主 /
     * 测试里没有流登记）：那时吊销仍然对下一次请求生效，只是收不了在途的流。
     */
    dropDeviceStreams = () => 0,
    dropAllDeviceStreams = () => 0,
    // 自检把回环判据交给 ingress-guard；判定结果变了再让各线路按新落点同步，缺省时只跑自检不改别的。
    noteLoopbackVerdict = null,
    onIngressVerdictChanged = null,
    // 把「记判据 → 算信号 → 判据变了重同步」这一份 applier 交给装配层，自动体检共用它，
    // 避免两处各记一套、探测结果绕过了线路重连。
    onVerdictApplierReady = null,
  } = deps;
  /**
   * 面板读的 status 在宿主那份上补两格配置：出站协议族策略与 QUIC 试点开关。
   * 包在这一层而不是 `createStatusView` 里：那份 JSON 手机端也在读，给它加字段是另一个决定。
   */
  const status = () => ({
    ...rawStatus(),
    ipVersionPolicy: state.ipVersionPolicy,
    quicPilotEnabled: state.quicPilotEnabled === true,
  });
  /**
   * 宿主发布的包管理器调用方式（`profileContext.packageManager`）。
   *
   * 「查更新」要用它去问这台机器上 pnpm 真正在用的注册表；拿不到就当没有（退回官方源），
   * 不影响其它路由。
   */
  const profilePackageManager = () => {
    try {
      return typeof ctx?.get === 'function' ? ctx.get('profileContext')?.packageManager ?? null : null
    } catch {
      return null
    }
  }
  const selfCheck = createSelfCheck({
    ctx,
    credentials,
    getSidecarSnapshot,
    getMirrorPush,
    getMirrorPushFailures,
    getLanProxyStats,
  });
  /**
   * 连接自检：面板的引导页与「连接状态」卡读它。
   *
   * 三条取值器都是现成的：`status()` 给监听与隧道、`lanCandidates()` 给监听地址清单、
   * `mobileActivity()` 给「手机最近来过没有」。多出来的只有防火墙那一项，它自带缓存
   * （见 `../relay/firewall-probe.js`）—— 面板打开弹窗与后台那一次巡检共用同一份结果。
   */
  const connectionCheck = createConnectionCheck({
    status,
    lanCandidates,
    mobileActivity,
    // health 路由公开、不需 token；回环探针复用 probeTcpResponse 的裸 TCP 请求与 chunked
    // 解析。校验 ok / service / 宿主 403 的判据在 connection-check.js，这里只把状态码与
    // 响应正文带回来。
    probeLoopback: (port) => probeTcpResponse('127.0.0.1', port, LOOPBACK_PROBE_TIMEOUT_MS),
  });
  // 巡检只认判据的变化：账没变就不重复让各线路按新落点同步，避免面板三秒一轮把同步刷爆。
  let lastIngressVerdictKey = null;
  /**
   * 把一次回环 health 结论记进入口判据；只有判据变了才让各线路按新落点同步。
   * 自检和轻量回环探针共用这一份，免得两处各记一套、面板与状态互相矛盾。
   */
  const applyLoopbackVerdict = (verdict) => {
    if (typeof noteLoopbackVerdict === 'function') noteLoopbackVerdict(verdict || null)
    const signals = ingressGuard.signalsOf({
      requestedPort: state.lanPort,
      boundPort: typeof lanPortInUse === 'function' ? lanPortInUse() : 0,
      drifted: typeof getLanPortAdjusted === 'function' ? getLanPortAdjusted() : undefined,
      loopbackBlocked: ingressGuard.snapshot().state === 'blocked',
    })
    const key = JSON.stringify(signals)
    if (key === lastIngressVerdictKey) return
    lastIngressVerdictKey = key
    if (typeof onIngressVerdictChanged === 'function') {
      try { onIngressVerdictChanged() } catch { /* 重报失败不拖垮本次回包 */ }
    }
  }
  if (typeof onVerdictApplierReady === 'function') onVerdictApplierReady(applyLoopbackVerdict)
  const localOnly = baseLocalOnly;

  registerRoute({ kind: 'exact', path: '/api/relay/feedback', handler: localOnly(['GET', 'POST'], (req, res) =>
    handleFeedback({ req, res, readJson, sendJson, credentials, instanceId: () => state.instanceId })) });
  // 面板「发送问题」同源转发：浏览器只碰本机这一条，表单由 Node 侧拼、发到平台，
  // 绕开平台的 CORS 白名单。字段与面板原直发逐字一致，保持插件自报的归类口径。
  registerRoute({ kind: 'exact', path: '/api/relay/feedback/direct', handler: localOnly(['POST'], (req, res) =>
    handlePanelFeedback({ req, res, readJson, sendJson })) });

  // Pairing approval. The desktop shell used to answer this with an interactive
  // prompt; a headless host has no surface for one, so `pairingPolicy` decides.
  // Both transports funnel through here — the relay forwards `pairRequest` and
  // the LAN proxy calls the worker's onApprove — and the sidecar treats anything
  // other than an explicit `true` as a rejection, so 'deny' reproduces the
  // previous fail-closed behaviour exactly.
  //
  // 这条不走 localOnly：它由中转与局域网代理代转，没有本机 socket 可言。身份靠
  // sidecarToken（中转与 worker 之间的共享密钥）。宿主层也必须声明 `auth: 'anonymous'`：
  // 新版宿主把未声明 auth 的路由按 required 处理，旁车没有桌面会话，会先被网关拦掉、到不了
  // 下面的 token 校验。同组四条（approval / issue-credential / rotate-pairing / pairing）一致。
  registerRoute({ kind: 'exact', path: '/api/relay/internal/approval', auth: 'anonymous', handler: async (req, res) => {
    if (req.headers.authorization !== `Bearer ${sidecarToken}`) return sendJson(res, 401, { error: 'unauthorized' })
    let body = {}
    try { body = (await readJson(req)) || {} } catch { body = {} }
    const decision = pairingApproval.evaluate(state.pairingPolicy, body.device)
    // Audit trail: the removed prompt showed the device before letting it in.
    process.stderr.write(`[dsh-mobile-plugin] pairing ${decision.approved ? 'approved' : 'denied'} policy=${decision.policy} device=${decision.device}${decision.ip ? ` ip=${decision.ip}` : ''}\n`)
    // `hostPlatform` 一并回给中转：手机要靠它把「这台宿主是什么系统」在配对那一刻就落盘，
    // 不能等到第一次 status 轮询（那之前设备行画不出图标）。被拒时不给，没有意义。
    return sendJson(res, 200, { data: { approved: decision.approved, reason: decision.reason, ...(decision.approved ? pairingApproval.hostPlatform() : {}) } })
  } })
  /**
   * 旁路子进程的签发通道（§3.7）。局域网配对跑在旁路里，而凭据库只有一个写方 —— 主进程。
   * 旁路把「给这台设备签一枚」交到这里，主进程落盘后把凭据回给它。
   *
   * 身份同 `/internal/approval`：sidecarToken，不走 localOnly。
   */
  registerRoute({ kind: 'exact', path: '/api/relay/internal/issue-credential', auth: 'anonymous', handler: async (req, res) => {
    if (req.headers.authorization !== `Bearer ${sidecarToken}`) return sendJson(res, 401, { error: 'unauthorized' })
    let body = {}
    try { body = (await readJson(req)) || {} } catch { body = {} }
    const device = body.device && typeof body.device === 'object' ? body.device : {}
    const extra = body.extra && typeof body.extra === 'object' ? body.extra : {}
    try {
      const issued = credentials.issue(state.instanceId, device, '', undefined, extra)
      return sendJson(res, 200, { data: issued })
    } catch (error) {
      return sendJson(res, 500, { ok: false, error: { code: 'internal', message: String(error?.message || error) } })
    }
  } })
  /**
   * 局域网配对成功之后换码 + 换票据（§5.1）的内部通道。
   *
   * 为什么需要一条内部路由：局域网代理跑在旁路子进程里，换码要写宿主的状态文件，而**唯一
   * 能写的地方是主进程**。旁路配对成功后发一条到这里，主进程落盘、再让旁路重读。
   * 身份同 `/internal/approval`：sidecarToken，不走 localOnly（没有本机 socket 可言）。
   *
   * 少了这条，局域网配对成功后码与票据都还是旧的 —— 截图里那张二维码长期有效，而它里面
   * 是整条链路的密钥，正是 §8.10 第 3 条要堵的那条。旁路那边一句 `.catch(() => {})`
   * 会把 404 吞掉，现场只表现为「配完还能拿旧图再配一次」。
   */
  registerRoute({ kind: 'exact', path: '/api/relay/internal/rotate-pairing', auth: 'anonymous', handler: async (req, res) => {
    if (req.headers.authorization !== `Bearer ${sidecarToken}`) return sendJson(res, 401, { error: 'unauthorized' })
    let next
    try {
      state.lastPairingAt = Date.now()
      next = core.rotatePairing(state)
    } catch (error) {
      return sendJson(res, 500, { ok: false, error: { code: 'internal', message: String(error?.message || error) } })
    }
    // 落盘之后要让旁路重读：它手上那份还是旧码旧票，不推下去等于只换了主进程那一份。
    try { await syncSidecar() } catch { /* 旁路不可达时下次 configure 会带上新值 */ }
    return sendJson(res, 200, { ok: true, data: next })
  } })
  /**
   * 局域网配对校验的**唯一真源**：旁车在解手机配对请求前，向主进程现取当前的配对码 / 票据 / 实例号。
   *
   * 为什么需要：二维码由主进程按它手里的码和票据生成，局域网配对却跑在旁车子进程里。旁车自己
   * 缓存的那份只要和主进程错开（换码换票还没下发到旁车、旁车就地更新 / 重建留了旧代、启动早于
   * 当前状态），手机扫了完全正常的二维码也会被判「票 / 实例号对不上 → 拒绝新设备」，表现就是
   * 「能扫上却配不上」，而且只在旁车落后的那台机器上出现、开发机刷新过就看不出来。让旁车现取，
   * 两边就只有一个源。
   *
   * 身份同 `/internal/approval`：sidecarToken，不走 localOnly（没有本机 socket 可言）。
   */
  registerRoute({ kind: 'exact', path: '/api/relay/internal/pairing', auth: 'anonymous', handler: async (req, res) => {
    if (req.headers.authorization !== `Bearer ${sidecarToken}`) return sendJson(res, 401, { error: 'unauthorized' })
    return sendJson(res, 200, {
      data: {
        pairingCode: String(state.pairingCode || ''),
        pairingTicket: String(state.pairingTicket || ''),
        instanceId: String(state.instanceId || ''),
      },
    })
  } })
  // 控制面状态里额外带上面板页的绝对地址：客户端半边（lib/client.js）那一项现在只是
  // 一个「打开配置页面」的入口，链接必须是绝对的（原因见 panelUrlOf）。地址只在这里
  // 补，不动 createStatusView —— 那份 JSON 手机端也在读，127.0.0.1 的地址对它没意义。
  // 面板的「手机该填哪个地址」：把检测到的网卡地址按**局域网（含 overlay）/ 公网 / IPv6**
  // 分成三份报出来，用户不用自己去 `ipconfig`，界面也能一眼看出该填哪个（引导第三、四页用它）。
  // `lan` 里 Tailscale / WireGuard 的 100.64/10 排在真实 LAN 之后，与 `advertisedCandidates`
  // 同序 —— 面板上看到的顺序就是手机挨个试的顺序。
  //
  // 只给面板看：移动端那份候选契约（二维码里带的 `lanUrls`）新增了 overlay（Tailscale
  // 100.64/10，排在真实 LAN 后），私网/公网取舍仍见 `../relay/lan-network.cjs` 的
  // `advertisedCandidates`。
  //
  // `preferred` 是用户在这两份地址里选中的那条（设置项 `preferredLanAddress`）：界面靠它回显
  // 「现在选的是这条」。选中的地址要真生效在二维码与 `/connection-info` 里，不在这一条上。
  // `ipv6` 是 2026-10 加的第三份：它**不参与** `preferred`，只用来显示「这台机器在公网
  // IPv6 上是哪个地址」—— 真机验证时人要拿这个地址去拨，没有它就只能敲命令行。
  registerRoute({ kind: 'exact', path: '/api/relay/addresses', auth: 'anonymous', handler: localOnly('GET', async (_req, res) => {
    const port = lanPortInUse()
    const preferred = typeof state.preferredLanAddress === 'string' ? state.preferredLanAddress : ''
    // 「优先局域网地址」只能是网卡地址：混进来的中转地址不回显（见 preferredIsRelayHost）。
    const preferredLan = preferredIsRelayHost(preferred, state) ? '' : preferred
    // `manual` 是用户手填的直连地址（内网穿透域名）：网卡扫不出来，所以单列一格让面板回显与修改。
    const manual = typeof state.manualLanUrl === 'string' ? state.manualLanUrl : ''
    // `manualIpv6` 是同一件事的 IPv6 版：面板回显它，同时把它缀进 `ipv6` 候选最后
    // （只追加、不删网卡候选；排最后的取舍见 lan-network.cjs 的 `withManualIpv6Candidate`）。
    const manualIpv6 = typeof state.manualIpv6Url === 'string' ? state.manualIpv6Url : ''
    // `manualTcp` 是「TCP 直连」目标（`主机:端口`）：面板回显与修改它，手机拿它当裸 TCP 目标。
    const manualTcp = typeof state.manualTcpUrl === 'string' ? state.manualTcpUrl : ''
    // `manualIpv4` 是公网 IPv4（只认 IPv4 字面量）：单列一格供面板回显，并缀进公网候选最后。
    const manualIpv4 = typeof state.manualIpv4Url === 'string' ? state.manualIpv4Url : ''
    sendJson(res, 200, {
      ok: true,
      port,
      preferred: preferredLan,
      manual,
      manualIpv6,
      manualIpv4,
      manualTcp,
      localFrpcPath: typeof state.localFrpcPath === 'string' ? state.localFrpcPath : '',
      localCloudflaredPath: typeof state.localCloudflaredPath === 'string' ? state.localCloudflaredPath : '',
      lan: [...lanCandidates(port), ...overlayCandidates(port)],
      public: withManualIpv4Candidate(publicCandidates(port), manualIpv4),
      ipv6: withManualIpv6Candidate(ipv6Candidates(port), manualIpv6),
    })
  }) })
  // 面板 IPv4 那一栏的自动候选：本机公网地址不在网卡清单里（NAT 后面），只能去外网回显服务问。
  // 只给面板看，不进二维码 / 移动端候选 —— 那份取舍仍归 `advertisedCandidates`。
  // 结果在进程内缓存（成功 5 分钟、失败 60 秒），面板反复开页不会每次都重新打四个外网。
  registerRoute({ kind: 'exact', path: '/api/relay/public-ip', auth: 'anonymous', handler: localOnly('GET', async (_req, res) => {
    const result = await detectPublicIpv4()
    sendJson(res, 200, { ok: true, ...result })
  }) })
  /**
   * 中转候选的测速（`POST /api/relay/probe-relays`，body `{ urls: string[] }`）。
   *
   * 必须由宿主代测：引导页在浏览器里，直连那些域名会被 CORS 挡住，读到的是浏览器拦截而不是
   * 真实耗时。判定与 APP 拨中转同一套判据：`/healthz` 回 2xx 且 `/api/mobile/v1/health`
   * 回的 `ok` 为真、`service` 是 `dsh-mobile-relay`——只看 `/healthz` 的话任何静态站都会被
   * 当成可用中转，跟跳转更会把反代跳过去的页面算成通。超时照实报 null。
   */
  registerRoute({ kind: 'exact', path: '/api/relay/probe-relays', auth: 'anonymous', handler: localOnly('POST', async (req, res) => {
    const body = await readJson(req)
    const list = Array.isArray(body?.urls) ? body.urls : []
    // 只认 http(s)，别让前端一句糊话把宿主变成任意地址探测工具；并发上限 8 条。
    const targets = list
      .filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u.trim()))
      .slice(0, 8)
      .map((u) => u.trim().replace(/\/+$/, ''))
    const results = await Promise.all(targets.map(async (url) => {
      const started = Date.now()
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), RELAY_PROBE_TIMEOUT_MS)
      try {
        const response = await fetch(`${url}/healthz`, { signal: controller.signal, redirect: 'manual' })
        // 读完响应体再停表：只等到响应头会把「连得上但发不出东西」算成很快。
        const text = await response.text().catch(() => '')
        if (!response.ok) return { url, ms: null }
        // **只认运维意义上「这一台确实是中转」**：`/healthz` 回 200 的站点满互联网都是，
        // 光看它等于把随便一个域名也当可用中转。
        // 中转自己那条地址体检 `/api/mobile/v1/health` 会带回 `ok` 与 `service`；跟跳会把
        // 反代跳过去的页面当成中转，手机那侧一律不跟跳，这里也别跟。
        const who = await fetch(`${url}/api/mobile/v1/health`, { signal: controller.signal, redirect: 'manual' })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null)
        const elapsed = Date.now() - started
        // 手机拨中转要求回包 ok 为真且服务名对得上，面板照同一条判据，别再给假绿灯。
        if (who && who.ok === true && who.service === 'dsh-mobile-relay') return { url, ms: elapsed, service: 'dsh-mobile-relay', version: who.version }
        // 直连地址打回的是**宿主自己**：回 `service=dsh-mobile-plugin` + `instanceId`。带上实例号，
        // 面板据此确认「这个地址绕回来就是本机」（回环检测），而不是别的机器或别的服务。
        if (who && who.ok === true && who.service === 'dsh-mobile-plugin') return { url, ms: elapsed, service: 'dsh-mobile-plugin', instanceId: who.instanceId || '', apiVersion: who.apiVersion }
        return { url, ms: null }
      } catch {
        return { url, ms: null }
      } finally {
        clearTimeout(timer)
      }
    }))
    sendJson(res, 200, { ok: true, results })
  }) })
  /**
   * 直连地址的回环体检（`POST /api/relay/probe-direct`，body `{ url }`）。
   *
   * 直连地址打回的就是这台宿主自己，没有中转那套 `/healthz`；这里直接问它的
   * `/api/mobile/v1/health`，把 `service` 与 `instanceId` 带回来，面板据此确认「绕回来
   * 就是本机」。宿主代测是为了绕开浏览器 CORS，只认 http(s)、只发一次 GET。
   */
  registerRoute({ kind: 'exact', path: '/api/relay/probe-direct', auth: 'anonymous', handler: localOnly('POST', async (req, res) => {
    const body = await readJson(req)
    const raw = typeof body?.url === 'string' ? body.url.trim().replace(/\/+$/, '') : ''
    // 两种目标：`http(s)://...` 域名/地址直接 fetch；`主机:端口` 走裸 TCP 再手发一次健康请求
    // （TCP 直连没有 TLS，手机也是裸 TCP 拨）。两条都验「service=dsh-mobile-plugin 且 instanceId
    // 与本机一致」，也就是回环命中本机插件才算通。
    if (/^https?:\/\//i.test(raw)) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), RELAY_PROBE_TIMEOUT_MS)
      const started = Date.now()
      try {
        const who = await fetch(`${raw}/api/mobile/v1/health`, { signal: controller.signal, redirect: 'follow' })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null)
        if (!who || typeof who !== 'object') return sendJson(res, 200, { ok: true, ms: null })
        return sendJson(res, 200, {
          ok: true,
          ms: Date.now() - started,
          service: typeof who.service === 'string' ? who.service : '',
          instanceId: typeof who.instanceId === 'string' ? who.instanceId : '',
          apiVersion: who.apiVersion,
        })
      } catch {
        return sendJson(res, 200, { ok: true, ms: null })
      } finally {
        clearTimeout(timer)
      }
    }
    const target = /^(\[[^\]]+\]|[^:/\s]+):(\d{1,5})$/.exec(raw)
    if (!target) return sendJson(res, 200, { ok: true, ms: null })
    const host = target[1].replace(/^\[|\]$/g, '')
    const port = Number(target[2])
    const started = Date.now()
    const who = await probeTcpHealth(host, port, RELAY_PROBE_TIMEOUT_MS)
    if (!who || typeof who !== 'object') return sendJson(res, 200, { ok: true, ms: null })
    sendJson(res, 200, {
      ok: true,
      ms: Date.now() - started,
      service: typeof who.service === 'string' ? who.service : '',
      instanceId: typeof who.instanceId === 'string' ? who.instanceId : '',
      apiVersion: who.apiVersion,
    })
  }) })
  /**
   * 配了几台手机、最近一次连线是什么时候。
   *
   * 侧边栏那颗图标的悬停标题要说「几台设备、多久没连过」，而它只读得动这一条本机状态
   * （跟 `panelUrl` / `panelScope` 同一条路由）。契约与 `/devices` 完全一致：同一把
   * `deviceId` 键、只数活着的记录 —— 两边数出不一样的台数比不显示更糟。
   *
   * `lastSeenAt` 取所有活记录里的最大值，`0` 表示从没连过。没有凭据库（老宿主 / 单挂
   * impl 的测试）时回 `null`，标题那边就当「不知道」，不编一个 0。
   */
  const deviceSummary = () => {
    if (!credentials || typeof credentials.listDevicesWithHistory !== 'function') return null
    try {
      const { devices } = credentials.listDevicesWithHistory(state.instanceId)
      const list = Array.isArray(devices) ? devices : []
      let lastSeenAt = 0
      for (const row of list) {
        const seenAt = Number(row && row.lastSeenAt) || 0
        if (seenAt > lastSeenAt) lastSeenAt = seenAt
      }
      return { count: list.length, lastSeenAt }
    } catch {
      return null
    }
  }
  /**
   * 外壳是不是「盘上那份跟跑着的不一样」——是就说明这次更新也改了外壳，要重启 DSH 才生效。
   * 侧栏那颗图标据此把入口换成「需要重启」的提醒。取不到运行时（无头部署、直接挂载那一版）
   * 一律按「没改」处理，绝不因为量不到就报个假的重启。
   */
  const shellChangedNow = () => {
    try {
      const runtime = typeof getPluginRuntime === 'function' ? getPluginRuntime() : null
      return Boolean(runtime && typeof runtime.status === 'function' && runtime.status().shellChanged)
    } catch {
      return false
    }
  }
  /**
   * 第一次把插件装进正在跑的 DSH、还没完整重启过：桌面端侧栏与面板据此显示「需要重启」，
   * 别让用户点进半成品（桌面那半外壳资源还没就位）。取不到运行时一律当「不是」，不报假重启。
   */
  const firstInstallPendingRestartNow = () => {
    try {
      const runtime = typeof getPluginRuntime === 'function' ? getPluginRuntime() : null
      return Boolean(runtime && typeof runtime.status === 'function' && runtime.status().firstInstallPendingRestart)
    } catch {
      return false
    }
  }
  /**
   * 状态接口逐路取值：一路抛错不该把整页拖成空正文的 400。
   *
   * 宿主 web 服务器对 handler 抛错只回一个没有正文的 400，现场看不到哪一路坏、也看不到堆栈。
   * 这里每路单独取：坏的那路回空值、在 `statusErrors` 里点名，异常连堆栈写宿主日志，其余照常回。
   * 取值器本身不放宽 —— 坏的那路仍然如实报未取到，只是不再拖垮整页。
   */
  const readStatusSafely = (req) => {
    const fields = {}
    const errors = []
    const take = (key, read, fallback = null) => {
      try {
        const value = read()
        return value === undefined ? fallback : value
      } catch (error) {
        errors.push({ field: key, message: String(error && error.message ? error.message : error) })
        process.stderr.write(`[dsh-mobile-plugin] /api/relay/status ${key} 取值失败：${(error && error.stack) || error}\n`)
        return fallback
      }
    }
    const spread = (key, read) => Object.assign(fields, take(key, read, {}))
    spread('status', status)
    fields.panelRevision = take('panelRevision', panelRevision, 0)
    fields.shellChanged = take('shellChanged', shellChangedNow, false)
    fields.firstInstallPendingRestart = take('firstInstallPendingRestart', firstInstallPendingRestartNow, false)
    fields.tailcat = take('tailcat', () => deps.tailcat && typeof deps.tailcat.status === 'function' ? deps.tailcat.status() : null)
    fields.frp = take('frp', () => deps.frp && typeof deps.frp.status === 'function' ? deps.frp.status() : null)
    fields.cloudflare = take('cloudflare', () => deps.cloudflare && typeof deps.cloudflare.status === 'function' ? deps.cloudflare.status() : null)
    fields.cloudflareNamed = take('cloudflareNamed', () => deps.cloudflareNamed && typeof deps.cloudflareNamed.status === 'function' ? deps.cloudflareNamed.status() : null)
    fields.zeroNews = take('zeroNews', () => deps.zeroNews && typeof deps.zeroNews.status === 'function' ? deps.zeroNews.status() : null)
    fields.panelUrl = take('panelUrl', () => panelUrlOf(req), '')
    fields.panelScope = take('panelScope', () => panelScopeOf(req), 'public')
    fields.devices = take('devices', deviceSummary)
    spread('mobileActivity', mobileActivity)
    fields.selfCheck = take('selfCheck', () => selfCheck.snapshot())
    return errors.length ? { ...fields, statusErrors: errors } : fields
  }
  registerRoute({ kind: 'exact', path: '/api/relay/status', auth: 'anonymous', handler: localOnly('GET', async (req, res) => sendJson(res, 200, readStatusSafely(req))) })
  // 面板流速图的数据源：累计值 + 最近每秒快照序列（只读本机内存，重启进程即清零）。
  registerRoute({ kind: 'exact', path: '/api/relay/traffic', auth: 'anonymous', handler: localOnly('GET', async (_req, res) => sendJson(res, 200, { ...traffic.snapshot(), samples: traffic.series() })) })

  // ── 手机直连隧道（Tailcat）：面板查看与管理 ────────────────────────────────
  //
  // 状态那一格已经跟着 `/api/relay/status` 一起回了（`tailcat`），这里再补两条**动作**：
  // 一是这整条通道的总开关，二是把某台手机从白名单里摘掉。两道都直接转给宿主侧的
  // tailcat 会话（`lib/tailcat/session.cjs`），面板不碰 tailcat 的任何细节。
  //
  // 为什么白名单是「节点公钥」而不是设备 id：隧道那一层只认 WireGuard 公钥，和移动端
  // 凭据是两套东西 —— 吊销设备凭据并不会把它从隧道白名单里摘掉（见 A3-86）。所以这里
  // 单独给一个出口，否则「踢一台手机」在隧道这一层无法完成。
  // 点对点隧道只有格里要说的事：这条通道起没起、打通了没有、走的是谁。
  // 助手默认关、用户显式开启才启动（与直连隧道同一口径）；走不走这条通道仍由手机侧档位
  // （`channelMode`）决定 —— 这里只管本机这半边准不准它起来。
  registerRoute({ kind: 'exact', path: '/api/relay/p2p', auth: 'anonymous', handler: localOnly('GET', async (_req, res) => {
    const state = deps.p2p && typeof deps.p2p.status === 'function' ? deps.p2p.status() : null
    sendJson(res, 200, { ok: true, status: state })
  }) })
  registerRoute({ kind: 'exact', path: '/api/relay/p2p/enabled', auth: 'anonymous', handler: localOnly('POST', async (req, res) => {
    const body = await readJson(req)
    if (deps.p2p && typeof deps.p2p.setEnabled === 'function') {
      deps.p2p.setEnabled(Boolean(body && body.enabled))
    }
    const state = deps.p2p && typeof deps.p2p.status === 'function' ? deps.p2p.status() : null
    sendJson(res, 200, { ok: true, status: state })
  }) })

  // ── FRP 直连：导入配置 → 落盘并拉起本地 frpc ───────────────────────────────
  //
  // 面板把用户粘贴的 frpc 配置原样送上来，这里交给进程管理器：它会把 `localPort` 对齐到插件
  // 此刻真实监听的端口，再起 `frpc -c 配置`。这样「TCP 直连地址」后面才真的有个隧道在转发，
  // 而不是只填了个地址、什么都没跑。运行状态随 `/api/relay/status` 的 `frp` 一起回给面板。
  // 面板与同机 agent 共用同一份 FRP 动作：agent 只是换一条宿主层匿名的入口，处理逻辑一字不差。
  const frpConfigAction = async (_req, res) => {
    if (!deps.frp) {
      return sendJson(res, 503, { ok: false, error: { code: 'frp-unavailable', message: '这台宿主没有接入 frpc 运行能力' } })
    }
    let config = ''
    if (typeof deps.frp.readConfig === 'function') {
      config = deps.frp.readConfig() || ''
    } else if (deps.frp._paths) {
      // 运行中的实例可能是旧外壳（进程启动时缓存、换不掉）：直接读它暴露的落盘路径，
      // 免得「查看 FRP 配置」要等一次 DSH 重启才可用。
      for (const file of [deps.frp._paths.jsonConfig, deps.frp._paths.config]) {
        try { config = fs.readFileSync(file, 'utf8'); break } catch { /* 换下一个 */ }
      }
    }
    sendJson(res, 200, { ok: true, config })
  }
  const frpImportAction = async (req, res) => {
    const body = await readJson(req)
    const config = body && typeof body.config === 'string' ? body.config : ''
    if (!config.trim()) return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '缺少 frpc 配置' } })
    if (!deps.frp || typeof deps.frp.start !== 'function') {
      return sendJson(res, 503, { ok: false, error: { code: 'frp-unavailable', message: '这台宿主没有接入 frpc 运行能力' } })
    }
    if (/^\s*\[common\]\s*$/im.test(config) || /^\s*server_addr\s*=/im.test(config)) {
      return sendJson(res, 400, { ok: false, error: { code: 'frp-ini-unsupported', message: '旧 INI 格式不能运行，请让服务商提供 TOML 或 JSON 配置' } })
    }
    try { deps.frp.saveConfig(config) }
    catch (err) { return sendJson(res, 400, { ok: false, error: { code: 'frp-config-invalid', message: err.message || String(err) } }) }
    const started = typeof deps.frp.restart === 'function' ? await deps.frp.restart() : await deps.frp.start()
    // 地址写回由 runner 每代发现统一触发；等待后只回答本次启动仍有效的当前事实。
    const runId = deps.frp.runId
    if (started && started.running && typeof deps.frp.discoverRemoteAddress === 'function') {
      await deps.frp.discoverRemoteAddress(8000).catch(() => '')
    }
    const current = typeof deps.frp.status === 'function' ? deps.frp.status() : started
    const sameRun = deps.frp.runId === runId
    const ok = Boolean(sameRun && current && ((current.running && !current.error) || current.retrying || current.starting))
    sendJson(res, 200, { ok, status: sameRun ? current : { ...current, running: false, remoteAddress: '' } })
  }
  registerRoute({ kind: 'exact', path: '/api/relay/frp/config', handler: localOnly('GET', frpConfigAction) })
  registerRoute({ kind: 'exact', path: '/api/relay/frp/import', handler: localOnly('POST', frpImportAction) })
  registerRoute({ kind: 'exact', path: '/api/relay/frp/stop', handler: localOnly('POST', async (_req, res) => {
    if (!deps.frp || typeof deps.frp.clear !== 'function') {
      return sendJson(res, 503, { ok: false, error: { code: 'frp-unavailable', message: '这台宿主没有接入 frpc 运行能力' } })
    }
    const stopped = await deps.frp.clear()
    // 停掉 frpc 就等于这条线路没了：清掉 `frpUrl`，别让手机继续拨一个已经断掉的地址。
    // 「TCP 直连」是用户自己填的，不归这里管，一个字都不动。
    await settings.update({ frpUrl: '' })
    sendJson(res, 200, { ok: true, status: stopped })
  }) })

  // ── 同机 agent 的本机网络配置口 ───────────────────────────────────────────
  //
  // 宿主的控制面路由默认按 required 处理：面板的同源 fetch 带着登录 Cookie， agent 进程没有
  // 那个 Cookie，裸 curl 会先被宿主网关挡成 401 unauthorized（和 /api/relay/status 匿名、其余
  // 路由需登录的现象一致）。这里给 agent 单独开匿名入口：宿主层 auth:'anonymous'，本机守卫
  // 仍是 localOnly —— 经中转 / 局域网代理代转的请求进不来，method 也钉死。复制 FRP 的 handler
  // 而不是把面板路由一起改成匿名，面板那条的安全档位一点不动。
  //
  // FRP 导入的回包已经带 status（frp.running / remoteAddress）；再读 /api/relay/status 可复核。
  registerRoute({ kind: 'exact', path: '/api/relay/agent/frp', auth: 'anonymous', handler: localOnly('POST', frpImportAction) })
  registerRoute({ kind: 'exact', path: '/api/relay/agent/frp/config', auth: 'anonymous', handler: localOnly('GET', frpConfigAction) })
  // 自托管中继地址与手填直连地址：只收这几格，注册密钥 / 配对策略 / 端口一概不接。地址分栏
  // 判据和面板 /api/relay/config 用同一份，下发也走同一条 syncSidecar，不另写一套。
  const AGENT_NETWORK_FIELDS = [
    'relayUrl', 'relayUrls', 'preferredLanAddress',
    'manualLanUrl', 'manualIpv4Url', 'manualIpv6Url', 'manualTcpUrl',
  ];
  const AGENT_NETWORK_FIELD_SET = new Set(AGENT_NETWORK_FIELDS);
  registerRoute({ kind: 'exact', path: '/api/relay/agent/network', auth: 'anonymous', handler: localOnly('POST', async (req, res) => {
    const body = await readJson(req)
    const unknown = Object.keys(body || {}).filter(key => !AGENT_NETWORK_FIELD_SET.has(key))
    if (unknown.length) {
      return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: `agent 网络配置只接受 ${AGENT_NETWORK_FIELDS.join(' / ')}，收到未知字段：${unknown.join(', ')}` } })
    }
    const patch = {}
    if (typeof body?.relayUrl === 'string') patch.relayUrl = body.relayUrl.trim()
    if (Array.isArray(body?.relayUrls)) {
      patch.relayUrls = body.relayUrls.filter(url => typeof url === 'string' && url.length <= 500).map(url => url.trim())
    }
    if (typeof body?.preferredLanAddress === 'string' && body.preferredLanAddress.length <= 64) {
      patch.preferredLanAddress = body.preferredLanAddress.trim()
    }
    for (const field of ['manualLanUrl', 'manualIpv4Url', 'manualIpv6Url', 'manualTcpUrl']) {
      if (typeof body?.[field] === 'string' && body[field].length <= 200) {
        patch[field] = field === 'manualTcpUrl' ? body[field].trim() : body[field].trim().replace(/\/+$/, '')
      }
    }
    if (!Object.keys(patch).length) {
      return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '没有可更新的网络配置' } })
    }
    const slotPort = typeof lanPortInUse === 'function' ? lanPortInUse() : state.lanPort
    // 同一发里也可能改中转地址：分栏校验要拿这一发落地后的值比对，否则新的中转地址
    // 被同时填进手填直连那一格时，旧状态里没有它，校验会放过一条永远不生效的配置。
    const problem = addressSlotProblem(patch, { ...state, ...patch }, slotPort)
    if (problem) return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: problem } })
    await settings.update(patch)
    try { await syncSidecar() }
    catch (error) { return sendJson(res, 502, { ok: false, error: { code: 'apply-failed', message: String(error?.message || error) } }) }
    sendJson(res, 200, { ok: true, ...status() })
  }) })

  // ── Cloudflare 兜底隧道：面板开关 → 启停本地 cloudflared 快速隧道 ─────────────
  //
  // 和 FRP 直连同一类「动作」：状态那一格随 `/api/relay/status` 的 `cloudflare` 一起回给
  // 面板，这里只补启停两条。快速隧道进程的装配、地址写回与停用后恢复原地址都在
  // `lib/cloudflared`（wiring / runner），面板不碰它们的细节。
  registerRoute({ kind: 'exact', path: '/api/cloudflare/start', auth: 'anonymous', handler: localOnly('POST', async (_req, res) => {
    if (!deps.cloudflare || typeof deps.cloudflare.start !== 'function') {
      return sendJson(res, 503, { ok: false, error: { code: 'cloudflare-unavailable', message: '这台宿主没有接入 Cloudflare 隧道能力' } })
    }
    try {
      await deps.cloudflare.start()
      const current = typeof deps.cloudflare.status === 'function' ? deps.cloudflare.status() : null
      sendJson(res, 200, { ok: true, ...(current || {}) })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: { code: 'cloudflare-start-failed', message: err && err.message ? err.message : String(err) } })
    }
  }) })
  registerRoute({ kind: 'exact', path: '/api/cloudflare/stop', auth: 'anonymous', handler: localOnly('POST', async (_req, res) => {
    if (!deps.cloudflare || typeof deps.cloudflare.stop !== 'function') {
      return sendJson(res, 503, { ok: false, error: { code: 'cloudflare-unavailable', message: '这台宿主没有接入 Cloudflare 隧道能力' } })
    }
    try {
      await deps.cloudflare.stop()
      const current = typeof deps.cloudflare.status === 'function' ? deps.cloudflare.status() : null
      sendJson(res, 200, { ok: true, ...(current || {}) })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: { code: 'cloudflare-stop-failed', message: err && err.message ? err.message : String(err) } })
    }
  }) })

  // ── Cloudflare 命名隧道（用户自己账号）：配置 / 连接 / 断开 / 删除 ───────────────
  // 两种模式：mode:'token' 用用户在自己后台建好的隧道（tunnelToken + hostname + localPort），
  // mode:'api' 用 API Token 代建（apiToken + accountId + zoneId + hostname + localPort）。
  // 所有 token 只在这次请求的 body 里经过，落本机 0600 凭据文件，绝不进 status / 日志 / 二维码。
  const namedErr = (res, fallback, err) => sendJson(res, 500, {
    ok: false,
    error: {
      code: (err && err.code && String(err.code).startsWith('CF_')) ? err.code : fallback,
      message: err && err.message ? err.message : String(err),
    },
  })
  registerRoute({ kind: 'exact', path: '/api/cloudflare/named/configure', auth: 'anonymous', handler: localOnly('POST', async (req, res) => {
    if (!deps.cloudflareNamed || typeof deps.cloudflareNamed.configure !== 'function') {
      return sendJson(res, 503, { ok: false, error: { code: 'cloudflare-named-unavailable', message: '这台宿主没有接入 Cloudflare 命名隧道能力' } })
    }
    let body = null
    try { body = await readJson(req) } catch { body = null }
    try {
      const current = await deps.cloudflareNamed.configure(body || {})
      sendJson(res, 200, { ok: true, ...(current || {}) })
    } catch (err) { namedErr(res, 'cloudflare-named-configure-failed', err) }
  }) })
  registerRoute({ kind: 'exact', path: '/api/cloudflare/named/start', auth: 'anonymous', handler: localOnly('POST', async (_req, res) => {
    if (!deps.cloudflareNamed || typeof deps.cloudflareNamed.start !== 'function') {
      return sendJson(res, 503, { ok: false, error: { code: 'cloudflare-named-unavailable', message: '这台宿主没有接入 Cloudflare 命名隧道能力' } })
    }
    try {
      const current = await deps.cloudflareNamed.start()
      sendJson(res, 200, { ok: true, ...(current || {}) })
    } catch (err) { namedErr(res, 'cloudflare-named-start-failed', err) }
  }) })
  registerRoute({ kind: 'exact', path: '/api/cloudflare/named/disconnect', auth: 'anonymous', handler: localOnly('POST', async (_req, res) => {
    if (!deps.cloudflareNamed || typeof deps.cloudflareNamed.disconnect !== 'function') {
      return sendJson(res, 503, { ok: false, error: { code: 'cloudflare-named-unavailable', message: '这台宿主没有接入 Cloudflare 命名隧道能力' } })
    }
    try {
      const current = await deps.cloudflareNamed.disconnect()
      sendJson(res, 200, { ok: true, ...(current || {}) })
    } catch (err) { namedErr(res, 'cloudflare-named-disconnect-failed', err) }
  }) })
  // 删除隧道与 DNS 不可逆：body.confirm 必须是真值，面板要先弹二次确认再调。
  registerRoute({ kind: 'exact', path: '/api/cloudflare/named/remove', auth: 'anonymous', handler: localOnly('POST', async (req, res) => {
    if (!deps.cloudflareNamed || typeof deps.cloudflareNamed.remove !== 'function') {
      return sendJson(res, 503, { ok: false, error: { code: 'cloudflare-named-unavailable', message: '这台宿主没有接入 Cloudflare 命名隧道能力' } })
    }
    let body = null
    try { body = await readJson(req) } catch { body = null }
    if (!body || body.confirm !== true) {
      return sendJson(res, 400, { ok: false, error: { code: 'cloudflare-named-confirm-required', message: '删除会同时移除云端隧道与 DNS 记录，请确认' } })
    }
    try {
      const current = await deps.cloudflareNamed.remove()
      sendJson(res, 200, { ok: true, ...(current || {}) })
    } catch (err) { namedErr(res, 'cloudflare-named-remove-failed', err) }
  }) })

  // ── ZeroNews 线路：面板「保存并连接 / 断开」——自动下载客户端、写 AuthToken、建隧道、拿域名 ──
  // token 由用户在「快速开始」页复制后粘进面板（厂商现行 CLI 用 `authtoken`）；body 里没带就退回
  // 原有的浏览器登录那条路。token 只在这次请求里经过，不落盘、不记日志。
  registerRoute({ kind: 'exact', path: '/api/relay/zeronews/connect', auth: 'anonymous', handler: localOnly('POST', async (req, res) => {
    if (!deps.zeroNews || typeof deps.zeroNews.start !== 'function') {
      return sendJson(res, 503, { ok: false, error: { code: 'zeronews-unavailable', message: '这台宿主没有接入 ZeroNews 线路能力' } })
    }
    let body = null
    try { body = await readJson(req) } catch { body = null }
    const token = body && typeof body.token === 'string' ? body.token.trim().slice(0, 512) : ''
    try {
      const current = await deps.zeroNews.start(token)
      sendJson(res, 200, { ok: true, ...(current || {}) })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: { code: 'zeronews-connect-failed', message: err && err.message ? err.message : String(err) } })
    }
  }) })
  // 第一次接入的第一步：把客户端下载好，再把登录页交给系统浏览器。用户登录、复制 token 之后
  // 由面板带着 token 再来调 connect —— 这里不等登录，也不碰账号。
  registerRoute({ kind: 'exact', path: '/api/relay/zeronews/prepare', auth: 'anonymous', handler: localOnly('POST', async (_req, res) => {
    if (!deps.zeroNews || typeof deps.zeroNews.prepare !== 'function') {
      return sendJson(res, 503, { ok: false, error: { code: 'zeronews-unavailable', message: '这台宿主没有接入 ZeroNews 线路能力' } })
    }
    try {
      const result = await deps.zeroNews.prepare()
      sendJson(res, 200, { ok: true, ...(result || {}) })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: { code: 'zeronews-prepare-failed', message: err && err.message ? err.message : String(err) } })
    }
  }) })
  registerRoute({ kind: 'exact', path: '/api/relay/zeronews/disconnect', auth: 'anonymous', handler: localOnly('POST', async (_req, res) => {
    if (!deps.zeroNews || typeof deps.zeroNews.stop !== 'function') {
      return sendJson(res, 503, { ok: false, error: { code: 'zeronews-unavailable', message: '这台宿主没有接入 ZeroNews 线路能力' } })
    }
    try {
      const current = await deps.zeroNews.stop()
      sendJson(res, 200, { ok: true, ...(current || {}) })
    } catch (err) {
      sendJson(res, 500, { ok: false, error: { code: 'zeronews-disconnect-failed', message: err && err.message ? err.message : String(err) } })
    }
  }) })

  // ── ZeroNews 彻底清理：与「断开」分开的破坏性入口。跑官方 reset 清本机登录 / 配置 / 运行时，
  // 删掉插件缓存的客户端，并把插件那三格状态一次清掉。只按 200 回、用 ok / error 如实说明——
  // 管理员权限不够、reset 没删干净都属于「清理没做完」，不是接口坏。云端记录与隧道不受影响。
  registerRoute({ kind: 'exact', path: '/api/relay/zeronews/purge', auth: 'anonymous', handler: localOnly('POST', async (_req, res) => {
    if (!deps.zeroNews || typeof deps.zeroNews.purge !== 'function') {
      return sendJson(res, 503, { ok: false, error: { code: 'zeronews-unavailable', message: '这台宿主没有接入 ZeroNews 线路能力' } })
    }
    try {
      const result = await deps.zeroNews.purge()
      sendJson(res, 200, { ok: true, ...(result || {}) })
    } catch (err) {
      sendJson(res, 200, { ok: false, error: err && err.message ? err.message : String(err) })
    }
  }) })

  // ── ZeroNews 公网地址读取：面板「直连地址」栏的「从 ZeroNews 读取」按钮 ──────────
  // 只读本机 ZeroNews 客户端已建好的 HTTPS 隧道地址，交给面板填进直连栏。不写配置、不建隧道、
  // 不碰账号——用户自己在 ZeroNews 注册建隧道，插件只帮忙把地址抄过来（见 zeronews/probe.cjs）。
  // 客户端没起 / 超时 / 没有可用隧道都按 200 回，用 ok / urls / error 三格如实说明，别用 HTTP 状态码
  // 把「没装客户端」伪装成「接口坏了」。
  registerRoute({ kind: 'exact', path: '/api/relay/zeronews/endpoints', auth: 'anonymous', handler: localOnly('GET', async (_req, res) => {
    const result = await readZeroNewsEndpoints()
    sendJson(res, 200, result)
  }) })

  // ── ZeroNews 账号快照：面板那块服务商主页的「概览 / 隧道 / 设备」数据 ──────────────
  // 只读：跑本机客户端的 status 与 show 三张清单，归一后交给面板。不建隧道、不碰账号、不写配置。
  // 读失败也按 200 回、用 ok / available / error 三格如实说明，别把「没装客户端」伪装成接口坏了。
  registerRoute({ kind: 'exact', path: '/api/relay/zeronews/account', auth: 'anonymous', handler: localOnly('GET', async (_req, res) => {
    if (!deps.zeroNews || typeof deps.zeroNews.account !== 'function') {
      return sendJson(res, 200, { ok: false, available: false, error: '这台宿主没有接入 ZeroNews 线路能力' })
    }
    try {
      const snapshot = await deps.zeroNews.account()
      sendJson(res, 200, snapshot || { ok: false, available: false, error: '' })
    } catch (err) {
      sendJson(res, 200, { ok: false, available: false, error: err && err.message ? err.message : String(err) })
    }
  }) })

  // ── 节点小宝线路：本机设备端状态、绑定链接、手填线路地址 ──────────────────────
  // 它跟我们接入的其它线路不一样：设备端是以系统服务装进机器的，插件不启动也不管理它的进程，
  // 这里只读它的本地管理口（macOS 2080 / Linux 9118 / Windows 虚拟回环 2080），把「装没装、绑没绑」如实交给面板。
  // 线路地址来自它的云端控制台（账号数据，插件不去碰），由用户抄一次写进 jdxbUrl。
  registerRoute({ kind: 'exact', path: '/api/relay/jdxb/status', handler: localOnly('GET', async (_req, res) => {
    const snapshot = await readJdxbStatus()
    const line = jdxbLineOf(state.jdxbUrl)
    sendJson(res, 200, { ok: true, url: line ? line.url : '', transport: line ? line.transport : '', service: { installed: jdxbInstalledSync() }, ...snapshot })
  }) })
  // 一键安装 / 启动：macOS 下载官方设备端装成系统服务；Windows / Linux 跑官方一键安装脚本。
  // 会弹一次系统授权框（macOS 的 Touch ID / 密码、Windows 的 UAC、Linux 的 polkit）；授权不归我们管，
  // 但整件事用户只点这一下。
  registerRoute({ kind: 'exact', path: '/api/relay/jdxb/install', handler: localOnly('POST', async (_req, res) => {
    const result = await installJdxb()
    sendJson(res, result.ok ? 200 : 500, { ...result, service: { installed: jdxbInstalledSync() } })
  }) })
  // 没绑时把设备端的绑定链接取出来；已经绑了就不再去要（它那边也不会给）。
  registerRoute({ kind: 'exact', path: '/api/relay/jdxb/bind', handler: localOnly('GET', async (_req, res) => {
    const snapshot = await readJdxbStatus()
    if (snapshot.installed && snapshot.bound) return sendJson(res, 200, { ok: true, url: '', bound: true, error: '' })
    const result = await readJdxbBindUrl({ port: snapshot.port || undefined })
    sendJson(res, 200, { ...result, bound: false })
  }) })
  // 写入那条线路的外网地址；空串 = 撤掉这条线路。只落盘、不通知重配 —— 它不进 sidecar 配置，
  // 下一轮心跳会把线路清单带上（同 ZeroNews 写 zeroNewsUrl 的口径）。
  registerRoute({ kind: 'exact', path: '/api/relay/jdxb/url', handler: localOnly('POST', async (req, res) => {
    const body = await readJson(req)
    const raw = body && typeof body.url === 'string' ? body.url.trim() : ''
    if (!raw) {
      await settings.update({ jdxbUrl: '' }, { notify: false })
      return sendJson(res, 200, { ok: true, url: '', transport: '' })
    }
    const line = jdxbLineOf(raw)
    if (!line) {
      return sendJson(res, 400, { ok: false, error: { code: 'jdxb-bad-url', message: '地址要写成 https://域名（网页服务）或「域名:端口」（TCP 服务）' } })
    }
    await settings.update({ jdxbUrl: line.url }, { notify: false })
    sendJson(res, 200, { ok: true, url: line.url, transport: line.transport })
  }) })
  const tailcatSnapshot = () => {
    const state = deps.tailcat && typeof deps.tailcat.status === 'function' ? deps.tailcat.status() : null
    const allowed = deps.tailcat && typeof deps.tailcat.allowedClients === 'function' ? deps.tailcat.allowedClients() : []
    // 控制面是 localOnly + anonymous 的面板口，不是已鉴权设备通道：`tc…` 地址与私钥绝不透出，
    // 只回状态与非秘密白名单公钥（契约 §4）。老装配 / 假体没有 reverseStatus 时不加这一格。
    const live = deps.tailcat && typeof deps.tailcat.reverseStatus === 'function' ? deps.tailcat.reverseStatus() : null
    const KEY = /^nodekey:[0-9a-f]{64}$/
    const key = typeof live?.clientPublicKey === 'string' ? live.clientPublicKey
      : typeof live?.publicKey === 'string' ? live.publicKey : ''
    const reverse = live && typeof live === 'object' ? {
      enabled: Boolean(live.enabled),
      state: typeof live.state === 'string' ? live.state : 'stopped',
      error: typeof live.error === 'string' ? live.error : '',
      path: typeof live.path === 'string' ? live.path : 'unknown',
      epoch: typeof live.epoch === 'string' ? live.epoch : '',
      clientPublicKey: KEY.test(key) ? key : '',
      allowedClients: Array.isArray(live.allowedClients) ? live.allowedClients.filter(k => KEY.test(k)) : [],
    } : undefined
    return { ok: true, status: state, allowedClients: Array.isArray(allowed) ? allowed : [],
      ...(reverse ? { reverseTailcat: reverse } : {}) }
  }
  registerRoute({ kind: 'exact', path: '/api/relay/tailcat', auth: 'anonymous', handler: localOnly('GET', async (_req, res) => {
    sendJson(res, 200, tailcatSnapshot())
  }) })
  registerRoute({ kind: 'exact', path: '/api/relay/tailcat/enabled', auth: 'anonymous', handler: localOnly('POST', async (req, res) => {
    const body = await readJson(req)
    // 实验性反向连接与正向直连共用这条本机开关口：reverseEnabled 为显式布尔才动反向档，
    // 老面板只传 enabled 时行为完全不变。两格同时给也各自生效，互不覆盖。
    const hasReverse = body && typeof body.reverseEnabled === 'boolean'
    const hasForward = body && typeof body.enabled === 'boolean'
    if (hasReverse && deps.tailcat && typeof deps.tailcat.setReverseEnabled === 'function') {
      deps.tailcat.setReverseEnabled(body.reverseEnabled)
    }
    if (hasForward && deps.tailcat && typeof deps.tailcat.setEnabled === 'function') {
      deps.tailcat.setEnabled(body.enabled)
    }
    sendJson(res, 200, tailcatSnapshot())
  }) })
  registerRoute({ kind: 'exact', path: '/api/relay/tailcat/revoke', auth: 'anonymous', handler: localOnly('POST', async (req, res) => {
    const body = await readJson(req)
    const client = body && typeof body.client === 'string' ? body.client.trim() : ''
    if (!client) return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '缺少 client' } })
    const current = deps.tailcat && typeof deps.tailcat.allowedClients === 'function' ? deps.tailcat.allowedClients() : []
    const next = (Array.isArray(current) ? current : []).filter((key) => key !== client)
    if (deps.tailcat && typeof deps.tailcat.setAllowed === 'function') {
      deps.tailcat.setAllowed(next)
    }
    // MVP 一台手机：白名单清空即吊销那台设备的反向授权，整链收尾并轮换密钥。
    if (next.length === 0 && deps.tailcat && typeof deps.tailcat.setReverseEnabled === 'function') {
      deps.tailcat.setReverseEnabled(false)
    }
    sendJson(res, 200, tailcatSnapshot())
  }) })
  // 面板页本体：设置界面从客户端半边搬到这里，浏览器（或桌面端里的「打开配置页面」）
  // 直接打开它。三条地址吐的是同一份 HTML，分流在 React 侧（见 React/src/Root.tsx）：
  //   /api/relay/panel            看宿主记的「配没配过」，自己决定先走引导还是直接进主页
  //   /api/relay/panel/setup      强制走引导（想再看一遍流程时用）
  //   /api/relay/panel/settings   强制进主页（演示 / 排查时跳过引导）
  //   /api/relay/panel/console    强制进控制台那一窗（桌面端那颗手机图标的第一屏，见 React/src/Console.tsx）
  //   /api/relay/panel/remote     强制进远程电脑独立页（桌面侧边栏那颗电脑图标点开的那一窗，见 React/src/Remote.tsx）
  //   /api/relay/panel/setup-network 强制进一键搭建网络页（右下角悬浮入口点开的那一页）
  // 整页 HTML 不需要 token，但这几条仍然走 localOnly —— 它读的是本机运维界面，
  // 而局域网与中转那两条链路本来就不该看到它（它们带 dsh_pair/dsh_lan 凭据，会被挡掉）。
  const servePanel = (req, res) => {
    const html = panelHtml();
    // 校验符按「这一份产物」算一次就够（1.4MB 的 sha1 约 0.5ms）：拿 mtime 当身份，
    // 与上面那份缓存同一口径 —— 文件被换掉才重算，不是每个请求都白算一遍。
    if (html) {
      if (panelEtag.mtime !== panelCache.mtime || panelEtag.file !== PANEL_FILE) {
        panelEtag = { file: PANEL_FILE, mtime: panelCache.mtime, value: htmlEtag(html) };
      }
      return sendHtml(res, 200, html, req, panelEtag.value);
    }
    // 读不到就别只说「还没构建」：装进来的包几乎从不是这个原因，而是「装完没重启」或
    // 「装了老版本」（见 panelDiagnosis 的注释）。原因也写进宿主 stderr —— 页面上的
    // JSON 只有点开那个人看得见，而这类故障通常是在别人的机器上被报出来的。
    const diagnosis = panelDiagnosis();
    process.stderr.write(`[dsh-mobile-plugin] panel unavailable (${diagnosis.reason}) ${PANEL_FILE}: ${diagnosis.message}\n`);
    return sendJson(res, 500, { ok: false, error: { code: 'panel_missing', reason: diagnosis.reason, message: diagnosis.message, path: PANEL_FILE } });
  };
  // 几条面板页与别的控制面路由同一套守卫：只拦经中转 / 局域网代理转发来的请求、钉住 method；
  // 不管页面是从本机、局域网、公网域名还是桌面壳自定义协议打开的，都照常出这一页。
  registerRoute({ kind: 'exact', path: '/api/relay/panel', auth: 'anonymous', handler: localOnly('GET', async (req, res) => servePanel(req, res)) })
  registerRoute({ kind: 'exact', path: '/api/relay/panel/setup', auth: 'anonymous', handler: localOnly('GET', async (req, res) => servePanel(req, res)) })
  registerRoute({ kind: 'exact', path: '/api/relay/panel/settings', auth: 'anonymous', handler: localOnly('GET', async (req, res) => servePanel(req, res)) })
  // 控制台那一窗（点手机图标进来的第一屏）与上面几条吐同一份 HTML，分流同样在 React 侧。
  registerRoute({ kind: 'exact', path: '/api/relay/panel/console', auth: 'anonymous', handler: localOnly('GET', async (req, res) => servePanel(req, res)) })
  // 远程电脑独立页与上面几条吐同一份 HTML，分流在 React 侧（`Root.tsx` 认 `/remote`）。
  registerRoute({ kind: 'exact', path: '/api/relay/panel/remote', auth: 'anonymous', handler: localOnly('GET', async (req, res) => servePanel(req, res)) })
  // 一键搭建网络页与上面几条吐同一份 HTML，分流在 React 侧（`Root.tsx` 认 `/setup-network`）。
  registerRoute({ kind: 'exact', path: '/api/relay/panel/setup-network', auth: 'anonymous', handler: localOnly('GET', async (req, res) => servePanel(req, res)) })
  // 一键搭建全流程修复：短地址 /setup-network 也吐同一份页。dev 的 Vite 靠 SPA fallback 认它，
  // 正式宿主只挂带前缀的 exact 路由，用户贴短地址会 404；补这一条让两种写法都能开页。
  registerRoute({ kind: 'exact', path: '/setup-network', auth: 'anonymous', handler: localOnly('GET', async (req, res) => servePanel(req, res)) })
  // 网络管理页：配好之后再进来的那一页，与一键搭建页同一份 HTML，分流在 React 侧（`Root.tsx` 认 `/network`）。
  registerRoute({ kind: 'exact', path: '/api/relay/panel/network', auth: 'anonymous', handler: localOnly('GET', async (req, res) => servePanel(req, res)) })
  registerRoute({ kind: 'exact', path: '/network', auth: 'anonymous', handler: localOnly('GET', async (req, res) => servePanel(req, res)) })
  // IM 配置页（/api/relay/panel/im）随自研 IM 一起下线，2026-12-06 删除；官方 IM 插件接管。
  // ── 面板全局悬浮 AI 问诊按钮 ────────────────────────────────────────────
  // 两条都只给本机面板用（localOnly、宿主层匿名、不挂移动端 token）：选项读宿主的工作区与模型目录，
  // launch 建会话并带模型发第一句。用默认浏览器直接打开面板页时没有登录 Cookie，这两条必须匿名；
  // 两者都只经宿主 apiProxy，不碰 shell / 任意路径；
  // 失败随 ok:false 的 body 回去，纯函数在 lib/ai-diagnosis.js 里统一收敛错误形状。
  registerRoute({ kind: 'exact', path: '/api/relay/ai-diagnosis/options', auth: 'anonymous', handler: localOnly('GET', async (_req, res) => {
    sendJson(res, 200, await buildAiDiagnosisOptions(ctx))
  }) })
  registerRoute({ kind: 'exact', path: '/api/relay/ai-diagnosis/launch', auth: 'anonymous', handler: localOnly('POST', async (req, res) => {
    let body = {}
    try { body = (await readJson(req)) || {} } catch { body = {} }
    sendJson(res, 200, await launchAiDiagnosis(ctx, body))
  }) })
  // 一键搭建页从系统浏览器直接打开时没有宿主登录态，另挂一条同样只在本机可达的 agent 口。
  registerRoute({ kind: 'exact', path: '/api/relay/agent/ai-options', auth: 'anonymous', handler: localOnly('GET', async (_req, res) => {
    sendJson(res, 200, await buildAiDiagnosisOptions(ctx))
  }) })
  registerRoute({ kind: 'exact', path: '/api/relay/agent/ai-launch', auth: 'anonymous', handler: localOnly('POST', async (req, res) => {
    let body = {}
    try { body = (await readJson(req)) || {} } catch { body = {} }
    sendJson(res, 200, await launchAiDiagnosis(ctx, body))
  }) })
  // 手机端「已读回执」的下发口：客户端半边每 2s GET 一次，拿 sessionId → readAt 水位，
  // 对水位前进过的会话在桌面页面里就地清掉 completionUnread（见 lib/client.js）。
  // 台账由 /api/mobile/v1/session/read 写（lib/mobile/session-send.js）。
  registerRoute({ kind: 'exact', path: '/api/relay/read-receipt', handler: localOnly('GET', async (_req, res) => {
    desktopHalf.noteReadReceiptGet()
    return sendJson(res, 200, { ok: true, receipt: readReceipt.snapshot() })
  }) })
  // 客户端半边的自检上报口。它每 10s 把自己「能不能看见那两个服务」报一次：
  // 宿主只能数出「它没来敲门」，数不出「它为什么没来」，而这条通道是唯一的问法。
  // 只收白名单里的布尔/短字符串/整数（见 lib/desktop-half-stats.cjs 的 noteClientHalf）。
  registerRoute({ kind: 'exact', path: '/api/relay/client-half', handler: localOnly('POST', async (req, res) => {
    let body = {}
    try { body = (await readJson(req)) || {} } catch { body = {} }
    return sendJson(res, 200, { ok: true, client: desktopHalf.noteClientHalf(body) })
  }) })
  // 反方向：桌面端页面里的客户端半边发现某个会话的未读绿点掉了（用户刚在桌面点开），
  // 把它报回宿主，宿主清掉**所有设备**维度上的完成提醒，手机端侧栏随之灭灯。
  // 只清「刚刚掉出去」的那些 id：首帧的全量未读集合不上报，否则会把还没读的也灭掉。
  registerRoute({ kind: 'exact', path: '/api/relay/desktop-read', handler: localOnly('POST', async (req, res) => {
    let body = {}
    try { body = (await readJson(req)) || {} } catch { body = {} }
    const raw = Array.isArray(body.sessionIds) ? body.sessionIds : []
    const ids = []
    for (const item of raw) {
      if (typeof item !== 'string') continue
      const id = item.trim()
      if (!id || id.length > 200 || ids.includes(id)) continue
      ids.push(id)
      if (ids.length >= MAX_DESKTOP_READ_IDS) break
    }
    if (!ids.length) return sendJson(res, 200, { ok: true, cleared: 0 })
    if (!ctx) return sendJson(res, 200, { ok: true, cleared: 0 })
    let advanced = 0
    const at = Date.now()
    for (const id of ids) {
      if (recordSessionRead(ctx, id, at)) advanced += 1
    }
    const cleared = advanced
    desktopHalf.noteDesktopRead({ ids: ids.length, cleared })
    // 作废列表缓存要抬 generation，让镜像推送器重建清单并广播 device/list-changed
    // （见 A3-14）—— 只在**真有东西变了**时才调：已读水位进了下行清单，水位前进同样算
    // 内容变了；但重复上报（客户端半边每 2s 报一批，多数都是旧的）绝不能每次都抬，
    // 否则 App 的会话列表缓存会被永久压住。
    if (advanced > 0) invalidateSessionList(ctx)
    return sendJson(res, 200, { ok: true, cleared })
  }) })
  // The process-level error ledger (see lib/host-guard.cjs). "Stop an unknown
  // error before it kills DSH" is only actionable if the faults are visible, and
  // they cannot ride on /api/relay/status: that one is answered by the sidecar
  // worker, a different process that never sees this one's uncaught errors.
  // Local-only, same as status — the ledger carries stack traces.
  registerRoute({ kind: 'exact', path: '/api/relay/faults', auth: 'anonymous', handler: localOnly('GET', async (_req, res) => {
    const guard = activeGuard()
    if (!guard) return sendJson(res, 200, { ok: true, installed: false, faults: [], stats: null })
    return sendJson(res, 200, { ok: true, installed: true, faults: guard.faults(), stats: guard.stats() })
  }) })
  registerRoute({ kind: 'exact', path: '/api/relay/pairing', auth: 'anonymous', handler: localOnly('GET', async (req, res) => {
    // 二维码包含一次性配对票据，与配置等操作共用外层判断：只拒绝经中转 / 局域网代理转发来的请求。
    if (!state.enabled) {
      sendJson(res, 409, { ok: false, error: '请先启用远程控制并保存配置' })
      return
    }
    await resolveLanPort()
    /**
     * `?relayUrl=` 是**只看不写**的预览：按这个候选地址生成二维码，但一个字都不落盘。
     *
     * 给「自建中转填完就想看到码」用。以前那版是「填完就把地址写进
     * 配置」，等于拿一条还没验过的地址覆盖正在用的设置；现在预览走这里，真写入只在用户
     * 明确按下「连接中转」时发生。
     */
    const query = typeof req.url === 'string' ? new URL(req.url, 'http://local').searchParams : null
    const preview = query ? query.get('relayUrl') : null
    /**
     * `?include=` 是放大弹窗那几类勾选的**预览参数**：relay / lan / direct / ipv6 / tcp / provider / cloudflare
     * 的逗号集合。与上面的 `?relayUrl=` 同一条规矩——只换这一张码的内容，不写配置、不作废票据；
     * 显式全选由 `filterInclude` 原样放过（与没有这个功能时逐字一致），参数缺失则走默认精简
     * `relay,lan`（无地址回退全量，见下方注释）。
     */
    const include = query ? query.get('include') : null
    // 预览那一份要**两格一起换**：只改 `relayUrl` 的话，state 上原来那组 `relayUrls` 会
    // 按「列表优先」把预览地址盖回去，面板上填了新域名却还是旧的那张码。
    const previewUrl = preview && /^https?:\/\/[^\s]+$/i.test(preview.trim())
      ? preview.trim().replace(/\/+$/, '')
      : ''
    // 配对码只带配对入口（中转 / 局域网 / 直连 / IPv6 / TCP / http-tcp 服务商 / Cloudflare）。
    // tailcat 与 p2p 是配对**之后**的数据通道：手机在配对路径上不碰它们，扫码那一刻拨不了。
    // 它们改由配对后的报名 / 会合接口下发，不再往二维码里塞，也不再让它们撑着「有地址」。
    if (!state.enabled) {
      sendJson(res, 409, { ok: false, error: '请先启用远程控制并保存配置' })
      return
    }
    const source = previewUrl ? { ...state, relayUrl: previewUrl, relayUrls: [previewUrl] } : state
    const { payload } = pairingPayload(source, lanPortInUse())
    // 勾选预览：就在这一份 payload 上剔字段，下面验票 / 地址判定 / SVG 全用剔过的那份。
    if (include !== null) pairingPayload.filterInclude(payload, include, source)
    else {
      // 2026-12-31 用户拍板：默认码只带 relay,lan，少塞地址让码点稀一点，相册/屏幕翻拍才认得出。
      // 只勾这两档却一条地址都没有（例如刚配了服务商 / 公网 IPv6 / 手填直连的机器）时回退全量，
      // 既不给空码、也不误伤这些支持的配对方式；显式 ?include= 走上面的分支，语义一字不动。
      pairingPayload.filterInclude(payload, pairingPayload.DEFAULT_PAIRING_INCLUDE, source)
      if (!pairingPayload.pairingHasAddress(payload)) {
        const full = pairingPayload(source, lanPortInUse()).payload
        Object.assign(payload, full)
      }
    }
    // 配了 pairingAllowedUrls 时，服务商 / IPv6 / TCP 等一律剔掉，只留允许的直连地址。
    restrictPairingPayload(payload, source)
    const text = pairingText(payload)
    if (!pairingHasAddress(payload)) {
      // 全新用户只配了 FRP 时，frpc 首次还要下载组件、连上 frps 才报得回公网地址。这几秒里
      // frpUrl 还是空的，码里自然没有这条线路；笼统的「没地址」让人以为配错了。看 runner 现成的
      // status 认这个「配了但地址还没回来」的中间态，别另发探测请求。
      const frpStatus = deps.frp && typeof deps.frp.status === 'function' ? deps.frp.status() : null
      const frpPending = Boolean(frpStatus && frpStatus.configPresent && frpStatus.enabled === true
        && !(typeof state.frpUrl === 'string' && state.frpUrl))
      const error = frpPending
        ? 'FRP 已导入配置，但还没拿到公网地址。到面板 FRP 状态看是还在下载组件、正在连接，还是报错；等状态里显示公网地址后再扫码。'
        : '没有可用的配对入口：先配好局域网（手机在同一个 Wi-Fi）、中转、Cloudflare / 服务商线路，或手填直连地址'
      sendJson(res, 409, { ok: false, error })
      return
    }
    try {
      // 静区按规范给 4 个模块：以前是 2，四个角的白边只有半个模块宽，手机在屏幕反光、
      // 或者从截图里认的时候常常连码的边界都找不到 —— 看上去清清楚楚，就是读不出来。
      //
      // 位图边长按 1024 生成：SVG 本身是矢量、上屏怎么缩放都清楚，但人会把码截屏、存图、
      // 发到相册里再扫，那时候落在手里的是这张位图。面板卡片现在按 360 摆、放大弹窗到 600，
      // 512 的底在放大后就只是勉强够。
      //
      // 纠错等级保持 **M** 不降：卡的容错换来的模块数省得不多（89 vs 81），而屏幕上反光、
      // 手机上隔着一层膜去认的时候，多一档纠错比少几个模块有用。
      const svg = await QRCode.toString(text, {
        type: 'svg',
        errorCorrectionLevel: 'M',
        margin: 4,
        width: 1024,
      })
      if (!state.enabled || payload.instanceId !== state.instanceId || payload.code !== state.pairingCode || payload.ticket !== (state.pairingTicket || '')) {
        sendJson(res, 409, { ok: false, error: '配对状态已更新，请重新获取二维码' })
        return
      }
      sendJson(res, 200, {
        ok: true,
        name: payload.name,
        relayUrl: payload.relayUrl,
        // 完整列表：老面板/老手机不读它，新手机拿它当候选（首项恒等于上面那条）。
        // 二维码里只有一条时不写这一格（省字符），回包这里照旧给一份单元素清单 —— 这一格
        // 的形状自始至终是数组，别让调用方为了「有没有」再分一次叉。
        relayUrls: payload.relayUrls || (payload.relayUrl ? [payload.relayUrl] : []),
        lanUrls: payload.lanUrls,
        pairingCode: payload.code,
        // 二维码里带的局域网地址用的是这个端口：首选端口被占时它与 relay.json 里
        // 的 `lanPort` 不同，不说清楚会让人对着 51887 排查一个根本没在监听的端口。
        lanPort: lanPortInUse(),
        lanPortAdjusted: getLanPortAdjusted(),
        // 配对入口的明细：面板据此把「这张码带哪几条」摆给人看，也用来判断哪一档可用。
        routes: Array.isArray(payload.routes) ? payload.routes : [],
        ipv6Candidates: Array.isArray(payload.ipv6Candidates) ? payload.ipv6Candidates : [],
        directUrl: typeof payload.directUrl === 'string' ? payload.directUrl : '',
        tcpUrl: typeof payload.tcpUrl === 'string' ? payload.tcpUrl : '',
        // tailcat 不再进码；这一格保留 null 让老面板的续码定时器自然停掉。
        tailcat: null,
        // 同一张码的文本一份：桌面端自己的配对窗直接拿它渲染/兜底，不必再拼第二种形状。
        text,
        svg,
      })
    } catch (error) {
      sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  }) })

  /**
   * 配对地址自检：`GET /api/relay/pairing-check`（只读）。
   *
   * 把二维码里会带的每条地址真拨一次，面板据此决定「现在就出码」还是「先把路弄通」。
   * 口径写在 `../relay/pairing-check.cjs` 的文件头：拨自己的那几条只算「本机回环可达」，
   * 不能当成手机连得上。这里**不打开 Tailcat 窗口**——那要现起一个节点，自检不该有这种代价，
   * 所以那条与点对点只标「未检查」。
   */
  registerRoute({ kind: 'exact', path: '/api/relay/pairing-check', auth: 'anonymous', handler: localOnly('GET', async (req, res) => {
    try {
      const result = await pairingCheck(state, { lanPort: lanPortInUse() })
      sendJson(res, 200, result)
    } catch (error) {
      sendJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  }) })

  registerRoute({ kind: 'exact', path: '/api/relay/toggle', auth: 'anonymous', handler: localOnly('POST', async (req, res) => {
    const body = await readJson(req)
    await settings.update({ enabled: Boolean(body && body.enabled) })
    // 等同步真正落地再回状态，否则返回的是重启前的旧快照。
    // 下发失败不能吞：状态里的 enabled 读的是内存真值，跟旁车实际在跑什么无关。
    // 与 /api/relay/config 同口径，把失败如实带回去，面板才不会报「已生效」。
    let applyError = null
    try { await syncSidecar() } catch (error) { applyError = String(error?.message || error) }
    sendJson(res, 200, { ...status(), ...(applyError ? { applyError } : {}) })
  }) })
  registerRoute({ kind: 'exact', path: '/api/relay/regenerate', auth: 'anonymous', handler: localOnly('POST', async (_req, res) => {
    // 换码的同时必须换票据（`core.rotatePairing` 一次换两格）：只换码不换票据，截图里那张
    // 二维码的票据还能再配一台；只换票据不换码，旧码在旧形状那条路上还能用。
    core.rotatePairing(state)
    core.saveState(state)
    await syncSidecar().catch(() => undefined)
    sendJson(res, 200, status())
  }) })
  // 「首次接入引导已经走完」的标记。落盘（saveState 把整个 state 写进 relay.json），
  // 所以换浏览器、换端口、重启宿主都还在；面板据此决定打开时先走引导还是直接进主页。
  // 刻意不碰 sidecar、也不进 RemoteControlSettingsSchema：它不是一项远程控制配置，
  // 改它不该触发一次重配（那条链上每加一个字段都要同步改三处，见 core.js 的注释）。
  registerRoute({ kind: 'exact', path: '/api/relay/onboarded', handler: localOnly('POST', async (_req, res) => {
    state.onboarded = true
    core.saveState(state)
    sendJson(res, 200, status())
  }) })
  /**
   * 已绑定的设备列表（§3.4）。
   *
   * 只回「面板画一行需要的东西」，**不回 `hash` / `hostToken`** —— 那些是凭据材料。与二维码那条
   * 同一规矩：都在 `WEB_ACCESS_ROUTES` 清单里，不按来源拦；二维码多一层考虑，见 `/api/relay/pairing`。
   *
   * `serverNow` 给面板算「几分钟前」：手机与宿主时钟可能差得多，面板只要同一台机器的基准。
   * `?history=1` 走同一个 handler 换内容，不另开路径——多开一条要让白名单与路由清单两处跟着动。
   * `revokedCount` 与 `devices` 同一次内存扫描，不额外查也不缓存（缓存会让刚解绑的那台迟到）。
   */
  registerRoute({ kind: 'exact', path: '/api/relay/devices', auth: 'anonymous', handler: localOnly('GET', async (req, res) => {
    const url = new URL(String(req?.url || '/api/relay/devices'), 'http://localhost')
    if (url.searchParams.get('history') === '1') {
      return sendJson(res, 200, {
        ok: true,
        serverNow: Date.now(),
        devices: credentials.listHistory(state.instanceId),
      })
    }
    // 两份一起取：这一发既要活动清单又要点历史条数，分两次调就是把同一份记录扫两遍。
    // 历史分支不这么取，它不需要活动那张表。
    const { devices, history } = credentials.listDevicesWithHistory(state.instanceId)
    return sendJson(res, 200, { ok: true, serverNow: Date.now(), devices, revokedCount: history.length })
  }) })

  /**
   * 解除一台设备的绑定（§3.4）。
   *
   * 吊销该 deviceId 下所有仍有效的记录 —— 同一台手机重配过几次就是几条，只吊最新那条
   * 等于旧的还能用。已建立的 SSE 要主动断开：token 换了只保证「下一次请求」被拒，
   * 一条已经开着的流不会自己停。
   *
   * 回包之后再撤总控「这台电脑 → 这台手机」的推送登记：凭据没了、流也断了，但总控还记着
   * 把这些通知发到它。撤销拿落盘状态里的令牌（同移动端那条吊销），失败只留日志，不回滚
   * 已经落地的本地吊销，也不拖慢回执。
   */
  registerRoute({ kind: 'exact', path: '/api/relay/devices/revoke', auth: 'anonymous', handler: localOnly('POST', async (req, res) => {
    const body = await readJson(req)
    const deviceId = body && typeof body.deviceId === 'string' ? body.deviceId.trim() : ''
    if (!deviceId) return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '缺少 deviceId' } })
    const revoked = credentials.revokeDevice(state.instanceId, deviceId)
    // 已建立的流主动收掉：否则被踢的设备还能继续收消息直到它自己重连。
    let closed = 0
    try { closed = typeof dropDeviceStreams === 'function' ? dropDeviceStreams(deviceId, res) : 0 } catch { /* 尽力 */ }
    // 吊销设备只在它是反向属主时停反向通道；不清正向 Tailcat 白名单（那是所有手机共用的一组公钥）。
    if (deps.tailcat && typeof deps.tailcat.revokeReverse === 'function') {
      const live = typeof deps.tailcat.reverseStatus === 'function' ? deps.tailcat.reverseStatus() : null
      // 还没交接（没有属主 deviceId）时吊销任意一台都不该关掉这条实验通道：那台不是属主，
      // 且此时代码里也没有「其它属主」可误伤。与 mobile-api 的保守判法保持一致。
      if (live && live.deviceId && live.deviceId === deviceId) deps.tailcat.revokeReverse()
    }
    // 点对点隧道：清掉这台设备缓存的手机打洞候选并收掉它的隧道（方案 B），
    // 解除授权后不该还能被设备反向拨到这台手机。
    if (deps.p2p && typeof deps.p2p.forgetDevice === 'function') deps.p2p.forgetDevice(deviceId)
    afterResponse(res, () => revokePushedNotifications(deviceId).catch(() => false))
    return sendJson(res, 200, { ok: true, revoked, closed })
  }) })

  registerRoute({ kind: 'exact', path: '/api/relay/devices/history/clear', auth: 'anonymous', handler: localOnly('POST', async (_req, res) => {
    // 清空「已解绑」历史：凭据库只删已结束的记录，活设备与密钥一律不动。本地运维动作，
    // 与 revoke / revoke-all 同一档，进 WEB_ACCESS_ROUTES 保持白名单语义统一。
    const cleared = typeof credentials.clearHistory === 'function' ? credentials.clearHistory(state.instanceId) : 0
    return sendJson(res, 200, { ok: true, cleared })
  }) })

  registerRoute({ kind: 'exact', path: '/api/relay/revoke-all', auth: 'anonymous', handler: localOnly('POST', async (_req, res) => {
    const deviceIds = [...new Set((credentials.listDevices?.(state.instanceId) || []).map(device => device.deviceId).filter(Boolean))]
    // 清除所有授权 = 中转清空本实例全部设备授权 + 本机吊销局域网设备凭据 +
    // 轮换 lanSecret/配对码。三处都要做：只清中转的话，同网设备仍能用旧的
    // `dshc_` 凭据直连宿主，而移动端的「撤销全部授权」正是在要求它们全部失效。
    let revoked = 0
    try {
      const result = await getSidecar().request('/revoke-all', 'POST', undefined, 20_000)
      revoked = Number(result && result.revoked) || 0
    } catch { /* 中转不可达时仍继续吊销本机凭据与密钥 */ }
    const localRevoked = credentials.revokeAllByInstance(state.instanceId)
    state.lanSecret = randomBytes(32).toString('hex')
    // 恢复全部授权也要把二维码那枚票据一起换掉（`core.rotatePairing` 一次换码换票）：
    // 只换 pairingCode 的话，截图里那张旧二维码的票据仍能配出新设备。
    core.rotatePairing(state)
    core.saveState(state)
    await syncSidecar().catch(() => undefined)
    for (const deviceId of deviceIds) dropDeviceStreams(deviceId, res)
    dropAllDeviceStreams(res)
    if (deps.tailcat && typeof deps.tailcat.setAllowed === 'function') deps.tailcat.setAllowed([])
    if (deps.tailcat && typeof deps.tailcat.revokeReverse === 'function') deps.tailcat.revokeReverse()
    if (deps.p2p && typeof deps.p2p.forgetAllPhones === 'function') deps.p2p.forgetAllPhones()
    sendJson(res, 200, { ok: true, revoked: revoked + localRevoked, revokedRelay: revoked, revokedLocal: localRevoked, ...status() })
  }) })
  registerRoute({ kind: 'exact', path: '/api/relay/config', auth: 'anonymous', handler: localOnly('POST', async (req, res) => {
    const body = await readJson(req)
    const patch = {}
    // 中转地址两格：`relayUrl` 走老路（等价于单元素列表），`relayUrls` 走列表；两个一起带
    // 时**以 `relayUrls` 为准**（契约 §接口面）。形状不对的项照这一条路由的老口径就地丢掉，
    // 不连累同一发里的其余字段 —— 真正的清洗（去空串 / 去重 / 非 http(s) 丢弃）在落盘那一步。
    if (typeof body?.relayUrl === 'string') patch.relayUrl = body.relayUrl.trim()
    if (Array.isArray(body?.relayUrls)) {
      patch.relayUrls = body.relayUrls.filter(url => typeof url === 'string' && url.length <= 500).map(url => url.trim())
    }
    if (typeof body?.lanEnabled === 'boolean') patch.lanEnabled = body.lanEnabled
    // QUIC 试点开关：只认布尔值。字符串 'false' / 0 这类坏值当没带，不让界面上明明没拨过的开关
    // 被静默解释成「用户开的」；合法值与 configOf 同一口径（只有显式 true 算开）。
    if (typeof body?.quicPilotEnabled === 'boolean') patch.quicPilotEnabled = body.quicPilotEnabled
    if (typeof body?.lanPortFixed === 'boolean') patch.lanPortFixed = body.lanPortFixed
    if (Number.isInteger(body?.lanPort) && body.lanPort >= 1024 && body.lanPort <= 65535) patch.lanPort = body.lanPort
    // 备用回环入口端口：0 = 让内核分配，非 0 要落在 1024–65535。它是本机线路绕开局域网口时
    // 的落点，填了固定值若被占会自动换号（worker 的 startIngress 已有兜底）；手机配置口不开放。
    if (Number.isInteger(body?.tunnelIngressPort)
      && (body.tunnelIngressPort === 0 || (body.tunnelIngressPort >= 1024 && body.tunnelIngressPort <= 65535))) {
      patch.tunnelIngressPort = body.tunnelIngressPort
    }
    if (typeof body?.name === 'string' && body.name.trim()) patch.name = body.name.trim()
    if (body?.pairingPolicy === 'code' || body?.pairingPolicy === 'deny') patch.pairingPolicy = body.pairingPolicy
    // 出站协议族策略：合法档位与拒绝文案都跟手机端共用一份，非法值整次拒绝（不静默落 auto，
    // 否则面板以为存进去了，下一次打开又变回默认）。错误格式沿用本路由既有的 bad-request。
    if (body?.ipVersionPolicy !== undefined) {
      if (!IP_VERSION_POLICIES.includes(body.ipVersionPolicy)) {
        return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: `ipVersionPolicy 只能是 ${IP_VERSION_POLICIES.join(' / ')}` } })
      }
      patch.ipVersionPolicy = body.ipVersionPolicy
    }
    // 桌面侧边栏那两颗图标的显示开关。非布尔值当没带：'false' / 0 静默解释成隐藏，
    // 用户会以为是自己关的，而界面上再也找不到那颗图标去改回来。
    if (typeof body?.desktopPhoneIcon === 'boolean') patch.desktopPhoneIcon = body.desktopPhoneIcon
    if (typeof body?.desktopComputerIcon === 'boolean') patch.desktopComputerIcon = body.desktopComputerIcon
    // 注册密钥：只接受字符串，过长拒绝；写空串等于关掉（回到"中转开了校验就连不上"）。
    if (typeof body?.registerSecret === 'string' && body.registerSecret.length <= 512) patch.registerSecret = body.registerSecret
    // 激活码（中转控制台限制模式的准入凭证）：同样只接受字符串、过长拒绝，**空串合法 = 清掉**。
    // 这一格只往下发到 sidecar 的隧道握手，任何读接口都不回显它的值（面板只知道填没填）。
    if (typeof body?.license === 'string' && body.license.length <= 200) patch.license = body.license.trim()
    // 手机优先用哪条地址。**空串是合法值**（= 不指定，回到宿主的网卡优先级），所以这里
    // 只挡类型和长度，不像 name 那样要求非空——那是「清掉这次选择」的唯一方式。
    if (typeof body?.preferredLanAddress === 'string' && body.preferredLanAddress.length <= 64) {
      patch.preferredLanAddress = body.preferredLanAddress.trim()
    }
    // 用户手填的直连地址（内网穿透域名 / 公网 IP）。空串合法 = 清掉，理由同上。这里只挡
    // 类型与长度；带不带 http(s):// 由下面共用的 `addressSlotProblem` 判，两条写入口同一份。
    if (typeof body?.manualLanUrl === 'string' && body.manualLanUrl.length <= 200) {
      patch.manualLanUrl = body.manualLanUrl.trim().replace(/\/+$/, '')
    }
    // 用户手填的 IPv6 直连地址（`http://[240e::1]:18787`）。空串合法 = 清掉，口径同上一条。
    if (typeof body?.manualIpv4Url === 'string' && body.manualIpv4Url.length <= 200) {
      patch.manualIpv4Url = body.manualIpv4Url.trim().replace(/\/+$/, '')
    }
    if (typeof body?.manualIpv6Url === 'string' && body.manualIpv6Url.length <= 200) {
      patch.manualIpv6Url = body.manualIpv6Url.trim().replace(/\/+$/, '')
    }
    // 用户手填的「TCP 直连」目标（`主机:端口`）。空串合法 = 清掉，口径同上一条。
    if (typeof body?.manualTcpUrl === 'string' && body.manualTcpUrl.length <= 200) {
      patch.manualTcpUrl = body.manualTcpUrl.trim()
    }
    // 「用本机已有组件」：只存路径字符串，不验文件内容、不替用户找可执行文件。
    // 空串合法 = 清掉指定，恢复原来的自动获取。
    if (typeof body?.localFrpcPath === 'string' && body.localFrpcPath.length <= 500) {
      patch.localFrpcPath = body.localFrpcPath.trim()
    }
    if (typeof body?.localCloudflaredPath === 'string' && body.localCloudflaredPath.length <= 500) {
      patch.localCloudflaredPath = body.localCloudflaredPath.trim()
    }
    // 地址分栏校验走共用那一份：面板前端会核可选项，但 Console 的快捷设置与直接调
    // 这条接口的客户端都绕得开前端。Tailscale / ZeroTier 手填的地址不在检测到的候选里、
    // 直连地址又没带 http(s):// 时，存进去都永远不生效 —— 当场拒掉，并把同一句中文回给面板。
    const slotPort = typeof lanPortInUse === 'function' ? lanPortInUse() : state.lanPort
    const slotProblem = addressSlotProblem(patch, { ...state, ...patch }, slotPort)
    if (slotProblem) {
      return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: slotProblem } })
    }
    // 只改这两颗图标时不必重配服务：settings.update 的默认通知会触发 applyServices →
    // syncSidecar，切一下显示偏好不该重建隧道。混着别的字段（比如同时改地址）照旧通知。
    const iconKeys = ['desktopPhoneIcon', 'desktopComputerIcon'];
    const keys = Object.keys(patch);
    const iconOnly = keys.length > 0 && keys.every(key => iconKeys.includes(key));
    await settings.update(patch, { notify: !iconOnly })
    // 换中转地址时宿主会**先在旧隧道上登记迁移、再重建**（顺序在 worker 的 configure 里，
    // 见 lib/relay/migrate.js）—— 面板与手机走的是同一条下发路径，不需要各自实现一遍。
    // 失败不能再像以前那样 `.catch(() => undefined)` 吞掉：面板上这一发是用户填完地址之后
    // 唯一的反馈，如实报出来才谈得上「改坏了能看见」。
    let applyError = null
    try { await syncSidecar() } catch (error) { applyError = String(error?.message || error) }
    sendJson(res, 200, { ...status(), ...(applyError ? { applyError } : {}) })
  }) })
  // 端口自检：面板上那颗「检查端口」用的。真实地试绑一次，回答「本机现在能不能监听它」，
  // 探针就是局域网代理挑端口用的那一把，所以它给的答案和真正 listen 的结果是同一件事。
  //
  // 只读，不写任何配置：用户点着玩的动作不该改落盘状态（要改端口走上面的 `/config`）。
  // 一个例外必须认出来：同一个端口如果是这台宿主**自己**正在监听的直连端口，
  // `canListen` 当然会失败，但那不是「被别的程序占用」，要单独回 `ours`。
  registerRoute({ kind: 'exact', path: '/api/relay/check-port', handler: localOnly('POST', async (req, res) => {
    const body = await readJson(req)
    const port = Number(body?.port)
    if (!Number.isInteger(port) || port < 1024 || port > 65535) {
      return sendJson(res, 200, { ok: true, port: null, available: false, reason: 'out-of-range' })
    }
    const snapshot = status()
    const listening = snapshot.lan.state === 'listening'
    const currentPort = snapshot.lan.port
    // 宿主自己的网页端口不能当直连端口——那等于把桌面 GUI 挂到手机上（预览那条路由的
    // `protectedPorts` 也排它）。**这一条光靠试绑发现不了**：实测 macOS 上别的进程占着
    // `127.0.0.1:P` 时，`0.0.0.0:P` 照样绑得成功，于是「可用」会是个假答案。
    if (snapshot.localPort === port) {
      return sendJson(res, 200, { ok: true, port, available: false, ours: false, listening, currentPort, reason: 'host-web-port' })
    }
    if (listening && currentPort === port) {
      return sendJson(res, 200, { ok: true, port, available: true, ours: true, listening, currentPort })
    }
    sendJson(res, 200, { ok: true, port, available: await canListen(port, '0.0.0.0'), ours: false, listening, currentPort })
  }) })
  /**
   * 轻量回环实测：只拨本机 health，不跑防火墙，供面板按分钟级节流轮询。
   *
   * 与自检共用同一份回环判据和入口账；直连没在听就报 unknown，不拿“没测到”当“被抢”。
   */
  registerRoute({ kind: 'exact', path: '/api/relay/loopback', auth: 'anonymous', handler: localOnly('GET', async (_req, res) => {
    const snapshot = status() || {}
    const lan = snapshot.lan && typeof snapshot.lan === 'object' ? snapshot.lan : {}
    const port = Number.isInteger(lan.port) && lan.port > 0 ? lan.port : 0
    if (!port || lan.state !== 'listening') {
      return sendJson(res, 200, { ok: true, at: Date.now(), port, state: 'unknown', reason: '直连端口没在听，回环没法实测' })
    }
    let verdict
    try {
      verdict = await probeLoopbackVerdict(port)
    } catch {
      verdict = { state: 'unknown', reason: '回环 health 探测失败，无法判断端口是否被抢占' }
    }
    applyLoopbackVerdict(verdict)
    // 占用进程名只补给人看的那份回包；判据那份原样交给 applyLoopbackVerdict，互不影响。
    const shown = await enrichLoopback(verdict, port)
    return sendJson(res, 200, { ok: true, at: Date.now(), port, ...shown })
  }) })
  /**
   * 连接自检：`GET /api/relay/selfcheck`（只读）。
   *
   * 回答「手机连不上时，这台电脑这一侧断在哪一环」。载荷与五档结论的口径写在
   * `../relay/connection-check.js` 的文件头；防火墙那几格的口径写在
   * `../relay/firewall-probe.js` 的文件头。
   *
   * **只在有人看的时候跑**（面板弹窗打开、或手机上久没来过时的那一次巡检）：
   * 防火墙那条要 fork 进程，跟着面板三秒一轮的状态轮询跑等于每三秒起一个进程。
   */
  registerRoute({ kind: 'exact', path: '/api/relay/selfcheck', auth: 'anonymous', handler: localOnly('GET', async (req, res) => {
    const force = /[?&]force=1\b/.test(String(req?.url || ''))
    const result = await connectionCheck.run({ force })
    applyLoopbackVerdict(result?.listening?.loopback || null)
    // 判据那份已交给 applyLoopbackVerdict；这里只给面板回包补上占用进程名。
    if (result && result.listening && result.listening.loopback) {
      result.listening.loopback = await enrichLoopback(result.listening.loopback, result.listening.port)
    }
    sendJson(res, 200, result)
  }) })
  registerRoute({ kind: 'exact', path: '/api/relay/reconnect', handler: localOnly('POST', async (_req, res) => {
    if (typeof reconnectTunnel !== 'function') return sendJson(res, 503, { ok: false, error: { code: 'unavailable', message: '当前后台服务不支持主动重连' } })
    try {
      await reconnectTunnel()
      sendJson(res, 200, status())
    } catch (error) {
      sendJson(res, 502, { ok: false, error: { code: 'reconnect-failed', message: error instanceof Error ? error.message : String(error) } })
    }
  }) })
  // ── 插件更新 ──
  //
  // 分工：**查归插件自己**（问 npm 注册表，`../update-registry.cjs`）、
  // **装也归插件自己**（在 profile 里跑它自己的包管理器，`../update-install.cjs`），
  // **换代码留给外壳**（`lib/index.js` 的 runtime）。市场不再是这条路上的任何一环。
  //
  // 四条都走 localOnly：`check` 读的是版本情况，另外三条会改盘上的插件（`apply` 直接动
  // profile 的依赖树），全是本机运维动作，不该有局域网 / 中转来的调用者。
  const pluginRuntime = () => {
    try {
      return getPluginRuntime() || null
    } catch {
      return null
    }
  }
  // 对称的一条：市场装 / 手工装进来的版本不走我们自己的安装函数，冷静期清单里就没有它，
  // 于是我们刚发的包会把这台机器上别插件的安装 / 卸载全挡住，报错还点名我们。每次装载
  // 都补登记一次（幂等），把「我自己装的」这件事在盘上补回来。这步是善后，失败只吞不抛。
  try {
    const runtime = pluginRuntime()
    recordInstalledExclusions(typeof runtime?.status === 'function' ? runtime.status()?.profileNodeModules : null)
  } catch { /* 补登记失败不影响控制面路由 */ }
  const runtimeUnavailable = { ok: false, error: { code: 'update_unavailable', message: '这一版没有可换代的外壳（插件是被直接挂载的），装完没法就地生效，所以这里不装：无头部署请 rsync 源码后重启' } }
  registerRoute({ kind: 'exact', path: '/api/relay/update/status', auth: 'anonymous', handler: localOnly('GET', async (_req, res) => {
    const runtime = pluginRuntime()
    if (!runtime) return sendJson(res, 200, { ok: true, data: { available: false, runningVersion: null, installedVersion: null } })
    return sendJson(res, 200, { ok: true, data: { available: true, ...runtime.status() } })
  }) })
  // 「检查更新」：插件自己问 npm 注册表，**不经过市场、也没有经过外壳**。
  //
  // 刻意不要求外壳在场（所以这一条**不是** `runtimeUnavailable`）：查不需要换代能力，
  // 装才需要。从前这条转调 `runtime.check()` → 外壳 → 市场，于是市场没装、太老或者坏了，
  // 「有没有新版」就整个答不出来 —— 一个插件得另一个插件在场才能告诉你自己的版本情况。
  // 盘上版本仍然优先取外壳那份（市场装完立刻变，和运行中版本对照才看得出「要不要换」），
  // 拿不到（无头部署 / 没有外壳的那一版）就退回这一代自己的版本号。
  registerRoute({ kind: 'exact', path: '/api/relay/update/check', auth: 'anonymous', handler: localOnly('POST', async (_req, res) => {
    const runtime = pluginRuntime()
    // 形状必须和上面那条 `update/status` **一模一样**（含 `available`）：
    // 这条只回 `runtime.status()`，面板拿它 `setHost()` 覆盖掉好状态，`available` 变成 undefined，
    // 卡片当场从「宿主模式」掉进取降级那一半 —— 用户看到的现象是「有新版本却没有『立即更新』」。
    const snapshot = runtime ? { available: true, ...runtime.status() } : null
    try {
      // 查也跟装用同一个源：问这台机器上 pnpm 真正在用的注册表（镜像 / 私有源机器上，
      // 写死官方源等于永远查不到）。问不到才退回官方源。
      const registry = await profileRegistry({
        profileNodeModules: typeof snapshot?.profileNodeModules === 'string' ? snapshot.profileNodeModules : null,
        packageManager: profilePackageManager(),
      })
      const update = await checkForUpdate({
        installedVersion: snapshot?.installedVersion ?? snapshot?.version ?? generationVersion(),
        // 「安装来源」也自己看：profile 的依赖声明里写的是什么（npm / file: / link:）。读不到
        // 才退回外壳上次问市场的记忆 —— 这条路上不为它去敲市场。
        source: declaredSource(snapshot?.profileNodeModules ? path.dirname(snapshot.profileNodeModules) : null) ?? snapshot?.marketResult?.source ?? null,
        base: registry ?? undefined,
        force: true,
      })
      return sendJson(res, 200, { ok: true, data: { update, status: snapshot } })
    } catch (error) {
      return sendJson(res, 500, {
        ok: false,
        error: { code: 'update_check_failed', message: String(error?.message || error) },
        data: { update: null, status: snapshot },
      })
    }
  }) })
  // 「更新并立即生效」：**交给外壳去做**（`runtime.apply`）。它在 profile 里跑插件自己的包
  // 装器装新版、装完就地换代，并把这次结果写进它那本 `lastApply` 账 —— 面板「最近一次更新」
  // 与那颗「强制更新」按钮的「上次没装成」判据读的都是这本账。
  //
  // 为什么这条路由不再自己去装：从前它自己调 `installLatestIfNeeded` 再
  // `reload`，判定确实和自动更新是同一套（外壳那条路最后也走盘上那一代的同一个函数），
  // **但结果没人落账** —— 手动（含强制）更新装完，外壳的账一动不动，面板那一行永远停在上一次
  // 自动更新的结果上。判定与记账必须是同一个动作，所以这里只负责传参、把外壳记完账的状态
  // 原样回给面板（`status` 必须是 apply **之后**的快照，拿 apply 之前那份等于没落账）。
  //
  // 只在有外壳时才装（没外壳回 409）：盘上换了版本、运行中的实现换不掉，等于白装。装没装成
  // 一律回 200 + 如实的结果（面板照着 `failure` 说人话）；只有外壳**抛错**才是意料之外，回 500。
  registerRoute({ kind: 'exact', path: '/api/relay/update/apply', handler: localOnly('POST', async (req, res) => {
    const runtime = pluginRuntime()
    if (!runtime || typeof runtime.apply !== 'function') return sendJson(res, 409, runtimeUnavailable)
    let body = {}
    try {
      body = (await readJson(req)) || {}
    } catch {
      body = {}
    }
    const force = body.force === true
    const snapshot = runtime.status()
    const beforeVersion = snapshot.installedVersion ?? snapshot.version ?? generationVersion()
    const beforeOnDisk = snapshot.installedVersion ?? null

    let applied
    try {
      applied = await runtime.apply({ force })
    } catch (error) {
      // 外壳抛错只有两类：装的那步就炸了（网络 / 权限 / 注册表），或者装上了、换代码那步炸了。
      // 必须分开说 —— 后者盘上的版本已经变了，回一句「装上了但没换过来」比笼统报失败有用得多。
      const after = runtime.status()
      const landed = beforeOnDisk !== null && (after.installedVersion ?? null) !== beforeOnDisk
      const failure = landed
        ? { code: 'swap_failed', message: `新版已经装到盘上（${after.installedVersion}），但换代码没成：${String(error?.message || error)}` }
        : { code: 'install_failed', message: String(error?.message || error) }
      return sendJson(res, 500, {
        ok: false,
        error: { code: 'update_apply_failed', message: failure.message },
        data: {
          installed: landed,
          skipped: false,
          state: landed ? 'installed-not-swapped' : 'failed',
          beforeVersion,
          installedVersion: after.installedVersion ?? beforeVersion,
          swapped: false,
          // 更新后绝不重启 DSH（外壳就地换代），这两格只为如实上报。
          restartRequired: false,
          refreshRequired: false,
          failure,
          status: after,
        },
      })
    }

    // `ok` 只有「装上了」与「已经最新、什么都没动」算真；其余（含「有对话在跑」）都是没成。
    const outcome = {
      installed: applied.installed === true,
      skipped: applied.skipped === true,
      state: applied.state ?? (applied.installed || applied.skipped ? 'succeeded' : 'failed'),
      beforeVersion: applied.beforeVersion ?? beforeVersion,
      installedVersion: applied.installedVersion ?? beforeVersion,
      swapped: applied.swapped === true,
      restartRequired: applied.restartRequired === true,
      refreshRequired: applied.refreshRequired === true,
      failure: applied.failure ?? null,
      retryable: applied.retryable === true,
      command: applied.command ?? null,
      check: applied.check ?? null,
      // 外壳自己记完账后的状态（`lastApply` / `appliedAt` 就在这里面）。
      status: applied.status ?? runtime.status(),
    }
    return sendJson(res, 200, { ok: outcome.installed || outcome.skipped, data: outcome })
  }) })
  // 更新日志：把装包模块落在 <DSH_HOME>/logs 的那几行原样读回给面板查看/复制。只读本机文件，
  // 内容已由写入端限长、只记事实；老版本没有这个模块时回空串，面板照常显示「暂无日志」。
  registerRoute({ kind: 'exact', path: '/api/relay/update/log', auth: 'anonymous', handler: localOnly('GET', async (_req, res) => {
    return sendJson(res, 200, { ok: true, data: { text: readUpdateLog(), keepDays: UPDATE_LOG_KEEP_DAYS } });
  }) })
  // 自动更新开关（默认关）。开=外壳每 2 分钟问一次有没有新版，有就自己装并就地切换
  // （轮询住在外壳里，因为「没人看着也要发生」；装与换代用的就是上面这两条同一套实现）。
  registerRoute({ kind: 'exact', path: '/api/relay/update/auto', auth: 'anonymous', handler: localOnly('POST', async (req, res) => {
    const runtime = pluginRuntime()
    if (!runtime) return sendJson(res, 409, runtimeUnavailable)
    let body = {}
    try {
      body = (await readJson(req)) || {}
    } catch {
      body = {}
    }
    if (typeof body.enabled !== 'boolean') return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'enabled 必须是布尔值' } })
    const enabled = runtime.setAutoUpdate(body.enabled)
    return sendJson(res, 200, { ok: true, data: { enabled, status: runtime.status() } })
  }) })


  // 本机调试 OTA：操作设备端插件实现，不经过公网控制面或中转路由。
  registerRoute({ kind: 'exact', path: '/api/relay/update/ota/status', auth: 'anonymous', handler: localOnly('GET', async (_req, res) => {
    const runtime = pluginRuntime()
    if (!runtime || typeof runtime.deviceOta?.status !== 'function') return sendJson(res, 404, { ok: false, error: { code: 'ota_unavailable', message: '当前宿主不支持调试 OTA' } })
    return sendJson(res, 200, { ok: true, data: runtime.deviceOta?.status() })
  }) })
  registerRoute({ kind: 'exact', path: '/api/relay/update/ota/check', auth: 'anonymous', handler: localOnly('POST', async (_req, res) => {
    const runtime = pluginRuntime()
    if (!runtime || typeof runtime.deviceOta?.check !== 'function') return sendJson(res, 404, { ok: false, error: { code: 'ota_unavailable', message: '当前宿主不支持调试 OTA' } })
    try { return sendJson(res, 200, { ok: true, data: { update: await runtime.deviceOta?.check(), status: runtime.deviceOta?.status() } }) }
    catch (error) { return sendJson(res, 500, { ok: false, error: { code: 'ota_check_failed', message: String(error?.message || error) } }) }
  }) })
  registerRoute({ kind: 'exact', path: '/api/relay/update/ota/apply', handler: localOnly('POST', async (_req, res) => {
    const runtime = pluginRuntime()
    if (!runtime || typeof runtime.deviceOta?.apply !== 'function') return sendJson(res, 404, { ok: false, error: { code: 'ota_unavailable', message: '当前宿主不支持调试 OTA' } })
    try {
      const outcome = await runtime.deviceOta?.apply()
      return sendJson(res, 200, { ok: true, data: { ...outcome, status: runtime.deviceOta?.status() } })
    } catch (error) {
      return sendJson(res, 500, { ok: false, error: { code: 'ota_apply_failed', message: String(error?.message || error) } })
    }
  }) })

  // sidecar 自重启：换掉 worker 子进程 + facade 模块，宿主本身不重启。
  // 走 localOnly——和其余控制面一样，这是本机运维动作。
  registerRoute({ kind: 'exact', path: '/api/relay/restart-sidecar', handler: localOnly('POST', async (_req, res) => {
    const result = await restartSidecar()
    sendJson(res, result.ok ? 200 : 500, { ...result, status: status() })
  }) })
  // 开发机专用：就地把**盘上这一份**重新装载一遍，不重启 DSH。
  //
  // 与 `/update/apply` 的分界线：那条是「去 npm 装新版」（新目录 → 新 realpath，天然绕开
  // 全部缓存）；这条是「版本号没变、目录没变，只是文件被改了」。默认那条换代判据看到
  // 「版本身份一致」就直接返回，于是开发时改完代码触发一次，什么都不会发生 —— 现场就是
  // 「我改了、也触发了、还是旧行为」。
  //
  // 刻意做成**本机接口**（localOnly + POST），而不是包一层开关：它能把这台机器上跑着的
  // 插件实现换成盘上任意一份代码，权限面与「改 profile 里的文件」等价，只该给本机运维。
  registerRoute({ kind: 'exact', path: '/api/relay/reload-implementation', auth: 'anonymous', handler: localOnly('POST', async (_req, res) => {
    const runtime = pluginRuntime()
    // 没有外壳（实现被直接挂载）时换不了：如实说清楚，别假装成功。
    if (!runtime || typeof runtime.reread !== 'function') {
      return sendJson(res, 409, runtimeUnavailable)
    }
    try {
      const result = await runtime.reread()
      return sendJson(res, 200, { ok: true, data: { ...result, panelRevision: panelRevision() } })
    } catch (error) {
      // 装载失败时外壳已经按老规矩回滚到上一代了，这里只把原因与回滚后的状态一起交出去。
      return sendJson(res, 500, {
        ok: false,
        error: { code: 'reload_failed', message: String(error?.message || error) },
        data: runtime.status(),
      })
    }
  }) })
  // ── 收件目录（手机分享进来的文件）──
  //
  // 同一份实现在移动端也有两条（`/api/mobile/v1/inbox/{status,clear}`），这里只是把它
  // 开到网页面板上：面板与 App 读同一份扫描结果，两边不各算一套口径。
  //
  // 走 localOnly：清的是本机上那个固定收件目录，属于本机运维动作，和其余控制面一样。
  // 语音面板：provider 列表 / 选默认 / 各家 key / 限额用量。key 只写不读（secret 字段只回
  // 「设没设」），所以这条不提供任何凭据回显面；它只是本机设置页的一张表单。
  // 2026-12-27：面板「语音输入」页读它时被宿主登录网关挡成 401（反馈 8070:23786），补 auth 匿名；
  // 本机守卫仍是 localOnly，只有本机面板能读，key 依旧只写不读。
  registerRoute({ kind: 'exact', path: '/api/relay/voice/config', auth: 'anonymous', handler: localOnly(['GET', 'POST'], (req, res) => voicePanel.handleVoicePanelConfig(ctx, req, res)) })
  registerRoute({ kind: 'exact', path: '/api/relay/inbox/status', handler: localOnly('GET', async (_req, res) => {
    sendJson(res, 200, usageView(await scanInbox()))
  }) })
  // 自动清理开关：默认关。打开后宿主每次启动顺手清一次（见 mobile/inbox-clean.js 的
  // clearInboxOnce）。手动那颗「清理收件文件」不受它管 —— 那个是用户当场按的。
  registerRoute({ kind: 'exact', path: '/api/relay/inbox/auto', handler: localOnly('POST', async (req, res) => {
    let body = {}
    try {
      body = (await readJson(req)) || {}
    } catch {
      body = {}
    }
    if (typeof body.enabled !== 'boolean') return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'enabled 必须是布尔值' } })
    try {
      return sendJson(res, 200, { ok: true, data: { autoClear: setAutoClear(body.enabled) } })
    } catch (error) {
      return sendJson(res, 500, { ok: false, error: { code: 'write-failed', message: String(error?.message || error) } })
    }
  }) })
  registerRoute({ kind: 'exact', path: '/api/relay/inbox/clear', handler: localOnly('POST', async (_req, res) => {
    // 面板上那颗按钮自带二次确认；这里不额外要 `confirm` 字段 —— 移动端那条要求它，
    // 是因为那里没有既有的确认口径，而这一页的确认是界面自己的事。
    const result = await clearInbox()
    sendJson(res, 200, { ok: true, ...result })
  }) })
}

// 路由字符串清单放在注册区之后，避免被按路由源码切片的契约测试误认为是真正的 handler。
// 控制面路由清单：不再参与放行判断，保留用于路由盘点与契约测试。
const WEB_ACCESS_ROUTES = new Set([
  '/api/relay/addresses',
  // 面板 IPv4 栏的自动候选：本机去问一次回显服务，结果缓存，只读。
  '/api/relay/public-ip',
  '/api/relay/probe-relays',
  '/api/relay/probe-direct',
  '/api/relay/status',
  // 面板按分钟级读的轻量回环实测：与状态同一档只读数据，只在本机面板里读。
  '/api/relay/loopback',
  // 面板流速图：只读的上下行累计与每秒快照，跟状态同档、只在本机面板里读。
  '/api/relay/traffic',
  '/api/relay/panel',
  '/api/relay/panel/setup',
  '/api/relay/panel/settings',
  // 控制台那一窗：与上面几条同一张管理面，盘点漏了它就少一条。
  '/api/relay/panel/console',
  // 远程电脑独立页：同一张管理面，盘点漏了它就少一条。
  '/api/relay/panel/remote',
  // 一键搭建网络页：同一张管理面，盘点漏了它就少一条。
  '/api/relay/panel/setup-network',
  // 网络管理页：同一张管理面，盘点漏了它就少一条。
  '/api/relay/panel/network',
  '/setup-network',
  '/network',
  // 面板全局悬浮 AI 问诊：本机取选项 / 建会话发首句，进清单保持路由盘点完整。
  '/api/relay/ai-diagnosis/options',
  '/api/relay/ai-diagnosis/launch',
  '/api/relay/agent/ai-options',
  '/api/relay/agent/ai-launch',
  '/api/relay/faults',
  // 配对二维码含一次性票据：与其它路由一样不按来源拦，只拒绝经中转 / 局域网代理转发来的请求。
  '/api/relay/pairing',
  '/api/relay/feedback',
  // 面板「发送问题」的同源转发端点：与上面那条反馈同档，桌面壳/远程电脑里也要能发。
  '/api/relay/feedback/direct',
  '/api/relay/toggle',
  '/api/relay/regenerate',
  '/api/relay/onboarded',
  '/api/relay/devices',
  '/api/relay/devices/revoke',
  '/api/relay/devices/history/clear',
  // 手机直连隧道（Tailcat）的查看与管理。
  '/api/relay/tailcat',
  '/api/relay/tailcat/enabled',
  '/api/relay/tailcat/revoke',
  // FRP 直连的配置读取与启停：与其它管理动作一样不按来源拦，仍留在清单里保持盘点完整。
  '/api/relay/frp/config',
  '/api/relay/frp/import',
  '/api/relay/frp/stop',
  // 同机 agent 的本机网络配置口：只多三条匿名入口，盘点清单保持完整。
  '/api/relay/agent/frp',
  '/api/relay/agent/frp/config',
  '/api/relay/agent/network',
  // Cloudflare 兜底隧道的启停：与其它管理动作一样不按来源拦，仍留在清单里保持盘点完整。
  '/api/cloudflare/start',
  '/api/cloudflare/stop',
  // Cloudflare 命名隧道：本机管理动作（配置/连接/断开/删除），盘点清单与来源策略与其它管理动作一致。
  '/api/cloudflare/named/configure',
  '/api/cloudflare/named/start',
  '/api/cloudflare/named/disconnect',
  '/api/cloudflare/named/remove',
  // ZeroNews 公网地址读取：localOnly 的本机只读路由，留在清单里保持盘点完整。
  '/api/relay/zeronews/endpoints',
  '/api/relay/zeronews/account',
  '/api/relay/zeronews/prepare',
  // ZeroNews 线路连接 / 断开：与其它管理动作一样不按来源拦，留在清单里保持盘点完整。
  '/api/relay/zeronews/connect',
  '/api/relay/zeronews/disconnect',
  '/api/relay/zeronews/purge',
  // 节点小宝线路：设备端状态 / 绑定链接 / 手填线路地址，都是 localOnly 的本机路由。
  '/api/relay/jdxb/status',
  '/api/relay/jdxb/bind',
  '/api/relay/jdxb/install',
  '/api/relay/jdxb/url',
  // 点对点隧道的现状与启停（没有白名单：能连上的前提就是密钥对得上）。
  '/api/relay/p2p',
  '/api/relay/p2p/enabled',
  '/api/relay/revoke-all',
  '/api/relay/config',
  '/api/relay/check-port',
  '/api/relay/selfcheck',
  '/api/relay/pairing-check',
  '/api/relay/reconnect',
  '/api/relay/update/status',
  '/api/relay/update/check',
  '/api/relay/update/apply',
  '/api/relay/update/auto',
  '/api/relay/update/log',
  '/api/relay/update/ota/status',
  '/api/relay/update/ota/check',
  '/api/relay/update/ota/apply',
  '/api/relay/restart-sidecar',
  // 开发机的「就地重载」：能换掉本机跑着的实现，属于最该只允许本机调的那一类。
  '/api/relay/reload-implementation',
  // 语音面板的 provider 配置口：只是本机设置页的一张表单，跟着网页管理窗口一起开关。
  '/api/relay/voice/config',
  // 收件目录的占用与清理（面板那张「收件文件」卡）。
  '/api/relay/inbox/status',
  '/api/relay/inbox/clear',
  '/api/relay/inbox/auto',
]);


// `panelDiagnosis` 一并导出，只为让 test/panel-artifact.test.cjs 能拿临时目录跑那三条分支：
// 三种「读不到」的文案分别对应「重启 / 升级 / 构建」，它们混起来就是这个 bug 的原样。
// `probeTcpHealth` 同理，给 test/tcp-probe.test.cjs 直接拨一台本地服务验证正文分帧。
module.exports = {
  registerControlPlaneRoutes,
  panelDiagnosis,
  panelUrlOf,
  panelScopeOf,
  probeTcpHealth,
  probeLoopbackVerdict,
  WEB_ACCESS_ROUTES,
};
