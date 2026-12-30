// 2026-12-31：写回结算前做一次最终公网 health 复核（不通带最终 frp.status() 原因报错），
// 通了只单独记最终 frpc 运行态/降级提示，绝不写 notice、也不把 frpc.running 设为 done 前置。
// 本次改动：反馈 9405:27168 —— 一键写回新生成的 frpc 配置直接落专属回环入口（127.0.0.2 + 实绑入口端口），不再写死 127.0.0.1:51887 撞上更具体的回环抢占。
// 本次改动：反馈 8705:25509 —— frps 上传失败把本机 OpenSSH 发送侧的 Permission denied 误报成「服务器写不进 /tmp」；写盘分支前先认本机发送特征（ssh_packet_write_poll/wsasend/send: ... Permission denied）单独提示本机出站被拦。
// 2026-12-27：Windows 私钥 ACL 收紧改为等它真跑完、失败写进 notice；私钥权限被 OpenSSH 拒绝在 SSH 就绪探活里立刻抛出，不再空等 40 次再报成「连不上/查安全组」。
// 2026-12-27：反馈 8127:23931 —— 缺 SSH 客户端（SSH_CLIENT_MISSING）在 SSH 就绪探活里立刻原样抛出，不按 sshd 未就绪重试 40 次、不再包成「SSH 连不上」。
// 本次改动：一键搭建的非交互 ssh/scp 带 -o IdentitiesOnly=yes，不让 ssh-agent 里其他身份先耗尽服务端 MaxAuthTries。
// 本次改动：反馈 7326:22033 —— 预取与部署并发进 resolveFrpsBytes 时合并成一份在飞操作，不再互相校验/删半截包。
// 本次改动：反馈 7347:22093 —— 私钥路径从 setup.keyFile 解析，老状态回退默认路径，让各密钥对独立私钥在 ssh/scp 三处一致生效。
// 本次改动：反馈 7280:21887 —— frps 下载只有全源都是文件系统错时才附安全软件提示；混合证书/DNS/超时错不误导归因。
// 本次改动：反馈 8087:23833 —— 非交互 ssh 不再用 -n 关 stdin（Windows 自带 OpenSSH 7.7p1 带 -n 会跑完不退出、卡到超时），改由 exec() 主动 end stdin，语义等价且新旧版本都不挂；stdin 上传路径不动。
// 本次改动：反馈 7237:21741 —— 非交互 ssh 命令加 -n 关闭 stdin，Windows OpenSSH 不再让 mkdir/rm 等命令挂到 30 秒超时；stdin 上传路径不动。
// 2026-12-21：写私钥前的 icacls 改成同步执行，首次创建实例时不再因异步竞态报 EPERM。
// 本次改动：frps 下载成功时留下的内存字节直接解包，落盘归档被安全软件隔离也不再终判失败；盘上缓存读不出照旧重下。
// 本次改动：反馈 5844 续 —— 上传后先把临时目录里的 frps.toml 降到 600，装完删掉服务器上的 /tmp/dsh-frp，token 副本不再留在 644 的临时目录里。
// 本次改动：反馈 5843 —— 装 frps 改为经 ssh stdin 直写服务器，本机不再落 frps 二进制，消掉解包后到上传前被按内容拦截的安全软件删掉的窗口；校验过的归档留作预取缓存；上传失败按连不上/服务器写不进/安装失败分别给人话。
// 本次改动：反馈 5760:17382 —— frps 下载全源失败且带文件系统错时补安全软件人话；等链路有进展（starting/retrying/字节增长）就续等，总预算对齐 10 分钟写回预算。
// 本次改动：反馈 5752:17351 —— 装 frps 的 SSH 调用单独给 120 秒预算并按阶段标记报错；install.sh 改同目录临时文件 + mv 原子替换，中断不再留半截文件。
// 本次改动：frps 先取随插件发布的 linux-x64 平台包（npm 镜像），取不到再走官方 release 与代理。
// 本次改动：反馈 5715:17233 —— scp 在 existsSync 之后读到文件被删时，按缺失文件给人话，不再直出原始 stat 错误。
// 2026-12-20：反馈 5661:17007 —— frps 解包改内存解出，不再让系统 tar 二次打开已校验的安装包，消掉杀软删/锁竞态。
// 2026-12-20：反馈 5643:16904 —— frps 半截包跨调用续传，旁挂轻量 meta 记资产身份，换版本就丢旧字节。
// 2026-12-17：frps 下载补 sha256 校验，与 frpc 共用 provision 钉死的资产与校验值，不两处写死漂移。
// 2026-12-19：反馈 5117 —— scp 上传超时不再被 known_hosts 警告盖掉，上传预算放宽到 5 分钟并给人话。
// 2026-12-19：总开关关着时写回提前给出人话（缺本地上游、不替你开、页面上有一键打开再重试）。
// 2026-12-19：反馈 5486:16448 —— 7000 探不通时并列提示安全组与本机按目的端口拦出站，不再只指向安全组。
// 2026-12-19：反馈 5546 —— 换地域重写同一份私钥前先恢复写权限（Windows 重置 ACL、POSIX 恢复属主写位），写完仍收紧。
'use strict';

/**
 * 2026-12-15：一键搭建第八步的服务器侧确定性操作。
 *
 * 只做固定三件事：SSH 上去装 frps、生成 token 并写回本机插件、从外网复核健康接口。
 * 命令和路径全写死在模块里，网页只触发步骤，不传命令、不传密钥；私钥和 token 只落本机。
 * 失败时抛带上下文的错误，由主执行器写成状态，交给盯流程的 AI 接手。
 * 2026-12-15：控制面探测兼容只听局域网的宿主，只试回环与本机网卡地址；写回沿用探到的地址。
 * 2026-12-15：setup 状态与 frp 工作目录里那几个文件先写同目录临时文件再改名，避免写坏。
 * 2026-12-15：修第八步写回的确定性缺陷：frpc 晚连上被单次状态查询误判失败、整份回写盖掉页面配置、Linux 控制面端口探测不到。
 * 2026-12-16：frps 后台启动后公网 7000 端口改为有界轮询探活，晚几秒才 bind 完成的情况不再被单次探测误判失败。
 * 2026-12-16：实例刚到 Running 时 sshd 未必已监听，首次 SSH 改为有界重试探活，不再单次连接就报 Connection closed。
 * 2026-12-18：known_hosts 路径不再交给 OpenSSH 解析（用户目录含单引号会报 invalid quotes），改用空设备。
 * 2026-12-18：反馈 4970/4973 —— Win32-OpenSSH 不认 none，空设备按平台取 NUL / /dev/null。
 * 2026-12-18：frps 落盘后的归档/解包残留清理加容错，句柄被占用时不再中断已经校验通过的安装。
 * 2026-12-18：写回超时按首次下载预算放宽到 10 分钟，超时不再报失败，改由 waitFrpLinked 接着等链路。
 * 2026-12-18：frps 安装包下载对齐 frpc 的多源回退（官方 + gh-proxy/ghfast/ghproxy），不再只靠本机 curl 拉 GitHub。
 * 2026-12-18：反馈 4955/4957/4959 —— 写回等链路到点的报错改成「配置已保存 + 差什么 + 可直接重试写回」。
 * 2026-12-18：反馈 4955/4959/4061 族 —— Windows 上用私钥前收紧 ACL，ssh 报私钥权限时给中文和可照抄命令。
 * 2026-12-18：frps 先等 SSH 就绪再解包，scp 前逐个确认本机文件还在；被安全软件按内容删掉时给人话，不再直出原始 stat 错误。
 * 2026-12-18：SSH 等就绪到上限的报错补上本机出站 22 可能被拦（换网络/备用端口），不再只指向安全组与密钥。
 * 2026-12-18：ssh / scp 先按 PATH、再按各平台固定目录定位，启动器拉起的宿主丢了 System32\OpenSSH 也能用；都找不到时给人话。
 * 2026-12-18：反馈 5082/5113 —— 校验读包被安全软件删/占时先短重试，仍读不出来给人话，不再直出 UNKNOWN 原始错误。
 * 2026-12-19：反馈 5399/16111 —— 写回等 frp 首下时 Node fetch 默认 5 分钟 headersTimeout 早于 10 分钟预算触发，
 * 抛的 TypeError: fetch failed 也算「还在下载」走续等，不再误判成失败；真网络错误与非 2xx 仍当场失败。
 */

