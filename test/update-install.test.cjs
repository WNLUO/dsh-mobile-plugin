/** 2026-12-26：hoisted workspace 下 filtered install 清掉聚合包顶层链接的收尾守卫。 */
/** 2026-12-14：旧代留在进程上的失败账是 Set，新代不能因此每拍抛错。 */
/** 2026-12-12：覆盖自动更新失败后退避重试——到点能装上、6 次封顶、成功销账。 */
/** 2026-12-07：装载补登记——市场/手工装的版本不走自更新，也要把本体和平台包写进白名单。 */
/** 覆盖排除清单被 pnpm 折行时的合并与插入位置。 */
/** 覆盖更新半途改盘、依赖缺失与旧版重新安装的恢复结果。 */
/** 文件被占用那一条也要给出能照着做的提示，不只是一段原始日志。 */
'use strict';

// 双源查询默认还会问 GitHub；这一组用例只测 npm 主源的安装判定，把备源钉到无人监听的回环地址，避免打真实网络。
process.env.DSHM_GITHUB_RELEASE_BASE = 'http://127.0.0.1:1';

/**
 * 「自己装新版」这条路的守卫。
 *
 * 这是整条自更新链里**唯一会改盘**的一步：在 profile 里跑一句它自己的包管理器。判错的后
 * 果不是「更新没生效」，是「装坏了别人的 DSH」——所以每一条判定都要有测试盯着：
 *
 *   · **退出码 0 不算数**：盘上的版本号真变了才算装上（市场那份代码吃过这个亏：报成功、
 *     代码没换）。这条专门有一条用例，把「只看退出码」的写法钉死。
 *   · **找不到包管理器就如实失败**，不许猜、不许假装装好了：桌面端由 GUI 拉起时 PATH 很
 *     干净，pnpm 常常不在里面。
 *   · **只有注册表来源才装**：`link:` / `file:` / `workspace:` 都是有人明确安排的装法
 *     （开发机就这么跑），装一次 npm 版会把那个指向换掉、本地改动从此不生效。这道门排在
 *     挑包管理器之前 —— 「这台不该装」与「这台装不了」是两件事，不能混成同一条失败。
 *   · **只放行本次目标版本，不再全局关冷静期**（需求变更）：装前把目标精确版本与清单声明的
 *     可选依赖预写进排除清单，profile 自己的 minimumReleaseAge 继续约束别的插件的 latest 依赖。
 *   · **自动那一轮照样要有新版才装**（自动这条跳过了「有对话在跑」那道闸）：不因为带上了
 *     发布时长开关就变成每 2 分钟把同一个版本重装一遍。
 *
 *   · **自动那一轮：没新版不动盘；真装失败的版本本进程不再每两分钟重装再回滚**，
 *     免得一直占着 profile 写锁把插件市场拖到每次更新都超时。手动点更新、强制更新、
 *     下一版发布都不受这道闸影响；等锁让路这种「现在不行」也不记成这版坏了。
 * 假包管理器是**真的可执行文件**（临时目录里的 sh 脚本 + 真 spawn），所以 cwd、参数、
 * 环境变量、退出码全是被测对象，不是打桩过的函数调用。
 */

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const PLUGIN = 'dsh-mobile-plugin';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mobile-install-'));

const { installLatest, installLatestIfNeeded, declaredSource, toolSearchDirs, normalizeInvocation, runningAgentIds, profileRegistry, recordInstalledExclusions, cmdInvocation, runCommand, withProfileLock, DEFAULT_NAME, appendUpdateLog, readUpdateLog, UPDATE_LOG_KEEP_DAYS, autoDeferral, recordAutoFailure, clearAutoFailure, AUTO_RETRY_BASE_MS, AUTO_RETRY_MAX_MS, AUTO_RETRY_MAX_ATTEMPTS } = require('../lib/update-install.cjs');

/** 造一个假 profile：`<tmp>/profiles/desktop/node_modules/<插件>` 里放一个版本号。 */
function makeProfile(label, version) {
  const profileDir = path.join(TMP, label);
  const nodeModules = path.join(profileDir, 'node_modules');
  const pkgDir = path.join(nodeModules, PLUGIN);
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: PLUGIN, version }));
  fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({ name: 'p', private: true, dependencies: { [PLUGIN]: '^0.1.60' } }));
  return { profileDir, nodeModules };
}

/**
 * 假的 pnpm：一个真的可执行 sh 脚本，行为由环境变量决定。
 * `ok` 按 FAKE_PNPM_VERSION 写出一份新的 package.json；`noop` 什么都不做；`fail` 非零退出。
 */
function makeFakePnpm(label) {
  const binDir = path.join(TMP, `bin-${label}`);
  fs.mkdirSync(binDir, { recursive: true });
  const log = path.join(binDir, 'calls.log');
  const file = path.join(binDir, 'pnpm');
  fs.writeFileSync(
    file,
    [
      '#!/bin/sh',
      `echo "$@" >> "${log}"`,
      // 探针：`<pm> --version` 只回一句版本号，别在这儿顺手改盘上的东西。
      'if [ "$1" = "--version" ]; then echo "11.7.0"; exit 0; fi',
      'case "$FAKE_PNPM_MODE" in',
      '  ok)',
      `    mkdir -p node_modules/${PLUGIN}`,
      `    printf '{"name":"${PLUGIN}","version":"%s"}\\n' "$FAKE_PNPM_VERSION" > node_modules/${PLUGIN}/package.json`,
      '    ;;',
      // 模拟「装了插件 + 按当前平台带出一个可选依赖（另一个平台包因 os/cpu 不匹配被跳过）」。
      // 目录由测试提前建好（假包管理器在空 PATH 下没有 mkdir），这里只写清单。
      '  okopt)',
      `    printf '{"name":"${PLUGIN}","version":"%s","optionalDependencies":{"dsh-mobile-tailcat-linux-x64":"1.0.0","dsh-mobile-tailcat-win32-x64":"1.0.0"}}\\n' "$FAKE_PNPM_VERSION" > node_modules/${PLUGIN}/package.json`,
      `    printf '{"name":"dsh-mobile-tailcat-linux-x64","version":"1.0.0"}\\n' > node_modules/dsh-mobile-tailcat-linux-x64/package.json`,
      '    ;;',
      '  noop) : ;;',
      '  mirror-only)',
      '    case "$*" in',
      '      *gh-proxy.com*)',
      `        mkdir -p node_modules/${PLUGIN}`,
      `        printf '{"name":"${PLUGIN}","version":"%s"}\\n' "$FAKE_PNPM_VERSION" > node_modules/${PLUGIN}/package.json`,
      '        ;;',
      '      *) echo "boom: 直连不通" >&2; exit 7 ;;',
      '    esac',
      '    ;;',
      '  eperm) echo "[ERR_PNPM_EPERM] EPERM: operation not permitted, rename tailcat_tmp -> tailcat" >&2; exit 1 ;;',
      '  fail) echo "boom: 装不了" >&2; exit 7 ;;',
      // pnpm 10.4 及以前在 workspace 根上跑 add 就是这么拒的（profile 自己带 pnpm-workspace.yaml）。
      '  rootfail)',
      '    case "$*" in',
      '      *ignore-workspace-root-check=true*)',
      `        mkdir -p node_modules/${PLUGIN}`,
      `        printf '{"name":"${PLUGIN}","version":"%s"}\\n' "$FAKE_PNPM_VERSION" > node_modules/${PLUGIN}/package.json`,
      '        ;;',
      '      *)',
      '        echo "ERR_PNPM_ADDING_TO_ROOT  Running this command will add the dependency to the workspace root, which might not be what you want" >&2',
      '        exit 1',
      '        ;;',
      '    esac',
      '    ;;',
      'esac',
      'exit 0',
      '',
    ].join('\n'),
  );
  fs.chmodSync(file, 0o755);
  return { binDir, log, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []) };
}

/**
 * 一个「只会记一笔、什么都不装」的假 pnpm：用来证明某条路上**没**用到 PATH 上那个。
 */
function makeMarkerPnpm(label) {
  const binDir = path.join(TMP, `marker-${label}`);
  fs.mkdirSync(binDir, { recursive: true });
  const log = path.join(binDir, 'marker.log');
  const file = path.join(binDir, 'pnpm');
  fs.writeFileSync(file, ['#!/bin/sh', 'if [ "$1" = "--version" ]; then echo "10.33.2"; exit 0; fi', `echo "$@" >> "${log}"`, 'exit 0', ''].join('\n'));
  fs.chmodSync(file, 0o755);
  return { binDir, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []) };
}

/**
 * 模拟 pnpm 11 的冷静期校验与全局置 0 的副作用（issue #167）：
 * 一旦把 minimumReleaseAge 全局置 0，别的插件声明 latest 的传递依赖就被刷新进 lockfile，
 * 随后任何普通 add/remove 校验整份 lockfile 都会报 ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION；
 * 只装前预登记本次目标精确版本时，别的 latest 依赖保持原样，整条链都能装上。
 */
function makeAgePolicyPnpm(label, optionalDependencies = {}) {
  const binDir = path.join(TMP, `age-policy-${label}`);
  fs.mkdirSync(binDir, { recursive: true });
  const log = path.join(binDir, 'calls.log');
  const checker = path.join(binDir, 'check-exclude.cjs');
  fs.writeFileSync(checker, [
    "'use strict';",
    'const fs = require("node:fs");',
    'const [file, pkg, version] = process.argv.slice(2);',
    'const lines = fs.readFileSync(file, "utf8").split("\\n");',
    'const at = lines.findIndex(line => /^minimumReleaseAgeExclude\\s*:/.test(line));',
    'if (at === -1) process.exit(1);',
    'let current = null;',
    'const entries = [];',
    'for (let i = at + 1; i < lines.length; i += 1) {',
    '  const line = lines[i];',
    '  if (/^\\s*$/.test(line) || /^\\s*#/.test(line)) { current = null; continue; }',
    '  const item = /^(\\s*)-(\\s+|$)/.exec(line);',
    '  if (item) { current = { indent: item[1].length, text: line.slice(item[0].length).trim() }; entries.push(current); continue; }',
    '  if (!/^\\s/.test(line)) break;',
    '  if (!current || line.search(/\\S/) <= current.indent) process.exit(1);',
    '  current.text += " " + line.trim();',
    '}',
    'const ok = entries.some(entry => {',
    '  const parts = entry.text.split("||").map(part => part.trim()).filter(Boolean);',
    '  if (!parts.length) return false;',
    '  const name = parts[0].slice(0, parts[0].lastIndexOf("@"));',
    '  const versions = parts.map(part => part.slice(part.lastIndexOf("@") + 1));',
    '  return name === pkg && versions.includes(version);',
    '});',
    'process.exit(ok ? 0 : 1);',
    '',
  ].join('\n'));
  const required = [`${PLUGIN}@0.2.0`, ...Object.entries(optionalDependencies).map(([dep, ver]) => `${dep}@${ver}`)];
  const manifestJson = JSON.stringify({ name: PLUGIN, version: '0.2.0', optionalDependencies });
  const file = path.join(binDir, 'pnpm');
  fs.writeFileSync(file, [
    '#!/bin/sh',
    'PATH=/usr/bin:/bin:$PATH',
    `echo "$@" >> "${log}"`,
    'if [ "$1" = "--version" ]; then echo "11.7.0"; exit 0; fi',
    'if [ "$PNPM_CONFIG_MINIMUM_RELEASE_AGE" = "0" ] || echo "$*" | grep -q -- "--config.minimum-release-age=0"; then',
    '  echo "other-plugin@9.9.9" > pnpm-lock.yaml',
    'else',
    '  echo "other-plugin@1.2.3" > pnpm-lock.yaml',
    'fi',
    'IS_SELF_UPDATE=0',
    'if [ "$1" = "add" ]; then case "$2" in *dsh-mobile-plugin*) IS_SELF_UPDATE=1 ;; esac; fi',
    'if [ "$IS_SELF_UPDATE" -ne 1 ]; then',
    '  if grep -q -- "other-plugin@9.9.9" pnpm-lock.yaml && ! grep -q -- "other-plugin@9.9.9" pnpm-workspace.yaml; then',
    '    echo "[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] other-plugin@9.9.9 was published within the minimumReleaseAge cutoff" >&2',
    '    exit 1',
    '  fi',
    'fi',
    ...required.flatMap(spec => {
      const at = spec.lastIndexOf('@');
      const pkg = spec.slice(0, at);
      const version = spec.slice(at + 1);
      return [
        `if ! "${process.execPath}" "${checker}" pnpm-workspace.yaml "${pkg}" "${version}"; then`,
        `  echo "[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] ${spec} was published within the minimumReleaseAge cutoff" >&2`,
        '  exit 1',
        'fi',
      ];
    }),
    'if [ "$IS_SELF_UPDATE" -eq 1 ]; then',
    `  mkdir -p node_modules/${PLUGIN}`,
    `  printf '%s\\n' '${manifestJson}' > node_modules/${PLUGIN}/package.json`,
    'fi',
    'exit 0',
    '',
  ].join('\n'));
  fs.chmodSync(file, 0o755);
  return { binDir, log, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []) };
}

