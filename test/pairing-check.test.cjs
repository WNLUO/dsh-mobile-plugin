// 2026-12-19：自检覆盖整组中转（含备用）与每一条公网 IPv6，与出码判据同宽；删掉任一循环必红。
// 2026-12-06：补环境代理回归——拨自己的地址不许跟着全局 fetch 走代理，外部线路照旧。
// 2026-11-28：补服务商 TCP 线路（FRP 裸 host:port）的守卫：补前缀、幂等、端到端拨得通。
// 2026-11-26：配对地址自检的守卫——码里每条地址真拨一次，拨自己的那条只算「本机回环」。
'use strict'

/**
 * 引导页第三页在出码前跑这一遍：全不通就别给一张扫了也白扫的码，只有自己拨自己通的时候
 * 也只能说「本机回环可达」。这里钉四件事：
 *   1. 码里会出现哪些地址、各算哪一类（同一串地址出现在两栏时只留说明力更强的那条）；
 *   2. 拨到 5xx 不算通（对面在，但那一层自己起不来），4xx 算通（门开没开，不问内容）；
 *   3. 汇总分得清「外部线路可达」与「只有本机回环可达」，两者不能混；
 *   4. 一条地址都没有时不算是失败，而是「没得查」。
 */

const assert = require('node:assert/strict')
const http = require('node:http')
const net = require('node:net')
const test = require('node:test')

const { pairingCheck, targetsOf, summarize, hostOf } = require('../lib/relay/pairing-check.cjs')

/** 起一台只听 127.0.0.1 的服务，返回端口与收摊的函数。 */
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

