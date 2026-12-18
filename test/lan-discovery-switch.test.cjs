// 2026-11-30：局域网发现的单独开关 —— 默认开、坏值回默认、进指纹、进手机配置口。
'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')

const ROOT = path.join(__dirname, '..')
const { configView } = require(path.join(ROOT, 'lib/mobile/relay-control.js'))
const { configOf, RemoteControlSettingsSchema } = require(path.join(ROOT, 'lib/relay/config-store.js'))
const core = require(path.join(ROOT, 'lib/relay/core.js'))

const workerFile = path.join(ROOT, 'lib/sidecar-facade-worker.cjs')
const workerSource = fs.readFileSync(workerFile, 'utf8')

/** 从 worker 真源码里抠两个纯函数出来跑，避免照抄实现让守卫假绿。 */
function workerFns() {
  const helper = workerSource.slice(
    workerSource.indexOf('function discoveryPublishingOf('),
    workerSource.indexOf('function tunnelSignature('),
  )
  const signature = workerSource.slice(
    workerSource.indexOf('function lanSignature('),
    workerSource.indexOf('function monitorSignature('),
  )
  assert.ok(helper.length > 0, 'worker 里应有 discoveryPublishingOf')
  assert.ok(signature.length > 0, 'worker 里应有 lanSignature')
  return new Function(`${helper}\n${signature}\nreturn { discoveryPublishingOf, lanSignature }`)()
}

test('老配置没有这一格一律当开；显式 false 才停广播', () => {
  const { discoveryPublishingOf } = workerFns()
  assert.equal(configView({}).lanDiscoveryEnabled, true)
  assert.equal(configView({ lanDiscoveryEnabled: false }).lanDiscoveryEnabled, false)
  for (const bad of ['false', 0, null, {}, []]) {
    assert.equal(configView({ lanDiscoveryEnabled: bad }).lanDiscoveryEnabled, true, `坏值 ${JSON.stringify(bad)} 应回默认`)
  }
  assert.equal(configOf({}).lanDiscoveryEnabled, true)
  assert.equal(configOf({ lanDiscoveryEnabled: false }).lanDiscoveryEnabled, false)
  assert.equal(configOf({ lanDiscoveryEnabled: 'no' }).lanDiscoveryEnabled, true)
  assert.equal(core.defaultState().lanDiscoveryEnabled, true)

  assert.equal(discoveryPublishingOf({ lanEnabled: true }), true, '老配置没字段也要广播')
  assert.equal(discoveryPublishingOf({ lanEnabled: true, lanDiscoveryEnabled: true }), true)
  assert.equal(discoveryPublishingOf({ lanEnabled: true, lanDiscoveryEnabled: false }), false)
  assert.equal(discoveryPublishingOf({ lanEnabled: false, lanDiscoveryEnabled: true }), false, '入口关掉仍然不广播')
  assert.equal(discoveryPublishingOf({ lanEnabled: true, lanDiscoveryEnabled: 'false' }), true, '坏值回默认')
})

test('手机配置口只读：这一格照实回显，模块不留写入口', () => {
  // 2026-12-18：手机没有改中转地址的输入框，两条 save 路由与其写形状一起删掉。
  assert.equal(configView({ lanDiscoveryEnabled: false }).lanDiscoveryEnabled, false)
  assert.equal(configView({ lanDiscoveryEnabled: true }).lanDiscoveryEnabled, true)
  const relayControl = require(path.join(ROOT, 'lib/mobile/relay-control.js'))
  assert.deepEqual(Object.keys(relayControl).filter((key) => /^config/.test(key)), ['configView'],
    '手机侧只剩只读投影，不再有把这一格写下去的入口')
  assert.ok(RemoteControlSettingsSchema)
})

test('发现开关进局域网指纹：只翻这一个位也要重建一次监听', () => {
  const { discoveryPublishingOf, lanSignature } = workerFns()
  const base = { enabled: true, lanEnabled: true, lanPort: 18787, upstreamPort: 3080 }
  assert.equal(lanSignature({ ...base }),
    lanSignature({ ...base, lanDiscoveryEnabled: true }), '老配置与显式 true 是同一状态，不能白重建')
  assert.notEqual(lanSignature({ ...base, lanDiscoveryEnabled: false }),
    lanSignature({ ...base, lanDiscoveryEnabled: true }), '翻开关必须进指纹')
  assert.equal(discoveryPublishingOf({ ...base, lanDiscoveryEnabled: false }), false)
})

test('worker 只在发布这一层用新开关；白名单、监听、候选与配对都不动', () => {
  const publishGate = /discoveryPublishingOf\(config\)\s*\n\s*\?\s*createLanDiscovery/
  const whitelist = /'lanDiscoveryEnabled'/
  const validate = /lanDiscoveryEnabled !== undefined && typeof next\.lanDiscoveryEnabled !== 'boolean'/
  assert.ok(publishGate.test(workerSource), 'Bonjour 发布必须过新开关')
  assert.ok(whitelist.test(workerSource), '配置白名单要收这一格，否则下发整条失败')
  assert.ok(validate.test(workerSource), '坏值要在 worker 侧也挡住')

  const impl = fs.readFileSync(path.join(ROOT, 'lib/impl.js'), 'utf8')
  assert.ok(/lanDiscoveryEnabled: state\.lanDiscoveryEnabled !== false/.test(impl),
    '装配层要把状态里的开关下发，且老配置按开')

  // 关掉只该停 Bonjour：这些字段不能被新开关牵连。
  for (const snippet of [
    'ipv4Enabled: Boolean(config.lanEnabled)',
    'currentPairing: () => ({ code: config.pairingCode, ticket: config.pairingTicket || \'\' })',
    'issueCredential: async (device, extra) =>',
  ]) {
    assert.ok(workerSource.includes(snippet), `关广播不该动：${snippet}`)
  }
  const proxy = fs.readFileSync(path.join(ROOT, 'lib/relay/lan-proxy.js'), 'utf8')
  assert.ok(proxy.includes('pairingCode'), '局域网配对仍走原入口')
})

test('强制加载一次 worker 真源码的依赖，确保抠源码的锚点没因改名失效', () => {
  assert.doesNotThrow(() => createRequire(workerFile).resolve('bonjour-service'))
})