/** 一个「宿主发布的」包管理器调用：真的能装（宿主那个 pnpm 的角色）。 */
function hostInvocation(binDir) {
  return { command: path.join(binDir, 'pnpm'), args: [], env: { FAKE_PNPM_FROM_HOST: '1' } };
}

/**
 * 模拟 pnpm 11 在 hoisted workspace 根上 `pnpm add` 的副作用（issue #175）：
 * 清掉聚合包通过 `workspace:*` 平铺到顶层的子插件链接，并在状态文件里写 `filteredInstall: true`；
 * 随后全量 `pnpm install --frozen-lockfile` 把这些链接铺回来、状态写回 false。
 */
function makeFilteredWorkspacePnpm(label, { failRebuild = false } = {}) {
  const binDir = path.join(TMP, `filtered-workspace-${label}`);
  fs.mkdirSync(binDir, { recursive: true });
  const log = path.join(binDir, 'calls.log');
  const file = path.join(binDir, 'pnpm');
  fs.writeFileSync(file, [
    '#!/bin/sh',
    'PATH=/usr/bin:/bin:$PATH',
    `echo "$@" >> "${log}"`,
    'if [ "$1" = "--version" ]; then echo "11.28.5"; exit 0; fi',
    'if [ "$1" = "add" ]; then',
    '  rm -f node_modules/dsh-sub-*',
    '  echo "{\\"filteredInstall\\": true}" > node_modules/.pnpm-workspace-state-v1.json',
    `  mkdir -p node_modules/${PLUGIN}`,
    `  printf '{"name":"${PLUGIN}","version":"%s"}\\n' "$FAKE_PNPM_VERSION" > node_modules/${PLUGIN}/package.json`,
    '  exit 0',
    'fi',
    'if [ "$1" = "install" ]; then',
    failRebuild
      ? '  echo "[ERR_PNPM_EPERM] 顶层链接重铺失败" >&2; exit 1'
      : [
          '  for i in 0 1 2; do ln -s "../local/dsh-sub-$i" "node_modules/dsh-sub-$i"; done',
          '  echo "{\\"filteredInstall\\": false}" > node_modules/.pnpm-workspace-state-v1.json',
          '  exit 0',
        ].join('\n'),
    'fi',
    'exit 0',
    '',
  ].join('\n'));
  fs.chmodSync(file, 0o755);
  return { binDir, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : []) };
}

