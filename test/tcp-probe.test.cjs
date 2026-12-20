// 本次改动：钉住裸 TCP 探测的 Host 头用真实目标主机名，不再写死 `probe` 答错分站反代。
// 2026-12-07：回环探针解析状态码；宿主「禁止浏览器访问」的 403 单独一档，不再当端口被抢。
// 2026-11-30：补回归——对端回 chunked 应答后 stall 不关连接，自动体检要判被抢而非 unknown。
// 2026-11-25：回环 health 守卫：403 页面与异 service 都不算本插件。
// TCP 直连检测读的是 HTTP 响应正文：chunked 与 content-length 两种分帧都要认，非 JSON 一律当没通。
'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const net = require('node:net')
const path = require('node:path')
const test = require('node:test')
const { probeTcpHealth, probeLoopbackVerdict } = require('../lib/routes/control-plane.js')
const { loopbackVerdictOf } = require('../lib/relay/connection-check.js')

const HEALTH = { ok: true, service: 'dsh-mobile-plugin', instanceId: 'abc123', apiVersion: '1' }

/** 起一台只听 127.0.0.1 的 HTTP 服务（端口系统分配），返回端口与等它收干净。 */
async function startServer(t, handler) {
  const sockets = new Set()
  const server = http.createServer(handler)
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise((resolve) => server.close(resolve))
  })
  return server.address().port
}

test('TCP 检测：插件那种 chunked 响应也能解出 JSON（少了分帧就是永远不通）', async (t) => {
  const port = await startServer(t, (_req, res) => {
    // 不写 content-length，node 自己按 chunked 发 —— 与插件答 /api/mobile/v1/health 时一致。
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    res.write(JSON.stringify(HEALTH).slice(0, 10))
    res.end(JSON.stringify(HEALTH).slice(10))
  })
  assert.deepEqual(await probeTcpHealth('127.0.0.1', port, 2000), HEALTH)
})

test('TCP 检测：Host 头用真实目标主机名，按域名分站的反代才答对站点', async (t) => {
  let seenHost = ''
  const port = await startServer(t, (req, res) => {
    seenHost = req.headers.host
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(HEALTH))
  })
  assert.deepEqual(await probeTcpHealth('127.0.0.1', port, 2000), HEALTH)
  assert.equal(seenHost, '127.0.0.1', 'Host 不能再写死 probe')
})

test('TCP 检测：带 content-length 的响应照旧能解', async (t) => {
  const port = await startServer(t, (_req, res) => {
    const text = JSON.stringify(HEALTH)
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) })
    res.end(text)
  })
  assert.deepEqual(await probeTcpHealth('127.0.0.1', port, 2000), HEALTH)
})

test('TCP 检测：回的是一张网页就不是我们的健康接口', async (t) => {
  const port = await startServer(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end('<html>请登录网络</html>')
  })
  assert.equal(await probeTcpHealth('127.0.0.1', port, 2000), null)
})

test('TCP 检测：端口没人听就是 null，不抛错', async () => {
  // 先占一个端口再放掉：拿一个确定没人听的号，避免撞上真在跑的服务。
  const server = net.createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  assert.equal(await probeTcpHealth('127.0.0.1', port, 1000), null)
})

test('回环 health：代理回 403 页面时裸 TCP 通也得报被抢', async (t) => {
  // 这正是本机代理客户端抢占 127.0.0.1:<port> 的现场：端口有人听，但不是插件在答。
  const port = await startServer(t, (_req, res) => {
    res.writeHead(403, { 'content-type': 'text/plain' })
    res.end('403 Request not allowed')
  })
  const body = await probeTcpHealth('127.0.0.1', port, 2000)
  assert.equal(body, null, '403 不是 health JSON')
  assert.equal(loopbackVerdictOf({ status: 403, body, text: '' }).state, 'blocked')
  assert.equal((await probeLoopbackVerdict(port, 2000)).state, 'blocked', '无关的 403 仍按端口被抢')
})

test('回环 health：宿主没允许浏览器访问的 403 单独一档，不说端口被抢', async (t) => {
  // 桌面 DSH「允许在浏览器中打开」关着时对一切非渲染进程请求回这句 403 纯文本。
  const port = await startServer(t, (_req, res) => {
    res.writeHead(403, { 'content-type': 'text/plain' })
    res.end('Browser access is disabled')
  })
  const verdict = await probeLoopbackVerdict(port, 2000)
  assert.equal(verdict.state, 'browser-disabled')
  assert.match(verdict.reason, /允许在浏览器中打开/)
  assert.doesNotMatch(verdict.reason, /抢占/)
})

test('回环 health：异 service 报被抢，插件形状才算通', async (t) => {
  const wrongPort = await startServer(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, service: 'dsh-mobile-relay' }))
  })
  const rightPort = await startServer(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(HEALTH))
  })
  assert.equal((await probeLoopbackVerdict(wrongPort, 2000)).state, 'blocked')
  assert.deepEqual(loopbackVerdictOf({ status: 200, body: await probeTcpHealth('127.0.0.1', rightPort, 2000) }), { state: 'ok', reason: '' })
})

test('回环自动体检：超时只是没证据，收到别人的 403/异服务才算被抢', async (t) => {
  // 接受连接但从不回 health：模拟负载抖动下的一次超时，不能被判成被抢。
  const silent = net.createServer((socket) => { socket.on('data', () => {}); });
  await new Promise((resolve) => silent.listen(0, '127.0.0.1', resolve));
  const silentPort = silent.address().port;
  t.after(async () => {
    for (const socket of silent._connectionsList || []) socket.destroy();
    await new Promise((resolve) => silent.close(resolve));
  });
  assert.deepEqual(await probeLoopbackVerdict(silentPort, 300),
    { state: 'unknown', reason: '回环 health 没回应，无法判断端口是否被抢占' });

  const wrong = await startServer(t, (_req, res) => {
    res.writeHead(403, { 'content-type': 'text/plain' });
    res.end('403 Request not allowed');
  });
  assert.equal((await probeLoopbackVerdict(wrong, 2000)).state, 'blocked', '403 页面是被抢');

  const right = await startServer(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(HEALTH));
  });
  assert.deepEqual(await probeLoopbackVerdict(right, 2000), { state: 'ok', reason: '' });
});

test('回环自动体检：对端回了 chunked 应答却拖着不关连接，也要判被抢（不是 unknown）', async (t) => {
  // 占端口的程序回了 HTTP chunked health 应答却不 end：超时先到时已收的字节不能被丢掉，
  // 否则 verdict 落 unknown → 清掉 shadowed → 隧道重连又落到被占的口。
  const port = await startServer(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    // 只 write、不 end：chunked 帧已经发出，socket 一直挂着。
    res.write(JSON.stringify({ ok: true, service: 'dsh-mobile-relay', instanceId: 'stalled', apiVersion: '1' }))
  })
  const verdict = await probeLoopbackVerdict(port, 300)
  assert.equal(verdict.state, 'blocked', JSON.stringify(verdict))
})

test('接线：自检用 control-plane 的裸 TCP 探针打回环 health', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'routes', 'control-plane.js'), 'utf8')
  assert.match(source, /probeLoopback: \(port\) => probeTcpResponse\('127\.0\.0\.1', port, LOOPBACK_PROBE_TIMEOUT_MS\)/)
  assert.match(source, /LOOPBACK_PROBE_TIMEOUT_MS = 1500/, '本机回环 1~2 秒超时')
})
