// 本次改动：CLI 预取改用纯 Node 解包（复用 frpc 的 extractEntry），不再调系统 tar；Windows 没有 tar 也能装。
// 本次改动：CLI 与镜像预取失败都只通知不落部署 notice；CLI 换正式名遇 EPERM/EBUSY/EACCES 短重试，仍失败给人话并保留原始错误。
// 本次改动：镜像改多镜像 + 分片续传，CLI 钉版本并多源兜底，两者都上报已下字节供页面显示进度。
// 本次改动：暂存清理失败（Windows 上 EPERM 占用）不再上抛盖掉人话提示；下次预取顺手回收同一前缀的过期暂存。
// 本次改动：反馈 7277:21880 —— CLI 下载源逐个带预期大小，官方 latest 不再套钉版本的固定体积，交给下载器探测。
// 本次改动：反馈 8312:24462 —— 三项预取各记各的在途状态，一项未结束时重试另一项仍会重新检查，不再被整体挡回。
// 本次改动：反馈 9229 —— 预取与授权口共用抬到 3.7.0 的 MIN_VERSION，旧 CLI 不再被当成可用而跳过升级。
// 2026-12-31：CLI 预取 UNKNOWN / SAC 拦截保留 err.code 与 message，Windows 下补智能应用控制人话提示与 AI 通知。
// 2026-12-31：阿里云 CLI 新解出的二进制首次冷启动可超 8 秒，cliWorks 超时后对同一 staging 重试一次，避免每次重下形成死循环。
// 2026-12-31：阿里云 CLI 新解出的二进制首次冷启动可超 8 秒，cliWorks 超时后对同一 staging 重试一次，避免每次重下形成死循环。

