// 2026-11-30：需求变为不接外部组件老形状，助手事件缺 peerKey 直接丢，不猜最近会合那台也不落匿名槽。
// 2026-12-18：空隧道表（唯一没有 peerKey 的 p2pStatus）收回整张表；已打通的直连不因候选抖动重开。
// 2026-12-19：直连复用也把本轮候选交给助手原地更新（p2pStart → UpdateCandidates 回 p2pReady），不拆隧道。
// P2P 启动按 peer 串行，候选由各自 ready 确认，查询与停止回执独立。
// 2026-12-28：后台助手下载成功后只唤醒仍缺助手的会话，重新 locate 并 start；status 仍不重探。
'use strict';

/**
 * 点对点隧道（P2P）的宿主侧会话：电脑这一半的身份、配对时换公钥、以及把它拉起来。
 *
 * 与直连隧道（`session.cjs`）刻意分成两个模块：那条要开会合窗口、白名单、区分「中继会合 / 直连」；
 * 这条**没有中继、也没有窗口**——公钥在配对时换一次就固定，只需知道「对方通到哪」的打洞候选。
 * 混在一起会让两边各有一半用不上的字段，也容易把「打不通报 nat-blocked」和「中继没会合」混为一谈。
 *
 * **一台电脑同时服务多台手机**：每把手机公钥各有一套状态（`peers` 表），助手那边每条隧道也各
 * 是独立 netstack，隧道内端口互不冲突 —— 不再有「谁先来归谁、后来者回 busy」，那种退让是单条
 * 隧道时的权宜，多台共存后只会把第二台永远挡在外面。
 *
 * 三件必须一直成立：私钥只落在插件自己的存储（`relay.json`），助手不落盘，插件永远是唯一真相；
 * 公钥可以明着给出去（配对二维码与 `/connection-info` 都是公钥）；打洞失败如实报，绝不改口成
 * 「已连通」——没有中继兜底，装不出来。助手是可选依赖，只在入口重探一次，不做定时扫描。
 */

const { createTailcatHost, resolveBinary } = require('../tailcat/host-process.cjs');
const { onHelperProvisioned } = require('../tailcat/provision.cjs');

/** 存进 relay.json 的五个键（与直连隧道那一组并列，互不影响）。 */
const STATE = {
  enabled: 'p2pEnabled',
  privateKey: 'p2pPrivateKey',
  publicKey: 'p2pPublicKey',
  /** 对端（手机）那把公钥：配对或会合时换进来的，拉起隧道时要拿它对握手。 */
  peerKey: 'p2pPeerKey',
  /**
   * 每台手机最近一次报上来的打洞候选（按手机公钥），带 `seenAt` 时间戳。
   *
   * 为什么落盘：手机能主动找电脑时（会合 POST）会把 IPv6 候选报上来；但「手机连不上
   * 电脑」恰恰是要靠反向直连救的场景 —— 那一刻手机发不出会合请求。电脑只能拿**上次见过
   * 的地址**去拨（方案 B「候选常驻缓存 + 对称竞速 + 前台唤醒」）。这不是缓存穿透、也不是
   * 另架服务：地址是手机自己报的，过期即作废、吊销即清。
   */
  phoneCandidates: 'p2pPhoneCandidates',
};

/** 手机候选缓存的有效期：过期即作废并停止外连（对公网不盲扫）。 */
const PHONE_CANDIDATES_TTL_MS = 24 * 60 * 60 * 1000;
/** 拿着缓存去反拨的节奏：30–60 秒一次，低频率。 */
const PHONE_RETRY_INTERVAL_MS = 45 * 1000;

/**
 * 电脑在**隧道里**听的那个端口（手机拨它）。与手机侧 `p2p.port` 同一个数。
 *
 * 它与「本机插件端口」是两件事：那个口是本机的，隧道里根本看不见。多台手机也是同一个
 * 数 —— 每条隧道各有独立的用户态网络栈，同一个端口号在各自栈里互不冲突。
 */
const P2P_PORT = 48950;

/** 把助手报上来的候选收成字符串数组（对端给的任何东西都当不可信数据）。 */
function candidateList(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => typeof item === 'string' && item.length > 0 && item.length <= 64).slice(0, 16);
}

/**
 * 一份候选的**规范化集合**：去重、排序。
 *
 * 用集合而不是列表比：手机每次报上来的顺序本来就不稳定（STUN 各家回的先后、网卡枚举的
 * 先后都会变），按顺序比会把「一模一样的一份地址」判成变了，于是每轮会合都重开一次 ——
 * 那等于每分钟把已经打通的洞踢掉一次。
 *
 * 公网与私网两格分开比、不合成一坨：助手拿它们做的不是一件事（公网那份是打洞目标，
 * 私网那份是同一张网里的一跳），把「同一个地址从私网那格挪到公网那格」当成没变是错的。
 */
function candidateSet(value) {
  return [...new Set(candidateList(value))].sort();
}

function sameCandidates(left, right) {
  return left.public.length === right.public.length
    && left.public.every((item, index) => item === right.public[index])
    && left.local.length === right.local.length
    && left.local.every((item, index) => item === right.local[index]);
}

