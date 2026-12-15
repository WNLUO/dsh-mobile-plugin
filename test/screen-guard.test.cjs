'use strict';

/**
 * dsh_screen_guard 的纯逻辑测试：不真的读写钥匙串、不真的碰锁屏窗口。
 * 钉住三件事：状态解析与 cua 的判定一致；密码只在 stdin 的 AppleScript 里、绝不回显；
 * 没配置时只报 not_configured，配置了也只以重新读到 unlocked 为成功。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  SCREEN_GUARD_SERVICE,
  buildUnlockScript,
  getScreenState,
  lockScreen,
  parseScreenState,
  quoteAppleScriptString,
  readScreenPassword,
  registerScreenGuardTool,
  screenGuardStatus,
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
  const result = await unlockScreen({ platform: 'darwin', run, sleep: async () => {}, pollAttempts: 2 });
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);
  assert.equal(result.state, 'unlocked');
  assert.equal(JSON.stringify(result).includes('topsecret'), false);
  const sent = calls.find((call) => call.options.input);
  assert.match(sent.options.input, /keystroke "topsecret"/);
  assert.equal(sent.args.includes('topsecret'), false);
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

test('registerScreenGuardTool 注册工具名、三动作与渲染；可用注入的 defineTool 不依赖宿主包', async () => {
  let registered = null;
  const ctx = { tools: { register: (tool) => { registered = tool; } } };
  const defineTool = (value) => value;
  registerScreenGuardTool(ctx, { defineTool, platform: 'linux' });
  assert.equal(registered.name, 'dsh_screen_guard');
  assert.deepEqual(registered.parameters.action.enum, ['status', 'unlock', 'lock']);
  assert.match(registered.description, /never accepts or returns a password/);
  const result = await registered.execute({ action: 'status' });
  assert.equal(result.code, 'unsupported_platform');
  assert.equal(registered.output.render({}, result)[0].type, 'text');
});
