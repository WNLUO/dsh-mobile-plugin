// 2026-12-29：persistence-timeout 后按有界退避自动重拉助手（像手动关→开），ready 成功退避归零。
// 2026-12-27：契约 §3 启动配置随行下发反向五项（严校验、密钥绝不进日志），ready 补发保留兜底。
// 2026-12-28：反向失败不再把正向 ready 打掉（通用 error 按紧邻的 reverseStatus 判源，并支持 source 标记）。
// 2026-11-30：需求变为不接外部组件老形状——助手事件缺 peerKey 直接丢，密码学材料不齐直接抛错。
// 2026-12-18：唯一例外是「空隧道表」那条 p2pStatus（没有对端可写 peerKey），放行后由会话层收回整张表。
// 2026-12-27：反向 Tailcat 实验通道事件与命令（docs/reverse-tailcat-contract.md §4），助手找不到时走 GitHub Release provision。
// 助手重启读取当前已持久身份与白名单，按 peer 保留 IPC 生命周期；平台表含 Windows ARM64。
'use strict';

/**
 * 手机直连隧道的电脑端助手进程：找得到就拉起、挂了重拉、退出收掉。
 *
 * 这个文件只管「进程」：助手在哪、怎么起、stdout 上那几行事件是什么意思。业务判断（白名单该是
 * 谁、配对窗口什么时候开、状态存到哪）留给调用方——它通过 onEvent 收事件、通过 `persist` 事件
 * 里的 id 回执知道存住了没有；助手自己不留状态，插件永远只有一份真相。
 *
 * 二进制从按平台的 npm 包取（`dsh-mobile-tailcat-<平台>`），装不上就没有这条通道、其余功能不受
 * 影响——不做运行时下载是因为走插件自己的包管理器链路，镜像、完整性校验、断点重试都现成。助手是
 * Go 原生程序（Windows 上是 .exe），只监听回环，隧道里只开一个固定端口。
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { materializeTailcatBinary } = require('./runtime.cjs');
const { findProvisionedBinary, TAILCAT_VERSION } = require('./provision.cjs');
const { STATE: REVERSE_STATE } = require('./reverse.cjs');

/**
 * npm 平台包版本是否已满足本次反向 Tailcat 需要的最低版本（1.1.17）。
 * npm 账号冻结期间平台包停在 1.1.14：它缺反向命令与双 session 桥，必须跳过它改走 GitHub provision，
 * 否则新插件会拉起旧助手、反向开关打开也连不上。
 */
function helperVersionAtLeast(actual, required = TAILCAT_VERSION) {
  const parse = (value) => String(value || '').split(/[.+-]/).slice(0, 3).map((part) => Number.parseInt(part, 10));
  const a = parse(actual);
  const b = parse(required);
  if (a.length < 3 || b.length < 3 || a.some((n) => !Number.isFinite(n)) || b.some((n) => !Number.isFinite(n))) return false;
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
}

/** 助手 IPC 版本，跟 tailcat-host/main.go 的 protoVersion 一起改。 */
const IPC_VERSION = 1;

/** 隧道里那个固定端口，与 tailcat-host/node.go 的 virtualPort 一致。 */
const TUNNEL_PORT = 48941;

/** 配对窗口那个端口，与 pairingPort 一致（手机侧知道它，但只需拨它一次）。 */
const PAIRING_PORT = 48942;

/** 一行 IPC 的上限，与助手的 lineLimit 一致。 */
const MAX_LINE = 64 * 1024;

/** 重启退避：起不来时别把机器打满。 */
const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000, 30_000];

