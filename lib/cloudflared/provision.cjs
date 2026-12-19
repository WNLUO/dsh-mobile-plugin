// cloudflared 下载：每源一份完整时限 + 流式落盘 + 按 Range 续传，坏校验不阻断后续镜像。
// 2026-12-19：反馈 5520/5521 —— 缺落盘记录的旧缓存按钉死的 sha256 复核后补写记录继续用，不再升级即重下整包；
// 缓存目录换不上（EPERM 等）单独报「先关掉兜底隧道」，不再冒充「N 个源均失败」。
// 2026-12-18：落盘时记下二进制的尺寸与 sha256，缓存命中先复核——半截文件（EXDEV/EPERM 退路复制被中断）不再被当成品。
// 2026-12-09：反馈 3113 —— 暂存目录按版本/平台固定，失败保留半截包供下次续传；状态可回传已下载/总字节。
'use strict';

// 2026-11-22：cloudflared 获取层，照 frpc 那套「自带 → PATH → 缓存 → 下载」写，钉版本并填全四平台校验和。

/**
 * 在用户电脑上「弄到一份能用的 cloudflared」：先看用户自己有没有、有没有缓存，都没有就按平台从
 * 官方 release 拉一份、校验、解包、落到缓存目录。只做「拿到可执行文件」，怎么起隧道留给调用方。
 *
 * 三条来源按优先级：`DSHM_CLOUDFLARED_BIN` / PATH 已有的直接用；按「版本 + 平台」的缓存；从官方
 * release 下载、sha256 过了才落盘。不能指望用户自己装，也不能打进 npm 包（每平台一个包，维护不动）。
 * 国内常连不上 GitHub，会依次回退几条公开加速镜像 —— 镜像只换传输路径，同一份资产与钉死的
 * sha256 不变，校验不符当场拒掉，不因「换源」放松验证。
 *
 * 失败抛带 code 的错误（`download-failed` / `checksum` / `unsupported-platform`）供调用方降级或
 * 提示；全源不通时逐条列出底层原因（从 undici 的 `cause` 里挖）。纯 Node，不依赖系统 tar：
 * .tgz 在本文件里手写解包，只挑出可执行文件。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { dshHome } = require('../shared/paths.js');
const {
  downloadAssetToFile, fetchErrorMessage, partialDirOf, preparePartial, prunePartials,
} = require('../shared/binary-download.cjs');

/** 钉死的 cloudflared 版本。换版本时改这一个常量，并把下面的文件名与 sha256 一起更新。 */
const CLOUDFLARED_VERSION = '2026.11.0';

/**
 * 官方 release 的下载根；国内常连不上，下面挂着几条公开加速镜像，按顺序回退。
 * 只换「同一份字节的传输路径」，资产与 sha256 不变——镜像给错内容照样在校验那步被拒。
 * 镜像是第三方服务，会失效也会变，所以做成一张可替换的表，且永远最后才动失败文案。
 */
const DEFAULT_BASE_URL = `https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}`;

const MIRROR_BASE_URLS = [
  `https://gh-proxy.com/https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}`,
  `https://ghfast.top/https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}`,
  `https://ghproxy.net/https://github.com/cloudflare/cloudflared/releases/download/${CLOUDFLARED_VERSION}`,
];

/**
 * 这一轮下载要按顺序试的根地址。
 *
 * 优先级：`baseUrl`（部署方/测试显式钉死，只试这一条）> 官方 + 镜像。任何一环给出的
 * 字节都要过同一份 sha256，镜像进不了「少校验」的捷径。
 */
function baseUrlsOf(options = {}) {
  if (typeof options.baseUrl === 'string' && options.baseUrl) return [options.baseUrl];
  return [DEFAULT_BASE_URL, ...MIRROR_BASE_URLS];
}

/**
 * 支持的平台 → 资产描述。
 *
 * `file` 是官方 release 里那个产物的名字，`archive` 决定是不是要解包（macOS 是 .tgz，
 * Linux/Windows 是裸二进制），`bin` 是落盘后的可执行名，`sha256` 是官方发布的校验值
 * （写死在这里，防的是「下到的包被换掉」，而不是防文件坏）。只列我们真正支持的平台；
 * 不在表里的（FreeBSD、32 位等）一律当「不支持」，不猜。
 *
 * `binSha256` 是解包后那份可执行文件的 sha256：`.tgz` 的资产 sha256 校验的是压缩包，
 * 跟落盘的二进制不是同一份字节，缺记录的老缓存没有可对的凭据；裸二进制平台的整份响应
 * 就是最终文件，直接沿用 `sha256`，不必另记。换版本时 `binSha256` 要跟着一起更新（守卫会拦）。
 */
