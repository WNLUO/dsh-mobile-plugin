// 2026-12-12：预览链路接 QUIC 试点的守卫：默认不改老管道、注册失败/超时回落、字节共用语义、子进程清理。
// 2026-12-19：注册成功后只在「宿主还没开始回应 + 只读请求」时回落，并把已发出的请求重投一次。
'use strict'
/**
 * QUIC 试点数据管道的宿主侧契约。
 *
 * 手机的控制与鉴权始终走 WSS；这里只验证「预览的数据管道可以先经助手的 quic-pilot 流，
 * 失败或 3 秒注册不上就逐条回落原来的 TCP/TLS」。假 helper 不真起进程、不联网，stderr
 * 标记与命令行参数按 Go 侧约定逐字钉住。
 */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const net = require('node:net')
const path = require('node:path')
const { once } = require('node:events')
const { test } = require('node:test')
const { pathToFileURL } = require('node:url')

const WebSocket = require('ws')
const {
  createPreviewService,
  isIdempotentPreviewMethod,
  parsePreviewRequestMethod,
  QUIC_REGISTER_TIMEOUT_MS,
} = require('../lib/relay/preview.js')

const PREVIEW_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'lib', 'relay', 'preview.js'), 'utf8')
const IMPL_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'lib', 'impl.js'), 'utf8')
const DIALER_SOURCE = fs.readFileSync(path.join(__dirname, '..', 'lib', 'quic', 'dialer.js'), 'utf8')

const impl = () => import(pathToFileURL(path.join(__dirname, '..', 'lib', 'impl.js')).href)

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
}

async function startFront(service) {
  const server = http.createServer((_req, res) => { res.writeHead(404); res.end() })
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {})
    service.handleUpgrade(req, socket, head)
  })
  const port = await listen(server)
  return { port, close: () => new Promise((resolve) => server.close(resolve)) }
}

function startDevServer() {
  const seen = []
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, host: req.headers.host || '' })
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<h1>dev ok</h1>')
  })
  return { server, seen }
}

