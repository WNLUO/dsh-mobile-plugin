// 本次改动：新序号 9（弃购清理）—— cleanupPending 补清 DescribeSnapshots 失败时保留内层失败记录不被外层抹掉，收紧快照匹配与 TotalCount 分页核对。
// 2026-12-31：最终 health 复核通过但 frpc 未运行时单独记降级字段，页面给「重试写回」入口；done/notice 语义不动。
// 本次改动：反馈 8942:25970 —— 镜像导入成功后先把 imageId/deployRegion 落盘，再尽力删本地 qcow2；删不掉（如 Windows EPERM）不再丢掉已导入结果，导入失败路径的清理也不再覆盖原错误。
// 本次改动：用户拍板 —— 弃购改单数 DeleteImage 并补关联快照、只回收本流程自建 VPC/交换机、失败项落 cleanupPending 幂等补清。
// 本次改动：反馈 8078:23845 —— 长步骤「仍在执行」通知发出前复核最新状态（同代、整步 running、该步 running），失败/完成/换代都不再误发。
// 本次改动：反馈 7763:23095 —— 后端自动续跑入口统一检查 setup.abandoned，放弃购买后不再被空 body POST / 付款复核 / 续跑拉起重建订单。
// 本次改动：反馈 7652 —— EIP 带宽梯次把用户所选档位放在首位（如 5 Mbps 先试 5），只在真实尝试所选带宽失败后才记降档日志。
// 本次改动：按量档改为抢占式实例，库存与建机统一带 --SpotStrategy SpotAsPriceGo --SpotDuration 1。
// 本次改动：镜像导入服务角色已存在时也补挂 AliyunECSImageImportRolePolicy，重复挂载类报错按成功处理。
// 本次改动：反馈 7349 —— 付款页「放弃购买」停掉付款检测与自愈下单，取消未支付订单并清理本轮临时镜像 / OSS 桶 / 密钥对 / 安全组。
// 本次改动：反馈 7265:21840 —— 网络步与同类跨 await 的部署写回改成 patchSetup 局部合并，不再用旧快照反盖页面 step/updatedAt/region。
// 本次改动：反馈 7347:22093 —— 每把密钥对独立私钥文件（mobile-deploy-key-<keyPairName>.pem），setup 记下地域→密钥对/私钥映射 keyFiles，切换地域再回切时复用旧密钥对与旧私钥，不再覆盖已有私钥。
// 本次改动：反馈 7261:21829 —— 上传镜像的 aliyun oss cp 改在以镜像私有目录为 cwd 的子进程里跑，避开宿主不可写 cwd 导致 ossutil 建 .ossutil_checkpoint 被拒。
// 本次改动：反馈 7033:21112 —— 建机调 RunInstances 报 Account.Arrearage（账号欠费）时翻成主账号充值后点「重试这一步」的人话，保持与余额不足门槛一致；原始 SDK 文本只留在 detail，流程与失败落盘不变。
// 本次改动：反馈 6260 —— 清理待创建密钥对改用 ecs DeleteKeyPairs --KeyPairNames（JSON 数组），不再调不存在的 DeleteKeyPair。
// 本次改动：抢占式的 100 元门槛收到预检这一步——已知可用余额不足就直接拦下、不建任何资源，查不到余额仍放行。
// 本次改动：反馈 5953 —— EIP 带宽按流量计费上限夹到 200，账号开不出时逐档降（200→100→50→10→1），
// 成功后把实际开出的带宽写回 setup 状态；凭证、地域、库存这类错误照原样报，不降档。
// 本次改动：反馈 5844 续 —— 新建专用安全组只按实际端口（22、7000、51887）逐条放行，不再把整台机器开到 1/65535；securityGroupOpen 标记随之移除。
// 本次改动：反馈 5847/5846 —— 等镜像导入放宽到 10 分钟并持续写进度，单次 DescribeImages 失败不再让整步失败，页面重置/换代时及时退出。
// 本次改动：反馈 5820 —— 付款超时文案改成先让人去账单页付款；没付款点重试会重新下单，不再暗示只是核实订单。
// 本次改动：反馈 5762:17391 —— 续跑成功后 runNext 返回落盘后的最新快照（idle/done），空 body 的 POST 才能继续推到停；失败同样返回 error 快照，不再交回开跑时的 running。
// 本次改动：反馈 5757:17367 —— 抢占式调 RunInstances 报 InvalidAccountStatus.NotEnoughBalance 时翻成人话，写清可用余额不低于 100 元、充值后重试这一步；原始错误码只留在 detail，流程与门槛判定不变。
// 本次改动：反馈 5752:17351 —— 临时 OSS 桶改两阶段清理（先删对象并清未完成分片，再删桶），失败时把 CLI 真原因和阶段带给用户，不再让「检查网络后重试」变成死路。
// 本次改动：反馈 5740:17311 —— 长步骤心跳与全部完成的进度通知只发消息、不写 setup.notice，正常进度不再落进失败通道被页面当成故障重复推送。
// 本次改动：BSS 账单查询固定走中国站计费中心 cn-hangzhou，不跟着资源地域（如 ap-southeast-1）走，修复海外地域付款后卡在等付款。
'use strict';

/**
 * 2026-12-15：一键搭建第八步的自动化执行器（真实 CLI）。
 *
 * 网页只显示进度，确定性的活都在这里分步跑：预检 → 镜像 → 建机器 → 绑 EIP →
 * 装 frps → 写回插件。SSH 命令和 token 都在固定模块里生成，网页不传命令、不传密钥。
 * 出错才通知盯流程的 AI；AI 修好后回到这里继续跑，实在跑不通才由 AI 手工收尾。
 *
 * 每步写独立的本机状态文件，页面轮询读取；失败停在失败那步并写 notice，交给 AI 接手。
 * 包年包月创建未支付订单后在后台轮询付款；检测到已付款只标记状态，等页面进入下一步继续跑。
 * 只经固定参数调 aliyun，不接受页面传来的任意命令或路径；宿主层匿名 + localOnly。
 * 2026-12-15：在跑的步骤定时刷新独立心跳文件，换代后新代码据此认出旧代仍在执行，不误判卡死重跑。
 * 2026-12-15：镜像校验改用 node crypto，不再依赖 Windows 没有的 shasum；本机 CLI 安装提示补 Windows；
 *   重置时把订单 / 实例等云侧状态一并清掉，避免取消首单后卡在 error。
 * 2026-12-15：EIP 带宽按页面所选申请，没选或非法才用缺省 100，不再写死。
 * 2026-12-15：通知去重键只认错误正文，页面状态字样变化不换 requestId。
 * 2026-12-15：订单取消/失效时清掉实例与订单 ID，重试重新下单，不再复用已取消实例。
 * 2026-12-15：交换机按支持该规格与 cloud_essd 的可用区挑，不再取第一个就在错可用区下单。
 * 2026-12-15：空 body 的 POST 连跑到停下为止；心跳过期立刻自愈；reset 用代次挡住旧快照回写。
 * 2026-12-15：安全组与交换机同 VPC，订单号优先取 RunInstances 返回值；状态文件先写临时文件再改名。
 * 2026-12-15：修第八步流程审计发现的确定性缺陷：reset 漏清损坏标记、订单时间窗用错解析、付款读当前配置、通知重复、手工收尾被 running 挡住、脱敏漏 Windows/Linux 路径、Linux 预检提示错、控制面端口探测不到。
 * 2026-12-15：复用 update-install 的 resolveExecutable 解析 aliyun 绝对路径（PATH 优先、固定目录兜底），GUI/Dock 拉起继承不到终端 PATH 时也能跑 CLI。
 * 2026-12-16：磁盘能力判断对只回 Status、不带 StatusCategory 的库存响应容忍，不再把有货可用区当售罄。
 * 2026-12-16：磁盘 StatusCategory 回空串也按字段缺失容忍（同不带该字段），明确 WithoutStock 仍拒。
 * 2026-12-16：等付款超时也清掉实例与订单 ID，重试重新下单，不再拿已释放实例空等。
 * 2026-12-17：OSS 建桶/上传/删桶统一走 ossArgs 显式 V4 签名，新账号禁 V1 签名时也能跑通镜像步骤。
 * 2026-12-17：账号没有 VPC 时自动创建默认 VPC；交换机网段派生支持 /12 等更宽 VPC，不再只认 /16。
 * 2026-12-18：QueryOrders 补上以 instanceCreatedAt 为锚点的时间窗，隔天点「我已付款，重新检查」也能查到已付订单。
 * 2026-12-18：新建交换机后先轮询 DescribeVSwitches 到 Available 再返回，不再拿 Pending 交换机下单。
 * 2026-12-18：反馈 4955/4959/4061 族 —— Windows 上生成私钥后立刻收紧 ACL，别让 OpenSSH 报私钥权限过宽。
 * 2026-12-18：通知里续跑 POST 写清要带 Content-Type: application/json 和 body {}，不再只说「空 body」。
 * 2026-12-18：反馈 4989 —— 记下导入镜像时用的地域（deployRegion），页面回退改了地域就把旧地域的
 *   镜像/密钥/交换机/安全组/实例/订单/ EIP 一并清空并退回步骤起点，不再拿旧 imageId 去新地域空转。
 * 2026-12-18：反馈 4990 —— 付款后连续几次查不到实例就按「库存不足被自动退款」报清楚，并清掉失效的
 *   订单与交换机（重新挑可用区下单）；只为等运行状态的空转不再发生，也不自动退款或删云端资源。
 * 2026-12-18：进度通知不再写 setup 的 notice 格，那一格只留给失败原因，退回上一步后不再留旧进度。
 * 2026-12-18：等付款超时保留实例/订单 ID（用户可能已经付款，清掉就对不上那台机器）；重进实例步骤
 *   先向云端核实，连续几次查不到才清 ID 并按当前配置重新下单，机器还在就报清楚让人去控制台处理。
 *   stepPrecheck 先确认本机真的写入了阿里云凭证，缺凭证只给页面口径的人话，不抛 CLI 原始报错。
 * 2026-12-18：建临时 OSS 桶成功就先落桶名与地域，上传断线后重试 / reset / 换地域都能按记录清掉，
 *   不再把旧桶和残留分片留在用户账号里；清理只认本流程记下的临时桶。
 * 2026-12-19：预检查 profile 时忽略名称末尾的当前星标（aliyun CLI 3.6.8 给当前行加 *），不再误报未写入凭证。
 * 2026-12-19：六步全 done 的成功收尾清掉 setup 里上一轮失败留下的 notice/noticeAt，done 不再带失败文案；
 *   其余字段（地域、计费、serverIp、frpPorts 等）照旧保留。
 * 2026-12-19：路由只把语法错误的 JSON 挡成 400；空体、合法 {} 仍按原续跑语义走 driveToCompletion。
 * 2026-12-19：反馈 5546 —— 换地域清掉密钥记录后重写同一份私钥，先恢复写权限再落盘；写失败登记待清理密钥对。
 * 2026-12-20：反馈 5566 —— 等付款超时后点「我已付款，重新检查」也查单；查到已付照常续跑，
 *   查到失效只提示去账单页核对并保留订单/实例 ID，不再让按钮空点。
 * 2026-12-20：反馈 5681 —— 续跑开始新一步时清掉上一轮失败留下的 notice/noticeAt 与通知去重标记，
 *   running 期间页面与 AI 不再读到已经解决的旧失败文案。
 * 2026-12-20：反馈 5684/5685 —— 续跑绑 EIP 前先查云端状态，已绑到本机就补标记不再重绑，
 *   AssociateEipAddress 报 IncorrectEipStatus 时也回查一次，避免已绑好的 EIP 再绑卡死流程。
 * 2026-12-20：反馈 5684/5685 —— 创建实例时打 dsh-mobile-setup 标签，续跑先按标签认领云端已付款并运行的
 *   同镜像、同密钥对实例；本地状态漂到别的订单后接回那台机器继续配置，不再重复下单。
 * 2026-12-20：反馈 5698 —— 账单查询地域固定为中国站计费中心 cn-hangzhou；海外地域（如 ap-southeast-1）
 *   的订单也查得到，不再一直回 QueryOrders NotApplicable 卡在等付款。ECS 资源仍用资源地域。
 * 本次改动：反馈 7123:21417 —— 镜像步骤中途改地域时，同一步的 OSS/ECS 命令固定用步骤开始时的地域，
 *   写回只合入本步字段，不反盖期间外部改的 region；地域变更留到下次入口由 reconcileRegion 处理。
 */

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { execFile, execFileSync } = require('node:child_process');
const paths = require('../shared/paths.js');
const { stepFrps, stepWriteback, setControlPort, lockDownKeyFile, unlockKeyFile } = require('./setup-deploy-server.js');
const { noticeRequestId } = require('./setup-notify.js');
const { aliyunBin } = require('./aliyun-bin.js');
const { availableBalance } = require('./setup-billing.js');
const { callSessions } = require('../mobile/rpc.js');
const { unwrap } = require('../mobile/envelope.js');
const { readRawBody } = require('../shared/http-util.js');

const { dshHome } = paths;
const PROFILE = 'opc-test';
const INSTANCE_TYPE = 'ecs.t6-c4m1.large';
const DISK_CATEGORY = 'cloud_essd';
const DISK_LEVEL = 'PL0';
const DISK_SIZE = 1;
const SSH_PORT = 22;
const FRP_CONTROL_PORT = 7000;
const TUNNEL_PORT = 51887;
// 建组只放行流程实际用到的端口；以后加设备时由设备接入按那台设备的端口单独补放，不再整台裸露。
const SECURITY_GROUP_PORTS = [SSH_PORT, FRP_CONTROL_PORT, TUNNEL_PORT];
const CLI_TIMEOUT = 90_000;
const TERM_MONTHS = { '1m': 1, '1y': 12, '2y': 24, '3y': 36, '5y': 60 };
const HEARTBEAT_INTERVAL_MS = 10_000;
const HEARTBEAT_STALE_MS = 60_000;
const LONG_STEP_NOTIFY_MS = 5 * 60_000;
/**
 * 长步骤「仍在执行」通知的前置判据（反馈 8078:23845）。
 * 只看时间不够：心跳可能比失败晚一拍。必须**复核最新状态**——同一代、整体仍在 running、
 * 这一步仍是 running，才允许发；步骤已 error/done 或已经换代一律不发。
 */
function shouldNotifyLongStep(current, { generation, stepId, elapsedMs, thresholdMs = LONG_STEP_NOTIFY_MS } = {}) {
  if (!(Number(elapsedMs) > Number(thresholdMs))) return false;
  if (!current || current.generation !== generation) return false;
  if (current.status !== 'running') return false;
  const row = Array.isArray(current.steps) ? current.steps.find((entry) => entry && entry.id === stepId) : null;
  return Boolean(row) && row.status === 'running';
}

