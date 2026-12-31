// 2026-12-31：反馈 9674 —— 端口规则读不到时程序级结论降为 null，自检落 unknown 不冒充放行。
// 2026-12-31：反馈 9621 —— 同程序 UDP 入站 Block 不参与 TCP 51887 自检，补回归与变异证明。
// 2026-12-21：端口级查询被拒时保留程序级结论并标 portRulesUnreadable，不许整段 parse-failed。
// 2026-12-18：反馈 4951 —— 钉住按程序查过滤器的 NotFound 兜底，真查询失败仍终止整段脚本。
// 2026-12-15：反馈 3930 —— 按端口放行的入站规则也要算自检放行，补回归与变异验证。
'use strict';

/**
 * Windows 防火墙自检的端口规则回归。
 *
 * 引导页给的是 `New-NetFirewallRule -LocalPort {port}`（不带 -Program，没有应用过滤器），
 * 自检原来只按程序路径反查规则，用户照做之后仍报 firewall-blocked，首次配对卡在这。
 *
 * 这里钉住边界：端口规则要算放行，必须 Action=Allow、Profile 覆盖当前接入类别、
 * LocalPort 覆盖当前监听端口、规则启用；显式 Block 优先；端口读不到时不拿端口规则冒充放行。
 * 程序规则那套（路径匹配 / 端口收窄）是 dc95c5987 定的旧口径，不许被这次改动带走。
 */

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  WINDOWS_SCRIPT,
  parseWindowsReport,
  decideWindowsAllows,
  probeFirewall,
} = require('../lib/relay/firewall-probe.js');
const { verdictOf, createConnectionCheck } = require('../lib/relay/connection-check.js');

/** 假执行器：按命令行回预置的 stdout，并记下被调了几次。照 connection-selfcheck 的写法。 */
function fakeExec(answers) {
  const calls = [];
  const exec = async (command, args) => {
    calls.push([command, ...(args || [])].join(' '));
    const key = command;
    const answer = answers[key];
    if (!answer) return { code: 1, stdout: '', stderr: '', error: 'NO_COMMAND' };
    if (answer instanceof Error) throw answer;
    return { code: 0, stdout: answer, stderr: '', error: null };
  };
  return { exec, calls };
}

const APP = 'C:\\Program Files\\nodejs\\node.exe';
const base = () => ({
  profiles: [{ name: 'Private', enabled: true }, { name: 'Public', enabled: true }],
  activeProfiles: ['Public'],
  appPath: APP,
  port: 51887,
  apps: [],
  portRules: [],
});
const portRule = (extra = {}) => ({ action: 'Allow', enabled: true, profile: 'Any', localPort: '51887', ...extra });

test('Windows：引导给的纯端口放行规则算放行，不看程序路径', () => {
  // 用户按引导建了 "DSH Mobile LAN TCP 51887"：LocalPort=51887 / Profile=Any，没有程序过滤器。
  assert.equal(decideWindowsAllows({ ...base(), apps: [], portRules: [portRule()] }), true,
    '端口放行了就别再报 firewall-blocked');
  // 没有端口规则、也没有这个程序的规则，仍是默认拒绝。
  assert.equal(decideWindowsAllows({ ...base(), apps: [], portRules: [] }), false);
  // 别家的程序规则不算我这条连接的放行。
  assert.equal(decideWindowsAllows({
    ...base(),
    apps: [{ program: 'C:\\other.exe', action: 'Allow', enabled: true, profile: 'Any' }],
    portRules: [],
  }), false);
});

test('Windows：端口规则只在 Action / Profile / 端口 / 启用都对时才放行，Block 仍优先', () => {
  assert.equal(decideWindowsAllows({ ...base(), portRules: [portRule({ action: 'Block' })] }), false,
    'Action=Block 不算放行');
  assert.equal(decideWindowsAllows({ ...base(), portRules: [portRule({ profile: 'Private' })] }), false,
    '当前 Public，规则只管 Private：Profile 不匹配');
  assert.equal(decideWindowsAllows({ ...base(), portRules: [portRule({ localPort: '18787' })] }), false,
    '端口不覆盖当前监听端口');
  assert.equal(decideWindowsAllows({ ...base(), portRules: [portRule({ enabled: false })] }), false,
    '规则被禁用');
  assert.equal(decideWindowsAllows({
    ...base(),
    apps: [{ program: APP, action: 'Allow', enabled: true, profile: 'Any' }],
    portRules: [portRule({ action: 'Block' })],
  }), false, '显式 Block 盖过程序 Allow 与端口 Allow');

  // 端口字段沿用 coversPort 的现有口径：Any / 范围 / 逗号串。
  assert.equal(decideWindowsAllows({ ...base(), portRules: [portRule({ localPort: 'Any' })] }), true);
  assert.equal(decideWindowsAllows({ ...base(), portRules: [portRule({ localPort: '51800-51900' })] }), true);
  assert.equal(decideWindowsAllows({ ...base(), portRules: [portRule({ localPort: '80,443,51887' })] }), true);
});

