// 用途：选路候选排序、当前线路保持、退避候选后置与证据作用域隔离。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRoutePolicy } = require('../shared/route-order.cjs');
const { ROUTE_CHANNELS } = require('../shared/route-channels.cjs');

const routes = () => [
  { url: 'http://a', channel: 'lan' },
  { url: 'http://b', channel: 'relay' },
  { url: 'http://c', channel: 'tunnel' },
];

test('通道表给出既定顺序与隧道档退避阈值', () => {
  assert.equal(ROUTE_CHANNELS[0].channel, 'lan');
  assert.deepEqual(ROUTE_CHANNELS.map((row) => row.channel), ['lan', 'ipv6', 'relay', 'tunnel', 'p2p', 'tcp', 'cloudflare']);
  assert.equal(ROUTE_CHANNELS.find((row) => row.channel === 'tunnel').backoffThreshold, 1);
  assert.equal(ROUTE_CHANNELS.find((row) => row.channel === 'tunnel').budget, 'tunnel');
});

test('没有证据时保持输入顺序', () => {
  const policy = createRoutePolicy();
  assert.deepEqual(policy.orderRouteCandidates(routes()).map((route) => route.url), ['http://a', 'http://b', 'http://c']);
});

test('有实测延迟时按成本从低到高排序', () => {
  const policy = createRoutePolicy();
  policy.noteRouteLatency('http://a', 120);
  policy.noteRouteLatency('http://b', 30);
  policy.noteRouteLatency('http://c', 200);
  assert.deepEqual(policy.orderRouteCandidates(routes()).map((route) => route.url), ['http://b', 'http://a', 'http://c']);
});

test('当前线路收益足够时被替换，收益不足时保持', () => {
  const switching = createRoutePolicy();
  switching.noteRouteLatency('http://a', 100);
  switching.noteRouteLatency('http://b', 30);
  switching.noteRouteLatency('http://b', 30);
  assert.equal(switching.orderRouteCandidates(routes(), 'http://a')[0].url, 'http://b');

  const sticky = createRoutePolicy();
  sticky.noteRouteLatency('http://a', 100);
  sticky.noteRouteLatency('http://b', 95);
  assert.equal(sticky.orderRouteCandidates(routes(), 'http://a')[0].url, 'http://a');
});

test('退避中的候选排到最后', () => {
  const policy = createRoutePolicy();
  const ordered = policy.orderRouteCandidates(routes(), '', ['http://b']);
  assert.equal(ordered.at(-1).url, 'http://b');
});

test('标记外机线路只影响当前作用域', () => {
  const policy = createRoutePolicy();
  policy.noteRouteForeign('http://a', 'scope-1');
  assert.equal(policy.orderRouteCandidates(routes(), '', [], 'scope-1')[0].url, 'http://b');
  assert.equal(policy.orderRouteCandidates(routes(), '', [], 'scope-2')[0].url, 'http://a');
});
