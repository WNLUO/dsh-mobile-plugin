// 2026-12-30：反馈 9519:28042 —— cloudflared 2026.11.0 的 CONNECTIVITY PRE-CHECKS 把 banner 地址与
// Registered 行拉开约 4837 字节，单块输出里 4000 字符 tail 会裁掉地址；banner 地址改为独立累积提取，
// 不放大 tail、也不改 registered / 回打巡检语义。
// 2026-12-18：进程秒退/段错误/一句输出都没有，按二进制损坏作废缓存并重下一次（只一次）；网络类失败仍走退避。
// 2026-12-11：QUIC 注册失败（stderr 的 quic/7844 信号）只回落一次 --protocol http2；退出原因按 429 / QUIC 分两句人话，不让原始末行盖掉代理拦截提示。
// 2026-12-10：本代没发布过地址时也要撤掉从 relay.json 继承的旧地址——进程退出/连不上放弃都不留死链（反馈 3304:10144）。
// Cloudflare 快速隧道的进程起停、banner 地址解析、连没连上边缘、崩溃退避重连与用户开关标记。
// 内置保底隧道默认开：标记文件记的是「用户显式关掉」，没有这个文件就算开着。
// 进程消失以 exit 为准（stdio 管道被占时 close 可能不来），exit/close 共用幂等清理；spawn error 也清 child 并撤回地址。
// 快隧道用插件自管的空 --config 隔离用户本机 /etc/cloudflared/config.yml：那份配置里的 ingress
// 会顶掉 --url，域名进来的请求全落 404（反馈 2348）；空配置仍让 --url 生成到本机端口的 ingress。
// 回打超时后日志可能归于安静：按退避自己重探，别让已连上的隧道长期没有公网地址（反馈 2725）。
// 2026-12-09：反馈 3113 —— status 带上二进制下载的已下载/总字节，慢链路不再只停在「正在启动」。
// 2026-12-09：反馈 3165 —— 显式启动抢掉在途的自动重试；取二进制失败不再残留连接计时与下载进度。
'use strict';

/** 本机 cloudflared 快速隧道的进程生命周期管理。 */
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { dshHome } = require('../shared/paths.js');
const { nextRestartDelay } = require('../shared/restart-backoff.cjs');
const { cloudflaredEdgeIpVersion } = require('../relay/net-family.cjs');

