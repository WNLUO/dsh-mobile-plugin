// 2026-12-18：手机侧配置只读，运行时字段不开放的理由按只读口径写。
// 2026-12-28：读盘时退役已下线的旧推送入口与积压发件箱，不再让它被当成「已配置推送」。
// 2026-12-28：relay.json 读/解析失败不再按首次安装重置；只有 ENOENT 才建默认态，
//   坏文件留原样并按内容指纹备份，实例号从设备凭据库沿用旧号。
/**
 * relay.json 的状态形状与读写，外加实例 ID / 配对码 / 隧道地址这几个纯函数。内存里的 `state`
 * 是本进程唯一真值，这里只负责落盘与还原。
 *
 * `normalizeRelayUrl` 是中转地址的规范形态：配置里、设备手上、`MIGRATE` 帧里必须是同一份字符串，
 * 否则「地址变了」会被判错，迁移登记白跑一次。地址是**一组**：`relayUrls` 是完整列表、`relayUrl`
 * 恒为它的首项（`docs/relay-multi-address.md`），读盘 / 落盘 / 一次配置写入各收敛一次。
 *
 * 运行时字段只走内存与落盘、**手机配置口不开放**（专属回环入口端口、兜底期手填地址备份、
 * 零讯身份两格、QUIC 试点开关默认关、`customRoutes` 默认空）；也不再按域名清理废弃
 * 内置中转地址——退役清单已清完，自建同名域名照常保留。
 * 2026-12-14：publicRelayFallback 显式 false 才关掉公用中转保底。
 * 2026-12-14：pairingAllowedUrls 默认空表，不限制配对二维码。
 * 2026-12-14：zeroNewsAutoMaintain 同口径，显式 false 才关掉 ZeroNews 自动维护。
 * 2026-12-14：activityLogFile 默认空串，不写真实操作日志。
 * 2026-12-14：agyTranslationEnabled 默认 false，不显示 dsh-agy-link 译文。
 * 2026-12-18：默认状态补 license 一格（中转控制台限制模式的激活码，只往隧道走、不回显）。
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const sharedToken = require('../shared/dshtoken');
const paths = require('../shared/paths');
const { clearRetiredPushConfig, removeRetiredPushOutbox } = require('../mobile/push-retired.cjs');

const STATE_FILE = paths.relayStateFile();
/** 局域网代理签发的 `dsh_lan` Cookie 有效期（30 天），也是 `signLanToken` 的默认值。 */
const MOBILE_TOKEN_TTL_SEC = 30 * 24 * 3600;
/**
 * 旧的无状态移动 token 的有效期（1 年）。
 *
 * 新的配对只发每设备凭据（`token` / cookie / `deviceCredential` 三者同值），鉴权只认设备
 * 库里的记录；隧道 `pairRequest` 与局域网配对都不再签这张 token。这里保留常量与
 * `signLanToken` 只因为测试假体仍用它造「局域网旧令牌」来验证 cookie 那条门（见
 * `lib/relay/lan-proxy.js` 的 `verifyLanAnyId`），生产代码已无签发点。
 */
const MOBILE_BEARER_TTL_SEC = 365 * 24 * 3600;

/**
 * 实例 id（128 位随机、32 位十六进制）。
 *
 * 它同时是「总控地址目录」里的设备标识：知道它对不上令牌就改不了别人（见 relay/control.js 的
 * 令牌绑定），所以**不可猜**很重要。早先是 4 字节（32 位，8 位十六进制），一个知道它的攻击者
 * 有机会抢在某台新设备首次注册前把它占了；加长到 16 字节后这种枚举不现实。
 * 老设备的 id 保持原样（改了等于换身份、配对全失效），只有新装/重建的才用新的长度。
 */
function genInstanceId() { return crypto.randomBytes(16).toString('hex'); }
function genPairingCode() { return String(crypto.randomInt(0, 1000000)).padStart(6, '0'); }
/**
 * 二维码里那张一次性票据：32 字节随机数的 base64url（43 字符，无补位）。
 *
 * 它是**密钥材料**：手机拿它派生配对密钥，所以谁看到二维码谁就能配一次。它由宿主自己
 * 生成、写进二维码、绝不经过中转 —— 中转连它长什么样都看不到。
 */
