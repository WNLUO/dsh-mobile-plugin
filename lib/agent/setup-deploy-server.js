'use strict';

/**
 * 2026-12-15：一键搭建第八步的服务器侧确定性操作。
 *
 * 只做固定三件事：SSH 上去装 frps、生成 token 并写回本机插件、从外网复核健康接口。
 * 命令和路径全写死在模块里，网页只触发步骤，不传命令、不传密钥；私钥和 token 只落本机。
 * 失败时抛带上下文的错误，由主执行器写成状态，交给盯流程的 AI 接手。
 * 2026-12-15：控制面探测兼容只听局域网的宿主，只试回环与本机网卡地址；写回沿用探到的地址。
 * 2026-12-15：setup 状态与 frp 工作目录里那几个文件先写同目录临时文件再改名，避免写坏。
 */

import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import paths from '../shared/paths.js';

const { dshHome } = paths;
const SSH_USER = 'alpine';
const FRP_VERSION = '0.72.0';
const FRP_URL = `https://github.com/fatedier/frp/releases/download/v${FRP_VERSION}/frp_${FRP_VERSION}_linux_amd64.tar.gz`;
const FRP_DIR = '/tmp/dsh-frp';
const FRP_CONTROL_PORT = 7000;
const TUNNEL_PORT = 51887;
const SSH_TIMEOUT = 30_000;
const HEALTH_TIMEOUT = 8_000;

function setupFile() { return path.join(dshHome(), 'mobile-setup-state.json'); }
function keyFile() { return path.join(dshHome(), 'mobile-deploy-key.pem'); }
function workDir() { return path.join(dshHome(), 'mobile-deploy-frp'); }
function tokenFile() { return path.join(workDir(), 'frp-token'); }
function knownHostsFile() { return path.join(dshHome(), 'mobile-deploy-known_hosts'); }

function readSetup() {
  try { return JSON.parse(fs.readFileSync(setupFile(), 'utf8')) || {}; } catch { return {}; }
}

/** 同目录临时文件 + rename：token、配置、状态文件都不会留下写了一半的内容。 */
function atomicWrite(file, content, mode = 0o600) {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.tmp`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.writeFileSync(tmp, content, { mode });
    try { fs.chmodSync(tmp, mode); } catch { /* Windows 上权限位有限，忽略 */ }
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* 临时文件清不掉不影响主流程 */ }
    throw error;
  }
}
function writeSetup(next) {
  atomicWrite(setupFile(), `${JSON.stringify(next, null, 2)}\n`);
}

function exec(bin, args, timeout = SSH_TIMEOUT) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { encoding: 'utf8', timeout, maxBuffer: 2 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) return reject(new Error(String(stderr || error.message || error).trim().slice(0, 600)));
      resolve(stdout.trim());
    });
  });
}

/** 控制面只可能在本地：回环 + 当前网卡 IPv4，不试任意远程主机。 */
function localProbeHosts() {
  const hosts = ['127.0.0.1'];
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses || []) {
      if (address.family === 'IPv4' && !address.internal && !hosts.includes(address.address)) hosts.push(address.address);
    }
  }
  return hosts;
}

/** 本机控制面端点：先按常见端口探，再按 lsof / netstat 的监听端口补候选；只试本机地址。 */
async function controlEndpoint() {
  const candidates = new Set([58782, 3080, 52772]);
  const opts = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] };
  try {
    const raw = execFileSync('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], opts);
    for (const line of String(raw || '').split('\n')) {
      const match = /:(\d+) \(LISTEN\)$/.exec(line.trim());
      if (match && Number(match[1]) > 1024) candidates.add(Number(match[1]));
    }
  } catch { /* 没有 lsof 就换 netstat */ }
  if (candidates.size === 3) {
    try {
      const raw = execFileSync('netstat', ['-ano', '-p', 'TCP'], opts);
      for (const line of String(raw || '').split('\n')) {
        const match = /^TCP\S*\s+\S+:(\d+)\s+\S+\s+LISTENING\b/i.exec(line.trim());
        if (match && Number(match[1]) > 1024) candidates.add(Number(match[1]));
      }
    } catch { /* 两种都没有就只试默认那几个 */ }
  }
  for (const host of localProbeHosts()) {
    for (const port of candidates) {
      try {
        const res = await fetch(`http://${host}:${port}/api/relay/status`, { signal: AbortSignal.timeout(1200) });
        if (res.ok && (await res.json())?.localPort) return { host, port };
      } catch { /* 换下一个 */ }
    }
  }
  throw new Error('找不到宿主控制面端口');
}

