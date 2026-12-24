'use strict';

/**
 * Codex CLI 原生 app-server 的技能目录 → 手机「+」指令条目。
 *
 * Codex 0.178.0 的 app-server 走自己的 v2 JSON-RPC（不是 ACP 的 available_commands/update）：
 * 没有 command/list，唯一的目录方法是 skills/list，返回 $CODEX_HOME/skills（含 .system）、
 * 工作区 .codex/skills 里已启用的技能。这里按它自己的 wire 形状取一次，压成手机菜单认的
 * { name, description }，不自己编造命令清单；取不到就安静回空表。
 *
 * 端口与 core 的 codex-desktop 适配器共用同一个落点（$DSH_DESKTOP_HOME/codex-app-server.json，
 * 缺省 ~/.dsh-desktop），只读，不碰配对凭据、不改服务配置。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WebSocket } = require('ws');

const CONNECT_TIMEOUT_MS = 1500;
const CACHE_TTL_MS = 60 * 1000;
const DESCRIPTION_MAX = 400;

/** @type {{ items: object[], at: number } | null} */
let cached = null;

function portFileOf(env = process.env) {
  return path.join(env.DSH_DESKTOP_HOME || path.join(os.homedir(), '.dsh-desktop'), 'codex-app-server.json');
}

function readPort(portFile = portFileOf()) {
  try {
    const port = Number(JSON.parse(fs.readFileSync(portFile, 'utf8'))?.port);
    return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 0;
  } catch {
    return 0;
  }
}

/** skills/list 的 { data: [{ skills: [...] }] } → 去重后的命令描述符。 */
function normalizeCodexSkills(response) {
  const data = Array.isArray(response && response.data) ? response.data : [];
  const items = [];
  const seen = new Set();
  for (const entry of data) {
    const skills = Array.isArray(entry && entry.skills) ? entry.skills : [];
    for (const skill of skills) {
      if (!skill || skill.enabled === false) continue;
      const name = typeof skill.name === 'string' ? skill.name.trim() : '';
      if (!name || seen.has(name)) continue;
      const raw = typeof skill.description === 'string' ? skill.description
        : typeof skill.shortDescription === 'string' ? skill.shortDescription
          : typeof skill.interface?.shortDescription === 'string' ? skill.interface.shortDescription : '';
      const clean = raw.replace(/\s+/g, ' ').trim();
      const description = clean.length > DESCRIPTION_MAX ? `${clean.slice(0, DESCRIPTION_MAX)}…` : clean;
      seen.add(name);
      items.push({ name, description });
    }
  }
  return items;
}

/**
 * 拨本机 Codex app-server 问一次 skills/list。
 *
 * initialize 后发 `initialized` 通知再发 skills/list，和 core 的 codex-desktop 适配器同一套握手。
 * 任何连接 / 协议失败都回空表 —— 目录取不到不该让「+」菜单报错。
 */
function fetchCodexSkills(options = {}) {
  const { WebSocketImpl = WebSocket, timeoutMs = CONNECT_TIMEOUT_MS } = options;
  const target = options.port || readPort();
  if (!target) return Promise.resolve([]);
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let sock = null;
    const done = (items) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (sock) { try { sock.close(); } catch { /* 已断开 */ } }
      resolve(items);
    };
    try {
      sock = new WebSocketImpl(`ws://127.0.0.1:${target}`);
    } catch {
      return done([]);
    }
    timer = setTimeout(() => done([]), timeoutMs);
    timer.unref?.();
    let id = 0;
    sock.on('open', () => {
      sock.send(JSON.stringify({
        id: ++id,
        method: 'initialize',
        params: {
          protocolVersion: 2,
          clientInfo: { name: 'dsh-mobile-plugin', version: '1' },
          capabilities: { experimentalApi: true },
        },
      }));
    });
    sock.on('message', (buf) => {
      let msg;
      try { msg = JSON.parse(String(buf)); } catch { return; }
      if (msg.id === 1 && msg.result) {
        sock.send(JSON.stringify({ method: 'initialized', params: {} }));
        sock.send(JSON.stringify({ id: ++id, method: 'skills/list', params: {} }));
      } else if (msg.id === 2) {
        done(msg.error ? [] : normalizeCodexSkills(msg.result));
      }
    });
    sock.on('error', () => done([]));
    sock.on('close', () => done([]));
  });
}

/** 带一分钟缓存的 Codex 技能目录；测试可注入 port / WebSocketImpl。 */
async function codexCommands(options = {}) {
  if (!options.port && !options.force && cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return cached.items;
  }
  const items = await fetchCodexSkills(options);
  if (!options.port && !options.force && items.length > 0) cached = { items, at: Date.now() };
  return items;
}

function forgetCodexCommands() {
  cached = null;
}

module.exports = {
  codexCommands,
  fetchCodexSkills,
  normalizeCodexSkills,
  readPort,
  portFileOf,
  forgetCodexCommands,
  CACHE_TTL_MS,
};