/** 手机侧：握手完成立刻送首批字节，收齐回程。`headers` 模拟手机升级时带的设备凭据。 */
function pipe(servicePort, targetPort, { request, settleMs = 1500, headers, query } = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${servicePort}${query || `/api/mobile/v1/preview?port=${targetPort}`}`,
      headers ? { headers } : undefined,
    )
    const chunks = []
    let handshakeError = null
    const timer = setTimeout(() => { try { ws.terminate() } catch { /* 已断开 */ } }, settleMs)
    const done = () => { clearTimeout(timer); resolve({ text: Buffer.concat(chunks).toString('utf8'), handshakeError }) }
    ws.on('open', () => { if (request) ws.send(request) })
    ws.on('message', (data) => chunks.push(Buffer.from(data)))
    ws.on('error', (error) => { handshakeError = error.message; clearTimeout(timer); done() })
    ws.on('close', () => setTimeout(done, 30))
  })
}

const httpGet = (host) => Buffer.from(`GET / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`)

async function waitFor(probe, ms = 1500) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (probe()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('等待条件超时')
}

/** 正常注册的假 QUIC 流：stdin 写什么，stdout 就原样回什么（对齐中转的按流回显）。 */
function echoDialer(state) {
  return (request) => {
    const stream = new (require('node:events').EventEmitter)()
    stream.destroyed = false
    stream.writes = []
    state.requests.push(request)
    state.stream = stream
    stream.write = (chunk) => {
      const copy = Buffer.from(chunk)
      stream.writes.push(copy)
      setImmediate(() => { if (!stream.destroyed) stream.emit('data', copy) })
      return true
    }
    stream.pause = () => { state.pauses += 1 }
    stream.resume = () => { state.resumes += 1 }
    return { ready: Promise.resolve(stream), close: () => { state.closes += 1; stream.destroyed = true } }
  }
}

function rejectDialer(state, reason) {
  return () => {
    state.calls += 1
    state.closes += 1
    return { ready: Promise.reject(new Error(reason)), close: () => { state.closes += 1 } }
  }
}

function hangingDialer(state) {
  return () => {
    state.calls += 1
    return { ready: new Promise(() => {}), close: () => { state.closes += 1 } }
  }
}

test('未注入拨号器：老管道逐字不变，QUIC 账全零', async () => {
  const dev = startDevServer()
  const devPort = await listen(dev.server)
  const service = createPreviewService({ authorized: () => true, protectedPorts: () => new Set(), onLog: () => {} })
  const front = await startFront(service)
  try {
    const outcome = await pipe(front.port, devPort, { request: httpGet(`localhost:${devPort}`) })
    assert.match(outcome.text, /^HTTP\/1\.1 200 OK/)
    assert.ok(outcome.text.includes('<h1>dev ok</h1>'))
    assert.equal(dev.seen.length, 1)
    assert.deepEqual(service.quicStats(), { enabled: false, attempts: 0, ready: 0, fallbacks: 0, lastReason: '' })
  } finally {
    await front.close()
    await new Promise((resolve) => dev.server.close(resolve))
    service.close()
  }
})

test('注册失败（helper 报 fallback）逐条回落 TCP，计数与原因进状态', async () => {
  const dev = startDevServer()
  const devPort = await listen(dev.server)
  const state = { calls: 0, closes: 0 }
  const service = createPreviewService({
    authorized: () => true,
    protectedPorts: () => new Set(),
    onLog: () => {},
    quicDialer: rejectDialer(state, 'register-rejected'),
  })
  const front = await startFront(service)
  try {
    const outcome = await pipe(front.port, devPort, { request: httpGet(`localhost:${devPort}`) })
    assert.ok(outcome.text.includes('<h1>dev ok</h1>'), '回落后必须仍走原来的 TCP 管道')
    assert.equal(dev.seen.length, 1)
    assert.equal(state.calls, 1)
    const stats = service.quicStats()
    assert.equal(stats.enabled, true)
    assert.equal(stats.attempts, 1)
    assert.equal(stats.ready, 0)
    assert.equal(stats.fallbacks, 1)
    assert.equal(stats.lastReason, 'register-rejected')
  } finally {
    await front.close()
    await new Promise((resolve) => dev.server.close(resolve))
    service.close()
  }
})

test('注册 3 秒不回话就回落，不再重试 QUIC', async () => {
  const dev = startDevServer()
  const devPort = await listen(dev.server)
  const state = { calls: 0, closes: 0 }
  const service = createPreviewService({
    authorized: () => true,
    protectedPorts: () => new Set(),
    onLog: () => {},
    quicDialer: hangingDialer(state),
    quicRegisterTimeoutMs: 40,
  })
  const front = await startFront(service)
  try {
    const outcome = await pipe(front.port, devPort, { request: httpGet(`localhost:${devPort}`), settleMs: 2000 })
    assert.ok(outcome.text.includes('<h1>dev ok</h1>'), '超时必须立刻回落，不能把请求挂在 QUIC 上')
    assert.equal(state.calls, 1, '只试一次 QUIC，不重试')
    assert.equal(state.closes, 1, '超时的 helper 必须收掉')
    assert.deepEqual(
      { attempts: service.quicStats().attempts, fallbacks: service.quicStats().fallbacks, reason: service.quicStats().lastReason },
      { attempts: 1, fallbacks: 1, reason: 'register-timeout' },
    )
  } finally {
    await front.close()
    await new Promise((resolve) => dev.server.close(resolve))
    service.close()
  }
})

test('QUIC 流与原管道共用读写语义：首批字节不丢，半关闭不被吃掉', async () => {
  const dev = startDevServer()
  const devPort = await listen(dev.server)
  const state = { requests: [], closes: 0, pauses: 0, resumes: 0, stream: null }
  const service = createPreviewService({
    authorized: () => true,
    protectedPorts: () => new Set(),
    onLog: () => {},
    quicDialer: echoDialer(state),
  })
  const front = await startFront(service)
  const ws = new WebSocket(
    `ws://127.0.0.1:${front.port}/api/mobile/v1/preview?port=${devPort}`,
    { headers: { 'x-dsh-device-credential': 't1.123.abcd' } },
  )
  const chunks = []
  try {
    ws.on('message', (data) => chunks.push(Buffer.from(data)))
    await once(ws, 'open')
    const first = httpGet(`localhost:${devPort}`)
    ws.send(first)
    await waitFor(() => Buffer.concat(chunks).length >= first.length)

    // stdout 的 end 是服务端半关闭：宿主的写端还活着，必须还能继续送字节。
    state.stream.emit('end')
    assert.equal(ws.readyState, WebSocket.OPEN, 'QUIC 流 end 把宿主的半关闭吃掉了')
    const second = Buffer.from('second-chunk')
    ws.send(second)
    await waitFor(() => Buffer.concat(chunks).toString().includes('second-chunk'))
    assert.equal(Buffer.concat(chunks).toString(), first.toString() + 'second-chunk', '字节顺序被改了')
    assert.equal(state.stream.writes.length, 2)

    state.stream.emit('close', 'stream-exit:0')
    await once(ws, 'close')
    assert.equal(dev.seen.length, 0, 'QUIC 已接通时不该再拨原来的 TCP')
    assert.deepEqual(
      {
        ready: service.quicStats().ready,
        fallbacks: service.quicStats().fallbacks,
        path: state.requests[0].path,
        headers: state.requests[0].headers,
      },
      {
        ready: 1,
        fallbacks: 0,
        path: `/api/mobile/v1/preview?port=${devPort}&dsh-quic=1`,
        // 数据流回到宿主还要再判一次鉴权：手机这次出示的凭据必须原样带下去。
        headers: { 'x-dsh-device-credential': 't1.123.abcd' },
      },
    )
  } finally {
    try { ws.terminate() } catch { /* 已关 */ }
    await front.close()
    await new Promise((resolve) => dev.server.close(resolve))
    service.close()
    assert.equal(state.closes, 1, '关闭预览服务要收掉 helper 子进程')
  }
})

