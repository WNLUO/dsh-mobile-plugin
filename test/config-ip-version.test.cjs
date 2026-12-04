'use strict';
// 协议族策略进配置 schema 与投影：默认 auto、非法值被 schema 拒绝、缺失归一为 auto。
// 2026-12-04：补命名隧道地址回归——configOf 与写回流程都不许把 cloudflareNamedUrl 冲成空串。
const test = require('node:test');
const assert = require('node:assert/strict');
const { RemoteControlSettingsSchema, configOf } = require('../lib/relay/config-store.js');
const core = require('../lib/relay/core.js');

test('ipVersionPolicy 默认 auto，三档可选，非法值被 schema 拒绝', () => {
  assert.equal(RemoteControlSettingsSchema({}).ipVersionPolicy, 'auto');
  for (const ok of ['auto', 'ipv4-first', 'ipv4-only']) {
    assert.equal(RemoteControlSettingsSchema({ ipVersionPolicy: ok }).ipVersionPolicy, ok);
  }
  assert.throws(() => RemoteControlSettingsSchema({ ipVersionPolicy: 'bogus' }));
});

test('configOf 投影缺省/非法值归一为 auto', () => {
  assert.equal(configOf({}).ipVersionPolicy, 'auto');
  assert.equal(configOf({ ipVersionPolicy: 'ipv4-only' }).ipVersionPolicy, 'ipv4-only');
  assert.equal(configOf({ ipVersionPolicy: 'nonsense' }).ipVersionPolicy, 'auto');
});

const NAMED_URL = 'https://xxx.trycloudflare.com';

// 照 impl.js createConfigStore.update 的写回顺序复刻：configOf → 逐格接收（不在投影里的键会被跳过）
// → 地址两格收敛 → schema → 归一化 → 合并回 state。不落盘：合并进 state 的值就是下一步持久化的值。
function writeBack(state, patch) {
  const next = configOf(state);
  const incoming = patch || {};
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined || !(key in next)) continue;
    next[key] = value;
  }
  core.applyRelayAddressPatch(next, incoming);
  const parsed = RemoteControlSettingsSchema(next);
  core.normalizeRelayAddresses(parsed);
  Object.assign(state, parsed);
  return configOf(state);
}

test('configOf 保留命名隧道地址，缺省按空串', () => {
  assert.equal(configOf({ cloudflareNamedUrl: NAMED_URL }).cloudflareNamedUrl, NAMED_URL);
  assert.equal(configOf({}).cloudflareNamedUrl, '');
  assert.equal(configOf(core.defaultState()).cloudflareNamedUrl, '');
});

test('写回流程：onAddress 报来的命名隧道地址进得了投影，不被默认空串冲掉', () => {
  const projected = configOf(core.defaultState());
  assert.ok('cloudflareNamedUrl' in projected, '投影里没这格，update 就会把 onAddress 的写入跳过');
  const state = core.defaultState();
  const saved = writeBack(state, { cloudflareNamedUrl: NAMED_URL });
  assert.equal(saved.cloudflareNamedUrl, NAMED_URL);
  assert.equal(state.cloudflareNamedUrl, NAMED_URL, '持久化前 state 里就该拿到固定域名');
  const cleared = writeBack(state, { cloudflareNamedUrl: '' });
  assert.equal(cleared.cloudflareNamedUrl, '', 'onAddressGone 仍能清空');
});
