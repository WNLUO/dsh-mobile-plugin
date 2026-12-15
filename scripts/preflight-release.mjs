#!/usr/bin/env node
/**
 * 发版预检：打 tag 之前必须全绿。
 *
 * ## 为什么需要这条命令
 *
 * 公开仓库那条流水线只认 tag，推分支不跑任何东西；本地也没有 pre-push 钩子。而它在
 * 打 tag 之后才跑的那几步有两个盲区：单独检出里跨仓对账会自己跳过（它要读主仓的
 * `app/`），面板产物只查「在不在包里」、不查新旧。热重载更不算测过 —— 它只是把**当前
 * 工作区**装进 profile 跑一遍，不跑测试、不打包，也碰不到任何跨版本组合。
 *
 * 所以把「发版前该做的」收成一条命令，顺序固定、任何一步红就停：
 *
 *   1. 在哪个检出里跑：必须有主仓的 `app/`，否则跨仓对账这一层查不了
 *   2. 版本号与 tag：三段都在 `0..999`、这个 tag 没打过、不比上一版低
 *   3. 工作区干净：发出去的必须是提交里的那一份，不能是测完又改过的工作区
 *   4. 插件更新说明：这一版必须有说明、格式对、版本号与包一致
 *   5. 作者文档/样例跟来源仓库一致：唯一来源是本仓顶层的 dsh-mobile-extensions，
 *      本机没有那个检出时跳过（公开仓库单独检出与跨仓对账同一口径）
 *   6. 桌面端契约联动：读主仓桌面连接器那份包内路径/导出清单，核对本包源码逐条对上；
 *      主仓没有 dsh-desktop 检出时跳过（与跨仓对账同一口径）
 *   7. 面板产物跟得上源码：拿当前源码真重建一次，与盘上那份对不上就停在这一步
 *   8. 整套测试（在主仓里跑才包含跨仓对账）
 *   9. 真打一次包：关键产物在不在、有没有把源码和测试带出去、版本号对不对；
 *      随包的扩展清单里每个登记包有没有 manifest.json 与 index.html（入口页固定叫这个，
 *      缺了的话包装到用户手机上能装却打不开）
 *  10. 宿主兼容范围：现在 npm 上能装到的 DSH，我们声明的 peer 还接不接得住
 *      （接不住的后果是插件在用户那儿装不上或整行被禁用，不是我们这边报错）
 *  11. 公开仓库的 issue：列出来给人看（只提醒，连不上就跳过，不挡发版）
 *
 * 跑完打印接下来那三步。README 的发版流程第一步就是它。
 *
 * 哪一步红了，修完用 `--from <步骤号>` 只重跑那一步起；全套步骤顺序不变。
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
// 只读加载主仓桌面端的 CJS 契约清单，不在插件侧抄第二份路径表。
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { peerRanges, runHostRangeCheck } from './host-range-check.mjs';
import {
  notesFilePath,
  readNotesFile,
  validatePluginReleaseNotes,
  compactReleaseNotes,
  STAMP_FIELD,
} from './plugin-release-notes.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN = path.resolve(HERE, '..');
const REPO = path.resolve(PLUGIN, '..');
const APP_PATHS = path.join(REPO, 'app', 'src', 'services', 'viewmodels', 'apiPaths.ts');
const PANEL_SOURCE = 'React/src';
const PANEL_ARTIFACT = 'lib/panel/index.html';
const REQUIRED_FILES = [
  'package.json',
  'host.js',
  'lib/index.js',
  'lib/panel/index.html',
  'dsh-mobile-credentials/lib/credentials.js',
  'icon.png',
  'locale/zh.json',
  'locale/en.json',
  'extensions/catalog.json',
  // 写扩展的人只装这个包，不会去翻维护者的仓库：作者文档与样例必须随包发出去。
  // 它们住在包内的 `docs/`，不在仓库根（那里进不了包）。
  'docs/extension-authoring.md',
  'docs/extension-distribution.md',
  'docs/extension-balance-cutover.md',
  'docs/extension-sample/README.md',
  'docs/extension-sample/manifest.json',
  'docs/extension-sample/index.html',
];
/** 包内不该出现的东西：源码、测试、脚本、依赖树。 */
const FORBIDDEN_PREFIXES = ['React/', 'test/', 'scripts/', 'node_modules/'];
/** 用户提 issue 的地方：插件在 npm 上的公开仓库。 */
const PUBLIC_REPO = 'WNLUO/dsh-mobile-plugin';

