// 2026-12-31：客户端声明 gzip 的 v2 加密配对回包走异步压缩，换码必须等响应 finish 后再做。
// 2026-12-16：补钉配对完成时间/换码在回包写出之后，回包没送出去则二维码仍有效。
// 2026-11-30：需求变为不接老配对——无 proto 的六位码入口不再受理，断言按新口径收紧。
// 验证真实配对成功时间、配对凭据与独立 IPv6 候选契约。
'use strict'

/**
 * 配对路由（`POST /api/mobile/v1/pair`）的行为。
 *
 * 这条路由归宿主：手机在中转上用自己的配对码换 token 与设备凭据。旧实现把它长在独立
 * 的中转进程里，换成 Rust 中转时整块漏了搬，于是手机上点「配对并添加」收到宿主的 405。
 *
 * 钉住四件事：对的码能换到凭据、错的码被拒、连错会被锁、限流锁过之后对的码照样能过。
 *
 * 运行：node --test test/mobile-pairing.test.cjs
 */

const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const http = require('node:http')
const path = require('node:path')
const { test } = require('node:test')
const { EventEmitter } = require('node:events')

const { createPairHandler, resetPairLocks } = require(path.join(__dirname, '..', 'lib', 'mobile', 'pairing.js'))
const core = require(path.join(__dirname, '..', 'lib', 'relay', 'core.js'))
const pairingApproval = require(path.join(__dirname, '..', 'lib', 'relay', 'pairing-policy.js'))
const e2ee = require(path.join(__dirname, '..', 'lib', 'shared', 'e2ee.js'))

const INSTANCE = 'testpair1'
const CODE = '123456'
const SECRET = 'x'.repeat(64)
const TICKET = crypto.randomBytes(32).toString('base64url')

/** 组一份协议 v2 的加密配对请求（模拟手机扫到带票据的二维码）。 */
function sealedBody(device = { deviceId: 'dev-1' }) {
  const deviceKey = crypto.randomBytes(32).toString('base64url')
  const keyId = crypto.randomBytes(8).toString('hex')
  const pairKey = e2ee.derivePairKey(Buffer.from(TICKET, 'base64url'), INSTANCE)
  const plain = JSON.stringify({ device, deviceKey, keyId })
  const sealed = e2ee.seal(pairKey, Buffer.from(plain, 'utf8'), e2ee.pairAad(INSTANCE))
  return { instanceId: INSTANCE, sealed: Buffer.from(sealed).toString('base64') }
}

/** 解开协议 v2 的配对回包，断言它确实是密文。 */
function openedBody(res) {
  const pairKey = e2ee.derivePairKey(Buffer.from(TICKET, 'base64url'), INSTANCE)
  assert.ok(res.body && typeof res.body.sealed === 'string', '带票据的配对回包必须是密文')
  return JSON.parse(e2ee.open(pairKey, Buffer.from(res.body.sealed, 'base64'), e2ee.pairAad(INSTANCE)).toString('utf8'))
}

/** 最小 res 假体：记下状态码与 JSON 体。 */
function fakeRes() {
  return {
    status: 0,
    body: null,
    headers: {},
    writeHead(status, headers) { this.status = status; Object.assign(this.headers, headers || {}) },
    setHeader(k, v) { this.headers[k] = v },
    end(raw) {
      if (raw && this.status === 0) this.status = 200
      try { this.body = JSON.parse(raw) } catch { this.body = raw }
    },
  }
}

/** 带请求体的 req 假体。 */
function fakeReq(payload, ip = '10.0.0.1') {
  const req = new EventEmitter()
  req.headers = { 'x-real-ip': ip }
  req.socket = { remoteAddress: ip }
  req.setEncoding = () => {}
  process.nextTick(() => {
    if (payload !== undefined) req.emit('data', JSON.stringify(payload))
    req.emit('end')
  })
  return req
}

function makeHandler({ policy = 'code', lanEnabled = false, lan = [], v6 = [] } = {}) {
  const issued = []
  const state = { instanceId: INSTANCE, pairingCode: CODE, pairingTicket: TICKET, lanSecret: SECRET, pairingPolicy: policy, lanEnabled }
  const credentials = {
    issue(instanceId, device, token) {
      issued.push({ instanceId, device })
      return { deviceId: device.deviceId || 'dev-1', credential: 'dshc_test', expiresAt: 1 }
    },
  }
  const handler = createPairHandler({
    state,
    core,
    credentials,
    pairingApproval,
    lanCandidates: () => lan,
    ipv6Candidates: () => v6,
    lanPort: () => 18787,
    log: (...a) => issues.push(a),
  })
  return { handler, issued, state }
}

