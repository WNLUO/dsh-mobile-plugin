// 2026-12-05：活跃档位自身的防火墙关着就不再判挡，修 Windows 防火墙误报。
'use strict';

/**
 * 本机防火墙只读探测：这台电脑有没有把「手机连进来」这条路挡住。
 *
 * 只读、不提权、不改规则。查不到的实话是 `null`，「不知道」不许写成「正常」。
 *
 * ## 主要查「放不放行这个程序」，但不忽略端口
 *
 * macOS 与 Windows 的入站规则大多按**程序**（可执行文件路径）挂：用户装完之后第一次被
 * 系统问到「是否允许接受传入连接」，点一次「拒绝」就永久挡着，面板上什么都看不出来。
 * 所以查的对象是 `process.execPath` —— 宿主进程自己的那个可执行文件，不是写死的 `node`
 * （DSH 自带的运行时、nvm 切的版本，路径都不一样）。
 *
 * 但 Windows 的规则也能同时把端口收窄（例如只放行 18787）。端口一漂（首选端口被占、内核
 * 另分一个），老规则还在、程序路径也对得上，可它压根不覆盖新端口——只看程序就会把「实际
 * 被默认规则挡着」报成「放行」。所以程序规则的端口也带回来，跟当前监听端口比一下：收窄到
 * 别的端口的那条不算放行（见 `coversPort`）。macOS 的 `--getappblocked` 天生按程序判，
 * 不涉及端口。
 *
 * ## 三个平台能查到什么，差很远
 *
 * - **macOS**：`socketfilterfw` 两条查询就够，都不用 root —— `--getglobalstate` 回答
 *   防火墙开没开，`--getappblocked <path>` 回答这个程序允不允许接连接。
 * - **Windows**：默认入站全拒，所以「有允许规则」才算放行，没有就是被挡；还要看那条
 *   规则管的是哪个网络类别 —— 笔记本换个 WiFi、系统把那个网判成「公用」时，只放行
 *   「专用」的老规则就不再生效。这就是「出去一趟就连不上、看一眼防火墙又好了」的
 *   真身，所以当前接入的网络类别必须一起查。开关与规则都按**生效策略**（`ActiveStore`）
 *   查，不按本地静态库 —— 见 `WINDOWS_SCRIPT` 上面那条。程序路径可能是中文（装在 `D:\工具\...`
 *   下），脚本开头把 stdout 钉成无 BOM UTF-8：否则 PowerShell 按控制台代码页写出、Node 按
 *   UTF-8 解出乱码，规则路径跟 `process.execPath` 对不上，就误报成「防火墙挡住」。
 * - **Linux**：只能读到「防火墙开着没」（`firewall-cmd --state` 不要 root），
 *   「放行了没」要 root 才读得到 —— 那条我们不碰，一律回 `null`。
 *
 * ## 缓存
 *
 * 每条查询都要 fork 一个进程（Windows 那边还得起 PowerShell），所以结果按
 * `CACHE_TTL_MS` 记着：面板弹窗点开、以及手机上久没来过时的那一次后台查询，
 * 都走同一份。并发的调用共用同一个在飞的 Promise，不叠着开进程。
 */

const { execFile } = require('node:child_process');

/** 单条查询的上限。Windows 起 PowerShell 冷启动就要一两秒，给得比另两个宽。 */
const PROBE_TIMEOUT_MS = { darwin: 3000, win32: 8000, linux: 3000 };
const CACHE_TTL_MS = 30 * 1000;

/** 查不到时的如实形状。`reason` 说明是哪一种查不到，界面据此决定要不要说「查不到」。 */
function unknownFirewall(appPath, reason) {
  return { supported: false, enabled: null, allowsApp: null, appPath: appPath || '', reason };
}

/**
 * macOS 的 `--getglobalstate`：`Firewall is disabled. (State = 0)`。
 *
 * 状态 1 是开、2 是「拦全部非必要入站连接」—— 2 也是开，只是更狠。按数字判，别按
 * 那半句英文：文案会随系统版本变，`State = N` 不会。
 */
function parseDarwinState(text) {
  const hit = /State\s*=\s*(\d+)/.exec(String(text || ''));
  if (!hit) return null;
  return Number(hit[1]) !== 0;
}

