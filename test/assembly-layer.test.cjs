// 本次改动：装配层解构名必须真被目标模块导出——语音流断开错名解构（反馈 5723:17256）钉在装配守卫里。
// 装配层边界：实现不许搬回 apply()，行数上限只作兜底（2026-11-23 随 FRP 独立线路抬到 496）。
// 公用中转正式退役：配置写入点的三连调用撤掉，行数上限按 impl.js 实际收口。
'use strict';

/**
 * 守卫：装配层的边界与隧道连通后的协作接线。
 *
 * 装配层一度是 845 行的单函数——两套路由基建、sidecar 生命周期、镜像推送调度器、状态视图
 * 全挤在里面。这类拆分最常见的失败方式不是「抽错了」，而是后来有人嫌绕，又把实现搬回
 * `apply()`。
 *
 * 这里钉的是「哪些实现不许回到装配层」，不是「装配层恰好多长」——行数上限只作为兜底，
 * 真正的判据是具体函数与定时器。装配层是 `lib/impl.js`。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const LIB = path.join(__dirname, '..', 'lib');
const INDEX = path.join(LIB, 'impl.js');
const LIFECYCLE = path.join(LIB, 'sidecar-lifecycle.cjs');
const PUSHER = path.join(LIB, 'mirror', 'pusher.cjs');

const read = (file) => fs.readFileSync(file, 'utf8');
/**
 * 代码行数：剥掉注释与空行。所有规模上限都只数这个数 —— 注释与空行不该挤掉实现的空间，
 * 而按纸面行数算会逼着人删注释来腾地方（与 app 侧 `scripts/lib/source.js` 的 `codeLines`
 * 同一个口径）。
 */
const codeLineCount = (text) =>
  text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
    .split('\n').filter((line) => line.trim().length > 0).length;
const lineCount = (file) => codeLineCount(read(file));

/** 已经搬走的实现：名字 → 现在的住处（只用于报错信息说清该去哪）。 */
const EXTRACTED = [
  ['pushMirrorPayload', PUSHER],
  ['buildSessionData', PUSHER],
  ['pushSessionNow', PUSHER],
  ['processBgQueue', PUSHER],
  ['recordMirrorPush', PUSHER],
  ['pushSessionImmediately', PUSHER],
  ['purgePluginLibCache', LIFECYCLE],
  ['restartSidecar', LIFECYCLE],
  ['applySidecarConfig', LIFECYCLE],
  ['markSidecarDown', LIFECYCLE],
];