const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFile, execFileSync } = require('node:child_process');
const paths = require('../shared/paths.js');
const { dshHome } = paths;
// 同一份 frp release：版本、包名、sha256 只认 provision 那张表。装到公网服务器长期以 root 跑的
// frps 更要校验，不能只校验本机的 frpc；换版本时改 provision 一处即可，这里跟着走。
const { FRP_VERSION, ASSETS: FRP_ASSETS, baseUrlsOf, extractTarGzEntry } = require('../frpc/provision.cjs');
const { downloadAssetToFile } = require('../shared/binary-download.cjs');
const { sshBin, missingSshClient } = require('./ssh-bin.js');
const FRP_LINUX_ASSET = FRP_ASSETS['linux-x64'];
// 平台包里的 frps 二进制单独钉一份 sha256：npm 包与官方压缩包都按它复核。
const FRPS_SHA256 = '4ad311e0630cf12945041143b926f515458836e896ff93c253d43c98cf304b89';
const FRPS_PACKAGE_URL = `https://registry.npmmirror.com/dsh-mobile-frpc-linux-x64/-/dsh-mobile-frpc-linux-x64-${FRP_VERSION}.tgz`;
const SSH_USER = 'alpine';
const FRP_DIR = '/tmp/dsh-frp';
const FRP_CONTROL_PORT = 7000;
const TUNNEL_PORT = 51887;
// 专属回环入口绑定在 127.0.0.1；宿主若也只占 127.0.0.1:51887，同端口上更具体的绑定会抢走回环
// health。新建公网线路改落 127.0.0.2（同机环回地址，0.0.0.0 的局域网监听仍可应答），绕开抢占。
const DEDICATED_LOOPBACK_HOST = '127.0.0.2';
const SSH_TIMEOUT = 30_000;
// 首次 OpenRC 启动要建 pidfile、拉依赖，正常也可能超过 30 秒；安装这一条单独给足预算，
// 不能拿普通 SSH 命令的 30 秒把它误判成失败。超时按 install.sh 打的阶段标记说清停在哪。
const INSTALL_TIMEOUT = 120_000;
// frps 二进制约 21MB，慢上行 60 秒传不完；一次就判死会让整步失败（反馈 5117）。
// 单次给足 5 分钟比「失败后再重传一遍」简单可靠：重传是从头发，慢网下只会更慢。
const SCP_TIMEOUT = 5 * 60_000;
// frps 改走 ssh stdin 直传，体量同样是约 21MB、同样吃自己这边的上行，预算沿用 scp 那 5 分钟。
const UPLOAD_TIMEOUT = SCP_TIMEOUT;
const HEALTH_TIMEOUT = 8_000;
// 写回会在对端同步等 frp 重启；首次启动要整包下载 frpc，单源硬上限是 max(空闲 120s×5, 60s) = 600s。
// 60 秒必然把还在下载的首次启动误判成失败，放宽到这个预算；真超时再交给 waitFrpLinked 续等。
const WRITEBACK_TIMEOUT = 10 * 60_000;
const FRPS_PORT_WAIT_ATTEMPTS = 40;
const FRPS_PORT_WAIT_INTERVAL = 2000;
const SSH_WAIT_ATTEMPTS = 40;
const SSH_WAIT_INTERVAL = 2000;
const VERIFY_READ_ATTEMPTS = 3;
const VERIFY_READ_INTERVAL = 200;
const STATUS_READ_TIMEOUT = 5_000;

let controlPort = 0;
/** 宿主 webServer 的实绑端口由部署路由注册时传进来，本机 status 口优先于命令行探测。 */
function setControlPort(port) {
  const value = Number(port);
  controlPort = Number.isInteger(value) && value > 0 && value < 65536 ? value : 0;
}

function setupFile() { return path.join(dshHome(), 'mobile-setup-state.json'); }
/** 私钥路径以 setup.keyFile 为准；老状态没记过时回退默认路径，兼容已部署实例。 */
function keyFile() { return readSetup().keyFile || path.join(dshHome(), 'mobile-deploy-key.pem'); }
function workDir() { return path.join(dshHome(), 'mobile-deploy-frp'); }
function tokenFile() { return path.join(workDir(), 'frp-token'); }
/** Windows 的 OpenSSH 只认 NUL，类 Unix 用 /dev/null；值里不含用户目录，空格和单引号都进不了命令行。 */
function knownHostsFile() { return process.platform === 'win32' ? 'NUL' : '/dev/null'; }

function readSetup() {
  try { return JSON.parse(fs.readFileSync(setupFile(), 'utf8')) || {}; } catch { return {}; }
}

/** 同目录临时文件 + rename：token、配置、状态文件都不会留下写了一半的内容。 */
function atomicWrite(file, content, mode = 0o600) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(tmp, content, { mode });
    try { fs.chmodSync(tmp, mode); } catch { /* Windows 上权限位有限，忽略 */ }
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 临时文件清不掉不影响主流程 */ }
    throw error;
  }
}
function writeSetup(next) {
  atomicWrite(setupFile(), `${JSON.stringify(next, null, 2)}\n`);
}
/** 写回前重新读一次，只合入本次字段，别盖掉部署期间页面改的 billing/region。 */
function patchSetup(changes) {
  const current = readSetup();
  Object.assign(current, changes);
  writeSetup(current);
  return current;
}

/** OpenSSH 第一次连新主机会往 stderr 打这条警告；它不是失败原因，拼文案前要剔掉。 */
function withoutKnownHostsWarning(text) {
  return String(text || '')
    .split('\n')
    .filter((line) => !/^Warning: Permanently added .* to the list of known hosts\.?$/.test(line.trim()))
    .join('\n')
    .trim();
}

/** execFile 的 timeout 会杀掉子进程：killed / ETIMEDOUT 是超时证据，跟命令自己报的错分开。 */
function isExecTimeout(error) {
  return error?.killed === true || error?.code === 'ETIMEDOUT';
}

function exec(bin, args, timeout = SSH_TIMEOUT) {
  return new Promise((resolve, reject) => {
    const child = execFile(bin, args, { encoding: 'utf8', timeout, maxBuffer: 2 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout.trim());
      // stderr 只剩那条警告时不能当失败原因：先取正文，正文空再按超时或原始错误说。
      const detail = withoutKnownHostsWarning(stderr);
      // 超时/中断时 stdout 里已经有 install.sh 打出的阶段标记，留给调用方说清停在哪一步。
      const output = withoutKnownHostsWarning(stdout);
      if (isExecTimeout(error)) {
        return reject(Object.assign(new Error(detail || `命令超时（${Math.round(timeout / 1000)} 秒内没有结束）`), { timedOut: true, stdout: output, stderr: detail }));
      }
      reject(Object.assign(new Error(String(detail || error.message || error).trim().slice(0, 600)), { stdout: output, stderr: detail }));
    });
    // 2026-12-27：反馈 8087:23833 —— stdin 在这里关掉（EOF 等同 -n 的 /dev/null），参数里不写 -n：
    // Windows 自带的 OpenSSH_for_Windows_7.7p1 带 -n 时命令跑完不退出，只能等到超时；7.8+ 与 POSIX 都兼容。
    if (child?.stdin) {
      child.stdin.on('error', () => {});
      try { child.stdin.end(); } catch { /* 进程已退出就算了 */ }
    }
  });
}