/**
 * macOS 的 `--getappblocked <path>`：
 * `Incoming connection to /path is permitted.` / `... is blocked.`
 *
 * 认不出就回 `null`：这句话以外的东西（帮助文本、本地化的译文）都不算答案。
 */
function parseDarwinAppAllowed(text) {
  const value = String(text || '');
  if (/is permitted/i.test(value)) return true;
  if (/is (?:blocked|not allowed)/i.test(value)) return false;
  return null;
}

/** PowerShell 的 JSON 里数组只有一条时会退化成对象，两种都收。 */
function asArray(value) {
  if (Array.isArray(value)) return value;
  return value === null || value === undefined ? [] : [value];
}

/** PowerShell 报上来的条数：读不到是 `null`，不是 0 —— 「一条都没有」和「没读到」是两件事。 */
function countOf(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : null;
}

/**
 * 解析 Windows 那份报告（脚本见 `WINDOWS_SCRIPT`）。
 *
 * 字段全 ASCII：规则里的程序路径、`Allow` / `Block`、`Domain` / `Private` / `Public`、
 * 以及当前接入的网络类别。**不读 DisplayName**：它是用户语言下的可读文案，中文
 * Windows 上根本没有能匹配的稳定值。
 */
function parseWindowsReport(text) {
  const data = JSON.parse(String(text || '').trim());
  const profileObject = data && typeof data === 'object' ? data : {};
  return {
    profiles: asArray(profileObject.profiles).map((item) => ({
      name: String(item && item.name ? item.name : ''),
      enabled: item && item.enabled === true,
    })),
    apps: asArray(profileObject.apps).map((item) => ({
      program: String(item && item.program ? item.program : ''),
      action: String(item && item.action ? item.action : ''),
      enabled: item ? item.enabled !== false : false,
      profile: String(item && item.profile ? item.profile : ''),
      // 规则可能只放行某几个端口（`Any` / `18787` / `1000-2000` / `80,443`）。空串当「不限」。
      localPort: String(item && item.localPort ? item.localPort : ''),
    })),
    activeProfiles: asArray(profileObject.activeProfiles).map((item) => String(item)),
    // 这两个计数只用来区分「一条放行规则都没有」和「规则压根没读出来」，见 `decideWindowsAllows`。
    filters: countOf(profileObject.filters),
    rules: countOf(profileObject.rules),
  };
}

/** Windows 路径比较不分大小写、允许带引号。 */
function sameWindowsPath(a, b) {
  const left = String(a || '').replace(/^"|"$/g, '').trim().toLowerCase();
  const right = String(b || '').replace(/^"|"$/g, '').trim().toLowerCase();
  return left !== '' && left === right;
}

/**
 * 规则管的是不是当下这条网络。
 *
 * `Profile` 是 `Any`、或者与当前接入的类别有交集，才算生效 —— `Domain,Private` 这种
 * 逗号串是真实存在的写法（用户在「允许在专用网络」那个勾里选的）。读不到当前类别
 * 时按「管」算：宁可漏报一次「被挡」，也不要凭空说人家被挡。
 */
function windowsRuleApplies(profileField, activeProfiles) {
  const field = String(profileField || '').trim();
  if (field === '' || /^any$/i.test(field)) return true;
  if (!Array.isArray(activeProfiles) || activeProfiles.length === 0) return true;
  const scopes = field.split(',').map((item) => item.trim().toLowerCase()).filter(Boolean);
  return scopes.some((scope) => activeProfiles.some((active) => String(active).trim().toLowerCase() === scope));
}

/**
 * 规则放行的端口覆不覆盖当前真正在听的那个端口。
 *
 * 规则可能把端口收窄成 `18787` 这种固定值。端口漂走之后（首选端口被占、内核另分一个），
 * 老规则还在、程序路径也对得上，但它压根不覆盖新端口——只看程序路径会把「实际被挡」
 * 报成「放行」。所以带端口比一下：`Any` / 空串算不限；当前端口不知道（0）时不收窄，
 * 宁可漏报也不凭空说人家被挡。
 */
function coversPort(localPort, port) {
  const field = String(localPort || '').trim();
  if (field === '' || /^any$/i.test(field)) return true;
  if (!Number.isInteger(port) || port <= 0) return true;
  const tokens = field.split(/[,\s]+/).filter(Boolean);
  return tokens.some((token) => {
    const range = /^(\d+)-(\d+)$/.exec(token);
    if (range) {
      const lo = Number(range[1]);
      const hi = Number(range[2]);
      return port >= Math.min(lo, hi) && port <= Math.max(lo, hi);
    }
    return Number(token) === port;
  });
}

