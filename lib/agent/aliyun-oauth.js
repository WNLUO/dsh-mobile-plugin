// 本次改动：无浏览器模式随授权状态落盘——热重载后仍在等回调的 CLI 继续走 stdin，不会误去 fetch 本机回调口。
// 本次改动：反馈 7502 —— setupRegion 只认字符串地域，未选地域回落默认 cn-chengdu，不把 undefined 喂进 CLI 写坏 profile。
// 本次改动：反馈 6127 —— 桌面 agent 路由的 start 接受 noBrowser，本机回环回调端口绑不上时可切 --no-browser 走贴回回调。
// 2026-12-21：反馈 5720:17253 —— 授权超时的人话不再被随后 CLI 进程 close 的原始输出覆盖（同一代次只认先落地的一次）。
// 本次改动：反馈 9229 —— CLI 门槛抬到 3.7.0（过低版本不认 --profile 等参数），拒绝文案由 MIN_VERSION 派生。
'use strict';

/**
 * 2026-12-17：一键搭建第 4 步用阿里云主账号浏览器授权，替代建 RAM 子账号 + 抄 AccessKey。
 *
 * 本机拉起官方 CLI 的交互式 OAuth 配置，从它的输出里抓授权链接写到本机状态给网页；
 * 用户在浏览器登录同意后，CLI 自己拿到临时凭证并自动续期，网页只轮询状态，不碰 token。
 * 页面只传 action（start / cancel / reset），不传 profile、地域以外的任何命令或参数；
 * 地域只从搭建状态里读。状态文件只存链接和进度，不存令牌、密钥或回调里的 code。
 * 宿主层匿名 + localOnly，和同机 agent 的其它口同一档。
 *
 * 关键：CLI 的 OAuth 是交互式的，stdin 必须**按它的提示逐阶段喂**（站点→地域→语言），
 * 一次性把三行塞进 pipe 会让 CLI 消费错位、卡在等回调（实测）。默认浏览器模式由 CLI
 * 自己弹浏览器、自己完成令牌交换，用户只需登录点同意，不用复制回调链接。
 *
 * 换代会让模块作用域换一份，在跑的子进程句柄放 globalThis，重载后仍能取消；
 * 状态落盘，新代码接手时读得到上一代留下的进度。每代状态带 generation，
 * 旧进程的 stdout / close / 超时回调只认自己那一代，不覆盖新一轮的授权状态；
 * 进程活着时定时写心跳，DSH 重启后靠心跳新鲜度认出上一代是否还在跑，避免卡在 awaiting 死锁。
 * 2026-12-18：错误串脱敏后保留尾部 300 字——真正的报错常在 CLI 输出的末尾，不能被开头日志挤掉。
 * 2026-12-19：版本探测把超时被 kill 与命令真失败分开：Windows 冷启动会超过探测上限，不能误判没装 CLI。
 * 2026-12-19：路由只把语法错误的 JSON 挡成 400；空体、合法 {} 仍按原续跑语义走 start。
 * 2026-12-19：反馈 5537 —— 没有图形浏览器的宿主补「把回调地址贴回来」：只接受本机回环 12345 端口，
 *   由宿主自己请求一次把回调转交给 CLI，授权码不进状态、不进日志。
 * 2026-12-21：反馈 6127 —— Windows 系统排除段让 12345-12349 全绑不上时，CLI 在启动阶段就退出；
 *   桌面路由把 noBrowser 透传给 start，让面板能自动改走无浏览器模式、由用户贴回回调地址。
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const paths = require('../shared/paths.js');
const { readRawBody } = require('../shared/http-util.js');
const { aliyunBin } = require('./aliyun-bin.js');
const PROFILE = 'opc-test';
const MIN_VERSION = [3, 7, 0];
const AUTH_TIMEOUT_MS = 5 * 60_000;
const VERSION_PROBE_TIMEOUT_MS = 12_000;
const VERSION_PROBE_ATTEMPTS = 2;
const SIGNIN_RE = /https:\/\/signin\.(?:aliyun|aliyuncs|alibabacloud)\.com\/oauth2\/v1\/auth\?[^\s"'<>]+/;
const CHILD_KEY = '__dshAliyunOauthChild';
/** 当前这一代授权是不是「不打开电脑浏览器」：手机把回调贴回来时直接喂给 CLI 的 stdin。 */
let noBrowserMode = false;
const HEARTBEAT_INTERVAL_MS = 5_000;
const HEARTBEAT_STALE_MS = 60_000;
const ACTION_BODY_MAX_BYTES = 256 * 1024;
const BAD_JSON_RESPONSE = { ok: false, error: { code: 'bad-request', message: '请求体不是合法 JSON' } };
// 浏览器授权回调固定在本机这个端口；只允许把地址回帖到它，避免变成任意地址的请求工具。
const CALLBACK_PORT = '12345';
const CALLBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const CALLBACK_URL_MAX = 4096;
const CALLBACK_WAIT_MS = 8_000;