test('QUIC 数据面桥回宿主的内层一跳只拨 TCP，不再二次拨 QUIC', async () => {
  const dev = startDevServer()
  const devPort = await listen(dev.server)
  let calls = 0
  const service = createPreviewService({
    authorized: () => true,
    protectedPorts: () => new Set(),
    onLog: () => {},
    quicDialer: () => { calls += 1; return { ready: new Promise(() => {}), close: () => {} } },
  })
  const front = await startFront(service)
  try {
    const outcome = await pipe(front.port, devPort, {
      request: httpGet(`localhost:${devPort}`),
      query: `/api/mobile/v1/preview?port=${devPort}&dsh-quic=1`,
    })
    assert.ok(outcome.text.includes('<h1>dev ok</h1>'), '内层那一跳必须直接走 TCP')
    assert.equal(dev.seen.length, 1)
    assert.equal(calls, 0, '内层再拨一次 QUIC 就是同路径递归')
    assert.deepEqual(
      { attempts: service.quicStats().attempts, ready: service.quicStats().ready },
      { attempts: 0, ready: 0 },
    )
  } finally {
    await front.close()
    await new Promise((resolve) => dev.server.close(resolve))
    service.close()
  }
})

test('注册成功后还没转过字节就断：丢掉 QUIC 改拨 TCP，首批字节照常送达', async () => {
  const dev = startDevServer()
  const devPort = await listen(dev.server)
  const state = { attempts: 0, closes: 0, stream: null }
  const service = createPreviewService({
    authorized: () => true,
    protectedPorts: () => new Set(),
    onLog: () => {},
    quicDialer: () => {
      state.attempts += 1
      const stream = new (require('node:events').EventEmitter)()
      stream.destroyed = false
      stream.write = () => true
      stream.pause = () => {}
      stream.resume = () => {}
      state.stream = stream
      return { ready: Promise.resolve(stream), close: () => { state.closes += 1 } }
    },
  })
  const front = await startFront(service)
  const ws = new WebSocket(`ws://127.0.0.1:${front.port}/api/mobile/v1/preview?port=${devPort}`)
  const chunks = []
  try {
    ws.on('message', (data) => chunks.push(Buffer.from(data)))
    await once(ws, 'open')
    await waitFor(() => Boolean(state.stream))
    // ready 的 then 里才挂上 close 监听并冲 pending：等一拍再模拟数据面断掉。
    await new Promise((resolve) => setImmediate(resolve))
    state.stream.emit('close', 'stream-exit:5')
    await waitFor(() => state.closes === 1)
    ws.send(httpGet(`localhost:${devPort}`))
    await waitFor(() => Buffer.concat(chunks).toString().includes('<h1>dev ok</h1>'))
    assert.equal(dev.seen.length, 1, '零字节中断后必须改拨 TCP')
    assert.deepEqual(
      {
        attempts: service.quicStats().attempts,
        ready: service.quicStats().ready,
        fallbacks: service.quicStats().fallbacks,
        lastReason: service.quicStats().lastReason,
      },
      { attempts: 1, ready: 1, fallbacks: 1, lastReason: 'stream-exit:5' },
    )
  } finally {
    try { ws.terminate() } catch { /* 已关 */ }
    await front.close()
    await new Promise((resolve) => dev.server.close(resolve))
    service.close()
  }
})

