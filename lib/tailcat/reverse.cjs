// 2026-12-27：反向 Tailcat 实验通道状态与生命周期（docs/reverse-tailcat-contract.md §4）。
// 2026-12-27：心跳补出非秘密 clientPublicKey / allowedClients，供手机起 Server 填白名单。
'use strict';

/**
 * 反向 Tailcat 的插件侧会话：把「开关 / 首次交接 / 助手事件 / 吊销收尾」接在一起。
 *
 * 四格状态（`reverseTailcatEnabled` / `reverseTailcatClientKey` / `reverseTailcatServerAddress` /
 * `reverseTailcatEpoch`）经 wiring 的 `writeState` 落到 0600 `relay.json`；`tc…` 与 `privkey:…`
 * 是 bearer 密钥材料，只在受鉴权通道里按需下发，绝不进日志、诊断或明文请求头。
 *
 * 只有一个助手进程：反向命令借正向会话的同一个 host 句柄写 stdin，不另起进程。
 * 开关关闭、设备吊销时都发 `reverseStop` 并清状态，让旧 `tc…` 与私钥立即失效。
 */

const crypto = require('node:crypto');

/** 与 host-process.cjs 同口径的严校验（公钥非秘密，私钥与地址绝不打印）。 */
const ADDRESS = /^tc[\x21-\x7e]{0,4095}$/;
const PRIVATE_KEY = /^privkey:[0-9a-f]{64}$/;
const CLIENT_KEY = /^nodekey:[0-9a-f]{64}$/;
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

const STATE = {
  enabled: 'reverseTailcatEnabled',
  clientKey: 'reverseTailcatClientKey',
  serverAddress: 'reverseTailcatServerAddress',
  epoch: 'reverseTailcatEpoch',
  deviceId: 'reverseTailcatDeviceId',
};

const EMPTY_STATUS = Object.freeze({
  state: 'stopped',
  path: 'unknown',
  relay: '',
  epoch: '',
  sessions: 0,
  streams: 0,
  error: '',
});

/** 从 X25519 私钥推出 `nodekey:` 公钥，用来核对手机带回来的 clientPublicKey。 */
function publicOfPrivateKey(privateKey) {
  const text = String(privateKey || '');
  if (!PRIVATE_KEY.test(text)) return '';
  try {
    const key = crypto.createPrivateKey({
      key: Buffer.concat([X25519_PKCS8_PREFIX, Buffer.from(text.slice('privkey:'.length), 'hex')]),
      format: 'der',
      type: 'pkcs8',
    });
    const spki = crypto.createPublicKey(key).export({ format: 'der', type: 'spki' });
    return `nodekey:${spki.subarray(spki.length - 32).toString('hex')}`;
  } catch {
    return '';
  }
}

function cleanText(value, max = 512) {
  return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);
}

/**
 * @param {object} options
 * @param {() => object} options.readState 读 relay.json 的内存状态
 * @param {(patch: object) => boolean} options.writeState 写回并落盘（0600）
 * @param {() => object|null} options.getHost 取正向会话当前持有的助手句柄
 * @param {(message: string) => void} [options.log] 诊断日志（不许含密钥材料）
 */
