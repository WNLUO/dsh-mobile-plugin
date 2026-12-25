// 本次改动：公网入口连续打不通时按退避重启 ZeroNews 客户端，最多 3 次，之后停手写人话。
// 2026-12-25：撤回 11-24 NO_TTY=1（7335:22060/7356）——CLI 4.1.2+ 要求交互终端，带 NO_TTY 打完地址就报
//   login requires an interactive terminal 并秒退，首次接入无法兑换 token；恢复不设 NO_TTY、进程常驻轮询兑换。
// 2026-12-20：连上后把本次实际用的客户端固定进 .active-binary，重连不再选到 /Applications 未登录副本（5642:16901）。
// 2026-12-18：确定性失败（retryable=false，不只端口失配）也要撤销状态里的 zeroNewsUrl，别让死链继续上报。
// 2026-12-18：首次安装下载超时与「下载失败」分开报，别让面板一直转圈。
// 2026-12-18：彻底清理在官方 reset 成功后把 runner 的「已配置」一并复位，状态不再停留在已绑定。
// 2026-12-15：确认链接不再只认「行首是 http」——厂商新版把地址包在 OSC 8 超链接控制码里、
//   行首是中文提示，旧写法抓不到就把整段 usage 原文甩给面板；改成从整段输出里搜第一条链接。
// 2026-12-14：relay.json 的 zeroNewsAutoMaintain 显式 false 时只做用户点的事——不自动改云端隧道落点、
//   已有隧道沿用它自己的端口、失配不触发兜底、入口判据翻转不重连、不自动预下载 / 换代客户端。
// ZeroNews 线路挂载：把运行器接进装配层，隧道地址写回独立字段，随 effect 启停。
// 第一次接入的登录：`zeronews login` 要一直活着轮询设备授权码，浏览器确认后才落 token，所以保留
// 它继续跑、不设 NO_TTY、拿到确认地址后也不杀（见 defaultLogin）。
// 恢复 / 体检的边界：自动恢复撞「进程活着但云端没认下」时有界停自己那份再重拉，防无限僵住；不碰
// 用户自装的另一份、不删建云端隧道（3336）。login 档读不到登录态也要退避重试，别永久离线；spawn
// 失败保留 err.code / err.message（含 Windows 智能应用控制拦下，3384）。落盘身份缺失时 runner 接管
// 本机客户端，这里立刻补落盘（notify:false）；连上后落盘客户端身份，复用前交给 runner 比对。
// 判活只探本机 healthz / 落点端口、不跑官方 CLI，重载窗口里静默退出也能自愈；体检发现端口没监听
// 就清失效地址（notify:false）并通知兜底，不自动删 / 建云端隧道。所有 CLI 调用显式带 --workdir。
'use strict';

/**
 * 单独一个 wiring 是因为 `lib/impl.js` 有代码行数上限（test/assembly-layer.test.cjs 钉着）：
 * 那儿只留一句 require、一句 mount，进程生命周期在 runner.cjs，二进制获取在 provision.cjs。
 *
 * 面板点「连接」→ runner 走 ensure→login→start→建隧道→读域名；这里把域名写进独立字段
 * `zeroNewsUrl`（总控按 kind:'custom' 上报），并随配置变化自动重连 / 卸载时停进程。
 *
 * **稳定门面**：就地重载会重新 apply、新建一个 runner，但控制面路由只认第一次挂上去的那个
 * 对象引用。所以对外的 start/stop/status 一律转发到模块级 `current`（最新一次 mount 出来的
 * 那套 runner+写回），重载后路由调到的仍是最新实现。
 */

const { execFile, spawn } = require('node:child_process');
const path = require('node:path');

/**
 * 代理商邀请链接：新用户从插件首次接入 ZeroNews 时，得先让浏览器落一次这个地址，ZeroNews 才会
 * 把 agent 写进 zn_agent_ref cookie（域名 user.zeronews.cc、Path=/、30 天）。之后即使真正绑机
 * 走的是官方 CLI 确认页 /cli/login，它发出的登录请求也会带上这个 cookie，新账号就归到代理商名下。
 * 用户不用手动点邀请链接、也不用复制什么，只看到照常的浏览器确认页——这就是「无感」的来源。
 * 归属只对新注册生效（厂商规则：注册/邀请链接仅能绑定新用户），老的 ZeroNews 账号不受影响。
 */
const AGENT_INVITE_URL = 'https://user.zeronews.cc/login?agent=14ad108deb4142228c8607acd2f2aac2';

const fs = require('node:fs');

const { createZeroNewsRunner } = require('./runner.cjs');
const { ensureZeroNews, ownBinaryPath, activeMarkerPath, withWorkDir } = require('./provision.cjs');
const { createClientUpdater, compareVersions } = require('./upgrade.cjs');
const { createZeroNewsWatcher } = require('./watcher.cjs');
const { createZeroNewsAccountReader } = require('./account.cjs');
const { friendlyAuthError } = require('./login-error.cjs');
const { purgeZeroNews } = require('./purge.cjs');

/**
 * 从任意一段 CLI 输出里取第一条 http(s) 链接。
 *
 * 不认「整行以 http 开头」：厂商新版把确认地址包在 OSC 8 超链接控制码里，行首是中文提示，
 * 旧写法抓不到，就把带控制码的整段 usage 原文当错误甩给面板。这里从整段文字里搜第一条链接，
 * 终止于空白 / 控制码 / 超链接转义符——官方把链接摆在行首、嵌在中文里还是包成超链接都一样拿得到。
 */
