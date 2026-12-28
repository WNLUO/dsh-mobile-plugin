// 2026-12-28：已下线的旧推送入口读盘退役之外，运行期也不再认它作目标或凭据来源。
// 2026-12-27：新增 pushConfiguredOf —— 「到底配没配推送」的单一判据，供通知出口在没配时整条链路不碰。
// 2026-12-26：新增——独立推送服务（dsh-push）的目标解析与凭据自举：配了就用它，没配退回总控。
'use strict';

/**
 * 一个出口，两条来源，外加一件「用户什么都不用配」的事。
 *
 * 推送曾经只能走总控（`dsh-directory`），而总控是「地址目录 + 推送」挤在一台机器里的东西。
 * 现在推送拆成了独立服务（`dsh-push`，Cloudflare Worker），宿主这一侧要回答三个问题：
 *
 *   1. 这条通知发到哪儿？—— {@link pushSendTargetOf}：显式配了 `pushUrl` 就打推送服务，
 *      显式配了 `controlUrl` 就退回总控，两个都没配就用内置的默认入口（见第 3 条）。
 *   2. 手机该往哪儿登记令牌？—— {@link pushSnapshotOf}：随配对回包 / 心跳下发的 `push` 两格
 *      （入口 + 登记令牌）。App 收到它就换成独立服务登记，收不到仍按 `control` 那套走。
 *   3. 第一次跑，那两把 key 从哪来？—— {@link ensurePushCredentials}：**宿主自己换。**
 *      拿本机的实例号与一枚自己生成的秘密去 `/v1/instances/register` 换一对 key，换回来塞进
 *      `relay.json`。用户从头到尾什么都不用填 —— 这是「发版之后就能用」的前提。
 *
 * 取舍说明：
 *   · 显式配置优先于内置默认。自己搭了总控的人（`controlUrl` 非空）不该被内置入口顶掉。
 *   · 配了一半不退回总控：配了 `pushUrl` 却没给 sendKey 时回 `null`（这一帧进落盘发件箱），
 *     悄悄走老路会让通知从一条用户不知道的通道发出去，比不发更难查。
 *   · 秘密只在本机：实例号只有 8 位十六进制，猜得出来。只凭实例号发 key 的话别人可以抢注，
 *     之后你手机登记上去、通知就归他发。秘密是这条自助路径唯一的身份证明。
 *
 * 三格配置都只在本机 `relay.json` 里写，手机配置口不开放（与 `controlUrl` 同口径）。环境变量
 * `DSH_PUSH_URL` / `DSH_PUSH_SEND_KEY` / `DSH_PUSH_REGISTER_KEY` 可临时覆盖，排障时不必改文件。
 */

const crypto = require('node:crypto');
const { controlBaseUrlOf, controlPushTargetOf } = require('../relay/control-token.js');
const { isRetiredPushUrl } = require('./push-retired.cjs');

/**
 * 内置的默认推送入口。**2026-12-27 起默认为空 —— 推送默认关闭。**
 *
 * 原先是 `https://aihub-app-push.uxu.me`（零配置自举靠它）。那次上线后的当天，公网扫描按
 * 常见路径打了 800 多万次、把 D1 打挂、吃掉了当月 83% 的 Workers 额度，服务被迫下线。
 * 地址写在发布的 npm 包里，藏不住 —— 只要默认指向一个公开可写的端点，被刷就是常态。
 *
 * 现在：**不配就完全不碰推送** —— 不取凭据、不发通知、一个请求都不发。
 * 想用的人自己三条路（都只在本机，手机配置口不开放）：
 *   · `relay.json` 的 `pushUrl`（+ `pushSendKey` / `pushRegisterKey`），
 *   · 或环境变量 `DSH_PUSH_URL` / `DSH_PUSH_SEND_KEY` / `DSH_PUSH_REGISTER_KEY`，
 *   · 或退回总控那条老路（`controlUrl`）。
 *
 * 恢复默认入口之前，先想清楚「怎么不让它被扫」——见 dsh-push/README.md 顶部那段。
 */
const DEFAULT_PUSH_URL = '';

