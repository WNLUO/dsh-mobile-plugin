'use strict';

/**
 * 目录变更信号（`mobile/catalog-signal.js`）。
 *
 * 它是「电脑上命令 / 模型 / 权限预设变了」到手机那条帧之间的唯一一段，契约只有三条：
 *
 *  1. 没人听（没有设备流连着）时不排定时器、不攒帧 —— 空闲时这份东西一点开销都不该有；
 *  2. 有观众时同一秒内的多次变更合并成一帧，`kinds` 去重；
 *  3. 命令目录副本无论有没有观众都作废（否则首页会一直拿旧命令）。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { createCatalogSignal, COALESCE_MS } = require('../lib/mobile/catalog-signal.js');
const deviceCommands = require('../lib/mobile/device-commands.js');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('没有观众时不排帧、不攒 kinds', () => {
  const signal = createCatalogSignal();
  const seen = [];
  signal.onBump((event) => seen.push(event));
  assert.equal(signal.bump('commands'), false);
  return wait(COALESCE_MS + 50).then(() => {
    assert.deepEqual(seen, []);
    assert.deepEqual(signal.snapshot().pending, []);
  });
});

test('有观众时同一窗口内的多次变更合并成一帧，kinds 去重', async () => {
  const signal = createCatalogSignal();
  const seen = [];
  const release = signal.watch();
  signal.onBump((event) => seen.push(event));
  signal.bump('commands');
  signal.bump('models');
  signal.bump('commands');
  assert.deepEqual(signal.snapshot().pending.sort(), ['commands', 'models']);
  await wait(COALESCE_MS + 80);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].kinds.sort(), ['commands', 'models']);
  release();
});

test('最后一个观众退订时，待发的那一帧一起丢掉', async () => {
  const signal = createCatalogSignal();
  const seen = [];
  const release = signal.watch();
  signal.onBump((event) => seen.push(event));
  signal.bump('models');
  release();
  await wait(COALESCE_MS + 80);
  assert.deepEqual(seen, []);
  assert.equal(signal.watching(), false);
});

test('命令副本：没观众也作废', () => {
  const signal = createCatalogSignal();
  deviceCommands.remember([{ name: 'compact', description: '压缩' }]);
  assert.ok(deviceCommands.snapshot());
  signal.bump('commands');
  assert.equal(deviceCommands.snapshot(), null);
});

test('模型变更不动命令副本', () => {
  const signal = createCatalogSignal();
  deviceCommands.remember([{ name: 'compact', description: '压缩' }]);
  signal.bump('models');
  assert.ok(deviceCommands.snapshot());
});
