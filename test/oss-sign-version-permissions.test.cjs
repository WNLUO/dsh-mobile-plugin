// 2026-12-29：反馈 9015:26504 —— 钉死 OSS 建桶/删桶单独放宽超时（>=30 秒），其余六条 check 仍为 10 秒。
// 2026-12-26：AccessKey 失效与签名错归 denied 且不按网络类重试，普通 ENOENT / 网络抖动不误伤。
// 2026-12-23：OAuth 凭证失效信号归 denied 不按网络类重试，网络抖动仍归 network。
// 2026-12-23：ECS DescribeRegions 显式带资源地域；profile 缺地域的 endpoint 错归重新授权类而非网络类。
// 2026-12-21：余额查询固定计费地域 cn-hangzhou，不跟 profile 默认的资源地域走。
// 2026-12-20：需求变更（用户要求付款前就能探出 OSS 未开通）：OSS 改写侧探测，建临时空桶再删。
// 2026-12-20：RAM ListUsers 回 Inactive 单独分类且不重试，OSS UserDisable 也钉一条。
// 2026-12-19：权限自检的网络类失败不再产出 cdt-disabled，三条一批跑，网络失败重试一次。
// 2026-12-17：权限自检的 OSS ls 必须显式 V4 签名，新账号禁 V1 时不再 403「V1 signature is forbidden」。
// 本次改动：反馈 9229 —— stdout-only 的 Bad flag 归 param-incompatible 且不按 network 重试，补变异证明。
// 守卫钉死 OSS check 的参数、V4 在末尾、原参数不变，且其余六条 check 不多加签名版本。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const childProcess = require('node:child_process');

// 2026-12-17 需求变更：权限自检增加 CDT 公网流量开通状态，仍保持产品顺序。
const ALL_IDS = ['ecs', 'vpc', 'eip', 'cdt', 'oss', 'ram', 'bss'];

async function checks() {
  const { CHECKS } = await import('../lib/agent/setup-permissions.js');
  return CHECKS;
}

/**
 * 带假 CLI 的独立模块：模块在加载时解构 `execFile`，所以要在编译前替换掉它，
 * 替换完立刻还原，别影响同进程里别的用例。
 */
function loadWithExec(execFile, source) {
  const original = childProcess.execFile;
  childProcess.execFile = execFile;
  try {
    const filename = path.join(__dirname, '..', 'lib', 'agent', 'setup-permissions.js');
    const mod = new Module(filename, module);
    mod.filename = filename;
    mod.paths = Module._nodeModulePaths(path.dirname(filename));
    mod._compile(source || fs.readFileSync(filename, 'utf8'), filename);
    return mod.exports;
  } finally {
    childProcess.execFile = original;
  }
}

/** 假 CLI：记下每次调用的参数，回调交给用例决定。 */
function fakeExec(handler) {
  const calls = [];
  const timeouts = [];
  const exec = (_bin, args, _opts, cb) => {
    calls.push(args);
    timeouts.push(_opts.timeout);
    handler(args, cb);
  };
  exec.calls = calls;
  exec.timeouts = timeouts;
  return exec;
}

/** 从参数认出这是哪条 check：CDT 靠固定子命令，其余靠产品名。 */
function checkId(args) {
  return args.includes('GetCdtInternetServiceStatus') ? 'cdt' : args[0];
}

function callsOf(exec, id) {
  return exec.calls.filter((args) => checkId(args) === id).length;
}

test('权限自检七条 check 齐全', async () => {
  const list = await checks();
  assert.deepEqual(list.map((c) => c.id), ALL_IDS, '七条 check 齐全且顺序不变');
  const oss = list.find((c) => c.id === 'oss');
  assert.equal(typeof oss.probe, 'function', 'OSS 改走写侧探测函数');
});

