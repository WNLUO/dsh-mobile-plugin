// 面板使用与移动 App 一致的低版本内核目标，现代样式在构建时转换；开发代理只连显式指定的宿主。
import { execFile } from 'node:child_process'
import type { IncomingMessage, ServerResponse } from 'node:http'
import cascadeLayers from '@csstools/postcss-cascade-layers'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type ViteDevServer } from 'vite'
import { state as deployState, runNext as runDeployStep, resumeAfterPayment as resumeDeployPayment, completeStep as completeDeployStep, resetState as resetDeployState } from '../lib/agent/setup-deploy.js'

/**
 * 开发代理只连**显式指定**的宿主：`DSH_WEB_URL` 一刀切；没设就用 `dsh web` 的默认 19387。
 *
 * 刻意**不再扫本机监听端口自动挑宿主**。桌面版 DSH 用的是系统随机端口，扫端口会把它误当成
 * 「本机 DSH 网页端」连上去——于是随手在开发页面上点几下（比如把引导走一遍），就把这台机器
 * 正在用的真实配置改掉了。前端只用来预览界面时不该有这条写穿通道：要看真实数据，用
 * `DSH_WEB_URL=http://127.0.0.1:<端口> pnpm dev` 明确点名；纯演示用 `pnpm demo`（假宿主，不连任何宿主）。
 */
function findHostUrl() {
  return process.env.DSH_WEB_URL || 'http://127.0.0.1:19387'
}

/**
 * dev 下代理到宿主常常是 502（宿主没装这份插件的后端）。第六步的地域必须实时查，
 * 所以 dev 专门拦下 setup-regions，直接用本机已配好的 cli profile 查真实库存。
 * 正式构建不含这段（configureServer 只在 dev 生效）。候选地域与后端同一份。
 */
const DEV_REGIONS = [
  { id: 'cn-chengdu', name: '成都', scope: 'cn', note: '示例价 5 年 168 元，每月 20G 流量' },
  { id: 'cn-hangzhou', name: '杭州', scope: 'cn', note: '华东地区常用' },
  { id: 'cn-beijing', name: '北京', scope: 'cn', note: '华北地区常用' },
  { id: 'cn-shanghai', name: '上海', scope: 'cn', note: '华东地区常用' },
  { id: 'cn-hongkong', name: '中国香港', scope: 'oversea', note: '离大陆近，电信线路通常较好' },
  { id: 'ap-southeast-1', name: '新加坡', scope: 'oversea', note: '流量便宜，移动/联通有时更稳' },
  { id: 'ap-northeast-1', name: '日本东京', scope: 'oversea', note: '移动/联通有时更稳' },
]

function devRegionStock(id: string, chargeType: string) {
  return new Promise((resolve) => {
    execFile('aliyun', [
      'ecs', 'DescribeAvailableResource',
      '--RegionId', id,
      '--DestinationResource', 'InstanceType',
      '--InstanceType', 'ecs.t6-c4m1.large',
      '--InstanceChargeType', chargeType,
      '--profile', 'opc-test',
    ], { encoding: 'utf8', timeout: 8000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) return resolve(false)
      try {
        const zones = JSON.parse(stdout)?.AvailableZones?.AvailableZone || []
        resolve(zones.some((zone: any) => (zone?.AvailableResources?.AvailableResource || []).some((resource: any) =>
          (resource?.SupportedResources?.SupportedResource || []).some((item: any) => item.StatusCategory === 'WithStock' && item.Status === 'Available'),
        )))
      } catch { resolve(false) }
    })
  })
}

function devPriceOf(id: string, unit: string, period: number) {
  return new Promise((resolve) => {
    execFile('aliyun', [
      'ecs', 'DescribePrice',
      '--RegionId', id,
      '--InstanceType', 'ecs.t6-c4m1.large',
      '--SystemDisk.Category', 'cloud_essd',
      '--SystemDisk.PerformanceLevel', 'PL0',
      '--SystemDisk.Size', '1',
      '--PriceUnit', unit,
      '--Period', String(period),
      '--profile', 'opc-test',
    ], { encoding: 'utf8', timeout: 8000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) return resolve(null)
      try {
        const price = JSON.parse(stdout)?.PriceInfo?.Price
        resolve(price && typeof price.TradePrice === 'number' ? price.TradePrice : null)
      } catch { resolve(null) }
    })
  })
}

const DEV_TERMS: Array<[string, string, number]> = [
  ['1m', 'Month', 1], ['1y', 'Year', 1], ['2y', 'Year', 2], ['3y', 'Year', 3], ['5y', 'Year', 5],
]