function windowsAccount() {
  const user = process.env.USERNAME || os.userInfo().username;
  return process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${user}` : user;
}

/** icacls 参数：去掉继承，只留当前用户 + SYSTEM + Administrators 的指定权限（默认只读）。 */
function keyAclArgs(file, permission = 'R') {
  return [file, '/inheritance:r', '/grant:r', `${windowsAccount()}:${permission}`, `SYSTEM:${permission}`, `Administrators:${permission}`];
}

let keyFileLocked = '';
let keyFileLockError = '';
let keyFileLockNotice = '';
let keyFileLockJob = null;
/**
 * Windows 的 OpenSSH 会拒绝 ACL 过宽的私钥（UNPROTECTED PRIVATE KEY FILE）：文件权限位不改 ACL，
 * 新建的私钥会继承父目录（例如 CodexSandboxUsers）的授权。这里收紧一次，**等它跑完再返回**：
 * 2026-12-27：以前是 fire-and-forget、错误全吞，收紧失败只会表现成「SSH 连不上」；
 * 现在失败落进该步 notice（并留原因给 sshFailure），keyFileLocked 只在真成功后才记，失败下次连接前再试。
 */
function lockDownKeyFile(file = keyFile(), options = {}) {
  keyFileLockJob = runKeyLockDown(file, options);
  return keyFileLockJob;
}

/** 等最近一次收紧真跑完：连接前调用，失败已经在 notice 里，这里不抛。 */
async function waitKeyFileLocked() {
  if (keyFileLockJob) await keyFileLockJob;
}

async function runKeyLockDown(file, { platform = process.platform, run = execFile } = {}) {
  if (platform !== 'win32' || keyFileLocked === file) return;
  try {
    await new Promise((resolve, reject) => {
      run('icacls', keyAclArgs(file), { windowsHide: true }, (error) => (error ? reject(error) : resolve()));
    });
  } catch (error) {
    // 不阻断连接（真原因仍由 ssh 给出），但这次失败必须让人看得见，不能悄悄当成功。
    keyFileLocked = '';
    keyFileLockError = String(error?.stderr || error?.message || error || '').trim().slice(0, 300) || 'icacls 执行失败';
    const notice = `私钥权限没能自动收紧（${keyFileLockError}）：Windows 上的 OpenSSH 可能因此拒绝这份私钥。需要时用管理员身份打开 PowerShell 执行：icacls "${file}" /inheritance:r /grant:r "${windowsAccount()}:R" SYSTEM:R Administrators:R`;
    // 同一个失败只写一次，别在每次连接前把状态文件刷一遍。
    if (keyFileLockNotice !== notice) {
      keyFileLockNotice = notice;
      try { patchSetup({ notice, noticeAt: Date.now() }); } catch { /* 状态文件写不进去也不能挡住连接 */ }
    }
    return notice;
  }
  keyFileLocked = file;
  keyFileLockError = '';
  // 收紧成功就把上一次的失败提示收掉，别让人还盯着一条已经过期的故障。
  if (keyFileLockNotice) {
    const stale = keyFileLockNotice;
    keyFileLockNotice = '';
    try { if (readSetup().notice === stale) patchSetup({ notice: '', noticeAt: 0 }); } catch { /* 同上 */ }
  }
}

/**
 * 写私钥前先恢复写权限：Windows 新建私钥会继承父目录授权，不给完全控制写不进去。
 * Windows 把同一组账号重置成完全控制，POSIX 恢复属主写位；写完由 lockDownKeyFile 再收紧。
 * 恢复失败不在这里抛，让真正的写入错误带着原始原因暴露；缓存一并清掉，否则写完那次收紧会被跳过。
 */
function unlockKeyFile(file = keyFile(), { platform = process.platform, run = execFileSync } = {}) {
  keyFileLocked = '';
  try {
    // 必须同步跑完再返回：调用方紧接着写私钥，异步 icacls 会与写入竞态，首次创建时写不进去（EPERM）。
    if (platform === 'win32') run('icacls', keyAclArgs(file, 'F'), { windowsHide: true });
    else fs.chmodSync(file, 0o600);
  } catch { /* 同上 */ }
}

/** OpenSSH 报私钥权限不对时补一句中文和可照抄的修复命令，别只甩英文原文。 */
function sshFailure(error) {
  // ssh 抛一次、waitSshReady 再抛一次：补过说明的错误别叠两遍。
  if (error?.keyPermission) return error;
  const text = String(error && error.message ? error.message : error);
  if (!/UNPROTECTED PRIVATE KEY|bad permissions/i.test(text)) return error;
  const file = keyFile();
  const command = `icacls "${file}" /inheritance:r /grant:r "${windowsAccount()}:R" SYSTEM:R Administrators:R`;
  // 只有真的收紧成功才敢说「已经收紧过」，否则就是谎报；私钥权限是确定性失败，重试不会自己变好。
  const acl = keyFileLocked === file
    ? '已经自动收紧过一次；'
    : `这次自动收紧没成功（${keyFileLockError || 'icacls 没跑'}）；`;
  const friendly = new Error(`${text}\nWindows 的 OpenSSH 认为这份私钥权限太宽（其它用户或继承授权能读），所以拒绝使用。私钥权限是确定性问题，重试不会变好。${acl}用管理员身份打开 PowerShell 执行：${command}`);
  friendly.keyPermission = true;
  return friendly;
}

/**
 * 下载到的整包必须和 provision 钉死的官方 sha256 一致才准解压。
 *
 * 校验不符就地删掉坏包再抛错：下一轮仍会重新下载，
 * 坏字节绝不走到 tar / 安装脚本，更不会装到公网服务器上。
 * 读文件失败不一定是包坏了：安全软件会按内容把包删掉或短暂占着，先短重试两三次；
 * 仍读不出来就给人话，别把 UNKNOWN/EACCES 这类系统错误直出给用户。
 * 校验通过时把这次读到的字节原样返回，供 resolveFrpsBytes 直接在内存里解包，不再二次开文件。
 */
async function verifyArchive(archive, expectedSha256, {
  readFile = (file) => fs.readFileSync(file),
  pause = sleep,
  attempts = VERIFY_READ_ATTEMPTS,
  interval = VERIFY_READ_INTERVAL,
} = {}) {
  let got;
  let bytes;
  for (let attempt = 0; ; attempt += 1) {
    try {
      bytes = readFile(archive);
      got = crypto.createHash('sha256').update(bytes).digest('hex');
      break;
    } catch {
      if (attempt + 1 >= attempts) {
        throw new Error(`读取 frps 下载包失败：下载的安装包读不出来（已短重试 ${attempts} 次），多半是安全软件把它删了或占着；把它加进信任/排除项后重试这一步。`);
      }
      await pause(interval);
    }
  }
  if (got !== expectedSha256) {
    try { fs.rmSync(archive, { force: true }); } catch { /* 删不掉也不让它进 tar */ }
    throw new Error(`frps 下载包 sha256 校验失败：预期 ${expectedSha256}，实际 ${got}，已丢弃这一份`);
  }
  return bytes;
}

/** 半截包旁的身份标记：与 frpc preparePartial 同一套守卫，换版本就丢旧字节。 */
function frpsArchiveMeta(archive) { return `${archive}.meta`; }

/**
 * 跨调用续传的起点：只有标记里的身份和本次资产一致、且半截包还在盘上，才认这些字节；
 * 换版本（文件名或 sha256 变了）或没有标记就删掉旧包，从零开始——绝不把旧版本的字节续上去。
 */
function frpsResumeBytes(archive, identity) {
  let same = false;
  try {
    same = JSON.parse(fs.readFileSync(frpsArchiveMeta(archive), 'utf8'))?.identity === identity;
  } catch { same = false; }
  if (!same) {
    try { fs.rmSync(archive, { force: true }); } catch { /* 删不掉也会被下面的从头重写覆盖 */ }
    return 0;
  }
  try { return fs.statSync(archive).size; } catch { return 0; }
}

/**
 * 拉 frps 安装包：复用 frpc 那条「官方 + 镜像」多源回退，同一份资产、同一份 sha256。
 *
 * 镜像只换传输路径，校验不过的字节当场丢弃；传输中断留下的半截包按 Range 续给下一源。
 * 半截包跨调用也续：盘上留一个只记身份的轻量标记，身份一致才把已有字节当首源 Range 起点。
 * 走 Node fetch 流式落盘，不调本机 curl —— Windows 上 curl 的 Schannel 吊销检查会直接报连不上。
 * 成功时把下载器已校验过的字节原样返回：落盘归档只是缓存，安全软件随后隔离它不影响本次解包。
 */
async function downloadFrpsArchive(archive, { fetchImpl, asset = FRP_LINUX_ASSET } = {}) {
  const identity = `${asset.file}:${asset.sha256}`;
  const meta = frpsArchiveMeta(archive);
  const attempts = [];
  let partialBytes = frpsResumeBytes(archive, identity);
  try { fs.writeFileSync(meta, JSON.stringify({ identity })); } catch { /* 标记写不出来也照常下载 */ }
  for (const base of baseUrlsOf()) {
    const url = `${String(base).replace(/\/+$/, '')}/${asset.file}`;
    const result = await downloadAssetToFile({
      url, targetPath: archive, fetchImpl, partialBytes, expectedSha256: asset.sha256, returnBuffer: true,
    });
    if (result.ok) {
      // 下完就摘掉标记：解压失败留下的完整包下次不会当半截去续（免得 Range 撞上 416）。
      try { fs.rmSync(meta, { force: true }); } catch { /* 同上 */ }
      return result.buffer;
    }
    attempts.push(result.message);
    partialBytes = result.code === 'checksum' ? 0 : Number(result.partialBytes) > 0 ? result.partialBytes : 0;
  }
  // 只有全部失败源都是文件系统错（权限、被删、被占、Windows 的 UNKNOWN）才指向安全软件：
  // 安全软件会按内容把下载中的包删掉或锁住，用户重试多少次都会撞同一堵墙；只要还夹着传输错就别这么归因。
  const fsError = /EPERM|EACCES|ENOENT|EBUSY|UNKNOWN|operation not permitted/i;
  const blockedByFs = attempts.length > 0 && attempts.every((message) => fsError.test(message));
  const hint = blockedByFs
    ? '\n多半是安全软件把下载的包判成可疑文件删了或拦着；把本机部署目录加进信任/排除项后重试这一步'
    : '';
  throw new Error(`下载 frps 安装包失败：${attempts.length} 个源均失败（${attempts.join('；')}）${hint}`);
}

/** 控制面只可能在本地：回环 + 当前网卡 IPv4，不试任意远程主机。 */
function localProbeHosts() {
  const hosts = ['127.0.0.1'];
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses || []) {
      if (address.family === 'IPv4' && !address.internal && !hosts.includes(address.address)) hosts.push(address.address);
    }
  }
  return hosts;
}

/** 本机控制面端点：宿主 webServer 端口优先，再按常见端口与 lsof / netstat 的监听端口补候选；只试本机地址。 */
async function controlEndpoint() {
  const candidates = new Set(controlPort ? [controlPort] : []);
  for (const port of [58782, 3080, 52772]) candidates.add(port);
  const baseCount = candidates.size;
  const opts = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] };
  try {
    const raw = execFileSync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], opts);
    for (const line of String(raw || '').split('\n')) {
      const match = /:(\d+) \(LISTEN\)$/.exec(line.trim());
      if (match && Number(match[1]) > 1024) candidates.add(Number(match[1]));
    }
  } catch { /* 没有 lsof 就换 netstat */ }
  if (candidates.size === baseCount) {
    try {
      const netstatArgs = process.platform === 'win32' ? ['-ano', '-p', 'TCP'] : ['-an', '-p', 'tcp'];
      const raw = execFileSync('netstat', netstatArgs, opts);
      for (const line of String(raw || '').split('\n')) {
        const trimmed = line.trim();
        // Windows 是 TCP ... LISTENING，Linux 是小写 tcp ... LISTEN，别用 Windows 专有的正则。
        if (!/^tcp/i.test(trimmed) || !/\bLISTEN(?:ING)?\b/i.test(trimmed)) continue;
        for (const token of trimmed.split(/\s+/)) {
          const match = /:(\d+)$/.exec(token);
          if (match && Number(match[1]) > 1024) { candidates.add(Number(match[1])); break; }
        }
      }
    } catch { /* 两种都没有就只试默认那几个 */ }
  }
  for (const host of localProbeHosts()) {
    for (const port of candidates) {
      try {
        const res = await fetch(`http://${host}:${port}/api/relay/status`, { signal: AbortSignal.timeout(1200) });
        if (res.ok && (await res.json())?.localPort) return { host, port };
      } catch { /* 换下一个 */ }
    }
  }
  throw new Error('找不到宿主控制面端口');
}

