'use strict';

/**
 * 2026-12-17：一键搭建用的阿里云 CLI 定位。
 *
 * 优先用页面提前下载到插件工具目录的那份，其次按 PATH 与固定目录找系统里已装的。
 * 地域、余额、部署三处共用这一份解析，下载完成后不用重启就能生效。
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import paths from '../shared/paths.js';

const require = createRequire(import.meta.url);
const { resolveExecutable, toolSearchDirs } = require('../update-install.cjs');

export function preparedCliPath() {
  return path.join(paths.dshHome(), 'tools', 'aliyun', process.platform === 'win32' ? 'aliyun.exe' : 'aliyun');
}

export function aliyunBin() {
  const prepared = preparedCliPath();
  try {
    if (fs.statSync(prepared).isFile()) return prepared;
  } catch { /* 没下载过就走系统里找 */ }
  const PATH_DIRS = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  return resolveExecutable('aliyun', [...PATH_DIRS, ...toolSearchDirs()]) || 'aliyun';
}
