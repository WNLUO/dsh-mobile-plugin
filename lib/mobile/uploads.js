// 2026-12-21：收件根的定义挪到 allowed-zone，读放行与落盘用同一份。
// 2026-12-23：收件目录的日期子目录在上传开始时先建好，另一台设备发的文件落盘后立刻可读。
// 2026-12-08：指定落点补 realpath + realRootsOf 物理复核，挡住工作区内软链目录写到允许区外。
// 串行维护同一上传的分片、字节水位与收口，落点仍受既有允许区约束。
'use strict';

/**
 * 移动端文件分片上传：把手机分享进来的文件落到宿主机的收件目录，或落到指定的那个目录。
 *
 * 四步：begin（登记文件名，拿 uploadId 与片大小）→ chunk（按 index 追加）→ finish（落盘成
 * `<收件根>/<日期>/<文件名>`，重名加后缀）→ abort。
 *
 * 落点两条路：不带 `destPath` 进固定收件箱（`~/.dsh/mobile-inbox`）；带 `destPath` 落进那个目录，且
 * 必须在 `allowed-zone.js` 允许区内（工作区 ∪ 会话项目目录）—— 与读文件同一份判据，写入不比读宽。
 *
 * 分片：单请求因此与中转的 `MAX_BODY_BYTES`、readJsonBody 的 256KB 上限无关，网络不稳时只重传坏的
 * 那片；片内容用 base64 而非原始字节（App 没有二进制 body 的先例），代价 33% 膨胀，仍低于各层
 * 上限。chunk 只接受下一片，重复送达按重传，跳号直接 409。
 *
 * v3（`caps.wire === 'bin'`，见 docs/native-upload.md）：请求体是裸密文，按**字节偏移**收、允许乱序，
 * 用按偏移排序的待拼窗口落盘；两条路靠 job 上记的 wire 分流，不做「猜」。图片传完拿 uploadId，
 * `session/send` 再换回内联 base64 —— 宿主只认内联块，整份字节要读进内存；收件根与工作区解耦。
 *
 * finish 的判名 + rename 进 `project-write-queue.js` 项目级单写者队列（键同 `file-ops.js` 的
 * `queueKeyOf`）；分片只进 uploadId 队列。重试共用结果；跨卷只对 EXDEV 复制，复制完才清暂存。
 */

const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const { sendJson, readJsonBody, readRawBody } = require('../shared/http-util');
// 头名的大小写不保证（中转会压成小写，Node 版本之间也有差异），复用信封那一份读法。
const { headerOf } = require('../shared/e2ee-request');
const { allowedRoots, inAllowedZone, inboxRoot, inboxDays } = require('./allowed-zone.js');
const { withProjectWrite, queueKeyOf } = require('./project-write-queue.js');
// 物理落点复核与 file-ops 的 preparePath 同一份判据，不在这里抄第二份。
const { realRootsOf } = require('./file-ops.js');

// 片大小的**起步值** 256KB（base64 后约 341KB）：客户端一次请求的硬预算是 8s
// （`app/src/api/core.ts` 的 REQUEST_TIMEOUT_MS），一上来就给大片的机器会在慢速上行
// 网络上撞超时。客户端从这一档起步、按实测周期自己往上爬，爬到 `CHUNK_MAX_BYTES` 为止 ——
// 局域网里能一路放大，公网上爬两下就停住。所以 begin 回的是「起步值 + 上限」两个数，
// 不是「就传这么大」。
const CHUNK_BYTES = 256 * 1024;
// 片大小的上限（原始字节）：base64 后约 2.73MB，仍在下面 8MB 的请求体预算内。
const CHUNK_MAX_BYTES = 2 * 1024 * 1024;
/**
 * 单片请求体上限（**明文**字节）：4MB base64 后约 5.33MB，再按 §8.3(9) 的 4/3 信封
 * 放大到 11MB —— 按线上长度直接卡 8MB 等于悄悄砍掉四分之一的可用额度。
 */
const CHUNK_MAX_BODY = Math.ceil(8 * 1024 * 1024 * 4 / 3);
/**
 * v3（二进制分片体）的片长：天花板 4MB、验证粒度至少 256KB。
 *
 * 天花板的来历是**中转隧道单帧 8MB**：v3 一片的线上字节只是明文加 AEAD 的 12 字节 nonce
 * 与 16 字节 tag（不 base64、不套 JSON），所以 6MB 明文装得进一帧还留出信封余量。v2 只能到
 * 2MB 是因为同一份字节被 base64 了两遍（片一次、整条信封再一次），1.78 倍膨胀先把额度吃了。
 *
 * **片长按文件大小切成约 16 片**：原生只在「连续确认前缀」推进时回报进度，片长就是进度
 * 的步长。固定 4MB 时，一张 4MB 的照片整趟只有 0% 与 100% 两个值，看起来像假进度；切成
 * 16 片后同一张照片有 16 个中间值。大文件仍放回 4MB 一片，不为细进度牺牲吞吐。
 */
