// 2026-12-31：反馈 9674 —— 端口规则读不到落到 unknown 那一档时也要带出管理员放行提示。
// 2026-12-21：端口规则读不到时补一句管理员权限提示，十一门语言齐全且带 {port}。
// 2026-12-07：回环多一档 browser-disabled：面板走自己的文案键，不并进端口被抢。
// 2026-11-25：回环被抢复用直连那一行的错误档与现成文案键。
'use strict';

/**
 * 守卫：连接自检那几行的**颜色档位**（面板侧，读源码）。
 *
 * 这张卡回答的是「手机能不能连进来」，所以四种防火墙结果各自的档位是一条产品判断，
 * 不该凭手感改：
 *   · `allowsApp === true`  → 好（放行了）
 *   · `allowsApp === false` → 坏（挡住了，这是唯一需要人动系统设置的一格）
 *   · `enabled === false`   → **好**，不是「不知道」。防火墙上一条规则都没有 = 什么都不挡，
 *     那件事对「能不能连」是通的；早先给的是灰点（`off`），用户看到灰点 +「防火墙没开」
 *     以为哪里坏了（2026-11-02 用户报的）。
 *   · 读不到 / 系统上没有可查的防火墙 → 黄（查不到，不许写成正常）
 *
 * 变异证明：把 `enabled === false` 那一支的 `ok` 改回 `off`（或把 `allowsApp === false` 的
 * `error` 改成 `warn`），下面三条各自会红。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC = path.join(__dirname, '..', 'React', 'src');
const read = (...parts) => fs.readFileSync(path.join(SRC, ...parts), 'utf8');

/** 把 `firewallRow` 里某一支的原文切出来，断言它的档位与文案键。 */
function branch(source, marker) {
  const at = source.indexOf(marker);
  assert.ok(at > 0, `firewallRow 里找不到这一支：${marker}`);
  return source.slice(at, at + 260);
}

test('防火墙那几行的档位：没开算好，挡住才算坏，读不到是黄', () => {
  const source = read('lib', 'selfcheck.ts');

  const off = branch(source, 'firewall.enabled === false');
  assert.match(off, /tone: 'ok'/, '防火墙没开要判「好」：它什么都不挡，手机连得进来');
  assert.match(off, /panel\.selfcheck\.firewallOff/, '这一支说的是「没开」');
  assert.ok(!/tone: 'off'/.test(off), '别退回灰点：用户会把灰点读成「有问题」');

  const blocked = branch(source, 'firewall.allowsApp === false');
  assert.match(blocked, /tone: 'error'/, '挡住了才是要人动手的那一格，必须是红');

  const allowed = branch(source, 'firewall.allowsApp === true');
  assert.match(allowed, /tone: 'ok'/, '放行了就是好');

  const unknown = branch(source, '!firewall.supported || firewall.enabled === null');
  assert.match(unknown, /tone: 'warn'/, '读不到不许写成正常：黄');
});

test('「没开」那句文案说清它不拦，不只是干巴巴一句「防火墙没开」', () => {
  const dict = read('lib', 'i18n', 'messages', 'selfcheck.ts');
  const zhHans = dict.match(/'panel\.selfcheck\.firewallOff': '([^']*)'/);
  assert.ok(zhHans, '字典里要有 firewallOff 这条');
  assert.ok(/不会拦/.test(zhHans[1]), '简中那句要带「不会拦」：光写「没开」，用户会以为哪儿坏了');
  // 十一门语言都得改到，不能只换中文。
  const rows = dict.split("'panel.selfcheck.firewallOff'").length - 1;
  // 2026-11-26：新增土耳其语，界面语言数由 10 变 11，断言跟着抬。
  assert.equal(rows, 11, `firewallOff 只落在 ${rows} 门语言里，十一门都要有`);
});

