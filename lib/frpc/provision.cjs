// 本次改动：反馈 9337:27084 —— 缓存命中须文件存在且大小 > 0，安全软件清成 0 字节的 frpc 视作缺失重下；inspect 同步按该判据报不可用。
// 本次改动：导出 extractEntry，阿里云 CLI 预取复用同一套纯 Node 解包，不再依赖系统 tar。
// 本次改动：换入缓存从「下载失败」里拆出来（复用 shared/binary-download 的 replaceCacheDir）：
// 落盘被安全软件/索引占着时先短重试，仍失败就报「缓存装不进去」的人话，不换源重下。
// 本次改动：frpc 先认随插件安装的平台包（dsh-mobile-frpc-<平台>），没有再从 npmmirror 拉同名包，
// 最后才回 GitHub 与代理；国内默认路径不再碰 GitHub。二进制单独钉 sha256，换源不放松校验。
// 本次改动：缓存/已装 frpc 启动即退时提供同目录稳定备用名，只复制已落盘字节、不重新下载。
// frpc 下载：每源一份完整时限 + 流式落盘 + 按 Range 续传，坏校验不阻断后续镜像。
// 2026-12-09：反馈 3113 —— 暂存目录按版本/平台固定，失败保留半截包供下次续传；状态可回传已下载/总字节。
'use strict';

// 2026-11-18：下载加国内镜像回退（官方不通自动换源，仍按同一份 sha256 校验），失败文案挖出 cause 真话。

/**
 * 在用户电脑上「弄到一份能用的 frpc」：先看用户自己有没有、有没有缓存，都没有就按平台从官方
 * release 拉一份、校验、解包、落到缓存目录。只做「拿到可执行文件」，怎么起、连哪台服务器留给
 * 调用方；frpc 是第三方二进制，不打进 npm 包（每个平台一个包，维护不动），也不能指望用户自己装。
 *
 * 三条来源按优先级：`DSHM_FRPC_BIN` / PATH 已有的直接用；按「版本 + 平台」的缓存；从官方
 * release 下载、sha256 过了才解包落盘。国内常连不上 GitHub，会依次回退几条公开加速镜像 ——
 * 镜像只换传输路径，同一份资产、同一份钉死的 sha256，校验不符当场拒掉，不因「换源」放松验证。
 *
 * 失败一律走返回值（`{ ok: false, reason, message }`），从不抛给调用方：弄不到就等于「这台机器
 * 没有 frpc」，插件其它功能不受影响；全源不通时逐条列出底层原因（从 undici 的 `cause` 里挖）。
 * 纯 Node，不依赖系统 tar/unzip：.tar.gz 与 .zip 都在本文件里手写解包，只挑出 frpc 可执行文件。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { dshHome } = require('../shared/paths.js');
const {
  downloadAssetToFile, fetchErrorMessage, partialDirOf, preparePartial, prunePartials, replaceCacheDir,
} = require('../shared/binary-download.cjs');

/** 钉死的 frp 版本。换版本时改这一个常量，并把下面的文件名与 sha256 一起更新。 */
const FRP_VERSION = '0.72.0';

/**
 * 官方 release 的下载根；国内常连不上，下面挂着几条公开加速镜像，按顺序回退。
 * 只换「同一份字节的传输路径」，资产与 sha256 不变——镜像给错内容照样在校验那步被拒。
 * 镜像是第三方服务，会失效也会变，所以做成一张可替换的表，且永远最后才动失败文案。
 */
const DEFAULT_BASE_URL = `https://github.com/fatedier/frp/releases/download/v${FRP_VERSION}`;

