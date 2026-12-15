// 2026-12-15：同机 agent 用的本机网络配置助手：只打本机控制面的匿名+localOnly 新入口，不读登录 Cookie、不执行任意命令。
// 2026-12-15：端口探测补 Windows netstat 分支，不依赖 Unix 的 lsof。
'use strict';

/**
 * 用法（在装了本插件的那台机器上跑）：
 *   node scripts/agent-network.mjs frp-import ./frpc.toml [--port 58782]
 *   cat frpc.toml | node scripts/agent-network.mjs frp-import --stdin
 *   node scripts/agent-network.mjs frp-config
 *   node scripts/agent-network.mjs status
 *   node scripts/agent-network.mjs network '{"relayUrl":"https://relay.example.com","manualTcpUrl":"example.com:7000"}'
 *
 * 走的是控制面给 agent 的三条匿名入口：宿主层免登录、本机守卫 localOnly 仍在。
 * 只收网络字段；注册密钥 / 配对策略 / 端口这些面板字段这里一概不碰。
 */

import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const EXEC_OPTIONS = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] };

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const next = argv[i + 1];
      flags[arg.slice(2)] = next && !next.startsWith('--') ? argv[++i] : true;
    } else positional.push(arg);
  }
  return { flags, positional };
}

export function listenPorts(run = execFileSync) {
  const ports = new Set();
  try {
    const raw = run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], EXEC_OPTIONS);
    for (const line of String(raw || '').split('\n')) {
      const match = /:(\d+) \(LISTEN\)$/.exec(line.trim());
      if (match && Number(match[1]) > 1024) ports.add(Number(match[1]));
    }
  } catch { /* 没有 lsof 就换 netstat */ }
  if (!ports.size) {
    try {
      const raw = run('netstat', ['-ano', '-p', 'TCP'], EXEC_OPTIONS);
      for (const line of String(raw || '').split('\n')) {
        const match = /^TCP\S*\s+\S+:(\d+)\s+\S+\s+LISTENING\b/i.exec(line.trim());
        if (match && Number(match[1]) > 1024) ports.add(Number(match[1]));
      }
    } catch { /* 两种都没有就只试默认那几个 */ }
  }
  return ports;
}

export async function findPort(explicit, run = execFileSync) {
  if (explicit && /^\d+$/.test(String(explicit))) return Number(explicit);
  const candidates = new Set([58782, 3080, 52772, ...listenPorts(run)]);
  for (const port of candidates) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/relay/status`, { signal: AbortSignal.timeout(1200) });
      if (!res.ok) continue;
      const body = await res.json();
      if (body && body.localPort) return port;
    } catch { /* 连不上就换下一个 */ }
  }
  throw new Error('找不到宿主控制面端口，用 --port <端口> 指定');
}

async function request(port, path, method, body) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const raw = await res.text();
  let payload;
  try { payload = JSON.parse(raw); } catch { payload = raw; }
  if (!res.ok || (payload && typeof payload === 'object' && payload.ok === false)) {
    const detail = payload && payload.error ? payload.error.message || payload.error.code : raw;
    throw new Error(`${path} 失败（HTTP ${res.status}）：${detail || '没有正文'}`);
  }
  return payload;
}

function print(value) {
  process.stdout.write(`${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}\n`);
}

async function main() {
  const { flags, positional } = parseArgs(process.argv.slice(2));
  const [command, arg] = positional;
  if (!command || flags.help) {
    process.stdout.write(`本机网络配置（agent 用，无需浏览器）：
  frp-import <frpc.toml|--stdin>   导入 frpc TOML/JSON，落盘并拉起/重启 frpc，打印运行状态
  frp-config                       读回当前已保存的 frpc 配置
  status                           打印 /api/relay/status 里的 frp 状态
  network '<json>'                 只写网络字段（中继地址 / 手填直连地址）
通用参数：--port <宿主控制面端口>（缺省自动探测）\n`);
    return;
  }
  const port = await findPort(flags.port);
  if (command === 'frp-import') {
    if (!arg && !flags.stdin) throw new Error('frp-import 要给配置文件路径，或用 --stdin 从标准输入读');
    const config = flags.stdin ? fs.readFileSync(0, 'utf8') : fs.readFileSync(arg, 'utf8');
    const accepted = await request(port, '/api/relay/agent/frp', 'POST', { config });
    const status = await request(port, '/api/relay/status', 'GET');
    print({ accepted, frp: status.frp });
    return;
  }
  if (command === 'frp-config') {
    const body = await request(port, '/api/relay/agent/frp/config', 'GET');
    print(String(body.config || ''));
    return;
  }
  if (command === 'status') {
    const status = await request(port, '/api/relay/status', 'GET');
    print(status.frp);
    return;
  }
  if (command === 'network') {
    if (!arg) throw new Error('network 要给一段 JSON，或指向 JSON 文件的路径');
    let raw = arg;
    try { fs.statSync(arg); raw = fs.readFileSync(arg, 'utf8'); } catch { /* 参数本身就是 JSON */ }
    const body = JSON.parse(raw);
    print(await request(port, '/api/relay/agent/network', 'POST', body));
    return;
  }
  throw new Error(`未知命令：${command}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`✖ ${error && error.message ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
