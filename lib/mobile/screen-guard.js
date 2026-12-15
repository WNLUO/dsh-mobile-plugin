// 用途：macOS 锁屏时的一键解锁工具（dsh_screen_guard）。
// 只在用户本机、用户主动配置后生效：用户先在自己的 Mac 上输入一次屏幕密码，
// 用 stdin 存进 macOS 钥匙串的 ai.dsh.screen-guard 专用条目；以后 unlock 自动读取并键入。
// 密码不经过工具参数，也不上手机 API。
'use strict';

/**
 * macOS 屏幕锁定时，computer-use 会报 sessionLocked / SESSION_LOCKED 并要求停下。
 * 本工具补的是「用户已授权这一台 Mac」后的最后一步：向系统锁屏窗口输入登录密码并回车。
 *
 * 边界（有意收窄）：
 *  - 只挂在本机 DSH 的 tools 服务上，不在 /api/mobile/v1/* 下，不开任何手机端路由或权限；
 *  - 只支持 macOS 的「登录后用户锁屏」；FileVault 解锁前、无控制台会话、用户名都拿不到的场景不管；
 *  - 工具不接收也不返回密码。用户调用 enroll 时在本机的隐藏输入框里亲自输入一次，密码经 stdin
 *    存进 macOS 钥匙串的 ai.dsh.screen-guard 专用条目（不是读取系统里已有的登录密码）；之后全自动；
 *  - 没配置专用条目时只报 not_configured，不会弹密码框、不会猜。
 *
 * macOS 没有能让后台进程直接「解锁」的官方 API：这里走 System Events 的 keystroke，
 * 需要宿主/系统给 osascript 辅助功能权限（首次会弹窗）。是否可用以真实 Mac 为准，mock 单测只验逻辑。
 */

const { spawn } = require('node:child_process');

const SCREEN_GUARD_SERVICE = 'ai.dsh.screen-guard';
const MAC_OSASCRIPT = '/usr/bin/osascript';
const MAC_SECURITY = '/usr/bin/security';
const MAC_CAFFEINATE = '/usr/bin/caffeinate';
const DEFAULT_TIMEOUT_MS = 3000;
const POLL_ATTEMPTS = 15;
const POLL_INTERVAL_MS = 150;

// CGSessionCopyCurrentDictionary 是只读查询，和 DSH cua 的 NativePlatform.swift 看同一组键。
// JXA 下 C 函数返回 [object Ref]，必须先 ObjC.castRefToObject 才能读 NSDictionary。
const SESSION_STATE_JXA = [
  'ObjC.import("CoreGraphics");',
  'var session = ObjC.castRefToObject($.CGSessionCopyCurrentDictionary());',
  'function flag(key) {',
  '  try { var value = session.objectForKey(key); return !!value && value.boolValue === true; } catch (error) { return false; }',
  '}',
  'console.log(JSON.stringify({ locked: flag("CGSSessionScreenIsLocked"), onConsole: flag("kCGSSessionOnConsoleKey"), loginDone: flag("kCGSessionLoginDoneKey") }));',
].join('\n');

const LOCK_SCREEN_SCRIPT = [
  'tell application "System Events"',
  '  key code 12 using {command down, control down}',
  'end tell',
  '',
].join('\n');