test('OSS 探测建桶再删桶，都带 V4 签名与地域', async () => {
  const exec = fakeExec((_args, cb) => cb(null, '', ''));
  const { runAllChecks } = loadWithExec(exec);
  const oss = (await runAllChecks('cn-chengdu', ['oss'])).find((check) => check.id === 'oss');
  assert.equal(oss.ok, true);
  assert.equal(exec.calls.length, 2, '先建桶再删桶');
  const [mb, rb] = exec.calls;
  assert.deepEqual(mb.slice(0, 2), ['oss', 'mb'], '第一条是建桶');
  assert.equal(mb[mb.indexOf('--region') + 1], 'cn-chengdu');
  assert.equal(mb[mb.indexOf('--sign-version') + 1], 'v4');
  assert.deepEqual(rb.slice(0, 4), ['oss', 'rm', rb[2], '-b'], '第二条把同一个桶删掉');
  assert.equal(rb[2], mb[2], '删的是刚建的那只桶');
});

test('其余六条 check 不追加签名版本', async () => {
  for (const check of (await checks()).filter((c) => c.id !== 'oss')) {
    const args = check.args('cn-chengdu');
    assert.ok(!args.includes('--sign-version'), `${check.id} 不带 --sign-version`);
    assert.ok(!args.includes('v4'), `${check.id} 不带 v4`);
  }
});

test('ECS DescribeRegions 显式带资源地域，与 vpc/eip 同口径', async () => {
  const exec = fakeExec((_args, cb) => cb(null, '', ''));
  const { runAllChecks } = loadWithExec(exec);
  const ecs = (await runAllChecks('cn-chengdu', ['ecs'])).find((check) => check.id === 'ecs');
  assert.equal(ecs.ok, true);
  assert.deepEqual(exec.calls[0].slice(0, 4), ['ecs', 'DescribeRegions', '--RegionId', 'cn-chengdu']);
  assert.equal(exec.calls.length, 1, '带地域的只读探测一次就过');
});

test('余额查询显式固定计费地域，不跟 profile 默认地域走', async () => {
  const bss = (await checks()).find((check) => check.id === 'bss');
  const args = bss.args('ap-southeast-1');
  assert.equal(args.indexOf('--region') >= 0, true, 'QueryAccountBalance 要显式带 --region');
  assert.equal(args[args.indexOf('--region') + 1], 'cn-hangzhou', '与部署里 QueryOrders 的 BILLING_REGION 同一口径');
});

test('CDT 明确回 Enabled=false 仍判 cdt-disabled，不按网络类重试', async () => {
  const exec = fakeExec((args, cb) => {
    cb(null, args.includes('GetCdtInternetServiceStatus') ? '{"Enabled":false}' : '', '');
  });
  const { runAllChecks } = loadWithExec(exec);
  const list = await runAllChecks('cn-chengdu');
  const cdt = list.find((check) => check.id === 'cdt');
  assert.equal(cdt.code, 'cdt-disabled', '明确没开通要保留可识别的失败');
  assert.equal(callsOf(exec, 'cdt'), 1, '明确没开通不是网络抖动，不该重试');
});

test('CDT 的超时 / DNS 失败算网络类，不产出 cdt-disabled，且重试一次', async () => {
  const exec = fakeExec((_args, cb) => {
    cb(Object.assign(new Error('Command failed: getaddrinfo ENOTFOUND cdt.aliyuncs.com'), { code: 'ENOTFOUND' }), '', 'getaddrinfo ENOTFOUND cdt.aliyuncs.com');
  });
  const { runAllChecks } = loadWithExec(exec);
  const list = await runAllChecks('cn-chengdu');
  const cdt = list.find((check) => check.id === 'cdt');
  assert.equal(cdt.ok, false);
  assert.equal(cdt.code, 'network', 'DNS 失败要归网络类');
  assert.notEqual(cdt.code, 'cdt-disabled', '网络类失败不能再报 CDT 未开通');
  assert.equal(callsOf(exec, 'cdt'), 2, '网络类失败只重试一次');
  assert.equal(exec.calls.length, 14, '七条 check 各跑两次');
});