test('Windows：端口读不到时不拿端口规则冒充放行，程序规则旧口径不变', () => {
  assert.equal(decideWindowsAllows({ ...base(), port: 0, portRules: [portRule()] }), false,
    '不知道当前端口，不能凭一条端口规则说放行');
  assert.equal(decideWindowsAllows({
    ...base(),
    port: 0,
    apps: [{ program: APP, action: 'Allow', enabled: true, profile: 'Any', localPort: '18787' }],
    portRules: [],
  }), true, '程序规则端口 0 时不收窄，跟 dc95c5987 的旧行为一致');
});

test('Windows：报告里带得回纯端口规则，单条退化成对象也认', () => {
  const report = parseWindowsReport(JSON.stringify({
    profiles: [{ name: 'Public', enabled: true }],
    apps: [],
    portRules: [{ action: 'Allow', enabled: true, profile: 'Any', localPort: '51887' }],
  }));
  assert.equal(report.portRules.length, 1);
  assert.deepEqual(report.portRules[0], { action: 'Allow', enabled: true, profile: 'Any', localPort: '51887', protocol: '' });

  const single = parseWindowsReport(JSON.stringify({
    profiles: { name: 'Public', enabled: true },
    portRules: { action: 'Allow', enabled: true, profile: 'Any', localPort: 51887, protocol: 'TCP' },
  }));
  assert.equal(single.portRules.length, 1);
  assert.equal(single.portRules[0].localPort, '51887');
  assert.equal(single.portRules[0].protocol, 'TCP');
  assert.deepEqual(parseWindowsReport('{}').portRules, [], '报里没这格就是空数组，不是 undefined');
});

test('Windows 探测：端口规则让 allowsApp 变 true，Block 仍报挡', async () => {
  const payload = {
    profiles: [{ name: 'Public', enabled: true }],
    apps: [],
    portRules: [{ action: 'Allow', enabled: true, profile: 'Any', localPort: '51887' }],
    filters: 0,
    rules: 0,
    activeProfiles: ['Public'],
  };
  const { exec, calls } = fakeExec({ 'powershell.exe': JSON.stringify(payload) });
  const result = await probeFirewall({ platform: 'win32', execPath: APP, port: 51887, exec });
  assert.deepEqual(result, {
    supported: true,
    enabled: true,
    allowsApp: true,
    appPath: APP,
    reason: null,
    portRulesUnreadable: false,
  });
  assert.ok(calls.some((call) => call.includes('powershell.exe')));

  const { exec: blockedExec } = fakeExec({
    'powershell.exe': JSON.stringify({
      ...payload,
      portRules: [{ action: 'Block', enabled: true, profile: 'Any', localPort: '51887' }],
    }),
  });
  const blocked = await probeFirewall({ platform: 'win32', execPath: APP, port: 51887, exec: blockedExec });
  assert.equal(blocked.allowsApp, false);
});

test('Windows：当前监听端口随查询传给 PowerShell，端口未知时传 0', async () => {
  const payload = { profiles: [{ name: 'Public', enabled: true }], apps: [], portRules: [] };
  let seenPort;
  const exec = async (command, args, options) => {
    seenPort = options && options.env ? options.env.DSH_FIREWALL_PORT : null;
    return { code: 0, stdout: JSON.stringify(payload), stderr: '', error: null };
  };
  await probeFirewall({ platform: 'win32', execPath: APP, port: 51887, exec });
  assert.equal(seenPort, '51887');
  await probeFirewall({ platform: 'win32', execPath: APP, exec });
  assert.equal(seenPort, '0');
});

