// 2026-12-27：电脑面板更新开关/查询/检查口纳入面板管理口匿名守卫，update/apply 与 update/ota/apply 保持 required（反馈 8230:24219）。
// 2026-12-23：钉住一键搭建/配对卡依赖的九条本机路由对宿主层声明 auth:anonymous，且不该匿名的路由保持 required。
// 2026-12-17：出码失败按 FRP 是否拿到公网地址给区分文案，钉住中间态提示与拿到地址后的原文案。
// 2026-12-27 需求变更：反向 Tailcat 实验开关复用 /api/relay/tailcat/enabled，吊销清白名单并停（契约 §4）。
// 2026-12-27：设备吊销 / 清空历史 / 撤销全部授权纳入面板管理口匿名 + localOnly 守卫。
// 2026-12-16：钉住 /api/relay/tailcat 状态口声明 auth:anonymous 且本机可读，变异会转红。
// 2026-12-15：把 Cloudflare 启停/命名隧道与 Tailcat 开关纳入面板管理口匿名守卫（反馈 3994），变异会转红。
// 2026-12-13：钉住开发机热重载脚本依赖的三条本机路由声明 auth:anonymous，免得宿主登录网关又把脚本挡回去。
// 2026-12-13：钉住面板五条路由（含远程电脑页）声明 auth:anonymous，免得宿主登录网关把管理入口挡成 401。
// 2026-12-15：钉住 ZeroNews 六条与配对/设备/P2P/故障/配置这些面板管理口也声明匿名，本机守卫仍是 localOnly。
// 2026-12-07：钉住每次装载都补登记冷静期排除项——市场/手工装的版本也要把本体和平台包写进白名单。
// 2026-11-30：桌面 config 收 ipVersionPolicy，三档枚举拒非法值，status 回显已存值。
// 2026-11-27：二维码回归一次性门票——隧道段只在唯一通路进码、点对点只带身份，并守住最坏载荷仍能出码。
// 2026-11-25：面板保存「手机优先用这条」与手机端同一道校验，存了不生效的地址当场拒。
// 2026-11-25：状态接口逐路隔离，一路抛错不再整条 400。
// 公用中转正式退役：码里不再塞内置地址、status 不再带两个停用字段，下面旧断言不再成立。
// 2026-11-24：总开关下发失败要带 applyError，并钉住面板据此报失败。
// 二维码等待隧道窗口后读取当前票据与身份，换码期间出码仍可真实验票。
// 网络控制动作必须真实执行；重连失败不报成功，FRP 重试受理与运行状态分开。
'use strict';

/**
 * 控制面路由（`/api/relay/*`）的守卫约定。
 *
 * 控制面校验浏览器来源与网络范围，移动端校验 token；
 * 中转及移动端代理不能调用控制面。
 *
 * 唯一的例外是 `/api/relay/internal/approval`：它由中转与局域网代理代转，没有本机
 * socket 可言，身份靠中转与 worker 之间的 sidecarToken。任何新加的例外都必须在这里
 * 一条条写明原因，否则半年后没人分得清哪条是必要的。
 *
 * 配对与管理操作允许本机及标准局域网直连；公网窗口只放行只读面板。
 * 局域网部署由另一台电脑操作是受支持场景，不要求先开启两小时窗口。
 * 桌面侧边栏两颗图标的显示开关也走改配置那条路由，形状必须是布尔值。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const routing = require('../lib/http/routing.js');

const CONTROL_PLANE = path.join(__dirname, '..', 'lib', 'routes', 'control-plane.js');
const { pairingPayload } = require(path.join(__dirname, '..', 'lib', 'relay', 'pairing-payload.cjs'));
const {
  WEB_ACCESS_ROUTES,
  panelScopeOf,
  registerControlPlaneRoutes,
} = require(CONTROL_PLANE);

/** 允许不挂 localOnly 的控制面路由：key → 为什么。 */
const NO_LOCAL_ONLY = new Map([
  ['/api/relay/internal/approval', '由中转与局域网代理代转，没有本机 socket 可言；身份靠 sidecarToken（中转 ↔ worker 共享密钥），不是「这条路由不重要」的例外'],
  ['/api/relay/internal/issue-credential', '旁路子进程（局域网代理）签发凭据的唯一通道：凭据库只有主进程一个写方，身份靠 sidecarToken'],
  ['/api/relay/internal/rotate-pairing', '旁路子进程配对成功后换码换票据的唯一通道：状态文件只有主进程能写，身份靠 sidecarToken'],
  ['/api/relay/internal/pairing', '旁车子进程解手机配对请求前，向主进程现取当前配对码 / 票据 / 实例号的内部通道；身份靠 sidecarToken，没有本机 socket'],
]);

/**
 * 开发机热重载脚本（`scripts/reload-dev.mjs`）靠裸 HTTP 访问的本机路由：探端口、读重载状态、
 * 触发重载。它们仍然过 localOnly，本机守卫没变；这里只是钉住它们对宿主层声明匿名 ——
 * 新版宿主把未声明 auth 的路由按 required 处理，脚本没有桌面会话会被网关层 401 拦掉，
 * 表现成「热重载永远报旧外壳、逼人重启」（与反馈 #39 同一类）。
 */
const RELOAD_DEV_LOCAL_ROUTES = [
  '/api/relay/status',
  '/api/relay/update/status',
  '/api/relay/reload-implementation',
];

/** 面板五条路由：本机管理入口，含远程电脑独立页。本机守卫仍是 localOnly，这里只钉住宿主层的匿名声明。 */
const PANEL_ROUTES = [
  '/api/relay/panel',
  '/api/relay/panel/setup',
  '/api/relay/panel/settings',
  '/api/relay/panel/console',
  '/api/relay/panel/remote',
];

/**
 * 电脑面板的更新开关/查询/检查口：无宿主登录 Cookie 也要能读状态、查更新、看日志、切自动更新。
 * 本机守卫仍是 localOnly；安装/重启类（update/apply、update/ota/apply）仍保持默认 required。
 */
const UPDATE_PANEL_ROUTES = [
  '/api/relay/update/status',
  '/api/relay/update/check',
  '/api/relay/update/log',
  '/api/relay/update/auto',
  '/api/relay/update/ota/status',
  '/api/relay/update/ota/check',
];

/** 页面要调的管理口：宿主 0.3 未声明 auth 会按 required 挡成 401，本机守卫仍是 localOnly。 */
const BROWSER_MANAGEMENT_ROUTES = [
  '/api/relay/zeronews/connect',
  '/api/relay/zeronews/prepare',
  '/api/relay/zeronews/disconnect',
  '/api/relay/zeronews/purge',
  '/api/relay/zeronews/endpoints',
  '/api/relay/zeronews/account',
  '/api/relay/p2p',
  '/api/relay/p2p/enabled',
  '/api/relay/faults',
  '/api/relay/pairing',
  '/api/relay/devices',
  '/api/relay/devices/revoke',
  '/api/relay/devices/history/clear',
  '/api/relay/revoke-all',
  '/api/relay/voice/config',
  '/api/relay/config',
  '/api/relay/toggle',
  '/api/cloudflare/start',
  '/api/cloudflare/stop',
  '/api/cloudflare/named/configure',
  '/api/cloudflare/named/start',
  '/api/cloudflare/named/disconnect',
  '/api/cloudflare/named/remove',
  // 状态口也走匿名：浏览器无登录 Cookie 读面板时靠它显示 Tailcat 那一格，漏声明就被宿主挡 401。
  '/api/relay/tailcat',
  '/api/relay/tailcat/enabled',
  '/api/relay/tailcat/revoke',
  // 电脑面板更新开关/查询/检查口；安装/重启类（update/apply、update/ota/apply）不在这里，保持默认 required。
  ...UPDATE_PANEL_ROUTES,
];

/**
 * 一键搭建与配对卡依赖的本机路由：地址候选 / 探测 / 流速 / 配对自检 / 重出码 / 回环与连接自检。
 * 浏览器没有宿主登录 Cookie 时这些请求会被网关挡成 401，配对卡停在「还没取到二维码」转圈
 * （反馈 6678:20045）。这里只钉住宿主层的匿名声明，本机守卫仍是 localOnly。
 */
const ONE_CLICK_SETUP_LOCAL_ROUTES = [
  '/api/relay/addresses',
  '/api/relay/public-ip',
  '/api/relay/probe-relays',
  '/api/relay/probe-direct',
  '/api/relay/traffic',
  '/api/relay/pairing-check',
  '/api/relay/regenerate',
  '/api/relay/loopback',
  '/api/relay/selfcheck',
];

/** 桌面客户端通道与更新/重启类本机运维口：不该无宿主 Cookie 也能调，保持默认 required。 */
const REQUIRED_LOCAL_ROUTES = [
  '/api/relay/read-receipt',
  '/api/relay/client-half',
  '/api/relay/desktop-read',
  '/api/relay/update/apply',
  '/api/relay/update/ota/apply',
  '/api/relay/restart-sidecar',
];

/** 不随网页管理窗口关闭的控制面通道：必须逐条说明用途。 */
const NO_WEB_ACCESS = new Map([
  ['/api/relay/internal/approval', '中转与 sidecar 的内部审批通道，依赖 sidecarToken，不由网页面板调用'],
  ['/api/relay/internal/issue-credential', 'sidecar 签发凭据的内部通道，依赖 sidecarToken，不由网页面板调用'],
  ['/api/relay/internal/rotate-pairing', 'sidecar 换码换票据的内部通道，依赖 sidecarToken，不由网页面板调用'],
  ['/api/relay/internal/pairing', 'sidecar 配对校验前取当前配对码 / 票据 / 实例号的内部通道，依赖 sidecarToken，不由网页面板调用'],
  ['/api/relay/read-receipt', '桌面端轮询上报回执以同步本地已读状态，属于客户端功能，不是网页管理面板。'],
  ['/api/relay/client-half', '桌面客户端每 10 秒上报存活与故障自检状态，不能随网页管理窗口停止。'],
  ['/api/relay/desktop-read', '桌面客户端轮询同步已读会话，属于手机与桌面协同通道，不是网页管理接口。'],
]);

/**
 * 每条注册：`path` 后面、下一个 `path:` 之前的那段。
 *
 * 不去匹配整条 registerRoute(...) 的收尾括号——handler 里全是嵌套对象，平衡括号用
 * 正则匹配不出来（试过，11 条只解析出 2 条）。这里只关心「这条路径的 handler 段里有没有
 * 某个守卫」，按路径切段足够，也不依赖它被排版成几行。
 */
function registrations(source) {
  const hits = [...source.matchAll(/path:\s*'([^']+)'/g)];
  return hits.map((m, i) => {
    const start = m.index + m[0].length;
    const end = i + 1 < hits.length ? hits[i + 1].index : source.length;
    return { path: m[1], handler: source.slice(start, end) };
  });
}

test('控制面路由清单完整（解析条数下限防正则失效）', () => {
  const source = fs.readFileSync(CONTROL_PLANE, 'utf8');
  const routes = registrations(source);
  assert.ok(routes.length >= 11, `只解析出 ${routes.length} 条控制面路由，正则可能失效了`);
  const known = new Set(routes.map((r) => r.path));
  for (const expected of [
    '/api/relay/internal/approval',
    '/api/relay/status',
    '/api/relay/feedback',
    // 面板页（设置界面搬进宿主吐的 HTML）与它的「引导走完了」标记。
    // 面板页三个地址：自己分流 / 强制引导 / 强制主页。
    '/api/relay/panel',
    '/api/relay/panel/setup',
    '/api/relay/panel/settings',
    // 调试页 /api/relay/panel/debug 2026-11-17 删除，不再注册。
    // 控制台那一窗：同一份 HTML，点手机图标进来的第一屏。
    '/api/relay/panel/console',
    // 远程电脑独立页：同一份 HTML，点电脑图标进来的那一窗。
    '/api/relay/panel/remote',
    '/api/relay/onboarded',
    '/api/relay/read-receipt',
    '/api/relay/desktop-read',
    '/api/relay/faults',
    '/api/relay/toggle',
    '/api/relay/regenerate',
    '/api/relay/revoke-all',
    '/api/relay/config',
    // 面板上「检查端口」用的真实探针：只读、只试绑，不写配置。
    '/api/relay/check-port',
    // 手机连不上时的连接自检：本机在不在听 / 中转通不通 / 防火墙放不放行 / 手机最近来过没有。
    // 只读，不改规则也不提权（见 lib/relay/connection-check.js 的文件头）。
    '/api/relay/selfcheck',
    // 面板按分钟级拨一次的轻量回环实测：不跑防火墙，和自检共用回环判据。
    '/api/relay/loopback',
    // 面板显示「手机该填哪个地址」用：检测到的局域网 / 公网地址，只读。
    '/api/relay/addresses',
    '/api/relay/reconnect',
    '/api/relay/restart-sidecar',
    // 开发机的「就地重载」（版本号不变、只把盘上这份重新装载一遍，见 A1-47）。
    '/api/relay/reload-implementation',
    // 自更新那四条（2026-10 搬回外壳之后重新有）：状态 / 查更新 / 装并就地换代 / 自动开关。
    '/api/relay/update/status',
    '/api/relay/update/check',
    '/api/relay/update/apply',
    '/api/relay/update/auto',
    '/api/relay/update/ota/status',
    '/api/relay/update/ota/check',
    '/api/relay/update/ota/apply',
  ]) {
    assert.ok(known.has(expected), `控制面少了 ${expected}`);
  }
});

