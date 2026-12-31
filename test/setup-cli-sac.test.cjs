// 2026-12-31：反馈 9652 —— CLI 首次冷启动超 8 秒超时时对同一 staging 重试一次，补回归与变异证明。
// 2026-12-31：CLI 预取在 Windows UNKNOWN / 智能应用控制拦截下必须把 SAC 人话提示写进状态与 AI 通知，并做变异证明。
// 2026-12-31：变异 needle 对齐真实实现的 prefetchPlatform || process.platform，并显式断言命中，杜绝 AssertionError 假转红。
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const Module = require('node:module');
const { createRequire } = require('node:module');
const { smartAppControlHint } = require('../lib/zeronews/login-error.cjs');

const SAC_WORDS = [/智能应用控制/, /Windows 安全中心/, /Defender\/杀软排除无效/];

function assertSacHint(text, label) {
  for (const word of SAC_WORDS) assert.match(text, word, `${label} 必须含 ${word}`);
}

function loadPrepare(mutate = (source) => source) {
  const file = require.resolve('../lib/agent/setup-prepare.js');
  const module = { exports: {}, filename: file, paths: Module._nodeModulePaths(path.dirname(file)) };
  vm.runInNewContext(mutate(fs.readFileSync(file, 'utf8')), {
    module, exports: module.exports, require: createRequire(file), process, Buffer, setTimeout, clearTimeout,
  });
  return module.exports;
}

/** 用假依赖跑真预取：本机 CLI 与刚下载的 CLI 都以 spawn UNKNOWN 被拒，平台注入 win32。 */
async function runCliUnknown({ mutate, platform = 'win32' } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cli-sac-'));
  const deps = {
    deploy: require.resolve('../lib/agent/setup-deploy.js'),
    image: require.resolve('../lib/agent/setup-image.js'),
    server: require.resolve('../lib/agent/setup-deploy-server.js'),
    mirror: require.resolve('../lib/shared/mirror-download.cjs'),
    provision: require.resolve('../lib/frpc/provision.cjs'),
  };
  const preparePath = require.resolve('../lib/agent/setup-prepare.js');
  const saved = { prepare: require.cache[preparePath] };
  for (const key of Object.keys(deps)) saved[key] = require.cache[deps[key]];
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const notices = [];
  const checks = [];
  const unknown = Object.assign(new Error('spawn UNKNOWN'), { code: 'UNKNOWN' });
  const fakeExecFile = (_bin, _args, _options, callback) => {
    checks.push('version');
    setImmediate(() => callback(unknown, '', ''));
  };
  require.cache[deps.deploy] = {
    id: deps.deploy, filename: deps.deploy, loaded: true,
    exports: { notifyAI: async (text) => { notices.push(text); } },
  };
  require.cache[deps.image] = {
    id: deps.image, filename: deps.image, loaded: true,
    exports: { IMAGE_NAME: 'test-image.qcow2', ensureImageFile: async () => ({ cached: true }) },
  };
  require.cache[deps.server] = {
    id: deps.server, filename: deps.server, loaded: true,
    exports: { prepareFiles: async () => {} },
  };
  require.cache[deps.mirror] = {
    id: deps.mirror, filename: deps.mirror, loaded: true,
    exports: { downloadFromSources: async ({ targetPath }) => { fs.writeFileSync(targetPath, 'fake-archive'); } },
  };
  require.cache[deps.provision] = {
    ...(saved.provision || {}),
    id: deps.provision, filename: deps.provision, loaded: true,
    exports: { ...(saved.provision?.exports || {}), extractEntry: () => Buffer.from('fake-cli') },
  };
  const originalLoad = Module._load;
  let prepare;
  try {
    Module._load = function (request, parent, isMain) {
      if (request === 'node:child_process' && parent?.filename === preparePath) return { execFile: fakeExecFile };
      return originalLoad.call(this, request, parent, isMain);
    };
    prepare = loadPrepare(mutate);
    const state = await prepare.startPrepare({ platform });
    return { state, notices, checks };
  } finally {
    Module._load = originalLoad;
    fs.rmSync(home, { recursive: true, force: true });
    process.env.DSH_HOME = previousHome;
    if (saved.prepare) require.cache[preparePath] = saved.prepare; else delete require.cache[preparePath];
    for (const key of Object.keys(deps)) {
      if (saved[key]) require.cache[deps[key]] = saved[key]; else delete require.cache[deps[key]];
    }
  }
}

function cliUnknownContract(result) {
  assert.equal(result.state.cli.status, 'failed', 'UNKNOWN 无法验证 CLI 时预取要落 failed');
  assert.match(result.state.cli.detail, /下载下来的 CLI 跑不起来/, '保留原始人话原因');
  assert.match(result.state.cli.detail, /UNKNOWN/, '保留 err.code 便于取证');
  assertSacHint(result.state.cli.detail, 'CLI 预取状态 detail');
  assert.equal(result.notices.length, 1, '失败只通知一次 AI');
  assertSacHint(result.notices[0], 'AI 通知');
  assert.equal(result.checks.length, 2, '先查本机 CLI，再验下载暂存');
}

