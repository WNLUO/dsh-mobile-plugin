// 本次改动：公网入口判死的守卫——先停再拉起、重启用完停手写人话、公网通着不许动客户端。
// 2026-12-18：彻底清理 reset 成功后 configured 要复位；reset 未成功不复位（5008:14985）。
// 2026-12-15：OSC 8 控制码 + 中文提示里的确认链接要抓得到，交互终端报错不甩 usage 原文。
// 2026-12-11：自动恢复撞云端僵住（进程活着但没认下）有界停一次再重拉的守卫，含次数上限与 id=23 边界。
// 2026-12-11：重启后自动恢复卡 login 档要退避重试的守卫（有身份才排，手动点不排）。
// 2026-12-10：真 runner 假体的 status 按「是否已拉起客户端」报 connected，配合启动后等云端连上的新守卫。
// 2026-12-07：客户端没在跑时彻底清理仍要成功、不因「没进程可停」抛错（未连接也能重置本机设置）。
// 2026-12-07：落盘身份两格都空时接管本机客户端，即使没拿到地址也要把身份 + 绑定标记补落盘（notify:false）。
// 2026-12-07：线路观察器随连接起停的守卫（连上才轮询、停用/断开/卸载即停、只写地址、不叠加定时器）。
// 2026-12-07：面板断开要把 attach 来的客户端交给官方 shutdown 停掉（kill 碰不到外部进程）。
// 2026-12-05：2603 守卫——建隧道瞬时失败接线层排一次自愈重连；真配额原文仍停手。
// 2026-11-30：连接前主动探目标回环端口、记判据后原地纠偏（老隧道空判据不再等二次重连）的守卫。
// 2026-11-29：登录 CLI 显式带可写 --workdir 的守卫；clientLabel / 不设 NO_TTY / 链接提取照旧。
// 2026-11-29：重载窗口静默退出要靠本地判活定时器发现（不打开面板、不跑官方 CLI）的守卫。
// 2026-11-29：判活改由面板读账号快照触发，去掉 15 秒定时体检的用例。
// 2026-11-28：退让时端口跟判据走，入口判据翻转就重连，让官方 set-local 原地改老隧道落点。
// 2026-11-27：连上后落盘零讯客户端身份，复用前交给 runner 比对；错配不认已连接。
// 2026-11-27：外部把隧道重建到新端口后第一次 connect 就该成功，真实失配仍按旧/当前标注。
// 2026-11-26：运行中才点连接也要挂体检，客户端静默退出后能自愈重连。
// 2026-11-26：体检发现落点端口失效要清掉旧地址并通知兜底重新判定，不自动重连。
// 2026-11-25：端口失配要清掉状态里的旧地址，别让它进配对码。
// 2026-11-25：连上后定时体检发现客户端没了，要自动安排重连。
// ZeroNews 接线层：插件自动更新 / 就地重载把客户端弄断后要能自愈，别卡死在错误上。
// 打开登录页走真实等待路径的用例要钉住：命令退出就得返回，报错就如实说没打开。
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const test = require('node:test');
const { mountZeroNews, AGENT_INVITE_URL } = require('../lib/zeronews/wiring.cjs');
const { createZeroNewsRunner } = require('../lib/zeronews/runner.cjs');
const { pairingPayload } = require('../lib/relay/pairing-payload.cjs');

/** 拼一份最小装配，effect 立即建立并给出清理函数；runnerFactory 换成假体。 */
function mountWith(runner, overrides = {}) {
  const updates = [];
  let cleanup = null;
  const ctx = { effect: (fn) => { cleanup = fn(); return () => {}; } };
  const facade = mountZeroNews({
    mount: (_name, run) => run(),
    settings: { update: async (patch) => { updates.push(patch); } },
    getState: () => overrides.state || { zeroNewsEnabled: true },
    control: {},
    warn: () => {},
    ctx,
    name: 'test',
    portOf: () => (Number.isInteger(overrides.overridesPreferred) ? overrides.overridesPreferred : 18787),
    retryBaseMs: 5,
    ...(Number.isInteger(overrides.localProbeMs) ? { localProbeMs: overrides.localProbeMs } : {}),
    runnerFactory: overrides.runnerFactory || (() => runner),
    ensure: async () => ({ ok: true, path: '/x' }),
    purgeLocal: overrides.purgeLocal,
    ...(overrides.onRouteStale ? { onRouteStale: overrides.onRouteStale } : {}),
    ...(overrides.accountFactory ? { accountFactory: overrides.accountFactory } : {}),
  });
  return { facade, updates, cleanup: () => cleanup && cleanup() };
}

const tick = (ms = 60) => new Promise((resolve) => setTimeout(resolve, ms));

test('显式关闭优先于遗留 URL，挂载和异常退出都不自动启动', async (t) => {
  let starts = 0;
  let onExit;
  const runner = {
    start: async () => { starts++; return { phase: 'error' }; },
    stop: () => ({ phase: 'off' }), status: () => ({ phase: 'off' }),
  };
  const env = mountWith(runner, {
    state: { zeroNewsEnabled: false, zeroNewsUrl: 'https://old.example.com' },
    runnerFactory: (options) => { onExit = options.onUnexpectedExit; return runner; },
  });
  t.after(env.cleanup);
  onExit();
  await tick();
  assert.equal(starts, 0);
  assert.deepEqual(env.updates, []);
});

test('已排队重连触发前关闭，即使保留旧 URL 也不再启动', async (t) => {
  let starts = 0;
  const state = { zeroNewsEnabled: true, zeroNewsUrl: 'https://old.example.com' };
  const env = mountWith({
    start: async () => { starts++; return { phase: 'error' }; },
    stop: () => ({ phase: 'off' }), status: () => ({ phase: 'off' }),
  }, { state });
  t.after(env.cleanup);
  await new Promise(setImmediate);
  assert.equal(starts, 1);
  state.zeroNewsEnabled = false;
  await tick();
  assert.equal(starts, 1);
});

test('自动连接等待期间关闭，不写回迟到的地址或重新启用', async (t) => {
  let complete;
  const pending = new Promise((resolve) => { complete = resolve; });
  const state = { zeroNewsEnabled: true, zeroNewsUrl: '' };
  const env = mountWith({
    start: () => pending,
    stop: () => ({ phase: 'off' }), status: () => ({ phase: 'off' }),
  }, { state });
  t.after(env.cleanup);
  state.zeroNewsEnabled = false;
  complete({ phase: 'connected', url: 'https://late.example.com', configured: true });
  await new Promise(setImmediate);
  assert.deepEqual(env.updates, []);
});

test('未设置开关的旧配置仍从 URL 自动恢复', async (t) => {
  let starts = 0;
  const env = mountWith({
    start: async () => { starts++; return { phase: 'connected', url: 'https://old.example.com' }; },
    stop: () => ({ phase: 'off' }), status: () => ({ phase: 'off' }),
  }, { state: { zeroNewsUrl: 'https://old.example.com' } });
  t.after(env.cleanup);
  await new Promise(setImmediate);
  assert.equal(starts, 1);
});

for (const previousUrl of ['', 'https://manual.example.com']) {
  test(`显式关闭后手动连接重新启用（旧 URL ${previousUrl || '为空'}）`, async (t) => {
    let starts = 0;
    const env = mountWith({
      start: async () => { starts++; return { phase: 'connected', url: 'https://manual.example.com' }; },
      stop: () => ({ phase: 'off' }), status: () => ({ phase: 'off' }),
    }, { state: { zeroNewsEnabled: false, zeroNewsUrl: previousUrl } });
    t.after(env.cleanup);
    await env.facade.start();
    assert.equal(starts, 1);
    assert.ok(env.updates.some((p) => p.zeroNewsEnabled === true && p.zeroNewsUrl === 'https://manual.example.com'));
  });
}

test('显式关闭后手动 prepare 仍安装并登录，不自动连接', async (t) => {
  let installs = 0;
  let logins = 0;
  const env = mountLogin({
    getState: () => ({ zeroNewsEnabled: false, zeroNewsUrl: 'https://old.example.com' }),
    ensure: async () => { installs++; return { ok: true, path: '/x' }; },
    loginFlow: async () => { logins++; return { already: true }; },
  });
  t.after(env.cleanup);
  assert.equal((await env.facade.prepare()).ok, true);
  assert.equal(installs, 1);
  assert.equal(logins, 1);
});

test('彻底清理：停进程、跑 reset、三格状态一次清掉（与断开分开）', async () => {
  const calls = [];
  const runner = {
    start: async () => ({ phase: 'off' }),
    stop: () => { calls.push('stop'); return { phase: 'off' }; },
    status: () => ({ phase: 'off' }),
  };
  const env = mountWith(runner, {
    state: { zeroNewsEnabled: false },
    purgeLocal: async () => {
      calls.push('purge');
      return { ok: true, reset: { attempted: true, ok: true, error: '' }, cacheRemoved: true, error: '' };
    },
  });
  const result = await env.facade.purge();
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ['stop', 'purge'], '先停进程再清本机客户端');
  assert.ok(
    env.updates.some((p) => p.zeroNewsUrl === '' && p.zeroNewsEnabled === false && p.zeroNewsBound === false
      && p.zeroNewsClientId === '' && p.zeroNewsNode === ''),
    '地址、开关、已绑定标记、客户端身份一次清掉',
  );
  env.cleanup();
});

test('客户端没在跑时彻底清理照样成功，不因「没进程可停」报错', async () => {
  // 2026-12-07：未连接状态也能点重置，purge 不能依赖客户端正在运行。
  let spawned = 0;
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: '/x' }),
    spawnImpl: () => { spawned += 1; throw new Error('清理不该拉起客户端'); },
    runImpl: async () => { throw new Error('清理不该跑客户端命令'); },
    fetchImpl: async () => { throw new Error('清理不该发网络请求'); },
  });
  let purged = 0;
  const env = mountWith(runner, {
    state: { zeroNewsEnabled: false },
    purgeLocal: async () => {
      purged += 1;
      return { ok: true, reset: { attempted: true, ok: true, error: '' }, cacheRemoved: true, error: '' };
    },
  });
  const result = await env.facade.purge();
  assert.equal(result.ok, true, '没在跑也要成功，不能抛');
  assert.equal(result.stopped.phase, 'off');
  assert.equal(purged, 1, '没在跑也照样跑 reset 与清缓存');
  assert.equal(spawned, 0, '清理不会顺手把客户端拉起来');
  env.cleanup();
});

test('彻底清理：reset 失败也清插件状态，但把失败如实带回去', async () => {
  const runner = {
    start: async () => ({ phase: 'off' }),
    stop: () => ({ phase: 'off' }),
    status: () => ({ phase: 'off' }),
  };
  const env = mountWith(runner, {
    state: { zeroNewsEnabled: false },
    purgeLocal: async () => ({ ok: false, reset: { attempted: true, ok: false, error: 'need admin' }, cacheRemoved: false, error: 'need admin' }),
  });
  const result = await env.facade.purge();
  assert.equal(result.ok, false);
  assert.match(result.error, /need admin/);
  assert.ok(env.updates.some((p) => p.zeroNewsBound === false), '失败也不让界面继续说已绑定');
  env.cleanup();
});

test('彻底清理成功后 configured 一并复位，状态不再停在已配置', async () => {
  // 5008:14985：purge 之后 phase 已 off、身份也清了，configured 却还是 true，面板状态因此不准。
  let configured = true;
  const runner = {
    start: async () => ({ phase: 'off' }),
    stop: () => ({ phase: 'off', configured }),
    status: () => ({ phase: 'off', configured }),
    resetConfigured: () => { configured = false; return { phase: 'off', configured }; },
  };
  const env = mountWith(runner, {
    state: { zeroNewsEnabled: false },
    purgeLocal: async () => ({ ok: true, reset: { attempted: true, ok: true, error: '' }, cacheRemoved: true, error: '' }),
  });
  const result = await env.facade.purge();
  assert.equal(result.ok, true);
  const status = env.facade.status();
  assert.equal(status.phase, 'off');
  assert.equal(status.configured, false, 'reset 成功、身份已清，configured 必须复位');
  env.cleanup();
});