/** 起一台只听 127.0.0.1 的裸 TCP 服务（FRP 那类线路不是 HTTP，拨的是 socket）。 */
async function startTcpServer(t) {
  const sockets = new Set()
  const server = net.createServer((socket) => {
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

/** 与 relay.json 同形的最小一份：只留拼码要读的那几格。 */
function stateOf(extra) {
  return {
    name: 'test',
    instanceId: 'instance-1',
    pairingCode: '123456',
    pairingTicket: 'ticket',
    lanEnabled: false,
    relayUrl: '',
    ...extra,
  }
}

test('码里要拨的地址：服务商线路优先于同名局域网副本，TCP 单独一类', () => {
  const targets = targetsOf({
    relayUrl: 'https://relay.example.com',
    lanUrls: ['http://192.168.1.5:18787', 'https://zeronews.example.com', 'http://192.168.1.5:18787/'],
    directUrl: 'http://my-house.example.com:18787',
    routes: [{ url: 'https://zeronews.example.com/', transport: 'http', name: 'ZeroNews' }],
    tcpUrl: '192.168.1.5:18787',
  })
  const zeronews = targets.filter((row) => row.url === 'https://zeronews.example.com')
  assert.equal(zeronews.length, 1, '同一串地址只拨一次')
  assert.equal(zeronews[0].kind, 'route', '留下带名字的服务商线路，不留匿名副本')
  assert.equal(zeronews[0].name, 'ZeroNews')
  assert.equal(targets.find((row) => row.kind === 'tcp').url, 'tcp://192.168.1.5:18787')
  assert.equal(targets.filter((row) => row.kind === 'lan').length, 1, '局域网条目末尾斜杠不影响去重')
})

test('服务商 TCP 线路（FRP 裸 host:port）在自检清单里补上 tcp:// 前缀', () => {
  const targets = targetsOf({ routes: [{ url: '110.42.96.64:37971', transport: 'tcp', name: 'FRP' }] })
  assert.equal(targets.length, 1)
  const [frp] = targets
  assert.equal(frp.url, 'tcp://110.42.96.64:37971')
  assert.equal(frp.kind, 'route')
  assert.equal(frp.name, 'FRP')
  assert.equal(frp.transport, 'tcp')
})

test('已带 scheme 的 TCP 线路不被重复补前缀（幂等）', () => {
  const targets = targetsOf({ routes: [{ url: 'tcp://110.42.96.64:37971', transport: 'tcp', name: 'FRP' }] })
  assert.equal(targets.length, 1)
  assert.equal(targets[0].url, 'tcp://110.42.96.64:37971')
})

test('自检清单覆盖整组中转与每一条公网 IPv6（与出码判据同宽）', () => {
  const targets = targetsOf({
    relayUrl: 'https://a.example',
    relayUrls: ['https://a.example', 'https://b.example'],
    ipv6Candidates: ['http://[240e:1:2::5]:18787', 'http://[240e:1:2::6]:18787'],
  })
  // 备用中转也是配对候选：首项此刻不可达时它可能正通着，只拨首项会把整档误判成不可达。
  assert.deepEqual(targets.filter((row) => row.kind === 'relay').map((row) => row.url),
    ['https://a.example', 'https://b.example'], '整组中转每条都要拨，首项只出现一次')
  // 公网 IPv6 是「手机不在同一个 Wi-Fi 时唯一拨得到」的那一档，漏掉它会让一张真能扫的码被藏起来。
  assert.deepEqual(targets.filter((row) => row.kind === 'ipv6').map((row) => row.url),
    ['http://[240e:1:2::5]:18787', 'http://[240e:1:2::6]:18787'], '每条公网 IPv6 都要拨')
})

test('http 与 tcp 线路同列：两条都拨，汇总计入两者', async (t) => {
  const httpPort = await startServer(t, (_req, res) => res.end('ok'))
  const tcpPort = await startTcpServer(t)
  const result = await pairingCheck(stateOf({
    relayUrl: `http://127.0.0.1:${httpPort}`,
    frpUrl: `127.0.0.1:${tcpPort}`,
  }), { timeoutMs: 2000 })
  assert.equal(result.targets.some((row) => row.error === 'bad-target'), false, '不留拨不了的坏行')
  assert.equal(result.targets.find((row) => row.kind === 'relay').ok, true, 'http 线路照旧拨')
  const frp = result.targets.find((row) => row.name === 'FRP')
  assert.equal(frp.transport, 'tcp')
  assert.equal(frp.ok, true, 'tcp 线路照旧拨')
  assert.equal(result.summary.total, 2)
  assert.equal(result.summary.okCount, 2)
  assert.equal(result.summary.allFailed, false)
})

test('IPv6 地址也能取出主机名', () => {
  assert.equal(hostOf('http://[240e:1:2::5]:18787'), '240e:1:2::5')
  assert.equal(hostOf('不是地址'), '')
})

test('汇总：全失败 / 只有自己拨自己 / 有外部线路通了', () => {
  assert.deepEqual(summarize([{ local: true, ok: false }, { local: false, ok: false }]), {
    total: 2, okCount: 0, remoteOk: false, localOk: false, allFailed: true, nothingToCheck: false,
  })
  const loopbackOnly = summarize([{ local: true, ok: true }, { local: false, ok: false }])
  assert.equal(loopbackOnly.localOk, true)
  assert.equal(loopbackOnly.remoteOk, false, '拨自己通了不等于外部线路通')
  assert.equal(loopbackOnly.allFailed, false)
  const remote = summarize([{ local: true, ok: true }, { local: false, ok: true }])
  assert.equal(remote.remoteOk, true)
  assert.equal(summarize([]).nothingToCheck, true, '一条都没有是「没得查」，不是失败')
  assert.equal(summarize([]).allFailed, false)
})

/** 拿一个确实没人听的端口：绑一下、记下号、马上关掉。 */
async function freePort() {
  const server = http.createServer()
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

test('拨一次：4xx 算通、5xx 不算通、关着的端口算不通', async (t) => {
  const good = await startServer(t, (_req, res) => {
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('not found')
  })
  const bad = await startServer(t, (_req, res) => {
    res.writeHead(502, { 'content-type': 'text/plain' })
    res.end('bad gateway')
  })
  const dead = await freePort()

  const reachable = await pairingCheck(stateOf({ relayUrl: `http://127.0.0.1:${good}` }), { timeoutMs: 2000 })
  assert.equal(reachable.targets[0].ok, true, '404 也是门开了')

  const broken = await pairingCheck(stateOf({ relayUrl: `http://127.0.0.1:${bad}` }), { timeoutMs: 2000 })
  assert.equal(broken.targets[0].ok, false, '5xx 说明那一层自己起不来')
  assert.equal(broken.targets[0].detail, 'HTTP 502')

  const refused = await pairingCheck(stateOf({ relayUrl: `http://127.0.0.1:${dead}` }), { timeoutMs: 500 })
  assert.equal(refused.targets.length, 1)
  assert.equal(refused.targets[0].ok, false)
  assert.equal(refused.summary.allFailed, true)
})

test('端到端：FRP 裸 TCP 线路走完整拼码链路，自检拨得通', async (t) => {
  const port = await startTcpServer(t)
  const result = await pairingCheck(stateOf({ frpUrl: `127.0.0.1:${port}` }), { timeoutMs: 2000 })
  const frp = result.targets.find((row) => row.name === 'FRP')
  assert.ok(frp, 'FRP 线路进了自检清单')
  assert.equal(frp.kind, 'route')
  assert.equal(frp.transport, 'tcp')
  assert.equal(frp.url, `tcp://127.0.0.1:${port}`)
  assert.equal(frp.ok, true, '裸 TCP 线路拨得通')
  assert.equal(result.summary.allFailed, false)
})

test('端到端：主用中转不通、备用通着，自检照样不算全失败', async (t) => {
  const live = await startServer(t, (_req, res) => res.end('ok'))
  const dead = await freePort()
  const liveUrl = `http://127.0.0.1:${live}`
  const deadUrl = `http://127.0.0.1:${dead}`
  const result = await pairingCheck(stateOf({ relayUrl: deadUrl, relayUrls: [deadUrl, liveUrl] }), { timeoutMs: 1500 })
  const relays = result.targets.filter((row) => row.kind === 'relay')
  assert.deepEqual(relays.map((row) => row.url), [deadUrl, liveUrl], '整组都要进自检')
  assert.equal(relays.find((row) => row.url === deadUrl).ok, false)
  assert.equal(relays.find((row) => row.url === liveUrl).ok, true, '备用那条真的被拨过')
  // 回环地址按「拨自己」记（与下面那条用例同一口径）：要钉的是备用那条真被拨到，
  // 只拨首项时这里会变成 allFailed。
  assert.equal(result.summary.allFailed, false, '备用通了就不是全失败，不能只拨首项')
  assert.equal(result.summary.okCount, 1)
})

test('拨自己：局域网地址算本机回环，外部地址不算', async (t) => {
  const port = await startServer(t, (_req, res) => res.end('ok'))
  // 把回环当成「本机网卡上的地址」喂进去，模拟 192.168.x.x 那种自己拨自己的情况。
  const result = await pairingCheck(stateOf({ relayUrl: `http://127.0.0.1:${port}` }), {
    timeoutMs: 2000,
    interfaces: { lo0: [{ address: '127.0.0.1', family: 'IPv4' }] },
  })
  assert.equal(result.targets[0].local, true)
  assert.equal(result.summary.localOk, true)
  assert.equal(result.summary.remoteOk, false, '自检不许把拨自己说成外部可达')
})

test('环境代理下：拨自己仍直连可达，外部线路照旧走 fetch', async (t) => {
  const port = await startServer(t, (_req, res) => res.end('ok'))
  const localUrl = `http://127.0.0.1:${port}`
  const externalUrl = 'http://external.example.com:18787'

  // 用假 fetch 复现 NODE_USE_ENV_PROXY=1 + HTTP_PROXY 的症状：全局 fetch 送进代理、回 502。
  // 真开关只在进程启动时读，测试进程里改不了；自带 dispatcher 的请求本来就不走环境代理。
  const savedProxy = process.env.HTTP_PROXY
  const savedFetch = globalThis.fetch
  process.env.HTTP_PROXY = 'http://127.0.0.1:9'
  const routed = []
  globalThis.fetch = async (url, options) => {
    routed.push(typeof url === 'string' ? url : (url && url.url) || String(url))
    if (options && options.dispatcher) return savedFetch(url, options)
    return new Response(null, { status: 502 })
  }
  t.after(() => {
    globalThis.fetch = savedFetch
    if (savedProxy === undefined) delete process.env.HTTP_PROXY
    else process.env.HTTP_PROXY = savedProxy
  })

  const result = await pairingCheck(stateOf({
    lanEnabled: true,
    manualLanUrl: externalUrl,
    relayUrl: localUrl,
  }), { timeoutMs: 2000 })

  const localRow = result.targets.find((row) => row.url === localUrl)
  const externalRow = result.targets.find((row) => row.url === externalUrl)
  assert.ok(localRow, '本地目标进了自检清单')
  assert.equal(localRow.local, true)
  assert.equal(localRow.ok, true, '拨自己绕过环境代理，直连仍通')
  assert.ok(externalRow, '外部目标进了自检清单')
  assert.equal(externalRow.local, false)
  assert.equal(externalRow.ok, false, '外部线路仍走 fetch，被代理回 502，行为不变')
  assert.deepEqual(routed, [externalUrl], '只有外部目标经过全局 fetch')
})
