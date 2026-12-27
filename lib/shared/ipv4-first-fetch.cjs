// 2026-12-21：反馈 6012 —— 下载链路优先 IPv4：DNS 先给 A 记录，连接仍保留 IPv6 兜底，不改宿主全局 DNS 顺序。
'use strict';

/**
 * 下载专用的 fetch 替身：每个请求自己指定 DNS 顺序，先走 IPv4。
 *
 * 为什么不用全局 fetch：反馈 6012 的机器 IPv6 那一侧不通，Node fetch（undici）默认按
 * `verbatim` 顺序取地址，GitHub 一挂就是几分钟；而系统 curl 加 `-4` 几秒就下完。
 * 改 `dns.setDefaultResultOrder` 会影响整个宿主（隧道、移动 API、其它插件），不能那么做；
 * undici 的 Agent 又没进依赖。这里用 Node 自带的 `http/https.request` 发请求，把
 * `lookup` 和 `autoSelectFamily` 挂在**这一条请求**上：
 *   · lookup 把所有地址按 IPv4 在前排好，`autoSelectFamily` 随后先连 IPv4、超时再试 IPv6；
 *   · 本机只有 IPv6（或 A 记录查不到）时 lookup 原样退回系统解析，纯 IPv6 环境照常可用；
 *   · 响应体仍是 web ReadableStream，调用方的 Range 续传、空闲超时、sha256 校验都不受影响。
 *
 * 只认 GET：这条链路是下载。重定向上限 8 次，`accept-encoding: identity` 保证字节数与
 * Content-Length / Content-Range 对得上。
 */

const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const { Readable } = require('node:stream');

const MAX_REDIRECTS = 8;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

/** 稳定的 IPv4 优先排序：两族内部保持解析器给的顺序。 */
function sortIpv4First(addresses) {
  const list = Array.isArray(addresses) ? addresses : [];
  return [
    ...list.filter((item) => item && item.family === 4),
    ...list.filter((item) => !item || item.family !== 4),
  ];
}

/**
 * 生成一个 lookup：解析前先把 IPv4 放前面。
 * `dnsImpl` 只给测试注入，运行时不传。
 */
function makeIpv4FirstLookup(dnsImpl = dns) {
  return function ipv4FirstLookup(hostname, options, callback) {
    const asked = options && typeof options === 'object' ? options : {};
    // autoSelectFamily 会带 all:true 来要全量地址：排好序交给它，IPv6 仍是兜底。
    if (asked.all) {
      dnsImpl.lookup(hostname, { ...asked, all: true, family: 0 }, (error, addresses) => {
        if (error) return callback(error);
        const sorted = sortIpv4First(addresses);
        if (!sorted.length) {
          const notFound = new Error(`解析不到 ${hostname} 的地址`);
          notFound.code = 'ENOTFOUND';
          return callback(notFound);
        }
        callback(null, sorted);
      });
      return;
    }
    // 没开 autoSelectFamily 时只能一次给一个地址：先只问 A 记录，没有才退回系统解析。
    dnsImpl.lookup(hostname, { ...asked, family: 4 }, (error, address, family) => {
      if (!error && address) return callback(null, address, family || 4);
      dnsImpl.lookup(hostname, { ...asked, family: 0 }, callback);
    });
  };
}

const ipv4FirstLookup = makeIpv4FirstLookup();

/** 只给下载用的连接选项：DNS 顺序与 Happy Eyeballs 都绑在这个请求上。 */
function requestOptionsFor(url, headers) {
  const target = url instanceof URL ? url : new URL(url);
  return {
    protocol: target.protocol,
    hostname: target.hostname.replace(/^\[|\]$/g, ''),
    port: target.port || undefined,
    path: `${target.pathname}${target.search}`,
    method: 'GET',
    headers,
    lookup: ipv4FirstLookup,
    autoSelectFamily: true,
  };
}

function normalizeHeaders(input) {
  const out = {};
  if (!input) return out;
  if (typeof input.forEach === 'function' && typeof input.get === 'function') {
    input.forEach((value, key) => { out[key] = value; });
    return out;
  }
  if (Array.isArray(input)) {
    for (const pair of input) out[String(pair[0])] = String(pair[1]);
    return out;
  }
  return { ...input };
}