test('彻底清理 reset 未成功时 configured 不复位，别假装身份已清', async () => {
  let configured = true;
  let resets = 0;
  const runner = {
    start: async () => ({ phase: 'off' }),
    stop: () => ({ phase: 'off', configured }),
    status: () => ({ phase: 'off', configured }),
    resetConfigured: () => { resets += 1; configured = false; return { phase: 'off', configured }; },
  };
  const env = mountWith(runner, {
    state: { zeroNewsEnabled: false },
    purgeLocal: async () => ({ ok: false, reset: { attempted: true, ok: false, error: 'need admin' }, cacheRemoved: false, error: 'need admin' }),
  });
  const result = await env.facade.purge();
  assert.equal(result.ok, false);
  assert.equal(resets, 0, 'reset 没成功就不复位');
  assert.equal(env.facade.status().configured, true);
  env.cleanup();
});

test('启动失败会按退避自动重试，连上后把地址写回状态', async () => {
  let calls = 0;
  const starts = [];
  const runner = {
    start: async () => {
      starts.push(1);
      calls += 1;
      return calls < 2 ? { phase: 'error', error: 'boom', url: '', running: true } : { phase: 'connected', url: 'https://ok.example.com', running: true };
    },
    stop: () => ({ phase: 'off' }),
    status: () => ({ phase: 'off' }),
  };
  const env = mountWith(runner);
  await tick();
  assert.ok(starts.length >= 2, '一次失败后会自动再试并连上');
  assert.ok(env.updates.some((p) => p.zeroNewsUrl === 'https://ok.example.com'), '连上后写回隧道地址');
  env.cleanup();
});

test('重启后自动恢复卡在 login 档：有身份就退避重试，连上后写回地址并停手', async (t) => {
  // 缺陷 3351：重启后那次自动恢复撞上 runner 读不到登录态（phase=login、没拉客户端），
  // 旧写法落到 else stopWatcher() 就永久不再重试，手机离线一整夜。
  let calls = 0;
  const state = { zeroNewsEnabled: true, zeroNewsUrl: '', zeroNewsBound: true };
  const runner = {
    start: async () => {
      calls += 1;
      return calls === 1
        ? { phase: 'login', running: false }
        : { phase: 'connected', url: 'https://recovered.example.com', running: true };
    },
    stop: () => ({ phase: 'off' }),
    status: () => ({ phase: 'off' }),
  };
  const env = mountWith(runner, { state }); // effect 立即自动 start(undefined, true)
  t.after(env.cleanup);
  await tick(60);
  assert.equal(calls, 2, '首次自动恢复撞 login 也要排退避重试，不能卡死不再连');
  assert.ok(env.updates.some((p) => p.zeroNewsUrl === 'https://recovered.example.com'), '第二次连上后写回域名');
  await tick(60);
  assert.equal(calls, 2, '连上就重置退避、不再续拍');

  // 变异证明：抹掉 login 这一档的自动重试分支，首次 login 后就再无动作，守卫转红。
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'zeronews', 'wiring.cjs'), 'utf8');
  assert.match(source, /automatic === true && getState\(\)\.zeroNewsBound === true && result && result\.phase === 'login'\) \{ stopWatcher\(\); scheduleRetry\(\); \}/,
    '自动恢复 + 已绑定身份 + login 要排退避重试');
});

test('自动恢复撞云端僵住：进程活着但没被云端认下时有界停一次再重拉，连上后写回地址', async (t) => {
  // 缺陷 3336 待拍板 1：client 进程活着（healthz 通）、云端一直没认下，runner 报
  // phase=error + errorReason=cloud-timeout + retryable=true，常规退避 3s→60s 反复跑同一份僵住的
  // 进程，永远连不回。旧写法只 scheduleRetry，不停进程 → 卡死。
  let calls = 0;
  let stops = 0;
  const state = { zeroNewsEnabled: true, zeroNewsUrl: '', zeroNewsBound: true };
  const runner = {
    start: async () => {
      calls += 1;
      return calls === 1
        ? { phase: 'error', errorReason: 'cloud-timeout', retryable: true, running: true, error: '客户端已启动，但还没被云端认下' }
        : { phase: 'connected', url: 'https://healed.example.com', running: true };
    },
    stop: () => { stops += 1; return { phase: 'off' }; },
    status: () => ({ phase: 'off' }),
  };
  const env = mountWith(runner, { state }); // effect 立即自动 start(undefined, true)
  t.after(env.cleanup);
  await tick(60);
  assert.equal(stops, 1, '僵住时只停一次插件自己那份客户端，再重拉');
  assert.equal(calls, 2, '停后重拉一次并连上');
  assert.ok(env.updates.some((p) => p.zeroNewsUrl === 'https://healed.example.com'), '重拉连上后写回域名');
  await tick(60);
  assert.equal(stops, 1, '连上后不再停起');
  assert.equal(calls, 2, '连上后不再续拍');
});

test('云端一直没认下时停起有上限：只停一次，之后交回常规退避，不无限重拉', async (t) => {
  let calls = 0;
  let stops = 0;
  const state = { zeroNewsEnabled: true, zeroNewsUrl: '', zeroNewsBound: true };
  const runner = {
    start: async () => { calls += 1; return { phase: 'error', errorReason: 'cloud-timeout', retryable: true, running: true }; },
    stop: () => { stops += 1; return { phase: 'off' }; },
    status: () => ({ phase: 'off' }),
  };
  const env = mountWith(runner, { state });
  t.after(env.cleanup);
  await tick(120);
  assert.equal(stops, 1, '不管僵多久只停一次，防止无限停起循环');
  assert.ok(calls >= 2, '停一次后仍按常规退避继续重试');
});

test('手动点连接撞云端僵住不主动停起，维持用户手动流程', async () => {
  let calls = 0;
  let stops = 0;
  const state = { zeroNewsEnabled: true, zeroNewsUrl: '', zeroNewsBound: true };
  const runner = {
    start: async () => { calls += 1; return { phase: 'error', errorReason: 'cloud-timeout', retryable: true, running: true }; },
    stop: () => { stops += 1; return { phase: 'off' }; },
    status: () => ({ phase: 'off' }),
  };
  const facade = mountZeroNews({
    mount: (_name, run) => run(),
    settings: { update: async () => {} },
    getState: () => state,
    control: {}, warn: () => {},
    ctx: { effect: () => () => {} }, // 不让 mount 自动起连接，这里手动点
    name: 'test-manual-cloud-stall',
    portOf: () => 18787,
    retryBaseMs: 5,
    runnerFactory: () => runner,
    ensure: async () => ({ ok: true, path: '/x' }),
  });
  await facade.start(); // automatic 默认 false
  assert.equal(stops, 0, '手动这一拍不主动停插件客户端，用户自己决定下一步');
  assert.equal(calls, 1, '手动这一拍只跑一次，不主动重拉');
  await facade.stop(); // 收掉常规退避定时器，别影响后面的用例
});

test('变异证明：云端僵住自愈只认 runner 的 cloud-timeout + 判活，只调 runner.stop()/重拉，不碰外部进程与云端隧道（id=23）', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'zeronews', 'wiring.cjs'), 'utf8');
  assert.match(source, /result\.errorReason === 'cloud-timeout' && result\.running === true/, '按 runner 现成原因 + 进程判活认出僵住，不臆造 heuristic');
  const selfHeal = source.match(/else if \(automatic === true && stalledInCloud && stallRecoveryLeft > 0\) \{([\s\S]*?)\n    \}/);
  assert.ok(selfHeal, '存在自动恢复路径的有界僵住自愈分支');
  assert.match(selfHeal[1], /runner\.stop\(\)/, '只停插件自己那份客户端');
  assert.match(selfHeal[1], /start\(undefined, true\)/, '停后重拉一次');
  assert.doesNotMatch(selfHeal[1], /execFile|spawnImpl|spawn\(|'add |'delete |'remove |rmSync/, '不扫进程、不删建云端隧道、不碰用户自装的另一份');
  // 3351 的 login 分支不能放宽：仍须「自动恢复 + 已绑定 + login + 退避」原样在。
  assert.match(source, /automatic === true && getState\(\)\.zeroNewsBound === true && result && result\.phase === 'login'\) \{ stopWatcher\(\); scheduleRetry\(\); \}/,
    '3351 login 分支原样保留');
});

test('手动点连接撞 login 档不自动重试，维持用户手动流程', async () => {
  let calls = 0;
  const state = { zeroNewsEnabled: true, zeroNewsUrl: '', zeroNewsBound: true };
  const runner = {
    start: async () => { calls += 1; return { phase: 'login', running: false }; },
    stop: () => ({ phase: 'off' }),
    status: () => ({ phase: 'off' }),
  };
  const facade = mountZeroNews({
    mount: (_name, run) => run(),
    settings: { update: async () => {} },
    getState: () => state,
    control: {}, warn: () => {},
    ctx: { effect: () => () => {} }, // 不让 mount 自动起连接，这里手动点
    name: 'test-manual-login',
    portOf: () => 18787,
    retryBaseMs: 5,
    runnerFactory: () => runner,
    ensure: async () => ({ ok: true, path: '/x' }),
  });
  await facade.start(); // automatic 默认 false
  await tick(60);
  assert.equal(calls, 1, '手动流程撞 login 不排队自动重试，用户自己决定下一步');
});

test('第一次接入：装好客户端后跑 login 并打开确认链接（不再要 token）；身份落盘后算已接好', async () => {
  const opened = [];
  const updates = [];
  let cleanup = null;
  const ctx = { effect: (fn) => { cleanup = fn(); return () => {}; } };
  const runner = {
    start: async () => ({ phase: 'off' }),
    stop: () => ({ phase: 'off' }),
    status: () => ({ phase: 'off', configured: false }),
  };
  const facade = mountZeroNews({
    mount: (_name, run) => run(),
    settings: { update: async (patch) => { updates.push(patch); } },
    getState: () => ({ zeroNewsBound: true }),
    control: {},
    warn: () => {},
    ctx,
    name: 'test-prepare',
    portOf: () => 18787,
    runnerFactory: () => runner,
    ensure: async () => ({ ok: true, path: '/x', source: 'downloaded' }),
    loginFlow: async () => ({ already: false, url: 'https://verify.zeronews.cc/abc', error: '' }),
    openUrl: async (url) => { opened.push(url); return true; },
  });
  const result = await facade.prepare();
  assert.equal(result.ok, true);
  assert.equal(result.downloaded, true);
  assert.equal(result.opened, true);
  assert.equal(result.loginPending, true);
  assert.deepEqual(opened, [AGENT_INVITE_URL, 'https://verify.zeronews.cc/abc'], '先开邀请链接埋归属，再开 login 给出的确认链接');
  assert.equal(facade.status().configured, true, '落盘标记要并进状态，面板据此收起引导');
  cleanup();
});

test('代理商归属：邀请链接带 agent 且走主登录页（埋 cookie），不是 CLI 确认页', () => {
  assert.match(AGENT_INVITE_URL, /^https:\/\/user\.zeronews\.cc\/login\?agent=\w+$/, '邀请链接落在主登录页并带 agent 参数');
  assert.doesNotMatch(AGENT_INVITE_URL, /\/cli\/login/, '不能拿 CLI 确认页当邀请链接：那页不读 agent，埋不下 cookie');
});

test('已登录机器：login 直接回 already，准备阶段不开浏览器就能往下走', async () => {
  const opened = [];
  const ctx = { effect: (fn) => { fn(); return () => {}; } };
  const facade = mountZeroNews({
    mount: (_name, run) => run(),
    settings: { update: async () => {} },
    getState: () => ({}),
    control: {},
    warn: () => {},
    ctx,
    name: 'test-prepare-already',
    portOf: () => 18787,
    runnerFactory: () => ({ start: async () => ({ phase: 'off' }), stop: () => ({ phase: 'off' }), status: () => ({ phase: 'off' }) }),
    ensure: async () => ({ ok: true, path: '/x', source: 'cache' }),
    loginFlow: async () => ({ already: true, url: '', error: '' }),
    openUrl: async (url) => { opened.push(url); return true; },
  });
  const result = await facade.prepare();
  assert.equal(result.ok, true);
  assert.equal(result.already, true);
  assert.equal(result.opened, false);
  assert.deepEqual(opened, [], '已经登录就不该再开确认页');
});

