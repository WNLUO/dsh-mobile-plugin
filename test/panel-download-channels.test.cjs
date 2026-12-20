// 2026-12-14：三端各只剩一个下载入口——安卓官网下载页、App Store、应用市场邀请测试。
'use strict';

/**
 * 「下载 APP」弹窗的渠道表。
 *
 * 需求是三个平台各一个入口，所以这张表钉住三件事：
 *  1. 三组各一条，没有第二渠道（安卓曾经有平台直链与 GitHub 两条）；
 *  2. 安卓落在官网下载页 —— 那条会自己测线路，面板不替用户挑；
 *  3. 面向用户的入口里不再出现 GitHub releases 直链，那两个资产名只留给老包升级。
 *
 * 只读源码文本：渠道表是纯数据，不需要起 React 就能判定形状。
 */

const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');

const SOURCE = path.join(__dirname, '..', 'React', 'src', 'lib', 'links.ts');
const TEXT = fs.readFileSync(SOURCE, 'utf8');

/** 渠道表那一段：从导出到 `downloadChannels` 函数之前。 */
function channelsBlock() {
  const start = TEXT.indexOf('export const DOWNLOAD_CHANNELS');
  const end = TEXT.indexOf('export function downloadChannels');
  assert.ok(start > 0 && end > start, 'links.ts 里找不到渠道表');
  return TEXT.slice(start, end);
}

test('三个平台各只有一条下载渠道', () => {
  const block = channelsBlock();
  for (const platform of ['android', 'apple', 'harmony']) {
    assert.equal(
      (block.match(new RegExp("platform: '" + platform + "'", 'g')) || []).length,
      1,
      `${platform} 组应当只有一条渠道`,
    );
  }
  assert.equal((block.match(/channels: \[/g) || []).length, 3, '三组各一个渠道数组');
  assert.equal((block.match(/\burl: /g) || []).length, 3, '三条渠道各一条地址');
});

test('安卓落在官网下载页，苹果与鸿蒙各回自家入口', () => {
  const block = channelsBlock();
  assert.match(
    TEXT,
    /export const ANDROID_DOWNLOAD_PAGE_URL = 'https:\/\/ai-hub\.wnluo\.com\/android\/'/,
    '安卓入口是官网下载页',
  );
  assert.match(block, /url: ANDROID_DOWNLOAD_PAGE_URL/, '安卓那条用官网下载页常量');
  assert.match(block, /url: 'https:\/\/ai-hub\.wnluo\.com\/ios'/, '苹果那条走地区跳转页');
  assert.match(block, /url: HARMONY_URL/, '鸿蒙那条走测试组公开链接');
});

test('面向用户的渠道里不再有 GitHub releases 直链', () => {
  assert.doesNotMatch(channelsBlock(), /github\.com/, 'GitHub 资产只留给老包升级，不该出现在下载渠道里');
});
