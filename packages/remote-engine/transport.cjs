// 用途：远程电脑配对、隧道升级、探测与远程控制的客户端协议实现。
// 远程加密传输保留真实 HTTP 代理与非协议页面证据，网络诊断不泄露响应内容。
// 握手超时按「有没有进展」判：升级阶段给一个上限，升级后每收到一条消息就重置沉默窗口，
// 慢网只要还在往前推就一直等，只有彻底没声音的线路才会被判死。
// 2026-11-29：配对回包里的总控订阅凭据（baseUrl/token/historyKey）原样带出，供本机零安装的启动器查线路。
// 2026-12-01：邀请线路为空单独报 REMOTE_NO_ROUTE，与非法邀请和版本不兼容分开。
'use strict';

const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const crypto = require('node:crypto');
const { WebSocket } = require('ws');
const c = require('./crypto.cjs');
// 协议路径与插件宿主一致；宿主模块不进包，这里只保留客户端侧需要的两条路径。
const PAIR_PATH = '/api/mobile/v1/remote-computers/pair';
const TUNNEL_PATH = '/api/mobile/v1/remote-computers/tunnel';

// 版本号是数字但不等于 1 说明对端协议代不同，单独报 REMOTE_VERSION 好让用户看到「去升级」，
// 而不是笼统的身份验证失败。
function parseHandshake(data, binary) {
  try {
    return c.parseMessage(data, binary);
  } catch (error) {
    if (error?.code === 'REMOTE_AUTH' && !binary) {
      let value;
      try { value = JSON.parse(Buffer.from(data).toString('utf8')); } catch { value = null; }
      if (value && typeof value.v === 'number' && value.v !== 1) throw c.error('REMOTE_VERSION', 'Unsupported remote protocol version');
    }
    throw error;
  }
}

function parseInvitation(text) {
  let value = text;
  try {
    if (typeof text === 'string') {
      if (text.length > c.MAX_HANDSHAKE * 2) throw new Error();
      const url = new URL(text.trim());
      if (url.protocol !== 'dshcomputer:' || url.hostname !== 'v1' || (url.pathname && url.pathname !== '/')) throw new Error();
      value = JSON.parse(Buffer.from(url.searchParams.get('data') || '', 'base64url').toString('utf8'));
    }
    if (!value || value.type !== 'dsh-computer' || typeof value.instanceId !== 'string' || !value.instanceId || value.instanceId.length > 128 || typeof value.name !== 'string' || typeof value.ticketId !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(value.ticketId) || !Number.isFinite(value.expiresAt) || !Array.isArray(value.routes) || value.routes.length > 32) throw new Error();
    if (typeof value.version === 'number' && value.version !== 1) throw c.error('REMOTE_VERSION', 'Unsupported computer invitation version');
    if (value.version !== 1) throw new Error();
    c.keyBytes(value.ticket);
    // 其余结构都合法、只是线路为空：这是对方没配出可用线路，不是邀请串无效，单独报码。
    if (value.routes.length < 1) throw c.error('REMOTE_NO_ROUTE', 'No usable route on this computer');
    const routes = value.routes.map((route) => {
      c.endpoint(route, PAIR_PATH);
      if (typeof route.channel !== 'string' || !route.channel || route.channel.length > 32) throw new Error();
      return { url: route.url, channel: route.channel };
    });
    return { type: value.type, version: 1, instanceId: value.instanceId, name: value.name.slice(0, 128), ticketId: value.ticketId, ticket: value.ticket, expiresAt: value.expiresAt, routes };
  } catch (error) {
    if (error?.code === 'REMOTE_VERSION' || error?.code === 'REMOTE_NO_ROUTE') throw error;
    throw c.error('REMOTE_INVITATION', 'Invalid computer invitation');
  }
}

