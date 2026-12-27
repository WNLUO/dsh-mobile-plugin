// 本次改动：一键搭建的 SSH 握手带 -o IdentitiesOnly=yes，不让 ssh-agent 里其他身份先耗尽服务端 MaxAuthTries。
// 本次改动：反馈 8087:23833 —— SSH 握手不再用 -n 关 stdin（Windows OpenSSH 7.7p1 带 -n 会跑完不退出），改成 execFile 返回后主动 end stdin。
// 本次改动：反馈 7237:21741 —— SSH 握手命令加 -n 关闭 stdin，避免 Windows OpenSSH 非交互执行挂住。
// 本次改动：反馈 7347:22093 —— 私钥路径从 setup.keyFile 解析，老状态回退默认路径，与部署侧三处一致。
// 本次改动：反馈 6618:19735 —— 生成设备 frpc 配置的 localPort 取插件实际绑定的局域网入口，不再写死 51887。
// 本次改动：反馈 5844 续 —— 每台新设备都按它的实际端口补一条安全组放行，不再依赖 securityGroupOpen 标记，也不再顺手开全端口。
// 2026-12-21：反馈 6113 —— 握手阶段连接被重置按本机出站被拦提示，不误报服务器已释放；重探仍只认超时。
// 2026-12-21：反馈 6115 —— 检测口只回备用端口的探测结果，不覆盖最后一次设备检测结论。
'use strict';

/**
 * 2026-12-17：「我的网络」页给其他设备生成 frpc 配置。
 *
 * 读本机已经落盘的服务器地址与 frp token，拼一份能直接放到另一台设备上的 frpc.toml；
 * 端口在已有端口之后顺延，写回 setup 状态方便页面继续管理。只给本机面板用（localOnly），
 * token 只出现在这一份配置文本里，不写日志、不进状态。
 * 2026-12-17：生成前先 SSH 登一下服务器确认它还是当初那台。裸 TCP 连不上数——本机代理
 * 会把任意地址的 connect 都接住，服务器退款释放后照样"连得上"，于是发了一份永远连不通的配置。
 * 2026-12-18：SSH 握手的 known_hosts 改用空设备，用户目录含单引号时 OpenSSH 不再解析失败。
 * 2026-12-18：反馈 4970/4973 —— Win32-OpenSSH 不认 none，空设备按平台取 NUL / /dev/null；失败分类不再拿命令行里的 ConnectTimeout 当超时。
 * 2026-12-18：探活失败分流：连接超时先提示本机出站 22 可能被拦（换网络/备用端口），认证与主机密钥失败仍归服务器侧。
 * 2026-12-18：ssh 先按 PATH、再按各平台固定目录定位，启动器拉起的宿主丢了 System32\OpenSSH 也能用；都找不到时给人话。
 * 2026-12-19：反馈 5553 —— 握手只探一次，瞬时连接超时就被判「连不上」、配置不生成还推一条异常；连接超时改为再等两三秒重探一次。
 */

const fs = require('node:fs');
const net = require('node:net');
const http = require('node:http');
const path = require('node:path');
const { execFile } = require('node:child_process');
const paths = require('../shared/paths.js');
const { aliyunBin } = require('./aliyun-bin.js');
const { sshBin, missingSshClient } = require('./ssh-bin.js');
const tokenFile = () => path.join(paths.dshHome(), 'mobile-deploy-frp', 'frp-token');
/** 私钥路径以 setup.keyFile 为准；老状态没记过时回退默认路径，兼容已部署实例。 */
const keyFile = () => readSetup().keyFile || path.join(paths.dshHome(), 'mobile-deploy-key.pem');
const setupFile = () => path.join(paths.dshHome(), 'mobile-setup-state.json');
const SERVER_PORT = 7000;
const LOCAL_PORT = 51887;
const PORT_MIN = 1024;
const PORT_MAX = 65535;
const RESERVED = new Set([22, 7000]);
const PROFILE = 'opc-test';
const SSH_USER = 'alpine';
const SSH_RETRY_DELAY = 2500;
const knownHostsFile = () => (process.platform === 'win32' ? 'NUL' : '/dev/null');

function readSetup() {
  try { return JSON.parse(fs.readFileSync(setupFile(), 'utf8')) || {}; } catch { return {}; }
}