const BIN_CHUNK_BYTES = 4 * 1024 * 1024;
/** 片长下限：再小请求数涨得比进度收益快；安卓 / 鸿蒙原生的缩片地板也是这一档。 */
const BIN_CHUNK_FLOOR = 256 * 1024;
/** 一次上传希望被回报的片数：4MB 的图切 16 片，100MB 的文件放回 4MB 一片。 */
const BIN_CHUNK_TARGET_PIECES = 16;
const BIN_CHUNK_MAX_BYTES = 6 * 1024 * 1024;

/**
 * v3 的起步片长：按总字节切出约 `BIN_CHUNK_TARGET_PIECES` 片，夹在 256KB..4MB 之间。
 *
 * 原生把 begin 回的 `chunkSize` 当固定片长用（只在失败时往下缩），所以这里给的既是起步值，
 * 也是整趟的进度步长。总量很小的文件会落在 256KB 地板上（片数不足 16 也没关系）。
 */
function binChunkSizeFor(total) {
  const wanted = Math.ceil(Math.max(0, total) / BIN_CHUNK_TARGET_PIECES);
  return Math.max(BIN_CHUNK_FLOOR, Math.min(BIN_CHUNK_BYTES, wanted));
}
/** 同时在飞的片数缺省值：再小就藏不掉高延迟链路上的一片空等。 */
const BIN_PIPELINE = 4;
/**
 * 客户端给的 pipeline 最多认到 8：它是内存与窗口的乘数，没有理由跟着请求往上翻。
 *
 * 窗口的字节上限由它乘出来（片数 × 片长）：窗口只需要装下「在飞的那几片」，再大等于给一个
 * 发疯的客户端留一块几十 MB 的无主内存。乘出来的那个数就是 `begin` 回给客户端的那一格。
 */
const BIN_PIPELINE_MAX = 8;
/** 文件名上限（按字符算，避开各文件系统的字节上限差异）。 */
const NAME_MAX_CHARS = 120;
/**
 * 暂存残片的最长寿命：手机上传中断后没人来 abort 的清理依据。
 *
 * 7 天，跟着手机侧的续传凭据走：凭据活多久，暂存就得留多久，否则手机回来续传的第一片必撞
 * 404（判据见 `app/src/services/viewmodels/upload-resume.ts` 的 `HOST_STAGING_TTL_MS`）。
 */
const STAGING_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** 分片必须是标准 base64：Node 的 Buffer.from 会静默丢弃非法字符，光靠解码判不出坏片。 */
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * 刚落盘的上传：uploadId → { path, name, bytes, at }。
 *
 * 存在的理由：`session/send` 以前只认内联 base64 的图片块，一张 4MB 照片线上要
 * 7MB 左右，而那条请求的预算只有 8 秒 —— 大图必超时。现在图片先走分片上传（每片都
 * 落在预算内），再在 send 里用 uploadId 换字节。这张表就是那个「换」的凭据。
 *
 * 内存表是快路径；同一份回执还落到 `<收件根>/.receipts/<uploadId>.json`。只活内存不行：
 * finish 已落盘、回包在路上丢了，手机拿同一 uploadId 重收一次；这中间插件热更 / DSH 重启
 * 或 30 分钟内另有 64 个上传完成，内存表就没了，手机拿到 404 unknown-upload 会从头重开，
 * 同一份文件落出两个（带 -1 后缀）。磁盘回执按 staging 的 7 天寿命走，与手机完成回执对齐。
 */
const finishedUploads = new Map();
const FINISHED_TTL_MS = STAGING_TTL_MS;
const FINISHED_MAX = 64;

function receiptsDir() {
  return path.join(inboxRoot(), '.receipts');
}

function finishedReceiptPath(uploadId) {
  return path.join(receiptsDir(), `${uploadId}.json`);
}

async function rememberFinishedUpload(uploadId, record) {
  if (!uploadId) return;
  finishedUploads.set(uploadId, { ...record, at: Date.now() });
  if (finishedUploads.size > FINISHED_MAX) {
    const oldest = [...finishedUploads.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, finishedUploads.size - FINISHED_MAX);
    for (const [key] of oldest) finishedUploads.delete(key);
  }
  // 写盘失败不该推翻已经落好的文件：内存回放仍可用，只是这台机器重启后要靠手机重传。
  try {
    await fsp.mkdir(receiptsDir(), { recursive: true });
    await fsp.writeFile(finishedReceiptPath(uploadId), JSON.stringify(record), 'utf8');
  } catch { /* 回执写不下去：不推翻成功 */ }
}

/**
 * 按 uploadId 取刚落盘的上传。过期 / 不存在返回 null。
 *
 * 记录带 `path`（图片内联要用它），能原样回放给重收一次口的客户端。先查内存，
 *  misses 再读磁盘回执 —— 插件重启后内存表是空的，但文件已经落好了。
 *
 * @returns {{ path?: string, name: string, bytes: number } | null}
 */