function genPairingTicket() { return crypto.randomBytes(32).toString('base64url'); }
/** 实例历史密钥（HK）：32 字节随机数的 base64url。**密钥材料**，绝不进中转。 */
function genHistoryKey() { return crypto.randomBytes(32).toString('base64url'); }
function defaultState() {
  return {
    instanceId: genInstanceId(), pairingCode: genPairingCode(), pairingTicket: genPairingTicket(), relayUrl: '', relayUrls: [], name: os.hostname(),
    // 新配对设备的权限档位（只读 / 可答审批 / 全权）。缺省 full = 与单 token 全给等价；
    // 老状态文件没这一格时靠这里兜底，别在别处再判一次「没有就拒绝」。
    pairingTier: 'full',
    lanEnabled: true, lanPort: 51887, lanSecret: crypto.randomBytes(32).toString('hex'), enabled: false,
    // QUIC 试点开关：与其他 schema 项一样随配置写入落盘，默认关；手机配置口不开放。
    // 只有显式 true 才算开，缺这一格的老配置照旧不注入拨号器。
    quicPilotEnabled: false,
    // Bonjour 广播单独开关：关掉只停发布，局域网监听 / 地址候选 / 配对 / 二维码都不变。
    // 老状态文件没这一格时按开，与历史行为一致。
    lanDiscoveryEnabled: true,
    // 专属回环入口端口（默认 0 = 还没分配）：worker 启动时绑定、宿主写回，手机配置口不开放。
    // 局域网默认 51887 与 0.0.0.0 绑定都不动，它是另外一条只听 127.0.0.1 的入口。
    tunnelIngressPort: 0,
    // 回环入口判据的落盘副本：自检/自动体检记下的结论连原因与时间戳一起存，重启后短时恢复。
    // 纯运行时字段，手机配置口不开放；老状态文件没这一格时按「没证据」处理。
    loopbackVerdict: { state: '', reason: '', at: 0 },
    // 自带 Cloudflare 兜底期间暂时收起的手填直连地址；兜底一停原样还原，绝不静默吞掉。
    cloudflareFallbackBackup: { manualLanUrl: '', manualIpv6Url: '', manualIpv4Url: '', manualTcpUrl: '' },
    // 中转侧 TUNNEL_REGISTER_SECRET 的对偶值。为空时隧道注册会被中转以
    // close(1008, 'bad registration secret') 拒掉（除非中转根本没开校验）。
    registerSecret: '',
    // 中转控制台限制模式的激活码（空 = 没填）。与注册密钥并列：只往隧道握手与注册帧走，
    // 不回显给手机、二维码或状态；开放模式下填不填都不影响连接。
    license: '',
    // 手机优先用哪条地址（空 = 不指定）。它是 `RemoteControlSettingsSchema` 里的一项，
    // 写它不碰 sidecar（那份配置是 `impl.js` 的 `buildConfig` 逐字段拼的，不带它）。
    preferredLanAddress: '',
    // 用户手填的直连地址（空 = 没填）。与上面那条同一条口径：也是 schema 里的一项、
    // 也不进 sidecar 配置 —— 它只影响「报给手机的候选」与二维码，不影响隧道怎么连。
    manualLanUrl: '',
    // Cloudflare 兜底隧道此刻拿到的快速隧道地址（空 = 没起 / 没拿到）。**纯运行时字段**：
    // 由 `cloudflared/wiring.cjs` 在 runner 报了新地址时写入，手机的只读投影
    // （`relay-control.js` 的 configView）不带它。它是独立线路，上报时
    // 走自己的 `kind:'cf'`，**不并进** manualLanUrl（用户手填的直连原样保留）。
    cloudflareUrl: '',
    // Cloudflare 命名隧道（用户自己账号）此刻拿到的固定公网地址（空 = 没配 / 没连上）。**纯运行时字段**：
    // 由 `cloudflared-named/wiring.cjs` 在连上边缘时写入，手机配置口不开放。作为独立线路上报，
    // 与快速隧道的 cloudflareUrl 并列；两者都非空时总控/二维码只取命名隧道这一条（见 control/pairing）。
    cloudflareNamedUrl: '',
    // 用户手填的 IPv6 直连地址（空 = 没填）。与上一条同一条口径：schema 里的一项、不进
    // sidecar 配置，只影响「报给手机的 IPv6 候选」与二维码。
    manualIpv6Url: '',
    manualIpv4Url: '',
    // 用户手填的「TCP 直连」目标（空 = 没填，形如 `主机:端口` 或 `http://主机:端口`，IPv6 用方括号）。
    // 与上面两条并列、同样**不进 sidecar 配置**：它只决定手机经本机回环（安卓直接）用裸 TCP
    // 拨哪个目标，不影响隧道怎么连。schema 里的一项，改它不该触发 sidecar 重配。
    manualTcpUrl: '',
    // 通用线路引擎：第三方线路清单，形如 `[{ url, name, transport }]`（transport 为 http / tcp）。
    // 由接入方运行时经 `settings.update` 写入，手机配置口不开放（这不是用户手填的东西）。
    // 默认空：没接任何线路时总控上报的清单与今天逐字一致。
    customRoutes: [],
    // 配对二维码允许的地址，空表 = 不限制（见 relay/pairing-payload.cjs 的 restrictPairingPayload）。
    pairingAllowedUrls: [],
    // 真实操作日志路径，空串 = 不写（见 mobile/real-activity.cjs）。
    activityLogFile: '',
    // dsh-agy-link 译文显示，显式 true 才开（见 mobile/agy-translation.cjs）。
    agyTranslationEnabled: false,
    // 公用中转保底开关：显式 false 才关（与 lanDiscoveryEnabled 同口径）。
    publicRelayFallback: true,
    // ZeroNews 本机客户端此刻的 HTTPS 隧道地址（空 = 没装 / 没起 / 没建隧道）。**纯运行时字段**：
    // 由 zeronews/wiring.cjs 在运行器拿到隧道地址时写入，不经手机配置口。它作为一条通用线路上报
    // （kind:'custom'、transport:'http'），不并进 manualLanUrl（用户手填的直连原样保留）。
    zeroNewsUrl: '',
    // 用户是否在面板点过「连接」ZeroNews：随状态落盘，DSH 重启后据此自动重连。
    zeroNewsEnabled: false,
    // ZeroNews 自动维护（自动改落点 / 自动换代客户端），显式 false 才关。
    zeroNewsAutoMaintain: true,
    // 账户 AuthToken 是否已经写进本机客户端配置：只记「做过没有」，不存 token。
    zeroNewsBound: false,
    // 上次连上的零讯客户端身份（client_id / 接入节点）：运行时由 zeronews/wiring.cjs 落盘，
    // 复用本机客户端时据此认人；不进 sidecar，手机配置口也不开放。
    zeroNewsClientId: '',
    zeroNewsNode: '',
    // FRP 隧道此刻分到的公网地址（运行时由 frpc 发现后写入）。它是**独立一条线路**，
    // 与用户手填的「TCP 直连」分开：那条归用户，这条归本机跑着的 frpc。
    frpUrl: '',
    // 节点小宝那条 TCP 线路的外网地址（空 = 没接，形如 `域名:端口`）。用户手填：设备端与线路
    // 都归它的云和账号管，插件只把地址抄成一条通用线路上报（kind:'custom'、transport:'tcp'）。
    // 它不进 sidecar 配置（不影响隧道怎么连），与 zeroNewsUrl 一样是线路层的事。
    jdxbUrl: '',
    // 首次接入引导走完没有。**刻意不进 RemoteControlSettingsSchema**：它不是一项
    // 「远程控制设置」，改它不该触发 sidecar 重配（那条链上每加一个字段都要同步改
    // schema、worker 的 allowed 数组与 buildConfig，漏一处就抛 unknown field）。
    // 它只是面板用来决定「打开先走引导还是直接进主页」的一个落盘标记，
    // `settings.update()` 的 Object.assign 不会碰它（schema 里没这个键）。
    onboarded: false,
    // 实例历史密钥（HK）：32 字节随机数的 base64url，加密离线历史 blob 用。**绝不进中转**，
    // 只在配对封包里下发给手机。缺失时由 `ensureHistoryKey` 惰性生成并落盘；这里是空串，
    // 不能给一个随机默认值 —— 读盘成功时不回写，随机默认会让每次重启都换一把新钥。
    historyKey: '',
  };
}
/** 状态读盘失败时的告警出口：不依赖装配层 logger，单独跑 CLI / 诊断也能留下原因。 */
function warnState(message) {
  try { console.warn(`[dsh-mobile-plugin] [relay] ${message}`); } catch { /* 日志不反噬读盘 */ }
}