test('权限自检三条一批跑，同时在场的 CLI 不超过三条', async () => {
  let active = 0;
  let peak = 0;
  const exec = fakeExec((_args, cb) => {
    active += 1;
    peak = Math.max(peak, active);
    setTimeout(() => {
      active -= 1;
      cb(Object.assign(new Error('Command failed: timed out'), { code: 'ETIMEDOUT' }), '', 'timed out');
    }, 5);
  });
  const { runAllChecks } = loadWithExec(exec);
  await runAllChecks('cn-chengdu');
  assert.ok(peak <= 3, `同时跑了 ${peak} 条 CLI，超过三条一批`);
  assert.ok(peak > 1, '还是要有一点并发，别退回一条一条串行');
});

test('CDT 回 Forbidden / NoPermission 仍算缺权限，不重试也不报网络', async () => {
  const exec = fakeExec((args, cb) => {
    if (args.includes('GetCdtInternetServiceStatus')) {
      cb(Object.assign(new Error('Forbidden.RAM'), { code: 'Forbidden' }), '', 'Forbidden.RAM: user not authorized');
      return;
    }
    cb(null, '', '');
  });
  const { runAllChecks } = loadWithExec(exec);
  const cdt = (await runAllChecks('cn-chengdu')).find((check) => check.id === 'cdt');
  assert.equal(cdt.code, 'denied');
  assert.equal(callsOf(exec, 'cdt'), 1, '权限类失败不重试');
});

test('OSS 回 UserDisable 判 oss-disabled，不当网络类重试', async () => {
  const exec = fakeExec((args, cb) => {
    if (checkId(args) === 'oss') {
      cb(Object.assign(new Error('UserDisable'), { code: 'UserDisable' }), '', 'UserDisable: service not enabled');
      return;
    }
    cb(null, '', '');
  });
  const { runAllChecks } = loadWithExec(exec);
  const oss = (await runAllChecks('cn-chengdu')).find((check) => check.id === 'oss');
  assert.equal(oss.code, 'oss-disabled');
  assert.equal(callsOf(exec, 'oss'), 1, '明确没开通不是网络抖动，不该重试');
});

test('RAM 回 Inactive 判账号侧未开通，只跑一次不按网络类重试', async () => {
  const exec = fakeExec((args, cb) => {
    if (checkId(args) === 'ram') {
      const detail = 'ErrorCode: Inactive Account is inactive to this service';
      cb(Object.assign(new Error(detail), { code: 'Inactive' }), '', detail);
      return;
    }
    cb(null, '', '');
  });
  const { runAllChecks } = loadWithExec(exec);
  const ram = (await runAllChecks('cn-chengdu')).find((check) => check.id === 'ram');
  assert.equal(ram.code, 'account-inactive', '账号侧服务未开通不能归到网络兜底');
  assert.equal(callsOf(exec, 'ram'), 1, '重试对未开通的账号无效，不该重跑');
  assert.ok(ram.detail.includes('Inactive'), '原始原因留给页面展示');
});

test('profile 缺地域的 endpoint 错误归 denied，不按网络类重试', async () => {
  for (const detail of [
    'ERROR: unknown endpoint for ecs/undefined',
    'ERROR: missing region for product Ecs',
  ]) {
    const exec = fakeExec((args, cb) => {
      if (checkId(args) === 'ecs') {
        cb(Object.assign(new Error(detail), { code: 'MissingRegion' }), '', detail);
        return;
      }
      cb(null, '', '');
    });
    const { runAllChecks } = loadWithExec(exec);
    const ecs = (await runAllChecks('cn-chengdu', ['ecs'])).find((check) => check.id === 'ecs');
    assert.equal(ecs.ok, false);
    assert.equal(ecs.code, 'denied', `${detail}：不是网络不通，页面要给重新授权与控制台入口`);
    assert.equal(callsOf(exec, 'ecs'), 1, '缺地域重试无用，不该按网络类重跑');
  }
});