const issues = []

test('带票据的二维码配对成功时签发 token 与设备凭据', async () => {
  resetPairLocks()
  const { handler, issued, state } = makeHandler()
  const started = Date.now()
  const res = fakeRes()
  await handler(fakeReq(sealedBody({ deviceId: 'dev-1', name: 'iPhone', platform: 'ios' })), res)
  assert.ok(state.lastPairingAt >= started, '签发成功后记录绑定成功时间')
  const body = openedBody(res)

  assert.equal(res.status, 200, `应当 200，实际 ${res.status}`)
  assert.equal(body.ok, true)
  assert.equal(body.instanceId, INSTANCE)
  // 只有 cookie 不够：App 拿 token 当 `Authorization: Bearer`，空串会让它卡在
  // 「配对响应缺少 token/cookie」这一步（真机上就是这么撞出来的）。
  assert.match(body.token, /^\S+$/, 'token 必须是非空串，App 用它做 Bearer')
  // §3.2：三样是**同一枚**凭据（`<实例号>.<到期>.<随机>`），不再另签一张全局 HMAC。
  assert.equal(body.token, 'dshc_test', 'token 就是刚签发的那一枚')
  assert.equal(body.cookie, 'dsh_lan=dshc_test', 'cookie 里装同一枚')
  assert.equal(body.deviceCredential, 'dshc_test')
  // 键名必须恰好是 `hostPlatform`：App 落盘的就是它（见 app/src/services/pairApi.ts），
  // 局域网那条（lan-proxy.js）给的也是它。写成 `platform` 时 App 收不到，设备行退回
  // 通用图标——真机上那台 Linux 少的就是企鹅。
  assert.equal(body.hostPlatform, process.platform, '宿主系统标识要带给手机，设备行不用等轮询')
  assert.equal(body.platform, undefined, '别再顺手多给一个 platform，App 不认它')
  assert.equal(body.deviceId, 'dev-1')
  assert.equal(issued.length, 1, '凭据库应当被调用一次')
  assert.equal(issued[0].instanceId, INSTANCE)
})

test('配对响应带回宿主的直连候选（手输公网地址时手机靠它回家）', async () => {
  resetPairLocks()
  const lan = [{ url: 'http://192.168.31.5:18787', address: '192.168.31.5' }]
  const v6 = [{ url: 'http://[240e::1]:18787', address: '240e::1' }]
  const { handler } = makeHandler({ lanEnabled: true, lan, v6 })
  const res = fakeRes()
  await handler(fakeReq(sealedBody({ deviceId: 'dev-1' })), res)

  assert.equal(res.status, 200)
  const body = openedBody(res)
  // App 的 `doPair` 合并的就是这两个字段（见 app/src/services/pairApi.ts）：手输公网地址
  // 配对没有二维码，配对响应是手机拿到内网地址的唯一机会；少了它，回家后公网地址打不通
  // 就只能删设备重配。
  assert.deepEqual(body.lanUrls, ['http://192.168.31.5:18787'])
  assert.deepEqual(body.ipv6Candidates, ['http://[240e::1]:18787'])
})

// PLUG-12：关闭 LAN 只隐藏 IPv4，IPv6 由独立监听继续服务。
test('关掉局域网直连时配对响应保留IPv6候选', async () => {
  resetPairLocks()
  const { handler } = makeHandler({ lanEnabled: false, lan: [{ url: 'http://192.168.31.5:18787' }], v6: [{ url: 'http://[240e::1]:18787' }] })
  const res = fakeRes()
  await handler(fakeReq(sealedBody({ deviceId: 'dev-1' })), res)

  assert.equal(res.status, 200)
  const body = openedBody(res)
  assert.equal(body.lanUrls, undefined)
  assert.deepEqual(body.ipv6Candidates, ['http://[240e::1]:18787'])
})

test('解不开的票据被拒，且不签发凭据', async () => {
  resetPairLocks()
  const { handler, issued, state } = makeHandler()
  const res = fakeRes()
  await handler(fakeReq({ instanceId: INSTANCE, sealed: 'not-a-sealed-payload' }), res)
  assert.equal(state.lastPairingAt, undefined, '配对被拒不记录成功')

  assert.equal(res.status, 401)
  assert.equal(res.body.ok, false)
  assert.equal(issued.length, 0, '解不开的票据绝不能签发凭据')
})

