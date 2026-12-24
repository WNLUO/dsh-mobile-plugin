// 本次改动：钉住直连检测「面板等得比宿主久」；失败分「没答」与「答了但不是本机」两档。
// 2026-12-15：浏览器没弹出时给的登录链接独立留住，两分钟超时只换状态文案，链接不可被一起清掉。
// 2026-12-11：主配置页给 NetworkRegions 多传了本机 frpc/cloudflared 弹窗入口，调用拆成多行；
// 「挂标签面板」那条断言改认组件与 prop、不再匹配整行字面，并把新增 prop 一并钉住。
// 2026-12-07：未连接也要能看到并点「重置本机设置」——登录走不通时的兜底入口，不再只挂在已连接分支。
// 2026-11-30 需求变更：ZeroNews 改原地一键接入，旧配置页 / 国内列表页 / AuthToken 兜底撤掉，相关断言随之收窄。
// 2026-11-28 需求变更：「去订阅」改跳 ZeroNews 用户中心，不再去官网定价页；旧断言随之收窄。
// 2026-11-28 需求变更：网络配置首页改两张大入口卡，点进去展开对应区域、顶部可返回。
// 2026-11-27 用户反馈第七轮：公网地址/带宽/设备三项同一行，每项标题左值右。
// 2026-11-27 用户反馈第六轮：当前档按钮改「正在使用」，付费档识别回顾（套餐名精确匹配）。
// 2026-11-27 用户反馈第五轮：价格标周期、重点参数加粗标亮、顶部四格压成两格。
// 2026-11-27 用户反馈第四轮：套餐卡片精简——统一按钮/胶囊/去下划线/紧凑布局/加价格。
// 2026-11-27 用户反馈第三轮：排版重做——套餐对照、去标题、地址独行、文案人话化、断开后刷新、去控制台按钮。
// 2026-11-27 用户反馈第二轮：补退出/清除入口、套餐权益扩三档、四格改带宽/设备/在线/并发。
// 2026-11-27 用户按截图反馈：面板去掉重复状态与详细配置按钮、删红框内容、套餐账号搬到标题下做副标题。
// 2026-11-27 需求变更：国内服务商只留 ZeroNews，节点小宝与 FRP 的配置页及文案从面板撤掉，
// 宿主侧线路能力保留；下面相应断言随之收窄。
// 2026-11-27 用户反馈第八轮：未接入时面板给「登录」按钮，点进服务商页走一键接入。
// 网络配置独立页：hash 路由、隐藏顶栏、自建中转检测与明文 http 提示。
// 2026-12-24：服务商线路状态变化时回调同时重读 status 与配对快照，守卫断言跟着更新。
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const ROOT = path.join(__dirname, '..');
const read = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');

test('网络配置是独立子页：用 hash 路由，刷新留在这一页，并隐藏顶部状态栏', () => {
  // 2026-11-23 需求变更：网络配置拆成三层（主配置页 / 地区页 / 服务商页），路由表搬进
  // lib/network-region.ts，Console 只按页面状态渲染。
  const consoleSrc = read('React', 'src', 'Console.tsx');
  assert.match(consoleSrc, /window\.location\.hash/, '视图要跟地址栏 hash 走');
  assert.match(consoleSrc, /pageFromHash/, '初始视图由 hash 决定（刷新不丢）');
  assert.match(consoleSrc, /'hashchange'/, '前进后退 / 手改 hash 要跟着切视图');
  assert.match(consoleSrc, /page !== 'home' \? null/, '在网络配置这一组页面里不显示顶部状态栏');
  const routes = read('React', 'src', 'lib', 'network-region.ts');
  // 2026-11-27 需求变更：国内服务商只留 ZeroNews，节点小宝与 FRP 的配置页从面板撤掉，
  // 宿主能力保留。原来钉住的 cn/jdxb、cn/frp 路由随之删除。
  // 2026-11-30 需求变更：ZeroNews 改成原地一键接入，旧的国内列表页与服务商配置页整体撤掉，
  // 只留国际地区页与 Cloudflare 命名隧道子页。旧地址不再可达（回落首页）。
  for (const hash of ['network/global', 'network/global/cloudflare']) {
    assert.ok(routes.includes(hash), `要有 ${hash} 这条路径`);
  }
  assert.ok(!routes.includes('network/cn'), '国内列表页路由已撤掉');
  assert.ok(!routes.includes('network/cn/zeronews'), 'ZeroNews 配置子页路由已撤掉');
});

test('自建中转有「检测」：确认是不是我们的中转、取版本与延迟', () => {
  const page = read('React', 'src', 'components', 'RelayConfigDialog.tsx');
  assert.match(page, /async function checkSelfRelay/, '要有检测函数');
  assert.match(page, /\/api\/relay\/probe-relays/, '复用宿主已有的中转探测端点');
  assert.match(page, /hit\.service === 'dsh-mobile-relay'/, '只认我们中转的服务标识');
  for (const key of ['panel.relay.detect', 'panel.relay.detectOk', 'panel.relay.detectNotOurs', 'panel.relay.detectFail']) {
    assert.ok(page.includes(`'${key}'`), `要用到 ${key}`);
  }
  const panel = read('React', 'src', 'lib', 'i18n', 'messages', 'panel.ts');
  for (const key of ['panel.relay.detect', 'panel.relay.detecting', 'panel.relay.detectOk', 'panel.relay.detectNotOurs', 'panel.relay.detectFail']) {
    // 2026-11-26：新增土耳其语，界面语言数由 10 变 11，断言跟着抬。
    assert.equal(panel.split(`'${key}':`).length - 1, 11, `${key} 要十一门齐全`);
  }
});