test('除了写明原因的那条，其余控制面路由都挂在 localOnly 后面', () => {
  const source = fs.readFileSync(CONTROL_PLANE, 'utf8');
  const bare = registrations(source)
    .filter((r) => r.path.startsWith('/api/relay/'))
    .filter((r) => !r.handler.includes('localOnly('))
    .map((r) => r.path);
  assert.deepEqual(bare.filter((p) => !NO_LOCAL_ONLY.has(p)), [], '控制面路由必须过 localOnly：本机来源是它唯一的防线');
});

test('豁免清单没腐化：每一条都还在，且写清了为什么', () => {
  const source = fs.readFileSync(CONTROL_PLANE, 'utf8');
  const known = new Set(registrations(source).map((r) => r.path));
  for (const [route, why] of NO_LOCAL_ONLY) {
    assert.ok(known.has(route), `NO_LOCAL_ONLY 里的 ${route} 已经不存在了，请删掉这条豁免`);
    assert.ok(why.length > 20, `${route} 的豁免理由要写清楚，不能只是「特殊」`);
  }
  // 数字是刻意的绊线：加一条例外就必须来这里改一次，逼人想清楚「这条真的不能只给本机吗」。
  assert.equal(NO_LOCAL_ONLY.size, 4);
});

test('不挂 localOnly 的内部路由都真的校验 sidecarToken', () => {
  const source = fs.readFileSync(CONTROL_PLANE, 'utf8');
  for (const route of NO_LOCAL_ONLY.keys()) {
    const at = source.indexOf(`'${route}'`);
    assert.notEqual(at, -1, `${route} 找不到`);
    const end = source.indexOf('registerRoute', at + 1);
    const body = source.slice(at, end < 0 ? at + 800 : end);
    assert.match(
      body,
      /req\.headers\.authorization !== `Bearer \$\{sidecarToken\}`/,
      `${route} 必须校验中转↔worker 的共享密钥`,
    );
    assert.match(body, /sendJson\(res, 401, \{ error: 'unauthorized' \}\)/, `${route} 校验不过要回 401`);
  }
  // 决策要走 pairing-policy 的两种模式，不能在路由里另写一套准入判定。
  const at = source.indexOf("'/api/relay/internal/approval'");
  const end = source.indexOf('registerRoute', at + 1);
  assert.match(source.slice(at, end < 0 ? at + 800 : end), /pairingApproval\.evaluate\(state\.pairingPolicy, body\.device\)/);
});

test('不挂 localOnly 的内部路由对宿主层声明匿名，身份仍靠 sidecarToken', () => {
  // 新版宿主把未声明 auth 的路由按 required 处理。旁车（局域网代理）没有桌面会话，
  // 不声明匿名就会被网关层 401 拦掉、根本到不了 handler 里的 sidecarToken 校验，
  // 表现为扫码配对永远失败（反馈 #39）。这里钉住这四条都必须声明 auth: 'anonymous'。
  const source = fs.readFileSync(CONTROL_PLANE, 'utf8');
  const byPath = new Map(registrations(source).map((r) => [r.path, r.handler]));
  for (const route of NO_LOCAL_ONLY.keys()) {
    const slice = byPath.get(route);
    assert.ok(slice, `${route} 找不到`);
    assert.match(slice, /auth:\s*'anonymous'/, `${route} 必须对宿主层声明 auth: 'anonymous'`);
  }
});

