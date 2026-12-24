// 2026-12-25：登录前旧守护进程不重读新配置时，本机 API 与 CLI status 矛盾则官方 shutdown 后重起（7355:22121）。
// 本次改动：判活加一层公网入口真探（/api/mobile/v1/health），连续失败才判「已连接但外网不通」。
// 本次改动：等云端超时补读客户端日志 logs/zeronews-client.log 的失败原因（status 侧为空时），授权码过期直接指向重新生成。
// 2026-12-18：官方 reset 清完本机身份后由 resetConfigured() 复位「已配置」，断线（stop）不复位。
// 2026-12-18：判活把「云端 connected=false」当会话断开（不重复拉起客户端），进程死活只认本机 /healthz。
// 2026-12-14：autoRepoint() 为假时落点失配不自动 set-local，按 port-mismatch 报给用户手动改。
// ZeroNews 客户端运行器：ensure→login→start→建隧道→读域名，进程生命周期与状态。
// 起客户端后有界等云端 connected 再建隧道；add 被限额拒时按短间隔有界回读 endpoints（4 秒 × 最多
// 3 次），读到已有隧道就复用，读不到才判终态。终态判据只看 CLI 原文（isFatalRaw）：瞬时网络失败
// 不能被自造文案误判成配额而永久停手（feedback 2603）；add 退出码 0 却带回 JSON error / ok:false
// 也立刻按原文判终态；本轮已建好隧道则重连只回读、不重复 add（feedback 3186 / 3180）。cloud-timeout
// 把 CLI/status 原文带进 error 并点明端口可能被另一份 ZeroNews 占用，仍走退避（3360）。复用本机
// 客户端前比对 client_id / cloud_server_addr，复用隧道前比对 local_port，另一个身份占位就明确报错
// 不 attach。
// 官方 4.1.1 起 `tunnel <id> set-local` 可原地改端口，失配自动改；set-local 只回帮助文本时别武断
// 报「客户端太旧」（本机无身份 / 连不上云也是同一形状，feedback 2938）。体检发现落点端口没人监听
// 就判失效、清地址，只改本机状态不删建云端隧道，交接线层有界重连。所有 CLI 调用显式带 --workdir
// （可执行文件所在目录，普通用户可写），不落到 /etc/zeronews。
'use strict';

/**
 * 把官方客户端从「没有」带到「有一个指向本机端口、拿到公网域名的隧道」。顺序照厂商现行流程：
 *   ① ensureZeroNews 拿到可执行文件（用户不装）；
 *   ② 认证：优先用面板里粘贴的 AuthToken 跑 `authtoken`；没给 token 时读 `status --json` 的三个字段
 *      —— login（已登录）/ login_pending（正在等确认）/ login_error（配额满、被拒、过期等明确失败）。
 *      pending 就继续轮询让它兑换授权；明确失败立刻按原因报错；两者都没有说明还没发起登录，此时
 *      **绝不静默拉起 login**（用户看不到确认页只会干等），而是回一个「待登录」状态，交给面板走
 *      会打开浏览器的接入流程；
 *   ③ `start` 起本地客户端 + HTTP API（幂等，已登录已运行就跳过）；
 *   ④ 本地 API 建一条 HTTPS 隧道指向本机端口（已有则复用，免费档一条额度，绝不重复建）；
 *   ⑤ 读 endpoints 拿公网域名 → 交调用方写进线路清单。
 *
 * 所有进程 / 网络 / 时钟都可注入，守卫用假体走完整条链，不连真网、不起真进程。
 */

const { spawn, execFile } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const { loginErrorHint, friendlyAuthError, isAuthCodeExpired } = require('./login-error.cjs');
const { probePublicHealth } = require('./probe.cjs');
const { withWorkDir } = require('./provision.cjs');
const { shutdownClient } = require('./upgrade.cjs');

const DEFAULT_BASE = 'http://127.0.0.1:37271';
const LOGIN_TIMEOUT_MS = 5 * 60 * 1000; // 浏览器确认最长等 5 分钟，别一直挂在「登录中」。
const START_TIMEOUT_MS = 40_000;
// 轮询也按次数封顶：光看 wall-clock 的话，时钟源被替换或定时器被加速时会无限空转。
const LOGIN_POLL_MAX = 300;
const START_POLL_MAX = 40;
// 建隧道被限额原文拒后的有界回读：4 秒看一次、最多 3 次（总时长 ≤ 12 秒），只用来等客户端把已有清单同步上来。
const ADD_REJECT_REREAD_INTERVAL_MS = 4000;
const ADD_REJECT_REREAD_MAX = 3;
/** 落点探活默认宽限：连续这么多次连不上才判失效，扛过更新 / 重载窗口的短暂 refused。 */
const PORT_DEAD_GRACE = 2;
/**
 * 公网入口真探的连续失败阈值：体检每 20 秒一拍，连续 3 拍打不通（约 1 分钟）才判
 * 「客户端已连接但公网入口不可达」。一次 DNS / 网络抖动不该把还能用的线路打掉。
 */
const PUBLIC_DEAD_GRACE = 3;

function endpointUrl(text) {
  const raw = String(text || '').trim();
  if (!/^https:\/\/[^\s/]+/i.test(raw)) return '';
  try { return new URL(raw).hostname ? raw.replace(/\/+$/, '') : ''; } catch { return ''; }
}