const ASSETS = {
  'darwin-x64': { file: 'cloudflared-darwin-amd64.tgz', archive: 'tar.gz', bin: 'cloudflared', sha256: '8a59d51120cebbe902f0a8d6e1b7a7fd4f9a5bb4dcb3e0f05872483e75e7db6b', binSha256: 'be6be8d4aa0c3ff66917e265002fc9f702d42eae877edf495143f5b874c424af' },
  'darwin-arm64': { file: 'cloudflared-darwin-arm64.tgz', archive: 'tar.gz', bin: 'cloudflared', sha256: '8c2f90277ef06a6080bb40b964d33f09f1188102f8798f2e344174b6cf41accf', binSha256: '97e24268d9704a570fab276293028f3580ae2c7d5d2678621a4809e90f776a5e' },
  'linux-x64': { file: 'cloudflared-linux-amd64', archive: 'binary', bin: 'cloudflared', sha256: '51f7c68b57ed7269164075d7e789efce5b59355982f06392deeb037d982a51fd' },
  'linux-arm64': { file: 'cloudflared-linux-arm64', archive: 'binary', bin: 'cloudflared', sha256: 'abe54a006acf9faf2d19ee9d953cb0d0804e92f59c5382a162e57b84d086f56f' },
  'win32-x64': { file: 'cloudflared-windows-amd64.exe', archive: 'binary', bin: 'cloudflared.exe', sha256: 'd5c1d82031da6253dcdcff64c944cd0fe063016edeb2e4fd088075fc9bd52d0a' },
};

/**
 * 单个下载源时限：这是**空闲**时限，收到数据就重新计时；另有一道硬上限防止慢速滴漏无限拖。
 * cloudflared 的产物二三十 MB，按空闲算才下得完，坏字节仍在整包校验那步被拒。
 */
const DOWNLOAD_TIMEOUT_MS = 120_000;

/** 与二进制同目录的缓存记录：落盘通过校验后写下尺寸与 sha256，命中时据此复核。 */
const CACHE_META_FILE = 'cloudflared.json';

/** 同一平台同一时刻只拉一次：多个入口同时触发时共用同一个 Promise。 */
const inflight = new Map();

/** 面板指定的本机 cloudflared 路径由接线层注入，换代时只换取值器。 */
let localPathProvider = () => '';
function setCloudflaredLocalPathProvider(fn) {
  localPathProvider = typeof fn === 'function' ? fn : () => '';
}

/** 这台机器对应哪个平台（与 frpc 的 `platformId` 同一套命名）。不支持就返回 undefined。 */
function platformId(platform = process.platform, arch = process.arch) {
  const osName = platform === 'win32' ? 'win32' : platform;
  // Windows on ARM 没有原生 cloudflared（官方只发 386 / amd64），但 Windows 能跑 x64 程序
  // （Windows 11 ARM 带 x64 模拟），所以 arm64 归到 x64 那份资产，而不是判成不支持。
  const cpu = arch === 'x64' ? 'x64' : arch === 'arm64' ? (osName === 'win32' ? 'x64' : 'arm64') : arch;
  const id = `${osName}-${cpu}`;
  return Object.prototype.hasOwnProperty.call(ASSETS, id) ? id : undefined;
}

/** 缓存根：`<DSH 数据目录>/cloudflared`（测试可注入）。 */
function cacheRoot(options = {}) {
  return options.cacheRoot || path.join(dshHome(), 'cloudflared');
}