test('装配层回到一个可读的行数区间（兜底判据）', () => {
  const lines = lineCount(INDEX);
  // 行数只是兜底：真正的判据是下面那几条「具体函数 / 定时器不许回到装配层」。这个上限只随
  // 装配层里多出来的**声明**（取值器转交、schema 一项、config 字段、二维码候选）与必要注释
  // 往上抬，实现一行都没有搬回来。2026-10-30 +13：inject 只留 webServer、每块装配各自兜住
  // （`mount` / `mountRoute` 的声明与说明），没有一行实现搬回来。2026-11-01 +7：手填的 IPv6
  // 直连地址 —— schema 一项、configOf 一行、二维码与移动端候选各一行（多出来的那行是注释），
  // 候选的合并逻辑在 `relay/lan-network.cjs` 的 `withManualIpv6Candidate`，没有搬回装配层。
  // 2026-11-04 +4：终端 / CLI 与「操作手机」各两行（一个 require、一个把服务交给路由表），
  // 实现分别在 `mobile/services.js` 与 `mobile/phone/`，没有一行搬回装配层。
  // 2026-11-06 +3：直连隧道的两个依赖转交（status 视图一格、移动端路由一格与注释），实现在
  // `lib/tailcat/`。
  // 2026-11-06 +8：直连隧道的挂载（一个 require、一次 `mountTailcat`、依赖表一行与注释）；
  // 入口、助手会话与启停都在 `lib/tailcat/`（`wiring.cjs` 只做挂载），没有一行搬回装配层。
  // 2026-11-07 +6：点对点隧道的挂载（一个 require、一次 `mountP2P`、两个依赖表转交与注释）；
  // 会话、命令与启停都在 `lib/p2p/`（`wiring.cjs` 只做挂载），没有一行搬回装配层。
  // 2026-11-07 +2：会合那一步要把 `p2p` 门面交给移动端路由表（一行转交、一行注释）——
  // 手机要把它自己的打洞候选报上来换电脑的地址，没有这一发两端连不上。实现在
  // `lib/p2p/rendezvous.cjs`，装配层只是把它挂上去。
  // 2026-11-08 +11：中转地址从单值扩成列表（schema 一项与注释、`configOf` 三行、`update`
  // 里一次收敛调用与注释、`buildConfig` 一格）。收敛规则本身在 `relay/core.js` 的
  // `applyRelayAddressPatch` / `normalizeRelayAddresses`，没有一行搬回装配层。
  // 2026-11-08 +3：择路成功后把主用地址写回配置（一个 require、一行挂订阅、一行注释）。
  // 判断与写盘规则在 `relay/route-adopt.cjs`（宿主是 relay.json 唯一写方），装配层只是挂上去。
  // 2026-11-09 +4：通话总管的两块（总管工具、两本账）各一 require 一 mount，实现都在
  // `mobile/supervisor-tools.js` 与 `mobile/supervisor-memory/`，没有一行搬回装配层。
  // 2026-11-10 -3：通话整条链下线（总管工具 / 播报 / 运行期 / 两本账各一 require 一处 mount 撤掉）。
  // 2026-11-10 -2：悬浮宠物下线（一个 require 与一处 mount 一起撤掉）。
  // 2026-11-10 +9：推送出口接线（`createPushNotifier` 一 require 一实例化、晚绑定壳两行、
  // 传给镜像调度器一格、交给路由表一格、两个 `setPushNotifier` 各一行）；组帧、去重与
  // 投递都在 `mobile/push-notify.js`，装配层只是把它接上。
  // 2026-11-22 +5：总控转达「请自检」时插件要回一份诊断 —— 一个取值器变量、一个闭包（转交
  // `diagnostics`）、两处 `setProviders` 各一格、路由表一个 `bindRelayControl`。诊断内容是
  // `mobile/relay-control.js` 里那一份，装配层只是把它接到总控客户端上。
  // 2026-11-22 +7：Cloudflare 兜底隧道的挂载（一个 require、一次 mountCloudflare、依赖表一行、
  // syncNetwork 一行与注释，另加文件头一行）；实现都在 lib/cloudflared/wiring.cjs（wiring 只做
  // 挂载），没有一行搬回装配层。
  // 2026-11-22 +2：ZeroNews 线路的挂载（一个 require、一次 mountZeroNews）；观察器实现与启停
  // 都在 lib/zeronews/wiring.cjs + watcher.cjs，装配层只挂一下。额度此前已满，上限随这两行抬到 490；
  // 判据仍是「实现不许搬回装配层」，只是新功能本身要占两行接线。
  // 2026-11-22 +1：把 ZeroNews 的挂载结果交给控制面（const zeroNews 一行）；实现仍在 wiring/runner。
  // 2026-11-22 +1：把 Cloudflare 的挂载结果交给移动端路由（依赖表一行），心跳那一格才有值；
  // 实现仍在 cloudflared/wiring.cjs。
  // 2026-11-23 +4：FRP 独立成一条线路后，地址回写要认「只写 `frpUrl`」这条口径（一个闭包三行 +
  // 监听转接一行）；发现、重连与进程仍全在 `lib/frpc/runner.cjs`，装配层没有搬回实现。
  // 2026-11-25 +35：回环入口判据的接线（一个 require、落盘入口端口的 onLanState 闭包、入口账与
  // 线路落点两个取值器、可用线路判定、状态视图那格、自检 note 与重报两个转交、三条线路的
  // portOf 改接与注释）。判据住在 `relay/ingress-guard.cjs`、兜底启停住在 `cloudflared/wiring.cjs`，
  // 装配层没有搬回实现，上限只随接线声明抬高。
  // 2026-11-26 -3：公用中转三连从配置写入点撤掉，上限按实际行数收口。
  // 2026-11-29 +5：Cloudflare 命名隧道（用户自己账号）的挂载（一个 require 与注释、
  // 一次 mountCloudflareNamed、syncNetwork 一行、两个依赖表转交）；实现全在 lib/cloudflared-named/
  // 的 wiring / runner / provision / api，装配层没有搬回实现，上限随接线声明抬到 537。
  // 2026-11-29 +20：回环判据落盘与开机自动体检的接线（两个 require、applier 持有者、
  // 一次 createLoopbackAutoWiring、控制面两条依赖、onLan 一行、起停两行，以及重报分支多行化）；
  // 形状/新鲜度在 relay/ingress-verdict-store.cjs、探测时机在 relay/loopback-auto.cjs、接线在
  // relay/loopback-auto-wiring.cjs，装配层没有搬回实现，上限随接线声明抬到 557。
  // 2026-12-04 +4：frpc 本机路径取值器的 require 与注入、断链撤回出口的挂载与解绑；实现都在
  // frpc/provision.cjs 与 frpc/runner.cjs，装配层没有搬回实现，上限随接线声明抬到 561。
  // 2026-12-15 +2：接进上游六项（真实操作日志与译文显示的 require / 挂接），鉴权记录复用后少两行；
  // 实现分别在 mobile/real-activity.cjs 与 mobile/agy-translation.cjs，装配层只多了挂接线，上限抬到 563。
  // 2026-12-17 +27：恢复离线推送的最小接线（两个 require、总控令牌客户端的 adopt / setProviders /
  // 本地兜底挂载、推送出口实例化与晚绑定壳、给镜像调度器一格、心跳 getControl 一格）。令牌协议与
  // 退避在 relay/control-token.js、推送帧与去重在 mobile/push-notify.js，装配层没有搬回实现。
  // 2026-12-26 +2：/push/status 只读状态入口的接线（一个 require 与一行 getPushStatus 转交）；
  // 实现全在 mobile/push-status.js，装配层只多了挂接线，上限随接线声明抬到 588。
  // 2026-12-26 +1：完成推送正文的回答摘要取值器（一个 previewOf 值）；读历史、1.5s 超时
  // 与回退都在 mobile/push-notify.js 与那行接线里，装配层没有搬回实现，上限抬到 589。
  // 2026-12-26 +2：独立推送服务（dsh-push）的接线（一个 require 与一行 getPush 转交）。目标解析、
  // 两把 key 的边界与「配了一半不偷偷退回总控」全在 mobile/push-service.js，装配层只多了挂接线。
  // 2026-12-26 +1：推送凭据自举的挂载（一行 mountPushBootstrap）；自举的取号、重试与「被占用就停」
  // 全在 mobile/push-service.js。上限随接线声明抬到 592。
  // 2026-12-26 +1：把「此刻开着流的手机」交给推送出口（一行 onlineDeviceIds 转交）；判定与
  // 名单现算都在 mobile/push-notify.js 与 mobile/stream-registry.js。上限抬到 593。
  assert.ok(lines <= 593, `lib/impl.js 回到 ${lines} 代码行了；超过 593 说明实现又被搬回装配层`);
});

