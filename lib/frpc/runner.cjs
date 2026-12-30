// 本次改动：反馈 8091:23841 —— 运行配置被崩溃写成全 NUL/空时用同目录 .bak 备份自愈（落盘时同步留干净备份），没备份则给「到面板重新提交配置」的人话，不再原样写回并无限退避。
// 本次改动：异步 spawn 失败（EACCES/EPERM/ENOENT 等）的人话提示不再被随后的 close 用退出码盖掉，保留加信任/排除项动作并附上退出码。
// 本次改动：frpc 启动即退且无输出时换同目录备用名重试一次，避免按映像名拦截后永远重试同一路径。
// FRP 等待真实监听端口并跟随运行中变更，异常退出退避重启且封顶后不放弃，主动停止取消待启动工作。
// 2026-12-04：反馈 #72 —— 域名型代理上报的「域名:内部端口」转成 https 域名，别当裸 TCP 拨。
// 2026-12-07：spawn EFTYPE（旧系统/架构不支持二进制）翻译成人话，不甩原始 errno。
// 2026-12-09：反馈 3113 —— status 带上二进制下载的已下载/总字节，慢链路不再只停在「正在启动」。
// 2026-12-15：缺陷 3903 —— 本机 frpc 路径纳入实现指纹，路径变了换代必须重建 runner。
// 2026-12-17：下载底座纳入实现指纹 —— 只改二进制获取逻辑也要换代，否则沿用旧 runner 改动不生效。
// 2026-12-18：监听改按身份解绑 —— 换代蓝绿时旧代卸载不许摘掉新代刚挂上的地址监听。
// 2026-12-18：缺陷 4999 —— 手加的第二条起代理不再被改写 localPort，只对齐第一条（插件自己那条）。
// 2026-12-18：管理接口按代理名 / local_addr 认领插件自己那条，别把用户手加的其它服务当成 FRP 线路。
// 2026-12-18：反馈 4962 —— frpc 晚于首次发现窗口才连上时慢速补取公网地址，不再永远停在 remoteAddress 空。
// 2026-12-20：反馈 5647 —— frpc 起来后被安全软件杀掉时 close 只报 NTSTATUS 裸码，补一句可照做的加信任/排除项提示。
// 2026-12-20：反馈 5794/5795 —— 启动前接管宿主异常退出留下的 frpc：落盘 pid、探管理口，旧实例先结束；占着端口又没有可结束的进程时拒绝启动并给人话提示，不再落进无限重试。
// 2026-12-25：管理接口自有代理的代理级 status/error（如 start error / port unavailable）并入 status().error，写回等链路报错带出原因。
// 2026-12-31：UNKNOWN 启动失败追加 Windows 智能应用控制（SAC）说明，Defender/杀软排除对 SAC 无效。
// 2026-12-31：SAC 说明只在 win32 或命中明确 SAC 文本时追加，去掉 UNKNOWN 原句「加杀软信任名单」与「排除无效」的自相矛盾。
'use strict';

/** 本机 frpc 的配置准备、进程起停和服务端分配地址读取。 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { dshHome } = require('../shared/paths.js');
const { ensureFrpc, prepareAlternateBinary } = require('./provision.cjs');
const { nextRestartDelay } = require('../shared/restart-backoff.cjs');
const { smartAppControlHint, SMART_APP_CONTROL_TEXT_RE } = require('../zeronews/login-error.cjs');
const DEFAULT_ADMIN_PORT = 17401;
const RESTART_DELAYS_MS = [1000, 2000, 4000, 8000, 16000];
/** 管理口探活超时：连不上 / 超时都当作端口空着，照旧启动。 */
const ADMIN_PROBE_TIMEOUT_MS = 800;
/** 接管旧实例：SIGTERM 后最多等这么久看端口释放，还在就 SIGKILL 一次。 */
const TAKEOVER_WAIT_MS = 3_000;
/** 接管期间查看端口是否释放的间隔。 */
const TAKEOVER_POLL_MS = 250;
/** 刚被主动停掉的进程还在退出时的宽限窗：这段时间内端口没释放是正常收尾，不是别人占着。 */
const STOPPED_GRACE_MS = 10_000;
/** 启动即退的判定窗：还没连上就退出、且 frpc 一个字都没输出，才按「按映像名被拦」处理。 */
const IMMEDIATE_EXIT_MS = 5_000;
/** frpc 可能晚于 8 秒的首次发现窗口才连上：慢速补取一拍 15 秒，最多等约 10 分钟。 */
const SLOW_REDISCOVER_INTERVAL_MS = 15_000;
const SLOW_REDISCOVER_WINDOW_MS = 10 * 60_000;

/**
 * 需求变为不接外部组件老形状：INI（server_addr / [common] / 下划线键）一律拒绝，
 * 只收 TOML / JSON 新格式，让服务商换成新格式。
 */
function isIniConfig(text) {
  const source = String(text || '');
  return /^\s*\[common\]\s*$/im.test(source)
    || /^\s*server_addr\s*=/im.test(source)
    || /^\s*(?:local|remote|server)_port\s*[=:]/im.test(source);
}

