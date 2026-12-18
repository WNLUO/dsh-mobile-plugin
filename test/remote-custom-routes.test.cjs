// 2026-12-18：命名隧道只给手机补一格，远程桌面通道表不许多画（Cloudflare 仍是独立一档）。
// 远程桌面的候选里要有插件上报的第三方线路，和手机走同一批。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { routesOf } = require('../lib/remote/host-control.cjs');

const bare = { relayUrl: '', relayUrls: [], manualTcpUrl: '' };
const routes = (state) => routesOf({ state: { ...bare, ...state }, lanPortInUse: () => 0, lanAvailable: () => false });

test('没有线路时远程候选不变', () => {
  assert.deepEqual(routes({}), []);
});

test('ZeroNews 与接入方线路都进远程候选，tcp 目标补成 URL', () => {
  const list = routes({
    zeroNewsUrl: 'https://abc.takin.cc/',
    customRoutes: [
      { url: 'https://other.example.com', name: 'B', transport: 'http' },
      { url: 'host.example:9000', name: 'C', transport: 'tcp' },
      { url: '', name: 'bad', transport: 'http' },
    ],
  });
  const custom = list.filter((row) => row.channel === 'custom');
  assert.deepEqual(custom.map((row) => row.url), [
    'https://abc.takin.cc',
    'https://other.example.com',
    'http://host.example:9000',
  ]);
  assert(custom.every((row) => row.url.startsWith('http')), '远程侧只收可解析的 http(s) 地址');
});

test('节点小宝 / FRP 也进远程候选，与手机走同一份清单', () => {
  const list = routes({
    jdxbUrl: 'jdxb.example:9001',
    frpUrl: 'https://frp.example.com',
    customRoutes: [{ url: 'https://mine.example.com', name: 'M', transport: 'http' }],
  });
  const custom = list.filter((row) => row.channel === 'custom');
  assert.deepEqual(custom.map((row) => row.url), [
    'http://jdxb.example:9001',
    'https://frp.example.com',
    'https://mine.example.com',
  ]);
});

test('Cloudflare 作为独立通道进远程候选，命名隧道优先于快速隧道', () => {
  const fast = routes({ cloudflareUrl: 'https://try.example.com' });
  assert.deepEqual(fast.filter((row) => row.channel === 'cloudflare').map((row) => row.url), ['https://try.example.com']);
  const named = routes({
    cloudflareUrl: 'https://try.example.com',
    cloudflareNamedUrl: 'https://fixed.example.com',
  });
  assert.deepEqual(named.filter((row) => row.channel === 'cloudflare').map((row) => row.url), ['https://fixed.example.com']);
  assert.equal(named.filter((row) => row.channel === 'custom').some((row) => row.url === 'https://fixed.example.com'), false,
    '手机侧补的命名隧道不进远程 custom 通道：远程自己已按 cloudflare 一档报它，重复会画两遍');
});

test('坏地址与重复地址被挡掉', () => {
  const list = routes({
    zeroNewsUrl: 'https://dup.takin.cc',
    customRoutes: [
      { url: 'https://dup.takin.cc', transport: 'http' },
      { url: 'not a url', transport: 'http' },
    ],
  });
  const custom = list.filter((row) => row.channel === 'custom');
  assert.deepEqual(custom.map((row) => row.url), ['https://dup.takin.cc']);
});