const TOTAL = 11;
/** 桌面契约改版抬号时这里必须同步抬；两边对不上就停，不靠"应该差不多"糊过去。 */
const EXPECTED_CONTRACT_VERSION = 1;
let CURRENT_STEP = 0;

class Stop extends Error {
  constructor(reason, hint) {
    super(reason);
    this.hint = hint;
  }
}

function sh(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  if (result.error) throw new Stop(`跑不起 ${command}：${result.error.message}`, null);
  return result;
}

function step(label) {
  const match = /^(\d+)\//.exec(label);
  if (match) CURRENT_STEP = Number(match[1]);
  process.stdout.write(`\n[${label}]\n`);
}

function ok(text) {
  process.stdout.write(`  ✔ ${text}\n`);
}

/** 三段版本号 → 数字数组；不是合法形状时抛（当作「这版不能发」）。 */
function parseVersion(text, what) {
  const parts = String(text).trim().split('.');
  if (parts.length !== 3 || parts.some((part) => !/^\d+$/.test(part) || Number(part) > 999)) {
    throw new Stop(
      `${what} 版本号不是三段 0..999 的写法：${JSON.stringify(text)}`,
      '先跑 node scripts/bump-version.mjs（每段 0..999，别手改）。',
    );
  }
  return parts.map(Number);
}

function compareVersions(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

/** 文件内容的 sha256；读不到回 null（调用方按「缺产物」处理）。 */
function fileDigest(absPath) {
  try {
    return createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
  } catch {
    return null;
  }
}

function checkCheckout() {
  step(`1/${TOTAL} 检出位置`);
  if (!fs.existsSync(APP_PATHS)) {
    throw new Stop(
      '这里是插件单独检出（找不到主仓的 app/）',
      '这条命令要在主仓里跑：跨仓对账（手机端接口常量 ↔ 插件路由表）只有主仓能查。'
      + '同步到公开仓库之前，先回主仓把预检跑绿。',
    );
  }
  ok('在主仓里，跨仓对账这一层能查');
}

function checkVersionAndTag() {
  step(`2/${TOTAL} 版本号与 tag`);
  const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'package.json'), 'utf8'));
  const version = String(pkg.version ?? '');
  const current = parseVersion(version, 'package.json 的');
  ok(`当前版本 ${version}`);

  const tag = `v${version}`;
  const existing = sh('git', ['tag', '-l', tag], { cwd: PLUGIN }).stdout.trim();
  if (existing) {
    throw new Stop(
      `tag ${tag} 已经存在`,
      '同一个版本号不能发第二次（npm 也拒同号覆盖）。先抬版本号再发。',
    );
  }
  ok(`tag ${tag} 还没用过`);

  const listed = sh('git', ['tag', '-l', 'v*', '--sort=-v:refname'], { cwd: PLUGIN })
    .stdout.trim().split('\n').filter(Boolean);
  const newestTag = listed[0] ?? null;
  if (newestTag) {
    const newest = parseVersion(newestTag.replace(/^v/, ''), `现存 tag ${newestTag} 的`);
    if (compareVersions(current, newest) <= 0) {
      throw new Stop(
        `当前版本 ${version} 不大于已发过的 ${newestTag}`,
        '注册表会按号比新旧、市场读到「更新会降级」。抬号再发。',
      );
    }
    ok(`比上一版 ${newestTag} 新`);
  }
  return version;
}

function checkClean() {
  step(`3/${TOTAL} 工作区干净`);
  const dirty = sh('git', ['status', '--porcelain'], { cwd: PLUGIN }).stdout.trim();
  if (!dirty) {
    ok('没有未提交的改动');
    return;
  }
  const lines = dirty.split('\n');
  const shown = lines.slice(0, 6).map((line) => `      ${line}`).join('\n');
  throw new Stop(
    `插件仓库还有 ${lines.length} 处没提交的改动：\n${shown}${lines.length > 6 ? '\n      …' : ''}`,
    '发出去的是提交里的那一份。先把这次发版该带的文件提交（逐个点名，别 git add -A 把别的'
    + '对话改到一半的东西卷进来），再跑一次这条命令。',
  );
}

