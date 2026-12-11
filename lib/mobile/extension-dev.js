// 整包按平台选打包命令：Windows 没有系统 zip，改用自带 tar（见 pack-directory）。
// 2026-12-12：APP 移除本机年龄声明，metadataOf 不再返回 ageRating。
// 开发包也返回实际声明的用途、来源与能力，供手动安装前确认。
'use strict';

/**
 * 扩展开发包：让手机直接读作者放在电脑上的本地扩展目录（`$DSH_HOME/extension-dev`）。
 *
 * 扩展平时的产物走 App 分发系统，装到手机自己那份扩展目录里；要让作者边写边在手机上看，
 * 得有一个「从电脑现读」的入口。这个目录就是那个入口：一个子目录一个包，`manifest.json`
 * 必须在，目录名即 slug。
 *
 * 能力面只多了「读这一个固定目录」：根写死在 `dshHome()` 下面，路径由 slug 与包内相对
 * 路径拼出来，取文件前先 resolve 再判前缀 —— 不接受的是一份任意路径，不是一个被拼坏的
 * 字符串。仍然不暴露 shell、系统设置、写文件。
 *
 * 坏包一律**静默跳过**而不是报错：作者当前正在编辑的那个包大概率是半成品，它不该让整张
 * 列表变红；超限（20MB / 200 个文件）同理，不列表就是答案。取文件那条才逐个回错误码。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { sendJson } = require('../shared/http-util');
const { dshHome } = require('../shared/paths');
const { metadataOf } = require('./extension-metadata.cjs');
const { packDirectory } = require('./pack-directory');

/** 开发包根目录名。目录不存在时按需建出来 —— 作者要往里放东西。 */
const DEV_ROOT_NAME = 'extension-dev';
/** 目录名直接当 slug 用，所以只认这套字符；别的名字连读都不读。 */
const SLUG_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
/** 整包上限：这是「现读现看」的通道，不是分发管道，太重的包手机也不该整份拉。 */
const MAX_PACKAGE_BYTES = 20 * 1024 * 1024;
// 2026-11-08 从 200 抬到 400：整份网页前端做成的扩展（例如 magpie）光图标就一两百个、
// 按名字动态引用删不得，260 多个文件是常态；400 仍挡得住离谱的大包。
const MAX_PACKAGE_FILES = 400;
/** 单个文件上限：一条 base64 响应要塞进手机内存，再大就该走别的路（发布到分发系统）。 */
const MAX_FILE_BYTES = 8 * 1024 * 1024;

function devRoot() {
  return path.join(dshHome(), DEV_ROOT_NAME);
}

/** 400 信封：与其余移动端接口同形，App 按 code 翻人话。 */
function fail(res, status, code, message) {
  return sendJson(res, status, { ok: false, error: { code, message } });
}

/** manifest 里取一个非空字符串，缺了 / 类型不对 / 空串都退回默认值。 */
function textField(value, fallback) {
  return typeof value === 'string' && value ? value : fallback;
}

function sha256Hex(raw) {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

/**
 * 递归收集包内的普通文件，`path` 是相对包目录的 POSIX 路径。
 *
 * 名字以 `.` 开头的文件与目录一律不看：`.git`、`.DS_Store`、编辑器临时文件都属于作者自
 * 己的现场，不是包内容。超限当场收手返回 false，让调用方把整包丢掉 —— 先收集完再判超限
 * 等于把 500MB 的目录整个哈希一遍。
 */
function collectFiles(directory, acc) {
  let entries;
  try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { return false; }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!collectFiles(full, acc)) return false;
      continue;
    }
    if (!entry.isFile()) continue;
    let raw;
    try { raw = fs.readFileSync(full); } catch { continue; }
    acc.bytes += raw.length;
    acc.files.push({
      path: path.relative(acc.root, full).split(path.sep).join('/'),
      size: raw.length,
      sha256: sha256Hex(raw),
    });
    if (acc.bytes > MAX_PACKAGE_BYTES || acc.files.length > MAX_PACKAGE_FILES) return false;
  }
  return true;
}