async function resolveFinishedUpload(uploadId) {
  const id = String(uploadId || '');
  if (!id) return null;
  const strip = ({ at, ...rest }) => rest;
  const cached = finishedUploads.get(id);
  if (cached) {
    if (Date.now() - cached.at > FINISHED_TTL_MS) {
      finishedUploads.delete(id);
      return null;
    }
    return strip(cached);
  }
  try {
    const raw = await fsp.readFile(finishedReceiptPath(id), 'utf8');
    const record = JSON.parse(raw);
    if (!record || typeof record.path !== 'string' || typeof record.name !== 'string'
      || typeof record.bytes !== 'number') return null;
    const stat = await fsp.stat(record.path);
    if (stat.mtimeMs < Date.now() - FINISHED_TTL_MS) return null;
    // 回填内存快路径；at 用回执文件的修改时间，重启后仍按落盘时刻判寿命。
    finishedUploads.set(id, { path: record.path, name: record.name, bytes: record.bytes, at: stat.mtimeMs });
    return { path: record.path, name: record.name, bytes: record.bytes };
  } catch {
    return null;
  }
}

/**
 * 进行中的上传：uploadId → job。
 *
 * 两种 wire 共用这张表，靠 job 上的 `wire` 分流（`json` 是老行为，`bin` 是 v3）：
 *  - json：`received` 是**片数**，chunk 只吃下一片；`receivedBytes` 是实际连续明文字节。
 *  - bin：`receivedBytes` 是**已连续落盘的字节数**，片按偏移收，乱序的先进 `window`。
 */
const uploads = new Map();
const uploadWrites = new Map();

/** 同一 uploadId 的状态判定和磁盘追加共用队列；进入后必须重新从 uploads 取身份。 */
async function withUploadWrite(uploadId, action) {
  const previous = uploadWrites.get(uploadId) || Promise.resolve();
  const current = previous.then(action);
  const tail = current.catch(() => {});
  uploadWrites.set(uploadId, tail);
  try {
    return await current;
  } finally {
    if (uploadWrites.get(uploadId) === tail) uploadWrites.delete(uploadId);
  }
}

function removeUpload(uploadId, job) {
  if (uploads.get(uploadId) !== job) return false;
  uploads.delete(uploadId);
  if (job.expiryTimer) clearTimeout(job.expiryTimer);
  job.expiryTimer = null;
  // 待拼窗口是纯内存的片缓冲：job 从 Map 摘掉之后还可能被定时器闭包抓着，不清的话一次
  // 中断的大文件能让几十 MB 多活到进程退出（`unlink` 只管暂存文件，管不到这些 Buffer）。
  if (job.window) {
    job.window.length = 0;
    job.pendingWindowBytes = 0;
  }
  return true;
}

async function expireUpload(uploadId, job) {
  await withUploadWrite(uploadId, async () => {
    if (uploads.get(uploadId) !== job || job.finishPromise) return;
    const remaining = job.expiresAt - Date.now();
    if (remaining > 0) {
      scheduleUploadExpiry(uploadId, job);
      return;
    }
    if (!removeUpload(uploadId, job)) return;
    try { await fsp.unlink(job.stagingPath); } catch { /* 暂存文件可能已由磁盘清扫移除 */ }
  });
}

function scheduleUploadExpiry(uploadId, job) {
  if (job.expiryTimer) clearTimeout(job.expiryTimer);
  job.expiryTimer = setTimeout(() => { void expireUpload(uploadId, job); }, Math.max(0, job.expiresAt - Date.now()));
  job.expiryTimer.unref?.();
}

/** 清理过期上传状态及其暂存文件；传入 now 便于测试 TTL 边界。 */
async function sweepExpiredUploads(now = Date.now()) {
  await Promise.all([...uploads].map(([uploadId, job]) => withUploadWrite(uploadId, async () => {
    if (uploads.get(uploadId) !== job || job.finishPromise || job.expiresAt > now || !removeUpload(uploadId, job)) return;
    try { await fsp.unlink(job.stagingPath); } catch { /* 暂存文件可能已由磁盘清扫移除 */ }
  })));
}

/** 收件根目录。每次取用都重算，好让测试用环境变量分派。 */

/**
 * 清成一个能安全当作文件名的名字：去掉路径成分、文件系统保留字符与控制字符，
 * 压掉连续空白，掐掉前导点（避免生成隐藏文件），并限长（保住扩展名）。
 */
function sanitizeName(raw) {
  const base = path.basename(String(raw == null ? '' : raw).replace(/\\/g, '/'));
  const cleaned = base
    .replace(/[/\\:*?"<>|\u0000-\u001f\u007f]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .trim();
  if (!cleaned) return '未命名文件';
  if (cleaned.length <= NAME_MAX_CHARS) return cleaned;
  const ext = path.extname(cleaned).slice(0, 16);
  return cleaned.slice(0, NAME_MAX_CHARS - ext.length) + ext;
}

/** 本地日期 yyyy-mm-dd（收件目录按天分堆，`os` 本地时区更贴近「今天收到的」）。 */
function today() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** 在 dir 下给 name 找一个不冲突的落点（`名字-1.ext`、`名字-2.ext`…）。 */
async function uniquePath(dir, name) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length) || '未命名文件';
  for (let i = 0; i < 200; i += 1) {
    const candidate = path.join(dir, i === 0 ? name : `${stem}-${i}${ext}`);
    try {
      await fsp.access(candidate);
    } catch {
      return candidate;
    }
  }
  return path.join(dir, `${stem}-${Date.now()}${ext}`);
}