const RESTART_DELAYS_MS = [1000, 2000, 4000, 8000, 16000];
// 起进程后这么久还没连上 Cloudflare 边缘，就认定「连不上」（国内被屏蔽/代理拦截很常见），
// 在状态里把原因说清，而不是一直假装「运行中」。进程不杀，交给它自己重试。
const CONNECT_TIMEOUT_MS = 40_000;
// 隧道地址写进状态之前先回打一次：连上边缘只说明本机连到了 Cloudflare，不代表公网域名
// 已经能把请求送回这台机器（本机 ingress 顶掉 --url 时就是 404 的死链）。打不通就不写。
const ADDRESS_PROBE_TIMEOUT_MS = 8_000;
// 首次边缘冷启动实测 11.5s > 8s：注册成功之后日志归于安静，没有新日志行触发 publish，地址就长期空着。
// 探测失败时自己按退避间隔重探，间隔逐步拉长并封顶、次数也封顶，探通照常走 commit 发布。
const PROBE_RETRY_DELAYS_MS = [2000, 4000, 8000, 16000];
const PROBE_RETRY_MAX_MS = 30_000;
const PROBE_RETRY_LIMIT = 8;
// 地址发布后仍要低频回打验尸：ha_connections=1 时边缘那条连接断了未必有掉线日志，
// 地址会一直挂在状态里继续下发。间隔固定 30s，连续失败到阈值才撤址重建，别让单次抖动误撤。
const PROBE_DEAD_CHECK_INTERVAL_MS = 30_000;
const PROBE_DEAD_CHECK_LIMIT = 3;
// 刚起就退、又一句输出都没有：网络失败至少会留下连不上的日志，这种更像二进制本身坏了（截断/段错误）。
const BROKEN_BINARY_EXIT_MS = 10_000;
const CRASH_SIGNALS = new Set(['SIGSEGV', 'SIGBUS', 'SIGILL']);
// banner 里那条地址是「隧道创建好了」，跟「已经连上边缘」是两回事：地址几秒就出来，
// 被网络/代理挡住时永远等不到这一行。真正的连通信号只有它。
const CONNECTED_RE = /Registered tunnel connection/i;
// 掉线：边缘那条连接断了，cloudflared 会照这些行自己重连（同一地址不变）。
const DISCONNECTED_RE = /Connection terminated|Unregistered tunnel connection|Lost connection with the edge/i;
const LOG_ERROR_RE = /\bERR\b/;
// QUIC 失败信号只在 ERR 行里认：成功注册的日志行也带 protocol=quic，不能拿它当回落信号。
const QUIC_FAILURE_RE = /\bquic\b|7844/i;
// 快速隧道分配的地址形如 https://<随机词>.trycloudflare.com，banner 里可能带装饰符或尾斜杠。
const TUNNEL_URL_RE = /^https:\/\/[a-z0-9-]+\.trycloudflare\.com\/?$/;
const ANSI_RE = /\u001b\[[0-9;]*m/g;
const TRIM_RE = /^[|"'<>()[\]{},;]+|[|"'<>()[\]{},;]+$/g;

function describeSpawnFailure(err, binary) {
  const code = err && err.code ? String(err.code) : '';
  const raw = err && err.message ? err.message : String(err || '未知错误');
  const where = binary ? `（${binary}）` : '';
  if (code === 'UNKNOWN') {
    return `系统拒绝运行 cloudflared${where}：多半是安全软件（如 Windows Defender）拦了这个程序，或下载到的版本与本机芯片不符。请把它加入杀毒/安全软件的信任名单，或换成与本机匹配的 cloudflared 版本。`;
  }
  if (code === 'ENOEXEC') return `cloudflared${where} 不是这台机器能执行的程序：文件可能已损坏，或版本/架构不对。请重新获取一份与本机匹配的 cloudflared。`;
  if (code === 'EFTYPE') return `cloudflared${where} 与这台机器的系统版本或架构不符（例如 Win10 及以上才能运行）：请换用与本机系统和芯片匹配的 cloudflared 版本。`;
  if (code === 'EACCES' || code === 'EPERM') return `系统不允许运行 cloudflared${where}：权限被拒。请检查这个文件是否被禁止执行或被安全策略拦截。`;
  if (code === 'ENOENT') return `找不到 cloudflared 可执行文件${where}：它可能已被删除或路径失效，请重新获取。`;
  return `启动 cloudflared 失败：${raw}`;
}

/** 这次退出像不像二进制坏了：段错误类信号，或刚起就退且完全没有输出。 */
function looksLikeBrokenBinary({ signal, elapsedMs, sawOutput }) {
  if (CRASH_SIGNALS.has(String(signal || ''))) return true;
  return elapsedMs <= BROKEN_BINARY_EXIT_MS && !sawOutput;
}

/** 从一段（可能被装饰的）输出里取第一个合法的快速隧道地址，取不到返回空串。 */
function extractTunnelUrl(text) {
  for (const raw of String(text || '').split(/\s+/)) {
    const token = raw.replace(ANSI_RE, '').replace(TRIM_RE, '');
    if (!token) continue;
    if (TUNNEL_URL_RE.test(token)) return token.replace(/\/+$/, '');
  }
  return '';
}

/** 把一行 cloudflared 日志收拾成人话：去掉时间戳与级别，太长的截断。 */
function cleanLogLine(line) {
  const cleaned = String(line || '').trim().replace(/^\S+\s+/, '').replace(/^ERR\s*/, '').trim();
  return cleaned.length > 160 ? `${cleaned.slice(0, 157)}…` : cleaned;
}

/** 连不上边缘时写进状态的那句话：说清等多久、最常见的原因，再附 cloudflared 的原话。 */
function connectFailureText(reason, timeoutMs) {
  const seconds = Math.max(1, Math.round(timeoutMs / 1000));
  const detail = reason ? `；cloudflared 报：${reason}` : '';
  return `启动后 ${seconds} 秒还没连上 Cloudflare 边缘（常见原因是网络或代理挡了 7844 端口），仍在后台重试${detail}`;
}

/** 回打公网地址：必须带回本插件的服务身份，随便一个 HTTP 200 的站点不算这条隧道通了。 */
async function defaultAddressProbe(url, fetchImpl) {
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') return false;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => controller.abort(), ADDRESS_PROBE_TIMEOUT_MS)
    : null;
  try {
    const response = await doFetch(`${String(url).replace(/\/+$/, '')}/api/mobile/v1/health`, {
      ...(controller ? { signal: controller.signal } : {}),
      redirect: 'manual',
    });
    if (!response || response.ok !== true) return false;
    const body = await response.json().catch(() => null);
    return Boolean(body && body.ok === true && body.service === 'dsh-mobile-plugin');
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function cloudflaredPaths(root) {
  // 与 provision 缓存分开，避免换二进制时清掉运行期标记。
  // 标记从「启用」反转为「关闭」：文件存在=用户显式关掉，没有=默认开。老版本留下的
  // cloudflare.enabled 不再读（那就当默认开），避免升级后把用户之前没碰过的隧道误开或误关。
  const dir = root || path.join(dshHome(), 'cloudflare-run');
  return { dir, disabled: path.join(dir, 'cloudflare.disabled'), configFile: path.join(dir, 'config.yml') };
}

function createCloudflaredRunner(options = {}) {
  const paths = cloudflaredPaths(options.root);
  // 「这台机器能不能用 cloudflared」和「二进制此刻装没装」是两回事：前者按平台判，决定面板
  // 开关能不能点、点了会不会自动下载；后者看 binary。否则全新机器上二进制还没下来，available
  // 恒为 false，面板把开关禁用，就永远触发不了首次下载。
  let platformSupported = true;
  try {
    const provision = require('./provision.cjs');
    if (typeof provision.platformId === 'function') platformSupported = Boolean(provision.platformId());
  } catch { /* 取不到就按支持处理，真正 start 时再报具体原因。 */ }
  const ensure = typeof options.ensureBin === 'function'
    ? options.ensureBin
    : (typeof options.ensure === 'function'
      ? options.ensure
      // 懒加载 provision：它尚未落地时不影响本模块加载，真正 start 时才取用。
      : (opts) => require('./provision.cjs').ensureCloudflared(opts));
  // 只有从我们自己的缓存/下载拿到的二进制才作废；用户自己装的（env/PATH）不能删。
  const invalidateBinary = typeof options.invalidateBin === 'function'
    ? options.invalidateBin
    : (target) => require('./provision.cjs').invalidateCachedBinary(target);
  const spawnImpl = typeof options.spawnImpl === 'function' ? options.spawnImpl : spawn;
  const portOf = typeof options.portOf === 'function' ? options.portOf : () => null;
  const fsImpl = options.fsImpl || fs;
  const setTimer = options.setTimerImpl || options.setTimeoutImpl || setTimeout;
  const clearTimer = options.clearTimerImpl || options.clearTimeoutImpl || clearTimeout;
  const random = typeof options.random === 'function' ? options.random : Math.random;
  const probeAddress = typeof options.probeAddress === 'function'
    ? options.probeAddress
    : (url) => defaultAddressProbe(url, options.fetchImpl);
  const binaryPathOf = typeof options.binaryPathOf === 'function' ? options.binaryPathOf : () => '';
  // 出站协议族策略可能是「取值器」（跟随时随配置变），也可能直接是字符串。
  const ipVersionPolicyOf = typeof options.ipVersionPolicy === 'function' ? options.ipVersionPolicy : () => options.ipVersionPolicy;
  const sleep = typeof options.sleepImpl === 'function' ? options.sleepImpl : null;
  // 连接超时单独一套定时器：默认走真实 setTimeout，和「崩溃重连」那套 setTimerImpl 互不影响。
  const connectTimeoutMs = Number(options.connectTimeoutMs) > 0 ? Number(options.connectTimeoutMs) : CONNECT_TIMEOUT_MS;
  const setConnectTimer = options.connectTimerImpl || options.setTimeoutImpl || setTimeout;
  const clearConnectTimerImpl = options.clearConnectTimerImpl || options.clearTimeoutImpl || clearTimeout;
  let connectTimer = null;
  // 地址回打的重探单独一套定时器：不和崩溃重连 setTimerImpl、连接超时 connectTimerImpl 共用，
  // 停掉 / 进程没了 / 换代都要清干净，别让停掉的实例继续回打或写地址。
  const setProbeTimer = options.probeTimerImpl || options.setTimeoutImpl || setTimeout;
  const clearProbeTimerImpl = options.clearProbeTimerImpl || options.clearTimeoutImpl || clearTimer;
  let probeTimer = null;
  let probeRetries = 0;
  /** 已发布地址连续巡检失败的次数：到阈值才撤址重建，探通就归零。 */
  let deadChecks = 0;
  function clearProbeTimer() {
    if (probeTimer === null) return;
    try { clearProbeTimerImpl(probeTimer); } catch { /* 已触发/失效。 */ }
    probeTimer = null;
  }
  let child = null;
  let binary = '';
  /** 这份二进制从哪来（cache/download 才归我们管）。 */
  let binarySource = '';
  /** 本轮已经为「二进制坏了」重下过一次：别把坏源变成无限重装。 */
  let binaryRefreshUsed = false;
  /** 正在获取二进制时的进度：面板据此显示已下载/总字节，而不是只停在「正在启动」。 */
  let download = null;
  let error = '';
  let startedAt = 0;
  /** 这一轮「开始连」的时刻（毫秒）；连上 / 掉线重连 / 停用都会重置。手机的连接超时靠它算。 */
  let connectingSince = 0;
  let url = '';
  /** 边缘那条连接真的建立了没有。banner 地址出来不等于有它——`running` 只认这一格。 */
  let registered = false;
  /** 已经写回状态的地址；撤回时只撤写过的，免得把用户手填的直连地址一起清掉。 */
  let publishedUrl = '';
  /** 逐行攒 cloudflared 的输出：连通/掉线是按整行认的，跨 chunk 切开的行得拼回去。 */
  let lineBuf = '';
  let desired = false;
  let generation = 0;
  let starting = null;
  let retryTimer = null;
  let retries = 0;
  /** QUIC 失败只回落一次 http2：来回切协议没意义，反而把本来能连的路也切没。 */
  let http2FallbackUsed = false;
  let requestedLocalPort = 0;
  let runningLocalPort = 0;
  let waitingForPort = false;
  let addressListener = typeof options.onAddress === 'function' ? options.onAddress : null;
  /** 地址被撤回时的出口（停用 / 卸载 / 连不上放弃）：把状态里那条死链撤掉，别让总控继续发给手机。 */
  let goneListener = typeof options.onAddressGone === 'function' ? options.onAddressGone : null;
  /** 状态里还留着上代快隧道的地址（本代没发布过）：换代没起来就放弃时也要撤，由接线层读 state.cloudflareUrl。 */
  const hasStaleAddress = typeof options.hasStaleAddress === 'function' ? options.hasStaleAddress : () => false;
  const exists = (p) => { try { return fsImpl.existsSync(p); } catch { return false; } };
  const localPort = () => {
    const port = Number(portOf());
    return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 0;
  };

  function writeDisabled() {
    fsImpl.mkdirSync(paths.dir, { recursive: true });
    fsImpl.writeFileSync(paths.disabled, '1');
  }

  function removeDisabled() {
    try { fsImpl.rmSync(paths.disabled, { force: true }); } catch { /* 已不存在。 */ }
  }

  /** 插件自管的空配置：每次启动写空，用户本机的 ingress 一条都带不进快隧道。 */
  function writeIsolatedConfig() {
    fsImpl.mkdirSync(paths.dir, { recursive: true });
    fsImpl.writeFileSync(paths.configFile, '');
  }

  function clearConnectTimer() {
    if (connectTimer === null) return;
    try { clearConnectTimerImpl(connectTimer); } catch { /* 已触发/失效。 */ }
    connectTimer = null;
  }

  /** 把地址从状态里撤掉：本代写过的、或上代继承至今还留在配置里的都要撤；撤失败不许反噬进程。 */
  function withdrawAddress() {
    // 换代后本代还没发布过地址时，状态里那条是上代残留：进程退出 / 连不上放弃同样要撤，
    // 否则配对出码会把它当可用线路写进二维码（反馈 3304:10144）。
    if (!publishedUrl && !hasStaleAddress()) return;
    publishedUrl = '';
    if (!goneListener) return;
    try {
      const returned = goneListener();
      if (returned && typeof returned.catch === 'function') returned.catch(() => { /* 同上 */ });
    } catch { /* 同上 */ }
  }

  function status() {
    return {
      available: Boolean(binary) || platformSupported,
      // 进程在 ≠ 隧道通：只有边缘那条连接建立了才算这条兜底真的能用。
      running: Boolean(child) && registered,
      pid: child && child.pid ? child.pid : null,
      url: child ? url : '',
      error,
      startedAt,
      starting: Boolean(child) ? !registered : Boolean(starting),
      retrying: retryTimer !== null,
      waitingForPort,
      /** 这一轮从开始连到现在过了多久（毫秒）；已连上或没在连时为 0。手机据此判连接超时。 */
      connectingForMs: registered ? 0 : (connectingSince > 0 ? Math.max(0, Date.now() - connectingSince) : 0),
      enabled: !exists(paths.disabled),
      downloadedBytes: download && Number(download.downloadedBytes) > 0 ? Number(download.downloadedBytes) : 0,
      totalBytes: download && Number(download.totalBytes) > 0 ? Number(download.totalBytes) : 0,
    };
  }

  function scheduleRestart() {
    if (!desired || exists(paths.disabled) || retryTimer !== null) return;
    const token = generation;
    // 退避表用尽后转固定长间隔继续重试：一次网络风暴耗光机会后兜底隧道不能就此静默死掉。
    const { ms } = nextRestartDelay(retries, { delays: RESTART_DELAYS_MS, random });
    retries += 1;
    retryTimer = setTimer(() => {
      retryTimer = null;
      if (desired && generation === token && !exists(paths.disabled)) launch().catch(() => {});
    }, ms);
    if (retryTimer && typeof retryTimer.unref === 'function') retryTimer.unref();
  }

  async function launch() {
    if (!desired || exists(paths.disabled)) return status();
    if (child) return status();
    if (starting) { await starting; return status(); }
    // 换代：旧那一路的回打重探一并作废，定时器先清掉，别让它在新进程起来后写旧地址。
    clearProbeTimer();
    const token = ++generation;
    const run = (async () => {
      download = null;
      connectingSince = Date.now();
      requestedLocalPort = localPort();
      waitingForPort = requestedLocalPort === 0;
      if (waitingForPort) { error = ''; return; }
      let got;
      try {
        got = await ensure({ binaryPath: binaryPathOf(), onProgress: (progress) => { if (generation === token) download = progress; } });
      }
      catch (err) { got = { ok: false, message: err && err.message ? err.message : String(err) }; }
      if (!desired || generation !== token || exists(paths.disabled)) return;
      // ensureCloudflared 成功时回 { path, version, source }（没有 ok 字段），失败才抛错；
      // 这里按「有没有 path」判成功，兼容注入的假实现回 { ok:true, path } 的写法。
      if (!got || !got.path) {
        error = got && got.message ? got.message : '没拿到 cloudflared 可执行文件';
        // 这一轮没在连：把计时与下载进度收掉，别让「正在连接」一路涨、旧进度一直挂在状态里。
        connectingSince = 0;
        download = null;
        scheduleRestart();
        return;
      }
      // 取二进制期间端口可能已变，启动前只取这一刻的实际监听端口。
      const port = localPort();
      requestedLocalPort = port;
      waitingForPort = port === 0;
      if (waitingForPort) { error = ''; return; }
      binary = got.path;
      binarySource = typeof got.source === 'string' ? got.source : '';
      // 快隧道必须隔离用户本机配置：/etc/cloudflared/config.yml 里的 ingress 会顶掉 --url，
      // 域名进来的请求全 404（反馈 2348）。cloudflared 把空配置当「没有 ingress 规则」，
      // 仍用 --url 生成指向本机端口的单条 ingress，快隧道本身不受影响。
      // --config 与 --no-autoupdate 同属 tunnel 层，紧跟 tunnel、排在 --url 之前。
      try {
        writeIsolatedConfig();
      } catch (err) {
        error = `准备独立 cloudflared 配置失败：${err && err.message ? err.message : String(err)}`;
        scheduleRestart();
        return;
      }
      let proc;
      // ipv4-first / ipv4-only 时让 cloudflared 只连 Cloudflare 边缘的 IPv4 地址，绕开 IPv6 黑洞。
      const edge = cloudflaredEdgeIpVersion(ipVersionPolicyOf());
      const args = ['tunnel', '--config', paths.configFile, '--url', `http://127.0.0.1:${port}`, '--no-autoupdate'];
      if (edge) args.push('--edge-ip-version', edge);
      // QUIC 注册失败只回落一次 http2：本机代理/公司网挡 UDP 7844 时官方 precheck 就是这么做的（用户实测秒通）。
      if (http2FallbackUsed) args.push('--protocol', 'http2');
      try {
        proc = spawnImpl(binary, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      } catch (err) {
        error = describeSpawnFailure(err, binary);
        scheduleRestart();
        return;
      }
      child = proc;
      runningLocalPort = port;
      probeRetries = 0;
      deadChecks = 0;
      error = '';
      url = '';
      registered = false;
      publishedUrl = '';
      lineBuf = '';
      startedAt = Date.now();
      const spawnedAt = startedAt;
      let tail = '';
      // banner 地址只在启动初期出现一次，单独从整段输出里累积提取：tail 只留 4000 字符给退出原因诊断，
      // 2026.11.0 的 CONNECTIVITY PRE-CHECKS 夹在地址与 Registered 行之间时也不会把地址裁掉（反馈 9519:28042）。
      let bannerText = '';
      let sawOutput = false;
      /** cloudflared 最近一条 ERR：超时时要把它原话带进状态，光说「连不上」没法让人去放行端口。 */
      let lastErr = '';
      /** 本轮有没有看到 QUIC/7844 失败信号：连接超时时据此决定要不要回落一次 http2。 */
      let quicFailed = false;
      const isCurrent = () => desired && child === proc && generation === token;
      /** 地址只在真连上边缘、且回打确认公网域名能把请求送回本插件之后才交出去。 */
      let probeChain = Promise.resolve();
      let probingUrl = '';
      /** 回打结果统一入口：首探、重探、已发布巡检都走这里，日志触发和定时器触发不分叉。 */
      const handleProbeResult = (candidate, alive) => {
        if (!isCurrent() || candidate !== url) return;
        if (alive) {
          deadChecks = 0;
          probeRetries = 0;
          // banner 换了新地址：先把旧地址从状态里撤掉，再把新的写回去。
          if (publishedUrl && publishedUrl !== candidate) withdrawAddress();
          commit(candidate, true);
          scheduleNextProbe(candidate);
          return;
        }
        if (publishedUrl === candidate) {
          deadChecks += 1;
          // 没有掉线日志也可能是死链：连着几次回打不通才撤址重建，单次抖动不算。
          if (deadChecks >= PROBE_DEAD_CHECK_LIMIT) {
            deadChecks = 0;
            rebuildAfterDeadAddress();
            return;
          }
        }
        scheduleNextProbe(candidate);
      };
      /** 下一次回打的排期：未发布走退避重探（用尽后转低频兜底），已发布走低频巡检。 */
      const scheduleNextProbe = (candidate) => {
        if (!isCurrent() || !registered || candidate !== url || probingUrl === candidate || probeTimer !== null) return;
        let ms;
        if (publishedUrl === candidate) {
          ms = PROBE_DEAD_CHECK_INTERVAL_MS;
        } else if (probeRetries < PROBE_RETRY_LIMIT) {
          ms = probeRetries < PROBE_RETRY_DELAYS_MS.length
            ? PROBE_RETRY_DELAYS_MS[probeRetries]
            : PROBE_RETRY_MAX_MS;
          probeRetries += 1;
        } else {
          // 重探次数用尽仍没发布：低频兜底继续探，网络恢复后能把地址写进去。
          ms = PROBE_DEAD_CHECK_INTERVAL_MS;
        }
        probeTimer = setProbeTimer(() => {
          probeTimer = null;
          if (!isCurrent() || !registered || !url || candidate !== url) return;
          publish(publishedUrl === url ? { verifyPublished: true } : undefined);
        }, ms);
        if (probeTimer && typeof probeTimer.unref === 'function') probeTimer.unref();
      };
      /** 已发布地址被判死：撤址并走既有退避重连，让新隧道带新地址回来。 */
      const rebuildAfterDeadAddress = () => {
        stopProcess();
        error = '已发布的隧道地址连续回打失败，已撤回并重建隧道';
        scheduleRestart();
      };
      const commit = (candidate, alive) => {
        if (!alive || !isCurrent() || !registered || url !== candidate || publishedUrl === candidate) return;
        publishedUrl = candidate;
        if (!addressListener) return;
        try {
          const returned = addressListener(candidate, isCurrent);
          if (returned && typeof returned.catch === 'function') returned.catch(() => { /* 地址写回失败不许反噬进程 */ });
        } catch { /* 监听同步抛错同样吞掉 */ }
      };
      const publish = (options) => {
        const verifyPublished = Boolean(options && options.verifyPublished);
        // 已有重探在排队时不再重复回打：定时器到点会重走 publish，和日志触发的那次串行去重。
        if (!registered || !url || !isCurrent() || probingUrl === url || probeTimer !== null) return;
        // 地址已经写进状态：日志末尾不再反复回打，只有低频巡检来验死活。
        if (publishedUrl === url && !verifyPublished) return;
        const candidate = url;
        probingUrl = candidate;
        let probed;
        try { probed = probeAddress(candidate); } catch { probingUrl = ''; handleProbeResult(candidate, false); return; }
        if (!probed || typeof probed.then !== 'function') {
          probingUrl = '';
          handleProbeResult(candidate, probed === true);
          return;
        }
        // 串行排队：同一轮日志可能连着触发多次，只让最后一次回打结果生效。
        probeChain = probeChain.then(async () => {
          let alive = false;
          try { alive = (await probed) === true; }
          catch { /* 回打异常当作没探通 */ }
          finally { if (probingUrl === candidate) probingUrl = ''; }
          handleProbeResult(candidate, alive);
        }).catch(() => { /* 回打链条异常不反噬进程，下一次巡检接着试 */ });
      };
      // 从「还没连上」重新计时：起进程时一次，掉线后再计一次。超时只写原因、不杀进程（它自己重试）。
      const armConnectTimer = () => {
        connectingSince = Date.now();
        clearConnectTimer();
        connectTimer = setConnectTimer(() => {
          connectTimer = null;
          if (!isCurrent() || registered) return;
          const detail = connectFailureText(lastErr, connectTimeoutMs);
          // QUIC 注册失败只回落一次 http2：挡 UDP 7844 时官方 precheck 这么做，用户实测秒通。
          if (quicFailed && !http2FallbackUsed) {
            http2FallbackUsed = true;
            stopProcess();
            error = detail;
            scheduleRestart();
            return;
          }
          error = detail;
          withdrawAddress();
        }, connectTimeoutMs);
        if (connectTimer && typeof connectTimer.unref === 'function') connectTimer.unref();
      };
      armConnectTimer();
      const consume = (chunk) => {
        const text = String(chunk);
        if (text.trim()) sawOutput = true;
        tail = (tail + text).slice(-4000);
        // 地址拿到之前逐块累积；一旦拿到就停止累积，不随隧道长期运行无限涨内存。
        if (!url && bannerText.length < 64_000) bannerText += text;
        const found = url || extractTunnelUrl(bannerText);
        if (found && isCurrent()) url = found;
        lineBuf = (lineBuf + text).slice(-4000);
        const lines = lineBuf.split('\n');
        lineBuf = lines.pop() || '';
        for (const line of lines) {
          if (!isCurrent()) return;
          if (LOG_ERROR_RE.test(line)) {
            lastErr = cleanLogLine(line);
            if (!registered && QUIC_FAILURE_RE.test(line)) quicFailed = true;
          }
          if (CONNECTED_RE.test(line)) {
            const becameConnected = !registered;
            registered = true;
            error = '';
            connectingSince = 0;
            clearConnectTimer();
            if (becameConnected && publishedUrl === url) {
              // 断线后又连回同一地址：掉线期间可能把巡检定时器空转掉了，重新验一次并续上。
              clearProbeTimer();
              deadChecks = 0;
              publish({ verifyPublished: true });
            } else {
              publish();
            }
          } else if (DISCONNECTED_RE.test(line) && registered) {
            registered = false;
            armConnectTimer();
          }
        }
        publish();
      };
      for (const stream of [proc.stdout, proc.stderr]) {
        if (!stream || typeof stream.on !== 'function') continue;
        if (typeof stream.setEncoding === 'function') stream.setEncoding('utf8');
        stream.on('data', consume);
      }
      if (typeof proc.on === 'function') {
        /** 进程没了的最终原因；close 到得晚、输出更全，用它覆盖 exit 时那句粗略的原因。 */
        const setGoneError = (code, signal) => {
          const lastLine = tail.trim() ? tail.trim().split('\n').pop() : '';
          const prefix = `cloudflared 已退出（code=${code}${signal ? `, ${signal}` : ''}）`;
          if (/\b429\b/.test(lastLine)) {
            error = `${prefix}：Cloudflare 频率限制（429），请稍后再试；也可改用 ZeroNews / 节点小宝 / 自建中转${lastLine ? `；${lastLine}` : ''}`;
          } else if (QUIC_FAILURE_RE.test(lastLine)) {
            error = `${prefix}：QUIC 连不上边缘，多半是本机代理或公司网挡了 UDP 7844${lastLine ? `；${lastLine}` : ''}`;
          } else {
            error = `${prefix}${lastLine ? `：${lastLine}` : ''}`;
          }
        };
        let gone = false;
        /** 明显是二进制坏掉：作废缓存、立刻重下一次再起；只做一次，网络类失败不进来。 */
        const refreshBrokenBinary = (code, signal) => {
          if (binaryRefreshUsed) return false;
          if (binarySource !== 'cache' && binarySource !== 'download') return false;
          if (!looksLikeBrokenBinary({ signal, elapsedMs: Date.now() - spawnedAt, sawOutput })) return false;
          if (!desired || exists(paths.disabled)) return false;
          binaryRefreshUsed = true;
          try { invalidateBinary(binary); } catch { /* 删不掉也让下一次 ensure 重新覆盖 */ }
          binary = '';
          binarySource = '';
          error = 'cloudflared 刚启动就异常退出（疑似二进制损坏），已作废缓存并重新下载';
          launch().catch(() => { /* 下一轮失败照常退休避 */ });
          return true;
        };
        /** exit 和 close 共用的幂等清理：谁先到谁做一次，管道被占住时 close 不来就靠 exit 兜底。 */
        const onGone = (code, signal) => {
          if (gone) return;
          gone = true;
          clearConnectTimer();
          clearProbeTimer();
          child = null;
          runningLocalPort = 0;
          url = '';
          registered = false;
          connectingSince = 0;
          lineBuf = '';
          // 进程没了，之前上报的地址一定连不上，先撤掉；重连成功会带着新地址再报一次。
          withdrawAddress();
          if (refreshBrokenBinary(code, signal)) return;
          setGoneError(code, signal);
          scheduleRestart();
        };
        proc.on('error', (err) => {
          if (child !== proc || gone) return;
          error = describeSpawnFailure(err, binary);
          // spawn 失败时 child 还挂着，不清掉 launch() 里的 if(child) return 会永久卡死。
          clearProbeTimer();
          child = null;
          withdrawAddress();
          scheduleRestart();
        });
        proc.on('exit', (code, signal) => { if (child === proc) onGone(code, signal); });
        proc.on('close', (code, signal) => {
          if (child === proc) onGone(code, signal);
          else if (gone) setGoneError(code, signal);
        });
      }
    })();
    starting = run;
    try { await run; }
    finally { if (starting === run) starting = null; }
    return status();
  }

  // 默认仍是手动操作；自动调用须保留用户的关闭标记。
  async function start({ userInitiated = true } = {}) {
    if (!userInitiated && exists(paths.disabled)) return status();
    if (!desired) { desired = true; retries = 0; }
    // 用户显式启动时给一次新的自愈机会（自动重试不重置）。
    if (userInitiated) binaryRefreshUsed = false;
    if (userInitiated) {
      try { removeDisabled(); } catch (err) { error = `记录启用状态失败：${err && err.message ? err.message : err}`; }
    }
    if (retryTimer !== null) { clearTimer(retryTimer); retryTimer = null; }
    // 用户显式启动：在途那轮（多半是自动重试里的下载）不再排队等，按 stop 的路径作废后重新来。
    // 只在这一轮还没起出子进程时抢；已经起来的进程不动。用户刚放好的二进制会走缓存命中立刻启动。
    if (userInitiated && starting && !child) stopProcess();
    return launch();
  }

  function stopProcess() {
    generation += 1;
    clearConnectTimer();
    clearProbeTimer();
    if (retryTimer !== null) clearTimer(retryTimer);
    retryTimer = null;
    starting = null;
    const proc = child;
    child = null;
    runningLocalPort = 0;
    url = '';
    error = '';
    registered = false;
    connectingSince = 0;
    lineBuf = '';
    // 主动停用 / 卸载：地址必死，撤掉，别让总控还拿着它发给手机。
    withdrawAddress();
    if (proc) { try { proc.kill('SIGTERM'); } catch { /* 已退出。 */ } }
  }

  /** 监听状态变化时同步；不会越过主动停止，也不为同一个端口重启。 */
  async function syncLocalPort() {
    if (!desired) return status();
    const port = localPort();
    if (!port) { waitingForPort = !child; return status(); }
    if (port === requestedLocalPort && !waitingForPort) return status();
    stopProcess();
    retries = 0;
    return launch();
  }

  async function stop({ userInitiated = true } = {}) {
    desired = false;
    http2FallbackUsed = false;
    stopProcess();
    requestedLocalPort = 0;
    waitingForPort = false;
    // 显式关掉：写关闭标记落盘，下次宿主启动不再自动拉起。
    if (userInitiated) writeDisabled();
    return status();
  }

  /** 协议族策略变了：正在跑就重启一次让新的 --edge-ip-version 生效；没在跑就不管。 */
  async function restartForPolicy() {
    if (!desired) return status();
    stopProcess();
    retries = 0;
    return launch();
  }

  /** 宿主卸载/退出：杀进程、清地址、解绑监听，不动关闭标记（用户此刻的开/关意图照旧保留）。 */
  function dispose() {
    desired = false;
    stopProcess();
    requestedLocalPort = 0;
    waitingForPort = false;
    addressListener = null;
    return status();
  }

  return {
    status, start, stop, syncLocalPort, dispose, restartForPolicy,
    get runId() { return generation; },
    setAddressListener(listener) {
      addressListener = typeof listener === 'function' ? listener : null;
      if (!child || !addressListener || !registered || !url) return;
      const proc = child;
      const token = generation;
      const isCurrent = () => desired && child === proc && generation === token;
      if (!isCurrent()) return;
      // 换代后重新挂监听也要先探通，别把上一条隧道的地址当现状写回去。
      const deliver = (alive) => {
        // 这里允许重发：换代后重新挂监听时可能已经写过一次，但新这一代还没拿到过。
        if (!alive || !isCurrent()) return;
        publishedUrl = url;
        try {
          const returned = addressListener(url, isCurrent);
          if (returned && typeof returned.catch === 'function') returned.catch(() => { /* 同上 */ });
        } catch { /* 同上 */ }
      };
      let probed;
      try { probed = probeAddress(url); } catch { return; }
      if (!probed || typeof probed.then !== 'function') deliver(probed === true);
      else Promise.resolve(probed).then((alive) => deliver(alive === true)).catch(() => { /* 探不通就不写 */ });
    },
    setAddressGoneListener(listener) {
      goneListener = typeof listener === 'function' ? listener : null;
    },
    async restart() { await stop(); return start(); },
    shouldAutoStart() { return !exists(paths.disabled); },
    _paths: paths,
    _sleep: sleep,
  };
}

module.exports = {
  createCloudflaredRunner,
  extractTunnelUrl,
  cloudflaredPaths,
  describeSpawnFailure,
  looksLikeBrokenBinary,
  RESTART_DELAYS_MS,
  CONNECT_TIMEOUT_MS,
  BROKEN_BINARY_EXIT_MS,
};
