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
 * 状态落盘，新代码接手时读得到上一代留下的进度。每代状态带 generation，
 * 旧进程的 stdout / close / 超时回调只认自己那一代，不覆盖新一轮的授权状态；
 * 进程活着时定时写心跳，DSH 重启后靠心跳新鲜度认出上一代是否还在跑，避免卡在 awaiting 死锁。
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import paths from '../shared/paths.js';
import { aliyunBin } from './aliyun-bin.js';

const PROFILE = 'opc-test';
const MIN_VERSION = [3, 5, 2]; // --no-browser 手动回调模式要 3.5.2+
const AUTH_TIMEOUT_MS = 5 * 60_000;
const SIGNIN_RE = /https:\/\/signin\.(?:aliyun|aliyuncs|alibabacloud)\.com\/oauth2\/v1\/auth\?[^\s"'<>]+/;
const CALLBACK_RE = /^http:\/\/127\.0\.0\.1:1234[5-9]\/cli\/callback\?[^\s"'<>]+$/;
const STATE_RE = /[?&]state=([^&\s"'<>]+)/;
const CHILD_KEY = '__dshAliyunOauthChild';
const HEARTBEAT_INTERVAL_MS = 5_000;
const HEARTBEAT_STALE_MS = 60_000;

function stateFile() { return path.join(paths.dshHome(), 'mobile-oauth-state.json'); }
function heartbeatFile() { return path.join(paths.dshHome(), 'mobile-oauth-heartbeat'); }
function fresh() { return { status: 'idle', signInUrl: '', detail: '', generation: 0, updatedAt: 0 }; }

/** 本次授权链接里的 state，提交回调 URL 时必须一致，防止把别的登录会话的 code 喂进来。 */
function signInState(signInUrl) {
  return String(signInUrl || '').match(STATE_RE)?.[1] || '';
}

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

/** 异步回调写状态前先核对代次：旧进程的迟到回调不覆盖新一轮授权。 */
function patchIfCurrent(gen, next) {
  if (oauthState().generation !== gen) return oauthState();
  return patch(next);
}

function touchHeartbeat() {
  try { fs.writeFileSync(heartbeatFile(), String(Date.now()), { mode: 0o600 }); } catch { /* 心跳写不进去不挡授权 */ }
}

/** 本进程有活子进程，或上一代的心跳还新鲜——都算「授权正在进行」，不该重启。 */
function runnerAlive() {
  const child = globalThis[CHILD_KEY];
  if (child && child.exitCode === null && child.signalCode === null) return true;
  try {
    const at = Number(fs.readFileSync(heartbeatFile(), 'utf8'));
    return Number.isFinite(at) && Date.now() - at < HEARTBEAT_STALE_MS;
  } catch { return false; }
}

function clearHeartbeat() {
  try { fs.rmSync(heartbeatFile(), { force: true }); } catch { /* 清不掉不影响 */ }
}

/**
 * GET 状态前先认领陈旧态：进程已没、心跳也过期，却还停在 starting/awaiting-auth，
 * 说明是 DSH 重启/换代留下的残留，没人会再收回调。转成 error 让页面出现「重新授权」，
 * 否则前端恢复出 awaiting-auth 就无限轮询、按钮又禁用，用户永久卡死。
 */
function staleIfNeeded() {
  const current = oauthState();
  if (current.status !== 'starting' && current.status !== 'awaiting-auth') return current;
  if (runnerAlive()) return current;
  return patch({ status: 'error', signInUrl: '', detail: '上次的授权进程已不在（可能重启过 DSH），请点重新授权再试一次。' });
}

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
async function start({ spawnFn = spawn, execFn = execFile, openFn = openInBrowser } = {}) {
  void openFn; // 手动回调模式：授权链接交页面展示，由用户在浏览器打开，本机 CLI 不再拉浏览器、也不监听回调端口。
  const current = oauthState();
  // 只有确认上一代进程还活着才幂等返回；DSH 重启后若状态停在 awaiting 但进程已没，
  // 这里必须继续往下重启，否则页面会永远停在「等待授权」却没人收回调。
  if ((current.status === 'starting' || current.status === 'awaiting-auth') && runnerAlive()) return current;

  const version = await cliVersion(execFn);
  if (!version) {
    return patch({ status: 'error', signInUrl: '', detail: '本机还没装好阿里云 CLI，正在后台准备；等它就绪后再点开始授权。' });
  }
  if (!versionAtLeast(version)) {
    return patch({ status: 'error', signInUrl: '', detail: `阿里云 CLI 版本 ${version} 太低，手动回调授权要 3.5.2 以上；重新准备一次或升级后再试。` });
  }

  killChild();
  clearHeartbeat();
  const gen = oauthState().generation + 1;
  patch({ status: 'starting', signInUrl: '', detail: '', generation: gen });

  // --no-browser（CLI 3.5.2+）：不弹浏览器、不监听本地回调端口（那些会被本机代理/虚拟网卡拦掉），
  // 改为把授权链接给用户，登录后把地址栏的回调 URL 贴回来，由 submitCallback 喂给 CLI 的 stdin。
  const child = spawnFn(aliyunBin(), ['configure', '--mode', 'OAuth', '--profile', PROFILE, '--no-browser'], {
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  globalThis[CHILD_KEY] = child;
  touchHeartbeat();
  const heartbeat = setInterval(touchHeartbeat, HEARTBEAT_INTERVAL_MS);

  let output = '';
  let urlSeen = false;
  let timer = null;
  const finish = (status, detail) => {
    // 本代闭包私有的 timer / interval 一律清掉，绝不因过期而留着空转。
    if (timer) clearTimeout(timer);
    clearInterval(heartbeat);
    // 下面这些是全局共享的：只有仍是当前代才动，旧进程迟到的 close 不能清掉新一代的心跳和句柄。
    if (oauthState().generation !== gen) return;
    clearHeartbeat();
    if (globalThis[CHILD_KEY] === child) globalThis[CHILD_KEY] = null;
    patch({ status, signInUrl: '', detail: sanitize(detail) });
  };

  timer = setTimeout(() => {
    if (oauthState().generation !== gen) return;
    if (globalThis[CHILD_KEY] === child && typeof child.kill === 'function') {
      try { child.kill(); } catch { /* 已经退出 */ }
    }
    finish('error', '等待浏览器授权超时（5 分钟），请点重新授权再试一次。');
  }, AUTH_TIMEOUT_MS);

  const collect = (chunk) => {
    output += String(chunk || '');
    if (!urlSeen && oauthState().generation === gen) {
      const url = signInUrlFrom(output);
      if (url) {
        urlSeen = true;
        patchIfCurrent(gen, { status: 'awaiting-auth', signInUrl: url, detail: '请在浏览器打开授权链接、登录并同意，然后把地址栏的完整链接复制回来贴进页面。' });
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

  // 只先喂站点（中国站）。地域/语言要等回调 URL 贴回来之后才轮到，提前喂会被当成回调 URL 吃掉。
  try { child.stdin.write('0\n'); } catch { /* 进程已退出，close 回调会给错误态 */ }
  return oauthState();
}

/**
 * 用户在浏览器登录后贴回的完整回调 URL。校验：仍是当前代、处于等待授权、格式是 CLI 约定的
 * 127.0.0.1:1234x/cli/callback、且 state 与本次授权链接一致；通过后才喂给 CLI stdin，
 * 随后补上地域与语言（这两项在回调之后才被 CLI 询问）。
 */
function submitCallback(rawUrl) {
  const current = oauthState();
  if (current.status !== 'awaiting-auth') {
    return { ok: false, error: { code: 'not-awaiting', message: '当前不在等待授权，先点开始授权。' } };
  }
  const url = String(rawUrl || '').trim();
  if (!CALLBACK_RE.test(url)) {
    return { ok: false, error: { code: 'bad-callback', message: '请粘贴浏览器地址栏里以 http://127.0.0.1:1234x/cli/callback 开头的完整链接。' } };
  }
  if (signInState(current.signInUrl) && signInState(url) !== signInState(current.signInUrl)) {
    return { ok: false, error: { code: 'state-mismatch', message: '这条回调链接不是本次授权的，请重新复制当前授权页的地址栏链接。' } };
  }
  const child = globalThis[CHILD_KEY];
  if (!child || !child.stdin || typeof child.stdin.write !== 'function') {
    return { ok: false, error: { code: 'no-process', message: '授权进程已退出，请点重新授权。' } };
  }
  const region = setupRegion();
  try {
    child.stdin.write(`${url}\n${region}\nzh\n`);
  } catch {
    return { ok: false, error: { code: 'write-failed', message: '没能提交给授权进程，请点重新授权再试一次。' } };
  }
  patch({ status: 'starting', detail: '已收到回调，正在完成授权…' });
  return { ok: true, state: oauthState() };
}

function cancel() {
  killChild();
  clearHeartbeat();
  // 递增代次，让刚被 kill 的进程迟到的 close/timeout 回调认出自己过期、不再写状态。
  return patch({ status: 'idle', signInUrl: '', detail: '', generation: oauthState().generation + 1 });
}

function registerAgentOAuthRoutes({ registerRoute, localOnly, sendJson, readJson }) {
  registerRoute({
    kind: 'exact',
    path: '/api/relay/agent/aliyun-oauth',
    auth: 'anonymous',
    handler: localOnly(['GET', 'POST'], async (req, res) => {
      if (req.method === 'GET') return sendJson(res, 200, { ok: true, state: staleIfNeeded() });
      const body = (await readJson(req)) || {};
      const action = body.action;
      if (action === 'cancel' || action === 'reset') {
        return sendJson(res, 200, { ok: true, state: cancel() });
      }
      if (action === 'callback') {
        const result = submitCallback(body.callbackUrl);
        return sendJson(res, result.ok ? 200 : 400, result);
      }
      if (action && action !== 'start') {
        return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '不认识的 action' } });
      }
      return sendJson(res, 200, { ok: true, state: await start() });
    }),
  });
}

export { registerAgentOAuthRoutes, oauthState, start, cancel, submitCallback, staleIfNeeded, signInUrlFrom, sanitize, versionAtLeast, MIN_VERSION };