function hasHeader(headers, name) {
  const wanted = String(name).toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === wanted);
}

function abortReason(signal) {
  if (signal && signal.reason) return signal.reason;
  const error = new Error('请求已取消');
  error.name = 'AbortError';
  return error;
}

/** 发一次请求，收到响应头就返回；重定向由调用方处理。 */
function sendOnce(url, headers, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(abortReason(signal));
      return;
    }
    const transport = url.protocol === 'http:' ? http : https;
    const request = transport.request(requestOptionsFor(url, headers));
    const onAbort = () => request.destroy(abortReason(signal));
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    request.once('error', (error) => { cleanup(); reject(error); });
    request.once('response', (response) => { cleanup(); resolve(response); });
    request.end();
  });
}

/**
 * 把 node 响应包成 fetch 的形状：status / ok / headers.get / web ReadableStream，
 * 以及 fetch 契约里的 `text()` / `arrayBuffer()`。
 *
 * 2026-12-27 修：早先只给了 `body`，而 `lib/tailcat/provision.cjs` 的清单读取走的是
 * `res.text()`、通用下载层走 `res.arrayBuffer()` —— 真机上这条链路直接 `r.text is not a
 * function`，表现为「所有下载源都报清单不符」。测试里的假 fetch 恰好两个方法都有，把这个
 * 缺口盖住了；`toResponse` 因此必须按 fetch 契约补齐这两个方法，而不只是 `body`。
 * 两者都从同一份 `body` 流里读，重复调用不会重新发请求（流读完即已消费）。
 */
function toResponse(response, signal) {
  const status = Number(response.statusCode) || 0;
  const headers = {
    get(name) {
      const value = response.headers[String(name).toLowerCase()];
      return Array.isArray(value) ? value.join(', ') : value == null ? null : String(value);
    },
  };
  const onAbort = () => response.destroy(abortReason(signal));
  if (signal) signal.addEventListener('abort', onAbort, { once: true });
  response.once('close', () => {
    if (signal) signal.removeEventListener('abort', onAbort);
  });
  const body = Readable.toWeb(response);
  /** 消费整份响应体；`body` 已被读过时这里会抛，调用方按「读不到」处理即可。 */
  const readAll = async () => {
    const chunks = [];
    for await (const chunk of body) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return Buffer.concat(chunks);
  };
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: response.statusMessage || '',
    headers,
    body,
    text: async () => (await readAll()).toString('utf8'),
    arrayBuffer: async () => {
      const bytes = await readAll();
      const view = new ArrayBuffer(bytes.length);
      new Uint8Array(view).set(bytes);
      return view;
    },
  };
}

/**
 * 下载用 fetch：签名只覆盖这条链路实际用到的部分（GET、headers、signal）。
 * 行为对齐全局 fetch：自动跟随重定向、非 2xx 交给调用方判断。
 */
async function ipv4FirstFetch(input, init = {}) {
  const headers = normalizeHeaders(init.headers);
  if (!hasHeader(headers, 'user-agent')) headers['user-agent'] = 'node';
  if (!hasHeader(headers, 'accept')) headers.accept = '*/*';
  if (!hasHeader(headers, 'accept-encoding')) headers['accept-encoding'] = 'identity';
  let url = new URL(typeof input === 'string' ? input : input.url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`不支持的下载协议：${url.protocol}`);
  }
  let response = await sendOnce(url, headers, init.signal);
  let redirects = 0;
  while (REDIRECT_STATUS.has(Number(response.statusCode)) && response.headers.location) {
    if (redirects >= MAX_REDIRECTS) {
      response.destroy();
      throw new Error('下载重定向次数过多');
    }
    redirects += 1;
    const next = new URL(response.headers.location, url);
    response.destroy();
    if (next.protocol !== 'http:' && next.protocol !== 'https:') {
      throw new Error(`不支持的下载协议：${next.protocol}`);
    }
    url = next;
    response = await sendOnce(url, headers, init.signal);
  }
  return toResponse(response, init.signal);
}

module.exports = { ipv4FirstFetch, ipv4FirstLookup, makeIpv4FirstLookup, sortIpv4First, requestOptionsFor };