/**
 * 清掉过期残片；尽力而为，失败不影响本次上传。
 *
 * 返回删掉了几个、腾了多少字节 —— `begin` 那条路不看它（`void` 掉），但收件目录的清理
 * 与占用读数要拿它报数，所以别改成只在内部记账。
 *
 * **这条清扫只在 `begin` 时跑**：手机不再上传的那台机器上，残片就一直躺着（实测过：
 * 一份 12MB 的 `.part` 从 10-20 睡到今天）。所以 `mobile/inbox-clean.js` 的清理与启动
 * 收尾也会调它，TTL 判据只有这一份。
 */
async function sweepStaging(stagingDir) {
  let entries;
  try {
    entries = await fsp.readdir(stagingDir, { withFileTypes: true });
  } catch {
    return { deleted: 0, bytes: 0 };
  }
  const cutoff = Date.now() - STAGING_TTL_MS;
  const removed = await Promise.all(entries.map(async (entry) => {
    if (!entry.isFile() || !entry.name.endsWith('.part')) return null;
    const uploadId = entry.name.slice(0, -5);
    return withUploadWrite(uploadId, async () => {
      const job = uploads.get(uploadId);
      // finish 可能被项目暂停留在队列里，不能按暂存 mtime 把它仍要落盘的片扫掉。
      if (job?.finishPromise) return null;
      const target = path.join(stagingDir, entry.name);
      try {
        const stat = await fsp.stat(target);
        if (stat.mtimeMs >= cutoff) return null;
        if (job) removeUpload(uploadId, job);
        await fsp.unlink(target);
        return stat.size;
      } catch {
        // 已被别人清掉，或者删不掉：都不算这次腾出来的量。
        return null;
      }
    });
  }));
  const sizes = removed.filter((size) => typeof size === 'number');
  return { deleted: sizes.length, bytes: sizes.reduce((sum, size) => sum + size, 0) };
}

/** 完成回执的清扫：按落盘时刻过期，与 staging 同一把 TTL。只在 begin 时顺手跑，尽力而为。 */
async function sweepFinishedReceipts(now = Date.now()) {
  let entries;
  try {
    entries = await fsp.readdir(receiptsDir(), { withFileTypes: true });
  } catch {
    return;
  }
  await Promise.all(entries.map(async (entry) => {
    if (!entry.isFile() || !entry.name.endsWith('.json')) return;
    const target = path.join(receiptsDir(), entry.name);
    try {
      const stat = await fsp.stat(target);
      if (now - stat.mtimeMs < STAGING_TTL_MS) return;
      await fsp.unlink(target);
    } catch { /* 已被别人清掉，或者删不掉：都不影响本次上传 */ }
  }));
}

function fail(res, status, code, message) {
  return sendJson(res, status, { ok: false, error: { code, message } });
}

/**
 * begin 里那个可选落点：解析、判允许区、确认它是个**已经存在的目录**。
 *
 * 返回 `{ dir }`（字符串，未指定时为空串）或 `{ status, code, message }`。目录不存在与
 * 「不是目录」都按 400 报：这条路上 404 只留给 uploadId，混用会让 App 把「目录没了」
 * 当成「上传丢了」，从而把一个还在的上传重投一遍。
 *
 * `sessionId` 与 `/file/read` 同义：给上它，这条会话的项目目录也算在允许区里（右栏那份
 * 「当前目录」未必被登记成了工作区）。
 */
async function resolveDestDir(ctx, body) {
  if (body.destPath === undefined || body.destPath === null) return { dir: '' };
  if (typeof body.destPath !== 'string' || !body.destPath.trim()) {
    return { status: 400, code: 'bad-request', message: 'destPath 必须是绝对目录路径' };
  }
  const asked = body.destPath.trim();
  if (!path.isAbsolute(asked)) {
    return { status: 400, code: 'bad-request', message: 'destPath 必须是绝对路径' };
  }
  const dir = path.resolve(asked);
  const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
  let roots;
  try {
    roots = await allowedRoots(ctx, sessionId);
  } catch (error) {
    return {
      status: 502,
      code: (error && error.code) || 'workspace-list-failed',
      message: String((error && error.message) || error),
    };
  }
  if (!inAllowedZone(roots, dir)) {
    return {
      status: 403,
      code: 'outside-allowed',
      message: '这个目录不在能写的范围里（只放行工作区目录和这条会话的项目目录）',
    };
  }
  // 与 file-ops.preparePath 同形：软链目录字面上在允许区，物理落点却可能在区外。
  // 落盘前先 realpath 这个目录，再用同一份 realRootsOf 复核物理位置，不认就 403。
  let realDir;
  try {
    realDir = await fsp.realpath(dir);
  } catch {
    // 与下面的 stat 同一口径：目录不存在按「不是目录」回，不用 403 冒充越界。
    return { status: 400, code: 'not-a-directory', message: 'destPath 不是一个已经存在的目录' };
  }
  const realRoots = await realRootsOf(roots);
  if (!inAllowedZone(realRoots, realDir)) {
    return {
      status: 403,
      code: 'outside-allowed',
      message: '这个目录的物理位置不在能写的范围里（可能经过了符号链接）',
    };
  }
  // 根数组跟着落点一起带回去：finish 落盘时要拿它算写队列的键，而那时候再调一次宿主
  // 工作区清单既慢又可能失败（失败就得改错误码）。判允许区用的和算队列键用的是同一份根。
  let info;
  try {
    info = await fsp.stat(dir);
  } catch {
    info = null;
  }
  if (!info || !info.isDirectory()) {
    return { status: 400, code: 'not-a-directory', message: 'destPath 不是一个已经存在的目录' };
  }
  return { dir, roots };
}

