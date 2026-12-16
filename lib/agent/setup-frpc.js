'use strict';

/**
 * 2026-12-17：「我的网络」页给其他设备生成 frpc 配置。
 *
 * 读本机已经落盘的服务器地址与 frp token，拼一份能直接放到另一台设备上的 frpc.toml；
 * 端口在已有端口之后顺延，写回 setup 状态方便页面继续管理。只给本机面板用（localOnly），
 * token 只出现在这一份配置文本里，不写日志、不进状态。
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import paths from '../shared/paths.js';
import { aliyunBin } from './aliyun-bin.js';

const tokenFile = () => path.join(paths.dshHome(), 'mobile-deploy-frp', 'frp-token');
const setupFile = () => path.join(paths.dshHome(), 'mobile-setup-state.json');
const SERVER_PORT = 7000;
const LOCAL_PORT = 51887;
const PORT_MIN = 1024;
const PORT_MAX = 65535;
const RESERVED = new Set([22, 7000]);
const PROFILE = 'opc-test';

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
  let port = Math.max(...used, LOCAL_PORT) + 1;
  while (used.has(port) || RESERVED.has(port)) port += 1;
  return port;
}

/** 新端口必须在安全组放行，另一台设备才连得进来；建组时只放了 22/7000/51887。 */
function authorizePort(region, securityGroupId, port) {
  return new Promise((resolve) => {
    execFile(aliyunBin(), [
      'ecs', 'AuthorizeSecurityGroup',
      '--RegionId', region,
      '--SecurityGroupId', securityGroupId,
      '--IpProtocol', 'tcp',
      '--PortRange', `${port}/${port}`,
      '--SourceCidrIp', '0.0.0.0/0',
      '--profile', PROFILE,
    ], { encoding: 'utf8', timeout: 30_000 }, (error, _stdout, stderr) => {
      if (!error) return resolve({ ok: true });
      const detail = String(stderr || error.message || error).slice(0, 200);
      resolve({ ok: /Duplicate|already exists/i.test(detail), detail });
    });
  });
}

function configText(serverIp, token, port) {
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
    `localPort = ${LOCAL_PORT}`,
    `remotePort = ${port}`,
  ].join('\n');
}

function registerAgentFrpcRoutes({ registerRoute, localOnly, readJson, sendJson }) {
  registerRoute({
    kind: 'exact',
    path: '/api/relay/agent/setup-frpc',
    auth: 'anonymous',
    handler: localOnly(['GET', 'POST'], async (req, res) => {
      const setup = readSetup();
      const serverIp = typeof setup.serverIp === 'string' ? setup.serverIp.trim() : '';
      const token = (() => { try { return fs.readFileSync(tokenFile(), 'utf8').trim(); } catch { return ''; } })();
      if (!serverIp) return sendJson(res, 200, { ok: false, error: { message: '网络还没配置好，先走完一键搭建。' } });
      if (!token) return sendJson(res, 200, { ok: false, error: { message: '服务器上的 frps 还没装好，先跑完自动配置再回来。' } });

      const existing = Array.isArray(setup.frpPorts) ? setup.frpPorts.filter((port) => Number.isInteger(port)) : [];
      let port = 0;
      if (req.method === 'POST') {
        const body = (await readJson(req)) || {};
        const wanted = Number(body.port);
        if (Number.isInteger(wanted) && wanted >= PORT_MIN && wanted <= PORT_MAX && !RESERVED.has(wanted) && !existing.includes(wanted)) {
          port = wanted;
        } else {
          port = nextPort(existing);
        }
        setup.frpPorts = [...new Set([...existing, port])].sort((a, b) => a - b);
        writeSetup(setup);
      } else {
        port = nextPort(existing);
      }

      let warning = '';
      if (req.method === 'POST') {
        const region = typeof setup.region === 'string' && setup.region ? setup.region : 'cn-chengdu';
        const securityGroupId = typeof setup.securityGroupId === 'string' ? setup.securityGroupId.trim() : '';
        if (!securityGroupId) {
          warning = `找不到这台服务器的安全组，端口 ${port} 需要你手动在阿里云放行，另一台设备才能连进来。`;
        } else {
          const opened = await authorizePort(region, securityGroupId, port);
          if (!opened.ok) warning = `端口 ${port} 自动放行失败：${opened.detail || '未知原因'}。手动在安全组放行这个端口，另一台设备才能连进来。`;
        }
      }

      sendJson(res, 200, {
        ok: true,
        port,
        content: configText(serverIp, token, port),
        note: `另一台设备上的 DSH 面板要监听 ${LOCAL_PORT}。`,
        warning,
      });
    }),
  });
}

export { registerAgentFrpcRoutes };