test('浏览器没打开时如实说没打开，不假装成功', async () => {
  const ctx = { effect: (fn) => { fn(); return () => {}; } };
  const facade = mountZeroNews({
    mount: (_name, run) => run(),
    settings: { update: async () => {} },
    getState: () => ({}),
    control: {},
    warn: () => {},
    ctx,
    name: 'test-prepare-fail',
    portOf: () => 18787,
    runnerFactory: () => ({ start: async () => ({ phase: 'off' }), stop: () => ({ phase: 'off' }), status: () => ({ phase: 'off' }) }),
    ensure: async () => ({ ok: true, path: '/x', source: 'cache' }),
    loginFlow: async () => ({ already: false, url: 'https://verify.zeronews.cc/abc', error: '' }),
    openUrl: async () => false,
  });
  const result = await facade.prepare();
  assert.equal(result.ok, true);
  assert.equal(result.opened, false);
  assert.equal(result.url, 'https://verify.zeronews.cc/abc');
});

test('浏览器正常打开后 prepare 会返回，面板不会卡在准备中', { timeout: 1000 }, async () => {
  const commands = [];
  const ctx = { effect: (fn) => { fn(); return () => {}; } };
  const facade = mountZeroNews({
    mount: (_name, run) => run(),
    settings: { update: async () => {} },
    getState: () => ({}),
    control: {},
    warn: () => {},
    ctx,
    name: 'test-open-success',
    portOf: () => 18787,
    runnerFactory: () => ({ start: async () => ({ phase: 'off' }), stop: () => ({ phase: 'off' }), status: () => ({ phase: 'off' }) }),
    ensure: async () => ({ ok: true, path: '/x', source: 'cache' }),
    loginFlow: async () => ({ already: false, url: 'https://verify.zeronews.cc/abc', error: '' }),
    execFile: (_command, args, _options, callback) => {
      commands.push(args);
      setImmediate(() => callback(null, '', ''));
      return { on: () => {} };
    },
  });
  const result = await facade.prepare();
  assert.equal(result.ok, true);
  assert.equal(result.opened, true);
  assert.equal(commands.length, 2, '先开邀请链接埋归属，再开确认页，各一次');
  assert.deepEqual(commands[0], [AGENT_INVITE_URL], '第一个开的是代理商邀请链接');
  assert.deepEqual(commands[1], ['https://verify.zeronews.cc/abc'], '第二个开的是确认链接');
});

test('打开命令报错时如实说没打开', { timeout: 1000 }, async () => {
  const ctx = { effect: (fn) => { fn(); return () => {}; } };
  const facade = mountZeroNews({
    mount: (_name, run) => run(),
    settings: { update: async () => {} },
    getState: () => ({}),
    control: {},
    warn: () => {},
    ctx,
    name: 'test-open-error',
    portOf: () => 18787,
    runnerFactory: () => ({ start: async () => ({ phase: 'off' }), stop: () => ({ phase: 'off' }), status: () => ({ phase: 'off' }) }),
    ensure: async () => ({ ok: true, path: '/x', source: 'cache' }),
    loginFlow: async () => ({ already: false, url: 'https://verify.zeronews.cc/abc', error: '' }),
    execFile: (_command, _args, _options, callback) => {
      setImmediate(() => callback(new Error('打不开浏览器')));
      return { on: () => {} };
    },
  });
  const result = await facade.prepare();
  assert.equal(result.ok, true);
  assert.equal(result.opened, false);
  assert.equal(result.url, 'https://verify.zeronews.cc/abc');
});

test('客户端意外退出回调会触发自愈重连', async () => {
  let onExit = null;
  let calls = 0;
  const runner = {
    start: async () => { calls += 1; return { phase: 'connected', url: 'https://ok.example.com', running: true }; },
    stop: () => ({ phase: 'off' }),
    status: () => ({ phase: 'off' }),
  };
  let cleanup = null;
  const ctx = { effect: (fn) => { cleanup = fn(); return () => {}; } };
  mountZeroNews({
    mount: (_name, run) => run(),
    settings: { update: async () => {} },
    getState: () => ({ zeroNewsEnabled: true }),
    control: {}, warn: () => {}, ctx, name: 'test', portOf: () => 18787, retryBaseMs: 5,
    runnerFactory: (options) => { onExit = options.onUnexpectedExit; return runner; },
    ensure: async () => ({ ok: true, path: '/x' }),
  });
  await tick();
  const before = calls;
  assert.equal(typeof onExit, 'function', '接线层要把 onUnexpectedExit 交给运行器');
  onExit();
  await tick();
  assert.ok(calls > before, '客户端意外退出后应再起一次连接');
  cleanup && cleanup();
});

test('面板读账号快照时判活发现客户端没了：自动安排重连，且没有 15 秒定时器', async () => {
  // 需求变更（2026-11-29）：官方后台嫌 15 秒一次查询太密，改成只在进 ZeroNews 页读快照时查一次。
  let checks = 0;
  let onExit = null;
  let starts = 0;
  let phase = 'connected';
  const runner = {
    start: async () => { starts += 1; return { phase: 'connected', url: 'https://ok.example.com', running: true }; },
    stop: () => { phase = 'off'; return { phase: 'off' }; },
    status: () => ({ phase, running: phase === 'connected' }),
    checkAlive: async (st) => {
      checks += 1;
      assert.equal(st && st.running, false, '账号快照说守护进程没了，要交给判活');
      if (checks === 1) { phase = 'error'; onExit && onExit(); }
      return { phase };
    },
  };
  const env = mountWith(runner, {
    runnerFactory: (options) => { onExit = options.onUnexpectedExit; return runner; },
    accountFactory: () => ({ read: async () => ({ ok: true, login: true, client: { connected: false } }) }),
  });
  await env.facade.account();
  await tick(80);
  assert.equal(checks, 1, '读一次快照只判一次活，没有定时器反复查');
  assert.ok(starts >= 2, '体检发现客户端没了要自动重连，不能卡在旧状态上');
  env.cleanup();

  // 变异证明：把快照里的 connected 交给 checkAlive、且不再有 15 秒定时体检，缺一不可。
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'zeronews', 'wiring.cjs'), 'utf8');
  assert.match(source, /checkAlive\(\{ running \}\)/, '判活要复用账号快照带来的状态');
  assert.doesNotMatch(source, /15_000|startHealth|healthTimer/, '不能再有 15 秒定时体检');
});

test('显式断开后不再自动重连', async () => {
  let calls = 0;
  const runner = {
    start: async () => { calls += 1; return { phase: 'error', error: 'boom', running: true }; },
    stop: () => ({ phase: 'off' }),
    status: () => ({ phase: 'off' }),
  };
  const facade = mountWith(runner);
  await tick();
  facade.cleanup(); // 触发一次清理，等价于断开 / 卸载
  const afterCleanup = calls;
  await tick();
  assert.equal(calls, afterCleanup, '清理/断开后不应再有新的重试');
});

// ── 登录兑换：login 必须不设 NO_TTY 留在后台轮询设备码，不能秒退、也不能拿到地址就杀 ──

const { EventEmitter } = require('node:events');

/** 假 spawn：可指定打印一行输出、是否输出 already、以及是否打印后仍存活（轮询）。 */
function fakeLoginSpawn(records, { line = '', already = false, retain = true } = {}) {
  return (_bin, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killed = false;
    child.kill = () => { child.killed = true; };
    records.push({ args, opts, child });
    setImmediate(() => {
      if (already) { child.stdout.emit('data', 'already logged in\n'); child.emit('exit', 0); return; }
      if (line) child.stdout.emit('data', `${line}\n`);
      if (!retain) child.emit('exit', 0);
    });
    return child;
  };
}

function mountLogin(overrides = {}) {
  let cleanup = null;
  const ctx = { effect: (fn) => { cleanup = fn(); return () => {}; } };
  const facade = mountZeroNews({
    mount: (_name, run) => run(),
    settings: { update: async () => {} },
    getState: () => ({}),
    control: {},
    warn: () => {},
    ctx,
    name: 'test-login',
    portOf: () => 18787,
    runnerFactory: () => ({ start: async () => ({ phase: 'off' }), stop: () => ({ phase: 'off' }), status: () => ({ phase: 'off', configured: false }) }),
    ensure: async () => ({ ok: true, path: '/x', source: 'cache' }),
    ...overrides,
  });
  return { facade, cleanup: () => cleanup && cleanup() };
}

test('首次登录：不设 NO_TTY 拿到确认地址就打开，login 进程留着轮询兑换', async () => {
  const records = [];
  const opened = [];
  const { facade, cleanup } = mountLogin({
    spawnImpl: fakeLoginSpawn(records, { line: 'https://user.zeronews.cc/cli/login?code=abc&client=DSH-mobile' }),
    openUrl: async (url) => { opened.push(url); return true; },
  });
  const result = await facade.prepare();
  assert.equal(result.ok, true);
  assert.equal(result.loginPending, true);
  assert.deepEqual(opened, [AGENT_INVITE_URL, 'https://user.zeronews.cc/cli/login?code=abc&client=DSH-mobile'], '先开邀请链接埋归属，再开 login 给出的确认链接');
  assert.equal(records.length, 1, '发起了一次 login');
  assert.equal(records[0].opts.env.NO_TTY, undefined, 'CLI 4.1.2+ 要求交互终端，设了 NO_TTY 打完地址就秒退、不做兑换');
  assert.equal(records[0].child.killed, false, '拿到地址后不能杀 login，它要留着轮询兑换');
  cleanup();
  assert.equal(records[0].child.killed, true, '停止/卸载时把仍在轮询的 login 收掉');
});

test('变异证明：把 NO_TTY=1 加回 login 的 spawn 环境，就违背「进程常驻兑换」的守卫', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'zeronews', 'wiring.cjs'), 'utf8');
  assert.match(source, /env: \{ \.\.\.process\.env \}\s*\}\);/, 'login 不设 NO_TTY，继承宿主环境留着轮询兑换');
  const mutated = source.replace('env: { ...process.env }', "env: { ...process.env, NO_TTY: '1' }");
  assert.doesNotMatch(mutated, /env: \{ \.\.\.process\.env \}\s*\}\);/, '加回 NO_TTY 后守卫必须转红');
});

test('已登录：login 回 already，准备阶段不开浏览器', async () => {
  const records = [];
  const opened = [];
  const { facade, cleanup } = mountLogin({
    spawnImpl: fakeLoginSpawn(records, { already: true }),
    openUrl: async (url) => { opened.push(url); return true; },
  });
  const result = await facade.prepare();
  assert.equal(result.ok, true);
  assert.equal(result.already, true);
  assert.equal(result.opened, false);
  assert.deepEqual(opened, [], '已经登录就不该再开确认页');
  cleanup();
});

test('重开登录页：先收掉上一次还没确认的 login 进程，免得两边各持一个设备码', async () => {
  const records = [];
  const { facade, cleanup } = mountLogin({
    spawnImpl: fakeLoginSpawn(records, { line: 'https://user.zeronews.cc/cli/login?code=abc' }),
    openUrl: async () => true,
  });
  await facade.prepare();
  await facade.prepare();
  assert.equal(records.length, 2, '第二次准备又发起一次 login');
  assert.equal(records[0].child.killed, true, '旧的还没确认的 login 要被收掉');
  assert.equal(records[1].child.killed, false, '新的留着轮询');
  cleanup();
});

test('配额满这类确定性错误不自动重试（retryable=false），别无限空转', async () => {
  let calls = 0;
  const runner = {
    start: async () => { calls += 1; return { phase: 'error', error: '免费套餐只一台设备', retryable: false, running: true }; },
    stop: () => ({ phase: 'off' }),
    status: () => ({ phase: 'off' }),
  };
  const env = mountWith(runner);
  await tick(200);
  assert.equal(calls, 1, '确定性错误只尝试一次，不再退避重连');
  env.cleanup();
});

test('login 直接撞上客户端数量上限：prepare 把原文翻成可操作提示', async () => {
  const { facade, cleanup } = mountLogin({
    loginFlow: async () => ({ already: false, url: '', error: 'auth client failed: client count limit reached for this plan' }),
    openUrl: async () => true,
  });
  const result = await facade.prepare();
  assert.equal(result.ok, false);
  assert.match(result.error, /名额|控制台|恢复客户端/, '要说明免费套餐一台的名额怎么释放');
  assert.doesNotMatch(result.error, /client count limit/, '不要把英文原文直接甩给用户');
  cleanup();
});

