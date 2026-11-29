// 2026-11-29：把回环判据的落盘、开机恢复与自动体检接到装配层交进来的依赖上。
// 这里只做接线：形状/新鲜度在 ingress-verdict-store，探测时机在 loopback-auto。
'use strict';

const verdictStore = require('./ingress-verdict-store.cjs');
const { createAutoLoopbackProbe } = require('./loopback-auto.cjs');

/**
 * 组装一份「判据记账 + 自动体检」。
 *
 * - 开机先用落盘判据回填 ingress-guard：新鲜才信，陈旧/缺失当没证据。
 * - note 是所有判据入口（自检、面板回环探针、自动体检）共用的记账：记进 guard，
 *   结论（状态或原因）变了才写回 relay.json；at 每次探测都会刷新，不跟着反复写盘。
 * - 探测与复查时机的调度全交给 loopback-auto，apply 由控制面的同一份 applier 注入，
 *   保证「记判据 → 算信号 → 判据变了让线路重报」只走一条路。
 */
function createLoopbackAutoWiring({ state, core, guard, status, warn, probe, apply,
  intervalMs, setTimer, clearTimer }) {
  verdictStore.restore(state, guard.noteLoopback, Date.now());

  const note = verdict => {
    guard.noteLoopback(verdict);
    const snap = guard.snapshot();
    const saved = state.loopbackVerdict || {};
    if (saved.state !== snap.state || saved.reason !== snap.reason) {
      Object.assign(state, verdictStore.patchOf(snap));
      core.saveState(state);
    }
    return snap;
  };

  const auto = createAutoLoopbackProbe({ probe, apply, status, warn, intervalMs, setTimer, clearTimer });
  return { note, start: auto.start, stop: auto.stop, onLan: auto.onLan };
}

module.exports = { createLoopbackAutoWiring };
