// 2026-12-19：操作类口只认本机来源；这条用例走回环，页面与 agent 口照常放行。
// 2026-12-15：一键搭建网络放行——浏览器无需配对凭据即可打开这一页并操作它，
// 转发时不写 via 头（否则宿主控制面的「仅本机」守卫挡掉）；别的控制面口照旧要凭据。
'use strict'

const assert = require('node:assert/strict')
const http = require('node:http')
const { test } = require('node:test')

const { createLanProxy } = require('../lib/relay/lan-proxy.js')

const INSTANCE_ID = 'testinst'
const LAN_SECRET = 'b'.repeat(64)

function listen(server, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, host, () => resolve(server.address().port))
  })
}

/** 假上游：记下每条转发请求的路径与头，一律回 200。 */
async function startUpstream() {
  const seen = []
  const server = http.createServer((req, res) => {
    seen.push({ path: req.url, headers: req.headers })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{}')
  })
  const port = await listen(server)
  return { port, seen, close: () => new Promise((resolve) => server.close(resolve)) }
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

/** 不带任何凭据的发请求，返回状态码；headers 可注入伪造头。 */
function requestThrough(port, path, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path,
      headers: { host: `192.168.1.50:18787`, ...headers },
    }, (res) => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
    })
    req.on('error', reject)
    req.end()
  })
}

test('本机直连白名单页面与 agent 口无凭据也放行，且裸转发（无 via、Host 覆盖为上游）', async () => {
  const upstream = await startUpstream()
  const proxy = await startProxy(upstream.port)
  try {
    const paths = [
      '/api/relay/panel/setup-network',
      '/setup-network',
      '/api/relay/agent/setup-state',
      '/api/relay/agent/setup-regions',
      '/api/relay/agent/setup-balance',
      '/api/relay/agent/setup-deploy',
      '/api/relay/agent/aliyun-credential',
      '/api/relay/status',
    ]
    for (const path of paths) {
      const status = await requestThrough(proxy.port, path)
      assert.equal(status, 200, `${path} 无凭据也该被放行`)
    }
    const authority = `127.0.0.1:${upstream.port}`
    for (const entry of upstream.seen) {
      assert.equal(entry.headers['x-dsh-via'], undefined, '白名单口转发时不写 via，否则宿主会当远程请求挡掉')
      assert.equal(entry.headers.host, authority, 'Host 仍要覆盖为上游地址')
    }
  } finally {
    proxy.close()
    await upstream.close()
  }
})

// 2026-12-18：白名单口只认直连（trustedLocalNetworkUi）。`x-dsh-via` 就是「这条请求是转发来的」
// 这个事实本身，客户端伪造它不再被剥掉后当直连放行，而是和反代转发来的请求一样落回凭据校验。
test('客户端伪造的 via 头不会被当成直连，白名单口也回 404', async () => {
  const upstream = await startUpstream()
  const proxy = await startProxy(upstream.port)
  try {
    const status = await requestThrough(proxy.port, '/api/relay/agent/setup-state', { 'x-dsh-via': 'lan' })
    assert.equal(status, 404)
    assert.equal(upstream.seen.length, 0, '带转发标记的请求不该到达上游')
  } finally {
    proxy.close()
    await upstream.close()
  }
})

test('非白名单的控制面口无凭据仍回 404，边界只放这一页所需', async () => {
  const upstream = await startUpstream()
  const proxy = await startProxy(upstream.port)
  try {
    for (const path of ['/api/relay/config', '/api/relay/faults', '/api/relay/pairing']) {
      const status = await requestThrough(proxy.port, path)
      assert.equal(status, 404, `${path} 不在白名单，无凭据仍应被挡`)
    }
    assert.equal(upstream.seen.length, 0, '被挡的请求不该到达上游')
  } finally {
    proxy.close()
    await upstream.close()
  }
})

test('白名单是精确路径：前缀相同但多一段的口不放行', async () => {
  const upstream = await startUpstream()
  const proxy = await startProxy(upstream.port)
  try {
    const status = await requestThrough(proxy.port, '/api/relay/agent/setup-state/extra')
    assert.equal(status, 404, '精确白名单不能按前缀放行')
    assert.equal(upstream.seen.length, 0)
  } finally {
    proxy.close()
    await upstream.close()
  }
})
