// 只读探测系统级（systemd）托管的 Cloudflare 命名隧道。
// 只做只读观测：不 spawn/kill cloudflared、不读 token、不写 relay.json。
// 仅在 Linux 且存在 /run/systemd/system 时生效，其他平台返回 supported:false。
'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs');

const DEFAULT_UNIT = 'cloudflared-mobile';
const REFRESH_MS = 4000;
const TIMEOUT_MS = 1500;

function parseShow(stdout) {
  const out = {};
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i <= 0) continue;
    out[line.slice(0, i)] = line.slice(i + 1);
  }
  return out;
}

function systemdAvailable() {
  return process.platform === 'linux' && fs.existsSync('/run/systemd/system');
}

/**
 * 创建一个外部托管隧道的只读探测器。
 * snapshot() 同步返回最近一次探测缓存（status() 同步调用，不能等 Promise）。
 * @param {{ unit?: string, intervalMs?: number, execFile?: Function, supported?: boolean }} [options]
 *   supported 只给测试注入；生产按平台与 /run/systemd/system 判断。
 */
function createExternalProbe(options = {}) {
  const unit = typeof options.unit === 'string' && options.unit.trim() ? options.unit.trim() : DEFAULT_UNIT;
  const intervalMs = Number(options.intervalMs) > 0 ? Number(options.intervalMs) : REFRESH_MS;
  const execImpl = typeof options.execFile === 'function' ? options.execFile : execFile;
  const supported = typeof options.supported === 'boolean' ? options.supported : systemdAvailable();
  let snapshot = {
    supported,
    unit,
    active: false,
    state: 'unknown',
    subState: '',
    pid: null,
    since: null,
    cachedAt: 0,
    error: null,
  };
  let timer = null;
  let inflight = null;

  function refresh() {
    if (!snapshot.supported) return Promise.resolve(snapshot);
    if (inflight) return inflight;
    inflight = new Promise((resolve) => {
      const done = () => { inflight = null; };
      execImpl(
        'systemctl',
        ['show', unit, '-p', 'LoadState,ActiveState,SubState,MainPID,ActiveEnterTimestamp,ExecMainStartTimestamp', '--timestamp=unix'],
        { timeout: TIMEOUT_MS, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 64 * 1024 },
        (err, stdout) => {
          done();
          const at = Date.now();
          if (err) {
            const timedOut = err.killed === true || err.signal === 'SIGKILL';
            snapshot = {
              ...snapshot,
              active: false,
              state: 'unknown',
              subState: '',
              pid: null,
              since: null,
              cachedAt: at,
              error: timedOut ? 'timeout' : (err.code === 'ENOENT' ? 'no-command' : 'probe-failed'),
            };
            resolve(snapshot);
            return;
          }
          const f = parseShow(stdout);
          const load = f.LoadState || '';
          const state = load === 'not-found' ? 'unit-missing' : (f.ActiveState || 'unknown');
          const pidNum = Number(f.MainPID);
          const since = f.ActiveEnterTimestamp || f.ExecMainStartTimestamp || '';
          snapshot = {
            supported: true,
            unit,
            active: load === 'loaded' && state === 'active',
            state,
            subState: f.SubState || '',
            pid: Number.isFinite(pidNum) && pidNum > 0 ? pidNum : null,
            since: since && since !== '@0' ? since : null,
            cachedAt: at,
            error: null,
          };
          resolve(snapshot);
        },
      );
    });
    return inflight;
  }

  function start() {
    if (!snapshot.supported || timer) return;
    void refresh();
    timer = setInterval(() => { void refresh(); }, intervalMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { start, stop, refresh, snapshot: () => ({ ...snapshot }), unit };
}

module.exports = { createExternalProbe, parseShow, DEFAULT_UNIT };