/**
 * 这一版必须有更新说明，且已压进包清单。
 *
 * 说明是「用户在手机上看到的这一版改了什么」，是发版的一部分，不是可选项。规格见
 * `docs/plugin-release-notes.md`；随包清单发布后，旧版本查「有没有新版」时从 npm 注册表就能读到。
 */
function checkReleaseNotes(version) {
  step(`4/${TOTAL} 插件更新说明`);
  const file = notesFilePath(version);
  if (!fs.existsSync(file)) {
    throw new Stop(
      `缺少这一版的更新说明：${path.relative(REPO, file)}`,
      '插件发版必须带更新说明。先写：node dsh-mobile-plugin/scripts/plugin-release-notes.mjs '
      + `--version ${version} --draft，补全十门语言后 --check，再 --stamp 压进包清单。规格见 docs/plugin-release-notes.md。`,
    );
  }
  const data = readNotesFile(file);
  const problems = validatePluginReleaseNotes(data, { version });
  if (problems.length > 0) {
    throw new Stop(
      `插件更新说明不合规（${path.relative(REPO, file)}）：\n  ${problems.join('\n  ')}`,
      '按提示补齐十门语言、修好版本号后再发。',
    );
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'package.json'), 'utf8'));
  const stamped = pkg[STAMP_FIELD];
  const expected = compactReleaseNotes(data);
  if (!stamped || JSON.stringify(stamped) !== JSON.stringify(expected)) {
    throw new Stop(
      'package.json 里的插件更新说明与说明文件对不上（或还没写进去）',
      `先跑 node dsh-mobile-plugin/scripts/plugin-release-notes.mjs --version ${version} --stamp 再发。`,
    );
  }
  ok('更新说明齐全（十门语言），并已写进包清单');
}