function stateFile() { return path.join(paths.dshHome(), 'mobile-oauth-state.json'); }
function heartbeatFile() { return path.join(paths.dshHome(), 'mobile-oauth-heartbeat'); }
function fresh() { return { status: 'idle', signInUrl: '', detail: '', generation: 0, updatedAt: 0, logs: [] }; }

function oauthState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    const state = { ...fresh(), ...(parsed && typeof parsed === 'object' ? parsed : {}) };
    state.logs = Array.isArray(state.logs) ? state.logs.slice(-100) : [];
    return state;
  } catch { return fresh(); }
}

function writeState(next) {
  const file = stateFile();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function patch(next, line) {
  const current = oauthState();
  const merged = { ...current, ...next, updatedAt: Date.now() };
  if (line) merged.logs = [...(current.logs || []), `${new Date().toISOString()} ${line}`].slice(-100);
  writeState(merged);
  return oauthState();
}

/** 只追加一行终端日志；带代次时旧进程的迟到输出不写进新一轮。 */
function appendLog(line, gen) {
  const current = oauthState();
  if (gen !== undefined && current.generation !== gen) return current;
  return patch({ logs: [...(current.logs || []), `${new Date().toISOString()} ${line}`].slice(-100) });
}

/** 异步回调写状态前先核对代次：旧进程的迟到回调不覆盖新一轮授权。 */
function patchIfCurrent(gen, next, line) {
  if (oauthState().generation !== gen) return oauthState();
  return patch(next, line);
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
  return patch(
    { status: 'error', signInUrl: '', detail: '上次的授权进程已不在（可能重启过 DSH），请点重新授权再试一次。' },
    '上次的授权进程已不在，请点重新授权再试一次',
  );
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
  return s.trim().slice(-300); // 取尾部：保住末尾真正的报错，长度上限仍是 300 字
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

/** execFile 的 timeout 会杀掉子进程：killed / ETIMEDOUT 是超时证据，跟命令自己报的错分开。 */
function isExecTimeout(error) {
  return error?.killed === true || error?.code === 'ETIMEDOUT';
}

/**
 * 读 CLI 版本：冷启动慢时 execFile 会超时 kill 子进程，但文件其实在。
 * 超时只重试一次；仍读不到就交回「稍后再试」，不把冷启动误判成没装。
 */
function cliVersion(execFn) {
  return new Promise((resolve) => {
    const attempt = (left) => {
      execFn(aliyunBin(), ['version'], { timeout: VERSION_PROBE_TIMEOUT_MS, encoding: 'utf8' }, (error, stdout, stderr) => {
        if (!error) {
          return resolve({ version: String(stdout || stderr || '').match(/\d+\.\d+\.\d+/)?.[0] || '', timedOut: false });
        }
        if (isExecTimeout(error) && left > 1) return attempt(left - 1);
        resolve({ version: '', timedOut: isExecTimeout(error) });
      });
    };
    attempt(VERSION_PROBE_ATTEMPTS);
  });
}

function killChild() {
  const child = globalThis[CHILD_KEY];
  globalThis[CHILD_KEY] = null;
  noBrowserMode = false;
  if (child && typeof child.kill === 'function') {
    try { child.kill(); } catch { /* 进程已经退出 */ }
  }
}

function setupRegion() {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(paths.dshHome(), 'mobile-setup-state.json'), 'utf8'));
    const region = parsed && parsed.region;
    return typeof region === 'string' && /^[a-z0-9-]{2,40}$/.test(region) ? region : 'cn-chengdu';
  } catch { return 'cn-chengdu'; }
}

