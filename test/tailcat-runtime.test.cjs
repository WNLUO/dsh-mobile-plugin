// 2026-12-09：Windows 上运行中的助手映像留在 pnpm 包目录里，桌面端一装插件就 ERR_PNPM_EPERM。
// 把二进制复制到 $DSH_HOME/tailcat/<platform>-<version>/ 再从副本拉起，包目录就不再被映射。
'use strict';

/**
 * 助手运行时副本的守卫：只钉「副本落在哪、什么时候复用、什么时候重拷、失败会不会拖垮启动」。
 *
 * 背景：pnpm 的 importPackage 是「写 <pkg>_tmp_* 再 rename」，Windows 不允许 rename 内部存在
 * 已映射映像文件的目录。助手是常驻进程，所以只要它从包目录里跑，桌面端运行期间任何插件安装
 * 都会 EPERM。复制到 $DSH_HOME 之后包目录不再被映射，装包随便换。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const { materializeTailcatBinary, runtimeDir, runtimeRoot } = require('../lib/tailcat/runtime.cjs');

function workspace() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tailcat-runtime-'));
  const packageDir = path.join(home, 'fake-platform-package');
  fs.mkdirSync(packageDir, { recursive: true });
  const name = process.platform === 'win32' ? 'dsh-tailcat-host.exe' : 'dsh-tailcat-host';
  const candidate = path.join(packageDir, name);
  fs.writeFileSync(candidate, Buffer.from('fake-binary-v1'));
  return { home, packageDir, name, candidate };
}

function stagingResidue(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(entry => entry.includes('.staging-'));
}

test('首次解析时把助手复制到运行时目录，来源原地不动', () => {
  const { home, name, candidate } = workspace();
  const dest = materializeTailcatBinary({ candidate, platform: 'win32-x64', version: '1.1.11', name, home });

  assert.ok(dest, '应返回副本路径');
  assert.equal(dest, path.join(runtimeRoot(home), 'win32-x64-1.1.11', name));
  assert.equal(fs.readFileSync(dest, 'utf8'), 'fake-binary-v1');
  assert.equal(fs.readFileSync(candidate, 'utf8'), 'fake-binary-v1', '来源不该被改动');
  assert.deepEqual(stagingResidue(path.dirname(dest)), [], '不该留下 staging 残file');
});

test('同一份已就绪时直接复用，不重复写盘', () => {
  const { home, name, candidate } = workspace();
  const first = materializeTailcatBinary({ candidate, platform: 'win32-x64', version: '1.1.11', name, home });
  const stamp = fs.statSync(first).mtimeMs;

  const second = materializeTailcatBinary({ candidate, platform: 'win32-x64', version: '1.1.11', name, home });
  assert.equal(second, first);
  assert.equal(fs.statSync(second).mtimeMs, stamp, '复用不该改写副本');
});

test('平台包重新导入（来源更新）后重拷一份', () => {
  const { home, name, candidate } = workspace();
  const first = materializeTailcatBinary({ candidate, platform: 'win32-x64', version: '1.1.11', name, home });

  fs.writeFileSync(candidate, Buffer.from('fake-binary-v1-reimported'));
  const future = new Date(Date.now() + 5_000);
  fs.utimesSync(candidate, future, future);

  const again = materializeTailcatBinary({ candidate, platform: 'win32-x64', version: '1.1.11', name, home });
  assert.equal(again, first);
  assert.equal(fs.readFileSync(again, 'utf8'), 'fake-binary-v1-reimported');
});

test('版本变化时换目录，并只保留当前版本', () => {
  const { home, name, candidate } = workspace();
  const old = materializeTailcatBinary({ candidate, platform: 'win32-x64', version: '1.1.11', name, home });
  const next = materializeTailcatBinary({ candidate, platform: 'win32-x64', version: '1.1.12', name, home });

  assert.equal(next, path.join(runtimeRoot(home), 'win32-x64-1.1.12', name));
  assert.ok(fs.existsSync(next));
  assert.equal(fs.existsSync(old), false, '旧版本目录应被清掉');
  assert.deepEqual(fs.readdirSync(runtimeRoot(home)), ['win32-x64-1.1.12']);
});

test('来源不存在 / 版本未知时返回 null，由调用方回落包内二进制', () => {
  const { home, name, candidate } = workspace();
  assert.equal(materializeTailcatBinary({ candidate: path.join(home, 'nope'), platform: 'win32-x64', version: '1.1.11', name, home }), null);
  assert.equal(materializeTailcatBinary({ candidate, platform: 'win32-x64', name, home }), null);
  assert.equal(materializeTailcatBinary({ candidate, version: '1.1.11', name, home }), null);
});

test('外置目录不可写时不抛错，返回 null 并记录一行日志', () => {
  const { home, name, candidate } = workspace();
  const blocked = path.join(home, 'not-a-directory');
  fs.writeFileSync(blocked, 'x'); // 让 home 是个普通文件，mkdir 必然失败
  const logs = [];
  const dest = materializeTailcatBinary({
    candidate, platform: 'win32-x64', version: '1.1.11', name, home: blocked,
    log: (level, message) => logs.push(`${level}:${message}`),
  });

  assert.equal(dest, null);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^warn:/);
});

test('runtimeDir 按平台与版本分目录，根目录在 home 下', () => {
  const home = path.join(os.tmpdir(), 'dsh-tailcat-runtime-shape');
  assert.equal(runtimeRoot(home), path.join(home, 'tailcat'));
  assert.equal(
    runtimeDir({ home, platform: 'win32-arm64', version: '1.1.11' }),
    path.join(home, 'tailcat', 'win32-arm64-1.1.11'),
  );
});