test('OAuth 凭证失效归 denied 且不按网络类重试，网络抖动仍归 network', async () => {
  for (const detail of [
    '{"error":"invalid_grant","error_description":"refresh token expired"}',
    '{"recovery":{"action":"reauthenticate"},"message":"authorization expired"}',
    'RefreshToken 失效，请重新授权',
    'ERROR: invalid refresh token (not found)',
  ]) {
    const exec = fakeExec((args, cb) => {
      if (checkId(args) === 'ecs') {
        cb(Object.assign(new Error(detail), { code: 'InvalidGrant' }), '', detail);
        return;
      }
      cb(null, '', '');
    });
    const { classify, runAllChecks } = loadWithExec(exec);
    assert.equal(classify(detail), 'denied', `${detail}：页面要给重新授权与控制台入口`);
    const ecs = (await runAllChecks('cn-chengdu', ['ecs'])).find((check) => check.id === 'ecs');
    assert.equal(ecs.code, 'denied', `${detail}：走权限自检也不能落 network`);
    assert.equal(callsOf(exec, 'ecs'), 1, '凭证失效重试无用，不该按网络类重跑');
  }
  const { classify } = loadWithExec(fakeExec((_args, cb) => cb(null, '', '')));
  assert.equal(classify('getaddrinfo ENOTFOUND cdt.aliyuncs.com'), 'network', 'DNS 抖动不误伤');
  assert.equal(classify('timed out'), 'network', '超时不误伤');
  assert.equal(classify('Access token loaded for profile opc-test'), 'network', '宽泛 token 文本不误伤');
});

test('AccessKey 失效与签名错归 denied 且不按网络类重试，普通 ENOENT / 网络抖动不误伤', async () => {
  for (const detail of [
    'InvalidAccessKeyId.NotFound: specified key does not exist',
    '{"message":"Specified access key is not found or invalid.","error_code":"InvalidAccessKeyId","status_code":404}',
    'InvalidAccessKeyId',
    'SignatureDoesNotMatch: The request signature we calculated does not match',
    'Unauthorized: authentication failed',
  ]) {
    const exec = fakeExec((args, cb) => {
      if (checkId(args) === 'ecs') {
        cb(Object.assign(new Error(detail), { code: 'InvalidAccessKeyId' }), '', detail);
        return;
      }
      cb(null, '', '');
    });
    const { classify, runAllChecks } = loadWithExec(exec);
    assert.equal(classify(detail), 'denied', `${detail}：页面要给重新授权与控制台入口`);
    const ecs = (await runAllChecks('cn-chengdu', ['ecs'])).find((check) => check.id === 'ecs');
    assert.equal(ecs.code, 'denied', `${detail}：走权限自检也不能落 cli-missing 或 network`);
    assert.equal(callsOf(exec, 'ecs'), 1, '凭证失效重试无用，不该按网络类重跑');
  }
  const { classify } = loadWithExec(fakeExec((_args, cb) => cb(null, '', '')));
  assert.equal(classify('spawn ENOENT'), 'cli-missing', '普通 ENOENT 仍判没装 CLI');
  assert.equal(classify('aliyun: command not found'), 'cli-missing', '普通未安装仍判没装 CLI');
  assert.equal(classify('未安装阿里云 CLI'), 'cli-missing', '中文未安装仍判没装 CLI');
  assert.equal(classify('getaddrinfo ENOTFOUND cdt.aliyuncs.com'), 'network', 'DNS 抖动不误伤');
  assert.equal(classify('timed out'), 'network', '超时不误伤');
});