/** 默认的一次性命令执行器：execFile 拿到 stdout/stderr/退出码，不经过 shell。 */
function defaultRun(binary, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(binary, args, { timeout: opts.timeoutMs || 8000, cwd: path.dirname(binary), maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      let code = 0;
      if (err) code = typeof err.code === 'number' ? err.code : 1;
      resolve({ code, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

/**
 * 落点探活：连一下隧道指向的本机端口，连得上才算有人监听。只判「有没有监听」，不认协议——
 * 端口上跑着别的服务也当作还通，不在这里替用户判断那是不是他的服务。
 */
function defaultProbePort(port) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let done = false;
    const finish = (ok) => { if (!done) { done = true; socket.destroy(); resolve(ok); } };
    socket.setTimeout(1200);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    try { socket.connect(port, '127.0.0.1'); } catch { finish(false); }
  });
}

/**
 * 一条隧道条目指向的本机端口：本地 API 常平铺 `local_port`，账号侧那份是
 * `route_rules[].forward_rules[].load_balance_policy.backend_endpoints[].local_port`（见 account.cjs）。
 * 没有 / 读不出就返回 0，按老数据处理，不因此判失配。
 */
function localPortOf(item) {
  const direct = Number(item && item.local_port);
  if (Number.isInteger(direct) && direct > 0) return direct;
  const rules = item && Array.isArray(item.route_rules) ? item.route_rules : [];
  for (const rule of rules) {
    const forwards = rule && Array.isArray(rule.forward_rules) ? rule.forward_rules : [];
    for (const fwd of forwards) {
      const policy = fwd && fwd.load_balance_policy;
      const endpoints = policy && Array.isArray(policy.backend_endpoints) ? policy.backend_endpoints : [];
      for (const ep of endpoints) {
        const port = Number(ep && ep.local_port);
        if (Number.isInteger(port) && port > 0) return port;
      }
    }
  }
  return 0;
}

/**
 * 从 endpoints 响应里取第一条 active 的 HTTPS 隧道：{ url, localPort, tunnelId }，没有就 null。
 * tunnelId 用来在落点失配时调 `tunnel <id> set-local` 原地改端口：本地 API 平铺给 `tunnel_id`，
 * 账号侧那份是 `id`，两个都认。
 */
function pickEndpointDetail(payload) {
  const data = payload && typeof payload === 'object' && 'data' in payload ? payload.data : payload;
  const items = Array.isArray(data) ? data
    : (data && Array.isArray(data.items)) ? data.items
      : (data && Array.isArray(data.endpoints)) ? data.endpoints : [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const status = String(item.status || '').toLowerCase();
    if (status && status !== 'active') continue;
    const type = String(item.type || '').toUpperCase();
    if (type && type !== 'HTTPS') continue;
    const domain = typeof item.domain === 'string' && item.domain ? item.domain
      : typeof item.public_url === 'string' ? item.public_url : '';
    const url = endpointUrl(domain.includes('://') ? domain : `https://${domain}`);
    if (url) {
      const tunnelId = typeof item.tunnel_id === 'string' && item.tunnel_id ? item.tunnel_id
        : typeof item.id === 'string' ? item.id : '';
      return { url, localPort: localPortOf(item), tunnelId };
    }
  }
  return null;
}

/**
 * 从 endpoints 响应里取第一条 active 的 HTTPS 域名（兼容 data.items / 裸数组 / endpoints）。
 * 传了 expectedPort 时，条目明确指向别的本机端口就不算可用：那是旧端口的隧道，复用它新端口
 * 永远连不上。字段缺失按老数据复用，不能因为旧接口没这个字段就误报失配。
 */
function pickEndpoint(payload, expectedPort) {
  const found = pickEndpointDetail(payload);
  if (!found) return '';
  if (Number.isInteger(expectedPort) && expectedPort > 0 && found.localPort > 0 && found.localPort !== expectedPort) return '';
  return found.url;
}

/**
 * 把 `zeronews status --json` 的返回归一成我们真正要判断的四件事：
 *   · login          —— 已完成登录（官方唯一的「绑好了」判据）；
 *   · login_pending  —— 已经发起登录、正在等浏览器/控制台确认（此时不能当失败，也不能重新拉登录）；
 *   · login_error    —— 明确的失败原因（denied / expired / quota_exceeded / failed）；
 *   · running        —— 本地客户端是否已在跑。
 * 只看 login 会漏掉「等待中」与「失败原因」，表现成一直空转到超时。
 */
function parseStatusPayload(raw) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  // 需求变为不接外部组件老形状：running 是老字段，新版只报 connected。
  if ('running' in obj && !('connected' in obj)) {
    throw legacyShapeError('本机 ZeroNews 客户端输出的是老版 status 字段（running），请升级客户端到新版后再接入');
  }
  const truthy = (value) => value === true || value === 'true';
  return {
    login: truthy(obj.login),
    loginPending: truthy(obj.login_pending),
    loginError: typeof obj.login_error === 'string' ? obj.login_error.trim() : '',
    running: truthy(obj.connected),
    configured: truthy(obj.configured),
    clientId: typeof obj.client_id === 'string' ? obj.client_id.trim() : '',
    node: typeof obj.cloud_server_addr === 'string' ? obj.cloud_server_addr.trim() : '',
    clientEnabled: obj.client_enabled !== false,
  };
}

/**
 * 本机已在跑的客户端是不是我们自己的：client_id / cloud_server_addr 两边都读得到时必须一致，
 * 至少要比到一个字段；任一边读不到身份就当对不上，绝不把别人的客户端认成自己的。
 */
function sameIdentity(actual, expected) {
  const id = String((actual && actual.clientId) || '').trim();
  const node = String((actual && actual.node) || '').trim();
  const wantId = String((expected && expected.clientId) || '').trim();
  const wantNode = String((expected && expected.node) || '').trim();
  if (!wantId && !wantNode) return false;
  if (wantId && id !== wantId) return false;
  if (wantNode && node !== wantNode) return false;
  return Boolean(id || node);
}

/** YAML 标量去引号 / 去行内注释：config.yml 里就这两个键，够用且不引依赖。 */
function yamlValue(raw) {
  let value = String(raw || '').trim();
  if (!value) return '';
  if (value[0] === '"' || value[0] === "'") {
    const end = value.indexOf(value[0], 1);
    return (end > 0 ? value.slice(1, end) : value.slice(1)).trim();
  }
  const comment = value.search(/\s#/);
  if (comment >= 0) value = value.slice(0, comment);
  value = value.trim();
  // 只认标量：集合 / 块文本等 YAML 结构开头说明这份配置不是客户端写的那形状，按读不到处理。
  return /^[\[{|>&*]/.test(value) ? '' : value;
}

/** 从 config.yml 文本里取客户端的 client_id / cloud_server_addr 两个顶层键。 */
function parseConfigIdentity(text) {
  const found = { clientId: '', node: '' };
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = /^\s*([A-Za-z0-9_]+)\s*:\s*(.*)$/.exec(line);
    if (!match) continue;
    if (match[1] === 'client_id') found.clientId = yamlValue(match[2]);
    else if (match[1] === 'cloud_server_addr') found.node = yamlValue(match[2]);
  }
  return found;
}

/**
 * 读磁盘 config.yml 的身份（与可执行文件同目录，见 provision.workDirOf）。
 * 文件不在 / 读失败 / 两个键都没有就回 null —— 调用方按「一致」处理，绝不因为读不到配置重启用户进程。
 */
function diskIdentityOf(binary) {
  if (!binary) return null;
  let text = '';
  try { text = fs.readFileSync(path.join(path.dirname(binary), 'config.yml'), 'utf8'); } catch { return null; }
  const parsed = parseConfigIdentity(text);
  return parsed.clientId || parsed.node ? parsed : null;
}

/**
 * 进程报的身份与磁盘配置的身份是否确实不同：只比两边都读到的字段，任一侧缺字段就按一致处理。
 * 读不到的时候去重启一个用户正在用的客户端，代价远大于放过一次身份变化。
 */
function identityChanged(actual, disk) {
  if (!disk) return false;
  const pairs = [
    [String((actual && actual.clientId) || '').trim(), String(disk.clientId || '').trim()],
    [String((actual && actual.node) || '').trim(), String(disk.node || '').trim()],
  ];
  return pairs.some(([left, right]) => left && right && left !== right);
}

/** 确定性错误：重试也没用，标成 terminal，让接线层别再无限退避重连。reason 让接线层认出「端口失配」这种要清旧地址的场景。 */
function terminalError(message, reason) {
  const error = new Error(message);
  error.code = 'terminal';
  error.reason = reason || '';
  return error;
}

/** 老工具字段形状：报「升级客户端」，标 terminal 让接线层别无限重试。 */
function legacyShapeError(message) {
  const error = new Error(message);
  error.code = 'zeronews-legacy';
  return error;
}

/**
 * 「重试也没用」只认隧道程序自己吐出来的原文：配额 / 名额 / 带宽 / token 冲突。
 * 绝不拿我们自己拼的提示去比对 —— 那段中文文案里为了讲清下一步会提到控制台和旧隧道，
 * 断网、对面 EOF 这类瞬时失败会被连带判成确定性失败，线路就永久停在这儿、之后也不排重连了。
 */
const FATAL_RAW_RE = /quota|bandwidth|额度|带宽|名额|already exists|token update ignored/i;

/**
 * 3186：add 的 JSON error 字段里命中这些 CLI 原文才判确定性失败。只在建隧道这条路径用，
 * 不并进全局 isFatalRaw —— 那会把自造提示里的词也卷进判据，断网 / EOF 被误判成永久停手（feedback 2603）。
 */
const ADD_FATAL_RE = /limit reached|count limit/i;

function isFatalRaw(raw) {
  return FATAL_RAW_RE.test(String(raw || ''));
}

/** 非确定性失败：照原样把 CLI 原文挂在 error.raw 上，判据只扫它，不扫我们拼的提示。 */
function rawError(message, raw) {
  const error = new Error(message);
  error.raw = String(raw || '');
  return error;
}

/**
 * 客户端自己的日志按官方目录约定落在工作目录（--workdir，即可执行文件所在目录）的
 * `logs/zeronews-client.log`。失败原因常常只写进这里：status 的 stderr 是空的，面板就只剩
 * 「端口被占用」那句猜测。只读末尾一段，不倒整篇日志进提示。
 */
const CLIENT_LOG_TAIL_BYTES = 16 * 1024;
const CLIENT_LOG_SEGMENTS = ['logs', 'zeronews-client.log'];
const CLIENT_LOG_AUTH_CODE_RE = /授权码|auth ?code|authcode|auth_token|authtoken/i;
const CLIENT_LOG_FAILURE_RE = /expired|expire|invalid|denied|refused|forbidden|unauthorized|failed|fail|error|过期|失效|失败|拒绝/i;

/** 读文件末尾若干字节；打不开 / 读失败都当没有，不抛。 */
function readFileTail(file, bytes) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    if (!size) return '';
    const length = Math.min(bytes, size);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    return buffer.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* 关不掉不影响结果 */ } }
  }
}

