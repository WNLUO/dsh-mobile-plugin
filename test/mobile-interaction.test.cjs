// 2026-11-30：按设备的最后一次真实操作时间 —— 凭据记录落盘 + 五类成功动作 + 状态出口。
'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mobile-interaction-'))
const FILE = path.join(DIR, 'relay-device-credentials.json')
process.env.DEVICE_CREDENTIALS_FILE = FILE

const credentials = require('../dsh-mobile-credentials/lib/credentials.js')
const activity = require('../lib/mobile/activity.cjs')

const INSTANCE = 'inst-interaction'

function reset() {
  credentials.resetForTest()
  activity.configure({ credentials, instanceId: () => INSTANCE })
  try { fs.rmSync(FILE, { force: true }) } catch { /* 没有就算了 */ }
}

function raw() { return JSON.parse(fs.readFileSync(FILE, 'utf8')) }

/** 固定一段时间里的 Date.now，退出时一定还原，别污染同进程的其它用例。 */
function withClock(base, fn) {
  const original = Date.now
  let now = base
  Date.now = () => now
  return Promise.resolve().then(() => fn((delta) => { now = base + delta })).finally(() => { Date.now = original })
}

test.after(() => { fs.rmSync(DIR, { recursive: true, force: true }) })

test('新凭据的 lastInteractionAt 默认 0；记一次之后进 interactions，按 deviceId 聚合取最新', () => {
  reset()
  const a = credentials.issue(INSTANCE, { deviceId: 'phone-a' }, '')
  const b = credentials.issue(INSTANCE, { deviceId: 'phone-b' }, '')
  assert.equal(raw()[0].lastInteractionAt, 0, '签发时必须落一个明确的 0')
  assert.deepEqual(credentials.interactionsOf(INSTANCE), { 'phone-a': 0, 'phone-b': 0 })

  const recordA = credentials.find(a.credential, INSTANCE)
  const recordB = credentials.find(b.credential, INSTANCE)
  assert.equal(credentials.noteInteraction(recordA), true)
  assert.equal(credentials.interactionsOf(INSTANCE)['phone-a'] > 0, true)
  assert.equal(credentials.interactionsOf(INSTANCE)['phone-b'], 0)

  // 同一台手机重配过：两条活绑定都在，按最新那条算，旧绑定不许把时间往回拉。
  const second = credentials.issue(INSTANCE, { deviceId: 'phone-a' }, '')
  const first = credentials.interactionsOf(INSTANCE)['phone-a']
  credentials.noteInteraction(credentials.find(second.credential, INSTANCE))
  assert.ok(credentials.interactionsOf(INSTANCE)['phone-a'] >= first)
  credentials.noteInteraction(recordA)
  assert.equal(credentials.interactionsOf(INSTANCE)['phone-a'] >= first, true, '旧绑定写谁都不该把聚合值改小')
  assert.equal(credentials.interactionsOf(INSTANCE)['phone-b'], 0)
  assert.ok(recordB)
})

test('坏值归一为 0：老记录没有这一格、或非数字，都当「不知道」', () => {
  reset()
  credentials.issue(INSTANCE, { deviceId: 'phone-a' }, '')
  credentials.issue(INSTANCE, { deviceId: 'phone-b' }, '')
  const rows = raw()
  delete rows[0].lastInteractionAt
  rows[1].lastInteractionAt = '昨天'
  fs.writeFileSync(FILE, JSON.stringify(rows))
  credentials.resetForTest()
  assert.deepEqual(credentials.interactionsOf(INSTANCE), { 'phone-a': 0, 'phone-b': 0 })
})

test('写盘沿用凭据库的一分钟节流；只读副本只动内存不落盘', () => withClock(1_700_000_000_000, (advance) => {
  reset()
  const issued = credentials.issue(INSTANCE, { deviceId: 'phone-a' }, '')
  const record = credentials.find(issued.credential, INSTANCE)
  assert.equal(credentials.noteInteraction(record), true)
  assert.ok(record.lastInteractionAt > 0, '内存里必须立刻可见')
  assert.equal(raw()[0].lastInteractionAt, 0, '刚签发过，节流窗口内不写盘')

  credentials.setReadOnly(true)
  assert.equal(credentials.noteInteraction(record), true)
  assert.equal(raw()[0].lastInteractionAt, 0, '只读副本绝不写盘')

  credentials.setReadOnly(false)
  advance(61_000)
  assert.equal(credentials.noteInteraction(record), true)
  assert.equal(raw()[0].lastInteractionAt, record.lastInteractionAt, '过了节流窗口才落盘')
}))