test('热重载脚本的本机路由对宿主层声明匿名，本机守卫仍是 localOnly', () => {
  const source = fs.readFileSync(CONTROL_PLANE, 'utf8');
  const byPath = new Map(registrations(source).map((r) => [r.path, r.handler]));
  for (const route of RELOAD_DEV_LOCAL_ROUTES) {
    const slice = byPath.get(route);
    assert.ok(slice, `${route} 找不到`);
    assert.match(slice, /localOnly\(/, `${route} 必须保留 localOnly 本机守卫`);
    assert.match(slice, /auth:\s*'anonymous'/, `${route} 必须对宿主层声明 auth: 'anonymous'，否则热重载脚本被登录网关拦掉`);
  }
});

test('面板五条路由对宿主层声明匿名，本机守卫仍是 localOnly', () => {
  // 新版宿主把未声明 auth 的路由按 required 处理。面板页没有桌面会话（浏览器直接打开、
  // 桌面壳自定义协议打开都会中招），不声明匿名就被网关层 401 拦掉，页面表现为打不开。
  const source = fs.readFileSync(CONTROL_PLANE, 'utf8');
  const byPath = new Map(registrations(source).map((r) => [r.path, r.handler]));
  for (const route of PANEL_ROUTES) {
    const slice = byPath.get(route);
    assert.ok(slice, `${route} 找不到`);
    assert.match(slice, /localOnly\(/, `${route} 必须保留 localOnly 本机守卫`);
    assert.match(slice, /auth:\s*'anonymous'/, `${route} 必须对宿主层声明 auth: 'anonymous'，否则浏览器被登录网关挡回 401、页面打不开`);
  }
});

function browserManagementContract(source) {
  const byPath = new Map(registrations(source).map((r) => [r.path, r.handler]));
  for (const route of BROWSER_MANAGEMENT_ROUTES) {
    const slice = byPath.get(route);
    assert.ok(slice, `${route} 找不到`);
    assert.match(slice, /localOnly\(/, `${route} 必须保留 localOnly 本机守卫`);
    assert.match(slice, /auth:\s*'anonymous'/, `${route} 必须对宿主层声明 auth: 'anonymous'，否则浏览器被登录网关挡回 401`);
  }
}

test('面板管理口（ZeroNews 六条 + 配对/设备/P2P/故障/配置 + Cloudflare 启停与命名隧道 + Tailcat 状态口与开关 + 更新开关/查询/检查）匿名 + localOnly', () => {
  browserManagementContract(fs.readFileSync(CONTROL_PLANE, 'utf8'));
});

test('电脑面板更新开关/查询/检查口匿名可访问，安装/重启口仍 required', () => {
  // 宿主层没有登录 Cookie 会把未声明 auth 的更新面板接口挡成 401；匿名只放宿主网关，
  // 本机来源仍由 localOnly 守，安装/重启类（update/apply、update/ota/apply）必须保持 required。
  const source = fs.readFileSync(CONTROL_PLANE, 'utf8');
  const byPath = new Map(registrations(source).map((r) => [r.path, r.handler]));
  for (const route of UPDATE_PANEL_ROUTES) {
    const slice = byPath.get(route);
    assert.ok(slice, `${route} 找不到`);
    assert.match(slice, /localOnly\(/, `${route} 必须保留 localOnly 本机守卫`);
    assert.match(slice, /auth:\s*'anonymous'/, `${route} 必须对宿主层声明 auth: 'anonymous'，否则无宿主登录 Cookie 的面板更新请求会被挡成 401`);
  }
  for (const route of ['/api/relay/update/apply', '/api/relay/update/ota/apply']) {
    const slice = byPath.get(route);
    assert.ok(slice, `${route} 找不到`);
    assert.match(slice, /localOnly\(/, `${route} 必须保留 localOnly 本机守卫`);
    assert.doesNotMatch(slice, /auth:\s*'anonymous'/, `${route} 是安装/重启类运维口，必须保持默认 required`);
  }
});

function oneClickSetupContract(source) {
  const byPath = new Map(registrations(source).map((r) => [r.path, r.handler]));
  for (const route of ONE_CLICK_SETUP_LOCAL_ROUTES) {
    const slice = byPath.get(route);
    assert.ok(slice, `${route} 找不到`);
    assert.match(slice, /localOnly\(/, `${route} 必须保留 localOnly 本机守卫`);
    assert.match(slice, /auth:\s*'anonymous'/, `${route} 必须对宿主层声明 auth: 'anonymous'，否则面板刷新/自检/重出码被登录网关挡回 401`);
  }
}

test('一键搭建与配对卡依赖的九条本机路由匿名 + localOnly', () => {
  oneClickSetupContract(fs.readFileSync(CONTROL_PLANE, 'utf8'));
});

test('不该匿名的本机路由仍保持默认 required + localOnly', () => {
  const byPath = new Map(registrations(fs.readFileSync(CONTROL_PLANE, 'utf8')).map((r) => [r.path, r.handler]));
  for (const route of REQUIRED_LOCAL_ROUTES) {
    const slice = byPath.get(route);
    assert.ok(slice, `${route} 找不到`);
    assert.match(slice, /localOnly\(/, `${route} 必须保留 localOnly 本机守卫`);
    assert.doesNotMatch(slice, /auth:\s*'anonymous'/, `${route} 不该声明匿名`);
  }
});

test('变异：面板管理口退回 required 会被契约拒绝', () => {
  const source = fs.readFileSync(CONTROL_PLANE, 'utf8');
  const mutated = BROWSER_MANAGEMENT_ROUTES.reduce((text, route) => text.replace(
    `path: '${route}', auth: 'anonymous',`, `path: '${route}',`,
  ), source);
  assert.throws(() => browserManagementContract(mutated), assert.AssertionError);
});

test('变异：一键搭建九条退回 required 会被契约拒绝', () => {
  const source = fs.readFileSync(CONTROL_PLANE, 'utf8');
  const mutated = ONE_CLICK_SETUP_LOCAL_ROUTES.reduce((text, route) => text.replace(
    `path: '${route}', auth: 'anonymous',`, `path: '${route}',`,
  ), source);
  assert.throws(() => oneClickSetupContract(mutated), assert.AssertionError);
});

test('/api/relay/tailcat 状态口本机可读，转发来的仍被 localOnly 挡掉', async () => {
  // 匿名只放宿主登录网关；本机守卫不能跟着松。浏览器读面板要能拿到快照，
  // 经中转 / 局域网 / 隧道代理转发来的请求一律 403。
  const table = controlRoutes({
    state: { instanceId: 'i1' },
    localOnly: routing.localOnly,
    trustedLocalUi: routing.trustedLocalUi,
    tailcat: { status: () => ({ available: true, enabled: true }), allowedClients: () => ['nodekey:aa'] },
  });
  const handler = table.get('/api/relay/tailcat');
  assert.ok(handler, '状态口必须注册上来');
  const local = networkResponse();
  await handler(networkRequest('/api/relay/tailcat', '127.0.0.1', '127.0.0.1:19387'), local);
  assert.equal(local.status, 200);
  assert.deepEqual(local.body, {
    ok: true, status: { available: true, enabled: true }, allowedClients: ['nodekey:aa'],
  });
  for (const via of ['relay', 'lan', 'tunnel']) {
    const proxied = networkResponse();
    await handler(networkRequest('/api/relay/tailcat', '127.0.0.1', '127.0.0.1:19387', { headers: { 'x-dsh-via': via } }), proxied);
    assert.equal(proxied.status, 403, `经 ${via} 转发的状态口请求必须被挡`);
  }
});

test('改配置的路由逐字段校验，不接受任意键', () => {
  const source = fs.readFileSync(CONTROL_PLANE, 'utf8');
  const at = source.indexOf("'/api/relay/config'");
  assert.notEqual(at, -1);
  const end = source.indexOf('registerRoute', at + 1);
  const route = source.slice(at, end < 0 ? at + 1600 : end);
  for (const field of ['relayUrl', 'lanEnabled', 'lanPort', 'name', 'pairingPolicy', 'ipVersionPolicy', 'registerSecret', 'preferredLanAddress', 'manualLanUrl', 'manualIpv6Url', 'desktopPhoneIcon', 'desktopComputerIcon']) {
    assert.ok(route.includes(`patch.${field}`), `config 路由必须逐字段校验并只写白名单字段，缺 ${field}`);
  }
  // 端口范围与注册密钥长度是防呆，别被"顺手清理"掉。
  assert.match(route, /body\.lanPort >= 1024 && body\.lanPort <= 65535/, '端口范围校验');
  assert.match(route, /body\.registerSecret\.length <= 512/, '注册密钥长度校验');
  // 「手机优先用哪条地址」的**空串是合法值**（= 改回按宿主的网卡顺序自动选），所以它只挡
  // 类型和长度，不能照着 name 那样加一句非空判断：加了，这个选择一旦存下去就再也清不掉。
  assert.match(route, /typeof body\?\.preferredLanAddress === 'string'/, '优先地址只挡类型');
  assert.match(route, /body\.preferredLanAddress\.length <= 64/, '优先地址要有长度上限');
  assert.ok(!/\.\.\.body\b/.test(route), '不许把请求体整体透传进 settings.update');
  assert.ok(!route.includes('patch.publicRelayDisabled'), 'config 路由不再收停用标志');
});

test('面板的地址库把「现在选的是哪条」报出来，界面才回显得出', () => {
  const source = fs.readFileSync(CONTROL_PLANE, 'utf8');
  const at = source.indexOf("'/api/relay/addresses'");
  assert.notEqual(at, -1);
  const end = source.indexOf('registerRoute', at + 1);
  const route = source.slice(at, end < 0 ? at + 900 : end);
  // 只回显，不在这条上做排序：选择真正的落点是二维码与 connection-info 的候选顺序
  // （见 lib/relay/lan-network.cjs 的 orderCandidates）。少了这个字段，界面就不知道
  // 用户上次选的是哪条，只能每次都装作「默认第一条」，选择也就永远看不到。
  assert.match(route, /preferred/, '地址库要带上用户选的那条');
  assert.match(route, /state\.preferredLanAddress/, '取值来源是设置项 preferredLanAddress');
});

/**
 * 行为：把控制面真挂一遍，只留「路径 → handler」。
 *
 * 依赖全给最小假体，真正会跑到的只有配置 / 地址库这两条；`settings.update` 是唯一的真值
 * 落点 —— 这样才谈得上「写进去能读回」，只对着源码正则断言字段名是钉不住的。
 */
function controlRoutes({ state = {}, settingsCalls = [], notifyCalls = [], credentials: credentialStore,
  localOnly = (_method, handler) => handler, trustedLocalUi = () => true, dropDeviceStreams = () => 0, getPluginRuntime = () => null,
  reconnectTunnel, frp, tailcat, cloudflare, zeroNews, p2p, syncSidecar = async () => {},
  registerRoutes = registerControlPlaneRoutes } = {}) {
  const table = new Map();
  // 设备清单那两条要拿同一份库回答，给个空库让不相干的用例也能把整张表挂起来。
  const credentials = credentialStore || { listDevices: () => [], listHistory: () => [], listDevicesWithHistory: () => ({ devices: [], history: [] }) };
  const settings = {
    async update(patch, options) {
      settingsCalls.push(patch);
      notifyCalls.push(options && options.notify);
      Object.assign(state, patch);
      return state;
    },
  };
  registerRoutes({
    registerRoute: (route) => table.set(route.path, route.handler),
    localOnly,
    trustedLocalUi,
    sendJson: (res, status, payload) => { res.status = status; res.body = payload; },
    readJson: async (req) => req.body || {},
    settings,
    state,
    credentials,
    dropDeviceStreams,
    getPluginRuntime,
    status: () => ({}),
    syncSidecar,
    reconnectTunnel,
    frp,
    tailcat,
    cloudflare,
    zeroNews,
    p2p,
    sidecarToken: 'test',
    lanPortInUse: () => (Number.isInteger(state.lanPort) ? state.lanPort : 18787),
    getLanPortAdjusted: () => false,
    resolveLanPort: async () => 18787,
    // 二维码载荷走真模块：这条测试要钉的是「路由怎么读请求、有没有把预览写进配置」，
    // 载荷拼装本身由 `test/pair-cli.test.cjs` 与 App 侧那份契约钉着。
    pairingPayload,
  });
  return table;
}

test('反馈读写：返回线程本身、续回复共用提交服务，来源守卫拒绝移动转发与公网窗口', async () => {
  const table = controlRoutes({ state: { instanceId: 'install-1' }, localOnly: routing.localOnly, trustedLocalUi: routing.trustedLocalUi });
  const handler = table.get('/api/relay/feedback');
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return { status: 200, json: async () => ({ data: init.method === 'GET'
      ? { id: 9, thread_key: 'thread-1', status: 'open', messages: [{ id: 2, author: 'staff', content: '请补充信息', created_at: '2026-11-21', attachments: [] }] }
      : { thread_key: 'thread-1' } }) };
  };
  try {
    const get = {};
    await handler(networkRequest('/api/relay/feedback?thread_key=thread-1', '127.0.0.1', '127.0.0.1:19387'), get);
    assert.equal(get.status, 200);
    assert.equal(get.body.thread_key, 'thread-1');
    assert.equal(get.body.messages[0].content, '请补充信息');
    assert.equal(get.body.data, undefined);
    assert.equal(calls[0].url, 'https://app.wnluo.com/api/sdk/feedback?thread_key=thread-1');
    const post = {};
    await handler({ ...networkRequest('/api/relay/feedback', '192.168.1.2', '192.168.1.20:19387', { method: 'POST' }), body: { content: '版本已更新', threadKey: 'thread-1' } }, post);
    assert.equal(post.status, 200);
    assert.equal(post.body.threadKey, 'thread-1');
    assert.ok(post.body.submissionId);
    assert.equal(post.body.data, undefined);
    assert.equal(calls[1].init.body.get('thread_key'), 'thread-1');
    assert.equal(calls[1].init.body.get('content'), '版本已更新');
    assert.equal(calls[1].init.body.get('device_id'), 'install-1');
    const bad = {};
    await handler(networkRequest('/api/relay/feedback?thread_key=%20', '127.0.0.1', '127.0.0.1:19387'), bad);
    assert.equal(bad.status, 400);
    const empty = {};
    await handler({ ...networkRequest('/api/relay/feedback', '127.0.0.1', '127.0.0.1:19387', { method: 'POST' }), body: { content: '' } }, empty);
    assert.equal(empty.status, 400);
    const method = networkResponse();
    await handler(networkRequest('/api/relay/feedback', '127.0.0.1', '127.0.0.1:19387', { method: 'DELETE' }), method);
    assert.equal(method.status, 405);
    for (const method of ['GET', 'POST']) {
      // 2026-11-21：控制面不按来源拦截，只拦经中转 / 局域网代理转发来的请求。
      for (const headers of [{ 'x-dsh-via': 'relay' }, { 'x-dsh-via': 'lan' }, { 'x-dsh-instance': 'phone' }]) {
        const denied = networkResponse();
        await handler(networkRequest('/api/relay/feedback?thread_key=thread-1', '127.0.0.1', '127.0.0.1:19387', { method, headers }), denied);
        assert.equal(denied.status, 403);
      }
    }
    const remote = {};
    await handler(networkRequest('/api/relay/feedback?thread_key=thread-1', '203.0.113.2', 'public.example'), remote);
    assert.equal(remote.status, 200, '公网来源照常读取');
    assert.equal(calls.length, 3, '无效输入和转发来的请求不触发上游');
    globalThis.fetch = async () => ({ status: 404, json: async () => ({ error: '平台说线程不存在' }) });
    const missing = {};
    await handler(networkRequest('/api/relay/feedback?thread_key=missing', '127.0.0.1', '127.0.0.1:19387'), missing);
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.message, '平台说线程不存在');
    assert.ok(WEB_ACCESS_ROUTES.has('/api/relay/feedback'));
  } finally { globalThis.fetch = originalFetch; }
});

test('行为：局域网配对成功回执记录完成时间，手动换码不伪造成功', async () => {
  const core = require('../lib/relay/core.js');
  const rotate = core.rotatePairing;
  const save = core.saveState;
  core.rotatePairing = (state) => ({ pairingCode: state.pairingCode = '654321' });
  core.saveState = () => {};
  try {
    const state = { pairingCode: '123456' };
    const table = controlRoutes({ state });
    const denied = {};
    await table.get('/api/relay/internal/rotate-pairing')({ headers: { authorization: 'invalid' } }, denied);
    assert.equal(denied.status, 401);
    assert.equal(state.lastPairingAt, undefined, '被拒的内部请求不记录成功');
    const started = Date.now();
    const success = {};
    await table.get('/api/relay/internal/rotate-pairing')({ headers: { authorization: 'Bearer test' } }, success);
    assert.equal(success.status, 200);
    assert.ok(state.lastPairingAt >= started, '局域网绑定成功才写完成时间');
    const recorded = state.lastPairingAt;
    await table.get('/api/relay/regenerate')({ method: 'POST', body: {} }, {});
    assert.equal(state.lastPairingAt, recorded, '面板手动换码不能冒充成功绑定');
  } finally {
    core.rotatePairing = rotate;
    core.saveState = save;
  }
});

test('行为：手填的 IPv6 直连地址写得进、读得回，空串能清掉', async () => {
  const state = { manualLanUrl: '', manualIpv6Url: '' };
  const calls = [];
  const table = controlRoutes({ state, settingsCalls: calls });
  const saved = {};
  await table.get('/api/relay/config')({ method: 'POST', body: { manualIpv6Url: ' http://[240e::1]:18787/ ' } }, saved);
  assert.equal(saved.status, 200);
  assert.equal(calls[0].manualIpv6Url, 'http://[240e::1]:18787', '空白与末尾斜杠要去掉');
  assert.equal(state.manualIpv6Url, 'http://[240e::1]:18787', '写进的是同一份 settings');

  const cleared = {};
  await table.get('/api/relay/config')({ method: 'POST', body: { manualIpv6Url: '' } }, cleared);
  assert.equal(state.manualIpv6Url, '', '空串 = 清掉这一条');
});

test('行为：面板保存的直连地址同样拦裸 IP，带 http(s):// 才写进去', async () => {
  // 与手机保存路径共用 `addressSlotProblem`：两路都必须拒，不能面板放过、手机拦下。
  const state = { manualLanUrl: '', manualIpv4Url: '', manualIpv6Url: '' };
  const calls = [];
  const table = controlRoutes({ state, settingsCalls: calls });
  const handler = table.get('/api/relay/config');

  const rejected = {};
  await handler({ method: 'POST', body: { manualLanUrl: '100.120.249.95:51887' } }, rejected);
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.ok, false);
  assert.match(rejected.body.error.message, /http:\/\/100\.120\.249\.95:51887/, '拒绝文案要带一个正确写法示例');
  assert.equal(state.manualLanUrl, '');
  assert.equal(calls.length, 0, '被拒的这一发不许落盘');

  const accepted = {};
  await handler({ method: 'POST', body: { manualLanUrl: ' https://home.example.com:8443/ ' } }, accepted);
  assert.equal(accepted.status, 200);
  assert.equal(state.manualLanUrl, 'https://home.example.com:8443');

  // 只拦直连那一格：IPv4 / IPv6 两格裸写照旧存得进去。
  const others = {};
  await handler({ method: 'POST', body: { manualIpv4Url: '1.2.3.4:51887', manualIpv6Url: '240e::1' } }, others);
  assert.equal(others.status, 200);
  assert.equal(state.manualIpv4Url, '1.2.3.4:51887');
  assert.equal(state.manualIpv6Url, '240e::1');
});

test('行为：手填的 IPv6 地址坏形状不写进去，也不连累同一发里的其余字段', async () => {
  // 控制面这一条的老口径是逐字段忽略（与移动端「整次拒绝」不同），保持原样；
  // 关键是坏形状**绝不能**写进 settings —— 那会让下一次产候选读到一个不是字符串的值。
  for (const bad of ['a'.repeat(201), 42, ['x'], { url: 'http://[240e::1]:18787' }, null]) {
    const state = { manualIpv6Url: '' };
    const calls = [];
    const table = controlRoutes({ state, settingsCalls: calls });
    const res = {};
    await table.get('/api/relay/config')({ method: 'POST', body: { manualIpv6Url: bad, name: 'ok' } }, res);
    assert.equal(res.status, 200);
    assert.equal(Object.prototype.hasOwnProperty.call(calls[0], 'manualIpv6Url'), false, `${JSON.stringify(bad)} 不该写进去`);
    assert.equal(calls[0].name, 'ok', '其余合法字段照旧写入');
  }
});

test('行为：面板保存优先地址与手机端同一道校验，存了不生效的地址当场拒', async () => {
  // 固定候选，避免测试随跑机器上的网卡变化：只有 192.168.1.5 是这台电脑检测到的地址。
  const os = require('node:os');
  const realNetworkInterfaces = os.networkInterfaces;
  os.networkInterfaces = () => ({ en0: [{ address: '192.168.1.5', family: 'IPv4', internal: false }] });
  try {
    const state = { preferredLanAddress: '' };
    const calls = [];
    const table = controlRoutes({ state, settingsCalls: calls });

    const rejected = {};
    await table.get('/api/relay/config')({ method: 'POST', body: { preferredLanAddress: '100.86.118.125' } }, rejected);
    assert.equal(rejected.status, 400, JSON.stringify(rejected.body));
    assert.equal(rejected.body.error.code, 'bad-request');
    assert.equal(rejected.body.error.message, '优先的局域网地址不在这台电脑当前检测到的地址里',
      '面板要回手机端那一句，不能另造措辞');
    assert.equal(calls.length, 0, '不生效的地址不许落盘');
    assert.equal(state.preferredLanAddress, '');

    const accepted = {};
    await table.get('/api/relay/config')({ method: 'POST', body: { preferredLanAddress: '192.168.1.5' } }, accepted);
    assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
    assert.equal(calls[0].preferredLanAddress, '192.168.1.5', '检测到的地址照旧能存');

    const cleared = {};
    await table.get('/api/relay/config')({ method: 'POST', body: { preferredLanAddress: '' } }, cleared);
    assert.equal(cleared.status, 200, '空串 = 清掉这次选择，仍合法');
    assert.equal(calls[1].preferredLanAddress, '');
  } finally {
    os.networkInterfaces = realNetworkInterfaces;
  }
});

test('行为：出站协议族策略三档写得进、回得来，非法值整次拒绝', async () => {
  const { POLICIES } = require('../lib/relay/net-family.cjs');
  for (const policy of POLICIES) {
    const state = { ipVersionPolicy: 'auto' };
    const calls = [];
    const table = controlRoutes({ state, settingsCalls: calls });
    const saved = {};
    await table.get('/api/relay/config')({ method: 'POST', body: { ipVersionPolicy: policy } }, saved);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(calls[0].ipVersionPolicy, policy, '合法档位要写进 settings');
    assert.equal(state.ipVersionPolicy, policy, '同一份 settings 要读回新值');
    assert.equal(saved.body.ipVersionPolicy, policy, 'config 的 200 回包要回显已存值，面板才不会永远读到 auto');
  }
  const message = `ipVersionPolicy 只能是 ${POLICIES.join(' / ')}`;
  for (const bad of ['ipv6-only', 'bogus', '', null, 42, ['auto'], {}]) {
    const state = { ipVersionPolicy: 'auto' };
    const calls = [];
    const table = controlRoutes({ state, settingsCalls: calls });
    const rejected = {};
    await table.get('/api/relay/config')({ method: 'POST', body: { ipVersionPolicy: bad, name: 'ok' } }, rejected);
    assert.equal(rejected.status, 400, JSON.stringify(bad));
    assert.equal(rejected.body.error.code, 'bad-request', '沿用本路由既有的错误格式');
    assert.equal(rejected.body.error.message, message, '与手机端同一句文案，不另造措辞');
    assert.equal(calls.length, 0, `${JSON.stringify(bad)} 不该落盘，也不连累同一发里的其余字段`);
    assert.equal(state.ipVersionPolicy, 'auto');
  }
});

test('行为：侧边栏图标开关只认布尔值，与其余配置写进同一份', async () => {
  const calls = [];
  const notifies = [];
  const table = controlRoutes({ state: { desktopPhoneIcon: true, desktopComputerIcon: true }, settingsCalls: calls, notifyCalls: notifies });
  const saved = {};
  await table.get('/api/relay/config')({ method: 'POST', body: { desktopPhoneIcon: false, desktopComputerIcon: true } }, saved);
  assert.equal(saved.status, 200);
  assert.deepEqual(calls[0], { desktopPhoneIcon: false, desktopComputerIcon: true });
  assert.equal(notifies[0], false, '纯图标写入不许顺手重建隧道');

  await table.get('/api/relay/config')({ method: 'POST', body: { desktopPhoneIcon: true, name: '桌机' } }, {});
  assert.equal(notifies[1], true, '混着真实配置项时照旧下发');

  for (const bad of ['false', 0, 1, null, {}]) {
    const badCalls = [];
    const badTable = controlRoutes({ state: { desktopPhoneIcon: true, desktopComputerIcon: true }, settingsCalls: badCalls });
    const res = {};
    await badTable.get('/api/relay/config')({ method: 'POST', body: { desktopPhoneIcon: bad, desktopComputerIcon: bad, name: 'ok' } }, res);
    assert.equal(res.status, 200);
    assert.equal(Object.prototype.hasOwnProperty.call(badCalls[0], 'desktopPhoneIcon'), false,
      `${JSON.stringify(bad)} 不该写成显示状态`);
    assert.equal(Object.prototype.hasOwnProperty.call(badCalls[0], 'desktopComputerIcon'), false);
    assert.equal(badCalls[0].name, 'ok', '其余合法字段照旧写入');
  }
});

test('行为：二维码按 ?relayUrl= 预览出码，且不把预览地址写进配置', async () => {
  // 这条同时钉住「处理函数收的是 req」——它要读 `req.url` 才拿得到预览参数，把形参改名成
  // `_req` 会在面板上静默变成 500（2026-11-01 改这条路由时踩过一次）。
  const state = {
    enabled: true, instanceId: 'i1', pairingCode: '123456', pairingTicket: 't'.repeat(43),
    relayUrl: 'https://real.example.com', name: 'host', lanEnabled: false, lanPort: 18787,
    preferredLanAddress: '', manualLanUrl: '', manualIpv6Url: '',
  };
  const table = controlRoutes({ state });
  const res = {};
  await table.get('/api/relay/pairing')({ method: 'GET', url: '/api/relay/pairing?relayUrl=https://preview.example.com/' }, res);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.relayUrl, 'https://preview.example.com', '预览地址要去掉尾斜杠');
  assert.equal(res.body.pairingCode, '123456');
  assert.match(res.body.svg, /<svg/, '面板要的是那张 SVG');
  assert.equal(state.relayUrl, 'https://real.example.com', '预览只看不写：配置一个字都不许动');

  const off = controlRoutes({ state: { ...state, enabled: false } });
  const blocked = {};
  await off.get('/api/relay/pairing')({ method: 'GET', url: '/api/relay/pairing' }, blocked);
  assert.equal(blocked.status, 409, '没启用远程控制时不出码，说清该先做什么');
});

test('行为：只配一家服务商线路时能出码，一条都没有时如实报没地址', async () => {
  // 关局域网 + 只接一家服务商：这是支持中的配置，出码判定必须认服务商线路。
  const state = {
    enabled: true, instanceId: 'i1', pairingCode: '123456', pairingTicket: 't'.repeat(43),
    relayUrl: '', relayUrls: [], lanEnabled: false, lanPort: 18787,
    zeroNewsUrl: 'https://zero.example.com',
  };
  const table = controlRoutes({ state });
  const res = {};
  await table.get('/api/relay/pairing')({ method: 'GET', url: '/api/relay/pairing' }, res);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.match(res.body.svg, /<svg/, '只接服务商也要真正生成二维码');

  // 一条线路都没有的机器：码里不再塞内置地址，判定如实拒绝；判据没放宽，是码里真没地址。
  // lanPort=0 让这个现场不产出 IPv6 候选 —— 否则真机自带的公网 IPv6 会被当成一条线路
  // （IPv6 从 2026-11-29 起算可用配对地址），「空配置」就不成立了。
  const none = controlRoutes({ state: { ...state, zeroNewsUrl: '', lanPort: 0 } });
  const bare = {};
  await none.get('/api/relay/pairing')({ method: 'GET', url: '/api/relay/pairing' }, bare);
  assert.equal(bare.status, 409, '空配置不再靠内置兜底出码');
});

test('行为：只等 FRP 地址时出码失败给出专门提示，地址已回来则保留原文案', async () => {
  // 全新用户配了 FRP、frpc 首次还在下载 / 连接：配置在、启用标记在，但 frpUrl 还没写回。
  // 这时一句笼统的「没地址」会让人以为配错了，要说清是还在等 FRP 的公网地址。
  const state = {
    enabled: true, instanceId: 'i1', pairingCode: '123456', pairingTicket: 't'.repeat(43),
    relayUrl: '', relayUrls: [], lanEnabled: false, lanPort: 0,
  };
  const frpConfigPresent = {
    status: () => ({ configPresent: true, enabled: true, remoteAddress: '' }),
  };
  const table = controlRoutes({ state, frp: frpConfigPresent });
  const res = {};
  await table.get('/api/relay/pairing')({ method: 'GET', url: '/api/relay/pairing' }, res);
  assert.equal(res.status, 409, '还没拿到地址时不出码');
  assert.match(res.body.error, /FRP/, '要指向 FRP，别让人以为是别的线路配错');
  assert.match(res.body.error, /公网地址|下载|连接/, '要说清是在等地址，给出下一步动作');

  // 地址写回后 FRP 就是码里的一条线路，该正常出码 —— 这正是「等地址就绪」的意义。
  const gotAddress = {
    status: () => ({ configPresent: true, enabled: true, remoteAddress: '1.2.3.4:51887' }),
  };
  const withAddress = controlRoutes({ state: { ...state, frpUrl: '1.2.3.4:51887' }, frp: gotAddress });
  const addr = {};
  await withAddress.get('/api/relay/pairing')({ method: 'GET', url: '/api/relay/pairing' }, addr);
  assert.equal(addr.status, 200, 'frpUrl 写回后就是一条线路，能正常出码', JSON.stringify(addr.body));
  assert.match(addr.body.svg, /<svg/, '拿到地址后要给真正的二维码');

  // FRP 没导入配置（空机器）时，不因为装了 runner 就硬塞 FRP 提示。
  const noConfig = { status: () => ({ configPresent: false, enabled: false, remoteAddress: '' }) };
  const empty = controlRoutes({ state, frp: noConfig });
  const bare = {};
  await empty.get('/api/relay/pairing')({ method: 'GET', url: '/api/relay/pairing' }, bare);
  assert.equal(bare.status, 409);
  assert.doesNotMatch(bare.body.error, /FRP/, '没配 FRP 就别提 FRP');
});

/** 使用真实来源守卫，验证局域网网页访问而不是绕过校验的路由假体。 */
function networkRequest(url, remoteAddress, host, { method = 'GET', headers = {}, body } = {}) {
  // 需求变更（2026-12-17）：控制面写操作要求 content-type 以 application/json 开头，
  // 挡住任意网页 no-cors 盲发 JSON。这里给走 localOnly 的写请求补上合规头，
  // 测来源判据的用例不必再各自声明；method 守卫在 content-type 之前判，405 用例不受影响。
  const write = !['GET', 'HEAD'].includes(String(method).toUpperCase());
  return { url, method, socket: { remoteAddress }, body,
    headers: { host, origin: `http://${host}`, 'sec-fetch-site': 'same-origin',
      ...(write ? { 'content-type': 'application/json' } : {}), ...headers } };
}
function networkResponse() {
  return { status: 0, body: null,
    writeHead(status) { this.status = status; },
    end(raw) { this.body = JSON.parse(String(raw)); } };
}

test('局域网与公网部署：不按来源拦截，只拒绝转发来的请求', async () => {
  // 同一局域网的另一台电脑、公网域名、反代后面都是受支持的管理入口，不能要求宿主先在本机开窗口。
  const state = { enabled: true, instanceId: 'i1', pairingCode: '123456', pairingTicket: 't'.repeat(43),
    relayUrl: 'https://relay.example.com', name: 'host', lanEnabled: false, lanPort: 18787 };
  const table = controlRoutes({ state, localOnly: routing.localOnly, trustedLocalUi: routing.trustedLocalUi });
  for (const [peer, host] of [
    ['127.0.0.1', '127.0.0.1:19387'], ['192.168.1.2', '192.168.1.20:19387'],
    ['::ffff:10.0.0.2', '10.0.0.20:19387'], ['172.31.0.2', '172.31.0.20:19387'],
    ['fd00::2', '[fd00::20]:19387'],
  ]) {
    const status = networkResponse();
    await table.get('/api/relay/status')(networkRequest('/api/relay/status', peer, host), status);
    assert.equal(status.status, 200, `${host} 无需开窗口即可读取状态`);
    const qr = networkResponse();
    await table.get('/api/relay/pairing')(networkRequest('/api/relay/pairing', peer, host), qr);
    assert.equal(qr.status, 200, JSON.stringify(qr.body));
    assert.match(qr.body.svg, /<svg/, `${host} 必须真正生成二维码`);
    const saved = networkResponse();
    await table.get('/api/relay/config')(networkRequest('/api/relay/config', peer, host,
      { method: 'POST', body: { name: 'LAN host' } }), saved);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(state.name, 'LAN host');
  }
  // 公网直连、Host 与来源不一致、带普通反代头都不再拒绝：面板从哪儿打开都能用。
  for (const [peer, host, headers] of [
    ['203.0.113.2', '203.0.113.20:19387', {}],
    ['203.0.113.2', '192.168.1.20:19387', {}],
    ['192.168.1.2', '203.0.113.20:19387', {}],
    ['192.168.1.2', 'dsh.example.com:19387', {}],
    ['192.168.1.2', '192.168.1.20:19387', { 'x-forwarded-for': '192.168.1.3' }],
  ]) {
    const qr = networkResponse();
    await table.get('/api/relay/pairing')(networkRequest('/api/relay/pairing', peer, host, { headers }), qr);
    assert.equal(qr.status, 200, `${host} 不再按来源拒绝`);
    assert.match(qr.body.svg, /<svg/);
  }
  // 经中转 / 局域网代理转发来的照旧拒绝：那条链路是手机的能力面。
  for (const via of ['lan', 'relay', 'tunnel']) {
    const qr = networkResponse();
    await table.get('/api/relay/pairing')(networkRequest('/api/relay/pairing', '127.0.0.1', '127.0.0.1:19387',
      { headers: { 'x-dsh-via': via } }), qr);
    assert.equal(qr.status, 403, JSON.stringify(qr.body));
    assert.equal(qr.body.error.code, 'local_only');
  }
  // 2026-11-21 需求变更：控制面不再按跨站来源拒绝，局域网直连带 cross-site 也照常出码。
  const crossSiteLan = networkResponse();
  await table.get('/api/relay/pairing')(networkRequest('/api/relay/pairing', '192.168.1.2', '192.168.1.20:19387',
    { headers: { 'sec-fetch-site': 'cross-site' } }), crossSiteLan);
  assert.equal(crossSiteLan.status, 200, '跨站来源不再拦，按局域网直连放行');
  const publicStatus = networkResponse();
  await table.get('/api/relay/status')(networkRequest('/api/relay/status', '203.0.113.2', '203.0.113.20:19387'), publicStatus);
  // 2026-11-21 需求变更：只读管理面不再限制来源，公网也直接能读状态、进面板。
  assert.equal(publicStatus.status, 200, '公网读接口不再要求两小时窗口');
});

test('行为：地址库回显手填的 IPv6，并把它缀进 ipv6 候选最后', async () => {
  const table = controlRoutes({
    state: { preferredLanAddress: '', manualLanUrl: '', manualIpv6Url: 'http://[2001:4860:4860::8888]:18787' },
  });
  const res = {};
  await table.get('/api/relay/addresses')({ method: 'GET' }, res);
  assert.equal(res.status, 200);
  assert.equal(res.body.manualIpv6, 'http://[2001:4860:4860::8888]:18787');
  const last = res.body.ipv6[res.body.ipv6.length - 1];
  assert.equal(last.interface, 'manual', '手填那条排最后当兜底，网卡候选一条不删');
  assert.equal(last.url, 'http://[2001:4860:4860::8888]:18787');
});

test('行为：局域网地址栏不回显混进来的中转地址（2026-11-18 现场）', async () => {
  // 户外选路曾把「当前在用的中转地址」写进手机的局域网地址，手机再存成 preferred 传回来，
  // 面板的局域网地址栏就显示了一枚用户没填过的中转地址。这里认出是中转 host 就不再回显。
  const relayHost = 'dsh-relay.example.com';
  const table = controlRoutes({
    state: { relayUrl: `https://${relayHost}`, relayUrls: [`https://${relayHost}`], preferredLanAddress: relayHost },
  });
  const res = {};
  await table.get('/api/relay/addresses')({ method: 'GET' }, res);
  assert.equal(res.status, 200);
  assert.equal(res.body.preferred, '', '中转地址的 host 不许当「优先局域网地址」回显');

  const real = controlRoutes({
    state: { relayUrl: `https://${relayHost}`, relayUrls: [`https://${relayHost}`], preferredLanAddress: '192.168.1.5' },
  });
  const realRes = {};
  await real.get('/api/relay/addresses')({ method: 'GET' }, realRes);
  assert.equal(realRes.body.preferred, '192.168.1.5', '真的局域网地址照旧回显');

  const pubHost = 'ai-hub-de-1.wnluo.com';
  const pub = controlRoutes({
    state: { relayUrl: `https://${pubHost}`, relayUrls: [`https://${pubHost}`], preferredLanAddress: pubHost },
  });
  const pubRes = {};
  await pub.get('/api/relay/addresses')({ method: 'GET' }, pubRes);
  assert.equal(pubRes.body.preferred, '', '中转 host 同样不许回显');
});

test('面板读不到时报的是能定位的诊断，不是一句「还没构建」', () => {
  const source = fs.readFileSync(CONTROL_PLANE, 'utf8');
  // 几条面板地址共用 servePanel。2026-10-10 的真机现场：装完没重启，旧实例挂在被删掉的
  // 目录上，而那句写死的「还没构建」把人往「去跑 React 构建」上带 —— 所以诊断必须现场算。
  const at = source.indexOf('const servePanel');
  assert.notEqual(at, -1, '找不到 servePanel');
  const body = source.slice(at, at + 1200);
  assert.match(body, /panelDiagnosis\(\)/, 'servePanel 必须现场算诊断：三种现场（没重启 / 老版本 / 没构建）分不开，现场就会白折腾');
  assert.match(body, /code: 'panel_missing'/, 'panel_missing 这个 code 要留着');
  assert.ok(!source.includes('面板页面还没构建'), '写死的那句构建提示已被按现场分的诊断取代，别退回去');
});

test('网页管理访问窗口只保护管理面板路由，例外路由逐条说明', () => {
  const source = fs.readFileSync(CONTROL_PLANE, 'utf8');
  // 控制面除了 `/api/relay/*`，还有 `/api/cloudflare/*` 这组兜底隧道启停；两者都按同一套
  // 网页访问窗口保护，盘点时一起纳入，别让新前缀成了漏网的例外。
  // 需求变更（2026-12-17）：一键搭建加了短地址入口 `/setup-network` 与 `/network`，它们同样吐
  // 面板页、同样受网页访问窗口保护（已在 WEB_ACCESS_ROUTES 里），盘点范围要一并纳入。
  const SHORT_PANEL_ROUTES = ['/setup-network', '/network'];
  const routes = registrations(source).map((route) => route.path)
    .filter((route) => route.startsWith('/api/relay/') || route.startsWith('/api/cloudflare/') || SHORT_PANEL_ROUTES.includes(route));
  for (const route of routes) {
    assert.ok(
      WEB_ACCESS_ROUTES.has(route) || NO_WEB_ACCESS.has(route),
      `${route} 必须纳入网页访问窗口，或在 NO_WEB_ACCESS 写明理由`,
    );
  }
  for (const route of WEB_ACCESS_ROUTES) assert.ok(routes.includes(route), `保护清单里的 ${route} 已不存在`);
  for (const [route, reason] of NO_WEB_ACCESS) {
    assert.ok(routes.includes(route), `NO_WEB_ACCESS 里的 ${route} 已不存在，请删除豁免`);
    assert.ok(reason.length > 20, `${route} 的豁免理由要写清楚`);
  }
});

test('面板地址分三类：本机回环 / 局域网 / 公网（域名一律算公网）', () => {
  const scope = (host) => panelScopeOf({ headers: { host } });
  assert.equal(scope('127.0.0.1:19387'), 'loopback');
  assert.equal(scope('localhost:19387'), 'loopback');
  assert.equal(scope('[::1]:19387'), 'loopback');
  assert.equal(scope('127.24.8.9:19387'), 'loopback');
  assert.equal(scope('192.168.1.20:19387'), 'private');
  assert.equal(scope('10.0.0.5'), 'private');
  assert.equal(scope('172.16.4.4:19387'), 'private');
  assert.equal(scope('172.31.4.4:19387'), 'private');
  assert.equal(scope('[fd00::1]:19387'), 'private');
  assert.equal(scope('[fe80::1]:19387'), 'private');
  assert.equal(scope('198.18.0.1:19387'), 'public');
  assert.equal(scope('203.0.113.9:19387'), 'public');
  assert.equal(scope('[240e::1]:19387'), 'public');
  // 域名分不出内网穿透还是公网：一律按公网走（多弹一次确认，比悄悄开放安全）。
  assert.equal(scope('dsh.example.com'), 'public');
  // 拿不到 Host 就别说它是本机。
  assert.equal(panelScopeOf({ headers: {} }), 'public');
  assert.equal(panelScopeOf({}), 'public');
});

test('行为：/status 把面板地址的分类一起报出去（那颗图标据此决定点下去做什么）', async () => {
  const table = controlRoutes({ state: {} });
  const res = {};
  await table.get('/api/relay/status')({ method: 'GET', headers: { host: '192.168.1.20:19387' } }, res);
  assert.equal(res.status, 200);
  assert.equal(res.body.panelScope, 'private');
  assert.equal(res.body.panelUrl, 'http://192.168.1.20:19387/api/relay/panel');
});

test('行为：/status 报「配了几台手机、最近一次连线」（图标标题要说这句）', async () => {
  // 与 `/devices` 同一把键、同一份活记录：两边数出不一样的台数比不显示更糟。
  const table = controlRoutes({
    state: { instanceId: 'i1' },
    credentials: {
      listDevices: () => [],
      listHistory: () => [],
      listDevicesWithHistory: () => ({
        devices: [
          { deviceId: 'a', lastSeenAt: 1_700_000_000_000 },
          { deviceId: 'b', lastSeenAt: 1_700_000_500_000 },
          { deviceId: 'c', lastSeenAt: 0 }, // 绑了但从没连过，不参与「最近」但算台数
        ],
        history: [],
      }),
    },
  });
  const res = {};
  await table.get('/api/relay/status')({ method: 'GET', headers: { host: '127.0.0.1:19387' } }, res);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.devices, { count: 3, lastSeenAt: 1_700_000_500_000 });
});

test('行为：/status 拿不到凭据库时报 null，不编一个 0 台', async () => {
  // 「不知道」与「一台都没有」在界面上是两句不同的话，混成一个就会天天提示去配对。
  const table = controlRoutes({ state: {}, credentials: { listDevices: () => [], listHistory: () => [] } });
  const res = {};
  await table.get('/api/relay/status')({ method: 'GET', headers: { host: '127.0.0.1:19387' } }, res);
  assert.equal(res.status, 200);
  assert.equal(res.body.devices, null);
});

test('管理操作不按来源拦截：公网、局域网、本机都放行，只拒绝转发来的请求', async () => {
  const state = { enabled: true, instanceId: 'i1', pairingCode: '123456', pairingTicket: 't'.repeat(43),
    relayUrl: 'https://relay.example.com', name: 'host', lanEnabled: false, lanPort: 18787 };
  const table = controlRoutes({ state, localOnly: routing.localOnly });
  const cases = [
    ['/api/relay/pairing', 'GET'], ['/api/relay/devices', 'GET'],
    ['/api/relay/devices/history/clear', 'POST'], ['/api/relay/inbox/clear', 'POST'],
  ];
  for (const [route, method] of cases) {
    const publicRes = networkResponse();
    await table.get(route)(networkRequest(route, '203.0.113.2', 'public.example', { method }), publicRes);
    assert.notEqual(publicRes.status, 403, `${route} 不再按来源拒绝公网`);
    const forwarded = networkResponse();
    await table.get(route)(networkRequest(route, '127.0.0.1', '127.0.0.1:19387',
      { method, headers: { 'x-dsh-via': 'relay' } }), forwarded);
    assert.equal(forwarded.status, 403, `${route} 转发来的必须拒绝`);
    assert.equal(forwarded.body.error.code, 'local_only');
  }
});

test('二维码不另造来源判据：与其它路由共用同一个包装层', () => {
  const source = fs.readFileSync(CONTROL_PLANE, 'utf8');
  const at = source.indexOf("'/api/relay/pairing'");
  assert.notEqual(at, -1);
  const end = source.indexOf('registerRoute', at + 1);
  const route = source.slice(at, end < 0 ? at + 1200 : end);
  // 二维码携带一次性票据，来源判断统一在包装层；handler 不另造第二套规则。
  assert.ok(WEB_ACCESS_ROUTES.has('/api/relay/pairing'), '仍留在路由清单里');
  assert.ok(!/trustedLocalUi\(req\)/.test(route), '别在路由 handler 里另造一套更严的判据');
  assert.ok(!/local_operator_only/.test(route), '路由里不自己造来源拒绝');
});

test('控制面不再有「按来源放开」的逐路由参数（来源统一不拦）', () => {
  // 2026-11-21 需求变更：跨站来源不再拦，原先只给面板页的 allowDocumentNavigation 一并删掉，
  // 免得留下一个看起来还在管来源、其实不该再管的死参数。
  const source = fs.readFileSync(CONTROL_PLANE, 'utf8');
  assert.equal(source.includes('allowDocumentNavigation'), false);
});

test('行为：设备清单带「历史有几条」，同一个 handler 按 ?history=1 换成已解绑清单', async () => {
  // 同一台手机可能同时在两张清单的口径里：活动那半只回活着的，已解绑那半整组跳过它。
  // 两条都不是凭据材料，`revokedCount` 只用来决定面板摆不摆那张卡。
  const calls = [];
  const table = controlRoutes({
    state: { instanceId: 'i1' },
    credentials: {
      listDevices: () => [{ deviceId: 'live-1', bindings: 1 }],
      listHistory: () => { calls.push('history'); return [{ deviceId: 'old-1', kind: 'revoked', bindings: 1, name: '旧手机' }]; },
      // 非历史分支走这一条：一份记录扫一次，两份结果一起拿。
      listDevicesWithHistory: () => {
        calls.push('both');
        return {
          devices: [{ deviceId: 'live-1', bindings: 1 }],
          history: [{ deviceId: 'old-1', kind: 'revoked', bindings: 1, name: '旧手机' }],
        };
      },
    },
  });

  const active = {};
  await table.get('/api/relay/devices')({ method: 'GET', url: '/api/relay/devices' }, active);
  assert.equal(active.status, 200);
  assert.equal(active.body.ok, true);
  assert.ok(active.body.serverNow > 0, '面板算「几分钟前」要的是同一台机器上的基准');
  assert.deepEqual(active.body.devices.map((row) => row.deviceId), ['live-1'], '不带 query 还是活动清单');
  assert.equal(active.body.revokedCount, 1, '历史有几行：面板据此决定摆不摆那张卡');
  assert.deepEqual(calls, ['both'], '活清单那一发只好一次扫描：别再为条数另扫一遍');
  calls.length = 0;

  const history = {};
  await table.get('/api/relay/devices')({ method: 'GET', url: '/api/relay/devices?history=1' }, history);
  assert.equal(history.status, 200);
  assert.equal(history.body.ok, true);
  assert.ok(history.body.serverNow > 0);
  assert.ok(Array.isArray(history.body.devices), 'history 分支同样回 devices 数组');
  assert.deepEqual(history.body.devices.map((row) => row.deviceId), ['old-1']);
  assert.equal(Object.prototype.hasOwnProperty.call(history.body, 'revokedCount'), false, '历史分支不必自己报数');
  assert.deepEqual(calls, ['history'], '历史那一发不需要活动那张表，别为了对称白扫一遍');

  // 别的 query 值不当成历史：只认 1，免得 `?history=false` 这种把活动清单换掉。
  const other = {};
  await table.get('/api/relay/devices')({ method: 'GET', url: '/api/relay/devices?history=0' }, other);
  assert.deepEqual(other.body.devices.map((row) => row.deviceId), ['live-1']);
})


test('单台吊销响应保留数字closed', async () => {
  const store = { revokeDevice: () => 1, listDevices: () => [], listDevicesWithHistory: () => ({ devices: [], history: [] }) };
  const table = controlRoutes({ state: { instanceId: 'closed-instance' }, credentials: store, dropDeviceStreams: (id) => { assert.equal(id, 'phone'); return 3; } });
  const res = {};
  await table.get('/api/relay/devices/revoke')({ method: 'POST', body: { deviceId: 'phone' }, headers: {} }, res);
  assert.equal(res.body.closed, 3);
  assert.equal(typeof res.body.closed, 'number');
});

test('单台吊销回包后按那台的 deviceId 撤总控推送登记', async (t) => {
  const core = require('../lib/relay/core.js');
  // 落盘状态里有总控入口与这台实例的写令牌：撤销这一发读的就是它们（与移动端那条吊销
  // 同一份收尾，见 `mobile/paired-devices.js` 的 `revokePushedNotifications`）。
  t.mock.method(core, 'loadState', () => ({
    instanceId: 'push-instance', controlUrl: 'https://control.push.test/findme', controlToken: 'write-1',
  }));
  const posts = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    posts.push({ url, ...init, payload: JSON.parse(init.body) });
    return { ok: true };
  });
  t.mock.method(console, 'warn', () => {});
  const store = { revokeDevice: () => 1, listDevices: () => [], listDevicesWithHistory: () => ({ devices: [], history: [] }) };
  const table = controlRoutes({ state: { instanceId: 'push-instance' }, credentials: store });

  const res = {};
  await table.get('/api/relay/devices/revoke')({ method: 'POST', body: { deviceId: 'phone-1' }, headers: {} }, res);
  assert.equal(res.body.ok, true);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(posts.length, 1, '吊销落地后要撤这台手机在总控的登记');
  assert.equal(posts[0].url, 'https://control.push.test/findme/push/token/delete', '撤的是总控的推送令牌删除口');
  assert.equal(posts[0].method, 'POST');
  assert.equal(posts[0].headers.authorization, 'Bearer write-1', '撤销只认写令牌');
  assert.equal(posts[0].headers['x-dsh-instance'], 'push-instance');
  assert.deepEqual(posts[0].payload, { deviceId: 'phone-1' });
});