// 隐私屏：用 macOS 自带的 JXA + AppKit 在每块显示器上盖一层黑色无边框置顶窗。
// 不需要编译原生 helper；child 一直跑 osascript，杀掉它就恢复。NSWindowSharingNone 让这层窗
// 尽量不进入系统截屏（是否能被 ScreenCaptureKit 看见要在真机验），计算机操作改用可访问性树即可。
const PRIVACY_OVERLAY_JXA = [
  'ObjC.import("AppKit");',
  'var app = $.NSApplication.sharedApplication;',
  'app.setActivationPolicy($.NSApplicationActivationPolicyAccessory);',
  'app.finishLaunching;',
  'var screens = $.NSScreen.screens;',
  'for (var i = 0; i < screens.count; i += 1) {',
  '  var frame = screens.objectAtIndex(i).frame;',
  '  var win = $.NSWindow.alloc.initWithContentRectStyleMaskBackingDefer(frame, $.NSWindowStyleMaskBorderless, $.NSBackingStoreBuffered, false);',
  '  win.setBackgroundColor($.NSColor.blackColor);',
  '  win.setOpaque(true);',
  '  win.setAlphaValue(1);',
  '  win.setLevel(1000);',
  '  win.setHasShadow(false);',
  '  win.setIgnoresMouseEvents(false);',
  '  win.setReleasedWhenClosed(false);',
  '  win.setHidesOnDeactivate(false);',
  '  win.setSharingType($.NSWindowSharingNone);',
  '  win.setCollectionBehavior($.NSWindowCollectionBehaviorCanJoinAllSpaces | $.NSWindowCollectionBehaviorFullScreenAuxiliary | $.NSWindowCollectionBehaviorStationary);',
  '  win.orderFrontRegardless;',
  '}',
  'console.log("DSH_PRIVACY_OVERLAY_READY " + screens.count);',
  'app.run;',
  '',
].join('\n');
const PRIVACY_READY_MARKER = 'DSH_PRIVACY_OVERLAY_READY';
const PRIVACY_START_TIMEOUT_MS = 3000;
const privacyState = { child: null };
const taskRelockState = { pending: false, agentId: null, lastResult: null };

const NOT_CONFIGURED_MESSAGE = '还没有配置屏幕密码（macOS 钥匙串的 ai.dsh.screen-guard 专用条目）。'
  + '请让用户调用 dsh_screen_guard 的 enroll 动作：会在他本人面前弹隐藏输入框，输入一次后存进这个专用条目，'
  + '以后 unlock 会自动读取并键入。不要把密码发到对话里。';
const ENROLL_PROMPT = '请输入这台 Mac 的锁屏密码。它只会存进钥匙串的 ai.dsh.screen-guard 专用条目，不会显示，也不会进入对话。';

/** 跑一个子进程并把 stdout/stderr 收成字符串；不抛错，超时会杀掉子进程。 */
function runProcess(file, args, options = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(file, args, { stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: -1, stdout: '', stderr: String(error?.message || error) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
      finish({ code: -1, stdout, stderr: stderr || 'timeout' });
    }, options.timeoutMs || DEFAULT_TIMEOUT_MS);
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', (error) => finish({ code: -1, stdout, stderr: String(error?.message || error) }));
    child.on('close', (code) => finish({ code: code == null ? -1 : code, stdout, stderr }));
    try { child.stdin.end(options.input || ''); } catch { /* 关得快时 stdin 可能已关 */ }
  });
}

async function invoke(run, file, args, options = {}) {
  try {
    const result = await run(file, args, options);
    if (result && typeof result === 'object') return result;
    return { code: -1, stdout: '', stderr: 'invalid runner result' };
  } catch (error) {
    return { code: -1, stdout: '', stderr: String(error?.message || error) };
  }
}

/** 把 osascript 的输出（JXA 的 console.log 走 stderr）解析成锁屏状态。 */
function parseScreenState(text) {
  const lines = String(text || '').split(/\r?\n/).reverse();
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) continue;
    try {
      const value = JSON.parse(trimmed);
      if (typeof value.locked !== 'boolean') continue;
      const onConsole = value.onConsole === true;
      const loginDone = value.loginDone === true;
      // 和 NativePlatform.swift 的判定一致：屏幕已锁 → true；明确在控制台且登录完成 → false；其余未知。
      const locked = value.locked === true ? true : (onConsole && loginDone ? false : null);
      return { locked, onConsole, loginDone };
    } catch { /* 不是那行 JSON，继续往上看 */ }
  }
  return null;
}

/** 读当前 macOS 会话状态；读不到返回 null，不猜。 */
async function getScreenState(deps = {}) {
  const run = deps.run || runProcess;
  const result = await invoke(run, MAC_OSASCRIPT, ['-l', 'JavaScript', '-e', SESSION_STATE_JXA], { timeoutMs: 3000 });
  if (result.code !== 0) return null;
  return parseScreenState(`${result.stdout || ''}\n${result.stderr || ''}`);
}