/**
 * 2026-12-17：一键搭建进入第二步后的本机环境预取。
 *
 * 用户点第一步进入第二步，说明他准备把流程走完；那些只能干等的活先在这里做掉：
 * 本机没有阿里云 CLI 就按平台从官方源下载、装进插件自己的工具目录；系统镜像也提前
 * 下到本机私有目录并校验。全程后台跑，不挡页面；失败写状态并通知盯流程的 AI，
 * 部署时还会各自兜底重试一次。
 *
 * 2026-12-18：CLI 的暂存名保留可执行扩展名。Windows 上 Node 的 spawn 不认 `.tmp`
 * 结尾的文件（EPERM），暂存名再拿 `.tmp` 收尾会让预取永远验不过。
 *
 * 只走固定 URL、固定解压命令，不接受页面传来的命令或路径；宿主层匿名 + localOnly。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const paths = require('../shared/paths.js');
const { aliyunBin, preparedCliPath } = require('./aliyun-bin.js');
const { notifyAI } = require('./setup-deploy.js');
const { IMAGE_NAME, ensureImageFile } = require('./setup-image.js');
const { prepareFiles: prepareFrps } = require('./setup-deploy-server.js');
const { downloadFromSources } = require('../shared/mirror-download.cjs');
const { extractEntry } = require('../frpc/provision.cjs');
const { versionAtLeast, MIN_VERSION } = require('./aliyun-oauth.js');
const { smartAppControlHint, SMART_APP_CONTROL_TEXT_RE } = require('../zeronews/login-error.cjs');
// 换正式名时 Windows 的安全软件/索引服务可能短暂占着刚写完的暂存文件，等一拍再试往往就过去了。
const RENAME_ATTEMPTS = 3;
const RENAME_INTERVAL_MS = 300;
const RENAME_RETRY_CODES = ['EPERM', 'EBUSY', 'EACCES'];
const STAGING_PREFIX = '.aliyun-staging-';
// 暂存文件是同目录临时名，超过这个时间还没被换走，就是上次进程中断留下的。
const STALE_STAGING_MS = 10 * 60_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const prepareFile = () => path.join(paths.dshHome(), 'mobile-prepare-state.json');
const imageDir = () => path.join(paths.dshHome(), 'mobile-deploy-image');
const imageFile = () => path.join(imageDir(), IMAGE_NAME);

function freshPart() {
  return { status: 'idle', detail: '', downloadedBytes: 0, totalBytes: 0, source: '', updatedAt: 0 };
}

function fresh() {
  return { cli: freshPart(), image: freshPart(), frps: freshPart(), logs: [], updatedAt: 0 };
}

function readPrepare() {
  try { return JSON.parse(fs.readFileSync(prepareFile(), 'utf8')) || {}; } catch { return {}; }
}

function state() {
  const saved = readPrepare();
  return {
    ...fresh(),
    ...saved,
    cli: { ...freshPart(), ...(saved.cli || {}) },
    image: { ...freshPart(), ...(saved.image || {}) },
    frps: { ...freshPart(), ...(saved.frps || {}) },
    logs: Array.isArray(saved.logs) ? saved.logs.slice(-200) : [],
  };
}

function write(next) {
  const file = prepareFile();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function patch(part, next, line) {
  const current = state();
  current[part] = { ...current[part], ...next, updatedAt: Date.now() };
  if (line) current.logs = [...(current.logs || []), `${new Date().toISOString()} ${line}`].slice(-200);
  current.updatedAt = Date.now();
  write(current);
  return current;
}

// CLI 与镜像并行预取时两处会同时 patch 同一状态文件；把写操作串成一条链，
// 避免两个 read-modify-write 交错时把对方的进度覆盖掉。写很轻，排队不影响下载并行。
let writeChain = Promise.resolve();
function patchSerial(part, next, line) {
  const result = writeChain.then(() => patch(part, next, line));
  writeChain = result.then(() => {}, () => {});
  return result;
}

// 钉死一个明确版本：latest 换版本会悄悄换掉字节，出问题时没法复现。写死的地址官方 CDN 都还在。
const CLI_VERSION = '3.7.0';
// 各平台包的体积只用来当场否掉「200 但内容是网页」的源，不参与完整性校验。
const CLI_SIZES = {
  'darwin-amd64': 91264248,
  'darwin-arm64': 89852741,
  'linux-amd64': 89726086,
  'linux-arm64': 88224991,
  'win32-amd64': 90935175,
};

/** 当前平台的官方下载地址与 GitHub 兜底；没有对应包就回空，交给手动安装。 */
function cliSources() {
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
  const platform = `${process.platform}-${arch}`;
  if (process.platform === 'darwin') {
    return {
      size: CLI_SIZES[platform] || 0,
      archive: 'tgz',
      names: [`aliyun-cli-macosx-${CLI_VERSION}-${arch}.tgz`, `aliyun-cli-macosx-latest-${arch}.tgz`],
    };
  }
  if (process.platform === 'linux') {
    return {
      size: CLI_SIZES[platform] || 0,
      archive: 'tgz',
      names: [`aliyun-cli-linux-${CLI_VERSION}-${arch}.tgz`, `aliyun-cli-linux-latest-${arch}.tgz`],
    };
  }
  if (process.platform === 'win32') {
    return {
      size: CLI_SIZES[platform] || 0,
      archive: 'zip',
      names: [`aliyun-cli-windows-${CLI_VERSION}-amd64.zip`, 'aliyun-cli-windows-latest-amd64.zip'],
    };
  }
  return null;
}

/** 官方 CDN 两个地址在前，GitHub 走三个代理在后：国内默认只碰官方源。
 *  钉版本地址带固定大小；latest 地址会随官方升级换字节，大小交给下载器当场探测。 */
function cliSourceUrls(spec) {
  const source = (url, name) => ({ url, expectedSize: name.includes('latest') ? 0 : spec.size });
  const official = spec.names.map((name) => source(`https://aliyuncli.alicdn.com/${name}`, name));
  const gh = spec.names.map((name) => ({
    name,
    url: `https://github.com/aliyun/aliyun-cli/releases/download/v${CLI_VERSION}/${name}`,
  }));
  const proxies = ['https://gh-proxy.com/', 'https://ghproxy.net/', 'https://gh-proxy.org/'];
  return [...official, ...proxies.flatMap((proxy) => gh.map((item) => source(`${proxy}${item.url}`, item.name)))];
}

