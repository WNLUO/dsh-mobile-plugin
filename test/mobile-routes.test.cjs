// 2026-12-27：新增 APP 网络页显式反向开关 /reverse-tailcat/enabled（两侧路径对齐）。
// 2026-12-27 需求变更：心跳与事件流同步反向 Tailcat 状态、会合口受理首次交接（契约 §4）。
'use strict';
// 2026-12-19：钉住 connection-info 也报「配置的中转组 + 远程开关」，与心跳同一处取值。
// 2026-12-10：/__lan_pair 是 web 口配对别名，纳入 PUBLIC_ROUTES 钉住它的匿名豁免。
// 公开 health 仅含服务、API 代号与目标实例身份，不公开精确插件版本。
// 电脑绑定是独立加密身份入口，移动路由表同步声明但不授予手机网页权限。

/**
 * 插件的移动端路由表 ↔ App 侧的 apiPaths.ts，逐条对齐。
 *
 * 这条测试存在的理由是一次真实故障：App 的 `renameWorkspace()` / `archiveSession()`
 * 一直在打 `/api/mobile/v1/workspace/rename` 和 `/api/mobile/v1/workspace/archive-session`，
 * 但插件从来没注册过这两条路由——手机端「重命名工作区」和「归档会话」必然 404，而
 * 两边的测试各自都绿：App 侧测的是「我拼出了这个路径」，插件侧测的是「我有的那些
 * handler 逻辑对不对」，没人把两张名单放在一起对过。
 *
 * 现在路由表被抽成 lib/routes/mobile-api.js，这里就直接拿它当真值，反向核对 App 常量表
 * 里的每一条子路径都在插件侧注册了（拼上 API_BASE 之后）。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { ROOT, readRouteTable, readWiring } = require('./lib/wiring.cjs');

const APP_PATHS = path.join(ROOT, '..', 'app', 'src', 'services', 'viewmodels', 'apiPaths.ts');

/**
 * App 侧路径表的缺席只在一种检出下成立：插件被单独 clone 出去（公开发布仓库）。
 * 那条流水线跑的是「发出去的包」，没有主仓的 app/；整仓检出里它必须存在，
 * 所以那一条断言单独留一条用例，而不是把这里的对账整组静默掉。
 */
const NO_APP = !fs.existsSync(APP_PATHS);
const SKIP_NO_APP = NO_APP && `${APP_PATHS} 不存在（插件单独检出），跳过跨仓对账`;

/** App 侧声明的公共前缀。插件侧的路由全部挂在它下面。 */
const API_BASE = '/api/mobile/v1';

test('App 的 apiPaths.ts 在（对齐的前提是这张表能被读到）', { skip: SKIP_NO_APP }, () => {
  assert.ok(fs.existsSync(APP_PATHS), `找不到 ${APP_PATHS}；本测试依赖 App 侧路径常量表`);
});

/**
 * 由中转（dsh-mobile-server）而不是宿主插件提供的路径。
 *
 * App 侧对这些路径打的是 relayBaseUrl。逐条写明原因，不要写成一坨黑名单——否则下一个
 * 人加路由时会以为「插件没注册 = 忘了」，然后在插件里再实现一份。
 */
const RELAY_SERVED = new Map([
  // 2026-10-22：中转回归纯转发后，`deviceCredentialRevoke` 改由插件自己应答
  //（`lib/routes/mobile-api.js`），所以从这里拿掉了——它不再是「中转代答」的路径。
  // 2026-11-10：`/blob` 是宿主离线时唯一能由中转代答的只读路径——它只回电脑侧事先封好的
  // 密文 blob（HK 加密、密钥不进中转），中转不持钥、不解密，能力面只到「取一段密文」。
  // 这是本轮唯一有意破例的「中转代答」，2026-11-10 那次的理由写在提交信息里。
  ['blob', '宿主离线时由中转回事先封好的历史密文 blob；中转不持密钥、不解密，只按设备凭据摘要放行取密文'],
]);

/**
 * App 侧已整体下线、插件侧**故意保留**的移动端路由：子路径 → 为什么。
 *
 * 与 RELAY_SERVED 的区别：那些根本不归插件管；这些插件确实在提供，只是当前 App 不再
 * 调用。保留的唯一理由是**已发布的旧版 App 还在打它**——旧客户端靠 OTA 自更新，但更新
 * 到位前的那一小段窗口里，删路由会让它们从「本地降级匹配」变成 404 报错。
 *
 * 所以每条豁免都要同时满足四条：① 写明保留理由；② 有自己完整的透传契约测试；
 * ③ 插件侧真的还注册着；④ App 侧真的不再声明。后三条由下面的「没腐化」测试钉住。
 * 哪天确认野外没有旧客户端了，就该把路由和这条豁免一起删掉，而不是让它长期挂着。
 */
const LEGACY_ROUTES = new Map([
  ['/session/search', '2026-10 App 侧整条下线「侧栏工作区」的会话搜索，但插件侧的正文检索透传对旧版 App 仍然有效；它的透传契约（500 码元截断、代理对不劈、宿主错误如实上报）由 test/session-search.test.cjs 完整覆盖，不是无主的死路由'],
]);

