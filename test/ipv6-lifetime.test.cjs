'use strict'
// IPv6 退休地址探测：解析 Mac / Linux / Windows 网卡输出、缓存、读不到时安全退化。
// 反馈修复：新增 win32 netsh 用例，覆盖 Deprecated 与 0 首选生命周期，并钉住解析失败退化为空。
// 反馈修复（issue #90）：钉住 Windows 下探测子进程带 windowsHide，避免后台每 5 秒闪一次黑窗。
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

test('Windows netsh：Deprecated 行与 0 生命周期都认，表头/作用域后缀/正常行不误伤', () => {
  const text = [
    'Interface 12: Wi-Fi',
    '',
    'Addr Type  DAD State   Valid Life   Pref. Life   Address',
    '---------  ----------  -----------  -----------  -----------------------------',
    'Other      Preferred   infinite     infinite     ::1',
    'Public     Preferred   23h58m22s    3h58m22s     240e:338:5213:6c11::7a20',
    'Temporary  Deprecated  23h58m22s    0s           240e:338:5213:6c11::bc72',
    'Temporary  Preferred   23h58m22s    0s           240E:338:5213:6C11::08F4',
    'Other      Preferred   infinite     infinite     fe80::94f1:5c6b:8845:f2a7%12',
  ].join('\r\n')
  assert.deepEqual(lifetime.parseNetshRetiredAddresses(text).sort(), [
    '240e:338:5213:6c11::08f4',
    '240e:338:5213:6c11::bc72',
  ])
})

test('netsh 列顺序/空格/语言后缀变化仍认 0 生命周期，非 netsh 文本回空', () => {
  assert.deepEqual(lifetime.parseNetshRetiredAddresses('Temporary  0sec  xx  240e::9'), ['240e::9'])
  assert.deepEqual(lifetime.parseNetshRetiredAddresses('Temporary  0  240e::10'), ['240e::10'])
  assert.deepEqual(lifetime.parseNetshRetiredAddresses(''), [])
  assert.deepEqual(lifetime.parseNetshRetiredAddresses(null), [])
  assert.deepEqual(lifetime.parseNetshRetiredAddresses('something deprecated here'), [])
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

test('retiredAddresses 在 win32 上跑 netsh 并按退休地址过滤', () => {
  lifetime.reset()
  let seen = null
  const exec = (cmd, args) => {
    seen = [cmd, args]
    return [
      'Addr Type  DAD State   Valid Life   Pref. Life   Address',
      'Public     Preferred   infinite     infinite     240e::1',
      'Temporary  Deprecated  1d0h0m0s    0s           240e::2',
    ].join('\n')
  }
  assert.deepEqual(lifetime.retiredAddresses({ platform: 'win32', execFileSync: exec }), ['240e::2'])
  assert.deepEqual(seen, ['netsh', ['interface', 'ipv6', 'show', 'addresses']])
  lifetime.reset()
})

test('Windows 下 netsh 探测必须隐藏控制台窗口，别让后台每 5 秒闪黑框', () => {
  lifetime.reset()
  let opts = null
  const exec = (cmd, args, options) => {
    opts = options
    return 'Public     Preferred   infinite     infinite     240e::1'
  }
  lifetime.retiredAddresses({ platform: 'win32', execFileSync: exec })
  assert.equal(opts.windowsHide, true, 'netsh 默认会弹控制台窗口，必须隐藏')
  assert.equal(opts.encoding, 'utf8')
  assert.equal(opts.timeout, 3_000)
  lifetime.reset()
})

test('retiredAddresses 命令不存在 / 抛错时退化为空，不让候选生成断链', () => {
  lifetime.reset()
  const boom = () => { throw new Error('ENOENT') }
  assert.deepEqual(lifetime.retiredAddresses({ platform: 'linux', execFileSync: boom }), [])
  // win32 同样读不出就空集合，静默退化。
  assert.deepEqual(lifetime.retiredAddresses({ platform: 'win32', execFileSync: boom }), [])
  lifetime.reset()
})