function cliWorksOnce(bin) {
  return new Promise((resolve) => {
    execFile(bin, ['version'], { timeout: 8000, encoding: 'utf8' }, (error, stdout, stderr) => {
      // 保留 error.code / error.message：Windows 智能应用控制常以 spawn UNKNOWN 拒跑，吞成 false 就查不到原因。
      if (error) {
        const cause = Object.assign(new Error(String(error.message || error)), {
          code: error.code || (error.killed ? 'ETIMEDOUT' : 'UNKNOWN'),
        });
        resolve({ ok: false, error: cause });
        return;
      }
      resolve({ ok: versionAtLeast(String(stdout || stderr || ''), MIN_VERSION), error: null });
    });
  });
}

/** 主账号浏览器授权要 CLI 3.7.0+（门槛由 cliWorksOnce 的 versionAtLeast 判定，低版本继续下载升级）。
 *  新解出的 aliyun.exe 首次冷启动（Windows Defender 扫描等）可能超过 8 秒，
 *  ETIMEDOUT 时对同一份 staging 再跑一次；真跑不起来 / SAC 拦截立刻返回，不白等。 */
function cliWorks(bin, checkOnce = cliWorksOnce) {
  return checkOnce(bin).then((first) => {
    if (first.ok || first.error?.code !== 'ETIMEDOUT') return first;
    return checkOnce(bin);
  });
}

/** Windows + UNKNOWN，或报错原文命中 SAC 特征，才补智能应用控制提示；其它平台不误伤。 */
function isSmartAppControlFailure(error, platform = process.platform) {
  const code = String(error?.code || '');
  const text = String(error?.message || error || '');
  if (code !== 'UNKNOWN' && !SMART_APP_CONTROL_TEXT_RE.test(text)) return false;
  return platform === 'win32' || SMART_APP_CONTROL_TEXT_RE.test(text);
}

/**
 * 解包与「从包里挑出 CLI 可执行文件」都在内存里完成，复用 frpc 那套纯 Node 实现。
 * 不再调系统 tar：很多 Windows 机器根本没有 tar，`spawn tar ENOENT` 会让整段自动安装失败。
 */
function extractCli(input, archive) {
  const bin = process.platform === 'win32' ? 'aliyun.exe' : 'aliyun';
  try {
    return extractEntry(input, { archive, bin });
  } catch (error) {
    throw new Error(`解压失败：${String(error?.message || error).slice(0, 200)}`);
  }
}

/**
 * 暂存名：与正式文件同目录（rename 才原子）、带进程号避免并发打架，
 * 扩展名跟着正式文件走——Windows 上必须是 `.exe` 才 spawn 得起来。
 */
function stagingCliPath(target) {
  return path.join(path.dirname(target), `${STAGING_PREFIX}${process.pid}${path.extname(target)}`);
}

/**
 * 清掉暂存文件。Windows 上安全软件/索引服务占着刚写好的文件时，删除同样会抛 EPERM；
 * 这一处只是收尾，删不掉不算失败，也不许盖掉真正要报给人看的那条提示。
 */
function removeStagingQuietly(file) {
  try {
    fs.rmSync(file, { force: true });
  } catch { /* 删不掉的残片留给下次预取回收 */ }
}

/**
 * 回收上次预取留下的暂存文件：同目录、同一前缀与扩展名、不是本进程的那份、且已经过期。
 * 回收失败同样静默，不影响这次预取。
 */
function reclaimStaleStaging(target) {
  const dir = path.dirname(target);
  const ext = path.extname(target);
  const own = path.resolve(stagingCliPath(target));
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(STAGING_PREFIX) || path.extname(name) !== ext) continue;
    const file = path.join(dir, name);
    if (path.resolve(file) === own) continue;
    try {
      if (Date.now() - fs.statSync(file).mtimeMs < STALE_STAGING_MS) continue;
    } catch {
      continue;
    }
    removeStagingQuietly(file);
  }
}

/**
 * 把验过能跑的暂存文件换成正式名。
 *
 * 目标目录不可写、或暂存文件被安全软件短暂占用时，Windows 上 rename 会抛 EPERM/EBUSY/EACCES；
 * 这几类先短重试，仍不行就换成能照做的说明，并把 Node 原始错误原样带在末尾便于取证。
 */