test('sidecar 生命周期与镜像推送的实现没有回到装配层', () => {
  const src = read(INDEX);
  for (const [name, home] of EXTRACTED) {
    assert.ok(
      !new RegExp(`(^|[^.\\w])${name}\\s*(=\\s*(async\\s*)?\\(|\\()`).test(src),
      `${name} 出现在 lib/impl.js 里，它住在 ${path.relative(LIB, home)}`,
    );
  }
});

/**
 * `impl.js` 里每条 `const { a, b } = require('./x')` 的解构名，必须真的在目标模块的导出面上。
 *
 * 装配层是唯一「按名字取实现」的地方：名字对不上时 require 不报错，拿到的是 undefined，
 * 直到那条路径真正跑到才炸。语音流断开就是这么丢的——吊销已经落地，收流那一步
 * TypeError，手机看到的是 500（反馈 5723:17256）。
 */
function destructuredRequires(source) {
  const entries = [];
  for (const match of source.matchAll(/const\s*\{([^}]+)\}\s*=\s*require\(['"](\.[^'"]+)['"]\)/g)) {
    for (const raw of match[1].split(',')) {
      const name = raw.split(':')[0].trim();
      if (!name) continue;
      entries.push({ name, spec: match[2], target: path.resolve(path.dirname(INDEX), match[2]) });
    }
  }
  return entries;
}

