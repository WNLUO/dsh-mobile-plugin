'use strict';

/**
 * dsh_screen_guard 的纯逻辑测试：不真的读写钥匙串、不真的碰锁屏窗口。
 * 钉住三件事：状态解析与 cua 的判定一致；密码只在 stdin 的 AppleScript 里、绝不回显；
 * 没配置时只报 not_configured，配置了也只以重新读到 unlocked 为成功。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const {
  PRIVACY_OVERLAY_JXA,
  SCREEN_GUARD_SERVICE,
  buildEnrollScript,
  buildUnlockScript,
  enrollScreenPassword,
  getScreenState,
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
  screenGuardStatus,
  startPrivacyOverlay,
  taskRelockStatus,
  unlockScreen,
} = require('../lib/mobile/screen-guard.js');

function stateJson(locked, onConsole = true, loginDone = true) {
  return JSON.stringify({ locked, onConsole, loginDone });
}

test('parseScreenState：锁屏 true、明确未锁 false、其余为 unknown(null)，并认 stderr 的 JXA 输出', () => {
  assert.deepEqual(parseScreenState(`noise\n${stateJson(true)}\n`), { locked: true, onConsole: true, loginDone: true });
  assert.deepEqual(parseScreenState(stateJson(false)), { locked: false, onConsole: true, loginDone: true });
  assert.equal(parseScreenState(stateJson(false, false, true)).locked, null);
  assert.equal(parseScreenState(''), null);
  assert.equal(parseScreenState('{not json}'), null);
});

test('quoteAppleScriptString 转义反斜杠/引号/换行，buildUnlockScript 发出回车', () => {
  assert.equal(quoteAppleScriptString('a"b\\c\n'), '"a\\"b\\\\c\\n"');
  const script = buildUnlockScript('p"a\\ss');
  assert.match(script, /keystroke "p\\"a\\\\ss"/);
  assert.match(script, /key code 36/);
});

test('getScreenState 用 JXA，结果在 stderr 也能解析', async () => {
  const calls = [];
  const run = async (file, args) => {
    calls.push({ file, args });
    return { code: 0, stdout: '', stderr: stateJson(true) };
  };
  const state = await getScreenState({ run });
  assert.deepEqual(state, { locked: true, onConsole: true, loginDone: true });
  assert.equal(calls[0].file, '/usr/bin/osascript');
  assert.deepEqual(calls[0].args.slice(0, 2), ['-l', 'JavaScript']);
});

test('readScreenPassword 只认退出码 0 且非空；没配置返回 null', async () => {
  const yes = await readScreenPassword({ run: async () => ({ code: 0, stdout: 'pw-with-newline\n', stderr: '' }) });
  assert.equal(yes, 'pw-with-newline');
  const no = await readScreenPassword({ run: async () => ({ code: 44, stdout: '', stderr: 'not found' }) });
  assert.equal(no, null);
  const empty = await readScreenPassword({ run: async () => ({ code: 0, stdout: '\n', stderr: '' }) });
  assert.equal(empty, null);
});

test('enrollScreenPassword：用户隐藏输入一次，经 security stdin 存进专用钥匙串项；不入参、不回显', async () => {
  const calls = [];
  const run = async (file, args, options = {}) => {
    calls.push({ file, args, options });
    if (file.endsWith('/security')) return { code: 0, stdout: '', stderr: '' };
    throw new Error(`unexpected command ${file}`);
  };
  const result = await enrollScreenPassword({ platform: 'darwin', run, account: 'alice', askPassword: async () => 's3cret-pw' });
  assert.equal(result.ok, true);
  assert.equal(result.code, 'enrolled');
  assert.equal(result.configured, true);
  assert.equal(JSON.stringify(result).includes('s3cret-pw'), false);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['add-generic-password', '-U', '-a', 'alice', '-s', 'ai.dsh.screen-guard', '-w']);
  assert.equal(calls[0].args.includes('s3cret-pw'), false);
  assert.equal(calls[0].options.input, 's3cret-pw\ns3cret-pw\n');
  assert.match(buildEnrollScript(), /display dialog/);
  assert.match(buildEnrollScript(), /with hidden answer/);
});

test('enrollScreenPassword：取消或空密码 → enroll_cancelled，不写钥匙串', async () => {
  let called = 0;
  const result = await enrollScreenPassword({ platform: 'darwin', account: 'alice', askPassword: async () => null, run: async () => { called += 1; return { code: 0 }; } });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'enroll_cancelled');
  assert.equal(called, 0);
});

test('enrollScreenPassword：写入失败时脱敏，不把密码回显进 message', async () => {
  const result = await enrollScreenPassword({
    platform: 'darwin', account: 'alice', askPassword: async () => 's3cret-pw',
    run: async () => ({ code: 1, stdout: '', stderr: 'failed for s3cret-pw' }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'enroll_failed');
  assert.match(result.message, /\[redacted\]/);
  assert.equal(result.message.includes('s3cret-pw'), false);
});

test('unlockScreen：非 macOS 直接 unsupported，不发任何命令', async () => {
  let called = 0;
  const result = await unlockScreen({ platform: 'linux', run: async () => { called += 1; return { code: 0 }; } });
  assert.equal(result.code, 'unsupported_platform');
  assert.equal(called, 0);
});

test('unlockScreen：屏幕本来没锁 → ok, changed:false，也不读钥匙串', async () => {
  let called = 0;
  const run = async () => { called += 1; return { code: 0, stdout: stateJson(false), stderr: '' }; };
  const result = await unlockScreen({ platform: 'darwin', run });
  assert.equal(result.ok, true);
  assert.equal(result.changed, false);
  assert.equal(result.code, 'not_locked');
  assert.equal(called, 1);
});

test('unlockScreen：没配置钥匙串 → not_configured，不往锁屏窗口发任何东西', async () => {
  const calls = [];
  const run = async (file, args, options = {}) => {
    calls.push({ file, args, options });
    if (file.endsWith('/osascript') && Array.isArray(args) && args.includes('JavaScript')) return { code: 0, stdout: stateJson(true), stderr: '' };
    if (file.endsWith('/security')) return { code: 44, stdout: '', stderr: 'item not found' };
    throw new Error('不该走到这里');
  };
  const result = await unlockScreen({ platform: 'darwin', run });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'not_configured');
  assert.equal(calls.some((call) => call.options.input), false);
});

test('unlockScreen：从钥匙串取密码（不出现在返回值），经 stdin 输入并重新读到 unlocked 才算成功', async () => {
  let stateCalls = 0;
  const calls = [];
  const relockState = { pending: false, agentId: null, lastResult: null };
  const run = async (file, args, options = {}) => {
    calls.push({ file, args, options });
    if (file.endsWith('/osascript') && args.includes('JavaScript')) {
      stateCalls += 1;
      return { code: 0, stdout: '', stderr: stateJson(stateCalls === 1) };
    }
    if (file.endsWith('/security')) return { code: 0, stdout: 'topsecret\n', stderr: '' };
    if (file.endsWith('/caffeinate')) return { code: 0, stdout: '', stderr: '' };
    if (file.endsWith('/osascript') && options.input) return { code: 0, stdout: '', stderr: '' };
    throw new Error(`unexpected command ${file}`);
  };
  const result = await unlockScreen({ platform: 'darwin', run, sleep: async () => {}, pollAttempts: 2, agentId: 'agent-a', taskRelockState: relockState });
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);
  assert.equal(result.state, 'unlocked');
  assert.equal(result.relockPending, true);
  assert.equal(relockState.pending, true);
  assert.equal(relockState.agentId, 'agent-a');
  assert.equal(JSON.stringify(result).includes('topsecret'), false);
  const sent = calls.find((call) => call.options.input);
  assert.match(sent.options.input, /keystroke "topsecret"/);
  assert.equal(sent.args.includes('topsecret'), false);
});

test('unlockScreen：relockOnTaskEnd:false → 不挂任务结束回锁', async () => {
  let stateCalls = 0;
  const relockState = { pending: false, agentId: null, lastResult: null };
  const run = async (file, args, options = {}) => {
    if (file.endsWith('/osascript') && args.includes('JavaScript')) {
      stateCalls += 1;
      return { code: 0, stdout: '', stderr: stateJson(stateCalls === 1) };
    }
    if (file.endsWith('/security')) return { code: 0, stdout: 'pw\n', stderr: '' };
    if (file.endsWith('/caffeinate')) return { code: 0, stdout: '', stderr: '' };
    if (file.endsWith('/osascript') && options.input) return { code: 0, stdout: '', stderr: '' };
    throw new Error(`unexpected command ${file}`);
  };
  const result = await unlockScreen({ platform: 'darwin', run, sleep: async () => {}, pollAttempts: 2, agentId: 'agent-a', relockOnTaskEnd: false, taskRelockState: relockState });
  assert.equal(result.ok, true);
  assert.equal(result.relockPending, false);
  assert.equal(relockState.pending, false);
});

test('taskRelockStatus：没有 pending 时不设时限、只有布尔 pending', () => {
  const state = { pending: false, agentId: null, lastResult: null };
  assert.deepEqual(taskRelockStatus({ taskRelockState: state }), { pending: false, agentId: null, lastResult: null });
  state.pending = true;
  state.agentId = 'agent-a';
  assert.equal(taskRelockStatus({ taskRelockState: state }).pending, true);
  assert.equal('relockInMs' in taskRelockStatus({ taskRelockState: state }), false);
});

test('onAgentStatusForRelock：只认那个 Agent 的 idle，先关隐私屏再锁屏，完成清 pending', async () => {
  let killed = false;
  const child = { exitCode: null, signalCode: null, killed: false, kill: () => { killed = true; return true; } };
  const relockState = { pending: true, agentId: 'agent-a', lastResult: null };
  const calls = [];
  const run = async (file, args, options = {}) => {
    calls.push({ file, args, options });
    if (file.endsWith('/osascript') && args.includes('JavaScript')) return { code: 0, stdout: '', stderr: stateJson(false) };
    if (file.endsWith('/osascript') && options.input) return { code: 0, stdout: '', stderr: '' };
    throw new Error(`unexpected command ${file}`);
  };
  const deps = { platform: 'darwin', run, privacyState: { child }, taskRelockState: relockState };
  assert.equal(onAgentStatusForRelock({ status: 'idle', agent: { id: 'agent-b' } }, deps), null);
  assert.equal(onAgentStatusForRelock({ status: 'running', agent: { id: 'agent-a' } }, deps), null);
  assert.equal(relockState.pending, true);
  const pending = onAgentStatusForRelock({ status: 'idle', agent: { id: 'agent-a' } }, deps);
  assert.ok(pending && typeof pending.then === 'function');
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.code, 'lock_sent');
  assert.equal(killed, true);
  assert.equal(relockState.pending, false);
  assert.equal(calls.some((call) => call.options.input && call.options.input.includes('key code 12 using {command down, control down}')), true);
});

test('installTaskEndRelock：用 global 的 agent/status 监听；没有 ctx.on 时静默跳过', () => {
  let handler = null;
  let options = null;
  const ctx = { on: (event, value, opts) => { if (event === 'agent/status') { handler = value; options = opts; } return () => {}; } };
  const dispose = installTaskEndRelock(ctx, { taskRelockState: { pending: false, agentId: null, lastResult: null } });
  assert.equal(typeof handler, 'function');
  assert.deepEqual(options, { global: true });
  assert.equal(typeof dispose, 'function');
  const noop = installTaskEndRelock({}, {});
  assert.equal(typeof noop, 'function');
  assert.equal(noop(), undefined);
});

test('unlockScreen：osascript 报错时做脱敏，不把密码回显进 message', async () => {
  const run = async (file, args, options = {}) => {
    if (file.endsWith('/osascript') && args.includes('JavaScript')) return { code: 0, stdout: stateJson(true), stderr: '' };
    if (file.endsWith('/security')) return { code: 0, stdout: 'mypw\n', stderr: '' };
    if (file.endsWith('/caffeinate')) return { code: 0 };
    if (file.endsWith('/osascript') && options.input) return { code: 1, stdout: '', stderr: 'failure near "mypw"' };
    throw new Error('unexpected');
  };
  const result = await unlockScreen({ platform: 'darwin', run, sleep: async () => {} });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'osascript_failed');
  assert.match(result.message, /\[redacted\]/);
  assert.equal(result.message.includes('mypw'), false);
});

test('screenGuardStatus：报 locked/unlocked 与 configured，不泄密码', async () => {
  const run = async (file) => file.endsWith('/osascript')
    ? { code: 0, stdout: stateJson(true), stderr: '' }
    : { code: 0, stdout: 'topsecret\n', stderr: '' };
  const result = await screenGuardStatus({ platform: 'darwin', run });
  assert.equal(result.state, 'locked');
  assert.equal(result.configured, true);
  assert.equal(JSON.stringify(result).includes('topsecret'), false);
  assert.equal(SCREEN_GUARD_SERVICE, 'ai.dsh.screen-guard');
});

test('lockScreen 发 Control-Command-Q 的 AppleScript', async () => {
  let script = '';
  const result = await lockScreen({ platform: 'darwin', run: async (_file, _args, options = {}) => { script = options.input || ''; return { code: 0 }; } });
  assert.equal(result.ok, true);
  assert.match(script, /key code 12 using \{command down, control down\}/);
});

test('registerScreenGuardTool 注册工具名、七动作与渲染；可用注入的 defineTool 不依赖宿主包', async () => {
  let registered = null;
  const ctx = { tools: { register: (tool) => { registered = tool; } } };
  const defineTool = (value) => value;
  registerScreenGuardTool(ctx, { defineTool, platform: 'linux' });
  assert.equal(registered.name, 'dsh_screen_guard');
  assert.deepEqual(registered.parameters.action.enum, ['status', 'enroll', 'unlock', 'lock', 'privacy_on', 'privacy_off', 'privacy_status']);
  assert.equal(registered.parameters.relock_on_task_end.type, 'boolean');
  assert.equal(registered.output.schema.properties.relockPending.type, 'boolean');
  assert.match(registered.description, /never accepts or returns a password/);
  const result = await registered.execute({ action: 'status' });
  assert.equal(result.code, 'unsupported_platform');
  assert.equal(registered.output.render({}, result)[0].type, 'text');
});

test('registerScreenGuardTool execute：从 exec.agent.id 记任务结束回锁的归属', async () => {
  let registered = null;
  let stateCalls = 0;
  const relockState = { pending: false, agentId: null, lastResult: null };
  const run = async (file, args, options = {}) => {
    if (file.endsWith('/osascript') && args.includes('JavaScript')) {
      stateCalls += 1;
      return { code: 0, stdout: '', stderr: stateJson(stateCalls === 1) };
    }
    if (file.endsWith('/security')) return { code: 0, stdout: 'pw\n', stderr: '' };
    if (file.endsWith('/caffeinate')) return { code: 0, stdout: '', stderr: '' };
    if (file.endsWith('/osascript') && options.input) return { code: 0, stdout: '', stderr: '' };
    throw new Error(`unexpected command ${file}`);
  };
  registerScreenGuardTool(
    { tools: { register: (tool) => { registered = tool; } } },
    { defineTool: (value) => value, platform: 'darwin', run, sleep: async () => {}, pollAttempts: 2, taskRelockState: relockState },
  );
  const result = await registered.execute({ action: 'unlock' }, { agent: { id: 'agent-from-exec' } });
  assert.equal(result.ok, true);
  assert.equal(result.relockPending, true);
  assert.equal(relockState.agentId, 'agent-from-exec');
});

test('PRIVACY_OVERLAY_JXA：全屏黑色置顶窗、加入所有 Space、不参与共享', () => {
  assert.match(PRIVACY_OVERLAY_JXA, /NSApplicationActivationPolicyAccessory/);
  assert.match(PRIVACY_OVERLAY_JXA, /NSWindowStyleMaskBorderless/);
  assert.match(PRIVACY_OVERLAY_JXA, /NSColor\.blackColor/);
  assert.match(PRIVACY_OVERLAY_JXA, /setLevel\(1000\)/);
  assert.match(PRIVACY_OVERLAY_JXA, /NSWindowSharingNone/);
  assert.match(PRIVACY_OVERLAY_JXA, /NSWindowCollectionBehaviorCanJoinAllSpaces/);
  assert.match(PRIVACY_OVERLAY_JXA, /DSH_PRIVACY_OVERLAY_READY/);
});

test('privacyOn：非 macOS 直接 unsupported，不启动 helper', async () => {
  let called = false;
  const result = await privacyOn({ platform: 'linux', startPrivacyOverlay: async () => { called = true; return { ok: true }; } });
  assert.equal(result.code, 'unsupported_platform');
  assert.equal(called, false);
});

test('privacyOn：启动成功 → privacy_on；已开时不重复启动', async () => {
  const child = { exitCode: null, signalCode: null, killed: false, once: () => {} };
  const state = { child: null };
  let calls = 0;
  const deps = { platform: 'darwin', privacyState: state, startPrivacyOverlay: async () => { calls += 1; return { ok: true, child }; } };
  const first = await privacyOn(deps);
  assert.equal(first.ok, true);
  assert.equal(first.changed, true);
  assert.equal(first.state, 'privacy_on');
  assert.equal(state.child, child);
  const second = await privacyOn(deps);
  assert.equal(second.code, 'already_on');
  assert.equal(calls, 1);
  assert.equal(privacyStatus(deps).state, 'privacy_on');
});

test('privacyOn：helper 起不来 → privacy_unavailable，不改变状态', async () => {
  const state = { child: null };
  const result = await privacyOn({ platform: 'darwin', privacyState: state, startPrivacyOverlay: async () => ({ ok: false, error: 'boom' }) });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'privacy_unavailable');
  assert.match(result.message, /boom/);
  assert.equal(state.child, null);
});

test('privacyOff：kill helper → privacy_off；没开时只报 not_on', async () => {
  let killed = false;
  const child = { exitCode: null, signalCode: null, killed: false, kill: () => { killed = true; return true; } };
  const state = { child };
  const first = await privacyOff({ platform: 'darwin', privacyState: state });
  assert.equal(first.ok, true);
  assert.equal(first.changed, true);
  assert.equal(first.state, 'privacy_off');
  assert.equal(killed, true);
  assert.equal(state.child, null);
  const second = await privacyOff({ platform: 'darwin', privacyState: state });
  assert.equal(second.code, 'not_on');
  assert.equal(privacyStatus({ platform: 'darwin', privacyState: state }).state, 'privacy_off');
});

test('startPrivacyOverlay：等 helper 的 READY 标记才 resolve', async () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  child.kill = () => { child.killed = true; return true; };
  let seen = null;
  const pending = startPrivacyOverlay({ spawn: (file, args, options) => { seen = { file, args, options }; return child; }, privacyStartTimeoutMs: 1000 });
  child.stderr.emit('data', 'noise\nDSH_PRIVACY_OVERLAY_READY 1\n');
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.child, child);
  assert.equal(seen.file, '/usr/bin/osascript');
  assert.equal(seen.args[0], '-l');
  assert.equal(seen.args[1], 'JavaScript');
  assert.equal(seen.args[3], PRIVACY_OVERLAY_JXA);
});