/**
 * 从客户端日志末尾挑「最近一次失败」那一行：先找提到授权码的失败行，没有再退到任意失败行。
 * 日志不存在、读不到、没有失败行都回空串，交给调用方保持原提示。
 */
function clientLogReason(binary) {
  const dir = path.dirname(String(binary || ''));
  if (!dir || dir === '.') return '';
  const text = readFileTail(path.join(dir, ...CLIENT_LOG_SEGMENTS), CLIENT_LOG_TAIL_BYTES);
  if (!text) return '';
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const failed = lines.filter((line) => CLIENT_LOG_FAILURE_RE.test(line));
  const authCode = failed.filter((line) => CLIENT_LOG_AUTH_CODE_RE.test(line)).pop();
  const picked = authCode || failed.pop();
  return picked ? picked.slice(0, 200) : '';
}

/**
 * 等云端超时：本机 healthz 活着但云端没认下。这个形状常常是本机 37271 被另一份 ZeroNews 占着
 * （用户自装的客户端，插件这份 CLI 看不见它、status 也不报 running），只说「没连上云端、稍后重试」
 * 会把人带偏。带上 CLI 原文和两种都成立的提示；保持非终态，交接线层继续退避重连。
 *
 * 反过来，CLI 侧什么都没有、只有客户端日志写了原因（例如「授权码校验失败、已过期」）时，
 * 端口占用那句就成了误导：失败原因指向授权码过期就直接换成重新生成授权码的下一步。
 *
 * @param {string} clue CLI status 拿到的失败原文（可能为空）
 * @param {string} logReason 客户端日志末尾的失败行（可能为空）
 */
function cloudTimeoutError(clue, logReason) {
  const detail = String(clue || '').trim();
  const logLine = String(logReason || '').trim();
  // 两处原文去重后都要带上：日志与 status 说的是不是同一件事，得让用户看得到。
  const evidence = [logLine, detail].filter(Boolean).filter((line, i, all) => all.indexOf(line) === i);
  const reason = logLine || detail;
  const error = new Error(reason && isAuthCodeExpired(reason)
    ? `ZeroNews 客户端已启动，但云端没有认下。${friendlyAuthError(reason)}在重新生成授权码之前，自动重试不会成功`
      + (evidence.length ? `；原文：${evidence.join('；')}` : '')
    : 'ZeroNews 客户端已启动，但还没被云端认下；本机 37271 端口可能被另一个 ZeroNews 客户端占用'
      + '（若你另装过 ZeroNews，请先停掉它再重试），稍后会自动重试'
      + (detail ? `；CLI 原文：${detail}` : '')
      + (logLine && logLine !== detail ? `；客户端日志：${logLine}` : ''));
  error.raw = detail;
  error.reason = 'cloud-timeout';
  return error;
}

/** 首次安装拿不到客户端时的说法：超时与「下载失败」要分开，别让面板一直转圈还不知道为什么。 */
function downloadFailureText(got) {
  const code = got && got.code ? String(got.code) : '';
  if (code === 'unsupported-platform') return '这台系统不支持自动安装 ZeroNews 客户端';
  if (code === 'download-timeout') return '下载 ZeroNews 客户端超时（网络太慢或连接被卡住），请稍后重试';
  return '下载 ZeroNews 客户端失败，请稍后重试';
}

/**
 * @param {object} options
 * @param {() => Promise<{ok:boolean,path:string,code?:string}>} options.ensure 取二进制（provision）
 * @param {() => number} options.portOf 本机要映射的 LAN 端口
 * @param {object} [options.spawnImpl] spawn 注入
 * @param {(url:string, init:object)=>Promise<any>} [options.fetchImpl] 本地 API fetch 注入
 * @param {(bin:string,args:string[],opts:object)=>Promise<{code:number,stdout:string,stderr:string}>} [options.runImpl] 一次性命令注入
 * @param {(port:number)=>Promise<boolean>} [options.probePort] 隧道落点端口有没有人监听（体检用，测试注入）
 * @param {() => {clientId:string,node:string}} [options.identityOf] 当前配置记录的客户端身份（接线层从落盘状态读）
 * @param {(binary:string)=>void} [options.onBinary] 拿到可执行文件后的回调（换代收尾用）
 * @param {string} [options.base] 本地 API 根
 */
