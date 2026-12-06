// 2026-12-07：连接状态卡改成「配过 / 在跑」才画一行，这里钉住每条通道的判据与新补的两行。
'use strict';

/**
 * 连接状态卡的行可见性。
 *
 * 这张卡以前对每条可选通道都常驻一行，没配的写「未配置 / 不可用 / 可用」—— 占着位置，又不指向
 * 任何动作；反过来，用户真配过的两条公网线路（ZeroNews、Cloudflare 命名隧道）一个字都没有。
 * 这条守卫钉两件事：**没配的不许占行；配过的必须有行。**
 */

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
const card = () => read('React', 'src', 'components', 'ConnectionCard.tsx');

test('没配的通道不占行：TCP / Tailcat / P2P / Cloudflare 兜底各有判据', () => {
  const src = card();
  assert.match(src, /\{tcpTarget \? \(/, 'TCP 直连没填地址不画');
  assert.match(src, /\{tailcat && tailcatVisible \? \(/, '找不到隧道助手时 Tailcat 行不画');
  assert.match(src, /\{p2p && p2pVisible \? \(/, '找不到隧道助手时 P2P 行不画');
  assert.match(src, /\{cloudflare && cloudflareVisible \? \(/, '兜底没起过、没报错时整行不画');
  for (const dead of [
    'panel.connection.tcpOff',
    'panel.tailcat.unavailableShort',
    'panel.p2p.unavailableShort',
    'panel.cloudflare.available',
  ]) {
    assert.ok(!src.includes(dead), `${dead} 这种空状态不许再出现在这张卡上`);
  }
});

test('Cloudflare 兜底只在真在动或报错时占行，判据一个不少', () => {
  const src = card();
  const at = src.indexOf('const cloudflareVisible');
  assert.ok(at > 0, '找不到兜底那行的判据');
  const line = src.slice(at, at + 320);
  assert.match(line, /\n  const /, '判据要一段读完，别把窗口开到下一行判据里');
  for (const field of ['running', 'starting', 'retrying', 'waitingForPort', 'error']) {
    assert.match(line, new RegExp(`cloudflare\\.${field}`), `${field} 要参与判据`);
  }
});

test('配过的公网线路要有自己的行：ZeroNews 与命名隧道', () => {
  const src = card();
  assert.match(src, /const zeroNewsVisible = Boolean\(zeroNews/, 'ZeroNews 的判据在');
  assert.match(src, /zeroNews\.configured \|\| zeroNews\.running/, '登录过 / 跑着就算配过');
  assert.match(src, /panel\.connection\.zeronews/, 'ZeroNews 行有标签');
  assert.match(src, /onClick=\{onManageZeroNews\}/, '带「管理」，滚到网络配置');
  assert.match(src, /const cfNamedVisible = Boolean\(cfNamed\?\.configured\)/, '命名隧道按 configured 判');
  assert.match(src, /panel\.cfNamed\.title/, '命名隧道行有标签');
  assert.match(src, /onClick=\{onManageCloudflareNamed\}/, '带「管理」，跳 Cloudflare 线路页');

  const consoleSrc = read('React', 'src', 'Console.tsx');
  assert.match(consoleSrc, /onManageCloudflareNamed=\{\(\) => openProvider\('cloudflare'\)\}/, '命名隧道的入口接到 Cloudflare 页');
  assert.match(consoleSrc, /onManageZeroNews=\{openNetworkConfig\}/, 'ZeroNews 的入口接到网络配置那张卡');
  assert.match(consoleSrc, /scrollIntoView\(\{ behavior: 'smooth', block: 'start' \}\)/, '「管理」是滚到网络配置，不另开一页');
});

test('ZeroNews 那行的四种状态齐全，文案十一门齐', () => {
  const src = card();
  for (const key of ['zeronewsRunning', 'zeronewsConnecting', 'zeronewsError', 'zeronewsIdle']) {
    assert.match(src, new RegExp(`panel\\.connection\\.${key}`), `${key} 要接上`);
  }
  const panel = read('React', 'src', 'lib', 'i18n', 'messages', 'panel.ts');
  for (const key of ['zeronews', 'zeronewsRunning', 'zeronewsConnecting', 'zeronewsError', 'zeronewsIdle']) {
    const needle = `'panel.connection.${key}':`;
    assert.equal(panel.split(needle).length - 1, 11, `${needle} 要有十一门语言`);
  }
});

test('命名隧道那行的状态走现成的 cfNamed 词条，不另造一套', () => {
  const src = card();
  for (const key of ['panel.cfNamed.running', 'panel.cfNamed.stopped', 'panel.cfNamed.failed']) {
    assert.ok(src.includes(key), `${key} 要用上`);
  }
});
