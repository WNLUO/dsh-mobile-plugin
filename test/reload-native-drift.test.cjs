// 2026-12-12：热重载助手漂移守卫，防止插件换了、助手还是旧的却报成功。
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');

const MODULE = path.join(__dirname, '..', 'scripts', 'lib', 'native-drift.mjs');
const RELOAD = path.join(__dirname, '..', 'scripts', 'reload-dev.mjs');

function workspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-native-drift-'));
  const source = path.join(root, 'tailcat-host');
  const out = path.join(root, 'build', 'tailcat-runtime', 'darwin-arm64');
  fs.mkdirSync(source, { recursive: true });
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(source, 'main.go'), 'package main\n');
  fs.writeFileSync(path.join(source, 'runtime-version.json'), '{"version":"1.1.12"}\n');
  fs.writeFileSync(path.join(out, 'dsh-tailcat-host'), 'binary');
  return { root, source, out };
}

async function drift() {
  return import(pathToFileURL(MODULE).href);
}

test('源码指纹随文件内容变化，与路径一起计入', async () => {
  const { sourceFingerprint } = await drift();
  const w = workspace();
  const before = sourceFingerprint(w.source);
  assert.equal(before.count, 2);
  fs.writeFileSync(path.join(w.source, 'main.go'), 'package main\n// quic-pilot\n');
  const after = sourceFingerprint(w.source);
  assert.notEqual(after.hash, before.hash);
});

test('指纹一致时放行，不一致时拦住热重载；显式放行只改提示不改事实', async () => {
  const { sourceFingerprint, checkTailcatDrift } = await drift();
  const w = workspace();
  const stamp = sourceFingerprint(w.source).hash;
  fs.writeFileSync(path.join(w.out, '.source-fingerprint'), `${stamp}\n`);
  const ok = checkTailcatDrift({ workspace: w.root, platform: 'darwin-arm64' });
  assert.equal(ok.state, 'ok');
  assert.equal(ok.fatal, false);

  fs.writeFileSync(path.join(w.source, 'main.go'), 'package main\n// quic-pilot\n');
  const stale = checkTailcatDrift({ workspace: w.root, platform: 'darwin-arm64' });
  assert.equal(stale.state, 'stale');
  assert.equal(stale.fatal, true);
  assert.ok(stale.lines.some(line => line.includes('build-tailcat-helper.mjs')));
  const allowed = checkTailcatDrift({ workspace: w.root, platform: 'darwin-arm64', allowStale: true });
  assert.equal(allowed.state, 'stale');
  assert.equal(allowed.fatal, false);
});

test('没有指纹的老产物退回 mtime：源码更新就会拦住，没编过产物只提示', async () => {
  const { checkTailcatDrift } = await drift();
  const w = workspace();
  const old = new Date(Date.now() - 86_400_000);
  fs.utimesSync(path.join(w.out, 'dsh-tailcat-host'), old, old);
  const stale = checkTailcatDrift({ workspace: w.root, platform: 'darwin-arm64' });
  assert.equal(stale.state, 'stale');
  assert.equal(stale.fatal, true);

  fs.rmSync(path.join(w.out, 'dsh-tailcat-host'));
  const missing = checkTailcatDrift({ workspace: w.root, platform: 'darwin-arm64' });
  assert.equal(missing.state, 'no-artifact');
  assert.equal(missing.fatal, false);
  assert.ok(missing.lines.some(line => line.includes('旧版')));
});

test('热重载脚本调用漂移检查并支持显式放行开关', () => {
  const source = fs.readFileSync(RELOAD, 'utf8');
  assert.match(source, /checkTailcatDrift\(/);
  assert.match(source, /allow-stale-native/);
  assert.match(source, /助手源码与本机产物不一致，这次不重载/);
});