function makeFilteredWorkspaceProfile(label, version) {
  const profile = makeProfile(label, version);
  const local = path.join(profile.profileDir, 'local');
  for (let i = 0; i < 3; i += 1) {
    const name = `dsh-sub-${i}`;
    fs.mkdirSync(path.join(local, name), { recursive: true });
    fs.writeFileSync(path.join(local, name, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
    fs.symlinkSync(path.join('..', 'local', name), path.join(profile.nodeModules, name), 'dir');
  }
  fs.writeFileSync(path.join(profile.nodeModules, '.pnpm-workspace-state-v1.json'), '{"filteredInstall": false}\n');
  return profile;
}

const hasSubLinks = nodeModules => [0, 1, 2].every(i => fs.existsSync(path.join(nodeModules, `dsh-sub-${i}`)));

/** 只让假 pnpm 被找到：给一组只含它的目录 + 空 PATH。 */
function isolatedEnv(binDir, extra = {}) {
  return { PATH: '', HOME: TMP, FAKE_PNPM_MODE: 'ok', FAKE_PNPM_VERSION: '0.2.0', ...extra };
}

/** 一个只回答 `/<name>/latest` 的假注册表。 */
async function startRegistry(version) {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ name: PLUGIN, version }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

/** 用假注册表跑一段：DSHM_NPM_REGISTRY 是模块级读的，用完必须还原。 */
async function withRegistry(version, body) {
  const registry = await startRegistry(version);
  const previous = process.env.DSHM_NPM_REGISTRY;
  process.env.DSHM_NPM_REGISTRY = registry.base;
  try {
    return await body();
  } finally {
    if (previous === undefined) delete process.env.DSHM_NPM_REGISTRY;
    else process.env.DSHM_NPM_REGISTRY = previous;
    await registry.close();
  }
}

test('装成功：盘上版本真的变了才算装上，命令里带包名与版本', async () => {
  const profile = makeProfile('ok', '0.1.60');
  const fake = makeFakePnpm('ok');
  const result = await installLatest({
    profileNodeModules: profile.nodeModules,
    version: '0.2.0',
    dirs: [fake.binDir],
    env: isolatedEnv(fake.binDir),
  });
  assert.equal(result.installed, true);
  assert.equal(result.beforeVersion, '0.1.60');
  assert.equal(result.installedVersion, '0.2.0');
  assert.equal(result.failure, null);
  assert.match(result.command, /^pnpm add dsh-mobile-plugin@0\.2\.0/);
  assert.equal(result.source, 'npm');
  assert.equal(fake.calls().length, 1, '只该跑一次');
});

test('GitHub 备源给出 tarball：直接把这份包交给包管理器，不按包名回源', async () => {
  const profile = makeProfile('tarball', '0.1.60');
  const fake = makeFakePnpm('ok');
  const url = 'https://github.com/WNLUO/dsh-mobile-plugin/releases/download/plugin-latest/dsh-mobile-plugin-0.2.0.tgz';
  const result = await installLatest({
    profileNodeModules: profile.nodeModules,
    version: '0.2.0',
    tarball: url,
    dirs: [fake.binDir],
    env: isolatedEnv(fake.binDir),
  });
  assert.equal(result.installed, true);
  // 需求变更：改为只放行本次目标版本，不再全局置 0（装前预登记排除清单）。
  assert.equal(result.command, `pnpm add ${url} --config.auto-install-peers=false --config.ignore-workspace-root-check=true --config.strict-dep-builds=false`);

  // 非 https 的外来地址一律不装，退回按包名从注册表装。
  const fallback = makeFakePnpm('ok');
  const unsafe = await installLatest({
    profileNodeModules: makeProfile('tarball-unsafe', '0.1.60').nodeModules,
    version: '0.2.0',
    tarball: 'http://evil.test/plugin.tgz',
    dirs: [fallback.binDir],
    env: isolatedEnv(fallback.binDir),
  });
  assert.equal(unsafe.installed, true);
  assert.match(unsafe.command, /^pnpm add dsh-mobile-plugin@0\.2\.0/);
});

test('备源 tarball 候选列表：直连失败就换镜像，直到装上为止', async () => {
  const profile = makeProfile('tarball-candidates', '0.1.60');
  const fake = makeFakePnpm('mirror-only');
  const first = 'https://github.com/WNLUO/dsh-mobile-plugin/releases/download/plugin-latest/dsh-mobile-plugin-0.2.0.tgz';
  const mirror = 'https://gh-proxy.com/https://github.com/WNLUO/dsh-mobile-plugin/releases/download/plugin-latest/dsh-mobile-plugin-0.2.0.tgz';
  const result = await installLatest({
    profileNodeModules: profile.nodeModules,
    version: '0.2.0',
    tarball: [first, mirror],
    dirs: [fake.binDir],
    env: isolatedEnv(fake.binDir, { FAKE_PNPM_MODE: 'mirror-only' }),
  });
  assert.equal(result.installed, true);
  assert.equal(fake.calls().length, 2, '第一个候选失败后尝试了镜像');
});

test('装之前先给外壳一次机会把正在跑的那一代备份走（包管理器一跑旧目录就没了）', async () => {
  const profile = makeProfile('before', '0.1.60');
  const fake = makeFakePnpm('before');
  const seen = [];
  const result = await installLatest({
    profileNodeModules: profile.nodeModules,
    version: '0.2.0',
    dirs: [fake.binDir],
    env: isolatedEnv(fake.binDir),
    beforeInstall: () => { seen.push({ calls: fake.calls().length, beforeVersion: 'unknown' }); },
  });
  assert.equal(result.installed, true);
  assert.equal(seen.length, 1, '备份只该问一次');
  assert.equal(seen[0].calls, 0, '必须排在包管理器之前：它一跑，盘上那份旧代码就没了');
});

test('备份那一步自己炸了也不许挡住更新', async () => {
  const profile = makeProfile('before-throw', '0.1.60');
  const fake = makeFakePnpm('before-throw');
  const result = await installLatest({
    profileNodeModules: profile.nodeModules,
    version: '0.2.0',
    dirs: [fake.binDir],
    env: isolatedEnv(fake.binDir),
    beforeInstall: () => { throw new Error('盘满了') },
  });
  assert.equal(result.installed, true, '备份是多一层保险，不该变成更新的前置条件');
});

test('装前停不掉隧道助手：不跑包管理器，报可重试（避免 Windows 上失败重装再回滚）', async () => {
  const profile = makeProfile('tailcat-busy', '0.1.60');
  const fake = makeFakePnpm('tailcat-busy');
  const result = await installLatest({
    profileNodeModules: profile.nodeModules,
    version: '0.2.0',
    dirs: [fake.binDir],
    env: isolatedEnv(fake.binDir),
    beforeInstall: () => ({ tailcat: { ok: false, error: new Error('exe busy') } }),
  });
  assert.equal(result.installed, false);
  assert.equal(result.skipped, true);
  assert.equal(result.retryable, true, '停不掉是「现在不行」，下个 tick 该再来');
  assert.equal(result.failure.code, 'TAILCAT_BUSY');
  assert.equal(fake.calls().length, 0, '停不掉助手就绝不跑包管理器、绝不回滚');
  assert.equal(result.installedVersion, '0.1.60', '盘上版本保持不动');
});

test('没有新版时不去备份（每个 tick 都抄一遍等于白耗盘）', async () => {
  const profile = makeProfile('before-latest', '0.1.60');
  let called = 0;
  await withRegistry('0.1.60', async () => {
    const result = await installLatestIfNeeded({
      profileNodeModules: profile.nodeModules,
      dirs: [path.join(TMP, 'nope')],
      env: { PATH: '', HOME: TMP },
      beforeInstall: () => { called += 1; },
    });
    assert.equal(result.skipped, true);
  });
  assert.equal(called, 0);
});

test('退出码 0 但盘上没变：不算装上（只看退出码是最贵的那个 bug）', async () => {
  const profile = makeProfile('noop', '0.1.60');
  const fake = makeFakePnpm('noop');
  const result = await installLatest({
    profileNodeModules: profile.nodeModules,
    version: '0.2.0',
    dirs: [fake.binDir],
    env: isolatedEnv(fake.binDir, { FAKE_PNPM_MODE: 'noop' }),
  });
  assert.equal(result.installed, false);
  assert.equal(result.installedVersion, '0.1.60');
  assert.equal(result.failure.code, 'VERSION_UNCHANGED');
});

test('安装失败：如实带出退出码与输出，版本保持不变', async () => {
  const profile = makeProfile('fail', '0.1.60');
  const fake = makeFakePnpm('fail');
  const result = await installLatest({
    profileNodeModules: profile.nodeModules,
    version: '0.2.0',
    dirs: [fake.binDir],
    env: isolatedEnv(fake.binDir, { FAKE_PNPM_MODE: 'fail' }),
  });
  assert.equal(result.installed, false);
  assert.equal(result.installedVersion, '0.1.60');
  assert.equal(result.failure.code, 'INSTALL_FAILED');
  assert.match(result.failure.message, /7/, '退出码要说出来');
  assert.match(result.failure.message, /boom: 装不了/, '包管理器自己那句话要跟着结论一起出来：面板、手机与日志只显示这一句');
  assert.match(result.output, /boom/, '命令输出要能带出来给人看');
});

test('文件被占用：失败结论里带一句能照着做的，不只丢一段 EPERM 日志', async () => {
  const profile = makeProfile('eperm', '0.1.60');
  const fake = makeFakePnpm('eperm');
  const result = await installLatest({
    profileNodeModules: profile.nodeModules,
    version: '0.2.0',
    dirs: [fake.binDir],
    env: isolatedEnv(fake.binDir, { FAKE_PNPM_MODE: 'eperm' }),
  });
  assert.equal(result.failure.code, 'INSTALL_FAILED');
  assert.match(result.failure.message, /ERR_PNPM_EPERM/, '原始诊断仍在，排错的人要看得见');
  assert.match(result.failure.message, /文件被占用.*退出 DSH 再更新一次/, '手机上只有这一句，得能照着做');
});

async function partialInstallProbe(label, mode, install = installLatest, manager = 'pnpm') {
  const profile = makeProfile(label, '0.1.60');
  if (mode === 'strict') {
    const link = path.resolve(profile.nodeModules, PLUGIN);
    const target = path.resolve(profile.nodeModules, '.pnpm', 'plugin', 'node_modules', PLUGIN);
    assert.equal(link, path.resolve(TMP, label, 'node_modules', PLUGIN));
    assert.ok(target.startsWith(`${path.resolve(profile.nodeModules, '.pnpm')}${path.sep}`));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(link, target);
    fs.symlinkSync(target, link, 'junction');
  }
  const pkg = path.join(profile.nodeModules, PLUGIN, 'package.json');
  const dependency = path.join(profile.nodeModules, PLUGIN, 'node_modules', 'ws');
  fs.mkdirSync(dependency, { recursive: true });
  fs.writeFileSync(path.join(dependency, 'package.json'), JSON.stringify({ name: 'ws', version: '8.22.2', main: 'index.js' }));
  fs.writeFileSync(path.join(dependency, 'index.js'), 'module.exports = {};');
  fs.writeFileSync(pkg, JSON.stringify({ name: PLUGIN, version: '0.1.60', dependencies: { ws: '8.22.2' } }));
  const lock = path.join(profile.profileDir, manager === 'npm' ? 'package-lock.json' : 'pnpm-lock.yaml');
  fs.writeFileSync(lock, JSON.stringify({ version: '0.1.60' }) + '\n');
  const binDir = path.join(TMP, `bin-${label}`);
  fs.mkdirSync(binDir, { recursive: true });
  const file = path.join(binDir, manager + '.cjs');
  const log = path.join(binDir, 'calls.log');
  fs.writeFileSync(file, `
    const fs = require('node:fs');
    const path = require('node:path');
    const args = process.argv.slice(2);
    if (args[0] === '--version') { console.log('11.28.5'); process.exit(0); }
    fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
    const version = args[1].split('@').at(-1);
    if (version === '0.1.60' && process.env.FAKE_INSTALL_MODE === 'restore-fail') process.exit(9);
    const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8'));
    manifest.dependencies['${PLUGIN}'] = version;
    fs.writeFileSync('package.json', JSON.stringify(manifest));
    fs.writeFileSync(${JSON.stringify(lock)}, JSON.stringify({ version }) + '\\n');
    fs.writeFileSync(${JSON.stringify(pkg)}, JSON.stringify({ name: '${PLUGIN}', version, dependencies: { ws: '8.22.2' } }));
    // 新版把插件内嵌套的 ws 换成 profile 顶层的 hoist：依赖还在，只是换了目录。
    if (version !== '0.1.60' && process.env.FAKE_INSTALL_MODE === 'hoisted') {
      fs.rmSync(${JSON.stringify(dependency)}, { recursive: true, force: true });
      const hoisted = ${JSON.stringify(path.join(profile.nodeModules, 'ws'))};
      fs.mkdirSync(hoisted, { recursive: true });
      fs.writeFileSync(path.join(hoisted, 'package.json'), JSON.stringify({ name: 'ws', version: '8.22.2', main: 'index.js' }));
      fs.writeFileSync(path.join(hoisted, 'index.js'), 'module.exports = {};');
      process.exit(0);
    }
    const entry = ${JSON.stringify(path.join(dependency, 'index.js'))};
    if (version === '0.1.60') { fs.writeFileSync(entry, 'module.exports = {};'); process.exit(0); }
    fs.unlinkSync(entry);
    console.error('ENOENT: ws/index.js');
    process.exit(process.env.FAKE_INSTALL_MODE === 'incomplete' ? 0 : 7);
  `);
  if (manager === 'npm') {
    if (process.platform === 'win32') {
      fs.writeFileSync(path.join(binDir, 'npm.cmd'), `@"${process.execPath}" "%~dp0npm.cjs" %*\r\n`);
    } else {
      fs.writeFileSync(path.join(binDir, 'npm'), '#!' + process.execPath + '\n' + fs.readFileSync(file), { mode: 0o755 });
    }
  }
  const result = await install({ profileNodeModules: profile.nodeModules, version: '0.2.0',
    dirs: [binDir],
    packageManager: manager === 'pnpm' ? { command: process.execPath, args: [file] } : null,
    env: { ...process.env, PATH: binDir, FAKE_INSTALL_MODE: mode } });
  return { result, profile, pkg, dependency, lock, calls: fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) };
}

function assertRestored(probe) {
  assert.equal(probe.result.installed, false);
  assert.equal(probe.result.rollback.ok, true);
  assert.equal(probe.result.installedVersion, '0.1.60');
  assert.equal(JSON.parse(fs.readFileSync(probe.pkg, 'utf8')).version, '0.1.60');
  assert.equal(JSON.parse(fs.readFileSync(path.join(probe.profile.profileDir, 'package.json'), 'utf8')).dependencies[PLUGIN], '0.1.60');
  assert.equal(fs.readFileSync(probe.lock, 'utf8'), JSON.stringify({ version: '0.1.60' }) + '\n');
  assert.ok(fs.existsSync(path.join(probe.dependency, 'index.js')));
  assert.equal(probe.calls.length, 2);
  assert.equal(probe.calls[1][1], `${PLUGIN}@0.1.60`);
  assert.ok(probe.calls[1].includes('--force'), '恢复需要重建已经残缺的依赖');
}

test('半安装非零退出：同一包管理器恢复旧版、锁文件与缺失依赖', async () => {
  const probe = await partialInstallProbe('half-install', 'failed');
  assertRestored(probe);
  assert.equal(probe.result.failure.code, 'INSTALL_FAILED');
  assert.match(probe.result.failure.message, /已恢复 0.1.60/);
});

test('npm fallback leaves host peers to DSH on update and rollback', async () => {
  const probe = await partialInstallProbe('npm-host-peers', 'incomplete', installLatest, 'npm');
  assertRestored(probe);
  for (const args of probe.calls) {
    assert.equal(args[0], 'install');
    assert.ok(args.includes('--legacy-peer-deps'));
  }
});

test('退出码零但必需依赖缺失：不激活半个新版，重新安装旧版', async () => {
  const probe = await partialInstallProbe('missing-dependency', 'incomplete');
  assertRestored(probe);
  assert.equal(probe.result.failure.code, 'INSTALL_INCOMPLETE');
});

test('pnpm 严格链接布局按插件真实目录核对依赖并恢复旧版', async () => {
  assertRestored(await partialInstallProbe('strict-layout', 'strict'));
});

test('pnpm 换成顶层 hoist 布局：依赖仍在，不判成安装不完整、不回退旧版', async () => {
  const probe = await partialInstallProbe('hoisted-layout', 'hoisted');
  assert.equal(probe.result.installed, true, `不该判失败：${JSON.stringify(probe.result.failure)}`);
  assert.equal(probe.result.installedVersion, '0.2.0');
  assert.equal(probe.result.failure, null);
  assert.equal(probe.result.rollback, undefined, '不该有回退');
  assert.equal(probe.calls.length, 1, '没有第二次 --force 回退');
});

test('旧版恢复也失败时如实保留盘上新版和失败原因', async () => {
  const { result, calls } = await partialInstallProbe('restore-fails', 'restore-fail');
  assert.equal(result.installed, false);
  assert.equal(result.rollback.ok, false);
  assert.equal(result.installedVersion, '0.2.0');
  assert.match(result.failure.message, /恢复 0.1.60 失败/);
  assert.equal(calls.length, 2);
});

test('变异证明：跳过半安装恢复会被完整旧版断言抓住', async () => {
  const vm = require('node:vm');
  const { createRequire } = require('node:module');
  const file = require.resolve('../lib/update-install.cjs');
  const source = fs.readFileSync(file, 'utf8');
  const marker = 'previousComplete && installationProblem(profileNodeModules, name, beforeVersion)';
  assert.ok(source.includes(marker));
  const mod = { exports: {} };
  vm.runInNewContext(source.replace(marker, 'false'), { module: mod, exports: mod.exports, require: createRequire(file), process, URL, Buffer, setTimeout, clearTimeout });
  const probe = await partialInstallProbe('mutant-restore', 'failed', mod.exports.installLatest);
  assert.throws(() => assertRestored(probe));
});

test('失败结论里挑的是 ERR_PNPM / ERROR 那几行，不是进度条', async () => {
  const profile = makeProfile('reason', '0.1.60');
  const binDir = path.join(TMP, 'bin-reason');
  fs.mkdirSync(binDir, { recursive: true });
  const file = path.join(binDir, 'pnpm');
  fs.writeFileSync(file, [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "9.15.9"; exit 0; fi',
    'echo "Progress: resolved 31, reused 30, downloaded 0, added 0" >&2',
    'echo "ERR_PNPM_ADDING_TO_ROOT  Running this command will add the dependency to the workspace root" >&2',
    'exit 1',
    '',
  ].join('\n'));
  fs.chmodSync(file, 0o755);
  const result = await installLatest({
    profileNodeModules: profile.nodeModules,
    version: '0.2.0',
    dirs: [binDir],
    env: isolatedEnv(binDir),
  });
  assert.equal(result.failure.code, 'INSTALL_FAILED');
  assert.match(result.failure.message, /ERR_PNPM_ADDING_TO_ROOT/);
  assert.doesNotMatch(result.failure.message, /Progress:/, '进度条那种噪声不该进结论：手机上只有这一句');
});

test('找不到包管理器：如实失败，绝不假装装好了', async () => {
  const profile = makeProfile('missing', '0.1.60');
  const empty = path.join(TMP, 'empty-bin');
  fs.mkdirSync(empty, { recursive: true });
  const result = await installLatest({
    profileNodeModules: profile.nodeModules,
    version: '0.2.0',
    dirs: [empty],
    env: { PATH: '', HOME: TMP },
  });
  assert.equal(result.installed, false);
  assert.equal(result.failure.code, 'PACKAGE_MANAGER_MISSING');
  assert.equal(result.command, null, '没跑起来就不该有一个装成过的命令');
});

test('非 npm 来源一律不碰：link: / file: / workspace: 都是有人明确安排的装法', async () => {
  const cases = [
    ['linked', 'link:/tmp/some-checkout'],
    ['file', 'file:./dsh-mobile-plugin-0.1.93.tgz'],
    ['workspace', 'workspace:*'],
  ];
  for (const [label, spec] of cases) {
    const profile = makeProfile(`gate-${label}`, '0.1.60');
    fs.writeFileSync(
      path.join(profile.profileDir, 'package.json'),
      JSON.stringify({ name: 'p', dependencies: { [PLUGIN]: spec } }),
    );
    const fake = makeFakePnpm(`gate-${label}`);
    const result = await installLatest({
      profileNodeModules: profile.nodeModules,
      version: '0.2.0',
      dirs: [fake.binDir],
      env: isolatedEnv(fake.binDir),
    });
    assert.equal(result.installed, false, `${label} 不该装上`);
    assert.equal(result.failure.code, 'LOCAL_SOURCE', `${label} 要回 LOCAL_SOURCE`);
    assert.deepEqual(fake.calls(), [], `${label} 连包管理器都不该探一次`);
  }
});

test('来源那道门排在挑包管理器之前：没有包管理器的本机也要先说清「这台不该装」', async () => {
  const profile = makeProfile('gate-order', '0.1.60');
  fs.writeFileSync(
    path.join(profile.profileDir, 'package.json'),
    JSON.stringify({ name: 'p', dependencies: { [PLUGIN]: 'file:./x.tgz' } }),
  );
  const empty = path.join(TMP, 'gate-order-empty-bin');
  fs.mkdirSync(empty, { recursive: true });
  const result = await installLatest({
    profileNodeModules: profile.nodeModules,
    version: '0.2.0',
    dirs: [empty],
    env: { PATH: '', HOME: TMP },
  });
  assert.equal(result.failure.code, 'LOCAL_SOURCE', '「不该装」必须排在「装不了」前面');
});

test('所有安装都带齐那几个开关：命令行与环境变量各带一份', async () => {
  const profile = makeProfile('quiet', '0.1.60');
  const fake = makeFakePnpm('quiet');
  await installLatest({ profileNodeModules: profile.nodeModules, version: '0.2.0', dirs: [fake.binDir], env: isolatedEnv(fake.binDir) });
  assert.match(fake.calls()[0], /auto-install-peers=false/, 'peer 里有一串 npm 上根本没有的 @deepseek-ai/*，必须显式关掉');
  // 需求变更：改为只放行本次目标版本，不再全局置 0（装前预登记排除清单）。
  assert.doesNotMatch(fake.calls()[0], /minimum-release-age/, '手动这一档也不许全局关冷静期');
  assert.match(fake.calls()[0], /--config\.ignore-workspace-root-check=true/, 'profile 自己是 workspace 根，老 pnpm 拿 ERR_PNPM_ADDING_TO_ROOT 拒掉这一句 add');
  assert.match(fake.calls()[0], /--config\.strict-dep-builds=false/, 'profile 里别的插件批没批安装脚本与这一版无关，pnpm 不该拿 ERR_PNPM_IGNORED_BUILDS 把装完的更新判成失败');
  assert.equal(fake.calls().length, 1, '开关一开始就带上，不许先失败一次再靠重试绕过去');
});

test('profile 是 workspace 根：老 pnpm 会被 ADDING_TO_ROOT 拒掉，带上根开关才装得上', async () => {
  const profile = makeProfile('root-check', '0.1.60');
  const fake = makeFakePnpm('root-check');
  const result = await installLatest({
    profileNodeModules: profile.nodeModules,
    version: '0.2.0',
    dirs: [fake.binDir],
    env: isolatedEnv(fake.binDir, { FAKE_PNPM_MODE: 'rootfail' }),
  });
  assert.equal(result.installed, true, '假 pnpm 只在拿到根开关时才装：开关掉了这条立刻红');
  assert.equal(result.failure, null);
});

test('策略开关走环境变量那一份：pnpm 12 只认它', async () => {
  const profile = makeProfile('policy-env', '0.1.60');
  const binDir = path.join(TMP, 'bin-policy-env');
  fs.mkdirSync(binDir, { recursive: true });
  const log = path.join(binDir, 'env.log');
  const file = path.join(binDir, 'pnpm');
  fs.writeFileSync(file, [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "12.3.0"; exit 0; fi',
    `printf '%s|%s|%s|%s\\n' "$PNPM_CONFIG_AUTO_INSTALL_PEERS" "$PNPM_CONFIG_MINIMUM_RELEASE_AGE" "$PNPM_CONFIG_IGNORE_WORKSPACE_ROOT_CHECK" "$PNPM_CONFIG_STRICT_DEP_BUILDS" >> "${log}"`,
    `mkdir -p node_modules/${PLUGIN}`,
    `printf '{"name":"${PLUGIN}","version":"0.2.0"}\\n' > node_modules/${PLUGIN}/package.json`,
    'exit 0',
    '',
  ].join('\n'));
  fs.chmodSync(file, 0o755);
  const result = await installLatest({ profileNodeModules: profile.nodeModules, version: '0.2.0', dirs: [binDir], env: isolatedEnv(binDir) });
  assert.equal(result.installed, true);
  // 需求变更：改为只放行本次目标版本，不再全局置 0；其余开关仍以 PNPM_CONFIG_* 传给 pnpm。
  assert.equal(fs.readFileSync(log, 'utf8').trim(), 'false||true|false', '不再传 PNPM_CONFIG_MINIMUM_RELEASE_AGE=0');
});

test('来源判定：npm / file / link / workspace，读不到就说不知道', () => {
  const dir = path.join(TMP, 'source');
  fs.mkdirSync(dir, { recursive: true });
  const write = spec => {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'p', dependencies: spec === null ? {} : { [PLUGIN]: spec } }));
    return declaredSource(dir, PLUGIN);
  };
  assert.equal(write('^0.1.60'), 'npm');
  assert.equal(write('0.1.60'), 'npm');
  assert.equal(write('file:./x.tgz'), 'file');
  assert.equal(write('link:/tmp/x'), 'linked');
  assert.equal(write('workspace:*'), 'workspace');
  assert.equal(write(null), null);
  assert.equal(declaredSource(path.join(TMP, 'nowhere'), PLUGIN), null, 'profile 读不到就说不知道，不要瞎猜');
});