test('snapshot 把按设备的时间带出去；note() 仍只记全局「来过没有」', () => withClock(1_700_000_000_000, () => {
  reset()
  activity.note()
  const before = activity.snapshot()
  assert.equal(before.lastMobileAt > 0, true)
  assert.deepEqual(before.interactions, {})

  const issued = credentials.issue(INSTANCE, { deviceId: 'phone-a' }, '')
  const record = credentials.find(issued.credential, INSTANCE)
  assert.equal(activity.noteInteraction(record, 'approval'), true)
  const after = activity.snapshot()
  assert.equal(after.lastMobileAt, before.lastMobileAt, '真实操作不冒充「手机来过」的那一下')
  assert.equal(after.interactions['phone-a'], record.lastInteractionAt)
}))

test('发消息按 clientMessageId 去重：离线重投不刷新，换一条才刷新', () => withClock(1_700_000_000_000, (advance) => {
  reset()
  const issued = credentials.issue(INSTANCE, { deviceId: 'phone-a' }, '')
  const record = credentials.find(issued.credential, INSTANCE)

  assert.equal(activity.noteInteraction(record, 'message', { clientMessageId: 'm-1' }), true)
  const first = record.lastInteractionAt
  advance(5_000)
  assert.equal(activity.noteInteraction(record, 'message', { clientMessageId: 'm-1' }), false, '同一条重投不许刷新')
  assert.equal(record.lastInteractionAt, first)
  advance(5_000)
  assert.equal(activity.noteInteraction(record, 'message', { clientMessageId: 'm-2' }), true)
  assert.ok(record.lastInteractionAt > first, '新的一条消息要刷新')
  assert.equal(activity.noteInteraction(record, 'heartbeat'), false, '没登记的动作不写')
}))

/** 假的响应：够让包装层看见状态码与写出去的那一包。 */
function fakeRes() {
  return {
    statusCode: 200,
    writeHead(code) { this.statusCode = code },
    end() {},
  }
}

async function runRoute(pathname, { status = 200, ok = true, body = {}, record: given } = {}) {
  const issued = given ? null : credentials.issue(INSTANCE, { deviceId: 'phone-a' }, '')
  const record = given || credentials.find(issued.credential, INSTANCE)
  const seen = []
  const handler = async (_ctx, _req, res) => {
    res.writeHead(status)
    res.end(JSON.stringify({ ok }))
    seen.push('handler')
  }
  const wrapped = activity.withInteractionNote(pathname, handler)
  const res = fakeRes()
  await wrapped({}, { __dshRecord: record, body }, res)
  return { record, seen, res }
}

test('路由包装层只认五类成功动作：失败回包、心跳与流续订都不写', async () => {
  reset()
  const success = await runRoute('/api/mobile/v1/approval/respond', { body: { id: 'a1' } })
  assert.ok(success.record.lastInteractionAt > 0, '审批成功要写')
  assert.deepEqual(success.seen, ['handler'], '原 handler 照常跑')

  for (const pathname of ['/api/mobile/v1/question/respond', '/api/mobile/v1/session/new', '/api/mobile/v1/file/read']) {
    reset()
    const hit = await runRoute(pathname)
    assert.ok(hit.record.lastInteractionAt > 0, `${pathname} 成功要写`)
  }
  for (const pathname of ['/api/mobile/v1/session/send', '/api/mobile/v1/heartbeat', '/api/mobile/v1/session/stream', '/api/mobile/v1/extension/data']) {
    reset()
    const missed = await runRoute(pathname, { status: 400, ok: false })
    assert.equal(missed.record.lastInteractionAt, 0, `${pathname} 失败或被排除的动作不写`)
  }
})

test('发消息那条的成功回包按 clientMessageId 去重；200 但 ok:false 不算成功', async () => {
  reset()
  const sent = await runRoute('/api/mobile/v1/session/send', { body: { sessionId: 's1', clientMessageId: 'wire-1' } })
  assert.ok(sent.record.lastInteractionAt > 0)
  const first = sent.record.lastInteractionAt

  const retry = await runRoute('/api/mobile/v1/session/send', { body: { sessionId: 's1', clientMessageId: 'wire-1' }, record: sent.record })
  assert.equal(retry.record.lastInteractionAt, first, '同一个 device+session+id 的重投不刷新')

  const rejected = await runRoute('/api/mobile/v1/session/send', { status: 200, ok: false, body: { sessionId: 's1', clientMessageId: 'wire-2' }, record: sent.record })
  assert.equal(rejected.record.lastInteractionAt, first, 'ok:false 的 200 也不算成功')
})