const PAYMENT_POLL_FAST_MS = 5_000;
const PAYMENT_POLL_SLOW_MS = 15_000;
const PAYMENT_POLL_FAST_WINDOW_MS = 2 * 60_000;
const PAYMENT_TIMEOUT_MS = 30 * 60_000;
const VSWITCH_WAIT_ATTEMPTS = 40;
const VSWITCH_WAIT_INTERVAL_MS = 3000;
// 弃购只回收本流程确实新建的交换机/VPC；删 VPC 遇 DependencyViolation.VSwitch 时给交换机删除传播的等待窗口。
const CLEANUP_RETRY_ATTEMPTS = 3;
const CLEANUP_RETRY_INTERVAL_MS = 800;
const SNAPSHOT_PAGE_SIZE = 100;
const INSTANCE_WAIT_ATTEMPTS = 40;
const INSTANCE_WAIT_INTERVAL_MS = 3000;
// 付款后实例应立刻可查：连续几次空结果就是没建出来（多半库存不足被自动退款），不再等满 2 分钟。
const INSTANCE_MISSING_LIMIT = 3;
// 重进实例步骤核实云端时，连续几次空结果才判定订单失效；间隔短，不让人干等。
const INSTANCE_RECHECK_ATTEMPTS = 3;
const INSTANCE_RECHECK_INTERVAL_MS = 1000;
const PAYMENT_TIMEOUT_TEXT = '已停止自动检测。请到阿里云账单页付款；没付款不要点重试，重试会重新下单；付完点『我已付款，重新检查』。';
const PAYMENT_TIMEOUT_ERROR = '等待付款超时';
const ACTION_BODY_MAX_BYTES = 256 * 1024;
const BAD_JSON_RESPONSE = { ok: false, error: { code: 'bad-request', message: '请求体不是合法 JSON' } };

// Alpine 官方 cloud 镜像（带 cloud-init，x86_64，BIOS），多镜像下载与校验在 setup-image 里。
// ISO 安装盘不能导进 ECS，必须用 qcow2；sha512 来自镜像目录同名的校验文件。
const { IMAGE_NAME, ensureImageFile, imageReady } = require('./setup-image.js');

const STEPS = [
  { id: 'precheck', label: '检查参数与库存' },
  { id: 'image', label: '准备系统镜像' },
  { id: 'instance', label: '创建云服务器' },
  { id: 'network', label: '绑定公网 IP 与端口' },
  { id: 'frps', label: '安装并启动 frps' },
  { id: 'writeback', label: '写回插件配置' },
];
const MAX_DRIVE_STEPS = STEPS.length + 2;
const ORDER_TIME_TOLERANCE_MS = 5 * 60_000;
const ORDER_MATCH_WINDOW_MS = 10 * 60_000;
// 反馈 5847：150MB 的 qcow2 导入超过 2 分钟很常见，原 40×3 秒的窗口太短。
// 反馈 5846：DescribeImages 单次网络抖动不该让整步失败，连续失败几次才报错。
const IMAGE_IMPORT_WAIT_MS = 10 * 60_000;
const IMAGE_IMPORT_POLL_INTERVAL_MS = 5_000;
const IMAGE_IMPORT_PROGRESS_INTERVAL_MS = 60_000;
const IMAGE_IMPORT_MAX_CONSECUTIVE_ERRORS = 3;
// 2026-12-20：BSS 的 QueryOrders 只在中国站计费中心受理，授权与账单也都落在中国站；
// 资源地域（ap-southeast-1 等）在这里只会回 NotApplicable。账单查询固定用这个地域，
// ECS 的 DescribeInstances / 镜像 / 网络仍按用户选的资源地域走 region() / orderRegion。
const BILLING_REGION = 'cn-hangzhou';
// 2026-12-18：BSS QueryOrders 不传时间窗只查最近 1 小时；以实例创建时间为锚点放宽查询窗，
// 起点往前留容忍余量，终点至少到匹配窗口之后并延到当前时刻之后，窗口只随时间变宽，重跑不会把老订单排除。
const ORDER_QUERY_SAFETY_MS = 60 * 60_000;
function orderQueryWindowArgs(instanceCreatedAt) {
  if (!instanceCreatedAt) return [];
  const createdAt = Number(instanceCreatedAt);
  if (!Number.isFinite(createdAt)) return [];
  const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
  const start = createdAt - ORDER_TIME_TOLERANCE_MS - ORDER_QUERY_SAFETY_MS;
  const end = Math.max(createdAt + ORDER_MATCH_WINDOW_MS, Date.now()) + ORDER_QUERY_SAFETY_MS;
  return ['--CreateTimeStart', iso(start), '--CreateTimeEnd', iso(end)];
}

function deployFile() { return path.join(dshHome(), 'mobile-deploy-state.json'); }
function deployLogFile() { return path.join(dshHome(), 'mobile-deploy.log'); }
const LOG_MAX_BYTES = 64 * 1024;

/** 追加一行部署日志，只给页面终端看；统一脱敏，不落密钥。 */
function appendLog(text, step = '') {
  const line = `${new Date().toISOString()} ${step ? `[${step}] ` : ''}${sanitizeError(text).slice(0, 400)}\n`;
  try {
    fs.appendFileSync(deployLogFile(), line, { mode: 0o600 });
    if (fs.statSync(deployLogFile()).size > LOG_MAX_BYTES) {
      const tail = fs.readFileSync(deployLogFile(), 'utf8').slice(-LOG_MAX_BYTES / 2);
      fs.writeFileSync(deployLogFile(), tail, { mode: 0o600 });
    }
  } catch { /* 日志写不进去不影响部署 */ }
}

function readLog(maxLines = 120) {
  try {
    return fs.readFileSync(deployLogFile(), 'utf8').split('\n').filter(Boolean).slice(-maxLines);
  } catch { return []; }
}

function clearLog() {
  try { fs.rmSync(deployLogFile(), { force: true }); } catch { /* 清不掉不影响重置 */ }
}

function setupFile() { return path.join(dshHome(), 'mobile-setup-state.json'); }
/** 私钥路径以 setup.keyFile 为准；老状态没记过时回退默认路径，兼容已部署实例。 */
function keyFile(setup = readSetup()) {
  return setup?.keyFile || path.join(dshHome(), 'mobile-deploy-key.pem');
}
function heartbeatFile() { return path.join(dshHome(), 'mobile-deploy-heartbeat'); }

function touchHeartbeat() {
  try { fs.writeFileSync(heartbeatFile(), String(Date.now()), { mode: 0o600 }); } catch { /* 心跳写不进去不挡部署 */ }
}

/** 另一代（换代前那代）还有步骤在跑：它每 10 秒刷一次，60 秒内都算活着。 */
function runnerAlive() {
  try {
    const at = Number(fs.readFileSync(heartbeatFile(), 'utf8'));
    return Number.isFinite(at) && Date.now() - at < HEARTBEAT_STALE_MS;
  } catch { return false; }
}

/** 同目录临时文件 + rename：写到一半断电也不会留下半截 JSON。 */
function atomicWriteJson(file, value) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 临时文件清不掉不影响主流程 */ }
    throw error;
  }
}

/** 区分「文件不存在」和「文件坏了」：后者绝不能当空配置继续建云资源。 */
function readJsonDetailed(file, fallback) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (error) {
    if (error && error.code === 'ENOENT') return { value: fallback, error: null };
    return { value: fallback, error };
  }
  try { return { value: JSON.parse(text) || fallback, error: null }; }
  catch (error) { return { value: fallback, error }; }
}

let deployCorruptNotified = false;
let setupCorruptNotified = false;
async function sha512File(file) {
  const hash = createHash('sha512');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}
function state() {
  const { value, error } = readJsonDetailed(deployFile(), null);
  if (!error) return value || fresh();
  const broken = fresh();
  broken.status = 'error';
  broken.error = `状态文件损坏：${sanitizeError(error.message || error)}`;
  broken.notice = broken.error;
  broken.corrupt = true;
  save(broken);
  if (!deployCorruptNotified) {
    deployCorruptNotified = true;
    void notifyAI(`第八步状态文件损坏，已停止自动执行：${broken.error}`);
  }
  return broken;
}
function fresh() {
  return {
    status: 'idle', step: 0,
    steps: STEPS.map((s) => ({ id: s.id, label: s.label, status: 'pending' })),
    error: '', notice: '', updatedAt: Date.now(),
    generation: 0,
  };
}
function save(next) {
  atomicWriteJson(deployFile(), next);
}
function patch(next, changes) { Object.assign(next, changes, { updatedAt: Date.now() }); save(next); }
let activeStep = null;

/**
 * done 必然建过实例、写过公网地址或订单。若部署状态说 done，而 setup 里一个本轮云侧产物
 * 都没有（instanceId / serverIp / orderId 全空），那就是上一次跑完残留的旧状态，不是本轮成果。
 * 页面已回到付款这一步重新走流程时，这些旧 done 会让 driveToOrder 直接返回、下单按钮看似没反应。
 */
function isStaleDone(start) {
  if (!start || start.status !== 'done') return false;
  const setup = readSetup();
  return !setup.instanceId && !setup.serverIp && !setup.orderId;
}

/** 把陈旧 done 的部署状态清成新一轮 idle（保留递增的代次，挡住在飞的旧代写回）。 */
function resetStaleDeploy() {
  const next = fresh();
  next.generation = (Number(state().generation) || 0) + 1;
  save(next);
  return next;
}
let deployedCtx = null;
let paymentWatch = null;
const longStepNotified = new Set();

