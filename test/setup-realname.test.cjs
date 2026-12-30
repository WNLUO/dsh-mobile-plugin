// 2026-12-29：反馈 8396:24606 —— 未实名错误码优先映射、只读实名预检按未知放行、页面不给产品开通按钮。
// 本次改动：反馈 9229 —— 钉住未实名分类仍优先于新增的 param-incompatible 分支。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const childProcess = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const PERM_FILE = path.join(ROOT, 'lib', 'agent', 'setup-permissions.js');

/** 用假 execFile 加载真实模块（模块加载时解构 execFile，必须在 compile 前替换）。 */
function loadModule(execFile, source = fs.readFileSync(PERM_FILE, 'utf8')) {
  const original = childProcess.execFile;
  childProcess.execFile = execFile;
  try {
    const mod = new Module(PERM_FILE, module);
    mod.filename = PERM_FILE;
    mod.paths = Module._nodeModulePaths(path.dirname(PERM_FILE));
    mod._compile(source, PERM_FILE);
    return mod.exports;
  } finally {
    childProcess.execFile = original;
  }
}

function fakeExec(handler) {
  const calls = [];
  const exec = (_bin, args, opts, cb) => {
    calls.push({ args, opts });
    handler(args, opts, cb);
  };
  exec.calls = calls;
  return exec;
}

test('未实名错误码优先归 realname-required，不落进旧分支', () => {
  const { classify } = loadModule(() => {});
  for (const detail of [
    'ORDER.NO_REAL_NAME_AUTHENTICATION',
    'Order.NoRealNameAuthentication',
    'NoRealNameAuthentication',
    'no_real_name_authentication',
    'Order.NoRealNameAuthentication: Account is inactive to this service',
    'ORDER.NO_REAL_NAME_AUTHENTICATION UserDisable Forbidden Unauthorized Inactive',
  ]) {
    assert.equal(classify(detail), 'realname-required', `${detail} 必须先判成未实名`);
  }
  assert.equal(classify('UserDisable'), 'oss-disabled', '普通 OSS 未开通仍走旧分支');
  assert.equal(classify('Account is inactive to this service'), 'account-inactive', '普通服务未开通仍走旧分支');
  assert.equal(classify('Forbidden: NoPermission'), 'denied', '缺权限仍走旧分支');
  assert.equal(classify('Bad flag: --profile ORDER.NO_REAL_NAME_AUTHENTICATION'), 'realname-required', '未实名优先于参数不兼容');
});

test('实名响应只认 Success=true 且 IsCertified 为布尔值', () => {
  const { parseRealNameOutput } = loadModule(() => {});
  assert.deepEqual(parseRealNameOutput(JSON.stringify({ Success: true, Data: { IsCertified: false } })),
    { certified: false, code: 'realname-required' });
  assert.deepEqual(parseRealNameOutput(JSON.stringify({ Success: true, Data: { IsCertified: true } })),
    { certified: true, code: 'realname-verified' });
  for (const stdout of [
    'not json',
    JSON.stringify({ Success: false, Data: { IsCertified: false } }),
    JSON.stringify({ Data: { IsCertified: true } }),
    JSON.stringify({ Success: true, Data: {} }),
    JSON.stringify({ Success: true, Data: { IsCertified: 'false' } }),
  ]) {
    assert.deepEqual(parseRealNameOutput(stdout), { certified: null, code: 'realname-unknown' }, '解析不明只能当未知');
  }
});

test('预检：明确 false / true / 未知分别返回，未知不重试，网络失败只重试一次', async () => {
  const cases = [
    {
      label: '明确未实名',
      reply: [null, JSON.stringify({ Success: true, Data: { IsCertified: false } }), ''],
      certified: false, code: 'realname-required', calls: 1,
    },
    {
      label: '明确已实名',
      reply: [null, JSON.stringify({ Success: true, Data: { IsCertified: true } }), ''],
      certified: true, code: 'realname-verified', calls: 1,
    },
    {
      label: '接口要求 OwnerId',
      reply: [Object.assign(new Error('MissingOwnerId'), { code: 2 }), '', '{"error_code":"MissingOwnerId"}'],
      certified: null, code: 'realname-unknown', calls: 1,
    },
    {
      label: '虚商接口无权限',
      reply: [Object.assign(new Error('NotAuthorized'), { code: 2 }), '', '{"error_code":"NotAuthorized"}'],
      certified: null, code: 'realname-unknown', calls: 1,
    },
    {
      label: '返回解析不明',
      reply: [null, 'not json', ''],
      certified: null, code: 'realname-unknown', calls: 1,
    },
    {
      label: '网络失败',
      reply: [Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }), '', 'getaddrinfo ENOTFOUND business.aliyuncs.com'],
      certified: null, code: 'realname-unknown', calls: 2,
    },
    {
      label: '超时',
      reply: [Object.assign(new Error('killed'), { killed: true }), '', ''],
      certified: null, code: 'realname-unknown', calls: 2,
    },
  ];
  for (const row of cases) {
    const exec = fakeExec((_args, _opts, cb) => cb(...row.reply));
    const { runRealNameCheck } = loadModule(exec);
    const result = await runRealNameCheck();
    assert.equal(result.certified, row.certified, `${row.label} 的 certified`);
    assert.equal(result.code, row.code, `${row.label} 的 code`);
    assert.equal(exec.calls.length, row.calls, `${row.label} 的调用次数`);
    assert.deepEqual(exec.calls[0].args,
      ['bssopenapi', 'GetCustomerAccountInfo', '--region', 'cn-hangzhou', '--profile', 'opc-test'],
      '只读固定命令，不写云资源');
    assert.equal(exec.calls[0].opts.timeout, 4000, '单次调用必须有 4 秒超时');
  }
});