/**
 * 收窄清单里那一格 `devServer`：只认本机 / 局域网 / 回环上的 **http** 地址。
 *
 * 为什么要收：这一格让手机直接把远程页面装进扩展页的 WebView —— 地址写歪了，轻则白屏，
 * 重则把一个公网站点放进 App 的扩展沙箱里跑。所以只放行私网与回环、只放行 http，其余一律
 * 当没写（页面退回加载本地那份，作者至少还能看到东西）。
 *
 * 不解 `https`：开发服务器在局域网里基本都是明文 http，本地自签证书在手机上还要另装信任，
 * 为一个调试便利去换一张证书不值得。
 */
function devServerOf(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (raw === '' || raw.length > 200) return null;
  let url;
  try { url = new URL(raw); } catch { return null; }
  if (url.protocol !== 'http:') return null;
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') return null;
  const host = url.hostname;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const octets = ipv4.slice(1).map((part) => Number(part));
    if (octets.some((part) => part > 255)) return null;
    const [a, b] = octets;
    const privateOrLoop =
      a === 127
      || a === 10
      || (a === 192 && b === 168)
      || (a === 172 && b >= 16 && b <= 31);
    return privateOrLoop ? `http://${host}:${url.port || '80'}/` : null;
  }
  // 主机名只认 `.local`（Bonjour 报出来的那台机器），别的名字一律不接：写个 `example.com`
  // 就是一个公网站点，那不是「作者的开发服务器」。
  if (host === 'localhost') return `http://localhost:${url.port || '80'}/`;
  if (/\.local$/i.test(host)) return `http://${host}:${url.port || '80'}/`;
  return null;
}

/**
 * 扫一遍根目录，把每个子目录读成一个包描述。坏 manifest、超限、slug 不合规都直接跳过。
 */
function listPackages(root) {
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return []; }
  const packages = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !SLUG_PATTERN.test(entry.name)) continue;
    const directory = path.join(root, entry.name);
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8'));
    } catch { continue; }
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) continue;
    const acc = { root: directory, files: [], bytes: 0 };
    if (!collectFiles(directory, acc)) continue;
    packages.push({
      ...metadataOf(manifest),
      sourcePackage: null,
      capabilities: Array.isArray(manifest.capabilities)
        ? [...new Set(manifest.capabilities.filter((value) => typeof value === 'string' && value.trim()))]
        : [],
      slug: entry.name,
      name: textField(manifest.name, entry.name),
      versionName: textField(manifest.versionName, textField(manifest.version, '0.0.0')),
      apiVersion: textField(manifest.apiVersion, textField(manifest.api_version, '1')),
      // 开发服务器地址（可选）：作者跑着 `vite dev` / `webpack serve` 时把它写进清单，
      // 手机就直接加载那个地址、拿到真正的热更新，不必等「构建 → 拷贝」那一圈。
      devServer: devServerOf(manifest.devServer),
      size: acc.bytes,
      fileCount: acc.files.length,
      files: acc.files,
    });
  }
  return packages;
}

/**
 * GET /api/mobile/v1/extension/dev/packages（token）
 *
 * 根目录不存在就建出来再回空列表：作者第一次打开开发包页时看到的是「目录已经在这儿了」，
 * 而不是「宿主没给我建」。
 */
async function handleDevPackages(_ctx, _req, res) {
  const root = devRoot();
  try { fs.mkdirSync(root, { recursive: true }); } catch { /* 建不出来就按空列表回，读的时候自然也没有 */ }
  sendJson(res, 200, { ok: true, root, packages: listPackages(root) });
}

/**
 * GET /api/mobile/v1/extension/dev/file?slug=…&path=…（token）
 *
 * 读一个包里的一个文件，回 base64 与 sha256。sha256 与列表里那条是同一份算法，手机据此
 * 判断「这份和我列表上看到的是不是同一版」。
 *
 * 路径检查是两道：先挡明显不该出现的（绝对路径、`..` 段），再 resolve 之后判前缀 ——
 * 后者才是真正判据，前缀比较必须带上分隔符，否则 `/x/extension-dev/foobar` 会被
 * `/x/extension-dev/foo` 认成自己的子路径。
 */