async function devPricesOf(id: string) {
  const [termVals, hourly] = await Promise.all([
    Promise.all(DEV_TERMS.map(([, unit, period]) => devPriceOf(id, unit, period))),
    devPriceOf(id, 'Hour', 1),
  ])
  const terms: Record<string, number | null> = {}
  DEV_TERMS.forEach(([termId], i) => { const price = termVals[i]; if (typeof price === 'number') terms[termId] = price })
  return { terms, hourly }
}

function devSetupRegionsPlugin() {
  return {
    name: 'dsh-dev-setup-regions',
    configureServer(server: ViteDevServer) {
      server.middlewares.use('/api/relay/agent/setup-regions', async (_req: IncomingMessage, res: ServerResponse) => {
        const [prepaid, postpaid] = await Promise.all([
          Promise.all(DEV_REGIONS.map((r) => devRegionStock(r.id, 'PrePaid'))),
          Promise.all(DEV_REGIONS.map((r) => devRegionStock(r.id, 'PostPaid'))),
        ])
        const withStock = DEV_REGIONS.map((r, i) => ({ ...r, index: i })).filter((r) => prepaid[r.index] || postpaid[r.index])
        const priced = await Promise.all(withStock.map(async (r) => ({ region: { ...r, prices: await devPricesOf(r.id) }, index: r.index })))
        const group = (scope: string) => ({
          PrePaid: priced.filter((e) => e.region.scope === scope && prepaid[e.index]).map((e) => e.region),
          PostPaid: priced.filter((e) => e.region.scope === scope && postpaid[e.index]).map((e) => e.region),
        })
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ ok: true, cn: group('cn'), oversea: group('oversea'), checkedAt: Date.now() }))
      })
    },
  }
}

function devBalancePlugin() {
  return {
    name: 'dsh-dev-setup-balance',
    configureServer(server: ViteDevServer) {
      server.middlewares.use('/api/relay/agent/setup-balance', async (_req: IncomingMessage, res: ServerResponse) => {
        const balance = await new Promise((resolve) => {
          execFile('aliyun', ['BssOpenApi', 'QueryAccountBalance', '--profile', 'opc-test'],
            { encoding: 'utf8', timeout: 8000 }, (error, stdout) => {
              if (error) return resolve(null)
              try { resolve(Number(JSON.parse(stdout)?.Data?.AvailableAmount)) } catch { resolve(null) }
            })
        })
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify(balance !== null && Number.isFinite(balance)
          ? { ok: true, balance, currency: 'CNY' }
          : { ok: false, error: { message: '余额查询失败' } }))
      })
    },
  }
}

function devDeployPlugin() {
  return {
    name: 'dsh-dev-setup-deploy',
    configureServer(server: ViteDevServer) {
      server.middlewares.use('/api/relay/agent/setup-deploy', async (req: IncomingMessage, res: ServerResponse) => {
        let body: Record<string, any> = {}
        if (req.method === 'POST') {
          let raw = ''
          for await (const chunk of req) raw += chunk
          try { body = JSON.parse(raw || '{}') } catch { body = {} }
        }
        const next = req.method !== 'POST' ? await resumeDeployPayment()
          : body.action === 'reset' ? resetDeployState()
            : body.action === 'complete' ? completeDeployStep(body.step, String(body.note || '').slice(0, 300))
              : await runDeployStep()
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ ok: true, state: next || deployState() }))
      })
    },
  }
}

export async function createConfig() {
  const target = await findHostUrl()
  return {
    plugins: [react(), tailwindcss(), devSetupRegionsPlugin(), devBalancePlugin(), devDeployPlugin()],
    css: { postcss: { plugins: [cascadeLayers()] } },
    build: {
      target: ['ios15.1', 'chrome99'],
      cssTarget: ['ios15.1', 'chrome99'],
      // 产物直接落到插件目录里，宿主按一条 HTML 路由吐出去，不需要静态资源目录
      outDir: '../lib/panel',
      emptyOutDir: true,
      assetsInlineLimit: Number.MAX_SAFE_INTEGER,
      cssCodeSplit: false,
    },
    server: {
      host: '127.0.0.1',
      port: 5273,
      strictPort: true,
      // 开发预览要读仓库里的教程截图；只放开工作区父目录，构建产物不引用它。
      fs: { allow: ['..'] },
      proxy: {
        '/api': { target },
      },
    },
  }
}

export default defineConfig(createConfig)