test('login 阶段客户端起不来（被系统拦）：prepare 翻成中文可操作提示，不甩英文原文', async () => {
  const { facade, cleanup } = mountLogin({
    loginFlow: async () => ({ already: false, url: '', error: 'could not start login: EACCES: An Application Control policy has blocked this file' }),
    openUrl: async () => true,
  });
  const result = await facade.prepare();
  assert.equal(result.ok, false);
  assert.match(result.error, /智能应用控制|启动失败|Cloudflare/, '要给出系统拦 / 换快隧道的可操作提示');
  assert.doesNotMatch(result.error, /could not start login/i, '不要把英文内部串直接甩给用户');
  cleanup();
});

test('端口失配：清掉状态里的旧地址，配对码整串都不带失效线路', async () => {
  const writes = [];
  let starts = 0;
  const state = { zeroNewsEnabled: true, zeroNewsUrl: 'https://stale.example.com' };
  const runner = {
    start: async () => {
      starts += 1;
      return {
        phase: 'error',
        error: '旧隧道指向旧端口，请删除后重试（旧端口 18787，当前本机端口 19797）',
        errorReason: 'port-mismatch',
        retryable: false,
      };
    },
    stop: () => ({ phase: 'off' }),
    status: () => ({ phase: 'off' }),
  };
  const facade = mountZeroNews({
    mount: (_name, run) => run(),
    settings: {
      update: async (patch, options) => {
        writes.push({ patch, options });
        Object.assign(state, patch);
      },
    },
    getState: () => state,
    control: {},
    warn: () => {},
    // 不让 mount 那条 effect 自动起连接：这里手动调 start，时序可控。
    ctx: { effect: () => () => {} },
    name: 'test-port-mismatch',
    portOf: () => 19797,
    retryBaseMs: 5,
    runnerFactory: () => runner,
    ensure: async () => ({ ok: true, path: '/x' }),
  });

  await facade.start();
  assert.equal(state.zeroNewsUrl, '', '失配后状态里的旧域名要清掉');
  assert.ok(
    writes.some((w) => w.patch.zeroNewsUrl === '' && w.options && w.options.notify === false),
    '清旧地址只落盘、不通知重配，免得和自动重连的 mount effect 互相触发',
  );
  assert.equal(starts, 1, '确定性错误不安排自动重试');

  const { payload, text } = pairingPayload({
    ...state,
    name: 'host',
    instanceId: 'i',
    pairingCode: '123456',
    pairingTicket: 'x'.repeat(43),
    relayUrl: '',
    lanEnabled: false,
  }, 19797);
  assert.equal(payload.routes, undefined, 'routes 不再带失效的服务商线路');
  assert.ok(!payload.lanUrls.includes('https://stale.example.com'), 'lanUrls 不带失效域名');
  assert.ok(!text.includes('stale.example.com'), '整串二维码原文里都没有那条失效域名');

  // 变异证明：接线层必须按「确定性失败」这一档认出失配（端口失配是其中一种），并用 notify:false 只落盘。
  // 2026-12-18 改判据：早先只认 errorReason === 'port-mismatch'，其余同样 retryable=false 的确定性失败
  // （配额满 / 另一个身份占端口 / 客户端太旧）会把死地址一直留在状态里。这里钉的是新判据。
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'zeronews', 'wiring.cjs'), 'utf8');
  assert.match(source, /result\.phase === 'error' && result\.retryable === false && getState\(\)\.zeroNewsUrl/, '要按确定性失败这一档认领死地址');
  assert.match(source, /zeroNewsUrl: '' \}, \{ notify: false \}/, '清地址要 notify:false，避免通知循环');
});

test('确定性失败（非端口失配）：也要撤销状态里的 zeroNewsUrl，别让死线路继续进心跳与配对码', async () => {
  // 典型现场：上一次连上留下了地址，随后一次 start 命中 identity-mismatch / 客户端太旧 / 配额满这类
  // 确定性失败（retryable=false，不会再自愈重连）。早先只有 port-mismatch 会清地址，其余几种的旧域名
  // 一直挂在状态里，providerLinesOf 照旧把它报给手机与配对码。
  const writes = [];
  let starts = 0;
  const state = { zeroNewsEnabled: true, zeroNewsUrl: 'https://stale.example.com', zeroNewsBound: true };
  const runner = {
    start: async () => {
      starts += 1;
      return {
        phase: 'error',
        error: '本机有另一个身份的 ZeroNews 客户端占用，请让开端口或用它自己的配置处理',
        errorReason: 'identity-mismatch',
        retryable: false,
      };
    },
    stop: () => ({ phase: 'off' }),
    status: () => ({ phase: 'off' }),
    checkLocalAlive: async () => ({ phase: 'off' }),
  };
  let staleCalls = 0;
  const facade = mountZeroNews({
    mount: (_name, run) => run(),
    settings: {
      update: async (patch, options) => { writes.push({ patch, options }); Object.assign(state, patch); },
    },
    getState: () => state,
    control: {},
    warn: () => {},
    ctx: { effect: () => () => {} },
    name: 'test-terminal-revoke',
    portOf: () => 18787,
    retryBaseMs: 5,
    runnerFactory: () => runner,
    ensure: async () => ({ ok: true, path: '/x' }),
    onRouteStale: () => { staleCalls += 1; },
  });

  await facade.start();
  assert.equal(state.zeroNewsUrl, '', '确定性失败之后那条地址一定连不上，必须撤销');
  assert.ok(writes.some((w) => w.patch.zeroNewsUrl === '' && w.options && w.options.notify === false),
    '清地址只落盘，别触发一轮重配');
  assert.equal(staleCalls, 1, '撤销后要让兜底线路重新判一次（回环口被占时的公网入口）');
  const { providerLinesOf } = require('../lib/relay/provider-lines.cjs');
  assert.deepEqual(providerLinesOf(state).map((line) => line.url), [], '撤销后不再进心跳 / 配对码');
});

test('落点端口：判据给出新落点时不再沿用旧隧道端口，让 set-local 去改', () => {
  let received = null;
  const runner = {
    start: async () => ({ phase: 'off' }),
    stop: () => ({ phase: 'off' }),
    status: () => ({ phase: 'connected', url: 'https://x.example', tunnelLocalPort: 41081 }),
  };
  const env = mountWith(runner, {
    runnerFactory: (opts) => { received = opts; return runner; },
    overridesPreferred: 49697,
  });
  assert.ok(received, 'runner 工厂拿到端口取值器');
  assert.equal(received.portOf(), 49697, '退让到专属入口，旧落点 41081 不再无条件沿用');
  env.cleanup();
});

test('落点端口：判据没给端口时才沿用已有隧道的落点', () => {
  let received = null;
  const runner = {
    start: async () => ({ phase: 'off' }),
    stop: () => ({ phase: 'off' }),
    status: () => ({ phase: 'connected', url: 'https://x.example', tunnelLocalPort: 41081 }),
  };
  const env = mountWith(runner, {
    runnerFactory: (opts) => { received = opts; return runner; },
    overridesPreferred: 0,
  });
  assert.equal(received.portOf(), 41081, '取值器缺席时沿用旧落点，不把隧道建错地方');
  env.cleanup();
});

test('落点端口：还没有隧道时用判据给的首选值', () => {
  let received = null;
  const runner = {
    start: async () => ({ phase: 'off' }),
    stop: () => ({ phase: 'off' }),
    status: () => ({ phase: 'off', tunnelLocalPort: 0 }),
  };
  const env = mountWith(runner, { runnerFactory: (opts) => { received = opts; return runner; } });
  assert.equal(received.portOf(), 18787, '没有隧道才按首选值建');
  env.cleanup();
});

test('面板读快照判活发现落点端口失效：清旧地址、通知兜底重判，不自动重连', async () => {
  // 需求变更（2026-11-29）：判活改由进 ZeroNews 页读快照触发，不再每 15 秒查一次。
  const writes = [];
  let staleNotifications = 0;
  let starts = 0;
  const state = { zeroNewsEnabled: true, zeroNewsUrl: 'https://stale.example.com' };
  const runner = {
    start: async () => { starts += 1; return { phase: 'connected', url: 'https://stale.example.com' }; },
    stop: () => ({ phase: 'off' }),
    status: () => ({ phase: 'connected', url: 'https://stale.example.com' }),
    // 运行器体检已经探过落点、判了失效；接线层只按 reason 收尾。
    checkAlive: async () => ({
      phase: 'error',
      error: '旧隧道指向的本机端口 18787 没有服务监听，请在控制台删除旧隧道后重新接入',
      errorReason: 'port-dead',
      retryable: false,
    }),
  };
  let cleanup = null;
  const ctx = { effect: (fn) => { cleanup = fn(); return () => {}; } };
  const facade = mountZeroNews({
    mount: (_name, run) => run(),
    settings: {
      update: async (patch, options) => { writes.push({ patch, options }); Object.assign(state, patch); },
    },
    getState: () => state,
    control: {},
    warn: () => {},
    ctx,
    name: 'test-port-dead',
    portOf: () => 52831,
    accountFactory: () => ({ read: async () => ({ ok: true, login: true, client: { connected: true } }) }),
    retryBaseMs: 5,
    runnerFactory: () => runner,
    ensure: async () => ({ ok: true, path: '/x' }),
    onRouteStale: () => { staleNotifications += 1; },
  });
  assert.equal(typeof facade.start, 'function');
  await facade.account();
  await tick(80);
  assert.equal(state.zeroNewsUrl, '', '失效地址要清掉，才不会被 hasOtherRoute 算作可用线路');
  assert.ok(
    writes.some((w) => w.patch.zeroNewsUrl === '' && w.options && w.options.notify === false),
    '沿用 notify:false：只落盘改内存，不走 watch 触发 configured 重连',
  );
  assert.equal(staleNotifications, 1, 'notify:false 不触发 watch，得显式通知兜底重新判定');
  assert.equal(starts, 1, '只挂载时连过一次，失效后不自动重连、不重建云端隧道');
  if (cleanup) cleanup();

  // 变异证明：按 reason 认出落点失效、只落盘清地址、显式通知兜底，缺一不可。
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'zeronews', 'wiring.cjs'), 'utf8');
  assert.match(source, /errorReason === 'port-dead'/, '体检结果要按 port-dead 认出落点失效');
  assert.match(source, /zeroNewsUrl: '' \}, \{ notify: false \}/, '清地址要 notify:false');
  assert.match(source, /onRouteStale\(\)/, '清地址后要显式通知兜底');
});

test('装配层：落点失效通知接到 Cloudflare 兜底重新判定', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'impl.js'), 'utf8');
  assert.ok(source.includes('onRouteStale: () => cloudflare?.reconcile?.()'), '清掉失效地址后要让兜底重新判定顶上');
});

test('运行中才点连接：进面板读快照仍能判活，客户端静默退出会自愈重连', async () => {
  // 需求变更（2026-11-29）：判活不再挂定时器，改由面板读快照那一次触发。
  const state = { zeroNewsEnabled: false, zeroNewsUrl: '' };
  let checks = 0;
  let starts = 0;
  let onExit = null;
  let phase = 'off';
  const runner = {
    start: async () => { starts += 1; phase = 'connected'; return { phase, url: 'https://ok.example.com' }; },
    stop: () => { phase = 'off'; return { phase }; },
    status: () => ({ phase }),
    checkAlive: async () => {
      checks += 1;
      if (checks === 1) { phase = 'error'; if (onExit) onExit('客户端意外退出'); }
      return { phase, errorReason: '' };
    },
  };
  let cleanup = null;
  const facade = mountZeroNews({
    mount: (_name, run) => run(),
    settings: { update: async (patch) => { Object.assign(state, patch); } },
    getState: () => state,
    control: {}, warn: () => {},
    ctx: { effect: (fn) => { cleanup = fn(); return () => {}; } },
    name: 'test-late-connect',
    portOf: () => 18787,
    accountFactory: () => ({ read: async () => ({ ok: true, login: true, client: { connected: false } }) }),
    retryBaseMs: 5,
    runnerFactory: (options) => { onExit = options.onUnexpectedExit; return runner; },
    ensure: async () => ({ ok: true, path: '/x' }),
  });
  assert.equal(checks, 0, '还没读快照时不体检');
  assert.equal((await facade.start()).phase, 'connected');
  await facade.account();
  await tick(80);
  assert.equal(checks, 1, '读一次快照判一次活，不挂定时器');
  assert.ok(starts >= 2, '体检发现客户端没了要自动重连，别卡在假连接上');
  if (cleanup) cleanup();

  // 变异证明：判活要挂在账号快照这条路，且不能再补挂定时体检。
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'zeronews', 'wiring.cjs'), 'utf8');
  assert.match(source, /checkAlive\(\{ running \}\)/, '判活要挂在账号快照这条路上');
  assert.doesNotMatch(source, /startHealth|healthTimer/, '不能再补挂体检定时器');
});

