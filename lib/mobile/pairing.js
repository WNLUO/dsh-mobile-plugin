// 2026-12-31：v2 配对回包声明 gzip 时 `sendJson` 异步压缩使 `writableEnded` 仍为 false，
//   本来「回包写出才算配对」的判据把换码/换票一并跳过；改为认 `res` 真实写完成再结算。
// 2026-12-16：配对完成时间、换码/作废票据挪到凭据回包真的写出去之后；写失败则留着二维码可重扫。
// 2026-12-17：配对回包重新下发总控 `control` 三格（只服务推送登记，地址目录仍未接）。
// 2026-12-08：配对仍一律发全权档；档位选择已决定不做，不再读 state.pairingTier。
// 2026-11-30：需求变为不接老配对——无 proto 的六位码入口直接拒掉，带票据的二维码照常配。
// 签发成功后记录绑定时间，供二维码自动收起，并发布独立的 IPv6 直连候选。
'use strict';

/**
 * 移动端配对：手机在中转上用自己的二维码票据换到 token 与设备凭据。
 *
 * 路由归宿主不归中转：中转只按实例标识转发；与局域网 `/__lan_pair` 同一件事，签发同样的每设备凭据（T1）。
 *
 * 请求体只认协议 v2 的 `{ instanceId, sealed }`：票据就是资格证明，回包里有 token / cookie /
 * 凭据，明文回包等于把长期通行证交给中转；无 proto 的六位码明文不再受理，带 proto 却没 sealed
 * 按过期二维码拒掉；升级桥 / 老会话验签 / 换身份走各自接口，不在这里借壳。
 *
 * 可选 `ticketId`（批量同步导入）取一次性券、配成功后 `consume`，没有就沿用 `state.pairingTicket`。
 */

const { sendJson } = require('../shared/http-util');
const { createPairThrottle, PAIR_RATE_NORMAL } = require('../shared/pair-throttle');
const { openSealedPairRequest, sealPairResponse } = require('../shared/e2ee-pair');
// 档位 → 权限位（唯一真源）。配对时电脑侧选定的档位落在 state.pairingTier，这里展开成数组
// 交给凭据库；缺省 full = 与今天单 token 全给一字不差。
const permissions = require('./permissions.js');
const { tcpDirectTarget, manualCandidate } = require('../relay/lan-network.cjs');

/**
 * 一条入口一份闸门（见 `shared/pair-throttle.js` 头部的取舍说明）。
 *
 * 原来这里是「按来源分桶、错五次锁一分钟」，而这条链路上没有可靠的来源：经中转进来的
 * 请求对端永远是本机回环，客户端自带的来源头又能覆盖它。于是那套机制两头都错 ——
 * 陌生人连错五次把所有人一起锁死，换一个来源头就绕过。现在改成不看来源的全局令牌桶。
 */
const throttle = createPairThrottle();

/** 配对请求的线上上限：明文 16KB 按信封 4/3 放大（§8.3(9)）。超了就按畸形请求处理。 */
const PAIR_MAX_BODY = Math.ceil(16 * 1024 * 4 / 3);

/** 测试用：把闸门重置成满桶。 */
function resetPairLocks() {
  throttle.reset();
}

/**
 * 请求方地址，**只用于审计日志与设备记录**，不参与任何限流判定。
 *
 * 不再读 `x-real-ip`：那个值决定不了任何事，留着只会让日志和凭据记录说谎。局域网那条
 * 用的是连接对端（手机上真实的局域网地址，还有用）；经中转那条对端就是本机，本来没有
 * 信息量，记本机也不算错。
 */
function clientIp(req) {
  return (req && req.socket && req.socket.remoteAddress) || '';
}

/**
 * 配对码错误 / 策略拒绝统一回同一响应。
 *
 * 分开回等于告诉对方「这个码是真的，只是被拒了」，也就是把一个免费的存在性查询送出去。
 */