/** 错误的一句话摘要：`code：message`，两者都可能缺。 */
function describeStateError(error) {
  const code = error && typeof error.code === 'string' ? error.code : '';
  const message = error && error.message ? String(error.message) : String(error || '');
  return code ? `${code}：${message}` : message;
}

/**
 * 把读不动的 relay.json 原内容留一份底，按内容指纹命名。
 *
 * 同一份坏内容重启多少次都只备份一次，内容不同则各留一份。坏文件里有 `lanSecret` /
 * `historyKey` 这类密钥材料，所以沿用状态文件的 0600 权限，正文也不进日志。
 */
function backupUnreadableState(raw) {
  if (typeof raw !== 'string' || !raw) return '';
  try {
    const fingerprint = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12);
    const backup = `${STATE_FILE}.corrupt-${fingerprint}`;
    if (!fs.existsSync(backup)) fs.writeFileSync(backup, raw, { mode: 0o600 });
    return backup;
  } catch (error) {
    warnState(`备份读不动的 relay.json 失败（${describeStateError(error)}）`);
    return '';
  }
}

/**
 * 从设备凭据库找回本机上一代实例号。
 *
 * 凭据库是本机唯一还记得「上一代身份」的地方：每条记录都带签发时的归属实例号，换号又会
 * 整体迁到新号（`credentials.reassignInstance`），所以取**最新签发**的那条记录的归属，
 * 就是本机此刻该沿用的身份。库读不到、或一条有效记录都没有时返回空串 —— 宁可让调用方
 * 明说「没找回」，也不猜一个号出来。
 */