function sshArgs(ip, command) {
  return ['-i', keyFile(), '-o', 'StrictHostKeyChecking=no',
    '-o', `UserKnownHostsFile=${knownHostsFile()}`, '-o', 'ConnectTimeout=15',
    '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', `${SSH_USER}@${ip}`, command];
}

async function ssh(ip, command, timeout = SSH_TIMEOUT) {
  const bin = sshBin('ssh');
  if (!bin) throw missingSshClient('ssh');
  // 2026-12-27：收紧 ACL 跑完再连（异步 fire-and-forget 会与连接抢跑，失败还被吞掉）。
  lockDownKeyFile(keyFile());
  await waitKeyFileLocked();
  // 2026-12-27：反馈 8087:23833 —— 不再带 -n（Windows OpenSSH 7.7p1 会卡死），stdin 由 exec() 关闭；
  // sshUpload 共用 sshArgs 但要靠 stdin 传 21MB frps，这条路径不经过 exec()，仍然不动 stdin。
  return exec(bin, sshArgs(ip, command), timeout).catch((error) => { throw sshFailure(error); });
}

async function scp(ip, files) {
  const bin = sshBin('scp');
  if (!bin) throw missingSshClient('scp');
  const args = ['-i', keyFile(), '-o', 'StrictHostKeyChecking=no',
    '-o', `UserKnownHostsFile=${knownHostsFile()}`, '-o', 'ConnectTimeout=15',
    '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', ...files, `${SSH_USER}@${ip}:${FRP_DIR}/`];
  lockDownKeyFile(keyFile());
  await waitKeyFileLocked();
  return exec(bin, args, SCP_TIMEOUT).catch((error) => {
    if (error.timedOut) {
      throw new Error(`上传安装包超时：${SCP_TIMEOUT / 60_000} 分钟内没传完（frps 约 21MB，多是自己这边上行比较慢），换到网速好一些的网络后重试这一步；重试会整份重传。`);
    }
    // existsSync 检查通过、scp 真正 stat 时文件已经没了：同一个删文件窗口，按缺失文件给人话。
    // 文件其实还在时照旧透出原始错误，别的 stat 原因（权限等）也不冒充成安全软件问题。
    const text = String(error?.message || error);
    if (/stat local/i.test(text) && /No such file or directory/.test(text)) {
      const missing = files.filter((file) => !fs.existsSync(file));
      if (missing.length) {
        const names = missing.map((file) => path.basename(file)).join('、');
        throw new Error(`要上传的文件在解包后不见了（${names}；本机部署目录 ${workDir()}），多半是安全软件按内容删除的；把这些文件加进信任/排除项后重试这一步`);
      }
    }
    throw sshFailure(error);
  });
}

/**
 * 把 frps 字节经 ssh stdin 直写到服务器：本机不落二进制，`cat >` 在服务器侧建文件。
 * 连接失败、服务器写不进、超时各给一句能照做的中文，原始 errno 只留在附注里。
 */
