// 2026-12-12：换代实例 ID 守卫——同密钥换代走重置、ID 不变不重置、关闭清理、旧路径不再被信任。
// 2026-12-28：后台助手下载完成要通知仍缺助手的会话重新识别并拉起（status 仍不重探）。
'use strict'

// 直连隧道宿主侧守卫：配对等待逐次回收，重复取码仍能完成；身份落盘与吊销保持一致。
// 2026-12-06：助手进程没起来时错误只在进程状态里，面板状态必须把这条原因透出去。
//
// 这些断言守的是三件「错了不会报错、只会悄悄不生效」的事：
//   1. 助手的身份（私钥 / 预共享密钥 / 区域）必须真的写进 relay.json —— 不写，电脑一重启
//      地址就换，手机那边表现为「昨天还能连，今天连不上」。
//   2. 写不进去必须回执 false —— 助手会回滚白名单；谎报 true 就成了「界面上已吊销、实际
//      还连着」。
//   3. 配对窗口只交还一次：窗口关掉之后，路由不能再拿到一把能用的钥匙。

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { createTailcatSession } = require('../lib/tailcat/session.cjs')
const {
  ASSETS, CHECKSUMS_NAME, MANIFEST_NAME, RELEASE_TAG, TAILCAT_VERSION,
  cachedBinary, ensureTailcatHelper,
} = require('../lib/tailcat/provision.cjs')

/** 假助手：只记调用；事件由 session._event 直接喂（真路径是子进程 stdout）。 */
function fakeHost() {
  const calls = { start: 0, pair: [], ack: [], setAllowed: [], closed: 0 }
  return {
    calls,
    start() { calls.start += 1 },
    pair(ttl) { calls.pair.push(ttl) },
    ack(id, ok) { calls.ack.push([id, ok]) },
    setAllowed(keys) { calls.setAllowed.push(keys) },
    status() { return { running: true, ready: true, address: 'tcpTEST' } },
    close() { calls.closed += 1; return Promise.resolve() },
  }
}

function makeSession(overrides = {}) {
  const disk = { tailcatEnabled: true, tailcatState: null, tailcatAllowedClients: [] }
  const host = fakeHost()
  let failWrite = false
  const writes = []
  const session = createTailcatSession({
    readState: () => ({ ...disk }),
    writeState: patch => {
      if (failWrite) throw new Error('disk full')
      writes.push(patch)
      Object.assign(disk, patch)
    },
    localPort: 19000,
    hostName: () => 'test-mac',
    host,
    ...overrides,
  })
  const emit = event => session._event(event)
  return { session, host, disk, writes, emit, fail: () => { failWrite = true } }
}

test('persist 事件把助手身份与白名单落进配置，并回执 true', () => {
  const { session, host, disk, writes, emit } = makeSession()
  session.start()
  emit({ event: 'persist', id: '1', state: '{"v":1}', allowedClients: ['nodekey:aa'] })
  assert.equal(writes.length, 1)
  assert.equal(disk.tailcatState, '{"v":1}')
  assert.deepEqual(disk.tailcatAllowedClients, ['nodekey:aa'])
  assert.deepEqual(host.calls.ack, [['1', true]])
})

test('写盘失败必须回执 false（助手据此回滚白名单）', () => {
  const { session, host, emit, fail } = makeSession()
  session.start()
  fail()
  emit({ event: 'persist', id: '2', state: null, allowedClients: ['nodekey:bb'] })
  assert.deepEqual(host.calls.ack, [['2', false]])
})

test('配对窗口：pairing 事件交出地址、一次性私钥、证明串', async () => {
  const { session, host, emit } = makeSession()
  session.start()
  const pending = session.openPairingWindow(120)
  assert.deepEqual(host.calls.pair, [120])
  emit({ event: 'pairing', address: 'tcpADDR', port: 48942, key: 'privkey:' + 'a'.repeat(64), proof: 'p'.repeat(43), expiresAt: 1 })
  const window = await pending
  assert.equal(window.address, 'tcpADDR')
  assert.equal(window.port, 48942)
  assert.ok(window.key.startsWith('privkey:'))
  assert.equal(window.proof.length, 43)
})

test('窗口关掉之后再问，拿到的是 null（不能再拿一把能用的钥匙）', async () => {
  const { session, host, emit } = makeSession()
  session.start()
  const pending = session.openPairingWindow(120)
  emit({ event: 'pairingClosed' })
  assert.equal(await pending, null)
})

