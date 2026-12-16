'use strict';

/**
 * 2026-12-17：一键搭建进入第二步后的本机环境预取。
 *
 * 用户点第一步进入第二步，说明他准备把流程走完；那些只能干等的活先在这里做掉：
 * 本机没有阿里云 CLI 就按平台从官方源下载、装进插件自己的工具目录；系统镜像也提前
 * 下到本机私有目录并校验。全程后台跑，不挡页面；失败写状态并通知盯流程的 AI，
 * 部署时还会各自兜底重试一次。
 *
 * 只走固定 URL、固定解压命令，不接受页面传来的命令或路径；宿主层匿名 + localOnly。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import paths from '../shared/paths.js';
import { aliyunBin, preparedCliPath } from './aliyun-bin.js';
import { IMAGE_URL, IMAGE_SHA512, notifyAI, sha512File } from './setup-deploy.js';

const CLI_TIMEOUT_MS = 15_000;

const prepareFile = () => path.join(paths.dshHome(), 'mobile-prepare-state.json');
const imageDir = () => path.join(paths.dshHome(), 'mobile-deploy-image');
const imageFile = () => path.join(imageDir(), path.basename(IMAGE_URL));

function freshPart() {
  return { status: 'idle', detail: '', updatedAt: 0 };
}

function fresh() {
  return { cli: freshPart(), image: freshPart(), updatedAt: 0 };
}

function readPrepare() {
  try { return JSON.parse(fs.readFileSync(prepareFile(), 'utf8')) || {}; } catch { return {}; }
}

function state() {
  const saved = readPrepare();
  return {
    ...fresh(),
    ...saved,
    cli: { ...freshPart(), ...(saved.cli || {}) },
    image: { ...freshPart(), ...(saved.image || {}) },
  };
}

function write(next) {
  const file = prepareFile();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function patch(part, next) {
  const current = state();
  current[part] = { ...current[part], ...next, updatedAt: Date.now() };
  current.updatedAt = Date.now();
  write(current);
  return current;
}

/** 当前平台的官方下载地址；没有对应包就回空串，交给手动安装。 */
function cliUrl() {
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
  if (process.platform === 'darwin') return `https://aliyuncli.alicdn.com/aliyun-cli-macosx-latest-${arch}.tgz`;
  if (process.platform === 'linux') return `https://aliyuncli.alicdn.com/aliyun-cli-linux-latest-${arch}.tgz`;
  if (process.platform === 'win32') return 'https://aliyuncli.alicdn.com/aliyun-cli-windows-latest-amd64.zip';
  return '';
}

function cliWorks(bin) {
  return new Promise((resolve) => {
    execFile(bin, ['version'], { timeout: 8000, stdio: 'ignore' }, (error) => resolve(!error));
  });
}

function download(url, file, timeout = 10 * 60_000) {
  return new Promise((resolve, reject) => {
    execFile('curl', ['-fsSL', '-o', file, url], { timeout }, (error) => (error ? reject(new Error(`下载失败：${String(error.message || error).slice(0, 200)}`)) : resolve()));
  });
}

/** 压缩包统一交给系统 tar 处理：macOS / Linux 解 tgz，Windows 10 起的 tar 也能解 zip。 */
function unpack(file, dir) {
  return new Promise((resolve, reject) => {
    execFile('tar', ['-xf', file, '-C', dir], { timeout: CLI_TIMEOUT_MS }, (error) => (error ? reject(new Error(`解压失败：${String(error.message || error).slice(0, 200)}`)) : resolve()));
  });
}

function findBinary(dir) {
  const wanted = process.platform === 'win32' ? 'aliyun.exe' : 'aliyun';
  const pending = [dir];
  while (pending.length) {
    const current = pending.shift();
    let entries;
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(full);
      else if (entry.isFile() && entry.name === wanted) return full;
    }
  }
  return '';
}

async function ensureCli() {
  try {
    if (await cliWorks(aliyunBin())) {
      patch('cli', { status: 'ready', detail: '' });
      return;
    }
    const url = cliUrl();
    if (!url) {
      patch('cli', { status: 'failed', detail: '当前系统没有对应的自动下载包' });
      return;
    }
    patch('cli', { status: 'downloading', detail: '' });
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-aliyun-cli-'));
    try {
      const file = path.join(workDir, path.basename(new URL(url).pathname));
      await download(url, file);
      await unpack(file, workDir);
      const found = findBinary(workDir);
      if (!found) throw new Error('下载包里没找到 aliyun 可执行文件');
      const target = preparedCliPath();
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      fs.copyFileSync(found, target);
      fs.chmodSync(target, 0o755);
      if (!(await cliWorks(target))) throw new Error('下载下来的 CLI 跑不起来');
      patch('cli', { status: 'ready', detail: '' });
    } finally {
      try { fs.rmSync(workDir, { recursive: true, force: true }); } catch { /* 临时目录清不掉不影响结果 */ }
    }
  } catch (error) {
    const detail = String(error?.message || error).slice(0, 300);
    patch('cli', { status: 'failed', detail });
    void notifyAI(`本机环境预取：阿里云 CLI 自动下载失败（${detail}）。请按教程手动安装后继续，部署前会再检测一次。`);
  }
}

async function ensureImage() {
  try {
    const local = imageFile();
    let ready = false;
    try { ready = (await sha512File(local)) === IMAGE_SHA512; } catch { /* 没下过就现下 */ }
    if (ready) {
      patch('image', { status: 'ready', detail: '' });
      return;
    }
    patch('image', { status: 'downloading', detail: '' });
    fs.mkdirSync(imageDir(), { recursive: true, mode: 0o700 });
    await download(IMAGE_URL, local);
    if ((await sha512File(local)) !== IMAGE_SHA512) {
      fs.rmSync(local, { force: true });
      throw new Error('镜像 sha512 校验失败，已删除下载文件');
    }
    patch('image', { status: 'ready', detail: '' });
  } catch (error) {
    const detail = String(error?.message || error).slice(0, 300);
    patch('image', { status: 'failed', detail });
    void notifyAI(`本机环境预取：系统镜像提前下载失败（${detail}）。部署到镜像那一步会再试一次，不影响前面的步骤。`);
  }
}

let running = false;

/** 幂等：页面重复触发时只跑一份；先装 CLI（小且关键），再下镜像。 */
async function start() {
  if (running) return state();
  running = true;
  try {
    await ensureCli();
    await ensureImage();
  } finally {
    running = false;
  }
  return state();
}

function registerAgentPrepareRoutes({ registerRoute, localOnly, sendJson }) {
  registerRoute({
    kind: 'exact',
    path: '/api/relay/agent/setup-prepare',
    auth: 'anonymous',
    handler: localOnly(['GET', 'POST'], async (req, res) => {
      if (req.method === 'POST') void start();
      sendJson(res, 200, { ok: true, state: state() });
    }),
  });
}

export { registerAgentPrepareRoutes, start as startPrepare, state as prepareState };