async function renameIntoPlace(src, dst) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(src, dst);
      return;
    } catch (error) {
      const code = error && typeof error === 'object' ? error.code : '';
      if (!RENAME_RETRY_CODES.includes(code)) throw error;
      if (attempt + 1 >= RENAME_ATTEMPTS) {
        throw new Error(`安装阿里云 CLI 失败（${code}，已短重试 ${RENAME_ATTEMPTS} 次）：插件工具目录写不进去，或文件被安全软件占用。换一个有写权限的账户运行 DSH，或按教程手动安装 CLI 后重试。原始错误：${String(error && error.message ? error.message : error)}`);
      }
      await sleep(RENAME_INTERVAL_MS);
    }
  }
}

async function ensureCli() {
  if (running.cli) return;
  running.cli = true;
  try {
    await patchSerial('cli', {}, '检查本机阿里云 CLI');
    // 上次预取中途失败会留下暂存文件，这里顺手收掉，不占插件工具目录。
    reclaimStaleStaging(preparedCliPath());
    if ((await cliWorks(aliyunBin())).ok) {
      await patchSerial('cli', { status: 'ready', detail: '' }, '本机阿里云 CLI 已就绪');
      return;
    }
    const spec = cliSources();
    if (!spec) {
      await patchSerial('cli', { status: 'failed', detail: '当前系统没有对应的自动下载包' }, '当前系统没有对应的自动下载包');
      return;
    }
    await patchSerial('cli', { status: 'downloading', detail: '' }, '未找到可用的阿里云 CLI，开始下载');
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-aliyun-cli-'));
    try {
      const file = path.join(workDir, spec.names[0]);
      await downloadFromSources({
        sources: cliSourceUrls(spec),
        targetPath: file,
        label: '阿里云 CLI',
        onProgress: ({ downloadedBytes, totalBytes }) => {
          void patchSerial('cli', { downloadedBytes, totalBytes });
        },
      });
      await patchSerial('cli', {}, '阿里云 CLI 下载完毕，正在解压');
      const binary = extractCli(fs.readFileSync(file), spec.archive);
      await patchSerial('cli', {}, '阿里云 CLI 解压完毕，正在安装');
      const target = preparedCliPath();
      const staging = stagingCliPath(target);
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      try {
        fs.writeFileSync(staging, binary);
        fs.chmodSync(staging, 0o755);
        // 先验能不能跑，再换到正式位置；坏二进制不能留在首选路径上挡住系统里已装的那份。
        const checked = await cliWorks(staging);
        if (!checked.ok) {
          const cause = checked.error;
          const code = String(cause?.code || 'UNKNOWN');
          const tag = code === 'UNKNOWN' || SMART_APP_CONTROL_TEXT_RE.test(String(cause?.message || ''))
            ? `（${code}：${String(cause?.message || cause).slice(0, 160)}）`
            : '';
          throw Object.assign(new Error(`下载下来的 CLI 跑不起来${tag}`), { code, cause });
        }
        await renameIntoPlace(staging, target);
      } finally {
        // 换名成功后暂存名已不存在；验证失败或中途抛错都在这里清掉，不留残片。
        removeStagingQuietly(staging);
      }
      await patchSerial('cli', { status: 'ready', detail: '', downloadedBytes: 0, totalBytes: 0 }, '阿里云 CLI 安装完毕');
    } finally {
      try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* 临时目录清不掉不影响结果 */ }
    }
  } catch (error) {
    const detail = String(error?.message || error).slice(0, 300);
    const fullDetail = isSmartAppControlFailure(error?.cause || error, prefetchPlatform || process.platform)
      ? `${detail}；${smartAppControlHint}`
      : detail;
    await patchSerial('cli', { status: 'failed', detail: fullDetail }, `阿里云 CLI 准备失败：${fullDetail}`);
    void notifyAI(`本机环境预取：阿里云 CLI 自动下载失败（${fullDetail}）。这是后台准备工作，不要为此调用部署口；可以先按教程手动安装，或让用户在页面上重试。`, { persist: false });
  } finally {
    running.cli = false;
  }
}