/** 错误会写进状态并可能被人复制进反馈，先抹掉地址 / 本机路径 / 长订单号。 */
function sanitizeError(value) {
  return String(value || '')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '<IP>')
    .replace(/\/Users\/[^\s"']+/g, '<本机路径>')
    .replace(/[A-Za-z]:\\Users\\[^\s"']+/g, '<本机路径>')
    .replace(/\/home\/[^\s"']+/g, '<本机路径>')
    .replace(/\b\d{12,}\b/g, '<订单号>')
    .slice(0, 600);
}

/** 本进程没在跑、心跳也凉了就是上一代真中断，立刻退回同一步重跑；心跳新鲜说明另一个代还在跑。 */
function recoverStuck() {
  const current = state();
  // 本进程还在跑那一步时不判卡死：镜像下载 + 上传可能合法超过 15 分钟。
  // 换代后新代码的 activeStep 是空的，靠心跳认旧代那一步还在跑。
  if (current.status !== 'running' || activeStep || runnerAlive()) return current;
  const running = current.steps.find((s) => s.status === 'running');
  if (running) running.status = 'pending';
  patch(current, { status: 'idle', error: '', notice: '上一次执行中断，已从当前步骤自动恢复' });
  void notifyAI('第八步检测到上一代执行中断，已退回当前步骤自动恢复。');
  return current;
}
function readSetup() {
  const { value, error } = readJsonDetailed(setupFile(), {});
  if (!error) return value || {};
  const broken = {
    configError: `setup 状态文件损坏：${sanitizeError(error.message || error)}`,
    notice: 'setup 状态文件损坏，已停止自动建资源',
    noticeAt: Date.now(),
  };
  writeSetup(broken);
  if (!setupCorruptNotified) {
    setupCorruptNotified = true;
    void notifyAI(`第八步 setup 状态文件损坏，已停止自动建资源：${broken.configError}`);
  }
  return broken;
}
function writeSetup(next) { atomicWriteJson(setupFile(), next); }
/** 只合入本步自己的字段，按最新状态写回：步骤执行期间页面/AI 改的地域不会被旧快照反盖。 */
function patchSetup(changes) {
  const latest = readSetup();
  for (const [key, value] of Object.entries(changes)) {
    if (value === undefined) delete latest[key];
    else latest[key] = value;
  }
  latest.updatedAt = Date.now();
  writeSetup(latest);
  return latest;
}
function markSetupDone() {
  const setup = readSetup();
  setup.done = true;
  setup.serverIp = setup.serverIp || '';
  setup.frpPorts = [FRP_CONTROL_PORT, TUNNEL_PORT];
  // notice 格按既定语义只放「当前失败原因」：进度通知不写它，地域变更提示与 delete done 同时落下，
  // 都表示尚未完成。markSetupDone 只在六步全 done 时调用，此时残留的 notice 必是上一轮失败，
  // 不清会让盯流程的 AI 读到 done 还以为在失败。别的一律不动。
  delete setup.notice;
  delete setup.noticeAt;
  writeSetup(setup);
}
function writeNotice(notice) {
  const current = readSetup();
  current.notice = String(notice).trim().slice(0, 2000);
  current.noticeAt = Date.now();
  writeSetup(current);
  return current;
}

/**
 * 流程自己给盯流程会话补消息：不再只靠页面轮询，关掉页面也能知道卡在哪。
 * persist:false 只发消息不落 notice——notice 是「当前这一步的失败原因」，进度这类正常事件不进那一格。
 */
async function notifyAI(notice, options = {}) {
  const text = String(notice || '').trim().slice(0, 2000);
  if (!text) return { delivered: false, reason: 'empty' };
  const current = options.persist === false ? readSetup() : writeNotice(text);
  const sessionId = typeof current.sessionId === 'string' ? current.sessionId.trim() : '';
  if (!sessionId || !deployedCtx) return { delivered: false, reason: 'no-session' };
  const message = `一键搭建流程有更新（卡住或异常都看一眼）：${text}\n从 GET /api/relay/agent/setup-deploy 读失败步骤，按 aliyun-cn-1g-frp-guide.md 处理：能修就修好后用带 Content-Type: application/json、body {} 的 POST /api/relay/agent/setup-deploy 继续，只能你手工补完时用 action=complete。卡住时在对话里用一两句话说明卡在哪、你准备怎么修，用户会回到 DSH 工作区看。详情里的 IP / 订单号只用于修复，不要复述进对话或反馈。`;
  try {
    // 手动「叫 AI 看看」用一次性 requestId，同一段错误也能再提醒一次；自动通知仍按正文去重。
    // 宿主对同一 requestId 会持久去重：同一段错误再次发生也必须是一条新消息，所以每次都带时间戳。
    const reply = unwrap(await callSessions(deployedCtx, 'prompt', {
      sessionId,
      // 进度更新传固定 requestId（按 step）：同一步只投一次；失败通知仍带时间戳，同一错误再发也是新消息。
      requestId: options.requestId || `${noticeRequestId(text)}:${options.manual ? 'manual:' : ''}${Date.now()}`,
      content: [{ type: 'text', text: message }],
    }, 'panel-one-click-setup'));
    if (!reply.error) {
      const deploy = state();
      const written = String(deploy.notice || '').trim();
      patch(deploy, { lastNotifiedNotice: written && text.includes(written) ? written : text });
    }
    return { delivered: !reply.error, error: reply.error };
  } catch (error) {
    return { delivered: false, error: { message: String(error?.message || error) } };
  }
}

function stopPaymentWatch() {
  if (!paymentWatch) return;
  clearTimeout(paymentWatch);
  paymentWatch = null;
}

/** 失效订单对应的实例不会再起来：清掉实例/订单 ID 与下单时间；镜像、密钥、安全组、交换机照旧复用。 */
function clearStaleInstanceIds() {
  const setup = readSetup();
  delete setup.instanceId;
  delete setup.orderId;
  delete setup.instanceCreatedAt;
  writeSetup(setup);
}

/** 本次搭建的云端标识：实例带这个标签，本地状态漂到别的订单后还能按它找回那台机器。 */
function ensureSetupId() {
  const current = readSetup();
  if (current.setupId) return current.setupId;
  current.setupId = randomUUID();
  writeSetup(current);
  return current.setupId;
}

/**
 * 按标签找回本次搭建、已经在跑的实例：只认 Running + 同一镜像 + 同一密钥对
 * （私钥在本地，密钥对不匹配的机器接了也登不上），多台时取创建时间最新的一台。
 * 查询失败按没找到处理，不挡原来的建机流程。
 */
async function reclaimSetupInstance(current) {
  const setupId = current.setupId;
  if (!setupId) return null;
  let listed;
  try {
    listed = await run(['ecs', 'DescribeInstances', '--RegionId', current.orderRegion || region(),
      '--Tag.1.Key', 'dsh-mobile-setup', '--Tag.1.Value', setupId]);
  } catch (error) {
    appendLog(`按标签查已付款实例失败，按没有找到处理：${sanitizeError(error.message || error)}`, 'instance');
    return null;
  }
  const createdAt = (item) => {
    const at = Date.parse(item?.CreationTime || '');
    return Number.isFinite(at) ? at : 0;
  };
  const candidates = (listed?.Instances?.Instance || []).filter((item) => item?.InstanceId
    && item.Status === 'Running'
    && item.ImageId === current.imageId
    && item.KeyPairName === current.keyPairName);
  return candidates.sort((a, b) => createdAt(b) - createdAt(a))[0] || null;
}

/** 等付款也要有界：前 2 分钟 5 秒查一次，之后 15 秒查一次；超时写 error 并叫 AI。 */
function ensurePaymentWatch() {
  if (paymentWatch) return;
  const startedAt = Date.now();
  const tick = async () => {
    paymentWatch = null;
    const current = state();
    if (current.status !== 'awaiting-payment') { stopPaymentWatch(); return; }
    if (Date.now() - current.updatedAt > PAYMENT_TIMEOUT_MS) {
      // 超时前再核一次付款：边界上刚付完款也按已付处理，不能直接判超时。
      const info = await paymentState().catch(() => null);
      if (info?.status === 'paid') { await resumeAfterPayment(); return; }
      // 查付款期间页面可能已经点过「我已付款」：重读一次，别把成功状态盖回错误。
      const latest = state();
      if (latest.status !== 'awaiting-payment') return;
      stopPaymentWatch();
      // 保留订单与实例 ID：用户可能已经把这笔钱付了，清掉就再也对不上那台机器。
      // 重进实例步骤时会先向云端核实，确认真没有这台机器才清掉重新下单。
      patch(latest, { status: 'error', error: PAYMENT_TIMEOUT_ERROR, notice: `等待付款超时：${PAYMENT_TIMEOUT_TEXT}` });
      appendLog('等待付款超时，已停止自动检测，保留订单与实例 ID');
      await notifyAI(`第八步等待付款超时：${PAYMENT_TIMEOUT_TEXT}`);
      return;
    }
    await resumeAfterPayment();
    const latest = state();
    if (latest.status !== 'awaiting-payment') { stopPaymentWatch(); return; }
    schedule();
  };
  const schedule = () => {
    const interval = Date.now() - startedAt < PAYMENT_POLL_FAST_WINDOW_MS ? PAYMENT_POLL_FAST_MS : PAYMENT_POLL_SLOW_MS;
    paymentWatch = setTimeout(tick, interval);
    if (typeof paymentWatch.unref === 'function') paymentWatch.unref();
  };
  schedule();
}
function region() { return readSetup().region || 'cn-chengdu'; }
function chargeType() { return readSetup().billing === 'payg' ? 'PostPaid' : 'PrePaid'; }
/** 抢占式在阿里云仍属 PostPaid，靠 SpotStrategy 区分；包年包月不带这两个参数。 */
function spotArgs() { return chargeType() === 'PostPaid' ? ['--SpotStrategy', 'SpotAsPriceGo', '--SpotDuration', '1'] : []; }

/** OSS 命令统一带 V4 签名：新版 OSS 账号禁 V1，aliyun CLI 3.6.6 默认 V1 会 403。 */
function ossArgs(op, ...rest) {
  return ['oss', op, ...rest, '--sign-version', 'v4'];
}

/**
 * 删掉本流程为导入镜像建的临时 OSS 桶。只按状态里记下的桶名与其建桶地域删，不碰用户其它资源。
 *
 * 必须分两阶段：上传中断会留下未完成的分片（Multipart Upload），`rm -r -b` 只删 object 不碰分片，
 * 桶会一直报 BucketNotEmpty，重试多少次都不会自己变好。所以先 `-r -a`（object + 未完成分片），
 * 再单独删空桶；哪一阶段失败就报哪一阶段和 CLI 的原话。
 * required=true 时失败抛错（镜像步骤要停在这里，不能新建桶）；否则只记日志、保留记录，下一次再清。
 * 返回是否已清干净：清不掉时保留记录，让下一次重试接着清，别把桶孤立掉。
 */
async function cleanupImageBucket({ required = false } = {}) {
  const current = readSetup();
  if (!current.imageBucket) return true;
  const bucketRegion = current.imageBucketRegion || current.deployRegion || current.region || 'cn-chengdu';
  const bucket = `oss://${current.imageBucket}`;
  // 桶已经不在了（上次其实删掉了）也算清干净，否则记录会永远卡在这里。
  const gone = (message) => /NoSuchBucket|not exist|does not exist/i.test(String(message || ''));
  const notClean = (problem) => [
    `上次上传中断留下的临时 OSS 桶没清掉：${problem}。`,
    `桶 ${bucket}（地域 ${bucketRegion}）的记录已保留，按上面的原因处理后重试这一步；清干净之前不会新建桶。`,
  ].join('');
  const cannot = (problem) => {
    if (required) throw new Error(notClean(problem));
    appendLog(`临时 OSS 桶暂时没清掉，留到下次再清：${problem}`, 'image');
    return false;
  };

  // 阶段一：删对象 + 清上传中断留下的未完成分片（-a/--all-type；只给 -m 时不会删对象）。
  try {
    await runText(ossArgs('rm', bucket, '-r', '-a', '-f', '--region', bucketRegion));
  } catch (error) {
    if (!gone(error.message)) return cannot(`删对象和未完成分片失败：${error.message}`);
  }
  // 阶段二：对象和分片都清了，再删桶本身；这里还报 BucketNotEmpty 说明有别的东西在往里写。
  try {
    await runText(ossArgs('rm', bucket, '-b', '-f', '--region', bucketRegion));
  } catch (error) {
    if (!gone(error.message)) {
      const hint = /BucketNotEmpty|not empty/i.test(String(error.message))
        ? '对象和未完成分片都已清过，桶里仍有内容：多半是另有进程正往这只桶写入，或桶开了版本控制留下历史版本；'
        : '';
      return cannot(`删空桶失败（${hint}${error.message}）`);
    }
  }
  const latest = readSetup();
  if (latest.imageBucket !== current.imageBucket) return true;
  delete latest.imageBucket;
  delete latest.imageObject;
  delete latest.imageBucketRegion;
  writeSetup(latest);
  return true;
}

/** 实例状态没有 NotPaid；包年包月只认订单的 PaymentStatus=Paid。 */
/** createdOrderId 优先取 RunInstances 返回值；没有才查最近订单，并只认本次创建时间窗内的。 */
async function fillOrderId(current, createdOrderId) {
  const preferred = String(createdOrderId || '').trim();
  if (preferred) {
    current.orderId = preferred;
    patchSetup({ orderId: preferred });
    return;
  }
  try {
    // instanceCreatedAt 落盘的是 Date.now() 毫秒数；字段缺失（旧状态/老测试）才退回旧行为（不传时间窗）。
    const createdAt = current.instanceCreatedAt ? Number(current.instanceCreatedAt) : NaN;
    const orders = await run(['bssopenapi', 'QueryOrders', '--region', BILLING_REGION,
      '--SubscriptionType', 'Subscription', '--OrderType', 'New',
      '--PageNum', '1', '--PageSize', '20', ...orderQueryWindowArgs(current.instanceCreatedAt)]);
    const candidates = (orders?.Data?.OrderList?.Order || [])
      .filter((item) => item?.ProductCode === 'ecs' && item?.OrderId);
    const inWindow = Number.isFinite(createdAt)
      ? candidates.filter((item) => {
        const at = Date.parse(item.CreateTime || '');
        return Number.isFinite(at) && at >= createdAt - ORDER_TIME_TOLERANCE_MS && at <= createdAt + ORDER_MATCH_WINDOW_MS;
      })
      : candidates;
    const newest = inWindow.sort((a, b) => Date.parse(b.CreateTime || '') - Date.parse(a.CreateTime || ''))[0];
    if (newest) { current.orderId = newest.OrderId; patchSetup({ orderId: newest.OrderId }); }
  } catch { /* 账单侧稍后再试 */ }
}

async function paymentState() {
  const current = readSetup();
  // 只认下单时的计费方式快照：页面中途从包年包月改按量，不能把未付订单当已付放行。
  if (!current.instanceId || (current.orderChargeType || chargeType()) !== 'PrePaid') return { status: 'paid' };
  if (!current.orderId) await fillOrderId(current);
  try {
    const orders = await run(['bssopenapi', 'QueryOrders', '--region', BILLING_REGION,
      '--SubscriptionType', 'Subscription', '--OrderType', 'New',
      '--PageNum', '1', '--PageSize', '20', ...orderQueryWindowArgs(current.instanceCreatedAt)]);
    const order = (orders?.Data?.OrderList?.Order || []).find((item) => item?.OrderId === current.orderId);
    if (order) return { status: String(order.PaymentStatus || '').toLowerCase() };
  } catch { /* 查询失败就继续等，不把实例 Pending 当付款成功 */ }
  return { status: 'unknown' };
}

function run(args, timeout = CLI_TIMEOUT) {
  return new Promise((resolve, reject) => {
    appendLog(`执行 aliyun ${args.slice(0, 2).join(' ')}`, activeStep || '');
    execFile(aliyunBin(), [...args, '--profile', PROFILE],
      { encoding: 'utf8', timeout, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          appendLog(`命令失败：${String(stderr || error.message || error).trim().slice(0, 200)}`, activeStep || '');
          return reject(new Error(String(stderr || error.message || error).trim().slice(0, 600)));
        }
        try { resolve(JSON.parse(stdout)); } catch {
          reject(new Error(`${args.slice(0, 2).join(' ')} 返回不是 JSON：${stdout.trim().slice(0, 300)}`));
        }
      });
  });
}

/** OSS 的上传/建桶命令输出的是文本，不是 API JSON，不能走 run。 */
function runText(args, timeout = CLI_TIMEOUT, cwd) {
  return new Promise((resolve, reject) => {
    appendLog(`执行 aliyun ${args.slice(0, 2).join(' ')}`, activeStep || '');
    execFile(aliyunBin(), [...args, '--profile', PROFILE],
      { encoding: 'utf8', timeout, maxBuffer: 4 * 1024 * 1024, ...(cwd ? { cwd } : {}) },
      (error, stdout, stderr) => {
        if (error) {
          appendLog(`命令失败：${String(stderr || error.message || error).trim().slice(0, 200)}`, activeStep || '');
          return reject(new Error(`${args.slice(0, 2).join(' ')} 失败：${String(stderr || error.message || error).trim().slice(0, 600)}`));
        }
        resolve(stdout.trim());
      });
  });
}

/**
 * 本机 CLI 里到底有没有这份 profile：只认 `aliyun configure list` 的名称与凭证两列，
 * 不读密钥内容、不把命令输出带进错误。页面没走完授权时这里就是 false。
 */
function profileWritten() {
  return new Promise((resolve) => {
    execFile(aliyunBin(), ['configure', 'list'], {
      encoding: 'utf8', timeout: 8000, maxBuffer: 1024 * 1024,
    }, (error, stdout) => {
      if (error) { resolve(false); return; }
      const rows = String(stdout || '').split(/\r?\n/).map((line) => line.split('|').map((cell) => cell.trim()));
      resolve(rows.some((cells) => cells[0].replace(/\s*\*\s*$/, '') === PROFILE && Boolean(cells[1])));
    });
  });
}

/**
 * 抢占式实例的余额门槛：已知可用余额低于 100 元就不开跑，后面的镜像 / 实例 / EIP 一概不建。
 * 只拦「已知不足」；查不到余额（network、解析失败等）照旧放行，让真实的建机器请求去判。
 */
async function checkPaygBalance() {
  if (chargeType() !== 'PostPaid') return;
  const result = await availableBalance();
  if (Number.isFinite(result.balance) && result.balance < 100) throw new Error(INSTANCE_BALANCE_ERROR);
}

async function stepPrecheck() {
  await checkPaygBalance();
  try {
    execFileSync(aliyunBin(), ['version'], { timeout: 8000, stdio: 'ignore' });
  } catch {
    const hint = process.platform === 'win32'
      ? 'Windows 可从阿里云官网下载 aliyun-cli-windows-latest-amd64.zip，把 aliyun.exe 放进 PATH 目录'
      : process.platform === 'linux'
        ? 'Linux 可执行官方跨平台安装脚本 /bin/bash -c "$(curl -fsSL https://aliyuncli.alicdn.com/install.sh)"'
        : 'macOS 可运行 brew install aliyun-cli，或执行 /bin/bash -c "$(curl -fsSL https://aliyuncli.alicdn.com/install.sh)"';
    throw new Error(`本机未安装阿里云 CLI：${hint}；装好后重试`);
  }
  if (!(await profileWritten())) {
    throw new Error('这台机器还没写入阿里云凭证，先在页面上完成授权与填写再继续。');
  }
    await run(['ecs', 'DescribeAvailableResource',
      '--RegionId', region(), '--DestinationResource', 'InstanceType',
      '--InstanceType', INSTANCE_TYPE, '--InstanceChargeType', chargeType(), ...spotArgs()]);
}

/** 下载/上传没有百分比可拿时，隔一会儿写一行「还在跑、已等多久」，页面终端就不会看成卡死。 */
async function withElapsedLog(label, task, step, intervalMs = 10_000) {
  const startedAt = Date.now();
  const timer = setInterval(() => {
    appendLog(`${label}，已等待 ${Math.round((Date.now() - startedAt) / 1000)} 秒…`, step);
  }, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  try { return await task(); } finally { clearInterval(timer); }
}

/**
 * 等导入镜像到 Available。导入没有百分比可拿，按时间预算轮询并定期写一行真实进度；
 * 单次 DescribeImages 失败只记一行接着等，连续多次才报错。
 * 换代/重置把 generation 抬走后立刻返回 'stale'，这一代不再接着建机器。
 */
async function waitImageAvailable(imageId, {
  runFn = run,
  sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  nowFn = () => Date.now(),
  regionId = region(),
  generation = state().generation,
  sameGeneration = () => state().generation === generation,
  budgetMs = IMAGE_IMPORT_WAIT_MS,
  interval = IMAGE_IMPORT_POLL_INTERVAL_MS,
  progressInterval = IMAGE_IMPORT_PROGRESS_INTERVAL_MS,
  maxConsecutiveErrors = IMAGE_IMPORT_MAX_CONSECUTIVE_ERRORS,
  log = appendLog,
} = {}) {
  const startedAt = nowFn();
  let lastProgressAt = startedAt;
  let failures = 0;
  let lastFailure = '';
  let lastStatus = '';
  for (;;) {
    if (!sameGeneration()) return 'stale';
    let image = null;
    try {
      const result = await runFn(['ecs', 'DescribeImages', '--RegionId', regionId, '--ImageId', imageId]);
      image = result?.Images?.Image?.[0];
      failures = 0;
    } catch (error) {
      failures += 1;
      lastFailure = String(error?.message || error);
      if (failures >= maxConsecutiveErrors) {
        throw new Error(`连续 ${failures} 次查不到镜像导入状态（最后一次：${sanitizeError(lastFailure)}）；导入本身可能还在继续，点「重试这一步」会接着等，镜像不会重新导入。`);
      }
      log(`查询镜像导入状态失败（第 ${failures} 次），继续等：${sanitizeError(lastFailure)}`, 'instance');
    }
    if (image) {
      lastStatus = image.Status || '';
      if (lastStatus === 'Available') return 'available';
      if (lastStatus === 'Error') throw new Error(`镜像导入失败：${image.ErrorMessage || '未知错误'}`);
    }
    const elapsed = nowFn() - startedAt;
    if (elapsed >= budgetMs) {
      throw new Error(`镜像导入已等 ${Math.round(elapsed / 60_000)} 分钟还没到 Available（当前状态：${lastStatus || '查询中'}）。可以点「重试这一步」接着等，已导入的部分不会重来；也可以让 AI 续跑。`);
    }
    if (nowFn() - lastProgressAt >= progressInterval) {
      lastProgressAt = nowFn();
      log(`镜像导入中，已等 ${Math.round(elapsed / 60_000)} 分钟（状态：${lastStatus || '导入中'}）…`, 'instance');
    }
    await sleepFn(interval);
  }
}

/** 本地 qcow2 只是缓存：删不掉（Windows 被占用报 EPERM 等）不阻断导入结果，也不盖掉原错误。 */
function removeLocalImageBestEffort(local) {
  try { fs.rmSync(local, { force: true }); } catch { /* 本地缓存清理失败不影响流程 */ }
}

async function stepImage() {
  const current = readSetup();
  // 步骤级地域快照：这一步的建桶/上传/导入与落盘地域必须一致，中途页面改地域留到下次入口对账。
  const stepRegion = region();
  let failedImage = false;
  if (current.imageId) {
    const images = await run(['ecs', 'DescribeImages', '--RegionId', stepRegion, '--ImageId', current.imageId]);
    const status = images?.Images?.Image?.[0]?.Status;
    if (status === 'Available') {
      // 早于 deployRegion 落盘的老状态也补记一次：以后改地域才能认出这份镜像属于哪个地域。
      if (current.deployRegion !== stepRegion) patchSetup({ deployRegion: stepRegion });
      // 镜像已经导入完成，临时桶用过就没用了；清不掉只留记录，下次再清。
      await cleanupImageBucket();
      return;
    }
    // 导入已失败，它读的那只桶也不会再用了；还在导入中的桶不能动，下一步可能还在读。
    failedImage = status === 'Error';
    if (!failedImage) {
      appendLog('镜像还在导入中，临时桶先留着，等导入完成后再清', 'image');
      return;
    }
  }

  // 上次上传断线留下的临时桶先清掉再建新的：清不掉就停下并报出阶段与 CLI 真原因。
  if (!current.imageId || failedImage) await cleanupImageBucket({ required: true });

  // 没有现成镜像就从公开源下载并导入。临时文件放本机私有目录，校验不过立即删除。
  appendLog('开始准备系统镜像（有本地缓存就直接复用）', 'image');
  const workDir = path.join(dshHome(), 'mobile-deploy-image');
  fs.mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const local = path.join(workDir, IMAGE_NAME);
  // 页面进第二步时就提前下过一份：校验一致直接用，不再重下。
  let localReady = false;
  try { localReady = await imageReady(local) } catch { /* 没有就现下 */ }
  if (!localReady) {
    appendLog('开始下载系统镜像（多镜像，断点续传）', 'image');
    await withElapsedLog('系统镜像还在下载', () => ensureImageFile(local), 'image');
    appendLog('镜像下载完成并校验通过', 'image');
  }

  const bucket = `dsh-mobile-${Date.now().toString(36)}`;
  try {
    await runText(ossArgs('mb', `oss://${bucket}`, '--region', stepRegion));
  } catch (error) {
    if (/UserDisable/i.test(error.message)) {
      throw new Error('阿里云账号还没开通 OSS 服务：请主账号到 OSS 控制台开通后再重试（这是账号级服务开通，授权给的权限再大也替代不了）');
    }
    throw error;
  }
  // 建桶成功就先落盘：后面上传/导入断线时，重试、reset、换地域都能按这条记录清掉临时桶。
  patchSetup({ imageBucket: bucket, imageBucketRegion: stepRegion });
  const object = IMAGE_NAME;
  const sizeMb = (() => {
    try { return (fs.statSync(local).size / 1024 / 1024).toFixed(1); } catch { return ''; }
  })();
  appendLog(`开始上传镜像到 OSS${sizeMb ? `（${sizeMb} MB）` : ''}并导入`, 'image');
  await withElapsedLog('系统镜像还在上传', () => runText(ossArgs('cp', local, `oss://${bucket}/${object}`, '--region', stepRegion), 10 * 60_000, path.dirname(local)), 'image');
  appendLog('镜像上传完成，开始导入', 'image');
  await ensureImageImportRole();
  let imported;
  try {
    imported = await run(['ecs', 'ImportImage', '--RegionId', stepRegion,
      '--ImageName', `dsh-mobile-${Date.now().toString(36)}`,
      '--Platform', 'Others Linux', '--Architecture', 'x86_64',
      '--DiskDeviceMapping.1.Format', 'qcow2',
      '--DiskDeviceMapping.1.OSSBucket', bucket,
      '--DiskDeviceMapping.1.OSSObject', object,
      '--DiskDeviceMapping.1.DiskImageSize', String(DISK_SIZE)]);
  } catch (error) {
    removeLocalImageBestEffort(local);
    if (/NoSetRoletoECSServiceAccount|CloudBoxImageImportRoleRequired/i.test(error.message)) {
      throw new Error('需要先由主账号在 RAM 控制台「云资源访问授权」建 AliyunECSImageImportDefaultRole 服务角色并挂 AliyunECSImageImportRolePolicy，再重试');
    }
    throw error;
  }
  if (!imported?.ImageId) {
    removeLocalImageBestEffort(local);
    throw new Error('导入镜像没返回 ImageId');
  }
  // 镜像 ID 是地域级资源：和 imageId 一起记下导入地域，页面回退改地域时据此清掉旧产物。
  patchSetup({
    imageId: imported.ImageId,
    deployRegion: stepRegion,
    imageObject: object,
    imageBucketRegion: stepRegion,
  });
  removeLocalImageBestEffort(local);
}

/** 镜像导入靠固定服务角色读 OSS；授权账号有 RAM 权限就能脚本化建好。 */
async function ensureImageImportRole() {
  const ROLE = 'AliyunECSImageImportDefaultRole';
  const attachPolicy = async () => {
    try {
      await run(['ram', 'AttachPolicyToRole', '--PolicyType', 'System', '--PolicyName', 'AliyunECSImageImportRolePolicy', '--RoleName', ROLE]);
    } catch (error) {
      // 上次 CreateRole 成功但挂策略超时、或控制台预建时策略已挂过：重复挂载按成功处理。
      if (!/EntityAlreadyExists|AlreadyExists|PolicyAlreadyAttached|already exists|已存在|已挂载/i.test(error.message || '')) throw error;
    }
  };
  let exists = false;
  try {
    await run(['ram', 'GetRole', '--RoleName', ROLE]);
    exists = true;
  } catch { /* 不存在就建 */ }
  if (!exists) {
    const trust = JSON.stringify({
      Statement: [{ Action: 'sts:AssumeRole', Effect: 'Allow', Principal: { Service: ['ecs.aliyuncs.com'] } }],
      Version: '1',
    });
    await run(['ram', 'CreateRole', '--RoleName', ROLE, '--AssumeRolePolicyDocument', trust,
      '--Description', 'dsh-mobile image import']);
  }
  await attachPolicy();
}

/**
 * 上次 CreateKeyPair 成功、私钥却没写成本地文件时留下的无主密钥对：按记下的地域删掉再继续。
 * 删不掉就保留记录并报错，别一次次往云上堆新密钥对；记录不随换地域清掉，地域存在记录里。
 */
async function cleanupPendingKeyPair() {
  const current = readSetup();
  const pending = current.keyPairPending;
  if (!pending?.name) return;
  try {
    await run(['ecs', 'DeleteKeyPairs', '--RegionId', pending.region || region(), '--KeyPairNames', JSON.stringify([pending.name])]);
  } catch (error) {
    throw new Error(`上次创建但没写成本地私钥的密钥对 ${pending.name} 没能从云上删掉：${sanitizeError(error.message || error)}`);
  }
  const latest = readSetup();
  if (latest.keyPairPending?.name === pending.name) {
    delete latest.keyPairPending;
    writeSetup(latest);
  }
}

async function ensureKeyPair() {
  const current = readSetup();
  if (current.keyPairName) return current.keyPairName;
  const currentRegion = region();
  // 回切旧地域：映射里记着这地域的密钥对与私钥就直接用，不再 CreateKeyPair 覆盖本机私钥。
  const mapped = current.keyFiles?.[currentRegion];
  if (mapped?.keyPairName && mapped?.keyFile && fs.existsSync(mapped.keyFile)) {
    patchSetup({ keyPairName: mapped.keyPairName, keyFile: mapped.keyFile });
    return mapped.keyPairName;
  }
  await cleanupPendingKeyPair();
  const name = `dsh-mobile-${Date.now().toString(36)}`;
  const file = path.join(dshHome(), `mobile-deploy-key-${name}.pem`);
  const created = await run(['ecs', 'CreateKeyPair', '--RegionId', currentRegion, '--KeyPairName', name]);
  const privateKey = created?.PrivateKeyBody;
  if (!privateKey) throw new Error('创建 SSH 密钥对没返回私钥');
  // 私钥还没落盘就先记下这把密钥对：写文件失败时它不会留在云上没人知道，下次进来先按记录删掉。
  current.keyPairPending = { name, region: currentRegion };
  patchSetup({ keyPairPending: current.keyPairPending });
  try {
    // Windows 新建私钥会继承父目录授权，先恢复写权限，落盘后再收紧；wx 绝不覆盖已有私钥文件。
    unlockKeyFile(file);
    fs.writeFileSync(file, privateKey.endsWith('\n') ? privateKey : `${privateKey}\n`, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    throw new Error(`私钥写入失败：${sanitizeError(error.message || error)}；刚才创建的密钥对会在下次重试时清理`);
  }
  // Windows 的权限位不改 ACL，新建私钥会继承父目录授权，OpenSSH 会拒绝使用；落盘后立刻收紧一次。
  lockDownKeyFile(file);
  const latest = readSetup();
  delete latest.keyPairPending;
  latest.keyPairName = name;
  latest.keyFile = file;
  latest.keyFiles = { ...(latest.keyFiles || {}), [currentRegion]: { keyPairName: name, keyFile: file } };
  writeSetup(latest);
  return name;
}

async function ensureSecurityGroup() {
  const current = readSetup();
  const vpcId = typeof current.vpcId === 'string' ? current.vpcId.trim() : '';
  if (current.securityGroupId) {
    // 老状态没有 vpcId 就保持原样；有 vpcId 时核验已有组，换过 VPC 就重建。
    if (!vpcId) return current.securityGroupId;
    try {
      const group = await run(['ecs', 'DescribeSecurityGroupAttribute', '--RegionId', region(),
        '--SecurityGroupId', current.securityGroupId]);
      if (group?.VpcId === vpcId) return current.securityGroupId;
    } catch { /* 查不到就当不一致，重建一个 */ }
  }
  // 新建专用安全组，不动用户原有的（放行端口会影响该组下其它实例）。
  const args = ['ecs', 'CreateSecurityGroup', '--RegionId', region(), '--Description', 'dsh-mobile frp'];
  if (vpcId) args.push('--VpcId', vpcId);
  const created = await run(args);
  const id = created?.SecurityGroupId;
  if (!id) throw new Error('创建安全组没返回 ID');
  if (current.securityGroupId && current.securityGroupId !== id) {
    try {
      await run(['ecs', 'DeleteSecurityGroup', '--RegionId', region(), '--SecurityGroupId', current.securityGroupId]);
    } catch { /* 旧组还被在用就先留着，新机器已经指向新组 */ }
  }
  for (const port of SECURITY_GROUP_PORTS) {
    try {
      await run(['ecs', 'AuthorizeSecurityGroup', '--RegionId', region(), '--SecurityGroupId', id,
        '--IpProtocol', 'tcp', '--PortRange', `${port}/${port}`, '--SourceCidrIp', '0.0.0.0/0']);
    } catch (error) {
      if (!/Duplicate|already|exists/i.test(error.message)) throw error;
    }
  }
  current.securityGroupId = id;
  patchSetup({ securityGroupId: id });
  return id;
}

/**
 * RunInstances 在 VSwitch 所在可用区建实例，t6 + cloud_essd 只在部分可用区有货。
 * 可用区状态缺失时容忍（只按磁盘能力判），但规格状态与磁盘不能同时售罄；挑不到由 ensureVSwitch
 * 在有货可用区新建一个交换机，不再让用户去控制台建。
 */
function availableZones(available) {
  const zones = new Set();
  for (const zone of available?.AvailableZones?.AvailableZone || []) {
    if (!zone?.ZoneId) continue;
    const hasZoneStatus = zone.Status !== undefined || zone.StatusCategory !== undefined;
    const zoneOk = !hasZoneStatus || (zone.Status === 'Available' && zone.StatusCategory === 'WithStock');
    const diskOk = (zone.AvailableResources?.AvailableResource || []).some((resource) =>
      (resource?.SupportedResources?.SupportedResource || []).some((item) => {
        if (item?.Value !== DISK_CATEGORY) return false;
        // 部分地域只回 Status、不带 StatusCategory 或回空串：缺字段时只按 Status 判；明确 WithoutStock 仍拒。
        if (!item.StatusCategory) return item.Status === 'Available';
        return item.Status === 'Available' && item.StatusCategory === 'WithStock';
      }));
    if (zoneOk && diskOk) zones.add(zone.ZoneId);
  }
  return [...zones];
}

function pickVSwitchId(switches, available) {
  const zones = new Set(availableZones(available));
  return (switches?.VSwitches?.VSwitch || [])
    .find((item) => item?.VSwitchId && zones.has(item.ZoneId))?.VSwitchId || null;
}

/**
 * 从一个 VPC 的网段里派生一个没被占用的 /24 子网段给新交换机用。
 * 支持 /8–/24 的 VPC（默认 VPC 常见 /12），且跳过已有交换机用掉的段，不会跑去改用户的其它网络。
 */
function chooseSubnetCidr(vpcCidr, usedCidrs = []) {
  const match = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(String(vpcCidr || '').trim());
  if (!match) return '';
  const parts = match[1].split('.').map(Number);
  const prefix = Number(match[2]);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return '';
  if (!Number.isInteger(prefix) || prefix < 8 || prefix > 24) return '';
  const base = ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
  const mask = (0xFFFFFFFF << (32 - prefix)) >>> 0;
  const network = (base & mask) >>> 0;
  const broadcast = (network | (~mask >>> 0)) >>> 0;
  const used = new Set(usedCidrs.filter((c) => typeof c === 'string'));
  // /16 沿用原来的 1..254 段范围：不占 VPC 的第一段和最后一段，老账号行为不变。
  if (prefix === 16) {
    const networkParts = numberToIpv4(network).split('.');
    for (let third = 1; third <= 254; third += 1) {
      const cidr = `${networkParts[0]}.${networkParts[1]}.${third}.0/24`;
      if (!used.has(cidr)) return cidr;
    }
    return '';
  }
  for (let block = network + 256; block <= broadcast; block += 256) {
    const cidr = `${numberToIpv4(block)}/24`;
    if (!used.has(cidr)) return cidr;
  }
  // /24 的 VPC 只有一块 /24，上面的循环会从第二块开始，这里补回唯一的一块。
  if (prefix === 24) {
    const cidr = `${numberToIpv4(network)}/24`;
    if (!used.has(cidr)) return cidr;
  }
  return '';
}

/** 数字转 IPv4 点分串（chooseSubnetCidr 内部用）。 */
function numberToIpv4(value) {
  return [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255].join('.');
}

/**
 * 账号在目标地域还没有 VPC 时，创建默认 VPC 并等它就绪。
 * 默认 VPC 会自动带路由器和路由表；新账号不必先去控制台建网络。
 */
async function ensureDefaultVpc({ runFn = run, sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), regionId = region() } = {}) {
  const listed = await runFn(['vpc', 'DescribeVpcs', '--RegionId', regionId]);
  const vpcs = listed?.Vpcs?.Vpc || [];
  if (vpcs.length > 0) return listed;
  appendLog('账号还没有 VPC，自动创建默认 VPC', 'instance');
  const created = await runFn(['vpc', 'CreateDefaultVpc', '--RegionId', regionId]);
  const vpcId = created?.VpcId;
  if (!vpcId) throw new Error('创建默认 VPC 没返回 VPC ID');
  // 记下本流程自建的 VPC：弃购时只删它，账号原有默认 VPC 一律不碰。
  patchSetup({ createdVpcId: vpcId });
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const attr = await runFn(['vpc', 'DescribeVpcAttribute', '--RegionId', regionId, '--VpcId', vpcId]);
    if (attr?.Status === 'Available') {
      if (!attr?.CidrBlock) throw new Error('默认 VPC 已就绪但没读到网段，稍后重试');
      return { Vpcs: { Vpc: [{ VpcId: vpcId, CidrBlock: attr.CidrBlock }] } };
    }
    await sleepFn(3000);
  }
  throw new Error('默认 VPC 创建后一直没有就绪，稍后重试');
}

/**
 * 新建交换机不是立刻可用的：CreateVSwitch 返回后状态还是 Pending，
 * 紧接着 RunInstances 会报 IncorrectVSwitchStatus。沿用上面的有界轮询，等到 Available 再返回。
 */
async function waitVSwitchAvailable(vSwitchId, {
  runFn = run,
  sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  regionId = region(),
  attempts = VSWITCH_WAIT_ATTEMPTS,
  interval = VSWITCH_WAIT_INTERVAL_MS,
} = {}) {
  let last = '';
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const listed = await runFn(['vpc', 'DescribeVSwitches', '--RegionId', regionId, '--VSwitchId', vSwitchId]);
    last = listed?.VSwitches?.VSwitch?.[0]?.Status || '';
    if (last === 'Available') return;
    if (attempt + 1 < attempts) await sleepFn(interval);
  }
  throw new Error(`新建交换机 ${vSwitchId} 等了约 ${Math.round((attempts * interval) / 1000)} 秒仍是 ${last || '不可用'}，稍后重试`);
}

async function ensureVSwitch() {
  const current = readSetup();
  if (current.vSwitchId) return current.vSwitchId;
  const vpcs = await ensureDefaultVpc();
  const vpcIds = (vpcs?.Vpcs?.Vpc || []).map((item) => item?.VpcId).filter(Boolean);
  if (!vpcIds.length) throw new Error('自动创建默认 VPC 后仍没有可用的 VPC');
  // 库存是地域级的，查一次就够；逐个 VPC 看它的交换机有没有落在有货可用区。
  const available = await run(['ecs', 'DescribeAvailableResource', '--RegionId', region(),
    '--DestinationResource', 'SystemDisk', '--ResourceType', 'instance',
    '--InstanceType', INSTANCE_TYPE, '--SystemDiskCategory', DISK_CATEGORY,
    '--InstanceChargeType', chargeType(), ...spotArgs()]);
  const zones = availableZones(available);
  for (const vpcId of vpcIds) {
    const switches = await run(['vpc', 'DescribeVSwitches', '--RegionId', region(), '--VpcId', vpcId]);
    const id = pickVSwitchId(switches, available);
    if (!id) continue;
    current.vSwitchId = id;
    current.vpcId = vpcId;
    patchSetup({ vSwitchId: id, vpcId });
    return id;
  }
  // 现有交换机都不在有货可用区：在有货可用区里自己建一个，不让用户去控制台。
  if (!zones.length) throw new Error('这个地域没有支持该规格与 cloud_essd 的可用区，换个地域再试');
  for (const vpc of vpcs?.Vpcs?.Vpc || []) {
    if (!vpc?.VpcId) continue;
    const switches = await run(['vpc', 'DescribeVSwitches', '--RegionId', region(), '--VpcId', vpc.VpcId]);
    const used = (switches?.VSwitches?.VSwitch || []).map((item) => item?.CidrBlock).filter(Boolean);
    const cidr = chooseSubnetCidr(vpc.CidrBlock, used);
    if (!cidr) continue;
    const created = await run(['vpc', 'CreateVSwitch', '--RegionId', region(), '--VpcId', vpc.VpcId,
      '--ZoneId', zones[0], '--CidrBlock', cidr]);
    const newId = created?.VSwitchId;
    if (!newId) continue;
    // 标记本流程新建的交换机，后续弃购只回收它，不碰复用的现有交换机。
    patchSetup({ createdVSwitchId: newId });
    await waitVSwitchAvailable(newId);
    current.vSwitchId = newId;
    current.vpcId = vpc.VpcId;
    patchSetup({ vSwitchId: newId, vpcId: vpc.VpcId });
    appendLog(`在有货可用区 ${zones[0]} 新建交换机 ${newId}`, 'instance');
    return newId;
  }
  throw new Error('没能自动在有货可用区新建交换机（网段都占满了或接口报错），请把新建的交换机 ID 写入 setup 状态后重试');
}

/**
 * 云端是否真没有这台实例：连续 INSTANCE_RECHECK_ATTEMPTS 次空结果才算没有。
 * 查询报错不当成「机器不在」，抛出交给失败分支，别误清用户可能已经付过款的订单。
 */
async function instanceMissingInCloud(current, {
  runFn = run,
  sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  attempts = INSTANCE_RECHECK_ATTEMPTS,
  interval = INSTANCE_RECHECK_INTERVAL_MS,
} = {}) {
  const regionId = current.orderRegion || region();
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const result = await runFn(['ecs', 'DescribeInstances', '--RegionId', regionId, '--InstanceIds', `["${current.instanceId}"]`]);
    if (result?.Instances?.Instance?.[0]) return false;
    if (attempt + 1 < attempts) await sleepFn(interval);
  }
  return true;
}

const INSTANCE_BALANCE_ERROR = '抢占式实例要求账户可用余额不低于 100 元；请先去阿里云充值，充完回来点「重试这一步」继续。';
const INSTANCE_ARREARAGE_ERROR = '阿里云主账号欠费，抢占式实例要求账户可用余额不低于 100 元；请先由主账号去阿里云充值，充完回来点「重试这一步」继续。';

/**
 * RunInstances 的报错翻成人话：抢占式余额不足/账号欠费说清 100 元门槛与充值后重试这一步，
 * 其它账号状态错误给出处理方向；原始错误码只放在 detail 里供排查，不直接给用户。
 */
async function runInstanceCreate(args, runFn = run) {
  try {
    return await runFn(args);
  } catch (error) {
    const raw = String(error?.message || error);
    let message = '';
    if (/InvalidAccountStatus\.NotEnoughBalance/.test(raw)) {
      message = INSTANCE_BALANCE_ERROR;
    } else if (/Account\.Arrearage/.test(raw)) {
      message = INSTANCE_ARREARAGE_ERROR;
    } else if (/InvalidAccountStatus\.[A-Za-z]+/.test(raw)) {
      message = '阿里云账号状态不满足开机器（常见是没实名、欠费或账号被限制）：先到阿里云账号中心按提示处理，再点「重试这一步」继续。';
    }
    if (!message) throw error;
    const mapped = new Error(message);
    mapped.detail = raw;
    throw mapped;
  }
}

async function stepInstance() {
  let current = readSetup();
  appendLog(`等待镜像导入完成（最多约 ${Math.round(IMAGE_IMPORT_WAIT_MS / 60_000)} 分钟）`, 'instance');
  const generation = state().generation;
  if (await waitImageAvailable(current.imageId, { generation }) === 'stale') {
    appendLog('部署已重置或换代，本代不再等待镜像导入', 'instance');
    return;
  }
  // 桶清不掉不影响机器：记录留着，下一次镜像或实例步骤再清。
  await cleanupImageBucket();
  const keyPairName = await ensureKeyPair();
  const vSwitchId = await ensureVSwitch();
  const securityGroupId = await ensureSecurityGroup();
  current = readSetup();
  const orderChargeType = chargeType();
  const orderRegion = region();
  const prepaid = orderChargeType === 'PrePaid';
  const setupId = ensureSetupId();
  current.setupId = setupId;
  let adopted = false;
  // 本地状态可能停在另一笔未付款订单上：先按本次搭建的标签找云端那台已付款、在运行的机器。
  const reclaimed = await reclaimSetupInstance(current);
  if (reclaimed && reclaimed.InstanceId !== current.instanceId) {
    current.instanceId = reclaimed.InstanceId;
    const createdAt = Date.parse(reclaimed.CreationTime || '');
    current.instanceCreatedAt = Number.isFinite(createdAt) ? createdAt : Date.now();
    delete current.orderId;
    patchSetup({ instanceId: current.instanceId, instanceCreatedAt: current.instanceCreatedAt, orderId: undefined });
    adopted = true;
    appendLog('云端已有这台已付款并在运行的机器，接回本地状态继续配置，不再重复下单', 'instance');
  }
  if (current.instanceId) {
    if (prepaid && !adopted && !current.orderId) await fillOrderId(current);
    // 包年包月必须确认已付款才算实例建好。原来只在「有 orderId」时才查，订单号查不到时
    // 会直接 return 往下走，拿未支付实例去等 Running / 绑 EIP（并产生更晚的错）。
    // 改成只要没确认 paid 就停在等待付款：paymentState 在 orderId 缺失时也不会误报 paid。
    // 认领回来的 Running 实例属于另一笔已付款订单，不再走这道付款门、也不抛 WAITING_PAYMENT。
    if (prepaid && !adopted) {
      const pay = await paymentState().catch(() => null);
      if (pay?.status !== 'paid') {
        // 等付款超时后订单与实例 ID 会保留（用户可能已经付了钱，清掉就对不上那台机器）。
        // 重进时先向云端核实：确认真没有这台机器，才按失效订单清掉并按当前配置重新下单；
        // 机器还在就报清楚，别重复下单，也别再挂一轮 30 分钟的静默等待。
        if (await instanceMissingInCloud(current)) {
          appendLog(`实例 ${current.instanceId} 在云端连续查不到，按失效订单清掉后重新下单`, 'instance');
          clearStaleInstanceIds();
          current = readSetup();
        } else {
          throw new Error('这笔订单还没付款，但这台机器已在云端：先到阿里云控制台确认并完成支付，别重复下单；付完点「我已付款，重新检查」。');
        }
      }
    }
    if (current.instanceId) return;
  }
  const args = [
    'ecs', 'RunInstances', '--RegionId', orderRegion,
    '--InstanceType', INSTANCE_TYPE,
    '--ImageId', current.imageId,
    '--SystemDisk.Category', DISK_CATEGORY,
    '--SystemDisk.PerformanceLevel', DISK_LEVEL,
    '--SystemDisk.Size', String(DISK_SIZE),
    '--SecurityGroupId', securityGroupId,
    '--VSwitchId', vSwitchId,
    '--KeyPairName', keyPairName,
    '--InternetMaxBandwidthOut', '0',
    '--InstanceChargeType', orderChargeType,
    ...spotArgs(),
    '--Tag.1.Key', 'dsh-mobile-setup', '--Tag.1.Value', setupId,
  ];
  if (prepaid) {
    args.push('--PeriodUnit', 'Month', '--Period', String(TERM_MONTHS[current.term] || 60), '--AutoPay', 'false');
  }
  const created = await runInstanceCreate(args);
  const id = created?.InstanceIdSets?.InstanceIdSet?.[0];
  if (!id) throw new Error('创建实例没返回实例 ID');
  // 下单快照一并落盘：付款轮询只认这份计费方式与地域，页面中途改配置也不影响未付订单判定。
  if (prepaid) {
    current.orderChargeType = orderChargeType;
    current.orderRegion = orderRegion;
  }
  // 先按 RunInstances 返回的订单号落盘；此时还没记创建时间，查订单仍走旧行为。
  if (prepaid) await fillOrderId(current, created?.OrderId);
  current.instanceId = id;
  current.instanceCreatedAt = Date.now();
  patchSetup({
    ...(prepaid ? { orderChargeType: current.orderChargeType, orderRegion: current.orderRegion } : {}),
    instanceId: id,
    instanceCreatedAt: current.instanceCreatedAt,
  });
  if (prepaid) {
    throw new Error('WAITING_PAYMENT');
  }
}

const PAID_INSTANCE_MISSING_ERROR = '订单已付款但实例查不到，多半是可用区库存不足被阿里云自动退款；旧订单与交换机已清，重试会重新挑可用区下单';

/**
 * 付款后实例查不到，对应订单与交换机都不会再产出机器：清掉让重试重新挑可用区。
 * 只清实例 / 订单 / 下单快照与 EIP、交换机；VPC 与镜像、密钥、安全组仍可复用。
 */
function clearMissingPaidInstance() {
  const setup = readSetup();
  for (const key of ['instanceId', 'orderId', 'orderChargeType', 'orderRegion', 'instanceCreatedAt',
    'vSwitchId', 'serverIp', 'allocationId', 'eipAssociated']) delete setup[key];
  writeSetup(setup);
}

/**
 * 等实例 Running。付款后实例应立刻可查，连续 INSTANCE_MISSING_LIMIT 次空结果就按自动退款处理，
 * 不再拿一台不存在的机器空等；实例存在但一直 Pending 仍按原来的通用错误收手。
 */
async function waitInstanceRunning({
  runFn = run,
  sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  attempts = INSTANCE_WAIT_ATTEMPTS,
  interval = INSTANCE_WAIT_INTERVAL_MS,
  regionId = region(),
} = {}) {
  const current = readSetup();
  appendLog('等待实例进入运行状态', 'network');
  let missing = 0;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const result = await runFn(['ecs', 'DescribeInstances', '--RegionId', regionId, '--InstanceIds', `["${current.instanceId}"]`]);
    const instance = result?.Instances?.Instance?.[0];
    if (instance?.Status === 'Running') return;
    missing = instance ? 0 : missing + 1;
    if (missing >= INSTANCE_MISSING_LIMIT) {
      appendLog('付款后实例一直查不到，按库存不足被自动退款处理');
      clearMissingPaidInstance();
      throw new Error(PAID_INSTANCE_MISSING_ERROR);
    }
    if (attempt + 1 < attempts) await sleepFn(interval);
  }
  throw new Error('实例迟迟没进入运行中，请到控制台确认');
}

/** 按流量计费（PayByTraffic）的 EIP 带宽上限，阿里云文档写明 200 Mbps；页面在海外线路能拉到 2000。 */
const EIP_PAY_BY_TRAFFIC_MAX_MBPS = 200;
/** 账号开不出所选带宽时依次往下试的档位，只在这种明确失败时降，不碰其它错误。 */
const EIP_BANDWIDTH_TIERS = [200, 100, 50, 10, 1];

/** 页面选了带宽就用页面值（字符串或数字都行），没选或非法退到 100；超过按流量计费上限的夹到 200。 */
function eipBandwidth(setup) {
  const chosen = Number(setup?.bandwidth);
  if (!Number.isFinite(chosen) || chosen <= 0) return 100;
  return Math.min(Math.trunc(chosen), EIP_PAY_BY_TRAFFIC_MAX_MBPS);
}

/** 从所选带宽往下排的档位：先把所选档位放在首位，失败后再按梯次往下试，不偷偷往上升。 */
function eipBandwidthLadder(bandwidth) {
  const chosen = Number(bandwidth);
  if (!Number.isInteger(chosen) || chosen < 1 || chosen > EIP_PAY_BY_TRAFFIC_MAX_MBPS) return [];
  return [chosen, ...EIP_BANDWIDTH_TIERS.filter((tier) => tier < chosen)];
}

/**
 * 只有「这个带宽账号开不出来」才值得降档重试：报错里点名带宽（InvalidBandwidth、
 * OperationDenied.EipBandwidthLimitExceeded、InvalidParameter.Bandwidth 这类）。
 * 凭证、签名、权限、地域、库存、限流都不算——降带宽既救不了它们，还会把真正的原因埋在一串重试后面。
 */
function eipBandwidthUnavailable(error) {
  const text = String(error?.message || error || '').trim();
  if (!text) return false;
  // Forbidden 一般指权限；只有 Forbidden.<…Bandwidth…> 这种带宽拒绝才继续往下判。
  if (/AccessKey|Signature|NotAuthorized|NoPermission|InvalidRegion|InvalidZone|Stock|SoldOut|Throttl|InternalError|ServiceUnavailable/i.test(text)) return false;
  if (/Forbidden(?!\.\w*Bandwidth)/i.test(text)) return false;
  return /Bandwidth|带宽/i.test(text);
}

/**
 * 申请 EIP：先按所选带宽（已夹到按流量计费上限）试，账号开不出就逐档降到能开的档位。
 * 成功后把**实际开出的带宽**连同 EIP 一起落盘——页面和下次重试都以云端为准，
 * 不再拿申请前选的旧值反复撞同一个错。
 */
async function allocateEipAddress(current, runFn = run) {
  const requested = eipBandwidth(current);
  let lastError = null;
  let requestedUnavailable = false;
  for (const bandwidth of eipBandwidthLadder(requested)) {
    try {
      // AllocateEipAddress 的带宽取自 eipBandwidth(current)，这里只按档位往下调
      const eip = await runFn(['vpc', 'AllocateEipAddress', '--region', region(), '--Bandwidth', String(bandwidth), '--InternetChargeType', 'PayByTraffic']);
      if (!eip?.AllocationId || !eip?.EipAddress) throw new Error('申请 EIP 失败');
      if (bandwidth !== requested && requestedUnavailable) appendLog(`账号开不出 ${requested} Mbps 的 EIP，实际按 ${bandwidth} Mbps 开通`, 'network');
      current.bandwidth = bandwidth;
      current.allocationId = eip.AllocationId;
      current.serverIp = eip.EipAddress;
      patchSetup({ bandwidth, allocationId: eip.AllocationId, serverIp: eip.EipAddress });
      return eip;
    } catch (error) {
      if (!eipBandwidthUnavailable(error)) throw error;
      lastError = error;
      if (bandwidth === requested) requestedUnavailable = true;
      appendLog(`账号开不出 ${bandwidth} Mbps 的 EIP：${sanitizeError(error?.message || error)}，降到下一档重试`, 'network');
    }
  }
  throw lastError || new Error('申请 EIP 失败');
}

/** 云端 EIP 是否已经绑在本机实例上；查询失败按未绑处理，保持原来的重试行为。 */
async function eipBoundToInstance(current) {
  try {
    const result = await run(['vpc', 'DescribeEipAddresses', '--region', region(), '--AllocationId', current.allocationId]);
    const eip = result?.EipAddresses?.EipAddress?.[0];
    return eip?.Status === 'InUse' && eip?.InstanceId === current.instanceId;
  } catch (error) {
    appendLog(`查询 EIP 状态失败，按未绑继续：${sanitizeError(error?.message || error)}`, 'network');
    return false;
  }
}

async function stepNetwork() {
  const current = readSetup();
  if (current.serverIp && current.eipAssociated) return;
  await waitInstanceRunning();
  if (!current.allocationId || !current.serverIp) {
    // 申请到就先落盘（含实际带宽），绑定失败时重试只做绑定，不留孤儿 EIP。
    await allocateEipAddress(current, run);
  } else if (await eipBoundToInstance(current)) {
    // 申请 EIP 与绑定之间中断过：云端已经绑好，补标记即可，别再对 InUse 的 EIP 绑一次。
    current.eipAssociated = true;
    patchSetup({ eipAssociated: true });
    return;
  }
  try {
    await run(['vpc', 'AssociateEipAddress', '--region', region(), '--AllocationId', current.allocationId, '--InstanceId', current.instanceId]);
  } catch (error) {
    if (!String(error?.message || error).includes('IncorrectEipStatus') || !(await eipBoundToInstance(current))) throw error;
    appendLog('EIP 已绑到本实例，忽略 IncorrectEipStatus 并补写已绑标记', 'network');
  }
  current.eipAssociated = true;
  patchSetup({ eipAssociated: true });
}

const HANDLERS = {
  precheck: stepPrecheck, image: stepImage, instance: stepInstance,
  network: stepNetwork, frps: stepFrps, writeback: stepWriteback,
};

/** 放弃购买后所有自动续跑口都停在放弃态；解除标记只走 driveToOrder 的显式「重新下单」。 */
function abandonedResumeState() {
  if (!readSetup().abandoned) return null;
  stopPaymentWatch();
  const current = state();
  return { ...current, abandoned: true, notice: current.notice || '已放弃购买，自动下单已停止；点「重新下单」才会再建订单。' };
}

/** 空 body 的 POST 和付款成功后用：一路跑到停止态，不要求页面一直开着盯着。 */
async function driveToCompletion() {
  const abandoned = abandonedResumeState();
  if (abandoned) return abandoned;
  if (reconcileRegion()) return state();
  let start = state();
  if (isStaleDone(start)) start = resetStaleDeploy();
  const setupProblem = readSetup().configError;
  if (start.corrupt || setupProblem) {
    return { ...start, status: 'error', error: setupProblem || start.error, notice: 'setup 状态文件损坏，先修好状态文件再继续。' };
  }
  // 页面还没走到付款/自动配置时不许启动：预取失败的通知曾把 AI 引到这里，一按就真下单。
  // 门槛用下标 6：页面进入第 8 步时写回 setup 状态是异步的，等它落盘再跑会让自动开始卡住。
  const pageStep = Number(readSetup().step);
  if (!Number.isInteger(pageStep) || pageStep < 6) {
    return { ...start, notice: '页面还没走到付款这一步，先不要开始部署。' };
  }
  // 页面的「重试这一步」和「我已付款，重新检查」也走空 body POST，别把这两个入口堵死。
  if (start.status === 'awaiting-payment') return resumeAfterPayment();
  let current = start;
  if (current.status === 'error') current = await runNext();
  for (let i = 0; i < MAX_DRIVE_STEPS && current.status === 'idle'; i += 1) {
    current = await runNext();
    if (current.generation !== start.generation) break;
  }
  return current;
}

/** 第 7 步「生成订单」：只跑到 instance 结束；包年包月会停在等待付款。 */
async function driveToOrder(explicit = false) {
  if (reconcileRegion()) return state();
  let start = state();
  if (isStaleDone(start)) start = resetStaleDeploy();
  if (start.corrupt || readSetup().configError) return start;
  const pageStep = Number(readSetup().step);
  if (!Number.isInteger(pageStep) || pageStep < 6) {
    return { ...start, notice: '页面还没走到付款这一步，先不要下单。' };
  }
  if (readSetup().abandoned) {
    if (!explicit) return { ...start, notice: '已放弃购买，自动下单已停止；点「重新下单」才会再建订单。' };
    const setup = readSetup();
    delete setup.abandoned;
    writeSetup(setup);
    patch(state(), { abandoned: false });
  }
  if (start.status === 'awaiting-payment') return start;
  let current = start.status === 'error' ? await runNext() : start;
  for (let i = 0; i < MAX_DRIVE_STEPS && current.status === 'idle'; i += 1) {
    if (current.steps.find((s) => s.id === 'instance')?.status === 'done') break;
    current = await runNext();
    if (current.generation !== start.generation) break;
  }
  return current;
}

async function resumeAfterPayment() {
  const abandoned = abandonedResumeState();
  if (abandoned) return abandoned;
  const current = recoverStuck();
  // 只允许「等待付款超时」这一种 error 复核，不把其它失败步骤的 error 也放进来查单。
  const fromPaymentTimeout = current.status === 'error' && current.error === PAYMENT_TIMEOUT_ERROR;
  if (current.status !== 'awaiting-payment' && !fromPaymentTimeout) return current;
  let info;
  try { info = await paymentState(); } catch { return current; }
  // await 期间状态可能被另一个轮询 / AI 改掉，先重读再写。
  const latest = state();
  const stillPaymentTimeout = fromPaymentTimeout
    && latest.status === 'error'
    && latest.error === PAYMENT_TIMEOUT_ERROR;
  if (latest.status !== 'awaiting-payment' && !stillPaymentTimeout) return latest;
  if (/cancel|invalid|fail|expire/i.test(info.status)) {
    if (stillPaymentTimeout) {
      // 超时保留 ID 的取舍也适用于查单失效：用户可能刚付完款、云端状态还没同步，清掉就再也接不上那台机器。
      const timedOutNotice = '云端订单状态还没显示支付成功，请到阿里云账单页核对付款状态；刚付款时稍后再点『我已付款，重新检查』。原订单与实例 ID 已保留，不会重复下单。';
      patch(latest, { status: 'error', error: PAYMENT_TIMEOUT_ERROR, notice: timedOutNotice });
      stopPaymentWatch();
      await notifyAI(timedOutNotice);
      return latest;
    }
    patch(latest, {
      status: 'error',
      error: `订单状态 ${info.status || '失效'}，付款未完成`,
      notice: '订单已失效或未支付成功，请到账单页确认后重新下单。',
    });
    // 订单已失效，对应实例不会再起来；清掉实例/订单 ID 与下单时间，镜像导入过可复用，密钥/安全组/交换机也能沿用。
    // 不清就会在重试时被 stepInstance 当成已有实例直接返回，再拿死实例去绑 EIP（IncorrectVpcStatus / 一直等）。
    clearStaleInstanceIds();
    stopPaymentWatch();
    await notifyAI('第八步订单已失效或未支付成功，请到账单页确认后重新下单。');
    return latest;
  }
  if (info.status !== 'paid') return latest;
  stopPaymentWatch();
  const index = latest.steps.findIndex((s) => s.id === 'instance');
  if (index >= 0 && latest.steps[index].status === 'error') latest.steps[index].status = 'pending';
  patch(latest, { status: 'idle', error: '', notice: '已检测到付款，自动继续部署。' });
  appendLog('已检测到付款');
  // 付款已确认就自己往下跑，不等用户回来点、也不等页面轮询：页面关着也能部署完。
  // runNext 用 activeStep 挡并发，页面/AI 同时在推也只是有一方拿到 running 后停，不会重复下单。
  await notifyAI('已检测到付款，正在自动继续部署，不用回来点按钮。');
  void driveToCompletion();
  return state();
}

function completeStep(stepId, note) {
  // 上一代真中断（心跳凉了、步骤还挂在 running）先由 recoverStuck 退回，AI 才能手工收尾。
  const before = state();
  const current = recoverStuck();
  const step = current.steps.find((s) => s.id === stepId);
  if (!step) throw new Error(`未知步骤：${stepId}`);
  if (current.status === 'awaiting-payment') throw new Error('订单尚未支付，不能标记完成；请先付款或重新下单');
  // 没有中断步骤却仍标着 running 的，仍按正在执行拒绝，别把可能活着的进程覆盖掉。
  if (current.status === 'running' || (before.status === 'running' && !before.steps.some((s) => s.status === 'running'))) {
    throw new Error('部署正在执行，不能手工标记完成');
  }
  if (step.status !== 'error' && step.status !== 'pending') throw new Error('只有失败或待执行步骤能标记完成');
  step.status = 'done';
  const allDone = current.steps.every((s) => s.status === 'done');
  patch(current, {
    status: allDone ? 'done' : 'idle',
    error: '',
    notice: note ? `AI 接手完成「${step.label}」：${sanitizeError(note)}` : `${step.label} 已完成`,
  });
  if (allDone) markSetupDone();
  void notifyAI(current.notice);
  return current;
}

/**
 * 地域级产物字段：这些 ID 只在创建它的地域里有效，换地域后必须全部作废。
 * 只清本机状态，云端旧资源（机器、镜像、OSS 桶、密钥、交换机）一律不自动删——可能还在计费，交给用户确认。
 * 例外是导入镜像用的临时桶记录（imageBucket / imageObject / imageBucketRegion）：它是本流程自己建的，
 * 保留到下一次镜像步骤按记下的地域删掉，不能跟着换地域一起丢掉。
 */
const REGION_SCOPED_FIELDS = [
  'deployRegion', 'imageId',
  'keyPairName', 'keyFile', 'vpcId', 'vSwitchId', 'securityGroupId',
  'createdVpcId', 'createdVSwitchId',
  'instanceId', 'serverIp', 'allocationId', 'eipAssociated',
  'orderId', 'orderChargeType', 'orderRegion', 'instanceCreatedAt',
  'frpRunning', 'frpRemoteAddress', 'frpVersion', 'healthCheckedAt',
  'frpFinalRunning', 'frpDegraded',
];
function clearRegionScopedFields(setup) {
  for (const key of REGION_SCOPED_FIELDS) delete setup[key];
  return setup;
}

const REGION_CHANGE_NOTICE = '检测到换了地域：已按新地域重新准备资源。导入镜像用的临时 OSS 桶会在下一次镜像步骤自动清掉；旧地域的机器、镜像与交换机不会自动删除，仍在计费，请到控制台清理。';

/**
 * 页面允许回第 6 步改地域，而 image 步已是 done 不会重跑。setup.deployRegion 记着上次导入镜像用的地域
 * （老状态没有时退回下单快照 orderRegion），与当前 region 不一致就把旧地域的产物清空、部署步骤退回起点，
 * 让镜像 / 交换机 / 实例都按新地域重来。同地域时不做任何写入。
 */
function reconcileRegion() {
  // 本进程正有步骤在跑时先不动状态：等那步收尾后下一个入口再对账，别把正在写的步骤清掉。
  if (activeStep) return false;
  const setup = readSetup();
  if (setup.configError) return false;
  const deployed = String(setup.deployRegion || setup.orderRegion || '').trim();
  const wanted = region();
  if (!deployed || deployed === wanted) return false;
  // 换地域前把旧地域的密钥对与私钥路径记进映射，回切时能连老状态一起复用；keyFiles 自身不随地域清掉。
  if (setup.keyPairName) {
    setup.keyFiles = { ...(setup.keyFiles || {}), [deployed]: { keyPairName: setup.keyPairName, keyFile: keyFile(setup) } };
  }
  clearRegionScopedFields(setup);
  setup.deployRegion = wanted;
  delete setup.done;
  setup.notice = REGION_CHANGE_NOTICE;
  setup.noticeAt = Date.now();
  writeSetup(setup);
  stopPaymentWatch();
  const next = fresh();
  next.generation = (Number(state().generation) || 0) + 1;
  next.notice = REGION_CHANGE_NOTICE;
  next.updatedAt = Date.now();
  save(next);
  appendLog(`检测到地域从 ${deployed} 改成 ${wanted}，旧地域产物已清空，按新地域重新部署`);
  return true;
}

function resetState() {
  if (activeStep) throw new Error('有步骤正在执行，等它结束再重来');
  stopPaymentWatch();
  const previous = state();
  const next = fresh();
  next.generation = (Number(previous.generation) || 0) + 1;
  save(next);
  const current = readSetup();
  clearRegionScopedFields(current);
  for (const key of ['done', 'keyFiles', 'frpPorts', 'apiVersion', 'configError', 'notice', 'noticeAt']) delete current[key];
  writeSetup(current);
  clearLog();
  setupCorruptNotified = false;
  return state();
}

/**
 * 付款页点「放弃购买」：先停掉付款检测与自动下单，按 setup 里记着的本轮产物取消未支付订单、
 * 清掉导入镜像 / 关联快照 / 临时 OSS 桶 / 密钥对 / 安全组，以及本流程确实新建的交换机与 VPC，
 * 再清本机状态并打上 abandoned 标记。
 * 只动本流程记下的 ID，不碰账号原有默认 VPC 与复用交换机；云侧某项清理失败不挡其余项，
 * 失败项（含资源 ID）落进 cleanupPending，与 abandoned:true 同盘保存，下次点「放弃购买」幂等补清。
 */
async function abandonSetup() {
  if (activeStep) throw new Error('有步骤正在执行，等它结束再放弃购买');
  stopPaymentWatch();
  const setup = readSetup();
  const deploy = state();
  const pending = new Map();
  const pendingKey = (item) => `${item.api}|${item.region}|${item.id}`;
  for (const item of (Array.isArray(setup.cleanupPending) ? setup.cleanupPending : [])) {
    if (item?.api && item?.id) pending.set(pendingKey(item), item);
  }
  // 只补清上一轮留下的失败项；本轮主清理已经成功的会从 pending 划掉，不再重试。
  const retryKeys = new Set(pending.keys());
  const clean = async (label, fn, meta) => {
    try {
      await fn();
      if (meta) pending.delete(pendingKey(meta));
      return null;
    } catch (error) {
      if (meta) pending.set(pendingKey(meta), {
        ...meta, label, error: sanitizeError(error?.message || error), at: Date.now(),
      });
      return error;
    }
  };
  const gone = (message) => /NotFound|not exist|does not exist|InvalidOrderId|not found/i.test(String(message || ''));
  const resourceRegion = setup.deployRegion || region();

  const deleteImageSnapshots = async (regionId, imageId) => {
    const exact = `SnapshotForImage-${imageId}`;
    const listMeta = { label: '查询导入镜像关联快照', api: 'ecs DescribeSnapshots', region: regionId, id: imageId };
    const maxPages = 10;
    for (let page = 1; page <= maxPages; page += 1) {
      let rows = [];
      let totalCount = NaN;
      const listError = await clean(listMeta.label, async () => {
        const listed = await run(['ecs', 'DescribeSnapshots', '--RegionId', regionId,
          '--PageNumber', String(page), '--PageSize', String(SNAPSHOT_PAGE_SIZE)]);
        const batch = listed?.Snapshots?.Snapshot || [];
        rows = Array.isArray(batch) ? batch : [batch];
        totalCount = Number(listed?.TotalCount);
      }, listMeta);
      // 只回传查询失败；单条删除失败已由内层 clean 记在各自快照 key 上，不该反盖查询成功状态。
      if (listError) return listError;
      // 核对 TotalCount，超过 10 页可查上限不能静默漏掉后面的关联快照，落 pending 等下次补清。
      if (Number.isFinite(totalCount) && totalCount > SNAPSHOT_PAGE_SIZE * maxPages) {
        return await clean(listMeta.label, async () => {
          throw new Error(`关联快照总数 ${totalCount} 超过 ${maxPages} 页核对上限，未查完需补清`);
        }, listMeta);
      }
      if (!rows.length) break;
      for (const snap of rows) {
        const name = String(snap?.SnapshotName || '');
        // 精确匹配或带分隔符后缀，避免 SnapshotForImage-m-1 误伤 SnapshotForImage-m-10。
        if (!snap?.SnapshotId || (name !== exact && !name.startsWith(`${exact}-`) && !name.startsWith(`${exact}_`))) continue;
        const meta = {
          label: `删除导入镜像关联快照 ${snap.SnapshotId}`,
          api: 'ecs DeleteSnapshot', region: regionId, id: snap.SnapshotId,
        };
        await clean(meta.label, async () => {
          try {
            await run(['ecs', 'DeleteSnapshot', '--RegionId', regionId, '--SnapshotId', snap.SnapshotId]);
          } catch (error) { if (!gone(error?.message)) throw error; }
        }, meta);
      }
      if (rows.length < SNAPSHOT_PAGE_SIZE) break;
    }
    return null;
  };

  const deleteCreatedVpc = async (regionId, vpcId) => {
    for (let attempt = 0; attempt < CLEANUP_RETRY_ATTEMPTS; attempt += 1) {
      try {
        await run(['vpc', 'DeleteVpc', '--RegionId', regionId, '--VpcId', vpcId]);
        return;
      } catch (error) {
        const message = String(error?.message || error);
        if (gone(message)) return;
        // 交换机刚删掉时 VPC 侧依赖可能还没释放，有界重等待后再删，不碰账号原有 VPC。
        if (!/DependencyViolation\.VSwitch/.test(message) || attempt + 1 >= CLEANUP_RETRY_ATTEMPTS) throw error;
        await new Promise((resolve) => setTimeout(resolve, CLEANUP_RETRY_INTERVAL_MS));
      }
    }
  };

  const retryArgs = (item) => {
    if (item.api === 'bssopenapi CancelOrder') return ['bssopenapi', 'CancelOrder', '--region', BILLING_REGION, '--OrderId', item.id];
    if (item.api === 'ecs DeleteImage') return ['ecs', 'DeleteImage', '--RegionId', item.region, '--ImageId', item.id];
    if (item.api === 'ecs DeleteSnapshot') return ['ecs', 'DeleteSnapshot', '--RegionId', item.region, '--SnapshotId', item.id];
    if (item.api === 'ecs DeleteKeyPairs') return ['ecs', 'DeleteKeyPairs', '--RegionId', item.region, '--KeyPairNames', JSON.stringify([item.id])];
    if (item.api === 'ecs DeleteSecurityGroup') return ['ecs', 'DeleteSecurityGroup', '--RegionId', item.region, '--SecurityGroupId', item.id];
    if (item.api === 'vpc DeleteVSwitch') return ['vpc', 'DeleteVSwitch', '--RegionId', item.region, '--VSwitchId', item.id];
    return null;
  };

  // 只有还没付款的订单才取消；已付款要走退款 / 退订，不替用户把已付订单消掉。
  if (setup.orderId && (deploy.status === 'awaiting-payment' || deploy.error === PAYMENT_TIMEOUT_ERROR)) {
    const meta = { label: '取消未支付订单', api: 'bssopenapi CancelOrder', region: BILLING_REGION, id: setup.orderId };
    await clean('取消未支付订单', async () => {
      try {
        await run(['bssopenapi', 'CancelOrder', '--region', BILLING_REGION, '--OrderId', setup.orderId]);
      } catch (error) { if (!gone(error?.message)) throw error; }
    }, meta);
  }
  if (setup.imageId) {
    const meta = { label: '删除导入镜像', api: 'ecs DeleteImage', region: resourceRegion, id: setup.imageId };
    await clean('删除导入镜像', async () => {
      try {
        await run(['ecs', 'DeleteImage', '--RegionId', resourceRegion, '--ImageId', setup.imageId]);
      } catch (error) { if (!gone(error?.message)) throw error; }
    }, meta);
    // 导入镜像会生成 SnapshotForImage-<imageId> 快照，按精确/分隔符边界逐条回收，避免残留计费。
    await deleteImageSnapshots(resourceRegion, setup.imageId);
  }
  const ossMeta = {
    label: '清理临时 OSS 桶',
    api: 'oss cleanup',
    region: setup.imageBucketRegion || resourceRegion,
    id: setup.imageBucket || resourceRegion,
  };
  await clean(ossMeta.label, async () => {
    if (!await cleanupImageBucket()) throw new Error('桶记录已保留，按日志原因处理后重试');
  }, ossMeta);
  const keyPairs = new Map();
  if (setup.keyPairName) keyPairs.set(`${resourceRegion}:${setup.keyPairName}`, { region: resourceRegion, name: setup.keyPairName });
  for (const [keyRegion, entry] of Object.entries(setup.keyFiles || {})) {
    if (entry?.keyPairName) keyPairs.set(`${keyRegion}:${entry.keyPairName}`, { region: keyRegion, name: entry.keyPairName });
  }
  for (const item of keyPairs.values()) {
    const meta = { label: `删除密钥对 ${item.name}`, api: 'ecs DeleteKeyPairs', region: item.region, id: item.name };
    await clean(meta.label, async () => {
      try {
        await run(['ecs', 'DeleteKeyPairs', '--RegionId', item.region, '--KeyPairNames', JSON.stringify([item.name])]);
      } catch (error) { if (!gone(error?.message)) throw error; }
    }, meta);
  }
  if (setup.securityGroupId) {
    const meta = { label: '删除安全组', api: 'ecs DeleteSecurityGroup', region: resourceRegion, id: setup.securityGroupId };
    await clean('删除安全组', async () => {
      try {
        await run(['ecs', 'DeleteSecurityGroup', '--RegionId', resourceRegion, '--SecurityGroupId', setup.securityGroupId]);
      } catch (error) { if (!gone(error?.message)) throw error; }
    }, meta);
  }
  // 只回收本流程确实新建的交换机与 VPC，顺序是交换机在前、VPC 在后；复用的账号原有网络不碰。
  if (setup.createdVSwitchId) {
    const meta = { label: `删除本轮新建交换机 ${setup.createdVSwitchId}`, api: 'vpc DeleteVSwitch', region: resourceRegion, id: setup.createdVSwitchId };
    await clean(meta.label, async () => {
      try {
        await run(['vpc', 'DeleteVSwitch', '--RegionId', resourceRegion, '--VSwitchId', setup.createdVSwitchId]);
      } catch (error) { if (!gone(error?.message)) throw error; }
    }, meta);
  }
  if (setup.createdVpcId) {
    const meta = { label: `删除本轮新建 VPC ${setup.createdVpcId}`, api: 'vpc DeleteVpc', region: resourceRegion, id: setup.createdVpcId };
    await clean(meta.label, async () => { await deleteCreatedVpc(resourceRegion, setup.createdVpcId); }, meta);
  }
  // 上次残留的失败项补清一次；已成功项已从 pending 划掉，gone() 视为已清掉。
  for (const item of [...pending.values()]) {
    if (!retryKeys.has(pendingKey(item))) continue;
    await clean(item.label, async () => {
      if (item.api === 'oss cleanup') {
        if (!await cleanupImageBucket()) throw new Error('桶记录已保留，按日志原因处理后重试');
        return;
      }
      if (item.api === 'ecs DescribeSnapshots') {
        // 内层 clean 会把查询失败写回同一 key；把真实错误抛给外层 clean 统一落盘，
        // 否则 deleteImageSnapshots 吞错后外层 pending.delete 会抹掉刚记录的失败。
        const listError = await deleteImageSnapshots(item.region, item.id);
        if (listError) throw listError;
        return;
      }
      if (item.api === 'vpc DeleteVpc') {
        await deleteCreatedVpc(item.region, item.id);
        return;
      }
      const args = retryArgs(item);
      if (!args) return;
      try { await run(args); } catch (error) { if (!gone(error?.message)) throw error; }
    }, item);
  }
  const pendingList = [...pending.values()];
  const reset = resetState();
  const notice = pendingList.length
    ? `已放弃购买并停止自动下单；以下云侧资源没清干净，再次点「放弃购买」会自动补清（也可到控制台处理）：${pendingList.map((item) => item.label).join('；')}`
    : '已放弃购买：未支付订单与本轮临时镜像、关联快照、临时 OSS 桶、密钥对、安全组及本轮新建网络已清理，自动下单已停止。';
  // 本机 setup 单独记放弃标记与待补清条目（含资源 ID）：页面刷新后自动下单口也会据此停手，点「重新下单」才解除。
  const abandonedSetup = readSetup();
  abandonedSetup.abandoned = true;
  if (pendingList.length) abandonedSetup.cleanupPending = pendingList;
  else delete abandonedSetup.cleanupPending;
  writeSetup(abandonedSetup);
  patch(reset, { abandoned: true, notice });
  appendLog(notice);
  return state();
}

async function runNext() {
  if (reconcileRegion()) return state();
  const abandoned = abandonedResumeState();
  if (abandoned) return abandoned;
  const next = recoverStuck();
  if (next.corrupt || readSetup().configError) return next;
  if (next.status === 'done' || next.status === 'running') return next;
  if (next.status === 'awaiting-payment') return resumeAfterPayment();
  // 开始跑新的一步就等于「当前没有新的失败原因」：上一轮失败留下的 notice/noticeAt 与通知去重标记
  // 一并清掉，否则 error→续跑后的整段 running（镜像上传可能十几分钟）里页面和 AI 仍读着已解决的旧错。
  const staleSetup = readSetup();
  if ('notice' in staleSetup || 'noticeAt' in staleSetup) {
    delete staleSetup.notice;
    delete staleSetup.noticeAt;
    writeSetup(staleSetup);
  }
  delete next.notice;
  delete next.lastNotifiedNotice;
  patch(next, { status: 'running', error: '', stepStartedAt: Date.now() });
  const index = next.steps.findIndex((s) => s.status !== 'done');
  if (index < 0) {
    markSetupDone();
    patch(next, { status: 'done', notice: '全部步骤已完成' });
    return next;
  }
  const step = next.steps[index];
  step.status = 'running';
  save(next);
  appendLog(`开始「${step.label}」`, step.id);
  const gen = next.generation;
  activeStep = step.id;
  touchHeartbeat();
  const heartbeat = setInterval(() => {
    touchHeartbeat();
    const elapsed = Date.now() - (state().stepStartedAt || Date.now());
    const key = `${step.id}:${next.stepStartedAt}`;
    if (elapsed > LONG_STEP_NOTIFY_MS && !longStepNotified.has(key)) {
      // 2026-12-27：反馈 8078:23845 —— 通知发出前复核最新状态：这一步已经失败/完成、或已经换代，
      // 就不能再发「仍在执行、不用动手」，否则会盖在真失败后面造成误报。
      if (!shouldNotifyLongStep(state(), { generation: gen, stepId: step.id, elapsedMs: elapsed })) return;
      longStepNotified.add(key);
      // 这一步还在 running，AI 接不了手（completeStep 对 running 会拒），别喊它接手；
      // 镜像下载/上传合法就要十来分钟，如实报进度、说明不用动手即可。真卡死另有心跳兜底。
      void notifyAI(`第八步第 ${index + 1} 步「${step.label}」仍在执行，已等待约 ${Math.round(elapsed / 60000)} 分钟。这是长步骤的正常耗时，进度还在走，暂时不用你动手；若心跳中断会自动退回重跑，失败会另外通知你。`, { persist: false });
    }
  }, HEARTBEAT_INTERVAL_MS);
  if (typeof heartbeat.unref === 'function') heartbeat.unref();
  try {
    await HANDLERS[step.id]();
    // reset 由另一个窗口做了：这一代拿着旧快照收尾，绝不写回盖掉新状态。
    const latest = state();
    if (latest.generation !== gen) return latest;
    step.status = 'done';
    appendLog(`完成「${step.label}」`, step.id);
    const allDone = next.steps.every((s) => s.status === 'done');
    if (allDone) markSetupDone();
    if (allDone) stopPaymentWatch();
    // 重新读一次：心跳/通知可能已经写进较新的字段，别用开始时的快照盖掉。
    const finished = state();
    finished.steps = next.steps;
    patch(finished, { status: allDone ? 'done' : 'idle', notice: allDone ? '全部步骤已完成' : '' });
    if (allDone) void notifyAI('第八步全部步骤已完成。', { persist: false });
    return finished;
  } catch (error) {
    const latest = state();
    if (latest.generation !== gen) return latest;
    const waiting = error.message === 'WAITING_PAYMENT';
    const detail = waiting ? '' : sanitizeError(error.message || error);
    appendLog(waiting ? '未支付订单已创建，等待付款' : `「${step.label}」失败：${detail}`, step.id);
    step.status = waiting ? 'pending' : 'error';
    const failed = state();
    failed.steps = next.steps;
    patch(failed, {
      status: waiting ? 'awaiting-payment' : 'error',
      error: detail,
      notice: waiting ? '未支付订单已创建，等待阿里云确认付款' : `第 ${index + 1} 步「${step.label}」失败：${detail}`,
    });
    if (waiting) ensurePaymentWatch();
    await notifyAI(waiting ? '第八步未支付订单已创建，等待阿里云确认付款；超时会再通知。' : `第八步第 ${index + 1} 步「${step.label}」失败：${detail}`);
    return failed;
  } finally {
    activeStep = null;
    clearInterval(heartbeat);
  }
}

/** 只拦请求体语法错误；空体、合法 {} 仍交给原有 action 分支 / driveToCompletion。 */
async function readActionBody(req) {
  // 协议 v2 守卫已把明文解成对象，流早读空了，直接沿用，不再碰流。
  if (req && req.body !== undefined && req.body !== null && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return { ok: true, body: req.body };
  }
  let raw;
  if (req && req.rawBody !== undefined && req.rawBody !== null) {
    raw = Buffer.isBuffer(req.rawBody) ? req.rawBody : Buffer.from(String(req.rawBody));
  } else {
    raw = await readRawBody(req, ACTION_BODY_MAX_BYTES);
  }
  if (raw === null) return { ok: false, response: BAD_JSON_RESPONSE };
  const text = raw.toString('utf8').trim();
  if (!text) return { ok: true, body: {} };
  try {
    return { ok: true, body: JSON.parse(text) || {} };
  } catch {
    return { ok: false, response: BAD_JSON_RESPONSE };
  }
}

function registerAgentDeployRoutes({ registerRoute, localOnly, readJson, sendJson, ctx }) {
  deployedCtx = ctx;
  setControlPort(ctx?.webServer?.port);
  recoverStuck();
  if (state().status === 'awaiting-payment') ensurePaymentWatch();
  registerRoute({
    kind: 'exact', path: '/api/relay/agent/setup-deploy', auth: 'anonymous',
    handler: localOnly(['GET', 'POST'], async (req, res) => {
      if (req.method === 'GET') {
        // 只读：等付款由后台的快速/退避检测和页面「我已付款」的 POST 负责，状态轮询不再每发都问阿里云。
        sendJson(res, 200, { ok: true, state: recoverStuck(), labels: STEPS.map((s) => s.label), logs: readLog() });
        return;
      }
      const parsed = await readActionBody(req);
      if (!parsed.ok) { sendJson(res, 400, parsed.response); return; }
      const body = parsed.body;
      if (body && body.action === 'reset') {
        try { sendJson(res, 200, { ok: true, state: resetState() }); }
        catch (error) { sendJson(res, 409, { ok: false, error: { message: String(error?.message || error) } }); }
        return;
      }
      if (body && body.action === 'abandon') {
        try { sendJson(res, 200, { ok: true, state: await abandonSetup() }); }
        catch (error) { sendJson(res, 409, { ok: false, error: { message: String(error?.message || error) } }); }
        return;
      }
      if (body && body.action === 'order') { sendJson(res, 200, { ok: true, state: await driveToOrder(Boolean(body.explicit)) }); return; }
      if (body && body.action === 'check-payment') { sendJson(res, 200, { ok: true, state: await resumeAfterPayment() }); return; }
      if (body && body.action === 'progress') {
        // 页面每走到一步就主动报一次进度，让盯流程会话实时知道用户在哪，不再等失败才收到消息。
        // 只发一条简短消息、不写 state.notice（那是失败通道），同一步只投一次（宿主按 requestId 去重）。
        const step = Number(body.step);
        const label = String(body.label || '').trim().slice(0, 60);
        if (!Number.isInteger(step) || step < 0 || step > 8) { sendJson(res, 400, { ok: false, error: { message: '进度步数不合法' } }); return; }
        const text = `进度更新：用户已走到第 ${step + 1} 步${label ? `「${label}」` : ''}。这不是故障，无需处理；到自动配置步再按教程盯部署。`;
        const result = await notifyAI(text, { requestId: `panel-setup-progress:${step}`, persist: false });
        sendJson(res, 200, { ok: true, delivered: result.delivered, reason: result.reason });
        return;
      }
      if (body && body.action === 'notify') {
        const notice = String(body.notice || '').trim().slice(0, 2000);
        if (!notice) { sendJson(res, 400, { ok: false, error: { message: '需要非空的 notice' } }); return; }
        const lastNotified = String(state().lastNotifiedNotice || '').trim();
        // 后端失败时已通知过同一段正文，页面只是补发模板文案，别再投一遍；手动呼救不受这条限制。
        if (!body.manual && lastNotified && (notice === lastNotified || (lastNotified.length >= 12 && notice.includes(lastNotified)))) {
          sendJson(res, 200, { ok: true, delivered: false, reason: 'duplicate' });
          return;
        }
        const result = await notifyAI(notice, { manual: body.manual === true });
        sendJson(res, 200, {
          ok: true, delivered: result.delivered, reason: result.reason, error: result.error,
        });
        return;
      }
      if (body && body.action === 'complete') {
        try {
          sendJson(res, 200, { ok: true, state: completeStep(body.step, String(body.note || '').slice(0, 300)) });
        } catch (error) {
          sendJson(res, 400, { ok: false, error: { message: String(error?.message || error) } });
        }
        return;
      }
      if (body && body.action === 'retry-writeback') {
        // 降级提示里的重试入口：只把写回步退回 pending 重跑，前面几步不重做、云资源不动。
        try {
          const current = state();
          if (current.status === 'running') {
            sendJson(res, 409, { ok: false, error: { message: '写回正在执行，等这一步结束再重试' } });
            return;
          }
          const next = fresh();
          next.generation = (Number(current.generation) || 0) + 1;
          next.steps = current.steps.map((step) => ({
            ...step, status: step.id === 'writeback' ? 'pending' : (step.status === 'done' ? 'done' : 'pending'),
          }));
          save(next);
          const setup = readSetup();
          delete setup.frpDegraded;
          writeSetup(setup);
          sendJson(res, 200, { ok: true, state: await runNext() });
        } catch (error) {
          sendJson(res, 409, { ok: false, error: { message: String(error?.message || error) } });
        }
        return;
      }
      sendJson(res, 200, { ok: true, state: await driveToCompletion() });
    }),
  });
}

module.exports = { shouldNotifyLongStep, sha512File, registerAgentDeployRoutes, STEPS, state, runNext, driveToCompletion, resumeAfterPayment, completeStep, resetState, abandonSetup, heartbeatFile, eipBandwidth, eipBandwidthLadder, allocateEipAddress, eipBandwidthUnavailable, noticeRequestId, pickVSwitchId, availableZones, chooseSubnetCidr, ensureDefaultVpc, waitVSwitchAvailable, waitInstanceRunning, runInstanceCreate, reconcileRegion, cleanupImageBucket, ossArgs, IMAGE_NAME, notifyAI, waitImageAvailable };