function sshArgs(ip, command) {
  return ['-i', keyFile(), '-o', 'StrictHostKeyChecking=no',
    '-o', `UserKnownHostsFile=${knownHostsFile()}`, '-o', 'ConnectTimeout=15',
    '-o', 'BatchMode=yes', `${SSH_USER}@${ip}`, command];
}

function ssh(ip, command) { return exec('ssh', sshArgs(ip, command)); }

function scp(ip, files) {
  const args = ['-i', keyFile(), '-o', 'StrictHostKeyChecking=no',
    '-o', `UserKnownHostsFile=${knownHostsFile()}`, '-o', 'ConnectTimeout=15',
    '-o', 'BatchMode=yes', ...files, `${SSH_USER}@${ip}:${FRP_DIR}/`];
  return exec('scp', args, 60_000);
}

function tcpOpen(host, port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    const done = (value) => { socket.destroy(); resolve(value); };
    socket.setTimeout(5000);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

async function sleep(ms) { await new Promise((resolve) => setTimeout(resolve, ms)); }

function token() {
  try {
    const saved = fs.readFileSync(tokenFile(), 'utf8').trim();
    if (/^[0-9a-f]{48}$/.test(saved)) return saved;
  } catch { /* 第一次安装 */ }
  const generated = crypto.randomBytes(24).toString('hex');
  atomicWrite(tokenFile(), `${generated}\n`);
  return generated;
}

async function prepareFiles() {
  const dir = workDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const binary = path.join(dir, 'frps');
  if (!fs.existsSync(binary)) {
    const archive = path.join(dir, 'frp.tar.gz');
    await exec('curl', ['-fsSL', '--max-time', '300', '-o', archive, FRP_URL], 5 * 60_000);
    await exec('tar', ['-xzf', archive, '-C', dir, `frp_${FRP_VERSION}_linux_amd64/frps`]);
    fs.copyFileSync(path.join(dir, `frp_${FRP_VERSION}_linux_amd64`, 'frps'), binary);
    fs.chmodSync(binary, 0o755);
    fs.rmSync(archive, { force: true });
    fs.rmSync(path.join(dir, `frp_${FRP_VERSION}_linux_amd64`), { recursive: true, force: true });
  }
  const secret = token();
  atomicWrite(path.join(dir, 'frps.toml'), [
    `bindPort = ${FRP_CONTROL_PORT}`,
    'auth.method = "token"',
    `auth.token = "${secret}"`,
    '',
  ].join('\n'));
  atomicWrite(path.join(dir, 'frps.init'), [
    '#!/sbin/openrc-run',
    'name="frps"',
    'command="/usr/local/bin/frps"',
    `command_args="-c /etc/frp/frps.toml"`,
    'command_background="yes"',
    'pidfile="/run/frps.pid"',
    'depend() { need net; }',
    '',
  ].join('\n'), 0o755);
  atomicWrite(path.join(dir, 'install.sh'), [
    '#!/bin/sh',
    'set -eu',
    'doas -n mkdir -p /etc/frp',
    `doas -n cp ${FRP_DIR}/frps /usr/local/bin/frps`,
    'doas -n chmod 755 /usr/local/bin/frps',
    `doas -n cp ${FRP_DIR}/frps.toml /etc/frp/frps.toml`,
    'doas -n chmod 600 /etc/frp/frps.toml',
    `doas -n cp ${FRP_DIR}/frps.init /etc/init.d/frps`,
    'doas -n chmod 755 /etc/init.d/frps',
    'doas -n rc-update add frps default',
    'if [ -f /run/frps.pid ]; then doas -n kill "$(doas -n cat /run/frps.pid)" 2>/dev/null || true; fi',
    'doas -n rc-service frps zap 2>/dev/null || true',
    'doas -n rc-service frps start',
    'doas -n rc-service frps status',
    '/usr/local/bin/frps --version',
    '',
  ].join('\n'), 0o755);
  return secret;
}

async function stepFrps() {
  const current = readSetup();
  const ip = current.serverIp;
  if (!ip) throw new Error('没有服务器公网 IP，先完成绑定公网 IP 那一步');
  const secret = await prepareFiles();
  const dir = workDir();
  const who = await ssh(ip, 'id -un');
  if (who !== SSH_USER) throw new Error(`SSH 登录用户不是 ${SSH_USER}：${who}`);
  await ssh(ip, `mkdir -p ${FRP_DIR}`);
  await scp(ip, ['frps', 'frps.toml', 'frps.init', 'install.sh'].map((name) => path.join(dir, name)));
  const output = await ssh(ip, `doas -n sh ${FRP_DIR}/install.sh`);
  if (!output.includes(FRP_VERSION)) throw new Error(`frps 版本核验失败：${output.slice(-300)}`);
  if (!await tcpOpen(ip, FRP_CONTROL_PORT)) throw new Error('frps 已启动，但公网 7000 端口连不通，检查安全组');
  current.frpVersion = FRP_VERSION;
  current.frpTokenAt = Date.now();
  writeSetup(current);
  return secret;
}

function frpcConfig(ip, secret) {
  return [
    `serverAddr = "${ip}"`,
    `serverPort = ${FRP_CONTROL_PORT}`,
    'auth.method = "token"',
    `auth.token = "${secret}"`,
    '',
    '[[proxies]]',
    'name = "dsh-mobile"',
    'type = "tcp"',
    'localIP = "127.0.0.1"',
    `localPort = ${TUNNEL_PORT}`,
    `remotePort = ${TUNNEL_PORT}`,
    '',
  ].join('\n');
}

async function waitHealth(ip) {
  const url = `http://${ip}:${TUNNEL_PORT}/api/mobile/v1/health`;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(HEALTH_TIMEOUT), redirect: 'manual' });
      const body = await res.json();
      if (res.ok && body?.ok && body?.service === 'dsh-mobile-plugin') return body;
    } catch { /* 隧道还没通 */ }
    await sleep(2000);
  }
  throw new Error('外网健康接口没有返回 dsh-mobile-plugin，frpc 或隧道还没接通');
}

