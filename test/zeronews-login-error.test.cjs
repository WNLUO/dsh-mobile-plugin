// 本次改动：授权码过期单列，指向到控制台重新生成授权码；变异证明回退到通配 expired 必须转红。
// 2026-12-15：交互终端 + OSC 8 控制码这段 usage 原文不再透传，翻成可操作中文。
// 2026-11-29：permission denied 不再误报成设备名额满 / 管理员拒绝，单列本机目录不可写提示。
// ZeroNews 登录报错分类：本机目录权限与控制台准入是两回事，其余分类行为保持原样。
// 2026-12-31：钉住 Windows 0x8007xxxx 目录权限错误不许误判 SAC，SAC 正则与分支顺序都做变异证明；HINTS.start 去重。
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { loginErrorHint, friendlyAuthError, smartAppControlHint, SMART_APP_CONTROL_TEXT_RE } = require('../lib/zeronews/login-error.cjs');
const LOGIN_ERROR_FILE = path.join(__dirname, '..', 'lib', 'zeronews', 'login-error.cjs');
const loadLoginError = (code) => {
  const mod = { exports: {} };
  new Function('module', 'exports', code)(mod, mod.exports);
  return mod.exports;
};

const DENIED_ACTION = /请到控制台「关联客户端」检查/;

test('permission denied 归到本机工作目录不可写，不再误报成设备未被允许接入', () => {
  const denied = friendlyAuthError('denied');
  for (const raw of ['permission denied', 'Permission denied', 'open /etc/zeronews failed: permission denied',
    'mkdir: permission denied', 'permission_denied', 'EACCES: permission denied', 'cannot create directory']) {
    const hint = friendlyAuthError(raw);
    assert.match(hint, /工作目录不可写.*写权限|写权限.*工作目录不可写|本机.*工作目录不可写/, `${raw} 要提示本机目录权限`);
    assert.notEqual(hint, denied, `${raw} 不能套用「设备未被允许」那句`);
    assert.doesNotMatch(hint, DENIED_ACTION, `${raw} 不该把人支去控制台查名额`);
  }
  assert.match(loginErrorHint('permission denied'), /工作目录不可写/, '枚举入口也走同一句');
});

test('原有 denied 分类不变：仍说设备未被允许接入、去控制台查', () => {
  for (const raw of ['denied', 'login denied by admin', 'DENIED']) {
    const hint = friendlyAuthError(raw);
    assert.match(hint, /未被允许接入/, `${raw} 保持原分类`);
    assert.match(hint, DENIED_ACTION, `${raw} 保持原动作`);
  }
  assert.match(loginErrorHint('denied'), /未被允许接入/, '枚举 denied 不变');
  assert.notEqual(friendlyAuthError('denied'), friendlyAuthError('permission denied'));
});

test('授权码过期单列：指向到控制台重新生成授权码，不再说重新发起登录', () => {
  for (const raw of ['授权码校验失败、已过期', '授权码已失效', 'auth code expired', 'authtoken expired']) {
    const hint = friendlyAuthError(raw);
    assert.match(hint, /重新生成授权码/, `${raw} 要指向重新生成授权码`);
    assert.match(hint, /重置本机设置后粘新的再连/, `${raw} 要给「重置后粘新码」的下一步`);
    assert.doesNotMatch(hint, /重新发起登录/, `${raw} 不能指向重新登录`);
  }
  // 登录确认过期还是它自己的动作，别被授权码那句吃掉。
  assert.match(friendlyAuthError('login expired'), /重新发起登录/, '登录确认过期仍说重新发起登录');
  assert.match(loginErrorHint('expired'), /重新发起登录/, '枚举 expired 不变');
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'zeronews', 'login-error.cjs'), 'utf8');
  const atAuthCode = source.indexOf('return HINTS.authCodeExpired;');
  const atExpired = source.indexOf('return HINTS.expired;');
  assert.ok(atAuthCode > 0 && atAuthCode < atExpired, '授权码分支必须排在通配 expired 之前');
  // 变异证明：抹掉授权码分支，回到通配 expired 后必须转红（授权码过期不再指向重新生成）。
  const load = (code) => {
    const mod = { exports: {} };
    new Function('module', 'exports', code)(mod, mod.exports);
    return mod.exports;
  };
  const mutated = source.replace(/if \(isAuthCodeExpired\(key\)\) return HINTS\.authCodeExpired;\n/, '');
  assert.doesNotMatch(load(mutated).friendlyAuthError('授权码校验失败、已过期'), /重新生成授权码/, '抹掉该分支后守卫必须转红');
});

