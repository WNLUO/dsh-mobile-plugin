// 2026-12-23：反馈 6600:19713 —— 首次引导第 4 步「扫码配对」死锁回归守卫。
'use strict';

/**
 * 引导页两条「开了远程控制就不能被服务商线路反锁」的契约（读源码，改坏会红）：
 *
 *   ① 远程控制已开（`status.enabled`）本身算有可用线路：宿主 `/api/relay/pairing` 从中转 /
 *      局域网 / 兜底里选地址出码；中转一连上 Cloudflare 兜底就停，若还只看服务商线路，
 *      `anyReady` 变 false，出码与「下一步 / 进入插件」互斥，明明手动 POST toggle 就能出码却卡死。
 *   ② 进页一次性 `connect()` 调 `/api/relay/toggle` 失败后要按次数重试，且第 4 步留一颗手动
 *      开启入口，不能把人钉在没有二维码也没有按钮的页面上。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PAGE = path.join(__dirname, '..', 'React', 'src', 'Onboarding.tsx');
const read = () => fs.readFileSync(PAGE, 'utf8');

/** 远程控制已开时，服务商线路就绪不再是否决出码与进入的前置。 */
function remotePairingContract(source) {
  assert.match(
    source,
    /const anyReady =\s*status !== null &&\s*\(status\.enabled \|\|/,
    '远程控制已开要计入 anyReady，兜底停掉也不能把出码与下一步锁死',
  );
  assert.match(source, /if \(anyReady && status\?\.enabled && !pairing\?\.svg\) void loadPairing\(\)/, '出码仍要认 status.enabled');
  assert.match(source, /if \(!anyReady\) setPairing\(\(prev\) => \(prev \? null : prev\)\)/, '远程已开时不清掉已取到的码');
}

/** 自动开启失败后的有界重试 + 第 4 步手动开启入口。 */
function connectRecoveryContract(source) {
  assert.match(source, /if \(!error \|\| status\?\.enabled \|\| connectRetries\.current >= 3\) return/, '自动开启失败后按次数重试，上限三次');
  assert.match(
    source,
    /window\.setTimeout\(\(\) => \{\s*connectRetries\.current \+= 1\s*void connect\(\)/,
    '重试要隔一拍再发，每轮递增计数',
  );
  const step4 = source.slice(source.indexOf('{step === 4 ? ('), source.indexOf('{/* 服务商面板'));
  assert.match(step4, /!status\?\.enabled \? \([\s\S]{0,240}onClick=\{\(\) => void connect\(\)\}/, '第 4 步远程没开时给手动开启入口');
}

test('远程控制已开即可出码与进下一步，兜底停用不再锁死第 4 步', () => {
  remotePairingContract(read());
});

test('变异：anyReady 不再认 status.enabled 会转红', () => {
  const source = read();
  const mutated = source.replace('(status.enabled ||\n      regionHasReadyRoute', '(regionHasReadyRoute');
  assert.notEqual(mutated, source, '变异没打中 anyReady');
  assert.throws(() => remotePairingContract(mutated), assert.AssertionError);
});

test('自动开启失败后重试并留手动开启入口', () => {
  connectRecoveryContract(read());
});

test('变异：去掉失败重试或手动开启入口会转红', () => {
  const source = read();
  const noRetry = source.replace('connectRetries.current >= 3', 'true');
  assert.notEqual(noRetry, source, '变异没打中重试上限');
  assert.throws(() => connectRecoveryContract(noRetry), assert.AssertionError);
  const noButton = source.replace('onClick={() => void connect()}', '/* manual connect removed */');
  assert.notEqual(noButton, source, '变异没打中手动入口');
  assert.throws(() => connectRecoveryContract(noButton), assert.AssertionError);
});
