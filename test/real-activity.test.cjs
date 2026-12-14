// 2026-12-14：可选真实操作日志（activityLogFile）守卫：只记明确的用户动作、每台设备 30 秒一行、
// 只写五个字段、滚动封顶、重投不算新操作；没配路径时装配层一行都不写。
'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { tmpdir } = require('node:os')
const path = require('node:path')
const LIB = path.resolve(__dirname, '../lib')
const { createActivityLogger, requestType, INTERVAL_MS, MAX_BYTES } = require(path.join(LIB, 'mobile/real-activity.cjs'))
const { createGuarded } = require(path.join(LIB, 'mobile/guarded.js'))
const tablet = { deviceId: 'fe58818b-481b-4e7a-a822-72b9ee97274d', model: 'OPPO OPD2515', platform: 'Android',
  deviceKey: 'synthetic-device-key', token: 'synthetic-token', pairingCode: 'synthetic-pair-code' }
let nextRequest = 0
const req = (route, method = 'POST') => {
  const id = ++nextRequest
  return { url: '/api/mobile/v1/' + route, method, headers: { 'x-dsh-request-id': `synthetic-request-${id}` },
    body: { clientMessageId: `synthetic-message-${id}`, sessionId: 'synthetic-session' } }
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'aihub-activity-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'ai-hub-activity.log')
  let at = 1_795_862_400_000
  return { file, note: createActivityLogger(file, () => at), advance: (ms) => { at += ms },
    lines: () => fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse) }
}

test('explicit interactions count, background requests and extension latency never count', () => {
  assert.equal(requestType(req('session/send?token=synthetic-query-secret')), 'session/send')
  assert.equal(requestType(req('question/respond')), 'question/respond')
  assert.equal(requestType(req('session/search?q=synthetic-private', 'GET')), 'session/search')
  for (const route of ['status', 'sessions', 'monitor', 'session', 'session/messages', 'session/head',
    'session/read', 'session/delivery', 'session/stats', 'session/stream', 'events/stream',
    'mux', 'ping', 'pong', 'connection-info', 'device-profile/refresh', 'push/register',
    'extension/events', 'extension/stream', 'extension/data', 'new-unknown-route']) {
    for (const method of ['GET', 'POST']) assert.equal(requestType(req(route, method)), null, method + ' ' + route)
  }
  for (const service of ['dsh-ai-hub-latency', 'other-auto-polling-extension']) {
    assert.equal(requestType({ ...req('extension/data'), body: { service, path: '/ping', method: 'POST' } }), null)
  }
  assert.equal(requestType(req('session/send', 'OPTIONS')), null)
  assert.equal(requestType({ url: '/api/dsh-ai-hub-latency/ping', method: 'POST' }), null)
})

test('each device has its own 30 second limit; ignored requests do not consume it', t => {
  const f = fixture(t)
  f.note(req('status'), tablet)
  assert.equal(fs.existsSync(f.file), false)
  f.note(req('session/send'), tablet)
  f.note(req('question/respond'), tablet)
  f.note(req('question/respond'), { ...tablet, deviceId: 'synthetic-iphone', model: 'iPhone 17', platform: 'iOS' })
  f.advance(INTERVAL_MS - 1)
  f.note(req('session/send'), tablet)
  assert.equal(f.lines().length, 2)
  f.advance(1)
  f.note(req('session/send'), tablet)
  assert.equal(f.lines().length, 3)
})

test('only the five permitted fields are written; no query, body, name or credential leakage', t => {
  const f = fixture(t)
  const record = { ...tablet, name: 'synthetic-name-secret', model: 'OPPO OPD2515\nforged-line' }
  f.note({ ...req('session/send?ticket=synthetic-query-secret'), body: { clientMessageId: 'synthetic-message', content: 'synthetic-content-secret' },
    headers: { authorization: 'synthetic-auth-secret' } }, record)
  const [entry] = f.lines()
  assert.deepEqual(Object.keys(entry), ['at', 'type', 'deviceId', 'model', 'platform'])
  assert.equal(entry.deviceId, tablet.deviceId)
  assert.equal(entry.type, 'session/send')
  assert.equal(new Date(entry.at).toISOString(), entry.at)
  assert.equal(fs.readFileSync(f.file, 'utf8').split('\n').length, 2)
  assert.doesNotMatch(fs.readFileSync(f.file, 'utf8'), /synthetic-(?:device-key|token|pair-code|name-secret|query-secret|content-secret|auth-secret)/)
  f.note(req('session/send'), null)
  f.note(req('session/send'), { deviceId: '' })
  assert.equal(f.lines().length, 1)
})

