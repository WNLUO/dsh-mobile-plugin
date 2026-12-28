// 2026-12-28：后台查更新清单的非外壳节流守卫——30 分钟复用（含失败），手动 force 绕过，装完失效。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { AUTO_CHECK_INTERVAL_MS, clearUpdateCheckCache } = require('../lib/update-sources.cjs');
const { checkForUpdate } = require('../lib/update-registry.cjs');

const PLUGIN = 'dsh-mobile-plugin';

async function startSource(status = 200, version = '0.5.228') {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    if (status !== 200) {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'boom' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ version }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    seen,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

test('后台查清单按 30 分钟节流：每 2 分钟一拍不每拍都问 npm 与备用源', async (t) => {
  clearUpdateCheckCache();
  t.after(clearUpdateCheckCache);
  const source = await startSource();
  t.after(() => source.close());
  let clock = 1_000_000;
  const opts = () => ({
    base: source.base, githubBase: source.base, installedVersion: '0.5.227', now: () => clock,
  });

  const first = await checkForUpdate(opts());
  assert.equal(first.latestVersion, '0.5.228');
  assert.equal(first.updateAvailable, true);
  assert.equal(source.seen.length, 2, '第一次真问 npm 与备源各一次');
  const checkedAt = first.checkedAt;

  for (let i = 0; i < 14; i += 1) {
    clock += 2 * 60 * 1000;
    await checkForUpdate(opts());
  }
  assert.equal(source.seen.length, 2, '28 分钟内 15 拍共用第一次结果，不再打远端源');
  clock = 1_000_000 + AUTO_CHECK_INTERVAL_MS - 1;
  await checkForUpdate(opts());
  assert.equal(source.seen.length, 2, '差 1ms 仍复用');
  const reused = await checkForUpdate(opts());
  assert.equal(reused.checkedAt, checkedAt, '复用时如实报真正查到清单的时刻，不刷新成「刚查过」');
  clock = 1_000_000 + AUTO_CHECK_INTERVAL_MS;
  await checkForUpdate(opts());
  assert.equal(source.seen.length, 4, '满 30 分钟才重新问一轮');
});

test('远端全不可达也节流：断网时不改成每 2 分钟重试整组源', async (t) => {
  clearUpdateCheckCache();
  t.after(clearUpdateCheckCache);
  const source = await startSource(500);
  t.after(() => source.close());
  let clock = 5_000;
  const opts = () => ({
    base: source.base, githubBase: source.base, installedVersion: '0.5.227', now: () => clock,
  });

  await assert.rejects(() => checkForUpdate(opts()));
  assert.equal(source.seen.length, 2, '两源各打一次后都失败');
  clock += 2 * 60 * 1000;
  await assert.rejects(() => checkForUpdate(opts()), /两条更新源都连不上/, '窗口内复用上次的失败，不重打');
  assert.equal(source.seen.length, 2);
  clock += AUTO_CHECK_INTERVAL_MS;
  await assert.rejects(() => checkForUpdate(opts()));
  assert.equal(source.seen.length, 4, '窗口过了才重新探测');
});

test('手动检查传 force：窗口内也真问一次源，并刷新缓存', async (t) => {
  clearUpdateCheckCache();
  t.after(clearUpdateCheckCache);
  const source = await startSource(200, '0.5.228');
  t.after(() => source.close());
  const opts = (extra = {}) => ({
    base: source.base, githubBase: source.base, installedVersion: '0.5.227', ...extra,
  });

  await checkForUpdate(opts());
  assert.equal(source.seen.length, 2);
  const manual = await checkForUpdate(opts({ force: true }));
  assert.equal(source.seen.length, 4, '手动检查不被 30 分钟节流挡住');
  assert.equal(manual.latestVersion, '0.5.228');
  await checkForUpdate(opts());
  assert.equal(source.seen.length, 4, '手动的结果也更新进缓存，后续后台拍继续复用');
});

test('装完新版缓存立即失效：版本变了或显式清缓存后，下一拍重新问源', async (t) => {
  clearUpdateCheckCache();
  t.after(clearUpdateCheckCache);
  const source = await startSource();
  t.after(() => source.close());
  const opts = (installedVersion) => ({
    base: source.base, githubBase: source.base, installedVersion,
  });

  await checkForUpdate(opts('0.5.227'));
  assert.equal(source.seen.length, 2);
  await checkForUpdate(opts('0.5.228'));
  assert.equal(source.seen.length, 4, '盘上版本一换，旧清单立刻不作数');
  clearUpdateCheckCache();
  await checkForUpdate(opts('0.5.228'));
  assert.equal(source.seen.length, 6, '显式清缓存也立即重新问源');
});

test('外壳按 ?v=Date.now() 动态 import 盘上那一代查询模块时，缓存仍跨拍留存', async (t) => {
  clearUpdateCheckCache();
  t.after(clearUpdateCheckCache);
  const source = await startSource();
  t.after(() => source.close());
  const file = pathToFileURL(path.join(__dirname, '..', 'lib', 'update-registry.cjs')).href;
  const opts = () => ({
    base: source.base, githubBase: source.base, installedVersion: '0.5.227',
  });

  // 复刻 shell/updater.js 的 generationModule：每次都带新时间戳绕开 ESM 缓存。
  const first = await import(`${file}?v=${Date.now()}`);
  const second = await import(`${file}?v=${Date.now() + 1}`);
  await first.default.checkForUpdate(opts());
  await second.default.checkForUpdate(opts());
  assert.equal(source.seen.length, 2, 'CJS require 的 update-sources 缓存跨动态 import 留存，两拍只问一轮远端源');
});