test('明文 http 的直连 / 自建中转给出 iPhone ATS 提醒', () => {
  const page = read('React', 'src', 'components', 'RelayConfigDialog.tsx');
  assert.match(page, /panel\.address\.plainHttpWarn/, '明文 http 要提示 ATS');
  const panel = read('React', 'src', 'lib', 'i18n', 'messages', 'panel.ts');
  // 2026-11-26：新增土耳其语，界面语言数由 10 变 11，断言跟着抬。
  assert.equal(panel.split("'panel.address.plainHttpWarn':").length - 1, 11, '提示文案十一门齐全');
});

test('直连地址回环检测：打回宿主自己（service=dsh-mobile-plugin 且 instanceId 一致）', () => {
  const page = read('React', 'src', 'components', 'RelayConfigDialog.tsx');
  // 2026-11-22：检测抽成通用 probeLoop（各栏共用同一套回环口径），判据不变。
  assert.match(page, /async function probeLoop/, '要有回环检测函数');
  assert.match(page, /hit\.service === 'dsh-mobile-plugin'/, '要认宿主自己的服务标识');
  assert.match(page, /hit\.instanceId === status\.instanceId/, 'instanceId 与本机一致才算绕回本机');
  const panel = read('React', 'src', 'lib', 'i18n', 'messages', 'panel.ts');
  for (const key of ['panel.address.detectLoop', 'panel.address.detectLoopOk', 'panel.address.detectLoopOther', 'panel.address.detectLoopFail']) {
    // 2026-11-26：新增土耳其语，界面语言数由 10 变 11，断言跟着抬。
    assert.equal(panel.split(`'${key}':`).length - 1, 11, `${key} 要十一门齐全`);
  }
  // 2026-12-20：反馈 5772——超时/没回包不再断言「电脑访问不到」，只说没收到回应、外网以手机实测为准。
  assert.match(panel, /'panel\.address\.detectLoopFail': '检测没收到回应[^\x27]*断 Wi-Fi 走流量实测'/, '「没答」文案不能断言本机访问不到');
  const failText = /'panel\.address\.detectLoopFail': '([^']*)'/.exec(panel)?.[1] ?? '';
  const otherText = /'panel\.address\.detectLoopOther': '([^']*)'/.exec(panel)?.[1] ?? '';
  assert.ok(failText && otherText && failText !== otherText, '「没答」与「答了但不是本机」必须是两档文案');
  assert.doesNotMatch(panel, /电脑自己访问不到|電腦自己存取不到/, '不再用「电脑自己访问不到」这句误导');
});

test('直连检测：面板等待必须长于宿主探测，防 6 秒对 6 秒的假阴性', () => {
  // 宿主对 probe-direct 的单项超时是 6 秒；面板若也卡 6 秒，慢一次的响应会先被面板掐成红字。
  // 照中转测速「宿主 6 秒、面板 12 秒」留出余量，谁把面板改回去这条就红。
  const api = read('React', 'src', 'lib', 'api.ts');
  const host = read('lib', 'routes', 'control-plane.js');
  const hostMs = Number((/RELAY_PROBE_TIMEOUT_MS = (\d+)/.exec(host) ?? [])[1]);
  const panelMs = Number(((/probeDirect[\s\S]{0,400}?timeoutMs: ([\d_]+)/.exec(api) ?? [])[1] ?? '').replaceAll('_', ''));
  assert.equal(hostMs, 6000, '宿主探测仍是 6 秒');
  assert.ok(Number.isFinite(panelMs) && panelMs > hostMs, `面板等待 ${panelMs}ms 必须大于宿主 ${hostMs}ms`);
});

test('局域网 / IPv6 只选不手填，且能「添加地址」', () => {
  const page = read('React', 'src', 'components', 'RelayConfigDialog.tsx');
  assert.match(page, /readOnly/, '地址框设为只读（只能选）');
  assert.match(page, /function submitAdd/, '要有添加地址的处理');
  assert.match(page, /setAddOpen\('lan'\)/, '局域网能添加地址');
  assert.match(page, /setAddOpen\('ipv6'\)/, 'IPv6 能添加地址');
  assert.match(page, /extraLan/, '手动添加的局域网地址并入候选');
  // 2026-12-01：这一栏在宿主那边只挪候选顺序、不新增地址，网卡上没有的地址保存必被 400 拒。
  // 前端要按同一份候选先拦，并且只存裸地址（宿主按地址匹配，带端口永远匹配不上）。
  assert.match(page, /preferredCandidates/, '局域网那栏要按宿主检测到的候选先拦');
  assert.match(page, /preferredCandidates\.includes\(address\)/, '填的地址必须落在宿主检测到的候选里');
  assert.match(page, /setPreferredLan\(address\)/, '存进去的要是裸地址，不是用户敲的「主机:端口」');
  const panel = read('React', 'src', 'lib', 'i18n', 'messages', 'panel.ts');
  for (const key of ['panel.address.add', 'panel.address.addInvalid']) {
    // 2026-11-26：新增土耳其语，界面语言数由 10 变 11，断言跟着抬。
    assert.equal(panel.split(`'${key}':`).length - 1, 11, `${key} 要十一门齐全`);
  }
});

