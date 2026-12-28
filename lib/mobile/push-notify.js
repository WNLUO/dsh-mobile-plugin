// 2026-12-28：没配推送时启动不再重放盘上旧发件箱（条目原样保留，配好并重启再补发）。
// 2026-12-27：收尾推送正文去掉 ✓/✗ 前缀，只留回答摘要 / 失败原因，两样都没有就留空，通知不显示符号。
// 2026-12-27：没配推送时整条链路不碰——不读会话历史、不发请求、不入发件箱、不留日志（见 deps.enabled）。
// 2026-12-27：退避加抖动；429/503 不再快重试，直接交给发件箱的慢档 —— 别在服务过载时添乱。
// 2026-12-26：在线的那几台手机不进推送名单（它们自己弹本地那条），避免同一轮弹两遍。
// 2026-12-26：完成 / 失败推送带上 fact.endedAt（Unix 毫秒），总控用它拦「旧完成事件收掉新活动」。
// 2026-12-26：完成推送的正文带问题回答摘要（失败带宿主给的原因），符号仍在，整条正文截 200 字。
// 2026-12-26：结算卡 forgetCard（清 outbox 并挡住在途失败回灌）；status 补进程起点 since。
// 2026-12-26：补只读 status（总控目标是否齐、outbox 积压、最近一次尝试/成功/失败），不碰发送语义。
// 2026-12-25：完成 / 待处理帧带稳定 eventId；发不出去的通知进落盘 outbox，按退避重放。
// 2026-12-19：推送交互结构剥掉授权卡的多语言题面与 64KB 图标，别让一条 APNs 载荷超 4KB。
// 2026-12-18：补一个撤销出口（`/push/token/delete`），宿主吊销授权时把推送登记一起撤掉。
// 2026-12-17：随总控设备令牌最小客户端一起恢复；没有令牌时不发，发送失败退避且不阻塞主流程。
// APNs 事件携带精确工作区归属，总控据每台手机的偏好逐设备过滤。
// 2026-12-01：推送失败按退避重试，并把失败原因带进日志；重试放在 post 内，外层在途表语义不变。
'use strict';

const { createPushOutbox } = require('./push-outbox.js');

/**
 * iOS 推送的宿主侧出口：完成 / 失败 / 待处理（审批、提问）发生时，直接请求总控，
 * 由总控调 APNs 送到苹果。
 *
 * 「配没配推送」由 `deps.enabled` 说了算，且必须在最前头判：没配（`DEFAULT_PUSH_URL` 清空之后
 * 的默认态）就整条链路不碰 —— 不读会话历史算摘要、不组帧、不发请求、不写落盘发件箱，也不打
 * 那些「drop 了 / 重试」的日志。这与「配了但令牌还没到」（`target-not-ready`）是两件事：后者要
 * 入队等目标就绪后补发。
 *
 * 走总控而不是中转：中转是「一人一台」（还有大量自建），苹果密钥只能配在总控那一台上。
 * 请求带本机那枚总控设备令牌（与设备注册同一枚，见 `relay/control-token.js`），所以不用再开
 * 别的鉴权面。还没拿到令牌（没连上总控）或总控连不上时，这一帧先入落盘 outbox，
 * 等目标就绪后按退避重放；App 端自己的本地通知通道仍会在它回到前台 / 后台刷新时兜底。
 *
 * ## 声音与分类
 *
 * 推送一律带声音：按事件分级、单会话静音这些开关 App 侧已经整体下线，声音与静音交给系统的
 * 通知设置。通知栏能挂哪些按钮由 `category` 决定（审批 / 提问 / 待处理三类）。
 *
 * ## 去重与可作答
 *
 * 去重账按稳定槽记：卡是 `${sessionId}:card:${rpcId}`（同一张卡的占位 / 真 id 共用一个槽），
 * 轮次是 `${sessionId}:turn:${turn}:${status}`；**只在真的送出去之后**才记：先记账后发的话，
 * 网络抖一下这一次就永久丢了（账上有它，下一次同样的收尾被当成重复吃掉）。短重试也失败时
 * 入落盘 outbox（见 `push-outbox.js`），成功后才删；发不出去留一行 `console.warn`。
 * `/push/send` 的 `eventId` 是持久幂等键：卡带 approvalId（`…:card:${rpcId}:${approvalId}`，
 * 提问为空段），占位 → 真 id 的内容升级必须换 eventId；轮次仍用 turn + status。
 *
 * 卡结算（审批 / 提问已有结论）之后走 `forgetCard`：盘上同卡条目立刻拿掉，并记一个短 TTL
 * 的「已结算」集合 —— 结算瞬间还在途的那一发即使失败，也不能再把这张卡塞回 outbox 重放。
 *
 * 通知栏能不能就地作答只由 `isAnswerable` 判（与 iOS 原生建按钮的条件逐条对齐），判为真的
 * 提问才发 `dsh.question`，其余一律 `dsh.pending`——给了 `dsh.question` 而实际答不动，用户
 * 点按钮就是 400。
 */