test('短时间再次取码：上一发的超时不能吞掉新请求，新请求到期正常返回', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { session, emit } = makeSession()
  const first = session.openPairingWindow(120)
  t.mock.timers.tick(1000)
  emit({ event: 'pairing', address: 'first', key: 'key', proof: 'proof', expiresAt: 120 })
  assert.equal((await first).address, 'first')
  t.mock.timers.tick(1000)
  let settled = false
  const second = session.openPairingWindow(120).then((value) => { settled = true; return value })
  t.mock.timers.tick(18000)
  await Promise.resolve()
  assert.equal(settled, false, '第二次请求不能提前超时')
  t.mock.timers.tick(2000)
  await Promise.resolve()
  assert.equal(settled, true, '第二次请求必须在自己的超时点返回，不能一直显示没取到二维码')
  assert.equal(await second, null)
  await session.stop()
})

test('成功、失败、窗口关闭或停止之后，旧定时器不会影响下一次取码', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const event of ['pairing', 'error', 'pairingClosed', 'paired', 'stop']) {
    const { session, emit } = makeSession()
    const first = session.openPairingWindow(120)
    t.mock.timers.tick(1000)
    if (event === 'stop') await session.stop()
    else emit({ event, address: 'first', key: 'key', proof: 'proof', expiresAt: 120, client: 'nodekey:a' })
    await first
    const second = session.openPairingWindow(120)
    assert.equal(session.openPairingWindow(120), second, '并发取码复用同一个等待')
    t.mock.timers.tick(19500)
    emit({ event: 'pairing', address: 'second', key: 'key', proof: 'proof', expiresAt: 120 })
    assert.equal((await second).address, 'second', event)
    await session.stop()
  }
})

test('助手发送配对请求时抛错仍结束等待，下次取码可以重新开始', async () => {
  const host = fakeHost()
  host.pair = () => { throw new Error('helper stopped') }
  const { session } = makeSession({ host })
  assert.equal(await session.openPairingWindow(120), null)
  assert.equal(await session.openPairingWindow(120), null)
  await session.stop()
})

// PLUG-16：paired 只确认窗口；名单已由 persist/ack 原子确认，不能复活后来吊销的设备。
test('paired 不重复写名单，也不把已吊销的设备加回来', () => {
  const { session, host, disk, emit } = makeSession()
  session.start()
  emit({ event: 'paired', address: 'tcpADDR', client: 'nodekey:cc' })
  emit({ event: 'paired', address: 'tcpADDR', client: 'nodekey:cc' })
  assert.deepEqual(disk.tailcatAllowedClients, [])
})

test('吊销走 setAllowed：先落盘，再告诉助手', () => {
  const { session, host, disk, emit } = makeSession()
  session.start()
  assert.equal(session.setAllowed(['nodekey:dd']), true)
  assert.deepEqual(disk.tailcatAllowedClients, ['nodekey:dd'])
  assert.deepEqual(host.calls.setAllowed, [['nodekey:dd']])
})

test('内置保底隧道默认开：没写过开关那格也算开，显式关掉保持关', () => {
  const disk = { tailcatState: null, tailcatAllowedClients: [] }
  const session = createTailcatSession({
    readState: () => ({ ...disk }),
    writeState: patch => { Object.assign(disk, patch) },
    localPort: 19000,
    hostName: () => 'test-mac',
    host: fakeHost(),
  })
  assert.equal(session.status().enabled, true, '从没写过这一格按默认开')
  assert.equal(disk.tailcatEnabled, undefined)
  session.start()
  assert.equal(session.setEnabled(false), true)
  assert.equal(disk.tailcatEnabled, false, '用户显式关掉落 false，重启后保持关')
  assert.equal(session.status().enabled, false)
})

test('总开关关掉时停进程，白名单留着（再打开不用重新配对）', () => {
  const { session, host, disk, emit } = makeSession()
  session.start()
  assert.equal(session.setEnabled(false), true)
  assert.equal(host.calls.closed, 1)
  assert.deepEqual(disk.tailcatAllowedClients, [])
  assert.equal(disk.tailcatEnabled, false)
})

test('status 报告这台机器上这条通道能不能用', () => {
  const { session, host, emit } = makeSession()
  session.start()
  const status = session.status()
  assert.equal(status.available, true)
  assert.equal(status.ready, true)
  assert.equal(status.address, 'tcpTEST')
})

