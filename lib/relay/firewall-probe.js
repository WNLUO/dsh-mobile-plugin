// 2026-12-31：反馈 9674 —— 端口规则读不到时不再拿程序级结论冒充放行，allowsApp 降为 null 落 unknown。
// 2026-12-31：Windows 防火墙自检补协议维度——同一程序的 UDP 入站 Block 不再算作挡住 TCP 51887。
// 2026-12-21：端口规则读取要提权，按程序级 / 端口级分段降级；读不到端口规则不再整段 parse-failed。
// 2026-12-21：说明里点明自检查的是宿主自己，不替 dsh-tailcat-host.exe 的入站放行背书。
// 2026-12-18：反馈 4951 —— 按程序查过滤器没有匹配项时单独兜住 NotFound，别让纯端口规则那段永远走不到。
// 2026-12-15：按端口放行的入站规则（引导页给的 -LocalPort 命令）也纳入自检，修首次配对误报被挡。
// 2026-12-05：活跃档位自身的防火墙关着就不再判挡，修 Windows 防火墙误报。
'use strict';

/**
 * 本机防火墙只读探测：这台电脑有没有把「手机连进来」这条路挡住。只读、不提权、不改规则；
 * 查不到就回 `null`，「不知道」不许写成「正常」。Windows 上程序级与端口级分开降级：
 * 按 exe 路径查规则通常不要提权，`Get-NetFirewallPortFilter` 读 ActiveStore 的端口规则要提权；
 * 被拒时只标 `portRulesUnreadable`，并把 `allowsApp` 降为 `null`（端口可能收窄，或纯端口放行规则
 * 压根没读到，程序级结论不可信），别把整段探测说成「解析失败」，也别冒充「已放行」。
 *
 * 查的是**宿主自己这个程序**的放行（`process.execPath`），**不是**打洞
 * 助手 `dsh-tailcat-host.exe`：助手的入站规则没加时，这里照样可能回「放行」。那个「已放行」只
 * 说明宿主没被防火墙挡，不代表 P2P 能打洞——助手要单独按程序放行，见引导页 Windows 步骤。
 *
 * Windows 还要认**只按端口**放行的入站规则：两端入站规则大多按可执行文件
 * 路径挂，用户装完第一次被系统问到「是否允许传入连接」点一次「拒绝」就永久挡着，面板上看不出来，
 * 所以查 `process.execPath`（宿主进程自己那个文件，不是写死的 `node`）。Windows 规则还能把端口
 * 收窄（例如只放行 18787）：端口一漂，老规则还在、路径也对得上却不覆盖新端口，只看程序会把「被
 * 默认规则挡着」报成「放行」，所以程序规则的端口也要跟当前监听端口比（见 `coversPort`）。
 *
 * 反过来，本仓 Windows 引导给用户的是 `New-NetFirewallRule -LocalPort {port}` —— 不带 `-Program`，
 * 压根没有应用过滤器，原来那套按程序反查看不见它，照做之后自检仍报「被挡」（反馈 3930），首次
 * 配对就卡在这。所以这类纯端口规则单独查回来，跟程序规则走同一把尺子（Action / Profile / 端口）。
 *
 * 三平台差很远：macOS 两条 `socketfilterfw` 命令就够、不用 root；Windows 默认入站全拒，「有允许
 * 规则」才算放行，还要看规则管的网络类别——换 WiFi 被判「公用」时只放行「专用」的老规则就不再
 * 生效，所以开关与规则按**生效策略**（`ActiveStore`）查，不按本地静态库；程序路径可能是中文，
 * 脚本开头必须把 stdout 钉成无 BOM UTF-8，否则路径跟 `process.execPath` 对不上、误报「被挡」。
 * Linux 只读得到防火墙开没开，「放行了没」要 root —— 一律回 `null`。
 * 每条查询都要 fork 进程（Windows 还得起 PowerShell），结果按 `CACHE_TTL_MS` 记着，并发调用共用
 * 同一个在飞的 Promise。
 */

