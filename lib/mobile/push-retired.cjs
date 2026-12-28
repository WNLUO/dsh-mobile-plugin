'use strict';

/**
 * 已下线的推送入口清理。
 *
 * 旧版在首次启动时会向内置推送入口自举，并把入口与两把 key 固化进 relay.json。
 * 该入口下线后，这些机器仍被当成「已配置推送」：通知发不出去，发件箱却按条重试到 24h TTL。
 * 入口已经不可用，旧凭据也没有恢复价值，读盘时一次清掉四个字段与只属于它的发件箱。
 */

const fs = require('node:fs');
const path = require('node:path');
const { dshHome } = require('../shared/paths.js');

const RETIRED_PUSH_HOSTS = Object.freeze(['aihub-app-push.uxu.me']);
const RETIRED_PUSH_FIELDS = Object.freeze(['pushUrl', 'pushSendKey', 'pushRegisterKey', 'pushSecret']);

/** 入口是不是已下线的推送主机（只看主机名，协议、端口与路径不影响判断）。 */
function isRetiredPushUrl(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return false;
  try {
    const host = new URL(raw).hostname.toLowerCase().replace(/\.$/, '');
    return RETIRED_PUSH_HOSTS.includes(host);
  } catch {
    return false;
  }
}

/**
 * 清掉 relay.json 里指向已下线推送主机的入口、凭据与自举秘密。
 * 返回是否确实碰过这份状态；调用方据此决定落盘。
 */
function clearRetiredPushConfig(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return false;
  if (!isRetiredPushUrl(state.pushUrl)) return false;
  for (const key of RETIRED_PUSH_FIELDS) state[key] = '';
  return true;
}

/** 删掉为已下线入口积压的发件箱。运行环境显式指到别的推送入口时，盘上条目仍可能有用，不删。 */
function removeRetiredPushOutbox() {
  const override = typeof process.env.DSH_PUSH_URL === 'string' ? process.env.DSH_PUSH_URL.trim() : '';
  if (override && !isRetiredPushUrl(override)) return false;
  try {
    fs.rmSync(path.join(dshHome(), 'mobile-push-outbox.json'), { force: true });
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  RETIRED_PUSH_HOSTS,
  RETIRED_PUSH_FIELDS,
  isRetiredPushUrl,
  clearRetiredPushConfig,
  removeRetiredPushOutbox,
};