test('宿主已经开始回应：数据面中途断掉不再回落 TCP', async () => {
  const dev = startDevServer()
  const devPort = await listen(dev.server)
  const state = { requests: [], closes: 0, pauses: 0, resumes: 0, stream: null }
  const service = createPreviewService({
    authorized: () => true,
    protectedPorts: () => new Set(),
    onLog: () => {},
    quicDialer: echoDialer(state),
  })
  const front = await startFront(service)
  const ws = new WebSocket(`ws://127.0.0.1:${front.port}/api/mobile/v1/preview?port=${devPort}`)
  try {
    await once(ws, 'open')
    ws.send(httpGet(`localhost:${devPort}`))
    await waitFor(() => state.stream && state.stream.writes.length === 1)
    state.stream.emit('close', 'stream-exit:5')
    await once(ws, 'close')
    assert.equal(dev.seen.length, 0, '重投会让同一个请求在 dev server 上出现两遍')
    assert.equal(service.quicStats().fallbacks, 0)
  } finally {
    try { ws.terminate() } catch { /* 已关 */ }
    await front.close()
    await new Promise((resolve) => dev.server.close(resolve))
    service.close()
  }
})

test('只读请求还没等到回应就断：回落 TCP 并把已发出的请求重投一次', async () => {
  const dev = startDevServer()
  const devPort = await listen(dev.server)
  const state = { requests: [], closes: 0, pauses: 0, resumes: 0, stream: null, writes: [] }
  const service = createPreviewService({
    authorized: () => true,
    protectedPorts: () => new Set(),
    onLog: () => {},
    // 只记下写进来的请求，不回任何字节：宿主还没开始回应。
    quicDialer: (request) => {
      const stream = new (require('node:events').EventEmitter)()
      stream.destroyed = false
      state.requests.push(request)
      state.stream = stream
      stream.write = (chunk) => { state.writes.push(Buffer.from(chunk)); return true }
      stream.pause = () => { state.pauses += 1 }
      stream.resume = () => { state.resumes += 1 }
      return { ready: Promise.resolve(stream), close: () => { state.closes += 1; stream.destroyed = true } }
    },
  })
  const front = await startFront(service)
  const ws = new WebSocket(`ws://127.0.0.1:${front.port}/api/mobile/v1/preview?port=${devPort}`)
  const chunks = []
  try {
    ws.on('message', (data) => chunks.push(Buffer.from(data)))
    await once(ws, 'open')
    await waitFor(() => Boolean(state.stream))
    await new Promise((resolve) => setImmediate(resolve))
    const request = httpGet(`localhost:${devPort}`)
    ws.send(request)
    await waitFor(() => state.writes.length === 1)

    // 请求已经写进 QUIC 流，但 dev server 一个字节都没回：回落 TCP 时要把这份请求重投一遍，
    // 否则浏览器会一直等一个永远不会到来的响应。
    state.stream.emit('close', 'stream-exit:5')
    await waitFor(() => chunks.length > 0)
    assert.equal(dev.seen.length, 1, '回落之后 dev server 要收到这条（被重投的）请求')
    assert.ok(Buffer.concat(chunks).toString().includes('<h1>dev ok</h1>'), '重投的请求要拿到正常响应')
    assert.deepEqual(
      {
        attempts: service.quicStats().attempts,
        ready: service.quicStats().ready,
        fallbacks: service.quicStats().fallbacks,
        lastReason: service.quicStats().lastReason,
      },
      { attempts: 1, ready: 1, fallbacks: 1, lastReason: 'stream-exit:5' },
    )
  } finally {
    try { ws.terminate() } catch { /* 已关 */ }
    await front.close()
    await new Promise((resolve) => dev.server.close(resolve))
    service.close()
  }
})

