// 自动更新的后台查清单节流：本地定时器仍每 2 分钟一拍，但远端更新源（npm 与备用源）30 分钟才问一轮。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const load = (rel) => import(pathToFileURL(path.join(__dirname, '..', 'lib', 'shell', rel)).href);
const idle = { evaluate: () => ({ action: 'idle', status: {} }) };

test('后台查更新按 AUTO_CHECK_INTERVAL_MS 节流：2 分钟一拍的 tick 不会每拍都请求远端清单', async () => {
  const { createAutoUpdater, AUTO_CHECK_INTERVAL_MS } = await load('auto-updater.js');
  assert.equal(AUTO_CHECK_INTERVAL_MS, 30 * 60 * 1000);
  let clock = 1_000_000;
  let checks = 0;
  const auto = createAutoUpdater({
    consent: idle,
    check: async () => { checks += 1; return { latestVersion: '0.5.227', updateAvailable: false }; },
    applyUpdate: async () => { throw new Error('没有新版不该安装'); },
    now: () => clock,
  });

  await auto.tick();
  assert.equal(checks, 1, '第一次必须真查');
  for (let i = 0; i < 14; i += 1) {
    clock += 2 * 60 * 1000;
    await auto.tick();
  }
  assert.equal(checks, 1, '28 分钟内 15 拍共用第一次的结果，不再向 npm / 备用源发请求');
  clock = 1_000_000 + AUTO_CHECK_INTERVAL_MS - 1;
  await auto.tick();
  assert.equal(checks, 1, '差 1ms 仍复用');
  clock = 1_000_000 + AUTO_CHECK_INTERVAL_MS;
  await auto.tick();
  assert.equal(checks, 2, '满 30 分钟才重新查一次');
});

test('远端查询失败也节流：清单全不可达时不改成每 2 分钟重试整组源', async () => {
  const { createAutoUpdater } = await load('auto-updater.js');
  let clock = 5_000;
  let checks = 0;
  const auto = createAutoUpdater({
    consent: idle,
    check: async () => { checks += 1; return null; },
    applyUpdate: async () => null,
    now: () => clock,
  });
  await auto.tick();
  clock += 2 * 60 * 1000;
  await auto.tick();
  clock += 2 * 60 * 1000;
  await auto.tick();
  assert.equal(checks, 1, '失败结果同样在窗口内复用，不在断网时把请求打得更密');
});

test('窗口内复用结果时状态机仍每拍评估；真装了以后立刻作废缓存，下拍重新查', async () => {
  const { createAutoUpdater } = await load('auto-updater.js');
  const { createUpdateConsent } = await load('update-consent.js');
  let clock = 10_000;
  let checks = 0;
  let applies = 0;
  let active = 1;
  const consent = createUpdateConsent({ now: () => clock, windowMs: 10 * 60 * 1000 });
  const auto = createAutoUpdater({
    consent,
    check: async () => { checks += 1; return { latestVersion: '2.0.0', updateAvailable: true }; },
    applyUpdate: async () => { applies += 1; return { installed: true }; },
    runningVersion: () => '1.0.0',
    activeMuxConnections: () => active,
    now: () => clock,
  });

  await auto.tick();
  assert.equal(checks, 1);
  assert.equal(applies, 0, '有手机连着先等确认');
  assert.equal(consent.status().pendingVersion, '2.0.0');

  clock += 2 * 60 * 1000;
  active = 0;
  await auto.tick();
  assert.equal(checks, 1, '这一拍没有重新联网查');
  assert.equal(applies, 1, '但用已有结果重新评估，手机断开了就装');
  assert.equal(consent.status().pendingVersion, null);

  await auto.tick();
  assert.equal(checks, 2, '安装之后旧结果立即作废，下一拍重新查');
});
