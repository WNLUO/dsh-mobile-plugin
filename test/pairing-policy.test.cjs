// 2026-11-30：需求变为不接老配对——六位码入口不再受理，断言按新口径收紧。
'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { evaluate, normalize, hostPlatform, DEFAULT_POLICY } = require('../lib/relay/pairing-policy.js')
const { createPairHandler, resetPairLocks } = require('../lib/mobile/pairing.js')

test("'code' approves once the transport has already verified the pairing code", () => {
  const decision = evaluate('code', { name: 'iPhone', ip: '203.0.113.7' })
  assert.equal(decision.approved, true)
  assert.equal(decision.policy, 'code')
  // The audit line is the only record now that the popup is gone.
  assert.equal(decision.device, 'iPhone')
  assert.equal(decision.ip, '203.0.113.7')
})

test("'deny' reproduces the previous fail-closed behaviour", () => {
  const decision = evaluate('deny', { name: 'iPhone' })
  assert.equal(decision.approved, false)
  assert.equal(decision.reason, 'pairing policy is deny')
})

// A missing value means state written before the policy existed. It must land on
// the documented default rather than throwing, or upgrading would break pairing.
test('a missing policy falls back to the default instead of throwing', () => {
  for (const value of [undefined, null, '']) {
    assert.equal(normalize(value), DEFAULT_POLICY)
    assert.equal(evaluate(value, {}).approved, true)
  }
})

test('an unrecognised policy normalises to the default', () => {
  assert.equal(normalize('always-yes'), DEFAULT_POLICY)
  assert.equal(normalize(1), DEFAULT_POLICY)
  assert.equal(normalize({}), DEFAULT_POLICY)
})

// 'deny' is the only setting that must never be lost to a round-trip through
// state, so normalisation has to preserve it in both directions.
test("normalisation round-trips both policies", () => {
  assert.equal(normalize(normalize('deny')), 'deny')
  assert.equal(normalize(normalize('code')), 'code')
})

test('a malformed device payload cannot crash the decision', () => {
  for (const device of [undefined, null, 'iPhone', 42, []]) {
    const decision = evaluate('code', device)
    assert.equal(decision.approved, true)
    assert.equal(decision.device, 'unknown')
    assert.equal(decision.ip, '')
  }
})

test('a missing device name is reported as unknown rather than empty', () => {
  assert.equal(evaluate('code', { name: '' }).device, 'unknown')
  assert.equal(evaluate('code', { name: 123 }).device, 'unknown')
})

// The host's own OS must ride along with the approval: the phone paints the device
// row icon from it, and it cannot wait for the first status poll to know the answer.
test('the approval carries the host platform, not the pairing device one', () => {
  assert.equal(hostPlatform().platform, process.platform)
})

test('the host platform is a bare platform identifier the phone can switch on', () => {
  const { platform } = hostPlatform()
  assert.equal(typeof platform, 'string')
  assert.ok(platform.length > 0)
  // `evaluate` reports the *phone's* platform from the request; keep them distinct.
  const decision = evaluate('code', { name: 'iPhone', platform: 'ios' })
  assert.equal(decision.device, 'iPhone')
  assert.notEqual(platform, 'ios')
})

function fakeRes() {
  return {
    status: 0,
    body: null,
    headers: {},
    setHeader(k, v) { this.headers[k] = v },
    writeHead(status) { this.status = status },
    end(raw) { try { this.body = JSON.parse(String(raw)) } catch { this.body = raw } },
  }
}

function fakeReq(payload) {
  const req = new EventEmitter()
  req.headers = {}
  req.socket = { remoteAddress: '10.0.0.1' }
  req.setEncoding = () => {}
  process.nextTick(() => {
    req.emit('data', JSON.stringify(payload))
    req.emit('end')
  })
  return req
}

// 需求变为不接老配对：无 proto 的六位码入口会新产生明文会话，关掉；带 proto 的旧图仍按
// 「已过期、重扫当前二维码」收口。两条路都不签发凭据。
test('六位码入口不再受理，只让重扫当前二维码，不签发', async () => {
  const state = { instanceId: 'policy-pair', pairingCode: '123456', lanSecret: 'x'.repeat(64), pairingPolicy: 'code' }
  let issued = 0
  const handler = createPairHandler({
    state,
    core: {},
    credentials: { issue: () => { issued += 1; return { deviceId: 'd', credential: 'c', expiresAt: 1 } } },
    pairingApproval: { evaluate, hostPlatform },
    log: () => {},
  })
  for (const [body, code] of [
    [{ code: '123456', device: { deviceId: 'old-phone' } }, 'pairing-code-retired'],
    [{ code: '123456', proto: 1, device: { deviceId: 'stale-qr' } }, 'legacy-pairing-retired'],
  ]) {
    resetPairLocks()
    const res = fakeRes()
    await handler(fakeReq(body), res)
    assert.equal(res.status, 400)
    assert.equal(res.body.code, code)
    assert.match(String(res.body.error), /重新扫/)
  }
  assert.equal(issued, 0, '拒绝的形状不许签发任何凭据')
})