test('rotation caps both current and single previous file, overwriting the previous generation', t => {
  const f = fixture(t)
  fs.writeFileSync(f.file, 'a'.repeat(MAX_BYTES))
  f.note(req('session/send'), tablet)
  assert.equal(fs.statSync(f.file + '.1').size, MAX_BYTES)
  assert.ok(fs.statSync(f.file).size <= MAX_BYTES)
  fs.writeFileSync(f.file, 'b'.repeat(MAX_BYTES))
  f.advance(INTERVAL_MS)
  f.note(req('question/respond'), tablet)
  assert.equal(fs.readFileSync(f.file + '.1', 'utf8'), 'b'.repeat(MAX_BYTES))
  assert.equal(f.lines()[0].type, 'question/respond')
  assert.deepEqual(fs.readdirSync(path.dirname(f.file)).sort(), ['ai-hub-activity.log', 'ai-hub-activity.log.1'])
})

test('write failures stay local and do not suppress the next successful event', t => {
  const f = fixture(t)
  fs.mkdirSync(f.file)
  assert.doesNotThrow(() => f.note(req('session/send'), tablet))
  fs.rmdirSync(f.file)
  f.note(req('session/send'), tablet)
  assert.equal(f.lines().length, 1)
})

test('R1: retransmitting the same clientMessageId after 180 seconds never refreshes presence', async t => {
  const { promptOnce } = require(path.join(LIB, 'mobile/session-send.js'))
  const f = fixture(t)
  let prompts = 0
  const ctx = { apiProxy: { sessions: { prompt: async () => { prompts++; return { result: { ok: true } } } } } }
  const send = { ...req('session/send'), body: { sessionId: 'synthetic-session', clientMessageId: 'synthetic-message' } }
  for (let i = 0; i < 2; i++) {
    // The logger runs before the actual business deduplication, just as it does in guarded.
    f.note(send, tablet)
    await promptOnce(ctx, send.body.clientMessageId, { sessionId: send.body.sessionId, content: [] })
    f.advance(180_000)
  }
  assert.equal(prompts, 1)
  assert.equal(f.lines().length, 1, 'a delayed retry is not a second interaction')
})

test('R1: throttled first attempts still consume message identity, scoped to device and session', t => {
  const f = fixture(t)
  const send = (sessionId, clientMessageId) => ({ ...req('session/send'), body: { sessionId, clientMessageId } })
  f.note(req('question/respond'), tablet)
  f.note(send('s1', 'm1'), tablet) // A real first attempt during the 30-second limit.
  f.advance(180_000)
  f.note(send('s1', 'm1'), tablet)
  assert.equal(f.lines().length, 1)
  f.note(send('s2', 'm1'), tablet)
  f.note(send('s1', 'm1'), { ...tablet, deviceId: 'synthetic-other-device' })
  assert.equal(f.lines().length, 3)
  f.advance(180_000)
  f.note(send('s1', 'm2'), tablet)
  assert.equal(f.lines().length, 4)
})

test('R1: generic write retransmissions use the existing header/body requestId contract', t => {
  const f = fixture(t)
  for (const route of ['session/new', 'session/rename', 'session/fork', 'workspace/archive-session', 'workspace/unarchive-session']) {
    const request = { ...req(route), body: { requestId: route }, headers: { 'x-dsh-request-id': route } }
    f.advance(180_000)
    f.note(request, tablet)
    const count = f.lines().length
    f.advance(180_000)
    f.note(request, tablet)
    assert.equal(f.lines().length, count, route + ' replay')
  }
  f.advance(180_000)
  const request = { ...req('session/rename'), body: { requestId: 'body-only' } }
  f.note(request, tablet)
  const count = f.lines().length
  f.advance(180_000)
  f.note(request, tablet)
  assert.equal(f.lines().length, count)
})