const FRAME_TTL_MS = 10_000;
/** 一条推送请求的期限：总控回得慢也不该让宿主这一头一直挂着。 */
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * 发送失败后的重试间隔（1s / 3s / 9s，共重试 3 次，加首次共 4 次尝试）。
 *
 * 一次瞬时抖动就把「把人叫回来」那帧永久丢掉，正是 issue #61 的根因。卡帧本来就有
 * FRAME_TTL_MS / INTERACTION_TTL_MS 去重窗口，重试期间在途帧仍占着 inFlight，成功的那一次
 * 才记账，所以重试不会造成刷屏。间隔写在这里、经 deps 可覆盖，测试里传 0 免得真等十几秒。
 */
const DEFAULT_RETRY_DELAYS_MS = [1_000, 3_000, 9_000];

/**
 * 退避加抖动（±20%）。
 *
 * 不加抖动的话，几百台机器会在同一毫秒醒来重试，把一次瞬时抖动放大成一次自伤式流量尖峰 ——
 * 2026-12-27 那次雪崩里就有这一份。
 */
function jitterOf(delayMs) {
  return Math.max(0, Math.round(delayMs * (0.8 + Math.random() * 0.4)));
}

/**
 * 完成推送正文里回答摘要的上限（按字符数，不是 UTF-16 码元）：通知栏只显示头两行，
 * 摘要给到一百来个字足够判断「这一轮答了什么」，再长也只是被系统折掉。
 */
const TURN_PREVIEW_CHARS = 120;

/**
 * 一条推送正文的总上限：摘要 / 原因都算在内。APNs 一条载荷只有 4KB，
 * 而正文在通知栏里的可读长度本来就有限，超出的部分对用户没有价值。
 */
const TURN_BODY_MAX_CHARS = 200;

