/**
 * 自动更新的「先问一声」编排（shell/auto-updater）。
 *
 * 从稳定外壳 `lib/index.js` 里搬出来：外壳要保持薄（只装载、不长业务），而这一块是货真价实的
 * 业务编排 —— 从业务上回答「这一步该不该装」。
 *
 * 职责只有一件：自动更新每拍做一次「查新版 → 问状态机（有人连着就先停、10 分钟兜底）→ 该装
 * 才装」。定时器不在这里，仍在 index.js（它得进 ctx.effect、unref、能随卸载清掉）；这里只给
 * 一拍 `tick()`，index.js 到点调它。
 *
 * 定时器每 2 分钟响一次，但远端清单不是每拍都问：查一次更新要依次请求 npm 与多个备用源，
 * 每 2 分钟问一轮等于每台在线宿主每天打这些域名 720 次。查到的结果（含失败）在
 * AUTO_CHECK_INTERVAL_MS 内复用，状态机仍每拍评估，手动查更新不走这里、不受节流影响。
 *
 * 判断「有没有人在用」由外部喂 `activeMuxConnections()`（外壳持着 mux 服务，知道现在有几条
 * 手机长连接）。号数拿不到一律当 0：那台机器也没人在用，照旧直接更。
 */

/** 自动更新后台查清单的间隔：清单不是实时数据，30 分钟足够发现新版，也不至于整天轮询。 */
export const AUTO_CHECK_INTERVAL_MS = 30 * 60 * 1000;

export function createAutoUpdater({ consent, check, applyUpdate, log = () => {}, runningVersion = () => null, activeMuxConnections = () => 0, now = () => Date.now(), checkIntervalMs = AUTO_CHECK_INTERVAL_MS }) {
  /** 上一次查询结束的时刻；null = 还没有可复用的结果（首次或刚装完）。 */
  let checkedAt = null;
  let lastResult = null;
  const appActive = () => {
    try {
      return Number(activeMuxConnections()) > 0;
    } catch {
      return false;
    }
  };

  /**
   * 自动更新的一拍：查到有没有新版，再按「有没有手机连着 / 有没有推迟」决定装还是先停。
   *
   * 有人连着就停住等确认（最多 10 分钟，见 `shell/update-consent.js`）；没人用照旧直接装。
   * 手动更新（手机上点「更新」）不走这条，直接 `applyUpdate`。
   */
  async function tick() {
    if (checkedAt === null || now() - checkedAt >= checkIntervalMs) {
      try {
        lastResult = await check();
      } finally {
        checkedAt = now();
      }
    }
    const result = lastResult;
    const decision = consent.evaluate({
      runningVersion: (() => { try { return runningVersion(); } catch { return null; } })(),
      latestVersion: result?.latestVersion ?? null,
      updateAvailable: result?.updateAvailable === true,
      appActive: appActive(),
    });
    if (decision.action !== 'update') {
      if (decision.action === 'hold') {
        log('info', 'dsh-mobile-plugin: 有手机正连着，插件更新先等用户确认（%s）', decision.status.pendingVersion ?? '');
      }
      return null;
    }
    // 装完这一轮（无论成败）下一次都重新查：不能让旧结果再触发一遍安装。
    try {
      return await applyUpdate({ auto: true });
    } finally {
      checkedAt = null;
    }
  }

  return { tick, appActive };
}