/** 解构名在目标模块的导出面上吗（只认自己的导出，不认原型链）。 */
function exportedBy(entry) {
  const mod = require(entry.target);
  return Boolean(mod) && Object.prototype.hasOwnProperty.call(mod, entry.name);
}

test('装配层解构的每个名字都被目标模块导出', () => {
  const entries = destructuredRequires(read(INDEX));
  assert.ok(entries.length >= 60, `只解析到 ${entries.length} 条解构，正则可能失效了`);
  const missing = entries.filter((entry) => !exportedBy(entry));
  assert.deepEqual(
    missing.map((entry) => `${entry.name} ← ${entry.spec}`),
    [],
    'lib/impl.js 解构了目标模块没导出的名字：装配层拿到的是 undefined，跑到那条路径才炸',
  );
  // 语音流断开只住 voice 网关；移动端路由表不再转手导出（同一条路径两个名字迟早漂移）。
  const voice = require(path.join(LIB, 'mobile', 'voice', 'routes.js'));
  const mobileApi = require(path.join(LIB, 'routes', 'mobile-api.js'));
  assert.equal(typeof voice.dropVoiceDeviceStreams, 'function', '语音流断开应由 voice/routes.js 导出');
  assert.ok(
    !Object.prototype.hasOwnProperty.call(mobileApi, 'dropVoiceDeviceStreams'),
    'mobile-api.js 不该再转手导出语音流断开：装配层直接从 voice/routes.js 取',
  );
});

test('变异：把语音流断开解构回移动端路由表会被导出面守卫拒绝', () => {
  const src = read(INDEX);
  const mutated = src
    .replace(
      "const { registerMobileRoutes } = require('./routes/mobile-api.js')",
      "const { registerMobileRoutes, dropVoiceDeviceStreams } = require('./routes/mobile-api.js')",
    )
    .replace("const { dropVoiceDeviceStreams } = require('./mobile/voice/routes.js')", '');
  assert.notEqual(mutated, src, '变异必须命中源码');
  const missing = destructuredRequires(mutated).filter((entry) => !exportedBy(entry));
  assert.deepEqual(missing.map((entry) => entry.name), ['dropVoiceDeviceStreams']);
});

test('下发配置的闭包不读失效的 ctx.webServer，父端口在挂载时缓存', () => {
  const src = read(INDEX);
  assert.match(src, /const webPortForSidecar = ctx\.webServer\.port/, '挂载时取一次父端口');
  assert.doesNotMatch(src, /upstreamPort: ctx\.webServer\.port/, '下发时读失效 context 会让重启与 TCP 直连全失败');
});

