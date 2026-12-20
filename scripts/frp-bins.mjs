#!/usr/bin/env node
// 2026-12-20：frp 二进制按平台拆成 npm 包（dsh-mobile-frpc-<平台>），给插件当可选依赖。
// 国内用户走 npm 镜像下载，不占自己的分发带宽，也不再依赖 GitHub；换 frp 版本时跑一次。
'use strict';

/**
 * 用官方 release 打平台包：
 *
 *   node scripts/frp-bins.mjs            # 只打本地目录，不发布
 *   node scripts/frp-bins.mjs --publish  # 打完逐个 npm publish
 *   node scripts/frp-bins.mjs --wire     # 把六个平台包写进插件 optionalDependencies（发布之后再用）
 *
 * 每个包只装当前平台那一份（os / cpu 字段让 npm 自己挑），linux-x64 里同时放 frps，
 * 供一键搭建的服务器侧安装用。二进制 sha256 与 provision 表一致，换版本先改那张表。
 */

import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const { FRP_VERSION, ASSETS, DEFAULT_BASE_URL, MIRROR_BASE_URLS, extractTarGzEntry, extractZipEntry } = require(join(ROOT, 'lib/frpc/provision.cjs'));

const OUT = join(ROOT, 'build', 'frp-bins');
const CACHE = join(OUT, '.cache');
const PUBLISH = process.argv.includes('--publish');
const WIRE = process.argv.includes('--wire');
const PROXIES = MIRROR_BASE_URLS.map((base) => `${base}/`);
const PLATFORM_OS = { darwin: 'darwin', linux: 'linux', win32: 'win32' };

function platformParts(id) {
  const [os, cpu] = id.split('-');
  return { os, cpu };
}

async function download(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(10 * 60_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function officialArchive(asset) {
  mkdirSync(CACHE, { recursive: true });
  const file = join(CACHE, asset.file);
  if (existsSync(file)) return file;
  const urls = [`${DEFAULT_BASE_URL}/${asset.file}`, ...PROXIES.map((proxy) => `${proxy}${DEFAULT_BASE_URL}/${asset.file}`)];
  let last;
  for (const url of urls) {
    try {
      writeFileSync(file, await download(url));
      return file;
    } catch (error) { last = error; }
  }
  throw new Error(`下载 ${asset.file} 失败：${last?.message || last}`);
}

function extract(buffer, asset, name) {
  return asset.archive === 'zip' ? extractZipEntry(buffer, name) : extractTarGzEntry(buffer, name);
}

function packageJson(id) {
  const { os, cpu } = platformParts(id);
  return {
    name: `dsh-mobile-frpc-${id}`,
    version: FRP_VERSION,
    description: `frp ${FRP_VERSION} binaries for ${id} (${id === 'linux-x64' ? 'frpc + frps' : 'frpc'})`,
    license: 'Apache-2.0',
    os: [os],
    cpu: [cpu],
    files: ['frpc', 'frpc.exe', 'frps', 'LICENSE', 'NOTICE.md'],
    repository: { type: 'git', url: 'git+https://github.com/WNLUO/dsh-mobile-plugin.git' },
    publishConfig: { access: 'public' },
  };
}

async function buildOne(id, asset) {
  const dir = join(OUT, id);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });

  const archivePath = await officialArchive(asset);
  const archive = readFileSync(archivePath);
  const binary = extract(archive, asset, asset.bin);
  const hash = createHash('sha256').update(binary).digest('hex');
  if (hash !== asset.binSha256) throw new Error(`${id} 的 frpc sha256 不符：${hash}`);

  writeFileSync(join(dir, asset.bin), binary, { mode: 0o755 });
  let license = '';
  try { license = extract(archive, asset, 'LICENSE').toString('utf8'); } catch { /* 少数包没有 LICENSE 文件 */ }
  if (license) writeFileSync(join(dir, 'LICENSE'), license);
  writeFileSync(join(dir, 'NOTICE.md'), [
    `frp ${FRP_VERSION}（https://github.com/fatedier/frp），Apache-2.0。`,
    '本包只做原样打包，未修改二进制；来源为官方 GitHub release，sha256 见所在包的 package.json 注释与插件源码。',
    '',
  ].join('\n'));

  // linux-x64 同时放 frps：一键搭建的服务器侧从这个包取。
  if (id === 'linux-x64') {
    const frps = extract(archive, { ...asset, bin: 'frps' }, 'frps');
    writeFileSync(join(dir, 'frps'), frps, { mode: 0o755 });
  }

  writeFileSync(join(dir, 'package.json'), `${JSON.stringify(packageJson(id), null, 2)}\n`);
  return dir;
}

const platforms = Object.keys(ASSETS);
const built = [];
for (const id of platforms) {
  const dir = await buildOne(id, ASSETS[id]);
  built.push(dir);
  console.log(`已打 ${id} → ${dir}`);
}

if (PUBLISH) {
  for (const dir of built) {
    console.log(`发布 ${dir}`);
    execFileSync('npm', ['publish', '--access', 'public'], { cwd: dir, stdio: 'inherit' });
  }
} else {
  console.log('\n只打了本地目录。确认无误后加 --publish 逐个推上 npm；推完把同一批版本写进插件 package.json 的 optionalDependencies。');
}

if (WIRE) {
  const pluginJsonPath = join(ROOT, 'package.json');
  const plugin = JSON.parse(readFileSync(pluginJsonPath, 'utf8'));
  plugin.optionalDependencies = {
    ...(plugin.optionalDependencies || {}),
    ...Object.fromEntries(platforms.map((id) => [`dsh-mobile-frpc-${id}`, FRP_VERSION])),
  };
  writeFileSync(pluginJsonPath, `${JSON.stringify(plugin, null, 2)}\n`);
  console.log(`已把 ${platforms.length} 个平台包写进插件 optionalDependencies（版本 ${FRP_VERSION}）。`);
}