/**
 * App 侧仍声明、插件侧**按用户要求撤掉**的移动端路由：key → 为什么。
 *
 * 2026-12-18：宿主凭据三条（credentials / credentialsSet / credentialsUnset）已经重新注册
 *（渠道表单的 Key 要落进凭据槽），不再豁免——留着豁免等于把这三条真路由的 404 藏起来。
 *
 * `relayControlSync` 随总控一起下线：插件不再向地址目录上报，这条路径不再注册。
 * APP 侧会在后续改动里撤掉这个常量，在那之前按 key 排除。
 */
const WITHDRAWN_KEYS = new Set(['relayControlSync']);

/**
 * 插件侧**故意不鉴权**的移动端路由：子路径 → 为什么可以公开。
 *
 * 分界线是「配对之前手机手上有没有凭据」：地址体检要在配对之前回答「这个地址上是宿主还是
 * 中转」（App 引导页那颗「检测」按钮消费），那时候手机没有任何 token。宿主回服务名、API 代号与
 * instanceId，供常态探活排除门户和误指向的另一台电脑；instanceId 是公开身份标识，不是密钥或
 * 访问凭据，不授予业务能力。中转侧同路径只标明中转服务入口，两条路都不鉴权才能分辨对面是谁。
 */
const PUBLIC_ROUTES = new Map([
  ['/health', '地址体检：配对之前就要区分宿主与中转。宿主回 service/apiVersion/instanceId，用公开实例标识核对探活目标；instanceId 不是密钥或访问凭据，不授予业务能力；中转同路径只公开服务入口身份'],
  // 配对本身就在「还没有 token」的时刻发生，包 guarded 就是死循环。它的凭据是**配对码**
  // 而不是 token：码对得上才签发 token 与设备凭据，连错 5 次锁 60 秒（见 lib/mobile/pairing.js）。
  ['/pair', '配对：手机用配对码换 token 与设备凭据，此刻还没有 token 可验。凭据是配对码本身，附带失败限流；归宿主应答，中转只按实例标识转发'],
  // 旧入口不在 API_BASE 下，也不是 App 的 PATH 成员：手机对非中转地址（手填公网直连指向 web 口）
  // 固定打它，与 /api/mobile/v1/pair 同 handler 同凭据，只是宿主静态路由会先拿 GET-only 挡成 405。
  ['/__lan_pair', '手机对非中转地址配对固定打这个旧入口，与 web 口 /api/mobile/v1/pair 同 handler 同凭据，配对前无 token，必须匿名；否则宿主静态路由 GET-only 挡成 405'],
  ['/remote-computers/pair', '电脑独立配对：仅接受本机显式签发、十分钟一次性随机邀请的加密证明，成功后发独立电脑网页授权，不能使用六位码或手机已有凭据冒领；由 remote-host.test.cjs 验证'],
]);

/** 从 PATH 对象里抽出所有 `key: '/子路径'`。 */
function appSubPaths() {
  const source = fs.readFileSync(APP_PATHS, 'utf8');
  const body = source.slice(source.indexOf('export const PATH = {'));
  return [...body.matchAll(/^\s{2}(\w+):\s*'([^']+)'/gm)]
    .map((m) => ({ key: m[1], sub: m[2] }))
    .filter(({ key }) => !RELAY_SERVED.has(key) && !WITHDRAWN_KEYS.has(key));
}

/** 插件路由表里注册的全部路径。 */
function pluginPaths() {
  const table = readRouteTable();
  return new Set([...table.matchAll(/path:\s*'([^']+)'|(?:^|\s)route\('([^']+)'/gm)].map((m) => m[1] || m[2]));
}

test('App 声明的每一条移动端路径，插件侧都真的注册了', { skip: SKIP_NO_APP }, () => {
  const registered = pluginPaths();
  const missing = appSubPaths()
    .map(({ key, sub }) => ({ key, full: `${API_BASE}${sub}` }))
    .filter(({ full }) => !registered.has(full));
  assert.deepEqual(missing, [], `App 会打、插件没注册（真机上必然 404）：\n${missing.map((m) => `  ${m.key} → ${m.full}`).join('\n')}`);
  assert.ok(appSubPaths().length >= 30, '解析出来的 App 路径条数偏少，正则可能失效了');
});

test('右栏「打开文件」那条：两侧都叫 /file/read，且与 /session/file 是两条路', { skip: SKIP_NO_APP }, () => {
  const registered = pluginPaths();
  // 插件侧：注册在这张表上（走 route() 即需 token）。
  assert.ok(registered.has(`${API_BASE}/file/read`), `插件侧没注册 ${API_BASE}/file/read`);
  // App 侧：按**值**对账，不钉 key 名 —— 改名不该让这条守卫假红，路径才是契约。
  const app = fs.readFileSync(APP_PATHS, 'utf8');
  assert.match(app, /^\s{2}\w+:\s*'\/file\/read',?$/m, "App 侧 apiPaths.ts 得声明一条 '/file/read'");
  // 两条并存：卡片/正文链接那条仍只认本会话工作区与交付声明，不能被这条顶掉。
  assert.ok(registered.has(`${API_BASE}/session/file`), `卡片取字节那条被人删了：${API_BASE}/session/file`);
});

