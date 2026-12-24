// 只读账号快照：把 CLI 的 status / show 三张清单归一成面板能直接画的结构，不写配置、不建隧道。
// 2026-12-21：流量读不出不再无条件提示升级，按 status 里的真实客户端版本判断；低于 4.1.1 才提示升级，否则中性提示。
'use strict';

/**
 * ZeroNews 是账号制内网穿透，客户端一登录就能通过官方 CLI 读到「这台机器 + 整个账号」的现状：
 * `status --json`（登录 / 连接、client_id、节点、主机、版本、心跳、套餐、账号）、`show devices`、
 * `show tunnels`、`show domains`、`show traffic`（4.1.1 起）。
 *
 * 这里只做「读 + 归一」，字段按官方 JSON 真实形状挑、缺字段给空值，不让界面出现 undefined。定位
 * 可执行文件走 provision 的 locate（只找不下），客户端没装就如实回 available:false，绝不顺手下载。
 * 官方 CLI 与本地 API 都没暴露「隧道 / 设备」的配额上限，只有套餐名与已用数量，所以只给这两项、
 * 不编造上限。流量相反：CLI 直接给总量与已用量，照原样透出，只在两个数都读得出时标是否超出
 * （超出会被限速，是「连上了却很慢」最常见的解释）。
 */

const { execFile } = require('node:child_process');
const path = require('node:path');

const { locateZeroNews, withWorkDir } = require('./provision.cjs');
const { loginErrorHint, friendlyAuthError } = require('./login-error.cjs');

const DEFAULT_TIMEOUT_MS = 15_000;