function networkRoutesModule(mutate = source => source, globals = {}) {
  const module = { exports: {} };
  vm.runInNewContext(mutate(fs.readFileSync(CONTROL_PLANE, 'utf8')), {
    module, exports: module.exports, require: createRequire(CONTROL_PLANE), __dirname: path.dirname(CONTROL_PLANE),
    process, Buffer, URL, performance, AbortController, fetch, setTimeout, clearTimeout, ...globals,
  });
  return module.exports.registerControlPlaneRoutes;
}

async function pairingWindowContract(mutate, change, phase = 'render') {
  const core = require('../lib/relay/core.js');
  const e2ee = require('../lib/shared/e2ee.js');
  const { openSealedPairRequest } = require('../lib/shared/e2ee-pair.js');
  const state = { enabled: true, instanceId: 'host-before', pairingCode: '123456',
    pairingTicket: Buffer.alloc(32, 1).toString('base64url'),
    relayUrl: 'https://relay.example.com', name: 'host', lanEnabled: false, lanPort: 18787 };
  const nextPairing = { pairingCode: '654321', pairingTicket: Buffer.alloc(32, 2).toString('base64url') };
  let reached, release, invite;
  const waiting = new Promise(resolve => { reached = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  const pause = async () => { reached(); await pending; };
  const nativeRequire = createRequire(CONTROL_PLANE);
  const registerRoutes = networkRoutesModule(mutate, { require(id) {
    if (id === '../relay/core.js') return { ...core, saveState() {},
      rotatePairing(current) { Object.assign(current, nextPairing); return nextPairing; } };
    if (id === 'qrcode') return { async toString(text) {
      invite = JSON.parse(new URL(text).searchParams.get('data'));
      if (phase === 'render') await pause();
      return '<svg></svg>';
    } };
    return nativeRequire(id);
  } });
  const table = controlRoutes({ state, registerRoutes });
  const res = {};
  const request = table.get('/api/relay/pairing')({ method: 'GET', url: '/api/relay/pairing' }, res);
  await waiting;
  try {
    if (change === 'disabled') state.enabled = false;
    else if (change === 'identity') Object.assign(state, nextPairing, { instanceId: 'host-after' });
    else {
      const changed = {};
      const internal = change === 'paired';
      await table.get(internal ? '/api/relay/internal/rotate-pairing' : '/api/relay/regenerate')({
        method: 'POST', body: {}, headers: { authorization: 'Bearer test' },
      }, changed);
      assert.equal(changed.status, 200, '等待出码时，正常换码与配对成功回执仍可完成');
      assert.equal(Boolean(state.lastPairingAt), internal, '仅成功配对回执记录完成时间');
    }
  } finally { release(); }
  await request;
  if (phase === 'render' || change === 'disabled') {
    assert.equal(res.status, 409, '二维码渲染时换票、换身份或停用，必须拒绝返回过期码');
    assert.equal(res.body.svg, undefined, '过期或停用状态不返回二维码');
    return;
  }
  assert.equal(res.status, 200, '窗口打开后应生成当前可用的二维码');
  assert.equal(invite.instanceId, state.instanceId, '扫码路由与宿主使用同一当前身份');
  assert.equal(invite.code, state.pairingCode, '二维码与当前配对码一致');
  assert.equal(res.body.pairingCode, invite.code, '面板的当前码标识与实际二维码一致');
  const key = e2ee.derivePairKey(Buffer.from(invite.ticket, 'base64url'), invite.instanceId);
  const sealed = e2ee.seal(key, Buffer.from(JSON.stringify({
    deviceKey: Buffer.alloc(32, 3).toString('base64url'), keyId: '0102030405060708', device: { deviceId: 'phone' },
  })), e2ee.pairAad(invite.instanceId)).toString('base64');
  const open = (claimedInstanceId, ticket = state.pairingTicket) => openSealedPairRequest({
    ticket, instanceId: state.instanceId, claimedInstanceId, sealed,
  });
  assert.equal(open(invite.instanceId).ok, true, '从新二维码加密的真实配对请求必须能被当前宿主解封');
  assert.equal(open('different-host').ok, false, '宿主身份校验保持生效');
  assert.equal(open(invite.instanceId, Buffer.alloc(32, 4).toString('base64url')).ok, false, '错误票据仍须被拒绝');
}

test('二维码渲染期间换码、配对成功或换身份，取完成后的当前票据', async () => {
  for (const change of ['regenerate', 'paired', 'identity']) await pairingWindowContract(undefined, change);
});
test('二维码渲染时停用，不返回二维码；渲染中轮换票据和身份要求重新获取', async () => {
  await pairingWindowContract(undefined, 'disabled');
  for (const change of ['regenerate', 'paired', 'identity', 'disabled']) await pairingWindowContract(undefined, change, 'render');
});
test('变异：提前捕获票据或省略渲染完成复核，会被二维码验票流程拒绝', async () => {
  const currentCheck = "!state.enabled || payload.instanceId !== state.instanceId || payload.code !== state.pairingCode || payload.ticket !== (state.pairingTicket || '')";
  for (const change of ['regenerate', 'identity', 'disabled']) {
    await assert.rejects(pairingWindowContract(source => source.replace(currentCheck, 'false'), change, 'render'), assert.AssertionError);
  }
});

async function reconnectContract(mutate) {
  const registerRoutes = networkRoutesModule(mutate);
  let release, calls = 0;
  const pending = new Promise(resolve => { release = resolve; });
  const table = controlRoutes({ registerRoutes, reconnectTunnel: async () => { calls += 1; await pending; } });
  const res = {};
  const action = table.get('/api/relay/reconnect')({}, res);
  await Promise.resolve();
  assert.equal(calls, 1, '同配置也必须调用独立重连动作');
  assert.equal(res.status, undefined, '动作尚未受理不能先报成功');
  release(); await action;
  assert.equal(res.status, 200);
  const failed = controlRoutes({ registerRoutes, reconnectTunnel: async () => { throw new Error('worker unavailable'); } });
  const error = {};
  await failed.get('/api/relay/reconnect')({}, error);
  assert.equal(error.status, 502);
  assert.equal(error.body.error.code, 'reconnect-failed');
  const missing = {};
  await controlRoutes({ registerRoutes }).get('/api/relay/reconnect')({}, missing);
  assert.equal(missing.status, 503);
}
test('主动重连调用独立动作，等受理后回执，失败与缺能力不报成功', () => reconnectContract());
test('变异：主动重连退回幂等配置同步会被行为断言拒绝', async () => {
  await assert.rejects(reconnectContract(source => source.replace('await reconnectTunnel()', 'await syncSidecar()')), assert.AssertionError);
});

async function frpAcceptedContract(mutate) {
  const registerRoutes = networkRoutesModule(mutate);
  for (const phase of ['retrying', 'starting', 'failed']) {
    const current = { running: false, retrying: phase === 'retrying', starting: phase === 'starting', error: 'frpc offline' };
    let saved = 0;
    const table = controlRoutes({ registerRoutes, frp: { runId: 1, saveConfig() { saved += 1; }, start: async () => current, status: () => current } });
    const res = {};
    await table.get('/api/relay/frp/import')({ body: { config: 'serverAddr = "example.com"' } }, res);
    assert.equal(saved, 1);
    assert.equal(res.body.ok, phase !== 'failed', '配置已保存并自动重试时按受理处理');
    assert.equal(res.body.status.running, false, '受理不伪造成已连通');
    assert.equal(res.body.status.error, 'frpc offline');
  }
}
test('FRP配置受理包含启动和自动重试，终止失败仍保留真实错误', () => frpAcceptedContract());
test('变异：只认running会误报正在自动重试的导入失败', async () => {
  await assert.rejects(frpAcceptedContract(source => source.replace(' || current.retrying || current.starting', '')), assert.AssertionError);
});

test('Cloudflare 未接入时启停回 503 cloudflare-unavailable', async () => {
  const table = controlRoutes({ state: {} });
  for (const path of ['/api/cloudflare/start', '/api/cloudflare/stop']) {
    const res = {};
    await table.get(path)({}, res);
    assert.equal(res.status, 503);
    assert.equal(res.body.error.code, 'cloudflare-unavailable');
  }
});

test('Cloudflare 启动成功回 ok 并带上当前状态', async () => {
  let started = 0;
  const table = controlRoutes({ state: {}, cloudflare: {
    start: async () => { started += 1; return { running: true } },
    status: () => ({ running: true, url: 'https://demo.trycloudflare.com' }),
  } });
  const res = {};
  await table.get('/api/cloudflare/start')({}, res);
  assert.equal(started, 1);
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.running, true);
  assert.equal(res.body.url, 'https://demo.trycloudflare.com');
});

test('Cloudflare 停止成功回 ok 并带上当前状态', async () => {
  let stopped = 0;
  const table = controlRoutes({ state: {}, cloudflare: {
    stop: async () => { stopped += 1; return { running: false } },
    status: () => ({ running: false, url: '' }),
  } });
  const res = {};
  await table.get('/api/cloudflare/stop')({}, res);
  assert.equal(stopped, 1);
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.running, false);
});

