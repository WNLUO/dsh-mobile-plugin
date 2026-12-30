// 本次改动：新序号 9（弃购清理）—— 补 DescribeSnapshots 补清失败落盘的行为回归、前缀误伤/TotalCount 分页边界与旧行为变异证明。
// 本次改动：反馈 7349 —— 付款页「放弃购买」停掉自愈下单并清云侧临时资源；自愈下单断言按需求变更加放弃例外并留理由。
// 本次改动：反馈 7267:21847 —— 钉住权限检查通知点名 RAM 未开通并合并展示所有未开通服务，以及 OSS 文案与建临时空桶再删的真实行为一致。
// 本次改动：反馈 5820 —— 付款超时文案改为指向账单页并明说重试会重新下单，旧断言随之换成新文案。
// 本次改动：CLI 预取改成纯 Node 解包，补 store / deflate 两种 zip 的回归，钉住不再依赖系统 tar。
// 本次改动：CLI 与镜像预取失败都只通知不落部署 notice；换正式名短重试并给人话；守卫补对应断言。
// 2026-12-15：一键搭建网络审计修订的回归守卫。
// 钉住：状态损坏不静默重来、心跳过期立刻自愈、reset 代次、安全组与交换机同 VPC、
// 页面序号只回退、上一张、凭证必填与校验、地域失败拦截、正向通知清理、AI 收尾教程。
// 2026-12-18：续跑文案必须写清 POST 带 Content-Type: application/json 与 body {}，不再只说「空 body」。
// 2026-12-18：CLI 预取的暂存名保留可执行扩展名（Windows 上 `.tmp` 结尾 spawn 会 EPERM）。
// 2026-12-19：付款超时文案断言跟 12-18 的「保留订单、重进先核实」改动对齐。
// 2026-12-19：请求体语法错直接 400，不把 PowerShell 掉引号的空 action 误当续跑。
// 2026-12-21：暂存清理不再上抛（Windows EPERM 占用），并断言旧暂存会被回收；对应旧断言改成 helper。
// 2026-12-21：CDT 未开通只提醒、不再锁下一步；补纯函数边界与变异证明。
// 本次改动：反馈 8312:24462 —— frps 预取未结束时重试仍会重新检查 CLI，补行为回归防止单一在途状态把它挡回。
// 本次改动：需求变更（用户拍板）：弃购改单数 DeleteImage 并补关联快照与范围回收；旧断言随之更新并留变异证明。
// 本次改动：反馈 9229 —— 权限自检补 param-incompatible 专属文案与「重试准备」按钮，不落控制台开通入口。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { EventEmitter } = require('node:events');
const Module = require('node:module');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-revision-'));
process.env.DSH_HOME = HOME;

const ROOT = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
const DEPLOY_FILE = path.join(HOME, 'mobile-deploy-state.json');
const HEARTBEAT = path.join(HOME, 'mobile-deploy-heartbeat');

const STEP_IDS = ['precheck', 'image', 'instance', 'network', 'frps', 'writeback'];
function writeDeploy(extra = {}) {
  fs.writeFileSync(DEPLOY_FILE, JSON.stringify({
    status: 'idle', step: 0,
    steps: STEP_IDS.map((id, index) => ({ id, label: id, status: index === 0 ? 'done' : 'pending' })),
    error: '', notice: '', updatedAt: Date.now(), generation: 0, ...extra,
  }));
}

test('部署状态文件损坏时落 error 并停下，不静默从头再买机器', async () => {
  fs.writeFileSync(DEPLOY_FILE, '{坏掉的 json');
  const mod = await import('../lib/agent/setup-deploy.js');
  const current = mod.state();
  assert.equal(current.status, 'error');
  assert.equal(current.corrupt, true);
  assert.match(current.error, /状态文件损坏/);
  const after = await mod.driveToCompletion();
  assert.equal(after.status, 'error', '损坏态不许继续跑步骤');
  assert.equal(after.corrupt, true);
});

test('入口两种地址都能开页：裸 /setup-network 与反代子路径同源推算', () => {
  const cp = read('lib', 'routes', 'control-plane.js');
  assert.match(cp, /path: '\/setup-network'/, '正式宿主也要注册短地址，用户贴短地址不能 404');
  const launch = read('React', 'src', 'components', 'AISetupLaunch.tsx');
  // 2026-12-17：入口按配置状态在「一键搭建」和「管理我的网络」之间切换，目标不再是一个常量。
  assert.match(launch, /panelApiUrl\(target\)/, '悬浮按钮打开的地址要走同源推算，反代子路径不丢前缀');
  assert.match(launch, /if \(!opened\) void browserUrl\(target\)\.then\(setFallbackUrl\)/, 'window.open 被拦要给复制链接兜底');
});

test('心跳过期时 running 立刻自愈，不再等 15 分钟', async () => {
  const mod = await import('../lib/agent/setup-deploy.js');
  writeDeploy({
    status: 'running', step: 1, updatedAt: Date.now(),
    steps: STEP_IDS.map((id, index) => ({ id, label: id, status: index === 0 ? 'done' : index === 1 ? 'running' : 'pending' })),
  });
  fs.writeFileSync(HEARTBEAT, String(Date.now() - 2 * 60_000));
  const current = await mod.resumeAfterPayment();
  assert.equal(current.status, 'idle');
  assert.match(current.notice, /自动恢复/);
});

test('心跳新鲜时仍不误判换代中的执行', async () => {
  const mod = await import('../lib/agent/setup-deploy.js');
  writeDeploy({
    status: 'running', step: 1, updatedAt: Date.now() - 2 * 60 * 60_000,
    steps: STEP_IDS.map((id, index) => ({ id, label: id, status: index === 0 ? 'done' : index === 1 ? 'running' : 'pending' })),
  });
  fs.writeFileSync(HEARTBEAT, String(Date.now()));
  const current = await mod.resumeAfterPayment();
  assert.equal(current.status, 'running');
});

test('重置递增代次，旧快照收尾时不会盖掉新状态', async () => {
  const mod = await import('../lib/agent/setup-deploy.js');
  writeDeploy();
  const first = mod.resetState();
  assert.equal(first.generation, 1);
  const second = mod.resetState();
  assert.equal(second.generation, 2);
  const source = read('lib', 'agent', 'setup-deploy.js');
  assert.match(source, /latest\.generation !== gen/);
  assert.match(source, /driveToCompletion/);
});

test('交换机只在规格状态与 cloud_essd 都有货时才可选', async () => {
  const { pickVSwitchId } = await import('../lib/agent/setup-deploy.js');
  const switches = { VSwitches: { VSwitch: [{ VSwitchId: 'vsw-a', ZoneId: 'z-a' }] } };
  const zone = (diskStatus, diskCategory, withStatus) => ({
    AvailableZones: { AvailableZone: [{
      ZoneId: 'z-a',
      ...(withStatus ? { Status: 'Available', StatusCategory: 'WithStock' } : {}),
      AvailableResources: { AvailableResource: [{
        Type: 'SystemDisk',
        SupportedResources: { SupportedResource: [{ Value: diskCategory, Status: diskStatus, StatusCategory: diskStatus === 'Available' ? 'WithStock' : 'WithoutStock' }] },
      }] },
    }] },
  });
  assert.equal(pickVSwitchId(switches, zone('SoldOut', 'cloud_essd', true)), null, '规格有货但磁盘售罄不能下单');
  assert.equal(pickVSwitchId(switches, zone('Available', 'cloud_efficiency', true)), null, '磁盘不是 cloud_essd 不能下单');
  assert.equal(pickVSwitchId(switches, zone('Available', 'cloud_essd', true)), 'vsw-a');
  assert.equal(pickVSwitchId(switches, zone('Available', 'cloud_essd', false)), 'vsw-a', '老接口缺可用区状态时按磁盘能力判');
});

test('付款超时文案指向账单页付款，并明确重试会重新下单', () => {
  const source = read('lib', 'agent', 'setup-deploy.js');
  // 2026-12-20 需求变更（反馈 5820）：旧文案说重试「先核实订单」，实际重试会重新下单再等 30 分钟，
  // 盯流程的 AI 照它重试白等；改为先去账单页付款，没付款别点重试，付完点「我已付款，重新检查」。
  assert.match(source, /已停止自动检测。请到阿里云账单页付款/);
  assert.match(source, /没付款不要点重试，重试会重新下单/, '必须写明重试会重新下单，不能只说核实');
  assert.match(source, /付完点『我已付款，重新检查』/);
  assert.doesNotMatch(source, /点页面『重试这一步』继续/);
  assert.doesNotMatch(source, /未付款可以重试，重试时会先核实这笔订单/, '旧文案不许回来');
  assert.match(source, /--VpcId/, '建安全组显式指定 VPC');
  assert.match(source, /DescribeSecurityGroupAttribute/, '旧组 VPC 不一致时核验并重建');
});

test('地域查询失败不再伪装成没库存', () => {
  const source = read('lib', 'agent', 'setup-regions.js');
  assert.match(source, /阿里云凭证无效或没有查库存的权限/);
  assert.match(source, /查询阿里云地域库存失败/);
  assert.match(source, /AUTH_FAILURE\.test/, '按 stderr 判定鉴权失败');
});