/**
 * begin 里的能力协商（v3）。
 *
 * **只有明确说了 `caps.wire === 'bin'` 才进 v3**：老 App 一个字段都不带，`caps` 为空，
 * 仍走按 index 收片的 v2；begin 额外的 receivedBytes:0 只声明字节 ACK 能力。
 *
 * v3 必须同时给出 `size`（总字节数）：收口时要靠它证明「字节齐了」，没有它就没法区分
 * 「一次传完」和「少了一片但客户端以为传完了」。
 *
 * @returns {{ wire: 'json' } | { wire: 'bin', pipeline: number, windowBytes: number, windowPieces: number, total: number }
 *          | { status: number, code: string, message: string }}
 */
function resolveCaps(body) {
  const caps = body.caps && typeof body.caps === 'object' ? body.caps : null;
  if (!caps || caps.wire !== 'bin') return { wire: 'json' };
  // 只认真的数字：`null` 会被 Number() 悄悄变成 0，那等于把「没给」当成「传了个空文件」。
  const size = body.size;
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
    return { status: 400, code: 'bad-request', message: '二进制分片需要 { size }（总字节数）' };
  }
  const asked = Number(caps.pipeline);
  const pipeline = Number.isInteger(asked) && asked > 0 ? Math.min(asked, BIN_PIPELINE_MAX) : BIN_PIPELINE;
  return {
    wire: 'bin',
    pipeline,
    windowBytes: pipeline * BIN_CHUNK_MAX_BYTES,
    // 与字节上限并行的第二道封顶：一片只有几字节时，光靠字节数能塞进几千片。
    windowPieces: Math.max(4, pipeline * 2),
    total: size,
  };
}

/** POST /api/mobile/v1/upload/begin { name, size?, destPath?, sessionId?, caps? } → { ok, uploadId, chunkSize, maxChunkSize, … }。 */
async function handleUploadBegin(ctx, req, res) {
  const body = await readJsonBody(req);
  if (!body || typeof body.name !== 'string' || !body.name.trim()) {
    return fail(res, 400, 'bad-request', '需要 { name }');
  }
  const caps = resolveCaps(body);
  if (caps.status) return fail(res, caps.status, caps.code, caps.message);
  // 落点先判：越界 / 不是目录在这一步就回，不先建暂存再报错 —— 残片要躺满 7 天才清。
  const destination = await resolveDestDir(ctx, body);
  if (destination.status) return fail(res, destination.status, destination.code, destination.message);
  const stagingDir = path.join(inboxRoot(), '.staging');
  try {
    await fsp.mkdir(stagingDir, { recursive: true });
  } catch (error) {
    return fail(res, 500, 'inbox-unavailable', `收件目录不可用：${error.message}`);
  }
  void sweepStaging(stagingDir);
  void sweepExpiredUploads();
  void sweepFinishedReceipts();

  const uploadId = crypto.randomUUID();
  const stagingPath = path.join(stagingDir, `${uploadId}.part`);
  try {
    await fsp.writeFile(stagingPath, Buffer.alloc(0));
  } catch (error) {
    return fail(res, 500, 'inbox-unavailable', `无法建立暂存文件：${error.message}`);
  }
  const job = {
    name: sanitizeName(body.name),
    // 指定落点就记在这里，finish 才用得上（中途不再判一次范围：begin 已经认过）。
    destDir: destination.dir,
    // begin 那一步算出来的允许区根：finish 落盘要拿它算写队列的键（见 `queueKeyOf`），
    // 与 `file-ops.js` 同一个口径。收件箱那条路没有落点根，留空数组。
    destRoots: destination.roots || [],
    stagingPath,
    // json 的 received 数片；两种 wire 的 receivedBytes 都只数已连续落盘的明文字节。
    received: 0,
    bytes: 0,
    wire: caps.wire,
    receivedBytes: 0,
    // v3 的偏移收片账、待拼窗口与它的两块封顶。
    total: caps.wire === 'bin' ? caps.total : 0,
    pipeline: caps.wire === 'bin' ? caps.pipeline : 0,
    windowBytes: caps.wire === 'bin' ? caps.windowBytes : 0,
    windowPieces: caps.wire === 'bin' ? caps.windowPieces : 0,
    window: [],
    pendingWindowBytes: 0,
    expiresAt: Date.now() + STAGING_TTL_MS,
    expiryTimer: null,
  };
  uploads.set(uploadId, job);
  scheduleUploadExpiry(uploadId, job);
  // chunkSize 是起步值、maxChunkSize 是天花板：客户端从前者开始按实测周期往上爬。
  //
  // v3 的 wire 与窗口只在明确协商时追加；v2 用 receivedBytes:0 声明字节 ACK，旧 App
  // 仍可只看片数。支持缩片的客户端据实收字节推进，不从本次重传的片长猜进度。
  if (caps.wire === 'bin') {
    return sendJson(res, 200, {
      ok: true,
      uploadId,
      chunkSize: binChunkSizeFor(caps.total),
      maxChunkSize: BIN_CHUNK_MAX_BYTES,
      wire: 'bin',
      pipeline: job.pipeline,
      windowBytes: job.windowBytes,
    });
  }
  sendJson(res, 200, { ok: true, uploadId, chunkSize: CHUNK_BYTES, maxChunkSize: CHUNK_MAX_BYTES, receivedBytes: 0 });
}