test('ZeroNews 公网地址路由：本机客户端在跑时回可用隧道，读不到也按 200 如实回', async () => {
  const nativeRequire = createRequire(CONTROL_PLANE);
  const registerRoutes = networkRoutesModule(source => source, {
    require(id) {
      // 探针结果由注入假体给，测试不依赖本机是否真的装了 ZeroNews。
      if (id === '../zeronews/probe.cjs') return {
        readZeroNewsEndpoints: async () => ({ ok: true, urls: ['https://zn.takin.cc'], available: true, error: '' }),
      };
      return nativeRequire(id);
    },
  });
  const table = controlRoutes({ state: {}, registerRoutes });
  const res = {};
  await table.get('/api/relay/zeronews/endpoints')({}, res);
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.deepEqual(res.body.urls, ['https://zn.takin.cc']);
  assert.equal(res.body.available, true);
});

test('ZeroNews 彻底清理：有清理能力才做，失败按 200 把 ok / error 如实带回', async () => {
  let calls = 0;
  const table = controlRoutes({ state: {}, zeroNews: {
    purge: async () => { calls += 1; return { ok: false, reset: { attempted: true, ok: false, error: 'need admin' }, cacheRemoved: false, error: 'need admin' }; },
  } });
  const res = {};
  await table.get('/api/relay/zeronews/purge')({}, res);
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, false);
  assert.match(res.body.error, /need admin/);
  assert.equal(calls, 1);

  const missing = controlRoutes({ state: {} });
  const unavailable = {};
  await missing.get('/api/relay/zeronews/purge')({}, unavailable);
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.body.error.code, 'zeronews-unavailable');
});