/** 某一版本 + 平台的缓存目录。 */
function cacheDirOf(options = {}) {
  const version = options.version || CLOUDFLARED_VERSION;
  const platform = options.platformId || platformId(options.platform, options.arch);
  if (!platform) return null;
  return path.join(cacheRoot(options), version, platform);
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function isFile(target) {
  try { return fs.statSync(target).isFile(); } catch { return false; }
}

function cacheMetaPath(dir) {
  return path.join(dir, CACHE_META_FILE);
}

/**
 * 该版本钉死的那份可执行文件 sha256：`.tgz` 看 `binSha256`，裸二进制就是资产本身的 sha256。
 * 两者都没有（新平台忘了填）返回空串，调用方按「复核不了」处理。
 */
function pinnedBinarySha(asset) {
  const pinned = asset.archive === 'binary' ? asset.sha256 : asset.binSha256;
  return typeof pinned === 'string' && /^[0-9a-f]{64}$/.test(pinned) ? pinned : '';
}

/** 把落盘记录写回去：缓存命中复核通过后补写，下次就不用再读整份算哈希。 */
function writeCacheMeta(dir, bytes, digest) {
  try { fs.writeFileSync(cacheMetaPath(dir), JSON.stringify({ bytes, sha256: digest })); } catch { /* 写不下就下次再补 */ }
}

/**
 * 缓存里的那份二进制是不是当初落盘的那一份。
 *
 * 正式目录只在验证通过后由暂存 rename 换上，但跨盘/EPERM 退路 cpSync 被中断会留下半截文件，
 * 事后没有任何标记可辨。所以落盘时把尺寸与 sha256 记在同目录，命中时先比尺寸（不符直接判坏，
 * 不必读整份），尺寸一致再核 sha256。
 *
 * 记录缺失不算直接判坏：0.5.205 之前落盘的缓存根本没这条记录，判坏等于让每台升级上来的机器
 * 重下几十 MB。缺记录时按该版本钉死的 sha256 复核，对得上就补写记录继续用，只有内容确实不符
 * 才删掉重下。
 */
function cachedBinaryOk(binaryPath, dir, asset) {
  let meta = null;
  try { meta = JSON.parse(fs.readFileSync(cacheMetaPath(dir), 'utf8')); } catch { meta = null; }
  let stat;
  try { stat = fs.statSync(binaryPath); } catch { return false; }
  if (!stat.isFile()) return false;
  const expected = meta && typeof meta === 'object' && typeof meta.sha256 === 'string' ? meta.sha256 : '';
  if (/^[0-9a-f]{64}$/.test(expected)) {
    if (Number(meta.bytes) !== stat.size) return false;
    try { return sha256Hex(fs.readFileSync(binaryPath)) === expected; } catch { return false; }
  }
  const pinned = pinnedBinarySha(asset);
  if (!pinned) return false;
  let digest;
  try { digest = sha256Hex(fs.readFileSync(binaryPath)); } catch { return false; }
  if (digest !== pinned) return false;
  writeCacheMeta(dir, stat.size, digest);
  return true;
}

function dropCachedFiles(binaryPath, dir) {
  for (const file of [binaryPath, cacheMetaPath(dir)]) {
    try { fs.rmSync(file, { force: true }); } catch { /* 下一次下载会整目录换掉 */ }
  }
}

/** 命中才算缓存；文件在但复核不过就删掉，让调用方走下载。 */
function takeCachedBinary(dir, asset) {
  const binaryPath = path.join(dir, asset.bin);
  if (!isFile(binaryPath)) return null;
  if (cachedBinaryOk(binaryPath, dir, asset)) return binaryPath;
  dropCachedFiles(binaryPath, dir);
  return null;
}

/**
 * 在 PATH 里找一个可执行文件。
 *
 * `PATH` 分隔符跟随平台（Windows 是 `;`，其余是 `:`）；只判「在、且是普通文件」，不判可执行位
 * ——Windows 上没有可执行位那一说，而 POSIX 上用户既然把它放进 PATH，基本就是能跑的。
 */
function findOnPath(binName, options = {}) {
  const env = options.env || process.env;
  const platform = options.platform;
  const raw = env.PATH || env.Path || '';
  const sep = platform === 'win32' || path.delimiter === ';' ? ';' : path.delimiter;
  for (const dir of raw.split(sep)) {
    if (!dir) continue;
    const candidate = path.join(dir, binName);
    if (isFile(candidate)) return candidate;
  }
  return null;
}

/**
 * 用户已经有的 cloudflared（优先级最高）。
 *
 * ① 面板/调用方指定的路径（`options.binaryPath`，来自设置项）或环境变量 `DSHM_CLOUDFLARED_BIN`；
 * ② 系统 PATH 里的 cloudflared。
 * 都没有返回 null。这里不关心平台资产表——用户给了就直接用。
 */
function resolveInstalled(options = {}) {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  let configured = typeof options.binaryPath === 'string' ? options.binaryPath : '';
  if (!configured) {
    try { configured = localPathProvider() || ''; } catch { configured = ''; }
  }
  if (configured && typeof configured === 'string' && isFile(configured)) {
    return { path: configured, source: 'configured' };
  }
  const override = env.DSHM_CLOUDFLARED_BIN;
  if (typeof override === 'string' && override && isFile(override)) {
    return { path: override, source: 'env' };
  }
  const binName = options.bin || (platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
  const found = findOnPath(binName, { env, platform });
  if (found) return { path: found, source: 'path' };
  return null;
}

/** 从 tar.gz 里读出名为 `basename` 的那个文件（只挑这一个，别的不要）。 */
function extractTarGzEntry(input, basename) {
  const zlib = require('node:zlib');
  const tar = input.length >= 2 && input[0] === 0x1f && input[1] === 0x8b ? zlib.gunzipSync(input) : input;
  const str = (buf, start, length) => {
    const slice = buf.subarray(start, start + length);
    const zero = slice.indexOf(0);
    return (zero === -1 ? slice : slice.subarray(0, zero)).toString('utf8');
  };
  const BLOCK = 512;
  let offset = 0;
  while (offset + BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK);
    if (header.every((byte) => byte === 0)) break;
    const name = str(header, 0, 100);
    const prefix = str(header, 345, 155);
    const sizeText = str(header, 124, 12).trim();
    const size = sizeText ? Number.parseInt(sizeText, 8) : 0;
    const type = String.fromCharCode(header[156]) || '0';
    const start = offset + BLOCK;
    const end = start + (Number.isFinite(size) ? size : 0);
    if (end > tar.length) throw new Error(`压缩包被截断：条目 ${name || '(无名)'} 声明的长度超出文件`);
    const full = prefix ? `${prefix}/${name}` : name;
    if ((type === '0' || type === '\u0000') && path.basename(full) === basename) {
      return Buffer.from(tar.subarray(start, end));
    }
    offset = start + Math.ceil((Number.isFinite(size) ? size : 0) / BLOCK) * BLOCK;
  }
  throw new Error(`压缩包里没有找到 ${basename}`);
}

/** 按 `archive` 类型从下载到的字节里挑出可执行文件；裸二进制直接用整份响应体。 */
function extractEntry(buffer, asset) {
  return asset.archive === 'tar.gz' ? extractTarGzEntry(buffer, asset.bin) : buffer;
}

/** macOS 上尽力摘掉 quarantine 标记；摘不掉（没有 xattr / 本来没有该属性）也不阻断。 */
function clearQuarantine(target, platform) {
  if (platform !== 'darwin') return;
  try {
    require('node:child_process').execFileSync('xattr', ['-d', 'com.apple.quarantine', target], { stdio: 'ignore' });
  } catch { /* 没有该属性或系统不带 xattr：留着也不影响执行 */ }
}

/**
 * 下一份资产：流式写暂存、整包校验，从落盘文件解包，只把可执行文件交给 `dir`。
 *
 * 半截文件留在暂存的 `.download` 里供下一源按 Range 续；校验不符时底层已把它删掉，
 * 坏字节绝不会走到解包与正式缓存。可执行位与去 quarantine 一并处理。
 */
async function downloadTo({ url, asset, dir, platform, fetchImpl, idleMs, hardMs, partialBytes = 0, onProgress, setTimeoutImpl, clearTimeoutImpl }) {
  const partial = path.join(dir, '.download');
  fs.mkdirSync(dir, { recursive: true });
  const result = await downloadAssetToFile({
    url,
    targetPath: partial,
    fetchImpl,
    idleMs,
    hardMs,
    partialBytes,
    expectedSha256: asset.sha256,
    onProgress,
    setTimeoutImpl,
    clearTimeoutImpl,
  });
  if (!result.ok) {
    if (result.code === 'checksum') throw codedError('checksum', `cloudflared 校验失败：${result.message}`);
    const error = codedError('download-failed', result.timedOut ? result.message : `下载 cloudflared 失败：${result.message}`);
    error.partialBytes = result.partialBytes;
    throw error;
  }
  let binary;
  try {
    // 解包从落盘文件读：下载阶段不再把整包攒在内存里。
    binary = extractEntry(fs.readFileSync(result.path), asset);
  } catch (error) {
    throw codedError('extract-failed', `解包 cloudflared 失败：${error && error.message ? error.message : error}`);
  }
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, asset.bin);
  fs.writeFileSync(dest, binary);
  // 记录这份落盘二进制的尺寸与 sha256，缓存命中时据此复核。
  writeCacheMeta(dir, binary.length, sha256Hex(binary));
  // 可执行位只在 POSIX 有意义；Windows 上 chmod 只改只读标记，别去碰。
  if (platform !== 'win32') {
    try { fs.chmodSync(dest, 0o755); } catch { /* 权限位没打上也不至于跑不了 */ }
  }
  clearQuarantine(dest, platform);
  try { fs.rmSync(partial, { force: true }); } catch { /* 成功落盘后不留半截包 */ }
  return dest;
}

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** 把目录换成目标目录；同盘 rename，跨盘退回复制再删（与 OTA 那条同一套兜底）。 */
function moveDir(src, dst) {
  try {
    fs.renameSync(src, dst);
    return;
  } catch (error) {
    const code = error && error.code;
    if (!['EXDEV', 'EPERM', 'EACCES', 'ENOTEMPTY', 'EEXIST'].includes(code)) throw error;
  }
  fs.rmSync(dst, { recursive: true, force: true });
  fs.cpSync(src, dst, { recursive: true });
  fs.rmSync(src, { recursive: true, force: true });
}

