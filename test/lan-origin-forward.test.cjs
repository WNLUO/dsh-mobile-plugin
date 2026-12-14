// 2026-12-15：手机页同源请求经局域网代理转发时，Origin 要与上游 Host 对齐，否则宿主回 403（issue #105）。
'use strict'

/**
 * 局域网代理把手机浏览器的同源请求转给上游时，Origin 必须跟着换成上游地址；跨源 Origin
 * 原样保留、交给宿主照旧拒绝；没有 Origin 的请求不动。同源对齐在普通 HTTP 和
 * WebSocket 升级上都验证。
 */

const assert = require('node:assert/strict')
const http = require('node:http')
const net = require('node:net')
const { test } = require('node:test')

const { WebSocketServer } = require('ws')
const { createLanProxy } = require('../lib/relay/lan-proxy.js')
const credentials = require('../dsh-mobile-credentials/lib/credentials.js')

const INSTANCE_ID = 'testinst'
const LAN_SECRET = 'b'.repeat(64)
const DEVICE_CREDENTIAL = 'dshc_test_device_secret'
const PHONE_HOST = '192.168.1.50:18787'
const PHONE_ORIGIN = `http://${PHONE_HOST}`

function listen(server, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, host, () => resolve(server.address().port))
  })
}

/** 假上游：记下转过来的 Host / Origin，普通请求回 200，升级请求正常握上 101。 */
async function startUpstream() {
  const seen = { http: [], upgrade: [] }
  const wss = new WebSocketServer({ noServer: true })
  const server = http.createServer((req, res) => {
    seen.http.push(req.headers)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {})
    seen.upgrade.push(req.headers)
    wss.handleUpgrade(req, socket, head, (ws) => { ws.on('error', () => {}) })
  })
  const port = await listen(server)
  return {
    port,
    seen,
    close: async () => {
      for (const client of wss.clients) { try { client.terminate() } catch { /* ignore */ } }
      wss.close()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

async function startProxy(upstreamPort) {
  const proxy = createLanProxy({
    lanPort: 0,
    pairingCode: '000000',
    instanceId: INSTANCE_ID,
    lanSecret: LAN_SECRET,
    upstreamPort,
    onLog: () => {},
    onApprove: async () => ({ approved: false }),
  })
  await proxy.start()
  return { port: proxy.port(), close: () => proxy.stop() }
}

function withDeviceCredential(run) {
  const record = {
    credential: DEVICE_CREDENTIAL,
    instanceId: INSTANCE_ID,
    deviceId: 'device-test',
    hostToken: 'host-token-for-device',
    expiresAt: Date.now() + 3_600_000,
  }
  const match = (credential, instanceId) => (
    credential === DEVICE_CREDENTIAL && instanceId === INSTANCE_ID ? record : null
  )
  const originals = { find: credentials.find, lookup: credentials.lookup }
  credentials.find = match
  credentials.lookup = match
  return Promise.resolve()
    .then(run)
    .finally(() => {
      credentials.find = originals.find
      credentials.lookup = originals.lookup
    })
}

function httpThrough(port, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'GET',
      path: '/api/mobile/v1/status',
      headers: { host: PHONE_HOST, 'x-dsh-device-credential': DEVICE_CREDENTIAL, ...headers },
    }, (res) => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
    })
    req.on('error', reject)
    req.end()
  })
}

function upgradeThrough(port, headers) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      const lines = [
        'GET /api/mobile/v1/preview?port=1 HTTP/1.1',
        `Host: ${PHONE_HOST}`,
        'Connection: Upgrade',
        'Upgrade: websocket',
        'Sec-WebSocket-Version: 13',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        `x-dsh-device-credential: ${DEVICE_CREDENTIAL}`,
        ...Object.entries(headers).map(([name, value]) => `${name}: ${value}`),
        '', '',
      ]
      socket.write(lines.join('\r\n'))
    })
    let buffer = ''
    const finish = () => {
      clearTimeout(timer)
      try { socket.destroy() } catch { /* 已关闭 */ }
      resolve(buffer)
    }
    const timer = setTimeout(finish, 2000)
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      if (buffer.includes('\r\n\r\n')) finish()
    })
    socket.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

test('同源 Origin 跟着上游 Host 对齐，普通请求与 WebSocket 升级都不再被宿主判跨源', async () => {
  const upstream = await startUpstream()
  const proxy = await startProxy(upstream.port)
  try {
    await withDeviceCredential(async () => {
      const status = await httpThrough(proxy.port, { origin: PHONE_ORIGIN })
      assert.equal(status, 200)
      const seen = upstream.seen.http.at(-1)
      const authority = `127.0.0.1:${upstream.port}`
      assert.equal(seen.host, authority, 'Host 换成了上游地址')
      assert.equal(seen.origin, `http://${authority}`, '同源 Origin 必须对齐到上游 Host')

      const raw = await upgradeThrough(proxy.port, { Origin: PHONE_ORIGIN })
      assert.match(raw, /^HTTP\/1\.1 101 /, '升级必须先握上，代理才会把字节交给手机')
      assert.equal(upstream.seen.upgrade.length, 1)
      assert.equal(upstream.seen.upgrade[0].origin, `http://${authority}`,
        '升级请求上的同源 Origin 也要对齐，否则宿主会回 403')
    })
  } finally {
    proxy.close()
    await upstream.close()
  }
})

test('跨源 Origin 原样保留，交给宿主照旧拒绝', async () => {
  const upstream = await startUpstream()
  const proxy = await startProxy(upstream.port)
  try {
    await withDeviceCredential(async () => {
      const status = await httpThrough(proxy.port, { origin: 'http://evil.example:18787' })
      assert.equal(status, 200)
      assert.equal(upstream.seen.http.at(-1).origin, 'http://evil.example:18787',
        '跨源 Origin 不能被改写成同源，宿主原有的拒绝要照常生效')
    })
  } finally {
    proxy.close()
    await upstream.close()
  }
})

test('没有 Origin 的请求保持没有 Origin', async () => {
  const upstream = await startUpstream()
  const proxy = await startProxy(upstream.port)
  try {
    await withDeviceCredential(async () => {
      await httpThrough(proxy.port, {})
      assert.equal(upstream.seen.http.at(-1).origin, undefined)
    })
  } finally {
    proxy.close()
    await upstream.close()
  }
})