/**
 * 启动授权。返回的是当前状态，不在这里等用户授权完：spawn 后事件回调负责推进状态，
 * 页面轮询 GET 拿进度。already awaiting 时不重启，避免重复弹浏览器 / 多次下单式竞态。
 */
async function start({ spawnFn = spawn, execFn = execFile, noBrowser = false, timeoutMs = AUTH_TIMEOUT_MS } = {}) {
  const current = oauthState();
  // 只有确认上一代进程还活着才幂等返回；DSH 重启后若状态停在 awaiting 但进程已没，
  // 这里必须继续往下重启，否则页面会永远停在「等待授权」却没人收回调。
  if ((current.status === 'starting' || current.status === 'awaiting-auth') && runnerAlive()) return current;

  const { version, timedOut } = await cliVersion(execFn);
  if (timedOut) {
    return patch(
      { status: 'idle', signInUrl: '', detail: '本机阿里云 CLI 启动较慢，暂时读不到版本；等它就绪后再点开始授权。' },
      '阿里云 CLI 版本探测超时，暂不判未安装',
    );
  }
  if (!version) {
    return patch(
      { status: 'error', signInUrl: '', detail: '本机还没装好阿里云 CLI，正在后台准备；等它就绪后再点开始授权。' },
      '本机还没装好阿里云 CLI，等后台准备完成后再点开始授权',
    );
  }
  if (!versionAtLeast(version)) {
    const minText = MIN_VERSION.join('.');
    return patch(
      { status: 'error', signInUrl: '', detail: `阿里云 CLI 版本 ${version} 太低，浏览器授权要 ${minText} 以上；重新准备一次或升级后再试。` },
      `阿里云 CLI 版本 ${version} 太低，浏览器授权要 ${minText} 以上`,
    );
  }

  killChild();
  clearHeartbeat();
  const gen = oauthState().generation + 1;
  patch({
    status: 'starting', signInUrl: '', detail: '', generation: gen, noBrowser: noBrowser === true,
  }, `$ aliyun configure --mode OAuth --profile ${PROFILE}`);
  appendLog('正在启动本机阿里云 CLI', gen);

  const region = setupRegion();
  const args = ['configure', '--mode', 'OAuth', '--profile', PROFILE];
  if (noBrowser) args.push('--no-browser');
  const child = spawnFn(aliyunBin(), args, {
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  globalThis[CHILD_KEY] = child;
  noBrowserMode = noBrowser;
  touchHeartbeat();
  const heartbeat = setInterval(touchHeartbeat, HEARTBEAT_INTERVAL_MS);

  let output = '';
  let urlSeen = false;
  let fedSite = false;
  let fedRegion = false;
  let fedLang = false;
  let timer = null;
  // 超时分支先 kill 再落地人话，被 kill 的进程随后才触发 close；同一代次只认先到的一次，
  // 否则后到的原始 CLI 输出会把超时提示覆盖成截断的英文报错。
  let settled = false;
  const finish = (status, detail) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    clearInterval(heartbeat);
    if (globalThis[CHILD_KEY] === child) globalThis[CHILD_KEY] = null;
    clearHeartbeat();
    const clean = sanitize(detail);
    patchIfCurrent(
      gen,
      { status, signInUrl: '', detail: clean },
      status === 'done' ? '授权完成，凭证已交给阿里云 CLI 自动管理' : `授权失败：${clean}`,
    );
  };

  timer = setTimeout(() => {
    if (oauthState().generation !== gen) return;
    if (globalThis[CHILD_KEY] === child && typeof child.kill === 'function') {
      try { child.kill(); } catch { /* 已经退出 */ }
    }
    finish('error', '等待浏览器授权超时（5 分钟），请点重新授权再试一次。');
  }, timeoutMs);

  const feed = (text) => { try { child.stdin.write(text); } catch { /* 进程已退出 */ } };
  const collect = (chunk) => {
    output += String(chunk || '');
    if (!fedSite && /OAuth Site Type/i.test(output)) { fedSite = true; feed('0\n'); }
    if (!urlSeen && oauthState().generation === gen) {
      const url = signInUrlFrom(output);
      if (url) {
        urlSeen = true;
        patchIfCurrent(
          gen,
          { status: 'awaiting-auth', signInUrl: url, detail: '' },
          noBrowserMode ? '已获取授权链接，等待手机打开' : '已获取授权链接，正在打开浏览器',
        );
        // 浏览器模式由 CLI 自己打开一次；--no-browser 模式只在手机侧打开，电脑上不弹页。
      }
    }
    // stdin 必须按 CLI 的提问逐阶段喂：一次性塞三行会让它消费错位、卡在等回调（实测）。
    if (urlSeen && !fedRegion && /Default Region Id/i.test(output)) { fedRegion = true; feed(`${region}\n`); }
    if (urlSeen && !fedLang && /Default Language/i.test(output)) { fedLang = true; feed('zh\n'); }
  };
  if (child.stdout && typeof child.stdout.on === 'function') child.stdout.on('data', collect);
  if (child.stderr && typeof child.stderr.on === 'function') child.stderr.on('data', collect);
  child.on('error', (error) => finish('error', String(error?.message || error)));
  child.on('close', (code) => {
    if (code === 0) finish('done', '授权完成，凭证已交给阿里云 CLI 自动管理。');
    else finish('error', output || `授权进程退出码 ${code}`);
  });
  return oauthState();
}

/** 只认本机回环 + 授权回调端口的 http 地址；其它地址一律不收，也不带账号密码。 */
function callbackTarget(raw) {
  const text = String(raw || '').trim();
  if (!text || text.length > CALLBACK_URL_MAX) return null;
  // 这条地址要么拿去请求本机回调口，要么原样喂给 CLI 的 stdin，带换行就等于多送一行输入。
  if (/[\r\n]/.test(text)) return null;
  let url;
  try { url = new URL(text); } catch { return null; }
  if (url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;
  if (url.port !== CALLBACK_PORT) return null;
  if (!CALLBACK_HOSTS.has(url.hostname)) return null;
  // CLI 只监听 IPv4 回环：localhost / [::1] 在有些系统先解析到 IPv6，统一改写成 127.0.0.1 再去请求。
  const host = (url.hostname === 'localhost' || url.hostname === '[::1]') ? '127.0.0.1' : url.hostname;
  return `http://${host}:${CALLBACK_PORT}${url.pathname}${url.search}`;
}

/**
 * 没有浏览器的机器上，用户在别的设备完成授权后把地址栏那条回调地址贴回来。
 * 只在「正在等授权」时接收：本机请求一次这条地址，把回调交给 CLI，然后等状态自己推进。
 * 地址里的 code 只是转交，不进状态、不进日志。
 */
async function submitCallback(rawUrl, {
  fetchFn = fetch, waitMs = CALLBACK_WAIT_MS, sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const current = staleIfNeeded();
  if (current.status !== 'starting' && current.status !== 'awaiting-auth') {
    return { ok: false, message: '当前没有在等授权，先点「开始授权」再来贴回调地址', state: current };
  }
  const target = callbackTarget(rawUrl);
  if (!target) {
    return { ok: false, message: '只接受本机授权回调地址（http://127.0.0.1:12345/…），请粘贴浏览器地址栏的完整链接', state: current };
  }
  if (noBrowserMode || oauthState().noBrowser === true) {
    // --no-browser 模式 CLI 不监听回调口，改正等用户把回调地址贴进 stdin；这里直接喂进去。
    const child = globalThis[CHILD_KEY];
    if (!child || !child.stdin || child.stdin.destroyed || child.stdin.writable === false) {
      return { ok: false, message: '本机授权进程已不在，重新点一次授权再来', state: oauthState() };
    }
    try {
      child.stdin.write(`${target}\n`);
    } catch {
      return { ok: false, message: '没能把回调地址交给本机授权进程，重新点一次授权再来', state: oauthState() };
    }
    appendLog('已把回调地址交给本机 CLI');
  } else {
    let response;
    try {
      response = await fetchFn(target, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(5_000) });
    } catch {
      return { ok: false, message: '没能连上本机授权服务；确认授权流程还在进行，然后重新粘贴一次地址', state: oauthState() };
    }
    // 回调页很小；读掉响应体，别把连接挂着。
    try { await response.text(); } catch { /* 读不到正文不影响结果判断 */ }
    if (!response.ok && !(response.status >= 300 && response.status < 400)) {
      return { ok: false, message: `本机授权服务返回了 HTTP ${response.status}；确认粘贴的地址完整（要带上 code 和 state 参数）`, state: oauthState() };
    }
    appendLog('已把回调地址交给本机授权服务');
  }
  // CLI 收到回调后会自己换令牌并退出，状态由 close 回调推进；这里等一小会儿把最新状态交回页面。
  let state = oauthState();
  const deadline = Date.now() + Math.max(0, Number(waitMs) || 0);
  while (Date.now() < deadline && ['starting', 'awaiting-auth'].includes(state.status)) {
    await sleepFn(250);
    state = oauthState();
  }
  return { ok: true, state };
}

function cancel() {
  killChild();
  clearHeartbeat();
  // 递增代次，让刚被 kill 的进程迟到的 close/timeout 回调认出自己过期、不再写状态。
  return patch({ status: 'idle', signInUrl: '', detail: '', generation: oauthState().generation + 1, logs: [] });
}

/** 只拦请求体语法错误；空体、合法 {} 仍交给原有 start / action 分支。 */
async function readActionBody(req) {
  // 协议 v2 守卫已把明文解成对象，流早读空了，直接沿用，不再碰流。
  if (req && req.body !== undefined && req.body !== null && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return { ok: true, body: req.body };
  }
  let raw;
  if (req && req.rawBody !== undefined && req.rawBody !== null) {
    raw = Buffer.isBuffer(req.rawBody) ? req.rawBody : Buffer.from(String(req.rawBody));
  } else {
    raw = await readRawBody(req, ACTION_BODY_MAX_BYTES);
  }
  if (raw === null) return { ok: false, response: BAD_JSON_RESPONSE };
  const text = raw.toString('utf8').trim();
  if (!text) return { ok: true, body: {} };
  try {
    return { ok: true, body: JSON.parse(text) || {} };
  } catch {
    return { ok: false, response: BAD_JSON_RESPONSE };
  }
}

function registerAgentOAuthRoutes({ registerRoute, localOnly, sendJson, readJson }) {
  registerRoute({
    kind: 'exact',
    path: '/api/relay/agent/aliyun-oauth',
    auth: 'anonymous',
    handler: localOnly(['GET', 'POST'], async (req, res) => {
      if (req.method === 'GET') return sendJson(res, 200, { ok: true, state: staleIfNeeded() });
      const parsed = await readActionBody(req);
      if (!parsed.ok) return sendJson(res, 400, parsed.response);
      const body = parsed.body;
      const action = body.action;
      if (action === 'cancel' || action === 'reset') {
        return sendJson(res, 200, { ok: true, state: cancel() });
      }
      if (action === 'callback') {
        const result = await submitCallback(body.callbackUrl || body.url);
        if (!result.ok) {
          return sendJson(res, 400, { ok: false, error: { code: 'bad-callback', message: result.message }, state: result.state });
        }
        return sendJson(res, 200, { ok: true, state: result.state });
      }
      if (action && action !== 'start') {
        return sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: '不认识的 action' } });
      }
      return sendJson(res, 200, { ok: true, state: await start({ noBrowser: body.noBrowser === true }) });
    }),
  });
}

module.exports = { registerAgentOAuthRoutes, oauthState, start, cancel, staleIfNeeded, signInUrlFrom, sanitize, versionAtLeast, callbackTarget, submitCallback, MIN_VERSION };