function quoteAppleScriptString(value) {
  return '"' + String(value)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n') + '"';
}

/** 解锁脚本只走 stdin（不以命令行参数传，避免出现在 ps 里）。 */
function buildUnlockScript(password) {
  return [
    'tell application "System Events"',
    '  keystroke ' + quoteAppleScriptString(password),
    '  delay 0.25',
    '  key code 36',
    'end tell',
    '',
  ].join('\n');
}

/** 从 ai.dsh.screen-guard 专用钥匙串条目读密码；没配置（退出码非 0）返回 null。绝不把读到的值写日志/返回值。 */
async function readScreenPassword(deps = {}) {
  const run = deps.run || runProcess;
  const service = deps.service || SCREEN_GUARD_SERVICE;
  const result = await invoke(run, MAC_SECURITY, ['find-generic-password', '-s', service, '-w'], { timeoutMs: 3000 });
  if (result.code !== 0) return null;
  const value = String(result.stdout || '').replace(/\r?\n$/, '');
  return value.length > 0 ? value : null;
}

/** enroll 的隐藏输入框：用户本人输一次（不回显），osascript 只把结果交给本进程的 stdin，不进对话。 */
function buildEnrollScript() {
  return [
    'set answer to display dialog ' + quoteAppleScriptString(ENROLL_PROMPT) + ' default answer "" with hidden answer buttons {"取消", "保存到钥匙串"} default button "保存到钥匙串" cancel button "取消"',
    'return text returned of answer',
    '',
  ].join('\n');
}

/**
 * 一次性登记屏幕密码（用户自己输入版）。不接收 password 参数：密码只来自本机隐藏输入框（或单测注入），
 * 经 security 的 stdin（-w 末位的方式）写进 macOS 钥匙串的 ai.dsh.screen-guard 专用条目。
 * 返回值永不包含密码；之后 unlock 自动读这个条目并模拟输入。
 */
async function enrollScreenPassword(deps = {}) {
  const platform = deps.platform || process.platform;
  if (platform !== 'darwin') {
    return { action: 'enroll', ok: false, changed: false, state: 'unsupported', code: 'unsupported_platform', message: 'dsh_screen_guard 目前只支持 macOS。' };
  }
  const run = deps.run || runProcess;
  let password = null;
  if (typeof deps.askPassword === 'function') {
    try { password = await deps.askPassword(deps); } catch { password = null; }
  } else {
    const asked = await invoke(run, MAC_OSASCRIPT, ['-l', 'AppleScript', '-e', buildEnrollScript()], { timeoutMs: deps.enrollTimeoutMs || 120000 });
    if (asked.code !== 0) {
      return { action: 'enroll', ok: false, changed: false, state: 'unknown', code: 'enroll_cancelled', message: '没有保存：用户取消了密码输入框，或无法显示它。' };
    }
    password = String(asked.stdout || '').replace(/\r?\n$/, '');
  }
  if (typeof password !== 'string' || password.length === 0) {
    return { action: 'enroll', ok: false, changed: false, state: 'unknown', code: 'enroll_cancelled', message: '没有保存：没有拿到密码。' };
  }
  const account = deps.account || process.env.USER || '';
  const service = deps.service || SCREEN_GUARD_SERVICE;
  // -w 放在最后 = security 自己从 stdin 读密码+复述；密码不出现在 argv（ps 看不到）。
  const result = await invoke(run, MAC_SECURITY, ['add-generic-password', '-U', '-a', account, '-s', service, '-w'], {
    timeoutMs: 5000,
    input: password + '\n' + password + '\n',
  });
  if (result.code !== 0) {
    const detail = redact(`${result.stderr || ''} ${result.stdout || ''}`, password);
    return { action: 'enroll', ok: false, changed: false, state: 'unknown', code: 'enroll_failed', message: `写入 macOS 钥匙串失败（exit ${result.code}）${detail ? '：' + detail : ''}` };
  }
  return { action: 'enroll', ok: true, changed: true, state: 'configured', configured: true, code: 'enrolled', message: '已把屏幕密码存进 macOS 钥匙串的 ai.dsh.screen-guard 专用条目。以后 unlock 会自动读取并输入，不需要每次手输。' };
}