test('助手根本没起来时，进程状态里的失败原因要透到面板', () => {
  // 助手没起来就没有 stdout 的 error 事件，session 自己的 lastError 会是空的；
  // 只认 lastError 的话面板按 error/ready 渲染时就永远卡在「正在启动」。
  const message = '系统不允许运行助手：权限被拒，可能被系统安全策略拦截'
  const host = fakeHost()
  host.status = () => ({ running: false, ready: false, address: '', error: message })
  const { session } = makeSession({ host })
  session.start()
  assert.equal(session.status().error, message)
  assert.equal(session.status().running, false)
})

test('老设备报名：加进白名单之后回它该拨的地址', async () => {
  const { session, host, disk } = makeSession()
  session.start()
  const entry = await session.enroll('nodekey:' + 'e'.repeat(64))
  assert.deepEqual(disk.tailcatAllowedClients, ['nodekey:' + 'e'.repeat(64)])
  assert.equal(entry.address, 'tcpTEST')
  assert.equal(entry.port, 48941)
  assert.deepEqual(host.calls.setAllowed, [['nodekey:' + 'e'.repeat(64)]])
})

test('老设备报名：公钥形状不对时什么都不做', async () => {
  const { session, host, disk } = makeSession()
  session.start()
  assert.equal(await session.enroll('not-a-key'), null)
  assert.deepEqual(disk.tailcatAllowedClients, [])
  assert.deepEqual(host.calls.setAllowed, [])
})

test('助手装晚了：第一次找不到，之后入口上重探到就能正常拉起', async () => {
  // 助手是可选依赖，插件加载那一刻可能还没装好（镜像跳过 optionalDependencies、装晚了）。
  // 早先的做法是加载时找不到就把这条通道永久判死，用户必须重开 DSH 才好。
  const disk = { tailcatEnabled: true, tailcatState: null, tailcatAllowedClients: [] }
  const host = fakeHost()
  let found = false
  const session = createTailcatSession({
    readState: () => ({ ...disk }),
    writeState: patch => Object.assign(disk, patch),
    localPort: 19000,
    host,
    resolveBinary: () => (found ? '/opt/helpers/dsh-tailcat-host' : null),
  })
  const emit = event => session._event(event)

  session.start()
  assert.equal(session.status().available, false, '还没装助手时该如实说没有')
  assert.equal(session.status().error, 'helper-missing')
  assert.equal(await session.openPairingWindow(120), null)
  assert.deepEqual(host.calls.pair, [])

  // 装上了：不需要重开插件，下一次开码就该起来。
  found = true
  const pending = session.openPairingWindow(120)
  assert.equal(host.calls.start, 1, '入口被调用时要重新探一次二进制并拉起')
  assert.deepEqual(host.calls.pair, [120])
  assert.equal(session.status().available, true)
  assert.equal(session.status().error, '', '找到助手之后不能再留着「没有助手」那条旧结论')

  emit({ event: 'pairing', address: 'tcpADDR', port: 48942, key: 'privkey:' + 'a'.repeat(64), proof: 'p'.repeat(43), expiresAt: 1 })
  assert.equal((await pending).address, 'tcpADDR')
})

test('后台助手下载完成：先保持 helper-missing，落盘后自动重探并拉起', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tailcat-session-wake-'))
  try {
    const platform = 'linux-x64'
    const asset = ASSETS[platform]
    const bytes = Buffer.from(`fake-dsh-tailcat-host-${TAILCAT_VERSION}-${platform}`)
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex')
    const manifest = {
      version: TAILCAT_VERSION,
      tag: RELEASE_TAG,
      assets: { [platform]: { asset: asset.file, sha256, size: bytes.length } },
    }
    const sums = `${sha256}  ${asset.file}\n`
    const response = body => ({ ok: true, status: 200, text: async () => body })
    const fetchImpl = async url => {
      if (url.endsWith(`/${MANIFEST_NAME}`)) return response(JSON.stringify(manifest))
      if (url.endsWith(`/${CHECKSUMS_NAME}`)) return response(sums)
      if (url.endsWith(`/${asset.file}`)) {
        return { ok: true, status: 200, headers: { get: () => String(bytes.length) }, body: ReadableStream.from([bytes]) }
      }
      return { ok: false, status: 404 }
    }
    const disk = { tailcatEnabled: true, tailcatState: null, tailcatAllowedClients: [] }
    const host = fakeHost()
    const session = createTailcatSession({
      readState: () => ({ ...disk }),
      writeState: patch => Object.assign(disk, patch),
      localPort: 19000,
      host,
      resolveBinary: () => cachedBinary({ home, platformId: platform }),
    })
    session.start()
    assert.equal(session.status().error, 'helper-missing')
    assert.equal(host.calls.start, 0)

    const result = await ensureTailcatHelper({ home, platformId: platform, baseUrl: 'https://example.test/wake', fetchImpl })
    assert.equal(result.ok, true, result.message || '')
    assert.equal(session.status().available, true, '下载完成通知到达后要重新识别助手')
    assert.equal(session.status().error, '', '找到助手后不能留着旧结论')
    assert.equal(host.calls.start, 1, '无需开码或重启，通知后应直接拉起助手')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})