function writeSetup(next) {
  const file = setupFile();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function nextPort(existing) {
  const used = new Set(existing.filter((port) => Number.isInteger(port)));
  // 从已有端口后一位起找；到 65535 顶端就回绕到 1024 继续，绝不会算出 65536 这种非法端口。
  let port = Math.max(...used, LOCAL_PORT) + 1;
  if (port > PORT_MAX) port = PORT_MIN;
  const start = port;
  while (used.has(port) || RESERVED.has(port)) {
    port += 1;
    if (port > PORT_MAX) port = PORT_MIN;
    if (port === start) throw new Error('没有可用的远程端口');
  }
  return port;
}

/** 插件实际绑定的局域网入口：sidecar 已监听就用实绑值，没监听或值不合法退回默认端口。 */
function localEntryPort(lanPortInUse) {
  const value = Number(lanPortInUse());
  return Number.isInteger(value) && value >= PORT_MIN && value <= PORT_MAX ? value : LOCAL_PORT;
}

function probeTcp(host, port, timeout = 6000) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const finish = (ok, detail = '') => { socket.destroy(); resolve({ ok, detail }); };
    socket.setTimeout(timeout);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false, '连接超时'));
    socket.once('error', (error) => finish(false, String(error?.message || error)));
  });
}

/** 用部署私钥做一次真实 SSH 握手，确认服务器还是当初那台，而不是被代理接住的假 TCP。 */
function sshLogin(host) {
  const bin = sshBin('ssh');
  if (!bin) return Promise.resolve({ ok: false, detail: missingSshClient('ssh').message });
  return new Promise((resolve) => {
    const child = execFile(bin, [
      '-i', keyFile(),
      '-o', 'StrictHostKeyChecking=no',
      '-o', `UserKnownHostsFile=${knownHostsFile()}`,
      '-o', 'ConnectTimeout=8',
      '-o', 'BatchMode=yes',
      '-o', 'IdentitiesOnly=yes',
      `${SSH_USER}@${host}`, 'id -un',
    ], { encoding: 'utf8', timeout: 12_000 }, (error, stdout, stderr) => {
      if (!error) {
        if (String(stdout || '').trim() === SSH_USER) return resolve({ ok: true });
        return resolve({ ok: false, detail: `登录返回的不是 ${SSH_USER}` });
      }
      // 先看 stderr：error.message 会带上整条 ssh 命令，里面的 ConnectTimeout=8 不是超时证据。
      const raw = String(stderr || '').trim() || String(error?.message || error || '');
      // 只认真正的超时信号：进程被 timeout 杀掉、ETIMEDOUT，或 ssh 自己报的明确文案。
      const timedOut = error?.killed === true || error?.code === 'ETIMEDOUT'
        || /\b(?:Connection|Operation) timed out\b/i.test(raw);
      const detail = timedOut ? 'SSH 连接超时'
        : /connection closed|closed by/i.test(raw) ? 'SSH 连接被服务器关闭'
        : `SSH 登录失败：${raw.slice(0, 120)}`;
      resolve({ ok: false, detail });
    });
    // 2026-12-27：反馈 8087:23833 —— 与部署侧一致：stdin 由这里关掉，参数不带 -n。
    if (child?.stdin) {
      child.stdin.on('error', () => {});
      try { child.stdin.end(); } catch { /* 进程已退出就算了 */ }
    }
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 只有连接超时算瞬时握手失败；认证失败、主机密钥问题重试也白等。 */
function isHandshakeTimeout(detail) {
  return /超时/.test(String(detail || ''));
}

/** 本机出站 SSH 被网络中断：kex 交换阶段连接会被重置，实例和隧道未必有问题。 */
function isLocalEgressBlocked(detail) {
  return /connection reset|kex_exchange_identification/i.test(String(detail || ''));
}

/** 端口能连上后再确认对面确实是 DSH：健康接口要回 ok。 */
function probeHealth(host, port, timeout = 8000) {
  return new Promise((resolve) => {
    const req = http.get({ host, port, path: '/api/mobile/v1/health', timeout }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        try {
          const data = JSON.parse(text);
          resolve({ ok: data?.ok === true, detail: data?.service || `HTTP ${res.statusCode}` });
        } catch {
          resolve({ ok: false, detail: `健康接口返回的不是 JSON（HTTP ${res.statusCode}）` });
        }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, detail: '健康检查超时' }); });
    req.on('error', (error) => resolve({ ok: false, detail: String(error?.message || error) }));
  });
}