/** 统一跑一条 CLI 命令：拿到 stdout / stderr / 退出码，不抛异常（登录过期等按空结果处理）。 */
function defaultRun(binary, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(binary, args, {
      timeout: opts.timeoutMs || DEFAULT_TIMEOUT_MS,
      cwd: opts.cwd || path.dirname(binary),
      maxBuffer: 1 << 20,
      windowsHide: true,
    }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
      resolve({ code, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

/** 命令行里可能夹着日志行；只取第一对花括号之间的 JSON。解析不出就 null。 */
function parseJson(text) {
  const raw = String(text || '').trim();
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(raw.slice(start, end + 1)); } catch { return null; }
}

function str(value) {
  return typeof value === 'string' ? value : (value === null || value === undefined ? '' : String(value));
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function bool(value) {
  return value === true || value === 'true';
}

/** `{total, items}` 这一层的 items，认不出就给空数组。 */
function itemsOf(page) {
  if (!page || typeof page !== 'object') return [];
  return Array.isArray(page.items) ? page.items : [];
}

/** 总数优先用 CLI 的 total（分页时它才是全量），没有再退回本页条数。 */
function totalOf(page, items) {
  if (page && typeof page === 'object' && page.total !== undefined) {
    const n = Number(page.total);
    if (Number.isFinite(n)) return n;
  }
  return items.length;
}

/** 流量字符串里的单位换算成字节数：`1.41 GiB` → 1513975972。认不出就 0。 */
const SIZE_UNITS = {
  B: 1, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12,
  KIB: 1024, MIB: 1024 ** 2, GIB: 1024 ** 3, TIB: 1024 ** 4,
};

function sizeBytes(value) {
  const match = /^\s*([\d.]+)\s*([A-Za-z]+)\s*$/.exec(String(value || ''));
  if (!match) return 0;
  const unit = SIZE_UNITS[match[2].toUpperCase()];
  const amount = Number(match[1]);
  if (!unit || !Number.isFinite(amount)) return 0;
  return Math.round(amount * unit);
}

/**
 * `show traffic --json` 归一。官方回的键是中文（`总流量` / `已使用流量`），值自带单位，
 * 照原样显示，别自己换算成别的单位。老客户端没有这条命令、或键名变了，一律给 null，
 * 面板据此不显示这一行。
 */
function normalizeTraffic(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const total = str(raw['总流量']).trim();
  const used = str(raw['已使用流量']).trim();
  if (!total && !used) return null;
  const totalBytes = sizeBytes(total);
  const usedBytes = sizeBytes(used);
  return { total, used, totalBytes, usedBytes, over: totalBytes > 0 && usedBytes > totalBytes };
}

/** status --json 归一到面板用的字段。 */
function normalizeClient(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    login: bool(raw.login),
    loginPending: bool(raw.login_pending),
    loginError: str(raw.login_error),
    configured: bool(raw.configured),
    connected: bool(raw.connected),
    clientId: str(raw.client_id),
    node: str(raw.cloud_server_addr),
    hostname: str(raw.hostname),
    os: str(raw.os),
    arch: str(raw.arch),
    version: str(raw.version),
    endpointCount: num(raw.endpoint_count),
    lastPongAt: str(raw.last_pong_at),
    clientEnabled: raw.client_enabled !== false,
  };
}

/**
 * 客户端版本是否低于指定最低版本。只比点分段数字，不引依赖，口径与仓里 compareVersion 一致。
 * 版本号拿不到（空串 / 解析不出）时返回 false —— 宁可给中性提示，也不误报升级。
 */
function versionBelow(version, minimum) {
  const parse = (value) => String(value || '').split('.').map((part) => Number.parseInt(part, 10));
  const left = parse(version);
  if (!Number.isFinite(left[0])) return false;
  const right = parse(minimum);
  for (let i = 0; i < 3; i += 1) {
    const x = Number.isFinite(left[i]) ? left[i] : 0;
    const y = Number.isFinite(right[i]) ? right[i] : 0;
    if (x !== y) return x < y;
  }
  return false;
}

function normalizeAccount(raw) {
  if (!raw || typeof raw !== 'object') return { planName: '', userId: '', userTel: '' };
  return {
    planName: str(raw.plan_name),
    userId: str(raw.user_id),
    userTel: str(raw.user_tel),
  };
}

function normalizeDevice(row) {
  if (!row || typeof row !== 'object') return null;
  const id = str(row.id);
  if (!id) return null;
  return {
    id,
    name: str(row.custom_name) || str(row.name),
    hostname: str(row.hostname),
    os: str(row.os),
    arch: str(row.arch),
    version: str(row.version),
    ip: str(row.ip),
    online: bool(row.is_online),
    enabled: bool(row.enabled),
    createdAt: str(row.created_at),
    edgeNode: str(row.edge_node_name),
    workspace: str(row.workspace && row.workspace.name),
  };
}

/** 隧道第一个转发后端指向的本机地址（面板只显示一条，够用且不吓人）。 */
function tunnelLocal(row) {
  const rules = Array.isArray(row.route_rules) ? row.route_rules : [];
  for (const rule of rules) {
    const forwards = Array.isArray(rule.forward_rules) ? rule.forward_rules : [];
    for (const fwd of forwards) {
      const endpoints = fwd && fwd.load_balance_policy && fwd.load_balance_policy.backend_endpoints;
      if (!Array.isArray(endpoints)) continue;
      for (const ep of endpoints) {
        const port = Number(ep && ep.local_port);
        if (Number.isFinite(port) && port > 0) {
          const ip = str(ep.local_ip) || '127.0.0.1';
          return `${ip}:${port}`;
        }
      }
    }
  }
  return '';
}

/** 隧道的公网地址：自有域名优先，否则子域 + 根域。 */
function tunnelDomain(row) {
  const self = str(row.self_hosted_domain);
  if (self) return self;
  const sub = str(row.subdomain);
  const root = str(row.root_domain && row.root_domain.domain);
  if (sub && root) return `${sub}.${root}`;
  return sub || root;
}

function normalizeTunnel(row) {
  if (!row || typeof row !== 'object') return null;
  const id = str(row.id);
  if (!id) return null;
  return {
    id,
    type: str(row.type).toUpperCase(),
    feature: str(row.feature),
    mode: str(row.mode),
    domain: tunnelDomain(row),
    enabled: bool(row.enabled),
    bw: num(row.bw),
    status: str(row.status),
    local: tunnelLocal(row),
    createdAt: str(row.created_at),
    lastSyncedAt: str(row.last_synced_at),
  };
}

function normalizeDomain(row) {
  if (!row || typeof row !== 'object') return null;
  const id = str(row.id);
  if (!id) return null;
  const sub = str(row.subdomain);
  const root = str(row.root_domain && row.root_domain.domain);
  return {
    id,
    fqdn: str(row.cname_domain) || (sub && root ? `${sub}.${root}` : (sub || root)),
    type: str(row.type),
    status: str(row.status),
    enabled: bool(row.enabled),
    portCount: Array.isArray(row.ports) ? row.ports.length : 0,
  };
}

function compact(list) {
  return list.filter(Boolean);
}

/** 客户端没装 / 没登录时的统一空壳：字段齐全，让界面照常渲染。 */
function emptySnapshot(extra = {}) {
  return {
    ok: true,
    available: true,
    login: false,
    loginPending: false,
    loginError: '',
    resourcesLoaded: false,
    error: '',
    client: null,
    account: { planName: '', userId: '', userTel: '' },
    counts: { tunnels: 0, devices: 0, domains: 0 },
    traffic: null,
    tunnels: [],
    devices: [],
    domains: [],
    ...extra,
  };
}

/**
 * @param {object} [options]
 * @param {() => Promise<{ok:boolean,path:string}>} [options.locate] 定位已装客户端（只找不下）
 * @param {(bin:string,args:string[],opts:object)=>Promise<{code:number,stdout:string,stderr:string}>} [options.run] 命令执行注入
 * @param {number} [options.timeoutMs] 单条命令超时
 */
function createZeroNewsAccountReader(options = {}) {
  const locate = typeof options.locate === 'function' ? options.locate : locateZeroNews;
  const run = typeof options.run === 'function' ? options.run : defaultRun;
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_TIMEOUT_MS;

  async function runJson(binary, args) {
    const result = await run(binary, withWorkDir(args, binary), { timeoutMs });
    return { parsed: parseJson(result && result.stdout), result };
  }

  async function read() {
    let found = null;
    try { found = await locate(); } catch { found = null; }
    if (!found || !found.ok || !found.path) {
      return emptySnapshot({ available: false, error: '' });
    }
    const binary = found.path;
    const { parsed: status, result: statusResult } = await runJson(binary, ['status', '--json']);
    const client = normalizeClient(status);
    const account = normalizeAccount(status);
    const loggedIn = Boolean(client && client.login);
    if (!loggedIn) {
      // 把「正在等确认」和「明确失败原因」一并交给面板：否则用户只看到「没登录」，
      // 分不清是还差浏览器一步，还是配额满了 / 被拒了。JSON 里没有 login_error 时，
      // 再从 stderr / stdout 原文里认一遍（有些失败只打在 stderr，例如 client count limit）。
      const rawError = `${(statusResult && statusResult.stderr) || ''}\n${(statusResult && statusResult.stdout) || ''}`.trim();
      const loginError = loginErrorHint(client && client.loginError) || friendlyAuthError(rawError);
      return emptySnapshot({
        available: true,
        login: false,
        loginPending: Boolean(client && client.loginPending),
        loginError,
        client,
        account,
        resourcesLoaded: false,
      });
    }
    // 几张清单彼此独立，一起拉；某一张读失败就空着，不把整页带崩。
    // 流量是 4.1.1 才有的命令，老客户端执行它只会打帮助文本、照样退 0。
    const [devicesRes, tunnelsRes, domainsRes, trafficRes] = await Promise.all([
      runJson(binary, ['show', 'devices', '--json']),
      runJson(binary, ['show', 'tunnels', '--json']),
      runJson(binary, ['show', 'domains', '--json']),
      runJson(binary, ['show', 'traffic', '--json']),
    ]);
    const deviceItems = itemsOf(devicesRes.parsed);
    const tunnelItems = itemsOf(tunnelsRes.parsed);
    const domainItems = itemsOf(domainsRes.parsed);
    // 流量读不出可能是老客户端没有这条命令，也可能是新客户端数据为空 / 形状变了；
    // 只有确认真实版本低于 4.1.1 才提示升级，否则给中性提示，别和页面上的版本号自相矛盾。
    const traffic = normalizeTraffic(trafficRes.parsed);
    const legacyTraffic = traffic === null;
    const needsUpgrade = legacyTraffic && versionBelow(client.version, '4.1.1');
    const failed = [devicesRes, tunnelsRes, domainsRes].some((r) => !r.parsed);
    return {
      ok: true,
      available: true,
      login: true,
      resourcesLoaded: !failed,
      error: failed ? 'part of account data could not be loaded'
        : (needsUpgrade ? '本机 ZeroNews 客户端版本过旧，请升级到 4.1.1 后才能读取流量用量'
          : (legacyTraffic ? '流量用量暂不可用' : '')),
      client,
      account,
      counts: {
        devices: totalOf(devicesRes.parsed, deviceItems),
        tunnels: totalOf(tunnelsRes.parsed, tunnelItems),
        domains: totalOf(domainsRes.parsed, domainItems),
      },
      traffic,
      devices: compact(deviceItems.map(normalizeDevice)),
      tunnels: compact(tunnelItems.map(normalizeTunnel)),
      domains: compact(domainItems.map(normalizeDomain)),
    };
  }

  return { read };
}

module.exports = {
  DEFAULT_TIMEOUT_MS, parseJson, normalizeClient, normalizeAccount, normalizeDevice,
  normalizeTunnel, normalizeDomain, normalizeTraffic, sizeBytes, tunnelLocal, tunnelDomain,
  createZeroNewsAccountReader,
};