function uploadFailure(error, ip, remotePath, stderr, timeout) {
  const detail = withoutKnownHostsWarning(stderr) || String(error?.message || error).trim();
  if (isExecTimeout(error)) {
    return new Error(`上传 frps 超时：${Math.round(timeout / 60_000)} 分钟内没传完（约 21MB，多是自己这边上行比较慢），换到网速好一些的网络后重试这一步；重试会整份重传。`);
  }
  if (/UNPROTECTED PRIVATE KEY|bad permissions/i.test(detail)) return sshFailure(new Error(detail));
  if (/Permission denied \(publickey|Host key verification failed/i.test(detail)) {
    return new Error(`SSH 登录被服务器 ${ip} 拒绝：密钥和这台主机对不上，或公钥没装进 ${SSH_USER} 用户；重新走一遍「绑定公网 IP」让插件重写密钥，再重试这一步。`);
  }
  if (/Connection refused|Connection timed out|Connection closed|No route to host|Network is unreachable|Could not resolve hostname|Operation timed out|Broken pipe/i.test(detail)) {
    return new Error(`连不上服务器 ${ip}：确认实例在运行、安全组放行 22 端口；如果本机网络拦了出站 22（公司网/校园网常见），换网络后重试这一步。`);
  }
  // 反馈 8705:25509：OpenSSH 本机发送侧（ssh_packet_write_poll / wsasend / send:）也会带 Permission denied，
  // 那是电脑上的出站被公司代理、安全软件或代理设置拦了，服务器那头没参与；必须先于下面的服务器写盘分支认出来。
  // 只认行首的本地 ssh 诊断，避免把远端 `sh: can't create ...: Permission denied` 误当成本机发送问题。
  const localSendDenied = /(?:^|\n)\s*ssh_packet_write_poll\s*:[^\n]*permission denied/i.test(detail)
    || /(?:^|\n)\s*wsasend\s*:[^\n]*(?:permission denied|access permissions)/i.test(detail)
    || /(?:^|\n)\s*send\s*:[^\n]*permission denied/i.test(detail);
  if (localSendDenied) {
    return new Error(`本机出站发送被拦：frps 还没送到服务器 ${ip}，是这台电脑的 ssh 出站被公司代理、安全软件或代理设置拦下了（服务器上没写盘）；放行本机 ssh 的发送、或换个网络/代理设置后重试这一步。`);
  }
  if (/No space left|Read-only file system|Permission denied|Is a directory|can't create|Disk quota|not permitted/i.test(detail)) {
    return new Error(`服务器上写不进 ${remotePath}：确认 /tmp 可写、磁盘没满；这是服务器那头的问题，处理好后重试这一步。`);
  }
  return new Error(`上传 frps 到服务器失败：${detail.slice(0, 300) || '服务器没有返回原因'}；重试这一步即可，会自动重传。`);
}

async function sshUpload(ip, remotePath, bytes, timeout = UPLOAD_TIMEOUT) {
  const bin = sshBin('ssh');
  if (!bin) throw missingSshClient('ssh');
  lockDownKeyFile(keyFile());
  await waitKeyFileLocked();
  return new Promise((resolve, reject) => {
    const child = execFile(bin, sshArgs(ip, `cat > ${remotePath}`), {
      encoding: 'utf8', timeout, maxBuffer: 2 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (!error) return resolve(withoutKnownHostsWarning(stdout));
      reject(uploadFailure(error, ip, remotePath, stderr, timeout));
    });
    // 远端提前退出（连不上/写不进）时 stdin 会 EPIPE，真正原因由 ssh 的 stderr 给出。
    if (child?.stdin) {
      child.stdin.on('error', () => {});
      try { child.stdin.end(bytes); } catch { /* 与上面的 EPIPE 同因，等 callback 报真正原因 */ }
    }
  });
}

function tcpOpen(host, port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    const done = (value) => { socket.destroy(); resolve(value); };
    socket.setTimeout(5000);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

async function sleep(ms) { await new Promise((resolve) => setTimeout(resolve, ms)); }

/** frps 命令返回不代表端口已经 bind：沿用 waitHealth 的有界轮询，失败到达上限才报错。 */
async function waitTcpOpen(host, port, { attempts = FRPS_PORT_WAIT_ATTEMPTS, interval = FRPS_PORT_WAIT_INTERVAL, probe = tcpOpen, pause = sleep } = {}) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await probe(host, port)) return true;
    if (attempt + 1 < attempts) await pause(interval);
  }
  return false;
}

/** 实例刚到 Running 时 sshd 可能还没起来：沿用 waitTcpOpen 的有界轮询，SSH 探活成功再往下走。 */
async function waitSshReady(ip, sshFn, { attempts = SSH_WAIT_ATTEMPTS, interval = SSH_WAIT_INTERVAL, pause = sleep } = {}) {
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await sshFn(ip, 'id -un');
    } catch (error) {
      // 2026-12-27：反馈 8127:23931 —— 本机缺 ssh.exe 不是「实例 sshd 还没就绪」，重试 40 次只会把
      // 真因盖成「SSH 连不上（已重试 40 次）」，让人误查网络/安全组；这类确定性失败原样抛出。
      if (error?.code === 'SSH_CLIENT_MISSING') throw error;
      // 2026-12-27：Windows 私钥 ACL 过宽被 OpenSSH 拒绝同样是确定性失败，多等几秒不会自己变好；
      // 按 sshd 未就绪重试 40 次只会白等再报成「连不上/查安全组」，把归因引错，这里立刻抛同一形状的人话。
      if (/UNPROTECTED PRIVATE KEY|bad permissions/i.test(String(error?.message || error))) throw sshFailure(error);
      lastError = error;
      if (attempt + 1 < attempts) await pause(interval);
    }
  }
  throw new Error(`SSH 连不上 ${ip}（已重试 ${attempts} 次），检查安全组/密钥；如果一直卡在连接超时，也可能是本机网络拦了出站 22（公司网/校园网/运营商常见），可换网络重试，或在这台主机的 SSH 配置里指定备用端口：${String(lastError?.message || lastError).slice(0, 300)}`);
}

function token() {
  try {
    const saved = fs.readFileSync(tokenFile(), 'utf8').trim();
    if (/^[0-9a-f]{48}$/.test(saved)) return saved;
  } catch { /* 第一次安装 */ }
  const generated = crypto.randomBytes(24).toString('hex');
  atomicWrite(tokenFile(), `${generated}\n`);
  return generated;
}

/**
 * 直接从平台包取 frps：同一个 npm 包（内含 frpc + frps）国内走 npmmirror，
 * 不再依赖 GitHub 与那几个代理。拿到的二进制按钉死的 sha256 复核，不符当没有。
 * 命中时只把字节留在内存，不写本机盘。
 */
async function fetchFrpsFromRegistry({ fetchImpl = fetch } = {}) {
  try {
    const res = await fetchImpl(FRPS_PACKAGE_URL, { signal: AbortSignal.timeout(180_000) });
    if (!res.ok) return null;
    const bytes = Buffer.from(await res.arrayBuffer());
    const frps = extractTarGzEntry(bytes, 'frps');
    if (crypto.createHash('sha256').update(frps).digest('hex') !== FRPS_SHA256) return null;
    return frps;
  } catch { return null; }
}

/**
 * 解出这一轮要装的 frps 字节。整个模块只在这里拿到二进制，且只放内存：
 * 本机部署目录里从来没有 frps 可删，按内容拦截的安全软件也就没有下手窗口。
 * 盘上只留校验过的归档：下次（包括宿主重启后）先按 sha256 复核它、直接内存解出，
 * 慢网用户不会因为一次重启就重下 21MB；归档只在校验不过时由 verifyArchive 丢掉。
 */