/** 折叠空白：摘要里带换行 / 连续空白时，通知栏上会留一片空白，先压成一行。 */
function flattenText(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

/** 按字符截断：`Array.from` 按码点切，emoji 之类的代理对不会被从中间劈开。 */
function clipText(text, max) {
  const chars = Array.from(typeof text === 'string' ? text : '');
  return chars.length <= max ? chars.join('') : chars.slice(0, max).join('');
}

/**
 * 推送载荷里的 intent：只留答题要用的标签。
 *
 * 授权卡的多语言题面（display）和应用图标（subject）是给会话帧用的，一条 APNs 只有 4KB：
 * 图标最多 64KB、说明八门语言加起来也有两三 KB，原样塞进交互结构会把整条通知挤掉。
 * 点开 App 后实时流会把完整帧补回来，通知栏这里只需要能回传的那两个标签。
 */
function pushIntentOf(intent) {
  if (!intent || typeof intent !== 'object' || Array.isArray(intent)) return undefined;
  const out = { ...intent };
  delete out.display;
  delete out.subject;
  return out;
}

/** 卡帧（审批 / 提问）的去重窗口。同一张卡会经 noteAsk（占位 id）→ `approval/asked`（真 id）
 *  各 pushCard 一次，两次共用同一个 rpcId —— 按（会话, rpcId）只放一帧，**但「占位 → 真 id」
 *  那一帧例外**（见 `notifyInteraction`）：那是内容升级，丢了通知上的 approvalId 就是过期的。
 *  30s 覆盖用户来回切会话、卡又重发的时机。 */
const INTERACTION_TTL_MS = 30_000;

/**
 * @param {object} deps
 * @param {() => {baseUrl: string, token: string, instanceId: string}|null} deps.controlTarget
 *   总控的入口与那枚设备令牌；没登记过（没有令牌 / 关了上报）就返回 null，这次不发。
 * @param {() => boolean} [deps.enabled]
 *   这台机器配没配推送（`mobile/push-service.js` 的 `pushConfiguredOf`）。默认恒 true ——
 *   既有用例与「装配层没接这个开关」的场景行为一字不变；为假时整条链路直接返回。
 * @param {number[]} [deps.retryDelaysMs] 发送失败后的退避间隔，测试里传 0 免得真等。
 * @param {(sessionId: string) => Promise<string|null>} [deps.previewOf]
 *   这一轮的回答摘要（宿主侧读一次历史取最后一句）；没接、抛错或超时都当没有，正文退回符号。
 */
function createPushNotifier(deps) {
  const controlTarget = typeof deps.controlTarget === 'function' ? deps.controlTarget : () => null;
  /**
   * 配没配推送。默认恒 true：没接这个取值器的地方（测试、别的装配）照旧走老路，「没配」
   * 这个判据只在装配层拿到了 `pushConfiguredOf` 之后才生效。
   */
  const enabled = typeof deps.enabled === 'function' ? deps.enabled : () => true;
  /**
   * 此刻「开着流」的手机安装号（`mobile/stream-registry.js` 的 `deviceIds`）。
   *
   * 有活着的流 = App 此刻活着，这一轮的收尾会经长连接直接到它手上、自己弹本地通知。
   * 再让苹果推一条就是同一件事弹两遍 —— 通知服务扩展只能把声音去掉，**横幅压不掉**。
   * 没接这个取值器就按「谁都不在线」处理，行为与升级前一致。
   */
  const onlineDeviceIds = typeof deps.onlineDeviceIds === 'function' ? deps.onlineDeviceIds : () => [];
  const instanceIdOf = typeof deps.instanceId === 'function'
    ? deps.instanceId
    : () => '';
  const resolveWorkspaceId = typeof deps.workspaceIdOf === 'function'
    ? deps.workspaceIdOf
    : async () => '';
  const previewOf = typeof deps.previewOf === 'function' ? deps.previewOf : null;
  const retryDelaysMs = Array.isArray(deps.retryDelaysMs)
    ? deps.retryDelaysMs
    : DEFAULT_RETRY_DELAYS_MS;

  /** 没配推送就整条链路不碰。取值器自己抛错时按「配了」处理：宁可多发一次，别把配好的机器静默关掉。 */
  function pushEnabled() {
    try {
      return Boolean(enabled());
    } catch {
      return true;
    }
  }

  async function workspaceIdOf(sessionId) {
    try {
      const value = await resolveWorkspaceId({ sessionId });
      return typeof value === 'string' ? value.trim() : '';
    } catch {
      return '';
    }
  }

  /** 已经发出去的帧：槽 → { at, approvalId? }。卡槽是 `${sessionId}:card:${rpcId}`，
   *  轮次槽是 `${sessionId}:turn:${turn}:${status}`。同一次收尾会被事件流与列表折叠两条路
   *  各观察到一次，中转那边没有去重账，宿主必须自己只放一帧过去。
   *
   *  用 Map 而不是一个槽：好几条会话的卡同时挂着时，单槽会被后一张顶掉，前一张再来一帧就当成
   *  新的、重发一遍。 */
  const sent = new Map();
  /** 正在发送中的槽 → `{ promise }`：同一张卡并发到达时只放一帧出去（那时账还没记上）。 */
  const inFlight = new Map();
  /** 已结算的卡：`${sessionId}:card:${rpcId}` → 结算时刻。短 TTL 内不许再发 / 再入队。 */
  const forgottenCards = new Map();
  /** 本进程这次启动的时刻：last* 只代表「启动以来」，不跨重启。 */
  const since = Date.now();
  /** 推送链路的只读观测：本次进程启动以来最近一次请求 / 成功 / 失败，不参与任何发送判断。 */
  let lastAttemptAt = null;
  let lastSuccessAt = null;
  let lastFailureAt = null;
  let lastFailureReason = null;

  /**
   * 发不出去的通知落盘重放：短重试（`post`）只覆盖十几秒的抖动，插件重启 / 总控令牌还没
   * 拿到 / 长时间断网时交给它。没有给 `outboxFile` 时退成内存队列（测试与未装配场景），
   * 不写任何路径。
   */
  const outbox = createPushOutbox({
    file: typeof deps.outboxFile === 'string' ? deps.outboxFile : '',
    send: (payload) => {
      // 已经在本地结算的卡：重放时直接当已处理，别让一条幽灵通知在结算后又发出去。
      const cardKey = cardKeyOf(payload);
      if (cardKey && isForgottenCard(cardKey)) return Promise.resolve({ ok: true });
      return sendOnce(payload);
    },
    onDelivered: (entry) => {
      const approvalId = entry && entry.payload && entry.payload.interaction
        && typeof entry.payload.interaction.approvalId === 'string'
        ? entry.payload.interaction.approvalId
        : '';
      rememberSent(cardKeyOf(entry.payload) || entry.eventId, approvalId);
    },
    warn: (message, detail) => console.warn(`[dsh-mobile-plugin] ${message}`, detail),
  });

  /** 这条队列条目该记到哪台实例上；总控目标没就绪时还有本机实例号可用。 */
  function currentInstanceId() {
    const target = controlTarget();
    if (target && typeof target.instanceId === 'string' && target.instanceId) return target.instanceId;
    try {
      const value = instanceIdOf();
      return typeof value === 'string' ? value : '';
    } catch {
      return '';
    }
  }

  /** 成功送出之后才记去重账；outbox 重放成功也走这里。 */
  function rememberSent(eventId, approvalId) {
    sent.set(eventId, { at: Date.now(), approvalId: approvalId || '' });
    pruneSent();
  }

  /** 卡片去重槽：同一张卡（会话 + rpcId）的占位 / 真 id 帧共用一个槽，轮次帧用 eventId 自己。 */
  function cardKeyOf(payload) {
    const interaction = payload && payload.interaction;
    if (!payload || typeof payload.sessionId !== 'string'
      || !interaction || typeof interaction.rpcId !== 'string') return '';
    return `${payload.sessionId}:card:${interaction.rpcId}`;
  }

  /** 已结算集合只留最近这一小段：卡帧的去重窗口过了，旧记录不会再有判据价值。 */
  function pruneForgottenCards() {
    const at = Date.now();
    for (const [key, forgottenAt] of forgottenCards) {
      if (at - forgottenAt >= INTERACTION_TTL_MS) forgottenCards.delete(key);
    }
  }

  /** 这张卡是不是刚结算过：在途失败的那一发据此不再回灌 outbox。 */
  function isForgottenCard(cardKey) {
    if (!cardKey) return false;
    const forgottenAt = forgottenCards.get(cardKey);
    if (forgottenAt === undefined) return false;
    if (Date.now() - forgottenAt < INTERACTION_TTL_MS) return true;
    forgottenCards.delete(cardKey);
    return false;
  }

  /**
   * 卡片已经结算（审批 / 提问已有结论）：盘上同卡条目立刻拿掉，并在短 TTL 内挡住它的重发 /
   * 回灌 —— 结算瞬间还在途的那一发可能随后失败，不能让它把刚收掉的卡又塞回 outbox。
   */
  function forgetCard(sessionId, rpcId) {
    if (typeof sessionId !== 'string' || !sessionId) return false;
    if (typeof rpcId !== 'string' || !rpcId) return false;
    const cardKey = `${sessionId}:card:${rpcId}`;
    forgottenCards.set(cardKey, Date.now());
    pruneForgottenCards();
    try {
      outbox.removeWhere((entry) => cardKeyOf(entry.payload) === cardKey);
    } catch { /* 盘上清不掉不影响本地已经结算这件事 */ }
    return true;
  }

  /**
   * 这个 approvalId 是不是桥自己铸的占位。
   *
   * `approvals.js` 在钩子先到、`approval/asked` 还没到时会铸一个 `m-<uuid>` 顶上（真 id 只有宿主
   * 那一侧知道），等 `approval/asked` 到了再换成真的、并把同一张卡重推一次。占位长这样，
   * 真 id 不长这样（宿主给的是它自己的 id）。所以去重账必须能认出这一步「内容升级」。
   */
  function isPlaceholderApprovalId(value) {
    return typeof value === 'string' && value.startsWith('m-');
  }

  /** 这个 key 在 `ttl` 之内已经发出去过。 */
  function recentlySent(key, ttl) {
    const record = sent.get(key);
    return !!record && Date.now() - record.at < ttl;
  }

  /** 账只留最近这一小段：卡帧的 TTL 是最长的那个，更老的记录不会再有判据价值。 */
  function pruneSent() {
    const now = Date.now();
    for (const [key, record] of sent) {
      if (now - record.at >= Math.max(FRAME_TTL_MS, INTERACTION_TTL_MS)) sent.delete(key);
    }
  }

  /**
   * 真发一帧，**成功之后**才记账。
   *
   * 先记账后发是这里最容易犯的错：隧道抖一下（`pushSync` 拒绝 / 还没有 sidecar）那一帧就永久
   * 丢了 —— 账上已经有它，下一次同样的收尾被当成重复吃掉，而中转从来没收到过。所以账只记真正
   * 送出去的那一帧；发不出去的留一行日志，别静默（这类丢失最难查）。重试在 `post` 内部做，
   * 全程这一发还占着 inFlight，成功后才在这里记账。
   */
  function sendFrame(eventId, payload, meta) {
    const sentKey = meta && meta.sentKey;
    // 卡片刚结算：这一发不再上路（真发出去也没有可答的卡了）。
    if (sentKey && isForgottenCard(sentKey)) return Promise.resolve(false);
    // 兜底的那一道：这台机器根本没配推送，就不请求、不入发件箱、也不留日志。
    // 入口处已经问过一次，但从入口读会话历史、组帧到真正上路之间，`enabled` 可能已经变了；
    // 这一道让「一个请求都不发」成立在发帧那一刻，而不是入口那一刻。
    if (!pushEnabled()) return Promise.resolve(false);
    return post(payload).then((result) => {
      // 卡片：不管这一发成没成，盘上同卡的其他 eventId（通常是更旧的占位帧）都不该再发。
      // 在途升级的时序是「占位失败入队 → 真 id 接着发」，如果只在入队前淘汰，占位帧会在
      // 真 id 成功之后才被写进去，这里再兜一次才不会留下过期通知。
      if (sentKey) {
        outbox.removeWhere((entry) => cardKeyOf(entry.payload) === sentKey && entry.eventId !== eventId);
      }
      if (!result.ok) {
        let queued = false;
        // 结算发生在这一发在途的时候：结算已经清过 outbox，这一发失败也不能再塞回去。
        if (!(sentKey && isForgottenCard(sentKey))) {
          try {
            queued = outbox.enqueue({
              eventId,
              instanceId: currentInstanceId(),
              payload,
            });
          } catch { /* 入队失败仍留日志，不让推送把调用方打红 */ }
        }
        console.warn('[dsh-mobile-plugin] push dropped', {
          kind: meta && meta.kind,
          sessionId: meta && meta.sessionId,
          reason: result.reason,
          attempts: result.attempts,
          queued,
        });
        return false;
      }
      // 之前失败留下的同 eventId 条目已经不需要了：这一发直接成功，不能让 outbox 再送一遍。
      outbox.remove(eventId);
      rememberSent(sentKey || eventId, (meta && meta.approvalId) || '');
      return true;
    });
  }

  /**
   * 放一帧出去，并把这一发记在飞行表上：同一张卡在发送期间再来的调用直接拿到这一发（不重发）。
   * 去重账在调用侧判（`recentlySent`），因为「占位 → 真 id」那一次升级要绕过它。
   *
   * `chain` 为真表示这一发必须排在同一张卡的在途那发**之后**：那是内容升级（占位 id → 真 id），
   * 顺序反了通知栏上留的就是过期的占位 id，用户点下去回 409。
   */
  function pushFrame(eventId, payload, meta, chain) {
    // 名单在**入队 / 发送的这一刻**现算：它描述的是「此刻谁在线」。进了落盘发件箱之后这份
    // 名单就跟着帧走了 —— 那一发本来就晚，再按那时的在线情况重算没有意义。
    let excluded = [];
    try { excluded = onlineDeviceIds() || []; } catch { excluded = []; }
    if (Array.isArray(excluded) && excluded.length > 0) {
      payload = { ...payload, excludeDeviceIds: excluded };
    }
    // 在途表按「同一张卡 / 同一轮次」归并：卡片内容升级会换 eventId，但仍是同一张卡，
    // 必须排在占位帧那一发之后，否则通知栏最后留下的是过期的 approvalId。
    const slot = (meta && meta.sentKey) || eventId;
    const pending = inFlight.get(slot);
    if (pending) {
      // 调用侧算 `upgrade` 时可能两帧都还没进在途表（都等在 workspaceIdOf 上）；真正到
      // 这里时上一发已经在飞了。所以在途表自己再判一次「占位 → 真 id」，否则真 id 会被
      // 当成重复直接拿到占位那一发的 promise，永远送不出去。
      const nextApprovalId = (meta && meta.approvalId) || '';
      const chainedUpgrade = isPlaceholderApprovalId(pending.approvalId)
        && nextApprovalId !== ''
        && !isPlaceholderApprovalId(nextApprovalId);
      if (!chain && !chainedUpgrade) return pending.promise;
      const chained = pending.promise.then(() => sendFrame(eventId, payload, meta));
      const entry = { promise: chained, approvalId: (meta && meta.approvalId) || '' };
      inFlight.set(slot, entry);
      void chained.then(() => { if (inFlight.get(slot) === entry) inFlight.delete(slot); });
      return chained;
    }
    const run = sendFrame(eventId, payload, meta);
    const entry = { promise: run, approvalId: (meta && meta.approvalId) || '' };
    inFlight.set(slot, entry);
    void run.then(() => { if (inFlight.get(slot) === entry) inFlight.delete(slot); });
    return run;
  }

  /**
   * 这一轮的回答摘要：拿不到就当没有。取值器没接、抛错、超时、回了非字符串，一律回空串
   * —— 推送是「把人叫回来」的通知，摘要只是锦上添花，读历史失败不能把这条通知本身拖没。
   */
  async function previewTextOf(sessionId) {
    if (!previewOf) return '';
    try {
      const value = await previewOf(sessionId);
      return typeof value === 'string' ? value : '';
    } catch {
      return '';
    }
  }

  /**
   * 收尾推送的正文：完成带一句回答摘要，失败带宿主给的原因，两样都没有时留空（只显示标题）。
   *
   * 消息分类与 eventId 一个字都不动，总控的幂等键不跟着换。正文只用跨语言的事实，不写死
   * 某一门语言 —— 这条推送由系统直接显示，App 没机会再本地化（没有通知服务扩展），而这个
   * 列表在电脑上、读它的手机可能被设成十门语言里的任一门。
   */
  async function turnBodyOf(sessionId, fact) {
    // 失败不读历史：这一轮是错误收尾，宿主已经把原因（message / code）折进事实里了。
    if (fact.status === 'failed') {
      const reason = flattenText(fact.message) || flattenText(fact.code);
      return clipText(reason, TURN_BODY_MAX_CHARS);
    }
    const summary = clipText(flattenText(await previewTextOf(sessionId)), TURN_PREVIEW_CHARS);
    return clipText(summary, TURN_BODY_MAX_CHARS);
  }

  /**
   * 报告一轮收尾。`fact` 是 session-last-turn 的 `lastTurnOf` 形状
   * （{ turn, endedAt, status, ... }），只有 completed / failed 两种值得推。
   */
  async function notifyTurnEnded(sessionId, fact, title) {
    // 没配推送：连历史都不读（摘要那一发要读一次会话历史），整轮收尾直接返回。
    if (!pushEnabled()) return;
    if (!sessionId || !fact || typeof fact.turn !== 'number') return;
    if (fact.status !== 'completed' && fact.status !== 'failed') return;
    // 稳定事件标识：总控用它做持久幂等，宿主重启 / outbox 重放都靠它认出「同一条」。
    const eventId = `${sessionId}:turn:${fact.turn}:${fact.status}`;
    if (recentlySent(eventId, FRAME_TTL_MS)) return;
    // 标题是会话名（用户自己起的），正文是回答摘要 / 失败原因（见 `turnBodyOf`）。
    const body = await turnBodyOf(sessionId, fact);
    const workspaceId = await workspaceIdOf(sessionId);
    // 推给这台实例登记过的全部手机：总控按每台手机保存的偏好逐设备过滤。
    void pushFrame(eventId, {
      title: title || String(sessionId).slice(0, 8),
      body,
      sessionId,
      workspaceId,
      kind: fact.status === 'failed' ? 'failed' : 'completed',
      eventId,
      // 总控用 endedAt 判断「旧完成事件别收掉新活动」：事实里有这个时间才带，别把 undefined
      // 序列化进载荷（那会让总控的 `typeof body.endedAt === 'number'` 判定失真）。
      ...(Number.isFinite(fact.endedAt) && fact.endedAt > 0 ? { endedAt: fact.endedAt } : {}),
    }, { kind: fact.status === 'failed' ? 'failed' : 'completed', sessionId });
  }

  /**
   * 通知栏里这张卡点得动吗 —— **只有这种情况发 `dsh.question`**。
   *
   * 原生那边（iOS `registerQuestionCategory`）只给「单题、单选、1..3 个无描述选项」挂得出
   * 按钮，多题 / 多选 / 带描述 / 带 detail 一律退回「打开」。而这个判定必须在**发帧的这一侧**
   * 就做完：`aps.category` 是随帧发出去的，原生后台拿到一条 `dsh.question` 会按它挂上按钮，
   * 用户点下去宿主只认单题单选的回答 —— 结果是 400。判据与原生逐条对齐。
   */
  function isAnswerable(questions, kind) {
    if (kind !== 'question') return false;
    if (questions.length !== 1) return false;
    const question = questions[0];
    if (!question || question.multiSelect) return false;
    if (question.detail) return false;
    const options = Array.isArray(question.options) ? question.options : [];
    if (options.length < 1 || options.length > 3) return false;
    return options.every((option) => option
      && typeof option.label === 'string' && option.label
      && !option.description);
  }

  /**
   * 报告一张「等你处理」的卡（审批 / 提问 / 计划评审）。
   *
   * 入参 `card` 就是桥里 `cardFrame(entry)` 的产物：审批卡 type 'approval/requested'
   * （rpcId / approvalId / toolName? / reason? / fact? / factHighlight?），
   * 提问卡 type 'question/requested'
   * （rpcId / questions[{id,question,header?,detail?,options?,multiSelect?,intent?}]）。
   * 组出的 `interaction` 是给两端原生挂按钮、把用户答复回传要用的固定结构；`category`
   * 是 iOS 通知类别的名字（App 侧注册同名字符串才会长出按钮）。
   *
   * `hints` 是桥那侧多给的几样东西：`{ fact, factHighlight, title }`。
   * 前两样是审批卡上的展示信息（事实行 / 那一行高亮），通知栏里得原样带上，否则手机在后台
   * 看到的还是没长事实行的那张卡。`title` 是会话名。
   */
  async function notifyInteraction(sessionId, card, hints = {}) {
    // 没配推送：不组帧、不碰发件箱（同一张卡的占位条目淘汰也一并不做）。
    if (!pushEnabled()) return;
    if (!sessionId || !card || typeof card !== 'object') return;
    // 第三参早先就是「标题」一个字符串；现在扩成带提示的对象，字符串按标题认。
    const hint = typeof hints === 'string'
      ? { title: hints }
      : (hints && typeof hints === 'object' ? hints : {});
    const rpcId = typeof card.rpcId === 'string' ? card.rpcId : '';
    if (!rpcId) return;
    const questions = Array.isArray(card.questions) ? card.questions : [];
    const isApproval = card.type === 'approval/requested';
    const planReview = questions.some(
      (q) => q && q.intent && typeof q.intent === 'object' && q.intent.kind === 'plan-review',
    );
    const kind = isApproval ? 'approval' : (planReview ? 'plan-review' : 'question');

    const approvalId = kind === 'approval' && typeof card.approvalId === 'string' ? card.approvalId : '';
    // 同一张卡的去重槽；eventId 带上 approvalId —— 占位 id → 真 id 是一定要换 eventId 的
    // 内容升级，总控的持久幂等按 eventId 认「同一份最终内容」，不能把升级当成重复吃掉。
    // 提问类 approvalId 为空，eventId 末尾留一个空段，形状仍然稳定。
    const cardKey = `${sessionId}:card:${rpcId}`;
    const eventId = `${cardKey}:${approvalId}`;
    // 这张卡已经结算过：结算瞬间重发 / 迟到的帧不再上路，免得收掉的通知又弹回来。
    if (isForgottenCard(cardKey)) return;
    // 同一张卡的第二帧有两种：内容没变的重复（丢掉），和「占位 approvalId 换成真 id」的内容
    // 升级（必须放过去）。后者不能丢：通知上挂的是占位 id 时，用户点「允许」会 409，原生把它
    // 当成「已经答过了」直接撤掉通知，而宿主那张卡还挂着 —— 白点一下。只认这一个方向：
    // 占位 → 真 id 重推；真 id → 别的 id、真 id → 占位都不重推（那是异常，重复推只会打扰）。
    const previous = sent.get(cardKey);
    const pending = inFlight.get(cardKey);
    // 占位帧可能还没发完（sent 账还没记上）真 id 就到了：在途那一发也带 approvalId，
    // 否则升级会被当成普通重复，直接拿到占位那一发的 promise，真 id 永远送不出去。
    const previousId = (previous && previous.approvalId)
      || (pending && pending.approvalId)
      || '';
    const upgrade = isPlaceholderApprovalId(previousId)
      && approvalId !== ''
      && !isPlaceholderApprovalId(approvalId)
      && approvalId !== previousId;
    if (!upgrade && recentlySent(cardKey, INTERACTION_TTL_MS)) return;
    // 同一张卡只留最新的那一帧待重放：插件重启后内存里没有 `previous`，也要把盘上旧的
    // 占位 id 条目换掉，否则真实 id 送到之前可能先弹出一条点不动的旧通知。
    outbox.removeWhere((entry) => cardKeyOf(entry.payload) === cardKey && entry.eventId !== eventId);

    // 一句人话摘要：审批优先用宿主给的 reason（已被桥换成 displayReason 的 zh），
    // 没有就落到与桌面同一句「工具 X 请求越权执行」；提问直接用第一题。
    const summary = kind === 'approval'
      ? (typeof card.reason === 'string' && card.reason
        ? card.reason
        : `工具 ${(typeof card.toolName === 'string' && card.toolName) || '未知工具'} 请求越权执行`)
      : ((questions[0] && typeof questions[0].question === 'string' && questions[0].question) || '有一个问题等你回答');

    const answerable = isAnswerable(questions, kind);
    // 事实行优先用桥给的提示；没给就退回卡帧自带的那一份（`cardFrame` 里也有同样几个字段）。
    const fact = kind === 'approval'
      ? (typeof hint.fact === 'string' && hint.fact ? hint.fact : (typeof card.fact === 'string' ? card.fact : ''))
      : '';
    const factHighlight = !!(hint.factHighlight || card.factHighlight);
    const interaction = {
      kind,
      rpcId,
      sessionId,
      ...(kind === 'approval' && typeof card.approvalId === 'string' && card.approvalId
        ? { approvalId: card.approvalId }
        : {}),
      summary,
      // 事实行：审批卡原来只写给 App 面板，通知栏那张卡拿不到，用户点开前不知道这条要动什么。
      // 跟 `cardFrame` 同一份值（桥已经算好，这里不重算）。
      ...(fact ? { fact } : {}),
      ...(fact && factHighlight ? { factHighlight: true } : {}),
      // 通知栏能不能就地作答：只有原生挂得出按钮的那一种形状才为真（见 `isAnswerable`）。
      answerable,
      ...(kind !== 'approval'
        ? {
          questions: questions.map((q) => ({
            id: q.id,
            question: q.question,
            multiSelect: !!q.multiSelect,
            options: (Array.isArray(q.options) ? q.options : []).map((o) => ({
              label: o && o.label,
              ...(o && o.description ? { description: o.description } : {}),
            })),
            ...(q && q.intent ? { intent: pushIntentOf(q.intent) } : {}),
          })),
        }
        : {}),
    };

    // category 只按「通知栏点不点得动」给：给了 dsh.question 而实际答不动，用户点按钮就是 400。
    const category = kind === 'approval'
      ? 'dsh.approval'
      : (answerable ? 'dsh.question' : 'dsh.pending');
    const workspaceId = await workspaceIdOf(sessionId);
    return pushFrame(eventId, {
      title: hint.title || String(sessionId).slice(0, 8),
      body: summary,
      sessionId,
      workspaceId,
      kind: 'pending',
      category,
      interaction,
      eventId,
    }, { kind, sessionId, approvalId, sentKey: cardKey }, upgrade);
  }

  /**
   * 把一条通知交给总控。返回 `{ ok, reason, attempts }`：
   * - `ok` 为 true 才算送出去，调用方据此记去重账；
   * - `reason` 区分「总控没配 / 请求抛错 / 非 2xx / 超时」，不再是一句笼统的 send-failed；
   * - `attempts` 是实际尝试次数，失败日志里能看出是不是重试过。
   *
   * 瞬时抖动（fetch 抛错、非 2xx、10s 超时）按退避重试；「总控目标没就绪」是配置态、不是
   * 抖动，重试也发不出去，直接放弃。重试留在 post 内部，外层 inFlight 这一发一直占着，
   * 成功前不记去重账，所以重试不会刷屏、也不会被去重吃掉。
   */
  async function postOnce(payload) {
    const target = controlTarget();
    if (!target || !target.baseUrl || !target.token || !target.instanceId) {
      return { ok: false, reason: 'target-not-ready' };
    }
    lastAttemptAt = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    timer.unref?.();
    try {
      const response = await fetch(`${target.baseUrl}/push/send`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-dsh-instance': target.instanceId,
          authorization: `Bearer ${target.token}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!response.ok) return { ok: false, reason: `http-${response.status}` };
      return { ok: true };
    } catch (error) {
      // controller.abort() 触发的失败单独标成 timeout，和连接层的抛错分开。
      if (controller.signal.aborted) return { ok: false, reason: 'timeout' };
      const detail = error && error.message ? String(error.message) : 'unknown';
      return { ok: false, reason: `fetch-error: ${detail}` };
    } finally {
      clearTimeout(timer);
    }
  }

  async function post(payload) {
    let last = { ok: false, reason: 'no-attempt' };
    let attempts = 0;
    for (let attempt = 0; attempt < retryDelaysMs.length + 1; attempt += 1) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, jitterOf(retryDelaysMs[attempt - 1])));
      }
      attempts += 1;
      last = await sendOnce(payload);
      // target-not-ready 是配置态（重试也没用）；429 是服务端明确在喊「退避」——这两种不值得
      // 在这一发里快重试，直接交给落盘发件箱的慢档（分钟级）。
      // 503 仍按瞬时抖动重试：它可能只是链路上某一段打了个嗝。
      if (last.ok || last.reason === 'target-not-ready' || last.reason === 'http-429') break;
    }
    return { ...last, attempts };
  }

  /**
   * 发一帧并记账：这里只更新状态时间戳，`ok` / `reason` 原样返回，调用方的重试与入队
   * 判断一行都不变。`target-not-ready` 也记一次失败（原因就是诊断要的那句），但它没有
   * 真的发请求，所以 `lastAttemptAt` 不跟着走。
   */
  async function sendOnce(payload) {
    const result = await postOnce(payload);
    const at = Date.now();
    if (result && result.ok === true) {
      lastSuccessAt = at;
    } else {
      lastFailureAt = at;
      lastFailureReason = result && result.reason ? String(result.reason) : 'send-failed';
    }
    return result;
  }

  return {
    notifyTurnEnded,
    notifyInteraction,
    /** 卡片结算后由审批 / 提问桥调用：清掉盘上同卡条目，并挡住结算瞬间的在途失败回灌。 */
    forgetCard,
    /** 插件启动时加载 outbox 并重放；由装配层挂在 ctx.effect 上。没配推送就连盘上旧条目也不碰。 */
    startOutbox: () => (pushEnabled() ? outbox.start() : undefined),
    stopOutbox: () => outbox.stop(),
    flushOutbox: (options) => outbox.flush(options),
    outbox,
    /**
     * 只读状态：总控目标是否四项齐全（目标本身 + baseUrl / token / instanceId），
     * outbox 的积压快照，最近一次尝试 / 成功 / 失败，以及本进程这次启动的时刻 `since`。
     * last* 只代表「本次进程启动以来」，不跨重启；只读内存与当前队列，不触发网络、
     * 不落盘、不改任何发送语义。
     */
    status() {
      let target = null;
      try {
        target = controlTarget();
      } catch {
        target = null;
      }
      return {
        since,
        controlReady: Boolean(target && target.baseUrl && target.token && target.instanceId),
        // 这一帧现在打哪儿：'push'（独立推送服务）/ 'control'（总控）/ null（两边都没配）。
        // 切换期的唯一判据 —— 面板上「配了推送服务却是 control」只可能是配置没读到。
        targetVia: target && typeof target.via === 'string' ? target.via : null,
        outbox: outbox.status(),
        lastAttemptAt,
        lastSuccessAt,
        lastFailureAt,
        lastFailureReason,
      };
    },
  };
}

/**
 * `POST /push/token/delete`：撤掉「这台电脑 → 这台手机」的推送登记。
 *
 * 宿主吊销手机授权时调用（见 `mobile/relay-control.js` 的「吊销全部授权」）：凭据撤了、流也
 * 断了，但总控还记着把这台电脑的通知发到那台手机 —— 之后每轮收尾 / 卡片照样弹。入口按设备
 * 幂等；失败只留一行日志：吊销已经在本地生效，不该被总控抖一下挡住。
 */
async function revokePushToken(target, deviceId) {
  if (!target || !target.baseUrl || !target.token || !target.instanceId) return false;
  const device = typeof deviceId === 'string' ? deviceId.trim() : '';
  if (!device) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  timer.unref?.();
  try {
    const response = await fetch(`${target.baseUrl}/push/token/delete`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-dsh-instance': target.instanceId,
        authorization: `Bearer ${target.token}`,
      },
      body: JSON.stringify({ deviceId: device }),
      signal: controller.signal,
    });
    return response.ok;
  } catch (error) {
    console.warn('[dsh-mobile-plugin] push revoke failed', {
      deviceId: device,
      reason: controller.signal.aborted ? 'timeout' : (error && error.message ? String(error.message) : 'unknown'),
    });
    return false;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { createPushNotifier, revokePushToken };