function firstHttpUrl(text) {
  const match = String(text || '').match(/https?:\/\/[^\s\u001b\u0007\\|<>\]"']+/);
  return match ? match[0] : '';
}

/**
 * 跑 `zeronews login`，把确认链接交出去，同时让这个进程继续在后台跑。
 *
 * CLI 4.1.2+ 要求交互终端：带 `NO_TTY=1` 时打印确认地址后立刻以
 * `login requires an interactive terminal` 退出，不再轮询设备码，浏览器确认完本机仍 login:false。
 * 所以这里不设 NO_TTY，拿到确认地址后保留进程在后台轮询兑换，由调用方在重开 / 停止时收掉。
 *
 * 返回 `{ already, url, error, child }`：`child` 可能已经退出，由调用方在重开 / 停止时收掉。
 */
// spawn 抛错 / 子进程 error 事件：保留 err.code 与 err.message，交给上层判断「为什么起不来」。
// 保留 `could not start login` 前缀，让 login-error 的 friendlyAuthError 认得出来再翻成中文。
function startFailureMessage(err) {
  const code = err && err.code ? String(err.code) : '';
  const message = err && err.message ? String(err.message) : err == null ? '' : String(err);
  const detail = [code, message].filter(Boolean).join(': ');
  return detail ? `could not start login: ${detail}` : 'could not start login';
}

function defaultLogin(binary, clientLabel, deps = {}) {
  const spawnFn = typeof deps.spawn === 'function' ? deps.spawn : spawn;
  return new Promise((resolve) => {
    const args = withWorkDir(['login'], binary);
    if (clientLabel) args.push('--client', clientLabel);
    let child;
    let settled = false;
    let buffer = '';
    const settle = (value) => { if (!settled) { settled = true; resolve(value); } };
    try {
      child = spawnFn(binary, args, { cwd: path.dirname(binary), windowsHide: true, env: { ...process.env } });
    } catch (err) {
      return settle({ already: false, url: '', error: startFailureMessage(err) });
    }
    const onChunk = (chunk) => {
      buffer += String(chunk || '');
      if (settled) return;
      const url = firstHttpUrl(buffer);
      if (url) settle({ already: false, url, error: '', child });
    };
    if (child.stdout && typeof child.stdout.on === 'function') child.stdout.on('data', onChunk);
    if (child.stderr && typeof child.stderr.on === 'function') child.stderr.on('data', onChunk);
    if (typeof child.on === 'function') {
      child.on('error', (err) => settle({ already: false, url: '', error: startFailureMessage(err) }));
      child.on('exit', (code) => {
        if (settled) return; // 已经拿到地址、正等用户确认，这次退出不用管
        if (/already logged in/i.test(buffer)) return settle({ already: true, url: '', error: '' });
        settle({ already: false, url: '', error: buffer.trim() || `zeronews login exited ${code}` });
      });
    }
  });
}

/**
 * 用系统默认浏览器打开一个地址。
 *
 * 面板跑在 DSH 的网页壳里，`window.open` 能不能落到系统浏览器取决于宿主；这里是本机 node
 * 进程，`open` / `start` / `xdg-open` 一定到得了。打不开就回 false，让面板把地址写出来给人
 * 手动点 —— 不假装开过。
 */
function openInBrowser(url, exec = execFile) {
  const platform = process.platform;
  const command = platform === 'darwin' ? 'open' : platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = platform === 'win32' ? ['/c', 'start', '', url] : [url];
  return new Promise((resolve) => {
    try {
      // 命令退出（含打不开的报错）就是结果；只等 error 会在浏览器正常打开时永远等不到。
      const child = exec(command, args, { windowsHide: true }, (err) => resolve(!err));
      if (!child || typeof child.on !== 'function') resolve(false);
      else child.on('error', () => resolve(false));
    } catch { resolve(false); }
  });
}

/** 最新一次 mount 出来的操作集。放 globalThis：就地重载会换掉整个模块作用域，只有全局变量
 *  能跨代存活，保证路由手里那份门面永远转发到最新一份实现。 */
const GLOBAL_KEY = '__dshZeroNewsCurrent';
const readCurrent = () => globalThis[GLOBAL_KEY] || null;
/** 只建一次的门面，路由长期持有；方法都转发到全局 current。 */
const facade = {
  start: (token) => (readCurrent() ? readCurrent().start(token) : Promise.resolve({ phase: 'off' })),
  stop: () => (readCurrent() ? readCurrent().stop() : Promise.resolve({ phase: 'off' })),
  status: () => (readCurrent() ? readCurrent().status() : { available: false, running: false, phase: 'off', url: '', error: '', configured: false }),
  prepare: () => (readCurrent() ? readCurrent().prepare() : Promise.resolve({ ok: false, error: '这台宿主没有接入 ZeroNews 线路能力' })),
  account: () => (readCurrent() ? readCurrent().account() : Promise.resolve({ ok: false, available: false, error: '这台宿主没有接入 ZeroNews 线路能力' })),
  purge: () => (readCurrent() ? readCurrent().purge() : Promise.resolve({ ok: false, error: '这台宿主没有接入 ZeroNews 线路能力' })),
  // 入口判据翻转（回环被占 / 换端口）时叫一次：已配置才重连，让 runner 认出落点失配并原地改端口。
  reconcile: () => (readCurrent() ? readCurrent().reconcile() : Promise.resolve()),
};

/** @param {{mount:Function, settings:object, getState:Function, warn:Function, ctx:object, name:string, portOf?:Function, runnerFactory?:Function, ensure?:Function, accountFactory?:Function, loginFlow?:Function, loginClient?:string, openUrl?:Function, onRouteStale?:Function, watcherFactory?:Function, watcherIntervalMs?:number, readEndpoints?:Function}} options */
function mountZeroNews(options) {
  const { mount, settings, getState, warn, ctx, name } = options;
  // 落点失效清掉地址后要显式叫一次兜底重判：notify:false 不走 settings.watch，那边的
  // reconcile 不会自己跑。装配层把它接到 Cloudflare 的 reconcile。
  const onRouteStale = typeof options.onRouteStale === 'function' ? options.onRouteStale : null;
  // 连接前主动核实目标回环端口：装配层交进来的探针与判据记账入口，只有两者都在时才启用。
  // 只记判据、不在这里调重连——现有 set-local 纠偏由判据翻转接线负责，避免一次连接起两遍。
  const probeLoopback = typeof options.probeLoopback === 'function' ? options.probeLoopback : null;
  const noteLoopbackVerdict = typeof options.noteLoopbackVerdict === 'function' ? options.noteLoopbackVerdict : null;
  const makeRunner = typeof options.runnerFactory === 'function' ? options.runnerFactory : createZeroNewsRunner;
  const provision = typeof options.ensure === 'function' ? options.ensure : ensureZeroNews;
  const purgeImpl = typeof options.purgeLocal === 'function' ? options.purgeLocal : purgeZeroNews;
  const exec = typeof options.execFile === 'function' ? options.execFile : execFile;
  const spawnImpl = typeof options.spawnImpl === 'function' ? options.spawnImpl : spawn;
  const makeAccount = typeof options.accountFactory === 'function' ? options.accountFactory : () => createZeroNewsAccountReader();
  const accountReader = makeAccount();
  const loginFlow = typeof options.loginFlow === 'function'
    ? options.loginFlow
    : (binary) => defaultLogin(binary, options.loginClient, { spawn: spawnImpl });
  /** 上一次发起、仍在后台轮询设备授权码的 login 进程；重开 / 停止时要收掉，别让它和新的顶码。 */
  let loginChild = null;
  const killLogin = () => {
    if (loginChild && typeof loginChild.kill === 'function') { try { loginChild.kill(); } catch { /* 收进程失败不影响状态 */ } }
    loginChild = null;
  };
  // 自愈：客户端意外退出 / 启动失败时，只要还「配置过」，就按退避自动重连，别让线路卡死在错误上。
  // 插件自动更新 / 就地重载后由新实例重新挂载，这条重连负责把上一轮断掉的客户端重新接上。
  const retryBaseMs = Number(options.retryBaseMs) > 0 ? Number(options.retryBaseMs) : 3000;
  let retryTimer = null;
  let retryMs = retryBaseMs;
  // 公网入口不可达的有界重启：最多 3 次，退避从 retryBase 起翻倍；用完就停手，不再无限停起。
  const publicRecoveryMax = Number.isInteger(options.publicRecoveryMax) && options.publicRecoveryMax > 0
    ? options.publicRecoveryMax : 3;
  let publicRecoveryLeft = publicRecoveryMax;
  let publicRestartDelayMs = retryBaseMs;
  /** 下一次退避到点时先停客户端再拉起（普通重连只重跑 start，会 attach 回同一个进程）。 */
  let restartOnRetry = false;
  /** 重启额度用完后给面板的明确人话；只在这个状态下盖掉 runner 的「正在重试」。 */
  let publicDeadNotice = '';
  const isConfigured = () => {
    const s = getState() || {};
    return s.zeroNewsEnabled !== false && (s.zeroNewsEnabled === true || (typeof s.zeroNewsUrl === 'string' && s.zeroNewsUrl.trim() !== ''));
  };
  const clearRetry = () => { if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; } };
  const scheduleRetry = (restart = false) => {
    if (!isConfigured()) return;
    if (restart) restartOnRetry = true;
    if (retryTimer) return;
    const delay = restart ? publicRestartDelayMs : retryMs;
    if (restart) publicRestartDelayMs = Math.min(Math.round(publicRestartDelayMs * 2), 60_000);
    else retryMs = Math.min(Math.round(retryMs * 2), 60_000);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      const restartNow = restartOnRetry;
      restartOnRetry = false;
      // 只重跑 start 会复用它自己那份还活着的客户端，等于没重启；公网判死这条必须先停再拉。
      if (restartNow) { stopWatcher(); runner.stop(); }
      void start(undefined, true).catch(() => {});
    }, delay);
    if (retryTimer && typeof retryTimer.unref === 'function') retryTimer.unref();
  };
  /**
   * 公网入口判死后的有界重启：每次消耗一格额度，按退避先 stop 再 start。
   * 额度用完就停手，写一条能照着做的人话，绝不再排下一轮。
   */
  const schedulePublicRecovery = () => {
    if (!isConfigured()) return;
    if (publicRecoveryLeft <= 0) {
      if (!publicDeadNotice) {
        publicDeadNotice = `ZeroNews 客户端显示已连接，但公网地址一直打不开；已连续重启 ${publicRecoveryMax} 次仍不通，`
          + '已停止自动重启。请到 ZeroNews 控制台确认隧道与域名还在，或点「停止连接」后重新接入。';
        warn('ZeroNews 公网入口连续重启 %s 次仍打不开，已停止自动重启', publicRecoveryMax);
      }
      return;
    }
    publicRecoveryLeft -= 1;
    scheduleRetry(true);
  };
  /**
   * 落点判死后的有界恢复：重跑一次 start，让 runner 的 ensureTunnel 拿当前端口和旧落点比对，
   * 走官方 set-local 原地改端口（不删隧道、不重建，守住 id=23）。恢复不了就停手，绝不无限重试。
   * 判死只回调一次，这里最多尝试 DEAD_RECOVERY_MAX 次；配额 / 鉴权这类确定性错误本就不会走到这条。
   */
  const deadRecoveryMax = Number.isInteger(options.deadRecoveryMax) && options.deadRecoveryMax > 0 ? options.deadRecoveryMax : 3;
  let deadRecoveryLeft = deadRecoveryMax;
  let deadRecoveryTimer = null;
  const clearDeadRecoveryTimer = () => { if (deadRecoveryTimer) { clearTimeout(deadRecoveryTimer); deadRecoveryTimer = null; } };
  const scheduleDeadRecovery = () => {
    if (deadRecoveryTimer || deadRecoveryLeft <= 0 || !isConfigured()) return;
    deadRecoveryLeft -= 1;
    const delay = retryBaseMs;
    deadRecoveryTimer = setTimeout(() => {
      deadRecoveryTimer = null;
      void start(undefined, true).then((result) => {
        // 连上就重置额度；仍判 port-dead 且还有余量再试一次，用尽则停手交回用户处理。
        if (result && result.phase === 'connected') { deadRecoveryLeft = deadRecoveryMax; return; }
        if (deadRecoveryLeft > 0 && result && result.errorReason === 'port-dead') scheduleDeadRecovery();
      }).catch(() => {});
    }, delay);
    if (deadRecoveryTimer && typeof deadRecoveryTimer.unref === 'function') deadRecoveryTimer.unref();
  };

  /**
   * 「进程活着但云端一直没认下」的自愈额度：runner 在 healthz 通过、等云端 connected 超时后报
   * errorReason='cloud-timeout'（非终态、retryable=true）。常规退避只会一遍遍重跑 start，
   * 撞上僵住的进程就永远连不回。自动恢复里最多做一次 stop + 重拉，给进程一次干净重启；
   * 仍连不上就交回常规退避，绝不无限停起。只调 runner.stop()/start()：stop 只收插件自己
   * spawn / attach 的那份客户端，不碰用户自装的另一份、不删建云端隧道（id=23）。
   */
  const stallRecoveryMax = 1;
  let stallRecoveryLeft = stallRecoveryMax;

  /**
   * 体检结果里的落点失效：清掉地址，让 hasOtherRoute 不再把它算作可用线路，
   * 再通知兜底起一条能用的顶上。notify:false 沿用既有约定：只落盘改内存，不走
   * watch → applyServices()，免得「configured 就自动重连」那条 mount effect 被同一份
   * 状态变更反复叫醒。不自动删 / 建云端隧道。
   */
  const applyAliveResult = (result) => {
    if (!result) return;
    // 公网真通才算这一轮彻底恢复：次数与退避归位，下一次出事仍有完整额度。
    if (result.phase === 'connected') {
      if (result.publicReachable === true) {
        publicRecoveryLeft = publicRecoveryMax;
        publicRestartDelayMs = retryBaseMs;
        publicDeadNotice = '';
      }
      return;
    }
    if (result.phase !== 'error') return;
    // 客户端说已连接、公网入口却打不开：这条域名对手机就是死链，先撤掉再按退避有界重启。
    // 不叫 onRouteStale：那是别的线路的兜底入口，这条只做本线路的停起。
    if (result.errorReason === 'public-dead') {
      stopWatcher();
      if (getState().zeroNewsUrl) {
        void settings.update({ zeroNewsUrl: '' }, { notify: false })
          .catch((error) => warn('清掉打不开的 ZeroNews 地址失败：%s', error && error.message ? error.message : error));
      }
      schedulePublicRecovery();
      return;
    }
    if (result.errorReason === 'port-dead') {
      // 客户端进程已经没了：观察器再读也只是本机残留的 cloud 清单，停到下次连上为止。
      stopWatcher();
      if (getState().zeroNewsUrl) {
        void settings.update({ zeroNewsUrl: '' }, { notify: false })
          .then(() => { if (onRouteStale) onRouteStale(); })
          .catch((error) => warn('清掉失效的 ZeroNews 旧地址失败：%s', error && error.message ? error.message : error));
      } else if (onRouteStale) onRouteStale();
    }
  };

  /**
   * 本地判活定时器：连着的时候定期问本机守护进程的 /healthz、探隧道落点端口，
   * 不跑官方 CLI、不碰控制面，也不依赖用户打开面板。插件重载窗口里客户端静默退出
   * （attach 来的没有本次 spawn 的 exit 事件）时，运行器把状态打回 error 并回调，
   * 走上面同一条自愈重连。断开、清理、卸载时一并撤掉，不自动删建云端隧道。
   */
  const localProbeMs = Number(options.localProbeMs) > 0 ? Number(options.localProbeMs) : 20_000;
  let localProbeTimer = null;
  const clearLocalProbe = () => { if (localProbeTimer) { clearTimeout(localProbeTimer); localProbeTimer = null; } };
  const startLocalProbe = () => {
    // 判活确认还连着 = 又是一次正常的连接，恢复僵住自愈的一次额度；下一次僵住仍允许有界停起一次。
    stallRecoveryLeft = stallRecoveryMax;
    if (localProbeTimer || typeof runner.checkLocalAlive !== 'function') return;
    localProbeTimer = setTimeout(() => {
      localProbeTimer = null;
      if (!isConfigured()) return;
      void runner.checkLocalAlive().then((result) => {
        applyAliveResult(result);
        // 还在连着才续下一拍；掉线交给 scheduleRetry，port-dead 这类确定性错误就此停手。
        if (isConfigured() && result && result.phase === 'connected') startLocalProbe();
      }).catch(() => { if (isConfigured()) startLocalProbe(); });
    }, localProbeMs);
    if (localProbeTimer && typeof localProbeTimer.unref === 'function') localProbeTimer.unref();
  };

  /** 身份看过没有：runner 这一进程见过的，或者落盘记录里做过都算。 */
  const statusOf = () => {
    const current = runner.status();
    const next = { ...current, configured: current.configured === true || getState().zeroNewsBound === true };
    // 重启额度用完：把「正在重试」换成能照着做的收尾，别让面板一直显示在重试。
    if (publicDeadNotice && next.phase === 'error' && next.errorReason === 'public-dead') {
      next.error = publicDeadNotice;
      next.errorReason = 'public-dead-final';
      next.retryable = false;
    }
    return next;
  };

  // 落点端口按当前判据走：判据在退让时会给出专属入口、用户换局域网端口时给出新值，
  // 旧隧道的落点由 endpoints 读出来比对，runner 认出失配就用官方 set-local 原地改过去。
  // 只有判据没给端口（老宿主取值器缺失）时才沿用 runner 记住的旧落点。
  const preferredPort = () => Number(options.portOf && options.portOf()) || 0;
  // 自动维护开关：只有显式 false 算关（老配置按开）。关掉后插件不替用户改云端隧道、不自动换客户端。
  const autoMaintain = () => getState().zeroNewsAutoMaintain !== false;
  let runner = null;
  const tunnelPort = () => {
    const current = runner && typeof runner.status === 'function' ? runner.status() : null;
    const known = current ? Number(current.tunnelLocalPort) : 0;
    // 关掉自动维护：已经有隧道在用就沿用它自己的落点，别把在用的隧道判成失配。
    if (!autoMaintain() && Number.isInteger(known) && known > 0) return known;
    const preferred = preferredPort();
    if (Number.isInteger(preferred) && preferred > 0) return preferred;
    return Number.isInteger(known) && known > 0 ? known : 0;
  };
  // 客户端换代（蓝绿式换法）：新版先预热到 `<bin>.next`，客户端停下来之后才动盘；
  // 新起来没连上就把旧版换回来。换客户端必然断一次线，所以只在没有手机长连接的时候换。
  const makeUpdater = typeof options.updaterFactory === 'function' ? options.updaterFactory : createClientUpdater;
  const updater = makeUpdater({});
  // 「现在有几条手机长连接」：与插件自动更新用的是同一份判据（外壳提供的 mux 服务），
  // 拿不到就当 0 —— 那台机器上也没人在用，照旧可以换。
  const activeConnections = typeof options.activeMuxConnections === 'function' ? options.activeMuxConnections : () => {
    try {
      const host = typeof ctx.get === 'function' ? ctx.get('dshMobileTransportMux') : null;
      return host ? Number(host.activeMuxConnections) || 0 : 0;
    } catch { return 0; }
  };
  /** 两次「查新版」至少隔这么久：别一到点就往官方下载地址上撞。 */
  const stageEveryMs = Number(options.upgradeCheckMs) > 0 ? Number(options.upgradeCheckMs) : 6 * 60 * 60 * 1000;
  let lastStageAt = 0;
  /** 已预热的版本，按可执行文件路径记：读一次 `--version` 就够，别每拍都去跑一个子进程。 */
  let stagedInfo = null;
  /** 换过一次但新版本起不来：这一代进程里别再拿同一版反复折腾。 */
  let failedVersion = '';
  /** 客户端装在只读位置（用户自己装到 /usr/local/bin、Program Files 等）：只能搬到插件自己的目录再升级。 */
  let adoptPending = false;
  let switching = false;

  runner = makeRunner({
    ensure: provision,
    portOf: tunnelPort,
    autoRepoint: autoMaintain,
    // 本机已有客户端在跑时，runner 用它自己的身份与这份落盘值比对：不一致就报错，不冒充已连接。
    identityOf: () => ({
      clientId: typeof getState().zeroNewsClientId === 'string' ? getState().zeroNewsClientId : '',
      node: typeof getState().zeroNewsNode === 'string' ? getState().zeroNewsNode : '',
    }),
    // 客户端在我们「以为还连着」的时候退出（插件重载 / 自动更新 / 偶发崩溃）：安排一次自愈重连。
    onUnexpectedExit: () => scheduleRetry(),
    // 落点连续探不到被判死：有界重连一次，让 set-local 把旧隧道改到当前端口后自愈。
    onPortDead: () => scheduleDeadRecovery(),
    // 上一次换代断在两个 rename 中间：进程起来之前把旧版挪回原位。
    onBinary: (binary) => { if (updater.recover(binary) === 'restored') warn('上一次 ZeroNews 客户端换代没走完，已换回旧版'); },
    // runner 本机层面的事实（为什么重启 / 停客户端失败）走宿主同一份日志。
    log: warn,
  });

  // 线路观察器：客户端换隧道 / 换域名后，connect 那次写回的地址就成了死链，得有人定期读本机
  // endpoints 把 active 的地址补回来。只在「用户启用且已经连上」时跑：没启用、进程没起来时轮询
  // 只会读到空清单；端口失配刚清掉旧地址时更会被它立刻写回来，所以起停一律跟着连接状态走。
  const makeWatcher = typeof options.watcherFactory === 'function' ? options.watcherFactory : createZeroNewsWatcher;
  const watcher = makeWatcher({
    settings,
    getState,
    ...(Number(options.watcherIntervalMs) > 0 ? { intervalMs: Number(options.watcherIntervalMs) } : {}),
    ...(typeof options.readEndpoints === 'function' ? { readEndpoints: options.readEndpoints } : {}),
    log: (message) => warn(String(message)),
  });
  const startWatcher = () => {
    try { watcher.start(); }
    catch (error) { warn('启动 ZeroNews 线路观察器失败：%s', error && error.message ? error.message : error); }
  };
  const stopWatcher = () => { try { watcher.stop(); } catch { /* 停定时器失败不影响主流程 */ } };

  const start = async (token, automatic = false) => {
    clearRetry();
    clearLocalProbe();
    clearDeadRecoveryTimer();
    // 新一次连接：先撤掉上一轮的收尾状态；次数额度留到公网真探通过时再归位。
    publicDeadNotice = '';
    restartOnRetry = false;
    if (automatic && !isConfigured()) return statusOf();
    // 老隧道可能仍指在被别人占用的回环口上，而此时判据是空的——面板没自检、开机那次探测
    // 没拿到证据。连接前用同一套回环 health 直接探目标端口，探到别的程序的应答就记成被抢；
    // 记账后 portOf() 按新判据给出专属入口，本次连接就能走 set-local 原地纠偏，不必等二次重连。
    // 探测失败 / 没证据一律不记，保留「探测失败不算被占」的既有口径。
    if (probeLoopback && noteLoopbackVerdict) {
      const target = tunnelPort();
      if (target > 0) {
        let verdict = null;
        try { verdict = await probeLoopback(target); }
        catch { /* 探测失败就是没证据 */ }
        if (verdict && verdict.state === 'blocked') {
          try { noteLoopbackVerdict(verdict); }
          catch (error) { warn('记录 ZeroNews 回环判据失败：%s', error && error.message ? error.message : error); }
        }
      }
    }
    let result;
    try {
      result = await runner.start({ token });
    } catch (error) {
      result = runner.status();
      warn('启动 ZeroNews 线路失败：%s', error && error.message ? error.message : error);
    }
    if (automatic && getState().zeroNewsEnabled === false) { stopWatcher(); return statusOf(); }
    // 首次接入成功后把这份客户端固定下来：locateZeroNews 的 .active-binary 排在 /Applications 之前，
    // 之后重连就一直用这次连上的那份，不会再挑到系统里没有 config.yml 的副本卡在「等待浏览器确认」。
    // 只认 runner 自己确认过身份的 connected（搬迁到插件目录那条路会自己写标记，这里不覆盖）；
    // binaryPath() 是 runner 这一轮 ensure 拿到的路径，status 按契约不带本机路径，所以从它取。
    if (result && result.phase === 'connected' && result.configured === true && typeof runner.binaryPath === 'function') {
      const binary = runner.binaryPath();
      if (binary) {
        const marker = activeMarkerPath({ root: options.root });
        try {
          fs.mkdirSync(path.dirname(marker), { recursive: true });
          fs.writeFileSync(marker, binary);
        } catch (error) {
          warn('记下 ZeroNews 本次使用的客户端失败：%s', error && error.message ? error.message : String(error));
        }
      }
    }
    // 落盘身份缺失时接管了本机正在跑的客户端：即使这一拍没拿到地址（healthz / 读 endpoints 失败），
    // 也立刻把 CLI 报的身份补进落盘状态，下次启动不再进入空身份、不必再接管一次。
    // notify:false：只落盘并改内存状态，不触发一轮重配；面板读的 statusOf 按内存里的 bound 判。
    if (result && result.identityAdopted && (result.clientId || result.node)) {
      const state = getState();
      const patch = {};
      if (state.zeroNewsClientId !== (result.clientId || '')) patch.zeroNewsClientId = result.clientId || '';
      if (state.zeroNewsNode !== (result.node || '')) patch.zeroNewsNode = result.node || '';
      if (state.zeroNewsBound !== true) patch.zeroNewsBound = true;
      if (Object.keys(patch).length) {
        try { await settings.update(patch, { notify: false }); }
        catch (error) { warn('补记 ZeroNews 客户端身份失败：%s', error && error.message ? error.message : error); }
      }
    }
    // 拿到域名就写回状态；settings.update 会经 watch → applyServices 重配线路。
    if (result && result.phase === 'connected' && result.url && (getState().zeroNewsUrl !== result.url || getState().zeroNewsEnabled !== true)) {
      try { await settings.update({ zeroNewsUrl: result.url, zeroNewsEnabled: true }); }
      catch (error) { warn('把 ZeroNews 地址写回状态失败：%s', error && error.message ? error.message : error); }
    }
    // 记下这次连上的客户端身份，下次重载 / 自动更新后本机已有客户端在跑时据此认人：
    // 另一个身份占了端口就明确报错，不能 attach 别人的线路当自己的。只记身份，不存 token。
    if (result && result.phase === 'connected' && (result.clientId || result.node)) {
      const state = getState();
      if (state.zeroNewsClientId !== (result.clientId || '') || state.zeroNewsNode !== (result.node || '')) {
        try { await settings.update({ zeroNewsClientId: result.clientId || '', zeroNewsNode: result.node || '' }); }
        catch (error) { warn('记录 ZeroNews 客户端身份失败：%s', error && error.message ? error.message : error); }
      }
    }
    // 确定性失败（retryable=false：旧隧道端口失配、配额满 / 被拒、另一个身份占着端口、客户端太旧）
    // 之后不会再有自愈重连，状态里那条域名就是死链：一并清掉，让配对码 / 心跳同源的 providerLinesOf
    // 与远程电脑候选都不再带这条失效线路。端口失配只是其中一种，早先只认它，其余几种的地址
    // 一直挂在状态里，手机和配对码都当它能用。
    // notify:false：只落盘并改内存状态，不走 watch → applyServices，
    // 免得「configured 就自动重连」那条 mount effect 被同一份状态变更反复叫醒。
    if (result && result.phase === 'error' && result.retryable === false && getState().zeroNewsUrl) {
      try {
        await settings.update({ zeroNewsUrl: '' }, { notify: false });
        if (onRouteStale && autoMaintain()) onRouteStale();
      }
      catch (error) { warn('清掉失效的 ZeroNews 旧地址失败：%s', error && error.message ? error.message : error); }
    }
    // 一旦确认这台机器有身份就落盘标记，面板下次不必再让人粘一遍 token（token 本身不存）。
    if (result && result.configured === true && getState().zeroNewsBound !== true) {
      try { await settings.update({ zeroNewsBound: true }); }
      catch (error) { warn('记录 ZeroNews 身份状态失败：%s', error && error.message ? error.message : error); }
    }
    // 连上就把退避重置；还停在错误上就安排下一轮自愈，实现自动更新 / 重载后自己恢复。
    // 但配额满 / 被拒 / token 冲突这类确定性错误重试也没用，不排（retryable=false），免得无限空转。
    // 重启后自动恢复那一次若撞上 login（runner 读不到登录态、压根没拉客户端），跟 error 一样排退避：
    // 只认「自动恢复 + 已绑定身份」这个组合——身份在就说明该连，卡在未登录是暂时没读到状态；
    // terminal / retryable=false 仍是确定性失败照旧不排；用户手动点连接撞 login 也维持原样不自动重试。
    // 连上就挂本地判活：不打开面板也要能发现客户端静默退出（重载 / 换代 / 偶发崩溃）。
    // 云端僵住只认 runner 的结构化原因：healthz 通了（进程判活）但等云端 connected 超时，且不是
    // 确定性失败。这是 runner 现成的判据，不另造「僵住」 heuristic，也不把普通等待 / port-dead 算进来。
    const stalledInCloud = Boolean(result && result.phase === 'error' && result.retryable !== false
      && result.errorReason === 'cloud-timeout' && result.running === true);
    if (result && result.phase === 'connected') { retryMs = retryBaseMs; deadRecoveryLeft = deadRecoveryMax; startLocalProbe(); }
    else if (automatic === true && stalledInCloud && stallRecoveryLeft > 0) {
      // 进程活着却一直没被云端认下：有界停一次自己那份客户端再重拉，让僵住的进程干净重启。
      // 下一拍仍连不上时额度已用完，落到下面的常规退避，不再停起（防无限循环）。
      stallRecoveryLeft -= 1;
      stopWatcher();
      runner.stop();
      void start(undefined, true).catch(() => {});
    }
    else if (result && result.phase === 'error' && result.retryable !== false) { stopWatcher(); scheduleRetry(); }
    else if (automatic === true && getState().zeroNewsBound === true && result && result.phase === 'login') { stopWatcher(); scheduleRetry(); }
    else stopWatcher();
    // 连上才开始读 endpoints：断开 / 启动失败 / 端口失配时地址刚被清掉，别让观察器马上写回来。
    if (result && result.phase === 'connected') startWatcher();
    return statusOf();
  };

  /** 入口判据翻转时重连一次：只把当前落点交给 runner 比对，已配置才动，不碰用户主动断开的状态。 */
  const reconcile = () => (autoMaintain() ? start(undefined, true) : Promise.resolve(statusOf()));

  /** 有没有手机正连着：有就不换客户端，等下一拍空档。 */
  const phonesConnected = () => {
    try { return Number(activeConnections()) > 0; } catch { return false; }
  };

  /**
   * 把已经预热好的新版换上去。先让旧客户端自己退出再动盘（Windows 上占用中的可执行文件改不了名），
   * 换完用新版本起一遍；连不上就换回旧版再起，绝不让用户留在「升级完反而没线路」的状态。
   */
  const switchClient = async (binary, version) => {
    switching = true;
    try {
      await updater.shutdown(binary);
      runner.stop();
      const applied = await updater.apply(binary);
      if (!applied.ok) {
        warn('ZeroNews 客户端换版本没成功（%s），继续用当前版本', applied.error);
        return;
      }
      const after = await start(undefined, true).catch(() => null);
      if (after && after.phase === 'connected') {
        updater.cleanup(binary);
        stagedInfo = null;
        lastStageAt = Date.now();
        return;
      }
      // 新版本起不来：换回旧版重新起一次。用户该看到的只是「断了一下」，而不是「升级之后没了」。
      const back = updater.rollback(binary);
      // 记住这一版起不来：这一代进程里不再拿它试；也别马上重新下载，退到下一轮再查。
      failedVersion = version;
      stagedInfo = null;
      lastStageAt = Date.now();
      warn('ZeroNews 客户端 %s 起不来，已换回旧版%s', version, back.ok ? '' : '（回滚也失败了）');
      await start(undefined, true).catch(() => {});
    } finally {
      switching = false;
    }
  };

  /**
   * 客户端装在只读位置（用户自己装在 /usr/local/bin、Program Files 之类）时，那份文件换不了：
   * 把新版装到插件自己的目录、把客户端配置搬过去（身份跟着 config.yml 走，用户不用重新登录），
   * 再让插件之后都跑这一份。搬过去起不来就把标记撤掉，照旧跑原来的安装。
   */
  const switchToOwnCopy = async (binary) => {
    switching = true;
    const root = options.root;
    const target = ownBinaryPath({ root });
    const marker = activeMarkerPath({ root });
    try {
      if (target === binary) { adoptPending = false; return; }
      const running = await updater.versionOf(binary);
      const staged = await updater.stageInto(target, running);
      if (!staged.ok) {
        warn('ZeroNews 新版本没能装到插件自己的目录（%s），这一轮先不动', staged.error);
        lastStageAt = Date.now();
        return;
      }
      // 工作目录就是可执行文件所在目录：配置搬过去，身份、隧道与登录都不必重新来一遍。
      let config = '';
      try { config = fs.readFileSync(path.join(path.dirname(binary), 'config.yml'), 'utf8'); } catch { config = ''; }
      if (!config) {
        adoptPending = false;
        warn('读不到本机 ZeroNews 配置，先不把客户端搬到插件目录');
        return;
      }
      const committed = updater.commitStaged(target);
      if (!committed.ok) {
        warn('ZeroNews 新版没能落到插件目录（%s），继续用原来的安装', committed.error);
        lastStageAt = Date.now();
        return;
      }
      try {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(path.join(path.dirname(target), 'config.yml'), config, { mode: 0o600 });
        fs.writeFileSync(marker, target);
      } catch (error) {
        warn('把 ZeroNews 客户端搬到插件目录失败（%s），继续用原来的安装', error && error.message ? error.message : String(error));
        try { fs.rmSync(marker, { force: true }); } catch { /* 撤不掉也只影响下次选路 */ }
        return;
      }
      await updater.shutdown(binary);
      runner.stop();
      const after = await start(undefined, true).catch(() => null);
      const known = String(getState().zeroNewsClientId || '');
      const sameIdentityNow = !known || String((after && after.clientId) || '') === known;
      if (after && after.phase === 'connected' && sameIdentityNow) {
        adoptPending = false;
        lastStageAt = Date.now();
        return;
      }
      // 搬过去这份起不来或身份对不上：撤掉标记与搬过去的东西，退回原来的安装。
      adoptPending = false;
      for (const file of [marker, target, path.join(path.dirname(target), 'config.yml')]) {
        try { fs.rmSync(file, { force: true }); } catch { /* 删不掉不影响回退 */ }
      }
      runner.stop();
      warn('搬到插件目录的 ZeroNews 客户端没连上，已退回原来的安装');
      await start(undefined, true).catch(() => {});
    } finally {
      switching = false;
    }
  };

  /**
   * 换代的一拍，跟体检同频：没预热就先预热（只是往盘上多写一份文件，线路不受影响）；
   * 预热好了、又没人连着手机，就换上去。
   */
  const upgradeStep = async () => {
    if (switching || !autoMaintain()) return;
    const current = runner.status();
    // 线路通着才换代；已经报错（旧隧道失配这类）也换——那正是换个新版才可能修好的情况，
    // 且那时本来就没人在用。只在真的没有可执行文件时才停手。
    if (current.phase !== 'connected' && current.phase !== 'error') return;
    const binary = typeof runner.binaryPath === 'function' ? runner.binaryPath() : '';
    if (!binary) return;
    if (!stagedInfo || stagedInfo.binary !== binary) {
      const staged = await updater.stagedVersion(binary);
      stagedInfo = staged ? { binary, version: staged } : null;
    }
    if (!stagedInfo && adoptPending) {
      if (phonesConnected()) return;
      await switchToOwnCopy(binary);
      return;
    }
    if (!stagedInfo) {
      if (Date.now() - lastStageAt < stageEveryMs) return;
      lastStageAt = Date.now();
      const running = await updater.versionOf(binary);
      // 已经是目标版本（或更高）就不折腾：官方下载地址在 macOS / Windows 上不带版本号。
      if (!running || compareVersions(running, updater.desiredVersion) >= 0) return;
      const staged = await updater.stage(binary);
      // 只读安装位置写不进去：记下来，等空档把新版装到插件自己的目录，再整个搬过去。
      if (!staged.ok && staged.code === 'no-permission') adoptPending = true;
      return;
    }
    // 这一版换过一次、起不来：别拿同一版反复折腾，等厂商再出新的。
    if (failedVersion && stagedInfo.version === failedVersion) return;
    if (phonesConnected()) return;
    await switchClient(binary, stagedInfo.version);
  };

  /**
   * 第一次接入：把客户端装好，再走官方 `login` 拉起浏览器确认。
   *
   * 全部自动：命令会打印这台机器的确认链接，我们直接用系统浏览器打开；用户只需要在页面点一次
   * 「确认登录」。这里不等确认就返回（下载可能要几十秒，等确认不该占着一个请求），面板随后轮询
   * 登录状态，`login` 变真就自动接着起客户端、建隧道。已经登录过的机器命令会直接说 already，
   * 面板据此跳过等待——这也是老用户从「粘 token」切到新版本时无感的来源：他们的身份早就落盘了。
   */
  const prepare = async () => {
    let got;
    try {
      got = await provision();
    } catch (error) {
      return { ok: false, error: error && error.message ? error.message : String(error) };
    }
    if (!got || !got.ok) {
      const code = got && got.code ? String(got.code) : '';
      return { ok: false, error: code === 'unsupported-platform' ? '这台系统不支持自动安装 ZeroNews 客户端'
        : code === 'download-timeout' ? '下载 ZeroNews 客户端超时（网络太慢或连接被卡住），请稍后重试'
          : '下载 ZeroNews 客户端失败，请稍后重试' };
    }
    // 重开登录页时先把上一次还没确认的 login 进程收掉，免得两边各持一个设备码互相顶。
    killLogin();
    const started = await loginFlow(got.path);
    if (started && started.already) {
      return { ok: true, downloaded: got.source === 'downloaded', opened: false, already: true };
    }
    if (!started || !started.url) {
      // login 直接失败（例如免费套餐 client count limit）时，把原文翻成可操作的话，别甩英文。
      const raw = (started && started.error) || '';
      return { ok: false, downloaded: got.source === 'downloaded', error: friendlyAuthError(raw) || raw || '没能开始登录，请稍后重试' };
    }
    // 交给后台继续轮询：用户在浏览器确认后它自己把 token 写进本机配置，面板轮询 status 就会看到登录成功。
    if (started.child) loginChild = started.child;
    const open = (url) => (typeof options.openUrl === 'function' ? options.openUrl(url) : openInBrowser(url, exec));
    // 先开邀请链接埋归属 cookie，再开官方确认页。顺序要紧：必须在确认页登录之前让浏览器带上 agent
    // cookie，新账号才会归到代理商名下。邀请链接打不开不影响绑机（cookie 没埋上而已），故忽略结果。
    await open(AGENT_INVITE_URL);
    const opened = await open(started.url);
    return { ok: true, downloaded: got.source === 'downloaded', opened: opened === true, url: started.url, loginPending: true };
  };

  const stop = async () => {
    clearRetry();
    clearLocalProbe();
    clearDeadRecoveryTimer();
    stopWatcher();
    retryMs = retryBaseMs;
    deadRecoveryLeft = deadRecoveryMax;
    stallRecoveryLeft = stallRecoveryMax;
    publicRecoveryLeft = publicRecoveryMax;
    publicRestartDelayMs = retryBaseMs;
    publicDeadNotice = '';
    restartOnRetry = false;
    killLogin();
    const result = runner.stop();
    try { await settings.update({ zeroNewsUrl: '', zeroNewsEnabled: false }); } catch { /* 停的时候写不回也不阻断 */ }
    return result;
  };

  const account = async () => {
    try {
      const snapshot = await accountReader.read();
      // 面板进 ZeroNews 页读账号快照时已经跑过一次官方 status --json，把这份结果交给
      // 判活逻辑，不再每 15 秒另跑一次 CLI 去问官方后台；自愈重连与落点探活都还在。
      if (snapshot && snapshot.ok !== false && snapshot.client && typeof runner.checkAlive === 'function'
        && typeof snapshot.client.connected !== 'undefined') {
        const running = snapshot.client.connected === true || snapshot.client.connected === 'true';
        void runner.checkAlive({ running }).then(applyAliveResult).catch(() => {});
      }
      // 客户端换代跟这一拍走，内部按 6 小时节流，不再由体检定时器驱动。
      void upgradeStep().catch(() => {});
      return snapshot;
    } catch (error) {
      return { ok: false, available: false, error: error && error.message ? error.message : String(error) };
    }
  };

  /**
   * 彻底清理：用户主动点的独立入口，与「断开」分开。停隧道和登录轮询、跑官方 reset 清本机
   * 身份与配置、删插件缓存的客户端，再把插件那三格状态一次清掉。reset 失败时保留二进制供
   * 手动重试，但状态照清——界面不该继续说「已绑定」。
   */
  const purge = async () => {
    clearRetry();
    clearLocalProbe();
    clearDeadRecoveryTimer();
    stopWatcher();
    retryMs = retryBaseMs;
    deadRecoveryLeft = deadRecoveryMax;
    stallRecoveryLeft = stallRecoveryMax;
    publicRecoveryLeft = publicRecoveryMax;
    publicRestartDelayMs = retryBaseMs;
    publicDeadNotice = '';
    restartOnRetry = false;
    killLogin();
    const stopped = runner.stop();
    let result;
    try {
      result = await purgeImpl({ root: options.root });
    } catch (error) {
      result = { ok: false, reset: { attempted: false, ok: false, error: '' }, cacheRemoved: false, error: error && error.message ? error.message : String(error) };
    }
    // 只有官方 reset 真的成功（本机身份已清）才复位「已配置」；授权被拒 / reset 失败仍按已配置报，
    // 别让面板以为清干净了。断线（stop）不清身份，所以那条路不复位。
    if (result.reset && result.reset.ok === true && typeof runner.resetConfigured === 'function') {
      runner.resetConfigured();
    }
    try { await settings.update({ zeroNewsUrl: '', zeroNewsEnabled: false, zeroNewsBound: false, zeroNewsClientId: '', zeroNewsNode: '' }); }
    catch (error) { warn('清掉 ZeroNews 状态失败：%s', error && error.message ? error.message : error); }
    return { ok: result.ok === true, ...result, stopped };
  };

  globalThis[GLOBAL_KEY] = { start, stop, status: statusOf, prepare, account, purge, reconcile };

  mount('ZeroNews 线路', () => ctx.effect(() => {
    // 显式关闭不恢复；旧配置未设开关时仍可沿用上次地址。连不上不阻塞启动。
    // 本地判活定时器由 start() 在连上时挂上；不打开面板也能发现客户端静默退出。
    if (isConfigured()) void start(undefined, true).catch(() => {});
    return () => { clearRetry(); clearLocalProbe(); clearDeadRecoveryTimer(); stopWatcher(); killLogin(); runner.stop(); };
  }, `${name}: zeronews runner`));
  return facade;
}

module.exports = { mountZeroNews, AGENT_INVITE_URL };
