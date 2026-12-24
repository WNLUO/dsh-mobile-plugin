'use strict';
// 2026-12-16：12 条管理口在宿主层声明 auth:anonymous，外部浏览器访问列表不再被登录网关挡成 401；本机中转转发拦截照旧。
// 2026-11-21：远程电脑管理不按来源拦截，与面板其它路由同一口径 —— 谁打开这台机器的面板都能用，
// 只拒绝经中转 / 局域网代理转发来的请求（那条链路是手机的能力面，见 `remoteRelayRequest`）。
// 容器 / 无头部署里没有「本机浏览器」，按回环或局域网判定都会让该页在那类部署下打不开。
// 电脑配对和加密升级由各自协议独立认证。
// 桌面壳入口带专属标记，本机代理据此只给壳会话启用桌面端排版。
// 2026-11-19：spawn 的异步失败（没有 pid 或收到 error）和 900ms 内闪退同等处理，回 shellOpened:false；
// 错误文案改读 controller 里那一份唯一定义，并给 bad-invite / bad-id / bad-mode 带上错误码。
// 2026-11-19：/mode 删掉静态档位白名单，存在性只由 controller.setMode → router.setMode 校验
// （静态那份冗余且先过期，会把新通道挡在门外）。
// 2026-12-11：壳没挺过宽限时按 stderr 尾部归类给原因码（权限 / WebView2 / 通用），
// 原始 stderr 含安装路径不外发；前端据此给可执行提示，不再一律「已用浏览器打开」。
// 2026-12-15：启动壳前先探测远端首页非空 HTML；起来后最多等 10 秒拿页面标题，
// 拿不到就关掉壳退回浏览器。两种失败各带原因码，前端按码给提示。
// 2026-12-25：/open 与 /open-shell 只接受宿主机本机回环 Host；外网浏览器经域名/反代访问时不建网关、
// 不下发本机回环死链，直接回 REMOTE_LOCAL_ONLY 让面板给可执行提示。
const { sendJson, readJsonBody } = require('../shared/http-util.js');
const { remoteRelayRequest } = require('../http/routing.js');
const { launchShell, spawnFailed } = require('./shell.cjs');
const { REMOTE_ERROR_TEXT, REMOTE_ERROR_FALLBACK } = require('./controller.cjs');
const PREFIX = '/api/relay/remote-computers';
// 壳拉起后先观察一小会儿：刚起来就退（缺运行库 / 无图形会话 / 闪退）就当没打开，让前端退回浏览器。
const SHELL_GRACE_MS = 900;
/** 壳崩溃原因只按关键词归类；原始 stderr 可能含安装路径，绝不进响应。 */
const SHELL_FAIL_PERMISSION = 'shell-permission';
const SHELL_FAIL_WEBVIEW = 'shell-webview';
const SHELL_FAIL_GENERIC = 'shell-generic';
const SHELL_FAIL_NO_PAGE = 'shell-no-page';
const SHELL_FAIL_NO_TITLE = 'shell-no-title';
// 壳起来后再给页面这么久出标题；超时就当白屏，关掉壳回退浏览器。
const TITLE_WAIT_MS = 10 * 1000;
const TITLE_POLL_MS = 400;
function shellFailReason(stderrTail) {
  const text = typeof stderrTail === 'string' ? stderrTail : '';
  if (/ACCESS_DENIED|os error 5|拒绝访问/i.test(text)) return SHELL_FAIL_PERMISSION;
  if (/WebView2|0x800700AA|resource/i.test(text)) return SHELL_FAIL_WEBVIEW;
  return SHELL_FAIL_GENERIC;
}
function shellSurvived(child, waitMs = SHELL_GRACE_MS) {
  // 测试里 launch 可能只给个占位值（不响应事件）：没法判死活，按起来处理，保持原契约。
  if (!child || typeof child.once !== 'function') return Promise.resolve(true);
  // 进程没拿到 pid 或已收到 error：可执行文件根本没跑起来，和闪退一样当没打开。
  if (child.exitCode !== null && child.exitCode !== undefined) return Promise.resolve(false);
  if (spawnFailed(child)) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (alive) => { if (settled) return; settled = true; clearTimeout(timer); child.removeListener?.('exit', onExit); child.removeListener?.('error', onError); resolve(alive); };
    const onExit = () => finish(false);
    const onError = () => finish(false);
    const timer = setTimeout(() => finish(true), waitMs);
    timer.unref?.();
    child.once('exit', onExit);
    child.once('error', onError);
  });
}
/** 只认宿主机本机回环请求：本机面板的 Host 是 127.0.0.1 / localhost，公网域名或反代 Host 一律不是。 */
function isLocalHost(req) {
  const host = typeof req.headers.host === 'string' ? req.headers.host : '';
  try {
    const hostname = new URL(`http://${host}`).hostname;
    return hostname === '127.0.0.1' || hostname === 'localhost';
  } catch {
    return false;
  }
}
const METHODS = { '': 'GET', '/invite': 'POST', '/add': 'POST', '/open': 'POST', '/open-shell': 'POST',
  '/renew': 'POST', '/stop': 'POST', '/remove': 'POST', '/mode': 'POST', '/probe': 'POST', '/diagnose': 'POST', '/revoke': 'POST' };