function redact(text, secret) {
  let value = String(text || '');
  if (secret) value = value.split(String(secret)).join('[redacted]');
  return value.replace(/\s+/g, ' ').trim().slice(0, 240);
}

function privacyStateFor(deps = {}) {
  return deps.privacyState || privacyState;
}

function privacyOverlayAlive(child) {
  if (!child || child.killed === true) return false;
  if (child.exitCode !== null && child.exitCode !== undefined) return false;
  if (child.signalCode !== null && child.signalCode !== undefined) return false;
  return true;
}

/** 起一个常驻 osascript helper，等它在 stderr 打 READY 再返回。它一死窗口就消失。 */
function startPrivacyOverlay(deps = {}) {
  const spawnFn = deps.spawn || spawn;
  const osascript = deps.osascriptPath || MAC_OSASCRIPT;
  const timeoutMs = deps.privacyStartTimeoutMs == null ? PRIVACY_START_TIMEOUT_MS : deps.privacyStartTimeoutMs;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnFn(osascript, ['-l', 'JavaScript', '-e', PRIVACY_OVERLAY_JXA], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ ok: false, error: String(error?.message || error) });
      return;
    }
    let settled = false;
    let text = '';
    const cleanup = () => {
      try { child.stdout?.removeListener('data', onData); } catch { /* ignore */ }
      try { child.stderr?.removeListener('data', onData); } catch { /* ignore */ }
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      resolve(result);
    };
    const onData = (chunk) => {
      text += String(chunk);
      if (text.includes(PRIVACY_READY_MARKER)) finish({ ok: true, child });
      else if (text.length > 4096) text = text.slice(-1024);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish({ ok: false, error: 'privacy overlay startup timed out' });
    }, timeoutMs);
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.once('error', (error) => finish({ ok: false, error: String(error?.message || error) }));
    child.once('exit', (code, signal) => {
      if (!settled) finish({ ok: false, error: `privacy overlay exited before ready (code ${code}, signal ${signal || ''})` });
    });
  });
}

async function privacyOn(deps = {}) {
  const platform = deps.platform || process.platform;
  if (platform !== 'darwin') {
    return { action: 'privacy_on', ok: false, changed: false, state: 'unsupported', code: 'unsupported_platform', message: 'dsh_screen_guard 目前只支持 macOS。' };
  }
  const state = privacyStateFor(deps);
  if (privacyOverlayAlive(state.child)) {
    return { action: 'privacy_on', ok: true, changed: false, state: 'privacy_on', code: 'already_on', message: '隐私屏遮罩已经开着。' };
  }
  let started = null;
  try { started = await (deps.startPrivacyOverlay || startPrivacyOverlay)(deps); } catch (error) { started = { ok: false, error: String(error?.message || error) }; }
  if (!started || !started.ok || !started.child) {
    const detail = redact(started && started.error ? started.error : '', null);
    return { action: 'privacy_on', ok: false, changed: false, state: 'unknown', code: 'privacy_unavailable', message: `隐私屏遮罩启动失败${detail ? '：' + detail : ''}` };
  }
  state.child = started.child;
  if (typeof started.child.once === 'function') {
    started.child.once('exit', () => { if (state.child === started.child) state.child = null; });
  }
  return { action: 'privacy_on', ok: true, changed: true, state: 'privacy_on', code: 'privacy_on', message: '已开启本机隐私屏：每块显示器上盖了黑色置顶遮罩（AppKit helper）。' };
}

