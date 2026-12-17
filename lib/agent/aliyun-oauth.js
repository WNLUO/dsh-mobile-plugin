'use strict';

/**
 * 2026-12-17：一键搭建第 4 步用阿里云主账号浏览器授权，替代建 RAM 子账号 + 抄 AccessKey。
 *
 * 本机拉起官方 CLI 的交互式 OAuth 配置，从它的输出里抓授权链接写到本机状态给网页；
 * 用户在浏览器登录授权后，CLI 自己拿到临时凭证并自动续期，网页只轮询状态，不碰 token。
 * 页面只传 action（start / cancel / reset），不传 profile、地域以外的任何命令或参数；
 * 地域只从搭建状态里读。状态文件只存链接和进度，不存令牌、密钥或回调里的 code。
 * 宿主层匿名 + localOnly，和同机 agent 的其它口同一档。
 *
 * 换代会让模块作用域换一份，在跑的子进程句柄放 globalThis，重载后仍能取消；
 * 状态落盘，新代码接手时读得到上一代留下的进度。
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import paths from '../shared/paths.js';
import { aliyunBin } from './aliyun-bin.js';

const PROFILE = 'opc-test';
const MIN_VERSION = [3, 3, 0];
const AUTH_TIMEOUT_MS = 5 * 60_000;
const SIGNIN_RE = /https:\/\/signin\.(?:aliyun|aliyuncs|alibabacloud)\.com\/oauth2\/v1\/auth\?[^\s"'<>]+/;
const CHILD_KEY = '__dshAliyunOauthChild';

function stateFile() { return path.join(paths.dshHome(), 'mobile-oauth-state.json'); }
function fresh() { return { status: 'idle', signInUrl: '', detail: '', updatedAt: 0 }; }

function oauthState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    return { ...fresh(), ...(parsed && typeof parsed === 'object' ? parsed : {}) };
  } catch { return fresh(); }
}

function writeState(next) {
  const file = stateFile();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function patch(next) { writeState({ ...oauthState(), ...next, updatedAt: Date.now() }); return oauthState(); }

/** 只从 CLI 自己的输出里取授权链接，不接受页面传来的 URL。 */
function signInUrlFrom(text) {
  const match = SIGNIN_RE.exec(String(text || ''));
  return match ? match[0] : '';
}

/** 授权失败的错误串可能带授权链接、临时凭证或私钥，回给页面前一律抹掉。 */
function sanitize(text) {
  let s = String(text || '').slice(-600);
  s = s.replace(/https?:\/\/\S+/g, '<链接已隐藏>')
    .replace(/LTAI[A-Za-z0-9]{8,}/gi, '<AccessKey 已隐藏>')
    .replace(/\b[0-9a-f]{32,}\b/gi, '<令牌已隐藏>')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '<私钥已隐藏>');
  return s.trim().slice(0, 300);
}

function versionAtLeast(version, min = MIN_VERSION) {
  const parts = String(version || '').match(/\d+\.\d+\.\d+/);
  if (!parts) return false;
  const actual = parts[0].split('.').map(Number);
  for (let i = 0; i < min.length; i += 1) {
    if ((actual[i] || 0) !== min[i]) return (actual[i] || 0) > min[i];
  }
  return true;
}

function cliVersion(execFn) {
  return new Promise((resolve) => {
    execFn(aliyunBin(), ['version'], { timeout: 8000, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error) return resolve('');
      resolve(String(stdout || stderr || '').match(/\d+\.\d+\.\d+/)?.[0] || '');
    });
  });
}

function killChild() {
  const child = globalThis[CHILD_KEY];
  globalThis[CHILD_KEY] = null;
  if (child && typeof child.kill === 'function') {
    try { child.kill(); } catch { /* 进程已经退出 */ }
  }
}

function setupRegion() {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(paths.dshHome(), 'mobile-setup-state.json'), 'utf8'));
    const region = parsed && parsed.region;
    return /^[a-z0-9-]{2,40}$/.test(region) ? region : 'cn-chengdu';
  } catch { return 'cn-chengdu'; }
}

