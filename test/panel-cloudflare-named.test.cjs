// Cloudflare 命名隧道面板守卫：分区只挂在 CloudflarePage、凭证框不漏进共用弹窗、
// 两种模式字段齐全、错误走统一出口、token 不落 localStorage、删除先二次确认。
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const PAGE = 'React/src/components/CloudflarePage.tsx';
const SECTION = 'React/src/components/CloudflareNamedSection.tsx';
const PANEL = 'React/src/components/CloudflarePanel.tsx';
const DIALOG = 'React/src/components/CloudflareDialog.tsx';
const REGION = 'React/src/components/ProviderRegionPanel.tsx';
const API = 'React/src/lib/api.ts';

test('命名隧道分区只挂在 CloudflarePage，不进共用的 Panel/Dialog/Region', () => {
  const page = read(PAGE);
  assert.match(page, /CloudflareNamedSection/);
  assert.match(page, /cloudflareNamed=\{status\.cloudflareNamed \?\? null\}/);
  for (const file of [PANEL, DIALOG, REGION]) {
    const src = read(file);
    assert.ok(!src.includes('CloudflareNamedSection'), `${file} 不该含命名隧道分区（会被共用弹窗/标签页带出去）`);
    assert.ok(!src.includes('cfNamed.'), `${file} 不该出现命名隧道文案`);
  }
});

test('两种模式都有：粘 token 与 API 代建，字段齐全', () => {
  const src = strip(read(SECTION));
  assert.match(src, /mode === 'token'/);
  assert.match(src, /mode === 'api'/);
  for (const field of ['hostname', 'localPort', 'tunnelToken', 'apiToken', 'accountId', 'zoneId']) {
    assert.match(src, new RegExp(`set${field[0].toUpperCase()}${field.slice(1)}`), `缺字段 ${field}`);
  }
  // 提交前两种模式的必填校验都认
  assert.match(src, /tunnelToken\.trim\(\) !== ''/);
  assert.match(src, /apiToken\.trim\(\) !== '' && accountId\.trim\(\) !== '' && zoneId\.trim\(\) !== ''/);
});

test('所有界面文案都走 t()，组件里不写中文字面量', () => {
  const src = read(SECTION);
  assert.ok(!/[\u4e00-\u9fff]/.test(strip(src)), '组件正文不许写中文');
  assert.match(src, /import \{ t \} from '\.\.\/lib\/i18n\/index\.ts'/);
  const keys = [...src.matchAll(/t\('(panel\.cfNamed\.[A-Za-z]+)'\)/g)].map(m => m[1]);
  assert.ok(keys.length >= 20, `取词太少：${keys.length}`);
});

test('token 提交成功后清空输入框，绝不落 localStorage / sessionStorage', () => {
  const src = strip(read(SECTION));
  assert.match(src, /clearSecrets\(\)/);
  assert.match(src, /setTunnelToken\(''\)/);
  assert.match(src, /setApiToken\(''\)/);
  assert.ok(!src.includes('localStorage'), 'token 不能写 localStorage');
  assert.ok(!src.includes('sessionStorage'), 'token 不能写 sessionStorage');
});

test('错误走统一出口：replyErrorText / errorText，不直接拼 message', () => {
  const src = strip(read(SECTION));
  assert.match(src, /replyErrorText\(reply/);
  assert.match(src, /errorText\(err\)/);
});

test('删除先二次确认，且只走带确认的 remove 接口', () => {
  const src = strip(read(SECTION));
  assert.match(src, /window\.confirm\(t\('panel\.cfNamed\.removeConfirm'\)\)/);
  assert.match(src, /cloudflareNamedRemove\(\)/);
  assert.match(src, /cloudflareNamedDisconnect\(\)/);
  assert.match(src, /cloudflareNamedStart\(\)/);
});

test('api.ts：四个新端点都有函数，remove 带 confirm，状态类型不漏 token', () => {
  const src = strip(read(API));
  for (const endpoint of ['/api/cloudflare/named/configure', '/api/cloudflare/named/start', '/api/cloudflare/named/disconnect', '/api/cloudflare/named/remove']) {
    assert.ok(src.includes(endpoint), `缺端点 ${endpoint}`);
  }
  assert.match(src, /cloudflareNamedRemove\(\)[\s\S]{0,120}\{ confirm: true \}/);
  const type = src.match(/export type CloudflareNamedStatus = \{([\s\S]*?)\n\}/);
  assert.ok(type, '缺 CloudflareNamedStatus 类型');
  assert.ok(!/token/i.test(type[1]), '对外状态类型不该含任何 token 字段');
  assert.match(type[1], /hostname/);
  assert.match(type[1], /configured/);
});

test('i18n：11 门语言都配齐命名隧道文案', () => {
  const src = read('React/src/lib/i18n/messages/panel.ts');
  const titles = (src.match(/'panel\.cfNamed\.title':/g) || []).length;
  const saves = (src.match(/'panel\.cfNamed\.save':/g) || []).length;
  const hints = (src.match(/'panel\.cfNamed\.tokenHint':/g) || []).length;
  assert.equal(titles, 11, `title 份数 ${titles}`);
  assert.equal(saves, 11, `save 份数 ${saves}`);
  assert.equal(hints, 11, `tokenHint 份数 ${hints}`);
  const running = (src.match(/'panel\.cfNamed\.externalRunning':/g) || []).length;
  const hint = (src.match(/'panel\.cfNamed\.externalHint':/g) || []).length;
  assert.equal(running, 11, `externalRunning 份数 ${running}`);
  assert.equal(hint, 11, `externalHint 份数 ${hint}`);
});

test('外部托管：只读显示 external 状态并隐藏会动服务的按钮', () => {
  const src = strip(read(SECTION));
  assert.match(src, /cloudflareNamed\?\.external\?\.active/);
  assert.match(src, /panel\.cfNamed\.externalRunning/);
  assert.match(src, /panel\.cfNamed\.externalHint/);
  assert.match(src, /externalActive \? null :/);
  assert.ok((src.match(/externalActive \? null :/g) || []).length >= 2, '状态按钮和配置表单都要被挡');
  const card = strip(read('React/src/components/ConnectionCard.tsx'));
  assert.match(card, /cf\.external\?\.active/);
  assert.match(card, /panel\.cfNamed\.externalRunning/);
});