async function privacyOff(deps = {}) {
  const platform = deps.platform || process.platform;
  if (platform !== 'darwin') {
    return { action: 'privacy_off', ok: false, changed: false, state: 'unsupported', code: 'unsupported_platform', message: 'dsh_screen_guard 目前只支持 macOS。' };
  }
  const state = privacyStateFor(deps);
  const child = state.child;
  if (!privacyOverlayAlive(child)) {
    state.child = null;
    return { action: 'privacy_off', ok: true, changed: false, state: 'privacy_off', code: 'not_on', message: '隐私屏遮罩当前没有开。' };
  }
  try { child.kill('SIGTERM'); } catch (error) {
    return { action: 'privacy_off', ok: false, changed: false, state: 'privacy_on', code: 'privacy_off_failed', message: `关掉隐私屏遮罩失败：${redact(error?.message || error, null)}` };
  }
  state.child = null;
  return { action: 'privacy_off', ok: true, changed: true, state: 'privacy_off', code: 'privacy_off', message: '已关闭本机隐私屏遮罩。' };
}

function privacyStatus(deps = {}) {
  const platform = deps.platform || process.platform;
  if (platform !== 'darwin') {
    return { action: 'privacy_status', ok: false, changed: false, state: 'unsupported', code: 'unsupported_platform', message: 'dsh_screen_guard 目前只支持 macOS。' };
  }
  const active = privacyOverlayAlive(privacyStateFor(deps).child);
  return { action: 'privacy_status', ok: true, changed: false, state: active ? 'privacy_on' : 'privacy_off', code: active ? 'privacy_on' : 'privacy_off', message: active ? '本机隐私屏遮罩开着。' : '本机隐私屏遮罩没开。' };
}

function taskRelockStateFor(deps = {}) {
  return deps.taskRelockState || taskRelockState;
}

/** 回锁状态：pending = 解锁成功后挂着一笔「这个 Agent 的任务结束就回锁」。没有计时器、没有时限。 */
function taskRelockStatus(deps = {}) {
  const state = taskRelockStateFor(deps);
  return { pending: state.pending === true, agentId: state.agentId || null, lastResult: state.lastResult || null };
}

function clearTaskRelock(deps = {}) {
  const state = taskRelockStateFor(deps);
  state.pending = false;
  state.agentId = null;
  return state;
}

function markTaskRelockPending(deps = {}) {
  const state = taskRelockStateFor(deps);
  state.pending = true;
  state.agentId = typeof deps.agentId === 'string' && deps.agentId ? deps.agentId : null;
  state.lastResult = null;
  return state;
}

/**
 * 任务结束回锁：只在同一个 Agent 的一轮走到 idle（答完、退出或被中止）时兑现一次。
 * 没挂 pending 就什么都不做；先关隐私屏，再 lockScreen。没有计时器，任务多久都没关系。
 */
async function relockOnTaskEnd(deps = {}) {
  const state = taskRelockStateFor(deps);
  if (!state.pending) {
    return { action: 'relock_on_task_end', ok: true, changed: false, state: 'idle', code: 'no_relock_pending', message: '当前没有待执行的任务结束回锁。' };
  }
  if (deps.agentId && state.agentId && deps.agentId !== state.agentId) {
    return { action: 'relock_on_task_end', ok: true, changed: false, state: 'idle', code: 'other_agent', message: '这个 Agent 不是解锁时记录的 Agent，不回锁。' };
  }
  // 先认领，防止同一刻多个 idle 事件重复跑；失败时把 pending 还回去，下次还能回锁。
  state.pending = false;
  let before = null;
  try { before = await getScreenState(deps); } catch { /* 读不到也继续试 */ }
  if (before && before.locked === true) {
    state.lastResult = { action: 'relock_on_task_end', ok: true, changed: false, state: 'locked', code: 'already_locked', message: '任务结束回锁：屏幕已经锁定。' };
    clearTaskRelock(deps);
    return state.lastResult;
  }
  try { await privacyOff(deps); } catch { /* 没开遮罩或关失败都不拦锁屏 */ }
  const result = await lockScreen(deps);
  state.lastResult = result;
  if (!result.ok) state.pending = true;
  return result;
}