test('已审核扩展清单的两条：两侧同名，清单在前、取文件在后', { skip: SKIP_NO_APP }, () => {
  const registered = pluginPaths();
  for (const sub of ['/extension/catalog', '/extension/catalog/file']) {
    assert.ok(registered.has(`${API_BASE}${sub}`), `插件侧没注册 ${API_BASE}${sub}`);
  }
  // 与 /file/read 那条同一口径：按**值**对账，不钉 key 名 —— 路径才是契约。
  const app = fs.readFileSync(APP_PATHS, 'utf8');
  assert.match(app, /^\s{2}\w+:\s*'\/extension\/catalog',?$/m, "App 侧 apiPaths.ts 得声明一条 '/extension/catalog'");
  assert.match(app, /^\s{2}\w+:\s*'\/extension\/catalog\/file',?$/m, "App 侧 apiPaths.ts 得声明一条 '/extension/catalog/file'");
});

test('由中转提供的路径清单本身没腐化（App 里那把钥匙还在）', { skip: SKIP_NO_APP }, () => {
  const all = fs.readFileSync(APP_PATHS, 'utf8');
  for (const [key, why] of RELAY_SERVED) {
    assert.ok(new RegExp(`^\\s{2}${key}:`, 'm').test(all), `RELAY_SERVED 里的 ${key} 在 apiPaths.ts 里已经不存在了，请删掉这条豁免`);
    assert.ok(why.length > 20, `RELAY_SERVED 里的 ${key} 得写清为什么由中转提供`);
  }
  // 2026-10-22 之后中转不再代答业务路径：它是纯转发，所有路径都落到插件。
  // 2026-11-10 起唯一例外是 `/blob`：只回电脑侧封好的密文（HK 加密、密钥不进中转），
  // 中转只做「按设备凭据放行取一段密文」，不解密、不解释业务。再出现别的一律先确认它
  // 真的不该由宿主回答。
  assert.equal(RELAY_SERVED.size, 1, '中转代答只允许 /blob 这一条密文路径；确需新增请先确认它真的不该由宿主回答');
});

test('保留的旧客户端路由清单本身没腐化', { skip: SKIP_NO_APP }, () => {
  const registered = pluginPaths();
  const known = new Set(appSubPaths().map(({ sub }) => `${API_BASE}${sub}`));
  for (const [sub, why] of LEGACY_ROUTES) {
    const full = `${API_BASE}${sub}`;
    assert.ok(registered.has(full), `LEGACY_ROUTES 里的 ${full} 插件侧已经没注册了，请删掉这条豁免`);
    assert.ok(!known.has(full), `LEGACY_ROUTES 里的 ${full} 在 apiPaths.ts 里又出现了（App 侧又接上了它），请删掉这条豁免`);
    assert.ok(why.length > 40, `LEGACY_ROUTES 里的 ${full} 得写清为什么保留`);
  }
  assert.equal(LEGACY_ROUTES.size, 1, '豁免要逐条写理由，不要胀成黑名单；确需新增请连同这份判定一起改');
});

test('插件侧没有 App 从不打的移动端路由（死路由要么删要么补测试）', { skip: SKIP_NO_APP }, () => {
  const known = new Set(appSubPaths().map(({ sub }) => `${API_BASE}${sub}`));
  const registered = [...pluginPaths()];
  // 只比 /api/mobile/v1 下的；control-plane 的 /api/relay/* 是桌面端用的，不在此表。
  // LEGACY_ROUTES 里的是「留给旧版 App 的」，它们有自己的契约测试，不算死路由。
  const extra = registered.filter((p) => p.startsWith(API_BASE) && !known.has(p) && !LEGACY_ROUTES.has(p.slice(API_BASE.length)));
  assert.deepEqual(extra, [], `插件注册了 App 从不请求的移动端路由：\n${extra.map((p) => `  ${p}`).join('\n')}`);
});

test('路由表是纯表：不出现 shell、系统设置这类越界能力', () => {
  // 移动 API 的设计前提是不暴露 shell 与系统设置。新增路由时若引入这两类能力，
  // 应当先改设计，而不是先加路由。
  // 先剥注释：路由表的注释里会举 `command/executed` 之类的宿主事件名当例子，那是散文。
  const table = readRouteTable()
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"\\])\/\/.*$/gm, '$1');
  for (const forbidden of ['/shell', '/system-settings', '/exec', '/run-command']) {
    assert.ok(!table.includes(forbidden), `移动端路由表里不该出现 ${forbidden}`);
  }
});