test('节点小宝线路：设备端在跑时报安装与绑定状态，顺带把已填的地址回给面板', async () => {
  const nativeRequire = createRequire(CONTROL_PLANE);
  const registerRoutes = networkRoutesModule(source => source, {
    require(id) {
      // 设备端状态由注入假体给，测试不依赖本机是否真的装了节点小宝。
      if (id === '../jdxb/probe.cjs') return {
        readStatus: async () => ({ supported: true, installed: true, bound: true, peerid: 'ABC', tun: 'fail', port: 2080, error: '' }),
        readBindUrl: async () => ({ ok: true, url: 'https://yc.iepose.com/bind', error: '' }),
        lineOf: (value) => (value ? { url: 'nb.nblink.cc:15565', transport: 'tcp' } : null),
      };
      return nativeRequire(id);
    },
  });
  const table = controlRoutes({ state: { jdxbUrl: 'nb.nblink.cc:15565' }, registerRoutes });
  const res = {};
  await table.get('/api/relay/jdxb/status')({}, res);
  assert.equal(res.status, 200);
  assert.equal(res.body.installed, true);
  assert.equal(res.body.bound, true);
  assert.equal(res.body.url, 'nb.nblink.cc:15565');
});

test('节点小宝绑定链接：未绑时把设备端的跳转目标交出去，已绑不再去要', async () => {
  let binds = 0;
  const make = (bound) => {
    const nativeRequire = createRequire(CONTROL_PLANE);
    const registerRoutes = networkRoutesModule(source => source, {
      require(id) {
        if (id === '../jdxb/probe.cjs') return {
          readStatus: async () => ({ supported: true, installed: true, bound, peerid: bound ? 'ABC' : '', tun: 'fail', port: 2080, error: '' }),
          readBindUrl: async () => { binds += 1; return { ok: true, url: 'https://yc.iepose.com/bind', error: '' }; },
        };
        return nativeRequire(id);
      },
    });
    return controlRoutes({ state: {}, registerRoutes });
  };
  const unbound = {};
  await make(false).get('/api/relay/jdxb/bind')({}, unbound);
  assert.equal(unbound.body.url, 'https://yc.iepose.com/bind');
  assert.equal(unbound.body.bound, false);
  const before = binds;
  const bound = {};
  await make(true).get('/api/relay/jdxb/bind')({}, bound);
  assert.equal(bound.body.bound, true);
  assert.equal(bound.body.url, '');
  assert.equal(binds, before, '已绑的设备不该再去要绑定链接');
});