/**
 * 把一片按偏移接到暂存文件末尾，**只追加 `receivedBytes` 之后的那部分**。
 *
 * 「只追加尾巴」是为了容忍客户端切片的边界与上一片重叠：重叠字节已经在盘上了，再追加一遍
 * 就把文件写坏（大文件里表现为某一段重复，且字节数悄悄变多）。返回写入字节数，0 表示这片
 * 整段落在已收区间内。
 */
async function appendPiece(job, offset, data) {
  const skip = job.receivedBytes - offset;
  if (skip >= data.length) return 0;
  const tail = skip > 0 ? data.subarray(skip) : data;
  await fsp.appendFile(job.stagingPath, tail);
  job.receivedBytes += tail.length;
  // finish 落盘报的 `bytes` 与 json 分支同一个字段：两条 wire 的收口代码因此只差那一句判据。
  job.bytes = job.receivedBytes;
  return tail.length;
}

/** 顺着窗口把接得上的后续片一并落盘（它们的偏移正好从 `receivedBytes` 开始）。 */
async function flushWindow(job) {
  let wrote = false;
  while (job.window.length) {
    const next = job.window[0];
    if (next.offset > job.receivedBytes) break;
    job.window.shift();
    job.pendingWindowBytes -= next.data.length;
    if (await appendPiece(job, next.offset, next.data)) wrote = true;
  }
  return wrote;
}

/**
 * v3 的一条二进制分片：`X-Dsh-Wire: bin` + `X-Dsh-Upload-Id` + `X-Dsh-Upload-Offset`，
 * 请求体是这一片的裸密文（守卫已解成 `req.rawBody` 里的明文）。
 *
 * 偏移三分法（见 docs/native-upload.md 的「偏移与窗口」）：
 *  - `offset < receivedBytes`：整片已收过 → 200 幂等；跨过边界 → 400 `bad-offset`。
 *  - `offset === receivedBytes`：追加，并顺着窗口把接得上的后续片一起落盘。
 *  - `offset > receivedBytes`：进窗口等前面补齐；窗口按字节数或积压片数封顶 → 409。
 */
async function handleBinChunk(req, res) {
  const uploadId = headerOf(req, 'x-dsh-upload-id').trim();
  return withUploadWrite(uploadId, async () => {
    const job = uploads.get(uploadId);
    if (!job || job.finishPromise) return fail(res, 404, 'unknown-upload', '上传会话不存在或已结束');
    // 两种 wire 的 received 一个数片、一个数字节，同一 job 不能中途换 wire。
    if (job.wire !== 'bin') {
      return fail(res, 400, 'wire-mismatch', '这个上传是按 JSON 分片协商的，不能混发二进制分片');
    }

    const offsetText = headerOf(req, 'x-dsh-upload-offset').trim();
    const offset = Number(offsetText);
    if (!/^\d+$/.test(offsetText) || !Number.isSafeInteger(offset)) {
      return fail(res, 400, 'bad-offset', 'X-Dsh-Upload-Offset 必须是非负整数');
    }
    const piece = await readRawBody(req, BIN_CHUNK_MAX_BYTES);
    if (!piece) return fail(res, 413, 'too-large', '分片过大');
    if (!piece.length) return fail(res, 400, 'bad-offset', '分片不能是空的');

    const end = offset + piece.length;
    if (offset < job.receivedBytes) {
      if (end <= job.receivedBytes) return sendJson(res, 200, { ok: true, received: job.receivedBytes });
      return fail(res, 400, 'bad-offset', `这一片跨过了已收边界（已收 ${job.receivedBytes} 字节）`);
    }

    if (offset === job.receivedBytes) {
      try {
        await appendPiece(job, offset, piece);
        await flushWindow(job);
      } catch (error) {
        removeUpload(uploadId, job);
        return fail(res, 500, 'inbox-unavailable', `写入暂存文件失败：${error.message}`);
      }
      job.expiresAt = Date.now() + STAGING_TTL_MS;
      scheduleUploadExpiry(uploadId, job);
      return sendJson(res, 200, { ok: true, received: job.receivedBytes });
    }

    // 乱序片暂存，原有窗口与字节 ACK 语义不变。
    const existing = job.window.find((entry) => entry.offset === offset);
    const added = existing ? piece.length - existing.data.length : piece.length;
    if (
      job.pendingWindowBytes + added > job.windowBytes
      || (!existing && job.window.length >= job.windowPieces)
    ) {
      return fail(res, 409, 'window-exceeded', `乱序窗口已满（${job.windowPieces} 片 / ${job.windowBytes} 字节），请退避后重发这一片`);
    }
    if (existing) {
      existing.data = piece;
    } else {
      const at = job.window.findIndex((entry) => entry.offset > offset);
      const entry = { offset, data: piece };
      if (at < 0) job.window.push(entry);
      else job.window.splice(at, 0, entry);
    }
    job.pendingWindowBytes += added;
    job.expiresAt = Date.now() + STAGING_TTL_MS;
    scheduleUploadExpiry(uploadId, job);
    return sendJson(res, 200, { ok: true, received: job.receivedBytes });
  });
}