test('吊销后迟到的旧persist被拒绝，最新回执和重启保留新名单', () => {
  const { session, host, disk, emit } = makeSession()
  session.start()
  emit({ event: 'persist', id: '1', state: 'identity-a', allowedClients: ['old'] })
  session.setAllowed(['new'])
  emit({ event: 'persist', id: '2', state: 'identity-old', allowedClients: ['old'] })
  emit({ event: 'paired', client: 'old', address: 'tcpADDR' })
  assert.deepEqual(disk.tailcatAllowedClients, ['new'])
  assert.equal(disk.tailcatState, 'identity-a')
  assert.deepEqual(host.calls.ack.at(-1), ['2', false])
  emit({ event: 'persist', id: '3', state: 'identity-a', allowedClients: ['new'] })
  assert.deepEqual(host.calls.ack.at(-1), ['3', true])
})

test('关闭后吊销最后设备再空名单启动，新配对persist正常且旧代回执无效', async () => {
  const disk = { tailcatEnabled: true, tailcatState: 'identity-a', tailcatAllowedClients: ['old'] }
  const generations = []
  const session = createTailcatSession({
    localPort: 19000,
    readState: () => ({ ...disk }),
    writeState: patch => Object.assign(disk, patch),
    resolveBinary: () => 'helper',
    createHost(options) {
      let running = false
      const replies = []
      const host = {
        start() { running = true; options.readState(); options.onEvent({ event: 'ready', address: '' }) },
        close() { running = false; return Promise.resolve() },
        status: () => ({ running }),
        setAllowed() {},
        ack(id, ok) { replies.push(JSON.stringify({ command: 'ack', id, ok })) },
      }
      generations.push({ options, host, replies,
        emit: text => options.onEvent(JSON.parse(text)) })
      return host
    },
  })
  session.start()
  const old = generations[0]
  session.setEnabled(false)
  assert.equal(session.setAllowed([]), true)
  session.setEnabled(true)
  const current = generations[1]
  assert.deepEqual(current.options.allowedClients, [])
  // 空名单启动只会 ready，不会有 persist 可用来解除旧确认门。
  current.emit('{"event":"persist","id":"1","state":"identity-a","allowedClients":["new"]}')
  assert.deepEqual(disk.tailcatAllowedClients, ['new'])
  assert.deepEqual(JSON.parse(current.replies.at(-1)), { command: 'ack', id: '1', ok: true })
  old.emit('{"event":"persist","id":"2","state":"identity-old","allowedClients":["old"]}')
  assert.deepEqual(disk.tailcatAllowedClients, ['new'])
  assert.equal(disk.tailcatState, 'identity-a')
  assert.equal(old.replies.length, 0)
  // 当前助手自动重拉也按最新存储启动，旧 setAllowed 确认门不得跨进程存活。
  session.setAllowed([])
  current.options.readState()
  current.emit('{"event":"ready","address":""}')
  current.emit('{"event":"persist","id":"3","state":"identity-a","allowedClients":["newer"]}')
  assert.deepEqual(disk.tailcatAllowedClients, ['newer'])
  assert.deepEqual(JSON.parse(current.replies.at(-1)), { command: 'ack', id: '3', ok: true })
  await session.stop()
})