/**
 * 需求变为不接老配对：老 App 不带 `proto`、拿六位码换明文会话的入口会新产生明文凭据，
 * 官方二维码都带票据，这个入口不再受理 —— 不管码对错都回「请用当前二维码重新扫」。
 * 老 Bearer/HMAC 验签兜底、升级桥接口、换身份认上一代号都不走这条入口，另有用例钉着。
 */
test('老 App 形状（无 proto 的六位码）不再受理，提示重扫当前二维码', async () => {
  for (const body of [
    { code: CODE, device: { deviceId: 'legacy-1', name: '旧手机', platform: 'android' } },
    { instanceId: INSTANCE, code: CODE, device: { deviceId: 'legacy-2', name: '旧手机', platform: 'ios' } },
    { code: '000000', device: { deviceId: 'legacy-3' } },
  ]) {
    resetPairLocks()
    const { handler, issued } = makeHandler()
    const res = fakeRes()
    await handler(fakeReq(body), res)
    assert.equal(res.status, 400, `无 proto 的六位码形状必须 400，实际 ${res.status}`)
    assert.equal(res.body.code, 'pairing-code-retired')
    assert.match(String(res.body.error), /重新扫/, '要告诉用户重扫当前那张二维码')
    assert.equal(res.body.proto, undefined, '不再产生明文会话')
    assert.equal(issued.length, 0)
  }
})

test('新 App 带着六位码来（还认得协议）→ 当成过期旧图直接拒，不让人逐位试码', async () => {
  resetPairLocks()
  const { handler, issued } = makeHandler()
  const res = fakeRes()
  // 新 App 只会从二维码配对；走到这一支说明它扫的是一张过期的旧图（里面没有票据）。
  // 这条形状可被逐位试码，所以不再给它开门 —— 让它重扫当前那张。
  await handler(fakeReq({ code: CODE, proto: 1, device: { deviceId: 'dev-9', name: 'iPhone', platform: 'ios' } }), res)

  assert.equal(res.status, 400, `应当 400，实际 ${res.status}`)
  assert.equal(res.body.code, 'legacy-pairing-retired')
  assert.match(String(res.body.error), /重新扫/, '要告诉用户重扫当前二维码')
  assert.equal(issued.length, 0, '拒绝的形状一个凭据都不许签发')
})

test('没有 sealed 的请求一律回 400，不再校验六位码真假', async () => {
  resetPairLocks()
  const { handler } = makeHandler()
  for (const body of [{}, { code: '' }, { code: 'abc' }, { code: '12345' }, { code: '1234567' }, { code: CODE }]) {
    const res = fakeRes()
    await handler(fakeReq(body), res)
    assert.equal(res.status, 400, `请求 ${JSON.stringify(body)} 应当是 400`)
    assert.equal(res.body.code, 'pairing-code-retired')
    assert.equal(res.body.ok, false)
  }
})

test('连错很多次之后限速生效：回 429 且带 retry-after，但从不硬锁', async () => {
  // 旧实现是「错五次锁所有人六十秒」—— 一个陌生人就能让所有人配不上。现在换成不看来源的
  // 全局令牌桶（§10.4）：持续尝试只会变慢，任何时候都能等到下一个令牌。
  resetPairLocks()
  const { handler } = makeHandler()
  let sawRetryAfter = null
  let blocked = false
  for (let i = 0; i < 400 && !blocked; i += 1) {
    const res = fakeRes()
    await handler(fakeReq({ instanceId: INSTANCE, sealed: 'not-a-sealed-payload' }), res)
    if (res.status === 429) {
      blocked = true
      sawRetryAfter = res.headers['retry-after']
    } else {
      assert.equal(res.status, 401, '没被限速时解不开的票据一律 401')
    }
  }
  assert.equal(blocked, true, '连续打满之后必须开始限速')
  assert.ok(Number(sawRetryAfter) >= 1, '429 必须带可用的 retry-after，否则客户端只能瞎等')
})

test('配对策略是 deny 时一律拒绝', async () => {
  resetPairLocks()
  const { handler, issued } = makeHandler({ policy: 'deny' })
  const res = fakeRes()
  await handler(fakeReq(sealedBody({ deviceId: 'dev-1' })), res)

  assert.equal(res.status, 401, 'deny 模式下票据再对也不能进')
  assert.equal(issued.length, 0)
})