test('非只读请求还没等到回应就断也不回落：重投会让写请求在 dev server 上做两遍', async () => {
  const dev = startDevServer()
  const devPort = await listen(dev.server)
  const state = { requests: [], closes: 0, stream: null, writes: [] }
  const service = createPreviewService({
    authorized: () => true,
    protectedPorts: () => new Set(),
    onLog: () => {},
    quicDialer: (request) => {
      const stream = new (require('node:events').EventEmitter)()
      stream.destroyed = false
      state.requests.push(request)
      state.stream = stream
      stream.write = (chunk) => { state.writes.push(Buffer.from(chunk)); return true }
      stream.pause = () => {}
      stream.resume = () => {}
      return { ready: Promise.resolve(stream), close: () => { state.closes += 1; stream.destroyed = true } }
    },
  })
  const front = await startFront(service)
  const ws = new WebSocket(`ws://127.0.0.1:${front.port}/api/mobile/v1/preview?port=${devPort}`)
  try {
    await once(ws, 'open')
    await waitFor(() => Boolean(state.stream))
    await new Promise((resolve) => setImmediate(resolve))
    ws.send(Buffer.from(`POST /submit HTTP/1.1\r\nHost: localhost:${devPort}\r\nContent-Length: 0\r\n\r\n`))
    await waitFor(() => state.writes.length === 1)
    state.stream.emit('close', 'stream-exit:5')
    await once(ws, 'close')
    assert.equal(dev.seen.length, 0, '写请求不许重投')
    assert.equal(service.quicStats().fallbacks, 0, '非只读请求不回落')
  } finally {
    try { ws.terminate() } catch { /* 已关 */ }
    await front.close()
    await new Promise((resolve) => dev.server.close(resolve))
    service.close()
  }
})

test('回落判据只认 GET/HEAD/OPTIONS，请求行认不出就不重投', () => {
  assert.equal(isIdempotentPreviewMethod('GET'), true)
  assert.equal(isIdempotentPreviewMethod('HEAD'), true)
  assert.equal(isIdempotentPreviewMethod('OPTIONS'), true)
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', '']) {
    assert.equal(isIdempotentPreviewMethod(method), false, method)
  }
  assert.equal(parsePreviewRequestMethod(Buffer.from('GET / HTTP/1.1\r\n')), 'GET')
  assert.equal(parsePreviewRequestMethod(Buffer.from('OPTIONS * HTTP/1.1\r\n')), 'OPTIONS')
  assert.equal(parsePreviewRequestMethod(Buffer.from('GE')), '', '请求行没写完时不许瞎猜')
  assert.equal(parsePreviewRequestMethod(Buffer.from('get / HTTP/1.1\r\n')), '', '不是大写方法名就不认')
  assert.equal(parsePreviewRequestMethod(Buffer.alloc(0)), '')
})