test('OSS 建桶与删桶放宽到 >=30 秒超时，其余六条 check 仍用 10 秒', async () => {
  const exec = fakeExec((_args, cb) => cb(null, '', ''));
  const { runAllChecks } = loadWithExec(exec);
  await runAllChecks('cn-chengdu');
  const mbIdx = exec.calls.findIndex((args) => args[0] === 'oss' && args[1] === 'mb');
  const rmIdx = exec.calls.findIndex((args) => args[0] === 'oss' && args[1] === 'rm');
  assert.ok(mbIdx >= 0 && rmIdx > mbIdx, 'OSS 先建桶再删桶');
  const ossTimeouts = [exec.timeouts[mbIdx], exec.timeouts[rmIdx]];
  for (const timeout of ossTimeouts) {
    assert.ok(timeout >= 30_000, `OSS 建桶/删桶超时需 >=30 秒，实际 ${timeout}`);
  }
  const otherTimeouts = exec.timeouts.filter((_, idx) => idx !== mbIdx && idx !== rmIdx);
  assert.equal(otherTimeouts.length, 6, '其余六条 check 各一次');
  for (const timeout of otherTimeouts) {
    assert.equal(timeout, 10_000, '其余六条 check 仍用 10 秒超时');
  }
  assert.ok(ossTimeouts.every((timeout) => timeout > 10_000), 'OSS 超时大于其余 check');
});

test('stdout-only 的 Bad flag 归 param-incompatible、带出 stdout 且不重试；ENOENT / DNS / 超时分支不变', async () => {
  const USAGE = 'Bad flag: --profile\nUsage: aliyun <product> <operation> [options]';
  const exec = fakeExec((args, cb) => {
    if (checkId(args) === 'ecs') {
      cb(Object.assign(new Error('exit status 1'), { code: 1 }), USAGE, '');
      return;
    }
    cb(null, '', '');
  });
  const { classify, runAllChecks } = loadWithExec(exec);
  assert.equal(classify(USAGE), 'param-incompatible', 'Bad flag 不能落 network');
  const ecs = (await runAllChecks('cn-chengdu', ['ecs'])).find((check) => check.id === 'ecs');
  assert.equal(ecs.code, 'param-incompatible');
  assert.match(ecs.detail, /Bad flag: --profile/, 'stderr 为空时 detail 回退 stdout');
  assert.ok(ecs.detail.length <= 300, 'detail 仍不超 300 字');
  assert.equal(callsOf(exec, 'ecs'), 1, '参数不兼容不按 network 重试');
  // 反向用例：没装 CLI 仍是 cli-missing，DNS / 超时仍是 network。
  assert.equal(classify('spawn ENOENT'), 'cli-missing');
  assert.equal(classify('getaddrinfo ENOTFOUND cdt.aliyuncs.com'), 'network');
  assert.equal(classify('timed out'), 'network');

  // 变异证明 1：删掉 param-incompatible 分支即转红（回落 network 并触发重试）。
  const permPath = path.join(__dirname, '..', 'lib', 'agent', 'setup-permissions.js');
  const source = fs.readFileSync(permPath, 'utf8');
  const noBranch = source.replace("if (PARAM_INCOMPATIBLE_RE.test(detail)) return 'param-incompatible';", '');
  assert.doesNotMatch(noBranch, /return 'param-incompatible'/, '变异确实删掉了分支');
  assert.equal(loadWithExec(fakeExec((_args, cb) => cb(null, '', '')), noBranch).classify(USAGE), 'network');

  // 变异证明 2：detail 改回只看 stderr 即转红（拿不到 stdout 用法错）。
  const stderrOnly = source.replace('String(stderr || stdout || error?.message || error || \'\')', 'String(stderr || error?.message || error || \'\')');
  assert.notEqual(stderrOnly, source, '变异确实改回了只看 stderr');
  const { runAllChecks: stderrOnlyChecks } = loadWithExec(exec, stderrOnly);
  const mutated = (await stderrOnlyChecks('cn-chengdu', ['ecs'])).find((check) => check.id === 'ecs');
  assert.equal(mutated.code, 'network', '改回只看 stderr 后 Bad flag 误落 network');
});