/** 自举端点。与 `/push/token` 同一台服务，同一套前缀。 */
const REGISTER_PATH = '/v1/instances/register';

/**
 * 服务存在的前缀。三处必须一致：
 *   · 本文件
 *   · `dsh-push/wrangler.toml` 的 `PUSH_PATH_PREFIX`
 *   · `app/src/services/push-token.ts` 的 `PUSH_PATH_PREFIX`
 *
 * 它不是安全边界（地址写在发布的 npm 包里，有心人扒得到），作用是把「按常见路径乱扫」的
 * 那一大批挡在外面：边缘 WAF 只放行这个前缀，其余连 Worker 都碰不到，一分请求都不计。
 * 改它等于换端点 —— 三端必须同时发版。
 */
const PUSH_PATH_PREFIX = '/p/2eca4a79c023be23b50de52ebd01dcfc';

/** 把前缀拼到服务入口后面。空入口原样返回，别拼出一个只有前缀的假地址。 */
function withPrefix(url) {
  const base = typeof url === 'string' ? url.replace(/\/+$/, '') : '';
  return base ? `${base}${PUSH_PATH_PREFIX}` : '';
}

/** 一次自举请求的期限：入口不可达时别让 TCP 自己耗上几十秒，下一档重试等着呢。 */
const BOOTSTRAP_TIMEOUT_MS = 10_000;
/** 自举失败后的重试间隔：刚开机没网、服务打了个嗝都值得再试，配错（409）直接停。 */
const BOOTSTRAP_RETRY_MS = 30_000;
/** 重试上限。到点还在失败就等下一次进程启动 —— 发件箱仍会把这一天的通知留着重放。 */
const BOOTSTRAP_MAX_ATTEMPTS = 20;