test('插件里的 handler 全部经守卫挂载，没有裸奔的', () => {
  const table = readRouteTable();
  const bare = [...table.matchAll(/registerRoute\(\{\s*kind:\s*'exact',\s*path:\s*'\/api\/mobile\/v1([^']*)',\s*handler:(?!\s*guarded\()/g)]
    .map((m) => m[1])
    .filter((sub) => !PUBLIC_ROUTES.has(sub));
  assert.deepEqual(bare, [], '移动端路由必须走 guarded()，否则等于没有 token 校验；确需公开请连同 PUBLIC_ROUTES 的判定一起改');
  // 每条注册都该经过 route() 或 guarded()：统计一下两种入口的条数。
  const viaRoute = (table.match(/^\s*route\('/gm) || []).length;
  const viaGuarded = (table.match(/handler:\s*guarded\(/g) || []).length;
  assert.equal(viaGuarded, 2, '直接用 guarded 的只有 status 与 connection-info 两条（它们不走 route()）');
  assert.ok(viaRoute >= 45, `移动端路由条数偏少（${viaRoute}），表可能没挂全`);
});

test('心跳里必须带 P2P 那一格（否则 App 永远显示「未配置」）', () => {
  // 这条钉的是一个真实故障：`/api/mobile/v1/status` 只回了 instanceId / name / relayUrl
  // 那几格，**完全没有 p2p**。于是 App 每 30 秒问一次都拿不到任何 P2P 信息，界面上就只能
  // 写「未配置」—— 而电脑面板那边明明显示「等待手机接入」，两边说的是同一件事，一边有
  // 数据、一边没有。手表/手机都连得上插件了，状态完全同步得过来。
  const table = readRouteTable();
  const statusBlock = table.slice(table.indexOf("path: '/api/mobile/v1/status'"));
  const body = statusBlock.slice(0, statusBlock.indexOf('}) })'));
  assert.match(body, /p2p\s*:/, '/status 的回包里必须有 p2p 这一格');
  assert.match(body, /p2p\.status\(\)/, '这一格要直接取门面的 status()，不要另算一套');
});

test('心跳里必须带 Cloudflare 兜底隧道那一格（独立线路自己的状态）', () => {
  // 照上面 p2p 那格的先例：`/status` 要回 cloudflare 状态（available / running / error /
  // url / enabled / starting / retrying / waitingForPort），手机才能画出这条独立线路。
  // 它必须直接取 runner 的 `status()`，不在路由层另算一套。
  const table = readRouteTable();
  const statusBlock = table.slice(table.indexOf("path: '/api/mobile/v1/status'"));
  const body = statusBlock.slice(0, statusBlock.indexOf('}) })'));
  assert.match(body, /cloudflare\s*:/, '/status 的回包里必须有 cloudflare 这一格');
  assert.match(body, /deps\.cloudflare[\s\S]*?\.status\(\)/, '这一格要取 deps.cloudflare.status()，不要另算一套');
});

test('心跳里那一格 Cloudflare 必须真由装配层递进来（否则永远是 null）', () => {
  // 2026-11-22 现场：电脑面板上 Cloudflare 显示「运行中」、还带着一条 trycloudflare 地址，
  // 手机网络页却写「未配置」，用户以为同步坏了。根源不在路由表：`/status` 那格取的是
  // `deps.cloudflare.status()`，而装配层递给 `registerMobileRoutes` 的依赖表里**没有**
  // `cloudflare` —— 这一格永远落成 null，手机只能按「这台电脑没有这条线路」画。
  // 上面几条只钉「路由表里的写法」，钉不住「这份依赖到底递没递进来」，所以单独读装配层。
  const wiring = readWiring();
  const at = wiring.indexOf('registerMobileRoutes({');
  assert.ok(at > 0, '装配层找不到 registerMobileRoutes({');
  const open = wiring.indexOf('{', at);
  let depth = 0;
  let end = -1;
  for (let i = open; i < wiring.length; i += 1) {
    if (wiring[i] === '{') depth += 1;
    else if (wiring[i] === '}') { depth -= 1; if (depth === 0) { end = i; break; } }
  }
  assert.ok(end > open, 'registerMobileRoutes 的依赖表没有闭合');
  const deps = wiring.slice(open, end + 1);
  assert.match(deps, /(^|[\s,{])p2p\s*,/m, '切错块了：依赖表里应该含 p2p 那一项');
  assert.match(deps, /(^|[\s,{])cloudflare\s*,/m,
    '依赖表必须把 cloudflare 递给移动端路由，否则 /status 的 cloudflare 永远是 null，手机永远写「未配置」');
});

test('connection-info 带回独立的 cloudflareUrl 字段（不塞 directUrl）', () => {
  // Cloudflare 是新线路、独立一格：不能并进 directUrl。手机据此落到自己的 Cloudflare 槽。
  const table = readRouteTable();
  const at = table.indexOf("route('/api/mobile/v1/connection-info'");
  assert.ok(at > 0, 'connection-info 路由不见了');
  const end = table.indexOf("route('/api/mobile/v1/p2p/rendezvous'", at);
  const body = table.slice(at, end > at ? end : at + 3000);
  assert.match(body, /cloudflareUrl\s*:/, 'connection-info 的回包里必须有 cloudflareUrl 这一格');
});

test('connection-info 与心跳同源报「配置的中转组」与远程开关（清空后不被运行线路写回）', () => {
  // 手机侧 `applyReportedRelayAddress` 只在「新宿主报了 `relayConfigUrls`」时按配置组走，
  // 否则退回「运行线路同时当配置」。只走公网那一档只问 `/connection-info`：这一条不带配置组，
  // 用户清空配置后旧隧道还没断干净的那几秒，运行线路就把老地址又写回去了。
  // 两格必须在同一处取值（`relayConfigOf`），两处各拼一遍迟早分叉。
  const table = readRouteTable();
  const helperAt = table.indexOf('const relayConfigOf = () => ({');
  assert.ok(helperAt > 0, '缺少 relayConfigOf：配置组与远程开关必须有一份共用取值');
  const helper = table.slice(helperAt, table.indexOf('})', helperAt) + 2);
  assert.match(helper, /relayConfigUrls:\s*relayCore\.relayAddressesOf\(state\)\.relayUrls/,
    '配置组要取 core 的收敛结果（配置原值），不许读运行线路');
  assert.match(helper, /remoteEnabled:\s*Boolean\(state\.enabled\)/,
    '远程开关要取内存里那一份 `enabled`，与心跳同一个口径');

  const statusBlock = table.slice(table.indexOf("path: '/api/mobile/v1/status'"));
  const statusBody = statusBlock.slice(0, statusBlock.indexOf('}) })'));
  assert.match(statusBody, /\.\.\.relayConfigOf\(\)/, '/status 要带这一份');
  assert.match(statusBody, /^\s*relayUrl,\s*$/m, '/status 仍要单列运行线路（两格不能合并）');
  assert.match(statusBody, /^\s*relayUrls,\s*$/m, '/status 的运行线路也要单列成组');

  const at = table.indexOf("route('/api/mobile/v1/connection-info'");
  assert.ok(at > 0, 'connection-info 路由不见了');
  const end = table.indexOf("route('/api/mobile/v1/p2p/rendezvous'", at);
  const body = table.slice(at, end > at ? end : at + 3000);
  assert.match(body, /\.\.\.relayConfigOf\(\)/, 'connection-info 也要带这一份（只走公网那一档只问这条）');
  // 运行线路照旧两格：手机要先有 `relayUrl` / `relayUrls` 才会处理这份回包（含清空）。
  assert.match(body, /relayUrl,\s*relayUrls,\s*(?:\/\/[^\n]*\n\s*)*\.\.\.relayConfigOf\(\)/,
    'connection-info 必须把「当前线路」与「配置组」分开并列报出');
});

test('心跳里必须带「这一代少了什么」那一格（否则容量退化又是静默的）', () => {
  // 与上一条同一个病：官方工具解析不到同代那份时，宿主不失败、手机照常连上，只是某个
  // 工具不见了，模型只会说「不可用」。这一格是 App 唯一能说出「这几项现在用不了」的来源。
  // 它必须走 readCapabilityReport()（「没检查」要能和「检查了没问题」分开），
  // 不能在路由层另拼一个空数组。
  const table = readRouteTable();
  const statusBlock = table.slice(table.indexOf("path: '/api/mobile/v1/status'"));
  const body = statusBlock.slice(0, statusBlock.indexOf('}) })'));
  assert.match(body, /capabilities\s*:/, '/status 的回包里必须有 capabilities 这一格');
  assert.match(body, /readCapabilityReport\(\)/, '这一格要取那份活体台账，不要在路由里另算一套');
});

test('心跳里必须带「这台电脑装没装团队」那一格', () => {
  // 新对话页还没有会话号，读不到 `/session/stats` 的 `agentTeam` 投影 —— 判断那一行画不画
  // 只能问心跳。没有这一格，用户一点「新对话」那个开关就凭空消失、进了会话才冒出来。
  const table = readRouteTable();
  const statusBlock = table.slice(table.indexOf("path: '/api/mobile/v1/status'"));
  const body = statusBlock.slice(0, statusBlock.indexOf('}) })'));
  assert.match(body, /teamAvailable\s*:/, '/status 的回包里必须有 teamAvailable 这一格');
  assert.match(body, /hasAgentTeams\(ctx\)/, '这一格要问宿主注册没注册 agentTeams，不要在路由里另猜');
});

test('心跳里必须带「宿主新根会话的团队默认开关」那一格', () => {
  const table = readRouteTable();
  const statusBlock = table.slice(table.indexOf("path: '/api/mobile/v1/status'"));
  const body = statusBlock.slice(0, statusBlock.indexOf('}) })'));
  assert.match(body, /teamDefaultEnabled\s*:\s*sessionTeam\.defaultEnabledOf\(ctx\)/,
    '/status 要从 settings 读宿主默认的团队开关，老宿主回 null');
});

test('心跳不再下发设备权限档（权限档位已移除，所有设备一律全权）', () => {
  // 2026-11-20 需求变更：权限档位整体撤掉，所有设备一律全权，`/status` 不再带 `permissions`
  // 这一格。这条钉住「别把已撤的档位又加回来」——加回来手机侧就会按一个不存在的子集去限权。
  const table = readRouteTable();
  const statusBlock = table.slice(table.indexOf("path: '/api/mobile/v1/status'"));
  const body = statusBlock.slice(0, statusBlock.indexOf('}) })'));
  assert.doesNotMatch(body, /permissions\s*:/, '/status 不应再带 permissions 这一格');
});

test('公开路由清单本身没腐化', () => {
  const table = readRouteTable();
  for (const [sub, why] of PUBLIC_ROUTES) {
    // 多数条目是 API_BASE 下的子路径；/__lan_pair 是根级旧入口，按原路径核对。
    const registered = table.includes(`'${sub}'`) || table.includes(`'${API_BASE}${sub}'`);
    assert.ok(registered, `PUBLIC_ROUTES 里的 ${sub} 插件侧已经没注册了，请删掉这条豁免`);
    assert.ok(why.length > 40, `PUBLIC_ROUTES 里的 ${sub} 得写清为什么可以公开`);
  }
  // 新需求增加电脑的一次性加密配对；随机邀请本身是认证，不使用手机 token 守卫。
  // 2026-12-10：web 口补上手机旧入口 /__lan_pair（根级别名，不在 API_BASE 下），共四条。
  assert.equal(PUBLIC_ROUTES.size, 4, '地址体检、手机配对、独立电脑配对与 web 口 /__lan_pair 别名共四条入口，各自必须保留认证理由与行为测试');
});
/**
 * 报名那条路由必须从 `req.body` 取请求体。
 *
 * 协议 v2 的请求体是**守卫读掉的**：`createGuarded` 先 `readBody(req)` 解密、把明文放进
 * `req.body`，原始流到 handler 手里已经是空的。自己 `for await (const chunk of req)` 只会
 * 拿到空串，于是公钥永远是空的、一律 400 —— 手机那边看到的就是一句笼统的失败，而宿主日志
 * 里什么都没有。`readJson(req)` 就是这个文件里通用那一版：有 `req.body` 用 `req.body`，
 * 没有（老客户端明文）才读流。
 */
test('报名路由从 req.body 取请求体，不自己读流', () => {
  const table = readRouteTable();
  const at = table.indexOf("route('/api/mobile/v1/tunnel'");
  assert.ok(at > 0, '报名路由不见了');
  const body = table.slice(at, at + 900);
  assert.ok(/const body = await readJsonBody\(req, 64 \* 1024\)/.test(body), '必须用 readJsonBody(req) 取请求体（信封的明文在 req.body，原始流已经被守卫读掉）');
  assert.ok(!/for await \(const chunk of req\)/.test(body), '别自己读请求流：信封请求的那条流已经被守卫读掉，读出来是空的');
});

test('心跳、事件流快照与会合口都接上反向 Tailcat，显式开关另走一条新路径', () => {
  // 2026-12-27 需求变更：APP 网络页新增显式反向开关，按契约两侧同步新增
  // /api/mobile/v1/reverse-tailcat/enabled；原先「不新增移动 API 路径」的判据只适用于首次交接。
  const table = readRouteTable();
  const statusBlock = table.slice(table.indexOf("path: '/api/mobile/v1/status'"));
  const statusBody = statusBlock.slice(0, statusBlock.indexOf('}) })'));
  assert.match(statusBody, /const reverseTailcat = reverseSnapshotOf\(req\.__dshRecord/, '/status 要按属主取反向状态');
  assert.match(statusBody, /\.\.\.\(reverseTailcat !== undefined \? \{ reverseTailcat \} : \{\}\)/, '/status 只给属主回反向状态这一格');
  const snapshotAt = table.indexOf('const routeStateSnapshot = deviceId => {');
  assert.ok(snapshotAt > 0, '找不到 routeStateSnapshot');
  const snapshotBody = table.slice(snapshotAt, table.indexOf('};', snapshotAt));
  assert.match(snapshotBody, /reverseTailcat:\s*reverseRouteStateOf\(deviceId\)/, '事件流快照要同步稳定字段');
  const helperAt = table.indexOf('const reverseRouteStateOf = deviceId => {');
  assert.ok(helperAt > 0, '找不到 reverseRouteStateOf');
  const helperBody = table.slice(helperAt, table.indexOf('}', helperAt));
  assert.doesNotMatch(helperBody, /address/, 'tc… 地址是密钥材料，不进推流快照');
  assert.match(helperBody, /clientPublicKey/, '事件流快照同步非秘密 clientPublicKey');
  assert.match(helperBody, /live\.deviceId !== deviceId/, '事件流快照与心跳同口径：非属主不拿这一格');
  const rendezvousAt = table.indexOf("route('/api/mobile/v1/p2p/rendezvous'");
  assert.ok(rendezvousAt > 0);
  const rendezvousBody = table.slice(rendezvousAt, table.indexOf('route(', rendezvousAt + 10));
  assert.match(rendezvousBody, /setReverseHandoff\(handoff, record && record\.deviceId\)/, '会合口要按属主受理可选 reverseTailcat 首次交接');
});

test('APP 网络页反向开关：两侧都声明 /reverse-tailcat/enabled', { skip: SKIP_NO_APP }, () => {
  const registered = pluginPaths();
  assert.ok(registered.has(`${API_BASE}/reverse-tailcat/enabled`), `插件侧没注册 ${API_BASE}/reverse-tailcat/enabled`);
  const app = fs.readFileSync(APP_PATHS, 'utf8');
  assert.match(app, /^\s{2}\w+:\s*'\/reverse-tailcat\/enabled',?$/m, "App 侧 apiPaths.ts 得声明一条 '/reverse-tailcat/enabled'");
});

test('APP 网络页显式开关：manage 权限 + 属主校验 + 显式布尔，回包绝不带 tc…/私钥', async () => {
  const { registerMobileRoutes } = require('../lib/routes/mobile-api.js');
  const routes = new Map();
  const calls = [];
  const handoffs = [];
  let enabled = false;
  const PUB = `nodekey:${'e'.repeat(64)}`;
  const tailcat = {
    status: () => ({ available: true, deviceId: 'd1' }),
    reverseStatus: () => ({
      enabled, state: enabled ? 'starting' : 'stopped', error: '', path: 'unknown',
      address: `tc${'a'.repeat(64)}`, privateKey: `privkey:${'b'.repeat(64)}`,
      publicKey: PUB, deviceId: 'd1',
    }),
    setReverseEnabled: value => { calls.push(value); enabled = Boolean(value); return true; },
    setReverseHandoff: (value, deviceId) => { handoffs.push([value, deviceId]); return true; },
  };
  registerMobileRoutes({
    registerRoute: r => routes.set(r.path, r.handler),
    registerUpgradeRoute: () => {},
    guarded: h => (req, res) => h({ logger: { error() {} } }, req, res),
    state: { instanceId: 'i1', name: 'pc', enabled: true },
    getSidecarSnapshot: () => ({ lan: { updatedAt: 1 }, tunnel: {} }),
    safeLanCandidates: () => [],
    safeIpv6Candidates: () => [],
    lanPortInUse: () => 18787,
    hostMetadata: () => ({}),
    preview: { handleUpgrade: () => {} },
    tailcat,
    p2p: { status: () => ({ available: false }) },
  });
  try {
    function response() {
      return { status: 0, body: null,
        writeHead(status) { this.status = status; },
        end(raw) { this.body = JSON.parse(String(raw)); } };
    }
    const url = '/api/mobile/v1/reverse-tailcat/enabled';
    const handler = routes.get(url);
    assert.ok(handler, '显式开关路由必须注册');

    const call = (body, record = { deviceId: 'd1', permissions: ['manage'] }, method = 'POST') => {
      const res = response();
      const req = { method, url, __dshRecord: record };
      if (body === null || body === undefined) {
        // 信封守卫会解出明文放进 req.body；空/坏请求体没有这一格，流立即结束。
        req.on = (event, cb) => { if (event === 'end') queueMicrotask(cb); };
      } else {
        req.body = body;
      }
      return handler(req, res).then(() => res);
    };

    const on = await call({ enabled: true });
    assert.equal(on.status, 200);
    assert.deepEqual(on.body, { ok: true, enabled: true });
    assert.deepEqual(calls, [true], '显式布尔才调用 setReverseEnabled');
    assert.doesNotMatch(JSON.stringify(on.body), /tc[a-zA-Z0-9_-]{20,}|privkey:/, '回包绝不返回 tc… 地址或私钥');

    const off = await call({ enabled: false });
    assert.equal(off.status, 200);
    assert.deepEqual(off.body, { ok: true, enabled: false });
    assert.deepEqual(calls, [true, false]);

    // 非显式布尔不调用门面。
    for (const bad of [{}, { enabled: 'true' }, { enabled: 1 }, { enabled: null }, null]) {
      const res = await call(bad);
      assert.equal(res.status, 400, `${JSON.stringify(bad)} 必须 400`);
      assert.equal(res.body.error.code, 'bad-request');
    }
    assert.equal(calls.length, 2, '非布尔请求不得驱动开关');

    const method = await call({ enabled: true }, undefined, 'GET');
    assert.equal(method.status, 405, '只接受 POST');

    const noManage = await call({ enabled: true }, { deviceId: 'd1', permissions: ['view'] });
    assert.equal(noManage.status, 403, '缺 manage 权限要 403');
    assert.equal(noManage.body.error.code, 'permission-denied');

    const otherOwner = await call({ enabled: false }, { deviceId: 'd2', permissions: ['manage'] });
    assert.equal(otherOwner.status, 403, '非属主设备不得关掉属主通道');
    assert.equal(otherOwner.body.error.code, 'not-owner');
    assert.equal(calls.length, 2, '被拒请求不得驱动开关');

    // 2026-12-27：首次交接也挂在这一条（P2P 关掉时反向通道仍要能建立）。
    const HO = { address: `tc${'c'.repeat(64)}`, epoch: 'e1', clientPublicKey: PUB };
    const withHandoff = await call({ enabled: true, handoff: HO });
    assert.equal(withHandoff.status, 200);
    assert.equal(withHandoff.body.handoff, true);
    assert.deepEqual(handoffs, [[HO, 'd1']], '交接材料带属主 deviceId 交给门面');
    assert.doesNotMatch(JSON.stringify(withHandoff.body), /tc[a-zA-Z0-9_-]{20,}|privkey:/, '回包仍不含密钥材料');
    // 只带交接、不带 enabled 也要接受：手机前台每次起 server 都会补一次。
    const handoffOnly = await call({ handoff: HO });
    assert.equal(handoffOnly.status, 200);
    assert.equal(handoffOnly.body.handoff, true);
    assert.equal(calls.length, 3, '只带 handoff 时不重复驱动开关');
  } finally {
    globalThis.__dshSetupAuthKeepAlive?.stop();
  }
});

test('心跳只回契约字段，会合口带着 reverseTailcat 完成首次交接', async () => {
  const { registerMobileRoutes } = require('../lib/routes/mobile-api.js');
  const routes = new Map();
  const handoffs = [];
  const PUB = `nodekey:${'e'.repeat(64)}`;
  const tailcat = {
    status: () => ({ available: true }),
    reverseStatus: () => ({
      enabled: true, state: 'connected', error: '', path: 'relay', relay: '900', epoch: 'e1',
      address: `tc${'a'.repeat(64)}`, privateKey: `privkey:${'b'.repeat(64)}`,
      publicKey: PUB, deviceId: 'd1',
    }),
    setReverseHandoff: (value, deviceId) => handoffs.push([value, deviceId]),
  };
  registerMobileRoutes({
    registerRoute: r => routes.set(r.path, r.handler),
    registerUpgradeRoute: () => {},
    guarded: h => (req, res) => h({ logger: { error() {} } }, req, res),
    state: { instanceId: 'i1', name: 'pc', enabled: true },
    getSidecarSnapshot: () => ({ lan: { updatedAt: 1 }, tunnel: {} }),
    safeLanCandidates: () => [],
    safeIpv6Candidates: () => [],
    lanPortInUse: () => 18787,
    hostMetadata: () => ({}),
    preview: { handleUpgrade: () => {} },
    tailcat,
    p2p: {
      open: async () => ({ publicKey: 'K'.repeat(44), candidates: [] }),
      constants: { P2P_PORT: 48950 },
      status: () => ({ available: false }),
    },
  });
  try {

  function response() {
    return { status: 0, body: null,
      writeHead(status) { this.status = status; },
      end(raw) { this.body = JSON.parse(String(raw)); } };
  }
  const statusRes = response();
  await routes.get('/api/mobile/v1/status')({ method: 'GET', url: '/api/mobile/v1/status', __dshRecord: { deviceId: 'd1', permissions: ['manage'] } }, statusRes);
  assert.equal(statusRes.status, 200);
  assert.deepEqual(statusRes.body.reverseTailcat, {
    enabled: true, state: 'connected', error: '', path: 'relay', relay: '900',
    epoch: 'e1', clientPublicKey: PUB, allowedClients: [PUB],
  }, '心跳只回非秘密契约字段 + 白名单公钥，不漏私钥、tc… 或内部字段');
  assert.doesNotMatch(JSON.stringify(statusRes.body), /privkey:/, '心跳绝不回私钥');
  assert.doesNotMatch(JSON.stringify(statusRes.body.reverseTailcat), /tc[a-zA-Z0-9_-]{20,}/, '心跳绝不回手机 tc… 地址');
  assert.match(statusRes.body.reverseTailcat.clientPublicKey, /^nodekey:[0-9a-f]{64}$/, 'clientPublicKey 只能是 nodekey');
  for (const key of statusRes.body.reverseTailcat.allowedClients) {
    assert.doesNotMatch(key, /tc|privkey:/, '白名单公钥不得混入 tc… / 私钥');
  }

  const handoff = { address: `tc${'c'.repeat(64)}`, epoch: 'e2', clientPublicKey: `nodekey:${'d'.repeat(64)}` };
  const rendezvousRes = response();
  await routes.get('/api/mobile/v1/p2p/rendezvous')(
    { method: 'POST', url: '/api/mobile/v1/p2p/rendezvous', body: { reverseTailcat: handoff }, __dshRecord: { deviceId: 'd1', permissions: ['manage'] } },
    rendezvousRes,
  );
  assert.equal(rendezvousRes.status, 200);
  assert.deepEqual(handoffs, [[handoff, 'd1']], '首次交接材料必须连属主 deviceId 送到 door.setReverseHandoff');
  assert.equal(rendezvousRes.body.available, true, '反向交接不影响正向会合');

  // 非属主设备：心跳看不到反向这一格，交接也不得送入。
  const otherRes = response();
  await routes.get('/api/mobile/v1/status')({ method: 'GET', url: '/api/mobile/v1/status', __dshRecord: { deviceId: 'd2', permissions: ['manage'] } }, otherRes);
  assert.equal(otherRes.body.reverseTailcat, undefined, '非属主设备心跳不返回反向 Tailcat 状态');
  const otherRendezvous = response();
  await routes.get('/api/mobile/v1/p2p/rendezvous')(
    { method: 'POST', url: '/api/mobile/v1/p2p/rendezvous', body: { reverseTailcat: handoff }, __dshRecord: { deviceId: 'd2', permissions: [] } },
    otherRendezvous,
  );
  assert.equal(otherRendezvous.status, 200);
  assert.equal(handoffs.length, 1, '无 manage 权限或非属主的交接不得送入');
  } finally {
    globalThis.__dshSetupAuthKeepAlive?.stop();
  }
});

test('反向心跳过滤非 nodekey 形状的白名单字段，私钥 / tc… 不进白名单', async () => {
  const { registerMobileRoutes } = require('../lib/routes/mobile-api.js');
  const routes = new Map();
  registerMobileRoutes({
    registerRoute: r => routes.set(r.path, r.handler),
    registerUpgradeRoute: () => {},
    guarded: h => (req, res) => h({ logger: { error() {} } }, req, res),
    state: { instanceId: 'i1', name: 'pc', enabled: true },
    getSidecarSnapshot: () => ({ lan: { updatedAt: 1 }, tunnel: {} }),
    safeLanCandidates: () => [],
    safeIpv6Candidates: () => [],
    lanPortInUse: () => 18787,
    hostMetadata: () => ({}),
    preview: { handleUpgrade: () => {} },
    tailcat: {
      status: () => ({}),
      reverseStatus: () => ({
        enabled: true, state: 'starting', error: '', path: 'unknown',
        clientPublicKey: 'privkey:deadbeef',
        publicKey: `tc${'a'.repeat(64)}`,
        allowedClients: ['nodekey:zz', `privkey:${'b'.repeat(64)}`, `tc${'c'.repeat(64)}`],
      }),
    },
    p2p: { status: () => ({ available: false }) },
  });
  try {
    const res = { status: 0, body: null, writeHead(s) { this.status = s; }, end(raw) { this.body = JSON.parse(String(raw)); } };
    await routes.get('/api/mobile/v1/status')({ method: 'GET', url: '/api/mobile/v1/status' }, res);
    assert.equal(res.status, 200);
    assert.equal(res.body.reverseTailcat.clientPublicKey, undefined, '非 nodekey 公钥不进 clientPublicKey');
    assert.equal(res.body.reverseTailcat.allowedClients, undefined, '非 nodekey 公钥不进白名单');
    assert.doesNotMatch(JSON.stringify(res.body.reverseTailcat), /privkey:/);
  } finally {
    globalThis.__dshSetupAuthKeepAlive?.stop();
  }
});