/** 事件里允许出现的键，多一个少一个都当脏数据丢掉（stdout 是私有 IPC）。 */
const REVERSE_EVENT_FIELDS = ['state', 'path', 'relay', 'epoch', 'sessions', 'streams', 'error'];
const EVENT_KEYS = {
  ready: ['address'],
  p2pReady: ['url', 'candidates', 'peerKey'],
  p2pStopped: ['peerKey'],
  p2pStatus: ['running', 'url', 'path', 'active', 'detail', 'candidates', 'peerKey'],
  p2pKeys: ['private', 'public', 'port'],
  reverseReady: REVERSE_EVENT_FIELDS,
  reverseStatus: REVERSE_EVENT_FIELDS,
  reverseStopped: REVERSE_EVENT_FIELDS,
  reverseKeys: ['private', 'public'],
  pairing: ['address', 'port', 'key', 'proof', 'expiresAt'],
  paired: ['address', 'client'],
  pairingClosed: [],
  persist: ['id', 'state', 'allowedClients'],
  error: ['code'],
};

/** 这些事件允许只报白名单字段的子集（停掉时没有会话明细可报），但多一个键仍整条丢。 */
const PARTIAL_EVENTS = new Set(['reverseStopped']);
const REVERSE_STATES = new Set(['stopped', 'starting', 'connected', 'retrying', 'error']);
const REVERSE_PATHS = new Set(['unknown', 'direct', 'relay']);

const ADDRESS = /^tc[\x21-\x7e]{0,4095}$/;
const PRIVATE_KEY = /^privkey:[0-9a-f]{64}$/;
const CLIENT_KEY = /^nodekey:[0-9a-f]{64}$/;
const PROOF = /^[A-Za-z0-9_-]{43}$/;

function cleanCode(raw) {
  return String(raw == null ? '' : raw).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 512);
}

/**
 * 契约 §3 的启动配置反向五项（`tailcat-host/main.go:64-75`）：与 `reverseStart` 同口径严校验。
 *
 * 取值来自 reverse.cjs 写进 0600 relay.json 的持久状态（也兼容只含非秘密字段的 status()：
 * 那种安全投影缺私钥，按严校验只回 disabled，绝不下发半截配置）。材料齐才下发完整五项，
 * 否则只回 `reverseEnabled:false`——绝不把私钥写进日志、错误或诊断。
 * `ready` 补发仍保留，作为助手换代/重启时按持久状态重发的兜底。
 */
function reverseStartupConfig(status) {
  const enabled = status && status[REVERSE_STATE.enabled] === true;
  if (!enabled) return { reverseEnabled: false };
  const pick = (key, alias) => {
    const raw = status && status[key] !== undefined ? status[key] : status && status[alias];
    return typeof raw === 'string' ? raw.trim() : '';
  };
  const address = pick(REVERSE_STATE.serverAddress, 'address');
  const privateKey = pick(REVERSE_STATE.clientKey, 'clientKey');
  const epoch = pick(REVERSE_STATE.epoch, 'epoch');
  if (!ADDRESS.test(address) || !PRIVATE_KEY.test(privateKey) || !epoch || epoch.length > 128) {
    return { reverseEnabled: false };
  }
  return {
    reverseEnabled: true,
    reverseAddress: address,
    reverseClientKey: privateKey,
    reverseRemotePort: TUNNEL_PORT,
    reverseEpoch: epoch,
  };
}

/** 反向事件的字段严校验：状态/路径必须是契约里的枚举，计数必须是非负整数，错误串去掉控制字符。 */
function normalizeReverseEvent(value) {
  for (const field of REVERSE_EVENT_FIELDS) {
    if (!(field in value)) continue;
    if (field === 'sessions' || field === 'streams') {
      if (!Number.isSafeInteger(value[field]) || value[field] < 0) return false;
    } else if (typeof value[field] !== 'string' || value[field].length > 4096) {
      return false;
    }
  }
  if ('state' in value && !REVERSE_STATES.has(value.state)) return false;
  if ('path' in value && !REVERSE_PATHS.has(value.path)) return false;
  if (typeof value.error === 'string') value.error = cleanCode(value.error);
  return true;
}

