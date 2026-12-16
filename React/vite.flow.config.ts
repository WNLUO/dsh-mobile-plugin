// 2026-12-17：一键搭建流程的演示配置：拆掉真实宿主代理、换成本地假宿主，点「下一步」就能把九步走完。
/**
 * 与 `vite.demo.config.ts` 同一思路：先取 `vite.config.ts` 的解析结果，再拆掉会打到真实宿主的东西。
 *
 * 这里额外把三个连阿里云 CLI 的 dev 中间件换成假数据（`dev-setup-flow.ts`），
 * 否则第 6 步查库存、查余额、第 8 步自动部署都会真的调云账号。
 */
import { defineConfig } from 'vite'

import { setupFlowMockPlugin } from './dev-setup-flow.ts'
import { createConfig } from './vite.config.ts'

export default defineConfig(async () => {
  const resolved = await createConfig()
  const plugins = resolved.plugins.filter((plugin) => {
    const name = (plugin as { name?: string } | null)?.name || ''
    return !name.startsWith('dsh-dev-setup-')
  })
  return {
    ...resolved,
    plugins: [...plugins, setupFlowMockPlugin()],
    server: {
      ...resolved.server,
      port: 5275,
      strictPort: true,
      proxy: {},
    },
  }
})