test('节点小宝一键安装：装成系统服务后如实回报，失败按 500 带回原因', async () => {
  const nativeRequire = createRequire(CONTROL_PLANE);
  const make = (result) => networkRoutesModule(source => source, {
    require(id) {
      if (id === '../jdxb/provision.cjs') return {
        install: async () => result,
        installedSync: () => Boolean(result.installed),
      };
      return nativeRequire(id);
    },
  });
  const okTable = controlRoutes({ state: {}, registerRoutes: make({ ok: true, installed: true, started: true, error: '' }) });
  const ok = {};
  await okTable.get('/api/relay/jdxb/install')({}, ok);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.started, true);
  assert.equal(ok.body.service.installed, true);
  const badTable = controlRoutes({ state: {}, registerRoutes: make({ ok: false, installed: false, started: false, error: '授权被取消，设备端没有安装' }) });
  const bad = {};
  await badTable.get('/api/relay/jdxb/install')({}, bad);
  assert.equal(bad.status, 500, '装不上不能回 200');
  assert.match(bad.body.error, /取消/);
});

test('节点小宝线路地址：写「域名:端口」归一后落盘且不触发重配，坏地址与清空各有回法', async () => {
  const settingsCalls = [];
  const notifyCalls = [];
  const state = {};
  const table = controlRoutes({ state, settingsCalls, notifyCalls });
  const ok = {};
  await table.get('/api/relay/jdxb/url')({ body: { url: 'https://weadsad.iepose.cn/' } }, ok);
  assert.equal(ok.status, 200);
  assert.equal(ok.body.url, 'https://weadsad.iepose.cn');
  assert.equal(ok.body.transport, 'http', '网页服务那条是 https 地址，按 http 线路报');
  const tcp = {};
  await table.get('/api/relay/jdxb/url')({ body: { url: 'nb.nblink.cc:15565' } }, tcp);
  assert.equal(tcp.body.url, 'nb.nblink.cc:15565');
  assert.equal(tcp.body.transport, 'tcp');
  assert.equal(notifyCalls.at(-1), false, '线路地址不进 sidecar 配置，别触发重配');
  const bad = {};
  await table.get('/api/relay/jdxb/url')({ body: { url: 'nb.nblink.cc' } }, bad);
  assert.equal(bad.status, 400, '缺端口的地址拨不通，必须挡住');
  const badUrl = {};
  await table.get('/api/relay/jdxb/url')({ body: { url: 'ftp://x' } }, badUrl);
  assert.equal(badUrl.status, 400);
  const cleared = {};
  await table.get('/api/relay/jdxb/url')({ body: { url: '' } }, cleared);
  assert.equal(cleared.status, 200);
  assert.equal(state.jdxbUrl, '', '空串 = 撤掉这条线路');
});