function pairDenied(res) {
  sendJson(res, 401, { ok: false, error: '配对码错误' });
}

/**
 * 读请求体。配对体很小（配对码 + 设备元信息），上限给 16KB。
 */
function readBody(req) {
  return new Promise((resolve) => {
    if (!req || typeof req.on !== 'function') {
      resolve({});
      return;
    }
    let raw = '';
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try {
        resolve(JSON.parse(raw || '{}'));
      } catch {
        resolve(null);
      }
    };
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
      // 配对请求的明文上限仍是 16KB；线上多 4/3 是信封那层（§8.3(9)）。
      if (raw.length > PAIR_MAX_BODY) {
        raw = raw.slice(0, PAIR_MAX_BODY);
        req.destroy();
        finish();
      }
    });
    req.on('end', finish);
    req.on('error', finish);
  });
}

/**
 * 构造 `/pair` 的 handler。依赖由 impl.js 注入，与移动端其它路由同一形状。
 *
 * @param {object} deps
 * @param {object} deps.state  宿主状态（instanceId / pairingCode / lanSecret）
 * @param {Function} deps.readJsonBody
 * @param {object} deps.credentials 设备凭据库（issue 接口）
 * @param {object} deps.pairingApproval pairing-policy.js（决定这台机器收不收新设备）
 * @param {(port: number) => Array<object>} [deps.lanCandidates] 直连候选（与 `/connection-info` 同一份）
 * @param {(port: number) => Array<object>} [deps.ipv6Candidates] IPv6 直连候选
 * @param {() => number} [deps.lanPort] 宿主实绑的直连端口（配置端口被占时会换）
 * @param {object} [deps.transferTickets] 一次性券表（transfer-tickets.js）；有它才认 `ticketId`
 * @param {(message: string) => void} deps.log
 */