function createReverseTailcat(options = {}) {
  const readState = typeof options.readState === 'function' ? options.readState : () => ({});
  const writeState = typeof options.writeState === 'function' ? options.writeState : () => false;
  const getHost = typeof options.getHost === 'function' ? options.getHost : () => null;
  const log = typeof options.log === 'function' ? options.log : () => {};

  let live = { ...EMPTY_STATUS };
  let publicKey = '';
  let pendingHandoff = null;
  let keysRequested = false;

  function persist(patch) {
    try {
      return writeState(patch) !== false;
    } catch (error) {
      log(`反向隧道：写配置失败 ${error && error.message ? error.message : error}`);
      return false;
    }
  }

  function snapshot() {
    let state = {};
    try { state = readState() || {}; } catch { state = {}; }
    const enabled = state[STATE.enabled] === true;
    const address = typeof state[STATE.serverAddress] === 'string' ? state[STATE.serverAddress] : '';
    const epoch = typeof state[STATE.epoch] === 'string' ? state[STATE.epoch] : '';
    const clientKey = typeof state[STATE.clientKey] === 'string' ? state[STATE.clientKey] : '';
    const deviceId = typeof state[STATE.deviceId] === 'string' ? cleanText(state[STATE.deviceId], 128) : '';
    return {
      enabled,
      state: enabled ? live.state : 'stopped',
      error: enabled ? live.error : '',
      address: enabled && ADDRESS.test(address) ? address : '',
      epoch: enabled ? cleanText(epoch, 128) : '',
      clientKey: PRIVATE_KEY.test(clientKey) ? clientKey : '',
      path: enabled ? live.path : 'unknown',
      relay: enabled ? live.relay : '',
      sessions: enabled ? live.sessions : 0,
      streams: enabled ? live.streams : 0,
      publicKey: enabled ? publicKey || publicOfPrivateKey(clientKey) : '',
      deviceId: enabled ? deviceId : '',
    };
  }

  /** 交给心跳与事件流快照的稳定字段（`address` 是 tc… 密钥材料，只在受鉴权通道返回）。 */
  function status() {
    const s = snapshot();
    return {
      enabled: s.enabled,
      state: s.state,
      error: s.error,
      path: s.path,
      relay: s.relay,
      epoch: s.epoch,
      address: s.address,
      publicKey: s.publicKey,
      clientPublicKey: s.publicKey,
      allowedClients: s.publicKey ? [s.publicKey] : [],
      deviceId: s.deviceId,
    };
  }

  function resetLive() {
    live = { ...EMPTY_STATUS };
    publicKey = '';
    pendingHandoff = null;
    keysRequested = false;
  }

  function sendStart() {
    const host = getHost();
    const s = snapshot();
    if (!host || typeof host.startReverse !== 'function') return false;
    if (!s.enabled || !s.address || !s.clientKey || !s.epoch) return false;
    try {
      host.startReverse({ address: s.address, privateKey: s.clientKey, epoch: s.epoch });
      return true;
    } catch (error) {
      live.state = 'error';
      live.error = error && error.message ? cleanText(error.message) : 'invalid-reverse-config';
      return false;
    }
  }

  /** 助手进程（重）启动后调一次：开关开着就补发密钥请求或 start。 */
  function sync() {
    const s = snapshot();
    if (!s.enabled) return;
    if (!s.clientKey) {
      const host = getHost();
      if (!keysRequested && host && typeof host.newKeysReverse === 'function') {
        keysRequested = true;
        host.newKeysReverse();
      }
      return;
    }
    if (!publicKey) publicKey = publicOfPrivateKey(s.clientKey);
    if (!sendStart() && s.address && s.epoch && s.clientKey) {
      const host = getHost();
      if (host && typeof host.newKeysReverse === 'function') host.newKeysReverse();
    }
  }

  function handleEvent(event) {
    if (!event || typeof event.event !== 'string') return;
    switch (event.event) {
      case 'reverseReady':
      case 'reverseStatus':
        live = {
          state: cleanText(event.state, 64) || 'stopped',
          path: cleanText(event.path, 32) || 'unknown',
          relay: cleanText(event.relay, 512),
          epoch: cleanText(event.epoch, 128),
          sessions: Number.isSafeInteger(event.sessions) ? event.sessions : 0,
          streams: Number.isSafeInteger(event.streams) ? event.streams : 0,
          error: cleanText(event.error, 512),
        };
        // Go 回显的代次与手机交接一致时才更新，避免脏事件改写持久化状态。
        if (live.epoch && snapshot().epoch && live.epoch !== snapshot().epoch) live.error = 'reverse-epoch-mismatch';
        break;
      case 'reverseStopped':
        resetLive();
        break;
      case 'reverseKeys': {
        if (!PRIVATE_KEY.test(String(event.private)) || !CLIENT_KEY.test(String(event.public))) return;
        if (!snapshot().enabled) return; // 关闭/吊销后迟到的回执不得把密钥写回
        keysRequested = false;
        publicKey = event.public;
        const current = snapshot();
        if (current.clientKey !== event.private) {
          // 助手重新生成了密钥：旧手机白名单立刻失效。旧地址非空时先停掉在途反向会话，
          // 再清掉旧交接材料，避免残留会话带着旧 tc… 继续拨号。
          if (current.address) {
            const host = getHost();
            try {
              if (host && typeof host.stopReverse === 'function') host.stopReverse();
            } catch (error) {
              log(`反向隧道：换钥匙停止失败 ${error && error.message ? error.message : error}`);
            }
          }
          persist({
            [STATE.clientKey]: event.private,
            ...(current.address ? { [STATE.serverAddress]: '', [STATE.epoch]: '' } : {}),
          });
        }
        if (pendingHandoff && publicKey === pendingHandoff.clientPublicKey) {
          const handoff = pendingHandoff;
          pendingHandoff = null;
          setHandoff(handoff, handoff.deviceId);
        }
        break;
      }
      default:
        break;
    }
  }

  /** 开关：关就发 reverseStop 并清四格状态；开则备好密钥、有交接材料就起反向连接。 */
  function setEnabled(enabled) {
    const next = Boolean(enabled);
    if (!next) {
      return stopAndClear({ [STATE.enabled]: false });
    }
    if (!persist({ [STATE.enabled]: true })) return false;
    sync();
    return true;
  }

  /** 吊销设备 / 开关关闭：发 reverseStop、清内存状态并轮换密钥材料。 */
  function stopAndClear(patch = {}) {
    const host = getHost();
    try {
      if (host && typeof host.stopReverse === 'function') host.stopReverse();
    } catch (error) {
      log(`反向隧道：停止失败 ${error && error.message ? error.message : error}`);
    }
    resetLive();
    return persist({
      [STATE.enabled]: false,
      [STATE.clientKey]: '',
      [STATE.serverAddress]: '',
      [STATE.epoch]: '',
      [STATE.deviceId]: '',
      ...patch,
    });
  }

  /**
   * 首次交接（复用 `/api/mobile/v1/p2p/rendezvous`）：手机提交自己的
   * `tc…` 地址、代次与设备反向 client 公钥，电脑据此下发 `reverseStart`。
   * clientPublicKey 必须是本机持有的那把公钥，防止错配白名单。
   */
  function setHandoff(handoff, deviceId) {
    const address = handoff && typeof handoff.address === 'string' ? handoff.address.trim() : '';
    const epoch = handoff && handoff.epoch !== undefined && handoff.epoch !== null ? cleanText(handoff.epoch, 128) : '';
    const clientPublicKey = handoff && typeof handoff.clientPublicKey === 'string' ? handoff.clientPublicKey.trim() : '';
    const owner = typeof deviceId === 'string' ? cleanText(deviceId, 128) : '';
    if (!ADDRESS.test(address) || !epoch || !CLIENT_KEY.test(clientPublicKey) || !owner) return false;

    const current = snapshot();
    // 开关必须已由电脑端显式打开；交接只负责提供手机地址，绝不代替用户开开关。
    if (!current.enabled) return false;
    // MVP 一台手机只服务一台设备：首个交接者成为属主，其它设备不得覆盖。
    if (current.deviceId && current.deviceId !== owner) return false;
    const localPublic = current.publicKey || publicOfPrivateKey(current.clientKey);
    if (publicKey && localPublic && localPublic !== clientPublicKey) return false;
    if (localPublic && localPublic !== clientPublicKey) return false;
    publicKey = clientPublicKey;

    if (!persist({ [STATE.serverAddress]: address, [STATE.epoch]: epoch, [STATE.deviceId]: owner })) return false;
    if (!current.clientKey) {
      // 还没拿到私钥：先让助手生成一对，reverseKeys 回执到达后再发 reverseStart。
      pendingHandoff = { address, epoch, clientPublicKey, deviceId: owner };
      const host = getHost();
      if (!keysRequested && host && typeof host.newKeysReverse === 'function') {
        keysRequested = true;
        host.newKeysReverse();
      }
      return true;
    }
    return sendStart();
  }

  /** 控制面吊销设备时调用：清白名单并停反向通道。 */
  function revoke() {
    return stopAndClear();
  }

  return {
    STATE,
    status,
    /** 心跳 / 事件流的契约形状：`{enabled,state,error,path,relay?,epoch?,publicKey?...} | null`（不含 tc… 地址）。 */
    mobileSnapshot: () => {
      const s = status();
      return {
        enabled: s.enabled,
        state: s.state,
        error: s.error,
        path: s.path,
        ...(typeof s.relay === 'string' && /^[A-Za-z0-9_-]{0,32}$/.test(s.relay) && s.relay ? { relay: s.relay } : {}),
        ...(s.epoch ? { epoch: s.epoch } : {}),
        // 设备反向 client 公钥（`nodekey:…`，非秘密）：手机据此填 AllowedClients 起 Server。
        ...(s.publicKey ? {
          publicKey: s.publicKey,
          clientPublicKey: s.publicKey,
          allowedClients: [s.publicKey],
        } : {}),
      };
    },
    handleEvent,
    setEnabled,
    setHandoff,
    sync,
    revoke,
    publicKeyOf: () => snapshot().publicKey,
  };
}

module.exports = { createReverseTailcat, STATE, publicOfPrivateKey };