const MIRROR_BASE_URLS = [
  `https://gh-proxy.com/https://github.com/fatedier/frp/releases/download/v${FRP_VERSION}`,
  `https://ghfast.top/https://github.com/fatedier/frp/releases/download/v${FRP_VERSION}`,
  `https://ghproxy.net/https://github.com/fatedier/frp/releases/download/v${FRP_VERSION}`,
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
 * `file` 是官方 release 里那个压缩包的名字，`archive` 决定用哪种解包，`bin` 是包内可执行名，
 * `sha256` 是官方发布的校验值（写死在这里，防的是「下到的包被换掉」，而不是防文件坏）。
 * 只列我们真正支持的平台；不在表里的（FreeBSD、32 位等）一律当「不支持」，不猜。
 */
const ASSETS = {
  'darwin-x64': { file: `frp_${FRP_VERSION}_darwin_amd64.tar.gz`, archive: 'tar.gz', bin: 'frpc', sha256: '60439dc6bf794c4182a1a4cac147d642f839d55201607208979eb23aecd09be9', binSha256: '64b7422a5a497191aa96b509eae3c6acedfd24ba163aebea25ddce444f2ea5f4' },
  'darwin-arm64': { file: `frp_${FRP_VERSION}_darwin_arm64.tar.gz`, archive: 'tar.gz', bin: 'frpc', sha256: '6e8576c5b6b9914a86850f6ff4fb81c5a09e706f91f70f64d5f398558bdc9db8', binSha256: '92f72de7473ca7918f9381e4e467495f4047413f706ee4756582a90706563980' },
  'linux-x64': { file: `frp_${FRP_VERSION}_linux_amd64.tar.gz`, archive: 'tar.gz', bin: 'frpc', sha256: 'daf719b32ca2778770bb92955e231a07414d754378b9af328aa2642862479804', binSha256: '522352244a4872beaa0ad6fa136c8cc8d2e993e72bcf49f9c8a1d9683770d80e' },
  'linux-arm64': { file: `frp_${FRP_VERSION}_linux_arm64.tar.gz`, archive: 'tar.gz', bin: 'frpc', sha256: '02180b857480302fd934e9ddbd50fe2f73229f99062f88756abc6de9df5e95cf', binSha256: 'b92f35651f25c45a414542d72150474688b6320af03192febcb418e0b4cf2644' },
  'win32-x64': { file: `frp_${FRP_VERSION}_windows_amd64.zip`, archive: 'zip', bin: 'frpc.exe', sha256: '5197c1b69564089cdc229fc1260a0e25db1e722b1b7db45fe1542c3c43edf9ae', binSha256: 'b8580b916ecb2e27ecc348bc67bc8b93b0e65266f85fd5d703e2f2f69862b089' },
  'win32-arm64': { file: `frp_${FRP_VERSION}_windows_arm64.zip`, archive: 'zip', bin: 'frpc.exe', sha256: 'e4b83b66c4045971dd9a47cdef16dd02af471aaa6667dd303e63b1a669162927', binSha256: '454e74f2d351272d14b7fe002f4771f21f702d178ce3b252bd6b17b93868c656' },
};

/**
 * 随插件安装的平台包：`dsh-mobile-frpc-<平台>`，版本号直接用 frp 版本。
 * 包内只有一份 frpc；装上了就不必再联网。安装器忽略可选依赖时，再从 npm 镜像拉同一个包。
 */
function platformPackageName(platform) {
  return `dsh-mobile-frpc-${platform}`;
}

const REGISTRY_BASE = () => process.env.DSHM_FRPC_REGISTRY || 'https://registry.npmmirror.com';

function packageTarballUrl(platform, version) {
  const name = platformPackageName(platform);
  return `${REGISTRY_BASE().replace(/\/+$/, '')}/${name}/-/${name}-${version}.tgz`;
}

/** 平台包装出来的那份；校验不过当没有。 */
function resolvePackagedFrpc(platform, asset) {
  const pkg = platformPackageName(platform);
  try {
    // 可选依赖装在插件自己这份 node_modules 里；按本模块位置解析，嵌套与 hoisted 布局都能命中。
    const manifest = require.resolve(`${pkg}/package.json`);
    const candidate = path.join(path.dirname(manifest), asset.bin);
    if (!isFile(candidate)) return '';
    if (sha256Hex(fs.readFileSync(candidate)) !== asset.binSha256) return '';
    return candidate;
  } catch { return ''; }
}

/** 装好的平台包直接复制进缓存：runner 与备用名要的是固定路径，插件换包时也不会被 rename 卡住。 */
function installPackagedFrpc(packaged, dir, asset) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, asset.bin);
    // 先写临时名再换名：复制被打断时不能留一个半截文件被当成缓存命中。
    const staging = `${dest}.staging-${process.pid}`;
    fs.copyFileSync(packaged, staging);
    fs.renameSync(staging, dest);
    if (process.platform !== 'win32') {
      try { fs.chmodSync(dest, 0o755); } catch { /* 权限位没打上也不至于跑不了 */ }
    }
    return dest;
  } catch {
    try { fs.rmSync(path.join(dir, `${asset.bin}.staging-${process.pid}`), { force: true }); } catch { /* 清不掉也不当缓存 */ }
    return '';
  }
}