test('实名预检是本机匿名只读路由，不调用开通或建机写接口', () => {
  const source = fs.readFileSync(PERM_FILE, 'utf8');
  assert.match(source, /path: '\/api\/relay\/agent\/setup-realname'/);
  assert.match(source, /auth: 'anonymous'/);
  assert.match(source, /handler: localOnly\('GET'/);
  assert.match(source, /runCliCapture\(\['bssopenapi', 'GetCustomerAccountInfo', '--region', BILLING_REGION\]\)/,
    '预检只发固定的实名状态查询命令');
  const lanProxy = fs.readFileSync(path.join(ROOT, 'lib', 'relay', 'lan-proxy.js'), 'utf8');
  assert.match(lanProxy, /'\/api\/relay\/agent\/setup-realname'/, '局域网转发只放行到本机操作口白名单');
});

test('两个页面接入实名预检，realname-required 只显示实名指引和重查按钮', () => {
  const page = fs.readFileSync(path.join(ROOT, 'React', 'src', 'components', 'AISetupPage.tsx'), 'utf8');
  assert.match(page, /const REALNAME_LINK = 'https:\/\/myaccount\.console\.aliyun\.com\/overview'/);
  assert.match(page, /const REALNAME_ACTION = \{ href: REALNAME_LINK, label: '去阿里云账号中心实名认证' \}/);
  assert.match(page, /const realnameRequired = !check\.ok && check\.code === 'realname-required'/);
  assert.match(page, /const action = realnameRequired\s*\n\s*\? REALNAME_ACTION/);
  assert.match(page, /const guide = realnameRequired\s*\n\s*\? REALNAME_GUIDE/);
  assert.match(page, /realnamePending \? '我已实名，重新检查' : '我已开通，重新检查'/);
  assert.match(page, /const realname = blocking\.filter\(\(check\) => check\.code === 'realname-required'\)/);
  assert.match(page, /账号还没完成实名认证：先去阿里云账号中心完成实名/);
  assert.match(page, /if \(reply\.certified === false\)/);
  assert.match(page, /if \(reply\.certified === true\)/);
  assert.match(page, /disabled=\{realnameChecking\} onClick=\{\(\) => \{ void confirmRealName\(\) \}\}/);
  assert.match(page, /'正在检查实名状态…' : '我已实名，继续'/);
  assert.equal((page.match(/await checkRealName\(\)/g) || []).length, 2,
    '只在实名确认页和授权后点下一步两处调用，不在挂载或进权限页时自动调用');
  assert.doesNotMatch(page, /realnameRequired[\s\S]{0,80}CONSOLE_ACTIONS/, '未实名分支不能给云产品开通按钮');

  const desktop = path.join(ROOT, '..', 'dsh-desktop', 'src', 'panel', 'components', 'AISetupPage.tsx');
  if (fs.existsSync(desktop)) {
    const desktopPage = fs.readFileSync(desktop, 'utf8');
    assert.match(desktopPage, /\/api\/relay\/agent\/setup-realname/);
    assert.match(desktopPage, /if \(reply\.certified === false\)/);
    assert.match(desktopPage, /const confirmRealName = async \(\) => \{/);
    assert.match(desktopPage, /disabled=\{realnameChecking\} onClick=\{\(\) => \{ void confirmRealName\(\) \}\}/);
  }
});

test('变异证明：删掉实名优先分支后，未实名错误会重新落进旧分支', () => {
  const source = fs.readFileSync(PERM_FILE, 'utf8');
  const needle = "  if (REALNAME_ERROR_RE.test(detail)) return 'realname-required';\n";
  assert.ok(source.includes(needle), '变异点必须存在');
  const current = loadModule(() => {});
  const mutated = loadModule(() => {}, source.replace(needle, ''));
  const detail = 'Order.NoRealNameAuthentication: Account is inactive to this service';
  assert.equal(current.classify(detail), 'realname-required');
  assert.equal(mutated.classify(detail), 'account-inactive', '删掉新分支后必须落回旧分支，守卫才会红');
});