test('FRP 直连管理：读当前配置、保存并启动、停止', () => {
  const page = read('React', 'src', 'components', 'RelayConfigDialog.tsx');
  assert.match(page, /frpConfig\(\)/, '打开时读取当前 frpc 配置');
  assert.match(page, /async function saveFrp/, '保存并启动');
  assert.match(page, /async function stopFrpNow/, '停止');
  assert.match(page, /panel\.frp\.manageTitle/, '要有 FRP 管理区');
  const panel = read('React', 'src', 'lib', 'i18n', 'messages', 'panel.ts');
  for (const key of ['panel.frp.manageTitle', 'panel.frp.configLabel', 'panel.frp.saveStart', 'panel.frp.statusRun', 'panel.frp.statusStop']) {
    // 2026-11-26：新增土耳其语，界面语言数由 10 变 11，断言跟着抬。
    assert.equal(panel.split(`'${key}':`).length - 1, 11, `${key} 要十一门齐全`);
  }
});

test('宿主探测端点也认宿主自己的健康响应（供直连回环检测）', () => {
  const cp = read('lib', 'routes', 'control-plane.js');
  assert.match(cp, /who\.service === 'dsh-mobile-plugin'/, 'probe-relays 要识别宿主自身的健康响应');
  assert.match(cp, /instanceId: who\.instanceId/, '要把 instanceId 带回面板做回环比对');
  assert.match(cp, /path: '\/api\/relay\/frp\/config'/, '要有读取 frpc 配置的路由');
  assert.ok(/readConfig/.test(read('lib', 'frpc', 'runner.cjs')), 'runner 要暴露 readConfig');
});

test('公网 IPv4 有独立一栏，写 manualIpv4Url', () => {
  const page = read('React', 'src', 'components', 'RelayConfigDialog.tsx');
  assert.match(page, /panel\.address\.ipv4Url/, '要有公网 IPv4 一栏');
  assert.match(page, /patch\.manualIpv4Url\s*=/, '保存写 manualIpv4Url');
  assert.match(page, /addressBook\?\.manualIpv4/, '现值从地址库 manualIpv4 预填');
  const panel = read('React', 'src', 'lib', 'i18n', 'messages', 'panel.ts');
  for (const key of ['panel.address.ipv4Url', 'panel.address.ipv4Placeholder']) {
    // 2026-11-26：新增土耳其语，界面语言数由 10 变 11，断言跟着抬。
    assert.equal(panel.split(`'${key}':`).length - 1, 11, `${key} 要十一门齐全`);
  }
});

test('宿主把公网 IPv4 单列一格并缀进候选（地址库与手机候选都覆盖）', () => {
  const cp = read('lib', 'routes', 'control-plane.js');
  assert.match(cp, /manualIpv4/, '地址库要带上公网 IPv4');
  assert.match(cp, /withManualIpv4Candidate/, '公网候选要缀上手填 IPv4');
  const lan = read('lib', 'relay', 'lan-network.cjs');
  assert.match(lan, /function manualIpv4Candidate/, '要有 manualIpv4Candidate（只认 IPv4 字面量）');
  assert.match(read('lib', 'routes', 'mobile-api.js'), /withManualIpv4Candidate/, '手机 connection-info 候选也要带上');
  assert.match(read('lib', 'relay', 'pairing-payload.cjs'), /withManualIpv4Candidate/, '二维码候选也要带上');
});