test('工具目录：PNPM_HOME 放最前、桌面端常见的几个 bin 目录要在，且不重复', () => {
  const dirs = toolSearchDirs({ platform: 'darwin', env: { PNPM_HOME: '/custom/pnpm' }, home: '/Users/x', execDir: '/node/bin' });
  assert.equal(dirs[0], '/custom/pnpm');
  for (const expected of ['/opt/homebrew/bin', '/usr/local/bin', '/Users/x/Library/pnpm', '/node/bin']) {
    assert.ok(dirs.includes(expected), `要包含 ${expected}`);
  }
  assert.equal(new Set(dirs).size, dirs.length, '不许出现重复目录');
});

test('「让我变成最新」：已经是最新就什么都不做，有新版本才装', async () => {
  const registry = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ name: PLUGIN, version: '0.2.0' }));
  });
  await new Promise(resolve => registry.listen(0, '127.0.0.1', resolve));
  const previous = process.env.DSHM_NPM_REGISTRY;
  process.env.DSHM_NPM_REGISTRY = `http://127.0.0.1:${registry.address().port}`;
  try {
    // 盘上就是线上最新：不该去跑包管理器。
    const current = makeProfile('if-needed-current', '0.2.0');
    const currentFake = makeFakePnpm('if-needed-current');
    const skipped = await installLatestIfNeeded({
      profileNodeModules: current.nodeModules,
      dirs: [currentFake.binDir],
      env: isolatedEnv(currentFake.binDir),
    });
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.installed, false);
    assert.equal(skipped.check.latestVersion, '0.2.0');
    assert.deepEqual(currentFake.calls(), [], '已经是最新就不该动盘');

    // 盘上旧了：装。
    const old = makeProfile('if-needed-old', '0.1.60');
    const oldFake = makeFakePnpm('if-needed-old');
    const done = await installLatestIfNeeded({
      profileNodeModules: old.nodeModules,
      dirs: [oldFake.binDir],
      env: isolatedEnv(oldFake.binDir),
    });
    assert.equal(done.installed, true);
    assert.equal(done.installedVersion, '0.2.0');
    assert.equal(done.check.updateAvailable, true);
  } finally {
    if (previous === undefined) delete process.env.DSHM_NPM_REGISTRY;
    else process.env.DSHM_NPM_REGISTRY = previous;
    await new Promise(resolve => registry.close(resolve));
  }
});

test('外壳那条路：盘上那一代带自装模块时，自动更新走它（不再问市场）', async () => {
  // 外壳的 profile 路径是**导入时**算的，所以环境变量必须在 require 之前设好。
  const profileDir = path.join(TMP, 'shell-profile');
  const nodeModules = path.join(profileDir, 'node_modules');
  const pkgDir = path.join(nodeModules, PLUGIN);
  const marker = path.join(TMP, 'shell-hook-called');
  fs.mkdirSync(path.join(pkgDir, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: PLUGIN, version: '0.1.60' }));
  fs.writeFileSync(path.join(pkgDir, 'lib', 'impl.js'), 'export function apply() {}\n');
  fs.writeFileSync(
    path.join(pkgDir, 'lib', 'update-install.cjs'),
    [
      "'use strict';",
      `const fs = require('node:fs');`,
      `module.exports = { installLatestIfNeeded: async (options) => {`,
      `  fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ force: options.force === true, auto: options.auto === true, packageManager: options.packageManager ?? null, hasAgents: options.agents !== undefined && options.agents !== null }));`,
      `  return { installed: true, skipped: false, beforeVersion: '0.1.60', installedVersion: '0.2.0', failure: null };`,
      `} };`,
      '',
    ].join('\n'),
  );
  process.env.DSH_MOBILE_PROFILE_NODE_MODULES = nodeModules;
  process.env.DSH_HOME = path.join(TMP, 'shell-home');
  const { installIfNeeded } = await import('../lib/shell/updater.js');

  // 给一个一定连不上的「市场」：走通了就证明它根本没问市场。
  const outcome = await installIfNeeded('http://127.0.0.1:1', {
    force: true,
    packageManager: () => ({ command: '/host/pnpm', args: [] }),
    agents: () => ({ list: () => [] }),
  });
  assert.equal(outcome.installed, true);
  assert.equal(outcome.installedVersion, '0.2.0');
  assert.equal(outcome.state, 'succeeded');
  assert.equal(outcome.restartRequired, false, '外壳就地换代，不许照做市场的「要重启」');
  const seen = JSON.parse(fs.readFileSync(marker, 'utf8'));
  assert.equal(seen.force, true, 'force 要透给实现');
  assert.equal(seen.auto, false, '手动那颗按钮不是自动那一档');
  assert.equal(seen.packageManager?.command, '/host/pnpm', '宿主发布的包管理器要透给实现（装的时候必须优先用它）');
  assert.equal(seen.hasAgents, true, 'agents 服务要透给实现（「有对话在跑就别换文件」那道闸要用）');

  // 自动那一轮：force 不带，auto 要透到实现 —— 只有实现认得出这一档，它才会不等对话。
  await installIfNeeded('http://127.0.0.1:1', { auto: true, agents: () => ({ list: () => [] }) });
  const autoSeen = JSON.parse(fs.readFileSync(marker, 'utf8'));
  assert.equal(autoSeen.force, false, '自动那一轮不许借 force');
  assert.equal(autoSeen.auto, true, 'auto 要透给实现');

  // 外壳自己的定时器从 `performUpdate` 进来，中间还有一层编排：`auto` 得一路穿到底。
  const { performUpdate } = await import('../lib/shell/updater.js');
  const updateState = { lastApply: null, appliedAt: null, lastError: null };
  await performUpdate({
    runtime: { status: () => ({ version: '0.1.60', source: 'installed' }), reload: async () => ({ version: '0.2.0' }) },
    base: 'http://127.0.0.1:1',
    hostService: () => null,
    updateState,
    auto: true,
  });
  const autoApply = JSON.parse(fs.readFileSync(marker, 'utf8'));
  assert.equal(autoApply.auto, true, '自动轮询那一轮的 auto 要穿到实现（否则定时器白开）');
  assert.equal(autoApply.force, false);
});

test('宿主发布的包管理器优先：PATH 上那个不许被碰', async () => {
  const profile = makeProfile('host-first', '0.1.60');
  const fake = makeFakePnpm('host-first');
  const marker = makeMarkerPnpm('host-first');
  const result = await installLatest({
    profileNodeModules: profile.nodeModules,
    version: '0.2.0',
    packageManager: hostInvocation(fake.binDir),
    dirs: [marker.binDir],
    env: isolatedEnv(marker.binDir),
  });
  assert.equal(result.installed, true, '宿主那个真的把包装上了');
  assert.equal(result.installedVersion, '0.2.0');
  assert.equal(result.manager, 'host', '要如实说清用的是宿主那个');
  assert.deepEqual(marker.calls(), [], 'PATH 上那个 pnpm 一次都不该被调用');
});

test('宿主那个跑不起来：退回 PATH 上的 pnpm，并如实说用的是哪个', async () => {
  const profile = makeProfile('host-broken', '0.1.60');
  const fake = makeFakePnpm('host-broken');
  const brokenDir = path.join(TMP, 'bin-broken-host');
  fs.mkdirSync(brokenDir, { recursive: true });
  const broken = path.join(brokenDir, 'pnpm');
  fs.writeFileSync(broken, ['#!/bin/sh', 'echo "我用不了" >&2', 'exit 12', ''].join('\n'));
  fs.chmodSync(broken, 0o755);

  const result = await installLatest({
    profileNodeModules: profile.nodeModules,
    version: '0.2.0',
    packageManager: { command: broken, args: [] },
    dirs: [fake.binDir],
    env: isolatedEnv(fake.binDir),
  });
  assert.equal(result.installed, true, '宿主那个坏了要能退回 PATH');
  assert.equal(result.manager, 'path');
});

test('有 agent 在跑：不动盘、如实报 AGENTS_RUNNING、可说「再试」', async () => {
  await withRegistry('0.2.0', async () => {
    const profile = makeProfile('agents-busy', '0.1.60');
    const fake = makeFakePnpm('agents-busy');
    const outcome = await installLatestIfNeeded({
      profileNodeModules: profile.nodeModules,
      dirs: [fake.binDir],
      env: isolatedEnv(fake.binDir),
      agents: { list: () => [{ id: 'session-a', status: 'running' }, { id: 'session-b', status: 'idle' }] },
    });
    assert.equal(outcome.installed, false);
    assert.equal(outcome.failure.code, 'AGENTS_RUNNING');
    assert.equal(outcome.retryable, true, '这是「现在不行」，自动更新下个 tick 该再试');
    assert.deepEqual(outcome.runningAgents, ['session-a'], '只有 status 正好是 running 的算');
    assert.deepEqual(fake.calls(), [], '被挡住时不许动盘');

    // force = 用户明说「我知道，装吧」：跳过这道闸（也跳过发布时长门槛）。
    const forced = await installLatestIfNeeded({
      profileNodeModules: profile.nodeModules,
      force: true,
      dirs: [fake.binDir],
      env: isolatedEnv(fake.binDir),
      agents: { list: () => [{ id: 'session-a', status: 'running' }] },
    });
    assert.equal(forced.installed, true, 'force 要跳过那道闸');
    assert.equal(forced.installedVersion, '0.2.0');

    // auto = 宿主那一轮自动更新：同样跳过这道闸（2026-10-25 用户拍板），2026-10-26 起也
    // 一开始就带发布时长开关（一检测到新版就装）。
    const autoProfile = makeProfile('agents-auto', '0.1.60');
    const autoFake = makeFakePnpm('agents-auto');
    const automatic = await installLatestIfNeeded({
      profileNodeModules: autoProfile.nodeModules,
      auto: true,
      dirs: [autoFake.binDir],
      env: isolatedEnv(autoFake.binDir),
      agents: { list: () => [{ id: 'session-a', status: 'running' }] },
    });
    assert.equal(automatic.installed, true, '自动更新要跳过「有对话在跑」那道闸');
    assert.equal(automatic.installedVersion, '0.2.0');
    // 需求变更：改为只放行本次目标版本，不再全局置 0；自动那一轮同样靠装前预登记。
    assert.doesNotMatch(autoFake.calls()[0], /minimum-release-age/, '自动那一轮也不许全局关冷静期');
  });
});

