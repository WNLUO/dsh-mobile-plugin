// 宿主端口发现守卫：只答 status 的半壳不能当成完整控制面。
'use strict';

/**
 * 守卫：`scripts/reload-dev.mjs` 找宿主端口时不能只看 `/api/relay/status`。
 *
 * 本机同时有局域网半壳（只挂少数探活路由）和真正的控制面，两者都答 status。半壳端口小、
 * 先被 lsof 扫到时被当成宿主，重载打在半壳上拿到 404，脚本又把它读成「当前进程缺这条接口，
 * 要重启一次 DSH」，于是用户被反复要求重启。这里钉住三件事：status 里的 localPort 只用来
 * 校正顺序，最终必须用 `update/status` 验证；验证不过就返回 null 而不是退回半壳；
 * `--port` 显式指定仍直接返回，不走扫描。
 *
 * 运行：node --test test/reload-dev-host-port.test.cjs
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'reload-dev.mjs');
const source = fs.readFileSync(SCRIPT, 'utf8');

function fnSource(name) {
  const start = source.indexOf(`async function ${name}(`);
  const end = source.indexOf('\n/**', start);
  assert.ok(start > 0 && end > start, `${name} 必须存在且可独立取出`);
  return source.slice(start, end);
}

/** 脚本本体只在 main() 里有副作用；把选择逻辑抠出来喂假数据，比 import 整支脚本稳。 */
function loadPick() {
  return vm.runInNewContext(`(${fnSource('pickControlPort')})`);
}

// 半壳端口比真控制面小，模拟 lsof 先扫到半壳；两份 status 都把 localPort 报成 55243。
const ANSWERS = [
  { port: 51887, localPort: 55243 },
  { port: 55243, localPort: 55243 },
];
const fullOnly = port => Promise.resolve(port === 55243);

test('半壳先被扫到也不会选它：localPort 校正 + update/status 验证', async () => {
  const pick = loadPick();
  assert.equal(await pick(ANSWERS, fullOnly), 55243);
});

test('没有端口过 update/status 验证就返回 null，不退回只答 status 的半壳', async () => {
  const pick = loadPick();
  assert.equal(await pick([{ port: 51887, localPort: 55243 }], fullOnly), null);
  assert.equal(await pick(ANSWERS, () => Promise.resolve(false)), null);
});

test('localPort 指错时仍靠 update/status 排除半壳', async () => {
  // 变异证明：把实现退回「第一个答 status 的端口」，上面两条用例立刻转红。
  const pick = loadPick();
  assert.equal(await pick([{ port: 51887, localPort: 51887 }, { port: 55243, localPort: 55243 }], fullOnly), 55243);
});

test('--port 显式指定仍然直接返回，不走扫描与验证', () => {
  const find = fnSource('findHostPort');
  assert.match(find, /const explicit = Number\(flagValue\('port'\)\)/);
  assert.match(find, /if \(Number\.isInteger\(explicit\) && explicit > 0\) return explicit/);
  assert.ok(find.indexOf('return explicit') < find.indexOf('AbortSignal.timeout'), '显式端口必须在任何探测之前返回');
});

test('findHostPort 必须验过完整控制面才交付端口', () => {
  const find = fnSource('findHostPort');
  assert.match(find, /\/api\/relay\/status/, '仍要先探活');
  assert.match(find, /\/api\/relay\/update\/status/, '必须再验完整控制面');
  assert.match(find, /pickControlPort\(answers/, '选择逻辑必须走可独立验证的那一块');
  assert.doesNotMatch(find, /if \(!body \|\| !body\.localPort\) return port/, '不能只看 status 就选端口');
  assert.match(find, /body\?\.ok === true/, 'update/status 必须真的答 ok');
});