/** 这台机器对应哪个平台包（与 tools/build-tailcat-helper.mjs 的 id 一致）。 */
function platformId(platform = process.platform, arch = process.arch) {
  const os = platform === 'win32' ? 'win32' : platform;
  const cpu = arch === 'x64' ? 'x64' : arch === 'arm64' ? 'arm64' : arch;
  const id = `${os}-${cpu}`;
  return ['darwin-arm64', 'darwin-x64', 'linux-x64', 'linux-arm64', 'win32-x64', 'win32-arm64'].includes(id) ? id : undefined;
}

/** 平台包里的助手文件名：Windows（x64 与 ARM64）都带 `.exe`。 */
function binaryName(platform) {
  return String(platform).startsWith('win32-') ? 'dsh-tailcat-host.exe' : 'dsh-tailcat-host';
}

/** 平台包版本：决定运行时副本放哪个目录；读不到就返回 undefined（不复制，回落包内二进制）。 */
function platformPackageVersion(manifestPath) {
  try {
    const value = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    return typeof value?.version === 'string' && value.version.trim() ? value.version.trim() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 找助手二进制：先按平台包解析（npm 装出来的正常形态），找不到就回 null——
 * 调用方据此把这条通道标成「不可用」，不要抛错、不要影响插件启动。
 *
 * Windows 上解析到包内那份之后，会先复制到 `$DSH_HOME/tailcat/<platform>-<version>/` 再从副本
 * 拉起：pnpm 换包是「写 tmp 再 rename」，而运行中的映像留在包目录里时 Windows 不允许 rename，
 * 于是桌面端开着时任何插件安装都会 EPERM（详见 `runtime.cjs` 顶部）。复制失败仍回落包内二进制。
 */
function resolveBinary(options = {}) {
  const platform = options.platformId || platformId(options.platform, options.arch);
  if (!platform) return null;
  const name = binaryName(platform);
  const pkg = `dsh-mobile-tailcat-${platform}`;

  // 1. 平台包（可选依赖装出来的那份）。npm / pnpm 把可选依赖装在「插件自己这份 node_modules」里，
  //    所以先按本模块自身所在位置解析（从本文件往上找，嵌套与 hoisted 布局都命中）——运行时的工作
  //    目录（宿主可能是别处）跟安装目录不是一回事，只按工作目录找会在真实部署里找不到；再退回调用方
  //    指定路径 / 当前工作目录（老行为，部署方把包放在工作目录时仍可用）。
  for (const paths of [undefined, options.paths || [process.cwd()]]) {
    try {
      const manifest = require.resolve(`${pkg}/package.json`, paths ? { paths } : undefined);
      const candidate = path.join(path.dirname(manifest), name);
      if (!fs.existsSync(candidate)) continue;
      if (!helperVersionAtLeast(platformPackageVersion(manifest))) continue;
      const external = process.platform === 'win32'
        ? materializeTailcatBinary({
          candidate,
          platform,
          version: platformPackageVersion(manifest),
          name,
          home: options.home,
          log: options.log,
        })
        : null;
      return external || candidate;
    } catch {
      /* 这一路没有：试下一路 */
    }
  }

  // 2. 指定的路径（开发机、或者部署方自己放好的那一份）。
  const override = process.env.DSHM_TAILCAT_HELPER;
  if (typeof override === 'string' && override && fs.existsSync(override)) return override;

  // 3. 本仓交叉编译的产物（开发与自测用）。
  const dev = path.join(__dirname, '..', '..', '..', 'build', 'tailcat-runtime', platform, name);
  if (fs.existsSync(dev)) return dev;

  // 4. GitHub Release 资产（版本 pin + sha256 + 镜像回退，原子落到运行时目录）。
  //    同步只看已校验的缓存；没有就后台拉一次，下一次入口重探时自然拿到。
  return findProvisionedBinary({ ...options, platformId: platform, name, log: options.log });
}

/**
 * spawn 失败在 Windows 上多是异步 error 事件（智能应用控制 / AppLocker / Defender 拦 CreateProcess），
 * 说成人话交给面板，别让总开关停在「正在启动」却没有任何报错。
 */
function describeSpawnFailure(err, binary) {
  const code = err && err.code ? String(err.code) : '';
  const raw = err && err.message ? err.message : String(err || '未知错误');
  const where = binary ? `（${binary}）` : '';
  if (code === 'UNKNOWN') return `系统拒绝运行助手${where}：多半被系统安全策略拦截（智能应用控制 / AppLocker / Defender），请把它加入信任名单`;
  if (code === 'ENOEXEC') return `助手${where} 与本机架构不符，请重新获取与本机匹配的版本`;
  if (code === 'EFTYPE') return `助手${where} 与本机系统版本或架构不符（例如 Win10 及以上才能运行），请换用与本机匹配的版本`;
  if (code === 'EACCES' || code === 'EPERM') return `系统不允许运行助手${where}：权限被拒，可能被系统安全策略拦截`;
  if (code === 'ENOENT') return `找不到助手可执行文件${where}`;
  return `启动助手失败：${raw}`;
}

/** 进程到底起没起来：没有 pid 或收到过 spawn error，都说明可执行文件没能跑起来。 */
function spawnFailed(child) {
  return !child || child.pid === undefined || child.pid === null || Boolean(child.spawnError);
}

/**
 * 拉起一个助手进程。
 *
 * options:
 *   localPort        插件本机 HTTP 端口（隧道里唯一的去处）
 *   name             这台电脑的名字（手机配对时显示）
 *   state            上次存下来的身份（字符串）或 null
 *   allowedClients   已经配过对的手机公钥
 *   instanceId       进程代次（换代/重启会变，密钥不变）；随启动配置下发，助手据此知道是哪一代
 *   onEvent(event)   事件回调，event 已去掉 event 字段之外的脏数据
 *   resolve          覆盖二进制查找（测试用）
 */
function createTailcatHost(options) {
  const binary = (options.resolve || resolveBinary)(options);
  let child;
  let buffer = '';
  let closed = false;
  let restarts = 0;
  let backoffIndex = 0;
  let restartTimer;
  let ready = false;
  let address = '';
  let lastError = '';
  /** 正向节点自己有没有报过错；反向失败不碰它。只有它没出错，反向恢复才能把 ready 拨回来。 */
  let forwardError = false;
  /** 最近一次反向状态事件：助手先发 reverseStatus 再发通用 error，靠它把这声 error 认成反向的。 */
  let lastReverse = { at: 0, code: '' };
  let currentState = options.state === undefined ? null : options.state;
  let currentAllowed = Array.isArray(options.allowedClients) ? [...options.allowedClients] : [];
  /** 这一进程的代次（实例 ID）：只作启动配置与状态回报，换代就重建整个助手对象。 */
  const instanceId = options.instanceId === undefined || options.instanceId === null
    ? ''
    : String(options.instanceId);
  const pendingPersists = new Map();
  const launchProcess = options.spawn || spawn;

  const status = () => ({
    available: Boolean(binary),
    running: !spawnFailed(child),
    ready,
    address,
    restarts,
    instanceId,
    error: lastError,
  });

  function write(value) {
    if (!child || !child.stdin || !child.stdin.writable) return;
    child.stdin.write(`${JSON.stringify(value)}\n`);
  }

  function handleLine(line) {
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      return; // 脏行直接丢，从不回显
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const kind = value.event;
    if (typeof kind !== 'string' || !EVENT_KEYS[kind]) return;
    const keys = Object.keys(value);
    const fields = EVENT_KEYS[kind];
    // 空表那条 p2pStatus 没有 peerKey（老一代的助手更是只报 running:false）：一条隧道都没有时
    // 没有对端公钥可写。它是插件收回上一代那张表的唯一入口（助手崩溃重拉之后表就是空的），
    // 所以按它真实的形状收，别当脏数据整条丢掉；别的 p2pStatus 仍按七格严判。
    const emptyTable = kind === 'p2pStatus' && value.running === false;
    if (!emptyTable && !PARTIAL_EVENTS.has(kind) && fields.some(field => !(field in value))) return;
    // error 的 source 是可选来源标记（新助手 / 插件自己合成），老助手不发也必须收。
    const extra = keys.filter(key => key !== 'event' && !fields.includes(key) && !(kind === 'error' && key === 'source'));
    if (extra.length > 0) return;
    // 需求变为不接外部组件老形状：peerKey 现在是必填标识，缺了就丢，不猜是哪台手机。
    // 唯一的例外就是上面那条空表状态 —— 它没有对端可写。
    if (!emptyTable && (kind === 'p2pReady' || kind === 'p2pStatus' || kind === 'p2pStopped')
      && (typeof value.peerKey !== 'string' || !value.peerKey.trim())) return;
    if (kind.startsWith('reverse')) {
      if (kind === 'reverseKeys') {
        if (!PRIVATE_KEY.test(String(value.private)) || !CLIENT_KEY.test(String(value.public))) return;
      } else if (!normalizeReverseEvent(value)) {
        return;
      }
    }

    if (kind === 'ready' && typeof value.address === 'string' && (value.address === '' || ADDRESS.test(value.address))) {
      ready = true;
      address = value.address;
      backoffIndex = 0;
      forwardError = false;
    } else if (kind === 'pairing') {
      if (!ADDRESS.test(String(value.address)) || value.port !== PAIRING_PORT) return;
      if (!PRIVATE_KEY.test(String(value.key)) || !PROOF.test(String(value.proof))) return;
      if (!Number.isSafeInteger(value.expiresAt)) return;
    } else if (kind === 'paired') {
      if (!CLIENT_KEY.test(String(value.client)) || !ADDRESS.test(String(value.address))) return;
      address = value.address;
    } else if (kind === 'persist') {
      if (typeof value.id !== 'string' || value.id.length > 32) return;
      if (!Array.isArray(value.allowedClients)) return;
      pendingPersists.set(value.id, { state: value.state, allowed: [...value.allowedClients] });
    } else if (kind === 'reverseStatus' || kind === 'reverseReady' || kind === 'reverseStopped') {
      if (kind === 'reverseStatus') {
        lastReverse = { at: Date.now(), code: typeof value.error === 'string' ? value.error : '' };
      } else if (kind === 'reverseReady') {
        lastReverse = { at: Date.now(), code: '' };
      }
      // 反向恢复不代表正向节点好：只有正向自己没报过错、且节点在跑、地址还在时，才把
      // ready 拨回来并清掉上一次反向失败留下的错误。否则正向会一直停在 ready=false。
      if (!forwardError && !spawnFailed(child) && address) {
        ready = true;
        lastError = '';
      }
    } else if (kind === 'error') {
      if (typeof value.code !== 'string') return;
      // 助手的失败原因可能是底层网络 / 证书报错这类长串（例如取 DERP 地图时 x509 证书校验失败，
      // 见 A3-86 的坑）。早先按「超过 64 字就丢」直接吞掉，界面于是永远停在「正在启动」、
      // 看不到真正原因。这里只去掉控制字符、截断到上限，然后如实交给上层展示。
      value.code = value.code.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 512) || 'error';
      // 反向失败与正向失败共用同一个通用 error 事件：给助手新版本加 source 之前，按
      // 「紧邻的 reverseStatus 同码」认源；认出来的只记反向，不把正向 ready 打掉。
      const reverse = value.source === 'reverse'
        || (lastReverse.at > 0 && Date.now() - lastReverse.at < 1000 && lastReverse.code !== '' && lastReverse.code === value.code);
      if (reverse) {
        value.source = 'reverse';
        lastReverse = { at: Date.now(), code: value.code };
        // 反向失败已有前一条 reverseStatus 报给反向那半；不再把这条通用 error 转给会话层，
        // 否则会话会把正向的 lastError 也写成这条失败。
        return;
      } else {
        forwardError = true;
        ready = false;
        // 2026-12-29：助手等持久化回执超时会报这条错误，正向节点没有地址且错误本身不会自愈，
        // 停在 ready=false 就成了假活、只能手动关→开。这里照手动开关那条路：安排一次有界退避
        // 重拉并结束当前 child（退出回调见已有重拉定时器就不再重复计数），ready 成功后退避归零。
        if (value.code === 'persistence-timeout') {
          scheduleRestart();
          if (child) child.kill();
        }
      }
    }
    options.onEvent({ ...value });
  }

  function scheduleRestart() {
    if (closed || restartTimer) return;
    const delay = BACKOFF_MS[Math.min(backoffIndex, BACKOFF_MS.length - 1)];
    backoffIndex += 1;
    restarts += 1;
    restartTimer = setTimeout(() => {
      restartTimer = undefined;
      launch();
    }, delay);
    restartTimer.unref?.();
  }

  function launch() {
    if (closed || !binary) return;
    let proc;
    try {
      proc = launchProcess(binary, [], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    } catch {
      scheduleRestart();
      return;
    }
    child = proc;
    buffer = '';
    ready = false;
    forwardError = false;
    lastReverse = { at: 0, code: '' };
    lastError = '';
    proc.on('error', (err) => {
      if (child !== proc) return;
      lastError = describeSpawnFailure(err, binary);
      // spawn 失败时 child 还挂着失败句柄，不清掉 start() 的 if(child) return 会永久卡死。
      proc.spawnError = err;
      child = undefined;
      ready = false;
      address = '';
      if (!closed) scheduleRestart();
    });
    proc.stdin?.on('error', () => {});
    proc.stdout?.setEncoding('utf8');
    proc.stdout?.on('data', chunk => {
      if (child !== proc) return;
      buffer += chunk;
      for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        handleLine(line);
      }
      if (buffer.length > MAX_LINE) proc.kill();
    });
    proc.on('exit', () => {
      if (child !== proc) return;
      child = undefined;
      ready = false;
      address = '';
      if (typeof options.onExit === 'function') {
        try { options.onExit(); } catch { /* 回调异常不影响重拉 */ }
      }
      if (!closed) scheduleRestart();
    });
    pendingPersists.clear();
    // 外壳跨实现代存活：每次拉起都以插件当前存储为准。
    const latest = typeof options.readState === 'function' ? options.readState() : null;
    if (latest) {
      currentState = latest.identity === undefined ? currentState : latest.identity;
      if (Array.isArray(latest.allowed)) currentAllowed = [...latest.allowed];
    }
    const reverse = typeof options.reverseStatus === 'function'
      ? reverseStartupConfig(options.reverseStatus())
      : reverseStartupConfig(latest);
    write({
      version: IPC_VERSION,
      localPort: options.localPort,
      name: String(options.name || os.hostname()).slice(0, 64),
      state: currentState,
      allowedClients: currentAllowed,
      instanceId,
      ...reverse,
    });
  }

  return {
    status,
    start() {
      if (closed || child) return;
      launch();
    },
    /** 开一个配对窗口（助手自己管两分钟过期）。 */
    pair(ttlSeconds) {
      write({ command: 'pair', ttl: ttlSeconds });
    },
    cancelPairing() {
      write({ command: 'cancelPairing' });
    },
    /** 换白名单（吊销手机就走这条）。 */
    setAllowed(allowedClients) {
      currentAllowed = Array.isArray(allowedClients) ? [...allowedClients] : [];
      write({ command: 'setAllowed', allowedClients: currentAllowed });
    },
    /** 只有存储确认成功的身份可用于下一次拉起。 */
    ack(id, ok) {
      const pending = pendingPersists.get(id);
      pendingPersists.delete(id);
      if (ok && pending) {
        if (typeof pending.state === 'string' && pending.state) currentState = pending.state;
        currentAllowed = pending.allowed;
      }
      write({ command: 'ack', id, ok: Boolean(ok) });
    },
    /**
     * 拉起电脑侧的点对点隧道（P2P）。
     *
     * 与 `pair()` 那类「开会合窗口」不同：这条不需要窗口、也不要临时钥匙 —— 电脑的公钥
     * 与手机的公钥在配对时就换过了，之后每次起来都用同一对。所以它只有「起来 / 停下 / 问现状」
     * 三个动作。
     */
    startP2P(options) {
      // 密码学桥缺私钥 / 对端公钥必须抛错，不能写空串给助手装作拉起了隧道。
      const privateKey = typeof options.privateKey === 'string' ? options.privateKey.trim() : '';
      const peerKey = typeof options.peerKey === 'string' ? options.peerKey.trim() : '';
      if (!privateKey || !peerKey) throw new Error('P2P 公钥或私钥缺失，拒绝拉起隧道');
      const list = (value) => (Array.isArray(value) ? value.filter(item => typeof item === 'string') : []);
      write({
        command: 'p2pStart',
        p2pPrivateKey: privateKey,
        p2pPeerKey: peerKey,
        p2pPeerLocal: list(options.peerLocal),
        p2pPeerPublic: list(options.peerPublic),
        p2pListenPort: Number(options.listenPort) || 0,
        p2pTargetPort: Number(options.targetPort) || 0,
      });
    },
    stopP2P(peerKey) {
      const key = typeof peerKey === 'string' ? peerKey.trim() : '';
      if (!key) throw new Error('停止 P2P 缺少对端公钥，拒绝猜落点');
      write({ command: 'p2pStop', p2pPeerKey: key });
    },
    statusP2P() {
      write({ command: 'p2pStatus' });
    },
    /** 反向 Tailcat：设备主动拨手机 Server，落点固定为本机 ingress 端口。 */
    startReverse({ address, privateKey, epoch, remotePort } = {}) {
      const addr = typeof address === 'string' ? address.trim() : '';
      const key = typeof privateKey === 'string' ? privateKey.trim() : '';
      const gen = epoch === undefined || epoch === null ? '' : String(epoch).trim();
      if (!ADDRESS.test(addr) || !PRIVATE_KEY.test(key) || !gen || gen.length > 128) {
        throw new Error('反向隧道地址、私钥或代次缺失，拒绝拉起');
      }
      const port = Number(remotePort) || TUNNEL_PORT;
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('反向隧道端口无效');
      write({
        command: 'reverseStart',
        reverseAddress: addr,
        reverseClientKey: key,
        reverseEpoch: gen,
        reverseRemotePort: port,
      });
    },
    stopReverse() {
      write({ command: 'reverseStop' });
    },
    statusReverse() {
      write({ command: 'reverseStatus' });
    },
    newKeysReverse() {
      write({ command: 'reverseKeys' });
    },
    /** 生成一对新密钥（助手负责算，它才懂 WireGuard 的密钥格式）。 */
    newKeysP2P() {
      write({ command: 'p2pKeys' });
    },
    /** 测试缝：原样写一条命令。 */
    writeCommand(value) {
      write(value);
    },
    async close() {
      if (closed) return;
      closed = true;
      if (restartTimer) clearTimeout(restartTimer);
      restartTimer = undefined;
      // 换代/关闭都要收净在途回执，别让 persist 的等待者挂在已死的进程上。
      pendingPersists.clear();
      const proc = child;
      child = undefined;
      if (!proc || proc.exitCode !== null) return;
      // 收起 stdin 就是助手的停止信号；它无视才强杀。
      await new Promise(done => {
        const timer = setTimeout(() => {
          proc.kill();
          done();
        }, 3_000);
        timer.unref?.();
        proc.once('exit', () => {
          clearTimeout(timer);
          done();
        });
        proc.stdin?.end();
      });
    },
  };
}

module.exports = {
  IPC_VERSION,
  TUNNEL_PORT,
  PAIRING_PORT,
  platformId,
  binaryName,
  helperVersionAtLeast,
  resolveBinary,
  reverseStartupConfig,
  createTailcatHost,
};