/**
 * 没有平台包时从 npm 镜像拉同一个包：国内默认走 npmmirror（阿里云的 npm 镜像），
 * 拉到的 tarball 解开只取 frpc，按钉死的二进制 sha256 复核。404 / 网络失败都返回 null，
 * 交给后面的 GitHub 源，不把这条路做成硬依赖。
 */
async function fetchRegistryBinary(platform, version, asset, dir, { fetchImpl = fetch } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('timeout')), 120_000);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const res = await fetchImpl(packageTarballUrl(platform, version), { signal: controller.signal });
    if (!res.ok) return null;
    const buffer = Buffer.from(await res.arrayBuffer());
    const binary = extractTarGzEntry(buffer, asset.bin);
    if (sha256Hex(binary) !== asset.binSha256) return null;
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, asset.bin);
    const staging = `${dest}.staging-${Date.now()}`;
    fs.writeFileSync(staging, binary);
    fs.renameSync(staging, dest);
    if (process.platform !== 'win32') {
      try { fs.chmodSync(dest, 0o755); } catch { /* 同上 */ }
    }
    return dest;
  } catch { return null; } finally { clearTimeout(timer); }
}

/**
 * 单个下载源时限：这是**空闲**时限，收到数据就重新计时；另有一道硬上限防止慢速滴漏无限拖。
 * frp 的包十来 MB，从连接开始算 120 秒太紧，按空闲算就够用了。
 */
const DOWNLOAD_TIMEOUT_MS = 120_000;

/** 同一平台同一时刻只拉一次：多个入口同时触发时共用同一个 Promise。 */
const inflight = new Map();

/**
 * 面板指定的本机 frpc 路径由装配层注入。runner 可能被稳定外壳跨代持有，这里保留一个
 * 注入口，换代时只换取值器，不用动外壳那半边。
 */
let localPathProvider = () => '';
function setFrpcLocalPathProvider(fn) {
  localPathProvider = typeof fn === 'function' ? fn : () => '';
}

/** 这台机器对应哪个平台（与 tailcat 的 `platformId` 同一套命名）。不支持就返回 undefined。 */
function platformId(platform = process.platform, arch = process.arch) {
  const os = platform === 'win32' ? 'win32' : platform;
  const cpu = arch === 'x64' ? 'x64' : arch === 'arm64' ? 'arm64' : arch;
  const id = `${os}-${cpu}`;
  return Object.prototype.hasOwnProperty.call(ASSETS, id) ? id : undefined;
}

/** 缓存根：`<DSH 数据目录>/frpc`（测试可注入）。 */
function cacheRoot(options = {}) {
  return options.cacheRoot || path.join(dshHome(), 'frpc');
}