function networkFailure(error, route) {
  if (error?.code?.startsWith('REMOTE_')) return error;
  const protocol = c.endpoint(route, PAIR_PATH).protocol;
  const proxy = protocol === 'https:' ? process.env.HTTPS_PROXY || process.env.https_proxy
    || process.env.HTTP_PROXY || process.env.http_proxy : process.env.HTTP_PROXY || process.env.http_proxy;
  return c.error(proxy ? 'REMOTE_PROXY_CONFIGURED' : 'REMOTE_CONNECT', 'Computer connection failed');
}
function responseFailure(response, bytes) {
  if (response.statusCode === 407) return c.error('REMOTE_PROXY', 'Proxy authentication is required');
  const type = String(response.headers['content-type'] || '');
  if (/text\/html|application\/xhtml\+xml/i.test(type)
    || /^\s*(?:<!doctype\s+html|<html[\s>])/i.test(bytes?.toString('utf8', 0, 256) || '')) {
    return c.error('REMOTE_INTERCEPTED', 'Expected remote protocol but received a web page');
  }
  return null;
}

function post(route, path, instanceId, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const bytes = c.json(body);
    const url = c.endpoint(route, path);
    const request = (url.protocol === 'https:' ? https : http).request(url, { method: 'POST', agent: false, headers: { 'content-type': 'application/json', 'content-length': bytes.length, 'x-dsh-instance': instanceId } }, (response) => {
      const chunks = [];
      let length = 0;
      response.on('data', (chunk) => {
        length += chunk.length;
        if (length > c.MAX_HANDSHAKE * 2) { request.destroy(c.error('REMOTE_AUTH', 'Pair response too large')); return; }
        chunks.push(chunk);
      });
      response.on('error', reject);
      response.on('end', () => {
        const bytes = Buffer.concat(chunks);
        const intercepted = responseFailure(response, bytes);
        if (intercepted) { reject(intercepted); return; }
        if (response.statusCode !== 200) { reject(c.error(response.statusCode === 401 ? 'REMOTE_AUTH' : 'REMOTE_CONNECT', 'Computer pairing was refused')); return; }
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(c.error('REMOTE_AUTH', 'Invalid pair response')); }
      });
    });
    const timer = setTimeout(() => request.destroy(c.error('REMOTE_TIMEOUT', 'Computer pairing timed out')), timeoutMs);
    timer.unref?.();
    request.on('close', () => clearTimeout(timer));
    request.on('error', (err) => reject(networkFailure(err, route)));
    request.end(bytes);
  });
}

async function pairComputer(textOrObject, options = {}) {
  const invite = parseInvitation(textOrObject);
  const deviceKey = c.random();
  const keyId = crypto.randomBytes(8).toString('hex');
  const deviceId = options.deviceId || crypto.randomUUID();
  const nonce = c.random();
  const keys = c.pairKeys(invite.ticket, invite.instanceId, invite.ticketId);
  const aad = (direction) => JSON.stringify(['dsh-computer-pair-v1', invite.instanceId, invite.ticketId, direction]);
  const request = { v: 1, instanceId: invite.instanceId, ticketId: invite.ticketId, sealed: c.sealJson(keys.up, { deviceId, name: options.name || os.hostname(), deviceKey, keyId, nonce }, aad('up')) };
  let lastError;
  for (const route of options.routes || invite.routes) {
    try {
      const response = await post(route, PAIR_PATH, invite.instanceId, request, options.timeoutMs || 10_000);
      if (typeof response.v === 'number' && response.v !== 1) throw c.error('REMOTE_VERSION', 'Unsupported remote protocol version');
      if (response.v !== 1 || !response.ok) throw c.error('REMOTE_AUTH');
      const binding = c.openJson(keys.down, response.sealed, aad('down'));
      if (binding.instanceId !== invite.instanceId || binding.deviceId !== deviceId || binding.keyId !== keyId || binding.nonce !== nonce || typeof binding.credential !== 'string' || !binding.credential || !Array.isArray(binding.routes)) throw c.error('REMOTE_AUTH', 'Unexpected computer identity');
      for (const candidate of binding.routes) c.endpoint(candidate, TUNNEL_PATH, true);
      const directory = binding.directory && typeof binding.directory === 'object'
        ? { baseUrl: binding.directory.baseUrl, token: binding.directory.token, historyKey: binding.directory.historyKey }
        : null;
      const usableDirectory = directory && [directory.baseUrl, directory.token, directory.historyKey]
        .every((value) => typeof value === 'string' && value.length > 0 && value.length <= 512) ? directory : null;
      return { instanceId: binding.instanceId, name: binding.name, deviceId, credential: binding.credential, deviceKey, keyId, routes: binding.routes, createdAt: binding.createdAt, ...(binding.connectionInfo ? { connectionInfo: binding.connectionInfo } : {}), ...(usableDirectory ? { directory: usableDirectory } : {}) };
    } catch (err) {
      const next = err.code?.startsWith('REMOTE_') ? err : c.error('REMOTE_AUTH', 'Computer pairing authentication failed');
      const evidence = error => ['REMOTE_PROXY', 'REMOTE_PROXY_CONFIGURED', 'REMOTE_INTERCEPTED'].includes(error?.code);
      if (!evidence(lastError) || evidence(next) || !['REMOTE_CONNECT', 'REMOTE_TIMEOUT'].includes(next.code)) lastError = next;
      if (!['REMOTE_CONNECT', 'REMOTE_TIMEOUT', 'REMOTE_PROXY', 'REMOTE_PROXY_CONFIGURED', 'REMOTE_INTERCEPTED'].includes(lastError.code)) throw lastError;
    }
  }
  throw lastError || c.error('REMOTE_CONNECT', 'No computer route is available');
}