/** agent/status 事件处理：只对「解锁时那个 Agent」的 idle 生效。返回 Promise 或 null。 */
function onAgentStatusForRelock(payload, deps = {}) {
  const state = taskRelockStateFor(deps);
  if (!state.pending || !payload || payload.status !== 'idle') return null;
  const id = payload.agent?.id;
  if (state.agentId && id !== state.agentId) return null;
  return relockOnTaskEnd({ ...deps, agentId: id });
}

function installTaskEndRelock(ctx, deps = {}) {
  if (!ctx || typeof ctx.on !== 'function') return () => {};
  try {
    const dispose = ctx.on('agent/status', (payload) => {
      try {
        const pending = onAgentStatusForRelock(payload, deps);
        if (pending && typeof pending.catch === 'function') pending.catch(() => {});
      } catch { /* 回锁失败不能影响宿主事件循环 */ }
    }, { global: true });
    return typeof dispose === 'function' ? dispose : () => {};
  } catch { return () => {}; }
}

/** 报告锁屏状态与是否已配置（不读回密码本身）。 */
async function screenGuardStatus(deps = {}) {
  const platform = deps.platform || process.platform;
  if (platform !== 'darwin') {
    return { action: 'status', ok: true, changed: false, state: 'unsupported', configured: false, code: 'unsupported_platform', message: 'dsh_screen_guard 目前只支持 macOS。' };
  }
  const state = await getScreenState(deps);
  const configured = (await readScreenPassword(deps)) !== null;
  if (!state || state.locked === null) {
    return { action: 'status', ok: true, changed: false, state: 'unknown', configured, code: 'state_unknown', message: '读不到 macOS 当前控制台会话的锁屏状态；先按 computer-use 的提示确认桌面可用。' };
  }
  const locked = state.locked === true;
  const relockPending = taskRelockStatus(deps).pending;
  return {
    action: 'status',
    ok: true,
    changed: false,
    state: locked ? 'locked' : 'unlocked',
    configured,
    code: locked ? (configured ? 'locked_configured' : 'locked_not_configured') : 'unlocked',
    relockPending,
    message: locked
      ? (configured ? '屏幕已锁，已配置一键解锁。' : NOT_CONFIGURED_MESSAGE)
      : (relockPending ? '屏幕当前未锁定；任务结束回锁已就绪。' : '屏幕当前未锁定。'),
  };
}

/**
 * 一键解锁：确认已锁 → 从钥匙串取密码 → 唤醒显示器 → 用 System Events 输入密码并回车 → 再看状态。
 * 只有读到 locked === false 才返回 ok:true；是否真的解锁以这一次重新读取为准。
 */
