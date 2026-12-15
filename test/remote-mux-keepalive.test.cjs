// 远程网页 keep-alive 池：对端 FIN 转成 EOF 帧后，半开加密流必须离池，不能留着给下一次请求复用。
// 2026-12-15：反馈 #3887 回归 —— 复用半开流 → RST / 无首字节 → 10s 超时 → 502「远程连接暂时不可用。」
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { once } = require('node:events');
const { Duplex } = require('node:stream');
const { createLocalGateway } = require('../lib/remote/local.cjs');

function request(url, { headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: 'GET', headers, agent: false }, (res) => {
      const parts = [];
      res.on('data', (part) => parts.push(part));
      res.once('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts).toString() }));
      res.once('error', reject);
    });
    req.once('error', reject);
    req.end();
  });
}

/**
 * 假远端：普通 HTTP 响应；connect() 造一条 allowHalfOpen 的 Duplex 顶替加密流。
 * fin() 只做 crypto.cjs 收 EOF 帧那一件事 —— push(null)，不 destroy。
 * 少了销毁，这条流就不会 close，http.Agent 会把它当空闲流留在池里。
 */
async function fixture(t) {
  const state = { dials: 0, hits: 0, streams: [] };
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    state.hits += 1;
    res.writeHead(200, { 'set-cookie': 'dsh_browser=keepalive-test; Path=/', 'x-hit': String(state.hits) });
    res.end('ok');
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });

  const connect = async () => {
    state.dials += 1;
    const socket = net.connect({ host: '127.0.0.1', port: server.address().port, allowHalfOpen: true });
    await once(socket, 'connect');
    const stream = new Duplex({
      allowHalfOpen: true,
      read() { socket.resume(); },
      write(chunk, encoding, callback) { socket.write(chunk, encoding, callback); },
      final(callback) { socket.end(callback); },
      destroy(error, callback) { socket.destroy(); callback(error); },
    });
    socket.on('data', (part) => { if (!stream.push(part)) socket.pause(); });
    socket.on('error', (error) => stream.destroy(error));
    socket.on('close', () => stream.destroy());
    stream.renew = async (expiresAt) => expiresAt;
    state.streams.push(stream);
    return { stream, host: { port: server.address().port, token: 'keepalive-token' } };
  };

  const local = createLocalGateway({ connect, forwardTimeoutMs: 300 });
  t.after(() => local.close());
  const opened = await local.start();
  const origin = new URL(opened.url).origin;
  const bootstrap = await request(opened.url, { headers: {
    'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document', referer: 'http://127.0.0.1:12345/',
  } });
  assert.equal(bootstrap.status, 303);
  const headers = { cookie: bootstrap.headers['set-cookie'][0].split(';')[0], origin, 'sec-fetch-site': 'same-origin' };

  return {
    state,
    origin,
    headers,
    /** 模拟对端 HTTP 服务 keepAliveTimeout 到点发 FIN → 宿主把 FIN 转成 EOF 帧 → 只读侧 push(null)。 */
    fin() {
      for (const stream of state.streams) {
        if (!stream.destroyed && !stream.readableEnded) stream.push(null);
      }
    },
  };
}

test('对端 FIN 后半开流必须销毁离池，下次请求重新握手而不是复用死流', async (t) => {
  const f = await fixture(t);
  const first = await request(`${f.origin}/first`, { headers: f.headers });
  assert.equal(first.status, 200);
  assert.equal(f.state.dials, 1, '首个请求只建一条加密流');

  const stream = f.state.streams[0];
  f.fin();
  await new Promise((resolve) => setImmediate(resolve));

  const dialsBefore = f.state.dials;
  const second = await request(`${f.origin}/second`, { headers: f.headers });
  assert.equal(second.status, 200, '复用已经 FIN 的流会无首字节，最终回 502「远程连接暂时不可用。」');
  assert.equal(second.body, 'ok');
  assert.equal(f.state.dials, dialsBefore + 1, '下一次请求必须重新握手新流，不能复用死流');
  assert.equal(stream.destroyed, true,
    '只读侧收到 EOF 后必须销毁流，否则 http.Agent 收不到 close，半开流会滞留在 free pool');
});

test('没有对端 FIN 时 keep-alive 照旧复用同一条流，不被误伤', async (t) => {
  const f = await fixture(t);
  await request(`${f.origin}/a`, { headers: f.headers });
  const dials = f.state.dials;
  const second = await request(`${f.origin}/b`, { headers: f.headers });
  assert.equal(second.status, 200);
  assert.equal(f.state.dials, dials, '空闲但没有 EOF 的流应继续复用，保持原有 keep-alive 语义');
  assert.equal(f.state.streams[0].destroyed, false);
});