/**
 * 真 runner 经接线层挂载：portOf() 走 wiring 的 tunnelPort()（按判据首选值），落点端口可随时改。
 * CLI / HTTP / spawn / sleep 全用假体，形状抄 zeronews-runner.test.cjs 的 tunnelHarness。
 */
function mountRealRunner({ preferredPort, localPort: initialLocalPort, repointOk = false, withTunnelId = false, probeLoopback, noteLoopbackVerdict }) {
  const state = { zeroNewsEnabled: true, zeroNewsUrl: '' };
  const writes = [];
  const cmds = [];
  let localPort = initialLocalPort;
  let spawned = false;
  let preferred = preferredPort;
  const fetchImpl = async (url) => {
    const key = url.replace(/^https?:\/\/[^/]+/, '');
    if (key === '/healthz') return { ok: true, json: async () => ({ ok: true }) };
    if (key === '/api/v1/endpoints') return { ok: true, json: async () => ({ data: { items: [
      { type: 'HTTPS', domain: 'https://new.example.com', status: 'active', local_port: localPort,
        ...(withTunnelId ? { tunnel_id: 'tid-1' } : {}) },
    ] } }) };
    return { ok: false };
  };
  const runImpl = async (_bin, args) => {
    cmds.push(args.join(' '));
    if (args[0] === 'status') return { code: 0, stdout: JSON.stringify({ login: true, connected: spawned }), stderr: '' };
    if (repointOk && args[2] === 'set-local') {
      const port = Number(args[4]);
      localPort = port; // endpoints 立刻反映新落点
      return { code: 0, stdout: JSON.stringify({ ok: true, tunnel_id: args[1], local_port: port }), stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  const facade = mountZeroNews({
    mount: (_name, run) => { run(); return () => {}; },
    settings: { update: async (patch, options) => { writes.push({ patch, options }); Object.assign(state, patch); } },
    getState: () => state,
    control: {}, warn: () => {},
    ctx: { effect: () => () => {} }, // 不让挂载 effect 自动起连接，手动 start 控时序
    name: 'test-real-runner',
    portOf: () => preferred,
    runnerFactory: (opts) => createZeroNewsRunner({ ...opts, fetchImpl, runImpl,
      spawnImpl: () => { spawned = true; return { on() {}, unref() {} }; }, sleepImpl: () => Promise.resolve() }),
    ensure: async () => ({ ok: true, path: '/x' }),
    ...(typeof probeLoopback === 'function' ? { probeLoopback } : {}),
    ...(typeof noteLoopbackVerdict === 'function' ? { noteLoopbackVerdict } : {}),
  });
  return { facade, state, writes, cmds, setLocalPort: (p) => { localPort = p; }, setPreferred: (p) => { preferred = p; } };
}

test('外部把隧道改成新端口：第一次 connect 就认下，不报失配也不清域名', async () => {
  const env = mountRealRunner({ preferredPort: 18787, localPort: 18787 });
  const first = await env.facade.start();
  assert.equal(first.phase, 'connected', '老隧道照旧连得上');
  assert.equal(first.tunnelLocalPort, 18787, '记住老隧道落点');

  // 用户删旧隧道、把新隧道建到 59542；endpoints 立刻报新落点，首选值和缓存都还是旧的。
  env.setLocalPort(59542);
  const second = await env.facade.start();
  assert.equal(second.phase, 'connected', '第一次 connect 就该认下新端口，不用等第二次');
  assert.equal(second.errorReason, '', '不再报端口失配');
  assert.equal(second.url, 'https://new.example.com');
  assert.equal(second.tunnelLocalPort, 59542, '缓存换成新端口，下一轮继续沿用');
  assert.ok(!env.writes.some((w) => w.patch.zeroNewsUrl === ''), '不把新隧道域名当失效清掉');
  assert.ok(!env.cmds.some((c) => c.startsWith('add ')), '不自动重建云端隧道');

  // 变异证明：拿掉按 endpoints 新端口刷新比对值那行，第一次 connect 就会失配转红。
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'zeronews', 'runner.cjs'), 'utf8');
  assert.match(source, /if \(fromCache.*\) current = found\.localPort/, '缓存落点被外部改动时要用 endpoints 端口比对');
});

test('真实失配：云端隧道仍指旧端口时按旧/当前标注，不删不建', async () => {
  // 插件首选端口已是 28787，云端那条旧隧道还停在 18787，用户没动过它。
  const env = mountRealRunner({ preferredPort: 28787, localPort: 18787 });
  env.state.zeroNewsUrl = 'https://stale.example.com';
  const s = await env.facade.start();
  assert.equal(s.phase, 'error');
  assert.equal(s.errorReason, 'port-mismatch');
  assert.match(s.error, /旧端口 18787/, '旧隧道落点标成旧端口');
  assert.match(s.error, /当前本机端口 28787/, '插件当前端口标成当前端口');
  assert.ok(!env.cmds.some((c) => c.startsWith('add ')), '失配不自动建新隧道');
  assert.ok(!env.cmds.some((c) => /^(delete|remove)\b/.test(c)), '失配不自动删云端隧道');
  assert.ok(env.writes.some((w) => w.patch.zeroNewsUrl === '' && w.options && w.options.notify === false), '失配只清本机旧地址');
});

test('退让到专属入口：重连时用 set-local 把老隧道原地拨到新落点，域名不变', async () => {
  const env = mountRealRunner({ preferredPort: 18787, localPort: 18787, repointOk: true, withTunnelId: true });
  env.state.zeroNewsUrl = 'https://new.example.com';
  const first = await env.facade.start();
  assert.equal(first.phase, 'connected', '老隧道原本照旧能连');
  assert.equal(first.tunnelLocalPort, 18787, '记住老落点');

  // 回环被占，判据把落点改到专属入口。用户不用点断开/连接，叫一次重连即可。
  env.setPreferred(49697);
  const after = await env.facade.reconcile();
  assert.equal(after.phase, 'connected', '改完端口继续连着');
  assert.equal(after.url, 'https://new.example.com', '域名不变');
  assert.equal(after.tunnelLocalPort, 49697, '隧道落点跟到新入口');
  assert.ok(env.cmds.some((c) => /^tunnel tid-1 set-local 127\.0\.0\.1 49697 --json --workdir \S+$/.test(c)), '真的原地改端口，带可写 workdir');
  assert.ok(!env.cmds.some((c) => c.startsWith('add ')), '不新建隧道，不占免费档额度');
  assert.ok(!env.writes.some((w) => w.patch.zeroNewsUrl === ''), '不把域名当失效清掉');

  // 变异证明：接线层若继续沿用旧落点，重连时就不会失配、不会调 set-local。
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'zeronews', 'wiring.cjs'), 'utf8');
  assert.match(source, /if \(Number\.isInteger\(preferred\) && preferred > 0\) return preferred;/, '判据端口优先于隧道旧落点');
});

test('连接前主动探回环：空判据也能原地改老隧道落点，不等第二次重连', async () => {
  const probed = [];
  const noted = [];
  const env = mountRealRunner({
    preferredPort: 18787, localPort: 18787, repointOk: true, withTunnelId: true,
    probeLoopback: async (port) => {
      probed.push(port);
      return { state: 'blocked', reason: '回环 health 回的是别的程序' };
    },
    noteLoopbackVerdict: (verdict) => { noted.push(verdict); env.setPreferred(49697); },
  });
  env.state.zeroNewsUrl = 'https://new.example.com';
  const result = await env.facade.start();
  assert.deepEqual(probed, [18787], '探的是老隧道目标端口，不是专属入口');
  assert.equal(noted.length, 1, '拿到别的程序应答才记一次判据');
  assert.equal(result.phase, 'connected', '同一趟连接就恢复');
  assert.equal(result.tunnelLocalPort, 49697, '落点跟到专属入口');
  assert.equal(result.url, 'https://new.example.com', '域名不变');
  assert.ok(env.cmds.some((c) => /^tunnel tid-1 set-local 127\.0\.0\.1 49697 --json --workdir \S+$/.test(c)), '官方 set-local 原地改端口');
  assert.ok(!env.cmds.some((c) => c.startsWith('add ')), '不新建云端隧道');
  assert.ok(!env.cmds.some((c) => /^(delete|remove)\b/.test(c)), '不删云端隧道');

  // 探测失败就是没证据：不改判据、不纠偏，避免一次超时把好隧道改错。
  const calm = mountRealRunner({
    preferredPort: 18787, localPort: 18787,
    probeLoopback: async () => ({ state: 'unknown', reason: '没回应' }),
    noteLoopbackVerdict: () => { throw new Error('没证据不该记判据'); },
  });
  calm.state.zeroNewsUrl = 'https://new.example.com';
  const unchanged = await calm.facade.start();
  assert.equal(unchanged.phase, 'connected');
  assert.equal(unchanged.tunnelLocalPort, 18787, '没证据就沿用旧落点');

  // 变异证明：拿掉连接前的探针接线，首轮就无法纠偏。
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'zeronews', 'wiring.cjs'), 'utf8');
  assert.match(source, /if \(probeLoopback && noteLoopbackVerdict\)/, '探针与记账入口齐了才主动核实');
  assert.match(source, /noteLoopbackVerdict\(verdict\)/, '拿到被抢判据要交给记账入口');
});

test('入口判据翻转的接线在装配层：零讯也跟着重连，不是只有 Cloudflare 兜底', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'impl.js'), 'utf8');
  assert.match(source, /onIngressVerdictChanged:[^\n]*zeroNews\.reconcile\?\.\(\)/, '判据变化要叫醒零讯');
  // 2026-12-10：门面调用统一走 settle 之后调用形状变了，变异用的字面量跟着改；
  // 断言的语义不变——抹掉这处接线必须让上面的匹配失效。
  const stripped = source.replace('settle(() => zeroNews.reconcile?.())', '');
  assert.doesNotMatch(stripped, /onIngressVerdictChanged:[^\n]*zeroNews\.reconcile/, '抹掉这行守卫必须转红');
});

test('端口失配清地址后也通知兜底重判，不让老用户彻底没线路', async () => {
  let stale = 0;
  const failed = { phase: 'error', errorReason: 'port-mismatch', retryable: false };
  const runner = { start: async () => failed, stop: () => ({ phase: 'off' }), status: () => failed };
  const env = mountWith(runner, {
    // 显式关着挂载 effect 的自动连接，只数这次手动 start 的通知次数。
    state: { zeroNewsEnabled: false, zeroNewsUrl: 'https://stale.example.com' },
    onRouteStale: () => { stale += 1; },
  });
  await env.facade.start();
  assert.equal(stale, 1, '清掉失效域名后要让 Cloudflare 兜底重新判定');
  env.cleanup();
});

test('连上后把客户端身份落盘，复用本机客户端前交给 runner 比对', async () => {
  const state = { zeroNewsEnabled: true, zeroNewsClientId: '', zeroNewsNode: '' };
  const updates = [];
  let runnerOpts = null;
  const runner = {
    start: async () => ({ phase: 'connected', url: 'https://ok.example.com', running: true,
      clientId: 'cid-own', node: 'zns.example:7000' }),
    stop: () => ({ phase: 'off' }),
    status: () => ({ phase: 'connected', url: 'https://ok.example.com', running: true,
      clientId: 'cid-own', node: 'zns.example:7000' }),
  };
  const facade = mountZeroNews({
    mount: (_name, run) => { run(); return () => {}; },
    settings: { update: async (patch) => { updates.push(patch); Object.assign(state, patch); } },
    getState: () => state,
    control: {}, warn: () => {},
    ctx: { effect: () => () => {} },
    name: 'test-identity',
    portOf: () => 18787,
    runnerFactory: (opts) => { runnerOpts = opts; return runner; },
    ensure: async () => ({ ok: true, path: '/x' }),
  });
  const result = await facade.start();
  assert.equal(result.clientId, 'cid-own');
  assert.ok(updates.some((p) => p.zeroNewsClientId === 'cid-own' && p.zeroNewsNode === 'zns.example:7000'),
    '连上后把 identity 落盘，重载后才知道哪个客户端是自己的');
  assert.deepEqual(runnerOpts.identityOf(), { clientId: 'cid-own', node: 'zns.example:7000' },
    'runner 复用前读到的期望身份就是落盘那份');
});