const { execFile } = require('node:child_process');

/** 单条查询的上限。Windows 起 PowerShell 冷启动就要一两秒，给得比另两个宽。 */
const PROBE_TIMEOUT_MS = { darwin: 3000, win32: 8000, linux: 3000 };
const CACHE_TTL_MS = 30 * 1000;

/** 查不到时的如实形状。`reason` 说明是哪一种查不到，界面据此决定要不要说「查不到」。 */
function unknownFirewall(appPath, reason) {
  return {
    supported: false,
    enabled: null,
    allowsApp: null,
    appPath: appPath || '',
    reason,
    // 整段没读成时端口规则同样「不知道」：不许写成 false 冒充满意。
    portRulesUnreadable: null,
  };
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
      // 协议（TCP / UDP / Any）：手机连进来走 TCP，UDP 专属规则不参与这条连接的判断。
      protocol: String(item && item.protocol ? item.protocol : ''),
    })),
    // 只按端口放行的入站规则：没有程序过滤条件，不能并进 apps（那边要求 program 路径匹配）。
    portRules: asArray(profileObject.portRules).map((item) => ({
      action: String(item && item.action ? item.action : ''),
      enabled: item ? item.enabled !== false : false,
      profile: String(item && item.profile ? item.profile : ''),
      localPort: String(item && item.localPort ? item.localPort : ''),
      protocol: String(item && item.protocol ? item.protocol : ''),
    })),
    activeProfiles: asArray(profileObject.activeProfiles).map((item) => String(item)),
    // 这两个计数只用来区分「一条放行规则都没有」和「规则压根没读出来」，见 `decideWindowsAllows`。
    filters: countOf(profileObject.filters),
    rules: countOf(profileObject.rules),
    // 端口级查询被系统拒绝（非管理员读 ActiveStore 的端口过滤器）：如实标不可读，
    // 程序级结论也不能再冒充放行，见 probeFirewall 的降级。
    portRulesUnreadable: profileObject.portRulesUnreadable === true,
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
 * 规则管的是不是当前这条手机连接所用的传输协议。
 *
 * 手机连进来走宿主监听的 TCP：协议字段缺失（老版本脚本/旧夹具）或 `Any` 时按「管」算，
 * 保守不漏报；明确是 `UDP` 的规则与 TCP 无关，不得拿同程序的 UDP Block 误报防火墙拦截。
 */
function coversTcp(protocol) {
  const field = String(protocol || '').trim().toLowerCase();
  return field === '' || field === 'any' || field === 'tcp' || field === '6';
}