function recoverInstanceId() {
  try {
    const credentials = require('../shared/credentials-entry.js').credentialsEntry();
    let latestAt = -1;
    let instanceId = '';
    for (const record of credentials.listActive()) {
      const id = record && typeof record.instanceId === 'string' ? record.instanceId : '';
      if (!id) continue;
      const createdAt = Number(record.createdAt) || 0;
      if (instanceId && createdAt <= latestAt) continue;
      latestAt = createdAt;
      instanceId = id;
    }
    return instanceId;
  } catch (error) {
    warnState(`凭据库读不到，无法沿用旧实例号（${describeStateError(error)}）`);
    return '';
  }
}

/**
 * 读/解析失败后的状态：**不按首次安装重建，也不落盘**。
 *
 * 原文件保留原样（解析失败时另留一份按内容指纹命名的备份），内存里只把实例号换成凭据库里的
 * 旧号，让已配对的手机照旧能连；其余运行时字段先取默认值，等下一次正常写入再落盘。
 */
function stateAfterReadFailure(error, raw, stage) {
  const backup = backupUnreadableState(raw);
  const instanceId = recoverInstanceId();
  const state = defaultState();
  if (instanceId) state.instanceId = instanceId;
  warnState(
    `relay.json ${stage}失败（${describeStateError(error)}）：不按首次安装重置，原文件保持不动`
    + (backup ? `，内容已备份到 ${backup}` : '')
    + (instanceId ? `，实例号沿用 ${instanceId}` : '，未能从凭据库找回旧实例号（本次不落盘）'),
  );
  return state;
}
function loadState() {
  let rawText;
  try {
    rawText = fs.readFileSync(STATE_FILE, 'utf8');
  } catch (error) {
    // **只有「文件不存在」才是首次安装**。EPERM / EBUSY 这类「文件在、只是这一刻读不了」
    // 若也建默认态并落盘，就会换掉实例号、把已配对设备的凭据甩在旧号下（反馈 8630:24863）。
    if (error && error.code === 'ENOENT') {
      const state = defaultState();
      saveState(state);
      return state;
    }
    return stateAfterReadFailure(error, '', '读取');
  }
  let raw;
  try {
    raw = JSON.parse(rawText);
    // `JSON.parse` 能过、顶层却不是对象（`null` / 数组 / 字符串）同样算坏状态：展开到状态上
    // 只会得到一份毫无配置的默认态，不能让它悄悄变成「首次安装」。
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      const shape = raw === null ? 'null' : (Array.isArray(raw) ? '数组' : typeof raw);
      const error = new Error(`顶层必须是对象，实际是 ${shape}`);
      error.code = 'EBADSTATE';
      throw error;
    }
  } catch (error) {
    return stateAfterReadFailure(error, rawText, '解析');
  }
  // 读盘即收敛：`relayUrls` 与 `relayUrl` 是同一件事的两种写法，落盘那份可能被手改过
  // 或者来自还没写这格的老版本，两条不变式必须在这里先成立（见 docs/relay-multi-address.md）。
  const merged = { ...defaultState(), ...raw };
  // **老文件里没有这一格**：默认值那个空数组会顶上来，把「只有 relayUrl 一条」判成
  // 「明确没有中转」，地址当场被清空。所以先把这一格撤掉，交给收敛函数从 relayUrl 生出来。
  if (!Object.prototype.hasOwnProperty.call(raw, 'relayUrls')) delete merged.relayUrls;
  const state = normalizeRelayAddresses(merged);
  // 旧版把已下线的推送入口固化进了 relay.json：读盘即退役，别让它继续被当成「已配置推送」。
  if (clearRetiredPushConfig(state)) {
    removeRetiredPushOutbox();
    // 只读目录下写盘失败也要用清理后的内存状态，不能把原本能读的配置变成启动异常。
    try { saveState(state); } catch { /* 下次可写时再落盘 */ }
  }
  return state;
}
/**
 * 配对成功之后换掉配对码与票据。
 *
 * **两件必须同一个动作**：只换码不换票据，那张截图里的票据还能再配一次；只换票据不换码，
 * 旧码在旧形状那条路上还能用。所以这里一次改两个字段、一次落盘。
 *
 * 放在这里而不是装配层：它只碰 state，是可单测的纯状态变更；装配层只负责在写完之后
 * 让旁路重读配置。
 */