function checkAuthorDocs() {
  step(`5/${TOTAL} 作者文档与样例`);
  // 唯一来源是本仓顶层的 dsh-mobile-extensions；本包 docs/ 是它同步过来的副本，随 npm 包发。
  // 两边对不上就说明改了源码没同步（或改了插件包里那份手抄本）。本机没有来源检出时该脚本
  // 自己跳过、这里不拦（公开仓库单独检出跑不到这条，与跨仓对账同一口径）。
  const result = spawnSync('node', ['scripts/sync-author-docs.mjs', '--check'], {
    cwd: PLUGIN,
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    const out = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
    throw new Stop(
      '作者文档/样例与 dsh-mobile-extensions 来源对不上',
      '跑 node scripts/sync-author-docs.mjs 把它们同步进本包 docs/，再把改动一起提交'
      + `（别手改插件包里那两份，下次同步会覆盖）。${out ? `\n${out}` : ''}`,
    );
  }
  ok('作者文档与样例跟来源一致（本机没有来源检出时已跳过）');
}

/**
 * 桌面连接器按包内路径直接装载插件内部模块：路径或工厂导出一改，桌面端会静默坏掉。
 * 契约清单住在主仓 dsh-desktop，这里读同一份、拿它校验本包源码，不在插件侧另抄一份。
 * 公开仓库单独检出没有主仓 dsh-desktop 时跳过，与第 1 步/第 5 步的跨仓对账同一口径。
 */
function checkDesktopContract() {
  step(`6/${TOTAL} 桌面端契约联动`);
  const contractFile = path.join(REPO, 'dsh-desktop', 'core', 'src', 'plugin-contract.js');
  if (!fs.existsSync(contractFile)) {
    process.stdout.write('  · 主仓没有 dsh-desktop 检出（公开仓库单独检出），跳过这一条\n');
    return;
  }
  let contract;
  try {
    contract = createRequire(import.meta.url)(contractFile);
  } catch (error) {
    throw new Stop(
      '桌面端契约清单读不出来',
      `先看 ${path.relative(REPO, contractFile)} 能不能单独 require：${error.message}`,
    );
  }
  if (contract.CONTRACT_VERSION !== EXPECTED_CONTRACT_VERSION) {
    throw new Stop(
      `桌面端契约版本 ${contract.CONTRACT_VERSION} 与预检钉住的 ${EXPECTED_CONTRACT_VERSION} 不一致`,
      '两边一起抬：改 dsh-desktop/core/src/plugin-contract.js 的版本号，同时改本脚本的 EXPECTED_CONTRACT_VERSION。',
    );
  }
  const result = contract.validatePluginContract(PLUGIN);
  if (!result || result.ok !== true) {
    const problems = result && Array.isArray(result.errors)
      ? result.errors.map((entry) => (entry && entry.message) || String(entry)).join('\n  ')
      : '契约校验结果异常';
    throw new Stop(
      `本包源码与桌面端契约对不上：\n  ${problems}`,
      '按上面点出的文件/导出补齐插件源码，或改桌面端契约清单里那条已不再使用的路径（两边一起改）。',
    );
  }
  ok(`${result.checked} 条包内路径与导出都对得上（契约版本 ${EXPECTED_CONTRACT_VERSION}）`);
}

function checkPanelArtifact() {
  step(`7/${TOTAL} 面板产物`);
  if (!fs.existsSync(path.join(PLUGIN, PANEL_ARTIFACT))) {
    throw new Stop(
      `包里缺 ${PANEL_ARTIFACT}`,
      '在 React 目录跑 pnpm run build 生成它，产物是提交物、要一起提交。',
    );
  }
  // 判据是「盘上这份产物是不是当前源码构建出来的」，拿真重建的结果逐字节比。
  // 不按提交时间比：抬版本号会改 `React/src/demo/host.ts`（演示页的宿主假体，只给
  // `pnpm demo` 用，不进面板产物），按时间比会把它误判成「改了面板没重建」，
  // 于是每次抬号都卡在这一步，而产物其实一直是对的。
  const before = fileDigest(path.join(PLUGIN, PANEL_ARTIFACT));
  const build = sh('pnpm', ['run', 'build'], { cwd: path.join(PLUGIN, PANEL_SOURCE) });
  if (build.status !== 0) {
    const tail = `${build.stdout ?? ''}${build.stderr ?? ''}`.trim().split('\n').slice(-8).join('\n');
    throw new Stop(
      '面板重建失败，产物没法核对',
      `在 React 目录跑 pnpm run build 看具体报错：\n${tail}`,
    );
  }
  const after = fileDigest(path.join(PLUGIN, PANEL_ARTIFACT));
  if (after === null) {
    throw new Stop(`构建跑完却没有 ${PANEL_ARTIFACT}`, '这次构建没成，别往下走。');
  }
  if (before !== after) {
    throw new Stop(
      '面板产物跟当前源码对不上：改了面板却没重建并提交',
      '刚才那次重建已经就地覆盖了产物，把它一起提交（逐个点名），再跑这条命令。',
    );
  }
  ok('面板产物与源码重建结果一致');
}

function runTests() {
  step(`8/${TOTAL} 整套测试`);
  const result = spawnSync('npm', ['test'], { cwd: PLUGIN, stdio: 'inherit' });
  if (result.status !== 0) {
    throw new Stop(
      '测试没过，发版停在这里',
      '先修红；只重跑失败文件用 npm test -- --failed，过了再从第 9 步继续：'
      + 'npm run release:check -- --from 9。跨仓对账那几条红，通常意味着手机端路径常量和'
      + '插件路由表已经对不上了。',
    );
  }
  ok('测试全绿');
}

function checkPackage(version) {
  step(`9/${TOTAL} 真打一次包`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-release-'));
  try {
    const packed = sh('npm', ['pack', '--json', '--pack-destination', dir], { cwd: PLUGIN });
    if (packed.status !== 0) {
      throw new Stop(`npm pack 失败：${(packed.stderr || '').trim().split('\n').pop() ?? '没有输出'}`, null);
    }
    const [info] = JSON.parse(packed.stdout.slice(packed.stdout.indexOf('[')));
    const files = new Set((info.files ?? []).map((file) => file.path));
    if (String(info.version) !== version) {
      throw new Stop(`包里的版本号是 ${info.version}，package.json 是 ${version}`, null);
    }
    const missing = REQUIRED_FILES.filter((file) => !files.has(file));
    if (missing.length) {
      throw new Stop(
        `包里缺关键产物：${missing.join('、')}`,
        '看 package.json 的 files 白名单：漏一条就是装上去起不来的包。',
      );
    }
    const leaked = [...files].filter((file) => FORBIDDEN_PREFIXES.some((prefix) => file.startsWith(prefix)));
    if (leaked.length) {
      throw new Stop(
        `包里有不该发出去的东西：${leaked.slice(0, 5).join('、')}${leaked.length > 5 ? ' 等' : ''}`,
        '源码、测试、脚本、依赖树都不进包；改 package.json 的 files。',
      );
    }
    // 随包发布的扩展：清单里登记了哪个包，包目录就得带齐入口页。手机打开扩展只认
    // index.html，缺了它的包能装却打不开 —— 发版前在这里拦下，别等用户撞见白屏。
    const catalog = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'extensions', 'catalog.json'), 'utf8'));
    const badPackages = [];
    for (const row of Array.isArray(catalog.packages) ? catalog.packages : []) {
      const slug = typeof row === 'object' && row !== null ? row.slug : null;
      if (typeof slug !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(slug)) {
        badPackages.push(String(slug));
        continue;
      }
      for (const required of ['manifest.json', 'index.html']) {
        if (!files.has(`extensions/${slug}/${required}`)) badPackages.push(`${slug}/${required}`);
      }
    }
    if (badPackages.length) {
      throw new Stop(
        `随包发布的扩展缺文件：${badPackages.join('、')}`,
        '每个登记的包都要有 manifest.json 与 index.html；入口页固定叫 index.html。',
      );
    }
    ok(`包内 ${files.size} 个文件，关键产物齐全、没有夹带源码、登记的扩展都带入口页`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * 公开仓库里未关闭的 issue；连不上 / 没装 gh / 没登录都回 null。
 *
 * 这一条只提醒、不挡发版：网络抖一下不该拦一次发版，issue 也不是发版的前置条件。
 * 判据只做一件事——「有没有除提问者以外的人回过」，用来把等人回应的那几条排前面。
 */
function fetchOpenIssues() {
  const result = spawnSync(
    'gh',
    [
      'issue', 'list', '-R', PUBLIC_REPO, '--state', 'open', '--limit', '30',
      '--json', 'number,title,createdAt,author,comments',
    ],
    { encoding: 'utf8', timeout: 20000 },
  );
  if (result.error || result.status !== 0) return null;
  try {
    const list = JSON.parse(result.stdout);
    return Array.isArray(list) ? list : null;
  } catch {
    return null;
  }
}

/**
 * 宿主兼容范围：npm 上现在能装到的 DSH，我们声明的 peer 还接不接得住。
 *
 * 这一条查的是**用户的装载期**，不是我们这边的运行期：范围漏一代时，宿主自己会按
 * 兼容性判掉那几行，现象是「模型说没有这个工具」或者插件装不上，而我们本地一切正常。
 * 判据交给 npm 自己解析，见 `scripts/host-range-check.mjs`。
 *
 * 拿不到网络就跳过：发版被网络抖一下拦下来比漏检更亏，下次联网跑预检会补上。
 */
function checkHostRange() {
  step(`10/${TOTAL} 宿主兼容范围`);
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'package.json'), 'utf8'));
  const peers = peerRanges(manifest);
  if (peers.length === 0) {
    throw new Stop('package.json 里一个 @deepseek-ai/* 的 peer 都没有');
  }
  const result = runHostRangeCheck(peers, (line) => process.stdout.write(`  ${line}\n`));
  if (result.skipped) {
    process.stdout.write(`  · ${result.skipped}，跳过这一条\n`);
    return;
  }
  if (result.misses.length > 0) {
    const first = result.misses[0];
    throw new Stop(
      `${first.name} 的 ${first.range} 接不住 ${first.tag} ${first.version}`,
      '照上一条预发布线在 package.json 的 peerDependencies 里补一段，'
      + '再把 test/compat-range.test.cjs 的 REQUIRED_TRACK 抬到这一代；两处一起改完重跑预检。',
    );
  }
  ok(`${peers.length} 个 peer 都接纳现在的宿主`);
}