/** 换目录时「目标被占用」这类系统码：多半是兜底隧道还开着，cloudflared 正被进程占着。 */
const BUSY_FS_CODES = ['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY', 'EEXIST', 'EXDEV'];

/**
 * 把下好并校验过的暂存目录整目录换到正式缓存目录。
 *
 * 这一步失败和下载源没关系：换几条镜像都是同一个本地目录，所以单独带 `cache-busy` /
 * `cache-install-failed` 往上抛，由调用方一句人话交代，不进「N 个源均失败」那张清单。
 */
function replaceCacheDir(staging, dir) {
  try {
    fs.rmSync(path.join(staging, '.meta'), { force: true });
  } catch { /* 没有就算了 */ }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    moveDir(staging, dir);
  } catch (error) {
    const code = (error && error.code) || '';
    if (BUSY_FS_CODES.includes(code)) {
      throw codedError('cache-busy', `cloudflared 缓存换不上（${code}）：先关掉兜底隧道再重试`);
    }
    const detail = error && error.message ? error.message : String(error);
    throw codedError('cache-install-failed', `cloudflared 缓存换不上（${detail}）：检查磁盘空间和目录权限后重试`);
  }
}

/** 成功后清掉**其它版本目录**的缓存，失败不影响主流程。只清版本号样式的目录，别动同目录下的配置/标记。 */
function pruneOldVersions(root, currentVersion) {
  let names;
  try { names = fs.readdirSync(root); } catch { return; }
  for (const name of names) {
    if (name === currentVersion || !/^\d+\.\d+\.\d+/.test(name)) continue;
    try { fs.rmSync(path.join(root, name), { recursive: true, force: true }); } catch { /* 占着就下次再清 */ }
  }
}

