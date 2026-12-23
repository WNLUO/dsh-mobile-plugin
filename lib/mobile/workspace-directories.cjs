// 0.4 工作区拥有环境：主目录仍在视图的 path，全部目录在跟随流基线的 environments 里。
'use strict';

/**
 * 0.3 / 0.4 两代宿主的工作区目录口径。
 *
 * 0.3 的视图行只有一个 `path`；0.4 把目录搬进环境：每行多了 `defaultEnvironmentId`，
 * 全部 `{ kind: 'dir', path }` 资源挂在跟随流基线（或 workspace.list 等价投影）的
 * `environments` 数组里，与 `items` 同序同位；宿主内部 `workspaceRegistry` 侧则靠
 * `environments.get(defaultEnvironmentId).resources` 读取，内部对象已没有 `path`。
 *
 * 老宿主与 0.4 共同保留视图行的 `path`（值为主目录），所以每条对外下发的行始终有
 * 主目录；只有确实读到了环境时才额外挂 `directories`，免得老宿主的输出多出空字段。
 */

/** 从 EnvironmentView / Environment 取出有序目录路径。 */
function directoriesFromEnvironment(env) {
  if (!env || !Array.isArray(env.resources)) return null;
  const paths = env.resources
    // 只拿 trim 判非空，路径原样透传：目录名末尾的空格是合法字符。
    .filter((resource) => resource && resource.kind === 'dir' && typeof resource.path === 'string' && resource.path.trim())
    .map((resource) => resource.path);
  return paths.length ? paths : null;
}

/** 从宿主内部 registry 读一个工作区对应环境的目录；老宿主没有 defaultEnvironmentId 时返回 null。 */
function registryWorkspaceDirectories(registry, workspace) {
  const id = workspace && workspace.defaultEnvironmentId;
  if (!id || !registry || !registry.environments || typeof registry.environments.get !== 'function') return null;
  return directoriesFromEnvironment(registry.environments.get(id));
}

/**
 * 给工作区清单投影补上多目录字段。
 *
 * `environments` 在 baseline / replace 的顶层，不在 item 内；按 environmentId 索引比按下标
 * 对齐更稳（可见性过滤会裁剪某一侧）。没有 environments 时原样返回，老宿主形状不变。
 */
function withWorkspaceDirectories(value) {
  if (!value || !Array.isArray(value.items) || !Array.isArray(value.environments)) return value;
  const byId = new Map();
  for (const env of value.environments) {
    if (env && typeof env.environmentId === 'string') byId.set(env.environmentId, env);
  }
  let changed = false;
  const items = value.items.map((item) => {
    const dirs = item && item.defaultEnvironmentId
      ? directoriesFromEnvironment(byId.get(item.defaultEnvironmentId)) : null;
    if (!dirs) return item;
    changed = true;
    return { ...item, directories: dirs };
  });
  return changed ? { ...value, items } : value;
}

/** 一条工作区视图行覆盖的目录：多目录优先，缺则从主目录回退。 */
function workspacePathsOf(item) {
  const dirs = item && Array.isArray(item.directories)
    ? item.directories.filter((dir) => typeof dir === 'string' && dir.trim()) : null;
  if (dirs && dirs.length) return dirs;
  const main = item && typeof item.path === 'string' && item.path.trim() ? item.path : '';
  return main ? [main] : [];
}

module.exports = {
  directoriesFromEnvironment,
  registryWorkspaceDirectories,
  withWorkspaceDirectories,
  workspacePathsOf,
};