test('原有 quota / expired / invalid / failed 分类不变', () => {
  assert.match(friendlyAuthError('client count limit reached for this plan'), /名额|一台设备/);
  assert.match(loginErrorHint('quota_exceeded'), /名额|一台设备/);
  assert.match(friendlyAuthError('login expired'), /过期/);
  assert.match(loginErrorHint('expired'), /过期/);
  assert.match(friendlyAuthError('invalid authtoken'), /重新复制|无效/);
  assert.match(loginErrorHint('invalid'), /重新复制|无效/);
  assert.match(loginErrorHint('failed'), /登录失败/);
  assert.equal(friendlyAuthError('something unknown'), '', '认不出仍返回空串交给调用方');
  assert.equal(loginErrorHint('something unknown'), '登录失败：something unknown', '枚举兜底原样带出');
});

test('客户端起不来（被系统拦）：归到启动失败可操作提示，且先于目录权限', () => {
  for (const raw of ['could not start login', 'could not start login: EACCES: permission denied',
    'An Application Control policy has blocked this file', 'could not start login: UNKNOWN: spawn ENOENT']) {
    const hint = friendlyAuthError(raw);
    assert.match(hint, /智能应用控制|启动失败|Cloudflare/, `${raw} 要提示系统拦 / 换快隧道`);
    assert.doesNotMatch(hint, /工作目录不可写/, `${raw} 不能被当成目录权限`);
  }
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'zeronews', 'login-error.cjs'), 'utf8');
  const atStart = source.indexOf('return HINTS.start;');
  const atWorkdir = source.indexOf('return HINTS.workdir;');
  assert.ok(atStart > 0 && atStart < atWorkdir, '启动失败分支必须排在目录权限之前');
  const needle = '  if (/could not start login/i.test(key)) return HINTS.start;';
  assert.equal(source.includes(needle), true, '启动失败分支变异点必须命中当前实现（found:true）');
  const mutated = source.replace(needle, '');
  assert.notEqual(loadLoginError(mutated).friendlyAuthError('could not start login'), smartAppControlHint,
    '抹掉该分支后「could not start login」不再归启动失败，守卫转红');
});

test('变异证明：把 permission denied 分支还原成 denied，守卫必须转红', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'zeronews', 'login-error.cjs'), 'utf8');
  assert.match(source, /return HINTS\.workdir;/, '本机目录提示要在分类表里');
  const atWorkdir = source.indexOf('return HINTS.workdir;');
  const atDenied = source.indexOf('return HINTS.denied;');
  assert.ok(atWorkdir > 0 && atWorkdir < atDenied, '本机目录分支必须排在通用 denied 之前');
  const needle = '  if (WORKDIR_PERMISSION_RE.test(key)) return HINTS.workdir;';
  assert.equal(source.includes(needle), true, '本机目录分支变异点必须命中当前实现（found:true）');
  const mutated = source.replace(needle, '');
  assert.match(loadLoginError(mutated).friendlyAuthError('permission denied'), /未被允许接入/,
    '抹掉该分支后权限错误落到 denied，守卫转红');
});

test('交互终端 usage 原文翻成中文提示，不再把整段英文甩给用户', () => {
  const raw = '→ 请点击或复制下面登录 URL 链接 |8;;https://user.zeronews.cc/cli/login?code=abc \ Error: '
    + 'login requires an interactive terminal; complete authorization in a Terminal session '
    + 'Usage: zeronews login [flags] Flags: --client string Global Flags: --workdir string';
  const hint = friendlyAuthError(raw);
  assert.match(hint, /交互式终端|重新点|登录好/, '给出能照做的下一步');
  assert.doesNotMatch(hint, /Usage:|interactive terminal|zeronews login \[flags\]/, '英文 usage 不许透传');
  assert.match(loginErrorHint(raw), /交互式终端/, '枚举兜底入口也走同一句');
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'zeronews', 'login-error.cjs'), 'utf8');
  const mutated = source.replace(/if \(\/interactive terminal[^\n]*HINTS\.interactive;/, '');
  assert.doesNotMatch(mutated, /return HINTS\.interactive;/, '抹掉该分支后守卫必须转红');
});