/**
 * Windows 上的「放行」是个模型判断，不是一条规则。
 *
 * 顺序：显式 Block 优先 → 有生效中、且端口也覆盖当前监听端口的 Allow → 防火墙开着却没有
 * 规则 = 默认拒绝（这是第一次弹框点了取消之后的样子）→ 防火墙关着 = 不挡。
 *
 * 只有「确实一条这个程序的规则都没有」才走默认拒绝。查到了过滤器却一条规则都没关联上，
 * 是查询出了问题，回 `null`（查不到）—— 报「挡住了」会把人引去关防火墙、加重复规则，
 * 真正的原因反而被盖住。
 *
 * `report.port` 是宿主当前监听的那个端口：规则收窄到别的端口时不算放行；缺省（0）时不按
 * 端口收窄，跟旧行为一致。
 */
function decideWindowsAllows(report) {
  if (!report || !Array.isArray(report.apps)) return null;
  // 只看「当前接入档位自己」的开关：Public 开着、Private 关着，网卡又落在 Private 时，
  // 这条连接压根没被防火墙管，不能拿 Public 的开关和规则去判挡（反馈 2697:7982）。
  // 读不到当前档位时退回旧口径（任一档位开着），跟 windowsRuleApplies 的保守约定一致。
  const active = Array.isArray(report.activeProfiles)
    ? report.activeProfiles.map((item) => String(item || '').trim().toLowerCase()).filter(Boolean)
    : [];
  const profiles = Array.isArray(report.profiles) ? report.profiles : [];
  const enabled = active.length > 0
    ? profiles.some((item) => item && item.enabled === true
      && active.includes(String(item.name || '').trim().toLowerCase()))
    : profiles.some((item) => item && item.enabled === true);
  if (!enabled) return true;
  if (countOf(report.filters) > 0 && countOf(report.rules) === 0) return null;
  const port = Number.isInteger(report.port) ? report.port : 0;
  const hits = report.apps.filter((item) => item.program && sameWindowsPath(item.program, report.appPath));
  const live = hits.filter((item) => item.enabled !== false
    && windowsRuleApplies(item.profile, report.activeProfiles)
    && coversPort(item.localPort, port));
  if (live.some((item) => /block/i.test(item.action))) return false;
  if (live.some((item) => /allow/i.test(item.action))) return true;
  return false;
}

/**
 * Windows 那份 PowerShell。
 *
 * 三个要点：
 * 1. `Get-NetFirewallApplicationFilter -Program <path>` 是**服务端过滤**，只回这个程序
 *    的过滤条件；换成枚举全部规则再逐条 join 会有几百次 CIM 查询，第一次跑要好几秒。
 * 2. 输出必须是 JSON 且全 ASCII —— `netsh` 的文字输出会跟着系统语言变，中文 Windows
 *    上没有办法稳定匹配。
 * 3. 每一条查询都写死 `-PolicyStore ActiveStore`。不带这个参数时 PowerShell 读的是
 *    本地静态库（PersistentStore），而它**不含组策略下发的开关与规则**：组策略管着的
 *    机器上，系统界面显示的防火墙开着，按本地库读出来三个 profile 可能全是「关」
 *    —— 用户看到的「实际防火墙开着、自检说关着」就是这一条；反过来，组策略下发的
 *    放行规则也会被漏掉、报成「挡住」。
 * 4. 从**应用过滤器**反查规则：过滤器对象上的 `Name` 恒为空（规则 ID 不在那儿），拿它当
 *    规则名去查，一条都查不到 —— 于是「明明放行了」被报成「挡住了」。正确的是问「这个
 *    过滤器属于哪几条规则」（`-AssociatedNetFirewallApplicationFilter`），见下面注释。
 * 5. `$ErrorActionPreference = "Stop"`：查询本身失败（权限、服务没起）时必须**整个失败**。
 *    PowerShell 默认只是往错误流写一行接着往下跑，那样循环一条不转，结果跟「这台没有
 *    放行规则」一模一样 —— 正是误报的来源。
 */