test('auto 只跳过对话那道闸：已经是最新时照样不动盘', async () => {
  await withRegistry('0.1.60', async () => {
    const profile = makeProfile('auto-current', '0.1.60');
    const fake = makeFakePnpm('auto-current');
    const outcome = await installLatestIfNeeded({
      profileNodeModules: profile.nodeModules,
      auto: true,
      dirs: [fake.binDir],
      env: isolatedEnv(fake.binDir),
      agents: { list: () => [{ id: 'session-a', status: 'running' }] },
    });
    assert.equal(outcome.installed, false);
    assert.equal(outcome.skipped, true);
    assert.equal(outcome.check.updateAvailable, false);
    assert.deepEqual(fake.calls(), [], '已经是最新时不许每一轮把同一个版本重装一遍');
  });
});

test('自动装失败的版本本进程不再每两分钟重装：手动与新版本照常', async () => {
  // 账挂在 globalThis 上，先清掉别的用例留下的痕，免得互相污染。
  const key = Symbol.for('dsh-mobile-plugin.autoFailedVersions');
  delete globalThis[key];
  try {
    await withRegistry('0.2.0', async () => {
      const profile = makeProfile('auto-defer', '0.1.60');
      const fake = makeFakePnpm('auto-defer');
      // 假 pnpm 在 0.2.0 上真失败、写不下版本：这是「真装了、真没装上」。
      const opts = {
        profileNodeModules: profile.nodeModules,
        auto: true,
        dirs: [fake.binDir],
        env: isolatedEnv(fake.binDir, { FAKE_PNPM_MODE: 'fail' }),
      };
      const first = await installLatestIfNeeded(opts);
      assert.equal(first.installed, false);
      assert.equal(first.failure.code, 'INSTALL_FAILED');
      assert.equal(fake.calls().length, 1, '第一拍真跑了包管理器');

      // 第二拍：注册表还是那版，盘上还是旧版（模拟回滚后的现场），自动不再重装。
      const second = await installLatestIfNeeded(opts);
      assert.equal(second.skipped, true);
      assert.equal(second.failure.code, 'AUTO_VERSION_DEFERRED');
      assert.equal(fake.calls().length, 1, '第二拍不许再跑包管理器、不许再占写锁');

      // 手动那一颗按钮（不带 auto）照样能装。
      const manual = await installLatestIfNeeded({
        ...opts,
        auto: false,
        env: isolatedEnv(fake.binDir),
      });
      assert.equal(manual.installed, true, '手动点更新不受这道闸影响');
      assert.equal(fake.calls().length, 2);
    });

    // 下一版发布：key 变了，自动照常装。
    await withRegistry('0.3.0', async () => {
      const profile = makeProfile('auto-new-version', '0.1.60');
      const fake = makeFakePnpm('auto-new-version');
      const outcome = await installLatestIfNeeded({
        profileNodeModules: profile.nodeModules,
        auto: true,
        dirs: [fake.binDir],
        env: isolatedEnv(fake.binDir, { FAKE_PNPM_VERSION: '0.3.0' }),
      });
      assert.equal(outcome.installed, true, '新版本不该被旧版本的失败记录挡住');
      assert.equal(outcome.installedVersion, '0.3.0');
    });
  } finally {
    delete globalThis[key];
  }
});

test('旧代留在进程上的 Set 不会卡死自动更新', async () => {
  // 0.5.181 及更早把失败账记成 Set；热更到新代后进程上留着的还是那个 Set。
  const key = Symbol.for('dsh-mobile-plugin.autoFailedVersions');
  delete globalThis[key];
  try {
    await withRegistry('0.2.0', async () => {
      const profile = makeProfile('legacy-set', '0.1.60');
      const fake = makeFakePnpm('legacy-set');
      globalThis[key] = new Set([`${profile.nodeModules}\n0.2.0`]);
      const outcome = await installLatestIfNeeded({
        profileNodeModules: profile.nodeModules,
        auto: true,
        dirs: [fake.binDir],
        env: isolatedEnv(fake.binDir),
      });
      assert.equal(outcome.installed, true, '旧 Set 不该把自动更新打成 TypeError');
      assert.equal(outcome.installedVersion, '0.2.0');
      assert.ok(globalThis[key] instanceof Map, '旧账要被换成新账本');
    });
  } finally {
    delete globalThis[key];
  }
});

test('自动装失败改为退避：窗口内让路、到点再试、连续 6 次才停手', () => {
  const key = Symbol.for('dsh-mobile-plugin.autoFailedVersions');
  delete globalThis[key];
  try {
    const nm = '/tmp/profile/backoff-nm';
    const t0 = 1_000_000_000;
    assert.equal(AUTO_RETRY_BASE_MS, 30 * 60 * 1000);
    assert.equal(AUTO_RETRY_MAX_MS, 6 * 60 * 60 * 1000);
    assert.equal(AUTO_RETRY_MAX_ATTEMPTS, 6);
    assert.equal(autoDeferral(nm, '0.2.0', t0), null, '没失败过：直接放行');

    const delays = [];
    let now = t0;
    for (let i = 1; i <= AUTO_RETRY_MAX_ATTEMPTS; i += 1) {
      recordAutoFailure(nm, '0.2.0', now);
      const entry = globalThis[key].get(`${nm}\n0.2.0`);
      assert.equal(entry.attempts, i);
      delays.push(entry.nextRetryAt - now);
      const within = autoDeferral(nm, '0.2.0', entry.nextRetryAt - 1);
      if (i < AUTO_RETRY_MAX_ATTEMPTS) {
        assert.ok(within && within.attempts === i && within.exhausted === false, `第 ${i} 次失败：窗口内要让路`);
      } else {
        assert.ok(within && within.exhausted === true, '第 6 次失败后不再等窗口，直接停手');
      }
      const at = autoDeferral(nm, '0.2.0', entry.nextRetryAt);
      if (i < AUTO_RETRY_MAX_ATTEMPTS) assert.equal(at, null, `第 ${i} 次失败：到点要放行再试`);
      else assert.equal(at.exhausted, true, '连续 6 次失败才停手等下一版');
      now = entry.nextRetryAt;
    }
    assert.deepEqual(delays, [30 * 60e3, 60 * 60e3, 120 * 60e3, 240 * 60e3, 360 * 60e3, 360 * 60e3]);
    assert.equal(autoDeferral(nm, '0.3.0', now), null, '新版本 key 不同，不被旧失败挡住');
    clearAutoFailure(nm, '0.2.0');
    assert.equal(autoDeferral(nm, '0.2.0', now), null, '销账后重新从第 1 次算');
  } finally {
    delete globalThis[key];
  }
});

test('tarball 404 恢复后自动重试能装上：不再永久卡在旧版', async () => {
  const key = Symbol.for('dsh-mobile-plugin.autoFailedVersions');
  delete globalThis[key];
  try {
    await withRegistry('0.2.0', async () => {
      const profile = makeProfile('auto-backoff-recover', '0.1.60');
      const fake = makeFakePnpm('auto-backoff-recover');
      const opts = {
        profileNodeModules: profile.nodeModules,
        auto: true,
        dirs: [fake.binDir],
        env: isolatedEnv(fake.binDir, { FAKE_PNPM_MODE: 'fail' }),
      };
      const first = await installLatestIfNeeded(opts);
      assert.equal(first.installed, false);
      assert.equal(first.failure.code, 'INSTALL_FAILED');
      assert.equal(fake.calls().length, 1);
      assert.equal(globalThis[key].get(`${profile.nodeModules}\n0.2.0`)?.attempts, 1);

      // 窗口内就算 tarball 已恢复（假 pnpm 改成 ok）也不动盘，避免每两分钟重装回滚抢写锁。
      const within = await installLatestIfNeeded({ ...opts, env: isolatedEnv(fake.binDir) });
      assert.equal(within.skipped, true);
      assert.equal(within.failure.code, 'AUTO_VERSION_DEFERRED');
      assert.match(within.failure.message, /退避到/);
      assert.equal(fake.calls().length, 1, '窗口内不许再跑包管理器');

      // 把退避时刻拨到过去 = 时间到了；tarball 此时已恢复，应自动装上。
      globalThis[key].get(`${profile.nodeModules}\n0.2.0`).nextRetryAt = Date.now() - 1;
      const recovered = await installLatestIfNeeded({ ...opts, env: isolatedEnv(fake.binDir) });
      assert.equal(recovered.installed, true, 'tarball 恢复后到点要能装上，不再永久卡旧版');
      assert.equal(recovered.installedVersion, '0.2.0');
      assert.equal(fake.calls().length, 2);
      assert.equal(globalThis[key].has(`${profile.nodeModules}\n0.2.0`), false, '装成要销账');
    });
  } finally {
    delete globalThis[key];
  }
});

test('等锁让路不算失败：松开锁后照常再试', async () => {
  const key = Symbol.for('dsh-mobile-plugin.autoFailedVersions');
  delete globalThis[key];
  try {
    await withRegistry('0.2.0', async () => {
      const profile = makeProfile('auto-retryable', '0.1.60');
      const fake = makeFakePnpm('auto-retryable');
      fs.writeFileSync(path.join(profile.profileDir, 'package.json.lock'), '1\n');
      const busy = await installLatestIfNeeded({
        profileNodeModules: profile.nodeModules,
        auto: true,
        dirs: [fake.binDir],
        env: isolatedEnv(fake.binDir),
        lockWaitMs: 120,
      });
      assert.equal(busy.skipped, true);
      assert.equal(busy.retryable, true);
      assert.equal(busy.failure, null);
      assert.deepEqual(fake.calls(), [], '抢不到锁时一次都不许跑');

      fs.rmSync(path.join(profile.profileDir, 'package.json.lock'));
      const next = await installLatestIfNeeded({
        profileNodeModules: profile.nodeModules,
        auto: true,
        dirs: [fake.binDir],
        env: isolatedEnv(fake.binDir),
      });
      assert.equal(next.installed, true, '「现在不行」不能记成这版坏了，松开锁就该装上');
    });
  } finally {
    delete globalThis[key];
  }
});

test('变异证明：去掉失败记账，自动就会每两分钟重装', async () => {
  const vm = require('node:vm');
  const { createRequire } = require('node:module');
  const file = require.resolve('../lib/update-install.cjs');
  const source = fs.readFileSync(file, 'utf8');
  const marker = 'recordAutoFailure(profileNodeModules, check.latestVersion, now)';
  assert.ok(source.includes(marker), '变异锚点要存在');
  const mod = { exports: {} };
  vm.runInNewContext(source.replace(marker, 'void 0'), {
    module: mod, exports: mod.exports, require: createRequire(file),
    process, URL, Buffer, setTimeout, clearTimeout,
  });
  const mutant = mod.exports.installLatestIfNeeded;
  await withRegistry('0.2.0', async () => {
    const profile = makeProfile('mutant-defer', '0.1.60');
    const fake = makeFakePnpm('mutant-defer');
    const opts = {
      profileNodeModules: profile.nodeModules,
      auto: true,
      dirs: [fake.binDir],
      env: isolatedEnv(fake.binDir, { FAKE_PNPM_MODE: 'fail' }),
    };
    await mutant(opts); // 失败但没记账
    const second = await mutant(opts);
    assert.equal(second.skipped, false, '注掉记账后第二拍不该跳过');
    assert.equal(fake.calls().length, 2, '注掉记账后第二拍会再跑包管理器');
  });
});