test('impl：开关默认关，助手命令与 stderr 标记按 Go 契约', async () => {
  const { quicPilotEnabledOf, relayAuthorityOf, createQuicPilotDialer } = await impl()
  assert.equal(quicPilotEnabledOf({}), false)
  assert.equal(quicPilotEnabledOf({ quicPilotEnabled: false }), false)
  assert.equal(quicPilotEnabledOf({ quicPilotEnabled: true }), true)
  assert.equal(relayAuthorityOf({ relayUrl: 'wss://relay.example.com:7844' }), 'relay.example.com:7844')
  assert.equal(relayAuthorityOf({ relayUrl: 'wss://[::1]' }), '[::1]:443')
  assert.equal(relayAuthorityOf({}), '')
  assert.equal(createQuicPilotDialer({ resolveBinary: () => null, relay: 'r:1', instanceId: 'i' }), null,
    '没有助手二进制就不注入拨号器')

  const launches = []
  const children = []
  const dialer = createQuicPilotDialer({
    resolveBinary: () => '/fake/dsh-tailcat-host',
    relay: 'relay.example.com:7844',
    instanceId: 'instance-abc',
    secret: 's3cr3t',
    spawn: (binary, args, opts) => {
      const writes = []
      const child = new (require('node:events').EventEmitter)()
      child.pid = 4242
      child.writes = writes
      child.stdinEnds = 0
      child.kills = 0
      child.stdin = new (require('node:events').EventEmitter)()
      child.stdin.writable = true
      child.stdin.write = (chunk) => { writes.push(Buffer.from(chunk)); return true }
      child.stdin.end = () => { child.stdinEnds += 1 }
      child.stdout = new (require('node:events').EventEmitter)()
      child.stdout.pause = () => {}
      child.stdout.resume = () => {}
      child.stderr = new (require('node:events').EventEmitter)()
      child.stderr.setEncoding = () => {}
      child.kill = () => { child.kills += 1 }
      launches.push({ binary, args, opts, child })
      children.push(child)
      return child
    },
  })
  assert.equal(typeof dialer, 'function')

  const attempt = dialer({ path: '/api/mobile/v1/preview?port=5173' })
  assert.equal(launches.length, 1)
  assert.equal(launches[0].binary, '/fake/dsh-tailcat-host')
  assert.deepEqual(launches[0].args, [
    'quic-pilot', '--relay', 'relay.example.com:7844',
    '--instance', 'instance-abc', '--secret', 's3cr3t',
    '--path', '/api/mobile/v1/preview?port=5173',
  ])
  assert.deepEqual(launches[0].opts.stdio, ['pipe', 'pipe', 'pipe'])

  // 手机这次升级出示的设备凭据要原样进命令行；空名字 / 空值不发，别让助手以为带上了。
  dialer({
    path: '/api/mobile/v1/preview?port=5173&dsh-quic=1',
    headers: {
      'x-dsh-device-credential': 't1.123.abcd',
      authorization: 'Bearer t1.123.abcd',
      '': 'ignored',
      blank: '   ',
    },
  })
  assert.deepEqual(launches[1].args.slice(-4), [
    '--header', 'x-dsh-device-credential: t1.123.abcd',
    '--header', 'authorization: Bearer t1.123.abcd',
  ], '凭据要作为 --header 交给助手，空名字与空值不发')
  assert.equal(launches[1].args[launches[1].args.indexOf('--path') + 1], '/api/mobile/v1/preview?port=5173&dsh-quic=1')

  const child = children[0]
  child.stderr.emit('data', 'quic-pilot-ready instance-abc\n')
  const stream = await attempt.ready
  stream.write(Buffer.from('req-bytes'))
  assert.equal(Buffer.concat(child.writes).toString(), 'req-bytes', 'stdin 要写要发的数据')
  const echoed = []
  stream.on('data', (chunk) => echoed.push(Buffer.from(chunk)))
  child.stdout.emit('data', Buffer.from('echo-bytes'))
  assert.equal(Buffer.concat(echoed).toString(), 'echo-bytes', 'stdout 只收服务端回显')

  attempt.close()
  assert.equal(child.kills, 1, 'close 要收掉子进程')
  assert.equal(child.stdinEnds, 1, 'close 要先收 stdin')
  child.emit('exit', 0, null) // 迟到的 exit 不该再抛
  assert.equal(child.kills, 1)
})