const WINDOWS_SCRIPT = [
  '$ErrorActionPreference = "Stop";',
  // PS 5.1 在中文系统上按控制台代码页（GBK）写 stdout，Node 按 UTF-8 解码会把中文路径变
  // U+FFFD，规则里的程序路径就跟 process.execPath 对不上、误报「被挡」。先钉成无 BOM UTF-8。
  '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false);',
  '$path = $env:DSH_FIREWALL_PROGRAM;',
  '$profiles = @(Get-NetFirewallProfile -PolicyStore ActiveStore | ForEach-Object { @{ name = "$($_.Name)"; enabled = [bool]$_.Enabled } });',
  // 读不到当前接入的网络类别不算失败：`windowsRuleApplies` 会按「管」算，没必要因此整条查不到。
  '$active = @();',
  'try { $active = @(Get-NetConnectionProfile | ForEach-Object { $c = "$($_.NetworkCategory)"; if ($c -eq "DomainAuthenticated") { "Domain" } else { $c } }) } catch {}',
  '$apps = @();',
  '$filters = @(Get-NetFirewallApplicationFilter -PolicyStore ActiveStore -Program $path);',
  '$rules = 0;',
  'foreach ($f in $filters) {',
  '  foreach ($r in @($f | Get-NetFirewallRule -PolicyStore ActiveStore)) {',
  '    $rules = $rules + 1;',
  // 出站规则跟「手机连进来」无关；混进来会把「没有入站放行」看成「有规则」。
  '    if ("$($r.Direction)" -ne "Inbound") { continue; }',
  // 规则若把端口收窄了（只放行 18787 这种），要把那个端口带回来；否则光看程序路径会
  // 把「端口漂走后的旧规则」当成还放行，真实阻塞被盖住。
  '    $pf = $r | Get-NetFirewallPortFilter -PolicyStore ActiveStore;',
  '    $apps += @{ program = "$($f.Program)"; action = "$($r.Action)"; enabled = ("$($r.Enabled)" -eq "True"); profile = "$($r.Profile)"; localPort = "$($pf.LocalPort)" }',
  '  }',
  '}',
  '@{ profiles = $profiles; apps = $apps; filters = $filters.Count; rules = $rules; activeProfiles = $active } | ConvertTo-Json -Depth 6 -Compress',
].join(' ');

/** 默认执行器：只跑写死的可执行文件与参数，超时杀进程，输出按 UTF-8 收。 */
function defaultExec(command, args, options) {
  return new Promise((resolve) => {
    execFile(command, args, {
      timeout: options.timeoutMs,
      maxBuffer: 1024 * 1024,
      encoding: 'utf8',
      windowsHide: true,
      env: options.env,
    }, (error, stdout, stderr) => {
      const failed = Boolean(error);
      resolve({
        code: failed ? (typeof error.code === 'number' ? error.code : -1) : 0,
        stdout: typeof stdout === 'string' ? stdout : '',
        stderr: typeof stderr === 'string' ? stderr : '',
        error: failed ? (error.killed ? 'TIMEOUT' : (error.code === 'ENOENT' ? 'NO_COMMAND' : 'FAILED')) : null,
      });
    });
  });
}

/**
 * 查一次防火墙。`exec` 与 `platform` 可注入，守卫才不用真去 fork 进程。
 *
 * @param {{platform?: string, execPath?: string, port?: number, exec?: Function}} [options]
 * @returns {Promise<{supported: boolean, enabled: boolean|null, allowsApp: boolean|null,
 *   appPath: string, reason: string|null}>}
 */