test('更新日志：按天落盘、记下失败原因、轮转清旧文件、读取按天合并', () => {
  const home = path.join(TMP, 'update-log-home');
  const env = { DSH_HOME: home };
  const now = Date.UTC(2026, 10, 27, 12, 0, 0); // 2026-11-27
  const dir = path.join(home, 'logs');
  fs.mkdirSync(dir, { recursive: true });
  // 两个旧文件（一个早于保留期、一个刚好在保留期内）和一个同天文件。
  fs.writeFileSync(path.join(dir, 'mobile-plugin-update-2026-11-19.log'), 'old\n');
  fs.writeFileSync(path.join(dir, 'mobile-plugin-update-2026-11-20.log'), 'kept-old\n');
  fs.writeFileSync(path.join(dir, 'unrelated.log'), 'not ours\n');

  appendUpdateLog({ phase: 'install-started', version: '0.5.129', command: 'pnpm add dsh-mobile-plugin@0.5.129' }, { env, now });
  appendUpdateLog({ phase: 'result', version: '0.5.129', failure: 'INSTALL_INCOMPLETE', reason: '安装 0.5.129 不完整：ENOENT tailcat' }, { env, now });

  const today = fs.readFileSync(path.join(dir, 'mobile-plugin-update-2026-11-27.log'), 'utf8');
  assert.match(today, /phase=install-started/);
  assert.match(today, /version=0\.5\.129/);
  assert.match(today, /failure=INSTALL_INCOMPLETE/);
  assert.match(today, /ENOENT tailcat/, '失败原因的原文要在日志里');
  assert.equal(fs.existsSync(path.join(dir, 'mobile-plugin-update-2026-11-19.log')), false, '超出保留期的旧日志要清掉');
  assert.equal(fs.readFileSync(path.join(dir, 'mobile-plugin-update-2026-11-20.log'), 'utf8'), 'kept-old\n', '保留期内的旧日志不动');
  assert.equal(fs.readFileSync(path.join(dir, 'unrelated.log'), 'utf8'), 'not ours\n', '不碰别人的日志文件');
  assert.equal(UPDATE_LOG_KEEP_DAYS, 7);

  const merged = readUpdateLog({ env, now });
  assert.match(merged, /kept-old/, '保留期内的旧日志也要读出来');
  assert.match(merged, /ENOENT tailcat/, '今天的失败原因也要读出来');
  assert.ok(merged.indexOf('kept-old') < merged.indexOf('ENOENT tailcat'), '按天从旧到新拼');
  assert.ok(!merged.split('\n').includes('old'), '超期的那份不读（它只有一行 old）');
});

test('变异证明：不写日志就读不到失败原因', () => {
  const home = path.join(TMP, 'update-log-mutant');
  const env = { DSH_HOME: home };
  const now = Date.UTC(2026, 10, 27, 12, 0, 0);
  assert.equal(readUpdateLog({ env, now }), '', '没写过时是空的');
  // 注掉追加后，读到的仍是空 —— 这条证明「有内容」完全来自 appendUpdateLog 那一步。
  const vm = require('node:vm');
  const { createRequire } = require('node:module');
  const file = require.resolve('../lib/update-install.cjs');
  const source = fs.readFileSync(file, 'utf8');
  const marker = 'fs.appendFileSync(file, `${new Date(now).toISOString()} ${fields}\\n`);';
  assert.ok(source.includes(marker), '变异锚点要存在');
  const mod = { exports: {} };
  vm.runInNewContext(source.replace(marker, 'void 0'), {
    module: mod, exports: mod.exports, require: createRequire(file),
    process, URL, Buffer, setTimeout, clearTimeout, Symbol, Date, String, Object,
  });
  mod.exports.appendUpdateLog({ phase: 'result', reason: 'should-not-appear' }, { env, now });
  assert.equal(mod.exports.readUpdateLog({ env, now }).includes('should-not-appear'), false, '注掉写入后读不到');
});

test('agents 判据：读不到 / 抛错 / 形状不对一律当「没人跑」，不许把更新锁死', () => {
  assert.deepEqual(runningAgentIds(null), []);
  assert.deepEqual(runningAgentIds({ list: () => { throw new Error('半拆的注册表'); } }), []);
  assert.deepEqual(runningAgentIds({ list: () => 'nope' }), []);
  assert.deepEqual(runningAgentIds({}), []);
  assert.deepEqual(runningAgentIds({ list: () => [null, 'x', { status: 'running' }, { id: 'a', status: 'running' }, { id: 'a', status: 'running' }] }), ['agent', 'a']);
});

test('宿主发布的调用方式形状不对就整个丢掉（半份调用等于仍然跑不起来的工具）', () => {
  assert.equal(normalizeInvocation(null), null);
  assert.equal(normalizeInvocation('pnpm'), null);
  assert.equal(normalizeInvocation({}), null);
  assert.equal(normalizeInvocation({ command: '  ', args: [] }), null);
  assert.equal(normalizeInvocation({ command: 'node', args: 'x' }), null);
  assert.equal(normalizeInvocation({ command: 'node', args: [1] }), null);
  const ok = normalizeInvocation({ command: ' node ', args: ['pnpm.cjs'], env: { A: '1', B: 2 } });
  assert.deepEqual(ok, { command: 'node', args: ['pnpm.cjs'], env: { A: '1' } }, 'env 只收字符串值');
});

test('别的失败不许乱重试（网络 / 权限 / 盘满重试一次只是把同一条错误再说一遍）', async () => {
  const profile = makeProfile('no-blind-retry', '0.1.60');
  const fake = makeFakePnpm('no-blind-retry');
  const result = await installLatest({
    profileNodeModules: profile.nodeModules,
    version: '0.2.0',
    dirs: [fake.binDir],
    env: isolatedEnv(fake.binDir, { FAKE_PNPM_MODE: 'fail' }),
  });
  assert.equal(result.installed, false);
  assert.equal(result.failure.code, 'INSTALL_FAILED');
  assert.equal(result.healed, null);
  assert.equal(fake.calls().length, 1, '只该跑一次');
});