test('Windows：脚本从端口过滤器反查纯端口入站规则，排除带程序条件的规则', () => {
  assert.match(WINDOWS_SCRIPT, /Get-NetFirewallPortFilter -PolicyStore ActiveStore/);
  assert.match(WINDOWS_SCRIPT, /\$listenPort = "\$env:DSH_FIREWALL_PORT"/);
  assert.match(WINDOWS_SCRIPT, /\$portRules = @\(\)/);
  assert.match(WINDOWS_SCRIPT, /\$pf \| Get-NetFirewallRule -PolicyStore ActiveStore/);
  assert.match(WINDOWS_SCRIPT, /Get-NetFirewallApplicationFilter -PolicyStore ActiveStore\)\.Count -gt 0/);
  assert.match(WINDOWS_SCRIPT, /\.Direction\)" -ne "Inbound"/);
  assert.match(WINDOWS_SCRIPT, /portRules = \$portRules/);
});

test('Windows：按程序查过滤器的 NotFound 单独兜住，其它查询失败仍终止整段脚本', () => {
  // 反馈 4951：全局 $ErrorActionPreference="Stop" 下，没有这个程序的过滤器会抛
  // CmdletizationQuery_NotFound_AppPath 终止错误，脚本在产出 JSON 前就断了，纯端口规则那段
  // 永远走不到。只把这一种「没查到」当空数组继续，其它失败照旧让整段脚本失败回 parse-failed。
  const query = 'Get-NetFirewallApplicationFilter -PolicyStore ActiveStore -Program $path';
  const at = WINDOWS_SCRIPT.indexOf(query);
  assert.ok(at >= 0, '仍按程序路径查应用过滤器');
  // 只看这条查询附近的那一段，别把 228 行那条 $active 的 try/catch 也算进来。
  const around = WINDOWS_SCRIPT.slice(Math.max(0, at - 40), at + query.length + 260);
  assert.match(around, /try\s*\{[^}]*\$filters = @\(/, '这条查询要在自己的 try 里');
  assert.match(around, /\}\s*catch\s*\{/, '后面要跟 catch');
  assert.match(around, /FullyQualifiedErrorId/, '按错误 ID 区分 NotFound 与真失败');
  assert.match(around, /-notmatch\s+"CmdletizationQuery_NotFound_AppPath"/i, 'ID 判定大小写不敏感');
  assert.match(around, /\$filters = @\(\)/, 'NotFound 当空数组继续走端口规则');
  assert.match(around, /-notmatch\s+"CmdletizationQuery_NotFound_AppPath"\)\s*\{\s*throw;/,
    '非 NotFound 的错误仍 throw，整段脚本失败');
  assert.doesNotMatch(WINDOWS_SCRIPT, /SilentlyContinue/, '不许用 SilentlyContinue 吞掉真异常');
});

test('Windows：端口级查询被拒时不下程序级放行结论，只标端口规则不可读（反馈 9674）', async () => {
  // 反馈现场：非管理员跑 `Get-NetFirewallPortFilter -PolicyStore ActiveStore` 得到
  // `Access is denied`，旧脚本在 Stop 下整段断掉、回 parse-failed，连按程序查到的结论也丢了。
  const payload = {
    profiles: [{ name: 'Public', enabled: true }],
    apps: [{ program: APP, action: 'Allow', enabled: true, profile: 'Any' }],
    portRules: [],
    portRulesUnreadable: true,
    filters: 1,
    rules: 1,
    activeProfiles: ['Public'],
  };
  const { exec } = fakeExec({ 'powershell.exe': JSON.stringify(payload) });
  const allowed = await probeFirewall({ platform: 'win32', execPath: APP, port: 51887, exec });
  assert.equal(allowed.supported, true, '端口级被拒不许拖成 parse-failed');
  assert.equal(allowed.enabled, true);
  assert.equal(allowed.allowsApp, null, '端口规则没读到就不许拿程序级结论冒充放行');
  assert.equal(allowed.portRulesUnreadable, true, '端口规则读不到要如实标出来');
  assert.equal(allowed.reason, null);

  // 程序级也没有放行规则：同样不许凭「没读到」断定「挡住」，端口那半截照样标不可读。
  const { exec: noneExec } = fakeExec({
    'powershell.exe': JSON.stringify({ ...payload, apps: [], filters: 0, rules: 0 }),
  });
  const blocked = await probeFirewall({ platform: 'win32', execPath: APP, port: 51887, exec: noneExec });
  assert.equal(blocked.supported, true);
  assert.equal(blocked.allowsApp, null, '端口不可读时「没有程序规则」也不能坐实被挡');
  assert.equal(blocked.portRulesUnreadable, true);

  // 端口规则读得到时是 false，程序级放行结论照旧生效 —— 别把本次降级变成一律 unknown。
  const { exec: readableExec } = fakeExec({
    'powershell.exe': JSON.stringify({ ...payload, portRulesUnreadable: false }),
  });
  const readable = await probeFirewall({ platform: 'win32', execPath: APP, port: 51887, exec: readableExec });
  assert.equal(readable.portRulesUnreadable, false);
  assert.equal(readable.allowsApp, true);
});

test('自检结论：端口规则读不到时落 unknown，不报 network（反馈 9674）', async () => {
  const payload = {
    profiles: [{ name: 'Public', enabled: true }],
    apps: [{ program: APP, action: 'Allow', enabled: true, profile: 'Any' }],
    portRules: [],
    portRulesUnreadable: true,
    filters: 1,
    rules: 1,
    activeProfiles: ['Public'],
  };
  const { exec } = fakeExec({ 'powershell.exe': JSON.stringify(payload) });
  const check = createConnectionCheck({
    platform: 'win32',
    now: () => 1_000_000,
    status: () => ({ lan: { state: 'listening', port: 51887 }, tunnel: { state: 'off' } }),
    lanCandidates: () => [],
    mobileActivity: () => ({ lastMobileAt: 0 }),
    probeFirewall: (options) => probeFirewall({ ...options, execPath: APP, exec }),
  });
  const view = await check.run();
  assert.equal(view.firewall.portRulesUnreadable, true);
  assert.equal(view.firewall.allowsApp, null);
  assert.equal(view.verdict, 'unknown', '「不知道」不许写成「这侧没毛病」，免得把人引去折腾路由器');
  assert.notEqual(view.verdict, 'network');

  // 反向钉住：同一份报告端口规则读得到时仍按程序级放行落 network。
  const { exec: readableExec } = fakeExec({
    'powershell.exe': JSON.stringify({ ...payload, portRulesUnreadable: false }),
  });
  const readable = await createConnectionCheck({
    platform: 'win32',
    now: () => 1_000_000,
    status: () => ({ lan: { state: 'listening', port: 51887 }, tunnel: { state: 'off' } }),
    lanCandidates: () => [],
    mobileActivity: () => ({ lastMobileAt: 0 }),
    probeFirewall: (options) => probeFirewall({ ...options, execPath: APP, exec: readableExec }),
  }).run();
  assert.equal(readable.firewall.allowsApp, true);
  assert.equal(readable.verdict, 'network');
});

test('Windows：程序级读不到才整段污，端口级那段单独兜住', async () => {
  // 没有 profiles = 连防火墙开关都没读出来，这才是真 parse-failed。
  const { exec } = fakeExec({
    'powershell.exe': JSON.stringify({ apps: [], portRules: [], portRulesUnreadable: true }),
  });
  const result = await probeFirewall({ platform: 'win32', execPath: APP, exec });
  assert.equal(result.supported, false);
  assert.equal(result.reason, 'parse-failed');
  assert.equal(result.portRulesUnreadable, null, '整段没读成时这一格是「不知道」，不是 false');

  // 脚本里：端口反查整段在自己的 try 里，被拒只标不可读、丢掉半截结果。
  assert.match(
    WINDOWS_SCRIPT,
    /try \{\s+foreach \(\$pf in @\(Get-NetFirewallPortFilter -PolicyStore ActiveStore\)\)/,
    '端口级查询要单独包在 try 里',
  );
  assert.match(
    WINDOWS_SCRIPT,
    /\} catch \{ \$portRules = @\(\); \$portRulesUnreadable = \$true; \}/,
    '被拒时丢半截端口规则并标不可读，而不是让整段脚本失败',
  );
  // 程序级规则自己的端口过滤也要兜住：读不到就按「不限端口」的旧口径，并标不可读。
  assert.match(
    WINDOWS_SCRIPT,
    /try \{ \$pf = \$r \| Get-NetFirewallPortFilter -PolicyStore ActiveStore; \$lp = "\$\(\$pf\.LocalPort\)"; \$proto = "\$\(\$pf\.Protocol\)" \} catch \{ \$portRulesUnreadable = \$true; \}/,
    '按程序规则取端口与协议失败时不能抛断整段脚本',
  );
  assert.match(WINDOWS_SCRIPT, /protocol = \$proto/, '协议字段要随 JSON 回去');
  assert.match(WINDOWS_SCRIPT, /portRulesUnreadable = \$portRulesUnreadable/, '不可读标记要随 JSON 回去');
});

test('自检结论：照引导加了端口规则后不再报 firewall-blocked', async () => {
  const payload = {
    profiles: [{ name: 'Public', enabled: true }],
    apps: [],
    portRules: [{ action: 'Allow', enabled: true, profile: 'Any', localPort: '51887' }],
    filters: 0,
    rules: 0,
    activeProfiles: ['Public'],
  };
  const { exec } = fakeExec({ 'powershell.exe': JSON.stringify(payload) });
  const check = createConnectionCheck({
    platform: 'win32',
    now: () => 1_000_000,
    status: () => ({ lan: { state: 'listening', port: 51887 }, tunnel: { state: 'off' } }),
    lanCandidates: () => [],
    mobileActivity: () => ({ lastMobileAt: 0 }),
    probeFirewall: (options) => probeFirewall({ ...options, execPath: APP, exec }),
  });
  const view = await check.run();
  assert.equal(view.firewall.allowsApp, true);
  assert.equal(view.verdict, 'network', '端口已放行：这台没问题，只是手机三十分钟没来过');
  assert.notEqual(view.verdict, 'firewall-blocked');
  // 反向钉住结论判据：allowsApp=false 仍是 firewall-blocked，别把这一档放宽。
  assert.equal(verdictOf({ listeningState: 'listening', firewall: { supported: true, allowsApp: false }, lastMobileAt: 0, now: 1_000_000 }), 'firewall-blocked');
});

test('Windows：同程序 UDP Block 不算挡住 TCP 51887，TCP Block 仍报挡（反馈 9621）', async () => {
  // 手机连进来走 TCP 51887：同程序弹窗留下的 UDP Query User Block 与这条连接无关。
  const udpBlock = { program: APP, action: 'Block', enabled: true, profile: 'Public', localPort: 'Any', protocol: 'UDP' };
  const tcpAllow = { program: APP, action: 'Allow', enabled: true, profile: 'Public', localPort: '51887', protocol: 'TCP' };
  assert.equal(decideWindowsAllows({ ...base(), apps: [udpBlock, tcpAllow] }), true,
    'UDP 专属 Block 不得盖过 TCP 放行');
  assert.equal(decideWindowsAllows({ ...base(), apps: [udpBlock] }), false,
    '没有 TCP 放行时仍是默认拒绝，不把 UDP Block 当放行');

  const payload = {
    profiles: [{ name: 'Public', enabled: true }],
    apps: [udpBlock, tcpAllow],
    portRules: [],
    filters: 2,
    rules: 2,
    activeProfiles: ['Public'],
  };
  const { exec } = fakeExec({ 'powershell.exe': JSON.stringify(payload) });
  const check = createConnectionCheck({
    platform: 'win32',
    now: () => 1_000_000,
    status: () => ({ lan: { state: 'listening', port: 51887 }, tunnel: { state: 'off' } }),
    lanCandidates: () => [],
    mobileActivity: () => ({ lastMobileAt: 0 }),
    probeFirewall: (options) => probeFirewall({ ...options, execPath: APP, exec }),
  });
  const view = await check.run();
  assert.equal(view.firewall.allowsApp, true);
  assert.equal(view.verdict, 'network', '只有 UDP Block 时不该报 firewall-blocked');

  const { exec: tcpExec } = fakeExec({
    'powershell.exe': JSON.stringify({
      ...payload,
      apps: [tcpAllow, { ...udpBlock, protocol: 'TCP', localPort: '51887' }],
    }),
  });
  const blocked = await probeFirewall({ platform: 'win32', execPath: APP, port: 51887, exec: tcpExec });
  assert.equal(blocked.allowsApp, false, 'TCP Block 仍必须报挡');
  assert.match(WINDOWS_SCRIPT, /\$pf\.Protocol/, 'PowerShell 必须把协议带回报告');
});
