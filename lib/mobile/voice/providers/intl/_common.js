// 国外语音厂商适配器共用的网络细节：超时、取消、HTTP/WS 建连、错误码映射、语言码归一。
// 只被 providers/intl/* 引用，网关不认识这里；凭据不落日志、不进错误信息。
'use strict';

const { WebSocket } = require('ws');

/** 契约里的统一错误码（与 docs/voice-input-contract.md 第二节一致）。 */
const CODES = Object.freeze({
  DISABLED: 'voice-disabled',
  MISSING: 'voice-provider-missing',
  UNAVAILABLE: 'voice-provider-unavailable',
  INVALID_AUDIO: 'voice-invalid-audio',
  TOO_LONG: 'voice-too-long',
  TOO_LARGE: 'voice-too-large',
  QUOTA: 'voice-quota',
  RATE_LIMITED: 'voice-rate-limited',
  TIMEOUT: 'voice-timeout',
  FAILED: 'voice-failed',
  CANCELLED: 'voice-cancelled',
});

/** 网关只认 code；message 给人看，绝不能出现凭据。 */
class VoiceError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'VoiceError';
    this.code = code;
    if (details) Object.assign(this, details);
  }
}

const HTTP_CODE = {
  400: CODES.INVALID_AUDIO,
  401: CODES.UNAVAILABLE,
  402: CODES.QUOTA,
  403: CODES.UNAVAILABLE,
  404: CODES.UNAVAILABLE,
  408: CODES.TIMEOUT,
  413: CODES.TOO_LARGE,
  415: CODES.INVALID_AUDIO,
  422: CODES.INVALID_AUDIO,
  429: CODES.RATE_LIMITED,
  500: CODES.FAILED,
  502: CODES.UNAVAILABLE,
  503: CODES.UNAVAILABLE,
  504: CODES.TIMEOUT,
};

function mapHttpStatus(status) {
  if (HTTP_CODE[status]) return HTTP_CODE[status];
  if (status >= 500) return CODES.FAILED;
  if (status >= 400) return CODES.FAILED;
  return CODES.FAILED;
}

/** 把上游错误正文压成一句人类可读的话，压掉超长正文与可能回显的凭据。 */
function errorDetail(bodyText, secrets) {
  const text = typeof bodyText === 'string' ? bodyText.trim() : '';
  if (!text) return '';
  let detail = text;
  try {
    const json = JSON.parse(text);
    detail =
      (json && json.error && (json.error.message || json.error.code)) ||
      (json && (json.message || json.detail || json.error || json.code)) ||
      text;
  } catch {
    // 不是 JSON 就原样截断
  }
  detail = scrub(String(detail), secrets);
  return detail.length > 200 ? `${detail.slice(0, 200)}…` : detail;
}

/** 去掉消息里出现的凭据片段；适配器抛错前统一过这一道。 */
function scrub(text, secrets) {
  let out = String(text == null ? '' : text);
  for (const secret of secrets || []) {
    if (typeof secret === 'string' && secret.length >= 6) out = out.split(secret).join('[redacted]');
  }
  return out;
}

function httpError(label, status, bodyText, secrets) {
  const detail = errorDetail(bodyText, secrets);
  return new VoiceError(mapHttpStatus(status), `${label}返回 HTTP ${status}${detail ? `：${detail}` : ''}`, { status });
}

function transportError(err, deadline, label, secrets) {
  if (deadline && deadline.timedOut()) return new VoiceError(CODES.TIMEOUT, `${label}超时`);
  if ((deadline && deadline.callerAborted()) || (err && err.name === 'AbortError')) {
    return new VoiceError(CODES.CANCELLED, `${label}已取消`, { cancelled: true });
  }
  return new VoiceError(CODES.FAILED, `${label}网络失败：${scrub(err && err.message, secrets)}`);
}

/** 合并调用方 signal 与本适配器的超时，两者都能中断请求。 */
function deadlineFor(signal, timeoutMs) {
  const timeout = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : null;
  const list = [];
  if (signal) list.push(signal);
  if (timeout) list.push(timeout);
  const combined = list.length === 0 ? null : list.length === 1 ? list[0] : AbortSignal.any(list);
  return {
    signal: combined || undefined,
    callerAborted: () => Boolean(signal && signal.aborted),
    timedOut: () => Boolean(timeout && timeout.aborted),
  };
}

/**
 * 发一个 HTTP 请求并读完正文。
 * @returns {Promise<{status:number, headers:object, text:string, json:any}>}
 */
async function httpRequest(url, options = {}) {
  const { method = 'POST', headers = {}, body, signal, timeoutMs = 30000, label = '语音服务', secrets = [] } = options;
  const deadline = deadlineFor(signal, timeoutMs);
  let res;
  try {
    res = await fetch(url, { method, headers, body, signal: deadline.signal });
  } catch (err) {
    throw transportError(err, deadline, label, secrets);
  }
  let text = '';
  try {
    text = await res.text();
  } catch (err) {
    throw transportError(err, deadline, label, secrets);
  }
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, headers: res.headers, text, json };
}

