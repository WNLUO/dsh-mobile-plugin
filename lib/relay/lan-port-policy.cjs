// 2026-11-29：只有显式固定端口才锁原端口；端口被占即换号，不再看发现能力或穿透/手填地址。
'use strict';
// 只有用户自己勾了「固定端口」才锁原入口；端口被占就换一个可用的，谁也不拦。
// 换号后由自带隧道各自跟随落点（见装配层 syncNetwork）。

function lanPortLockReason(state) {
  return state.lanPortFixed === true ? 'fixed' : '';
}

function createLanPortPolicy({ state, saveState }) {
  let adjusted = false;
  let changedAt = 0;
  let recoveredAt = 0;
  return {
    port: () => state.lanPort,
    resolve: () => Promise.resolve(state.lanPort),
    adjusted: () => adjusted,
    apply(lan) {
      if (lan?.state !== 'listening' || !Number.isInteger(lan.port) || lan.port < 1024 || lan.port > 65535) return;
      if (lan.port === state.lanPort) return;
      if (lan.requestedPort !== state.lanPort) return;
      saveState({ ...state, lanPort: lan.port });
      state.lanPort = lan.port;
      adjusted = true;
      changedAt = Date.now();
      recoveredAt = 0;
    },
    noteAuthorized(req, channel) {
      if (channel !== 'lan' || !changedAt) return;
      const host = String(req?.headers?.host || '');
      if (Number(host.match(/:(\d+)$/)?.[1]) === state.lanPort) recoveredAt = Date.now();
    },
    recovery: () => ({ changedAt, recoveredAt, state: !changedAt ? 'unchanged' : recoveredAt ? 'verified' : 'awaiting-device' }),
  };
}

module.exports = { lanPortLockReason, createLanPortPolicy };