function openRemoteStream(binding, route, options = {}) {
  return new Promise((resolve, reject) => {
    let ws;
    let initial;
    let keys;
    let stage = 'welcome';
    let settled = false;
    let timer;
    const connectWindow = Math.max(1, Number(options.connectTimeoutMs) || Number(options.timeoutMs) || 10_000);
    const idleWindow = Math.max(1, Number(options.idleTimeoutMs) || connectWindow);
    // 定时器不是「总时限」：升级阶段给 connectWindow，之后每收到一条消息就重置成 idleWindow。
    const arm = (ms) => {
      clearTimeout(timer);
      timer = setTimeout(() => fail(c.error('REMOTE_TIMEOUT', 'Computer connection timed out')), Math.max(1, Math.round(ms)));
      timer.unref?.();
    };
    const abort = () => fail(c.error('REMOTE_CONNECT', 'Computer connection cancelled'));
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', abort);
      ws?.terminate();
      reject(err.code?.startsWith('REMOTE_') ? err : c.error('REMOTE_AUTH', 'Computer authentication failed'));
    };
    try {
      if (options.signal?.aborted) { abort(); return; }
      options.signal?.addEventListener('abort', abort, { once: true });
      c.keyBytes(binding.deviceKey);
      if (!binding.credential || !binding.instanceId || !/^[0-9a-f]{16}$/.test(binding.keyId)) throw c.error('REMOTE_AUTH');
      if (options.expiresAt && options.expiresAt <= Date.now()) throw c.error('REMOTE_EXPIRED');
      const context = { instanceId: binding.instanceId, keyId: binding.keyId, clientNonce: c.random() };
      ws = new WebSocket(c.endpoint(route, TUNNEL_PATH, true), { perMessageDeflate: false, maxPayload: c.MAX_MESSAGE, handshakeTimeout: connectWindow, headers: { 'x-dsh-instance': binding.instanceId } });
      arm(connectWindow);
      const receive = (data, binary) => {
        // 收到任何一条协议消息都算「这条线还活着」，把沉默窗口从头计时。
        arm(idleWindow);
        try {
          const message = parseHandshake(data, binary);
          if (stage === 'welcome' && message.type === 'welcome') {
            stage = 'challenge';
            ws.send(JSON.stringify({ v: 1, type: 'hello', instanceId: binding.instanceId, keyId: binding.keyId, nonce: context.clientNonce }));
            return;
          }
          if (message.type === 'denied' && initial) {
            const denied = c.openJson(initial.authDown, message.sealed, initial.transcript);
            throw c.error(denied.code || 'REMOTE_AUTH', 'Computer access was refused');
          }
          if (stage === 'challenge' && message.type === 'challenge') {
            context.serverNonce = message.nonce;
            initial = c.connectionKeys(binding.deviceKey, context);
            const challenge = c.openJson(initial.authDown, message.sealed, initial.transcript);
            if (challenge.instanceId !== binding.instanceId || challenge.keyId !== binding.keyId || challenge.clientNonce !== context.clientNonce) throw c.error('REMOTE_AUTH', 'Unexpected computer identity');
            keys = c.connectionKeys(binding.deviceKey, { ...context, credential: binding.credential });
            stage = 'ready';
            const leaseMs = Math.min(c.HOUR, (options.expiresAt || Date.now() + c.HOUR) - Date.now());
            if (leaseMs <= 0) throw c.error('REMOTE_EXPIRED');
            ws.send(JSON.stringify({ v: 1, type: 'auth', sealed: c.sealJson(initial.authUp, { credential: binding.credential, deviceId: binding.deviceId, leaseMs, probe: Boolean(options.probe), control: options.control }, initial.transcript) }));
            return;
          }
          if (stage !== 'ready' || message.type !== 'ready') throw c.error('REMOTE_AUTH');
          const ready = c.openJson(keys.authDown, message.sealed, keys.transcript);
          if (!ready.ok || ready.instanceId !== binding.instanceId || !Number.isFinite(ready.remainingMs) || ready.remainingMs <= 0 || ready.remainingMs > c.HOUR || !ready.host) throw c.error('REMOTE_AUTH');
          if (!options.probe && !options.control && (!Number.isInteger(ready.host.port) || ready.host.port < 1 || ready.host.port > 65535 || typeof ready.host.token !== 'string' || !ready.host.token)) throw c.error('REMOTE_AUTH', 'Invalid computer web metadata');
          if (ready.host.connectionInfo && typeof options.onConnectionInfo === 'function') {
            try { Promise.resolve(options.onConnectionInfo(ready.host.connectionInfo)).catch(() => {}); } catch { /* 地址保存失败不使已认证连接失效。 */ }
          }
          settled = true;
          clearTimeout(timer);
          options.signal?.removeEventListener('abort', abort);
          ws.off('message', receive);
          if (options.probe || options.control) { ws.close(); resolve({ host: ready.host }); return; }
          let expiresAt = Math.min(Date.now() + ready.remainingMs, options.expiresAt || Infinity, Date.now() + c.HOUR);
          let expiry;
          const armExpiry = () => {
            clearTimeout(expiry);
            expiry = setTimeout(() => stream.destroy(c.error('REMOTE_EXPIRED', 'Computer access expired')), Math.max(1, expiresAt - Date.now()));
            expiry.unref?.();
          };
          const stream = c.secureStream(ws, c.codecs(keys, false), { onRenewed(remainingMs, requestedExpiry) {
            if (expiresAt <= Date.now()) throw c.error('REMOTE_EXPIRED');
            expiresAt = Math.min(Date.now() + remainingMs, requestedExpiry, Date.now() + c.HOUR);
            if (expiresAt <= Date.now()) throw c.error('REMOTE_EXPIRED');
            armExpiry();
            return expiresAt;
          } });
          armExpiry();
          stream.once('close', () => clearTimeout(expiry));
          resolve({ stream, host: ready.host });
        } catch (err) { fail(err); }
      };
      ws.on('message', receive);
      // 升级完成即进入「沉默才算死」阶段；此后的握手步骤只要在推进就继续等。
      ws.on('open', () => arm(idleWindow));
      ws.on('unexpected-response', (_request, response) => {
        const intercepted = responseFailure(response);
        response.resume();
        fail(intercepted || c.error('REMOTE_CONNECT', 'Computer upgrade was refused'));
      });
      ws.on('error', error => fail(networkFailure(error, route)));
      ws.on('close', () => fail(c.error('REMOTE_CONNECT', 'Computer connection closed')));
    } catch (err) { fail(err); }
  });
}

async function probeRemote(binding, route, options = {}) {
  const started = performance.now();
  await openRemoteStream(binding, route, { ...options, probe: true });
  return Math.max(0, Math.round(performance.now() - started));
}

async function callRemoteControl(binding, route, control, options = {}) {
  const result = await openRemoteStream(binding, route, { ...options, control });
  return result.host.controlResult;
}

module.exports = { PAIR_PATH, TUNNEL_PATH, parseInvitation, pairComputer, openRemoteStream, probeRemote, callRemoteControl };
