// 2026-12-07：连接状态卡改成「配过 / 在跑」才画一行，这里钉住每条通道的判据与新补的两行。
'use strict';

/**
 * 连接状态卡的行可见性。
 *
 * 这张卡以前对每条可选通道都常驻一行，没配的写「未配置 / 不可用 / 可用」—— 占着位置，又不指向
 * 任何动作；反过来，用户真配过的两条公网线路（ZeroNews、Cloudflare 命名隧道）一个字都没有。
 * 这条守卫钉三件事：
 *   1. 没配的通道不占行（手填 TCP 直连）；
 *   2. 内置、默认开着的通道**永远不许消失** —— Tailcat 与 P2P 的弹窗只从这一行进得去，
 *      用户关了它、或者助手没装上，行还得在，否则开关就再也找不回来；
 *   3. 配过的公网线路必须有行（ZeroNews、命名隧道）。
 */

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(ROOT, ...parts), 'utf8');
const card = () => read('React', 'src', 'components', 'ConnectionCard.tsx');

test('没配的手填 TCP 直连不占行', () => {
  const src = card();
  assert.match(src, /\{tcpTarget \? \(/, 'TCP 直连没填地址不画');
  assert.ok(!src.includes('panel.connection.tcpOff'), '「未配置」那一档不许再出现');
  assert.match(src, /label=\{t\('panel\.connection\.tcp'\)\}/, '配了才画这一行');
});

test('内置的两条隧道不许消失：关掉、助手没装都还占一行', () => {
  const src = card();
  assert.match(src, /\{tailcat \? \(/, 'Tailcat 行只看宿主有没有这一格，不再按 available 隐藏');
  assert.match(src, /\{p2p \? \(/, 'P2P 行同上');
  assert.match(src, /panel\.tailcat\.unavailableShort/, '助手没装时报短状态词，不整行消失');
  assert.match(src, /panel\.p2p\.unavailableShort/, '同上');
  assert.match(src, /panel\.tailcat\.disabled/, '关掉了写「已关闭」，行还在');
  assert.match(src, /panel\.p2p\.disabled/, '同上');
  for (const dangling of ['tailcatVisible', 'p2pVisible']) {
    assert.ok(!src.includes(dangling), `${dangling} 这种隐藏开关不许留`);
  }
});

test('Cloudflare 兜底：没起过的空状态不占行，真在动 / 报错 / 被关掉都要留', () => {
  const src = card();
  const at = src.indexOf('const cloudflareVisible');
  assert.ok(at > 0, '找不到兜底那行的判据');
  const judgement = src.slice(at, at + 420);
  for (const field of ['enabled === false', 'running', 'starting', 'retrying', 'waitingForPort', 'error']) {
    assert.ok(judgement.includes(`cloudflare.${field}`), `${field} 要参与判据`);
  }
  assert.match(src, /\{cloudflare && cloudflareVisible \? \(/, '整行按判据来');
  assert.match(src, /panel\.cloudflare\.disabled/, '手动关掉的那一档必须有文案，否则无从开回');
  assert.ok(!src.includes('panel.cloudflare.available'), '「可用」这种空状态不占行');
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

test('内置通道那几条短状态词十一门齐（行不许消失，词就得在）', () => {
  const tailcat = read('React', 'src', 'lib', 'i18n', 'messages', 'tailcat.ts');
  assert.equal(tailcat.split("'panel.tailcat.unavailableShort':").length - 1, 11, 'Tailcat 短状态词十一门齐');
  const p2p = read('React', 'src', 'lib', 'i18n', 'messages', 'p2p.ts');
  assert.equal(p2p.split("'panel.p2p.unavailableShort':").length - 1, 11, 'P2P 短状态词十一门齐');
  const panel = read('React', 'src', 'lib', 'i18n', 'messages', 'panel.ts');
  assert.equal(panel.split("'panel.cloudflare.disabled':").length - 1, 11, '兜底「未启用」十一门齐');
});