function rotatePairing(state) {
  state.pairingCode = genPairingCode();
  state.pairingTicket = genPairingTicket();
  saveState(state);
  return { pairingCode: state.pairingCode, pairingTicket: state.pairingTicket };
}

/**
 * 换身份：把本机实例号换成新的一枚（32 位 hex），配对码 / 票据一并作废。
 *
 * **HK 不动**：控制载荷那层加密的 AAD 里带着 instanceId，但密钥（HK）本身与 id 无关；
 * 换 id 后两端只要用**同一个新 id** 当 AAD，载荷照样解得开（手机从心跳 / 升级回包拿到新 id）。
 *
 * **旧号留在 `previousInstanceId`**：一台电脑可能配过好几台手机，不是每台都能在同一刻
 * 换到新 id。过渡期内本机要同时认「新号」和「旧号」两个身份（鉴权、凭据、局域网发现），
 * 让还没更新的手机照常能连；等它们都换过来再收掉旧号。这里只负责记住旧号，认不认由鉴权层决定。
 *
 * 改 id 只碰这些状态；凭据重签、总控重报、局域网令牌重签、mDNS、推送这些由装配层在拿到
 * 返回值后按序做——它们依赖进程里的其它服务，不属于这份纯状态变更。
 */
function rotateIdentity(state) {
  const previous = typeof state.instanceId === 'string' ? state.instanceId : '';
  state.instanceId = genInstanceId();
  if (previous) state.previousInstanceId = previous;
  else delete state.previousInstanceId;
  state.pairingCode = genPairingCode();
  state.pairingTicket = genPairingTicket();
  saveState(state);
  return { instanceId: state.instanceId, previousInstanceId: state.previousInstanceId || '' };
}

