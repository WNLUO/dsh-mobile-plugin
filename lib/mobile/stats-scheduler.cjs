'use strict';

/**
 * 统计账本的宿主侧定时采集：每几分钟自己跑一轮。
 *
 * 以前只在打开统计页 / 下拉刷新 / 点清理时采集，水位差把「上次观测到现在」的整段用量记在**观测到
 * 它的那一天**。挪到宿主后归属误差从「几天」变成「几分钟」，也收掉「会话在下次采集前被删」的丢数窗口。
 *
 * 一轮只读真有变动的会话（按 `updatedAt` 跳过），空闲时连账本都不重写。预算 `PERIODIC_BUDGET_MS`
 * （25 秒）而非统计页 1.5 秒：没人等它，1.5 秒追不完几百条积压；它标 `periodic`，有请求就让位（见
 * `collectStats`）。定时器归这里，`test/assembly-layer.test.cjs` 钉着。
 */

const { collectStats, PERIODIC_BUDGET_MS, PERIODIC_INTERVAL_MS } = require('./stats-collect.cjs');

/** 启动后第一轮等一会儿：宿主刚起来时各服务还在就位，不抢那几十毫秒。 */
const FIRST_RUN_DELAY_MS = 30_000;

/**
 * 开始定期采集，返回停表函数（`ctx.effect` 的清理那一半）。
 *
 * 两条定时器都 `unref()`：它们是旁路，不该把进程留住等它们跑完。
 */
function start(ctx, hasClients = () => false) {
  const stopIsolation = require('./stats-collect.cjs').configureIsolation(ctx, hasClients);
  const run = () => {
    if (!hasClients()) return;
    void collectStats(ctx, { budgetMs: PERIODIC_BUDGET_MS, periodic: true }).catch(() => undefined);
  };
  const first = setTimeout(run, FIRST_RUN_DELAY_MS);
  const timer = setInterval(run, PERIODIC_INTERVAL_MS);
  first.unref?.();
  timer.unref?.();
  return () => {
    stopIsolation();
    clearTimeout(first);
    clearInterval(timer);
  };
}

module.exports = { start, FIRST_RUN_DELAY_MS, PERIODIC_INTERVAL_MS, PERIODIC_BUDGET_MS };