/** 助手报的 path 有四种：direct / failed / punching（在打）/ waiting（等人来打）。 */
function normalizePath(value) {
  return value === 'direct' || value === 'failed' || value === 'punching' || value === 'waiting'
    ? value
    : 'unknown';
}

/** 等助手把隧道起来 / 报一次状态的上限。 */
const P2P_TIMEOUT_MS = 10_000;

/**
 * @param {object} options
 * @param {() => object} options.readState 读盘上的配置
 * @param {(patch: object) => void} options.writeState 写回
 * @param {number} options.localPort 插件本机端口（隧道里唯一的去处）
 * @param {(message: string) => void} [options.log]
 * @param {object} [options.host] 测试注入的助手句柄
 * @param {() => (string|null)} [options.resolveBinary] 测试注入的查找函数
 */
function createP2PSession(options) {
  const log = options.log || (() => {});
  const findBinary = typeof options.resolveBinary === 'function' ? options.resolveBinary : resolveBinary;
  let binary = options.host && !options.resolveBinary ? 'injected' : findBinary();
  /** 只在「助手还没找到」时订阅下载完成通知；找到即退订，避免正常会话被无谓唤醒。 */
  let stopProvisionWatch = null;
  let host = null;
  let lastError = '';

  /** 一套「某台手机那条隧道」的状态。字段与 `status()` 的对外字段同名，别改。 */
  function emptyTunnel() {
    return {
      running: false,
      url: '',
      path: 'unknown',
      active: false,
      detail: '',
      candidates: [],
    };
  }

  /**
   * 按手机公钥的那张表：每把公钥一套 `{ ...tunnel, runningCandidates, dialing, stamp }`。
   *
   * `runningCandidates` 仅由 ready 确认后更新：「隧道在跑」不等于「跑的就是你现在
   * 这份候选」。电脑第一次往往是在手机还没报出候选时以「只听不打」起来的；之后手机把真实
   * 候选报上来，若只判公钥，就永远复用一个没有对端地址的隧道 —— 永远不往手机打，公网永远
   * 不通（局域网能通只因为手机摸得到电脑的内网地址、先打过来了）。
   *
   * `dialing`：当前 peer 的启动命令已发出、尚未收到 ready；后续候选在 opens 表里排队。
   *
   * `stamp`：最近一次被动到的顺序。面板那几格老字段取「最近活跃的那条」，靠它排。
   */
  const peers = new Map();
  // 每个 peer 同时只向助手发送一条启动；失败后的 stop 回执是下一条启动的边界。
  const opens = new Map();
  let stampSeq = 0;

  function ensurePeer(key) {
    let entry = peers.get(key);
    if (!entry) {
      entry = { ...emptyTunnel(), runningCandidates: { public: [], local: [] }, dialing: false, stamp: 0 };
      peers.set(key, entry);
    }
    entry.stamp = ++stampSeq;
    return entry;
  }

  /** 最近活跃的那一条（没有就是 null）。 */
  function recentPeer() {
    let best = null;
    for (const entry of peers.values()) {
      if (!best || entry.stamp > best.stamp) best = entry;
    }
    return best;
  }

  /**
   * 助手发来的事件属于哪一台手机。需求变为不接外部组件老形状：事件必须带非空 `peerKey`，
   * 缺了就返回 null 让调用方丢掉，不再退回「最近会合那台 / 只有一把就用它 / 匿名槽」。
   */
  function routeKey(event) {
    const announced = typeof event.peerKey === 'string' ? event.peerKey.trim() : '';
    return announced || null;
  }

  /**
   * 正在等助手回执的那些请求（**一组，不是一个**）。
   *
   * 早先这里只放得下「一个」，而会话起好之后状态轮询每 2 秒就要问一次现状、它也会占这个位。
   * 后果很致命：手机的会合请求刚把等待位放进去，下一拍轮询就把它顶掉，于是助手回的那条
   * `p2pReady` 交给了轮询、会合这一发永远等不到回执 —— 表现是「会合必超时、这条路永远接不上」，
   * 而电脑那头一切正常。轮询与会合本来就会同时等着，两个都得能收到同一条事件。
   */
  const waiters = new Set();
  /** 最近一次配对 / 会合换进来的手机公钥（手机侧复用用，不参与助手事件路由）。 */
  let lastPeer = '';
  /** 状态轮询定时器与开关（见 `watch`）。 */
  let timer = null;
  /** 用缓存手机候选反向重拨的定时器（见 `retryCachedPhones`）。 */
  let retryTimer = null;
  let polling = false;
  /** 这一进程里有没有真的被会合拉起过一条隧道（用来区分「还没人接」与「正在起」）。 */
  let everOpened = false;

  function snapshot() {
    try {
      const state = options.readState() || {};
      return {
        // 内置保底隧道默认开：从没写过这一格（undefined）也算开，只有显式 false 才是用户关掉。
        // 这样新装机三条隧道待命，而老用户主动关过的那份状态照旧保持关闭。
        enabled: state[STATE.enabled] !== false,
        privateKey: typeof state[STATE.privateKey] === 'string' ? state[STATE.privateKey] : '',
        publicKey: typeof state[STATE.publicKey] === 'string' ? state[STATE.publicKey] : '',
        // 对端公钥：进程重启之后内存表是空的，得从盘上那份接回来 —— 否则电脑会用空的对端
        // 公钥去配设备，起不来，表现成「这条通道一直在启动中」。盘上只存得下**最后一台**
        // 会合过的手机，其余那几台等它们下一轮会合（60 秒）自然会补齐。
        peerKey: typeof state[STATE.peerKey] === 'string' ? state[STATE.peerKey] : '',
      };
    } catch {
      return { enabled: false, privateKey: '', publicKey: '', peerKey: '' };
    }
  }

  function persist(patch) {
    try {
      options.writeState(patch);
      return true;
    } catch (error) {
      log(`P2P 隧道：写配置失败 ${error && error.message ? error.message : error}`);
      return false;
    }
  }

  /**
   * 手机候选缓存：按手机公钥存最近一次报上来的地址与 `seenAt`。
   *
   * 只认形状合法的地址（复用 `candidateList` 的白名单与上限）；读盘那份可能被手改过、
   * 也可能来自旧版，坏项一律丢掉。返回新对象，调用方改完整个写回。
   */
  function readPhoneCache() {
    try {
      const raw = options.readState()?.[STATE.phoneCandidates];
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
      const out = {};
      for (const [key, entry] of Object.entries(raw)) {
        if (!key || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const candidates = candidateList(entry.candidates);
        const localCandidates = candidateList(entry.localCandidates);
        const seenAt = Number(entry.seenAt);
        if (!candidates.length && !localCandidates.length) continue;
        if (!Number.isFinite(seenAt) || seenAt <= 0) continue;
        out[key] = {
          candidates,
          localCandidates,
          seenAt,
          ...(typeof entry.deviceId === 'string' && entry.deviceId ? { deviceId: entry.deviceId } : {}),
        };
      }
      return out;
    } catch {
      return {};
    }
  }

  /**
   * 记下手机这次报上来的候选并刷新「最近见过」。
   *
   * 手机报空（某些平台刚换网时拿不到地址）不覆盖上一份 —— 空不是「地址没了」，
   * 只是「这一轮没问到」。上限 16 台，超了按 `seenAt` 淘汰最久的那台。
   */
  function rememberPhoneCandidates(phonePublicKey, candidates, localCandidates, deviceId) {
    if (!phonePublicKey) return;
    const publicList = candidateList(candidates);
    const localList = candidateList(localCandidates);
    const cache = readPhoneCache();
    const previous = cache[phonePublicKey];
    const sameSet = (a, b) => a.length === b.length && a.every((item) => b.includes(item));
    // 候选没变、刚记过（60 秒内）就不再写盘：手机每 60 秒囤一遍会合，每次都写等于把
    // relay.json 当热日志写，而且「复用那一支不许碰盘」是既有约定。
    if (previous
      && sameSet(publicList.length ? publicList : previous.candidates, previous.candidates)
      && sameSet(localList.length ? localList : previous.localCandidates, previous.localCandidates)
      && Date.now() - previous.seenAt < 60_000
      && (!deviceId || previous.deviceId === deviceId)) return;
    if (!publicList.length && !localList.length) {
      if (!previous) return;
      cache[phonePublicKey] = {
        ...previous,
        seenAt: Date.now(),
        ...(deviceId ? { deviceId } : {}),
      };
    } else {
      cache[phonePublicKey] = {
        // 这一轮只报了其中一类时不冲掉另一类。
        candidates: publicList.length ? publicList : previous?.candidates || [],
        localCandidates: localList.length ? localList : previous?.localCandidates || [],
        seenAt: Date.now(),
        ...(deviceId ? { deviceId } : previous?.deviceId ? { deviceId: previous.deviceId } : {}),
      };
    }
    const keys = Object.keys(cache);
    if (keys.length > 16) {
      keys.sort((a, b) => cache[a].seenAt - cache[b].seenAt);
      for (const key of keys.slice(0, keys.length - 16)) delete cache[key];
    }
    persist({ [STATE.phoneCandidates]: cache });
  }

  function touchPhoneSeen(phonePublicKey) {
    const cache = readPhoneCache();
    const entry = cache[phonePublicKey];
    if (!entry) return;
    cache[phonePublicKey] = { ...entry, seenAt: Date.now() };
    persist({ [STATE.phoneCandidates]: cache });
  }

  /** 本机 tunnel 里那个「落点端口」：低频反向重拨时 p2pStart 仍要带上它。 */
  function targetPortNow() {
    const value = typeof options.targetPort === 'function' ? options.targetPort() : options.targetPort;
    const port = Number(value);
    return Number.isInteger(port) && port > 0 && port < 65535 ? port : 0;
  }

  let retrying = false;

  /**
   * 用缓存里的手机候选反向去拨 —— 方案 B 里「设备直拨手机 IPv6」的那一步。
   *
   * 只在缓存未过期、本机隧道还没打通时发；`retried: true` 保证这次拨不刷新 seenAt
   * （否则永远不过期）。手机前台开着的时候，它那半边也在用缓存的电脑候选打洞，两边
   * 对称竞速，谁先通谁生效；打不通就等下一轮，不做更密的重试。
   */
  function retryCachedPhones(now = Date.now()) {
    if (retrying || !host) return 0;
    const state = snapshot();
    if (!state.enabled || !state.privateKey || !state.publicKey) return 0;
    const cache = readPhoneCache();
    let changed = false;
    let tried = 0;
    for (const [key, entry] of Object.entries(cache)) {
      if (now - entry.seenAt > PHONE_CANDIDATES_TTL_MS) {
        delete cache[key];
        changed = true;
        continue;
      }
      if (!entry.candidates.length && !entry.localCandidates.length) continue;
      if (peers.get(key)?.path === 'direct') continue;
      if (opens.get(key)?.active) continue;
      tried += 1;
      retrying = true;
      try {
        void open({
          phonePublicKey: key,
          candidates: entry.candidates,
          localCandidates: entry.localCandidates,
          targetPort: targetPortNow(),
          retried: true,
        });
      } finally {
        retrying = false;
      }
    }
    if (changed) persist({ [STATE.phoneCandidates]: cache });
    return tried;
  }

  /**
   * 某台设备被吊销：把它的手机候选缓存一起清掉，并收掉那条隧道。
   * 只认 `deviceId`（会合请求里带的那格）；认不出就什么都不动，不误伤别的手机。
   */
  function forgetDevice(deviceId) {
    const id = typeof deviceId === 'string' ? deviceId.trim() : '';
    if (!id) return 0;
    const cache = readPhoneCache();
    let removed = 0;
    for (const [key, entry] of Object.entries(cache)) {
      if (entry.deviceId !== id) continue;
      delete cache[key];
      removed += 1;
      void stopPeer(key);
    }
    if (removed) persist({ [STATE.phoneCandidates]: cache });
    return removed;
  }

  /** 全部吊销（revoke-all）：手机候选缓存整份作废并收掉所有隧道。 */
  function forgetAllPhones() {
    const cache = readPhoneCache();
    const keys = new Set([...Object.keys(cache), ...peers.keys()]);
    for (const key of keys) void stopPeer(key);
    if (Object.keys(cache).length) persist({ [STATE.phoneCandidates]: {} });
    return keys.size;
  }

  /**
   * 等待者同时按操作和 peer 认领；查询不能提前确认启动或停止。
   */
  function settle(value, key = '', type) {
    for (const done of [...waiters]) {
      if (type && done.type !== type) continue;
      if (key && done.key && done.key !== key) continue;
      waiters.delete(done);
      clearTimeout(done.timer);
      done.resolve(value);
    }
  }

  /** 查询与停止按操作及 peer 等待；超时只摘掉自己的等待位。 */
  function await_(resolve, key = '', type = 'status') {
    const done = {
      key,
      type,
      resolve,
      timer: setTimeout(() => {
        waiters.delete(done);
        resolve(null);
      }, P2P_TIMEOUT_MS),
    };
    done.timer.unref?.();
    waiters.add(done);
  }

  function handleEvent(event) {
    switch (event.event) {
      case 'p2pReady': {
        lastError = '';
        const key = routeKey(event);
        if (!key) break; // 缺新标识的事件直接丢，不再猜是哪台手机。
        const owner = opens.get(key);
        if (owner && (!owner.active || owner.draining)) break;
        const entry = ensurePeer(key);
        entry.running = true;
        entry.dialing = false;
        entry.url = typeof event.url === 'string' ? event.url : '';
        entry.candidates = candidateList(event.candidates);
        const job = owner?.active;
        if (job) {
          clearTimeout(job.timer);
          owner.active = null;
          entry.runningCandidates = job.wanted;
          job.resolve({ ok: true, url: entry.url, candidates: entry.candidates, publicKey: job.publicKey });
          watch();
          queueMicrotask(() => pumpOpen(key, owner));
        }
        break;
      }
      case 'p2pStatus': {
        const key = routeKey(event);
        if (!key) {
          // 空隧道表：助手那条 IPC 上唯一能表达「现在一条隧道都没有」的形状（它崩溃重拉后
          // 就是新的空进程，进程里的表是空的）。不收回这张表，面板与会合会一直拿着上一代的
          // 「直连·已打通」当真的，手机也就没有理由重建自己那半边。
          if (event.running === false) {
            peers.clear();
            settle({ ok: true, ...emptyTunnel() }, '', 'status');
          }
          break;
        }
        if (event.running === false) {
          // 空状态也按 peer 落：只清这一台确认的旧事实，保留别人的在飞启动与候选。
          const entry = peers.get(key);
          if (entry) {
            if (entry.dialing) Object.assign(entry, emptyTunnel());
            else peers.delete(key);
          }
          const owner = opens.get(key);
          if (owner && owner.draining && !owner.stopPromise) drainPeer(key, owner);
          settle({ ok: true, ...emptyTunnel() }, key, 'status');
          break;
        }
        const entry = ensurePeer(key);
        // 启动中的同 peer 也可能先收到旧查询；查询不能确认新启动或覆盖它的候选。
        if (!entry.dialing && !opens.get(key)?.draining) {
          const wasDirect = entry.path === 'direct';
          entry.running = Boolean(event.running);
          entry.url = typeof event.url === 'string' ? event.url : '';
          entry.path = normalizePath(event.path);
          entry.active = event.active === true;
          entry.detail = typeof event.detail === 'string' ? event.detail : '';
          entry.candidates = candidateList(event.candidates);
          // 真的握手成功一次，才算「见过这台手机」——TTL 不该被自己的失败尝试续命。
          if (!wasDirect && entry.path === 'direct') touchPhoneSeen(key);
        }
        settle({ ok: true, ...pick(entry), candidates: entry.candidates }, key, 'status');
        break;
      }
      case 'p2pKeys':
        // 助手生成了密钥对：私钥存插件、公钥留给配对与状态用（公钥可以明着给出去）。
        if (typeof event.private === 'string' && typeof event.public === 'string') {
          persist({ [STATE.privateKey]: event.private, [STATE.publicKey]: event.public });
        }
        break;
      case 'p2pStopped': {
        const key = routeKey(event);
        if (!key) break; // 需求变为不接外部组件老形状：缺 peerKey 的收尾不再按「全停了」清掉所有台。
        // 只收掉报上来的这一台，别人的照跑。
        peers.delete(key);
        settle({ ok: true, running: false }, key, 'stop');
        break;
      }
      case 'error': {
        lastError = event.code;
        // 旧 IPC 错误不带 peer；仅有一个在飞操作时才可明确归属，否则各 peer 自己超时收尾。
        const pending = [...opens.entries()].filter(([, owner]) => owner.active || owner.draining);
        if (pending.length === 1 && pending[0][1].active) {
          const [key, owner] = pending[0];
          failOpen(key, owner, owner.active, { ok: false, code: event.code });
        }
        break;
      }
      default:
        break;
    }
  }

  /** 一条隧道里属于 `status()` 老字段的那几格（不带头里的记账字段）。 */
  function pick(entry) {
    return {
      running: entry.running,
      url: entry.url,
      path: entry.path,
      active: entry.active,
      detail: entry.detail,
      candidates: entry.candidates,
    };
  }

  /** 只在入口上重探一次（与直连隧道同一条规矩：不做定时扫描）。 */
  function locate() {
    if (binary) return binary;
    binary = findBinary();
    if (binary) log(`P2P 隧道：找到助手 ${binary}`);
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
    if (host) return host;
    if (!locate()) {
      lastError = 'helper-missing';
      watchProvision();
      return null;
    }
    unwatchProvision();
    if (lastError === 'helper-missing') lastError = '';
    const state = snapshot();
    if (!state.enabled) return null;
    host = options.host || createTailcatHost({
      localPort: options.localPort,
      state: null,
      // P2P 没有白名单：能连上的前提是握手时用的那把私钥对得上，比白名单更直接。
      allowedClients: [],
      onEvent: handleEvent,
    });
    host.start();
    // 还没生成过密钥对就先催一次。
    //
    // **不能只在配对那一刻催**：面板要显示「我这边的公钥」，手机要拿它配对端，而这两件事
    // 都不该等到有人点开二维码才发生。更关键的是——不催就不会有 `p2pKeys` 事件，
    // 也就没有公钥；面板上那格永远是空、状态永远是「正在启动」。早先只有 `exchange()`
    // 里那一处催法，于是没开过码的机器上这条通道一直是死的。
    if (!state.privateKey || !state.publicKey) {
      if (typeof host.newKeysP2P === 'function') host.newKeysP2P();
    }
    return host;
  }

  function stop() {
    unwatchProvision();
    unwatch();
    everOpened = false;
    lastPeer = '';
    peers.clear();
    for (const owner of opens.values()) {
      if (owner.active) {
        clearTimeout(owner.active.timer);
        owner.active.resolve(null);
      }
      discardQueued(owner);
    }
    opens.clear();
    settle(null);
    refreshing = null;
    const current = host;
    host = null;
    if (current) return current.close();
    return Promise.resolve();
  }

  /**
   * 面板上的总开关。助手默认不随插件加载拉起，用户显式打开才起（与直连隧道同一口径）。
   *
   * 关掉只是停进程：密钥对、对端公钥都留着，重新打开不用重新配对。走不走这条通道仍由手机
   * 侧的档位决定，这里只管「本机这半边准不准它起来」。
   */
  function setEnabled(enabled) {
    const next = Boolean(enabled);
    if (!persist({ [STATE.enabled]: next })) return false;
    if (next) start();
    else stop();
    return true;
  }

  /**
   * 配对时换一次公钥：手机把自己的公钥报上来，同时拿走电脑这把。
   *
   * 电脑的密钥对在第一次被问到时生成一次，之后一直用同一对 —— 换一对等于所有已配对
   * 手机都得重新配，那没有理由。
   */
  function exchange(peerPublicKey) {
    const state = snapshot();
    if (!state.privateKey || !state.publicKey) {
      // 还没生成过密钥对：这一步要等助手（Go 那边生成，它才懂 WireGuard 的密钥格式）。
      // 入口上先**把助手拉起来**再催一次 —— 只 `if (host)` 的话，助手还没起来时这一催就是空的，
      // 于是下次开码还是拿不到身份，用户看到的是「扫了码但没有这条通道」。
      const live = start();
      if (live && typeof live.newKeysP2P === 'function') live.newKeysP2P();
      return { ok: false, error: 'no-identity', port: P2P_PORT };
    }
    if (typeof peerPublicKey === 'string' && peerPublicKey) {
      persist({ [STATE.peerKey]: peerPublicKey });
      lastPeer = peerPublicKey;
    }
    // 候选也要带出去：二维码里那一段是手机打洞的起点，空着就只能靠「只听不打」等握手。
    const entry = (lastPeer && peers.get(lastPeer)) || recentPeer();
    return {
      ok: true,
      publicKey: state.publicKey,
      port: P2P_PORT,
      peerKey: peerPublicKey,
      candidates: entry ? entry.candidates || [] : [],
      localCandidates: [],
    };
  }

  /**
   * 面板与路由看到的现状。这里不重探，理由同直连隧道那条。
   *
   * **字段名一个都没动**（手机 `/status` 心跳读的就是它们）。多台手机之后语义是：
   * 老字段取「最近活跃的那一条」，另外追加一份 `peers` 按手机公钥的详单给面板用。
   */
  function status() {
    const state = snapshot();
    if (!binary) {
      return {
        available: false,
        enabled: state.enabled,
        ready: false,
        started: false,
        url: '',
        path: 'unknown',
        active: false,
        error: 'helper-missing',
        peers: [],
      };
    }
    const entry = recentPeer();
    const current = entry ? pick(entry) : emptyTunnel();
    const roster = [...peers.entries()]
      .filter(([key]) => key)
      .sort((left, right) => right[1].stamp - left[1].stamp)
      .map(([key, item]) => ({ peerKey: key, ...pick(item) }));
    return {
      available: true,
      enabled: state.enabled,
      ready: current.running,
      // 有没有被手机叫起来过。`ready:false` + `started:false` 说的不是「正在启动」，
      // 而是「还没有手机来会合」—— 电脑这半边本来就是等人来打（「只听不打」）。
      started: everOpened,
      url: current.url,
      path: current.path,
      active: current.active,
      detail: current.detail,
      // 我自己的打洞候选也要给出去：手机那半边靠它知道往哪打。
      candidates: current.candidates || [],
      publicKey: state.publicKey,
      error: lastError,
      // 追加字段（不是老字段的改名）：每台手机那条隧道各是什么样，面板要能分开看。
      peers: roster,
    };
  }

  /**
   * 按手机给的公钥与候选把电脑侧那一半拉起来，并回手机要的那份（我自己这边的候选）。
   *
   * **幂等**：会合是手机每 60 秒会再来一次的心跳。同一把手机公钥、同一份候选、**它那条**
   * 隧道又在跑，就直接把现状回过去，**绝不重开** —— 重开等于把已经打通的洞每分钟踢掉一次，
   * 用户感受到的就是「网一会儿通一会儿断」。候选**真的变了**才按新的重开。
   *
   * 判据从「全局唯一那个对端」变成「**这台手机自己那一份**」：多台共存之后，两台手机各判
   * 各的，一台候选变了不会连累另一台。
   */
  function pumpOpen(key, owner) {
    if (opens.get(key) !== owner || owner.active || owner.draining || !host) return;
    const job = owner.queue.shift();
    if (!job) return;
    owner.active = job;
    const entry = ensurePeer(key);
    // 原地更新（已经打通的直连换个候选集合）不重置这一格：隧道还通着，`path` / `url` 不能
    // 在等助手回执的这段时间里变回「没在跑」。只有真新起一条隧道才清空旧事实。
    if (!job.inPlace) Object.assign(entry, emptyTunnel());
    entry.dialing = true;
    if (key && key !== lastPeer) persist({ [STATE.peerKey]: key });
    if (key) lastPeer = key;
    job.timer = setTimeout(() => failOpen(key, owner, job, null), P2P_TIMEOUT_MS);
    job.timer.unref?.();
    host.startP2P(job.command);
  }

  function discardQueued(owner) {
    for (const job of owner.queue.splice(0)) job.resolve(null);
  }

  function drainPeer(key, owner) {
    if (owner.stopPromise) return owner.stopPromise;
    owner.draining = true;
    owner.stopPromise = new Promise(resolve => {
      await_(reply => {
        owner.stopPromise = null;
        if (opens.get(key) === owner) {
          if (reply?.ok) {
            owner.draining = false;
            queueMicrotask(() => pumpOpen(key, owner));
          } else {
            // 边界未确认时仍隔离旧 ready；本轮请求有界结束，下次会合或助手空状态可重试 stop。
            discardQueued(owner);
          }
        }
        resolve(reply);
      }, key, 'stop');
      host?.stopP2P(key);
    });
    return owner.stopPromise;
  }

  function failOpen(key, owner, job, reply) {
    if (owner.active !== job) return;
    clearTimeout(job.timer);
    owner.active = null;
    const entry = peers.get(key);
    if (entry) entry.dialing = false;
    job.resolve(reply);
    // 旧启动可能在超时后才完成；先等同 peer 的停止回执排空，不能拿它的 ready 回下一组候选。
    drainPeer(key, owner);
  }

  function open(options = {}) {
    everOpened = true;
    const current = start();
    if (!current) return Promise.resolve(null);
    const state = snapshot();
    if (!state.privateKey || !state.publicKey) return Promise.resolve(null);

    // 手机把自己的公钥带过来了：存下来、当场用上。只有两端公钥互相对得上，WireGuard 才肯
    // 完成握手 —— 拿不到手机那把，电脑配给设备的对端公钥要么是空的（起不来）、要么是上一台
    // 手机的（握手永远失败，看着像「打洞打不通」）。
    //
    // **对端只认这一格**。手机发来的 `peerKey` 里装的是**电脑自己的公钥**（它拿它确认「对面
    // 是那台电脑」），早先这里 `options.peerKey || currentPeer` 直接取前者，于是把电脑自己的
    // 公钥配成了 WireGuard 对端 —— 电脑在跟自己握手。洞照样能开（UDP 打洞与密钥无关，所以
    // `path` 会报 `direct`、面板一片绿），但数据面一个包也过不去，手机那条回环端口连上去
    // 永远没有响应。这一格的名字与语义错位了一年，别再把它当对端用。
    const phonePublicKey = typeof options.phonePublicKey === 'string' ? options.phonePublicKey.trim() : '';
    // 先只**算**出这次该用哪把对端公钥，**不落盘**：落盘要在复用判定之后 —— 顺序反过来的话，
    // 一次会被判成复用的会合也会去改写盘上那份，而盘上只有一格（最后一台会合的手机）。
    const peerKey = String(phonePublicKey || lastPeer || snapshot().peerKey || '');
    // 打一行现场：两端公钥对不对得上，是这条通道唯一真正致命的判据 ——
    // 错了洞照样开、`path` 照样报 `direct`，但数据面一个包都过不去，从现象上看不出区别。
    const seen = peers.get(peerKey);
    log(`P2P 隧道：会合 phonePublicKey=${phonePublicKey ? `${phonePublicKey.slice(0, 6)}…` : '(空)'}`
      + ` 采用的对端=${peerKey ? `${peerKey.slice(0, 6)}…` : '(空)'}`
      + ` 自己=${state.publicKey.slice(0, 6)}… 在跑=${seen ? seen.running : false}`);
    const candidates = Array.isArray(options.candidates) ? options.candidates : [];
    const localCandidates = Array.isArray(options.localCandidates) ? options.localCandidates : [];
    // 记下手机这次报上来的地址：手机暂时连不上电脑时，电脑靠这份缓存反向去拨它
    // （方案 B「候选常驻缓存 + 对称竞速 + 前台唤醒」）。`retried` 是本机自己用缓存重拨，
    // 不能拿它刷新 seenAt —— 否则缓存永不过期，TTL 形同虚设。
    if (phonePublicKey && options.retried !== true) {
      rememberPhoneCandidates(phonePublicKey, candidates, localCandidates, typeof options.deviceId === 'string' ? options.deviceId : '');
    }
    const wantedCandidates = { public: candidateSet(candidates), local: candidateSet(localCandidates) };

    // **同一把手机公钥 + 同一份候选，才复用该手机自己那条。**
    //
    // 「在跑」不足以说明「跑的是你」：这条通道早先一次只服务一个对端，多台手机同时来会合
    // 时，谁先来隧道就归谁 —— 后来那台每次会合都只拿到别人的现状。现在每把公钥各一套状态，
    // 判据天然落在「它自己那份」上。
    //
    // **候选也得一起判**：电脑第一次往往是在手机还没报出候选时以「只听不打」起来的，之后
    // 手机把真实候选报上来；只判公钥就一直复用那个没有对端地址的隧道，电脑永远不往手机打。
    // 局域网还好（手机摸得到内网地址、从那边打过来了），一到公网就只剩下「等待」。
    let owner = opens.get(peerKey);
    if (owner) {
      const matching = [owner.active, ...owner.queue].find(job => job && sameCandidates(job.wanted, wantedCandidates));
      if (matching) return matching.promise;
    }
    if ((!owner || !owner.active && !owner.draining && !owner.queue.length)
      && peerKey && seen && seen.running && seen.path !== 'failed'
      && sameCandidates(wantedCandidates, seen.runningCandidates)) {
      return Promise.resolve({
        ok: true,
        running: true,
        url: seen.url,
        path: seen.path,
        active: seen.active,
        candidates: seen.candidates || [],
        // 我这一把公钥：会合回包要把它带给手机（手机拿它配对端）。
        publicKey: state.publicKey,
      });
    }
    // 已经打通的直连不因候选抖动重开：候选里换一条 IPv6 临时地址、某一轮 STUN 只回来一部分，
    // 都会让集合不一样，而拆掉重打要换一块 socket、两边一起退回打洞（几秒到几十秒不可用）。
    // 手机侧对同一件事也是「path=direct 就原样复用」，这里必须同一个判据。
    //
    // 但**候选还是要交给助手**：不交，电脑就一直往上一轮的地址打，网卡换地址、手机换网之后
    // 那条洞只是「看起来还通」。助手在同一条隧道上原地换会合目标（UpdateCandidates）、不发
    // 停止、不换 socket，回一条 p2pReady；所以这一支照样走队列，只差把状态清空那一步。
    const inPlace = Boolean((!owner || !owner.active && !owner.draining && !owner.queue.length)
      && peerKey && seen && seen.running && seen.path === 'direct');

    if (!owner) {
      owner = { active: null, queue: [], draining: false, stopPromise: null };
      opens.set(peerKey, owner);
    }
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    owner.queue.push({ wanted: wantedCandidates, publicKey: state.publicKey, resolve, promise,
      // 直连复用那一发不拆隧道：助手原地更新候选并回 ready，插件只把新候选记成「这一轮在跑的」。
      inPlace,
      command: {
        privateKey: state.privateKey, peerKey, peerPublic: candidates, peerLocal: localCandidates,
        listenPort: P2P_PORT, targetPort: Number(options.targetPort) || 0,
      } });
    if (owner.draining) drainPeer(peerKey, owner);
    else pumpOpen(peerKey, owner);
    return promise;
  }

  /** 单 peer 收尾不影响助手与其他手机。 */
  function stopPeer(peerKey) {
    const key = typeof peerKey === 'string' ? peerKey.trim() : '';
    if (!key || !host) return Promise.resolve(null);
    let owner = opens.get(key);
    if (!owner) {
      owner = { active: null, queue: [], draining: false, stopPromise: null };
      opens.set(key, owner);
    }
    discardQueued(owner);
    if (owner.active) {
      clearTimeout(owner.active.timer);
      owner.active.resolve(null);
      owner.active = null;
    }
    const entry = peers.get(key);
    if (entry) entry.dialing = false;
    return drainPeer(key, owner);
  }

  let refreshing = null;
  /** 问一次「打通了没有」；无回执时不每两秒叠加等待者。 */
  function refresh() {
    if (!host) return Promise.resolve(null);
    if (refreshing) return refreshing;
    const current = host;
    const work = new Promise((resolve) => {
      await_(resolve);
      current.statusP2P();
    });
    refreshing = work;
    void work.finally(() => { if (refreshing === work) refreshing = null; });
    return work;
  }

  /**
   * 定时问一次现状。
   *
   * **面板与 `/api/relay/p2p` 读的都是事件更新出来的那张表，而它只会被助手的事件更新** ——
   * 没人问，助手就不报；没人报，面板就永远停在「正在启动」。早先 `refresh()` 写好了却
   * 没有任何调用点（路由与面板都没接），于是这条通道在界面上永远是「正在启动」，
   * 哪怕它其实起得挺好。
   *
   * 只在**已经拉起过隧道**之后才问：没起过时不发，免得给一个必然超时的空转。
   * `unref` 掉，别让这个定时器把进程钉住。
   */
  function watch(intervalMs = 2000) {
    if (polling) return;
    polling = true;
    const tick = () => {
      if (!host) return;
      void refresh();
    };
    timer = setInterval(tick, intervalMs);
    timer.unref?.();
    // 低频用缓存反拨手机：手机暂时连不上电脑时，这是设备主动找它的唯一入口（方案 B）。
    // 定时器 unref 掉，别把进程钉住；`unwatch`/`stop` 会清。
    retryTimer = setInterval(() => {
      try { retryCachedPhones(); } catch { /* 下一轮再来，别让一次异常拖垮轮询 */ }
    }, PHONE_RETRY_INTERVAL_MS);
    retryTimer.unref?.();
    // 起轮询就试一次：电脑刚起来 / 手机已在前台时不必等满一轮。
    queueMicrotask(() => { if (polling && host) retryCachedPhones(); });
  }

  function unwatch() {
    polling = false;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (retryTimer) {
      clearInterval(retryTimer);
      retryTimer = null;
    }
  }

  watchProvision();

  return {
    start,
    stop,
    stopPeer,
    status,
    open,
    refresh,
    watch,
    unwatch,
    exchange,
    setEnabled,
    retryCachedPhones,
    forgetDevice,
    forgetAllPhones,
    /** 测试缝：直接喂一条助手事件（真实路径是子进程 stdout）。 */
    _event: handleEvent,
    constants: { P2P_PORT },
    stateKeys: STATE,
  };
}

module.exports = { createP2PSession, STATE, P2P_PORT };