function saveState(state) {
  normalizeRelayAddresses(state);
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  const tmp = `${STATE_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, STATE_FILE);
}
/**
 * 取这台实例的历史密钥（HK）：没有就惰性生成 32 随机字节、base64url 落盘。
 *
 * 必须首次就落盘：HK 一旦丢了（换一把新的），已经推到中转的密文全都解不开，而且用户
 * 无从知道。所以这里同步写盘；写盘失败也把本次的值返回（进程内还能用），下一次再补。
 */
function ensureHistoryKey(state) {
  if (!state || typeof state !== 'object') return '';
  const existing = typeof state.historyKey === 'string' ? state.historyKey.trim() : '';
  if (existing) return existing;
  const key = genHistoryKey();
  state.historyKey = key;
  try { saveState(state); } catch { /* 落盘失败不阻断本次使用，下次调用会再试 */ }
  return key;
}
/**
 * 中转地址的规范形态：去首尾空白、去尾斜杠。
 *
 * 设备手上存的那份、`MIGRATE` 帧里报出去的 `to`、配置里落盘的那份，必须是同一个字符串 ——
 * 差一个尾斜杠就是「地址变了」，换地址那套迁移登记会白跑一次。
 */
function normalizeRelayUrl(relayUrl) {
  return String(relayUrl || '').trim().replace(/\/+$/, '');
}
/**
 * 一台电脑最多认多少条中转地址。**这是安全上限，不是功能上限**：正常场景（按地区下发的
 * 就近短清单 5~8 条、自建几条）远低于它。挡的是「有人往配置/落盘里塞进成千上万条」
 * ——那会让探活、心跳、隧道签名、总控上报全部随条目数线性膨胀，把电脑压垮（见 2026-11-19 讨论）。
 * 超出部分按原顺序截断，不报错（与「脏值就地丢弃」同一条契约口径）。
 */
const MAX_RELAY_ADDRESSES = 64;
/**
 * 一组中转地址的清洗：丢空串、去重、丢弃不以 http(s) 开头的，其余按原顺序留着。
 *
 * 这三条就是契约里的「读到的列表不满足就地丢弃、不报错」（docs/relay-multi-address.md）。
 * 每一条都过 `normalizeRelayUrl` 的规范形态，否则列表首项与 `relayUrl` 会差一个尾斜杠，
 * 那条「`relayUrls[0]` 恒等于 `relayUrl`」的不变式就不成立了。
 *
 * 末尾按 `MAX_RELAY_ADDRESSES` 封顶：这台电脑只留前 64 条有效地址。
 */
function normalizeRelayUrlList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const entry of list) {
    if (typeof entry !== 'string') continue;
    const url = normalizeRelayUrl(entry);
    if (!/^https?:\/\/[^\s/]+/i.test(url)) continue;
    if (out.includes(url)) continue;
    out.push(url);
    if (out.length >= MAX_RELAY_ADDRESSES) break;
  }
  return out;
}
/**
 * 把 state 上的两格收敛成契约那个形状（就地改，返回同一个对象）：
 * `relayUrls` 是完整列表、`relayUrl` 是它的首项；列表空或缺失就由 `relayUrl` 生出单元素列表。
 *
 * 这是「老 relay.json 里只有 relayUrl」「手改过文件」「写单值 == 写单元素列表」三件事共同的
 * 落点，读盘与落盘各过一次，就不会有一处写歪而另一处照旧。
 */
function normalizeRelayAddresses(state) {
  if (!state || typeof state !== 'object') return state;
  // **列表在场就由列表说了算**（含空数组）：`relayUrls: []` 是一次明确的「没有中转了」，
  // 拿 `relayUrl` 的旧值兜底会让它清不掉 —— 那正是契约第 2 条要的效果。判据是**有没有
  // 这一格**，不是「清完之后还剩几条」：清洗把整份列表丢空（全是垃圾 / 全是空串）时，
  // 那个空结果本身就是最终答案，拿 `relayUrl` 兜回去等于让一条非法地址借尸还魂。
  // 只有老文件里这一格压根不存在（`undefined`）时，才由 `relayUrl` 生出单元素列表。
  const declared = Array.isArray(state.relayUrls)
    ? normalizeRelayUrlList(state.relayUrls)
    : (state.relayUrls === undefined ? null : []);
  const urls = declared ?? (normalizeRelayUrl(state.relayUrl) ? [normalizeRelayUrl(state.relayUrl)] : []);
  state.relayUrl = urls.length ? urls[0] : '';
  state.relayUrls = urls;
  return state;
}
/**
 * 只读版：给「要报给外面」的地方取一份两格一致的值，**不改调用方手里那份 state**。
 *
 * 与 `normalizeRelayAddresses` 的差别只在「判据更松」：读盘那一步才做完整清洗（去重、
 * 非 http(s) 丢弃），出口这里只丢空串与规范形态 —— 那些脏值本来就进不了内存，
 * 出口再判一道只会让一个已经在用的值在状态里凭空消失。
 */
function relayAddressesOf(state) {
  const relayUrl = normalizeRelayUrl(state && state.relayUrl);
  // 与 `normalizeRelayAddresses` 同一条判据：列表在场（含空数组）就由它说了算，只有这一格
  // 压根不存在时才退回 `relayUrl`。两处判据不一致，就会出现「写进去的」与「读出来的」不是一个。
  const declared = Array.isArray(state && state.relayUrls)
    ? (state.relayUrls.filter(entry => typeof entry === 'string' && entry.trim()).map(normalizeRelayUrl))
    : null;
  const urls = declared ?? (relayUrl ? [relayUrl] : []);
  return { relayUrl: urls.length ? urls[0] : '', relayUrls: urls };
}
/**
 * 把一次配置写入里涉及中转地址的两格收敛好（就地改 `next`，返回它）。
 *
 * 两条规矩：两个一起带时**以 `relayUrls` 为准**（契约 §接口面）；只带一个时另一格跟着写
 * —— 写 `relayUrl` 等价于写 `[它]`，写列表则 `relayUrl` 变成首项。
 *
 * 放在这里而不是装配层，是因为**漏一处就是静默的**：只写 `relayUrl`、列表原样不动，落盘
 * 时的收敛又会拿旧列表把新地址盖回去，表现是「地址改了但没生效」，一个错都不报。
 */
function applyRelayAddressPatch(next, incoming) {
  if (!next || typeof next !== 'object' || !incoming || typeof incoming !== 'object') return next;
  const hasList = 'relayUrls' in incoming;
  if (!hasList && !('relayUrl' in incoming)) return next;
  if (hasList) {
    // 以请求里那份列表为准（不是 `next` 上那份：调用方可能已经把原样值拷进去了）。
    const urls = normalizeRelayUrlList(incoming.relayUrls);
    next.relayUrls = urls;
    next.relayUrl = urls.length ? urls[0] : '';
    return next;
  }
  const url = normalizeRelayUrl(incoming.relayUrl);
  next.relayUrl = url;
  next.relayUrls = url ? [url] : [];
  return next;
}
/**
 * 中转地址 → 隧道 WebSocket 地址。
 *
 * 缺协议的输入（`example.com:8700`、`//relay.example`）会被拼成一个 `new WebSocket()`
 * 直接拒绝的字符串，错误要等到隧道连接阶段才以 `tunnel.state='error'` 的形式浮现。
 * 这里提前抛错，让 `/api/relay/config` 能在保存时就给出明确反馈。
 */
function tunnelWsUrl(relayUrl) {
  const raw = normalizeRelayUrl(relayUrl);
  if (!/^https?:\/\/[^\s/]+/i.test(raw)) {
    throw new Error(`无效的中转地址「${relayUrl || ''}」：必须以 http:// 或 https:// 开头`);
  }
  return `${raw.replace(/^http/i, 'ws')}/tunnel`;
}
function signLanToken(secret, instanceId, ttlSec = MOBILE_TOKEN_TTL_SEC) { return sharedToken.signLanToken(secret, instanceId, ttlSec); }
function verifyLanToken(secret, token, instanceId) { return sharedToken.verifyLanToken(secret, token, instanceId); }

module.exports = {
  STATE_FILE, MOBILE_TOKEN_TTL_SEC, MOBILE_BEARER_TTL_SEC, defaultState, loadState, saveState, rotatePairing, rotateIdentity, genInstanceId, genPairingCode, genPairingTicket, genHistoryKey, ensureHistoryKey,
  tunnelWsUrl, normalizeRelayUrl, normalizeRelayUrlList, normalizeRelayAddresses, relayAddressesOf, applyRelayAddressPatch, signLanToken, verifyLanToken,
  MAX_RELAY_ADDRESSES,
};