let frpsBytes = null;
let frpsInflight = null;
async function resolveFrpsBytesOnce({ fetchImpl, asset = FRP_LINUX_ASSET } = {}) {
  if (frpsBytes) return frpsBytes;
  const dir = workDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const archive = path.join(dir, 'frp.tar.gz');
  // 预取留下的归档还在、且 sha256 对得上：直接从它内存解出，一次下载都不发。
  if (fs.existsSync(archive)) {
    try {
      frpsBytes = extractTarGzEntry(await verifyArchive(archive, asset.sha256), 'frps');
      return frpsBytes;
    } catch { /* 残缺/对不上：verifyArchive 已删坏包，走原来的下载路径重下 */ }
  }
  const fromPackage = await fetchFrpsFromRegistry({ fetchImpl });
  if (fromPackage) {
    frpsBytes = fromPackage;
    return frpsBytes;
  }
  const bytes = await downloadFrpsArchive(archive, { fetchImpl, asset });
  // 下载器边写边算的 sha256 已对上同一份预期值，直接用这份内存字节解包，
  // 下完不再读第二遍盘：安全软件下完几秒内隔离归档，也走不到「读取 frps 下载包失败」。
  frpsBytes = extractTarGzEntry(bytes, 'frps');
  // 归档留着当预取缓存（约 21MB）：装完也不删，下次先校验它就能省掉整包下载。
  // 只清早期系统 tar 留下的解包目录；句柄占用/杀软短锁时留待下次，不能中断安装。
  try { fs.rmSync(path.join(dir, `frp_${FRP_VERSION}_linux_amd64`), { recursive: true, force: true }); } catch { /* 同上 */ }
  return frpsBytes;
}

/**
 * 后台预取与部署第 5 步会同时进这里：整个「读缓存→校验→下载→解包」合并成一份在飞 Promise，
 * 后来者复用同一结果，不会一边写 frp.tar.gz、一边校验/删掉正在写的半截包。
 */
function resolveFrpsBytes(options = {}) {
  if (frpsInflight) return frpsInflight;
  frpsInflight = resolveFrpsBytesOnce(options).finally(() => { frpsInflight = null; });
  return frpsInflight;
}

/** 三份小配置才落本机部署目录，随 scp 传；frps 二进制不在这里。 */
function writeFrpsConfig(secret) {
  const dir = workDir();
  atomicWrite(path.join(dir, 'frps.toml'), [
    `bindPort = ${FRP_CONTROL_PORT}`,
    'auth.method = "token"',
    `auth.token = "${secret}"`,
    '',
  ].join('\n'));
  atomicWrite(path.join(dir, 'frps.init'), [
    '#!/sbin/openrc-run',
    'name="frps"',
    'command="/usr/local/bin/frps"',
    `command_args="-c /etc/frp/frps.toml"`,
    'command_background="yes"',
    'pidfile="/run/frps.pid"',
    'depend() { need net; }',
    '',
  ].join('\n'), 0o755);
  atomicWrite(path.join(dir, 'install.sh'), installScript(), 0o755);
}

/** 预取用：把校验过的字节留在内存、配置写好；部署那步直接从这里取，不再读本机二进制。 */
async function prepareFiles(options = {}) {
  const secret = token();
  await resolveFrpsBytes(options);
  writeFrpsConfig(secret);
  return secret;
}

/**
 * 服务器侧安装脚本。每个目标都先写到同目录的临时文件、改好权限再 mv 到最终路径：
 * mv 是同文件系统内的原子 rename，中断只会留下一个隐藏临时文件，不会把正在用的
 * frps / 配置 / init 脚本改成半截。`doas -n` 不读密码，heredoc 也别用。
 * 阶段标记用 echo 打到 stdout，SSH 超时被杀时上层靠最后一条标记说清停在哪。
 */
function installScript() {
  return [
    '#!/bin/sh',
    'set -eu',
    "echo 'DSH_INSTALL_PHASE=copy'",
    'doas -n mkdir -p /etc/frp',
    `doas -n cp ${FRP_DIR}/frps /usr/local/bin/.frps.install.$$`,
    'doas -n chmod 755 /usr/local/bin/.frps.install.$$',
    'doas -n mv /usr/local/bin/.frps.install.$$ /usr/local/bin/frps',
    `doas -n cp ${FRP_DIR}/frps.toml /etc/frp/.frps.toml.install.$$`,
    'doas -n chmod 600 /etc/frp/.frps.toml.install.$$',
    'doas -n mv /etc/frp/.frps.toml.install.$$ /etc/frp/frps.toml',
    `doas -n cp ${FRP_DIR}/frps.init /etc/init.d/.frps.install.$$`,
    'doas -n chmod 755 /etc/init.d/.frps.install.$$',
    'doas -n mv /etc/init.d/.frps.install.$$ /etc/init.d/frps',
    "echo 'DSH_INSTALL_PHASE=register'",
    'doas -n rc-update add frps default',
    "echo 'DSH_INSTALL_PHASE=start'",
    'if [ -f /run/frps.pid ]; then doas -n kill "$(doas -n cat /run/frps.pid)" 2>/dev/null || true; fi',
    'doas -n rc-service frps zap 2>/dev/null || true',
    'doas -n rc-service frps start',
    'doas -n rc-service frps status',
    "echo 'DSH_INSTALL_PHASE=verify'",
    '/usr/local/bin/frps --version',
    '',
  ].join('\n');
}

const INSTALL_PHASES = {
  copy: '安装 frps 文件到系统目录',
  register: '注册开机自启',
  start: '启动 frps 服务',
  verify: '核对 frps 版本',
};

/** 从脚本输出里取最后一条阶段标记，翻成人话；没打出来就返回空串。 */
function installPhase(text) {
  const marks = String(text || '').match(/DSH_INSTALL_PHASE=([a-z]+)/g);
  const last = marks && marks[marks.length - 1].split('=')[1];
  return INSTALL_PHASES[last] || '';
}

/**
 * 跑服务器上的 install.sh。首次 OpenRC 启动可能合法超过普通 SSH 的 30 秒，所以单独用
 * INSTALL_TIMEOUT；失败时按脚本打的阶段标记说清停在哪一步，并带上命令自己的原因。
 */
async function installFrps(ip, sshFn = ssh) {
  try {
    return await sshFn(ip, `doas -n sh ${FRP_DIR}/install.sh`, INSTALL_TIMEOUT);
  } catch (error) {
    const detail = String(error?.message || error).trim().slice(0, 400);
    const phase = installPhase(`${error?.stdout || ''}\n${error?.stderr || ''}\n${detail}`);
    const where = phase ? `停在「${phase}」` : '脚本没报出停在哪一步';
    if (error?.timedOut) {
      const reason = /^命令超时/.test(detail) ? '' : `；命令自己的输出：${detail}`;
      throw new Error(`安装 frps 超时：${INSTALL_TIMEOUT / 1000} 秒内没有结束，${where}。第一次 OpenRC 启动可能确实偏慢，网络正常时直接重试这一步；仍超时就看服务器上 \`doas -n sh ${FRP_DIR}/install.sh\` 的输出${reason}`);
    }
    const hint = /permission denied|not permitted/i.test(detail)
      ? '；服务器上的 doas 没给免密权限，按一键搭建教程确认后重试这一步'
      : /No space left|Read-only file system/i.test(detail)
        ? '；服务器磁盘满了或只读，腾出空间后重试这一步'
        : '';
    throw new Error(`安装 frps 失败，${where}：${detail}${hint}`);
  }
}