function alignLocalPort(text, port) {
  const source = String(text || '');
  if (isIniConfig(source)) throw new Error('旧 INI 格式不能运行，请让服务商提供 TOML 或 JSON 新格式配置');
  const value = Number(port);
  if (!Number.isInteger(value) || value <= 0) return source;
  if (source.trimStart().startsWith('{')) {
    const config = JSON.parse(source);
    if (Array.isArray(config.proxies)) {
      for (const proxy of config.proxies) {
        if (proxy && typeof proxy === 'object' && 'local_port' in proxy) throw new Error('旧 local_port 字段是老格式，请换成新格式的 localPort 配置');
      }
      const first = config.proxies[0];
      if (first && typeof first === 'object') first.localPort = value;
    }
    return JSON.stringify(config, null, 2);
  }
  // 只改新格式里第一处 localPort（插件自己那条代理）；下划线那套属于老 INI，已被 isIniConfig 拒绝。
  return source.replace(/^(\s*localPort\s*[=:]\s*)["']?\d+["']?/im, `$1${value}`);
}

/** 管理接口只在未配置时补齐；JSON 保持 JSON，并使用相应的配置扩展名。 */
function withAdminPort(text, port) {
  const source = String(text || '');
  if (source.trimStart().startsWith('{')) {
    const config = JSON.parse(source);
    if (!config.webServer) config.webServer = { addr: '127.0.0.1', port };
    return JSON.stringify(config, null, 2);
  }
  if (/(?:^|\n)\s*(?:webServer\s*[.=]|\[\s*webServer\s*\])/i.test(source)) return source;
  if (!/\[\[\s*proxies\s*\]\]/i.test(source)) return source;
  return `webServer.addr = "127.0.0.1"\nwebServer.port = ${port}\n\n${source}`;
}

/** 从当前运行配置读取管理端口，支持 TOML 点键/表和 JSON，用户值优先。 */
function adminPortOf(text, fallback) {
  const source = String(text || '');
  if (source.trimStart().startsWith('{')) {
    try { return Number(JSON.parse(source).webServer?.port) || fallback; } catch { return fallback; }
  }
  const dotted = /^\s*webServer\.port\s*=\s*(\d+)/im.exec(source);
  if (dotted) return Number(dotted[1]);
  const table = /(?:^|\n)\s*\[\s*webServer\s*\]\s*\r?\n([\s\S]*?)(?=\n\s*\[|$)/i.exec(source);
  const entry = table && /^\s*port\s*=\s*(\d+)/im.exec(table[1]);
  return entry ? Number(entry[1]) : fallback;
}

/**
 * 从当前运行配置里读出**插件自己那条代理**的身份：名字与落点端口。
 *
 * 配置里第一条就是插件那条（`alignLocalPort` 也只对齐第一条，见缺陷 4999）。用户可以在同一份
 * 配置里手加第二条起代理，那些不是这条线路，读管理接口时不能拿它们当自己。
 */
function ownProxyOf(text) {
  const source = String(text || '');
  const missing = { name: '', localPort: 0 };
  if (!source) return missing;
  if (source.trimStart().startsWith('{')) {
    try {
      const config = JSON.parse(source);
      const first = Array.isArray(config.proxies) ? config.proxies[0] : null;
      if (!first || typeof first !== 'object') return missing;
      return {
        name: typeof first.name === 'string' ? first.name.trim() : '',
        localPort: Number(first.localPort) > 0 ? Number(first.localPort) : 0,
      };
    } catch {
      return missing;
    }
  }
  const start = source.search(/^[ \t]*\[\[\s*proxies\s*\]\]/im);
  if (start < 0) return missing;
  const rest = source.slice(start).replace(/^[ \t]*\[\[\s*proxies\s*\]\][ \t]*/im, '');
  const end = rest.search(/^[ \t]*\[/m);
  const block = end >= 0 ? rest.slice(0, end) : rest;
  const name = /^[ \t]*name[ \t]*=[ \t]*["']([^"']*)["']/im.exec(block);
  const localPort = /^[ \t]*localPort[ \t]*=[ \t]*["']?(\d+)["']?/im.exec(block);
  return {
    name: name ? name[1].trim() : '',
    localPort: localPort ? Number(localPort[1]) : 0,
  };
}

/**
 * 管理接口按代理类型分组：tcp/udp 上报的是拼好的「主机:端口」，原样就是手机的拨号目标；
 * http/https 上报的是「域名:frps 内部 vhost 端口」，那个端口是 frps 自己监听的，不是手机
 * 该拨的公网入口 —— 公网入口是域名（443 上由反代 / CDN 终结 TLS）。所以取域名、丢端口、
 * 补 https，交给 App 的 http 线路直拨。多个域名时用第一个，与面板静态解析同一口径。
 */
function publicRemote(type, addr) {
  const raw = typeof addr === 'string' ? addr.trim() : '';
  if (!raw) return '';
  if (type !== 'http' && type !== 'https') return raw;
  const host = raw.split(',')[0].trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/\/+$/, '').trim().replace(/:\d+$/, '');
  return host ? `https://${host}` : '';
}

/** 管理接口里一条代理指向的本机落点端口（frps 报的 `local_addr`，形如 127.0.0.1:49906）。 */
function proxyLocalPort(entry) {
  const raw = entry && typeof entry.local_addr === 'string' ? entry.local_addr.trim() : '';
  if (!raw) return 0;
  const cut = raw.lastIndexOf(':');
  const port = cut >= 0 ? Number(raw.slice(cut + 1)) : 0;
  return Number.isInteger(port) && port > 0 ? port : 0;
}

/**
 * 从管理接口的代理清单里认出插件自己那条，再取它的公网地址。
 *
 * `/api/status` 报的是这台 frps 上**所有**代理（同一份配置里用户还会手加别的服务），按 payload
 * 顺序取第一条就是「把别人的 host:port 写进 frpUrl」。认领按身份来：先比配置里第一条代理的名字，
 * 同名多条再按 `local_addr` 的落点端口收窄；都对不上、而清单里只剩一条时，那条只可能是自己。
 * 认不出来就不报 —— 宁可这一轮没有 FRP 地址，也不能把别的服务报成这条线路。
 */
function pickRemote(payload, own = {}) {
  if (!payload || typeof payload !== 'object') return '';
  const found = [];
  for (const [type, group] of Object.entries(payload)) {
    if (!Array.isArray(group)) continue;
    for (const entry of group) {
      const addr = publicRemote(type, entry && entry.remote_addr);
      if (addr && addr.includes(':')) found.push({ addr, entry });
    }
  }
  if (!found.length) return '';
  const name = typeof own.name === 'string' ? own.name.trim() : '';
  const port = Number(own.localPort) > 0 ? Number(own.localPort) : 0;
  let pool = found;
  if (name) {
    const byName = found.filter((item) => String((item.entry && item.entry.name) || '').trim() === name);
    if (byName.length) pool = byName;
  }
  if (port) {
    const byPort = pool.filter((item) => proxyLocalPort(item.entry) === port);
    if (byPort.length) pool = byPort;
  }
  return pool.length === 1 ? pool[0].addr : '';
}

/**
 * 从管理接口里认出插件自己那条代理的代理级状态与错误（如 `start error`、`port unavailable`）。
 * 认领口径与 pickRemote 一致：先按名字，再按 local_addr 的落点端口，只有唯一命中才认，
 * 不把用户手加的其它服务的错误当成这条线路。
 */
function pickProxyError(payload, own = {}) {
  if (!payload || typeof payload !== 'object') return '';
  const entries = [];
  for (const group of Object.values(payload)) {
    if (!Array.isArray(group)) continue;
    for (const entry of group) if (entry && typeof entry === 'object') entries.push(entry);
  }
  const name = typeof own.name === 'string' ? own.name.trim() : '';
  const port = Number(own.localPort) > 0 ? Number(own.localPort) : 0;
  let pool = entries;
  if (name) {
    const byName = entries.filter((entry) => String(entry.name || '').trim() === name);
    if (byName.length) pool = byName;
  }
  if (port) {
    const byPort = pool.filter((entry) => proxyLocalPort(entry) === port);
    if (byPort.length) pool = byPort;
  }
  if (pool.length !== 1) return '';
  const entry = pool[0];
  const proxyStatus = String(entry.status || '').trim();
  const proxyError = String(entry.error || '').trim();
  const parts = [];
  if (proxyStatus && !/^running$/i.test(proxyStatus)) parts.push(proxyStatus);
  if (proxyError) parts.push(proxyError);
  return parts.join('：');
}

function describeSpawnFailure(err, binary) {
  const code = err && err.code ? String(err.code) : '';
  const raw = err && err.message ? err.message : String(err || '未知错误');
  const where = binary ? `（${binary}）` : '';
  if (code === 'UNKNOWN') {
    const base = `系统拒绝运行 frpc${where}：可能是安全软件（如 Windows Defender、腾讯电脑管家、360 安全卫士）拦了这个程序，或下载到的版本与本机芯片不符。请换成与本机匹配的 frpc 版本，并检查本机安全策略。`;
    // 只有 Windows 或报错原文明确指向 SAC 才补 SAC 说明；macOS/Linux 的普通 UNKNOWN 不引去改 Windows SAC。
    const sac = process.platform === 'win32' || SMART_APP_CONTROL_TEXT_RE.test(raw)
      ? ` ${smartAppControlHint}`
      : '';
    return `${base}${sac}`;
  }
  if (code === 'ENOEXEC') return `frpc${where} 不是这台机器能执行的程序：文件可能已损坏，或版本/架构不对。请重新获取一份与本机匹配的 frpc。`;
  if (code === 'EFTYPE') return `frpc${where} 与这台机器的系统版本或架构不符（例如 Win10 及以上才能运行）：请换用与本机系统和芯片匹配的 frpc 版本。`;
  // 反馈 4955/4957：这两档最常见的实际原因是杀软/Defender 判风险程序拦下或隔离，要直接给出加排除项的动作。
  if (code === 'EACCES' || code === 'EPERM') {
    return `系统不允许运行 frpc${where}：权限被拒。可能被杀软（如 Windows Defender、腾讯电脑管家、360 安全卫士）判为风险程序拦下，请到安全软件里把该文件加信任 / 排除项（需要管理员权限），再重试。`;
  }
  if (code === 'ENOENT') {
    return `找不到 frpc 可执行文件${where}：它可能已被删除或路径失效；也可能被安全软件（如 Windows Defender、腾讯电脑管家、360 安全卫士）判为风险程序隔离了。请到安全软件里把该文件加信任 / 排除项（需要管理员权限），再重新获取。`;
  }
  return `启动 frpc 失败：${raw}`;
}

/**
 * 进程已经起来、之后被安全软件杀掉时 close 收到的是 NTSTATUS / 调试终止码，不是普通退出码：
 * 0x40010004（DBG_TERMINATE_PROCESS）和 0xC0000005（访问违规）最常见（反馈 5647 的火绒反复
 * 隔离 frpc.exe 属前者）。码可能是 number、十进制字符串或 0x 十六进制字符串，先归一成 uint32
 * 再比对；只有命中这两档才补一句提示，普通退出码（0/1 等）保持原样。
 */
const SECURITY_KILL_EXIT_CODES = new Set([0x40010004, 0xC0000005]);
function describeExitCode(code) {
  let normalized;
  if (typeof code === 'number') normalized = code >>> 0;
  else if (typeof code === 'string') {
    const text = code.trim();
    if (/^0x[0-9a-f]+$/i.test(text)) normalized = parseInt(text.slice(2), 16) >>> 0;
    else if (/^\d+$/.test(text)) normalized = Number(text) >>> 0;
  }
  if (normalized === undefined || !SECURITY_KILL_EXIT_CODES.has(normalized)) return '';
  return '可能被安全软件（如 Windows Defender/火绒等）拦截或隔离，请到安全软件里把该文件加信任/排除项后重试';
}

function frpcPaths(root) {
  // 与 provision 缓存分开，避免换二进制时清掉运行配置。
  const dir = root || path.join(dshHome(), 'frpc-run');
  return {
    dir,
    config: path.join(dir, 'frpc.toml'),
    jsonConfig: path.join(dir, 'frpc.json'),
    enabled: path.join(dir, 'frpc.enabled'),
    instance: path.join(dir, 'frpc.instance.json'),
  };
}

/**
 * 2026-12-27：反馈 8091:23841 —— 运行配置在崩溃/断电后可能整份变成 0x00（TOML 报 U+0000），
 * 旧的启动路径只会把它原样写回、无限退避。这里统一判「这份内容还能不能用」：空、只有空白，
 * 或含 NUL 都算坏；备份文件同样按这个判据过滤，坏备份不当救命稻草。
 */
function isBrokenRunConfig(text) {
  if (typeof text !== 'string') return true;
  if (text.includes('\u0000')) return true;
  return text.trim().length === 0;
}

function createFrpcRunner(options = {}) {
  const paths = frpcPaths(options.root);
  const ensure = typeof options.ensure === 'function' ? options.ensure : ensureFrpc;
  const spawnImpl = typeof options.spawnImpl === 'function' ? options.spawnImpl : spawn;
  const killImpl = typeof options.killImpl === 'function' ? options.killImpl : (pid, signal) => process.kill(pid, signal);
  const portOf = typeof options.portOf === 'function' ? options.portOf : () => null;
  const fsImpl = options.fsImpl || fs;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const adminPort = Number.isInteger(options.adminPort) ? options.adminPort : DEFAULT_ADMIN_PORT;
  const setTimer = options.setTimeoutImpl || setTimeout;
  const clearTimer = options.clearTimeoutImpl || clearTimeout;
  const random = typeof options.random === 'function' ? options.random : Math.random;
  const log = typeof options.log === 'function' ? options.log
    : (...args) => { try { console.warn('[dsh-mobile-plugin] [frpc]', ...args); } catch { /* 日志不反噬 */ } };
  let child = null;
  let binary = '';
  /** 正在获取二进制时的进度：面板据此显示已下载/总字节，而不是只停在「正在启动」。 */
  let download = null;
  let error = '';
  /** 管理接口里自有代理报的代理级原因：与本地启动错误分开存，状态口按优先级透出。 */
  let proxyError = '';
  let startedAt = 0;
  let remoteAddress = '';
  let desired = false;
  let generation = 0;
  let starting = null;
  let retryTimer = null;
  /** 晚连通的补发现定时器；每代只留一个，随进程生命周期撤。 */
  let rediscoverTimer = null;
  let retries = 0;
  /** 已经为哪条路径换过备用名：同一失败只换一次，备用名再失败不再复制。 */
  let healedFrom = '';
  /** 这次运行实际换上的备用路径；两条路径都失败时写进状态文案。 */
  let alternateBinary = '';
  /** 最近一次退出：退出码、两路输出、实际路径，状态里如实带出。 */
  let lastExit = null;
  /** 异步 spawn 失败已经翻译成人话：随后 close 还会来一发，别用退出码把它整段覆盖。 */
  let spawnErrorHint = '';
  let activeAdminPort = adminPort;
  let requestedLocalPort = 0;
  let runningLocalPort = 0;
  let waitingForPort = false;
  let discovery = null;
  /** 最近一次主动停掉的进程时间：它退出要一点时间，短暂占用管理口不能被当成别人的进程。 */
  let stoppedAt = 0;
  let addressListener = typeof options.onRemoteAddress === 'function' ? options.onRemoteAddress : null;
  let addressGoneListener = typeof options.onAddressGone === 'function' ? options.onAddressGone : null;
  /** 已经写进状态的那条地址；进程退出/换代/停止时只撤这一条，不碰用户手填格。 */
  let publishedAddress = '';
  /** 地址被撤回：写回过才算，失败不许反噬进程生命周期。 */
  function withdrawAddress() {
    const address = publishedAddress;
    publishedAddress = '';
    if (!address || !addressGoneListener) return;
    try {
      const returned = addressGoneListener(address);
      if (returned && typeof returned.catch === 'function') returned.catch(() => {});
    } catch { /* 撤回失败不改变进程状态 */ }
  }
  const ensureOptions = () => ({
    binaryPath: typeof options.binaryPathOf === 'function' ? options.binaryPathOf() : '',
    onProgress: (progress) => { download = progress; },
  });
  const exists = (p) => { try { return fsImpl.existsSync(p); } catch { return false; } };
  const isFileAt = (p) => { try { return fsImpl.statSync(p).isFile(); } catch { return false; } };
  const configPath = () => exists(paths.jsonConfig) ? paths.jsonConfig : paths.config;
  const readConfig = () => { try { return fsImpl.readFileSync(configPath(), 'utf8'); } catch { return null; } };
  /**
   * 上一次仍能启动的那份配置：writeRunConfig 每次落盘都同步留一份 .bak（只留干净内容）。
   * 运行配置被写成全 NUL / 空时用它恢复，别让用户重跑一遍搭建（反馈 8091:23841）。
   */
  const readConfigBackup = () => {
    for (const candidate of [paths.config, paths.jsonConfig]) {
      const file = `${candidate}.bak`;
      if (!exists(file)) continue;
      let text;
      try { text = fsImpl.readFileSync(file, 'utf8'); } catch { continue; }
      if (!isBrokenRunConfig(text)) return text;
    }
    return null;
  };
  /** 落盘的运行实例记录：宿主异常退出后还活着的 frpc 靠它认出 pid。 */
  const readInstance = () => {
    try {
      const data = JSON.parse(fsImpl.readFileSync(paths.instance, 'utf8'));
      const pid = Number(data && data.pid);
      if (!Number.isInteger(pid) || pid <= 0) return null;
      return { pid, adminPort: Number(data.adminPort) || 0, startedAt: Number(data.startedAt) || 0 };
    } catch { return null; }
  };
  const writeInstance = (pid, port) => {
    if (!Number.isInteger(pid) || pid <= 0) return;
    try {
      fsImpl.mkdirSync(paths.dir, { recursive: true });
      fsImpl.writeFileSync(paths.instance, JSON.stringify({ pid, adminPort: port, startedAt: Date.now() }));
    } catch { /* 记录写不进去不影响进程本身 */ }
  };
  const clearInstance = () => { try { fsImpl.rmSync(paths.instance, { force: true }); } catch { /* 已经不在 */ } };
  /** 探一次管理口：连不上或超时算端口空着。 */
  async function adminPortInUse(port) {
    if (typeof fetchImpl !== 'function') return false;
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), ADMIN_PROBE_TIMEOUT_MS);
      if (timer && typeof timer.unref === 'function') timer.unref();
    });
    try {
      // probe 标记只给注入的假 fetch 区分「探端口」和「读地址」，真实 fetch 会忽略它。
      const response = await Promise.race([fetchImpl(`http://127.0.0.1:${port}/api/status`, { probe: true }), timeout]);
      return Boolean(response);
    } catch {
      return false;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }
  async function waitPortReleased(port, waitMs) {
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      if (!(await adminPortInUse(port))) return true;
      await new Promise((resolve) => setTimeout(resolve, TAKEOVER_POLL_MS));
    }
    return false;
  }
  /** 旧实例还占着管理口：先 SIGTERM，最多等约 3 秒，还在就 SIGKILL 一次。 */
  async function releaseStaleInstance(pid, port) {
    try { killImpl(pid, 'SIGTERM'); } catch { /* 已经退出 */ }
    if (await waitPortReleased(port, TAKEOVER_WAIT_MS)) return true;
    try { killImpl(pid, 'SIGKILL'); } catch { /* 已经退出 */ }
    return waitPortReleased(port, 1_000);
  }
  /**
   * 启动前看管好管理口：空着照旧启动；被上一份 frpc 占着就先结束它；占着却没有可结束的
   * 进程记录时拒绝启动并说清该怎么做，绝不落进无限退避。
   */
  async function takeOverStaleInstance(port) {
    // 探口和等旧实例退出都可能耗时；中途停止 / 换代就不能再起进程，但处理过程本身不用回滚。
    const entryGen = generation;
    const cancelled = () => generation !== entryGen;
    if (!(await adminPortInUse(port))) {
      if (cancelled()) return false;
      clearInstance();
      return true;
    }
    const record = readInstance();
    const alive = record && (() => { try { killImpl(record.pid, 0); return true; } catch { return false; } })();
    if (!alive) {
      // 刚主动停掉的进程可能还在退出、端口尚未释放：等它收尾，别误判成别人占着。
      if (stoppedAt && Date.now() - stoppedAt < STOPPED_GRACE_MS) {
        clearInstance();
        const released = await waitPortReleased(port, TAKEOVER_WAIT_MS);
        if (cancelled()) return false;
        if (released) return true;
      }
      if (cancelled()) return false;
      clearInstance();
      error = `本机已有一份 frpc 占着管理端口 ${port}，但没有找到可以结束它的进程记录。请先在任务管理器（Windows）或活动监视器（macOS）里结束它，或重启电脑后再试。`;
      return false;
    }
    log(`接管旧实例：管理端口 ${port} 被 pid=${record.pid} 的 frpc 占着，先结束它再启动`);
    const released = await releaseStaleInstance(record.pid, port);
    clearInstance();
    if (cancelled()) return false;
    if (!released) {
      error = `本机已有一份 frpc 占着管理端口 ${port}，尝试结束它但端口没有释放。请先在任务管理器（Windows）或活动监视器（macOS）里手动结束它，或重启电脑后再试。`;
      return false;
    }
    log(`旧实例已结束，管理端口 ${port} 已释放，继续启动`);
    return true;
  }
  const localPort = () => {
    const port = Number(portOf());
    return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 0;
  };

  function status() {
    return {
      available: Boolean(binary), running: Boolean(child), pid: child && child.pid ? child.pid : null,
      binaryPath: binary, alternateBinaryPath: alternateBinary,
      exitCode: lastExit && typeof lastExit.code === 'number' ? lastExit.code : null,
      exitOutput: lastExit ? lastExit.output : '',
      error: proxyError || error, startedAt, configPresent: exists(paths.config) || exists(paths.jsonConfig),
      enabled: exists(paths.enabled), starting: Boolean(starting && !child), retrying: retryTimer !== null,
      waitingForPort, localPort: child ? runningLocalPort : 0, remoteAddress: child ? remoteAddress : '',
      downloadedBytes: download && Number(download.downloadedBytes) > 0 ? Number(download.downloadedBytes) : 0,
      totalBytes: download && Number(download.totalBytes) > 0 ? Number(download.totalBytes) : 0,
    };
  }

  function writeRunConfig(text, port = localPort()) {
    if (isIniConfig(text)) throw new Error('旧 INI 格式不能运行，请让服务商提供 TOML 或 JSON 新格式配置');
    const prepared = withAdminPort(alignLocalPort(text, port), adminPort);
    const json = prepared.trimStart().startsWith('{');
    const target = json ? paths.jsonConfig : paths.config;
    fsImpl.mkdirSync(paths.dir, { recursive: true });
    fsImpl.writeFileSync(target, prepared);
    fsImpl.rmSync(json ? paths.config : paths.jsonConfig, { force: true });
    // 2026-12-27：反馈 8091:23841 —— 每次落盘都留一份干净备份，崩溃把主配置写成全 0 时能自愈。
    if (!isBrokenRunConfig(prepared)) {
      try { fsImpl.writeFileSync(`${target}.bak`, prepared); } catch { /* 备份写不了不影响本次启动 */ }
    }
    return target;
  }

  function saveConfig(text) {
    const target = writeRunConfig(text);
    fsImpl.writeFileSync(paths.enabled, '1');
    return target;
  }

  async function readRemoteAddress(timeoutMs = 8000) {
    if (typeof fetchImpl !== 'function') return '';
    const token = generation;
    const proc = child;
    // 认领判据现读一次当前运行配置：第一条代理就是插件自己那条（alignLocalPort 对齐的也是它）。
    const own = ownProxyOf(readConfig() || '');
    if (!own.localPort) own.localPort = runningLocalPort;
    const deadline = performance.now() + Math.max(500, Number(timeoutMs) || 8000);
    const url = `http://127.0.0.1:${activeAdminPort}/api/status`;
    while (performance.now() < deadline) {
      if (!proc || child !== proc || generation !== token) return '';
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.min(1500, Math.max(1, deadline - performance.now())));
      try {
        const response = await fetchImpl(url, { signal: controller.signal });
        const payload = response && response.ok ? await response.json() : null;
        const addr = pickRemote(payload, own);
        const reportedProxyError = pickProxyError(payload, own);
        if (child !== proc || generation !== token) return '';
        proxyError = reportedProxyError;
        if (addr) {
          remoteAddress = addr;
          // 地址已经拿到，慢速补发现不必再排下一拍。
          stopSlowRediscover();
          const isCurrent = () => desired && child === proc && generation === token;
          if (addressListener && isCurrent()) { publishedAddress = addr; await addressListener(addr, isCurrent); }
          return isCurrent() ? addr : '';
        }
      } catch { /* 管理接口还没起来，继续等。 */ }
      finally { clearTimeout(timer); }
      await new Promise((resolve) => setTimeout(resolve, 350));
    }
    return '';
  }

  function discoverRemoteAddress(timeoutMs = 8000) {
    if (discovery && discovery.proc === child) return discovery.promise;
    const entry = { proc: child, promise: null };
    entry.promise = readRemoteAddress(timeoutMs).finally(() => { if (discovery === entry) discovery = null; });
    discovery = entry;
    return entry.promise;
  }

  /** 慢速补发现只归当代：进程退出、换代、主动停止都得撤掉，别让旧代空转。 */
  function stopSlowRediscover() {
    if (rediscoverTimer !== null) clearTimer(rediscoverTimer);
    rediscoverTimer = null;
  }

  /**
   * 首次发现窗口里没读到地址时继续补取：frpc 晚连通（慢启动、网络抖动）也能拿到公网地址并写回。
   * 一拍 15 秒、最长约 10 分钟，拿到地址或进程生命周期结束即撤；只读管理接口，不解析 frpc 输出。
   */
  function armSlowRediscover(token) {
    if (rediscoverTimer !== null || !addressListener || !child || remoteAddress) return;
    const deadline = Date.now() + SLOW_REDISCOVER_WINDOW_MS;
    const beat = () => {
      rediscoverTimer = null;
      if (!desired || !child || generation !== token || remoteAddress) return;
      if (Date.now() >= deadline) return;
      void readRemoteAddress().then((address) => {
        if (address || !desired || !child || generation !== token || remoteAddress) return;
        if (Date.now() >= deadline) return;
        rediscoverTimer = setTimer(beat, SLOW_REDISCOVER_INTERVAL_MS);
        if (rediscoverTimer && typeof rediscoverTimer.unref === 'function') rediscoverTimer.unref();
      }, () => { /* 补发现本身异常不反噬进程，下一拍接着试 */ });
    };
    rediscoverTimer = setTimer(beat, SLOW_REDISCOVER_INTERVAL_MS);
    if (rediscoverTimer && typeof rediscoverTimer.unref === 'function') rediscoverTimer.unref();
  }

  function scheduleRestart() {
    if (!desired || !exists(paths.enabled) || retryTimer !== null) return;
    const token = generation;
    // 退避表用尽后转固定长间隔继续重试：一次网络风暴耗光机会后穿透不能就此静默死掉。
    const { ms } = nextRestartDelay(retries, { delays: RESTART_DELAYS_MS, random });
    retries += 1;
    retryTimer = setTimer(() => {
      retryTimer = null;
      if (desired && generation === token && exists(paths.enabled)) void launch();
    }, ms);
    if (retryTimer && typeof retryTimer.unref === 'function') retryTimer.unref();
  }

  /**
   * 起一代进程并挂好输出与退出处理：正常启动和备用路径重试共用这一条。
   * 起不来时错误与退避已经排好，调用方直接收手。
   */
  function spawnBinary(binPath, target, port) {
    let proc;
    try {
      proc = spawnImpl(binPath, ['-c', target], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      error = describeSpawnFailure(err, binPath);
      scheduleRestart();
      return false;
    }
    child = proc;
    runningLocalPort = port;
    activeAdminPort = adminPortOf(readConfig(), adminPort);
    writeInstance(proc.pid, activeAdminPort);
    error = '';
    proxyError = '';
    remoteAddress = '';
    startedAt = Date.now();
    lastExit = null;
    spawnErrorHint = '';
    let tail = '';
    for (const stream of [proc.stdout, proc.stderr]) {
      if (!stream || typeof stream.on !== 'function') continue;
      if (typeof stream.setEncoding === 'function') stream.setEncoding('utf8');
      stream.on('data', (chunk) => { tail = (tail + String(chunk)).slice(-1500); });
    }
    if (typeof proc.on !== 'function') return true;
    // spawn 的 EACCES/EPERM/ENOENT 等是异步 error 事件：先记下能照着做的人话，等 close 时再一起收尾。
    proc.on('error', (err) => {
      if (child !== proc) return;
      spawnErrorHint = describeSpawnFailure(err, binPath);
      error = spawnErrorHint;
      withdrawAddress();
    });
    // close 时两路输出已收全，保留 frpc 自己给的退出原因。
    proc.on('close', (code, signal) => {
      if (child !== proc) return;
      const spawnFailure = spawnErrorHint;
      spawnErrorHint = '';
      stopSlowRediscover();
      child = null;
      clearInstance();
      runningLocalPort = 0;
      remoteAddress = '';
      proxyError = '';
      // 进程没了，这条公网地址也跟着没了：先通知状态层撤掉，别让手机继续拨。
      withdrawAddress();
      lastExit = { code, signal: signal || '', output: tail.trim(), path: binPath };
      // 启动即退且 frpc 毫无输出：按那台机器「按映像名拦程序」处理，同一份字节换备用名再试一次。
      if (shouldSwapBinary(code, tail, binPath)) {
        const alt = prepareAlternateBinary(binPath);
        if (alt) {
          healedFrom = binPath;
          alternateBinary = alt;
          log(`frpc 启动即退（code=${code}，无输出），换备用路径重试：${binPath} → ${alt}`);
          spawnBinary(alt, target, port);
          return;
        }
        log(`frpc 启动即退（code=${code}，无输出），备用路径没建成，按原路径退避重试：${binPath}`);
      }
      const lastLine = tail.trim() ? tail.trim().split('\n').pop() : '';
      const exitHint = describeExitCode(code);
      // 同一次失败已经给过加信任/排除项的人话：保留它，只把退出码附在后面，别换成没人话的原始退出。
      if (spawnFailure) {
        error = `${spawnFailure}（frpc 随后退出：code=${code}${signal ? `, ${signal}` : ''}）`;
      } else {
        error = `frpc 已退出（code=${code}${signal ? `, ${signal}` : ''}）${lastLine ? `：${lastLine}` : ''}${exitHint ? `。${exitHint}` : ''}`;
      }
      if (alternateBinary) error += `；两条路径都试过：${binary} 与 ${alternateBinary}`;
      if (alternateBinary) log(error);
      scheduleRestart();
    });
    return true;
  }

  /**
   * 只有「缓存/已装路径启动即退、frpc 一个字都没输出」才换名：这是按映像名拦截的典型样子，
   * 不是配置或网络问题。备用名自身不再换，同一路径也只在第一次失败时换一次，避免无限复制。
   */
  function shouldSwapBinary(code, tailText, binPath) {
    if (typeof code !== 'number' || code === 0) return false;
    if (String(tailText || '').trim()) return false;
    if (Date.now() - startedAt > IMMEDIATE_EXIT_MS) return false;
    if (!binPath || binPath === alternateBinary) return false;
    if (!isFileAt(binPath)) return false;
    return healedFrom !== binPath;
  }

  async function launch() {
    if (child) return status();
    if (starting) { await starting; return status(); }
    const token = ++generation;
    const run = (async () => {
      download = null;
      let raw = readConfig();
      if (raw !== null && isBrokenRunConfig(raw)) {
        // 2026-12-27：反馈 8091:23841 —— 崩溃/断电会把运行配置整份写成 0x00，旧逻辑原样写回、无限退避。
        const backup = readConfigBackup();
        if (backup !== null) {
          raw = backup;
          log('frpc 运行配置损坏（内容为空或全是 NUL），已用上一次可用的备份恢复');
        } else {
          error = 'frpc 运行配置损坏（内容为空或全是 NUL，多是崩溃/断电时写盘异常）：请到面板重新提交 frpc 配置';
          return;
        }
      }
      if (!raw) { error = '还没有导入 frpc 配置'; return; }
      requestedLocalPort = localPort();
      waitingForPort = requestedLocalPort === 0;
      if (waitingForPort) { error = ''; return; }
      let got;
      try { got = await ensure(ensureOptions()); }
      catch (err) { got = { ok: false, message: err && err.message ? err.message : String(err) }; }
      if (!desired || generation !== token) return;
      if (!got || got.ok !== true) {
        error = got && got.message ? got.message : '没拿到 frpc 可执行文件';
        scheduleRestart();
        return;
      }
      // 获取二进制期间监听可能尚未就绪或已经换号，启动前只取这一刻的实绑端口。
      const port = localPort();
      requestedLocalPort = port;
      waitingForPort = port === 0;
      if (waitingForPort) { error = ''; return; }
      let target;
      try { target = writeRunConfig(raw, port); }
      catch (err) { error = `写 frpc 配置失败：${err && err.message ? err.message : err}`; return; }
      // 宿主异常退出会留下还在跑的 frpc 占着管理口：先接管它，否则新进程 bind 失败会被当成普通
      // 异常无限退避，面板一直报没在跑。端口空着时这里什么也不做，行为和原来一样。
      const runAdminPort = adminPortOf(readConfig() || '', adminPort);
      if (!(await takeOverStaleInstance(runAdminPort))) return;
      binary = got.path;
      spawnBinary(binary, target, port);
      // 每代启动都读取实际分配地址；回调拿代次谓词，停止或换代后不能写回旧地址。
      if (addressListener) {
        void discoverRemoteAddress().catch(() => '');
        // 首次窗口没赶上的晚连通由慢速补发现兜住，别让 remoteAddress 永远空着。
        armSlowRediscover(token);
      }
    })();
    starting = run;
    try { await run; }
    finally { if (starting === run) starting = null; }
    return status();
  }

  async function start() {
    if (!desired) { desired = true; retries = 0; }
    if (retryTimer !== null) { clearTimer(retryTimer); retryTimer = null; }
    return launch();
  }

  function stopProcess() {
    generation += 1;
    stopSlowRediscover();
    withdrawAddress();
    if (retryTimer !== null) clearTimer(retryTimer);
    retryTimer = null;
    starting = null;
    const proc = child;
    child = null;
    runningLocalPort = 0;
    remoteAddress = '';
    error = '';
    proxyError = '';
    if (proc) {
      stoppedAt = Date.now();
      clearInstance();
      try { proc.kill('SIGTERM'); } catch { /* 已退出。 */ }
    }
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

  async function stop() {
    desired = false;
    stopProcess();
    requestedLocalPort = 0;
    waitingForPort = false;
    return status();
  }

  return {
    status, start, stop, syncLocalPort, saveConfig, discoverRemoteAddress, readConfig,
    get runId() { return generation; },
    setAddressListener(listener) {
      const current = typeof listener === 'function' ? listener : null;
      addressListener = current;
      if (child && current) {
        void discoverRemoteAddress().catch(() => '');
        // 就地重载时进程已经在跑、不再走 launch：这一次发现落空也要有慢速补发现兜着。
        armSlowRediscover(generation);
      }
      // runner 归稳定外壳、跨代沿用：换代时新代先挂监听、旧代后卸载，这里只摘自己那一份。
      return () => { if (addressListener === current) addressListener = null; };
    },
    setAddressGoneListener(listener) {
      const current = typeof listener === 'function' ? listener : null;
      addressGoneListener = current;
      return () => { if (addressGoneListener === current) addressGoneListener = null; };
    },
    async restart() { await stop(); return start(); },
    async clear() {
      await stop();
      fsImpl.rmSync(paths.enabled, { force: true });
      return status();
    },
    shouldAutoStart() { return exists(paths.enabled) && (exists(paths.config) || exists(paths.jsonConfig)); },
    dispose() { return stop(); },
    _paths: paths,
  };
}

/**
 * 这份 frpc runner 的实现指纹。外壳按它决定换代时沿用还是换新：不变就沿用正在跑的 runner
 * （换代不断 FRP），变了才换新（只有这条线路短暂重连，DSH 本身不重启）。
 */
function frpcFingerprint(dir = __dirname, localFrpcPath = '') {
  const hash = crypto.createHash('sha256');
  for (const rel of ['runner.cjs', 'provision.cjs', '../shared/binary-download.cjs']) {
    try { hash.update(fs.readFileSync(path.join(dir, rel))); } catch { hash.update(rel); }
  }
  hash.update(`\0localFrpcPath=${String(localFrpcPath || '')}`);
  return hash.digest('hex').slice(0, 16);
}

module.exports = { createFrpcRunner, frpcFingerprint, alignLocalPort, withAdminPort, frpcPaths, isIniConfig, adminPortOf, ownProxyOf, pickRemote };