async function probeFirewall(options = {}) {
  const platform = options.platform || process.platform;
  const execPath = options.execPath || process.execPath || '';
  const port = Number.isInteger(options.port) ? options.port : 0;
  const exec = options.exec || defaultExec;
  const timeoutMs = PROBE_TIMEOUT_MS[platform] || 3000;

  if (platform === 'darwin') {
    const socketfilter = '/usr/libexec/ApplicationFirewall/socketfilterfw';
    // getappblocked 要的是这个程序本身；拿不到就退成查全局，别把一个空参数递过去。
    const blockedArgs = execPath ? [socketfilter, ['--getappblocked', execPath]] : null;
    const [state, app] = await Promise.all([
      exec(socketfilter, ['--getglobalstate'], { timeoutMs }),
      blockedArgs ? exec(blockedArgs[0], blockedArgs[1], { timeoutMs }) : Promise.resolve(null),
    ]);
    if (state.error === 'NO_COMMAND') return unknownFirewall(execPath, 'no-command');
    if (state.error === 'TIMEOUT') return unknownFirewall(execPath, 'timeout');
    const enabled = parseDarwinState(state.stdout);
    const allowsApp = app && !app.error ? parseDarwinAppAllowed(app.stdout) : null;
    if (enabled === null && allowsApp === null) return unknownFirewall(execPath, 'parse-failed');
    return { supported: true, enabled, allowsApp, appPath: execPath, reason: null };
  }

  if (platform === 'win32') {
    const result = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_SCRIPT], {
      timeoutMs,
      env: { ...process.env, DSH_FIREWALL_PROGRAM: execPath },
    });
    if (result.error === 'NO_COMMAND') return unknownFirewall(execPath, 'no-command');
    if (result.error === 'TIMEOUT') return unknownFirewall(execPath, 'timeout');
    // 脚本是 `$ErrorActionPreference = "Stop"`：查询本身失败就没有 JSON，如实报查不到。
    if (result.error) return unknownFirewall(execPath, 'parse-failed');
    let report = null;
    try {
      report = parseWindowsReport(result.stdout);
    } catch {
      return unknownFirewall(execPath, 'parse-failed');
    }
    if (report.profiles.length === 0) return unknownFirewall(execPath, 'parse-failed');
    const allowsApp = decideWindowsAllows({ ...report, appPath: execPath, port });
    if (allowsApp === null) return unknownFirewall(execPath, 'parse-failed');
    return {
      supported: true,
      enabled: report.profiles.some((item) => item.enabled === true),
      allowsApp,
      appPath: execPath,
      reason: null,
    };
  }

  if (platform === 'linux') {
    // 只能读「开着没」：firewalld 的状态查询不要 root，规则读取要 root。
    const firewalld = await exec('firewall-cmd', ['--state'], { timeoutMs });
    if (!firewalld.error) {
      // 只认整句 `running`：它另一句回答是 `not running`，用 /running/ 去配会把两句认成一句。
      const running = String(firewalld.stdout || '').trim().toLowerCase() === 'running';
      return { supported: true, enabled: running, allowsApp: null, appPath: execPath, reason: null };
    }
    if (firewalld.error === 'TIMEOUT') return unknownFirewall(execPath, 'timeout');
    const unit = await exec('systemctl', ['is-active', 'firewalld'], { timeoutMs });
    if (unit.error === 'NO_COMMAND') return unknownFirewall(execPath, 'no-command');
    if (!unit.error) {
      const active = String(unit.stdout || '').trim() === 'active';
      return { supported: true, enabled: active, allowsApp: null, appPath: execPath, reason: null };
    }
    return unknownFirewall(execPath, 'parse-failed');
  }

  return unknownFirewall(execPath, 'unsupported');
}

/** 缓存：同一份结果给面板弹窗与后台那一次共用。`pending` 让并发调用不叠着开进程。 */
let cache = null;
let pending = null;

/**
 * 带缓存的取法。`force` 只由「重新自检」那颗按钮用。
 *
 * @param {{force?: boolean, platform?: string, execPath?: string, port?: number, exec?: Function}} [options]
 */
async function readFirewall(options = {}) {
  const now = Date.now();
  // 端口也算进 key：端口漂移后（同一次会话里换了监听端口）别把上一个端口的结果复用下来。
  const key = `${options.platform || process.platform}|${Number.isInteger(options.port) ? options.port : ''}`;
  if (!options.force && cache && now - cache.at < CACHE_TTL_MS && cache.key === key) {
    return cache.value;
  }
  if (pending) return pending;
  pending = probeFirewall(options)
    .catch(() => unknownFirewall(options.execPath || process.execPath || '', 'parse-failed'))
    .then((value) => {
      cache = { at: Date.now(), key, value };
      pending = null;
      return value;
    });
  return pending;
}

/** 守卫用：清掉缓存，别让上一条用例的结果漏到下一条。 */
function resetFirewallCache() {
  cache = null;
  pending = null;
}

module.exports = {
  PROBE_TIMEOUT_MS,
  CACHE_TTL_MS,
  WINDOWS_SCRIPT,
  parseDarwinState,
  parseDarwinAppAllowed,
  parseWindowsReport,
  windowsRuleApplies,
  decideWindowsAllows,
  probeFirewall,
  readFirewall,
  resetFirewallCache,
  unknownFirewall,
};