/** POST /api/mobile/v1/upload/chunk { uploadId, index, data } → { ok, received, receivedBytes }（v2）。 */
async function handleUploadChunk(_ctx, req, res) {
  // wire 在最前面分流：bin 的请求体是裸密文（守卫已解成 `req.rawBody`），拿它当 JSON 读
  // 只会得到一个「畸形 JSON」的 413 —— 那是假象，不是真的太大。
  if (headerOf(req, 'x-dsh-wire').trim().toLowerCase() === 'bin') return handleBinChunk(req, res);

  const body = await readJsonBody(req, CHUNK_MAX_BODY);
  if (!body) return fail(res, 413, 'too-large', '分片过大或不是合法 JSON');

  const uploadId = String(body.uploadId == null ? '' : body.uploadId);
  return withUploadWrite(uploadId, async () => {
    const job = uploads.get(uploadId);
    if (!job || job.finishPromise) return fail(res, 404, 'unknown-upload', '上传会话不存在或已结束');
    if (job.wire === 'bin') {
      return fail(res, 400, 'wire-mismatch', '这个上传是按二进制分片协商的，不能混发 JSON 分片');
    }

    const index = Number(body.index);
    if (!Number.isInteger(index) || index < 0) return fail(res, 400, 'bad-request', 'index 必须是非负整数');
    if (typeof body.data !== 'string') return fail(res, 400, 'bad-request', 'data 必须是 base64 字符串');
    if (index < job.received) return sendJson(res, 200, { ok: true, received: job.received, receivedBytes: job.receivedBytes });
    if (index > job.received) {
      return fail(res, 409, 'out-of-order', `期望分片 ${job.received}，收到 ${index}`);
    }

    const chunk = Buffer.from(body.data, 'base64');
    if (!BASE64_RE.test(body.data) || body.data.length % 4 !== 0) {
      return fail(res, 400, 'bad-request', 'data 不是合法 base64');
    }
    try {
      await fsp.appendFile(job.stagingPath, chunk);
    } catch (error) {
      removeUpload(uploadId, job);
      return fail(res, 500, 'inbox-unavailable', `写入暂存文件失败：${error.message}`);
    }
    job.received += 1;
    job.bytes += chunk.length;
    job.receivedBytes = job.bytes;
    job.expiresAt = Date.now() + STAGING_TTL_MS;
    scheduleUploadExpiry(uploadId, job);
    sendJson(res, 200, { ok: true, received: job.received, receivedBytes: job.receivedBytes });
  });
}

/** POST /api/mobile/v1/upload/finish { uploadId } → { ok, path, name, bytes }。
 *
 * **同一 uploadId 再收一次是回放，不是新上传**：落盘（rename）已经做完、回包却在路上丢了
 * 的时候，手机那边只能再收一次 —— 那一发必须拿回第一次的那份结果，否则它会把一次成功的
 * 上传判成失败、让用户白传一遍整个文件。认不出的 uploadId 仍然 404（不能靠「新建一个空
 * 上传」蒙过去）。
 */
