// 2026-12-26：DSH 运行时目录统一解析——新版在应用包 Resources/runtime，老版在 ~/.dsh/dsh-runtimes。
// 宿主真正加载的是应用包里那一份（dsh-desktop-host 把 DSH_PRIMARY_RUNTIME 指过去），
// 新版有时会把同样的 payload 物化到 ~/.dsh；优先与应用包对齐，找不到再退回老布局。
// 实现收在插件公开仓内，主仓 scripts/lib/runtime-pnpm.mjs 只 re-export，公开仓独立检出 CI 也能用。
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

/**
 * 找运行时自带的 pnpm：profile 的依赖布局就是它装出来的，别换成系统里那个。
 * @param {string} dshHome DSH_HOME 目录
 * @param {string} [installDir] DSH_INSTALL_DIR（<Resources>/app.asar/dsh/node_modules/@deepseek-ai/dsh）
 */
export function resolveRuntimePnpm(dshHome, installDir = process.env.DSH_INSTALL_DIR) {
  const candidates = []
  if (installDir) {
    const resources = resolve(installDir, '..', '..', '..', '..', '..')
    candidates.push(join(resources, 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.cjs'))
    candidates.push(join(resources, 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs'))
  }
  const legacy = join(dshHome, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.cjs')
  candidates.push(legacy)
  return candidates.find((candidate) => existsSync(candidate)) || legacy
}