function checkPublicIssues() {
  step(`11/${TOTAL} 公开仓库的 issue（只提醒，不挡发版）`);
  const issues = fetchOpenIssues();
  if (issues === null) {
    process.stdout.write('  · 连不上 GitHub 或本机没有 gh，跳过这一条\n');
    return [];
  }
  if (!issues.length) {
    ok('没有未关闭的 issue');
    return [];
  }
  const answered = (issue) =>
    (issue.comments ?? []).some((comment) => comment.author?.login !== issue.author?.login);
  const waiting = [];
  for (const issue of issues) {
    const day = String(issue.createdAt ?? '').slice(5, 10);
    const title = String(issue.title ?? '').trim();
    if (answered(issue)) {
      process.stdout.write(`  · #${issue.number} ${title}（${day}，已回）\n`);
    } else {
      process.stdout.write(`  ! #${issue.number} ${title}（${day}，还没人回）\n`);
      waiting.push(issue);
    }
  }
  ok(`${issues.length} 条未关闭，${waiting.length} 条还等人回`);
  return waiting;
}

function readFromStep() {
  const index = process.argv.indexOf('--from');
  if (index === -1) return 1;
  const raw = process.argv[index + 1];
  const value = Number(raw);
  if (!/^\d+$/.test(String(raw ?? '')) || value < 1 || value > TOTAL) {
    throw new Stop(
      `--from 要跟 1 到 ${TOTAL} 之间的步骤号`,
      '例：npm run release:check -- --from 9',
    );
  }
  return value;
}