// 换代实例 ID：密钥不变、进程代次变；旧 UDP 直连信任必须作废，先回中继，新确认才切回。
test('同密钥换代：实例 ID 变化重置直连信任并拆掉旧会话', async () => {
  let id = 'gen-A'
  const { session, host, emit } = makeSession({ instanceId: () => id })
  session.start()
  emit({ event: 'p2pStatus', peerKey: 'nodekey:aa', path: 'direct', active: true, url: 'http://10.0.0.2:48950' })
  assert.equal(session.trustedDirect().get('nodekey:aa').url, 'http://10.0.0.2:48950')
  const before = session.instanceChangesOf()

  id = 'gen-B'
  assert.equal(session.status().instanceId, 'gen-B', '取值函数形式换代后，状态查询就能察觉新代次')
  assert.equal(session.instanceChangesOf(), before + 1)
  assert.equal(session.trustedDirect().size, 0, '换代清掉上一代客户端的 UDP 直连地址')
  assert.equal(host.calls.closed, 1, '旧会话/进程被真正拆掉，不留后台任务')
  assert.match(session.status().directResetReason, /^instance:/)
})

test('实例 ID 不变不重置：信任表与会话原样保留', () => {
  const { session, host, emit } = makeSession({ instanceId: 'gen-A' })
  session.start()
  emit({ event: 'p2pStatus', peerKey: 'nodekey:bb', path: 'direct', active: true, url: 'http://10.0.0.3:48950' })
  const before = session.instanceChangesOf()
  session.status()
  session.status()
  assert.equal(session.observeInstance('gen-A'), false, '代次没变返回 false')
  assert.equal(session.instanceChangesOf(), before)
  assert.equal(session.trustedDirect().size, 1, '同代不重置，直连信任保留')
  assert.equal(host.calls.closed, 0, '同代不拆会话')
})

test('关闭清理：停会话收掉配对等待、定时器与直连信任', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { session, host, emit } = makeSession()
  session.start()
  emit({ event: 'p2pStatus', peerKey: 'nodekey:cc', path: 'direct', active: true, url: 'http://10.0.0.4:48950' })
  const pending = session.openPairingWindow(120)
  await session.stop()
  assert.equal(await pending, null, '关闭收掉在等的取码')
  assert.equal(session.trustedDirect().size, 0, '关闭清掉直连信任')
  assert.equal(host.calls.closed, 1)

  t.mock.timers.tick(25000)
  const next = session.openPairingWindow(120)
  emit({ event: 'pairing', address: 'tcpOK', port: 48942, key: 'privkey:' + 'a'.repeat(64), proof: 'p'.repeat(43), expiresAt: 1 })
  assert.equal((await next).address, 'tcpOK', '旧定时器已清，新的取码照常完成')
})

test('旧路径不再被信任：换代后旧 UDP 地址作废，须新代自己的直连确认才切回', () => {
  const { session, emit } = makeSession({ instanceId: 'gen-1' })
  session.start()
  emit({ event: 'p2pStatus', peerKey: 'nodekey:dd', path: 'direct', active: true, url: 'http://dead-port' })
  assert.equal(session.trustedDirect().get('nodekey:dd').url, 'http://dead-port')
  session.observeInstance('gen-2')
  assert.equal(session.trustedDirect().has('nodekey:dd'), false, '换代后旧地址不再可信')
  assert.deepEqual(session.status().directPeers, [])

  session.start()
  emit({ event: 'p2pStatus', peerKey: 'nodekey:dd', path: 'punching', active: false, url: 'http://dead-port' })
  assert.equal(session.trustedDirect().has('nodekey:dd'), false, '打洞中不算直连确认')
  emit({ event: 'p2pStatus', peerKey: 'nodekey:dd', path: 'direct', active: true, url: 'http://fresh-port' })
  assert.equal(session.trustedDirect().get('nodekey:dd').url, 'http://fresh-port', '新代确认后才切回直连')
})

test('同密钥换代不重造密钥：助手仍拿盘上持久化的身份', () => {
  const disk = { tailcatEnabled: true, tailcatState: 'persisted-identity', tailcatAllowedClients: [] }
  const seen = []
  const session = createTailcatSession({
    readState: () => ({ ...disk }),
    writeState: patch => Object.assign(disk, patch),
    localPort: 19000,
    instanceId: 'gen-1',
    resolveBinary: () => 'helper',
    createHost(options) {
      seen.push(options)
      return { start() {}, close() { return Promise.resolve() }, status() { return { running: false } }, setAllowed() {}, ack() {} }
    },
  })
  session.start()
  assert.equal(seen[0].state, 'persisted-identity')
  assert.equal(seen[0].instanceId, 'gen-1')
  session.observeInstance('gen-2')
  session.start()
  assert.equal(seen[1].state, 'persisted-identity', '换代沿用持久身份，不给服务端多留一条客户端条目')
  assert.equal(seen[1].instanceId, 'gen-2')
})