test('节点小宝绑定链接：必须手动接管跳转，跟过去就只剩网页没有地址', async () => {
  const { readBindUrl } = require('../lib/jdxb/probe.cjs');
  let seen = null;
  const result = await readBindUrl({
    port: 2080,
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return { ok: false, headers: { get: (key) => (String(key).toLowerCase() === 'location' ? 'https://yc.iepose.com/jdxb_server_pc_v3/?pid=X' : '') } };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.url.startsWith('https://yc.iepose.com/'), true);
  assert.equal(seen.init.redirect, 'manual', '跟着 302 跳过去就拿不到那个地址了');
});

async function probeCleanupContract(mutate) {
  const timers = new Set();
  const registerRoutes = networkRoutesModule(mutate, {
    setTimeout(fn) { const timer = { fn }; timers.add(timer); return timer; },
    clearTimeout(timer) { timers.delete(timer); },
    fetch: async () => { throw new Error('network unreachable'); },
  });
  const res = {};
  await controlRoutes({ registerRoutes }).get('/api/relay/probe-relays')({ body: { urls: ['https://relay.example'] } }, res);
  assert.equal(res.body.results[0].ms, null);
  assert.equal(timers.size, 0, '异常路径也必须撤销6秒探测期限');
}
test('中转探测失败后释放总期限计时器', () => probeCleanupContract());
test('变异：异常分支漏清计时器会被资源断言拒绝', async () => {
  await assert.rejects(probeCleanupContract(source => source.replace('} finally {\n        clearTimeout(timer)\n      }', '}')), assert.AssertionError);
});

test('行为：/status 如实报「外壳改过、要重启」，供侧边栏那颗入口变成提醒', async () => {
  // 外壳改过 = 盘上那份和跑着的不一样 = 这次更新要重启一次 DSH 才把外壳部分用上。
  const changed = controlRoutes({ state: {}, getPluginRuntime: () => ({ status: () => ({ shellChanged: true }) }) });
  const res = {};
  await changed.get('/api/relay/status')({ method: 'GET', headers: { host: '127.0.0.1:19387' } }, res);
  assert.equal(res.status, 200);
  assert.equal(res.body.shellChanged, true);

  // 没有外壳 / 没改 / 量不到：一律 false，绝不假报重启。
  const plain = controlRoutes({ state: {} });
  const res2 = {};
  await plain.get('/api/relay/status')({ method: 'GET', headers: { host: '127.0.0.1:19387' } }, res2);
  assert.equal(res2.body.shellChanged, false);
});

test('状态接口一路取值抛错只点名该路，其余照常回，不再整条 400', async () => {
  const written = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = (chunk) => { written.push(String(chunk)); return true };
  try {
    const table = controlRoutes({
      state: { enabled: true, instanceId: 'i1' },
      tailcat: { status: () => { throw new Error('tailcat snapshot exploded') } },
    });
    const res = {};
    await table.get('/api/relay/status')({ method: 'GET', headers: { host: '127.0.0.1:19387' } }, res);
    assert.equal(res.status, 200, '一路坏不该把整条状态拖成 400');
    assert.equal(res.body.tailcat, null, '坏的那路如实报未取到');
    assert.match(res.body.panelUrl, /\/api\/relay\/panel$/, '其余取值照常回');
    assert.deepEqual(res.body.statusErrors.map((item) => item.field), ['tailcat']);
    assert.ok(written.join('').includes('tailcat snapshot exploded'), '异常原因要连堆栈写进宿主日志');
  } finally {
    process.stderr.write = originalWrite;
  }
});

test('状态接口不再带两个停用字段', async () => {
  const table = controlRoutes({ state: { enabled: true, instanceId: 'i1', publicRelayDisabled: true } });
  const res = {};
  await table.get('/api/relay/status')({ method: 'GET', headers: { host: '127.0.0.1:19387' } }, res);
  assert.equal(res.status, 200);
  assert.equal('publicRelayBlocked' in res.body, false);
  assert.equal('publicRelayDisabled' in res.body, false);
});

/**
 * 总开关的下发结果：配置已经落盘，但旁车没接住时仍要回 200（界面据此显示新开关），
 * 同时把失败放进 applyError。绝不能回到「吞掉异常、弹已生效」那版。
 */
async function toggleContract(registerRoutes) {
  const state = { enabled: false };
  const fail = controlRoutes({
    state, registerRoutes,
    syncSidecar: async () => { throw new Error('worker unavailable'); },
  });
  const res = {};
  await fail.get('/api/relay/toggle')({ body: { enabled: true } }, res);
  assert.equal(res.status, 200);
  assert.equal(res.body.applyError, 'worker unavailable', '下发失败必须原样带回');
  assert.equal(state.enabled, true, '配置仍然落盘，与 /config 同一口径');

  const ok = {};
  await controlRoutes({ registerRoutes }).get('/api/relay/toggle')({ body: { enabled: false } }, ok);
  assert.equal(ok.body.applyError, undefined, '下发成功时不带 applyError');
}
test('总开关下发失败如实回 applyError，仍按已落盘回 200', () => toggleContract());
test('变异：把下发失败吞掉会被总开关守卫拒绝', async () => {
  const swallowed = 'await syncSidecar().catch(() => undefined)';
  const registerRoutes = networkRoutesModule(source => source.replace(
    'try { await syncSidecar() } catch (error) { applyError = String(error?.message || error) }', swallowed,
  ));
  await assert.rejects(toggleContract(registerRoutes), assert.AssertionError);
});
test('面板总开关读 applyError 报失败，不弹成功提示', () => {
  const app = fs.readFileSync(path.join(__dirname, '..', 'React', 'src', 'Console.tsx'), 'utf8');
  const at = app.indexOf('const toggle = (enabled: boolean)');
  assert.notEqual(at, -1);
  const body = app.slice(at, app.indexOf('const restartSidecar', at));
  assert.match(body, /keepApplyError: true/, '总开关必须自己读 applyError，不能让通用请求直接抛掉');
  assert.match(body, /payload\.applyError/, '下发失败要据此改走失败提示');
  assert.match(body, /panel\.shell\.toggleApplyFailed/, '失败提示不是「已启用/已停用」那种成功回执');
});

test('自检把回环判据交给共用记账，且判定变化才触发重报', () => {
  const source = fs.readFileSync(CONTROL_PLANE, 'utf8');
  const handler = registrations(source).find((r) => r.path === '/api/relay/selfcheck');
  assert.ok(handler, '自检路由还在');
  assert.match(handler.handler, /applyLoopbackVerdict\(result\?\.listening\?\.loopback \|\| null\)/, '自检只负责把回环结论交给同一份账');
  const at = source.indexOf('const applyLoopbackVerdict');
  const end = source.indexOf('const localOnly', at);
  const helper = source.slice(at, end);
  assert.match(helper, /noteLoopbackVerdict\(/, '回环判据要交给 ingress-guard，状态视图才读得到');
  assert.match(helper, /ingressGuard\.signalsOf\(/, '重报与否按同一份判据算，不在别处各判一遍');
  assert.match(helper, /onIngressVerdictChanged\(/, '判据变了让总控重报当前线路');
  // 变异：把触发重报那一行整段抹掉，重新解析出的账本必须不再命中。
  const mutatedSource = source.replace(/if \(typeof onIngressVerdictChanged === 'function'\) \{[\s\S]*?\n    \}/, '');
  const mutatedAt = mutatedSource.indexOf('const applyLoopbackVerdict');
  const mutatedEnd = mutatedSource.indexOf('const localOnly', mutatedAt);
  assert.doesNotMatch(mutatedSource.slice(mutatedAt, mutatedEnd), /onIngressVerdictChanged\(/, '抹掉重报接线后这条守卫必须转红');
});

test('轻量回环实测只拨本机 health，并写回同一份入口账', () => {
  const source = fs.readFileSync(CONTROL_PLANE, 'utf8');
  const handler = registrations(source).find((r) => r.path === '/api/relay/loopback');
  assert.ok(handler, '轻量回环路由还在');
  // 2026-11-29：面板手动探针与自动体检都改用 probeLoopbackVerdict —— 一次超时只是没证据，
  // 不能像旧写法那样经 loopbackVerdictOf(null) 变成 blocked 触发落点重连。
  assert.match(handler.handler, /await probeLoopbackVerdict\(port\)/, '轻量回环只拨本机 health');
  assert.doesNotMatch(handler.handler, /loopbackVerdictOf\(/, '不再把 null 直接判成被抢');
  assert.match(handler.handler, /applyLoopbackVerdict\(verdict\)/, '结论要记进入口账，状态与面板才同步');
  assert.doesNotMatch(handler.handler, /connectionCheck\.run\(/, '不跑防火墙那套重探测');
  const mutatedSource = source.replace('/api/relay/loopback', '/api/relay/loopback-mutant');
  assert.ok(!registrations(mutatedSource).some((r) => r.path === '/api/relay/loopback'), '抹掉路由后这条守卫必须转红');
});

test('变异：面板回环探针退回 loopbackVerdictOf(null) 写法就转红', () => {
  const source = fs.readFileSync(CONTROL_PLANE, 'utf8');
  assert.match(source, /async function probeLoopbackVerdict\(port/, '判别探针还在');
  assert.match(source, /if \(!result\.answered\) return \{ state: 'unknown'/, '没回应先当没证据');
  const mutated = source.replace('if (!result.answered) return { state: \'unknown\', reason: \'回环 health 没回应，无法判断端口是否被抢占\' };', '');
  assert.doesNotMatch(mutated, /if \(!result\.answered\) return \{ state: 'unknown'/, '抹掉没回应分支后守卫必须转红');
});

test('控制面不再把「局域网能绑」当成公网落点可用', () => {
  const source = fs.readFileSync(CONTROL_PLANE, 'utf8');
  const handler = registrations(source).find((r) => r.path === '/api/relay/check-port');
  assert.ok(handler, '检查端口路由还在');
  assert.match(handler.handler, /canListen\(port, '0\.0\.0\.0'\)/, '端口探针仍只回答局域网能不能绑，语义不许改');
});

test('出码只带配对入口：隧道与点对点不进码，没有入口时不出码', async () => {
  const base = { enabled: true, instanceId: 'i1', pairingCode: '123456',
    pairingTicket: Buffer.alloc(32, 1).toString('base64url'),
    relayUrl: 'https://relay.example.com', name: 'host', lanEnabled: false, lanPort: 18787 };
  let invite;
  let opened = 0;
  const registerRoutes = networkRoutesModule(source => source, { require(id) {
    if (id === 'qrcode') return { async toString(text) {
      invite = JSON.parse(new URL(text).searchParams.get('data'))
      return '<svg></svg>'
    } }
    return createRequire(CONTROL_PLANE)(id)
  } })
  const window = { address: 'tcp'.repeat(40), port: 48942, key: 'nodekey:' + 'a'.repeat(64),
    proof: 'b'.repeat(128), expiresAt: Date.now() + 120000 };
  const tailcat = { async openPairingWindow() { opened += 1; return window } };
  const p2p = { exchange: () => ({ ok: true, publicKey: 'PUBKEY', port: 48950,
    candidates: ['192.168.1.2:1234', '[240e::1]:1234'], localCandidates: ['10.0.0.1:1234'] }) };
  const table = controlRoutes({ state: { ...base }, registerRoutes, tailcat, p2p });
  const res = {};
  await table.get('/api/relay/pairing')({ method: 'GET', url: '/api/relay/pairing' }, res);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(invite.tailcat, undefined, '隧道是配对后的数据通道，不进配对码');
  assert.equal(invite.p2p, undefined, '点对点身份由会合接口下发，不进配对码');
  assert.equal(opened, 0, '出码不该再顺带开一次两分钟的隧道窗口');

  // 一条配对入口都没有时，隧道 / 点对点都不算地址：不出码，别让手机扫一张注定失败的码。
  // lanPort 置 0 关掉这台测试机自己的 IPv6 候选，才能稳定复现「一条配对入口都没有」。
  const sole = controlRoutes({ state: { ...base, relayUrl: '', relayUrls: [], lanPort: 0 }, registerRoutes, tailcat, p2p });
  invite = undefined;
  const onlyRes = {};
  await sole.get('/api/relay/pairing')({ method: 'GET', url: '/api/relay/pairing' }, onlyRes);
  assert.equal(onlyRes.status, 409, JSON.stringify(onlyRes.body));
  assert.equal(invite, undefined, '出不了码就不该生成二维码文本');
});

test('最坏载荷下仍能出码：二维码不会被重复投递的地址撑爆', async () => {
  const state = { enabled: true, instanceId: 'i1', pairingCode: '123456',
    pairingTicket: Buffer.alloc(32, 1).toString('base64url'),
    relayUrl: 'https://relay.example.com', name: 'host', lanEnabled: true, lanPort: 18787,
    customRoutes: Array.from({ length: 8 }, (_, i) => ({
      url: `https://provider-${i}.example.com`, name: 'X'.repeat(80), transport: 'http' })),
    manualTcpUrl: '103.40.14.14:18787', manualIpv6Url: 'http://[240e::1]:18787' };
  const p2p = { exchange: () => ({ ok: true, publicKey: 'K'.repeat(44), port: 48950,
    candidates: Array.from({ length: 11 }, (_, i) => `[240e:338:5219:52f0::${i + 1}]:64157`) }) };
  const table = controlRoutes({ state, p2p });
  const res = {};
  await table.get('/api/relay/pairing')({ method: 'GET', url: '/api/relay/pairing' }, res);
  assert.equal(res.status, 200, JSON.stringify(res.body).slice(0, 300));
  assert.match(res.body.svg, /<svg/, '最坏载荷也要真的画出码，不能回 500');
});

test('每次装载都补登记冷静期排除项：市场装进来的版本不会挡住别插件的安装', () => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cp-exclude-'));
  const nodeModules = path.join(profileDir, 'node_modules');
  const pkgDir = path.join(nodeModules, 'dsh-mobile-plugin');
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
    name: 'dsh-mobile-plugin', version: '0.5.166',
    optionalDependencies: { 'dsh-mobile-tailcat-linux-x64': '1.1.10', 'dsh-mobile-tailcat-win32-x64': '1.1.10' },
  }));
  const workspace = path.join(profileDir, 'pnpm-workspace.yaml');
  fs.writeFileSync(workspace, 'packages:\n  - .\nminimumReleaseAge: 1440\n');
  controlRoutes({ state: {}, getPluginRuntime: () => ({ status: () => ({ profileNodeModules: nodeModules }) }) });
  const yaml = fs.readFileSync(workspace, 'utf8');
  assert.match(yaml, /^\s+- dsh-mobile-plugin@0\.5\.166$/m, '本体要登记');
  assert.match(yaml, /^\s+- dsh-mobile-tailcat-linux-x64@1\.1\.10$/m, '本机平台包要登记');
  assert.match(yaml, /^\s+- dsh-mobile-tailcat-win32-x64@1\.1\.10$/m, '没装到本机的平台变体也要登记');

  // 没有外壳 / 拿不到 profile 路径：整张控制面照常挂起来，补登记失败不许拖垮装载。
  assert.doesNotThrow(() => controlRoutes({ state: {} }));
});

test('/api/relay/tailcat/enabled 接受 reverseEnabled 布尔；吊销设备清白名单并停反向通道', async () => {
  const forward = [];
  const reverse = [];
  const allowed = ['nodekey:phone-1'];
  const deviceKey = `nodekey:${'e'.repeat(64)}`;
  const serverAddress = `tc${'a'.repeat(64)}`;
  let reverseOwner = 'd1';
  const tailcat = {
    status: () => ({ available: true }),
    allowedClients: () => [...allowed],
    setEnabled: value => forward.push(value),
    setAllowed: value => { allowed.length = 0; allowed.push(...value); },
    setReverseEnabled: value => reverse.push(value),
    revokeReverse: () => reverse.push('revoke'),
    reverseStatus: () => ({
      enabled: reverse.at(-1) === true, state: 'stopped', error: '', path: 'unknown', epoch: 'e1',
      address: serverAddress, privateKey: `privkey:${'b'.repeat(64)}`,
      clientPublicKey: deviceKey, allowedClients: [deviceKey], deviceId: reverseOwner,
    }),
  };
  const table = controlRoutes({
    state: { instanceId: 'i1' },
    localOnly: routing.localOnly,
    trustedLocalUi: routing.trustedLocalUi,
    tailcat,
    credentials: { revokeDevice: () => true },
    dropDeviceStreams: () => 0,
  });
  const handler = table.get('/api/relay/tailcat/enabled');
  assert.ok(handler, '开关路由必须注册');
  const local = networkResponse();
  await handler(
    networkRequest('/api/relay/tailcat/enabled', '127.0.0.1', '127.0.0.1:19387', { method: 'POST', body: { reverseEnabled: true } }),
    local,
  );
  assert.equal(local.status, 200);
  assert.deepEqual(reverse, [true], 'reverseEnabled 必须进 reverse 开关');
  assert.deepEqual(forward, [], '只传 reverseEnabled 不得动正向直连开关');
  assert.equal(local.body.reverseTailcat.enabled, true);
  const snapshotRes = networkResponse();
  await table.get('/api/relay/tailcat')(
    networkRequest('/api/relay/tailcat', '127.0.0.1', '127.0.0.1:19387'),
    snapshotRes,
  );
  assert.equal(snapshotRes.status, 200);
  assert.deepEqual(snapshotRes.body.reverseTailcat, {
    enabled: true, state: 'stopped', error: '', path: 'unknown', epoch: 'e1',
    clientPublicKey: deviceKey, allowedClients: [deviceKey],
  }, '控制面只回状态与非秘密公钥，不回 tc… 地址或私钥');
  assert.doesNotMatch(JSON.stringify(snapshotRes.body), /privkey:|tc[a-zA-Z0-9_-]{40,}/, '控制面快照不得泄露密钥材料');

  for (const via of ['relay', 'lan', 'tunnel']) {
    const proxied = networkResponse();
    await handler(
      networkRequest('/api/relay/tailcat/enabled', '127.0.0.1', '127.0.0.1:19387',
        { method: 'POST', body: { reverseEnabled: false }, headers: { 'x-dsh-via': via } }),
      proxied,
    );
    assert.equal(proxied.status, 403, `经 ${via} 的反向开关必须被 localOnly 挡掉`);
  }

  const revokeAll = table.get('/api/relay/tailcat/revoke');
  await revokeAll(
    networkRequest('/api/relay/tailcat/revoke', '127.0.0.1', '127.0.0.1:19387', { method: 'POST', body: { client: 'nodekey:phone-1' } }),
    networkResponse(),
  );
  assert.deepEqual(allowed, [], '白名单清空');
  assert.equal(reverse.at(-1), false, '白名单清空即停反向通道');

  const deviceRevoke = table.get('/api/relay/devices/revoke');
  await deviceRevoke(
    networkRequest('/api/relay/devices/revoke', '127.0.0.1', '127.0.0.1:19387', { method: 'POST', body: { deviceId: 'd1' } }),
    networkResponse(),
  );
  assert.equal(reverse.at(-1), 'revoke', '吊销设备必须停反向并清状态');
  // 单台吊销不得清空其它手机共用的正向 Tailcat 白名单；非属主吊销不误停反向。
  allowed.push('nodekey:phone-2', 'nodekey:phone-3');
  reverseOwner = 'd1';
  await deviceRevoke(
    networkRequest('/api/relay/devices/revoke', '127.0.0.1', '127.0.0.1:19387', { method: 'POST', body: { deviceId: 'd1' } }),
    networkResponse(),
  );
  assert.deepEqual(allowed, ['nodekey:phone-2', 'nodekey:phone-3'], '单台吊销保留正向白名单');
  const beforeOther = reverse.length;
  reverseOwner = 'owner-2';
  await deviceRevoke(
    networkRequest('/api/relay/devices/revoke', '127.0.0.1', '127.0.0.1:19387', { method: 'POST', body: { deviceId: 'd2' } }),
    networkResponse(),
  );
  assert.equal(reverse.length, beforeOther, '非属主吊销不误停反向通道');
});

test('单台吊销按 deviceId 清这台手机的 P2P 候选缓存并收掉隧道（方案 B）', async () => {
  const forgotten = [];
  const table = controlRoutes({
    state: { instanceId: 'i1' },
    p2p: {
      forgetDevice: deviceId => { forgotten.push(deviceId); return 1; },
      forgetAllPhones: () => { forgotten.push('*'); return 1; },
    },
    credentials: { revokeDevice: () => true },
    dropDeviceStreams: () => 0,
  });
  await table.get('/api/relay/devices/revoke')(
    networkRequest('/api/relay/devices/revoke', '127.0.0.1', '127.0.0.1:19387', { method: 'POST', body: { deviceId: 'd1' } }),
    networkResponse(),
  );
  assert.deepEqual(forgotten, ['d1'], '单台吊销必须把 deviceId 交给 p2p 清理该设备缓存的手机候选');
});