function main() {
  const from = readFromStep();
  process.stdout.write(from === 1 ? '插件发版预检\n' : `插件发版预检（从第 ${from} 步继续）\n`);
  if (from <= 1) checkCheckout();
  let version;
  if (from <= 2) {
    version = checkVersionAndTag();
  } else {
    const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'package.json'), 'utf8'));
    version = String(pkg.version ?? '');
    parseVersion(version, 'package.json 的');
  }
  if (from <= 3) checkClean();
  if (from <= 4) checkReleaseNotes(version);
  if (from <= 5) checkAuthorDocs();
  if (from <= 6) checkDesktopContract();
  if (from <= 7) checkPanelArtifact();
  if (from <= 8) runTests();
  if (from <= 9) checkPackage(version);
  if (from <= 10) checkHostRange();
  const waiting = from <= 11 ? checkPublicIssues() : [];
  process.stdout.write(
    `\n${from === 1 ? '全绿' : `第 ${from}–${TOTAL} 步全绿`}：${version} 可以发。接下来三步：\n`
    + '  1. 把这次发版的提交同步到公开仓库（只带该带的文件）\n'
    + `  2. 推 tag v${version}，流水线会自动校验并发布\n`
    + '  3. 流水线末尾会核注册表版本，你也可以手动 npm view dsh-mobile-plugin version\n\n'
    + '流水线是第二道闸，不是唯一一道：它单独检出、跨仓对账会跳过，面板产物只查在不在包里。\n',
  );
  if (waiting.length) {
    process.stdout.write(
      `\n公开仓库还有 ${waiting.length} 条没人回：`
      + waiting.map((issue) => `#${issue.number}`).join('、')
      + '\n  挨条看过再发：gh issue view <号> -R ' + PUBLIC_REPO + ' --comments'
      + '\n  该修的记进这一版，要信息的回一句，别让提问的人悬着。\n',
    );
  }
}

try {
  main();
} catch (error) {
  if (!(error instanceof Stop)) throw error;
  process.stderr.write(`\n✘ 停在这一步：${error.message}\n`);
  if (error.hint) process.stderr.write(`  ${error.hint}\n`);
  if (CURRENT_STEP > 0) {
    process.stderr.write(
      `  修完只重跑这一步起：npm run release:check -- --from ${CURRENT_STEP}\n`,
    );
  }
  process.exitCode = 1;
}