test('R2: body-based downloads are POST, never GET', () => {
  for (const route of ['session/file', 'session/archive', 'file/read']) {
    assert.equal(requestType(req(route, 'POST')), route)
    assert.equal(requestType(req(route, 'GET')), null)
  }
})

test('R1: sends without a readable stable identity cannot establish presence', t => {
  const f = fixture(t)
  f.note({ ...req('session/send'), body: undefined }, tablet)
  f.note({ ...req('session/send'), headers: {}, body: { sessionId: 's1', text: 'legacy send' } }, tablet)
  assert.equal(fs.existsSync(f.file), false)
})

test('R1: answering the same question or approval does not refresh activity when transport IDs change', t => {
  const f = fixture(t)
  for (const route of ['question/respond', 'approval/respond']) {
    const body = { sessionId: 's1', rpcId: route, approvalId: 'synthetic-approval' }
    f.advance(180_000)
    f.note({ ...req(route), body }, tablet)
    const count = f.lines().length
    f.advance(180_000)
    f.note({ ...req(route), body }, tablet)
    assert.equal(f.lines().length, count)
  }
})

test('R1: body-only identities are not guessed before parsing and download continuation is not new activity', t => {
  const f = fixture(t)
  f.note({ ...req('session/new'), headers: {}, body: undefined }, tablet)
  assert.equal(fs.existsSync(f.file), false)
  for (const route of ['session/file', 'file/read']) {
    f.advance(180_000)
    f.note({ ...req(route), body: { path: 'synthetic-file', offset: 0 } }, tablet)
    const count = f.lines().length
    f.advance(180_000)
    f.note({ ...req(route), body: { path: 'synthetic-file', offset: 65536 } }, tablet)
    assert.equal(f.lines().length, count)
  }
})

test('the retry table stays bounded and still blocks a retry inside a day', (t) => {
  const f = fixture(t)
  const first = req('session/send')
  f.note(first, tablet)
  for (let i = 0; i < 5000; i += 1) f.note(req('session/send'), tablet)
  f.advance(INTERVAL_MS)
  // The oldest id was pushed out by the cap, so the table cannot grow without limit.
  f.note(first, tablet)
  assert.equal(f.lines().length, 2)
  const recent = req('session/send')
  f.advance(INTERVAL_MS)
  f.note(recent, tablet)
  f.advance(60 * 60 * 1000)
  f.note(recent, tablet)
  assert.equal(f.lines().length, 3, 'a retry an hour later is still recognised')
})

test('装配层：只有 relay.json 配了 activityLogFile 才写，路径每次现读，换路径换一份节流表', t => {
  const { createConfiguredActivityLogger } = require(path.join(LIB, 'mobile/real-activity.cjs'))
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'aihub-activity-config-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  let file = ''
  const note = createConfiguredActivityLogger(() => file)
  note(req('session/send'), tablet)
  assert.deepEqual(fs.readdirSync(dir), [], '没配路径一行都不写')
  file = `  ${path.join(dir, 'a.log')}  `
  note(req('session/send'), tablet)
  file = path.join(dir, 'b.log')
  note(req('session/send'), tablet)
  assert.deepEqual(fs.readdirSync(dir).sort(), ['a.log', 'b.log'], '换路径后新文件不受旧节流表影响')

  const src = fs.readFileSync(path.join(LIB, 'impl.js'), 'utf8')
  assert.ok(src.includes('ai-hub-real-activity-v1'), '行格式标记留给外部读日志的工具核对')
  assert.ok(src.includes('createConfiguredActivityLogger(() => state.activityLogFile)'))
  assert.ok(src.includes('lanPorts.noteAuthorized(req, viaChannel(req))\n        noteRealActivity(req, record)'))
  const { configOf, RemoteControlSettingsSchema } = require(path.join(LIB, 'relay/config-store.js'))
  const { defaultState } = require(path.join(LIB, 'relay/core.js'))
  assert.equal(defaultState().activityLogFile, '')
  assert.equal(configOf({}).activityLogFile, '')
  assert.equal(configOf({ activityLogFile: '/tmp/a.log' }).activityLogFile, '/tmp/a.log')
  assert.equal(RemoteControlSettingsSchema({ name: '' }).activityLogFile, '')
  assert.throws(() => RemoteControlSettingsSchema({ name: '', activityLogFile: 1 }))
})