test('网络配置页分区：主配置页平铺字段，线路按地区与服务商各自成页', () => {
  // 2026-11-22 需求变更：去掉会产生歧义的分组大标题，字段直接平铺。
  // 2026-11-23 需求变更：线路不再是主配置页底部的两段，而是按地区（中国 / 国际）→ 服务商
  // 分层，各自一页。主配置页只留地区入口。
  const page = read('React', 'src', 'components', 'RelayConfigDialog.tsx');
  for (const key of ['panel.network.secRelay', 'panel.network.secDirect', 'panel.network.secLocal', 'panel.network.secFrp']) {
    assert.ok(!page.includes(`'${key}'`), `不再渲染分组标题 ${key}`);
  }
  // 2026-11-27 需求变更：服务商线路改成标题右边的「中国 / 国际」标签 + 专属面板，
  // 不再是两张地区入口卡；面板「详细配置」直接进服务商页。地区页路由保留给老 hash。
  // 2026-11-27：新增登录回调，组件调用行随之多一个 prop（断言跟着收紧，不是放宽）。
  // 2026-12-11：本机已有 frpc/cloudflared 路径改到各自弹窗后，主配置页多传了 onConfigureCloudflared，
  // 调用从一行拆成多行。断言改成认「挂了组件且四个 prop 都在」，不再匹配整行字面——顺带的收紧：新增的
  // onConfigureCloudflared 也必须钉住，免得哪天把它漏了、弹窗入口悄悄没了。
  const regionsTag = page.match(/<NetworkRegions\b[\s\S]*?\/>/);
  assert.ok(regionsTag, '主配置页挂标签面板');
  for (const prop of ['status={status}', 'onChanged={onProviderChanged}', 'onOpenProvider={onOpenProvider}', 'onConfigureCloudflared=']) {
    assert.ok(regionsTag[0].includes(prop), `标签面板要带 ${prop}`);
  }
  assert.ok(!page.includes('<JdxbLineCard />'), '节点小宝不在主配置页里');
  // 2026-11-30 需求变更：ZeroNews 的国内列表页与配置页撤掉，只剩国际地区页。
  assert.ok(!fs.existsSync(path.join(ROOT, 'React', 'src', 'components', 'ChinaLinesPage.tsx')), '国内列表页已删除');
  assert.ok(!fs.existsSync(path.join(ROOT, 'React', 'src', 'components', 'ZeroNewsPage.tsx')), 'ZeroNews 配置页已删除');
  const globalPage = read('React', 'src', 'components', 'GlobalLinesPage.tsx');
  assert.ok(globalPage.includes('providersOfRegion(\'global\')'), '国际页列国际服务商');
  // 2026-11-27 需求变更：节点小宝与 FRP 的配置页已从面板撤掉，宿主能力保留，这里不再钉它们的页面。
  // 四入口标题改成不歧义的短名（直连 / TCP 直连 / IPv4 / IPv6）。
  for (const key of ['panel.address.direct', 'panel.address.tcp', 'panel.address.ipv4Url', 'panel.address.ipv6Url']) {
    assert.ok(page.includes(`'${key}'`), `要有字段 ${key}`);
  }
});