/** 提前把 frps 备好：它只在自动配置第 5 步用到，但等到那时再下，慢网会直接卡住整步。 */
async function ensureFrps() {
  if (running.frps) return;
  running.frps = true;
  try {
    await patchSerial('frps', {}, '检查部署要用的 frps');
    await patchSerial('frps', { status: 'downloading', detail: '' }, '开始准备 frps（装到你的服务器上）');
    await prepareFrps({});
    await patchSerial('frps', { status: 'ready', detail: '' }, 'frps 已准备好，部署时直接上传');
  } catch (error) {
    const detail = String(error?.message || error).slice(0, 300);
    await patchSerial('frps', { status: 'failed', detail }, `frps 准备失败：${detail}`);
    // 失败不打扰 AI：部署到第 5 步时还会再试一次，那条路会把真实原因报出来。
  } finally {
    running.frps = false;
  }
}

async function ensureImage() {
  if (running.image) return;
  running.image = true;
  try {
    await patchSerial('image', {}, '检查本机系统镜像');
    const local = imageFile();
    await patchSerial('image', { status: 'downloading', detail: '', downloadedBytes: 0, totalBytes: 0 }, '系统镜像开始下载（已下过的部分会接着下）');
    const result = await ensureImageFile(local, {
      onProgress: ({ downloadedBytes, totalBytes }) => {
        void patchSerial('image', { downloadedBytes, totalBytes });
      },
    });
    if (result.cached) {
      await patchSerial('image', { status: 'ready', detail: '' }, '本机系统镜像已就绪');
      return;
    }
    await patchSerial('image', { status: 'ready', detail: '', downloadedBytes: 0, totalBytes: 0, source: result.url || '' }, '系统镜像校验通过，准备完毕');
  } catch (error) {
    const detail = String(error?.message || error).slice(0, 300);
    await patchSerial('image', { status: 'failed', detail, downloadedBytes: 0, totalBytes: 0 }, `系统镜像准备失败：${detail}`);
    void notifyAI(`本机环境预取：系统镜像提前下载失败（${detail}）。这是后台准备工作，不要为此调用部署口；部署到镜像那一步会再试一次。`, { persist: false });
  } finally {
    running.image = false;
  }
}

// 三项各记各的在途状态：某一项还在跑时，另一项的重试仍要能立刻重新检查，不能被整体挡回去。
const running = { cli: false, image: false, frps: false };
// 平台注入口：单测在 macOS 宿主上也能覆盖 win32 分支；生产恒为空，走 process.platform。
let prefetchPlatform = null;

/** 同一项重复触发时只跑一份；三项照旧并行，互不阻塞（状态写入由 patchSerial 排队）。 */
async function start(options = {}) {
  prefetchPlatform = options.platform || null;
  try {
    // 上一次进程在下载中途退出会把状态永远留在 downloading：超过 10 分钟就复位重来。
    const current = state();
    const labels = { cli: '阿里云 CLI', image: '系统镜像', frps: 'frps' };
    for (const part of ['cli', 'image', 'frps']) {
      if (!running[part] && current[part].status === 'downloading' && Date.now() - (current[part].updatedAt || 0) > 10 * 60_000) {
        patch(part, { status: 'idle', detail: '' }, `${labels[part]}上次下载中断，重新开始准备`);
      }
    }
    await Promise.all([ensureCli(), ensureImage(), ensureFrps()]);
    // 等排队的状态写入落盘再回，避免 start 返回时状态还是旧的。
    await writeChain;
    return state();
  } finally { prefetchPlatform = null; }
}

function registerAgentPrepareRoutes({ registerRoute, localOnly, sendJson }) {
  registerRoute({
    kind: 'exact',
    path: '/api/relay/agent/setup-prepare',
    auth: 'anonymous',
    handler: localOnly(['GET', 'POST'], async (req, res) => {
      if (req.method === 'POST') void start();
      sendJson(res, 200, { ok: true, state: state() });
    }),
  });
}

module.exports = {
  registerAgentPrepareRoutes,
  startPrepare: start,
  prepareState: state,
  cliSources,
  cliSourceUrls,
  cliWorks,
  stagingCliPath,
  extractCli,
  isSmartAppControlFailure,
  removeStagingQuietly,
  reclaimStaleStaging,
};