/** 某一版本 + 平台的缓存目录。 */
function cacheDirOf(options = {}) {
  const version = options.version || FRP_VERSION;
  const platform = options.platformId || platformId(options.platform, options.arch);
  if (!platform) return null;
  return path.join(cacheRoot(options), version, platform);
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function fail(reason, message) {
  return { ok: false, reason, message };
}

function isFile(target) {
  try { return fs.statSync(target).isFile(); } catch { return false; }
}

/** 缓存命中判据：普通文件且非空；被安全软件清成 0 字节的当缺失，触发重下。 */
function isUsableCacheFile(target) {
  try {
    const stat = fs.statSync(target);
    return stat.isFile() && stat.size > 0;
  } catch { return false; }
}

/**
 * 同一目录下的稳定备用名：`frpc` → `frpc-alt`、`frpc.exe` → `frpc-alt.exe`。
 * 名字固定，同一份字节只落一次，不随失败次数堆出新文件。
 */
function alternateBinaryPath(binaryPath) {
  const source = String(binaryPath || '');
  if (!source) return '';
  const ext = path.extname(source);
  const stem = path.basename(source, ext);
  return path.join(path.dirname(source), `${stem}-alt${ext}`);
}

/**
 * 把已经落盘的同一份字节复制成备用名：有的机器按映像名拦程序，原路径永远起不来，
 * 换个文件名通常就能跑。只复制、不重新下载也不重新校验；复制失败返回空串，
 * 调用方照旧按原路径报错退避，不反噬进程生命周期。
 */
function prepareAlternateBinary(binaryPath) {
  const alt = alternateBinaryPath(binaryPath);
  if (!alt || !isFile(binaryPath)) return '';
  try {
    fs.mkdirSync(path.dirname(alt), { recursive: true });
    fs.copyFileSync(binaryPath, alt);
    if (process.platform !== 'win32') {
      try { fs.chmodSync(alt, 0o755); } catch { /* 执行位改不动也不改变结论 */ }
    }
    return alt;
  } catch { return ''; }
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
 * 用户已经有的 frpc（优先级最高）。
 *
 * ① 面板/调用方指定的路径（`options.binaryPath`，来自设置项）或环境变量 `DSHM_FRPC_BIN`；
 * ② 系统 PATH 里的 frpc。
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
  const override = env.DSHM_FRPC_BIN;
  if (typeof override === 'string' && override && isFile(override)) {
    return { path: override, source: 'configured' };
  }
  const binName = options.bin || (platform === 'win32' ? 'frpc.exe' : 'frpc');
  const found = findOnPath(binName, { env, platform });
  if (found) return { path: found, source: 'system' };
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

/** 从 zip 里读出名为 `basename` 的那个文件（只挑这一个）。支持 store(0) 与 deflate(8)。 */
function extractZipEntry(input, basename) {
  const zlib = require('node:zlib');
  const u16 = (buf, at) => buf.readUInt16LE(at);
  const u32 = (buf, at) => buf.readUInt32LE(at);
  // 从尾部找中央目录结束记录（EOCD），签名 0x06054b50，后面最多跟 65535 字节注释。
  let eocd = -1;
  const floor = Math.max(0, input.length - 22 - 0xffff);
  for (let at = input.length - 22; at >= floor; at -= 1) {
    if (u32(input, at) === 0x06054b50) { eocd = at; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 zip：找不到中央目录');
  const total = u16(input, eocd + 10);
  let cursor = eocd;
  // 中央目录在 EOCD 前面；从「中央目录偏移」开始逐条扫更稳。
  const centralOffset = u32(input, eocd + 16);
  let at = centralOffset;
  for (let index = 0; index < total; index += 1) {
    if (u32(input, at) !== 0x02014b50) throw new Error('zip 中央目录损坏');
    const method = u16(input, at + 10);
    const compressedSize = u32(input, at + 20);
    const nameLen = u16(input, at + 28);
    const extraLen = u16(input, at + 30);
    const commentLen = u16(input, at + 32);
    const localOffset = u32(input, at + 42);
    const name = input.subarray(at + 46, at + 46 + nameLen).toString('utf8');
    if (path.basename(name.replace(/\\/g, '/')) === basename) {
      if (u32(input, localOffset) !== 0x04034b50) throw new Error('zip 本地头损坏');
      const localNameLen = u16(input, localOffset + 26);
      const localExtraLen = u16(input, localOffset + 28);
      const dataStart = localOffset + 30 + localNameLen + localExtraLen;
      const raw = input.subarray(dataStart, dataStart + compressedSize);
      if (method === 0) return Buffer.from(raw);
      if (method === 8) return zlib.inflateRawSync(raw);
      throw new Error(`zip 用了不支持的压缩方式：${method}`);
    }
    at += 46 + nameLen + extraLen + commentLen;
    cursor = at;
  }
  throw new Error(`压缩包里没有找到 ${basename}`);
}

/** 按 `archive` 类型从解出的字节里挑出可执行文件。 */
function extractEntry(buffer, asset) {
  return asset.archive === 'zip'
    ? extractZipEntry(buffer, asset.bin)
    : extractTarGzEntry(buffer, asset.bin);
}

/**
 * 下一份资产：流式写暂存、整包校验，从落盘文件解包，只把可执行文件交给 `dir`。
 *
 * 半截文件留在暂存的 `.download` 里供下一源按 Range 续；校验不符时底层已把它删掉，
 * 坏字节绝不会走到解包与正式缓存。
 */
async function downloadTo({ url, asset, dir, fetchImpl, idleMs, hardMs, partialBytes = 0, onProgress, setTimeoutImpl, clearTimeoutImpl }) {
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
    if (result.code === 'checksum') throw codedError('checksum', `frpc 校验失败：${result.message}`);
    const error = codedError('download-failed', result.timedOut ? result.message : `下载 frpc 失败：${result.message}`);
    error.partialBytes = result.partialBytes;
    throw error;
  }
  let binary;
  try {
    // 解包从落盘文件读：下载阶段不再把整包攒在内存里。
    binary = extractEntry(fs.readFileSync(result.path), asset);
  } catch (error) {
    throw codedError('extract-failed', `解包 frpc 失败：${error && error.message ? error.message : error}`);
  }
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, asset.bin);
  fs.writeFileSync(dest, binary);
  // 可执行位只在 POSIX 有意义；Windows 上 chmod 只改只读标记，别去碰。
  if (process.platform !== 'win32') {
    try { fs.chmodSync(dest, 0o755); } catch { /* 权限位没打上也不至于跑不了 */ }
  }
  try { fs.rmSync(partial, { force: true }); } catch { /* 成功落盘后不留半截包 */ }
  return dest;
}

function codedError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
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

/**
 * 拿到一份可用的 frpc。
 *
 * @returns {Promise<{ok:true, path:string, source:'configured'|'system'|'cache'|'downloaded', version:string|null, platform:string}
 *   | {ok:false, reason:string, message:string}>}
 *
 * 选项中可注入（测试用）：platform/platformId、arch、env、cacheRoot、version、asset、baseUrl、fetchImpl、
 * offline（true = 不允许联网，只认已有/缓存）。
 */
async function ensureFrpc(options = {}) {
  const platform = options.platformId || platformId(options.platform, options.arch);
  const version = options.version || FRP_VERSION;

  // ① 用户自己有的（显式路径 / PATH）：平台认不出也先认这一份。
  const installed = resolveInstalled(options);
  if (installed) {
    return { ok: true, path: installed.path, source: installed.source, version: null, platform: platform || null };
  }

  // ② 平台/资产：认不出就不猜。
  const asset = options.asset || (platform ? ASSETS[platform] : null);
  if (!platform || !asset) {
    return fail('unsupported-platform', `这台机器（${options.platform || process.platform}/${options.arch || process.arch}）不在支持的平台上，装不了 frpc`);
  }

  const dir = options.cacheRoot
    ? path.join(options.cacheRoot, version, platform)
    : cacheDirOf({ ...options, platformId: platform, version });
  const binaryPath = path.join(dir, asset.bin);
  // ③ 缓存命中。
  if (isUsableCacheFile(binaryPath)) {
    return { ok: true, path: binaryPath, source: 'cache', version, platform };
  }

  // ③½ 随插件安装的平台包：只复制已校验的字节，不联网。
  const packaged = resolvePackagedFrpc(platform, asset);
  if (packaged) {
    if (installPackagedFrpc(packaged, dir, asset)) {
      return { ok: true, path: binaryPath, source: 'package', version, platform };
    }
  }

  // ④ 要联网：不允许就直接回，别让调用方等超时。
  if (options.offline) {
    return fail('offline', '本机没有找到 frpc，且当前不允许联网下载');
  }

  return withLock(platform, async () => {
    // 排队期间可能已经被别的调用拉好了，再确认一次。
    if (isUsableCacheFile(binaryPath)) {
      return { ok: true, path: binaryPath, source: 'cache', version, platform };
    }
    // 平台包没装上的情况：先从 npm 镜像取同名包（国内默认），不行再走 GitHub 与代理。
    // 显式钉死单一源（baseUrl）或调用方自己注入 fetch 时跳过这一跳，便于测试与部署方复现；
    // registry:true 可以强制开启（专门的用例用）。
    const allowRegistry = options.registry === true
      || (options.registry !== false && !options.baseUrl && !options.fetchImpl);
    if (allowRegistry) {
      const fromRegistry = await fetchRegistryBinary(platform, version, asset, dir, { fetchImpl: options.fetchImpl });
      if (fromRegistry) {
        return { ok: true, path: fromRegistry, source: 'registry', version, platform };
      }
    }
    const root = options.cacheRoot || cacheRoot(options);
    // 固定暂存目录：一次 ensure 超时失败后，半截包留在这里，下次（含下次进程启动）接着发 Range。
    const staging = partialDirOf(root, version, platform);
    const prepared = preparePartial(staging, `${asset.file}:${asset.sha256}`);
    const bases = baseUrlsOf(options);
    const attempts = [];
    // 每源各拿一份完整时限：旧做法把总预算均分，首源刚连上就被掐断，后源才有时间。
    // 时限是空闲时限（收到数据就续时），另设硬上限防慢速滴漏；半截文件跨源续传。
    const idleMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DOWNLOAD_TIMEOUT_MS;
    const hardMs = Number(options.maxMs) > 0 ? Number(options.maxMs) : Math.max(idleMs * 5, 60_000);
    let partialBytes = prepared.partialBytes;
    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
    let lastError = null;
    try {
      for (const base of bases) {
        const url = `${String(base).replace(/\/+$/, '')}/${asset.file}`;
        try {
          await downloadTo({ url, asset, dir: staging, fetchImpl: options.fetchImpl, idleMs, hardMs,
            partialBytes, onProgress, setTimeoutImpl: options.setTimeoutImpl, clearTimeoutImpl: options.clearTimeoutImpl });
        } catch (error) {
          lastError = error;
          const reason = error && error.message ? error.message : String(error);
          attempts.push(reason.replace(/^下载 frpc 失败：/, ''));
          // 只有传输中断留下的半截包才续传；校验不符 / 错误页那一半已被删掉。
          partialBytes = Number(error && error.partialBytes) > 0 ? error.partialBytes : 0;
          continue;
        }
        // 字节已经下完并校验过，剩下的只是把暂存目录换进正式缓存。这一步与下载源无关：
        // 被安全软件/索引占着就短重试，仍不行交给外层报「缓存装不进去」，不换源重下。
        await replaceCacheDir(staging, dir, {
          fsImpl: fs,
          label: 'frpc',
          verb: '装不进去',
          busyHint: '多半是安全软件或文件索引占着缓存目录，放行插件目录或稍后重试',
          failedHint: '检查磁盘空间与目录权限（安全软件也可能占着），放行后稍后重试',
          retryDelaysMs: options.cacheRetryDelaysMs,
        });
        pruneOldVersions(root, version);
        prunePartials(root, version, platform);
        return { ok: true, path: binaryPath, source: 'downloaded', version, platform };
      }
      if (bases.length === 1 && lastError) return fail(lastError.code || 'download-failed', lastError.message || String(lastError));
      return fail('download-failed', `下载 frpc 失败：${attempts.length} 个源均失败（${attempts.join('；')}）`);
    } catch (error) {
      return fail(error && error.code ? error.code : 'download-failed', error && error.message ? error.message : String(error));
    }
  });
}

/**
 * 不联网地看一下现状：当前平台、能不能用、用的是哪一份。给界面/日志用，触发不到下载。
 */
function inspectFrpc(options = {}) {
  const platform = options.platformId || platformId(options.platform, options.arch) || null;
  const asset = (platform && ASSETS[platform]) || null;
  const installed = resolveInstalled(options);
  if (installed) {
    return { ok: true, available: true, source: installed.source, path: installed.path, platform, version: null };
  }
  const version = options.version || FRP_VERSION;
  if (!asset) return { ok: false, available: false, reason: 'unsupported-platform', platform, version };
  const dir = options.cacheRoot ? path.join(options.cacheRoot, version, platform) : cacheDirOf({ ...options, platformId: platform, version });
  const cached = path.join(dir, asset.bin);
  if (isUsableCacheFile(cached)) return { ok: true, available: true, source: 'cache', path: cached, platform, version };
  const packaged = resolvePackagedFrpc(platform, asset);
  if (packaged) return { ok: true, available: true, source: 'package', path: packaged, platform, version };
  return { ok: true, available: false, source: null, path: null, platform, version };
}

module.exports = {
  FRP_VERSION,
  ASSETS,
  DEFAULT_BASE_URL,
  MIRROR_BASE_URLS,
  baseUrlsOf,
  fetchErrorMessage,
  platformId,
  cacheRoot,
  cacheDirOf,
  alternateBinaryPath,
  prepareAlternateBinary,
  resolveInstalled,
  setFrpcLocalPathProvider,
  findOnPath,
  extractEntry,
  extractTarGzEntry,
  extractZipEntry,
  platformPackageName,
  packageTarballUrl,
  resolvePackagedFrpc,
  fetchRegistryBinary,
  ensureFrpc,
  inspectFrpc,
};
