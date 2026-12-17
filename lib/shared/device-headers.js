// 2026-12-18：新增 X-Dsh-Child-Rows 能力头（能按父会话单独取子会话的 App 才发）。
// 2026-12-08：新增 X-Dsh-Mirror-Env 能力头（能解镜像信封的 App 才发）。
'use strict';
// 包名 / 构建号 / 渠道也随身份头上报：AI 反馈提交要按真实安装包报身份（2026-11-18）。

/**
 * 手机每次请求顺带上来的身份：设备名、机型、平台、系统版本、App 版本。
 *
 * 这几格以前只在配对那一刻写一次（`dsh-mobile-credentials/lib/credentials.js` 的 `deviceMeta`），
 * 之后谁都不碰，于是三件事一起出现（2026-10-26 用户报的）：App 升级后面板还报配对时的旧版本；
 * 旧会话升级进来的记录没名字，面板只能画「未知设备」；面板把「加密」读成「已是最新」，其实那
 * 只说明这枚凭据带设备密钥。身份该随每次请求更新：手机在鉴权头里带上，宿主鉴权通过时
 * （`lib/impl.js` 的 `onAuthorized`）写回凭据记录。
 *
 * 口径：**缺一个就少写一个**——老版本 App 不带这些头，必须保持记录里原来的值，绝不能把已有的
 * 名字冲成空串（设备会变成「未知设备」）；值是手机自报的，长度交给凭据库的 `truncate`，这里
 * 不重复校验；名字与机型都只用于显示，认一台手机靠 `deviceId`（`X-Dsh-Device`），不是这几格。
 */

/**
 * 手机自报身份用的头名（App 侧在 `app/src/services/viewmodels/authHeaders.ts` 里写）。
 *
 * 新版 App 发机型 / 平台 / 系统版本 / App 版本，外加安装包的包名 / 构建号 / 渠道；名字那一格
 * 留给还带它的老版本。
 */
const DEVICE_NAME_HEADER = 'x-dsh-device-name';
const DEVICE_MODEL_HEADER = 'x-dsh-device-model';
const PLATFORM_HEADER = 'x-dsh-platform';
const OS_VERSION_HEADER = 'x-dsh-os-version';
const APP_VERSION_HEADER = 'x-dsh-app-version';
// 2026-11-18 补的三格：安装包的包名 / 构建号 / 渠道。反馈工具（`lib/mobile/feedback.js`）
// 提交到分发平台时要按真实安装包报，而这三样只有 App 自己知道。
const PACKAGE_ID_HEADER = 'x-dsh-package-id';
const BUILD_NUMBER_HEADER = 'x-dsh-build-number';
const CHANNEL_HEADER = 'x-dsh-channel';
// 2026-12-08：镜像清单信封能力位。App 发 `1` 表示它能用历史密钥解开 sessions/workspaces，
// 老 App 从来不发。只升不降：发过一次就永远记在这台设备的凭据记录里。
const MIRROR_ENV_HEADER = 'x-dsh-mirror-env';
// 2026-12-18：子会话能力位。App 发 `1` 表示「整份清单不必带子会话，我能按父会话单独取」
// （团队看板的成员状态走那一发）。老 App 从来不发 —— 它就继续拿到带子会话的整份清单。
const CHILD_ROWS_HEADER = 'x-dsh-child-rows';

/** 一个头拿成字符串（重复头会是数组，只认第一个）。 */
function headerText(headers, name) {
  const value = headers && headers[name];
  if (typeof value === 'string') return value.trim();
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0].trim();
  return '';
}

/**
 * 这次请求带上来的身份。**没带的格子不出现在返回对象里**（不是空串）——
 * 凭据库那边按「有哪几格就写哪几格」合并，空串会变成「把名字清掉」。
 */
function deviceMetaFromHeaders(req) {
  const headers = req?.headers || {};
  const meta = {};
  const name = headerText(headers, DEVICE_NAME_HEADER);
  if (name) meta.name = name;
  // 机型号只在这个位置补得回来：它跟名字不一样，不随用户改，所以只在**配对之后第一次
  // 请求**时真正写进去 —— 但老记录（这一格出生前配的对）不会有第二次配对，全靠这条头
  // 自愈。缺了就不写，别把已经记下的机型冲成空。
  const model = headerText(headers, DEVICE_MODEL_HEADER);
  if (model) meta.model = model;
  const platform = headerText(headers, PLATFORM_HEADER);
  if (platform) meta.platform = platform;
  const osVersion = headerText(headers, OS_VERSION_HEADER);
  if (osVersion) meta.osVersion = osVersion;
  const appVersion = headerText(headers, APP_VERSION_HEADER);
  if (appVersion) meta.appVersion = appVersion;
  // 安装包三格与版本同一条「缺一个就少写一个」的规矩：老 App 不带，已有的原值不能被冲成空。
  const packageId = headerText(headers, PACKAGE_ID_HEADER);
  if (packageId) meta.packageId = packageId;
  const buildNumber = headerText(headers, BUILD_NUMBER_HEADER);
  if (buildNumber) meta.buildNumber = buildNumber;
  const channel = headerText(headers, CHANNEL_HEADER);
  if (channel) meta.channel = channel;
  // 能力位只认字面量 `1`：老 App 不发，别的值也不猜。
  if (headerText(headers, MIRROR_ENV_HEADER) === '1') meta.mirrorEnv = true;
  if (headerText(headers, CHILD_ROWS_HEADER) === '1') meta.childRows = true;
  return meta;
}

module.exports = {
  APP_VERSION_HEADER,
  BUILD_NUMBER_HEADER,
  CHANNEL_HEADER,
  MIRROR_ENV_HEADER,
  CHILD_ROWS_HEADER,
  DEVICE_MODEL_HEADER,
  DEVICE_NAME_HEADER,
  OS_VERSION_HEADER,
  PACKAGE_ID_HEADER,
  PLATFORM_HEADER,
  deviceMetaFromHeaders,
};