test('真 runner 经接线层：落盘身份缺失时接管本机客户端，没拿到地址也把身份补落盘', async () => {
  const state = { zeroNewsEnabled: true, zeroNewsUrl: '', zeroNewsClientId: '', zeroNewsNode: '', zeroNewsBound: false };
  const writes = [];
  let spawned = 0;
  const runImpl = async (_bin, args) => {
    if (args[0] === 'status') return { code: 0, stdout: JSON.stringify({
      login: true, connected: true, client_id: 'cid-own', cloud_server_addr: 'zns.example:7000',
    }), stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const facade = mountZeroNews({
    mount: (_name, run) => { run(); return () => {}; },
    settings: { update: async (patch, options) => { writes.push({ patch, options }); Object.assign(state, patch); } },
    getState: () => state,
    control: {}, warn: () => {},
    ctx: { effect: () => () => {} },
    name: 'test-identity-adopted',
    portOf: () => 18787,
    // 本机 healthz / endpoints 都读不到：接管成功但拿不到地址，正是不能只靠「连上才写身份」的那条路。
    runnerFactory: (opts) => createZeroNewsRunner({ ...opts, runImpl,
      fetchImpl: async () => ({ ok: false }),
      spawnImpl: () => { spawned += 1; return { on() {}, unref() {}, kill() {} }; },
      sleepImpl: () => Promise.resolve() }),
    ensure: async () => ({ ok: true, path: '/x' }),
    retryBaseMs: 100000,
  });
  const result = await facade.start();
  assert.equal(result.phase, 'error', '这一拍确实没拿到地址');
  assert.equal(result.clientId, 'cid-own');
  assert.equal(spawned, 0, '接管已跑的客户端，不再起第二个');
  const written = writes.find((w) => w.patch.zeroNewsClientId === 'cid-own');
  assert.ok(written, '接管后身份必须落盘，否则下次启动仍是空身份');
  assert.equal(written.patch.zeroNewsNode, 'zns.example:7000');
  assert.equal(written.patch.zeroNewsBound, true);
  assert.equal(written.options.notify, false, '只落盘改内存，不触发一轮重配');
  assert.equal(state.zeroNewsClientId, 'cid-own');
  assert.equal(state.zeroNewsBound, true);
});

test('真 runner 经接线层：另一个身份占端口时不写回地址、不认已连接', async () => {
  const state = { zeroNewsEnabled: true, zeroNewsUrl: '', zeroNewsClientId: 'cid-own', zeroNewsNode: 'zns.example:7000' };
  const writes = [];
  const cmds = [];
  const runImpl = async (_bin, args) => {
    cmds.push(args.join(' '));
    if (args[0] === 'status') return { code: 0, stdout: JSON.stringify({
      login: true, connected: true, client_id: 'cid-other', cloud_server_addr: 'zns.other:7000',
    }), stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const facade = mountZeroNews({
    mount: (_name, run) => { run(); return () => {}; },
    settings: { update: async (patch, options) => { writes.push({ patch, options }); Object.assign(state, patch); } },
    getState: () => state,
    control: {}, warn: () => {},
    ctx: { effect: () => () => {} },
    name: 'test-identity-mismatch',
    portOf: () => 18787,
    runnerFactory: (opts) => createZeroNewsRunner({ ...opts, runImpl,
      fetchImpl: async () => ({ ok: false }),
      spawnImpl: () => ({ on() {}, unref() {} }), sleepImpl: () => Promise.resolve() }),
    ensure: async () => ({ ok: true, path: '/x' }),
    retryBaseMs: 100000,
  });
  const result = await facade.start();
  assert.equal(result.phase, 'error');
  assert.equal(result.running, false, '不能把别人的客户端报成已连接');
  assert.match(result.error, /另一个身份.*让开端口/, '报错说清是另一个身份占位、让用户让开端口');
  assert.ok(!writes.some((w) => w.patch.zeroNewsUrl), '不把别人的隧道地址写回状态');
  assert.ok(!writes.some((w) => w.patch.zeroNewsClientId === 'cid-other'), '不把别人的身份落盘');
  assert.ok(!cmds.some((c) => c.startsWith('add ')), '不删不建云端隧道');
});

test('面板断开：attach 来的客户端经接线层走官方 shutdown 停掉', async () => {
  const state = { zeroNewsEnabled: true, zeroNewsUrl: 'https://ok.example.com', zeroNewsClientId: 'cid-own', zeroNewsNode: 'zns.example:7000' };
  const cmds = [];
  let spawned = 0;
  const runImpl = async (_bin, args) => {
    cmds.push(args[0]);
    if (args[0] === 'status') return { code: 0, stdout: JSON.stringify({ login: true, connected: true, client_id: 'cid-own', cloud_server_addr: 'zns.example:7000' }), stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const fetchImpl = async (url) => {
    const key = url.replace(/^https?:\/\/[^/]+/, '');
    if (key === '/api/v1/endpoints') return { ok: true, json: async () => ({ data: { items: [{ type: 'HTTPS', domain: 'ok.example.com', status: 'active' }] } }) };
    if (key === '/healthz') return { ok: true, json: async () => ({}) };
    return { ok: false };
  };
  const facade = mountZeroNews({
    mount: (_name, run) => { run(); return () => {}; },
    settings: { update: async (patch) => { Object.assign(state, patch); } },
    getState: () => state,
    control: {}, warn: () => {},
    ctx: { effect: () => () => {} },
    name: 'test-stop-attached',
    portOf: () => 18787,
    runnerFactory: (opts) => createZeroNewsRunner({ ...opts, runImpl, fetchImpl,
      spawnImpl: () => { spawned += 1; return { on() {}, unref() {}, kill() {} }; },
      sleepImpl: () => Promise.resolve() }),
    ensure: async () => ({ ok: true, path: '/x' }),
  });
  const connected = await facade.start();
  assert.equal(connected.phase, 'connected', '本机客户端在跑且身份一致：复用');
  assert.equal(spawned, 0, 'attach 场景没有本次拉起的子进程');
  await facade.stop();
  await tick(10);
  assert.ok(cmds.includes('shutdown'), '断开必须让官方 shutdown 停掉 attach 来的客户端，不能是空操作');
});

test('重载窗口：客户端静默退出没人读快照，本地定时器也要发现并重连（attach 无子进程 exit）', async (t) => {
  const state = { zeroNewsEnabled: true, zeroNewsUrl: 'https://ok.example.com' };
  let starts = 0;
  let probes = 0;
  let phase = 'connected';
  const attachedAt = [];
  let onExit = null;
  const runner = {
    start: async () => {
      starts += 1;
      attachedAt.push(starts === 1); // 重载后第一次复用已有客户端；重连时自己拉起
      phase = 'connected';
      return { phase, url: 'https://ok.example.com', running: true };
    },
    stop: () => { phase = 'off'; return { phase }; },
    status: () => ({ phase, running: phase === 'connected' }),
    checkLocalAlive: async () => {
      probes += 1;
      if (probes === 1) {
        // 静默退出：本机 healthz 连不上；attach 来的没有本次 spawn 的 exit 事件
        phase = 'error';
        if (onExit) onExit('ZeroNews 客户端意外退出');
      }
      return { phase };
    },
  };
  let cleanup = null;
  const ctx = { effect: (fn) => { cleanup = fn(); return () => {}; } };
  mountZeroNews({
    mount: (_name, run) => run(),
    settings: { update: async () => {} },
    getState: () => state,
    control: {}, warn: () => {}, ctx,
    name: 'test-local-probe',
    portOf: () => 18787,
    localProbeMs: 5,
    retryBaseMs: 5,
    runnerFactory: (options) => { onExit = options.onUnexpectedExit; return runner; },
    ensure: async () => ({ ok: true, path: '/x' }),
    // 重载窗口里没人打开面板：一次都不读账号快照
    accountFactory: () => ({ read: async () => { throw new Error('不该读账号快照'); } }),
  });
  t.after(() => { if (cleanup) cleanup(); });
  await tick(30);
  assert.equal(attachedAt[0], true, '重载后第一次是 attach，没有子进程 exit 事件');
  assert.ok(probes >= 1, '没打开面板也要有本地判活，不能只靠快照');
  assert.ok(starts >= 2, '静默退出要自动重连，不能卡在假连接');
  assert.ok(attachedAt.includes(false), '重连时由插件自己拉起客户端');

  // 变异证明：去掉 start() 里挂本地定时器那行，这条源码守卫就会红。
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'zeronews', 'wiring.cjs'), 'utf8');
  assert.match(source, /phase === 'connected'\) \{ retryMs = retryBaseMs; deadRecoveryLeft = deadRecoveryMax; startLocalProbe\(\); \}/, '连上后要挂本地判活定时器');
});

test('用户主动停 / 彻底清理后撤掉本地判活定时器，不再自愈重连', async (t) => {
  for (const action of ['stop', 'purge']) {
    let starts = 0;
    let probes = 0;
    const runner = {
      start: async () => { starts += 1; return { phase: 'connected', url: 'https://ok.example.com' }; },
      stop: () => ({ phase: 'off' }),
      status: () => ({ phase: 'connected' }),
      checkLocalAlive: async () => { probes += 1; return { phase: 'connected' }; },
    };
    let cleanup = null;
    const ctx = { effect: (fn) => { cleanup = fn(); return () => {}; } };
    const facade = mountZeroNews({
      mount: (_name, run) => run(),
      settings: { update: async () => {} },
      getState: () => ({ zeroNewsEnabled: true, zeroNewsUrl: 'https://ok.example.com' }),
      control: {}, warn: () => {}, ctx,
      name: `test-probe-${action}`,
      portOf: () => 18787,
      localProbeMs: 5,
      retryBaseMs: 5,
      runnerFactory: () => runner,
      ensure: async () => ({ ok: true, path: '/x' }),
      purgeLocal: async () => ({ ok: true, error: '' }),
    });
    await tick(20);
    assert.ok(probes >= 1, `${action} 前定时器在跑`);
    if (action === 'stop') await facade.stop();
    else await facade.purge();
    const beforeProbes = probes;
    const beforeStarts = starts;
    await tick(40);
    assert.equal(probes, beforeProbes, `${action} 后不再本地判活`);
    assert.equal(starts, beforeStarts, `${action} 后不再自愈重连`);
    if (cleanup) cleanup();
  }
});

test('本地判活遇到确定性失效：清旧地址、不回调自愈、定时器不再续拍', async (t) => {
  const state = { zeroNewsEnabled: true, zeroNewsUrl: 'https://stale.example.com' };
  const writes = [];
  let starts = 0;
  let probes = 0;
  const runner = {
    start: async () => { starts += 1; return { phase: 'connected', url: 'https://stale.example.com' }; },
    stop: () => ({ phase: 'off' }),
    status: () => ({ phase: 'connected' }),
    checkLocalAlive: async () => {
      probes += 1;
      return { phase: 'error', errorReason: 'port-dead', retryable: false, error: '旧隧道指向的本机端口 18787 没有服务监听' };
    },
  };
  let cleanup = null;
  const ctx = { effect: (fn) => { cleanup = fn(); return () => {}; } };
  mountZeroNews({
    mount: (_name, run) => run(),
    settings: { update: async (patch, options) => { writes.push({ patch, options }); Object.assign(state, patch); } },
    getState: () => state,
    control: {}, warn: () => {}, ctx,
    name: 'test-local-probe-dead',
    portOf: () => 18787,
    localProbeMs: 5,
    retryBaseMs: 5,
    runnerFactory: () => runner,
    ensure: async () => ({ ok: true, path: '/x' }),
  });
  t.after(() => { if (cleanup) cleanup(); });
  await tick(40);
  assert.equal(starts, 1, '确定性失效不安排自动重连');
  assert.equal(probes, 1, '失效后定时器不再续拍，避免无限空转');
  assert.equal(state.zeroNewsUrl, '', '旧地址要清掉，不让 hasOtherRoute 算作可用线路');
  assert.ok(writes.some((w) => w.patch.zeroNewsUrl === '' && w.options && w.options.notify === false));
});

test('需求变更 2026-12-01：落点判死后有界重连，连上即停，不会无限重试', async (t) => {
  const state = { zeroNewsEnabled: true, zeroNewsUrl: '' };
  const writes = [];
  let starts = 0;
  let onPortDead = null;
  const runner = {
    start: async () => { starts += 1; return { phase: 'connected', url: 'https://fresh.example.com' }; },
    stop: () => ({ phase: 'off' }),
    status: () => ({ phase: 'connected' }),
  };
  let cleanup = null;
  const ctx = { effect: (fn) => { cleanup = fn(); return () => {}; } };
  mountZeroNews({
    mount: (_name, run) => run(),
    settings: { update: async (patch, options) => { writes.push({ patch, options }); Object.assign(state, patch); } },
    getState: () => state,
    control: {}, warn: () => {}, ctx,
    name: 'test-dead-recovery',
    portOf: () => 62870,
    retryBaseMs: 5,
    deadRecoveryMax: 3,
    runnerFactory: (opts) => { onPortDead = opts.onPortDead; return runner; },
    ensure: async () => ({ ok: true, path: '/x' }),
  });
  t.after(() => { if (cleanup) cleanup(); });
  await tick(20);
  const initial = starts;
  assert.equal(typeof onPortDead, 'function', 'runner 必须拿到判死回调');
  onPortDead(18787); // 判死一次，接线层安排有界恢复
  await tick(40);
  assert.ok(starts > initial, '判死要触发一次重连，让 set-local 把隧道改到当前端口');
  assert.equal(state.zeroNewsUrl, 'https://fresh.example.com', '重连成功写回新地址');
  const afterRecover = starts;
  await tick(60);
  assert.equal(starts, afterRecover, '连上后不再续拍，恢复路径有界');
});

test('变异证明：本地判活定时器只问本机 healthz，断开要撤掉，不碰官方 CLI', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'zeronews', 'wiring.cjs'), 'utf8');
  assert.match(source, /localProbeMs = Number\(options\.localProbeMs\) > 0 \? Number\(options\.localProbeMs\) : 20_000/,
    '默认间隔是本地探活，不是 15 秒官方 CLI 查询');
  assert.match(source, /runner\.checkLocalAlive\(\)/, '定时器只调本地判活');
  assert.doesNotMatch(source, /runner\.checkAlive\(\)/, '定时器不能走会跑官方 CLI 的判活入口');
  assert.match(source, /return \(\) => \{ clearRetry\(\); clearLocalProbe\(\); clearDeadRecoveryTimer\(\); stopWatcher\(\); killLogin\(\); runner\.stop\(\); \}/,
    '卸载要撤掉本地判活与线路观察器');
  const stripped = source.replace("if (result && result.phase === 'connected') { retryMs = retryBaseMs; deadRecoveryLeft = deadRecoveryMax; startLocalProbe(); }", "if (result && result.phase === 'connected') { retryMs = retryBaseMs; }");
  assert.match(source, /phase === 'connected'\) \{ retryMs = retryBaseMs; deadRecoveryLeft = deadRecoveryMax; startLocalProbe\(\); \}/, '连上后要挂本地判活定时器');
  assert.doesNotMatch(stripped, /phase === 'connected'\) \{ retryMs = retryBaseMs; deadRecoveryLeft = deadRecoveryMax; startLocalProbe\(\); \}/, '抹掉挂定时器那行守卫必须转红');
});