async function unlockScreen(deps = {}) {
  const platform = deps.platform || process.platform;
  if (platform !== 'darwin') {
    return { action: 'unlock', ok: false, changed: false, state: 'unsupported', code: 'unsupported_platform', message: 'dsh_screen_guard 目前只支持 macOS。' };
  }
  let before = null;
  try { before = await getScreenState(deps); } catch { /* 读不到走下面的 state_unknown */ }
  if (!before || before.locked === null) {
    return { action: 'unlock', ok: false, changed: false, state: 'unknown', code: 'state_unknown', message: '读不到 macOS 当前控制台会话的锁屏状态，未发解锁按键。' };
  }
  if (before.locked === false) {
    const relockPending = taskRelockStatus(deps).pending;
    return { action: 'unlock', ok: true, changed: false, state: 'unlocked', code: 'not_locked', relockPending, message: relockPending ? '屏幕当前未锁定，不需要解锁；任务结束回锁仍就绪。' : '屏幕当前未锁定，不需要解锁。' };
  }
  const password = await readScreenPassword(deps);
  if (password === null) {
    return { action: 'unlock', ok: false, changed: false, state: 'locked', code: 'not_configured', message: NOT_CONFIGURED_MESSAGE };
  }
  const run = deps.run || runProcess;
  const sleep = deps.sleep || ((ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)));
  // 显示器睡了就先制造一点用户活动；caffeinate -u -t 1 一秒后自己退出。
  await invoke(run, MAC_CAFFEINATE, ['-u', '-t', '1'], { timeoutMs: 2500 });
  await sleep(200);
  const sent = await invoke(run, MAC_OSASCRIPT, [], { input: buildUnlockScript(password), timeoutMs: 5000 });
  if (sent.code !== 0) {
    const detail = redact(`${sent.stderr || ''} ${sent.stdout || ''}`, password);
    return { action: 'unlock', ok: false, changed: false, state: 'locked', code: 'osascript_failed', message: `osascript 执行失败（exit ${sent.code}）${detail ? '：' + detail : ''}` };
  }
  let after = null;
  const attempts = deps.pollAttempts || POLL_ATTEMPTS;
  const interval = deps.pollIntervalMs == null ? POLL_INTERVAL_MS : deps.pollIntervalMs;
  for (let i = 0; i < attempts; i += 1) {
    await sleep(interval);
    try { after = await getScreenState(deps); } catch { after = null; }
    if (after && after.locked === false) {
      const relockPending = deps.relockOnTaskEnd !== false;
      if (relockPending) markTaskRelockPending(deps);
      else clearTaskRelock(deps);
      return {
        action: 'unlock', ok: true, changed: true, state: 'unlocked', code: 'unlocked', relockPending,
        message: '已输入登录密码并确认屏幕已解锁。读一次新的 computer-use 状态再继续。'
          + (relockPending ? '任务结束回锁已就绪：这个 Agent 的 agent/status 变为 idle 时，会先关隐私屏再锁屏；也可随时调用 lock 主动回锁。' : ''),
      };
    }
  }
  return { action: 'unlock', ok: false, changed: false, state: after && after.locked ? 'locked' : 'unknown', code: 'unlock_failed', message: '已发送解锁按键，但重新读取时屏幕仍未解锁。检查辅助功能权限和钥匙串里的密码后重试。' };
}

/** 收尾：把屏幕重新锁上（Control-Command-Q）。只有明确调用才做。 */
async function lockScreen(deps = {}) {
  const platform = deps.platform || process.platform;
  if (platform !== 'darwin') {
    return { action: 'lock', ok: false, changed: false, state: 'unsupported', code: 'unsupported_platform', message: 'dsh_screen_guard 目前只支持 macOS。' };
  }
  const run = deps.run || runProcess;
  const result = await invoke(run, MAC_OSASCRIPT, [], { input: LOCK_SCREEN_SCRIPT, timeoutMs: 3000 });
  if (result.code !== 0) {
    return { action: 'lock', ok: false, changed: false, state: 'unknown', code: 'osascript_failed', message: `锁屏快捷键发送失败（exit ${result.code}）。` };
  }
  clearTaskRelock(deps);
  return { action: 'lock', ok: true, changed: true, state: 'unknown', code: 'lock_sent', message: '已发送锁定屏幕快捷键（Control-Command-Q）。' };
}

/**
 * 挂 dsh_screen_guard。deps.defineTool 只是单测注入点；真机由宿主的 @deepseek-ai/dsh-tools 定义。
 */