function trimmed(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** 可用的推送入口：末尾斜杠一律去掉；解析不出或已下线的主机当没配。 */
function pushUrlOrEmpty(raw) {
  const value = trimmed(raw);
  if (!value || isRetiredPushUrl(value)) return '';
  try {
    return new URL(value).hostname ? value.replace(/\/+$/, '') : '';
  } catch {
    return '';
  }
}

/**
 * 显式配置的推送服务入口：环境变量优先，其次 `relay.json` 的 `pushUrl`；空串 = 没显式配。
 *
 * 已下线的内置入口即使还留在旧配置或环境变量里也不再算数：它不会再解析成功，
 * 继续把它当目标只会让每条通知都去打一个不存在的域名。
 */
function pushBaseUrlOf(state) {
  return pushUrlOrEmpty(process.env.DSH_PUSH_URL || (state && state.pushUrl));
}

/** 两把 key 现读：配置改了不必重建任何客户端。环境变量优先。 */
function pushKeysOf(state) {
  // 旧版自动固化的已下线入口连凭据一起作废；读盘迁移之外再兜一道，任何调用方都拿不到这组旧 key。
  const persisted = state && !isRetiredPushUrl(state.pushUrl) ? state : {};
  return {
    sendKey: trimmed(process.env.DSH_PUSH_SEND_KEY || persisted.pushSendKey),
    registerKey: trimmed(process.env.DSH_PUSH_REGISTER_KEY || persisted.pushRegisterKey),
    secret: trimmed(persisted.pushSecret),
  };
}

/** 自己搭了总控的人：显式给了 `controlUrl`（或环境变量），那条路优先。 */
function controlConfiguredOf(state) {
  return Boolean(trimmed(controlBaseUrlOf(state)));
}

/**
 * 这一台此刻该用的推送入口。
 *
 * 显式配的推送入口 > （没配总控时）内置默认入口 > 空（自建总控，走老路）。
 */
function effectivePushUrlOf(state) {
  const explicit = pushBaseUrlOf(state);
  if (explicit) return explicit;
  if (controlConfiguredOf(state)) return '';
  const builtin = trimmed(process.env.DSH_PUSH_DEFAULT_URL) || DEFAULT_PUSH_URL;
  return pushUrlOrEmpty(builtin);
}

/**
 * 这台机器到底配没配推送。
 *
 * 「没配」与「配了但令牌还没到」必须分开：前者是用户的选择（`DEFAULT_PUSH_URL` 清空之后
 * 的默认态），通知出口一处都不该碰它 —— 不读历史、不发请求、不写落盘发件箱，也不留日志；
 * 后者是配置本身就在、只是暂时发不出去，那一帧要进发件箱等目标就绪后补发。
 *
 * 判据放宽到「任一项有值」而不是「能不能发」：只填了 `pushRegisterKey` / `pushSecret`
 * 的机器也是**打算用推送**的（自举换 sendKey 是另一条异步路），那时把它当没配，会把
 * 自举完成之前的通知静默丢掉。
 */
function pushConfiguredOf(state) {
  const { sendKey, registerKey, secret } = pushKeysOf(state);
  return Boolean(pushBaseUrlOf(state) || sendKey || registerKey || secret || controlConfiguredOf(state));
}

/**
 * 打 `POST /push/send` 的目标。
 *
 * 形状与总控那条**逐字一致**（`{baseUrl, token, instanceId}`），所以 `push-notify.js` 一行都
 * 不用改 —— 它只知道「有个 baseUrl + 一枚 bearer + 实例号」。
 *
 * 回 `null` 的含义与以前一样：这条发不出去，帧进落盘发件箱等下一次。
 */
function pushSendTargetOf(state, { controlTargetOf = controlPushTargetOf } = {}) {
  const instanceId = trimmed(state && state.instanceId);
  const baseUrl = effectivePushUrlOf(state);
  const { sendKey } = pushKeysOf(state);
  if (baseUrl && sendKey && instanceId) {
    return { baseUrl: withPrefix(baseUrl), token: sendKey, instanceId, via: 'push' };
  }
  // 显式配了推送服务却少了 sendKey：配置写了一半，不偷偷退回总控。
  if (pushBaseUrlOf(state)) return null;
  if (controlConfiguredOf(state)) {
    const control = controlTargetOf(state);
    return control ? { ...control, via: 'control' } : null;
  }
  return null;
}

/**
 * 随配对回包 / 心跳下发的 `push` 两格：`{url, registerKey}`。
 *
 * 缺入口或缺登记令牌就整格不发 —— App 读到空值保持原样，不会拿中转凭据硬凑一个登记。
 * 手机配置口不开放这两格，它们只由宿主决定。
 */
function pushSnapshotOf(state) {
  const url = effectivePushUrlOf(state);
  const { registerKey } = pushKeysOf(state);
  if (!url || !registerKey) return null;
  // 下发给手机的是**已经带前缀**的入口：手机那边只管往后接 `/push/token`。
  return { url: withPrefix(url), registerKey };
}

/** 自己生成一枚认领秘密：32 字节随机，base64url（只在换凭据时离开这台机器）。 */
function newSecret() {
  return crypto.randomBytes(32)
    .toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * 保证这台机器有一对可用的推送凭据。**用户不需要知道这件事存在。**
 *
 * 返回：
 *   · `ready` —— 已经有 sendKey，什么都不做；
 *   · `registered` —— 刚换到一对新的，已经写回 state（调用方负责落盘）；
 *   · `disabled` —— 这台机器走总控 / 没有可用入口，不需要凭据；
 *   · `taken` —— 同一实例号被别人占着（秘密对不上）。重试没用，交给日志；
 *   · `failed-<status>` / `error` —— 网络或服务端临时问题，调用方可以重试。
 *
 * 服务端语义：同一个秘密再来一次 = 同一个主人，换一对新 key 回给他 —— 所以这条路径同时也是
 * 「`relay.json` 里凭据丢了」的恢复方式。
 */
async function ensurePushCredentials(options = {}) {
  const state = options.state || {};
  const url = effectivePushUrlOf(state);
  if (!url) return 'disabled';
  const instanceId = trimmed(state.instanceId);
  if (!instanceId) return 'disabled';
  const { sendKey, secret: savedSecret } = pushKeysOf(state);
  if (sendKey) return 'ready';

  const secret = savedSecret || newSecret();
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  // 国内容器里这个入口可能根本不可达：给个期限，别让连接自己耗着（重试是有节奏的，卡住就没节奏了）。
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BOOTSTRAP_TIMEOUT_MS);
  timer.unref?.();
  let response;
  try {
    response = await fetchImpl(`${withPrefix(url)}${REGISTER_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ instanceId, secret }),
      signal: controller.signal,
    });
  } catch {
    return 'error';
  } finally {
    clearTimeout(timer);
  }
  if (response.status === 409) return 'taken';
  if (!response.ok) return `failed-${response.status}`;
  let body;
  try {
    body = await response.json();
  } catch {
    return 'failed-body';
  }
  const registerKey = trimmed(body && body.registerKey);
  const newSendKey = trimmed(body && body.sendKey);
  if (!registerKey || !newSendKey) return 'failed-body';

  // 地址也固化下来：服务搬家后已经跑过的实例不跟着漂（旧凭据在新家本来也无效）。
  state.pushUrl = url;
  state.pushSecret = secret;
  state.pushRegisterKey = registerKey;
  state.pushSendKey = newSendKey;
  if (typeof options.save === 'function') {
    try {
      options.save();
    } catch { /* 落盘失败不影响本次运行：下一次启动会再换一次 */ }
  }
  return 'registered';
}

/**
 * 启动时把凭据准备好，失败按固定间隔重试若干次。
 *
 * 为什么要重试而不是「失败就算了」：第一次装上插件的人很可能正断着网，而「有没有推送」是
 * 用户唯一会注意到的东西。走到 `taken`（配置级错误）就停 —— 那个重试一万次也一样。
 *
 * 返回停止函数，装配层挂在 `ctx.effect` 上。
 */
function startPushBootstrap(options = {}) {
  const schedule = typeof options.schedule === 'function'
    ? options.schedule
    : (fn, ms) => {
      const timer = setTimeout(fn, ms);
      timer.unref?.();
      return timer;
    };
  const cancel = typeof options.cancel === 'function' ? options.cancel : (timer) => clearTimeout(timer);
  const warn = typeof options.warn === 'function' ? options.warn : () => {};
  let stopped = false;
  let attempts = 0;
  let timer = null;

  const run = async () => {
    if (stopped) return;
    const outcome = await ensurePushCredentials(options).catch(() => 'error');
    if (stopped) return;
    if (outcome === 'ready' || outcome === 'registered') return;
    if (outcome === 'disabled' || outcome === 'taken') {
      if (outcome === 'taken') warn('推送凭据自举失败：这个实例号已被占用（秘密对不上）');
      return;
    }
    attempts += 1;
    if (attempts >= BOOTSTRAP_MAX_ATTEMPTS) return;
    timer = schedule(() => { void run(); }, BOOTSTRAP_RETRY_MS);
  };
  void run();

  return () => {
    stopped = true;
    if (timer !== null) cancel(timer);
    timer = null;
  };
}

/**
 * 装配层的挂载口：把「启动时自举 + 停用时收摊」收在这里，`lib/impl.js` 只多一行。
 *
 * 与 `mountTailcat` 那些同一个形状（拿 `mount` 自己挂），为的是别把实现搬回装配层 —— 那里
 * 有一道代码行数预算守着。
 */
function mountPushBootstrap({ mount, ctx, name, state, saveState }) {
  if (typeof mount !== 'function') return null;
  return mount('推送凭据自举', () => ctx.effect(
    () => startPushBootstrap({
      state,
      save: () => saveState(state),
      warn: (message) => console.warn(`[dsh-mobile-plugin] ${message}`),
    }),
    `${name}: push bootstrap`,
  ));
}

module.exports = {
  DEFAULT_PUSH_URL,
  PUSH_PATH_PREFIX,
  pushBaseUrlOf,
  pushKeysOf,
  effectivePushUrlOf,
  pushConfiguredOf,
  pushSendTargetOf,
  pushSnapshotOf,
  ensurePushCredentials,
  startPushBootstrap,
  mountPushBootstrap,
};