async function handleDevFile(_ctx, req, res) {
  const url = new URL(req.url || '/', 'http://x');
  const slug = (url.searchParams.get('slug') || '').trim();
  const requested = (url.searchParams.get('path') || '').trim();
  if (!slug || !requested || !SLUG_PATTERN.test(slug)) {
    return fail(res, 400, 'bad-request', '需要合法的 slug 与 path（path 是相对包目录的路径）');
  }

  const directory = path.join(devRoot(), slug);
  if (!fs.existsSync(path.join(directory, 'manifest.json'))) {
    return fail(res, 404, 'dev-package-missing', `开发包目录里没有 ${slug} 这个包（缺 manifest.json）`);
  }

  if (path.isAbsolute(requested) || requested.split(/[\\/]/).includes('..')) {
    return fail(res, 400, 'bad-request', 'path 必须是包目录内的相对路径');
  }
  const target = path.resolve(directory, requested);
  if (!target.startsWith(`${directory}${path.sep}`)) {
    return fail(res, 400, 'bad-request', 'path 必须是包目录内的相对路径');
  }

  let stats;
  try { stats = fs.statSync(target); } catch { stats = null; }
  if (!stats || !stats.isFile()) {
    return fail(res, 404, 'file-missing', `这个包里没有 ${requested}`);
  }
  if (stats.size > MAX_FILE_BYTES) {
    return fail(res, 413, 'file-too-large', `单个文件上限 ${MAX_FILE_BYTES} 字节，这个超了`);
  }

  let raw;
  try { raw = fs.readFileSync(target); } catch {
    return fail(res, 404, 'file-missing', `这个包里没有 ${requested}`);
  }

  const relative = path.relative(directory, target).split(path.sep).join('/');
  sendJson(res, 200, {
    ok: true,
    path: relative,
    size: raw.length,
    sha256: sha256Hex(raw),
    content: raw.toString('base64'),
  });
}

/**
 * GET /api/mobile/v1/extension/dev/archive?slug=…（token）
 *
 * 开发包的整包：把这个 slug 目录现打成一个 zip 回给手机。
 *
 * **为什么是现打而不是像官方那一档读现成的 `<slug>.zip`**：开发目录里的东西一秒钟前还在被
 * 作者改，预先打好一份 zip 只会立刻过期，装到的还是旧内容。这里每次现打，手机上永远是
 * 「目录此刻的样子」，与逐文件那条读到的是同一份源码。
 *
 * 与逐文件那条同一个闸门：slug 合法、目录里有 manifest.json、整包不超过上限。
 */
async function handleDevArchive(_ctx, req, res) {
  const url = new URL(req.url || '/', 'http://x');
  const slug = (url.searchParams.get('slug') || '').trim();
  if (!slug || !SLUG_PATTERN.test(slug)) {
    return fail(res, 400, 'bad-request', '需要合法的 slug');
  }

  const directory = path.join(devRoot(), slug);
  if (!fs.existsSync(path.join(directory, 'manifest.json'))) {
    return fail(res, 404, 'dev-package-missing', `开发包目录里没有 ${slug} 这个包（缺 manifest.json）`);
  }

  let raw;
  try {
    raw = zipDirectory(directory);
  } catch (error) {
    return fail(res, 500, 'archive-failed', `打包失败：${String(error?.message || error).slice(0, 200)}`);
  }
  if (raw.length > MAX_PACKAGE_BYTES) {
    return fail(res, 413, 'package-too-large', `${slug} 整包 ${raw.length} 字节，超过上限 ${MAX_PACKAGE_BYTES}`);
  }
  sendJson(res, 200, { ok: true, slug, size: raw.length, content: raw.toString('base64') });
}

/**
 * 把一个目录打成 zip 字节。
 *
 * 用系统命令打包，宿主不引第三方压缩库：mac/Linux 用 `zip`，Windows 没有系统 zip，
 * 改用自带的 `tar -a`（按 `.zip` 扩展名选格式）。两条命令都从目录里执行、打包 `.`，
 * 所以包内路径是相对路径，手机解出来的键与文件清单里的 `path` 对得上。
 */
function zipDirectory(directory) {
  const outFile = path.join(require('node:os').tmpdir(), `dshm-dev-${process.pid}-${Date.now()}.zip`);
  try {
    packDirectory(directory, outFile);
    return fs.readFileSync(outFile);
  } finally {
    try { fs.rmSync(outFile, { force: true }); } catch { /* 临时文件删不掉不影响结果 */ }
  }
}

module.exports = {
  devRoot,
  listPackages,
  handleDevPackages,
  handleDevFile,
  handleDevArchive,
  MAX_PACKAGE_BYTES,
  MAX_PACKAGE_FILES,
  MAX_FILE_BYTES,
};
