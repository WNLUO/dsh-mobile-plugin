// 2026-12-07：判据状态增加 browser-disabled（宿主禁止浏览器访问），照样落盘、照样算新鲜。
// 2026-11-29：回环判据落盘的纯函数：新鲜度与形状校验，落盘由装配层做。
// 2026-11-29：只认 ok / blocked；未知状态与陈旧证据都不回填，免得把旧判据当现状。
'use strict';

/** 运行时落盘字段：手机配置口不开放，只在装配层写回 relay.json 的 state。 */
const FIELD = 'loopbackVerdict';
/** 超过这个年龄的判据不再当现状，重启后按它决定要不要回填。 */
const FRESH_MS = 10 * 60 * 1000;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 空判据每次都新建，调用方就地改了也不污染下一次。 */
function emptyVerdict() {
  return { state: '', reason: '', at: 0 };
}

/**
 * 只收形状合规的 ok / blocked / browser-disabled 判据。
 * reason 不是字符串就归空，at 不是正整数就归 0 —— 宁可丢细节，也不把坏值带进落盘字段。
 */
function normalize(raw) {
  if (!isPlainObject(raw)) return null;
  if (raw.state !== 'ok' && raw.state !== 'blocked' && raw.state !== 'browser-disabled') return null;
  return {
    state: raw.state,
    reason: typeof raw.reason === 'string' ? raw.reason : '',
    at: Number.isInteger(raw.at) && raw.at > 0 ? raw.at : 0,
  };
}

/** 十分钟为界：正好 FRESH_MS 算新鲜，多一毫秒就算陈旧。 */
function fresh(verdict, now) {
  if (!verdict || (verdict.state !== 'ok' && verdict.state !== 'blocked' && verdict.state !== 'browser-disabled')) return false;
  if (!(verdict.at > 0)) return false;
  if (!Number.isFinite(now) || now < verdict.at) return false;
  return now - verdict.at <= FRESH_MS;
}

/** 落盘补丁只带这一个运行时字段；没有可用判据就写空形状，不写 null。 */
function patchOf(snapshot) {
  return { [FIELD]: normalize(snapshot) || emptyVerdict() };
}

/**
 * 重启恢复：新鲜则回填判据，陈旧 / 缺失 / 形状坏了都清掉。
 * note 是可选的，装配层没带它时只返回结果，不因此抛错。
 */
function restore(state, note, now) {
  const verdict = normalize(state && state[FIELD]);
  if (verdict && fresh(verdict, now)) {
    if (typeof note === 'function') note(verdict);
    return verdict;
  }
  if (typeof note === 'function') note(null);
  return null;
}

module.exports = {
  FIELD,
  FRESH_MS,
  normalize,
  fresh,
  patchOf,
  restore,
  get EMPTY() { return emptyVerdict(); },
};
