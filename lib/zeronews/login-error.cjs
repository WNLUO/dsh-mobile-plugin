// 本次改动：授权码过期从「登录确认过期」拆出，改为指向到 ZeroNews 控制台重新生成授权码。
// 2026-12-15：CLI 把确认链接包进 OSC 8 控制码后误报「需要交互终端」，单列提示，不再甩 usage 原文。
// 2026-11-29：permission denied（本机目录不可写）单列可操作提示，不再误报成设备未被允许接入。
// 2026-12-31：Windows 智能应用控制（SAC）提示抽成共用件，CLI / frpc / ZeroNews 失败路径同一口径。
// 2026-12-31：收窄 SAC 文本特征（去掉泛化 0x8007 / os error），本机目录权限分支先于 SAC 分支；HINTS.start 去重并消除杀软口径冲突。
// ZeroNews 登录失败原因归一：厂商 `status --json` 的 login_error 与 CLI 报错原文，翻成能直接给用户看的话。
'use strict';

/**
 * Windows 智能应用控制（SAC）按签名与信誉拦未签名程序，和 Defender / 杀软的信任名单不是同一层：
 * Defender/杀软排除无效，只能到 SAC 放行或关闭。主体泛化，供 CLI / frpc / ZeroNews 共用。
 */
const SMART_APP_CONTROL_HINT = '程序/CLI/frpc 启动失败，多半是被 Windows 智能应用控制（SAC）拦下未签名程序。注意 Defender/杀软排除无效：安全软件的信任名单管不到 SAC。请到「Windows 安全中心 → 应用和浏览器控制 → 智能应用控制」放行或关闭后重试；不想改系统设置的话，也可以先改用内置的 Cloudflare 快隧道。';
const SMART_APP_CONTROL_TEXT_RE = /application control|smart app control|智能应用控制|windows 安全中心|codeintegrity|verifiedandreputable/i;

/**
 * 官方客户端把登录失败原因放在 status 的 `login_error` 里，取值是固定枚举（见 ZeroNews Skills
 * 的 install-client 规程）：denied / expired / quota_exceeded / failed。
 *
 * 但认证失败还有一类更常见、只出现在 CLI 原文里的情况：`auth client failed: client count limit
 * reached for this plan`——免费套餐只允许绑定 1 台客户端，账号名额已被另一台占着，第二台就认证不上。
 * 官方 FAQ 明确「要在控制台删除不再使用的客户端释放名额，或升级套餐」，而且只在本机退出登录 /
 * reset 并不会删云端记录、不会释放名额。所以这里把文本也一起认出来，给用户可操作的整句。
 */
const HINTS = {
  quota_exceeded:
    '免费套餐只允许绑定 1 台客户端，当前名额已被另一台设备占用，这台认证不上。要在别处测试，请二选一：① 到控制台「关联客户端」删除占用名额的那台（先解绑它的隧道），再认证这台；② 想换机又保留原隧道，先停掉旧机，在这台执行 reset 后用「恢复客户端」的方式（authtoken 带上原 client ID）接管同一客户端。只在本机退出登录或重置不会释放云端名额；也可以升级套餐获得更多客户端配额。',
  denied:
    '登录被拒绝：这台设备未被允许接入（可能设备名额已满或被管理员拒绝）。请到控制台「关联客户端」检查，或升级套餐后再试。',
  // 本机目录不可写与「设备没被允许」是两回事：前者是用户自己机器上的权限，后者才要去控制台查名额。
  workdir:
    '本机 ZeroNews 工作目录不可写，客户端没法保存登录状态，所以弹不出确认链接。请确认运行 DSH 的用户对 ZeroNews 的运行目录（可执行文件所在目录）有写权限，修好后重新发起登录。这不是设备未被允许接入，不用去控制台查名额。',
  // 客户端进程根本起不来：直接复用共用 SAC 提示，不再拼「启动失败 / 杀毒软件拦下」造成重复与「排除无效」的口径冲突。
  start: SMART_APP_CONTROL_HINT,
  // 授权码（服务商发的那串）过期与「浏览器里的登录确认过期」是两回事：前者只能回控制台重新生成，
  // 说成「重新发起登录」会让人反复重登，原因还在。单独一句，动作也单独给。
  authCodeExpired: '授权码已过期：请到 ZeroNews 控制台重新生成授权码，重置本机设置后粘新的再连。',
  expired: '登录确认已过期，请重新发起登录。',
  failed: '登录失败，请重新发起登录再试。',
  invalid: 'AuthToken 无效或已失效，请从「快速开始」页重新复制完整的 token。',
  // 新版 CLI 在非交互启动下把确认链接连同 OSC 8 控制码一起打出来后，还会报「需要交互终端」
  // 并退出。链接已经被上层抓走打开，这里只负责把剩余的英文 usage 收成一句人话。
  interactive:
    '客户端提示需要交互式终端，这一次没能从它的输出里取到登录链接。请回到面板重新点「登录」再试一次；也可以先在电脑上把 ZeroNews 客户端登录好，再回来连接。',
};