function createRemoteRoutes({ controller, host, credentials, instanceId, now = Date.now, launch = launchShell,
  titleWaitMs = TITLE_WAIT_MS, titlePollMs = TITLE_POLL_MS, sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms)) }) {
  function authorizedComputers() {
    return credentials.listRemoteComputers(instanceId);
  }
  function handler(suffix) {
    return async (req, res) => {
      res.setHeader('cache-control', 'no-store');
      if (remoteRelayRequest(req)) return sendJson(res, 403, {
        ok: false, error: { code: 'local_only', message: '不接受经中转或局域网代理转发的请求' },
      });
      if (req.method !== METHODS[suffix]) return sendJson(res, 405, {
        ok: false, error: { code: 'method-not-allowed', message: '请求方法不支持' },
      });
      if ((suffix === '/open' || suffix === '/open-shell') && !isLocalHost(req)) {
        return sendJson(res, 403, { ok: false, error: {
          code: 'REMOTE_LOCAL_ONLY', message: REMOTE_ERROR_TEXT.REMOTE_LOCAL_ONLY,
        } });
      }
      try {
        if (!suffix) return sendJson(res, 200, { ok: true, devices: await controller.list(),
          authorizedComputers: authorizedComputers(), serverNow: now() });
        if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
          return sendJson(res, 415, { ok: false, error: { code: 'json-required', message: '请使用 JSON 请求' } });
        }
        const body = await readJsonBody(req, 32 * 1024);
        if (!body || typeof body !== 'object' || Array.isArray(body)) return sendJson(res, 400, {
          ok: false, error: { code: 'bad-request', message: '请求内容不合法' },
        });
        if (suffix === '/invite') return sendJson(res, 200, { ok: true, ...await host.mintInvite() });
        if (suffix === '/add') {
          if (typeof body.invite !== 'string' || body.invite.length > 24 * 1024) throw Object.assign(new Error('bad-invite'), { code: 'bad-invite' });
          return sendJson(res, 200, { ok: true, device: await controller.add(body.invite) });
        }
        if (suffix === '/revoke') {
          if (typeof body.deviceId !== 'string' || !authorizedComputers().some(row => row.deviceId === body.deviceId)) {
            return sendJson(res, 404, { ok: false, error: { code: 'not-found', message: '电脑授权不存在' } });
          }
          const revoked = credentials.revokeDevice(instanceId, body.deviceId);
          host.revoke(body.deviceId);
          return sendJson(res, 200, { ok: true, revoked });
        }
        if (typeof body.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(body.id)) throw Object.assign(new Error('bad-id'), { code: 'bad-id' });
        if (suffix === '/open') return sendJson(res, 200, { ok: true, ...await controller.open(body.id) });
        if (suffix === '/open-shell') {
          const result = await controller.open(body.id);
          const devices = await controller.list();
          const deviceName = devices.find(row => row.id === body.id)?.name || '';
          // 壳入口带专属标记，本机代理据此只给壳会话启用桌面端排版。
          const shellUrl = new URL(result.url);
          shellUrl.searchParams.set('shell', '1');
          // 起壳前先看远端首页能不能给出非空网页：连这一关都过不了，起一个必然白屏的窗口没有意义。
          // 探测复用已建好的网关连接，不碰一次性入口票，壳仍拿得到同一个入口。
          let probed = null;
          try { probed = await controller.probePage(body.id); } catch { /* 探测失败按「没有页面」处理 */ }
          if (!probed || !probed.ok) {
            return sendJson(res, 200, { ok: true, ...result, shellOpened: false, shellFailReason: SHELL_FAIL_NO_PAGE });
          }
          // 记下这次拉起的桌面进程：它一退出就当窗口关掉，面板据此回到未打开。
          const child = launch({ url: shellUrl.href, deviceName });
          // 壳没挺过起手那一小会儿就说明本机起不来它（缺运行库、无图形会话或直接闪退）：
          // 回 shellOpened:false，让前端退回浏览器打开，而不是让用户点了像什么都没发生。
          if (!await shellSurvived(child)) {
            // 按壳 stderr 尾部给原因码，前端按它给可执行指引；原文不外发。
            return sendJson(res, 200, { ok: true, ...result, shellOpened: false,
              shellFailReason: shellFailReason(child?.shellStderrTail) });
          }
          // 进程活着不等于页面加载出来了：远端 / 一直拿不到标题就是白屏，关掉壳退回浏览器。
          // 启动前那次探测已经带出标题就直接算成功；否则在限时内隔一会再探，拿到即止。
          const deadline = Date.now() + titleWaitMs;
          let title = probed.title;
          while (!title && Date.now() < deadline) {
            await sleep(Math.min(titlePollMs, Math.max(0, deadline - Date.now())));
            if (Date.now() >= deadline) break;
            try {
              const next = await controller.probePage(body.id);
              if (next && next.ok) title = next.title;
            } catch { /* 这一轮没拿到，下一轮再试 */ }
          }
          if (!title) {
            try { child?.kill?.(); } catch { /* 进程已经退了 */ }
            return sendJson(res, 200, { ok: true, ...result, shellOpened: false, shellFailReason: SHELL_FAIL_NO_TITLE });
          }
          controller.watchWindow(body.id, child);
          return sendJson(res, 200, { ok: true, ...result, shellOpened: true });
        }
        if (suffix === '/renew') return sendJson(res, 200, { ok: true, ...await controller.renew(body.id) });
        if (suffix === '/stop') await controller.stop(body.id);
        if (suffix === '/remove') await controller.remove(body.id);
        if (suffix === '/mode') {
          if (typeof body.mode !== 'string') throw Object.assign(new Error('bad-mode'), { code: 'bad-mode' });
          await controller.setMode(body.id, body.mode);
        }
        if (suffix === '/probe') await controller.probe(body.id);
        if (suffix === '/diagnose') return sendJson(res, 200, { ok: true, routes: await controller.diagnose(body.id) });
        return sendJson(res, 200, { ok: true });
      } catch (error) {
        const code = typeof error?.code === 'string' ? error.code : 'remote-operation-failed';
        const status = /REVOKED|AUTH/.test(code) ? 401 : /EXPIRED|expired/i.test(code) ? 410 : 400;
        return sendJson(res, status, { ok: false, error: { code,
          message: REMOTE_ERROR_TEXT[code] || REMOTE_ERROR_FALLBACK } });
      }
    };
  }
  return { register(registerRoute) {
    for (const suffix of Object.keys(METHODS)) registerRoute({ kind: 'exact', path: PREFIX + suffix, auth: 'anonymous', handler: handler(suffix) });
  }, handler, authorizedComputers };
}
module.exports = { createRemoteRoutes, PREFIX, METHODS };