test('隧道助手/点对点的父地址取值器挂载时缓存，跨代回滚后不读失效 ctx.webServer', () => {
  // 稳定外壳会跨代持有并回调这两个 provider（见 shell/transport-host.js 的 ensure）。换代回滚
  // 或半装载失败时，交出这些闭包的那一代 ctx 已 inactive，现读 ctx.webServer 会抛
  // "cannot get required service webServer in inactive context"，经 tunnel-forwarder 的
  // forwardRequest 放大成 Host 致命未捕获异常（GitHub issue #42）。
  const src = read(INDEX);
  assert.doesNotMatch(src, /webPort:\s*\(\)\s*=>\s*ctx\.webServer\.port/, '隧道/点对点 provider 仍在现读失效的 ctx.webServer.port');
  assert.doesNotMatch(src, /webHost:\s*\(\)\s*=>\s*ctx\.webServer\.host/, '隧道/点对点 provider 仍在现读失效的 ctx.webServer.host');
  // 两处 provider + 两处「外壳不在」的兜底挂载，都必须用挂载时缓存的那对常量。
  const cachedPort = (src.match(/webPort:\s*\(\)\s*=>\s*webPortForSidecar/g) || []).length;
  const cachedHost = (src.match(/webHost:\s*\(\)\s*=>\s*webHostForSidecar/g) || []).length;
  assert.ok(cachedPort >= 4, `隧道/点对点的端口取值器应改用挂载时缓存的常量（预期 4 处，实得 ${cachedPort}）`);
  assert.ok(cachedHost >= 4, `隧道/点对点的地址取值器应改用挂载时缓存的常量（预期 4 处，实得 ${cachedHost}）`);
});

test('变异：把隧道/点对点取值器改回现读 ctx.webServer 会被上面那条守卫拒绝', () => {
  const src = read(INDEX);
  const mutated = src
    .replace('webPort: () => webPortForSidecar', 'webPort: () => ctx.webServer.port')
    .replace('webHost: () => webHostForSidecar', 'webHost: () => ctx.webServer.host');
  assert.notEqual(mutated, src, '变异替换必须命中源码');
  assert.throws(
    () => assert.doesNotMatch(mutated, /webPort:\s*\(\)\s*=>\s*ctx\.webServer\.port/),
    assert.AssertionError,
  );
});