async function stepFrps({
  sshFn = ssh,
  uploadFn = sshUpload,
  scpFn = scp,
  probe = waitTcpOpen,
  waitSsh = waitSshReady,
  resolveFrps = resolveFrpsBytes,
} = {}) {
  const current = readSetup();
  const ip = current.serverIp;
  if (!ip) throw new Error('没有服务器公网 IP，先完成绑定公网 IP 那一步');
  const who = await waitSsh(ip, sshFn);
  if (who !== SSH_USER) throw new Error(`SSH 登录用户不是 ${SSH_USER}：${who}`);
  // 先确认 SSH 可达再取字节：frps 只在内存里，本机部署目录只放三份小配置。
  const frps = await resolveFrps();
  const secret = token();
  writeFrpsConfig(secret);
  const dir = workDir();
  await sshFn(ip, `mkdir -p ${FRP_DIR}`);
  const files = ['frps.toml', 'frps.init', 'install.sh'].map((name) => path.join(dir, name));
  const missing = files.filter((file) => !fs.existsSync(file));
  if (missing.length) {
    const names = missing.map((file) => path.basename(file)).join('、');
    throw new Error(`要上传的文件在解包后不见了（${names}），多半是安全软件按内容删除的；把这些文件加进信任/排除项后重试这一步`);
  }
  // frps 走 ssh stdin 直写服务器：本机不落盘，按内容拦截的安全软件没有删除窗口。
  await uploadFn(ip, `${FRP_DIR}/frps`, frps);
  await scpFn(ip, files);
  // scp 按默认 umask 落盘时 token 配置可能是 644；执行安装脚本前先收到 600。
  await sshFn(ip, `chmod 600 ${FRP_DIR}/frps.toml`);
  const output = await installFrps(ip, sshFn);
  // frps.toml 是 token 的副本，装完就把整个临时目录删掉。
  await sshFn(ip, `rm -rf ${FRP_DIR}`);
  if (!output.includes(FRP_VERSION)) throw new Error(`frps 版本核验失败：${output.slice(-300)}`);
  if (!await probe(ip, FRP_CONTROL_PORT)) {
    throw new Error([
      'frps 已启动，但公网 7000 端口连不通：可能是安全组未放行，也可能是本机/当前网络按目的端口拦截出站 7000。',
      '安全组侧确认 7000 入站已放行；本机侧可换网络重试，或把 frps bindPort 换成已验证可达的端口（如 443）后重配写回。',
    ].join('\n'));
  }
  patchSetup({ frpVersion: FRP_VERSION, frpTokenAt: Date.now() });
  return secret;
}

/** 新生成的 frpc 配置：落插件专属回环入口，不再写死 127.0.0.1:51887；已有配置原样保留。 */
function frpcConfig(ip, secret, port = TUNNEL_PORT) {
  return [
    `serverAddr = "${ip}"`,
    `serverPort = ${FRP_CONTROL_PORT}`,
    'auth.method = "token"',
    `auth.token = "${secret}"`,
    '',
    '[[proxies]]',
    'name = "dsh-mobile"',
    'type = "tcp"',
    `localIP = "${DEDICATED_LOOPBACK_HOST}"`,
    `localPort = ${port}`,
    `remotePort = ${TUNNEL_PORT}`,
    '',
  ].join('\n');
}

async function waitHealth(ip) {
  const url = `http://${ip}:${TUNNEL_PORT}/api/mobile/v1/health`;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(HEALTH_TIMEOUT), redirect: 'manual' });
      const body = await res.json();
      if (res.ok && body?.ok && body?.service === 'dsh-mobile-plugin') return body;
    } catch { /* 隧道还没通 */ }
    await sleep(2000);
  }
  throw new Error('外网健康接口没有返回 dsh-mobile-plugin，frpc 或隧道还没接通');
}

/**
 * 等链路到点的报错：先说人话（配置已落盘、只差隧道），再把 frp 自己报的原因和下载进度摆出来，
 * 并明确「可以直接重试写回」；原始状态 JSON 留作排查附注，不能只剩机器串。
 */
function frpLinkError(expected, frp) {
  const status = frp && typeof frp === 'object' ? frp : {};
  const errorText = String(status.error || '').trim() || '没有给出原因';
  const downloaded = Number(status.downloadedBytes) > 0 ? Number(status.downloadedBytes) : 0;
  const total = Number(status.totalBytes) > 0 ? Number(status.totalBytes) : 0;
  const progress = total > 0
    ? `已下载 ${downloaded}/${total} 字节`
    : downloaded > 0 ? `已下载 ${downloaded} 字节` : '下载进度还没报出来';
  const phase = status.running ? '进程在跑但还没连上'
    : status.starting ? '还在下载/启动 frpc'
      : status.retrying ? '正在退避重试' : '当前没有在跑';
  return [
    `配置已经写好并保存在这台机器上，只差 frp 隧道没接通（等的是 ${expected}），所以手机暂时还连不上。`,
    `frpc ${phase}；${progress}；它报的原因是：${errorText}。`,
    '可以直接在页面上重试「写回」这一步，不用重做前面几步：配置已经落盘，frpc 首次启动要先下载组件，重试会接着完成。',
    `附注（原始状态）：${JSON.stringify(status).slice(0, 300)}`,
  ].join('\n');
}

/**
 * frpc 可能晚几秒才连上：有界轮询等地址出现或健康接口通过，running / retrying 都还在连接中。
 * fetch / 停顿可注入，回归不用真等两分钟。
 */
async function waitFrpLinked(host, port, ip, {
  fetchImpl = fetch,
  pause = sleep,
  attempts = 40,
  interval = 2000,
  totalMs = WRITEBACK_TIMEOUT,
} = {}) {
  const expected = `${ip}:${TUNNEL_PORT}`;
  const healthUrl = `http://${ip}:${TUNNEL_PORT}/api/mobile/v1/health`;
  let last = {};
  let lastDownloaded = null;
  let stagnant = 0;
  const startedAt = Date.now();
  // attempts × interval 现在只当「完全没进展」的窗口：frpc 还在下载或退避重试时状态口一直在动，
  // 按趋势续等，总上限对齐写回那 10 分钟预算；真正一动不动才在 80 秒报错。
  for (;;) {
    let frp = {};
    let statusOk = false;
    try {
      const res = await fetchImpl(`http://${host}:${port}/api/relay/status`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT) });
      frp = (await res.json())?.frp || {};
      statusOk = true;
    } catch { /* 状态口暂时不可用，下一轮再看 */ }
    last = frp;
    if ((frp.remoteAddress || '') === expected) return { remote: expected, health: null };
    try {
      const res = await fetchImpl(healthUrl, { signal: AbortSignal.timeout(HEALTH_TIMEOUT), redirect: 'manual' });
      const body = await res.json();
      if (res.ok && body?.ok && body?.service === 'dsh-mobile-plugin') return { remote: expected, health: body };
    } catch { /* 隧道还没通 */ }
    const downloaded = Number(frp.downloadedBytes) > 0 ? Number(frp.downloadedBytes) : 0;
    // 第一次读到进度只当基准，单次快照不算「还在增长」；之后字节变大才算有进展。
    const grew = lastDownloaded !== null && downloaded > lastDownloaded;
    const moving = frp.starting === true || frp.retrying === true || grew;
    if (statusOk) lastDownloaded = downloaded;
    if (moving) stagnant = 0;
    else stagnant += 1;
    if (stagnant >= attempts) break;
    if (Date.now() - startedAt >= totalMs) break;
    await pause(interval);
  }
  throw new Error(frpLinkError(expected, last));
}

/**
 * 写回前读一次插件总开关（`GET /api/relay/status` 的 `enabled`）。
 *
 * 只读不改：读不到（旧宿主、非 2xx、网络抖动）就返回 null，写回照原流程走，
 * 不因为这次探测失败把整步打断。
 */
const RELAY_OFF_NOTICE_PREFIX = '本机插件的「远程访问」总开关';

async function readRelayEnabled(fetchImpl, host, port) {
  try {
    const res = await fetchImpl(`http://${host}:${port}/api/relay/status`, { signal: AbortSignal.timeout(STATUS_READ_TIMEOUT) });
    if (!res.ok) return null;
    const body = await res.json();
    return typeof body?.enabled === 'boolean' ? body.enabled : null;
  } catch { return null; }
}

/**
 * 总开关关着时的写回失败原因：说清缺的是本地上游、这一步不会替用户打开开关、
 * 以及页面上已经有「打开远程访问并重试」那颗按钮。
 */