function createPairHandler(deps) {
  const { state, core, credentials, pairingApproval, lanCandidates, ipv6Candidates, lanPort, transferTickets, log, getHistoryKey, getControl, getPush } = deps;
  /**
   * 配对成功之后换掉配对码与票据（§5.1）。
   *
   * **两件必须同一个动作**：只换码不换票据，那张截图里的票据依旧能配一次；只换票据不换码，
   * 旧码在旧形状那条路上依旧能配。所以这里是一个回调，由装配层一次做完（写状态 + 同步
   * 旁路），而不是在这里分两步。
   *
   * 传 null 表示不换（测试或旧装配方）。换不动不该让已经签发的配对失败 —— 用户手上已经
   * 拿到凭据了，回滚反而更糟；记一行日志就够。
   */
  const rotatePairing = typeof deps.rotatePairing === 'function' ? deps.rotatePairing : null;

  // ⚠️ 签名必须是 `(req, res)` **两个**参数：宿主 webServer 就是 `handler(req, res)` 调的。
  // 写成 `(_ctx, req, res)` 会把 res 挤成 undefined，而 sendJson 的 catch 会把那个
  // TypeError 当成「连接已关闭」吞掉——既没报错也没回包，请求永久挂住（/health 踩过）。
  /** 签发这张券的设备还在不在（查不到凭据库时按还在处理，别把正常配对挡死）。 */
  function issuerStillPaired(instanceId, deviceId) {
    try {
      if (!credentials || typeof credentials.listDevices !== 'function') return true
      const rows = credentials.listDevices(instanceId) || []
      return rows.some((row) => String((row && row.deviceId) || '') === String(deviceId))
    } catch { return true }
  }

  return async function handlePair(req, res) {
    // 闸门：不看来源，满了直接 429 + retry-after，不排队也不硬锁。
    const gate = throttle.take();
    if (!gate.allowed) {
      res.setHeader?.('retry-after', String(gate.retryAfterSec));
      sendJson(res, 429, { ok: false, error: '尝试过于频繁，请稍后再试' });
      return;
    }

    const body = await readBody(req);
    if (!body || typeof body !== 'object') {
      sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' });
      return;
    }

    const ip = clientIp(req);
    const instanceId = String(state.instanceId || '');

    // ── 形状判定 ──────────────────────────────────────────────────
    //
    // 有 `sealed` 就是协议 v2；没有就是不再受理的老形状（含无 proto 的六位码）。
    // 官方二维码都带票据，配对只会走 sealed 这一条。
    const sealed = typeof body.sealed === 'string' ? body.sealed.trim() : '';
    const isSealedShape = sealed !== '';

    // ── 可猜形状的收口（§10.4(d)）─────────────────────────────────
    //
    // 新 App 已经没有手输这条路了：二维码里带着票据，扫到就走 `sealed`。所以「认得协议、
    // 却还带着六位码」只可能是一张过期的旧二维码（截图、面板重开之前的那份）。这个形状
    // 的码是逐位可试的，没有必要继续为它开门 —— 直接让它重扫当前那张。
    //
    // **判据是请求里带没带 `proto`，不是版本号**：版本号在 OTA 里并不一定变（热更换的是 JS，
    // App 版本还是那个），拿它当判据会把人判错。不带 proto 的六位码形状在下面一并不再受理。
    if (!isSealedShape && body.proto !== undefined) {
      sendJson(res, 400, {
        ok: false,
        code: 'legacy-pairing-retired',
        error: '这张二维码已过期，请重新扫一下电脑面板上当前的二维码',
      });
      return;
    }

    let supplied;
    let issuedExtra;
    let pairKey = null;
    // 这次配对若用的是一次性券，记下它的 ticketId，配成功后立刻作废；面板票据那条路留 null
    // （它靠 rotatePairing 换码换票据，不是靠这里 consume）。
    let ticketIdToConsume = null;
    if (isSealedShape) {
      // 票据来源：带 ticketId 就从一次性券表取（批量同步导入）；否则沿用面板那张 state 票据。
      const ticketId = typeof body.ticketId === 'string' ? body.ticketId.trim() : '';
      let ticket = state.pairingTicket;
      if (ticketId) {
        // 券要连同「签发它的是哪台设备」一起看：券没到期，但签发者已经被踢掉（单台吊销或
        // 「撤销全部设备」）时，这张券不能再把新设备放进来。
        const entry = transferTickets && typeof transferTickets.resolveEntry === 'function'
          ? transferTickets.resolveEntry(instanceId, ticketId)
          : null;
        ticket = entry ? entry.ticket
          : (transferTickets && typeof transferTickets.resolve === 'function' ? transferTickets.resolve(instanceId, ticketId) : null);
        if (ticket && entry && entry.issuedBy && !issuerStillPaired(instanceId, entry.issuedBy)) {
          log('pair ticket issuer no longer paired:', entry.issuedBy);
          ticket = null;
        }
        // 券不存在 / 过期 / 已用：与「配对码错误」同形拒绝，不给探测空间。
        // 券不存在 / 过期 / 已用：与「配对码错误」不同，这里可以点明 —— 券是不可猜的随机串
        // （不像六位配对码能逐位试），明说「用过或过期，请另一台手机重新导出」不给出探测空间，
        // 又能让批量导入方一眼知道该干什么，而不是对着一句「配对码错误」去重扫。
        if (!ticket) {
          throttle.noteFail();
          sendJson(res, 401, {
            ok: false,
            code: 'transfer-ticket-invalid',
            error: '这个二维码已被使用或已过期，请让导出方那台手机重新导出后再扫',
          });
          return;
        }
        ticketIdToConsume = ticketId;
      }
      const opened = openSealedPairRequest({
        ticket,
        instanceId,
        sealed,
        claimedInstanceId: typeof body.instanceId === 'string' ? body.instanceId : '',
      });
      if (!opened.ok) {
        // 解不开就是「配对失败」，不回细节 —— 与「配对码错」同形，不给探测空间。
        // 日志只记判别位（票据在不在、实例号对不对得上），不落票据与实例号本身，方便事后分
        // 「码本身不对」和「旁路 / 主进程两侧不一致」。
        const claimed = typeof body.instanceId === 'string' ? body.instanceId.trim() : '';
        log(`pair: sealed open failed ticketSet=${ticket ? 1 : 0} claimedSet=${claimed ? 1 : 0} claimedMatches=${!claimed || claimed === instanceId ? 1 : 0}`)
        throttle.noteFail();
        pairDenied(res);
        return;
      }
      supplied = opened.device;
      issuedExtra = { deviceKey: opened.deviceKey, keyId: opened.keyId };
      pairKey = opened.pairKey;
    } else {
      // 需求变为不接老配对：无 proto 的六位码入口会新产生明文会话，官方二维码都带票据，
      // 这个入口直接拒掉，提示用当前二维码重新扫。码的真假不再校验，不给逐位试码的余地。
      sendJson(res, 400, {
        ok: false,
        code: 'pairing-code-retired',
        error: '六位配对码已停用，请用电脑面板上当前的二维码重新扫',
      });
      return;
    }

    // 还要宿主自己的策略点头：'deny' 就是明确不收新设备。
    const decision = pairingApproval.evaluate(state.pairingPolicy, supplied);
    if (!decision.approved) {
      // 被拒的尝试同样要记数，否则猜对码但被策略拒的一方可以无限重试。
      // 这是「真被策略拒」，与解票失败要分得开（后者走上面的 sealed open failed）。
      log(`pair: approval denied by policy=${decision.policy}`)
      throttle.noteFail();
      pairDenied(res);
      return;
    }

    // 只有真正放行才清零并回满档。
    throttle.noteSuccess();

    const device = {
      ...Object.fromEntries(Object.entries(supplied).filter(([, value]) => value !== undefined)),
      ip,
    };

    let issued;
    try {
      // 配对一律发全权档：档位选择在产品上已决定不做（多一档要改界面、也挡不住有心人），
      // 要收窄只能解绑这台设备。`issuedExtra` 里本来可能有协议 v2 的密钥材料
      // （sealed 那条路），这里合并进去，不覆盖。
      const grantedPermissions = permissions.permissionsForTier('full');
      issued = credentials.issue(instanceId, device, '', undefined, { ...(issuedExtra || {}), permissions: grantedPermissions });
    } catch (error) {
      log('pair issue failed:', error && error.message);
      sendJson(res, 500, { ok: false, error: 'internal error' });
      return;
    }

    /**
     * 配对完成回调一律等这条响应的 finish 事件再结算（客户端提前断开则只 close、不 finish，
     * 留着二维码可重扫）。2026-12-31：v2 加密配对回包在客户端声明 gzip 时走 `sendJson` 的
     * 异步压缩，同步检查 `writableEnded` 会因为还没写完而判为 false，把换码/换票静默跳过、
     * 旧二维码仍可复用；直接认 `finish` 后两条路（同步写 / 异步 gzip）都只在真送出后换码。
     * 假 res 不发 finish（单测）时按 `writableEnded` 兜底，行为不变。
     */
    const markPaired = () => {
      if (typeof res.writableEnded === 'boolean' && res.writableEnded === false) return;
      state.lastPairingAt = Date.now();
      if (ticketIdToConsume && transferTickets && typeof transferTickets.consume === 'function') {
        try {
          transferTickets.consume(instanceId, ticketIdToConsume);
        } catch (error) {
          log('pair ticket consume failed:', error && error.message);
        }
      } else if (rotatePairing) {
        try {
          rotatePairing();
        } catch (error) {
          log('pair rotate failed:', error && error.message);
        }
      }
    };

    // 三样给的是**同一枚**（§3.2 的 T1 口径）：`token`（`Authorization: Bearer`）、
    // `cookie`（中转路由用的那张）与 `deviceCredential` 全等于刚签发的每设备凭据。
    //
    // 不再另签一张全局 HMAC Bearer：那张有效期一年、不带设备身份，发出去就吊销不掉 ——
    // 而「单台吊销」正是 T1 存在的理由。一枚凭据既是通行证、又能在库里查到。
    // 老 App 把整串当不透明串存起来，三段形状没变，它不需要改。
    const token = issued.credential;
    const cookieValue = issued.credential;
    const hostPlatform = pairingApproval.hostPlatform().platform;
    // 宿主自己那批直连候选随配对一起回给手机：手输公网地址（域名 / 公网 IP）配对时没有
    // 二维码，这是手机拿到内网地址的唯一机会。回家后那个公网地址若打不通（路由器不支持
    // 回环 / 域名只在外网解析），手机可以靠这批候选找到这台机器，否则只能删设备重配。
    // 语义与 `/connection-info` 那份一致（`advertisedCandidates`：有私网只给私网），
    // 关闭局域网只隐藏 IPv4，独立的 IPv6 监听仍可作为直连候选。
    const port = typeof lanPort === 'function' ? lanPort() : state.lanPort
    const directCandidates = state.lanEnabled && typeof lanCandidates === 'function'
      ? lanCandidates(port).map((candidate) => candidate.url).filter(Boolean)
      : []
    const v6Candidates = port > 0 && typeof ipv6Candidates === 'function'
      ? ipv6Candidates(port).map((candidate) => candidate.url).filter(Boolean)
      : []
    // 历史 blob 的实例密钥（HK）：只在封包（协议 v2）这条路上产生与下发。明文老路没有
    // 消费者，也不该把它露出去。取值器会惰性生成并落盘（见 relay/core.js）。
    const historyKey = isSealedShape && typeof getHistoryKey === 'function' ? (getHistoryKey() || '') : '';
    // 总控入口与设备令牌：配对成功顺手带给手机。**这是「配过但还没连过一次」那条盲区的补丁**——
    // 原来手机只能从 `/status` 心跳拿令牌，若配对之后、第一次心跳之前电脑就换了地址，那台手机
    // 没有令牌、问不了总控，只能干等。配对本身就是一次成功的连接，顺手把它带过去，手机从此
    // 随时能登记推送。取不到令牌（宿主还没向总控注册）就整格不写，老路径照旧由心跳补。
    const controlInfo = typeof getControl === 'function' ? getControl() : null;
    // 独立推送服务的两格（入口 + 登记令牌）。配了它，手机配完就换成那个服务登记；没配整格不写，
    // App 照旧按上面的 `control` 走。两格**不互相替代**：总控管设备地址，推送服务只管发通知。
    const pushInfo = typeof getPush === 'function' ? getPush() : null;
    const payload = {
      ok: true,
      // 协议版本回给手机：它据此把 `MobileSession.proto` 落盘，之后每条请求按它决定发不发
      // 信封。**握手时定死**，不逐请求协商（协商就等于给中转一个降级开关）。
      proto: isSealedShape ? 2 : 1,
      // 手机存进 Keychain，宿主离线时用它解开中转上的密文 blob。
      ...(historyKey ? { historyKey } : {}),
      // 总控入口 + 设备令牌：手机据此登记推送令牌（见上 `controlInfo`）。
      ...(controlInfo ? { control: controlInfo } : {}),
      // 独立推送服务：配了的话比 `control` 优先（见 app/src/services/push-token.ts 的选择顺序）。
      ...(pushInfo ? { push: pushInfo } : {}),
      instanceId,
      token,
      // cookie 同时放进 body：RN 的 fetch 读不到 Set-Cookie，App 得自己带上。
      cookie: `dsh_lan=${cookieValue}`,
      deviceId: issued.deviceId,
      deviceCredential: issued.credential,
      // 这台设备被授予的权限位（一律全权）。App 落进会话记录。
      permissions: Array.isArray(issued.permissions) ? issued.permissions : permissions.permissionsForTier('full'),
      credentialExpiresAt: issued.expiresAt,
      // 手机拿它对一次时钟（§8.3(7)）：时钟偏太多会被当成重放，而用户完全不知道
      // 「这个 App 连不上」的原因是手机时间不准。
      serverTime: Date.now(),
      // 宿主自己的系统标识，不是手机的。键名**必须是 `hostPlatform`**：App 落盘的就是它
      //（app/src/services/pairApi.ts 读 `body.hostPlatform` 存进 `MobileSession.hostPlatform`），
      // 局域网那条（lan-proxy.js）给的也是它。`hostPlatform()` 回的是 `{platform}` 对象，
      // 整块展开就变成 `platform` —— App 收不到，设备行退回通用图标（真机上少的就是企鹅）。
      ...(hostPlatform ? { hostPlatform } : {}),
      ...(directCandidates.length ? { lanUrls: directCandidates } : {}),
      // 手填的直连地址单独一格：手机把它落到「直连」栏，不从 lanUrls 里猜（lanUrls 里仍
      // 带着它是老手机兼容）。
      ...(() => {
        const direct = state.lanEnabled ? manualCandidate(state.manualLanUrl) : null;
        return direct ? { directUrl: direct.url } : {};
      })(),
      ...(v6Candidates.length ? { ipv6Candidates: v6Candidates } : {}),
      // 「TCP 直连」那一条：设置项 `manualTcpUrl` 里能当裸 TCP 目标的，只此一条（手输配对时手机
      // 没有二维码，这是它拿到这条 TCP 地址的唯一机会）。**始终带这一格**（可为空串），
      // 与 `/connection-info` 同一口径：老手机读到空值按「没有」处理，新手机据此知道宿主报过。
      tcpUrl: tcpDirectTarget(state.manualTcpUrl),
      // 「Cloudflare 兜底隧道」地址：**独立一格**，不塞进 directUrl（它是新线路，不是直连的
      // 变体）。始终带这一格（可为空串），与 `/connection-info` 同一口径：老手机读到空值按
      // 「没有」处理，新手机据此知道宿主报过这条线路。
      cloudflareUrl: typeof state.cloudflareUrl === 'string' ? state.cloudflareUrl : '',
    };

    /**
     * 配对成功只回包送出才算数：真实响应等 finish 事件后再结算，客户端提前断开时只有
     * close 没有 finish，留着二维码可重扫；假 res（单测）没有 on/once，按 writableEnded
     * 同步兜底。2026-12-31 补：sendJson 对 ≥1024 字节且声明 gzip 的配对回包会异步压缩，
     * 同步看 writableEnded 时它还是 false，会把换码/换票静默跳过，旧二维码仍能用。
     */
    const finishPairResponse = () => {
      if (typeof res.once === 'function') {
        let done = false;
        const settle = (written) => {
          if (done) return;
          done = true;
          if (written) markPaired();
        };
        res.once('finish', () => settle(true));
        res.once('close', () => settle(false));
        return;
      }
      markPaired();
    };

    // 新协议的回包必须加密：里面有 token / cookie / deviceCredential，明文回包等于让
    // 中转顺手拿到这台设备未来一年的通行证。
    if (pairKey) {
      try {
        const sealedResponse = sealPairResponse(pairKey, instanceId, payload);
        sendJson(res, 200, sealedResponse);
        finishPairResponse();
      } catch (error) {
        log('pair seal failed:', error && error.message);
        sendJson(res, 500, { ok: false, error: 'internal error' });
      }
      return;
    }
    sendJson(res, 200, payload);
    finishPairResponse();
  };
}

module.exports = {
  createPairHandler,
  resetPairLocks,
  clientIp,
  openSealedPairRequest,
};