test('端口规则读不到：在防火墙行之外补一句提示，降为 unknown 时同理', () => {
  const source = read('lib', 'selfcheck.ts');
  assert.match(
    source,
    /const note = firewall\.portRulesUnreadable === true[\s\S]{0,160}panel\.selfcheck\.portRulesUnreadable/,
    '读不到端口规则要接自己的文案键',
  );
  const blocked = branch(source, 'firewall.allowsApp === false');
  assert.match(blocked, /\.\.\.\(note \? \{ note \} : \{\}\)/, '挡住了那一档也要把提示带出去');
  const allowed = branch(source, 'firewall.allowsApp === true');
  assert.match(allowed, /\.\.\.\(note \? \{ note \} : \{\}\)/, '放行那一档同样要说端口没读到');
  const unknown = source.slice(source.indexOf("if (firewall.allowsApp === true)"));
  assert.match(
    unknown,
    /return \{ tone: 'warn', text: t\('panel\.selfcheck\.unknown'\), \.\.\.\(note \? \{ note \} : \{\}\) \}/,
    '降为 unknown 时也要把管理员提示带出去',
  );

  const page = read('Onboarding.tsx');
  assert.match(page, /\{firewallInfo\.note \? \(/, '提示要真渲染出来，不能只算不显示');
  assert.match(page, /toneText\.warn/, '提示走已有的黄档，不新增颜色');

  const dict = read('lib', 'i18n', 'messages', 'selfcheck.ts');
  const zh = dict.match(/'panel\.selfcheck\.portRulesUnreadable': '([^']*)'/);
  assert.ok(zh, '字典里要有 portRulesUnreadable 这条');
  assert.ok(/管理员权限/.test(zh[1]), '简中要说清需要管理员权限');
  assert.ok(/公用/.test(zh[1]) && /51887|\{port\}/.test(zh[1]), '简中要指向公用档与放行端口');
  const rows = dict.split("'panel.selfcheck.portRulesUnreadable'").length - 1;
  assert.equal(rows, 11, `portRulesUnreadable 只落在 ${rows} 门语言里，十一门都要有`);
});

test('回环被抢：复用直连那一行的错误档与现成文案键，原因走 detail', () => {
  const source = read('Onboarding.tsx');
  assert.match(source, /loopbackInfo\?\.state === 'blocked' \? 'error'/, '被抢就落到已有的 error 档');
  assert.match(source, /detail=\{loopbackInfo\?\.state === 'blocked' \? loopbackInfo\.reason : loopbackInfo\?\.state === 'browser-disabled' \? t\('panel\.onboarding\.check\.browserDisabled'\) : undefined\}/, '被抢的原因走 detail，宿主拒绝走自己的文案键');
  assert.match(source, /lanText\(lanState, true\)/, '文案仍走直连那一行，不另起一套');
  assert.doesNotMatch(source, /loopbackInfo\?\.state === 'blocked' \? 'warn'/, '不新增黄档');

  const api = read('lib', 'api.ts');
  assert.match(api, /loopback\?: \{ state: 'ok' \| 'blocked' \| 'unknown' \| 'browser-disabled'; reason: string \} \| null/, '契约里带这一格，老宿主可缺');
  const format = read('lib', 'format.ts');
  assert.match(format, /if \(state === 'error'\) return t\('panel\.lan\.error'\)/, '错误档用的是现成文案键');
});

test('宿主禁止浏览器访问：面板用独立文案键，十一门语言都有，且不把宿主中文原因拼上去', () => {
  const page = read('Onboarding.tsx');
  assert.match(page, /loopbackInfo\.state === 'browser-disabled' \? 'panel\.onboarding\.check\.browserDisabled'/, '新档走自己的文案键');
  assert.match(page, /loopbackInfo\.state === 'browser-disabled' \|\| !loopbackInfo\.reason \? '' : /, '新档不再拼宿主给的中文原因');
  const dict = read('lib', 'i18n', 'messages', 'onboarding.ts');
  const zh = dict.match(/'panel\.onboarding\.check\.browserDisabled': '([^']*)'/);
  assert.ok(zh, '字典里要有 browserDisabled 这条');
  assert.ok(/允许在浏览器中打开/.test(zh[1]), '简中要指向电脑端那个开关');
  const rows = dict.split("'panel.onboarding.check.browserDisabled'").length - 1;
  assert.equal(rows, 11, `browserDisabled 只落在 ${rows} 门语言里，十一门都要有`);
});