/** 新端口必须在安全组放行；重复放行由阿里云报 Duplicate，按已放行处理。 */
function authorize(region, securityGroupId, range) {
  return new Promise((resolve) => {
    execFile(aliyunBin(), [
      'ecs', 'AuthorizeSecurityGroup',
      '--RegionId', region,
      '--SecurityGroupId', securityGroupId,
      '--IpProtocol', 'tcp',
      '--PortRange', range,
      '--SourceCidrIp', '0.0.0.0/0',
      '--profile', PROFILE,
    ], { encoding: 'utf8', timeout: 30_000 }, (error, _stdout, stderr) => {
      if (!error) return resolve({ ok: true });
      const detail = String(stderr || error.message || error).slice(0, 200);
      resolve({ ok: /Duplicate|already exists/i.test(detail), detail });
    });
  });
}

function configText(serverIp, token, port, localPort = LOCAL_PORT) {
  return [
    `serverAddr = "${serverIp}"`,
    `serverPort = ${SERVER_PORT}`,
    'auth.method = "token"',
    `auth.token = "${token}"`,
    '',
    '[[proxies]]',
    `name = "dsh-mobile-${port}"`,
    'type = "tcp"',
    'localIP = "127.0.0.1"',
    `localPort = ${localPort}`,
    `remotePort = ${port}`,
  ].join('\n');
}

function checkRouteHandler(readSetup) {
  return async (req, res, sendJson) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const port = Number(url.searchParams.get('port'));
    const setup = readSetup();
    const serverIp = typeof setup.serverIp === 'string' ? setup.serverIp.trim() : '';
    if (!serverIp) return sendJson(res, 200, { ok: false, error: { message: '网络还没配置好' } });
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return sendJson(res, 400, { ok: false, error: { message: '端口不合法' } });
    // 备用端口的探测结果照常回给调用方，但不许冲掉真正设备的检测结论。
    const ports = Array.isArray(setup.frpPorts) ? setup.frpPorts : [];
    const lastPort = setup.lastDeviceCheck && setup.lastDeviceCheck.port;
    const isDevicePort = ports.includes(port) || (Number.isInteger(lastPort) && lastPort === port);
    const tcp = await probeTcp(serverIp, port);
    if (!tcp.ok) {
      const detail = `端口 ${port} 连不上（${tcp.detail}）：那台设备的 frpc 可能没启动，或端口没放行。`;
      if (isDevicePort) {
        setup.lastDeviceCheck = { at: Date.now(), ok: false, detail, port };
        writeSetup(setup);
      }
      return sendJson(res, 200, { ok: true, reachable: false, detail });
    }
    const health = await probeHealth(serverIp, port);
    const detail = health.ok ? '隧道已通，那台设备已经接进来了。' : `端口能连上，但健康检查没通过：${health.detail}。`;
    if (isDevicePort) {
      setup.lastDeviceCheck = { at: Date.now(), ok: health.ok, detail, port };
      writeSetup(setup);
    }
    sendJson(res, 200, { ok: true, reachable: health.ok, detail });
  };
}

/** 设备接入的问题也记一笔给盯流程的 AI；没有会话时只落状态，不影响用户。 */
async function notifyDeviceIssue(text) {
  // 进对话前抹掉公网 IP / 订单号等：部署错误都过 sanitizeError，这条通知不能例外。
  // 页面上的 detail 保留 IP 方便本机排查，但复述进 AI 对话的这份必须脱敏。
  const safe = String(text || '')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '<IP>')
    .replace(/\b\d{12,}\b/g, '<订单号>')
    .slice(0, 600);
  const { notifyAI } = require('./setup-deploy.js');
  await notifyAI(safe, { manual: true });
}