async function stepWriteback() {
  const current = readSetup();
  const ip = current.serverIp;
  if (!ip) throw new Error('没有服务器公网 IP，先完成绑定公网 IP 那一步');
  let secret;
  try { secret = fs.readFileSync(tokenFile(), 'utf8').trim(); } catch { /* 没装 frps */ }
  if (!/^[0-9a-f]{48}$/.test(secret || '')) throw new Error('没有 frps token，先完成安装 frps 那一步');
  const dir = workDir();
  const frpc = path.join(dir, 'frpc.toml');
  atomicWrite(frpc, frpcConfig(ip, secret));
  const { host, port } = await controlEndpoint();
  const config = fs.readFileSync(frpc, 'utf8');
  const replyRes = await fetch(`http://${host}:${port}/api/relay/agent/frp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ config }),
    signal: AbortSignal.timeout(60_000),
  });
  const reply = await replyRes.json();
  if (!replyRes.ok || reply?.ok === false) {
    throw new Error(`写回插件失败（HTTP ${replyRes.status}）：${JSON.stringify(reply || {}).slice(0, 300)}`);
  }
  const statusRes = await fetch(`http://${host}:${port}/api/relay/status`, { signal: AbortSignal.timeout(10_000) });
  const currentFrp = (await statusRes.json())?.frp || {};
  const remote = currentFrp.remoteAddress || '';
  if (currentFrp.running !== true || remote !== `${ip}:${TUNNEL_PORT}`) {
    throw new Error(`frpc 没接上 ${ip}:${TUNNEL_PORT}：${JSON.stringify(currentFrp).slice(0, 300)}`);
  }
  const health = await waitHealth(ip);
  current.frpRunning = true;
  current.frpRemoteAddress = remote;
  current.healthCheckedAt = Date.now();
  current.apiVersion = health.apiVersion || '';
  writeSetup(current);
  return { remote, health };
}

export { stepFrps, stepWriteback, controlEndpoint, localProbeHosts };
