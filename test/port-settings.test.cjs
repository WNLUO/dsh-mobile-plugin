// 端口设置弹窗：顶栏入口、两项一起保存、备用入口口的校验与重建接线。
// 变异验证：把任何一处接线去掉，对应断言必须红。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function read(...parts) {
  return fs.readFileSync(path.join(__dirname, '..', ...parts), 'utf8');
}

test('端口设置入口是连接卡端口行的图标按钮，不在顶栏', () => {
  const card = read('React', 'src', 'components', 'ConnectionCard.tsx');
  assert.match(card, /onOpenPortSettings/, '连接卡收一个打开端口设置的回调');
  assert.match(card, /SettingsIcon/, '端口行放一颗图标按钮');
  assert.match(card, /aria-label=\{t\('panel\.pairing\.portSettingsTitle'\)\}/, '图标有无障碍名称');
  assert.match(card, /<InfoRow label=\{t\('panel\.pairing\.port'\)\}[\s\S]*?onOpenPortSettings[\s\S]*?<\/InfoRow>/,
    '按钮就在局域网端口那一行');
  const consoleSrc = read('React', 'src', 'Console.tsx');
  assert.match(consoleSrc, /onOpenPortSettings=\{\(\) => setPortOpen\(true\)\}/, 'Console 把回调接到端口弹窗');
  // 顶栏那颗文字按钮已经撤掉，别两处各留一个入口。
  assert.ok(!/<header[\s\S]*?portSettingsTitle[\s\S]*?<\/header>/.test(consoleSrc), '顶栏不再有端口按钮');
});

test('端口弹窗含局域网口与备用入口口两栏，一次保存三项', () => {
  const dialog = read('React', 'src', 'components', 'PortDialog.tsx');
  assert.match(dialog, /relay-lan-port/, '有局域网端口输入框');
  assert.match(dialog, /relay-ingress-port/, '有备用入口端口输入框');
  assert.match(dialog, /ingressPort: number/, '备用入口口是入参');
  assert.match(dialog, /onSave: \(port: number, fixed: boolean, ingressPort: number\)/, '保存一次带三项');
  assert.match(dialog, /ingressValue === 0 \|\| \(ingressValue >= PORT_MIN && ingressValue <= PORT_MAX\)/,
    '备用入口口接受 0 或 1024–65535');
  // 弹窗不许再能改地址：地址只剩「网络配置」一个入口（与 panel-penetration 同一条口径）。
  assert.ok(!/manualLanUrl|AddressPicker/.test(dialog), '端口弹窗里不许能改地址');
});

test('保存链路把备用入口端口写进 config 白名单字段', () => {
  const consoleSrc = read('React', 'src', 'Console.tsx');
  assert.match(consoleSrc, /tunnelIngressPort: ingressPort/, '保存时把备用入口口一起下发');
  const route = read('lib', 'routes', 'control-plane.js');
  assert.match(route, /body\.tunnelIngressPort === 0 \|\| \(body\.tunnelIngressPort >= 1024 && body\.tunnelIngressPort <= 65535\)/,
    '控制面接受 0 或 1024–65535');
  assert.match(route, /patch\.tunnelIngressPort = body\.tunnelIngressPort/, '校验通过后写进 patch');
});

test('worker 重建签名带上备用入口口，改值才会重建局域网监听', () => {
  const worker = read('lib', 'sidecar-facade-worker.cjs');
  const sig = worker.match(/function lanSignature\(c\) \{[\s\S]*?\n\}/)[0];
  assert.match(sig, /c\.tunnelIngressPort/, '入口口变了要重建局域网代理');
});

test('十一门语言都有端口设置的三条新文案', () => {
  const panel = read('React', 'src', 'lib', 'i18n', 'messages', 'panel.ts');
  for (const key of ['portSettingsTitle', 'ingressPort', 'ingressPortHint']) {
    const found = panel.match(new RegExp(`'panel\\.pairing\\.${key}':`, 'g')) || [];
    assert.equal(found.length, 11, `${key} 要在十一门语言里各有一条`);
  }
});
