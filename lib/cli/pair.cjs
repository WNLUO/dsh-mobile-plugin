#!/usr/bin/env node
// 2026-12-31：终端出码同步默认精简 relay,lan + 无地址回退全量，并补 --include 显式覆盖。
// 2026-11-24：可用地址判定改调 pairingHasAddress（服务商线路也算），并把服务商线路打进终端清单。
'use strict';

/**
 * 在终端里把配对二维码打出来（`dsh-mobile-plugin-pair`），用法见下面的 `USAGE`。
 *
 * 二维码那条路由只在本机屏幕或者两小时窗口里给码，而服务器部署上「本机屏幕」是空的：
 * 设置页往往开不了，人也够不到它的回环地址。能在服务器终端里敲命令的人本来就有这台机器
 * 的权限，把码打给他，信任量级与看屏幕相同，也不新增任何对外的口子。
 * 载荷与面板同一份（`../relay/pairing-payload.cjs`），打出来的码一定配同一台机器；这里
 * 只负责画图，不碰配对流程。
 */

const fs = require('node:fs');
const path = require('node:path');
const QRCode = require('qrcode');
const core = require('../relay/core.js');
const { pairingPayload, pairingText, pairingHasAddress, filterPairingInclude, DEFAULT_PAIRING_INCLUDE } = require('../relay/pairing-payload.cjs');

const USAGE = `用法：
  dsh-mobile-plugin-pair [--include <勾选集合>]  在终端里打印配对二维码（默认 relay,lan，无地址回退全量）
  dsh-mobile-plugin-pair --svg <路径>  同时把二维码存成 SVG 图片`;

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
}

function parseArgs(argv) {
  const out = { svg: '' };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--svg') {
      const next = argv[index + 1];
      if (!next || next.startsWith('-')) return { error: '--svg 后面要跟一个文件路径' };
      out.svg = next;
      index += 1;
      continue;
    }
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--include' || arg.startsWith('--include=')) {
      const next = arg === '--include' ? argv[index + 1] : arg.slice('--include='.length);
      if (!next || next.startsWith('-')) return { error: '--include 后面要跟一个勾选集合' };
      out.include = next;
      if (arg === '--include') index += 1;
      continue;
    }
    return { error: `不认识的参数：${arg}` };
  }
  return out;
}

async function main(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  if (args.error) {
    fail(`${args.error}\n\n${USAGE}`);
    return;
  }

  // 状态文件是宿主与这里唯一的交接口：宿主每次换码换票据都会落盘，所以读到的那份就是
  // 跑着的宿主手上那份。文件不存在时**不替它建**（`loadState()` 会建），直接说清楚。
  if (!fs.existsSync(core.STATE_FILE)) {
    fail(`这台机器上还没跑过这个插件（找不到 ${core.STATE_FILE}）。先启动 DSH，并在移动端插件里启用远程控制。`);
    return;
  }
  const state = core.loadState();
  if (!state.enabled) {
    fail('远程控制还没启用：先在 DSH 的移动端设置页（或面板）里打开远程控制并保存配置。');
    return;
  }
  const { payload } = pairingPayload(state, state.lanPort);
  // 与面板 /api/relay/pairing 同一口径：默认只带 relay,lan，一条地址都没剩下就回退全量；
  // 显式 --include 按用户给的集合裁，语义与 ?include= 一致（全不选就报没地址）。
  if (args.include !== undefined) filterPairingInclude(payload, args.include, state);
  else {
    filterPairingInclude(payload, DEFAULT_PAIRING_INCLUDE, state);
    if (!pairingHasAddress(payload)) Object.assign(payload, pairingPayload(state, state.lanPort).payload);
  }
  if (!pairingHasAddress(payload)) {
    fail('没有可用的中转、直连或服务商线路地址：先在面板上配好一条线路，再回来打码。');
    return;
  }
  // 拼原文必须在过滤 / 回退之后：否则打出来的仍是未筛那份，与上面的清单分叉。
  const text = pairingText(payload);

  const lines = [];
  lines.push(`宿主：${payload.name}`);
  lines.push(`配对码：${payload.code}`);
  lines.push(`中转地址：${payload.relayUrl || '（没配）'}`);
  if (payload.lanUrls.length > 0) {
    lines.push(`直连地址：${payload.lanUrls.join('  ')}`);
    lines.push(`局域网端口：${state.lanPort}`);
  }
  if (Array.isArray(payload.routes) && payload.routes.length > 0) {
    lines.push(`服务商线路：${payload.routes.map((route) => `${route.name || '线路'} ${route.url}`).join('  ')}`);
  }
  process.stdout.write(`${lines.join('\n')}\n\n`);

  if (args.svg) {
    const target = path.resolve(args.svg);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // 静区给 4 个模块（规范值）与 512 边长：这份 SVG 多半是存下来再转给手机扫，
    // 白边不够、边长只有 280 的时候，手机从相册里认常常读不出来。
    fs.writeFileSync(target, await QRCode.toString(text, { type: 'svg', errorCorrectionLevel: 'M', margin: 4, width: 1024 }));
    process.stdout.write(`二维码已存成图片：${target}\n如果终端太窄扫不动，把这个文件拿下来用看图软件打开再扫。\n\n`);
  }

  // small: true 让一个字符带两行模块，绝大多数终端一行装得下；扫不动就加 --svg。
  process.stdout.write(`${await QRCode.toString(text, { type: 'terminal', small: true, errorCorrectionLevel: 'M' })}\n`);
  process.stdout.write('用 DSH App 扫这张码即可配对。它等于一次配对权限，别截图发给别人；配完可以在面板上点「重新生成配对码」。\n');
}

main(process.argv.slice(2)).catch((error) => {
  fail(`打码失败：${error && error.message ? error.message : String(error)}`);
});