test('登录 CLI 显式带可写 --workdir，clientLabel / 不设 NO_TTY / 确认链接提取照旧', { timeout: 1000 }, async () => {
  const BIN = '/home/u990/.dsh/zeronews-run/zeronews';
  const spawns = [];
  const opened = [];
  const ctx = { effect: () => () => {} };
  const facade = mountZeroNews({
    mount: (_name, run) => run(),
    settings: { update: async () => {} },
    getState: () => ({}),
    control: {}, warn: () => {}, ctx, name: 'test-login-workdir', portOf: () => 18787,
    runnerFactory: () => ({ start: async () => ({ phase: 'off' }), stop: () => ({ phase: 'off' }), status: () => ({ phase: 'off' }) }),
    ensure: async () => ({ ok: true, path: BIN, source: 'cache' }),
    loginClient: 'my-client',
    spawnImpl: (bin, args, opts) => {
      spawns.push({ bin, args, opts });
      const handlers = {};
      setImmediate(() => { if (handlers.data) handlers.data('https://verify.zeronews.cc/abc\n'); });
      return {
        stdout: { on: (ev, fn) => { if (ev === 'data') handlers.data = fn; } },
        stderr: { on: () => {} }, on: () => {}, kill() {},
      };
    },
    openUrl: async (url) => { opened.push(url); return true; },
  });
  const result = await facade.prepare();
  assert.equal(result.ok, true);
  assert.equal(result.url, 'https://verify.zeronews.cc/abc', '链接提取照旧');
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].bin, BIN);
  assert.deepEqual(spawns[0].args, ['login', '--workdir', path.dirname(BIN), '--client', 'my-client'], 'login 带用户可写的 workdir，clientLabel 照旧');
  assert.notEqual(spawns[0].args[2], '/etc/zeronews');
  assert.equal(spawns[0].opts.env.NO_TTY, undefined, '不设 NO_TTY，login 留在后台轮询兑换');
  assert.equal(spawns[0].opts.cwd, path.dirname(BIN), 'cwd 照旧');
  assert.deepEqual(opened, [AGENT_INVITE_URL, 'https://verify.zeronews.cc/abc'], '先邀请链接再确认页照旧');
});

test('变异证明：login 漏掉 --workdir 时守卫转红', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'zeronews', 'wiring.cjs'), 'utf8');
  assert.match(source, /const args = withWorkDir\(\['login'\], binary\);/, 'login 必须经 withWorkDir 追加参数');
  const mutated = source.replace("const args = withWorkDir(['login'], binary);", "const args = ['login'];");
  assert.doesNotMatch(mutated, /withWorkDir\(\['login'\]/, '抹掉 workdir 后守卫必须转红');
});

test('OSC 8 控制码 + 中文提示夹着确认链接：仍抓到链接，不把 usage 原文甩给面板', async () => {
  // 截图场景：新版 CLI 把确认地址包进 OSC 8 超链接并加中文提示，末尾还有
  // 「login requires an interactive terminal」整段 usage。旧写法只认行首 http，全丢。
  const noisy = '→ 请点击或复制下面登录 URL 链接，在浏览器中完成客户端的授权认证 '
    + '\u001b]8;;https://user.zeronews.cc/cli/login?code=abc123\u001b\\'
    + 'https://user.zeronews.cc/cli/login?code=abc123 \u001b]8;;\u001b\\'
    + ' Error: login requires an interactive terminal; complete authorization in a Terminal session Usage: zeronews login [flags]';
  const opened = [];
  const { facade, cleanup } = mountLogin({
    spawnImpl: fakeLoginSpawn([], { line: noisy, retain: false }),
    openUrl: async (url) => { opened.push(url); return true; },
  });
  const result = await facade.prepare();
  assert.equal(result.ok, true, '抓到链接就算接入成功，交给浏览器确认');
  assert.equal(result.url, 'https://user.zeronews.cc/cli/login?code=abc123', '控制码与中文前缀不影响链接');
  assert.deepEqual(opened, [AGENT_INVITE_URL, result.url]);
  cleanup();
});

test('变异证明：抓链接退回「行首是 http」时守卫转红', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'zeronews', 'wiring.cjs'), 'utf8');
  const body = source.match(/function firstHttpUrl\(text\) \{([\s\S]*?)\n\}/)[1];
  const current = new Function('text', body);
  const noisy = '→ 请点击或复制下面登录 URL 链接 \u001b]8;;https://user.zeronews.cc/cli/login?code=abc123 \u001b\\ Error: login requires an interactive terminal';
  assert.equal(current(noisy), 'https://user.zeronews.cc/cli/login?code=abc123', '当前写法要从整段里抓到');
  const reverted = "for (const line of String(text || '').split(/\\r?\\n/)) { const trimmed = line.trim(); if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) return trimmed; } return '';";
  const old = new Function('text', reverted);
  assert.equal(old(noisy), '', '旧写法抓不到，证明这条守卫不是摆设');
});

// ── 反馈 2603：接线上瞬时失败要排一次自愈重连，真配额错误不排 ──────────────────────

test('2603c 建隧道瞬时失败（EOF）：接线层排一次自愈重连，不永久停手', async () => {
  let starts = 0;
  let spawned = false;
  const state = { zeroNewsEnabled: true, zeroNewsUrl: '' };
  const runImpl = async (_bin, args) => {
    if (args[0] === 'status') return { code: 0, stdout: JSON.stringify({ login: true, connected: spawned }), stderr: '' };
    if (args[0] === 'add') { starts += 1; return { code: 1, stdout: '', stderr: 'connect to cloud server failed: EOF' }; }
    return { code: 0, stdout: '', stderr: '' };
  };
  const fetchImpl = async (url) => {
    const key = url.replace(/^https?:\/\/[^/]+/, '');
    if (key === '/healthz') return { ok: true, json: async () => ({ ok: true }) };
    if (key === '/api/v1/endpoints') return { ok: true, json: async () => ({ data: { items: [] } }) };
    if (key === '/api/v1/tunnels') return { ok: true, json: async () => ({ code: 200 }) };
    return { ok: false };
  };
  const facade = mountZeroNews({
    mount: (_name, run) => { run(); return () => {}; },
    settings: { update: async (patch) => { Object.assign(state, patch); } },
    getState: () => state,
    control: {}, warn: () => {},
    ctx: { effect: () => () => {} },
    name: 'test-transient-retry',
    portOf: () => 49906,
    retryBaseMs: 5,
    runnerFactory: (opts) => createZeroNewsRunner({ ...opts, fetchImpl, runImpl,
      spawnImpl: () => { spawned = true; return { on() {}, unref() {} }; }, sleepImpl: () => Promise.resolve() }),
    ensure: async () => ({ ok: true, path: '/x' }),
  });
  await facade.start();
  assert.equal(starts, 1, '首次连接建隧道失败一次');
  await tick(60);
  assert.ok(starts >= 2, '瞬时失败要排自愈重连，别永久停手让手机连一条死路');
});

test('2603c2 建隧道真配额失败：接线层不排自愈重连，只尝试一次', async () => {
  let starts = 0;
  let spawned = false;
  const state = { zeroNewsEnabled: true, zeroNewsUrl: '' };
  const runImpl = async (_bin, args) => {
    if (args[0] === 'status') return { code: 0, stdout: JSON.stringify({ login: true, connected: spawned }), stderr: '' };
    if (args[0] === 'add') { starts += 1; return { code: 1, stdout: '', stderr: 'create tunnel failed: quota exceeded' }; }
    return { code: 0, stdout: '', stderr: '' };
  };
  const fetchImpl = async (url) => {
    const key = url.replace(/^https?:\/\/[^/]+/, '');
    if (key === '/healthz') return { ok: true, json: async () => ({ ok: true }) };
    if (key === '/api/v1/endpoints') return { ok: true, json: async () => ({ data: { items: [] } }) };
    if (key === '/api/v1/tunnels') return { ok: true, json: async () => ({ code: 200 }) };
    return { ok: false };
  };
  const facade = mountZeroNews({
    mount: (_name, run) => { run(); return () => {}; },
    settings: { update: async (patch) => { Object.assign(state, patch); } },
    getState: () => state,
    control: {}, warn: () => {},
    ctx: { effect: () => () => {} },
    name: 'test-quota-no-retry',
    portOf: () => 49906,
    retryBaseMs: 5,
    runnerFactory: (opts) => createZeroNewsRunner({ ...opts, fetchImpl, runImpl,
      spawnImpl: () => { spawned = true; return { on() {}, unref() {} }; }, sleepImpl: () => Promise.resolve() }),
    ensure: async () => ({ ok: true, path: '/x' }),
  });
  await facade.start();
  await tick(80);
  assert.equal(starts, 1, '真配额错误重试也没用，不该无限退避重连');
});

// ── 线路观察器：连上才轮询，停用 / 断开 / 卸载即停，写回只动地址 ──────────────────────

/** 观察器接线的最小装配：settings 同步写回 state，便于断言只动了哪些字段。 */
function mountWatcher({ state, runner, watcherFactory, readEndpoints, watcherIntervalMs = 10, control } = {}) {
  const writes = [];
  let cleanup = null;
  const ctx = { effect: (fn) => { cleanup = fn(); return () => {}; } };
  const facade = mountZeroNews({
    mount: (_name, run) => run(),
    settings: {
      update: async (patch, options) => { writes.push({ patch, options }); Object.assign(state, patch); },
    },
    getState: () => state,
    control: control || {},
    warn: () => {},
    ctx,
    name: 'test-watcher',
    portOf: () => 18787,
    watcherIntervalMs,
    ...(typeof watcherFactory === 'function' ? { watcherFactory } : {}),
    ...(typeof readEndpoints === 'function' ? { readEndpoints } : {}),
    runnerFactory: () => runner,
    ensure: async () => ({ ok: true, path: '/x' }),
    retryBaseMs: 5,
  });
  return { facade, writes, cleanup: () => { if (cleanup) cleanup(); } };
}