function relayOffMessage() {
  return [
    `${RELAY_OFF_NOTICE_PREFIX}现在是关的，局域网监听没有起来，frps 这条隧道在本机没有可转发的上游，所以这次写回没法完成。`,
    '这一步不会替你自动打开总开关：请自己确认后在控制台打开「远程访问」，再重试写回。',
    '一键搭建页上已经给出「打开远程访问并重试」的按钮，点它等于替你打开总开关并重新跑这一步。',
  ].join('\n');
}

/**
 * 写回插件配置并等链路。
 *
 * 对端接口先落盘配置再同步等 frp 重启，首次启动会整包下载 frpc，超过预算很正常。
 * 所以超时只代表「这一轮等不到回复」，不代表失败：接着用 waitFrpLinked 轮询状态口和外网健康，
 * 连上就照常结算，真到 waitFrpLinked 的上限才报错。其它错误（HTTP 非 2xx、回复 ok:false）照旧直接抛。
 */
async function stepWriteback({
  fetchImpl = fetch,
  endpoint = controlEndpoint,
  waitLinked = waitFrpLinked,
  waitHealthFn = waitHealth,
  frpcConfigFn = frpcConfig,
  finalHealthFn = (ip) => probeFinalHealth(fetchImpl, ip),
} = {}) {
  const current = readSetup();
  const ip = current.serverIp;
  if (!ip) throw new Error('没有服务器公网 IP，先完成绑定公网 IP 那一步');
  let secret;
  try { secret = fs.readFileSync(tokenFile(), 'utf8').trim(); } catch { /* 没装 frps */ }
  if (!/^[0-9a-f]{48}$/.test(secret || '')) throw new Error('没有 frps token，先完成安装 frps 那一步');
  const dir = workDir();
  const frpc = path.join(dir, 'frpc.toml');
  // 已有用户的 frpc.toml（含手工 localIP / 额外代理）原样保留，不覆盖也不改地址。
  const existing = fs.existsSync(frpc) ? fs.readFileSync(frpc, 'utf8') : '';
  const endpointResult = await endpoint();
  const { host, port } = endpointResult;
  // 只给新生成的配置读取控制面专属回环入口实绑端口；拿不到退回 51887，不中断写回。
  let ingressPort = 0;
  if (!existing.trim()) {
    try {
      const res = await fetchImpl(`http://${host}:${port}/api/relay/status`, {
        signal: AbortSignal.timeout(STATUS_READ_TIMEOUT),
      });
      if (res.ok) {
        const candidate = Number((await res.json())?.lan?.ingressPort || 0);
        if (Number.isInteger(candidate) && candidate > 0 && candidate <= 65535) ingressPort = candidate;
      }
    } catch { /* 老宿主没有入口信息，沿用默认落点 */ }
  }
  // 开关关着时写回去也没用（隧道没有本地上游），把原因提前讲清并落到 setup 状态，
  // 页面刷新后仍看得到；这里不替用户改开关。
  if (await readRelayEnabled(fetchImpl, host, port) === false) {
    const message = relayOffMessage();
    patchSetup({ notice: message, noticeAt: Date.now() });
    throw new Error(message);
  }
  const config = existing.trim() ? existing : frpcConfigFn(ip, secret, ingressPort || TUNNEL_PORT);
  if (!existing.trim()) atomicWrite(frpc, config);
  try {
    const replyRes = await fetchImpl(`http://${host}:${port}/api/relay/agent/frp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ config }),
      signal: AbortSignal.timeout(WRITEBACK_TIMEOUT),
    });
    const reply = await replyRes.json();
    if (!replyRes.ok || reply?.ok === false) {
      throw new Error(`写回插件失败（HTTP ${replyRes.status}）：${JSON.stringify(reply || {}).slice(0, 300)}`);
    }
  } catch (error) {
    // AbortSignal.timeout 的 TimeoutError 算「还在下载、继续等」。
    // Node 原生 fetch（undici）默认 headersTimeout 只有 5 分钟，早于 10 分钟写回预算触发时抛
    // TypeError: fetch failed（cause 为 HeadersTimeoutError），也是对端还在下载，同样走续等。
    // 真正的网络错误（DNS 失败、连接拒绝）和 HTTP 非 2xx / ok:false 不当成续等，照旧当场失败。
    const stillDownloading = error?.name === 'TimeoutError'
      || (error instanceof TypeError && error.message === 'fetch failed');
    if (!stillDownloading) throw error;
  }
  const linked = await waitLinked(host, port, ip);
  /**
   * 最终公网 health 复核：waitLinked 的两条早退（remoteAddress 命中 / 当时 health 通过）
   * 都发生在结算之前，frpc 随后被 EDR 杀掉就会出现「六步全 done、51887 却不通」的假完成态。
   * 这里只问公网入口是否仍通，不看 frpc 进程；不通就带最终 frp.status() 的原因抛 frpLinkError，
   * 让写回步落 error、不进 done。通了也不把 frpc.running 当成成功前置（OpenSSH / 手工隧道照样算通）。
   */
  const finalHealth = await finalHealthFn(ip);
  if (!finalHealth) {
    let finalFrp = {};
    try {
      const res = await fetchImpl(`http://${host}:${port}/api/relay/status`, {
        signal: AbortSignal.timeout(HEALTH_TIMEOUT),
      });
      finalFrp = (await res.json())?.frp || {};
    } catch { /* 状态口读不到时仍给人话，只少一条原始原因 */ }
    throw new Error(frpLinkError(`${ip}:${TUNNEL_PORT}`, finalFrp));
  }
  let statusFrp = null;
  try {
    const res = await fetchImpl(`http://${host}:${port}/api/relay/status`, {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT),
    });
    const body = await res.json();
    if (res.ok && body?.frp && typeof body.frp === 'object') statusFrp = body.frp;
  } catch { /* 老宿主不给 frp 状态时不臆造降级 */ }
  const health = linked.health || await waitHealthFn(ip);
  patchSetup({
    frpRunning: true,
    frpRemoteAddress: linked.remote,
    healthCheckedAt: Date.now(),
    apiVersion: health.apiVersion || '',
    frpFinalRunning: statusFrp ? Boolean(statusFrp.running) : undefined,
    // 绝不写 notice（那是失败通道）：仅单独记运行态与降级提示，页面据此给重试入口。
    frpDegraded: statusFrp && !statusFrp.running
      ? '最终复核时公网入口仍通，但 frpc 进程未运行：当前可能由手工隧道 / OpenSSH 维持；若希望由插件托管 frpc，可点「重试写回」。'
      : undefined,
  });
  // 上一次「总开关关着」的结论到这一步已经不成立了：不清掉的话，盯流程的 AI 每次读
  // setup-state 都会看见一条过期故障，容易把已经跑通的流程当成还卡着。
  const stale = readSetup();
  if (typeof stale.notice === 'string' && stale.notice.startsWith(RELAY_OFF_NOTICE_PREFIX)) {
    patchSetup({ notice: '', noticeAt: 0 });
  }
  return { remote: linked.remote, health };
}

/** 单次公网入口复核，不重试：失败返回 null，由调用方带最终 frp 状态报人话。 */
async function probeFinalHealth(fetchImpl, ip) {
  try {
    const res = await fetchImpl(`http://${ip}:${TUNNEL_PORT}/api/mobile/v1/health`, {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT), redirect: 'manual',
    });
    const body = await res.json();
    return res.ok && body?.ok && (!body?.service || body.service === 'dsh-mobile-plugin') ? body : null;
  } catch { return null; }
}

module.exports = {
  stepFrps, stepWriteback, controlEndpoint, localProbeHosts, setControlPort,
  waitTcpOpen, waitSshReady, waitFrpLinked, verifyArchive, downloadFrpsArchive,
  lockDownKeyFile, unlockKeyFile, keyAclArgs, sshFailure,
  installFrps, installScript, INSTALL_TIMEOUT,
  prepareFiles, resolveFrpsBytes, sshUpload, fetchFrpsFromRegistry, FRPS_SHA256, FRPS_PACKAGE_URL,
};
