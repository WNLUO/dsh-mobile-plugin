// 2026-12-12：同密钥换代带进程代次实例 ID；代次变化重置该客户端旧 UDP 直连信任，先回落中继，新直连确认再切回。
// 2026-12-27：反向 Tailcat 事件转给 reverse.cjs，并暴露当前助手句柄供反向命令复用同一进程。
// 2026-12-28：后台助手下载成功后只唤醒仍缺助手的会话，重新 locate 并 start；status 仍不重探。
// 身份由存储确认后复用，吊销中的新白名单不接受旧助手回执覆盖。
'use strict';

/**
 * 直连隧道这一整套东西的宿主侧会话：拉起助手进程、把它的身份存进 relay.json、开配对窗口、同步
 * 白名单、给面板一份状态；只做「把助手与插件的存储接起来」，不掺 HTTP、不认识路由。
 *
 * 三件必须一直成立：存的是**助手自己的身份**（节点私钥 / 预共享密钥 / 区域），助手不落盘、插件
 * 永远是唯一真相；配对窗口是一次性的，每次开窗换一把临时钥匙，换完（或过期）作废；手机被吊销时
 * 白名单立刻变、助手整体重启节点，失败就退回原样，不能出现「界面上已吊销、实际上还能连」。
 * 助手是随插件装的可选依赖，加载时可能还没有（镜像跳过 optionalDependencies、装晚了、平台包没装）：
 * 「没找到」不能判死，入口被调用时重探一次，装上了就正常拉起，用户不用重开 DSH。
 *
 * 进程代次（实例 ID）：同一把持久密钥下，换代 / 重启的是进程、不是身份。会话记着每把客户端公钥
 * 「这一代确认过的 UDP 直连地址」；代次一变旧地址全是死端口——握手回包要空等一次重传（约 5 秒）
 * 才回中继，所以换代先清空直连信任、一律回中继，等这一代报来新的确认再切回；密钥不随代次重造。
 */

const { createTailcatHost, resolveBinary, TUNNEL_PORT, PAIRING_PORT } = require('./host-process.cjs');
const { onHelperProvisioned } = require('./provision.cjs');

/** 开一个配对窗口最多等多久（拉起一个节点要 1~3 秒，弱网更久一点）。 */
const PAIRING_WINDOW_TIMEOUT_MS = 20_000;

/**
 * 让一台老设备进来时最多等多久（节点要整体重启一次）。
 *
 * 必须留在手机那一发的总预算之内（App 侧一次逻辑请求是 8 秒）：等满 15 秒的话手机先超时，
 * 界面上就变成「请求没送到电脑」，而电脑其实正在起节点。宁可早点认输 —— 手机 60 秒后会
 * 自己再问一次，那时候节点已经起来了，第一发就能拿到地址。
 */
const ENROLL_TIMEOUT_MS = 6_000;

/** 状态里放白名单与服务端身份的那几格（键名）。 */
const STATE = {
  enabled: 'tailcatEnabled',
  identity: 'tailcatState',
  allowed: 'tailcatAllowedClients',
};

/** 没注入代次号时给每个会话对象一个专有代次：换代若重建了会话，自然就是新一代。 */
let ownInstanceSeq = 0;

/**
 * @param {object} options
 * @param {() => {enabled: boolean, identity: string|null, allowed: string[]}} options.readState 读盘上的隧道配置
 * @param {(patch: object) => void} options.writeState 写回（只写这三个键）
 * @param {number} options.localPort 插件本机端口，隧道里唯一的去处
 * @param {() => string} [options.hostName] 电脑名（手机配对时显示）
 * @param {(message: string) => void} [options.log] 诊断日志
 * @param {object} [options.host] 测试注入的助手句柄
 * @param {() => (string|null)} [options.resolveBinary] 测试注入的助手查找函数
 * @param {(event: object) => void} [options.onReverseEvent] 反向 Tailcat 事件的接收口
 * @param {() => object} [options.reverseStatus] 0600 relay.json 状态取值器（启动配置下发反向五项）
 * @param {string|number|(() => string|number)} [options.instanceId] 进程代次（实例 ID）。换代/重启会变，
 *   同一把密钥不变。可传值或取值函数（外壳跨代持有会话时用函数，换代后自动读到新号）。
 */