function registerScreenGuardTool(ctx, deps = {}) {
  let defineTool = deps.defineTool;
  if (typeof defineTool !== 'function') {
    ({ defineTool } = require('@deepseek-ai/dsh-tools'));
  }
  let tools = null;
  try { tools = ctx.tools ?? null; } catch (error) {
    if (!String(error?.message || error).includes('without inject')) throw error;
  }
  if (!tools && typeof ctx.get === 'function') tools = ctx.get('tools') || null;
  if (!tools || typeof tools.register !== 'function') return false;
  return tools.register(defineTool({
    name: 'dsh_screen_guard',
    description: 'macOS-only opt-in screen unlock helper. Use only after a computer-use call reports sessionLocked true or SESSION_LOCKED, and only when the user has set this up. '
      + 'The user must first set it up with action enroll: a local hidden-answer dialog asks them once and stores the screen password (via stdin) in the dedicated macOS Keychain item ai.dsh.screen-guard; every later unlock reads it and types automatically. This tool never accepts or returns a password. '
      + 'Actions: status reports locked/unlocked and whether configured; enroll asks the user locally, once, for the screen password (never pass a password as an argument); unlock wakes the display, types the saved password at the macOS lock screen and verifies the state again; lock locks the screen again after you finish. '
      + 'privacy_on covers every display with a local always-on-top black AppKit overlay (no screenshot/vision; accessibility state still works), privacy_status reports whether that overlay is on, and privacy_off removes it. '
      + 'After unlock, read a fresh computer-use state before UI actions. If relock_on_task_end is true (the default), a pending task-end re-lock is remembered for this Agent: when its agent/status becomes idle (the turn finishes or exits), it first removes the privacy overlay and then locks the screen. There is no countdown or time limit. Call lock at any time to re-lock immediately. Call privacy_on only when the user wants the screen hidden; call privacy_off before handing the screen back.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['status', 'enroll', 'unlock', 'lock', 'privacy_on', 'privacy_off', 'privacy_status'],
        description: 'status: report whether the macOS console session is locked and whether a password is configured. enroll: show a local hidden-answer dialog so the user can enter their screen password once; it is stored in the dedicated ai.dsh.screen-guard Keychain item for automatic use later (never pass a password as an argument). unlock: one-shot unlock. lock: send the lock-screen shortcut when finished. privacy_on / privacy_off: add or remove the black privacy overlay on every display. privacy_status: report whether the overlay is on.',
      },
      relock_on_task_end: {
        type: 'boolean',
        description: 'unlock only: default true. After unlock, remember a pending task-end re-lock for this Agent; when its agent/status becomes idle (turn done or exited), close the privacy overlay and send the lock shortcut. There is no time limit. Set false to skip that and call lock yourself.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          action: { type: 'string' },
          ok: { type: 'boolean' },
          changed: { type: 'boolean' },
          state: { type: 'string' },
          configured: { type: 'boolean' },
          code: { type: 'string' },
          message: { type: 'string' },
          relockPending: { type: 'boolean' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: String(value?.message || value?.code || 'dsh_screen_guard') }],
    },
    execute: async (args = {}, exec = {}) => {
      const callDeps = { ...deps, agentId: exec?.agent?.id || deps.agentId || null };
      if (args.action === 'status') return screenGuardStatus(callDeps);
      if (args.action === 'enroll') return enrollScreenPassword(callDeps);
      if (args.action === 'unlock') return unlockScreen({ ...callDeps, relockOnTaskEnd: args.relock_on_task_end !== false });
      if (args.action === 'lock') return lockScreen(callDeps);
      if (args.action === 'privacy_on') return privacyOn(callDeps);
      if (args.action === 'privacy_off') return privacyOff(callDeps);
      if (args.action === 'privacy_status') return privacyStatus(callDeps);
      return { action: String(args.action || ''), ok: false, changed: false, state: 'unknown', code: 'invalid_action', message: 'action 必须是 status、enroll、unlock、lock、privacy_on、privacy_off 或 privacy_status。' };
    },
  }));
}

/** 装配层入口：宿主没有 tools 服务时只少这个工具。 */
function installScreenGuard(ctx, deps = {}) {
  const registered = registerScreenGuardTool(ctx, deps);
  if (registered === false) return false;
  installTaskEndRelock(ctx, deps);
  return registered;
}

module.exports = {
  LOCK_SCREEN_SCRIPT,
  PRIVACY_OVERLAY_JXA,
  PRIVACY_READY_MARKER,
  SCREEN_GUARD_SERVICE,
  SESSION_STATE_JXA,
  buildUnlockScript,
  buildEnrollScript,
  enrollScreenPassword,
  getScreenState,
  installScreenGuard,
  installTaskEndRelock,
  lockScreen,
  onAgentStatusForRelock,
  parseScreenState,
  privacyOff,
  privacyOn,
  privacyStatus,
  quoteAppleScriptString,
  readScreenPassword,
  registerScreenGuardTool,
  runProcess,
  screenGuardStatus,
  startPrivacyOverlay,
  taskRelockStateFor,
  taskRelockStatus,
  relockOnTaskEnd,
  unlockScreen,
};
