// 本次改动：引导页取地址清单失败后仍会重试并补触发自动开直连；自检接口没通时如实报「自检没做成」，不再落到「读不到防火墙状态」。
'use strict';

/**
 * 引导页两条「失败不能把人钉死」的契约（读源码，改坏会红）：
 *
 *   ① 地址清单决定二维码里哪条局域网排最前，但它取不到不能顺带把「进页自动开直连」关掉。
 *      第一发失败要重试；重试拿到清单就补触发，重试仍失败也要放行自动开直连。
 *   ② 自检接口本身没通（401 / 网络失败）与宿主明确回 `unknown` 是两件事：
 *      前者要如实说「自检没做成」，不能让 `verdict === ''` 落到「读不到防火墙状态」那句红字。
 *
 * 这两条正是反馈 5873 的派生现场，所以用源码契约钉住；真正渲染由
 * `React/scripts/ssr-smoke.mjs` 与开发服务器负责看。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PAGE = path.join(__dirname, '..', 'React', 'src', 'Onboarding.tsx');
const read = () => fs.readFileSync(PAGE, 'utf8');

/** 地址清单失败后仍能自动开直连：重试 + 补触发，不以 `addresses === null` 当前置。 */
function addressRecoveryContract(source) {
  assert.match(source, /const \[addressesSettled, setAddressesSettled\]/, '要有一个「地址清单已结算」的状态，不能拿 null 兼作「没拿到」和「还在取」');
  assert.match(source, /const load = async \(attempt: number\) => \{/, '清单拉取要能按次数重试');
  assert.match(source, /if \(attempt < 3\) \{[\s\S]{0,120}window\.setTimeout\(\(\) => void load\(attempt \+ 1\), 2000\)/, '第一发失败要排下一次重试');
  assert.match(source, /setAddressesSettled\(true\)[\s\S]{0,80}setConnectionAttemptSettled\(true\)/, '重试仍失败也要结算，别让自动开直连永远等下去');
  assert.match(source, /if \(!addressesSettled \|\| status === null\) return/, '自动开直连等「清单已结算」，不是等「清单非空」');
  assert.match(source, /\}, \[addressesSettled, status\]\)/, '自动开直连要跟着结算状态重新触发');
  assert.doesNotMatch(source, /if \(addresses === null \|\| status === null\) return/, '不许退回「地址清单为空就永不自动开直连」');
}

/** 自检失败与宿主回 unknown 分开：没数据时只说接口没通，不拿 empty verdict 冒充防火墙结论。 */
function selfcheckFailureContract(source) {
  assert.match(source, /const selfcheckFailed = selfcheck\.data === null && !selfcheck\.checking && selfcheck\.error !== ''/, '自检失败要单独成一档');
  assert.match(source, /const showSelfcheckVerdict =\s*selfcheck\.data !== null &&/, '没有自检数据时不许显示 verdict 结论');
  assert.match(source, /\{selfcheckFailed \? \(/, '自检失败要单独一句说明');
  assert.match(source, /panel\.selfcheck\.failed/, '失败时如实说「自检没做成」');
  assert.match(source, /panel\.selfcheck\.unavailable/, '老宿主没有接口时走「还没有自检接口」的说法');
  const failedBlock = source.slice(source.indexOf('{selfcheckFailed ? ('), source.indexOf('{showSelfcheckVerdict ? ('));
  assert.ok(!failedBlock.includes('panel.selfcheck.verdict.unknown'), '接口没通时不许显示「读不到防火墙状态」');
}

test('地址清单拉取失败后仍能重试，并在拿到清单时补触发自动开直连', () => {
  addressRecoveryContract(read());
});

test('变异：自动开直连退回 addresses === null 前置会转红', () => {
  const mutated = read().replace(
    'if (!addressesSettled || status === null) return',
    'if (addresses === null || status === null) return',
  );
  assert.notEqual(mutated, read(), '变异没打中目标代码');
  assert.throws(() => addressRecoveryContract(mutated), assert.AssertionError);
});

test('变异：地址清单失败后不再重试会转红', () => {
  const mutated = read().replace(
    'timer = window.setTimeout(() => void load(attempt + 1), 2000)',
    '/* retry removed */',
  );
  assert.notEqual(mutated, read(), '变异没打中重试代码');
  assert.throws(() => addressRecoveryContract(mutated), assert.AssertionError);
});

test('自检接口没通时如实说「自检没做成」，不显示「读不到防火墙状态」', () => {
  selfcheckFailureContract(read());
});

test('变异：没有自检数据时仍显示 verdict 会转红', () => {
  const source = read();
  const mutated = source.replace(
    'const showSelfcheckVerdict =\n    selfcheck.data !== null &&\n    status !== null &&',
    'const showSelfcheckVerdict =\n    status !== null &&',
  );
  assert.notEqual(mutated, source, '变异没打中 verdict 门槛');
  assert.throws(() => selfcheckFailureContract(mutated), assert.AssertionError);
});

test('变异：把接口失败说成「读不到防火墙状态」会转红', () => {
  const source = read();
  const mutated = source.replace("t(selfcheck.missing ? 'panel.selfcheck.unavailable' : 'panel.selfcheck.failed')", "t('panel.selfcheck.verdict.unknown')");
  assert.notEqual(mutated, source, '变异没打中失败文案');
  assert.throws(() => selfcheckFailureContract(mutated), assert.AssertionError);
});