/** 同一平台的并发触发合并成一次下载。 */
function withLock(key, task) {
  const existing = inflight.get(key);
  if (existing) return existing;
  const promise = Promise.resolve().then(task).finally(() => inflight.delete(key));
  inflight.set(key, promise);
  return promise;
}

/** runner 认定二进制本身坏了（秒退 / 段错误）：作废缓存，下一次 ensure 必须重新下载。 */
function invalidateCachedBinary(binaryPath) {
  if (typeof binaryPath !== 'string' || !binaryPath) return false;
  const binaryExisted = isFile(binaryPath);
  dropCachedFiles(binaryPath, path.dirname(binaryPath));
  return binaryExisted;
}

/**
 * 拿到一份可用的 cloudflared。
 *
 * @returns {Promise<{path:string, version:string|null, source:'env'|'path'|'cache'|'download'}>}
 *   失败时抛带 `code` 的错误：`unsupported-platform` / `checksum` / `download-failed`。
 *
 * 选项中可注入（测试用）：platform/platformId、arch、env、cacheRoot、version、asset、baseUrl、fetchImpl、
 * offline（true = 不允许联网，只认已有/缓存）。
 */
async function ensureCloudflared(options = {}) {
  const platform = options.platformId || platformId(options.platform, options.arch);
  const version = options.version || CLOUDFLARED_VERSION;

  // ① 用户自己有的（显式路径 / PATH）：平台认不出也先认这一份。
  const installed = resolveInstalled(options);
  if (installed) {
    return { path: installed.path, version: null, source: installed.source };
  }

  // ② 平台/资产：认不出就不猜。
  const asset = options.asset || (platform ? ASSETS[platform] : null);
  if (!platform || !asset) {
    throw codedError('unsupported-platform', `这台机器（${options.platform || process.platform}/${options.arch || process.arch}）不在支持的平台上，装不了 cloudflared`);
  }

  const dir = options.cacheRoot
    ? path.join(options.cacheRoot, version, platform)
    : cacheDirOf({ ...options, platformId: platform, version });
  const binaryPath = path.join(dir, asset.bin);
  // ③ 缓存命中（先复核落盘时记下的尺寸与 sha256）。
  const cached = takeCachedBinary(dir, asset);
  if (cached) {
    return { path: cached, version, source: 'cache' };
  }

  // ④ 要联网：不允许就直接回，别让调用方等超时。
  if (options.offline) {
    throw codedError('download-failed', '本机没有找到 cloudflared，且当前不允许联网下载');
  }

  return withLock(platform, async () => {
    // 排队期间可能已经被别的调用拉好了，再确认一次。
    const cachedNow = takeCachedBinary(dir, asset);
    if (cachedNow) {
      return { path: cachedNow, version, source: 'cache' };
    }
    const root = options.cacheRoot || cacheRoot(options);
    // 固定暂存目录：一次 ensure 超时失败后，半截包留在这里，下次（含下次进程启动）接着发 Range。
    const staging = partialDirOf(root, version, platform);
    const prepared = preparePartial(staging, `${asset.file}:${asset.sha256}`);
    const bases = baseUrlsOf(options);
    const attempts = [];
    // 每源各拿一份完整时限：旧做法把总预算均分，慢一点的大包每源都只跑十几秒。
    // 空闲时限收到数据就续时，硬上限防慢速滴漏；半截文件跨源续传，坏字节仍整包校验。
    const idleMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DOWNLOAD_TIMEOUT_MS;
    const hardMs = Number(options.maxMs) > 0 ? Number(options.maxMs) : Math.max(idleMs * 5, 60_000);
    let partialBytes = prepared.partialBytes;
    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
    let lastError = null;
    for (const base of bases) {
      const url = `${String(base).replace(/\/+$/, '')}/${asset.file}`;
      try {
        await downloadTo({ url, asset, dir: staging, platform, fetchImpl: options.fetchImpl, idleMs, hardMs,
          partialBytes, onProgress, setTimeoutImpl: options.setTimeoutImpl, clearTimeoutImpl: options.clearTimeoutImpl });
        // 二进制已由 downloadTo 写进暂存（含尺寸/校验记录）；先摘掉下载标记，再整目录原子换上。
        replaceCacheDir(staging, dir);
        pruneOldVersions(root, version);
        prunePartials(root, version, platform);
        return { path: binaryPath, version, source: 'download' };
      } catch (error) {
        // 本地缓存目录换不上，换哪条镜像都一样；别把它混进「源失败」里，也别再白试后面的源。
        if (error && (error.code === 'cache-busy' || error.code === 'cache-install-failed')) throw error;
        lastError = error;
        const reason = error && error.message ? error.message : String(error);
        attempts.push(reason.replace(/^下载 cloudflared 失败：/, ''));
        // 只有传输中断留下的半截包才续传；校验不符 / 错误页那一半已被删掉。
        partialBytes = Number(error && error.partialBytes) > 0 ? error.partialBytes : 0;
      }
    }
    if (bases.length === 1 && lastError) throw codedError(lastError.code || 'download-failed', lastError.message || String(lastError));
    throw codedError('download-failed', `下载 cloudflared 失败：${attempts.length} 个源均失败（${attempts.join('；')}）`);
  });
}

module.exports = {
  CLOUDFLARED_VERSION,
  ASSETS,
  DEFAULT_BASE_URL,
  MIRROR_BASE_URLS,
  baseUrlsOf,
  fetchErrorMessage,
  platformId,
  cacheRoot,
  cacheDirOf,
  resolveInstalled,
  setCloudflaredLocalPathProvider,
  findOnPath,
  extractTarGzEntry,
  ensureCloudflared,
  invalidateCachedBinary,
  CACHE_META_FILE,
};