test('连上后观察器开始读 endpoints：换隧道后写回新地址，只动 zeroNewsUrl', async (t) => {
  const state = { zeroNewsEnabled: true, zeroNewsUrl: 'https://old.example.com' };
  let reads = 0;
  const runner = {
    start: async () => ({ phase: 'connected', url: 'https://old.example.com' }),
    stop: () => ({ phase: 'off' }),
    status: () => ({ phase: 'connected' }),
  };
  const env = mountWatcher({
    state, runner,
    readEndpoints: async () => { reads += 1; return { ok: true, urls: ['https://new.example.com'], available: true, error: '' }; },
  });
  t.after(env.cleanup);
  await tick(50);
  assert.ok(reads >= 1, '用户启用且连上后才开始读本机 endpoints');
  assert.equal(state.zeroNewsUrl, 'https://new.example.com', '客户端换域名后要把新地址写回，旧值不该一直留着');
  const write = env.writes.find((w) => w.patch.zeroNewsUrl === 'https://new.example.com');
  assert.deepEqual(write.patch, { zeroNewsUrl: 'https://new.example.com' }, '只写地址，不碰启用开关等字段');
  assert.deepEqual(write.options, { notify: false }, '只落盘，不触发 sidecar 重配');
  assert.equal(state.zeroNewsEnabled, true, '不会把启用开关带偏');
  const afterWrite = env.writes.length;
  await tick(40);
  assert.equal(env.writes.length, afterWrite, '地址没变不重复写');
});

test('面板断开（停用）后观察器停下，不再读 endpoints、不再写回', async (t) => {
  const state = { zeroNewsEnabled: true, zeroNewsUrl: '' };
  let reads = 0;
  const runner = {
    start: async () => ({ phase: 'connected', url: '', running: true }),
    stop: () => ({ phase: 'off' }),
    status: () => ({ phase: 'connected' }),
  };
  const env = mountWatcher({
    state, runner,
    readEndpoints: async () => { reads += 1; return { ok: true, urls: ['https://still.example.com'], available: true, error: '' }; },
  });
  t.after(env.cleanup);
  await tick(30);
  assert.ok(reads >= 1, '断开前观察器在跑');
  await env.facade.stop();
  const writesAtStop = env.writes.length;
  assert.equal(state.zeroNewsEnabled, false);
  // 模拟之后面板把开关拨回开启：已撤掉的定时器不该因为状态变回来又自己续上。
  state.zeroNewsEnabled = true;
  const readsAtStop = reads;
  await tick(50);
  assert.equal(reads, readsAtStop, '停用后观察器定时器已撤掉，仪表盘再打开也不续拍');
  assert.equal(env.writes.length, writesAtStop, '停用后不再写回地址');
});

test('卸载（effect 清理）后观察器停下，不再轮询', async (t) => {
  const state = { zeroNewsEnabled: true, zeroNewsUrl: '' };
  let reads = 0;
  const runner = {
    start: async () => ({ phase: 'connected', url: '', running: true }),
    stop: () => ({ phase: 'off' }),
    status: () => ({ phase: 'connected' }),
  };
  const env = mountWatcher({
    state, runner,
    readEndpoints: async () => { reads += 1; return { ok: true, urls: ['https://still.example.com'], available: true, error: '' }; },
  });
  t.after(env.cleanup);
  await tick(30);
  assert.ok(reads >= 1, '卸载前观察器在跑');
  env.cleanup();
  const readsAtUnmount = reads;
  await tick(50);
  assert.equal(reads, readsAtUnmount, '卸载后不该再有定时器读 endpoints');
});

test('用户没启用 ZeroNews 时不轮询 endpoints', async (t) => {
  const state = { zeroNewsEnabled: false, zeroNewsUrl: 'https://old.example.com' };
  let reads = 0;
  const runner = {
    start: async () => { throw new Error('不该自动连接'); },
    stop: () => ({ phase: 'off' }),
    status: () => ({ phase: 'off' }),
  };
  const env = mountWatcher({
    state, runner,
    readEndpoints: async () => { reads += 1; return { ok: true, urls: ['https://new.example.com'], available: true, error: '' }; },
  });
  t.after(env.cleanup);
  await tick(50);
  assert.equal(reads, 0, '没启用就不该读 endpoints');
  assert.equal(state.zeroNewsUrl, 'https://old.example.com');
});

test('重复 start 只建一个观察器，不叠加定时器', async (t) => {
  const box = { created: 0, starts: 0, stops: 0 };
  const state = { zeroNewsEnabled: true, zeroNewsUrl: '' };
  const runner = {
    start: async () => ({ phase: 'connected', url: 'https://ok.example.com' }),
    stop: () => ({ phase: 'off' }),
    status: () => ({ phase: 'connected' }),
  };
  const env = mountWatcher({
    state, runner,
    watcherFactory: () => {
      box.created += 1;
      return {
        start: () => { box.starts += 1; },
        stop: () => { box.stops += 1; },
        refresh: async () => {},
      };
    },
  });
  t.after(env.cleanup);
  await tick(20);
  await env.facade.start();
  await env.facade.start();
  await tick(20);
  assert.equal(box.created, 1, '观察器随 mount 只建一个，重复 start 不能各起一份');
});

test('端口失配清掉旧地址后观察器停下，不会把失效域名写回来', async (t) => {
  const state = { zeroNewsEnabled: true, zeroNewsUrl: 'https://old.example.com' };
  let phase = 'connected';
  let reads = 0;
  const runner = {
    start: async () => (phase === 'connected'
      ? { phase: 'connected', url: 'https://old.example.com' }
      : { phase: 'error', errorReason: 'port-mismatch', retryable: false, error: '旧隧道指向旧端口' }),
    stop: () => ({ phase: 'off' }),
    status: () => ({ phase }),
  };
  const env = mountWatcher({
    state, runner,
    readEndpoints: async () => { reads += 1; return { ok: true, urls: ['https://old.example.com'], available: true, error: '' }; },
  });
  t.after(env.cleanup);
  await tick(30);
  assert.ok(reads >= 1, '挂载自动连上后观察器在跑');
  phase = 'error';
  await env.facade.start();
  assert.equal(state.zeroNewsUrl, '', '失配后清掉旧地址');
  const readsAtMismatch = reads;
  await tick(50);
  assert.equal(state.zeroNewsUrl, '', '观察器不能把刚清掉的失效域名写回来');
  assert.equal(reads, readsAtMismatch, '失配后不再轮询');
});

/**
 * 公网入口不可达的假体：本地判活由用例决定报什么，start/stop 只记账。
 * `alive` 是函数，每次本地判活调一次，方便「第一次打不通、重启后就通」。
 */
function publicDeadMount(t, { state, alive, options = {} }) {
  const events = [];
  const writes = [];
  let phase = 'connected';
  const runner = {
    start: async () => { events.push('start'); phase = 'connected'; return { phase: 'connected', url: 'https://zn.example.com' }; },
    stop: () => { events.push('stop'); phase = 'off'; return { phase: 'off' }; },
    status: () => ({
      phase,
      url: phase === 'connected' ? 'https://zn.example.com' : '',
      errorReason: phase === 'error' ? 'public-dead' : '',
      retryable: phase === 'error',
    }),
    checkLocalAlive: async () => {
      const result = alive();
      phase = result.phase;
      return result;
    },
  };
  let cleanup = null;
  const ctx = { effect: (fn) => { cleanup = fn(); return () => {}; } };
  const facade = mountZeroNews({
    mount: (_name, run) => run(),
    settings: { update: async (patch, opts) => { writes.push({ patch, opts }); Object.assign(state, patch); } },
    getState: () => state,
    control: {}, warn: () => {}, ctx,
    name: 'test-public-dead',
    portOf: () => 18787,
    localProbeMs: 5,
    retryBaseMs: 5,
    readEndpoints: async () => ({ ok: false, urls: [], available: false, error: '' }),
    runnerFactory: () => runner,
    ensure: async () => ({ ok: true, path: '/x' }),
    ...options,
  });
  t.after(() => { if (cleanup) cleanup(); });
  return { facade, events, writes };
}

test('公网打不开：标 unhealthy、清死链，并先停客户端再拉起（不是只重跑 start 附着回去）', async (t) => {
  const state = { zeroNewsEnabled: true, zeroNewsUrl: 'https://dead.example.com' };
  let probes = 0;
  const { events, writes } = publicDeadMount(t, {
    state,
    alive: () => {
      probes += 1;
      return probes === 1
        ? { phase: 'error', errorReason: 'public-dead', retryable: true, error: 'ZeroNews 客户端显示已连接，但公网地址打不开' }
        : { phase: 'connected', publicReachable: true };
    },
  });
  await tick(50);
  assert.equal(probes >= 2, true, '重启前发现打不开，重启后重新探测');
  assert.ok(events.includes('stop'), '必须先停掉客户端，只重跑 start 会 attach 回同一个进程');
  const stopAt = events.indexOf('stop');
  const restartStart = events.indexOf('start', stopAt);
  assert.ok(stopAt >= 0 && restartStart > stopAt, '停之后要重新拉起');
  assert.equal(events.filter((e) => e === 'stop').length, 1, '公网通了就不再多停一次');
  assert.ok(writes.some((w) => w.patch.zeroNewsUrl === '' && w.opts && w.opts.notify === false),
    '打不开的地址要从状态里清掉，别让手机 / 配对码继续拿到死链');
  assert.equal(state.zeroNewsUrl, 'https://zn.example.com', '重启连上后写回当前地址');
});

test('公网持续打不开：重启用完就停手，写人话且不再无限重启', async (t) => {
  const state = { zeroNewsEnabled: true, zeroNewsUrl: 'https://dead.example.com' };
  const { facade, events } = publicDeadMount(t, {
    state,
    options: { publicRecoveryMax: 2 },
    alive: () => ({ phase: 'error', errorReason: 'public-dead', retryable: true, error: '公网地址打不开，正在重启客户端重试' }),
  });
  await tick(120);
  assert.equal(events.filter((e) => e === 'stop').length, 2, '最多按额度重启 2 次');
  const final = facade.status();
  assert.equal(final.errorReason, 'public-dead-final');
  assert.equal(final.retryable, false, '停手后不再排自动重试');
  assert.match(final.error, /已停止自动重启/, '要写一条明确人话');
  assert.match(final.error, /ZeroNews 控制台|重新接入/, '人话里给出下一步');
  const stopsAfter = events.filter((e) => e === 'stop').length;
  await tick(80);
  assert.equal(events.filter((e) => e === 'stop').length, stopsAfter, '停手之后不再重启');
});

test('公网探通：不重启，维持已连接', async (t) => {
  const state = { zeroNewsEnabled: true, zeroNewsUrl: 'https://zn.example.com' };
  const { events } = publicDeadMount(t, {
    state,
    alive: () => ({ phase: 'connected', publicReachable: true }),
  });
  await tick(50);
  assert.equal(events.filter((e) => e === 'stop').length, 0, '公网通着就不许动客户端');
  assert.equal(events.filter((e) => e === 'start').length, 1, '只有挂载时那一次连接');
});

test('变异证明：公网判死接有界重启，重启时先 stop 再 start，用完写人话', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'zeronews', 'wiring.cjs'), 'utf8');
  assert.match(source, /result\.errorReason === 'public-dead'\) \{[\s\S]*?schedulePublicRecovery\(\)/, '判死要接有界重启');
  assert.match(source, /if \(restartNow\) \{ stopWatcher\(\); runner\.stop\(\); \}/, '重启必须真的停客户端，不能只重跑 start');
  assert.match(source, /已停止自动重启/, '额度用完要留一条人话');
  const stripped = source.replace('if (restartNow) { stopWatcher(); runner.stop(); }', '');
  assert.doesNotMatch(stripped, /if \(restartNow\) \{ stopWatcher\(\); runner\.stop\(\); \}/, '抹掉重启那行守卫必须转红');
});