test('装成功就把这一版登记进排除清单：不留一条未满期的记录把别的安装挡住', async () => {
  const profile = makeProfile('register', '0.1.60');
  fs.writeFileSync(path.join(profile.profileDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\nminimumReleaseAge: 1440\nminimumReleaseAgeExclude:\n  - dsh-mobile-plugin@0.1.60\n');
  const fake = makeFakePnpm('register');
  const result = await installLatest({
    profileNodeModules: profile.nodeModules,
    version: '0.2.0',
    dirs: [fake.binDir],
    env: isolatedEnv(fake.binDir),
  });
  assert.equal(result.installed, true);
  assert.equal(result.releaseAgeRecorded, true);
  const yaml = fs.readFileSync(path.join(profile.profileDir, 'pnpm-workspace.yaml'), 'utf8');
  assert.match(yaml, /^\s+- dsh-mobile-plugin@0\.1\.60 \|\| 0\.2\.0$/m, '并进已有的那一行，不新开一行（pnpm 只读第一条）');
  assert.equal((yaml.match(/dsh-mobile-plugin/g) || []).length, 1);
});

test('排除清单：没有这个键就补一段，看不懂的 flow 写法不碰', async () => {
  const profile = makeProfile('register-new', '0.1.60');
  fs.writeFileSync(path.join(profile.profileDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\n');
  const fake = makeFakePnpm('register-new');
  const first = await installLatest({ profileNodeModules: profile.nodeModules, version: '0.2.0', dirs: [fake.binDir], env: isolatedEnv(fake.binDir) });
  assert.equal(first.releaseAgeRecorded, true);
  const yaml = fs.readFileSync(path.join(profile.profileDir, 'pnpm-workspace.yaml'), 'utf8');
  assert.match(yaml, /^minimumReleaseAgeExclude:\n  - dsh-mobile-plugin@0\.2\.0$/m);

  // 已经登记过同一版：不再重复追加。
  const again = await installLatest({ profileNodeModules: profile.nodeModules, version: '0.2.0', dirs: [fake.binDir], env: isolatedEnv(fake.binDir) });
  assert.equal(again.installed, false, '版本没变不算装上');
});

test('装成功后，插件声明的可选依赖按声明版本登记（所有平台都要写，不只是本机装上的那份）', async () => {
  const profile = makeProfile('register-optdep', '0.1.60');
  // 这个平台装上的那份可选依赖的目录（假包管理器在空 PATH 下没有 mkdir，先建好；另一个平台包故意不建，模拟被 os/cpu 跳过）。
  fs.mkdirSync(path.join(profile.nodeModules, 'dsh-mobile-tailcat-linux-x64'), { recursive: true });
  fs.writeFileSync(path.join(profile.profileDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\nminimumReleaseAge: 1440\nminimumReleaseAgeExclude:\n  - dsh-mobile-plugin@0.1.60\n');
  const fake = makeFakePnpm('register-optdep');
  const result = await installLatest({
    profileNodeModules: profile.nodeModules,
    version: '0.2.0',
    dirs: [fake.binDir],
    env: isolatedEnv(fake.binDir, { FAKE_PNPM_MODE: 'okopt' }),
  });
  assert.equal(result.installed, true);
  assert.equal(result.releaseAgeRecorded, true);
  const yaml = fs.readFileSync(path.join(profile.profileDir, 'pnpm-workspace.yaml'), 'utf8');
  assert.match(yaml, /dsh-mobile-plugin@0\.1\.60 \|\| 0\.2\.0/, '插件本体并进原行、不新开一行');
  assert.match(yaml, /dsh-mobile-tailcat-linux-x64@1\.0\.0/, '本机装上的可选依赖要登记');
  // 断言的期望值按 issue #21 改：pnpm 校验整份 lockfile，没装到盘上的平台变体照样参与校验，
  // 所以必须按声明把另一个平台也登记，否则它会把整个 profile 的插件安装挡在冷却窗口外。
  assert.match(yaml, /dsh-mobile-tailcat-win32-x64@1\.0\.0/, '没装到盘上的平台变体也要按声明版本登记');
  assert.equal((yaml.match(/dsh-mobile-tailcat-linux-x64/g) || []).length, 1, '同一个包只登记一次');
  assert.equal((yaml.match(/dsh-mobile-tailcat-win32-x64/g) || []).length, 1, '同一个包只登记一次');
});

test('需求变更：自更新只放行本次目标版本，不再全局置 0，别的插件 latest 依赖不被刷新', async () => {
  const profile = makeProfile('age-policy', '0.1.60');
  const optionalDependencies = {
    'dsh-mobile-tailcat-linux-x64': '1.0.1',
    'dsh-mobile-tailcat-win32-x64': '1.0.1',
  };
  fs.writeFileSync(path.join(profile.profileDir, 'package.json'), JSON.stringify({
    name: 'p', private: true,
    dependencies: { [PLUGIN]: '^0.1.60', 'other-plugin': 'latest' },
  }));
  fs.writeFileSync(
    path.join(profile.profileDir, 'pnpm-workspace.yaml'),
    'packages:\n  - .\nminimumReleaseAge: 1440\nminimumReleaseAgeExclude:\n  - other-plugin@1.2.3\n  - dsh-mobile-plugin@0.1.60\n',
  );
  fs.writeFileSync(path.join(profile.profileDir, 'pnpm-lock.yaml'), 'other-plugin@1.2.3\n');
  const fake = makeAgePolicyPnpm('update', optionalDependencies);
  const env = isolatedEnv(fake.binDir, { FAKE_PNPM_MODE: 'age-policy' });
  const result = await installLatest({
    profileNodeModules: profile.nodeModules,
    version: '0.2.0',
    manifest: { name: PLUGIN, version: '0.2.0', optionalDependencies },
    dirs: [fake.binDir],
    env,
  });
  assert.equal(result.installed, true, '目标精确版本与目标清单声明的可选依赖装前已进排除清单');
  assert.equal(result.failure, null);
  const yaml = fs.readFileSync(path.join(profile.profileDir, 'pnpm-workspace.yaml'), 'utf8');
  assert.match(yaml, /^  - dsh-mobile-plugin@0\.1\.60 \|\| 0\.2\.0$/m, '目标精确版本并进原行');
  for (const [dep, ver] of Object.entries(optionalDependencies)) {
    assert.match(yaml, new RegExp(`^  - ${dep}@${ver}$`, 'm'), `${dep} 按目标清单版本预登记`);
  }
  assert.match(yaml, /^  - other-plugin@1\.2\.3$/m, '别人的排除条目保持原样');
  assert.equal(/other-plugin@9\.9\.9/.test(yaml), false, '无关条目不被刷新进排除清单');
  assert.equal(fs.readFileSync(path.join(profile.profileDir, 'pnpm-lock.yaml'), 'utf8').trim(), 'other-plugin@1.2.3');

  // 随后普通 add / remove：不带全局 0、profile 自己的冷静期继续生效、锁文件里其它 latest 依赖没被刷新。
  for (const args of [['add', 'some-other-plugin@1.0.0'], ['remove', 'some-other-plugin']]) {
    const follow = await runCommand(path.join(fake.binDir, 'pnpm'), args, { cwd: profile.profileDir, env, timeoutMs: 20000 });
    assert.equal(follow.ok, true, `普通 ${args[0]} 不该被冷静期挡住：${follow.output}`);
  }
  assert.doesNotMatch(result.command, /minimum-release-age/, '需求变更：改为只放行本次目标版本，不再全局置 0');
  assert.equal(fake.calls().some(line => /minimum-release-age/.test(line)), false, '自更新与普通装卸都不带全局 0');
  assert.equal(fs.readFileSync(path.join(profile.profileDir, 'pnpm-lock.yaml'), 'utf8').trim(), 'other-plugin@1.2.3', '无关 latest 依赖没被刷新');
  assert.equal(fs.readFileSync(path.join(profile.profileDir, 'pnpm-workspace.yaml'), 'utf8'), yaml, '普通装卸不往排除清单里补无关条目');
});

test('需求变更：查更新带出目标清单，自更新按清单预登记目标与平台包版本', async () => {
  const profile = makeProfile('age-policy-check', '0.1.60');
  const optionalDependencies = {
    'dsh-mobile-tailcat-linux-x64': '1.0.2',
    'dsh-mobile-tailcat-win32-x64': '1.0.2',
  };
  fs.writeFileSync(
    path.join(profile.profileDir, 'pnpm-workspace.yaml'),
    'packages:\n  - .\nminimumReleaseAge: 1440\nminimumReleaseAgeExclude:\n  - dsh-mobile-plugin@0.1.60\n',
  );
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      name: PLUGIN,
      version: '0.2.0',
      dist: { tarball: 'https://registry.npmjs.org/dsh-mobile-plugin/-/dsh-mobile-plugin-0.2.0.tgz' },
      optionalDependencies,
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const previous = process.env.DSHM_NPM_REGISTRY;
  process.env.DSHM_NPM_REGISTRY = `http://127.0.0.1:${server.address().port}`;
  try {
    const fake = makeAgePolicyPnpm('check', optionalDependencies);
    const result = await installLatestIfNeeded({
      profileNodeModules: profile.nodeModules,
      auto: true,
      dirs: [fake.binDir],
      env: isolatedEnv(fake.binDir, { FAKE_PNPM_MODE: 'age-policy' }),
      agents: { list: () => [{ id: 'session-a', status: 'running' }] },
    });
    assert.equal(result.installed, true);
    assert.equal(result.check.manifest.version, '0.2.0');
    assert.doesNotMatch(result.command, /minimum-release-age/, '需求变更：改为只放行本次目标版本，不再全局置 0');
    const yaml = fs.readFileSync(path.join(profile.profileDir, 'pnpm-workspace.yaml'), 'utf8');
    assert.match(yaml, /^  - dsh-mobile-plugin@0\.1\.60 \|\| 0\.2\.0$/m);
    for (const [dep, ver] of Object.entries(optionalDependencies)) {
      assert.match(yaml, new RegExp(`^  - ${dep}@${ver}$`, 'm'), `${dep} 按查到的目标清单预登记`);
    }
  } finally {
    if (previous === undefined) delete process.env.DSHM_NPM_REGISTRY;
    else process.env.DSHM_NPM_REGISTRY = previous;
    await new Promise(resolve => server.close(resolve));
  }
});

test('排除清单：已有条目被折成两行，也要合回一行再并进新版本', async () => {
  const profile = makeProfile('register-wrapped', '0.1.60');
  // pnpm 重写这份文件时会折行：前半行正好断在 `||`，后半段缩进更深、不以 `-` 开头。
  fs.writeFileSync(
    path.join(profile.profileDir, 'pnpm-workspace.yaml'),
    'packages:\n  - .\nminimumReleaseAge: 1440\nminimumReleaseAgeExclude:\n'
      + '  - dsh-mobile-plugin@0.1.60 ||\n'
      + '    dsh-mobile-plugin@0.1.61\n'
      + '  - dsh-mobile-tailcat-linux-x64@1.0.0\n',
  );
  const fake = makeFakePnpm('register-wrapped');
  const result = await installLatest({
    profileNodeModules: profile.nodeModules,
    version: '0.2.0',
    dirs: [fake.binDir],
    env: isolatedEnv(fake.binDir),
  });
  assert.equal(result.installed, true);
  assert.equal(result.releaseAgeRecorded, true);
  const yaml = fs.readFileSync(path.join(profile.profileDir, 'pnpm-workspace.yaml'), 'utf8');
  assert.match(
    yaml,
    /^  - dsh-mobile-plugin@0\.1\.60 \|\| dsh-mobile-plugin@0\.1\.61 \|\| 0\.2\.0$/m,
    '折开的两半要合成一行，新版本接在整条规则后面',
  );
  assert.equal((yaml.match(/dsh-mobile-plugin@/g) || []).length, 2, '这一条不许被拆成两行');
  assert.equal(/\|\|\s*\|\|/.test(yaml), false, '不许拼出空段（pnpm 会报 Invalid versions union）');
  assert.match(yaml, /^  - dsh-mobile-tailcat-linux-x64@1\.0\.0$/m, '别的条目保持原样');
});

test('排除清单：别的包的条目折着行，新条目也要落在整块之后', async () => {
  const profile = makeProfile('register-wrapped-append', '0.1.60');
  fs.writeFileSync(
    path.join(profile.profileDir, 'pnpm-workspace.yaml'),
    'packages:\n  - .\nminimumReleaseAge: 1440\nminimumReleaseAgeExclude:\n'
      + '  - some-other-pkg@1.0.0 ||\n'
      + '    some-other-pkg@1.0.1\n'
      + '  - dsh-mobile-tailcat-linux-x64@1.0.0\n',
  );
  const fake = makeFakePnpm('register-wrapped-append');
  const result = await installLatest({
    profileNodeModules: profile.nodeModules,
    version: '0.2.0',
    dirs: [fake.binDir],
    env: isolatedEnv(fake.binDir),
  });
  assert.equal(result.installed, true);
  assert.equal(result.releaseAgeRecorded, true);
  const yaml = fs.readFileSync(path.join(profile.profileDir, 'pnpm-workspace.yaml'), 'utf8');
  assert.match(yaml, /^  - some-other-pkg@1\.0\.0 \|\|\n    some-other-pkg@1\.0\.1$/m, '别人那条折行不动');
  assert.match(yaml, /^  - dsh-mobile-tailcat-linux-x64@1\.0\.0\n  - dsh-mobile-plugin@0\.2\.0$/m, '新条目接在整块最后一条之后');
  assert.equal(/^    dsh-mobile-plugin@/m.test(yaml), false, '新条目不许变成别人条目的续行');
});

test('宿主 pnpm 说依赖树是旧版建的：重建一次再重试', async () => {
  const profile = makeProfile('heal-rebuild', '0.1.60');
  const binDir = path.join(TMP, 'bin-heal-rebuild');
  fs.mkdirSync(binDir, { recursive: true });
  const log = path.join(binDir, 'calls.log');
  const file = path.join(binDir, 'pnpm');
  fs.writeFileSync(file, [
    '#!/bin/sh',
    `echo "$@" >> "${log}"`,
    'if [ "$1" = "--version" ]; then echo "11.28.5"; exit 0; fi',
    'if [ "$1" = "install" ]; then exit 0; fi',
    'if [ -f .rebuilt ]; then',
    `  mkdir -p node_modules/${PLUGIN}`,
    `  printf '{"name":"${PLUGIN}","version":"0.2.0"}\\n' > node_modules/${PLUGIN}/package.json`,
    '  exit 0',
    'fi',
    ': > .rebuilt',
    'echo "[ERR_PNPM_PUBLIC_HOIST_PATTERN_DIFF] The modules directory was created by a different pnpm major" >&2',
    'exit 1',
    '',
  ].join('\n'));
  fs.chmodSync(file, 0o755);
  const result = await installLatest({ profileNodeModules: profile.nodeModules, version: '0.2.0', dirs: [binDir], env: isolatedEnv(binDir) });
  assert.equal(result.installed, true);
  assert.equal(result.healed, 'rebuild');
  assert.ok(fs.readFileSync(log, 'utf8').split('\n').some(line => /^install --no-frozen-lockfile/.test(line)), '重建那条命令要真的跑过');
});

test('宿主 pnpm 的 store 对不上：把记录里的那个写回 storeDir 再重试', async () => {
  const profile = makeProfile('heal-store', '0.1.60');
  fs.writeFileSync(path.join(profile.profileDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\n');
  const storeDir = path.join(TMP, 'store-heal');
  fs.mkdirSync(storeDir, { recursive: true });
  const binDir = path.join(TMP, 'bin-heal-store');
  fs.mkdirSync(binDir, { recursive: true });
  const file = path.join(binDir, 'pnpm');
  fs.writeFileSync(file, [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "11.28.5"; exit 0; fi',
    'need=1',
    'while IFS= read -r line; do case "$line" in storeDir:*) need=0 ;; esac; done < pnpm-workspace.yaml',
    'if [ "$need" = "0" ]; then',
    `  mkdir -p node_modules/${PLUGIN}`,
    `  printf '{"name":"${PLUGIN}","version":"0.2.0"}\\n' > node_modules/${PLUGIN}/package.json`,
    '  exit 0',
    'fi',
    `echo "[ERR_PNPM_UNEXPECTED_STORE] The dependencies at \\"${profile.nodeModules}\\" are currently linked from the store at \\"${storeDir}\\", but pnpm wants to use the store at \\"/nowhere\\"." >&2`,
    'exit 1',
    '',
  ].join('\n'));
  fs.chmodSync(file, 0o755);
  const result = await installLatest({ profileNodeModules: profile.nodeModules, version: '0.2.0', dirs: [binDir], env: isolatedEnv(binDir) });
  assert.equal(result.installed, true);
  assert.equal(result.healed, 'store');
  assert.match(fs.readFileSync(path.join(profile.profileDir, 'pnpm-workspace.yaml'), 'utf8'), new RegExp(`^storeDir: ${storeDir}$`, 'm'));
});

test('顺序：已经是最新时，哪怕有 agent 在跑也要如实答「没东西可装」', async () => {
  await withRegistry('0.1.60', async () => {
    const profile = makeProfile('order', '0.1.60');
    const fake = makeFakePnpm('order');
    const outcome = await installLatestIfNeeded({
      profileNodeModules: profile.nodeModules,
      dirs: [fake.binDir],
      env: isolatedEnv(fake.binDir),
      agents: { list: () => [{ id: 'session-a', status: 'running' }] },
    });
    assert.equal(outcome.skipped, true, '真正的答案是「已经是最新」，不是「有对话在跑」');
    assert.equal(outcome.failure, null);
    assert.deepEqual(fake.calls(), []);
  });
});

test('注册表：问本机 pnpm 自己用的是哪个，一轮只问一次', async () => {
  const profile = makeProfile('registry', '0.1.60');
  const binDir = path.join(TMP, 'bin-registry');
  fs.mkdirSync(binDir, { recursive: true });
  const log = path.join(binDir, 'calls.log');
  const file = path.join(binDir, 'pnpm');
  fs.writeFileSync(file, [
    '#!/bin/sh',
    `echo "$@" >> "${log}"`,
    'if [ "$1" = "--version" ]; then echo "11.28.5"; exit 0; fi',
    'if [ "$1" = "config" ]; then echo "https://registry.npmmirror.com/"; exit 0; fi',
    'exit 0',
    '',
  ].join('\n'));
  fs.chmodSync(file, 0o755);
  const cache = new Map();
  const first = await profileRegistry({ profileNodeModules: profile.nodeModules, dirs: [binDir], env: isolatedEnv(binDir), cache });
  assert.equal(first, 'https://registry.npmmirror.com', '末尾斜杠要削掉');
  const second = await profileRegistry({ profileNodeModules: profile.nodeModules, dirs: [binDir], env: isolatedEnv(binDir), cache });
  assert.equal(second, first);
  assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).length, 1, '缓存期内不许每轮都起一个进程');
});

test('查更新走本机 pnpm 的源：镜像有这一版就查得到（官方源根本没问）', async () => {
  const registryVersion = '0.3.0';
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ name: PLUGIN, version: registryVersion }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const profile = makeProfile('registry-check', '0.2.0');
  const binDir = path.join(TMP, 'bin-registry-check');
  fs.mkdirSync(binDir, { recursive: true });
  const file = path.join(binDir, 'pnpm');
  fs.writeFileSync(file, [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "11.28.5"; exit 0; fi',
    'if [ "$1" = "config" ]; then echo "$FAKE_REGISTRY"; exit 0; fi',
    `if [ "$1" = "add" ]; then mkdir -p node_modules/${PLUGIN}; printf '{"name":"${PLUGIN}","version":"0.3.0"}\\n' > node_modules/${PLUGIN}/package.json; exit 0; fi`,
    'exit 0',
    '',
  ].join('\n'));
  fs.chmodSync(file, 0o755);
  try {
    const outcome = await installLatestIfNeeded({
      profileNodeModules: profile.nodeModules,
      dirs: [binDir],
      env: isolatedEnv(binDir, { FAKE_REGISTRY: base }),
      registryCache: new Map(),
    });
    assert.equal(outcome.check.latestVersion, registryVersion, '镜像源上那一版要看得到');
    assert.equal(outcome.installed, true);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

/**
 * 假的子进程：只够 `runCommand` 用 —— 吐出 stdout 之后按给定退出码关掉。
 *
 * Windows 那半边**没法在这台机器上真跑**（这里没有 Windows），所以测的是「交给谁跑、
 * 命令行长什么样」：真 spawn 一个 `.cmd` 的结果只有一个，就是 `EINVAL`。
 */
function fakeChild({ code = 0, stdout = '' } = {}) {
  const child = new EventEmitter();
  child.pid = 4321;
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  setImmediate(() => {
    if (stdout) child.stdout.emit('data', stdout);
    child.emit('close', code);
  });
  return child;
}

test('Windows：包管理器是 .cmd，得让 cmd 去跑它（直接 spawn 必 EINVAL）', () => {
  const invocation = cmdInvocation('C:\\Program Files\\nodejs\\pnpm.cmd', ['add', `${PLUGIN}@0.5.11`], {
    env: { ComSpec: 'C:\\Windows\\system32\\cmd.exe' },
  });
  assert.equal(invocation.command, 'C:\\Windows\\system32\\cmd.exe');
  assert.deepEqual(invocation.args.slice(0, 3), ['/d', '/s', '/c']);
  // 每个参数各自一层引号、整行外面再套一层给 /s /c 剥：带空格的路径才认得出，
  // 参数也不会被 cmd 再拆一次。多空一层或少空一层，pnpm 就收到半截参数。
  assert.equal(invocation.args[3], '""C:\\Program Files\\nodejs\\pnpm.cmd" "add" "dsh-mobile-plugin@0.5.11""');
  assert.equal(invocation.options.windowsVerbatimArguments, true);
  // 读不到 ComSpec 也得拼得出来；参数里的引号要成对翻倍，不许漏出去。
  assert.equal(cmdInvocation('pnpm.cmd', [], { env: {} }).command, 'cmd.exe');
  assert.equal(cmdInvocation('pnpm.cmd', ['a"b'], { env: {} }).args[3], '""pnpm.cmd" "a""b""');
});

test('装的时候走哪条路：Windows 的 .cmd 包一层 cmd，别的照旧直接起', async () => {
  const seen = [];
  const fakeSpawn = (command, args, options) => {
    seen.push({ command, args, options });
    return fakeChild({ stdout: 'ok\n' });
  };

  const win = await runCommand('C:\\Users\\me\\AppData\\Local\\pnpm\\pnpm.cmd', ['add', 'x'], {
    platform: 'win32',
    env: {},
    spawnImpl: fakeSpawn,
  });
  assert.equal(win.ok, true);
  assert.equal(win.output, 'ok\n', 'stdout 照样收得回来');
  assert.match(seen[0].command, /cmd(\.exe)?$/i);
  assert.match(seen[0].args[3], /pnpm\.cmd/);
  assert.equal(seen[0].options.windowsVerbatimArguments, true);
  assert.equal(seen[0].options.windowsHide, true, '别弹出黑框');

  // 已经是 .exe：不许再套一层，cmd 会把参数重新解释一遍。
  await runCommand('C:\\tools\\pnpm.exe', ['--version'], { platform: 'win32', env: {}, spawnImpl: fakeSpawn });
  assert.equal(seen[1].command, 'C:\\tools\\pnpm.exe');
  assert.deepEqual(seen[1].args, ['--version']);
  assert.equal(seen[1].options.windowsVerbatimArguments, undefined);

  // 别的平台上一点不变：还是原来那个可执行文件。
  await runCommand('/usr/local/bin/pnpm', ['--version'], { platform: 'darwin', env: {}, spawnImpl: fakeSpawn });
  assert.equal(seen[2].command, '/usr/local/bin/pnpm');
  assert.deepEqual(seen[2].args, ['--version']);
});

// → 这一组盯「和 DSH 的插件管理抢同一把 profile 写锁」：两边同时改盘会把依赖树/锁文件装坏，
//   轻则更新没生效，重则插件起不来、手机断连。锁不协作、只靠同一个锁文件排队。

test('profile 写锁：后一个操作等前一个放锁，不会并发改盘', async () => {
  const dir = path.join(TMP, 'lock-serialize');
  fs.mkdirSync(dir, { recursive: true });
  const order = [];
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const first = withProfileLock(dir, async () => {
    order.push('first-in');
    await gate;
    order.push('first-out');
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  const second = withProfileLock(dir, async () => { order.push('second-in'); });
  release();
  await Promise.all([first, second]);
  assert.deepEqual(order, ['first-in', 'first-out', 'second-in'], '第二个不能挤到第一个中间跑');
  assert.equal(fs.existsSync(path.join(dir, 'package.json.lock')), false, '跑完要把锁放掉');
});

test('profile 写锁：别人握着活锁时让路（PROFILE_BUSY），不硬装', async () => {
  const dir = path.join(TMP, 'lock-busy');
  fs.mkdirSync(dir, { recursive: true });
  // pid 1 永远在跑（或至少探不到 ESRCH），模拟「DSH 正握着锁在装东西」。
  fs.writeFileSync(path.join(dir, 'package.json.lock'), '1\n');
  let ran = false;
  await assert.rejects(
    () => withProfileLock(dir, async () => { ran = true; }, { waitMs: 120 }),
    error => { assert.equal(error.code, 'PROFILE_BUSY'); return true; },
  );
  assert.equal(ran, false, '抢不到锁就一次盘都不许碰');
});

test('profile 写锁：持有者进程已经没了，就清掉残留锁接着装', async () => {
  const dir = path.join(TMP, 'lock-stale');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json.lock'), '2000000000\n'); // 不存在的 pid
  let ran = false;
  await withProfileLock(dir, async () => { ran = true; }, { waitMs: 300 });
  assert.equal(ran, true, '崩溃遗留的锁不能把自动更新永久挡住');
  assert.equal(fs.existsSync(path.join(dir, 'package.json.lock')), false);
});

test('安装时全程握着 profile 写锁，装完立即放掉', async () => {
  const label = 'lock-hold';
  const profile = makeProfile(label, '0.1.60');
  const binDir = path.join(TMP, `bin-${label}`);
  fs.mkdirSync(binDir, { recursive: true });
  const marker = path.join(binDir, 'saw-lock.txt');
  const file = path.join(binDir, 'pnpm');
  fs.writeFileSync(file, [
    '#!/bin/sh',
    'if [ "$1" = "--version" ]; then echo "11.7.0"; exit 0; fi',
    `if [ -f package.json.lock ]; then echo yes > "${marker}"; else echo no > "${marker}"; fi`,
    `mkdir -p node_modules/${PLUGIN}`,
    `printf '{"name":"${PLUGIN}","version":"%s"}\\n' "$FAKE_PNPM_VERSION" > node_modules/${PLUGIN}/package.json`,
    'exit 0',
    '',
  ].join('\n'));
  fs.chmodSync(file, 0o755);
  const result = await installLatest({
    profileNodeModules: profile.nodeModules,
    version: '0.2.0',
    dirs: [binDir],
    env: isolatedEnv(binDir, { FAKE_PNPM_VERSION: '0.2.0' }),
  });
  assert.equal(result.installed, true);
  assert.equal(fs.readFileSync(marker, 'utf8').trim(), 'yes', 'pnpm 真正跑那一刻必须已经握着锁');
  assert.equal(fs.existsSync(path.join(profile.profileDir, 'package.json.lock')), false, '装完要把锁放掉');
});

test('装载补登记：市场装的版本没走自更新，也要把本体和全部平台包写进排除清单', () => {
  const profile = makeProfile('register-on-load', '0.5.166');
  // 市场装进来的这一版：清单里声明了各平台包，lockfile 里它们的条目照样参与校验。
  const pkg = JSON.parse(fs.readFileSync(path.join(profile.nodeModules, PLUGIN, 'package.json'), 'utf8'));
  pkg.optionalDependencies = {
    'dsh-mobile-tailcat-darwin-arm64': '1.1.10',
    'dsh-mobile-tailcat-win32-x64': '1.1.10',
    'dsh-mobile-tailcat-linux-arm64': '1.1.10',
  };
  fs.writeFileSync(path.join(profile.nodeModules, PLUGIN, 'package.json'), JSON.stringify(pkg));
  fs.writeFileSync(path.join(profile.profileDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\nminimumReleaseAge: 1440\n');
  const recorded = recordInstalledExclusions(profile.nodeModules);
  assert.equal(recorded, true);
  const yaml = fs.readFileSync(path.join(profile.profileDir, 'pnpm-workspace.yaml'), 'utf8');
  assert.match(yaml, /^\s+- dsh-mobile-plugin@0\.5\.166$/m);
  for (const name of ['dsh-mobile-tailcat-darwin-arm64', 'dsh-mobile-tailcat-win32-x64', 'dsh-mobile-tailcat-linux-arm64']) {
    assert.match(yaml, new RegExp(`^\\s+- ${name}@1\\.1\\.10$`, 'm'), `${name} 没装到本机也要登记`);
  }
  // 再装载一次是幂等的：同一个包只登记一次。
  recordInstalledExclusions(profile.nodeModules);
  const again = fs.readFileSync(path.join(profile.profileDir, 'pnpm-workspace.yaml'), 'utf8');
  assert.equal((again.match(/dsh-mobile-plugin/g) || []).length, 1);
});

test('装载补登记：拿不到 profile 路径或盘上没装就不写，也不许抛', () => {
  assert.equal(recordInstalledExclusions(null), null, '没有 profile 路径就跳过');
  const profile = makeProfile('register-on-load-empty', '0.5.166');
  fs.rmSync(path.join(profile.nodeModules, PLUGIN, 'package.json'));
  assert.equal(recordInstalledExclusions(profile.nodeModules), null, '盘上没有这一版就跳过');
  const workspace = path.join(profile.profileDir, 'pnpm-workspace.yaml');
  assert.equal(fs.existsSync(workspace), false, '跳过时不该替人发明一个 workspace 文件');
});

test('装载补登记：写不进的条目只跳过，不影响其余条目，也不反噬调用方', () => {
  const profile = makeProfile('register-on-load-fail', '0.5.166');
  const pkg = JSON.parse(fs.readFileSync(path.join(profile.nodeModules, PLUGIN, 'package.json'), 'utf8'));
  pkg.optionalDependencies = { 'dsh-mobile-tailcat-darwin-arm64': '1.1.10' };
  fs.writeFileSync(path.join(profile.nodeModules, PLUGIN, 'package.json'), JSON.stringify(pkg));
  // 一份正常的排除清单，但把清单设成只读，让 fs.writeFileSync 抛 —— 补登记必须吞掉。
  const workspace = path.join(profile.profileDir, 'pnpm-workspace.yaml');
  fs.writeFileSync(workspace, 'packages:\n  - .\nminimumReleaseAge: 1440\n');
  fs.chmodSync(workspace, 0o400);
  assert.doesNotThrow(() => recordInstalledExclusions(profile.nodeModules));
});

test('hoisted workspace：filtered install 清掉聚合包顶层链接后，补一次全量 install 再报装上', async () => {
  const profile = makeFilteredWorkspaceProfile('filtered-workspace-ok', '0.1.60');
  const fake = makeFilteredWorkspacePnpm('ok');
  const result = await installLatest({
    profileNodeModules: profile.nodeModules,
    version: '0.2.0',
    dirs: [fake.binDir],
    env: isolatedEnv(fake.binDir),
  });
  assert.equal(result.installed, true);
  assert.equal(result.failure, null);
  assert.equal(result.installedVersion, '0.2.0');
  assert.equal(fake.calls().length, 2, 'add 之后补一次全量 install');
  assert.match(fake.calls()[0], /^add /);
  assert.match(fake.calls()[1], /^install --frozen-lockfile/);
  assert.equal(hasSubLinks(profile.nodeModules), true, '聚合包间接引入的顶层链接全部回来');
  assert.equal(JSON.parse(fs.readFileSync(path.join(profile.nodeModules, '.pnpm-workspace-state-v1.json'), 'utf8')).filteredInstall, false);
});

test('hoisted workspace：补装全量 install 失败就不报装上，失败信息带上补装输出', async () => {
  const profile = makeFilteredWorkspaceProfile('filtered-workspace-fail', '0.1.60');
  const fake = makeFilteredWorkspacePnpm('fail', { failRebuild: true });
  const result = await installLatest({
    profileNodeModules: profile.nodeModules,
    version: '0.2.0',
    dirs: [fake.binDir],
    env: isolatedEnv(fake.binDir),
  });
  assert.equal(result.installed, false);
  assert.equal(result.failure?.code, 'INSTALL_FAILED');
  assert.match(result.command, /^pnpm install --frozen-lockfile/);
  assert.match(result.output, /顶层链接重铺失败/);
});