test('impl：fallback 标记与提前退出都判注册失败，不把流当控制通道', async () => {
  const { createQuicPilotDialer } = await impl()
  const children = []
  const dialer = createQuicPilotDialer({
    resolveBinary: () => '/fake/helper',
    relay: 'r:1',
    instanceId: 'i-1',
    secret: '',
    spawn: () => {
      const child = new (require('node:events').EventEmitter)()
      child.pid = 1
      child.stdin = new (require('node:events').EventEmitter)()
      child.stdin.writable = true
      child.stdin.write = () => true
      child.stdin.end = () => {}
      child.stdout = new (require('node:events').EventEmitter)()
      child.stdout.pause = () => {}
      child.stdout.resume = () => {}
      child.stderr = new (require('node:events').EventEmitter)()
      child.stderr.setEncoding = () => {}
      child.kill = () => {}
      children.push(child)
      return child
    },
  })
  const first = dialer({ path: '/p' })
  const failed = first.ready.then(() => null, (error) => error.message)
  children[0].stderr.emit('data', 'quic-pilot-fallback register-rejected\n')
  assert.match(await failed, /register-rejected/)

  const second = dialer({ path: '/p' })
  const exited = second.ready.then(() => null, (error) => error.message)
  children[1].emit('exit', 4, null)
  assert.match(await exited, /stream-exit:4/)
})

test('源码契约：默认 3 秒、QUIC 与 TCP 共用同一段搬运、关着不改状态形状', () => {
  assert.equal(QUIC_REGISTER_TIMEOUT_MS, 3000)
  const attach = PREVIEW_SOURCE.indexOf('const attachUpstream =')
  assert.ok(attach > 0, '缺少 attachUpstream')
  const shared = PREVIEW_SOURCE.slice(attach, attach + 2200)
  for (const token of ['SEND_HIGH_WATER_BYTES', 'pending', "ws.send(chunk, { binary: true })", "socketToUpstream.on('close'"]) {
    assert.ok(shared.includes(token), `共用搬运缺少 ${token}`)
  }
  // 低水位在 startResumePoll 里，由共用搬运的 data 处理器调用：两条管道仍是同一份实现。
  assert.ok(shared.includes('startResumePoll()'), '共用搬运没有挂低水位轮询')
  assert.ok(PREVIEW_SOURCE.includes('ws.bufferedAmount <= SEND_LOW_WATER_BYTES'), '低水位恢复判据丢失')
  assert.ok(PREVIEW_SOURCE.includes('attachUpstream(stream, `quic-pilot:${port}`, true)'), 'QUIC 没有走同一段搬运')
  assert.ok(PREVIEW_SOURCE.includes('attachUpstream(socketToUpstream, describeTarget(host))'), 'TCP 没有走同一段搬运')
  assert.ok(PREVIEW_SOURCE.includes('if (quicDialer && quic) dialQuic();'), '未注入拨号器时不该有任何 QUIC 分支')
  assert.ok(PREVIEW_SOURCE.includes('previewCredentialHeaders'), '注册帧没把设备凭据带下去')
  assert.ok(PREVIEW_SOURCE.includes('quicDataPlanePath'), '数据面桥回宿主的那一跳没有被拦住')
  assert.ok(PREVIEW_SOURCE.includes('rollbackToTcp'), '注册成功后的零字节中断没有回落路径')
  assert.ok(PREVIEW_SOURCE.includes('canFallbackToTcp'), '回落判据丢失：会重投写请求')
  assert.ok(PREVIEW_SOURCE.includes("new Set(['GET', 'HEAD', 'OPTIONS'])"), '只读方法白名单丢了')
  assert.ok(PREVIEW_SOURCE.includes('replayRequestHead'), '回落时没有重投已写出的请求字节')
  assert.ok(IMPL_SOURCE.includes('quicStatsOf = () => preview.quicStats()'), '回落账没接进状态取值器')
  assert.ok(IMPL_SOURCE.includes('quicPilot: quic'), '状态没带出 QUIC 诊断')
  assert.ok(DIALER_SOURCE.includes("state && state.quicPilotEnabled === true"), '开关必须只认实例显式开启')
})