function createZeroNewsRunner(options = {}) {
  const ensure = options.ensure;
  const portOf = typeof options.portOf === 'function' ? options.portOf : () => 0;
  const spawnImpl = typeof options.spawnImpl === 'function' ? options.spawnImpl : spawn;
  const doFetch = typeof options.fetchImpl === 'function' ? options.fetchImpl
    : (typeof globalThis.fetch === 'function' ? globalThis.fetch : null);
  const runImpl = typeof options.runImpl === 'function' ? options.runImpl : defaultRun;
  const probePort = typeof options.probePort === 'function' ? options.probePort : defaultProbePort;
  const grace = Number.isInteger(options.portDeadGrace) && options.portDeadGrace > 0 ? options.portDeadGrace : PORT_DEAD_GRACE;
  // 公网入口真探：默认真去拨隧道域名；守卫注入假体，不连外网。
  const probePublic = typeof options.publicProbe === 'function' ? options.publicProbe : probePublicHealth;
  const publicGrace = Number.isInteger(options.publicDeadGrace) && options.publicDeadGrace > 0
    ? options.publicDeadGrace : PUBLIC_DEAD_GRACE;
  // 判死只回调一次，交接线层安排有界重连；runner 自己不改端口、不删建云端隧道。
  const onPortDead = typeof options.onPortDead === 'function' ? options.onPortDead : null;
  const identityOf = typeof options.identityOf === 'function' ? options.identityOf : () => ({});
  const onBinary = typeof options.onBinary === 'function' ? options.onBinary : null;
  // 落点失配时要不要自动 `set-local` 改云端隧道：缺省要（原行为），装配层按 zeroNewsAutoMaintain 传。
  const autoRepoint = typeof options.autoRepoint === 'function' ? options.autoRepoint : () => true;
  // 本机层面的事实（比如为什么重启了客户端）记一行，接线层把宿主日志的 warn 传进来。
  const log = typeof options.log === 'function' ? options.log : () => {};
  const base = String(options.base || DEFAULT_BASE).replace(/\/+$/, '');
  const sleep = typeof options.sleepImpl === 'function' ? options.sleepImpl : (ms) => new Promise((r) => setTimeout(r, ms));

  // 客户端退出（非我们主动 stop）时的回调：交接线层去安排自动重连，别让线路卡死在错误上。
  const onUnexpectedExit = typeof options.onUnexpectedExit === 'function' ? options.onUnexpectedExit : null;

  let child = null;
  /** 本机已有一个不是我这次拉起的客户端在跑（插件重载 / 自动更新后常见）：复用，不再重复起一个。 */
  let attached = false;
  /** 面板递进来、还没写进客户端配置的 AuthToken；只在本进程内存里停一下，不落盘、不记日志。 */
  let pendingToken = '';
  /** 这台机器的客户端有没有账户身份（token 写成功 / CLI 报已登录都算）。面板据此收起粘贴框。 */
  let configured = false;
  /** CLI status 报的客户端身份，连上后交接线层落盘；下次复用本机客户端时据此认人。 */
  let clientId = '';
  let node = '';
  /** 本次 start 是否因为落盘身份缺失而接管了本机正在跑的客户端：接线层据此把读到的身份补落盘。 */
  let identityAdopted = false;
  /** 同一次 start 只跑一份：自动重连、点「连接」、watch 触发撞在一起时，别并发拉起两个客户端。 */
  let startPromise = null;
  let binary = '';
  let error = '';
  let errorReason = '';
  /** 最近一次 status 拿到的 CLI 失败原文（stderr 或整段输出），只在等云端那段的超时里透出。 */
  let lastStatusClue = '';
  let url = '';
  let phase = 'off'; // off | installing | login | starting | connecting | connected | error
  let retryable = true;
  let generation = 0;
  /** 陈旧守护进程重启按代只做一次，避免同一轮反复停起。 */
  let staleRestartGen = 0;
  /** 连续探不到落点的次数：没到宽限就还当连着，扛过重载窗口的短暂 refused。 */
  let deadStreak = 0;
  /** 公网入口连续打不通的次数；只有明确 false 才累计，探不了（null）按「不知道」跳过。 */
  let publicFailStreak = 0;
  /** 最近一次公网真探的结论：null 未知 / true 通 / false 不通。 */
  let publicReachable = null;
  /**
   * 真正的守护进程在不在跑。`start` 命令后台化自己后会退出，它不是客户端句柄；
   * 连上之后的存活只能认 CLI status 报的 running，不能认那个早退出的启动进程。
   */
  let daemonRunning = false;
  let aliveCheckPromise = null;
  // 已有隧道正指向的本机端口（0 = 还没有隧道）。下次启动原样复用它，别把已经在用
  // 的隧道改到新端口 —— 那会判成端口失配，而官方 CLI 的删除参数没公开，重建有风险。
  let tunnelLocalPort = 0;
  /**
   * 3180：本轮已成功发起 add、但公网地址还没从 endpoints 读到时记下落点端口。
   * 接线层按退避重连会重跑 start（换代），这一轮只回读 endpoints，绝不重复 add ——
   * 重复建会造出多条隧道、耗尽套餐名额。拿到地址、隧道已存在或显式 stop 时清零；端口变了算新一轮。
   */
  let addIssuedPort = 0;

  function status() {
    return {
      available: Boolean(binary) || phase !== 'off',
      running: Boolean(child) || attached || (phase === 'connected' && daemonRunning),
      phase,
      url: phase === 'connected' ? url : '',
      error,
      // 错误的可识别子类：端口失配时接线层据此清掉状态里那条已经连不上的旧域名。
      errorReason,
      // 这个错还值不值得自动重试：配额满 / 被拒 / token 冲突这类确定性错误重试也没用，
      // 交给接线层别再无限退避重连，直接把原因留给用户处理。
      retryable,
      // 只反映这一进程里见过的身份；落盘的那份由接线层并进来（见 wiring.cjs 的 statusOf）。
      configured,
      // 本次读到的客户端身份：接线层连上后落盘，下次 attach 前据此比对。
      clientId,
      node,
      // 落盘身份缺失时这次是接管别人的客户端：接线层即使没拿到地址也要把身份补落盘。
      identityAdopted,
      // 公网入口真探结论：null 还没探过 / true 真通 / false 打了但没打回来。
      publicReachable,
      // 已有隧道指向的本机端口：接线层据此沿用同一端口，避免把在用的隧道判成失配。
      tunnelLocalPort,
    };
  }

  /** 一次性跑一条命令，汇总 stdout/stderr/退出码（login 起浏览器那条用 spawn 不 wait）。 */
  async function run(args) {
    const result = await runImpl(binary, withWorkDir(args, binary), { timeoutMs: 8000 });
    if (result && result.code !== 0) {
      const msg = String(result.stderr || result.stdout || '').trim();
      throw new Error(msg || `zeronews ${args[0]} 退出码 ${result.code}`);
    }
    return result;
  }

  /**
   * 登录状态只信 CLI `status --json`，不信本地 HTTP API：
   * 实测同一台已登录机器，CLI 报 `login:true`，而 `/api/v1/status` 报 `login:false`，两者不一致。
   * 厂商 AI 指引的完成判据也是「`status --json` 为 `login:true` 且 running」。
   */
  async function cliStatus() {
    let result;
    try {
      // pending 期间 status 会去控制面轮询兑换授权，可能比平时慢；给足时间，别把它当成没响应。
      result = await runImpl(binary, withWorkDir(['status', '--json'], binary), { timeoutMs: 15_000 });
    } catch { return null; }
    const text = String((result && result.stdout) || '').trim();
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      let parsed = null;
      try {
        parsed = parseStatusPayload(JSON.parse(text.slice(start, end + 1)));
      } catch (error) {
        if (error && error.code === 'zeronews-legacy') throw terminalError(error.message);
      }
      if (parsed) {
        // JSON 里的 login_error 走专门翻译；stderr 上的云端连接失败（context canceled 等）不是登录错误，
        // 只记成现场线索，等云端超时才透出，别在这里当成确定性失败停手。
        const stderr = String((result && result.stderr) || '').trim();
        if (stderr) lastStatusClue = stderr;
        parsed.exitCode = result && typeof result.code === 'number' ? result.code : 0;
        return parsed;
      }
    }
    // 有些失败只把原因打在 stderr（比如 `auth client failed: client count limit ...`），没有 JSON。
    // 认得出就把原文挂到 loginError，走上层统一翻译，别当成「没登录」去空等。
    const raw = `${(result && result.stderr) || ''}\n${(result && result.stdout) || ''}`.trim();
    if (raw) lastStatusClue = raw;
    if (raw && friendlyAuthError(raw)) {
      return { login: false, loginPending: false, loginError: raw, running: false, configured: false, clientEnabled: true, exitCode: result && result.code };
    }
    return null;
  }

  async function api(pathname, init) {
    if (!doFetch) return null;
    let res;
    try {
      res = await doFetch(`${base}${pathname}`, { headers: { accept: 'application/json' }, ...(init || {}) });
    } catch {
      // 客户端刚起、端口还没监听时连不上是常态：返回 null 让上层继续轮询，不要当场抛。
      return null;
    }
    if (!res || res.ok !== true) return null;
    try { return await res.json(); } catch { return null; }
  }

  /** 轮询 status.login，等浏览器确认完成（或超时 / 出现明确失败原因）。 */
  async function waitLogin(timeoutMs, gen) {
    const deadline = Date.now() + timeoutMs;
    for (let i = 0; i < LOGIN_POLL_MAX && Date.now() < deadline; i += 1) {
      if (gen !== generation) return false;
      const s = await cliStatus();
      if (gen !== generation) return false;
      if (s && (s.login === true || s.login === 'true')) return true;
      // 明确失败（配额 / 拒绝 / 过期）就别再空等，交给上面按原因报错。
      if (s && s.loginError) return false;
      await sleep(1000);
    }
    return false;
  }

  /** 轮询 endpoints 拿到隧道域名，最多等到 START_TIMEOUT_MS。 */
  async function waitEndpoint(timeoutMs, port, gen) {
    const deadline = Date.now() + timeoutMs;
    for (let i = 0; i < START_POLL_MAX && Date.now() < deadline; i += 1) {
      if (gen !== generation) return '';
      const payload = await api('/api/v1/endpoints');
      if (gen !== generation) return '';
      const found = pickEndpoint(payload, port);
      if (found) return found;
      await sleep(1500);
    }
    return '';
  }

  /**
   * 把一条已经建好的隧道改指到本机当前端口：官方 4.1.1 起的
   * `tunnel <id> set-local <ip> <port> --json`，原地改、不删隧道、不占额度、公网域名不变。
   * 只有 JSON 里的 `ok: true` 才算成功，帮助文本绝不当成成功。
   * 没拿到成功回执而退出码仍是 0（只打了帮助文本）有两种成因，CLI 输出长得一样：
   *   ① 客户端太旧、真没这个子命令；② 客户端够新、但本机没登录身份 / 连不上云，
   *   子命令没办成也只回帮助。这里不武断判成①，交给上层给两种情形都成立的提示。
   */
  async function repointTunnel(tunnelId, port, gen) {
    const result = await runImpl(binary, withWorkDir(['tunnel', tunnelId, 'set-local', '127.0.0.1', String(port), '--json'], binary), { timeoutMs: 20_000 });
    if (gen !== generation) return { ok: false, supported: false, detail: '' };
    const text = String((result && result.stdout) || '').trim();
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(text.slice(start, end + 1));
        if (parsed && parsed.ok === true) return { ok: true, supported: true, detail: '' };
      } catch { /* 落到下面按原文报 */ }
    }
    const raw = String((result && result.stderr) || '').trim() || text.split('\n')[0];
    const code = result && typeof result.code === 'number' ? result.code : 0;
    if (code !== 0) return { ok: false, supported: true, detail: raw || `改端口退出码 ${code}` };
    // 退出 0 但没成功回执：帮助文本。区分不了「客户端太旧」和「本机没身份/连不上云」，
    // 不在这里替用户认原因，交给上层如实说两种都可能，别再诱导升级一个本就最新的客户端。
    return { ok: false, supported: false, detail: raw };
  }

  /**
   * endpoints 里已经有隧道时走这里：刷新本机记下的隧道端口，必要时用 `set-local` 原地改端口，
   * 返回可直接用的公网地址。正常启动和「冷启回读到隧道」共用这一条复用路径，不各写一份。
   */
  async function reuseEndpoint(found, requested, gen) {
    // 3180：endpoints 里已经有隧道，本轮建隧道这件事结束，清掉「已建、待读地址」标记。
    addIssuedPort = 0;
    // portOf() 优先返回上一轮记下的隧道端口；本次传入值与缓存相同就说明它来自缓存。
    // 用户在外部删了旧隧道、把新隧道指向另一个落点时，endpoints 才是当前值：先按它刷新
    // current 再比对，第一次 connect 就认下新端口，不必等第二次读缓存才成功。
    const fromCache = requested > 0 && requested === tunnelLocalPort;
    let current = requested;
    if (fromCache && Number.isInteger(found.localPort) && found.localPort > 0) current = found.localPort;
    tunnelLocalPort = Number.isInteger(found.localPort) && found.localPort > 0 ? found.localPort : 0;
    // 只有字段明确在、且指向另一个端口才算失配：老接口的 endpoints 没有 local_port，
    // 那种照旧复用。失配时先用官方 `set-local` 把这条隧道原地指到当前端口（不删、不建、
    // 不占额度、域名不变）；客户端太旧没有这个子命令、或账号侧拒绝，才如实报错让用户自己处理。
    if (current > 0 && found.localPort > 0 && found.localPort !== current) {
      // 用户关掉了自动维护：不动云端隧道，如实报失配，交给用户自己改落点。
      if (!autoRepoint()) {
        throw terminalError(`旧隧道指向旧端口，已关闭自动改落点：请在 ZeroNews 控制台把隧道目标改成 ${current} 后重试（旧端口 ${found.localPort}）`, 'port-mismatch');
      }
      const moved = found.tunnelId ? await repointTunnel(found.tunnelId, current, gen) : null;
      if (gen !== generation) return '';
      if (moved && moved.ok) {
        tunnelLocalPort = current;
        return found.url;
      }
      if (moved && moved.supported) {
        throw terminalError(`旧隧道指向旧端口，自动改到当前端口失败（${moved.detail}）：请在 ZeroNews 控制台把隧道目标改成 ${current} 后重试（旧端口 ${found.localPort}）`, 'port-mismatch');
      }
      // 帮助文本、退出码 0：认不出是「客户端太旧」还是「本机没身份/连不上云」，CLI 输出一样。
      // 别再一律叫用户升级 4.1.1 —— 两端本就是最新版时这句是错的，会把人引到无关的升级上。
      // 给出对两种成因都成立的提示：先看本机身份/接入，再提升级作为备选，保留控制台手改兜底。
      if (moved) {
        throw terminalError(`本机 ZeroNews 自动改端口没成功（${moved.detail || '客户端只返回了帮助文本'}）：先到 ZeroNews 页确认本机身份还在、必要时用「重置本机设置」从头接入；如果客户端低于 4.1.1 再升级。也可以在控制台把隧道目标改成 ${current}（旧端口 ${found.localPort}）`, 'port-mismatch');
      }
      // 拿不到隧道 ID，没法原地改：只能请用户删掉旧隧道重试，绝不静默复用失配的那条。
      throw terminalError(`旧隧道指向旧端口，请删除后重试（旧端口 ${found.localPort}，当前本机端口 ${current}）`, 'port-mismatch');
    }
    return found.url;
  }

  /**
   * 冷启时客户端清单还没同步，add 会被免费档条数上限拒。按短间隔有界回读 endpoints：
   * 客户端把已有清单同步上来就返回那条隧道（交给 reuseEndpoint 复用），始终读不到返回 null，
   * 上层照旧判终态。次数与总时长都封顶，不在失败路径上无限等。
   */
  async function rereadEndpointForReuse(gen) {
    for (let i = 0; i < ADD_REJECT_REREAD_MAX; i += 1) {
      await sleep(ADD_REJECT_REREAD_INTERVAL_MS);
      if (gen !== generation) return null;
      const found = pickEndpointDetail(await api('/api/v1/endpoints'));
      if (gen !== generation) return null;
      if (found) return found;
    }
    return null;
  }

  /**
   * 有界等云端把本机客户端认下（status --json 的 connected）。本机 healthz 通了只说明进程活着，
   * 云端还没认下时就去 add，会被免费档条数上限拒；上一代收尾发的 shutdown 正好落在这个窗口里
   * 就是十小时不自愈的那个现场。轮询沿用 waitLogin 同一套次数/时长封顶与 sleep，不另造定时器。
   */
  async function waitCloudConnected(timeoutMs, gen) {
    const deadline = Date.now() + timeoutMs;
    // 只认这一段等待里拿到的线索，别把登录阶段的旧错误带进超时文案。
    lastStatusClue = '';
    for (let i = 0; i < START_POLL_MAX && Date.now() < deadline; i += 1) {
      if (gen !== generation) return false;
      const st = await cliStatus();
      if (gen !== generation) return false;
      if (st && st.running) return true;
      await sleep(1000);
    }
    return false;
  }

  /**
   * 确保有一条指向本机端口的 HTTPS 隧道：已有一条就复用（免费档只有一条额度）。
   * 建隧道走 CLI `add https --port N --json`（官方稳定接口；本地 /api/v1/tunnels 的字段口径会变，
   * 直接用裸 API 会因未知字段被拒）。`add` 的 JSON 里带 public_url 就直接用，没有就回读 endpoints。
   */
  async function ensureTunnel(port, gen) {
    const found = pickEndpointDetail(await api('/api/v1/endpoints'));
    if (gen !== generation) return '';
    const requested = Number.isInteger(port) && port > 0 ? port : 0;
    if (found) return await reuseEndpoint(found, requested, gen);
    if (!Number.isInteger(port) || port <= 0) {
      throw new Error('本机没有可用的映射端口，没法建 ZeroNews 隧道');
    }
    // 3180：上一轮已经成功 add 过、只是地址还没同步：重连时只回读 endpoints，绝不重复建。
    // 换代（重跑 start）不清这个标记，否则每次重连都会再 add 一条，把套餐名额耗光。
    if (addIssuedPort === port && port > 0) {
      const waited = await waitEndpoint(START_TIMEOUT_MS, port, gen);
      if (gen !== generation) return '';
      if (waited) { addIssuedPort = 0; tunnelLocalPort = port; return waited; }
      return '';
    }
    let added = '';
    let addError = '';
    let addFailed = false;
    let addFatal = false;
    let addSucceeded = false;
    try {
      const result = await runImpl(binary, withWorkDir(['add', 'https', `--port=${port}`, '--json'], binary), { timeoutMs: 20000 });
      if (gen !== generation) return '';
      const text = String((result && result.stdout) || '').trim();
      if (result && result.code !== 0) {
        addError = String(result.stderr || result.stdout || '').trim() || `建隧道退出码 ${result.code}`;
      }
      const start = text.indexOf('{');
      const end = text.lastIndexOf('}');
      if (start >= 0 && end > start) {
        const rawJson = text.slice(start, end + 1);
        const parsed = JSON.parse(rawJson);
        added = endpointUrl(parsed.public_url || parsed.domain || '');
        // 3186：退出码 0 也会用 JSON 报失败（error / ok:false）。这同样是建隧道失败，原文记进
        // addError 当场抛，别再白等 waitEndpoint 40 秒、最后报一句猜不出原因的「连上但拿不到地址」。
        const jsonError = parsed && typeof parsed.error === 'string' && parsed.error.trim()
          ? parsed.error.trim()
          : (parsed && parsed.ok === false ? rawJson : '');
        if (jsonError) {
          addFailed = true;
          addFatal = isFatalRaw(jsonError) || ADD_FATAL_RE.test(jsonError);
          addError = addError ? `${addError} ${jsonError}` : jsonError;
        }
      }
      addSucceeded = !addFailed && !(result && result.code !== 0);
    } catch (error) {
      addError = error && error.message ? error.message : String(error);
    }
    // 3186：CLI 明确报失败就按原文判终态、立刻抛出，不再空等 endpoints。
    // 自造的这句提示刻意不提额度 / 名额 / 配额 / 带宽：判据只扫 CLI 原文，否则断网 / EOF
    // 这类瞬时失败也会被判成「重试也没用」，线路永久停手。
    if (addFailed) {
      const message = `建隧道失败：${addError}。如果控制台里已经有一条旧隧道占用，请先删除或启用它再试。`;
      // 冷启后清单没同步就建隧道，会被免费档条数上限拒：限额外加一层有界回读，
      // 读到已有隧道就走复用（不新建、不改本地记的端口），读不到才维持终态。
      if (addFatal) {
        const existing = await rereadEndpointForReuse(gen);
        if (gen !== generation) return '';
        if (existing) return await reuseEndpoint(existing, requested, gen);
        // 回读也读不到：先确认客户端此刻还连着云端。上一代收尾的 shutdown / 云端踢下线会让这发
        // 限额拒变成「等它连回去就能再试」的瞬时失败，不是终态；确实已连却读不到隧道，才维持 3186d 的终态。
        const st = await cliStatus();
        if (gen !== generation) return '';
        if (!st || !st.running) throw rawError(message, addError);
      }
      throw addFatal ? terminalError(message) : rawError(message, addError);
    }
    // 新建成功：记住它落在哪个端口上，下次启动沿用，不再判成「旧隧道指向旧端口」。
    if (added) { addIssuedPort = 0; tunnelLocalPort = port; return added; }
    if (gen !== generation) return '';
    // 3180：add 成功但 JSON 没带地址：记下端口，重连只回读 endpoints，不再重复 add。
    if (addSucceeded) addIssuedPort = port;
    const waited = await waitEndpoint(START_TIMEOUT_MS, port, gen);
    if (gen !== generation) return '';
    if (waited) { addIssuedPort = 0; tunnelLocalPort = port; return waited; }
    // 免费档只有 1 条隧道；原文要透出来，别让用户只看到「连上了但拿不到地址」这种猜不出原因的提示。
    // 是不是确定性失败只看 CLI 原文（isFatalRaw）：我们自造的这句提示刻意不提额度 / 名额 / 配额 /
    // 带宽，否则断网、对面 EOF 这类瞬时失败会被同一套文本判据误判成「重试也没用」。
    if (addError) {
      const message = `建隧道失败：${addError}。如果控制台里已经有一条旧隧道占用，请先删除或启用它再试。`;
      throw isFatalRaw(addError) ? terminalError(message) : rawError(message, addError);
    }
    return '';
  }

  async function runStart() {
    const gen = ++generation;
    error = '';
    errorReason = '';
    url = '';
    retryable = true;
    deadStreak = 0;
    publicFailStreak = 0;
    publicReachable = null;
    identityAdopted = false;
    try {
      phase = 'installing';
      const got = await ensure();
      if (gen !== generation) return status();
      if (!got || !got.ok) throw new Error(downloadFailureText(got));
      binary = got.path;
      // 换代的收尾（上次切换断在中间）在进程起来之前做完：宁可回到能跑的旧版，也别留一个空位。
      if (onBinary) { try { onBinary(binary); } catch { /* 收尾失败不挡启动 */ } }

      phase = 'login';
      const st = await cliStatus();
      if (gen !== generation) return status();
      clientId = (st && st.clientId) || '';
      node = (st && st.node) || '';
      // 先看明确失败：配额满了 / 被拒 / 过期，都属于「别再等、直接告诉用户怎么办」。
      if (st && st.loginError) throw terminalError(loginErrorHint(st.loginError));
      // 客户端被禁用（免费套餐在控制台启用了另一台）：继续 start 只会被拒，直接说清怎么恢复。
      if (st && st.clientEnabled === false) {
        throw terminalError('这台 ZeroNews 客户端已被禁用。请到控制台「关联客户端」启用它（免费套餐同时只能启用一台），再重试。');
      }
      // 有 token 就先写进客户端配置：之后照常起客户端、建隧道，不再拉浏览器。
      // 写完就把内存里那份清掉 —— 失败也一样，避免自动重连拿同一串无效 token 反复试。
      const token = pendingToken;
      pendingToken = '';
      if (token) {
        const applied = await runImpl(binary, withWorkDir(['authtoken', token], binary), { timeoutMs: 15000 });
        if (gen !== generation) return status();
        const detail = String((applied && (applied.stderr || applied.stdout)) || '').trim();
        // 官方有一条明确的坑：本机已有 config.yml 时 token 会被忽略并保留旧配置（退出码可能仍是 0）。
        // 不认这条就会「以为写成功了」，接着起客户端、建隧道，最后卡在拿不到地址，报错对不上真因。
        if (/already exists|token update ignored|already been set/i.test(detail)) {
          throw terminalError('本机已有 ZeroNews 配置，这个 AuthToken 没有被写入。请先重置本机客户端配置，或在控制台确认设备后再试。');
        }
        // 官方常见原文：`auth client failed: client count limit reached for this plan`
        // ——免费套餐名额已满，第二台认证不上。翻成可选流程，别把英文原文甩给用户。
        const friendly = friendlyAuthError(detail);
        if (friendly) throw terminalError(friendly);
        if (!applied || applied.code !== 0) {
          throw new Error(detail || 'AuthToken 写入失败，请确认从「快速开始」页复制完整');
        }
        configured = true;
      } else if (st && st.login) {
        // 这台机器早就有身份（以前登录过 / 以前粘过 token）：记下来，面板不用再要一次。
        configured = true;
      } else if (st && st.loginPending) {
        // 已经发起登录、正在等确认：不重新拉起 login（会顶掉设备码），只轮询 status 让它兑换授权。
        const loggedIn = await waitLogin(LOGIN_TIMEOUT_MS, gen);
        if (gen !== generation) return status();
        if (!loggedIn) {
          const after = await cliStatus();
          if (gen !== generation) return status();
          if (after && after.loginError) throw terminalError(loginErrorHint(after.loginError));
          if (after && after.loginPending) throw new Error('还在浏览器里等确认登录；确认完成后点「我已登录，重试」即可继续。');
          throw new Error('还没有完成登录，请先点「开始接入」在浏览器里确认登录。');
        }
        configured = true;
      } else {
        // 本机没身份、也没在等待：绝不能在后台静默拉起 login —— 用户看不到确认页，只会干等到超时。
        // 抛给接线层/面板，让它走「开始接入」那条会打开浏览器确认页的路。
        const need = new Error('这台机器还没登录 ZeroNews，请先点「开始接入」在浏览器里确认登录。');
        need.code = 'needs-login';
        throw need;
      }

      phase = 'starting';
      // 本机已经有一个客户端在跑（插件重载 / 自动更新后没被这次拉起、上一条还活着）：直接复用它，
      // 绝不再 spawn 第二个 —— 免费档只认一台设备，重复拉起会让第二个自己退出，表现成「客户端意外退出」。
      let externalRunning = Boolean(st && st.running);
      if (!externalRunning && daemonRunning) {
        // status 的 connected=false 是「云端没认下这条隧道」，不是「本机客户端没在跑」（云会话掉线、
        // 控制面抖动都会这样）。刚才那一拍判活确认过本机还活着（daemonRunning），再问一次
        // /healthz 坐实：活着就接管复用，绝不再 spawn 第二个 —— 免费档重复拉起会让第二个自己退出，
        // 表现成「客户端意外退出」；真退出了就照常拉起。
        const healthy = await api('/healthz');
        if (gen !== generation) return status();
        externalRunning = Boolean(healthy);
      }
      const expectedIdentity = identityOf();
      const wantId = String((expectedIdentity && expectedIdentity.clientId) || '').trim();
      const wantNode = String((expectedIdentity && expectedIdentity.node) || '').trim();
      // 落盘身份两个字段都读不到（relay.json 里绑定标记在、身份没落上）：本机正在跑的那个客户端就是我们
      // 自己的，接管它，并让接线层把读到的身份补落盘，下次启动不再进入空身份。
      // 这不是放宽：expected 只要有一边读得到，下面就仍按 sameIdentity 判，不同照样报 identity-mismatch。
      if (externalRunning && !wantId && !wantNode) {
        identityAdopted = true;
        log('本机绑定身份缺失，接管正在运行的 ZeroNews 客户端（%s / %s）', st.clientId || '-', st.node || '-');
      } else if (externalRunning && !sameIdentity({ clientId: st.clientId, node: st.node }, expectedIdentity)) {
        // 本机 37271 上可能是另一个身份的客户端（第三方自己的配置 / 另一条线路）：复用它会把
        // 别人的隧道当自己的，面板假「已连接」却拿不到地址。明确报错让位，不换端口、不删建云端隧道。
        throw terminalError('本机有另一个身份的 ZeroNews 客户端占用，请让开端口或用它自己的配置处理', 'identity-mismatch');
      }
      // 配置刚被写入（面板粘 token）或被外部替换过，而本机进程还挂着旧身份：CLI 报的身份与磁盘
      // config.yml 对不上时，先让官方 shutdown 停掉旧进程，再按新配置 start 一遍。不重启的话会把旧进程
      // 当自己人 attach，面板显示已连接、实际线路不可用。任一侧读不到 / 解析失败 / 字段缺失一律按一致处理。
      const disk = externalRunning ? diskIdentityOf(binary) : null;
      if (identityChanged({ clientId: st.clientId, node: st.node }, disk)) {
        log('本机 ZeroNews 客户端身份与 config.yml 不一致（进程 %s / 配置 %s），先停掉旧进程再按新配置启动',
          st.clientId || '-', disk.clientId || '-');
        await shutdownClient(binary, runImpl);
        if (gen !== generation) return status();
        // 给客户端退出的时间：shutdown 回来时进程可能还没落干净，太早 start 会被当成「已在运行」。
        await sleep(1000);
        if (gen !== generation) return status();
        externalRunning = false;
        attached = false;
      }
      // 登录前起的旧守护进程不重读登录后的 config.yml：CLI 已报 login/configured、云端还没认下，
      // 本机 /api/v1/status 却明确 configured=false / login=false —— 两边矛盾就按官方 shutdown 停掉
      // 旧进程，再 spawn start 让新配置生效。读不到 / 格式异常 / 两边一致一律放过，每代最多停一次。
      const localStatus = externalRunning && st && st.login && st.configured && !st.running && staleRestartGen !== gen
        ? await api('/api/v1/status')
        : null;
      if (gen !== generation) return status();
      if (localStatus && (localStatus.configured === false || localStatus.login === false)) {
        log('本机 ZeroNews 客户端还是登录前的旧进程，先官方 shutdown 再按新配置启动');
        await shutdownClient(binary, runImpl);
        if (gen !== generation) return status();
        await sleep(1000);
        if (gen !== generation) return status();
        externalRunning = false;
        attached = false;
        staleRestartGen = gen;
      }
      // start 常驻：后台拉起，不 wait；已运行时官方命令自身幂等。
      if (!child && !externalRunning) {
        child = spawnImpl(binary, withWorkDir(['start'], binary), { stdio: 'ignore', detached: true, cwd: path.dirname(binary) });
        if (child && typeof child.on === 'function') {
          child.on('error', () => {});
          child.on('exit', () => {
            if (gen !== generation) return;
            child = null;
            // 只在「已经连上之后」退出才算意外；连接过程中的退出交给后面 healthz / 建隧道去判失败，
            // 免得把「start 命令自己后台化后正常退出」误报成崩溃。
            if (phase === 'connected') {
              url = '';
              phase = 'error';
              error = 'ZeroNews 客户端意外退出';
              if (onUnexpectedExit) { try { onUnexpectedExit(error); } catch { /* 回调失败不影响状态 */ } }
            }
          });
          if (typeof child.unref === 'function') child.unref();
        }
      } else if (externalRunning) {
        attached = true;
      }
      phase = 'connecting';
      const healthDeadline = Date.now() + START_TIMEOUT_MS;
      for (let i = 0; i < START_POLL_MAX && Date.now() < healthDeadline; i += 1) {
        if (gen !== generation) return status();
        const healthy = await api('/healthz');
        if (gen !== generation) return status();
        if (healthy) break;
        await sleep(1000);
      }
      if (gen !== generation) return status();
      // 本机 healthz 只说明客户端进程活着，不代表云端已经认下它：没连上就去 add 会被免费档条数上限拒，
      // 那一拒会被下面的 3186 分支判成终态。先有界等 connected；没连上就不进建隧道那一步，
      // 抛非终态错误交接线层退避重连（客户端自己还在跑，下一轮多半就接上了）。
      const cloudReady = await waitCloudConnected(START_TIMEOUT_MS, gen);
      if (gen !== generation) return status();
      if (!cloudReady) throw cloudTimeoutError(lastStatusClue, clientLogReason(binary));
      const resolvedUrl = await ensureTunnel(portOf(), gen);
      if (gen !== generation) return status();
      url = resolvedUrl;
      if (!url) throw new Error('客户端已连上，但还没拿到隧道公网地址，请稍后刷新');
      phase = 'connected';
      // 隧道地址是从守护进程的本地 API 读到的：能读到就说明它活着，running 认这一格。
      daemonRunning = true;
    } catch (err) {
      if (gen !== generation) return status();
      // 「还没登录」不是错误，是缺一步：停在 login 阶段，交给面板去打开确认页。
      if (err && err.code === 'needs-login') {
        phase = 'login';
        error = err.message;
        return status();
      }
      phase = 'error';
      error = err && err.message ? err.message : String(err);
      errorReason = err && err.reason ? err.reason : '';
      // 配额 / 被拒 / token 冲突 / 无可用带宽这类重试也白搭，别让接线层无限退避重连。
      // 判据只认结构化标记和隧道程序的原文（err.raw）：error.message 里那段中文提示是我们自己拼的，
      // 拿整条 message 去扫「额度」「名额」这些词会把断网 / 对面 EOF 误判成确定性失败。
      retryable = !(err && err.code === 'terminal') && !isFatalRaw(err && err.raw);
    }
    return status();
  }

  /**
   * 同一时刻只跑一次 start：并发调用共享同一个在飞 Promise，避免自动重连 + 点连接 + watch 撞车各起一个客户端。
   * `options.token` 是面板里粘贴的 AuthToken；不给就走「已登录」或浏览器登录那条老路。
   */
  function start(options = {}) {
    if (options && typeof options.token === 'string' && options.token.trim()) pendingToken = options.token.trim();
    if (startPromise) return startPromise;
    startPromise = runStart().finally(() => { startPromise = null; });
    return startPromise;
  }

  /**
   * 真去拨一次这条线路的公网入口。客户端报 connected 只是「它和云端会话还在」，
   * 公网域名可能已经 404 / 不指向本机：只有 health 打回来才算通。
   * 连续失败到阈值才判 public-dead，交给接线层有界重启客户端；一轮体检只探一次。
   */
  async function probePublicEntry(gen) {
    if (gen !== generation || phase !== 'connected') return;
    const target = url;
    if (!target) return;
    let reachable = null;
    try { reachable = await probePublic(target); } catch { reachable = null; }
    if (gen !== generation || phase !== 'connected') return;
    // 探不了（环境没有 fetch / 地址不认识）当「不知道」：不累计、不误判。
    if (reachable !== true && reachable !== false) return;
    if (reachable === true) {
      publicFailStreak = 0;
      publicReachable = true;
      return;
    }
    publicReachable = false;
    publicFailStreak += 1;
    if (publicFailStreak < publicGrace) return;
    publicFailStreak = 0;
    // 进程还在、云端会话也在，但公网入口打不回来：这条地址就是死链，别继续报「已连接」。
    // attached / daemonRunning 保持原样，接线层的重启才有东西可停 —— 只重跑 start 会 attach 回同一个进程。
    url = '';
    phase = 'error';
    error = `ZeroNews 客户端显示已连接，但公网地址 ${target} 打不开（已连续 ${publicGrace} 次探测失败），正在重启客户端重试`;
    errorReason = 'public-dead';
    retryable = true;
  }

  /**
   * 判活落地：daemon 在跑就探隧道落点端口（没人监听判失效）；不在跑就打回 error 并回调自愈。
   * 只动本机状态，不删建云端隧道、不跑官方 CLI。两条判活入口（面板快照 / 本地定时器）
   * 只差「在不在跑」怎么读，落地这一拍完全共用；面板那条另外带着云端的 connected，
   * 云端断开与本机退出在落地时分开报（自愈重连照旧）。
   */
  async function applyLiveness(gen, cloudConnected = true) {
    if (gen !== generation || phase !== 'connected') return;
    if (daemonRunning && cloudConnected === false) {
      // 本机进程活着、云端会话没了：这条隧道拨不通，但不是「客户端退出」。按会话断开报，
      // 交回接线层按退避重连（重连会复用本机这份客户端，不会再拉第二个）。
      url = '';
      phase = 'error';
      error = 'ZeroNews 云端会话已断开（本机客户端还在跑），正在重连';
      errorReason = 'cloud-session';
      retryable = true;
      if (onUnexpectedExit) { try { onUnexpectedExit(error); } catch { /* 回调失败不影响状态 */ } }
      return;
    }
    if (daemonRunning) {
      // CLI 说守护进程在跑、云端也还留着这条隧道，但它指向的本机端口可能已经没人监听
      // （老隧道落在旧端口上）：手机拨过去照样连不上。探一下落点，没监听就判失效。
      // 只改本机这份状态：不删云端隧道、不重建（官方 CLI 没公开删除参数，删错不可回滚）。
      const port = tunnelLocalPort;
      if (port > 0) {
        let listening = true;
        try { listening = await probePort(port); } catch { /* 探活本身失败当不知道，别抖掉还能用的线路 */ }
        if (gen !== generation || phase !== 'connected') return;
        if (listening) {
          deadStreak = 0;
          await probePublicEntry(gen);
          return;
        }
        // 连续失败没到宽限就还当连着：更新 / 重载窗口里落点会短暂 refused，一次失败就判死太脆。
        deadStreak += 1;
        if (deadStreak < grace) return;
        deadStreak = 0;
        attached = false;
        url = '';
        phase = 'error';
        error = `旧隧道指向的本机端口 ${port} 没有服务监听，请在控制台删除旧隧道后重新接入`;
        errorReason = 'port-dead';
        retryable = false;
        // 只通知一次：接线层据此安排有限次重连，让 ensureTunnel 用官方 set-local 把隧道
        // 原地改到当前端口（不删隧道、不重建，守住 id=23）。runner 不在这里自行动手。
        if (onPortDead) { try { onPortDead(port); } catch { /* 回调失败不影响状态 */ } }
        return;
      }
      // 老数据没有落点端口字段：仍要探公网入口，那才是手机真正拨的地址。
      await probePublicEntry(gen);
      return;
    }
    attached = false;
    url = '';
    phase = 'error';
    error = 'ZeroNews 客户端意外退出';
    retryable = true;
    errorReason = '';
    if (onUnexpectedExit) { try { onUnexpectedExit(error); } catch { /* 回调失败不影响状态 */ } }
  }

  /**
   * 面板读账号快照触发的判活：daemon 是不是还在、隧道落点端口有没有人监听。
   *
   * 2026-11-29 起不再自己跑 CLI：面板进 ZeroNews 页读账号快照时已经跑过一次
   * `status --json`，把那份结果传进来（stGiven）就能判活，不传才兜底跑一次。
   * CLI 读不到（命令报错）时当「不知道」，不动状态——别因为一次抖动把还能用的线路抖掉。
   */
  async function checkAlive(stGiven) {
    if (phase !== 'connected' || aliveCheckPromise) return status();
    const gen = generation;
    aliveCheckPromise = (async () => {
      let st = stGiven;
      if (st === undefined) {
        // CLI 读不到（含老格式报升级）当「不知道」，不动状态 —— 别因为一次读取失败抖掉还能用的线路。
        try { st = await cliStatus(); } catch { return; }
      }
      if (gen !== generation || phase !== 'connected' || !st) return;
      const cloudConnected = st.running === true;
      daemonRunning = cloudConnected;
      if (!cloudConnected) {
        // CLI 报的是云端连接（connected），不是本机进程死活：会话掉了进程往往还好好的。
        // 这一格只问本机 /healthz，真退了才按意外退出处理。
        const healthy = await api('/healthz');
        if (gen !== generation || phase !== 'connected') return;
        daemonRunning = Boolean(healthy);
      }
      await applyLiveness(gen, cloudConnected);
    })();
    try { await aliveCheckPromise; } finally { aliveCheckPromise = null; }
    return status();
  }

  /**
   * 本地判活（接线层定时体检用）：只问本机守护进程的 /healthz，不跑官方 CLI、不碰控制面。
   * 插件重载窗口里客户端静默退出、又是 attach 来的（没有本次 spawn 的 exit 事件）时，
   * 靠这一拍发现：healthz 连不上就打回 error 并回调自愈重连，不用等用户打开面板。
   */
  async function checkLocalAlive() {
    if (phase !== 'connected' || aliveCheckPromise) return status();
    const gen = generation;
    aliveCheckPromise = (async () => {
      const healthy = await api('/healthz');
      if (gen !== generation || phase !== 'connected') return;
      daemonRunning = Boolean(healthy);
      await applyLiveness(gen);
    })();
    try { await aliveCheckPromise; } finally { aliveCheckPromise = null; }
    return status();
  }

  function stop() {
    generation += 1;
    // 自己 spawn 的用 kill；attach 来的不是我们的子进程，kill 碰不到它，交给官方 shutdown。
    // 只对「我们正 attach 着的那个」动手：用户自己装、本插件没在管的客户端一律不碰。
    const attachedBinary = attached && !child ? binary : '';
    if (child && typeof child.kill === 'function') { try { child.kill(); } catch {} }
    child = null;
    attached = false;
    clientId = '';
    node = '';
    identityAdopted = false;
    daemonRunning = false;
    url = '';
    error = '';
    errorReason = '';
    phase = 'off';
    deadStreak = 0;
    publicFailStreak = 0;
    publicReachable = null;
    // 3180：显式断开结束本轮，下次连接允许重新建隧道。
    addIssuedPort = 0;
    if (attachedBinary) {
      void shutdownClient(attachedBinary, runImpl).then((result) => {
        // 失败不上抛：面板已经断了，留下一句可查的原因即可；下次连接会重新比对身份。
        if (!result.ok) log('停止本机 ZeroNews 客户端失败：%s', result.detail || '官方 shutdown 没有成功');
      }).catch(() => {});
    }
    return status();
  }

  /**
   * 本机身份被官方 reset 清掉之后复位「已配置」：只清这一格，其它状态由 stop() 负责。
   * 断开（stop）不清本机客户端身份，所以不复位；复位要在 reset 真正成功之后做，失败仍报已配置。
   */
  function resetConfigured() {
    configured = false;
    return status();
  }

  /** 这次用的可执行文件：换代要拿着它下载新版、改名切换。单独给，不塞进 status——
   *  那份会原样转发给手机，本机路径不进契约。 */
  function binaryPath() { return binary; }

  return { start, stop, status, resetConfigured, checkAlive, checkLocalAlive, pickEndpoint, endpointUrl, binaryPath };
}

module.exports = {
  DEFAULT_BASE, LOGIN_TIMEOUT_MS, START_TIMEOUT_MS, endpointUrl, pickEndpoint,
  parseConfigIdentity, identityChanged, createZeroNewsRunner,
};
