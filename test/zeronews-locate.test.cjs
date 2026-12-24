// 2026-12-25：Windows 定位优先复用用户手动安装的 %USERPROFILE%\zeronews\zeronews.exe（feedback 7335:22070）。
'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const test = require('node:test');
const { locateZeroNews } = require('../lib/zeronews/provision.cjs');

function fakeFs(files) {
  const present = new Set(files);
  return {
    statSync(p) {
      if (present.has(p)) return { isFile: () => true };
      throw new Error(`ENOENT: ${p}`);
    },
    readFileSync() { throw new Error('ENOENT'); },
  };
}

const root = path.resolve('/plugin-run');
const pathDir = path.resolve('/some/bin');
const home = path.resolve('/Users/alice');
const envOf = (vars) => (key) => vars[key] || '';
const envWin = envOf({ USERPROFILE: home, PATH: pathDir });
const envMac = envOf({ USERPROFILE: home, PATH: pathDir });

test('Windows：用户手动安装的那份优先于 PATH 与插件缓存，只跑这一份', () => {
  const system = path.join(home, 'zeronews', 'zeronews.exe');
  const located = locateZeroNews({
    env: envWin,
    fsImpl: fakeFs([system, path.join(pathDir, 'zeronews.exe'), path.join(root, 'zeronews.exe')]),
    platform: { platform: 'win32', arch: 'x64' },
    root,
  });
  assert.deepEqual(located, { ok: true, path: system, source: 'system' });
});

test('Windows：显式 pin（DSHM_ZERONEWS_BIN / .active-binary）仍优先于手动安装', () => {
  const system = path.join(home, 'zeronews', 'zeronews.exe');
  const envPin = path.resolve('/custom/zeronews.exe');
  const activePin = path.resolve('/active/zeronews.exe');
  const base = {
    fsImpl: fakeFs([system, envPin, activePin]),
    platform: { platform: 'win32', arch: 'x64' },
    root,
  };
  const byEnv = locateZeroNews({ ...base,
    env: envOf({ USERPROFILE: home, PATH: pathDir, DSHM_ZERONEWS_BIN: envPin }), active: activePin });
  assert.deepEqual(byEnv, { ok: true, path: envPin, source: 'env' });
  const byActive = locateZeroNews({ ...base, env: envWin, active: activePin });
  assert.deepEqual(byActive, { ok: true, path: activePin, source: 'active' });
});

test('Windows：手动安装不在时退回 PATH、缓存；USERPROFILE 为空不拼出相对路径', () => {
  const onPath = path.join(pathDir, 'zeronews.exe');
  const cached = path.join(root, 'zeronews.exe');
  const opts = {
    env: envWin,
    platform: { platform: 'win32', arch: 'x64' },
    root,
  };
  assert.deepEqual(locateZeroNews({ ...opts, fsImpl: fakeFs([onPath, cached]) }),
    { ok: true, path: onPath, source: 'path' });
  assert.deepEqual(locateZeroNews({ ...opts, fsImpl: fakeFs([cached]) }),
    { ok: true, path: cached, source: 'cache' });
  assert.deepEqual(locateZeroNews({ ...opts, env: envOf({ PATH: pathDir }), fsImpl: fakeFs(['zeronews/zeronews.exe', cached]) }),
    { ok: true, path: cached, source: 'cache' });
});

test('macOS：既有 /Applications 分支不受 Windows 新分支影响，显式 pin 仍优先', () => {
  const systemMac = path.join('/Applications/zeronews', 'zeronews');
  const systemWin = path.join(home, 'zeronews', 'zeronews.exe');
  const envPin = path.resolve('/custom/zeronews-mac');
  const fsImpl = fakeFs([systemMac, systemWin, path.join(pathDir, 'zeronews'), path.join(root, 'zeronews'), envPin]);
  const base = { env: envMac, fsImpl, platform: { platform: 'darwin', arch: 'arm64' }, root };
  assert.deepEqual(locateZeroNews(base), { ok: true, path: systemMac, source: 'system' });
  assert.deepEqual(locateZeroNews({ ...base, env: envOf({ USERPROFILE: home, PATH: pathDir, DSHM_ZERONEWS_BIN: envPin }) }),
    { ok: true, path: envPin, source: 'env' });
});