/** 客户端日志与 CLI 原文里认「授权码」；是不是过期 / 失效由 isAuthCodeExpired 另判。 */
const AUTH_CODE_RE = /授权码|auth ?code|authcode|auth_token|authtoken/i;

/**
 * 授权码已过期 / 失效。必须排在通用 expired 之前：`expired` 是通配兜底，会把「授权码已过期」
 * 翻成「登录确认已过期，请重新发起登录」，方向正好反了。
 */
function isAuthCodeExpired(text) {
  const key = String(text == null ? '' : text).trim();
  if (!key || !AUTH_CODE_RE.test(key)) return false;
  return /expired|expire|invalid|failed|fail|过期|失效|失败|拒绝/i.test(key);
}

const WORKDIR_PERMISSION_RE = /permission denied|permission_denied|eacces|eperm|erofs|not writable|cannot create directory|mkdir[^\n]*denied|只读|无权限/i;

/** 从任意报错原文里认出已知类别，返回整句；认不出返回空串（交给调用方保留原文）。 */
function friendlyAuthError(text) {
  const key = String(text == null ? '' : text).trim().toLowerCase();
  if (!key) return '';
  if (/client count limit|count limit reached|limit reached for this plan|quota|名额|配额/.test(key)) return HINTS.quota_exceeded;
  if (/invalid authtoken|invalid token/.test(key)) return HINTS.invalid;
  // 截图场景：OSC 8 超链接控制码 + 中文提示 + 「login requires an interactive terminal」整段原文。
  if (/interactive terminal|interactive session|requires a tty/.test(key)) return HINTS.interactive;
  // 客户端 spawn 失败前缀必须先于 workdir：那句常带着 "could not start login: EACCES"，别被下面的目录权限分支吃掉。
  if (/could not start login/i.test(key)) return HINTS.start;
  // 本机目录权限必须先于 SAC 文本与通用 denied：0x80070005 / 0x80070002 这类 Windows 目录权限错误不是 SAC，也不是设备被控制台拒绝。
  if (WORKDIR_PERMISSION_RE.test(key)) return HINTS.workdir;
  if (SMART_APP_CONTROL_TEXT_RE.test(key) && !WORKDIR_PERMISSION_RE.test(key)) return HINTS.start;
  if (/\bdenied\b/.test(key)) return HINTS.denied;
  if (isAuthCodeExpired(key)) return HINTS.authCodeExpired;
  if (/\bexpired\b/.test(key)) return HINTS.expired;
  return '';
}

/** 把枚举或原始报错翻成整句；认不出的原样带出来，不吞。 */
function loginErrorHint(code) {
  const raw = String(code == null ? '' : code).trim();
  if (!raw) return '';
  const byEnum = HINTS[raw.toLowerCase()];
  if (byEnum) return byEnum;
  return friendlyAuthError(raw) || `登录失败：${raw}`;
}

module.exports = { loginErrorHint, friendlyAuthError, isAuthCodeExpired, smartAppControlHint: SMART_APP_CONTROL_HINT, SMART_APP_CONTROL_TEXT_RE };