test('页面序号只回退、授权进度可轮询且地域不可用拦截', () => {
  const page = read('React', 'src', 'components', 'AISetupPage.tsx');
  assert.match(page, /const clickable = i < state\.step && i <= maxStep/, '不许点序号往前跳');
  // 2026-12-17 需求变更：登录/注册先分叉，主账号授权与权限检查拆成两页；不再有 RAM 截图与 AccessKey 输入。
  // 旧断言（prevShot、AccessKey 必填、清空 Secret、删子账号按钮）随流程删除而删除，不是放宽实现。
  assert.match(page, /'主账号授权'/, '步骤条标题随流程改成主账号授权，不再显示子账号 AccessKey');
  assert.match(page, /'权限检查'/, '授权后要有独立权限检查页');
  assert.match(page, /'登录或注册'/, '第三步先问有没有阿里云账号');
  assert.match(page, /'实名与关联'/, '推广步骤恢复为第四步');
  assert.match(page, /accountMode/, '已注册/未注册要有分支选择');
  assert.match(page, /\/api\/relay\/agent\/aliyun-oauth/, '主账号授权页调授权口');
  assert.match(page, /awaiting-auth/, '页面认等待授权态并据此轮询');
  assert.match(page, /state\.step === 4 && oauth\?\.status !== 'done'/, '授权未完成时底部「下一步」隐藏，不放行也不误导');
  assert.match(page, /runPermissionCheck/, '进权限检查页自动跑七项');
  // 2026-12-21 需求变更：CDT 未开通 / 未升级只提醒，不再锁「下一步」；其余项仍要全绿。
  assert.match(page, /const permissionsOk = permissionChecksPass\(permChecks\)/, 'CDT 之外的权限全绿才允许进下一步');
  assert.match(page, /const cdtStillPending = cdtPending\(permChecks\)/, 'CDT 未通过要单独保留提醒');
  assert.match(page, /goBackTo\(4\)/, '权限失效时回主账号授权页');
  assert.match(page, /oauthStarted/, '恢复 GET 与「开始授权」竞态有标记防护');
  assert.match(page, /setup-balance/, '余额仍在付款步检查');
  assert.doesNotMatch(page, /AccessKey ID/, '不再让填 AccessKey');
  assert.match(page, /\(state\.step === 6 && \(!!catalogError \|\| regionsLoading \|\| noRegions/, '地域失败、加载中或没有可开地区时下一步禁用');
  assert.match(page, /event\.key === 'Escape'/);
  assert.match(page, /确定重新走一遍？/);
  assert.match(page, /已有服务器不会被删除/);
  assert.match(page, /查看我的网络/, '完成页进管理页，不再是删子账号');
  assert.match(page, /连不上本机，请确认 DSH 开着后重试/);
  assert.match(page, /const detail = deployState\.notice \|\| deployState\.error/);
  assert.doesNotMatch(page, /\$\{deployState\.error \|\| deployState\.notice\}/);
  assert.doesNotMatch(page, /patch\(\{ \.\.\.reply\.state/);
  assert.match(page, /const POSITIVE_NOTICES = \[/);
});

test('抢占式余额不足只在第 7 步提示，硬门槛由服务端预检判定', () => {
  const page = read('React', 'src', 'components', 'AISetupPage.tsx');
  // 需求变更（2026-12-25）：按量档整体改为抢占式，页面不再出现「按量付费」档位名，付款门禁逻辑本身不变。
  // 页面不再拿余额数字决定能不能翻页：查到具体数字就放行，够不够由预检说了算，避免两处口径。
  assert.match(page, /const paymentReady = state\.billing === 'payg'\s*\n\s*\? \(balanceChecked && \(balance !== null \|\| balanceCode === 'network'\)\)/,
    '抢占式不再按余额数字硬拦，只保留查询失败时的处理分支');
  assert.doesNotMatch(page, /<span className="block font-medium">按量付费<\/span>/, '档位名已换为抢占式');
  assert.match(page, /const ready = state\.billing === 'five-years'[\s\S]{0,240}?: \(balanceChecked && \(balance !== null \|\| balanceCode === 'network'\)\)/,
    '自动进第 8 步同样不再看余额数字');
  assert.doesNotMatch(page, /balance !== null \? balance >= 100 : balanceCode === 'network'/, '旧的硬拦判据不许回来');
  assert.doesNotMatch(page, /'余额不足'/, '按钮不再拿余额不足当禁用理由');
  // 提示必须留着：余额不足时仍要说清预检会拦、不会建资源，并给充值入口。
  assert.match(page, /balance < 100 \?/);
  assert.match(page, /余额不足时自动配置的预检会直接拦下，不会创建任何资源/);
  assert.match(page, /去阿里云充值/);
});

test('第二步复用会话只认本轮新建，状态文件残留的旧 id 必须真的建新会话', () => {
  const page = read('React', 'src', 'components', 'AISetupPage.tsx');
  assert.match(page, /const sessionCreatedHere = useRef\(false\)/, '要有「本轮是否建过会话」的标记');
  // 复用判断必须同时看本轮标记和 sessionId。只看恢复出来的旧 id 会让第二步点「开启对话」直接跳过建会话，
  // 页面照常推进到第三步，但工作区里根本没有新对话（用户报的 bug）。
  assert.match(page, /if \(!force && sessionCreatedHere\.current && state\.sessionId\) return true/);
  assert.doesNotMatch(page, /if \(!force && state\.sessionId\) return true/, '不许只凭 state.sessionId 就复用');
  assert.match(page, /patch\(\{ sessionId: reply\.sessionId \}\)\s*\n\s*sessionCreatedHere\.current = true/, '建成后要立标记');
  assert.match(page, /sessionCreatedHere\.current = false/, '重新走一遍要清标记');
});

test('右下角 AI 状态分连接中 / 在线 / 未连接三态，文案随状态变而非写死', () => {
  const page = read('React', 'src', 'components', 'AISetupPage.tsx');
  // 三态判据：请求在途=连接中；有本轮会话且没失联=在线；否则未连接。
  assert.match(page, /const aiStatus: 'connecting' \| 'online' \| 'offline' = aiConnecting/, '要有连接中这一态');
  assert.match(page, /aiHasSession && !aiLost \? 'online' : 'offline'/, '在线要同时看会话和失联标志');
  // 建会话请求发出时亮连接中，结束（成功 / 失败 / 抛错）都收掉。
  assert.match(page, /setAiConnecting\(true\)/);
  assert.match(page, /launching\.current = false\s*\n\s*setAiConnecting\(false\)/, 'finally 里必须收连接态');
  // 三态各有文案，不能再是「点变色、字不变」的固定文案。
  assert.match(page, /'AI 正在连接…'/, '连接中文案');
  assert.match(page, /'AI 未连接，开对话后可找它'/, '未连接文案');
  assert.match(page, /'AI在线，有问题请回到DSH'/, '在线仍用原文案');
  assert.match(page, /aiStatus === 'connecting' \?[\s\S]*aiStatus === 'offline' \?/, '文案要按 aiStatus 分支');
  assert.doesNotMatch(page, /\{aiStatus === 'online' \? 'bg-green-500' : 'bg-orange-500'\}\s*\n\s*AI在线/, '不许退回固定文案');
});

test('授权页 CLI 没就绪会主动触发预取，cli-missing 各页给提示，不让用户干等', () => {
  const page = read('React', 'src', 'components', 'AISetupPage.tsx');
  // 授权页读预取状态时，idle（从没开始过，如刷新恢复到本步）要主动 POST 启动。
  assert.match(page, /cli\.status === 'idle'[\s\S]{0,240}?apiPost\('\/api\/relay\/agent\/setup-prepare'/, 'idle 要主动触发预取');
  assert.match(page, /prepareKicked/, '要有防重复触发的标记');
  // 2026-12-17 需求变更：旧 verifyCredential 的 cli-missing 分支随 AK 流程删除。
  // CLI 没就绪现在由授权页的预取提示 + 重试准备、权限自检与余额页各自的 cli-missing 文案兜底。
  assert.ok(page.includes("check.code === 'cli-missing'"), '权限自检认出没装 CLI');
  assert.ok(page.includes("balanceCode === 'cli-missing'"), '余额页认出没装 CLI');
  assert.match(page, /重试准备/, '预取失败有重试入口');
});

test('正向 notice 不再假装叫了 AI', () => {
  const page = read('React', 'src', 'components', 'AISetupPage.tsx');
  for (const prefix of ['已检测到付款', 'AI 接手完成', '全部步骤已完成', '上一次执行中断']) {
    assert.ok(page.includes(`'${prefix}'`), `正向通知 ${prefix} 要被排除`);
  }
  assert.match(page, /POSITIVE_NOTICES\.some/);
});

test('引导页把 FRP 算作已就绪，搭建页固定中文语种', () => {
  const onboarding = read('React', 'src', 'Onboarding.tsx');
  assert.match(onboarding, /status\.frp\?\.running === true && Boolean\(status\.frp\?\.remoteAddress\)/);
  const shell = read('React', 'src', 'Shell.tsx');
  assert.match(shell, /quietPage \? 'zh-Hans' : language/);
  const launch = read('React', 'src', 'components', 'AISetupLaunch.tsx');
  // 需求变更（2026-12-15 全流程修复）：旧判据只看 1.2s 那一下 hasFocus，Windows/Linux 上新窗
  // 默认不抢焦点会误报「浏览器没打开」。改成盯真实的 blur / visibilitychange 事件，期间失焦过
  // 就算打开成功；这一点断言随之改，不是放宽实现。
  assert.match(launch, /addEventListener\('blur', onAway/);
  assert.match(launch, /addEventListener\('visibilitychange', onAway/);
  assert.match(launch, /if \(!opened\) setFallbackUrl\(url\)/);
  assert.doesNotMatch(launch, /!document\.hasFocus\(\)/);
  // 独立浏览器 window.open 被拦也要给复制链接兜底，按钮不能点了没反应。
  assert.match(launch, /if \(!opened\) void browserUrl\(target\)\.then\(setFallbackUrl\)/);
});

test('AI 教程要求收尾总结、失败也回反馈并提醒回 App 扫码', () => {
  const guide = read('config', 'agent-presets', 'standard', 'skills', 'dsh-mobile-kb', 'references', 'aliyun-cn-1g-frp-guide.md');
  assert.match(guide, /收尾：总结 → 反馈 → 停/);
  assert.match(guide, /修不好、卡住、需要用户去控制台处理/);
  // 2026-12-17 需求变更：线路靠心跳自动下发、完成页没有二维码，旧教程「提醒回 App 重新扫码
  // 绑定」会误导已配对用户做一次不需要的操作，故断言从「提醒扫码」改为「不要让用户扫码」。
  // 2026-12-25 需求变更：首次配对手机没有心跳通道，必须等隧道就绪后扫面板最新码；故补上
  // 「仅未配对手机才重新扫」的区分，旧「一律不要让用户重新扫码绑定」断言随之收窄。
  assert.match(guide, /已经配对过的手机.*不要让用户重新扫码绑定/);
  assert.match(guide, /第一次配对.*重新扫.*扫面板最新一批二维码/);
  assert.doesNotMatch(guide, /并提醒他回手机 App 重新扫码绑定/);
  assert.match(guide, /OperationDenied\.InconsistentNetwork/);
  assert.match(guide, /AuthorizeSecurityGroup/);
  const page = read('React', 'src', 'components', 'AISetupPage.tsx');
  const doneStart = page.indexOf('<p className="font-medium">全部配置完成</p>');
  const done = page.slice(doneStart, page.indexOf('?welcome=1', doneStart));
  assert.match(done, /已经配过对的手机.*不用重新扫码/, '已配对手机仍旧不重扫');
  assert.match(done, /第一次配对的手机.*重新扫.*最新二维码/, '未配对手机要提示扫最新码');
});

test('会话失效时 duplicate 不再被当成已送达，会手动补投一次叫醒 AI', () => {
  const page = read('React', 'src', 'components', 'AISetupPage.tsx');
  const idx = page.indexOf('const notifyFailure');
  const body = page.slice(idx, idx + 1400);
  // 送达判定只看 delivered，不再把 duplicate 当成功。
  assert.match(body, /if \(reply\.ok && reply\.delivered\)/, '只有真送达才算成功');
  assert.doesNotMatch(body, /reply\.delivered \|\| reply\.reason === 'duplicate'/, '不许把 duplicate 当送达');
  // duplicate 时用 manual=true 补投一次（后端手动呼救不受正文去重限制）。
  assert.match(body, /reply\.reason === 'duplicate' && !manual/);
  assert.match(body, /manual: true/, 'duplicate 要手动补投');
});

test('喂给 AI 的措辞：反馈成功失败都发、付款超时指的是付款页按钮', () => {
  const page = read('React', 'src', 'components', 'AISetupPage.tsx');
  assert.match(page, /流程结束（跑通、修好、没修好、卡住都一样）都要用 dsh_feedback/, '成功和失败都要发反馈');
  assert.doesNotMatch(page, /全部完成后用 dsh_feedback/);
  // 付款超时告诉用户点付款页的真实按钮，不是第 8 步那个。
  const notify = read('lib', 'agent', 'setup-notify.js');
  assert.match(notify, /流程结束（跑通、修好、没修好、卡住都一样）都要用 dsh_feedback/);
  const deploy = read('lib', 'agent', 'setup-deploy.js');
  // 2026-12-20 需求变更（反馈 5820）：超时先指向阿里云账单页，并说清没付款点重试会重新下单。
  assert.match(deploy, /已停止自动检测。请到阿里云账单页付款/);
  assert.match(deploy, /重试会重新下单/);
  // 2026-12-17 需求变更：11 张 RAM 子账号截图整段删除，授权改为浏览器主账号登录。
  assert.match(page, /主账号在浏览器里登录授权/, '授权引导要说清是主账号浏览器登录');
  assert.doesNotMatch(page, /勾选六个策略/);
});

test('权限自检失败按项给控制台入口，处理完能原地重查', () => {
  const page = read('React', 'src', 'components', 'AISetupPage.tsx');
  assert.match(page, /我已开通，重新检查/, '权限失败要有原地重查按钮');
  assert.match(page, /去 OSS 控制台开通/, 'OSS 未开通要给开通入口');
  assert.match(page, /oss\.console\.aliyun\.com/, 'OSS 入口要指向控制台');
  assert.match(page, /vpc\.console\.aliyun\.com\/eip/, 'EIP 未就绪要给控制台入口');
  assert.match(page, /CONSOLE_ACTIONS/, '按检查项映射控制台入口');
  assert.match(page, /第三方应用/, 'CLI OAuth 应用按官方叫法给路径');
  const guide = read('config', 'agent-presets', 'standard', 'skills', 'dsh-mobile-kb', 'references', 'aliyun-cn-1g-frp-guide.md');
  assert.match(guide, /第三方应用/, '教程同步官方 OAuth 应用路径');
  assert.match(guide, /CreateDefaultVpc/, '教程说明没有 VPC 时自动创建');
  assert.match(guide, /可原地重新检查/, '教程说明权限失败可原地重查');
  assert.match(guide, /2=登录\/注册.*3=实名与关联.*4=主账号授权.*5=权限检查/, '教程 step 映射同步新步骤');
});

test('权限检查通知合并点名 RAM/OSS/CDT 未开通，OSS 文案如实说建临时空桶再删', () => {
  const page = read('React', 'src', 'components', 'AISetupPage.tsx');
  const notifyIdx = page.indexOf('const runPermissionCheck');
  assert.ok(notifyIdx > 0, '权限检查通知链还在');
  const chain = page.slice(notifyIdx, page.indexOf('void notifyFailure(`权限检查页没通过', notifyIdx));
  // 账号侧服务未开通（account-inactive，含 RAM Inactive）与 OSS/CDT 未开通一起合并点名。
  assert.match(chain, /const disabled = checks\.filter/, '未开通服务要从全量 checks 里合并，不只 blocking');
  assert.match(chain, /check\.code === 'oss-disabled' \|\| check\.code === 'account-inactive' \|\| check\.code === 'cdt-disabled'/,
    'OSS / RAM / CDT 未开通分类都要进合并分支');
  assert.match(chain, /disabled\.map\(\(check\) => check\.label\)\.join\('、'\)/, '多个未开通服务要一起点名');
  assert.match(chain, /: disabled\.length/, '未开通服务优先于 CLI 缺装与缺权限，不再落网络兜底');
  assert.doesNotMatch(chain, /OSS 服务还没开通/, '不许只点名 OSS');
  const guides = page.slice(page.indexOf('const PERMISSION_GUIDES'), page.indexOf('const DEPLOY_STEPS'));
  const ramGuide = guides.slice(guides.indexOf('  ram: {'), guides.indexOf('  bss: {'));
  const cdtGuide = guides.slice(guides.indexOf('  cdt: {'), guides.indexOf('  oss: {'));
  const ossGuide = guides.slice(guides.indexOf('  oss: {'), guides.indexOf('  ram: {'));
  assert.match(ramGuide, /先到 RAM 控制台开通服务/, 'RAM 指引要先引导开通服务，不能一律换主账号');
  // 2026-12-25 需求变更：阿里云新版控制台下线了 CDT「升级状态」列与「一键升级」，改走
  // 升级总览→升级为CDT→弹窗 5 项确定；OSS「立即开通」后还要确认 ¥0.00 订单。按「需求本身
  // 变了」改钉新路径，并明确账号级开通需主账号本人操作；配图暂不换，旧图名断言照旧保留。
  assert.match(cdtGuide, /CDT 是账号级开通，要主账号本人/, 'CDT 写清账号级开通需主账号本人');
  assert.match(cdtGuide, /升级总览.*未升级至CDT产品.*升级为CDT/, 'CDT 引导按新版控制台路径');
  assert.match(cdtGuide, /5 项默认全选.*确定/, 'CDT 写清弹窗 5 项全选后确定');
  assert.doesNotMatch(cdtGuide, /一键升级/, '不许再让用户找已下线的「一键升级」');
  assert.match(ossGuide, /OSS 也是账号级开通，要主账号本人/, 'OSS 写清账号级开通需主账号本人');
  assert.match(ossGuide, /立即开通/, 'OSS 仍保留「立即开通」入口');
  assert.match(ossGuide, /¥0\.00.*立即购买/, 'OSS 写清 0 元订单要再点立即购买');
  assert.match(ossGuide, /我已开通，重新检查/, 'OSS 刚开通状态未刷新时原地复查');
  assert.match(ossGuide, /检查时会临时建一个空桶再删掉，不存文件、不产生费用/, 'OSS 文案要与建桶再删的真实行为一致');
  assert.doesNotMatch(ossGuide, /不会建 Bucket/, '不许再声称不建桶');
});

test('盯流程首句要求 AI 接手即主动读状态报进度，不再空等结束', () => {
  const page = read('React', 'src', 'components', 'AISetupPage.tsx');
  const idx = page.indexOf('const LAUNCH_PROMPT');
  const prompt = page.slice(idx, page.indexOf("].join('\\n')", idx));
  // 首句第一条必须是主动 curl 读两个状态口、判断进度并回报，不能只是「我会盯着」。
  assert.match(prompt, /第一件事不是等待/, '不许空等');
  assert.match(prompt, /主动读本机 GET \/api\/relay\/agent\/setup-state/);
  assert.match(prompt, /GET \/api\/relay\/agent\/setup-deploy/);
  assert.match(prompt, /判断用户现在走到第几步/);
  assert.match(prompt, /如实回报/, '要让用户看到 AI 已接手并看清进度');
  // 给出明确的 step/status/corrupt 判据，AI 才知道怎么判断卡在哪。
  assert.match(prompt, /corrupt 为真/, '要给状态损坏判据');
  assert.match(prompt, /awaiting-payment/, '要给付款状态判据');
  assert.match(prompt, /不要等用户出问题才来看/, '要主动发现故障');

  // 知识库教程要有「接手先盘点」章节，和首句一致，AI 二次被唤醒也照此办理。
  const guide = read('config', 'agent-presets', 'standard', 'skills', 'dsh-mobile-kb', 'references', 'aliyun-cn-1g-frp-guide.md');
  assert.match(guide, /## 接手先盘点，不要空等/);
  assert.match(guide, /第一件事不是回一句/);
  assert.match(guide, /setup-deploy\.status/);
  assert.match(guide, /不要等用户来问才去看/);
  // 过时的「付款后脚本自己继续」说法要改掉。
  assert.doesNotMatch(guide, /脚本会自己检测到并继续/);
});

test('部署 done 必须与页面 step 交叉校验，手动阶段的 done 是旧残留不许收尾', () => {
  const page = read('React', 'src', 'components', 'AISetupPage.tsx');
  const idx = page.indexOf('const LAUNCH_PROMPT');
  const prompt = page.slice(idx, page.indexOf("].join('\\n')", idx));
  // 首句必须要求把 step 和 status 对着看，且明确 step>=8 才算本次完成。
  assert.match(prompt, /必须把 step 和 status 对着看/, '不许只看 status=done');
  assert.match(prompt, /step≥8.*status=done.*本次真完成/, '要有本次完成的联合判据');
  // step<8 的 done 必须判定为旧残留，并禁止收尾/发反馈/建议关会话。
  assert.match(prompt, /step<8.*旧状态/, '手动阶段的 done 要认成旧残留');
  assert.match(prompt, /不许收尾、不许发反馈、不许说「可以关掉会话」/, '明确禁止这些收尾动作');
  // 不能再有「读到 done 就收尾」这种不看 step 的裸指令。
  assert.doesNotMatch(prompt, /读到 done 就按收尾要求发反馈并停止/);

  const guide = read('config', 'agent-presets', 'standard', 'skills', 'dsh-mobile-kb', 'references', 'aliyun-cn-1g-frp-guide.md');
  assert.match(guide, /`done` 要和 `step` 对着看/);
  assert.match(guide, /`step≥8`.*`status=done`/, 'guide 也要有联合判据');
  assert.match(guide, /上一次跑完残留的旧状态/);
  assert.match(guide, /不许收尾、不许发反馈、不许说「可以关掉会话」/);
});

test('付款确认后自动续跑、长步骤不喊 AI 接手、订单号缺失也拦付款校验', () => {
  const source = read('lib', 'agent', 'setup-deploy.js');
  // 检测到已付要自己往下跑，不再停在 idle 等页面 / AI。
  assert.match(source, /已检测到付款，正在自动继续部署/);
  assert.match(source, /void driveToCompletion\(\)/, '付款后自动续跑');
  // 长步骤仍在执行是正常耗时，不再喊 AI 接手（它接不了 running）。
  assert.match(source, /暂时不用你动手/, '长步骤如实报进度');
  assert.doesNotMatch(source, /若需要你处理请接手/);
  // 包年包月不管订单号有没有查到，都必须确认 paid 才算实例建好。
  const idx = source.indexOf('if (current.instanceId) {');
  const seg = source.slice(idx, idx + 700);
  // 2026-12-20：按标签认领回来的 Running 实例属于另一笔已付款订单，跳过这道付款门（用户批准的续跑认领）。
  assert.match(seg, /if \(prepaid && !adopted\) \{/, '付款校验不再要求先有 orderId，但认领的实例不走付款门');
  assert.doesNotMatch(seg, /if \(prepaid && current\.orderId\)/);
});

test('设备接入失败通知脱敏、frpc 端口不越界、Linux CLI 指引与权限 cli-missing', () => {
  const frpc = read('lib', 'agent', 'setup-frpc.js');
  const notifyIdx = frpc.indexOf('async function notifyDeviceIssue');
  const notifyBody = frpc.slice(notifyIdx, notifyIdx + 600);
  assert.ok(notifyBody.includes('<IP>'), '通知前抹公网 IP');
  assert.ok(notifyBody.includes('notifyAI(safe'), '脱敏后再发给 AI');
  // nextPort 起始端口超过 65535 就回绕到 1024 重找，绝不算出 65536（守卫钉在函数开头这处，
  // 不是 while 循环里那处回绕，否则删错一处仍会绿）。
  assert.match(frpc, /let port = Math\.max\(\.\.\.used, LOCAL_PORT\) \+ 1;\s*\n\s*if \(port > PORT_MAX\) port = PORT_MIN;/, '起始端口回绕');
  const regions = read('lib', 'agent', 'setup-regions.js');
  assert.match(regions, /process\.platform === 'linux'/, 'Linux 给 Linux 指引');
  const perm = read('lib', 'agent', 'setup-permissions.js');
  assert.match(perm, /return 'cli-missing'/, '权限自检认出没装 CLI');
  assert.match(perm, /return 'param-incompatible'/, '权限自检认出旧 CLI 参数不兼容');
  const page = read('React', 'src', 'components', 'AISetupPage.tsx');
  assert.ok(page.includes("check.code === 'cli-missing'"), '页面识别权限自检的 cli-missing');
  assert.ok(page.includes('本机 CLI 还没装好，正在后台准备'), '页面给 cli-missing 专门文案');
  assert.ok(page.includes("check.code === 'param-incompatible'"), '页面识别 param-incompatible');
  assert.ok(page.includes('本机 CLI 版本太低，点重试准备升级后再检查'), '页面给 CLI 版本低专属文案');
  assert.match(page, /check\.code === 'cli-missing' \|\| paramIncompatible/, '参数不兼容也给「重试准备」按钮');
  const renderBlock = page.slice(page.indexOf('const realnameRequired'), page.indexOf('<div key={check.id}'));
  assert.match(renderBlock, /&& !paramIncompatible \? CONSOLE_ACTIONS\[check\.id\]/, '参数不兼容不落控制台开通入口');
  assert.match(renderBlock, /&& !paramIncompatible\s*\? PERMISSION_GUIDES\[check\.id\]/, '参数不兼容不落开通指引');
});

test('CLI 与镜像并行预取、状态写入串行不互相覆盖', () => {
  const prepare = read('lib', 'agent', 'setup-prepare.js');
  // 2026-12-20 需求变更（用户要求尽量少让 AI 掺和）：frps 也提前备好，三件一起并行预取。
  assert.match(prepare, /Promise\.all\(\[ensureCli\(\), ensureImage\(\), ensureFrps\(\)\]\)/, '并行预取');
  assert.match(prepare, /function patchSerial/, '状态写入串行');
  assert.match(prepare, /await writeChain/, '返回前等写入落盘');
});

test('frps 预取未结束时重试 setup-prepare 仍会重新检查 CLI，不被整体挡回', async (t) => {
  // 用假依赖跑真模块：frps 一直挂在 prepareFiles 里，CLI 首轮失败；模拟用户手动装好 3.7.0 后点重试。
  const preparePath = require.resolve('../lib/agent/setup-prepare.js');
  const deps = {
    deploy: require.resolve('../lib/agent/setup-deploy.js'),
    image: require.resolve('../lib/agent/setup-image.js'),
    server: require.resolve('../lib/agent/setup-deploy-server.js'),
    mirror: require.resolve('../lib/shared/mirror-download.cjs'),
  };
  const saved = { prepare: require.cache[preparePath] };
  for (const key of Object.keys(deps)) saved[key] = require.cache[deps[key]];
  const home = fs.mkdtempSync(path.join(HOME, 'prepare-retry-'));
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  let releaseFrps;
  const frpsGate = new Promise((resolve) => { releaseFrps = resolve; });
  let cliVersion = '3.2.0';
  const cliChecks = [];
  const fakeExecFile = (_bin, _args, _options, callback) => {
    cliChecks.push(cliVersion);
    setImmediate(() => callback(null, `${cliVersion}\n`, ''));
  };
  require.cache[deps.deploy] = {
    id: deps.deploy, filename: deps.deploy, loaded: true,
    exports: { notifyAI: async () => {} },
  };
  require.cache[deps.image] = {
    id: deps.image, filename: deps.image, loaded: true,
    exports: { IMAGE_NAME: 'test-image.qcow2', ensureImageFile: async () => ({ cached: true }) },
  };
  require.cache[deps.server] = {
    id: deps.server, filename: deps.server, loaded: true,
    exports: { prepareFiles: () => frpsGate },
  };
  require.cache[deps.mirror] = {
    id: deps.mirror, filename: deps.mirror, loaded: true,
    exports: { downloadFromSources: async () => { throw new Error('测试里不真的下载 CLI'); } },
  };
  delete require.cache[preparePath];
  t.after(() => {
    if (saved.prepare) require.cache[preparePath] = saved.prepare; else delete require.cache[preparePath];
    for (const key of Object.keys(deps)) {
      if (saved[key]) require.cache[deps[key]] = saved[key]; else delete require.cache[deps[key]];
    }
    process.env.DSH_HOME = previousHome;
  });
  const originalLoad = Module._load;
  let prepare;
  try {
    Module._load = function (request, parent, isMain) {
      if (request === 'node:child_process' && parent?.filename === preparePath) return { execFile: fakeExecFile };
      return originalLoad.call(this, request, parent, isMain);
    };
    prepare = require(preparePath);
  } finally {
    Module._load = originalLoad;
  }
  const waitFor = async (check) => {
    const deadline = Date.now() + 3000;
    while (!check()) {
      if (Date.now() > deadline) throw new Error('等待预取状态超时');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const first = prepare.startPrepare();
  await waitFor(() => {
    const current = prepare.prepareState();
    return current.cli.status === 'failed' && current.frps.status === 'downloading';
  });
  assert.equal(cliChecks.length, 1, '首轮 CLI 检查已结束');
  // 用户手动放入 3.7.0 后点重试；此时 frps 仍卡在 prepareFiles 未返回。
  cliVersion = '3.7.0';
  const retry = prepare.startPrepare();
  await waitFor(() => prepare.prepareState().cli.status === 'ready');
  assert.equal(cliChecks.length, 2, 'frps 还在跑也要重新检查 CLI');
  assert.match(prepare.prepareState().logs.join('\n'), /本机阿里云 CLI 已就绪/);
  releaseFrps();
  await Promise.all([first, retry]);
  assert.equal(prepare.prepareState().frps.status, 'ready');
});

test('CLI 暂存名保留可执行扩展名，Windows 语义下不以 .tmp 收尾', async () => {
  const { stagingCliPath } = await import('../lib/agent/setup-prepare.js');
  const winTarget = path.join(HOME, 'tools', 'aliyun', 'aliyun.exe');
  const winStaging = stagingCliPath(winTarget);
  assert.equal(path.dirname(winStaging), path.dirname(winTarget), '暂存与正式文件同目录，rename 才是原子换名');
  assert.match(winStaging, /\.exe$/, 'Windows 上 spawn 只认可执行扩展名，暂存名要以 .exe 收尾');
  assert.doesNotMatch(winStaging, /\.tmp$/, '.tmp 结尾会让 cliWorks 永远 EPERM，预取永远不 ready');
  assert.notEqual(path.basename(winStaging), 'aliyun.exe', '不能先落到正式名上，验过跑得起来才换名');
  const posixStaging = stagingCliPath(path.join(HOME, 'tools', 'aliyun', 'aliyun'));
  assert.doesNotMatch(posixStaging, /\.tmp$/, '其他平台也不再用 .tmp 收尾');
});

/** 最小可解析 zip：一个文件条目，method 0（store）或 8（deflate）。 */
function zipWithEntry(name, content, method) {
  const zlib = require('node:zlib');
  const data = Buffer.from(content);
  const payload = method === 8 ? zlib.deflateRawSync(data) : data;
  const nameBytes = Buffer.from(name, 'utf8');
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(method, 8);
  local.writeUInt32LE(payload.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(nameBytes.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(method, 10);
  central.writeUInt32LE(payload.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(nameBytes.length, 28);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length + nameBytes.length, 12);
  eocd.writeUInt32LE(local.length + nameBytes.length + payload.length, 16);
  return Buffer.concat([local, nameBytes, payload, central, nameBytes, eocd]);
}

test('CLI 解包走纯 Node：store 与 deflate 的 zip 都能取出可执行文件，不再调系统 tar', async () => {
  const { extractCli } = await import('../lib/agent/setup-prepare.js');
  for (const [label, method] of [['store', 0], ['deflate', 8]]) {
    const expected = `#!/bin/sh\necho ${label}\n`;
    const zip = zipWithEntry('aliyun-cli/bin/aliyun', expected, method);
    assert.equal(extractCli(zip, 'zip').toString('utf8'), expected, `${label} 压缩方式的 zip 要能解出 aliyun`);
  }
  const prepare = read('lib', 'agent', 'setup-prepare.js');
  assert.match(prepare, /const \{ extractEntry \} = require\('\.\.\/frpc\/provision\.cjs'\)/, '复用 frpc 已有的纯 Node 解包，不另写一份');
  assert.doesNotMatch(prepare, /execFile\('tar'/, '解包不许再靠系统 tar');
  assert.doesNotMatch(prepare, /function findBinary/, '找到可执行文件也由解包一步完成');
});

test('预取用暂存名验跑再换成正式名，失败路径清掉暂存文件', () => {
  const prepare = read('lib', 'agent', 'setup-prepare.js');
  assert.match(prepare, /const staging = stagingCliPath\(target\)/, '暂存名由同一个 helper 生成');
  assert.match(prepare, /await cliWorks\(staging\)/, '要验的就是随后换到正式位置的那份');
  assert.match(prepare, /await renameIntoPlace\(staging, target\)/, '验过才换成正式名');
  assert.ok(prepare.indexOf('await cliWorks(staging)') < prepare.indexOf('await renameIntoPlace(staging, target)'), '先验跑再换名，顺序不能反');
  assert.match(prepare, /finally \{\n\s*\/\/[^\n]*\n\s*removeStagingQuietly\(staging\)/, '失败或抛错都在 finally 里清暂存');
  assert.doesNotMatch(prepare, /fs\.rmSync\(staging, \{ force: true \}\)/, '清理暂存只走容错的 helper，不再裸删');
});

test('暂存清理抛 EPERM 不算失败，不盖掉人话也不让进程带异常退出', async () => {
  const mod = await import('../lib/agent/setup-prepare.js');
  assert.equal(typeof mod.removeStagingQuietly, 'function', '容错清理要能单独验证');
  const original = fs.rmSync;
  fs.rmSync = () => {
    const error = new Error('EPERM: operation not permitted, unlink');
    error.code = 'EPERM';
    throw error;
  };
  try {
    assert.doesNotThrow(() => mod.removeStagingQuietly(path.join(HOME, 'tools', 'aliyun', 'aliyun.exe')), '删不掉暂存不上抛');
    // 回收旧暂存时同样可能被占用，也必须静默。
    const dir = fs.mkdtempSync(path.join(HOME, 'reclaim-throw-'));
    const target = path.join(dir, 'aliyun');
    const stale = path.join(dir, '.aliyun-staging-999999');
    fs.writeFileSync(stale, 'old');
    const old = new Date(Date.now() - 60 * 60_000);
    fs.utimesSync(stale, old, old);
    assert.doesNotThrow(() => mod.reclaimStaleStaging(target), '回收失败同样不上抛');
  } finally {
    fs.rmSync = original;
  }
  // 换名失败抛的是带人话的 Error，finally 里的清理不能再抛出第二个错误把它盖掉。
  const prepare = read('lib', 'agent', 'setup-prepare.js');
  assert.match(prepare, /function removeStagingQuietly\(file\) \{\n\s*try \{\n\s*fs\.rmSync/, '清理自身包住异常');
  assert.match(prepare, /catch \{ \/\* 删不掉的残片留给下次预取回收 \*\/ \}/, '异常只吞掉，不再上抛');
});

test('下次预取回收上次留下的旧暂存，只认同前缀与过期残留', async () => {
  const { reclaimStaleStaging, stagingCliPath } = await import('../lib/agent/setup-prepare.js');
  const dir = fs.mkdtempSync(path.join(HOME, 'reclaim-'));
  const ext = process.platform === 'win32' ? '.exe' : '';
  const target = path.join(dir, `aliyun${ext}`);
  const stale = path.join(dir, `.aliyun-staging-999999${ext}`);
  fs.writeFileSync(stale, 'old');
  const old = new Date(Date.now() - 60 * 60_000);
  fs.utimesSync(stale, old, old);
  const fresh = path.join(dir, `.aliyun-staging-888888${ext}`);
  fs.writeFileSync(fresh, 'fresh');
  const unrelated = path.join(dir, 'notes.txt');
  fs.writeFileSync(unrelated, 'x');
  const own = stagingCliPath(target);
  fs.writeFileSync(own, 'own');
  fs.utimesSync(own, old, old);
  reclaimStaleStaging(target);
  assert.equal(fs.existsSync(stale), false, '过期暂存要回收');
  assert.equal(fs.existsSync(fresh), true, '可能还在写的新暂存不动');
  assert.equal(fs.existsSync(unrelated), true, '不碰无关文件');
  assert.equal(fs.existsSync(own), true, '不删本进程自己的暂存');
  const prepare = read('lib', 'agent', 'setup-prepare.js');
  assert.match(prepare, /reclaimStaleStaging\(preparedCliPath\(\)\)/, '下次预取开头就顺手回收');
});

test('CLI 预取失败只通知不占部署 notice，换正式名短重试并给人话', () => {
  const prepare = read('lib', 'agent', 'setup-prepare.js');
  // notice 那一格只表示「当前这一步的失败原因」：预取是后台准备，失败写进去会挡住第八步推送与付款页自愈下单。
  const cliNotify = prepare.split('\n').find((line) => line.includes('阿里云 CLI 自动下载失败'));
  assert.ok(cliNotify, 'CLI 预取失败仍要通知盯流程的 AI');
  assert.match(cliNotify, /notifyAI\(/, '原通知口不变');
  assert.match(cliNotify, /\{ persist: false \}\)/, '只发消息，不落部署 notice');
  assert.match(cliNotify, /不要为此调用部署口/, '不破坏原有的人话提示');
  assert.match(cliNotify, /手动安装/, '仍告诉用户可以手动安装');
  // 镜像预取是同一类后台准备，失败同样不能占「当前这一步的失败原因」。
  const imageNotify = prepare.split('\n').find((line) => line.includes('系统镜像提前下载失败'));
  assert.ok(imageNotify, '镜像预取失败仍要通知盯流程的 AI');
  assert.match(imageNotify, /\{ persist: false \}\)/, '镜像预取失败也只发消息，不落部署 notice');
  assert.match(imageNotify, /部署到镜像那一步会再试一次/, '不破坏原有的人话提示');
  // 换正式名只对「目录不可写 / 文件被占用」这几类系统错误短重试，其它错误照原样抛。
  assert.match(prepare, /RENAME_ATTEMPTS = 3/, '换名失败要短重试 3 次');
  assert.match(prepare, /RENAME_INTERVAL_MS = 300/, '每次间隔 300ms');
  assert.match(prepare, /RENAME_RETRY_CODES = \['EPERM', 'EBUSY', 'EACCES'\]/, '只重试这几类错误');
  assert.match(prepare, /await renameIntoPlace\(staging, target\)/, '换正式名走带重试的 helper');
  assert.match(prepare, /if \(attempt \+ 1 >= RENAME_ATTEMPTS\)/, '用满次数才放弃');
  assert.match(prepare, /await sleep\(RENAME_INTERVAL_MS\)/, '两次重试之间等一拍');
  const humanStart = prepare.indexOf('安装阿里云 CLI 失败');
  const human = prepare.slice(humanStart, prepare.indexOf('原始错误', humanStart));
  assert.ok(human.includes('插件工具目录写不进去'), '重试仍失败要给能照做的说明');
  assert.ok(human.includes('安全软件占用'), '把被安全软件占用的情况说清楚');
  assert.ok(human.includes('手动安装'), '给出手动安装这条退路');
  assert.match(prepare, /原始错误：\$\{String\(error && error\.message/, '保留原始错误便于取证');
});

test('授权页终端保留预取与授权记录，付款确认和完成页回读不被跳过', () => {
  const page = read('React', 'src', 'components', 'AISetupPage.tsx');
  const prepare = read('lib', 'agent', 'setup-prepare.js');
  const oauth = read('lib', 'agent', 'aliyun-oauth.js');
  // 预取日志：从下载到安装、镜像校验都要留痕，授权页才有「之前跑过什么」可看。
  assert.match(prepare, /logs: Array\.isArray\(saved\.logs\)/, '预取状态要带日志数组');
  assert.match(prepare, /系统镜像开始下载/, '要记开始下载');
  assert.match(prepare, /下载完毕，正在解压/, '要记下载完毕');
  assert.match(prepare, /阿里云 CLI 安装完毕/, '要记安装完毕');
  assert.match(prepare, /系统镜像校验通过/, '要记镜像校验通过');
  // 授权日志：拿到链接、等待、完成都要进同一份记录。
  assert.match(oauth, /logs: \[\]/, '授权状态要带日志数组');
  assert.match(oauth, /已获取授权链接，正在打开浏览器/, '要记拿到链接并打开');
  assert.match(oauth, /授权完成，凭证已交给阿里云 CLI 自动管理/, '要记授权完成');
  // 页面用终端框把两边日志按时间并起来显示。
  assert.match(page, /const authLogs = \[\.\.\.prepareLogs, \.\.\.\(oauth\?\.logs \|\| \[\]\)\]/, '合并预取与授权日志');
  assert.match(page, /title="准备与授权日志"/, '授权页有终端框');
  // 下单完成后订单号回写以付款页为准；旧编号 6 会让 orderId 永远空着。
  assert.match(page, /if \(orderId && stepRef\.current === 7\) patch\(\{ orderId \}\)/, '订单号回写认第 7 步');
  // 部署完成进完成页前先读回本机状态，避免完成页拿旧值闪「还没同步」。
  const doneAt = page.indexOf('第 8 步配置完成自动进第 9 步');
  const doneSeg = page.slice(doneAt, doneAt + 900);
  assert.match(doneSeg, /\/api\/relay\/agent\/setup-state/, '完成页前回读 setup 状态');
  assert.match(doneSeg, /serverIp: saved\.serverIp/, '把服务器地址一起带进完成页');
  // 权限没通过时给一句进去以后做什么，不只是一个控制台链接。
  assert.match(page, /const PERMISSION_GUIDES/, '权限失败要有操作说明');
  assert.match(page, /立即开通/, 'OSS 要写清立即开通');
});

test('权限自检加 CDT 公网流量开通，CDT 与 OSS 的开通示意图随包', () => {
  const perms = read('lib', 'agent', 'setup-permissions.js');
  // CDT 没进 CLI 产品表，走固定 endpoint + --force 的只读状态查询；返回 Enabled 才算开通。
  assert.match(perms, /id: 'cdt'/, '权限检查要有 CDT');
  assert.match(perms, /GetCdtInternetServiceStatus/, '查 CDT 公网流量开通状态');
  assert.match(perms, /cdt-disabled/, '没开通要回可识别的失败');
  assert.match(perms, /validate: \(stdout\)/, 'CDT 不能只看退出码，返回 Enabled=false 也要判失败');
  const page = read('React', 'src', 'components', 'AISetupPage.tsx');
  assert.match(page, /cdt: \{ href: 'https:\/\/cdt\.console\.aliyun\.com\/overview'/, 'CDT 给控制台入口');
  assert.match(page, /shotCdt/, 'CDT 引导图要接进页面');
  assert.match(page, /shotOss/, 'OSS 引导图要接进页面');
  // 根仓 docs 里的示意图只有私有仓检出才有；公开仓独立检出时跳过这条跨仓对账。
  const assets = path.join(ROOT, '..', 'docs', 'aliyun-setup-assets');
  if (fs.existsSync(assets)) {
    assert.ok(fs.existsSync(path.join(assets, '31-CDT升级状态.png')), 'CDT 示意图文件要随包');
    assert.ok(fs.existsSync(path.join(assets, '32-OSS立即开通.jpg')), 'OSS 示意图文件要随包');
  }
  const guide = read('config', 'agent-presets', 'standard', 'skills', 'dsh-mobile-kb', 'references', 'aliyun-cn-1g-frp-guide.md');
  assert.match(guide, /七个产品的只读权限自检/, '教程同步七项权限');
  // 2026-12-25 需求变更：旧断言钉着已下线的「升级状态」列与「一键升级」。新版控制台改走
  // 升级总览→升级为CDT→弹窗 5 项确定；配图暂不改，只更新文案断言，故图片名断言原样保留。
  assert.match(guide, /升级总览.*未升级至CDT产品.*升级为CDT/, '教程写清 CDT 新版升级入口');
  assert.match(guide, /账号级服务开通.*主账号本人操作/, '教程写清账号级开通需主账号本人');
  assert.doesNotMatch(guide, /升级状态.*一键升级/, '教程不许再写已下线的旧路径');
});

test('盯流程通知发不出去时自动重建一次会话再补发', () => {
  const page = read('React', 'src', 'components', 'AISetupPage.tsx');
  assert.match(page, /const autoRelaunched = useRef\(false\)/, '只自动救一次');
  const idx = page.indexOf('const recoverAiLink');
  const seg = page.slice(idx, idx + 900);
  assert.match(seg, /launchConversation\(true\)/, '自动重建会话');
  assert.match(seg, /manual: true/, '重建后补发通知');
});

test('文档：真实搭建的反馈不算连通性探测、六步与 step id 对齐、付款后自续跑', () => {
  const guide = read('config', 'agent-presets', 'standard', 'skills', 'dsh-mobile-kb', 'references', 'aliyun-cn-1g-frp-guide.md');
  assert.match(guide, /不是连通性测试或自动探测/, '讲清反馈契约');
  assert.match(guide, /## 脚本的六步（对应 action:complete 的 step id）/);
  assert.match(guide, /检测到付款后脚本自动继续往下跑/);
  assert.match(guide, /在有货可用区新建一个，不用你去控制台/);
});

test('续跑文案写清 POST 要带 Content-Type: application/json 与 body {}', () => {
  for (const file of ['setup-notify.js', 'setup-deploy.js']) {
    const lines = read('lib', 'agent', file).split('\n').filter((line) => line.includes('一键搭建流程有更新'));
    assert.ok(lines.length > 0, `${file} 要有续跑通知文案`);
    for (const line of lines) {
      assert.match(line, /Content-Type: application\/json/, `${file} 的通知要写清 JSON 头`);
      assert.match(line, /body \{\}/, `${file} 的通知要写清 body {}`);
    }
  }
  const page = read('React', 'src', 'components', 'AISetupPage.tsx');
  assert.doesNotMatch(page, /空 body POST/, '启动首句不再只说「空 body POST」');
  const guide = read('config', 'agent-presets', 'standard', 'skills', 'dsh-mobile-kb', 'references', 'aliyun-cn-1g-frp-guide.md');
  assert.doesNotMatch(guide, /空 body/, '教程不再只说「空 body」');
  assert.ok((guide.match(/Content-Type: application\/json/g) || []).length >= 3, '教程三处续跑都要写清 JSON 头');
});

test('AI 实时感知进度：页面推进主动报进度，盯流程会话收得到', () => {
  const page = read('React', 'src', 'components', 'AISetupPage.tsx');
  // 页面 step 往前推进时主动 POST 进度，只在本轮会话建好后、同一 step 只报一次。
  assert.match(page, /action: 'progress', step: state\.step/, '页面报进度');
  assert.match(page, /reportedStep\.current >= state\.step/, '同一步只报一次');
  assert.match(page, /sessionCreatedHere\.current[\s\S]{0,120}state\.sessionId/, '只在本轮会话报');
  assert.match(page, /进度是实时推给你的/, '首句告诉 AI 进度会推来');
  // 后端有 progress 分支，按 step 固定 requestId 去重，不写失败通道 notice。
  const deploy = read('lib', 'agent', 'setup-deploy.js');
  assert.match(deploy, /body\.action === 'progress'/, '后端认 progress');
  assert.match(deploy, /panel-setup-progress:/, '按 step 固定 id 去重');
  const idx = deploy.indexOf("body.action === 'progress'");
  const seg = deploy.slice(idx, idx + 700);
  assert.doesNotMatch(seg, /writeNotice|patch\(/, '进度不写失败通道');
  const guide = read('config', 'agent-presets', 'standard', 'skills', 'dsh-mobile-kb', 'references', 'aliyun-cn-1g-frp-guide.md');
  assert.match(guide, /进度更新：用户已走到第 N 步/, 'guide 说明进度推送');
});

test('同机 agent 模块用 require 加载，dev reload 能真正换掉而不是吃旧 ESM 缓存', () => {
  const mountAll = read('lib', 'agent', 'mount-all.js');
  // 根因：静态 import 的 ESM 子模块不进 require.cache，外壳 evictCommonJsTree 清不到，
  // 于是 reload 报成功、agent 口却还是旧实现。改成 createRequire 后子模块进 require.cache 可被清。
  assert.match(mountAll, /createRequire/, '用 createRequire 加载 agent 子模块');
  assert.match(mountAll, /require\('\.\/setup-billing\.js'\)/, '凭证校验模块走 require');
  assert.doesNotMatch(mountAll, /^import \{ registerAgentBillingRoutes \}/m, '不再静态 import 子模块');
});

test('陈旧的 done（本轮无任何云侧产物）要清掉，付款页生成订单才不会看似没反应', () => {
  const source = read('lib', 'agent', 'setup-deploy.js');
  assert.match(source, /function isStaleDone/, '要有陈旧 done 判据');
  assert.match(source, /!setup\.instanceId && !setup\.serverIp && !setup\.orderId/, '三样本轮产物都没有才算陈旧');
  assert.match(source, /function resetStaleDeploy/, '要有清陈旧状态的函数');
  // 下单和自动续跑两个入口都要在开头处理陈旧 done。
  const orderIdx = source.indexOf('async function driveToOrder');
  const orderBody = source.slice(orderIdx, orderIdx + 300);
  assert.match(orderBody, /if \(isStaleDone\(start\)\) start = resetStaleDeploy\(\)/, '下单入口要清陈旧 done');
  const driveIdx = source.indexOf('async function driveToCompletion');
  const driveBody = source.slice(driveIdx, driveIdx + 300);
  assert.match(driveBody, /if \(isStaleDone\(start\)\) start = resetStaleDeploy\(\)/, '续跑入口要清陈旧 done');
});

test('前端下单前先清陈旧 done：部署说完成但本轮无产物就 reset 再下单', () => {
  const page = read('React', 'src', 'components', 'AISetupPage.tsx');
  const idx = page.indexOf('const startOrder');
  const body = page.slice(idx, idx + 1400);
  // 下单前读部署状态 + 真实 setup 状态（云侧字段页面自己不写，必须读后端）。
  assert.ok(body.includes("apiGet<{ ok: boolean; state?: { status?: string } }>('/api/relay/agent/setup-deploy'"), '读部署状态');
  assert.ok(body.includes("instanceId?: string"), '读真实 setup 状态（云侧字段）');
  // 判据：done 且 instanceId/serverIp/orderId 全空。
  assert.match(body, /status === 'done'/, '看 done');
  assert.match(body, /!s\.instanceId && !s\.serverIp && !s\.orderId/, '三样本轮产物都没有');
  // 命中就先 reset，再走原来的 order。
  assert.match(body, /if \(stale\) \{/, '命中陈旧');
  assert.match(body, /action: 'reset'/, '先 reset');
  const orderAt = body.indexOf("action: 'order'");
  const resetAt = body.indexOf("action: 'reset'");
  assert.ok(resetAt >= 0 && resetAt < orderAt, 'reset 必须在 order 之前');
});

test('付款页部署停在 idle 但实例没建时自动续推下单，不让日志停住订单空着', () => {
  const page = read('React', 'src', 'components', 'AISetupPage.tsx');
  assert.ok(page.includes('lastAutoOrderKick'), '要有自愈防抖标记');
  // 需求变更（7349）：用户主动点「放弃购买」后不再自愈下单，故判据多两条放弃标记；其余自愈条件不动。
  const idx = page.indexOf('// 自愈：付款页包年包月');
  const seg = page.slice(idx, idx + 800);
  assert.match(seg, /state\.step === 7 && state\.billing === 'five-years' && status === 'idle'/, '付款页包年包月且 idle');
  assert.match(seg, /s\.id === 'instance' && s\.status === 'done'/, '实例还没建才续推');
  assert.match(seg, /!reply\.state\.error && !reply\.state\.notice/, '无报错才续推');
  assert.match(seg, /!orderRequested\.current/, '不在下单进行中');
  assert.match(seg, /!abandonedRef\.current && !reply\.state\.abandoned/, '放弃购买后不自愈下单');
  assert.match(seg, /Date\.now\(\) - lastAutoOrderKick\.current > 10_000/, '10 秒防抖');
  assert.match(seg, /void startOrder\(true\)/, '续推下单（自动入口）');
});

test('付款页放弃购买：入口停自动下单、后端取消未付订单并清本轮临时资源，页面给重新下单', () => {
  // 需求变更（用户拍板）：弃购改单数 DeleteImage 并补关联快照与范围回收，旧的多数接口断言随之更新，非放宽实现。
  const page = read('React', 'src', 'components', 'AISetupPage.tsx');
  assert.match(page, /action: 'abandon'/, '放弃购买要打后端专用口');
  assert.match(page, /abandonedRef\.current = true\s*\n\s*setAbandoned\(true\)/, '点了先本地停手，别等请求回来再自动下单');
  assert.match(page, /onClick=\{retryOrder\} disabled=\{orderRunning\}>重新下单</, '放弃后可用重新下单恢复');
  const startOrder = page.slice(page.indexOf('const startOrder'), page.indexOf('const retryOrder'));
  assert.match(startOrder, /explicit: !auto/, '用户主动下单才允许解除放弃标记');
  const source = read('lib', 'agent', 'setup-deploy.js');
  const abandon = source.slice(source.indexOf('async function abandonSetup'), source.indexOf('async function runNext'));
  assert.match(abandon, /stopPaymentWatch\(\)/, '先停付款检测');
  assert.match(abandon, /bssopenapi', 'CancelOrder'/, '取消未支付订单');
  assert.match(abandon, /ecs', 'DeleteImage'/, '删除本轮导入镜像（单数接口）');
  assert.match(abandon, /ecs', 'DescribeSnapshots'/, '按本轮 imageId 查关联快照');
  assert.match(abandon, /ecs', 'DeleteSnapshot'/, '逐条删关联快照');
  assert.match(abandon, /cleanupImageBucket\(\)/, '清理临时 OSS 桶与分片');
  assert.match(abandon, /ecs', 'DeleteKeyPairs'/, '删除本轮密钥对');
  assert.match(abandon, /ecs', 'DeleteSecurityGroup'/, '删除本轮安全组');
  const vpcOrder = /if \(setup\.createdVSwitchId\) \{[\s\S]*?await run\(\['vpc', 'DeleteVSwitch'[\s\S]*?if \(setup\.createdVpcId\) \{[\s\S]*?await deleteCreatedVpc\(resourceRegion, setup\.createdVpcId\)/;
  assert.match(abandon, vpcOrder, '先删自建交换机再删自建 VPC');
  assert.match(abandon, /vpc', 'DeleteVpc'/, 'VPC 删除走对应接口');
  assert.match(abandon, /if \(setup\.createdVSwitchId\)/, '只删本流程新建的交换机');
  assert.match(abandon, /if \(setup\.createdVpcId\)/, '只删本流程新建的 VPC');
  assert.match(abandon, /DependencyViolation\\\.VSwitch/, '删 VPC 时对交换机依赖有界重试');
  assert.match(abandon, /cleanupPending = pendingList/, '失败项（含资源 ID）落盘待补清');
  assert.match(abandon, /patch\(reset, \{ abandoned: true, notice \}\)/, '清本机状态并打放弃标记');
  const drive = source.slice(source.indexOf('async function driveToOrder'), source.indexOf('async function resumeAfterPayment'));
  assert.match(drive, /if \(!explicit\) return \{ \.\.\.start, notice: '已放弃购买/, '自动下单被放弃标记挡住');
  assert.match(drive, /delete setup\.abandoned/, '用户点重新下单才解除标记');
  const mutated = abandon.replaceAll("'CancelOrder'", "'NoSuchOrder'");
  assert.doesNotMatch(mutated, /bssopenapi', 'CancelOrder'/, '变异证明：取消订单被换掉时守卫转红');
  // 变异证明：DeleteImage 退回复数、删掉快照路径、删掉自建网络顺序/标志、删掉失败重试记录均转红。
  assert.doesNotMatch(abandon.replaceAll("'DeleteImage'", "'DeleteImages'"), /ecs', 'DeleteImage'/, '变异证明：复数旧接口转红');
  assert.doesNotMatch(abandon.replace(/ecs', 'DeleteSnapshot'/g, "ecs', 'NoSuchSnapshot'"), /ecs', 'DeleteSnapshot'/, '变异证明：删快照路径转红');
  assert.doesNotMatch(abandon.replace(/if \(setup\.createdVSwitchId\) \{[\s\S]*?\n  \}/, ''),
    vpcOrder, '变异证明：删 vSwitch→Vpc 顺序转红');
  assert.doesNotMatch(abandon.replace('if (setup.createdVSwitchId)', 'if (false)').replace('if (setup.createdVpcId)', 'if (false)'),
    /if \(setup\.createdVSwitchId\)/, '变异证明：仅自建标志被删转红');
  assert.doesNotMatch(abandon.replace('abandonedSetup.cleanupPending = pendingList', 'void pendingList'),
    /cleanupPending = pendingList/, '变异证明：失败重试记录被删转红');
});

test('主账号授权的版本门槛与 RAM 应用前置：准备口与授权口同一门槛，文档无旧截图残留', () => {
  const prepare = read('lib', 'agent', 'setup-prepare.js');
  const cliWorksIdx = prepare.indexOf('function cliWorks');
  const cliWorksBody = prepare.slice(cliWorksIdx, prepare.indexOf('\n}', cliWorksIdx));
  assert.match(cliWorksBody, /versionAtLeast\(String\(stdout \|\| stderr \|\| ''\), MIN_VERSION\)/, 'cliWorks 要用同一版本门槛判定，低版本继续下载升级');
  assert.doesNotMatch(cliWorksBody, /resolve\(true\)/, '不能退化成「能跑就 ready」');
  assert.match(prepare, /MIN_VERSION/, '门槛从授权口导入，不另写一份');
  const oauth = read('lib', 'agent', 'aliyun-oauth.js');
  assert.match(oauth, /staleIfNeeded/, 'GET 口认领陈旧态，避免前端恢复 awaiting 后卡死');
  assert.match(oauth, /generation/, '状态带代次，旧进程回调不覆盖新一轮');
  // 没有图形浏览器的宿主（反馈 5537）会显式传 --no-browser 让用户把回调贴回来；
  // 默认那条路（页面点开始授权）仍然只是打开浏览器登录同意，不能无条件带上这个参数。
  assert.match(oauth, /if \(noBrowser\) args\.push\('--no-browser'\)/, '默认浏览器模式不带 --no-browser，只有无浏览器宿主才带');
  assert.match(oauth, /Default Region Id/i, 'stdin 按 CLI 提示分阶段喂，地域等提示出现才喂');
  assert.match(oauth, /Default Language/i, '语言等提示出现才喂');
  const page = read('React', 'src', 'components', 'AISetupPage.tsx');
  assert.match(page, /登录并点同意/, '页面只引导登录点同意');
  assert.doesNotMatch(page, /贴到下面提交|提交授权结果/, '不让用户复制粘贴回调链接');
  assert.match(page, /未被授权/, '页面给 RAM OAuth 应用未安装的前置提示');
  const guide = read('config', 'agent-presets', 'standard', 'skills', 'dsh-mobile-kb', 'references', 'aliyun-cn-1g-frp-guide.md');
  assert.doesNotMatch(guide, /第 11 张图/, 'RAM 截图流程已删，教程不能再说第 11 张图');
  assert.match(guide, /未被授权/, '教程也要给 RAM 应用前置指引');
});

test('本机部署状态被清理后不再自动开跑，点「继续配置」才重新开始', () => {
  const page = read('React', 'src', 'components', 'AISetupPage.tsx');
  // 判据：轮询见过非空态之后又读到干净空态（idle、无 error/notice、步骤全 pending、代次 0）。
  const readIdx = page.indexOf('const fetchState');
  const fetch = page.slice(readIdx, readIdx + 1600);
  assert.match(fetch, /const empty = status === 'idle' && !reply\.state\.error && !reply\.state\.notice/, '干净空态要无报错');
  assert.match(fetch, /\(Number\(reply\.state\.generation\) \|\| 0\) === 0/, '代次 0 才算没跑过');
  assert.match(fetch, /steps\.every\(\(step\) => step\.status === 'pending'\)/, '干净空态要求步骤全 pending');
  assert.match(fetch, /if \(deploySeenLiveRef\.current\) deployCleanedRef\.current = true/, '见过非空态才算被清理');
  assert.match(fetch, /deployCleanedRef\.current = false/, '收到非空态要复位');
  // 自动开跑分支必须先看清理标记，否则删掉的文件会被页面的自动 POST 写回来。
  const autoIdx = page.indexOf('// 进第 8 步就自动开跑');
  assert.ok(autoIdx > 0, '自动开跑入口还在');
  const auto = page.slice(autoIdx, autoIdx + 500);
  assert.match(auto, /if \(deployCleanedRef\.current\) return/, '本机状态被清理后不许自动开跑');
  // 「重新走一遍」复位标记，重新开始仍按设计自动跑。
  const restartIdx = page.indexOf('const restart = async');
  const restart = page.slice(restartIdx, restartIdx + 1600);
  assert.match(restart, /deploySeenLiveRef\.current = false/, '重新走一遍复位「见过非空态」');
  assert.match(restart, /deployCleanedRef\.current = false/, '重新走一遍复位清理标记');
  // 停下来要给用户一句能照着做的说明。
  assert.match(page, /本机状态已被清理，点「继续配置」才会重新开始。/);
});

/** 路由测试专用：编译独立模块；续跑入口只走到陈旧 done 清态，不碰 CLI / 云资源。 */
function loadDeployForRoute() {
  const filename = path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy.js');
  const mod = new Module(filename, module);
  mod.filename = filename;
  mod.paths = Module._nodeModulePaths(path.dirname(filename));
  mod._compile(fs.readFileSync(filename, 'utf8'), filename);
  return mod.exports;
}

function writeStaleDoneState() {
  fs.writeFileSync(DEPLOY_FILE, JSON.stringify({
    status: 'done', step: 8,
    steps: STEP_IDS.map((id) => ({ id, label: id, status: 'done' })),
    error: '', notice: '', updatedAt: 1, generation: 7,
  }));
  fs.writeFileSync(path.join(HOME, 'mobile-setup-state.json'), JSON.stringify({ step: 0 }));
}

function routeRequest(raw) {
  const req = new EventEmitter();
  req.method = 'POST';
  process.nextTick(() => {
    req.emit('data', Buffer.from(raw));
    req.emit('end');
  });
  return req;
}

function routeResponse() {
  return {
    status: 0,
    payload: null,
    writeHead(status) { this.status = status; },
    end(raw) { this.payload = JSON.parse(String(raw)); },
  };
}

function mountDeployForRoute(mod) {
  let handler = null;
  const sent = [];
  mod.registerAgentDeployRoutes({
    registerRoute: (entry) => { handler = entry.handler; },
    localOnly: (_methods, fn) => fn,
    readJson: async () => { throw new Error('路由不该再读已解开的请求体'); },
    sendJson: (_res, status, payload) => { sent.push({ status, payload }); },
    ctx: {},
  });
  return { handler, sent };
}

test('部署口：请求体语法错回 400，不触发 driveToCompletion', async () => {
  writeStaleDoneState();
  const before = fs.readFileSync(DEPLOY_FILE, 'utf8');
  const { handler, sent } = mountDeployForRoute(loadDeployForRoute());

  await handler(routeRequest('{"action" "order"}'), routeResponse());

  assert.equal(sent.length, 1);
  assert.equal(sent[0].status, 400);
  assert.equal(sent[0].payload.ok, false);
  assert.match(sent[0].payload.error.message, /合法 JSON/);
  assert.equal(fs.readFileSync(DEPLOY_FILE, 'utf8'), before, '语法错不能把 done 重置成 idle');
});

test('部署口：信封守卫解出的 rawBody 语法错同样回 400', async () => {
  writeStaleDoneState();
  const before = fs.readFileSync(DEPLOY_FILE, 'utf8');
  const { handler, sent } = mountDeployForRoute(loadDeployForRoute());

  await handler({ method: 'POST', rawBody: Buffer.from('{"action" cancel}') }, routeResponse());

  assert.equal(sent[0].status, 400);
  assert.equal(sent[0].payload.ok, false);
  assert.equal(fs.readFileSync(DEPLOY_FILE, 'utf8'), before, 'rawBody 语法错也不能触发续跑');
});

test('部署口：合法空对象与空体仍走 driveToCompletion', async () => {
  for (const raw of ['{}', '']) {
    writeStaleDoneState();
    const { handler, sent } = mountDeployForRoute(loadDeployForRoute());
    await handler(routeRequest(raw), routeResponse());
    assert.equal(sent.length, 1);
    assert.equal(sent[0].status, 200, `请求体 ${JSON.stringify(raw)} 应走续跑`);
    assert.equal(sent[0].payload.ok, true);
    assert.equal(sent[0].payload.state.status, 'idle', '陈旧 done 应被清成新一轮 idle');
    assert.match(sent[0].payload.state.notice, /页面还没走到付款这一步/, '续跑返回的页面门槛提示');
  }
});

test('部署口：协议 v2 已解开的 req.body 对象照旧生效，不再读流', async () => {
  writeStaleDoneState();
  const { handler, sent } = mountDeployForRoute(loadDeployForRoute());

  await handler({ method: 'POST', body: { action: 'reset' } }, routeResponse());

  assert.equal(sent.length, 1);
  assert.equal(sent[0].status, 200);
  assert.equal(sent[0].payload.ok, true);
  assert.equal(sent[0].payload.state.status, 'idle');
  assert.ok(sent[0].payload.state.generation > 7, 'req.body 的 reset 必须真生效');
});

test('部署口：放弃购买清本机状态并打标记，非显式自动下单不再重建订单', async () => {
  // 这里不预置 awaiting-payment：注册路由会起付款定时器去查云端，测试环境没有 aliyun CLI。
  writeDeploy({ status: 'idle', generation: 7 });
  fs.writeFileSync(path.join(HOME, 'mobile-setup-state.json'), JSON.stringify({ step: 7, billing: 'five-years' }));
  const { handler, sent } = mountDeployForRoute(loadDeployForRoute());

  await handler({ method: 'POST', body: { action: 'abandon' } }, routeResponse());

  assert.equal(sent.length, 1);
  assert.equal(sent[0].status, 200);
  assert.equal(sent[0].payload.ok, true);
  assert.equal(sent[0].payload.state.abandoned, true, '放弃标记要落盘，刷新后也不会自动下单');
  assert.match(sent[0].payload.state.notice, /已放弃购买/, '给用户一句明确结果');
  assert.equal(sent[0].payload.state.status, 'idle');
  assert.ok(sent[0].payload.state.generation > 7, '代次抬高，挡住在飞的下单回调');

  await handler({ method: 'POST', body: { action: 'order' } }, routeResponse());
  assert.equal(sent.length, 2);
  assert.equal(sent[1].status, 200);
  assert.match(sent[1].payload.state.notice, /已放弃购买，自动下单已停止/, '自动 order 不能再下单');
});

test('CDT 未开通只提醒、不挡下一步；其他权限项未通过仍拦住', async () => {
  const gatePath = path.join(ROOT, 'React', 'src', 'lib', 'setup-permissions.ts');
  const gate = await import(pathToFileURL(gatePath).href);
  const ok = (id) => ({ id, label: id, ok: true, detail: '' });
  const fail = (id, code) => ({ id, label: id, ok: false, code, detail: '' });

  assert.equal(gate.permissionChecksPass([ok('ecs'), ok('vpc')]), true, '全绿放行');
  assert.equal(gate.permissionChecksPass([ok('ecs'), fail('cdt', 'cdt-disabled')]), true,
    '只有 CDT 没通过时下一步必须可点');
  assert.equal(gate.cdtPending([ok('ecs'), fail('cdt', 'cdt-disabled')]), true,
    'CDT 没通过仍要在页面上留提醒');
  assert.equal(gate.permissionChecksPass([ok('cdt'), fail('oss', 'oss-disabled')]), false,
    'OSS 没通过仍要拦');
  assert.equal(gate.permissionChecksPass([fail('cdt', 'cdt-disabled'), fail('ecs', 'denied')]), false,
    'CDT 之外任何一项没通过都不能放行');
  assert.equal(gate.permissionChecksPass([]), false, '还没拿到检查结果时不能放行');

  // 变异证明：把门槛退回旧的 `every(check.ok)`，CDT-only 那条立刻红。
  const source = fs.readFileSync(gatePath, 'utf8');
  const oldGate = source
    .replace("const blocking = checks.filter((check) => check.code !== 'cdt-disabled');", 'const blocking = checks;');
  assert.notEqual(oldGate, source, '变异必须真的改到判据');
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cdt-gate-'));
  try {
    const mutated = path.join(tempDir, 'setup-permissions.ts');
    fs.writeFileSync(mutated, oldGate);
    const old = await import(pathToFileURL(mutated).href);
    assert.equal(old.permissionChecksPass([ok('ecs'), fail('cdt', 'cdt-disabled')]), false,
      '退回旧行为后 CDT-only 必须重新拦住');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test.after(() => {
  fs.rmSync(HOME, { recursive: true, force: true });
});

test('弃购行为回归：单数 DeleteImage + 关联快照 + 仅自建网络按序回收，失败项落 cleanupPending 且再次放弃只重试失败项', async (t) => {
  // 假 aliyun 顶掉真 CLI（同 setup-abandoned-resume.test.cjs）：只回本轮 imageId 的 SnapshotForImage-* 快照。
  const prevPath = process.env.PATH;
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-abandon-cli-'));
  const calls = path.join(HOME, 'abandon-calls.log');
  const failSnapshot = path.join(HOME, 'abandon-fail-snapshot');
  const vpcRetryMarker = path.join(HOME, 'abandon-vpc-retry');
  for (const file of [failSnapshot, vpcRetryMarker, calls]) fs.rmSync(file, { force: true });
  const fakeCli = [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> "${calls}"`,
    'case "$1 $2" in',
    '  "ecs DescribeSnapshots")',
    "    printf '{\"Snapshots\":{\"Snapshot\":[{\"SnapshotId\":\"s-own-1\",\"SnapshotName\":\"SnapshotForImage-m-1\"},{\"SnapshotId\":\"s-other\",\"SnapshotName\":\"SnapshotForImage-m-other\"}]}}'",
    '    ;;',
    '  "ecs DeleteSnapshot")',
    `    if [ -f "${failSnapshot}" ]; then printf 'InternalError: snapshot busy' >&2; exit 1; fi`,
    "    printf '{}'",
    '    ;;',
    '  "vpc DeleteVpc")',
    `    if [ ! -f "${vpcRetryMarker}" ]; then touch "${vpcRetryMarker}"; printf 'DependencyViolation.VSwitch: vsw-own-1' >&2; exit 1; fi`,
    "    printf '{}'",
    '    ;;',
    '  *)',
    "    printf '{}'",
    '    ;;',
    'esac',
    '',
  ].join('\n');
  const cli = path.join(bin, 'aliyun');
  fs.writeFileSync(cli, fakeCli);
  fs.chmodSync(cli, 0o755);
  process.env.PATH = `${bin}${path.delimiter}${prevPath || ''}`;
  t.after(() => {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    fs.rmSync(bin, { recursive: true, force: true });
  });
  const setupFile = path.join(HOME, 'mobile-setup-state.json');
  const seedSetup = () => fs.writeFileSync(setupFile, JSON.stringify({
    step: 7, region: 'cn-chengdu', deployRegion: 'cn-chengdu',
    imageId: 'm-1', createdVpcId: 'vpc-own-1', createdVSwitchId: 'vsw-own-1',
    vpcId: 'vpc-own-1', vSwitchId: 'vsw-own-1',
    securityGroupId: 'sg-1', keyPairName: 'kp-1',
  }));
  const callLines = () => fs.readFileSync(calls, 'utf8').trim().split('\n').map((line) => line.split(' --profile')[0]);
  const mod = await import('../lib/agent/setup-deploy.js');

  // 场景一：全成功，断言调用序与 DependencyViolation.VSwitch 有界重试。
  seedSetup();
  writeDeploy({ status: 'idle', generation: 7 });
  await mod.abandonSetup();
  const lines = callLines();
  const at = (prefix) => lines.findIndex((line) => line.startsWith(prefix));
  assert.ok(at('ecs DeleteImage') >= 0, '调用单数 DeleteImage');
  assert.ok(!lines.some((line) => line.startsWith('ecs DeleteImages')), '不再调复数接口');
  assert.ok(at('ecs DescribeSnapshots') > at('ecs DeleteImage'), '删镜像后查关联快照');
  assert.ok(at('ecs DeleteSnapshot --RegionId cn-chengdu --SnapshotId s-own-1') > at('ecs DescribeSnapshots'), '逐条删本轮快照');
  assert.ok(!lines.some((line) => line.includes('s-other')), '别轮镜像的快照不删');
  assert.ok(at('vpc DeleteVSwitch') > at('ecs DeleteSecurityGroup'), '最后回收本轮新建网络');
  assert.ok(at('vpc DeleteVSwitch') < at('vpc DeleteVpc'), '先删交换机再删 VPC');
  assert.equal(lines.filter((line) => line.startsWith('vpc DeleteVpc')).length, 2, 'DependencyViolation.VSwitch 有界重试一次');
  assert.equal(JSON.parse(fs.readFileSync(setupFile, 'utf8')).cleanupPending, undefined, '全清干净不留待办');

  // 场景二：单项快照删除失败，落 cleanupPending 与 abandoned:true；再次放弃只重试失败项。
  for (const file of [vpcRetryMarker, calls]) fs.rmSync(file, { force: true });
  fs.writeFileSync(failSnapshot, '1');
  seedSetup();
  writeDeploy({ status: 'idle', generation: 7 });
  const failed = await mod.abandonSetup();
  const saved = JSON.parse(fs.readFileSync(setupFile, 'utf8'));
  assert.equal(saved.abandoned, true);
  assert.equal(saved.cleanupPending.length, 1);
  assert.deepEqual(
    { api: saved.cleanupPending[0].api, region: saved.cleanupPending[0].region, id: saved.cleanupPending[0].id },
    { api: 'ecs DeleteSnapshot', region: 'cn-chengdu', id: 's-own-1' },
    '失败项带资源 ID 持久化，不清空',
  );
  assert.ok(saved.cleanupPending[0].error && saved.cleanupPending[0].label && saved.cleanupPending[0].at);
  assert.match(failed.notice, /s-own-1/, 'notice 列待补清条目');
  for (const file of [failSnapshot, calls]) fs.rmSync(file, { force: true });
  const retried = await mod.abandonSetup();
  const retryLines = callLines();
  assert.ok(retryLines.some((line) => line === 'ecs DeleteSnapshot --RegionId cn-chengdu --SnapshotId s-own-1'), '再次放弃重试失败项');
  for (const prefix of ['ecs DeleteImage', 'ecs DescribeSnapshots', 'vpc DeleteVSwitch', 'vpc DeleteVpc', 'ecs DeleteSecurityGroup']) {
    assert.ok(!retryLines.some((line) => line.startsWith(prefix)), `已成功项 ${prefix} 不再重跑`);
  }
  assert.equal(JSON.parse(fs.readFileSync(setupFile, 'utf8')).cleanupPending, undefined, '补清成功后清空待办');
  assert.equal(retried.abandoned, true);
});

test('弃购补清回归：DescribeSnapshots 失败一次真落 cleanupPending，再次 action:"abandon" 补清成功（含前缀边界、TotalCount 与变异证明）', async (t) => {
  const prevPath = process.env.PATH;
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-abandon-list-cli-'));
  const calls = path.join(HOME, 'abandon-list-calls.log');
  const failDescribe = path.join(HOME, 'abandon-fail-describe');
  const bigDescribe = path.join(HOME, 'abandon-big-describe');
  for (const file of [calls, failDescribe, bigDescribe]) fs.rmSync(file, { force: true });
  const fakeCli = [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> "${calls}"`,
    'case "$1 $2" in',
    '  "ecs DescribeSnapshots")',
    `    if [ -f "${failDescribe}" ]; then rm -f "${failDescribe}"; printf 'InternalError: snapshot query busy' >&2; exit 1; fi`,
    `    if [ -f "${bigDescribe}" ]; then printf '{"TotalCount":1001,"Snapshots":{"Snapshot":[]}}'; exit 0; fi`,
    "    printf '{\"TotalCount\":2,\"Snapshots\":{\"Snapshot\":[{\"SnapshotId\":\"s-own-1\",\"SnapshotName\":\"SnapshotForImage-m-1\"},{\"SnapshotId\":\"s-prefix-trap\",\"SnapshotName\":\"SnapshotForImage-m-10\"}]}}'",
    '    ;;',
    '  "ecs DeleteSnapshot")',
    "    printf '{}'",
    '    ;;',
    '  *)',
    "    printf '{}'",
    '    ;;',
    'esac',
    '',
  ].join('\n');
  const cli = path.join(bin, 'aliyun');
  fs.writeFileSync(cli, fakeCli);
  fs.chmodSync(cli, 0o755);
  process.env.PATH = `${bin}${path.delimiter}${prevPath || ''}`;
  t.after(() => {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    fs.rmSync(bin, { recursive: true, force: true });
  });
  const setupFile = path.join(HOME, 'mobile-setup-state.json');
  const seedPending = () => fs.writeFileSync(setupFile, JSON.stringify({
    step: 7, region: 'cn-chengdu', deployRegion: 'cn-chengdu', abandoned: true,
    cleanupPending: [{
      label: '查询导入镜像关联快照', api: 'ecs DescribeSnapshots',
      region: 'cn-chengdu', id: 'm-1', error: 'InternalError: snapshot query busy', at: 1,
    }],
  }));
  const callLines = () => fs.readFileSync(calls, 'utf8').trim().split('\n').map((line) => line.split(' --profile')[0]);
  const mod = await import('../lib/agent/setup-deploy.js');
  const { handler } = mountDeployForRoute(mod);
  const abandon = async () => {
    await handler({ method: 'POST', body: { action: 'abandon' } }, routeResponse());
  };

  // 场景一：补清时 DescribeSnapshots 失败一次，内层 clean 写入的 pending 不能被外层 pending.delete 抹掉。
  fs.writeFileSync(failDescribe, '1');
  seedPending();
  writeDeploy({ status: 'idle', generation: 7 });
  await abandon();
  const failed = JSON.parse(fs.readFileSync(setupFile, 'utf8'));
  assert.equal(failed.abandoned, true);
  assert.equal(failed.cleanupPending.length, 1, '查询失败必须真落盘，不许被外层抹成已清理');
  assert.deepEqual(
    { api: failed.cleanupPending[0].api, region: failed.cleanupPending[0].region, id: failed.cleanupPending[0].id },
    { api: 'ecs DescribeSnapshots', region: 'cn-chengdu', id: 'm-1' },
    '失败项保留同一 key 与资源 ID',
  );
  assert.match(failed.cleanupPending[0].error, /snapshot query busy/, '真实 CLI 错误留在 pending');
  assert.ok(failed.cleanupPending[0].at > 1, '失败时间被刷新');

  // 场景二：再次 action:'abandon' 补清成功；只删本轮精确匹配的快照，不误伤 m-10 前缀同族。
  fs.rmSync(calls, { force: true });
  await abandon();
  const lines = callLines();
  assert.ok(lines.some((line) => line === 'ecs DeleteSnapshot --RegionId cn-chengdu --SnapshotId s-own-1'), '补清删掉本轮关联快照');
  assert.ok(!lines.some((line) => line.includes('s-prefix-trap')), 'SnapshotForImage-m-10 不能被 m-1 前缀误删');
  assert.equal(JSON.parse(fs.readFileSync(setupFile, 'utf8')).cleanupPending, undefined, '补清成功后清空待办');

  // 场景三：TotalCount 超过 10 页可查上限时不能静默漏查，落 pending 待补清。
  fs.writeFileSync(bigDescribe, '1');
  seedPending();
  await abandon();
  const overflow = JSON.parse(fs.readFileSync(setupFile, 'utf8'));
  assert.equal(overflow.cleanupPending.length, 1, '分页超限必须留待办');
  assert.match(overflow.cleanupPending[0].error, /TotalCount|超过 10 页/, '写清分页超限原因');
  fs.rmSync(bigDescribe, { force: true });

  // 变异证明：把「查询失败抛给外层 clean」改回旧行为（吞错直接 return），
  // 同一条重试会重新抹掉刚写回 pending 的 DescribeSnapshots 失败。
  const filename = path.join(__dirname, '..', 'lib', 'agent', 'setup-deploy.js');
  const source = fs.readFileSync(filename, 'utf8');
  const needle = '        if (listError) throw listError;\n';
  assert.ok(source.includes(needle), '变异点必须存在');
  const mutated = new Module(filename, module);
  mutated.filename = filename;
  mutated.paths = Module._nodeModulePaths(path.dirname(filename));
  mutated._compile(source.replace(needle, '        void listError;\n'), filename);
  seedPending();
  fs.writeFileSync(failDescribe, '1');
  writeDeploy({ status: 'idle', generation: 7 });
  await mutated.exports.abandonSetup();
  assert.equal(JSON.parse(fs.readFileSync(setupFile, 'utf8')).cleanupPending, undefined,
    '退回旧吞错行为后失败被抹掉，新回归必然转红');
});