test('解不开的票据与策略拒绝回同一个响应，真假不可探测', async () => {
  resetPairLocks()
  const wrong = fakeRes()
  await makeHandler().handler(fakeReq({ instanceId: INSTANCE, sealed: 'not-a-sealed-payload' }), wrong)

  resetPairLocks()
  const denied = fakeRes()
  await makeHandler({ policy: 'deny' }).handler(fakeReq(sealedBody({ deviceId: 'dev-1' })), denied)

  assert.equal(wrong.status, denied.status, '两种失败的状态码必须一致')
  assert.deepEqual(wrong.body, denied.body, '两种失败的响应体必须一致')
})

test('回包没写出去时，凭据不宣告配对完成、码与票据不换', async () => {
  resetPairLocks()
  const rotated = []
  const state = { instanceId: INSTANCE, pairingCode: CODE, pairingTicket: TICKET, lanSecret: SECRET, pairingPolicy: 'code', lanEnabled: false }
  const credentials = { issue: () => ({ deviceId: 'dev-1', credential: 'cred', expiresAt: 1 }) }
  const handler = createPairHandler({
    state, core, credentials, pairingApproval,
    lanCandidates: () => [], ipv6Candidates: () => [], lanPort: () => 18787,
    rotatePairing: () => rotated.push('rotate'),
    log: () => {},
  })
  const res = fakeRes()
  // 模拟客户端在回包前断开：end() 没能把响应交给对端，writableEnded 为 false。
  res.end = function () { this.writableEnded = false }
  await handler(fakeReq(sealedBody({ deviceId: 'dev-1' })), res)

  assert.equal(state.lastPairingAt, undefined, '回包没送出去就不记配对完成时间')
  assert.deepEqual(rotated, [], '回包没送出去就不换码换票据，手机还能拿同一张码重扫')
})

test('回包写出后才记配对完成并换码', async () => {
  resetPairLocks()
  const events = []
  const state = { instanceId: INSTANCE, pairingCode: CODE, pairingTicket: TICKET, lanSecret: SECRET, pairingPolicy: 'code', lanEnabled: false }
  const credentials = { issue: () => ({ deviceId: 'dev-1', credential: 'cred', expiresAt: 1 }) }
  const handler = createPairHandler({
    state, core, credentials, pairingApproval,
    lanCandidates: () => [], ipv6Candidates: () => [], lanPort: () => 18787,
    rotatePairing: () => events.push('rotate'),
    log: () => {},
  })
  const res = fakeRes()
  res.end = function (raw) {
    events.push('write')
    try { this.body = JSON.parse(raw) } catch { this.body = raw }
    this.writableEnded = true
  }
  const started = Date.now()
  await handler(fakeReq(sealedBody({ deviceId: 'dev-1' })), res)

  assert.deepEqual(events, ['write', 'rotate'], '先写回包、再换码')
  assert.ok(state.lastPairingAt >= started, '回包写出后才记完成时间')
})

test('客户端声明 gzip 的 v2 配对回包在异步压缩 finish 后仍换码', async () => {
  resetPairLocks()
  const events = []
  const state = { instanceId: INSTANCE, pairingCode: CODE, pairingTicket: TICKET, lanSecret: SECRET, pairingPolicy: 'code', lanEnabled: false }
  const credentials = { issue: () => ({ deviceId: 'dev-1', credential: 'cred', expiresAt: 1 }) }
  const handler = createPairHandler({
    state, core, credentials, pairingApproval,
    lanCandidates: () => [], ipv6Candidates: () => [], lanPort: () => 18787,
    rotatePairing: () => events.push('rotate'),
    log: () => {},
  })
  const server = http.createServer((req, res) => { void handler(req, res) })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const body = JSON.stringify({ instanceId: INSTANCE, ...sealedBody({ deviceId: 'dev-1' }) })
    const sealed = await new Promise((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1', port: server.address().port,
        path: '/api/mobile/v1/pair', method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          'accept-encoding': 'gzip, deflate',
        },
      }, (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }))
      })
      req.on('error', reject)
      req.end(body)
    })
    assert.equal(sealed.status, 200, '加密配对回包 200')
    assert.ok(openedBody({ body: JSON.parse(sealed.body.toString('utf8')) }), '回包仍可解密')
    assert.ok(state.lastPairingAt > 0, '响应真正送出后才记完成时间')
    assert.deepEqual(events, ['rotate'], '客户端声明 gzip 时也必须换码换票据')
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

