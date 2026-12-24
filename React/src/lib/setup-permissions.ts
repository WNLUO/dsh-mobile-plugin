// 2026-12-21：CDT 未开通 / 未升级只提醒，不再锁「下一步」；其余权限项照旧必过。
/**
 * 一键搭建权限检查的门槛判定。
 *
 * CDT（公网流量）没开通只影响流量计费，部署本身不缺它；手机端 `NetworkSetupScreen` 也是
 * 把 `cdt-disabled` 当提醒、不当拦截。桌面面板与手机端同口径：除 CDT 外的项目全部通过才
 * 放行，CDT 是否开通由页面单独提醒并给控制台入口。
 *
 * 写成纯函数是为了让守卫在裸 Node 里直接跑「CDT 红 / 其他项红」两条边界，不靠真机点。
 */

/** 一条只读权限自检；`code` 决定失败属于哪一种（见 mobile-api 的 `setup-permissions`）。 */
export interface SetupPermissionCheck {
  ok: boolean;
  code?: string;
}

/** 除 CDT 外的检查是否全部通过（空清单不算通过）。 */
export function permissionChecksPass(checks: readonly SetupPermissionCheck[]): boolean {
  const blocking = checks.filter((check) => check.code !== 'cdt-disabled');
  return blocking.length > 0 && blocking.every((check) => check.ok);
}

/** 是否有 CDT 未开通 / 未升级（页面据此保留提醒，但不挡下一步）。 */
export function cdtPending(checks: readonly SetupPermissionCheck[]): boolean {
  return checks.some((check) => !check.ok && check.code === 'cdt-disabled');
}
