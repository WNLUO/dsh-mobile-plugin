// 2026-11-28：报错本地化的守卫：映射键必须在字典里，界面报错必须走本地化出口。
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const SRC = path.join(__dirname, '..', 'React', 'src');
const read = (...parts) => fs.readFileSync(path.join(SRC, ...parts), 'utf8');

test('错误码映射到的键都在本地化字典里', () => {
  const api = read('lib', 'api.ts');
  const errors = read('lib', 'i18n', 'messages', 'errors.ts');
  const mapped = [...new Set([...api.matchAll(/'(panel\.error\.[\w.]+)'/g)].map((m) => m[1]))];
  assert.ok(mapped.length >= 10, `只读到 ${mapped.length} 个映射键，抽取逻辑可能坏了`);
  for (const key of mapped) {
    assert.ok(errors.includes(`'${key}':`), `${key} 没有对应的多语言文案`);
  }
});

test('常见宿主错误码都有映射，不再靠中文原文撑界面', () => {
  const api = read('lib', 'api.ts');
  for (const code of ['frp-unavailable', 'cloudflare-unavailable', 'zeronews-unavailable', 'update_unavailable', 'ota_unavailable', 'bad-request']) {
    assert.ok(api.includes(`'${code}':`), `${code} 没进错误码映射`);
  }
  assert.match(api, /export function errorText[\s\S]{0,160}localizedError/, '统一报错出口要走本地化');
  assert.match(api, /export function replyErrorText[\s\S]{0,400}localizedError/, '回包里的错误也要本地化');
  assert.match(api, /export function apiMessageText[\s\S]{0,120}localizedError/, '状态里的错误也要本地化');
});

/**
 * 2026-12-01：宿主对 `/api/relay/config` 的 400 带的是能直接定位到哪一栏的中文原句
 * （「优先的局域网地址不在这台电脑当前检测到的地址里」）。按 `bad-request` 这个码收成
 * 「请求参数不对，请重试」会把唯一有用的信息丢掉，用户只能看到一句笼统的失败。
 * 所以中文界面上「宿主给了中文原句」要排在错误码映射**之前**判。
 */
test('中文界面上宿主给的具体原因优先于错误码的通用话', () => {
  const api = read('lib', 'api.ts');
  const start = api.indexOf('function localizedError');
  const body = api.slice(start, api.indexOf('export function errorText'));
  assert.ok(start > 0 && body.length > 0, '找不到 localizedError');
  assert.match(body, /if \(chinese && isChineseUI\(\)\) return message/, '中文原句要原样回给界面');
  assert.ok(
    body.indexOf('isChineseUI()') < body.indexOf('ERROR_CODES[code]'),
    '具体原因必须在错误码映射之前判，否则又被收成一句通用失败',
  );
});