function openInBrowser(url, execFn = execFile) {
  const platform = process.platform;
  const command = platform === 'darwin' ? 'open' : platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = execFn(command, args, { windowsHide: true }, () => {});
    if (child && typeof child.on === 'function') child.on('error', () => {});
  } catch { /* 打不开也不挡流程，页面会显示可复制的链接 */ }
}

/**
 * 启动授权。返回的是当前状态，不在这里等用户授权完：spawn 后事件回调负责推进状态，
 * 页面轮询 GET 拿进度。already awaiting 时不重启，避免重复弹浏览器 / 多次下单式竞态。
 */
async function start({ spawnFn = spawn, execFn = execFile, openFn = openInBrowser, now = Date.now } = {}) {
  const current = oauthState();
  if (current.status === 'starting' || current.status === 'awaiting-auth') return current;

  const version = await cliVersion(execFn);
  if (!version) {
    return patch({ status: 'error', signInUrl: '', detail: '本机还没装好阿里云 CLI，正在后台准备；等它就绪后再点开始授权。' });
  }
  if (!versionAtLeast(version)) {
    return patch({ status: 'error', signInUrl: '', detail: `阿里云 CLI 版本 ${version} 太低，浏览器授权要 3.3.0 以上；重新准备一次或升级后再试。` });
  }

  killChild();
  patch({ status: 'starting', signInUrl: '', detail: '' });

  const region = setupRegion();
  const child = spawnFn(aliyunBin(), ['configure', '--mode', 'OAuth', '--profile', PROFILE], {
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  globalThis[CHILD_KEY] = child;

  let output = '';
  let urlSeen = false;
  let timer = null;
  const finish = (status, detail) => {
    if (timer) clearTimeout(timer);
    if (globalThis[CHILD_KEY] === child) globalThis[CHILD_KEY] = null;
    patch({ status, signInUrl: '', detail: sanitize(detail) });
  };

  timer = setTimeout(() => {
    const childNow = globalThis[CHILD_KEY];
    if (childNow === child && typeof childNow.kill === 'function') {
      try { childNow.kill(); } catch { /* 已经退出 */ }
    }
    finish('error', '等待浏览器授权超时（5 分钟），请点重新授权再试一次。');
  }, AUTH_TIMEOUT_MS);

  const collect = (chunk) => {
    output += String(chunk || '');
    if (!urlSeen) {
      const url = signInUrlFrom(output);
      if (url) {
        urlSeen = true;
        patch({ status: 'awaiting-auth', signInUrl: url, detail: '' });
        openFn(url, execFn);
      }
    }
  };
  if (child.stdout && typeof child.stdout.on === 'function') child.stdout.on('data', collect);
  if (child.stderr && typeof child.stderr.on === 'function') child.stderr.on('data', collect);
  child.on('error', (error) => finish('error', String(error?.message || error)));
  child.on('close', (code) => {
    if (code === 0) finish('done', '授权完成，凭证已交给阿里云 CLI 自动管理。');
    else finish('error', output || `授权进程退出码 ${code}`);
  });

  // 预喂：中国站 → 默认地域 → 中文。pipe 会缓冲，CLI 按提问顺序逐行取用。
  try { child.stdin.write(`0\n${region}\nzh\n`); } catch { /* 进程已退出，close 回调会给错误态 */ }
  void now;
  return oauthState();
}

function cancel() {
  killChild();
  return patch({ status: 'idle', signInUrl: '', detail: '' });
}

function registerAgentOAuthRoutes({ registerRoute, localOnly, sendJson, readJson }) {
  registerRoute({
    kind: 'exact',
    path: '/api/relay/agent/aliyun-oauth',
    auth: 'anonymous',
    handler: localOnly(['GET', 'POST'], async (req, res) => {
      if (req.method === 'GET') return sendJson(res, 200, { ok: true, state: oauthState() });
      const body = (await readJson(req)) || {};
      const action = body.action;
      if (action === 'cancel' || action === 'reset') {
        return sendJson(res, 200, { ok: true, state: cancel() });
      }
      if (action && action !== 'start') {
        return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '不认识的 action' } });
      }
      return sendJson(res, 200, { ok: true, state: await start() });
    }),
  });
}

export { registerAgentOAuthRoutes, oauthState, start, cancel, signInUrlFrom, sanitize, versionAtLeast, MIN_VERSION };
