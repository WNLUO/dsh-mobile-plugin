// 宿主端口发现守卫：只答 status 的半壳不能当成完整控制面。
// 2026-12-31：本机同时跑 DSH 与桌面端实例时，完整控制面不止一个，还要优先当前会话宿主。
'use strict';

/**
 * 守卫：`scripts/reload-dev.mjs` 找宿主端口时不能只看 `/api/relay/status`。
 *
 * 本机同时有局域网半壳（只挂少数探活路由）和真正的控制面，两者都答 status。半壳端口小、
 * 先被 lsof 扫到时被当成宿主，重载打在半壳上拿到 404，脚本又把它读成「当前进程缺这条接口，
 * 要重启一次 DSH」，于是用户被反复要求重启。这里钉住三件事：status 里的 localPort 只用来
 * 校正顺序，最终必须用 `update/status` 验证；验证不过就返回 null 而不是退回半壳；
 * `--port` 显式指定仍直接返回，不走扫描。
 * 2026-12-31 需求扩大：DMG 桌面端与 DSH 可能同时在线且都答 update/status，还要按
 * `DSH_WEB_URL` / `profileNodeModules` 认出当前宿主；网关拒写不能再误判成「要重启 DSH」。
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
  const body = `${helperSource('matchesInstallRoot')}\n(${fnSource('pickControlPort')})`;
  return vm.runInNewContext(body, { path });
}

function helperSource(name) {
  const start = source.indexOf(`function ${name}(`);
  const end = source.indexOf('\n/**', start);
  assert.ok(start > 0 && end > start, `${name} 必须存在且可独立取出`);
  return source.slice(start, end);
}

function loadHelpers() {
  const body = [
    helperSource('portFromWebUrl'),
    helperSource('matchesInstallRoot'),
    helperSource('isGatewayWriteRejection'),
    fnSource('pickControlPort'),
    '({ portFromWebUrl, matchesInstallRoot, isGatewayWriteRejection, pickControlPort })',
  ].join('\n');
  return vm.runInNewContext(body, { URL, path });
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
  assert.match(find, /portFromWebUrl\(process\.env\.DSH_WEB_URL\)/, '当前会话宿主端口必须参与选择');
  assert.match(find, /installedDir\(\)/, '安装根必须参与多实例选择');
});

test('DSH_WEB_URL 只取本机 loopback 端口，不把远程地址当控制面', () => {
  const { portFromWebUrl } = loadHelpers();
  assert.equal(portFromWebUrl('http://127.0.0.1:60987'), 60987);
  assert.equal(portFromWebUrl('http://localhost:37811/'), 37811);
  assert.equal(portFromWebUrl('https://[::1]:12345'), 12345);
  assert.equal(portFromWebUrl('http://192.168.1.2:37811'), null);
  assert.equal(portFromWebUrl('http://127.0.0.1'), null);
  assert.equal(portFromWebUrl('not a url'), null);
});

test('安装根匹配认出当前 profile，不认另一个桌面端实例', () => {
  const { matchesInstallRoot } = loadHelpers();
  assert.equal(matchesInstallRoot('/Volumes/work/DSH-mobile/', '/Volumes/work/DSH-mobile/dsh-mobile-plugin'), true);
  assert.equal(matchesInstallRoot('/Users/me/.dsh/profiles/desktop/node_modules', '/Users/me/.dsh/profiles/desktop/node_modules/.pnpm/plugin/node_modules/dsh-mobile-plugin'), true);
  assert.equal(matchesInstallRoot('/Users/me/.dsh-desktop/versions/AI-HUB/plugin/node_modules', '/Volumes/work/DSH-mobile/dsh-mobile-plugin'), false);
  assert.equal(matchesInstallRoot(null, '/Volumes/work/DSH-mobile/dsh-mobile-plugin'), false);
});

const MULTI = [
  { port: 37811, localPort: 37811, profileNodeModules: '/Users/me/.dsh-desktop/versions/AI-HUB/plugin/node_modules' },
  { port: 60987, localPort: 60987, profileNodeModules: '/Volumes/work/DSH-mobile' },
];
const allFull = () => Promise.resolve(true);
const DEV_INSTALL = '/Volumes/work/DSH-mobile/dsh-mobile-plugin';

test('两个完整控制面并存时优先当前会话的 DSH_WEB_URL', async () => {
  const { pickControlPort } = loadHelpers();
  assert.equal(await pickControlPort(MULTI, allFull, { envPort: 60987, installDir: DEV_INSTALL }), 60987);
  // envPort 即使与安装根指向不同实例，也以当前会话宿主为准。
  const desktopInstall = '/Users/me/.dsh-desktop/versions/AI-HUB/plugin/node_modules/dsh-mobile-plugin';
  assert.equal(await pickControlPort(MULTI, allFull, { envPort: 60987, installDir: desktopInstall }), 60987);
  assert.equal(await pickControlPort(MULTI, allFull, { envPort: 37811, installDir: DEV_INSTALL }), 37811);
  // 变异：去掉 envPort 后靠安装根仍应选中当前宿主，而不是 lsof 先扫到的 37811。
  assert.equal(await pickControlPort(MULTI, allFull, { installDir: DEV_INSTALL }), 60987);
});

test('没给 DSH_WEB_URL 时按安装根选中对应实例，安装根换了选择也跟着换', async () => {
  const { pickControlPort } = loadHelpers();
  const desktopInstall = '/Users/me/.dsh-desktop/versions/AI-HUB/plugin/node_modules/dsh-mobile-plugin';
  assert.equal(await pickControlPort(MULTI, allFull, { installDir: desktopInstall }), 37811);
});

test('DSH_WEB_URL 指向半壳时仍被 update/status 验证挡掉', async () => {
  const { pickControlPort } = loadHelpers();
  assert.equal(await pickControlPort(ANSWERS, fullOnly, { envPort: 51887 }), 55243);
});

test('网关拒写与旧外壳缺路由分开：只有后者才要求重启 DSH', () => {
  const { isGatewayWriteRejection } = loadHelpers();
  assert.equal(isGatewayWriteRejection({ ok: false, error: 'cross-origin-write-denied' }), true);
  assert.equal(isGatewayWriteRejection({ ok: false, error: { code: 'cross-origin-write-denied' } }), true);
  assert.equal(isGatewayWriteRejection({ ok: false, error: 'route-missing' }), false);
  assert.equal(isGatewayWriteRejection(null), false);
  assert.match(source, /isGatewayWriteRejection\(body\)/, '401 分支必须先分出网关拒写');
  assert.match(source, /process\.exit\(3\)/, '选错宿主的退出码不能与旧外壳的 2 混在一起');
});
