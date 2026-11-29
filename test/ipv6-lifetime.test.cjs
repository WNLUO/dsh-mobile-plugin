'use strict'
// IPv6 退休地址探测：解析 Mac / Linux 网卡输出、缓存、读不到时安全退化。
const test = require('node:test')
const assert = require('node:assert/strict')
const lifetime = require('../lib/relay/ipv6-lifetime.cjs')

test('macOS ifconfig：只认带 deprecated 的 inet6 行，收 zone id 与前缀长度', () => {
  const text = [
    'en0: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500',
    '\tinet6 fe80::1%en0 prefixlen 64 secured scopeid 0xe',
    '\tinet6 240e:338:5213:6c11::998 prefixlen 64 autoconf secured',
    '\tinet6 240e:338:5213:6c11::999 prefixlen 64 autoconf deprecated pltime 0 vltime 2592000',
    '\tinet6 240e:100::1 prefixlen 64 autoconf pltime 604800 vltime 2592000',
  ].join('\n')
  assert.deepEqual(lifetime.parseRetiredAddresses(text), ['240e:338:5213:6c11::999'])
})

test('Linux ip -6 addr：deprecated 与 preferred_lft 0sec 都认，大小写归一', () => {
  const text = [
    '2: enp0s3: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500',
    '    inet6 240E:100::1/64 scope global dynamic',
    '       valid_lft 2592000sec preferred_lft 604800sec',
    '    inet6 240e:200::1/64 scope global deprecated dynamic',
    '       valid_lft 2592000sec preferred_lft 0sec',
    '    inet6 240e:300::1/64 scope global dynamic',
    '       valid_lft 100sec preferred_lft 0sec',
  ].join('\n')
  assert.deepEqual(lifetime.parseRetiredAddresses(text).sort(), ['240e:200::1', '240e:300::1'])
})

test('解析不出、非法输入一律回空，不把整段文本当地址', () => {
  assert.deepEqual(lifetime.parseRetiredAddresses(''), [])
  assert.deepEqual(lifetime.parseRetiredAddresses(null), [])
  assert.deepEqual(lifetime.parseRetiredAddresses('inet6 240e::1 prefixlen 64'), [])
  // deprecated 出现在普通文本里、不是 inet6 行 —— 不算答案。
  assert.deepEqual(lifetime.parseRetiredAddresses('something deprecated here'), [])
})

test('retiredAddresses 按 TTL 缓存；命令读不到退化为空且不反复 fork', () => {
  lifetime.reset()
  let now = 1_000
  let calls = 0
  const exec = (cmd, args) => { calls += 1; return 'inet6 240e::999 prefixlen 64 deprecated' }
  const opts = { platform: 'darwin', now: () => now, execFileSync: exec, ttlMs: 5_000 }
  assert.deepEqual(lifetime.retiredAddresses(opts), ['240e::999'])
  assert.equal(calls, 1)
  // TTL 内复用缓存，不再 fork。
  now += 4_000
  assert.deepEqual(lifetime.retiredAddresses(opts), ['240e::999'])
  assert.equal(calls, 1)
  // 过期后重读。
  now += 2_000
  assert.deepEqual(lifetime.retiredAddresses(opts), ['240e::999'])
  assert.equal(calls, 2)
  lifetime.reset()
})

test('retiredAddresses 命令不存在 / 抛错时退化为空，不让候选生成断链', () => {
  lifetime.reset()
  const boom = () => { throw new Error('ENOENT') }
  assert.deepEqual(lifetime.retiredAddresses({ platform: 'linux', execFileSync: boom }), [])
  // 不支持的平台（Windows）根本不 fork，直接空。
  assert.deepEqual(lifetime.retiredAddresses({ platform: 'win32', execFileSync: boom }), [])
  lifetime.reset()
})