test('装配层不再自己开定时器（健康轮询与后台补推各自归属明确）', () => {
  const src = read(INDEX);
  assert.ok(!/setInterval\(/.test(src), 'impl.js 又开始开定时器了：健康轮询归 lifecycle，后台补推归 pusher');
});

test('装配层只通过取值器拿到 sidecar 实例，不缓存引用', () => {
  // sidecar 会被自重启整体替换；装配层一旦把它存进 const，路由就会一直打在一个
  // 已经 stop 掉的 facade 上（/api/relay/revoke-all 曾是这样）。
  const src = read(INDEX);
  assert.doesNotMatch(src, /const\s+\w+\s*=\s*sidecar\b(?!Lifecycle)/, 'impl.js 缓存了 facade 实例');
  assert.match(src, /getSidecar:\s*sidecarLifecycle\.getSidecar/, '控制面必须拿取值器而不是实例');
});

test('两个 effect 各自只负责挂载，逻辑在被挂载的模块里', () => {
  const src = read(INDEX);
  assert.match(src, /ctx\.effect\(\(\) => sidecarLifecycle\.start\(\)/, 'sidecar effect 应只挂 lifecycle.start()');
  assert.match(src, /ctx\.effect\(\(\) => mirror\.start\(\)/, '镜像 effect 应只挂 mirror.start()');
});

function verifyTunnelUp(source) {
  const match = source.match(/sidecarLifecycle\.onTunnelUp\(\(\) => \{([\s\S]*?)\n  \}\)/);
  assert.ok(match, '隧道接通后的协作必须经订阅挂载');
  const calls = [];
  const notify = new Function('mirror', match[1]);
  notify({ pushMirror: () => calls.push('mirror') });
  assert.deepEqual(calls, ['mirror'], '隧道接通后必须补推镜像');
}

test('隧道接通后补推镜像', () => {
  verifyTunnelUp(read(INDEX));
});

test('变异：移除镜像补推会被接线断言拒绝', () => {
  const src = read(INDEX);
  const hook = src.match(/sidecarLifecycle\.onTunnelUp\(\(\) => \{[\s\S]*?\n  \}\)/)[0];
  const mutated = src.replace(hook, hook.replace('void mirror.pushMirror()', 'void 0'));
  assert.throws(() => verifyTunnelUp(mutated), assert.AssertionError);
});

test('镜像记账仍然是状态视图唯一的来源', () => {
  const src = read(INDEX);
  assert.match(src, /getMirrorPush:\s*mirror\.getMirrorPush/);
  assert.doesNotMatch(src, /mirrorPushAt|mirrorPushOk|mirrorPushError/, '记账状态搬进 pusher 后，impl.js 不该再留一份');
});

test('入口是稳定外壳：实现住在代里，换代不重启 DSH', () => {
  // 2026-10 曾经把外壳删掉（入口直接指实现），代价是**每次更新都要完整重启 DSH**；
  // 同月又按要求搬回来，理由是重启桌面端 DSH 会掐掉用户正在跑的对话。这条守卫钉的是
  // 外壳的两条命根子：① 入口必须指向它；② 它自己必须**只有装载逻辑**、不许长业务代码
  // （长进去就意味着改它要重启，热更新立刻失效）。
  const pkg = JSON.parse(read(path.join(__dirname, '..', 'package.json')));
  assert.equal(pkg.main, 'lib/index.js', '入口必须指向稳定外壳，实现住在外壳加载的代里');
  assert.equal(pkg.exports['.'], './lib/index.js', 'exports 的裸包名那条也要指外壳');
  for (const file of ['index.js', 'shell/runtime.js', 'shell/manager.js', 'shell/updater.js']) {
    assert.ok(fs.existsSync(path.join(LIB, file)), `lib/${file} 是自更新链路的一部分，不能缺`);
  }
  const shell = read(path.join(LIB, 'index.js'));
  assert.match(shell, /export const name = 'dsh-mobile-plugin'/, '外壳必须自报包名');
  assert.match(shell, /export const inject/, '外壳必须声明 inject，否则拿不到 webServer');
  assert.match(shell, /export function apply/, '外壳必须导出 apply');
  assert.match(shell, /createRuntime\(/, '外壳必须用 shell/runtime.js 装载代');
  assert.ok(codeLineCount(shell) <= 200, `lib/index.js ${codeLineCount(shell)} 代码行了：外壳只该有装载逻辑，业务代码住进代里`);
  // 装载失败必须**还会再试**：一次失败等于整张控制面路由表都不在，而设置页照样画得出来，
  // 现场只剩一句「读取宿主状态失败: HTTP 404」。行为测试造不出「所有代都失败」——随包
  // 那一代永远装得起来——所以这里钉接线与「有限次重试」的形状。
  assert.match(shell, /\.start\(ctx, \{ log \}\)/, '外壳要把日志交给 runtime.start，重试才有痕迹');
  const runtimeSource = read(path.join(LIB, 'shell', 'runtime.js'));
  assert.match(runtimeSource, /const START_RETRY_LIMIT = \d+/, '装载失败要按次数重试，不是一次就放弃');
  assert.match(runtimeSource, /for \(let attempt = 1; attempt <= START_RETRY_LIMIT; attempt \+= 1\)/, '重试循环必须是有上限的');
  assert.match(runtimeSource, /await sleep\(START_RETRY_MS\)/, '两轮之间要等间隔，别原地空转');
  assert.match(runtimeSource, /lastError = lastFailure/, '放弃前要把最后一次的真实失败原因留在状态里');
  // 业务面（移动 API 路由、隧道、镜像……）一律不许出现在外壳里。
  for (const forbidden of ['/api/mobile/v1', '/api/relay/', 'createRelay', 'mirror']) {
    assert.ok(!shell.includes(forbidden), `外壳里出现了 ${forbidden}：那是代的事，塞进外壳等于每次改它都要重启`);
  }
  // 实现那一侧不许反过来知道外壳的存在（它拿到的是普通 ctx）。
  assert.doesNotMatch(read(INDEX), /\.live|importGeneration|installedShellHash|wrapHandler/, 'impl.js 里还有热替换的残留');
});

/**
 * 装配的**故障边界**：别人的插件撞了同一个路由 / 占了同一个服务名，代价只许是那一块，
 * 不许是整张移动 API。
 *
 * 这一条只能钉形状：装配层里一个没兜住的 throw 会让 fiber 回滚，已经注册好的几百条路由
 * 一起消失（手机上表现为「插件装了但什么都 404」），而造出那个现场的（另一个插件用了
 * 同一个路径）不在这个仓库里。
 */
test('装配逐块兜住：路由撞车只丢那一条，一块挂不上不影响其余', () => {
  const src = read(INDEX);
  // 每条路由自己的 try：`webServer.register` 对重复路径是抛错。
  assert.match(
    src,
    /const mountRoute = \(route, upgrade\) => mount\(`路由 \$\{route\.path\}`[\s\S]*?try \{ return upgrade \? ctx\.webServer\.registerUpgrade\(route\) : ctx\.webServer\.register\(route\) \} catch \(error\) \{/,
    '注册失败必须在 mountRoute 里就地吞掉并记日志，抛出去会带走整个 fiber',
  );
  assert.match(src, /function registerRoute\(route\) \{\n    mountRoute\(route\)/, 'registerRoute 必须走 mountRoute');
  assert.match(src, /registerUpgradeRoute: \(route\) => mountRoute\(route, true\)/, '升级路由（预览）同样要逐条兜住');
  // 大块的装配各自 mount：任何一块炸掉只留一行日志。
  for (const block of ['控制面路由', '移动端路由', 'sidecar', '镜像推送', '审批桥', '提问桥', '统计采集', '服务同步']) {
    assert.ok(src.includes(`mount('${block}'`), `「${block}」这块装配没有各自的兜住`);
  }
  assert.match(src, /const warn = \(message, \.\.\.rest\) => \{\n    try \{ ctx\.logger\?\.warn\?\./, '告警出口自己不许反噬装配');
  // `apiProxy` 兼容服务是移动端读接口的命根子：挂不上时会话、工作区等一律 500。所以它
  // **不进** mount 的逐块兜住——如实抛出让这一代装载失败、交给外壳重试，而不是静默当成功
  // 留下一张永久 500 的接口表（别的块仍逐块兜住，互不影响）。
  assert.doesNotMatch(src, /mount\('apiProxy 兼容桥'/, 'apiProxy 兼容桥不许被 mount 吞掉：它缺失时整张移动读接口都会 500');
});

test('传输与长连接由外壳持有，实现只通过服务取用', () => {
  // 「更新不断」的根：传输/长连接不许再挂回一代实现。实现必须从外壳服务取它们。
  const impl = read(INDEX);
  for (const svc of [
    'dshMobileSidecarHost', 'dshMobileTransportFrp',
    'dshMobileTransportMux', 'dshMobileTransportTailcat', 'dshMobileTransportP2P',
  ]) {
    assert.ok(impl.includes(svc), `lib/impl.js 应从外壳取 ${svc}（传输/长连接归外壳）`);
  }
  // mux 归外壳时，移动端路由表不能再重复注册它的升级路由（否则撞路径）。
  const mobileApi = read(path.join(LIB, 'routes', 'mobile-api.js'));
  assert.match(mobileApi, /if \(!deps\.muxOwnedByShell\)/, 'mux 归外壳时不应重复注册升级路由');
});