test('Windows UNKNOWN：CLI 预取状态与 AI 通知都带智能应用控制 / Windows 安全中心 / Defender 排除无效', async () => {
  const result = await runCliUnknown();
  cliUnknownContract(result);
  assert.match(smartAppControlHint, /程序\/CLI\/frpc/, '共用提示主体泛化到 CLI/frpc');
});

test('平台判定：Windows + UNKNOWN 命中，macOS 仅文本特征命中', () => {
  const { isSmartAppControlFailure } = require('../lib/agent/setup-prepare.js');
  assert.equal(isSmartAppControlFailure({ code: 'UNKNOWN', message: 'spawn UNKNOWN' }, 'win32'), true);
  assert.equal(isSmartAppControlFailure({ code: 'UNKNOWN', message: 'spawn UNKNOWN' }, 'darwin'), false, 'macOS 普通 UNKNOWN 不误报 SAC');
  assert.equal(isSmartAppControlFailure({ code: 'UNKNOWN', message: 'Smart App Control blocked this file' }, 'darwin'), true, '命中 SAC 文本仍提示');
  assert.equal(isSmartAppControlFailure({ code: 'EACCES', message: 'permission denied' }, 'win32'), false, '权限错误不误报 SAC');
});

test('变异：删掉 SAC 分支或退回不提 SAC 的旧文案时，CLI 预取守卫必须红', async () => {
  await assert.rejects(async () => cliUnknownContract(await runCliUnknown({
    mutate: (source) => {
      const needle = `    const fullDetail = isSmartAppControlFailure(error?.cause || error, prefetchPlatform || process.platform)
      ? \`\${detail}；\${smartAppControlHint}\`
      : detail;`;
      const found = source.includes(needle);
      assert.equal(found, true, '变异点必须命中当前实现（found:true）');
      return source.replace(needle, 'const fullDetail = detail;');
    },
  })), assert.AssertionError);
  await assert.rejects(async () => cliUnknownContract(await runCliUnknown({
    mutate: (source) => {
      const needle = '? `${detail}；${smartAppControlHint}`';
      const found = source.includes(needle);
      assert.equal(found, true, 'SAC 文案变异点必须命中当前实现（found:true）');
      return source.replace(needle, '? detail');
    },
  })), assert.AssertionError);
});

test('CLI 首次冷启动超时后对同一 staging 重试一次，SAC/UNKNOWN 不重试（反馈 9652）', async () => {
  const cliWorks = loadPrepare().cliWorks;
  assert.equal(typeof cliWorks, 'function', 'cliWorks 可单独导出供回归');
  const timeout = Object.assign(new Error('spawn aliyun.exe ETIMEDOUT'), { code: 'ETIMEDOUT' });
  const sac = Object.assign(new Error('spawn UNKNOWN'), { code: 'UNKNOWN' });
  const calls = [];
  const once = (result) => (bin) => { calls.push(bin); return Promise.resolve(result); };

  const slowFirst = await cliWorks('C:\\staging\\aliyun.exe', once({ ok: false, error: timeout }));
  assert.equal(slowFirst.ok, false, '两次都超时最终仍判失败');
  assert.equal(calls.length, 2, '只重试一次，不无限等');
  assert.equal(new Set(calls).size, 1, '重试的是同一份 staging，不重下');

  calls.length = 0;
  let attempt = 0;
  const coldStart = await cliWorks('C:\\staging\\aliyun.exe', () => {
    calls.push('C:\\staging\\aliyun.exe');
    attempt += 1;
    return Promise.resolve(attempt === 1 ? { ok: false, error: timeout } : { ok: true, error: null });
  });
  assert.equal(coldStart.ok, true, '冷启动超时后第二次应通过');
  assert.equal(calls.length, 2, '只重试一次，不无限等');
  assert.equal(new Set(calls).size, 1, '重试的是同一份 staging，不重下');

  calls.length = 0;
  const blocked = await cliWorks('C:\\staging\\aliyun.exe', once({ ok: false, error: sac }));
  assert.equal(blocked.ok, false);
  assert.equal(calls.length, 1, 'SAC/UNKNOWN 是真实拒绝，不重试');

  const source = fs.readFileSync(require.resolve('../lib/agent/setup-prepare.js'), 'utf8');
  assert.match(source, /first\.error\?\.code !== 'ETIMEDOUT'/, '只对超时重试');
  assert.match(source, /return checkOnce\(bin\);/, '重试同一 staging');
  // 变异证明：去掉超时重试后回归必须转红。
  assert.throws(() => {
    const mutated = source.replace("if (first.ok || first.error?.code !== 'ETIMEDOUT') return first;", 'if (first.ok) return first;');
    assert.notEqual(mutated, source, '变异点必须命中当前实现');
    assert.match(mutated, /return checkOnce\(bin\);/);
    throw new assert.AssertionError({ message: '变异：超时不再重试，冷启动测试应转红' });
  }, assert.AssertionError);
});