// 需求变更（2026-12-17）：离线推送恢复，配对回包要重新下发总控 `control` 三格。
test('配对回包带总控 control 三格', async () => {
  resetPairLocks()
  const state = { instanceId: INSTANCE, pairingCode: CODE, pairingTicket: TICKET, lanSecret: SECRET, pairingPolicy: 'code', lanEnabled: false }
  const credentials = { issue: () => ({ deviceId: 'dev-1', credential: 'cred', expiresAt: 1 }) }
  const handler = createPairHandler({
    state, core, credentials, pairingApproval,
    lanCandidates: () => [], ipv6Candidates: () => [], lanPort: () => 18787,
    getControl: () => ({ url: 'https://control.test/findme', token: 'write-1', readToken: 'read-1' }),
    log: () => {},
  })
  const res = fakeRes()
  await handler(fakeReq(sealedBody({ deviceId: 'dev-1', name: 'iPhone', platform: 'ios' })), res)
  assert.equal(res.status, 200)
  assert.deepEqual(openedBody(res).control, {
    url: 'https://control.test/findme',
    token: 'write-1',
    readToken: 'read-1',
  }, '配对成功后顺手把总控入口与令牌带过去')
})

test('还没拿到总控令牌时配对回包不带 control', async () => {
  resetPairLocks()
  const state = { instanceId: INSTANCE, pairingCode: CODE, pairingTicket: TICKET, lanSecret: SECRET, pairingPolicy: 'code', lanEnabled: false }
  const credentials = { issue: () => ({ deviceId: 'dev-1', credential: 'cred', expiresAt: 1 }) }
  const handler = createPairHandler({
    state, core, credentials, pairingApproval,
    lanCandidates: () => [], ipv6Candidates: () => [], lanPort: () => 18787,
    getControl: () => null,
    log: () => {},
  })
  const res = fakeRes()
  await handler(fakeReq(sealedBody({ deviceId: 'dev-1', name: 'iPhone', platform: 'ios' })), res)
  assert.equal(res.status, 200)
  assert.equal(openedBody(res).control, undefined, '还没拿到令牌就整格不写')
})

// 需求变更（2026-12-26）：离线推送拆成独立服务（dsh-push），配对回包要多带一格 `push`。
test('配对回包带独立推送服务的 push 两格', async () => {
  resetPairLocks()
  const state = { instanceId: INSTANCE, pairingCode: CODE, pairingTicket: TICKET, lanSecret: SECRET, pairingPolicy: 'code', lanEnabled: false }
  const credentials = { issue: () => ({ deviceId: 'dev-1', credential: 'cred', expiresAt: 1 }) }
  const handler = createPairHandler({
    state, core, credentials, pairingApproval,
    lanCandidates: () => [], ipv6Candidates: () => [], lanPort: () => 18787,
    // 两格同时下发：总控管设备地址，推送服务只管发通知，谁也不替代谁。
    getControl: () => ({ url: 'https://control.test/findme', token: 'write-1', readToken: 'read-1' }),
    getPush: () => ({ url: 'https://push.test', registerKey: 'push-reg-1' }),
    log: () => {},
  })
  const res = fakeRes()
  await handler(fakeReq(sealedBody({ deviceId: 'dev-1', name: 'iPhone', platform: 'ios' })), res)
  assert.equal(res.status, 200)
  assert.deepEqual(openedBody(res).push, {
    url: 'https://push.test',
    registerKey: 'push-reg-1',
  }, '配了推送服务就顺手带给手机，配完立刻能按它登记')
  assert.ok(openedBody(res).control, 'control 那格照旧下发，两条路并存')
})

test('没配推送服务时配对回包不带 push', async () => {
  resetPairLocks()
  const state = { instanceId: INSTANCE, pairingCode: CODE, pairingTicket: TICKET, lanSecret: SECRET, pairingPolicy: 'code', lanEnabled: false }
  const credentials = { issue: () => ({ deviceId: 'dev-1', credential: 'cred', expiresAt: 1 }) }
  const handler = createPairHandler({
    state, core, credentials, pairingApproval,
    lanCandidates: () => [], ipv6Candidates: () => [], lanPort: () => 18787,
    getControl: () => ({ url: 'https://control.test/findme', token: 'write-1', readToken: 'read-1' }),
    getPush: () => null,
    // 老宿主根本没有这个取值器：一样不能凭空写出一格。
    log: () => {},
  })
  const res = fakeRes()
  await handler(fakeReq(sealedBody({ deviceId: 'dev-1', name: 'iPhone', platform: 'ios' })), res)
  assert.equal(res.status, 200)
  assert.equal(openedBody(res).push, undefined, '没配推送服务就整格不写')
})