/**
 * Windows 上的「放行」是个模型判断，不是一条规则。
 *
 * 顺序：显式 Block 优先 → 有生效中、且端口也覆盖当前监听端口的 Allow → 防火墙开着却没有
 * 规则 = 默认拒绝（这是第一次弹框点了取消之后的样子）→ 防火墙关着 = 不挡。
 *
 * 放行可以来自两条路：按程序路径挂的规则（引导装完被系统问到时点的那种），或**只按端口**挂的
 * 入站规则（引导里 `New-NetFirewallRule -LocalPort` 造出来的那种，没有应用过滤器）。两条路都
 * 按同一把尺子筛：规则启用、Profile 与当前接入类别有交集、LocalPort 覆盖当前监听端口；显式
 * Block 仍优先。端口读不到（0）时不认端口规则 —— 不能凭一条不知道管哪个端口的规则说放行；
 * 程序规则的旧口径不变（端口 0 时不收窄）。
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
  // 纯端口规则放行的是这个端口本身，不看进程是谁；端口未知时不认，免得拿别的端口的规则冒充放行。
  const portHits = port > 0 && Array.isArray(report.portRules) ? report.portRules : [];
  const live = [...hits, ...portHits].filter((item) => item.enabled !== false
    && windowsRuleApplies(item.profile, report.activeProfiles)
    && coversPort(item.localPort, port)
    && coversTcp(item.protocol));
  if (live.some((item) => /block/i.test(item.action))) return false;
  if (live.some((item) => /allow/i.test(item.action))) return true;
  return false;
}

/**
 * Windows 那份 PowerShell。
 *
 * `Get-NetFirewallApplicationFilter -Program <path>` 是**服务端过滤**，只回这个程序的过滤条件；
 * 换成枚举全部规则再逐条 join 会有几百次 CIM 查询，第一次跑要好几秒。输出必须是 JSON 且全
 * ASCII —— `netsh` 的文字输出会跟着系统语言变，中文 Windows 上没有办法稳定匹配。
 *
 * 每条查询都写死 `-PolicyStore ActiveStore`：不带时 PowerShell 读的是本地静态库，**不含组策略
 * 下发的开关与规则**——组策略管着的机器上系统界面显示防火墙开着，本地库读出来三个 profile 可能
 * 全是「关」；组策略下发的放行规则也会被漏掉、报成「挡住」。从**应用过滤器**反查规则时别拿
 * 过滤器对象的 `Name`（恒为空）当规则名，要问 `-AssociatedNetFirewallApplicationFilter`。
 * `$ErrorActionPreference = "Stop"` 也要写死：查询本身失败（权限、服务没起）必须**整个失败**，
 * PowerShell 默认会写一行错误接着往下跑，循环一条不转、结果跟「没有放行规则」一模一样——正是误报。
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
  '$filters = @();',
  // 这个程序没有任何应用过滤器时，cmdlet 抛 CmdletizationQuery_NotFound_AppPath；在 Stop 下它升成
  // 终止错误，脚本在出 JSON 前就断了，下面纯端口规则那段永远走不到（反馈 4951，等于 3930 没修）。
  // 只把这一种「这个程序没查到」当空数组继续走端口规则；权限不足、服务没起等真失败照旧 throw，
  // 整段脚本失败回 parse-failed。用 -notmatch（PowerShell 默认忽略大小写）判 FullyQualifiedErrorId，
  // 不降级全局 Stop，也不用 SilentlyContinue 吞掉真异常。
  'try { $filters = @(Get-NetFirewallApplicationFilter -PolicyStore ActiveStore -Program $path); }',
  'catch { if ("$($_.FullyQualifiedErrorId)" -notmatch "CmdletizationQuery_NotFound_AppPath") { throw; } $filters = @(); }',
  '$rules = 0;',
  // 端口过滤器是端口级查询：非管理员读 ActiveStore 的端口规则会被拒（Access is denied）。
  // 这一段与程序级分开降级 —— 被拒只标「端口规则不可读」，别拖垮整段探测。
  '$portRulesUnreadable = $false;',
  'foreach ($f in $filters) {',
  '  foreach ($r in @($f | Get-NetFirewallRule -PolicyStore ActiveStore)) {',
  '    $rules = $rules + 1;',
  // 出站规则跟「手机连进来」无关；混进来会把「没有入站放行」看成「有规则」。
  '    if ("$($r.Direction)" -ne "Inbound") { continue; }',
  // 规则若把端口收窄了（只放行 18787 这种），要把那个端口带回来；否则光看程序路径会
  // 把「端口漂走后的旧规则」当成还放行，真实阻塞被盖住。
  // 读不到端口就把这条规则当「不限端口」（旧口径），同时标端口级不可读。
  '    $lp = "";',
  '    $proto = "";',
  '    try { $pf = $r | Get-NetFirewallPortFilter -PolicyStore ActiveStore; $lp = "$($pf.LocalPort)"; $proto = "$($pf.Protocol)" } catch { $portRulesUnreadable = $true; }',
  '    $apps += @{ program = "$($f.Program)"; action = "$($r.Action)"; enabled = ("$($r.Enabled)" -eq "True"); profile = "$($r.Profile)"; localPort = $lp; protocol = $proto }',
  '  }',
  '}',
  // 引导页给的 `New-NetFirewallRule -LocalPort ...` 不带 -Program，没有应用过滤器，上面的按程序
  // 反查看不见它（反馈 3930）。从端口过滤器反查这类纯端口入站规则；端口读不到（空串 / 0）时
  // 整段跳过，别把端口判定交给猜。带程序条件的规则已按路径判过，它的端口是「与程序同时满足」，
  // 当独立端口放行会放过别的程序，所以这里排除。
  '$portRules = @();',
  '$listenPort = "$env:DSH_FIREWALL_PORT";',
  'if ($listenPort -ne "" -and $listenPort -ne "0") {',
  // 整个端口级查询单独兜住：提权被拒时丢掉半截结果、标不可读，程序级 JSON 照常出去。
  // 只有这一种失败降级；其它查询失败仍由 Stop 终止整段脚本，回 parse-failed。
  '  try {',
  '  foreach ($pf in @(Get-NetFirewallPortFilter -PolicyStore ActiveStore)) {',
  '    $lp = "$($pf.LocalPort)";',
  '    $proto = "$($pf.Protocol)";',
  '    if ([string]::IsNullOrEmpty($lp) -or $lp -eq "Any") { continue; }',
  '    foreach ($r in @($pf | Get-NetFirewallRule -PolicyStore ActiveStore)) {',
  '      if ("$($r.Direction)" -ne "Inbound") { continue; }',
  '      if (@($r | Get-NetFirewallApplicationFilter -PolicyStore ActiveStore).Count -gt 0) { continue; }',
  '      $portRules += @{ action = "$($r.Action)"; enabled = ("$($r.Enabled)" -eq "True"); profile = "$($r.Profile)"; localPort = $lp; protocol = $proto }',
  '    }',
  '  }',
  '  } catch { $portRules = @(); $portRulesUnreadable = $true; }',
  '}',
  '@{ profiles = $profiles; apps = $apps; portRules = $portRules; filters = $filters.Count; rules = $rules; activeProfiles = $active; portRulesUnreadable = $portRulesUnreadable } | ConvertTo-Json -Depth 6 -Compress',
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
 *   appPath: string, reason: string|null, portRulesUnreadable: boolean|null}>}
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
    return {
      supported: true,
      enabled,
      allowsApp,
      appPath: execPath,
      reason: null,
      portRulesUnreadable: null,
    };
  }

  if (platform === 'win32') {
    const result = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_SCRIPT], {
      timeoutMs,
      env: { ...process.env, DSH_FIREWALL_PROGRAM: execPath, DSH_FIREWALL_PORT: String(port) },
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
      appPath: execPath,
      reason: null,
      // 端口规则被拒时这份「不知道」既如实带出去，也把 allowsApp 降为 null：
      // 程序规则可能把端口收窄、纯端口放行规则也可能没读到，照旧报放行会把人引去折腾路由器（9674）。
      portRulesUnreadable: report.portRulesUnreadable,
      allowsApp: report.portRulesUnreadable === true ? null : allowsApp,
    };
  }

  if (platform === 'linux') {
    // 只能读「开着没」：firewalld 的状态查询不要 root，规则读取要 root。
    const firewalld = await exec('firewall-cmd', ['--state'], { timeoutMs });
    if (!firewalld.error) {
      // 只认整句 `running`：它另一句回答是 `not running`，用 /running/ 去配会把两句认成一句。
      const running = String(firewalld.stdout || '').trim().toLowerCase() === 'running';
      return {
        supported: true,
        enabled: running,
        allowsApp: null,
        appPath: execPath,
        reason: null,
        portRulesUnreadable: null,
      };
    }
    if (firewalld.error === 'TIMEOUT') return unknownFirewall(execPath, 'timeout');
    const unit = await exec('systemctl', ['is-active', 'firewalld'], { timeoutMs });
    if (unit.error === 'NO_COMMAND') return unknownFirewall(execPath, 'no-command');
    if (!unit.error) {
      const active = String(unit.stdout || '').trim() === 'active';
      return {
        supported: true,
        enabled: active,
        allowsApp: null,
        appPath: execPath,
        reason: null,
        portRulesUnreadable: null,
      };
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