/** 发请求并要求 2xx；否则按状态码映射成统一错误。 */
async function httpJson(url, options = {}) {
  const res = await httpRequest(url, options);
  if (res.status < 200 || res.status >= 300) throw httpError(options.label || '语音服务', res.status, res.text, options.secrets);
  return res;
}

/** 建 WebSocket；握手阶段的 4xx/5xx 与超时、取消都在这里收口。 */
function openWs(url, options = {}) {
  const { headers = {}, signal, timeoutMs = 15000, label = '语音服务连接', secrets = [] } = options;
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    let settled = false;
    let timer = null;
    const onAbort = () => {
      ws.terminate();
      settle(reject, new VoiceError(CODES.CANCELLED, `${label}已取消`, { cancelled: true }));
    };
    function settle(fn, value) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      fn(value);
    }
    if (signal) {
      if (signal.aborted) {
        ws.terminate();
        reject(new VoiceError(CODES.CANCELLED, `${label}已取消`, { cancelled: true }));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    timer = setTimeout(() => {
      ws.terminate();
      settle(reject, new VoiceError(CODES.TIMEOUT, `${label}超时`));
    }, Math.max(1, timeoutMs));
    if (timer.unref) timer.unref();
    ws.once('open', () => settle(resolve, ws));
    ws.once('unexpected-response', (_req, res) => {
      const status = res && res.statusCode;
      if (res && typeof res.resume === 'function') res.resume();
      ws.terminate();
      settle(reject, httpError(label, status, '', secrets));
    });
    // 只吃掉握手期的错误；连上之后的错误由适配器自己的监听处理。
    ws.once('error', (err) => settle(reject, transportError(err, deadlineFor(signal, 0), label, secrets)));
  });
}

/** 语言码归一：'zh-CN' -> 'zh'，'auto'/空 都当自动。 */
function baseLang(lang) {
  const value = String(lang == null ? '' : lang).trim().toLowerCase();
  if (!value || value === 'auto') return 'auto';
  return value.split(/[-_]/)[0];
}

/** 按映射表翻成厂商语言码；没命中就退回基础码。 */
function localeOf(lang, table) {
  const base = baseLang(lang);
  if (base === 'auto') return 'auto';
  return (table && table[base]) || base;
}

/** 把热词整理成去重、限长的字符串数组；厂商对词条数量与长度都有上限。 */
function cleanHotwords(hotwords, { max = 50, maxLen = 60 } = {}) {
  if (!Array.isArray(hotwords)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of hotwords) {
    if (typeof raw !== 'string') continue;
    const word = raw.trim();
    if (!word || word.length > maxLen) continue;
    const key = word.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(word);
    if (out.length >= max) break;
  }
  return out;
}

/** 把上下文字符串压成各家 prompt 可接受的短文本。 */
function cleanContext(context, maxLen = 400) {
  if (typeof context !== 'string') return '';
  const text = context.replace(/\s+/g, ' ').trim();
  return text.length > maxLen ? text.slice(0, maxLen) : text;
}

function safeLog(log, message) {
  if (typeof log === 'function') {
    try {
      log(message);
    } catch {
      // 日志失败不影响识别
    }
  }
}

function backoff(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(new VoiceError(CODES.CANCELLED, '已取消', { cancelled: true }));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(new VoiceError(CODES.CANCELLED, '已取消', { cancelled: true }));
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** 关闭 WebSocket 并等它真的关上；超时不再等，直接掐断。 */
function closeWs(ws, { code = 1000, graceMs = 1500 } = {}) {
  if (!ws) return Promise.resolve();
  if (ws.readyState === WebSocket.CLOSED) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ws.removeListener('close', finish);
      resolve();
    };
    const timer = setTimeout(() => {
      try {
        ws.terminate();
      } catch {
        // 已经断了
      }
      finish();
    }, graceMs);
    if (timer.unref) timer.unref();
    ws.once('close', finish);
    try {
      ws.close(code);
    } catch {
      ws.terminate();
      finish();
    }
  });
}

/** 等待 WebSocket 关闭，期间保持消息处理；用于 finish() 收尾。 */
function waitForClose(ws, timeoutMs = 5000, signal) {
  return new Promise((resolve, reject) => {
    if (!ws) {
      resolve();
      return;
    }
    let done = false;
    const finish = (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      ws.removeListener('close', onClose);
      if (err) reject(err);
      else resolve();
    };
    const onClose = () => finish(null);
    const onAbort = () => {
      try {
        ws.terminate();
      } catch {
        // 忽略
      }
      finish(new VoiceError(CODES.CANCELLED, '已取消', { cancelled: true }));
    };
    const timer = setTimeout(() => {
      try {
        ws.terminate();
      } catch {
        // 忽略
      }
      finish(null);
    }, Math.max(1, timeoutMs));
    if (timer.unref) timer.unref();
    if (ws.readyState === WebSocket.CLOSED) {
      finish(null);
      return;
    }
    ws.once('close', onClose);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

module.exports = {
  CODES,
  VoiceError,
  httpRequest,
  httpJson,
  openWs,
  baseLang,
  localeOf,
  cleanHotwords,
  cleanContext,
  safeLog,
  scrub,
  backoff,
  closeWs,
  waitForClose,
};