async function handleUploadFinish(_ctx, req, res) {
  const body = await readJsonBody(req);
  const uploadId = String((body && body.uploadId) || '');
  const pending = await withUploadWrite(uploadId, async () => {
    const job = uploads.get(uploadId);
    if (!job) {
      const replay = await resolveFinishedUpload(uploadId);
      if (replay) return sendJson(res, 200, { ok: true, ...replay, uploadId });
      return fail(res, 404, 'unknown-upload', '上传会话不存在或已结束');
    }

    // v3 缺字节时保留上传，客户端补齐后仍可收口。
    if (job.wire === 'bin' && job.receivedBytes !== job.total) {
      return sendJson(res, 400, {
        ok: false,
        error: { code: 'incomplete', message: `上传还没收齐（已收 ${job.receivedBytes} / ${job.total} 字节）`, received: job.receivedBytes },
      });
    }
    if (!job.finishPromise) {
      if (job.expiryTimer) clearTimeout(job.expiryTimer);
      job.expiryTimer = null;
      const dir = job.destDir || path.join(inboxRoot(), today());
      // 项目独占负责判重与落盘；Promise 不捕获 res，首个连接断开后重试仍共用结果。
      job.finishPromise = withProjectWrite(queueKeyOf(job.destRoots, dir), async () => {
        try {
          if (!job.destDir) await fsp.mkdir(dir, { recursive: true });
          const target = await uniquePath(dir, job.name);
          try {
            await fsp.rename(job.stagingPath, target);
          } catch (error) {
            if (error.code !== 'EXDEV') throw error;
            await fsp.copyFile(job.stagingPath, target);
            try { await fsp.unlink(job.stagingPath); } catch { /* 落点已完整写好，残片留给清扫 */ }
          }
          const result = { path: target, name: path.basename(target), bytes: job.bytes };
          await rememberFinishedUpload(uploadId, result);
          // 日期目录已经建好：同机与跨设备的读放行都按 `inboxDays` 认它，不依赖历史声明。
          if (!job.destDir) await inboxDays();
          return { status: 200, body: { ok: true, ...result, uploadId } };
        } catch (error) {
          try { await fsp.unlink(job.stagingPath); } catch { /* 已经不在了 */ }
          return { status: 500, body: { ok: false, error: { code: 'inbox-unavailable', message: `落盘失败：${error.message}` } } };
        } finally {
          removeUpload(uploadId, job);
        }
      });
    }
    // 只发布收口身份；在锁外等待项目写队列，让后到的 chunk/abort 能立即看到已收口。
    return { finishPromise: job.finishPromise };
  });
  if (!pending || !pending.finishPromise) return;
  const result = await pending.finishPromise;
  return sendJson(res, result.status, result.body);
}

/** POST /api/mobile/v1/upload/abort { uploadId } → { ok }。 */
async function handleUploadAbort(_ctx, req, res) {
  const body = await readJsonBody(req);
  const uploadId = String((body && body.uploadId) || '');
  return withUploadWrite(uploadId, async () => {
    const job = uploads.get(uploadId);
    // finish 一经接收就由落盘任务持有暂存，和已完成后 abort 一样只确认，不撤回收口。
    if (job && !job.finishPromise) {
      removeUpload(uploadId, job);
      try { await fsp.unlink(job.stagingPath); } catch { /* 已经不在了 */ }
    }
    sendJson(res, 200, { ok: true });
  });
}

const UPLOAD_EXPIRED_MESSAGE = '这张图片的上传已过期，请重新发送';

/**
 * 把 content 里带 `uploadId` 的图片块补成内联 base64。
 *
 * 宿主的 `session.prompt` 只认 `{type:'image', mediaType, data}`，所以这一步要在宿主
 * 那一跳之前完成：手机到宿主这一段只传 uploadId，字节早就在分片上传时落盘了。
 *
 * 整份读进内存是这条通道的形状决定的 —— 内联块本身就是一个 base64 字符串，没有按流交给宿主
 * 的入口。也是因此这里不设体积门槛：单张多大由桌面端的附件限制定，真超了由宿主在 prompt 那
 * 一跳用原话回绝；插件再拦一道，只会把「宿主说附件太大」变成一句假的「上传已过期」。
 *
 * @returns {Promise<string|null>} 有块补不上就回一句给用户看的话，全补上了回 null。
 */
async function inlineUploadedImageBlocks(content) {
  for (const block of content) {
    if (!block || block.type !== 'image') continue;
    if (typeof block.data === 'string' && block.data) continue;
    const record = await resolveFinishedUpload(block.uploadId);
    // 画布素材那份没有 `path`（只按哈希躺在画布库里），不能拿来内联：照旧报「过期」。
    if (!record || !record.path) return UPLOAD_EXPIRED_MESSAGE;
    try {
      const bytes = await fsp.readFile(record.path);
      if (!bytes.length) return UPLOAD_EXPIRED_MESSAGE;
      block.data = bytes.toString('base64');
      if (!block.name) block.name = record.name;
    } catch {
      return UPLOAD_EXPIRED_MESSAGE;
    }
  }
  return null;
}

module.exports = {
  handleUploadBegin,
  handleUploadChunk,
  handleUploadFinish,
  handleUploadAbort,
  sanitizeName,
  inboxRoot,
  sweepStaging,
  sweepExpiredUploads,
  sweepFinishedReceipts,
  STAGING_TTL_MS,
  CHUNK_BYTES,
  CHUNK_MAX_BYTES,
  resolveFinishedUpload,
  inlineUploadedImageBlocks,
};