test('Windows 0x8007xxxx 目录权限错误不误判 SAC，仍归本机工作目录不可写', () => {
  for (const raw of ['0x80070005: permission denied', '0x80070002: cannot create directory',
    'os error 0x80070005: permission denied', '0x80070002: cannot create directory C:\\Users\\x\\zeronews']) {
    const hint = friendlyAuthError(raw);
    assert.match(hint, /工作目录不可写/, `${raw} 要提示本机目录权限`);
    assert.doesNotMatch(hint, /智能应用控制|Windows 安全中心|Defender\/杀软排除无效/, `${raw} 不能引去改 SAC 设置`);
  }
  assert.equal(SMART_APP_CONTROL_TEXT_RE.test('0x80070005: permission denied'), false, '泛 0x8007 不再命中 SAC 特征');
  assert.equal(SMART_APP_CONTROL_TEXT_RE.test('0x80070002: cannot create directory'), false, '泛 0x8007 不再命中 SAC 特征');
  assert.equal(SMART_APP_CONTROL_TEXT_RE.test('os error 5'), false, '泛 os error 不再命中 SAC 特征');
});

test('仅明确 SAC 文本或 CodeIntegrity / VerifiedAndReputable 命中，HINTS.start 去重且口径一致', () => {
  for (const raw of ['Smart App Control blocked this file', 'An Application Control policy has blocked this file',
    'CodeIntegrity policy blocked', 'VerifiedAndReputable check failed', 'Windows 安全中心已拦截']) {
    assert.equal(SMART_APP_CONTROL_TEXT_RE.test(raw), true, `${raw} 应命中 SAC 特征`);
    const hint = friendlyAuthError(raw);
    assert.match(hint, /智能应用控制|Windows 安全中心/, `${raw} 要指向 SAC 设置`);
    assert.match(hint, /Defender\/杀软排除无效/, `${raw} 要说明杀软排除无效`);
  }
  const start = friendlyAuthError('could not start login');
  assert.equal(start, smartAppControlHint, 'HINTS.start 直接复用共用 SAC 提示，不重复拼接');
  assert.equal((start.match(/启动失败/g) || []).length, 1, '「启动失败」只出现一次');
  assert.doesNotMatch(start, /客户端启动失败.*杀毒软件拦下/, '不再一边说杀毒软件拦下、一边说杀软排除无效');
  assert.doesNotMatch(friendlyAuthError('0x80070005: permission denied'), /智能应用控制/, '目录权限与 SAC 分支各自独立');
});

test('变异：SAC 正则放回泛 0x8007 时，泛 HRESULT 守卫必须红', () => {
  const source = fs.readFileSync(LOGIN_ERROR_FILE, 'utf8');
  const needle = '|codeintegrity|verifiedandreputable';
  const found = source.includes(needle);
  assert.equal(found, true, 'SAC 正则变异点必须命中当前实现（found:true）');
  const mutated = source.replace(needle, `${needle}|0x8007`);
  assert.equal(loadLoginError(source).friendlyAuthError('0x80070002: the system cannot find the file specified'), '', '未变异基线不判 SAC');
  assert.match(loadLoginError(mutated).friendlyAuthError('0x80070002: the system cannot find the file specified'),
    /智能应用控制/, '放回泛 0x8007 后守卫转红');
});

test('变异：SAC 分支提到 workdir 之前或去掉排除条件时，带权限词的 SAC 原文守卫必须红', () => {
  const source = fs.readFileSync(LOGIN_ERROR_FILE, 'utf8');
  const needle = `  if (WORKDIR_PERMISSION_RE.test(key)) return HINTS.workdir;
  if (SMART_APP_CONTROL_TEXT_RE.test(key) && !WORKDIR_PERMISSION_RE.test(key)) return HINTS.start;`;
  const found = source.includes(needle);
  assert.equal(found, true, '分支顺序变异点必须命中当前实现（found:true）');
  const mutated = source.replace(needle, `  if (SMART_APP_CONTROL_TEXT_RE.test(key)) return HINTS.start;
  if (WORKDIR_PERMISSION_RE.test(key)) return HINTS.workdir;`);
  assert.match(loadLoginError(source).friendlyAuthError('Smart App Control blocked: permission denied'), /工作目录不可写/, '未变异基线归目录权限');
  assert.match(loadLoginError(mutated).friendlyAuthError('Smart App Control blocked: permission denied'),
    /智能应用控制/, 'SAC 抢先时带权限词的原文也被误判，守卫转红');
  // 同时放回泛 0x8007，复现旧实现把 0x80070005 引去改 SAC 设置的回归，守卫也必须转红。
  const both = mutated.replace('|codeintegrity|verifiedandreputable', '|codeintegrity|verifiedandreputable|0x8007');
  assert.match(loadLoginError(both).friendlyAuthError('0x80070005: permission denied'), /智能应用控制/,
    '泛 0x8007 + SAC 抢先后目录权限误判为 SAC，守卫转红');
});