function createTailcatSession(options) {
  const log = options.log || (() => {});
  const findBinary = typeof options.resolveBinary === 'function' ? options.resolveBinary : resolveBinary;
  /**
   * 助手的二进制路径。找不到时留着 null —— 入口每次被调用时重探一次（`locate()`），
   * 而不是把这台机器永久判成「没有助手」。
   *
   * 注入了假助手句柄时不必真去磁盘上找（单测不该依赖本机有没有编译产物）；但给了
   * `resolveBinary` 就以它为准。
   */
  let binary = options.host && !options.resolveBinary ? 'injected' : findBinary();
  /** 只在「助手还没找到」时订阅下载完成通知；找到即退订，避免正常会话被无谓唤醒。 */
  let stopProvisionWatch = null;
  let host = null;
  let hostGeneration = 0;
  let lastError = '';
  /** 正在等窗口的那次请求（一次只开一个窗口）。 */
  let pendingWindow = null;
  let desiredAllowed = null;
  const sameAllowed = (left, right) => JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());

  /**
   * 进程代次。换代（插件就地重载）、助手重启都会换号；身份密钥不跟着换。
   * 取值函数让稳定外壳跨代持有同一会话时也能察觉新代次（它只换注入的实例号）。
   */
  const readInstance = typeof options.instanceId === 'function'
    ? options.instanceId
    : () => options.instanceId;
  /** `observeInstance()` 显式改号时优先用它；外壳换代也能直接调这个口。 */
  let instanceOverride = null;
  /** 没外部注入时用会话自己的代次（外壳换代若重建会话就是新一代）。 */
  const ownInstance = `session-${++ownInstanceSeq}`;

  function currentInstance() {
    if (instanceOverride !== null) return instanceOverride;
    const configured = normalizeInstance(readInstance());
    return configured || ownInstance;
  }
  let instanceId = currentInstance();

  /**
   * 「这一代确认过的 UDP 直连地址」：该客户端公钥 -> { url, path }。
   *
   * 只由直连确认事件（p2pReady / p2pStatus path=direct）写入。代次一变整张表作废 ——
   * 旧直连是死端口，握手回包进去要空等一次重传才回中继；不如换代直接回中继，等新确认。
   */
  const trustedDirect = new Map();
  /** 最近一次为什么清的直连信任（诊断用）。 */
  let directResetReason = '';
  /** 代次变化次数（诊断与测试用）。 */
  let instanceChanges = 0;

  function normalizeInstance(value) {
    if (value === undefined || value === null) return '';
    return String(value);
  }

  /**
   * 换代 / 重启真正生效：换实例号、清掉这一代之前信任的 UDP 直连地址、把旧会话与定时器拆干净。
   *
   * 这里刻意**停掉旧助手进程**（`stop()` 收掉配对等待、关进程、抬 hostGeneration），下一入口再
   * 用新代次重新拉起 —— 进程一换，助手内存里那份旧直连端点也随进程消失。只清信任表、不停进程
   * 的话，旧进程还占着那个死端口，握手回包照样要空等一次重传。
   */
  function applyInstanceChange(next) {
    const from = instanceId;
    instanceId = next;
    instanceChanges += 1;
    trustedDirect.clear();
    directResetReason = `instance:${from || '-'}->${next || '-'}`;
    log(`直连隧道：进程代次 ${from || '(空)'} -> ${next || '(空)'}，清掉旧 UDP 直连信任，先回中继`);
    void stop();
  }

  /** 读一次当前的代次号；变了就换代。入口与状态查询都会调，外壳跨代持有同一会话也能察觉。 */
  function syncInstance() {
    const next = currentInstance();
    if (next === instanceId) return false;
    applyInstanceChange(next);
    return true;
  }

  /** 换代 / 重启的显式入口：外壳换代时调它，立刻拆旧会话、清旧直连信任。 */
  function observeInstance(value) {
    instanceOverride = normalizeInstance(value);
    return syncInstance();
  }

  /** 直连确认：这一代真正打通了对端，才把它的 UDP 地址记成可信。 */
  function confirmDirect(peerKey, url) {
    const key = typeof peerKey === 'string' ? peerKey.trim() : '';
    if (!key) return;
    trustedDirect.set(key, { url: typeof url === 'string' ? url : '', path: 'direct' });
    directResetReason = '';
  }

  /** 直连失效 / 客户端被撤销：这一把公钥的直连地址不再可信，退回中继。 */
  function dropDirect(peerKey) {
    const key = typeof peerKey === 'string' ? peerKey.trim() : '';
    if (key) trustedDirect.delete(key);
  }

  function snapshot() {
    try {
      const state = options.readState() || {};
      return {
        // 内置保底隧道默认开：没写过这一格也算开，只有显式 false 才是用户关掉。
        enabled: state[STATE.enabled] !== false,
        identity: typeof state[STATE.identity] === 'string' ? state[STATE.identity] : null,
        allowed: Array.isArray(state[STATE.allowed]) ? state[STATE.allowed] : [],
      };
    } catch {
      return { enabled: false, identity: null, allowed: [] };
    }
  }

  function persist(patch) {
    try {
      options.writeState(patch);
      return true;
    } catch (error) {
      log(`直连隧道：写配置失败 ${error && error.message ? error.message : error}`);
      return false;
    }
  }

  function settlePairingWindow(value) {
    const current = pendingWindow;
    if (!current) return;
    pendingWindow = null;
    clearTimeout(current.timer);
    current.resolve(value);
  }

  function handleEvent(event) {
    switch (event.event) {
      case 'ready':
        lastError = '';
        // ready 只是中继节点就绪，不代表 UDP 直连可用 —— 不碰直连信任。
        // 助手崩溃重拉后，反向会话需要按持久状态重新下发 reverseStart。
        if (typeof options.onHostReady === 'function') options.onHostReady();
        break;
      case 'p2pReady':
        // 隧道起来了、拿到对端 url：先记成这一代的可信直连地址。
        confirmDirect(event.peerKey, event.url);
        break;
      case 'p2pStatus': {
        const key = typeof event.peerKey === 'string' ? event.peerKey.trim() : '';
        if (!key) break; // 缺 peerKey 的事件在进程层已被丢，这里再挡一次。
        if (event.path === 'direct' && event.active === true) confirmDirect(key, event.url);
        else dropDirect(key); // 打洞中 / 失败 / 等人来打都不算可信直连，回中继。
        break;
      }
      case 'p2pStopped':
        dropDirect(event.peerKey);
        break;
      case 'pairing':
        settlePairingWindow({
          address: event.address,
          port: PAIRING_PORT,
          key: event.key,
          proof: event.proof,
          expiresAt: event.expiresAt,
        });
        break;
      case 'paired': {
        // 配对成功之前已完成 persist/ack；这里不能把后来吊销的设备再加回来。
        settlePairingWindow(null);
        // 临时节点用完即收：配对码只放行这一把公钥，后续发来的公钥不再被接受。
        if (typeof host?.cancelPairing === 'function') host.cancelPairing();
        break;
      }
      case 'persist': {
        const state = snapshot();
        const allowed = Array.isArray(event.allowedClients) ? event.allowedClients : [];
        const stale = desiredAllowed !== null && !sameAllowed(allowed, desiredAllowed);
        // 首次持久身份仍可收下，但旧白名单必须拒绝，让队列处理最新 setAllowed。
        const patch = stale ? {} : { [STATE.allowed]: allowed };
        if (typeof event.state === 'string' && event.state
          && (!stale || !state.identity)) patch[STATE.identity] = event.state;
        const saved = Object.keys(patch).length === 0 || persist(patch);
        const ok = saved && !stale;
        if (ok) desiredAllowed = null;
        host && host.ack(event.id, ok);
        break;
      }
      case 'pairingClosed':
        settlePairingWindow(null);
        break;
      case 'error':
        lastError = event.code;
        settlePairingWindow(null);
        break;
      default:
        if (typeof event.event === 'string' && event.event.startsWith('reverse')) {
          if (typeof options.onReverseEvent === 'function') options.onReverseEvent(event);
        }
        break;
    }
  }

  /**
   * 找一次助手。已经找到就沿用（一次成功之后不会再变），没找到就趁入口这次机会再探一遍。
   *
   * 只在入口上调：助手是可选依赖，插件加载那一刻没有不代表这台机器装不上，等装上了下次
   * 开码 / 报名就能自己起来；反过来，没有人来用这条通道时也不值得每分钟去磁盘上找一次。
   */
  function locate() {
    if (binary) return binary;
    binary = findBinary();
    if (binary) log(`直连隧道：找到助手 ${binary}`);
    return binary;
  }

  function unwatchProvision() {
    if (!stopProvisionWatch) return;
    const stop = stopProvisionWatch;
    stopProvisionWatch = null;
    stop();
  }

  /** 后台助手落盘成功：仍缺助手的会话清掉旧结论，重新 locate 后直接拉起。 */
  function watchProvision() {
    if (binary || stopProvisionWatch) return;
    stopProvisionWatch = onHelperProvisioned(() => {
      if (binary) {
        unwatchProvision();
        return;
      }
      if (!locate()) return;
      unwatchProvision();
      start();
    });
  }

  function start() {
    syncInstance();
    if (host) return;
    if (!locate()) {
      lastError = 'helper-missing';
      watchProvision();
      return;
    }
    unwatchProvision();
    // 上一次没找到时留下的那条结论已经过时了：界面会把它当成「助手起不来」报错。
    if (lastError === 'helper-missing') lastError = '';
    const state = snapshot();
    if (!state.enabled) return;
    const generation = ++hostGeneration;
    desiredAllowed = null;
    host = options.host || (options.createHost || createTailcatHost)({
      localPort: options.localPort,
      name: typeof options.hostName === 'function' ? options.hostName() : undefined,
      state: state.identity,
      allowedClients: state.allowed,
      instanceId,
      reverseStatus: options.reverseStatus,
      readState: () => {
        // 进程内自动重拉同样换代：启动配置已取最新存储，不继承上一进程的确认门。
        if (generation === hostGeneration) desiredAllowed = null;
        return snapshot();
      },
      onEvent: event => { if (generation === hostGeneration) handleEvent(event); },
      onExit: () => {
        if (generation === hostGeneration && typeof options.onHostExit === 'function') options.onHostExit();
      },
    });
    host.start();
  }

  function stop() {
    unwatchProvision();
    settlePairingWindow(null);
    const current = host;
    host = null;
    hostGeneration += 1;
    desiredAllowed = null;
    // 关闭 / 拆会话：这一代确认过的直连端点一并作废，不留旧路径的信任。
    trustedDirect.clear();
    if (current) return current.close();
    return Promise.resolve();
  }

  /**
   * 面板与路由看到的现状。
   *
   * 这里**不重探**：面板是每秒轮询这张状态的，探磁盘会把「找不到」变成一种常态开销。
   * `available: false` 只说明「这个会话到目前为止没找到助手」，下次有人开码 / 报名时
   * `locate()` 会再找一遍；找到了 `available` 跟着变真。
   */
  function status() {
    syncInstance();
    const state = snapshot();
    if (!binary) return { available: false, enabled: state.enabled, ready: false, address: '', paired: state.allowed.length, error: 'helper-missing',
      instanceId, instanceChanges, directResetReason, directPeers: [...trustedDirect.keys()] };
    const live = host && typeof host.status === 'function'
      ? host.status()
      : { running: false, ready: false, address: '', error: '' };
    return {
      available: true,
      enabled: state.enabled,
      running: Boolean(live.running),
      ready: Boolean(live.ready),
      address: live.address || '',
      paired: state.allowed.length,
      // 助手根本没起来时不会有 stdout 的 error 事件，失败原因只可能在进程状态里。
      error: live.error || lastError || '',
      instanceId,
      instanceChanges,
      directResetReason,
      directPeers: [...trustedDirect.keys()],
    };
  }

  /**
   * 开一个配对窗口。成功给出发给手机的那三样（地址 / 一次性私钥 / 证明串）；
   * 拉不起节点或超时就给 null，调用方照「这次只能走原来的路子」处理。
   *
   * 入口这里就是那个「再找一次」的机会：助手装晚了也能从这一发开始用上。
   */
  function openPairingWindow(ttlSeconds) {
    start();
    if (!host) return Promise.resolve(null);
    if (pendingWindow) return pendingWindow.promise;
    let resolveFn;
    const promise = new Promise(resolve => {
      resolveFn = resolve;
    });
    const current = { promise, resolve: resolveFn, timer: null };
    pendingWindow = current;
    current.timer = setTimeout(() => {
      if (pendingWindow === current) settlePairingWindow(null);
    }, PAIRING_WINDOW_TIMEOUT_MS);
    current.timer.unref?.();
    try {
      host.pair(ttlSeconds);
    } catch (error) {
      lastError = error && error.message ? error.message : String(error);
      settlePairingWindow(null);
    }
    return promise;
  }

  /**
   * 让一台**已经配过对**的手机进来，并等回它的入口地址。
   *
   * 这是「插件更新之后手机不用重新扫码」的那条路：手机手上已经有这台电脑的凭据，只是
   * 还不知道有隧道这回事。它把自己的公钥发上来，我们加进白名单、把节点拉起来，再把它该拨
   * 的地址回给它 —— 与当初「宿主改了中转地址、手机跟着换」是同一套机制。
   *
   * 白名单变了节点要整体重启（v0.7 没有单独加人的接口），所以这里要等一小段。
   *
   * 与开码那一处同理：入口上再找一次助手，装晚了的那台手机不用等插件重载。
   */
  async function enroll(publicKey) {
    if (typeof publicKey !== 'string' || !publicKey.startsWith('nodekey:')) return null;
    start();
    if (!host) return null;
    const state = snapshot();
    if (!state.allowed.includes(publicKey)) {
      if (!setAllowed([...state.allowed, publicKey])) return null;
    }
    const deadline = Date.now() + ENROLL_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const live = status();
      if (live.address) return { address: live.address, port: TUNNEL_PORT };
      await new Promise(resolve => setTimeout(resolve, 250));
    }
    return null;
  }

  /** 换白名单（吊销手机、或者用户手动清空）。助手会整体重启节点。 */
  function setAllowed(allowedClients) {
    syncInstance();
    const allowed = Array.isArray(allowedClients) ? allowedClients : [];
    if (!persist({ [STATE.allowed]: allowed })) return false;
    desiredAllowed = host?.status().running ? [...allowed] : null;
    host && host.setAllowed(allowed);
    // 名单变了助手会整体重启节点：上一轮记下的直连端点全成旧路径，一律回中继等新确认。
    trustedDirect.clear();
    directResetReason = 'allowlist-change';
    return true;
  }

  /** 面板上的总开关。关掉就是停进程、白名单留着（再打开不用重新配对）。 */
  function setEnabled(enabled) {
    const next = Boolean(enabled);
    if (!persist({ [STATE.enabled]: next })) return false;
    if (next) start();
    else stop();
    return true;
  }

  watchProvision();

  return {
    start,
    stop,
    status,
    enroll,
    /** 测试缝：直接喂一条助手事件（真实路径是子进程 stdout）。 */
    _event: handleEvent,
    openPairingWindow,
    setAllowed,
    setEnabled,
    /** 换代 / 重启时换进程代次：立刻清旧直连信任、拆旧会话与定时器。 */
    observeInstance,
    /** 反向 Tailcat 复用同一个助手进程：取当前句柄（没有时返回 null）。 */
    hostHandle: () => host,
    /** 供测试与诊断：当前进程代次、代次变化次数。 */
    instanceIdOf: () => instanceId,
    instanceChangesOf: () => instanceChanges,
    /** 供测试与诊断：当前被信任的 UDP 直连地址（按客户端公钥）。 */
    trustedDirect: () => new Map([...trustedDirect].map(([key, value]) => [key, { ...value }])),
    /** 供测试与诊断：当前配置里的白名单。 */
    allowedClients: () => snapshot().allowed,
    constants: { TUNNEL_PORT, PAIRING_PORT },
    stateKeys: STATE,
  };
}

module.exports = { createTailcatSession, STATE, TUNNEL_PORT, PAIRING_PORT };