function registerAgentFrpcRoutes({ registerRoute, localOnly, readJson, sendJson, sshLogin: ssh = sshLogin, authorize: authorizeFn = authorize, pause = sleep, lanPortInUse = () => LOCAL_PORT }) {
  registerRoute({
    kind: 'exact',
    path: '/api/relay/agent/setup-frpc',
    auth: 'anonymous',
    handler: localOnly(['GET', 'POST'], async (req, res) => {
      const setup = readSetup();
      const localPort = localEntryPort(lanPortInUse);
      const serverIp = typeof setup.serverIp === 'string' ? setup.serverIp.trim() : '';
      const token = (() => { try { return fs.readFileSync(tokenFile(), 'utf8').trim(); } catch { return ''; } })();
      if (!serverIp) return sendJson(res, 200, { ok: false, error: { message: '网络还没配置好，先走完一键搭建。' } });
      if (!token) return sendJson(res, 200, { ok: false, error: { message: '服务器上的 frps 还没装好，先跑完自动配置再回来。' } });

      const existing = Array.isArray(setup.frpPorts) ? setup.frpPorts.filter((port) => Number.isInteger(port)) : [];
      let port = nextPort(existing);

      let warning = '';
      if (req.method === 'POST') {
        // 生成前确认服务器还是当初那台：用私钥 SSH 握手，代理伪造不了。裸 TCP 会被本机代理
        // 接住假成功，服务器退款释放后照样"连得上"，曾据此发出永远连不通的配置。
        // SSH 登录成功才算数。连不上就别占端口，也别让人拿一份用不了的配置。
        let alive = await ssh(serverIp);
        // 现场反馈 5553：瞬时握手超时会被判成「连不上」，配置不生成、还推一条设备异常。
        // 只对连接超时再等两三秒重探一次；两次都失败才按下面的原逻辑报错。
        if (!alive.ok && isHandshakeTimeout(alive.detail)) {
          await pause(SSH_RETRY_DELAY);
          alive = await ssh(serverIp);
        }
        if (!alive.ok) {
          // 连接阶段超时或握手被重置：先怀疑本机出站 22 被拦，别让用户照着「服务器已释放」去重建服务器。
          const timedOut = isHandshakeTimeout(alive.detail);
          const localEgressBlocked = isLocalEgressBlocked(alive.detail);
          const detail = timedOut || localEgressBlocked
            ? `连不上服务器 ${serverIp}（${alive.detail}）。可能是本机网络拦了出站 22（公司网/校园网/运营商常见）：可换网络重试，或在这台主机的 SSH 配置里指定备用端口；换网络仍不通再查服务器是否已释放、SSH 是否在跑。`
            : `连不上服务器 ${serverIp}（${alive.detail}）。可能是服务器已释放、SSH 没在跑，或安全组/密钥被改过。`;
          setup.lastDeviceCheck = { at: Date.now(), ok: false, detail };
          writeSetup(setup);
          void notifyDeviceIssue(`设备接入：${detail}`);
          return sendJson(res, 200, { ok: false, code: 'server-unreachable', error: { message: detail } });
        }

        const body = (await readJson(req)) || {};
        const wanted = Number(body.port);
        if (Number.isInteger(wanted) && wanted >= PORT_MIN && wanted <= PORT_MAX && !RESERVED.has(wanted) && !existing.includes(wanted)) {
          port = wanted;
        }

        const region = typeof setup.region === 'string' && setup.region ? setup.region : 'cn-chengdu';
        const securityGroupId = typeof setup.securityGroupId === 'string' ? setup.securityGroupId.trim() : '';
        if (!securityGroupId) {
          warning = `找不到这台服务器的安全组，端口 ${port} 需要你手动在阿里云放行，另一台设备才能连进来。`;
        } else {
          // 每台设备都按自己的实际端口补一条；老服务器、新服务器一视同仁，重复放行按成功处理。
          const opened = await authorizeFn(region, securityGroupId, `${port}/${port}`);
          if (!opened.ok) warning = `端口 ${port} 自动放行失败：${opened.detail || '未知原因'}。到阿里云安全组手动放行，另一台设备才能连进来。`;
        }

        // 探活与放行都过了再落端口，失败不会在状态里留下一串没用的端口。
        setup.frpPorts = [...new Set([...existing, port])].sort((a, b) => a - b);
        setup.lastDeviceCheck = { at: Date.now(), ok: true, detail: `已为另一台设备生成端口 ${port}`, port };
        writeSetup(setup);
      }

      sendJson(res, 200, {
        ok: true,
        port,
        content: configText(serverIp, token, port, localPort),
        note: `另一台设备上的 DSH 面板要监听 ${localPort}。`,
        warning,
      });
    }),
  });

  registerRoute({
    kind: 'exact',
    path: '/api/relay/agent/setup-frpc-check',
    auth: 'anonymous',
    handler: localOnly('GET', (req, res) => checkRouteHandler(readSetup)(req, res, sendJson)),
  });
}

module.exports = { registerAgentFrpcRoutes };