test('网络配置首页是两张大入口卡：先选服务商或自定义网络，进去可返回', () => {
  // 2026-11-28 需求变更：原来服务商与七栏自定义网络一屏全铺，用户嫌太大太乱；
  // 改成首页只给两张大卡，点进去才展开对应区域，顶部给返回；字段与保存逻辑一点没减。
  const page = read('React', 'src', 'components', 'RelayConfigDialog.tsx');
  assert.match(page, /useState<'choice' \| 'provider' \| 'custom'>\('choice'\)/, '首页默认停在入口卡');
  assert.match(page, /setNetworkChoice\('provider'\)/, '服务商卡可点进去');
  assert.match(page, /setNetworkChoice\('custom'\)/, '自定义卡可点进去');
  assert.match(page, /setNetworkChoice\('choice'\)/, '详细区域能返回入口卡');
  assert.match(page, /min-h-\[220px\]/, '入口卡做成大块，不是小条目');
  assert.match(page, /'panel\.network\.choice\.providerDesc'/, '服务商卡有说明');
  assert.match(page, /'panel\.network\.choice\.customDesc'/, '自定义卡有说明');
  assert.match(page, /networkChoice === 'custom' \? 'flex items-center justify-end/, '保存栏只在自定义网络里出现');
});

test('服务商线路：标题右边中国/国际标签，按语言定默认、点过以手动为准，下面铺两地面板', () => {
  // 2026-11-27 用户要求：面板区分区分国内 / 国际用户。识别只决定默认标签，不锁死；
  // 用户点一次标签就记住选择，改界面语言也不会被切到另一边。
  const region = read('React', 'src', 'components', 'NetworkRegions.tsx');
  // 2026-11-28 需求变更：地区默认口径统一到 lib/network-region.ts 一处，引导页与主页共用；
  // 断言改成钉住共用实现，不放宽「中文默认国内、其余默认国际」这件事。
  assert.match(region, /usePanelLanguage\(\)/, '默认标签看界面语言，不是系统时区');
  const shared = read('React', 'src', 'lib', 'network-region.ts');
  assert.match(shared, /if \(language === 'zh-Hans' \|\| language === 'zh-Hant'\) return 'cn'/, '中文 / 繁体默认中国');
  assert.match(shared, /if \(language\) return 'global'/, '其余语言默认国际');
  const onboarding = read('React', 'src', 'Onboarding.tsx');
  assert.match(onboarding, /chosenRegion \?\? defaultRegionOf\(language\)/, '引导页也用同一套地区默认');
  assert.match(region, /localStorage\.setItem\(REGION_CHOICE_KEY/, '手动选择要记下来');
  assert.match(region, /chosen \?\? defaultRegionOf\(language\)/, '没手动选过才跟语言走');
  assert.match(region, /t\('panel\.region\.title'\)/, '标题还是服务商线路');
  assert.ok(region.includes("'panel.providerRegion.tabChina'"), '要有中国标签文案');
  assert.ok(region.includes("'panel.providerRegion.tabGlobal'"), '要有国际标签文案');
  const panels = read('React', 'src', 'components', 'ProviderRegionPanel.tsx');
  assert.match(panels, /region === 'cn'/, '中国标签铺 zeronews 面板');
  assert.match(panels, /zeroNewsAccount\(\)/, '中国面板读宿主账号快照');
  assert.match(panels, /<CloudflarePanel/, '国际面板复用 Cloudflare 面板实现');
  // 2026-11-27 用户按截图反馈收敛：面板不放「详细配置」按钮，状态只在 CloudflarePanel 里出现一次；
  // 中国面板也不再铺隧道域名行与「流量用量…」提示，只留使用情况与控制台入口。
  assert.ok(!panels.includes('openDetail'), '面板不再有详细配置入口');
  assert.ok(!panels.includes('consoleHint'), '面板不再摆流量用量提示');
  assert.ok(!panels.includes('tunnels.slice'), '面板不再列隧道域名');
  const globalPart = panels.slice(panels.indexOf('function GlobalProviderPanel'));
  assert.ok(!globalPart.includes('statusText='), 'Cloudflare 头部不再重复显示状态，状态只在面板里');
  // 2026-11-27 用户按截图反馈：中国面板去掉「国内线路 · ZeroNews」说明行，
  // 把套餐与脱敏账号搬到标题下做副标题。
  const chinaPart = panels.slice(panels.indexOf('function ChinaProviderPanel'), panels.indexOf('function GlobalProviderPanel'));
  assert.ok(!chinaPart.includes('chinaHint'), '不再显示地区说明行');
  assert.match(chinaPart, /subtitle=\{\(/, '套餐与账号作为标题下的副标题');
  // 2026-11-27 排版重做：地址独立成行、「使用情况」标题去掉、加三档套餐对照、去控制台按钮。
  assert.match(chinaPart, /t\('panel\.providerRegion\.address'\)/, '公网地址单独一行');
  assert.ok(!chinaPart.includes("'panel.providerRegion.usage'"), '「使用情况」标题去掉——里面并不全是用量');
  assert.match(chinaPart, /<PlanCompare current=\{tier\} \/>/, '有套餐对照区');
  assert.ok(!chinaPart.includes('zeronews.console'), '不再有打开控制台按钮');
});

test('套餐权益三档精确匹配：带宽/设备/在线/并发四格，认不出的套餐不套上限', () => {
  // 2026-11-27 用户要求：免费版权益是公开固定信息（官方定价页），可写死一处常量；
  // 三档（免费 / 个人 Pro / 个人 Pro+）精确识别，认不出不显示；付费不套免费数字，流量已用不编。
  const panels = read('React', 'src', 'components', 'ProviderRegionPanel.tsx');
  assert.match(panels, /const ZN_QUOTAS: Record<[^>]+> = \{/, '三档权益集中一处常量表');
  assert.match(panels, /zeronews\.cc\/pricing/, '常量注明核对来源');
  assert.match(panels, /function tierOf\(/, '有套餐判定');
  assert.match(panels, /\\u514d\\u8d39/, '中文套餐名用码点写，不在界面文件留钉死的中文字面量');
  assert.match(panels, /return null\n\}/, '认不出的套餐返回 null 不套上限');
  for (const tier of ['free', 'pro', 'proPlus']) {
    assert.ok(panels.includes(`${tier}: { bandwidthMbps`), `有 ${tier} 档权益`);
  }
  assert.ok(!panels.includes('tunnels.slice'), '隧道那格改成带宽限制，不再列隧道域名');
  assert.ok(panels.includes("t('panel.providerRegion.devices')"), '套餐卡的设备名额保留');
  assert.match(panels, /function PlanCompare/, '有三档套餐对照组件');
  assert.match(panels, /const ZN_SUBSCRIBE_URL = 'https:\/\/user\.zeronews\.cc\/user_center'/, '订阅入口指向用户中心');
  assert.ok(!panels.includes('ZN_PRICING_URL'), '不再拿官网定价页当订阅入口');
  assert.match(panels, /const ordered = current \? \[current/, '当前档排最前');
  assert.match(panels, /active \? 'border-primary bg-primary-subtle'/, '当前档靠边框高亮，不再用标签');
  assert.ok(!panels.includes('currentPlan'), '不再有「当前套餐」标签');
  // 2026-11-27 第五轮：价格标周期、重点参数加粗、顶部四格压成两格。
  assert.match(panels, /t\('panel\.providerRegion\.priceMonthly', \{ price: ZN_PRICE_MONTHLY\[tier\] \}\)/, '付费档价格带 /月周期');
  assert.match(panels, /strong \? 'font-semibold' : 'font-medium'/, '重点参数加粗标亮');
  assert.equal((panels.match(/strong: true/g) || []).length, 3, '带宽/流量/设备三项标亮');
  // 2026-11-27 第七轮：公网地址/带宽/设备三项同一行，每项标题左值右（InlineFact）。
  assert.match(panels, /function InlineFact/, '有行内「标题左值右」小组件');
  assert.ok(!panels.includes('function Stat'), '旧的上下堆叠指标卡去掉');
  assert.match(panels, /flex flex-wrap items-baseline gap-x-5/, '三项放同一行，窄屏可换行');
  // 2026-11-28：需求变了——同一行再加一格「月流量」，读得到用量时才渲染，所以是四格。
  assert.equal((panels.match(/<InlineFact/g) || []).length, 4, '地址/带宽/设备/月流量四格都用 InlineFact');
  assert.match(panels, /t\('panel\.zeronews\.state\.online'\)/, '在线数复用已有文案');
  // 2026-11-27 卡片精简：按钮统一文案、右上角胶囊、去下划线、参数压成一行小标签、加价格。
  assert.match(panels, /function TierFacts/, '参数压成一行小标签，不再一行一个');
  assert.ok(!panels.includes('function TierRow'), '旧的逐行参数组件去掉');
  assert.match(panels, /t\('panel\.providerRegion\.planAction'\)/, '非当前档按钮是去订阅');
  // 2026-11-27 第六轮：当前档按钮改「正在使用」且不是链接；付费档靠套餐名精确匹配，不套免费档。
  assert.match(panels, /active \? \(\s*\n\s*<span/, '当前档渲染静态标签');
  assert.match(panels, /t\('panel\.providerRegion\.planInUse'\)/, '当前档文案「正在使用」');
  assert.match(panels, /<a\s*\n\s*href=\{ZN_SUBSCRIBE_URL\}/, '其余档仍是订阅链接');
  assert.ok(panels.includes('ZN_TIERS.filter((tier) => tier !== current)'), '当前档排最前、其余照列');
  assert.ok(!panels.includes('planDetails') && !panels.includes('planSubscribe'), '旧的两个按钮文案去掉');
  assert.match(panels, /rounded-full border border-border-muted/, '按钮胶囊样式');
  assert.ok(!panels.includes('underline'), '按钮不再带下划线');
  assert.match(panels, /const ZN_PRICE_MONTHLY/, '有价格常量');
  assert.match(panels, /\? t\(`panel\.providerRegion\.tier\.\$\{tier\}`\)/, '免费档显示套餐名作价格');
  assert.match(panels, /sm:grid-cols-2/, '窄屏两列，不再一行一个');
  const dict = read('React', 'src', 'lib', 'i18n', 'messages', 'provider-region.ts');
  for (const key of ['bandwidth', 'bandwidthValue', 'concurrency', 'tunnels', 'domains', 'traffic', 'trafficValue', 'unlimited', 'plansTitle', 'tier.free', 'tier.pro', 'tier.proPlus', 'planAction', 'planInUse', 'planHint', 'priceMonthly']) {
    assert.equal((dict.match(new RegExp(`'panel\\.providerRegion\\.${key.replace('.', '\\.')}':`, 'g')) || []).length, 11, `${key} 文案十一门齐全`);
  }
  assert.ok(!dict.includes('currentPlan') && !dict.includes('planDetails') && !dict.includes('planSubscribe'), '旧三键已清');
  assert.ok(!dict.includes('详细配置') && !dict.includes('詳細設定'), '已删按钮的提示文案清掉');
});

test('操作文案人话化、断开/重置后刷新 status，且不再有打开控制台按钮', () => {
  // 2026-11-27 用户反馈：文案普通用户看不懂；断开后地址挂着旧值；控制台按钮冗余。
  const panels = read('React', 'src', 'components', 'ProviderRegionPanel.tsx');
  assert.match(panels, /zeroNewsDisconnect\(\)/, '有断开接口调用');
  assert.match(panels, /zeroNewsPurge\(\)/, '有重置接口调用');
  assert.match(panels, /window\.confirm\(t\('panel\.zeronews\.purgeConfirm'\)\)/, '重置前二次确认，沿用配置页文案');
  assert.match(panels, /t\('panel\.providerRegion\.stopConnection'\)/, '断开改成人话文案');
  assert.match(panels, /t\('panel\.providerRegion\.resetLocal'\)/, '彻底清理改成「重置本机设置」');
  assert.ok(!panels.includes('linkDisconnect') && !panels.includes("t('panel.zeronews.purge')"), '旧按钮文案不再用');
  // 断开与重置成功后都要回调外层重读 status，否则地址/状态挂着旧值最多 3 秒。
  const disconnectPart = panels.slice(panels.indexOf('async function disconnect'), panels.indexOf('async function reset'));
  const resetStart = panels.indexOf('async function reset');
  const resetPart = panels.slice(resetStart, panels.indexOf('  return (', resetStart));
  assert.match(disconnectPart, /onChanged\?\.\(\)/, '断开后刷新 status');
  assert.match(resetPart, /onChanged\?\.\(\)/, '重置后刷新 status');
  const regions = read('React', 'src', 'components', 'NetworkRegions.tsx');
  assert.match(regions, /onChanged\?: \(\) => void/, '回调经 NetworkRegions 传下来');
  const config = read('React', 'src', 'components', 'RelayConfigDialog.tsx');
  assert.match(config, /onProviderChanged/, '回调经 RelayConfigDialog 传下来');
  const consoleSrc = read('React', 'src', 'Console.tsx');
  assert.match(consoleSrc, /onProviderChanged=\{\(\) => \{ void loadStatus\(\); void loadPairing\(\) \}\}/, 'Console 收到回调后同时重读 status 与配对快照');
});

test('引导页一颗按钮原地接入：装客户端 / 等确认 / 超时收口，不再进旧配置页', () => {
  // 2026-11-30 需求变更：引导页点「去配置」再进一个满是概览 / 隧道 / 设备的大页面，对只想接上
  // 线路的新用户是多余一跳。现在这一行直接给接入按钮，状态写在按钮里；旧配置页与其 AuthToken
  // 兜底一并撤掉（用户已确认不留），浏览器打不开时仍会把地址摆出来让人手动打开。
  const onboarding = read('React', 'src', 'Onboarding.tsx');
  assert.match(onboarding, /const Quick = entry\.Quick/, '能原地接入的服务商在行里直接渲染按钮');
  assert.match(onboarding, /<Quick disabled=\{!status\} onChanged=\{\(\) => void loadStatus\(\)\} \/>/, '接入成功后让引导页重读状态');
  assert.ok(!onboarding.includes('ZeroNewsPage'), '引导页不再引用旧配置页');
  const quick = read('React', 'src', 'components', 'ZeroNewsQuickLink.tsx');
  assert.match(quick, /zeroNewsPrepare\(\)/, '按钮先装客户端并打开登录页');
  assert.match(quick, /zeroNewsAccount\(\)/, '等确认时轮询宿主登录状态');
  assert.match(quick, /zeroNewsConnect\(\)/, '登录成功后自动连接');
  assert.match(quick, /setTimeout\(/, '等待要有超时，不许一直转圈');
  assert.match(quick, /panel\.zeronews\.loginTimeout/, '等太久要收口并说明');
  assert.match(quick, /panel\.zeronews\.openFailed/, '浏览器没打开时把地址摆出来');
  assert.ok(!quick.includes('saveToken') && !quick.includes('token'), '不再留 AuthToken 兜底');
  assert.ok(!fs.existsSync(path.join(ROOT, 'React', 'src', 'components', 'ZeroNewsPage.tsx')), '旧配置页已删除');
  const panel = read('React', 'src', 'lib', 'i18n', 'messages', 'panel.ts');
  for (const key of ['panel.zeronews.loginTimeout', 'panel.zeronews.openFailed']) {
    // 2026-11-26：新增土耳其语，界面语言数由 10 变 11，断言跟着抬。
    assert.equal(panel.split(`'${key}':`).length - 1, 11, `${key} 要十一门齐全`);
  }
});

test('浏览器没弹出时给的登录链接独立留住，两分钟超时只换状态文案', () => {
  // 2026-12-15 用户要求：自动弹浏览器失败时把登录链接显示出来给人复制。原来这条链接塞在 note
  // 里，两分钟后被 loginTimeout 一起冲掉，用户复制不到；现在链接单独一份状态、单独一行渲染。
  for (const file of ['ProviderRegionPanel.tsx', 'ZeroNewsQuickLink.tsx']) {
    const src = read('React', 'src', 'components', file);
    assert.match(src, /const \[manualUrl, setManualUrl\] = useState\(''\)/, `${file} 链接要单独一份状态`);
    assert.match(src, /setManualUrl\(!res\.opened && res\.url \? res\.url : ''\)/, `${file} 浏览器没开才记链接`);
    // 超时回调只写 note，不许再把 manualUrl 一起清掉。
    const timeout = src.match(/setTimeout\(\(\) => \{([\s\S]*?)\}, 120_000\)/);
    assert.ok(timeout, `${file} 有两分钟超时`);
    assert.doesNotMatch(timeout[1], /setManualUrl/, `${file} 超时不能清掉链接`);
    assert.match(timeout[1], /setNote\(t\('panel\.zeronews\.loginTimeout'\)\)/, `${file} 超时只换状态文案`);
    // 链接单独一行，复用与原 note 相同的一行样式，不新造样式。
    const render = src.match(/\{manualUrl \? <(?:p|span) className="([^"]+)"/);
    assert.ok(render, `${file} 链接要单独渲染`);
    assert.equal(render[1], file === 'ProviderRegionPanel.tsx'
      ? 'text-xs leading-5 text-foreground-muted'
      : 'w-full text-xs leading-5 text-foreground-muted', `${file} 沿用既有说明文字样式`);
    assert.match(src, /t\('panel\.zeronews\.openFailed', \{ url: manualUrl \}\)/, `${file} 复用既有「请手动访问」文案`);
  }
});

test('国际（Cloudflare）面板给「我的账号」入口，回调进命名隧道配置页', () => {
  // 2026-11-30 用户反馈：面板里找不到用自己账号做隧道的入口——命名隧道配置页做在 CloudflarePage，
  // 但国际面板只有匿名开关、没有过去的路。这里钉住入口，防止下次改版又把它收掉。
  const panels = read('React', 'src', 'components', 'ProviderRegionPanel.tsx');
  const globalPart = panels.slice(panels.indexOf('function GlobalProviderPanel'));
  assert.match(globalPart, /t\('panel\.providerRegion\.myAccount'\)/, '国际面板有「我的账号」入口');
  assert.match(globalPart, /onOpenProvider\?\.\('cloudflare'\)/, '点它进 Cloudflare 命名隧道配置页');
  assert.match(globalPart, /disabled=\{!onOpenProvider\}/, '回调没接上时按钮禁用');
  const dict = read('React', 'src', 'lib', 'i18n', 'messages', 'provider-region.ts');
  assert.equal((dict.match(/'panel\.providerRegion\.myAccount':/g) || []).length, 11, '入口文案十一门齐全');
});

test('服务商面板未接入时给「登录」按钮，原地一键接入，不再跳配置页', () => {
  // 2026-11-27 用户反馈：服务商线路面板没登录入口，已装好却没接 zeronews 的用户找不到地方登录。
  // 2026-11-30 需求变更：登录不再跳 zeronews 配置页（那页已删），按钮原地走安装 / 等确认 / 连接。
  const panels = read('React', 'src', 'components', 'ProviderRegionPanel.tsx');
  assert.match(panels, /t\('panel\.providerRegion\.login'\)/, '未接入按钮文案走登录');
  assert.match(panels, /zeroNewsPrepare\(\)/, '点登录原地开始接入');
  assert.match(panels, /zeroNewsConnect\(\)/, '登录成功后自动连接');
  const chinaPart = panels.slice(panels.indexOf('function ChinaProviderPanel'), panels.indexOf('function GlobalProviderPanel'));
  assert.match(chinaPart, /const loginLabel = stage === 'preparing'[\s\S]*t\('panel\.providerRegion\.login'\)/, '未接入时按钮文案走登录，接入各阶段写在按钮里');
  assert.match(chinaPart, /connected \? \([\s\S]*\) : \([\s\S]*loginLabel/, '登录按钮在「未接入」分支');
  assert.ok(!chinaPart.includes('onOpenProvider'), '国内面板不再接服务商跳转回调');
  const consoleSrc = read('React', 'src', 'Console.tsx');
  assert.ok(!consoleSrc.includes('ZeroNewsPage') && !consoleSrc.includes('ChinaLinesPage'), '控制台不再挂这两个旧页');
  assert.match(consoleSrc, /onOpenProvider=\{openProvider\}/, '国际面板的入口回调仍由控制台提供');

  const dict = read('React', 'src', 'lib', 'i18n', 'messages', 'provider-region.ts');
  assert.equal((dict.match(/'panel\.providerRegion\.login':/g) || []).length, 11, '登录文案十一门齐全');
});

test('未连接也能看到并点「重置本机设置」：登录是常规路径，重置是兜底', () => {
  // 2026-12-07 用户反馈：云端删了客户端 / 本机身份坏了时，面板只在「已连接」显示重置，
  // 未连接只剩「登录」，用户只能去命令行绕。重置入口必须任何状态都在。
  const panels = read('React', 'src', 'components', 'ProviderRegionPanel.tsx');
  const chinaPart = panels.slice(panels.indexOf('function ChinaProviderPanel'), panels.indexOf('function GlobalProviderPanel'));
  const actions = chinaPart.slice(chinaPart.indexOf('items-center justify-end gap-2 border-t'));
  assert.match(actions, /connected \? \([\s\S]*\) : \([\s\S]*loginLabel/, '已连接给停止连接，未连接给登录');
  // 登录 / 停止在条件分支里，重置接在分支之后：任何状态都渲染，且排在次要位置。
  const branchEnd = actions.indexOf('\n          )}\n', actions.indexOf('loginLabel'));
  const resetAt = actions.indexOf('onClick={() => void reset()}');
  assert.ok(branchEnd > 0, '能定位到登录 / 停止分支的结尾');
  assert.ok(resetAt > branchEnd, '重置按钮在条件分支之外，未连接 / 出错 / 未登录都显示');
  const resetButton = actions.slice(actions.lastIndexOf('<Button', resetAt), actions.indexOf('</Button>', resetAt));
  assert.match(resetButton, /disabled=\{busy\}/, '只在清理进行中禁用，不按连接状态禁用');
  assert.ok(!resetButton.includes("stage !== 'idle'"), '接入流程进行中也允许重置');
  assert.match(actions.slice(resetAt), /t\('panel\.providerRegion\.resetLocal'\)/, '文案沿用「重置本机设置」');
  assert.match(chinaPart, /async function reset\(\)[\s\S]*?zeroNewsPurge\(\)/, '点击走的仍是同一个重置动作');
  assert.match(chinaPart, /window\.confirm\(t\('panel\.zeronews\.purgeConfirm'\)\)/, '重置前二次确认不变');
  const dict = read('React', 'src', 'lib', 'i18n', 'messages', 'provider-region.ts');
  assert.equal((dict.match(/'panel\.providerRegion\.resetLocal':/g) || []).length, 11, '重置文案十一门齐全');
});

test('服务商线路标题带推荐语：推荐都用、按需选套餐、免费档可作备用避免失联，十一门齐全', () => {
  // 2026-11-27 用户要求：标题不再只说「更快的接入网络」，把劝用、选套餐、免费档备用的理由摆进去。
  const panel = read('React', 'src', 'lib', 'i18n', 'messages', 'panel.ts');
  assert.match(panel, /'panel\.region\.title': '服务商线路（更快的接入网络，推荐各位用户都使用，按需择选套餐，免费线路也可作为备用网络，避免设备失联）'/, '简体标题是全文案');
  assert.equal((panel.match(/'panel\.region\.title':/g) || []).length, 11, '标题十一门齐全');
  // 外语各自翻译到位，不是照抄中文；每段都带「推荐 / 套餐 / 备用 / 离线」四层意思。
  assert.match(panel, /'panel\.region\.title': 'Provider lines \(faster access — recommended for everyone; pick a plan that fits you, and even the free line works as a backup so your device never goes offline\)'/, '英文标题翻译到位');
  const region = read('React', 'src', 'components', 'NetworkRegions.tsx');
  assert.match(region, /t\('panel\.region\.title'\)/, '标题仍走字典，不在组件写死');
});
