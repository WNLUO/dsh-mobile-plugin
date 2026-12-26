// 面板使用与移动 App 一致的低版本内核目标，现代样式在构建时转换；开发服务器只连显式指定的宿主。
// 2026-12-17：dev 的一键搭建全链路改为内存模拟——不调阿里云、不写本机状态文件；正式构建不含这段。
import type { IncomingMessage, ServerResponse } from 'node:http'
import cascadeLayers from '@csstools/postcss-cascade-layers'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type ViteDevServer } from 'vite'

/**
 * 开发代理只连**显式指定**的宿主：`DSH_WEB_URL` 一刀切；没设就用 `dsh web` 的默认 19387。
 *
 * 刻意**不再扫本机监听端口自动挑宿主**。桌面版 DSH 用的是系统随机端口，扫端口会把它误当成
 * 「本机 DSH 网页端」连上去——于是随手在开发页面上点几下（比如把引导走一遍），就把这台机器
 * 正在用的真实配置改掉了。
 *
 * 一键搭建这一页在 dev 里已全部由下面的内存模拟接管：地域、余额、凭证校验、盯流程会话、
 * 进度与部署都是假数据，代理只留给这一页之外的请求兜底。
 */
function findHostUrl() {
  return process.env.DSH_WEB_URL || 'http://127.0.0.1:19387'
}

type DevRegion = {
  id: string
  name: string
  scope: 'cn' | 'oversea'
  note: string
  prices: { terms: Record<string, number>; hourly: number }
}

const DEV_REGIONS: DevRegion[] = [
  { id: 'cn-chengdu', name: '成都', scope: 'cn', note: '示例价 5 年 168 元，每月 20G 流量', prices: { terms: { '1m': 5.2, '1y': 56, '2y': 106, '3y': 152, '5y': 168 }, hourly: 0.0114 } },
  { id: 'cn-hangzhou', name: '杭州', scope: 'cn', note: '华东地区常用', prices: { terms: { '1m': 5.4, '1y': 58, '2y': 110, '3y': 158, '5y': 174 }, hourly: 0.0118 } },
  { id: 'cn-beijing', name: '北京', scope: 'cn', note: '华北地区常用', prices: { terms: { '1m': 5.6, '1y': 60, '2y': 114, '3y': 164, '5y': 180 }, hourly: 0.0122 } },
  { id: 'cn-shanghai', name: '上海', scope: 'cn', note: '华东地区常用', prices: { terms: { '1m': 5.5, '1y': 59, '2y': 112, '3y': 161, '5y': 177 }, hourly: 0.0120 } },
  { id: 'cn-hongkong', name: '中国香港', scope: 'oversea', note: '离大陆近，电信线路通常较好', prices: { terms: { '1m': 7.8, '1y': 82, '2y': 156, '3y': 224, '5y': 246 }, hourly: 0.0171 } },
  { id: 'ap-southeast-1', name: '新加坡', scope: 'oversea', note: '流量便宜，移动/联通有时更稳', prices: { terms: { '1m': 7.2, '1y': 76, '2y': 144, '3y': 207, '5y': 228 }, hourly: 0.0158 } },
  { id: 'ap-northeast-1', name: '日本东京', scope: 'oversea', note: '移动/联通有时更稳', prices: { terms: { '1m': 7.5, '1y': 79, '2y': 150, '3y': 216, '5y': 238 }, hourly: 0.0165 } },
]

const DEV_DEPLOY_STEPS = [
  { id: 'precheck', label: '检查参数与库存' },
  { id: 'image', label: '准备系统镜像' },
  { id: 'instance', label: '创建云服务器' },
  { id: 'network', label: '绑定公网 IP 与端口' },
  { id: 'frps', label: '安装并启动 frps' },
  { id: 'writeback', label: '写回插件配置' },
]

type DevDeployState = {
  status: string
  step: number
  steps: { id: string; label: string; status: string }[]
  error: string
  notice: string
  logs: string[]
  updatedAt: number
}

type DevSetupField = string
const DEV_SETUP_FIELDS: DevSetupField[] = [
  'step', 'scope', 'billing', 'region', 'workspace', 'model',
  'instanceId', 'orderId', 'imageId', 'serverIp', 'frpPorts', 'bandwidth', 'term',
  'vpcId', 'vSwitchId', 'instanceCreatedAt',
  'sessionId', 'notice', 'noticeAt', 'done',
]

/**
 * 一键搭建页在 dev 的假后端：状态只在这一次开发服务器进程里，不落盘、不连阿里云，
 * 也不写 `$DSH_HOME/mobile-setup-state.json` 或部署状态文件。正式构建不加载这段。
 */
function createDevSetupBackend() {
  // dev 默认当成「已经配好」：网络管理页一进来就有服务器信息；引导流程的 step 仍是 0，
  // 从第一步开始走，订单号留空让它照常自动下单。
  let setup: Record<string, unknown> = {
    step: 0,
    region: 'cn-chengdu',
    scope: 'cn',
    serverIp: '203.0.113.10',
    frpPorts: [51887, 51888, 51889],
    instanceId: 'i-dev-mock',
    imageId: 'm-dev-mock',
    keyFile: '/Users/dev/.dsh/mobile-deploy-key.pem',
    done: true,
  }
  let deploy: DevDeployState = freshDeploy()

  function freshDeploy(): DevDeployState {
    return {
      status: 'idle',
      step: 0,
      steps: DEV_DEPLOY_STEPS.map((s) => ({ id: s.id, label: s.label, status: 'pending' })),
      error: '',
      notice: '',
      logs: [],
      updatedAt: Date.now(),
    }
  }

  function snapshot(): DevDeployState {
    return JSON.parse(JSON.stringify(deploy)) as DevDeployState
  }

  /** 部署完成时补一组假的云侧字段，页面第八步的设备配置才填得出来。 */
  function fillFakeCloudFields() {
    setup = {
      ...setup,
      serverIp: '203.0.113.10',
      frpPorts: [51887],
      instanceId: 'i-dev-mock',
      imageId: 'm-dev-mock',
      bandwidth: 100,
      done: true,
    }
  }

  function advance() {
    if (deploy.status === 'done') return
    const pending = deploy.steps.find((s) => s.status !== 'done')
    if (!pending) return
    pending.status = 'done'
    deploy.logs.push(`[${pending.id}] 完成「${pending.label}」`)
    const allDone = deploy.steps.every((s) => s.status === 'done')
    deploy.status = allDone ? 'done' : 'idle'
    deploy.step = deploy.steps.filter((s) => s.status === 'done').length
    deploy.error = ''
    deploy.notice = allDone ? '全部步骤已完成' : ''
    deploy.updatedAt = Date.now()
    if (pending.id === 'instance') setup = { ...setup, orderId: '200000000000001' }
    if (allDone) fillFakeCloudFields()
    if (deploy.logs.length > 120) deploy.logs = deploy.logs.slice(-120)
  }

  function complete(stepId: unknown) {
    const step = deploy.steps.find((s) => s.id === String(stepId || ''))
    if (!step) return deploy
    step.status = 'done'
    const allDone = deploy.steps.every((s) => s.status === 'done')
    deploy.status = allDone ? 'done' : 'idle'
    deploy.step = deploy.steps.filter((s) => s.status === 'done').length
    deploy.error = ''
    deploy.notice = allDone ? '全部步骤已完成' : ''
    deploy.updatedAt = Date.now()
    if (allDone) fillFakeCloudFields()
    return deploy
  }

  return {
    regions() {
      const group = (scope: 'cn' | 'oversea') => {
        const regions = DEV_REGIONS.filter((r) => r.scope === scope)
        return { PrePaid: regions, PostPaid: regions }
      }
      return { ok: true, cn: group('cn'), oversea: group('oversea'), checkedAt: Date.now() }
    },

    balance() {
      return { ok: true, balance: 200, currency: 'CNY' }
    },

    setupState: {
      get() {
        return { ok: true, state: { ...setup } }
      },
      set(input: Record<string, unknown>) {
        const next = { ...setup }
        for (const key of DEV_SETUP_FIELDS) {
          if (Object.prototype.hasOwnProperty.call(input, key)) next[key] = input[key]
        }
        next.updatedAt = Date.now()
        setup = next
        return { ok: true, state: { ...setup } }
      },
    },

    deploy: {
      get() {
        return { ok: true, state: snapshot(), labels: DEV_DEPLOY_STEPS.map((s) => s.label), logs: [...deploy.logs] }
      },
      post(input: Record<string, unknown>) {
        if (input.action === 'reset') {
          deploy = freshDeploy()
          setup = {}
        } else if (input.action === 'complete') {
          complete(input.step)
        } else if (input.action === 'notify') {
          // dev 里没有盯流程的会话可投递，页面据此显示「AI 当前不在」。
          return { ok: true, delivered: false }
        } else if (input.action === 'order') {
          // 模拟「只跑到下单」：镜像就绪后停在等待付款，和真实后端一致。
          while (deploy.steps.find((step) => step.id === 'image')?.status !== 'done') advance()
          const instance = deploy.steps.find((step) => step.id === 'instance')
          if (instance && instance.status !== 'done') instance.status = 'pending'
          deploy.status = 'awaiting-payment'
          setup = { ...setup, orderId: '200000000000001' }
          deploy.logs.push('[instance] 未支付订单已创建，等待付款')
        } else if (input.action === 'check-payment') {
          // dev 里点了「我已付款」就当作付款成功。
          if (deploy.status === 'awaiting-payment') {
            const instance = deploy.steps.find((step) => step.id === 'instance')
            if (instance) instance.status = 'done'
            deploy.status = 'idle'
            deploy.logs.push('已检测到付款')
          }
        } else {
          advance()
        }
        return { ok: true, state: snapshot() }
      },
    },
  }
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = ''
  for await (const chunk of req) raw += chunk
  try {
    const parsed = JSON.parse(raw || '{}')
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

function sendJson(res: ServerResponse, body: unknown) {
  res.statusCode = 200
  res.setHeader('Content-Type', 'application/json')
  res.end(JSON.stringify(body))
}

function devSetupMockPlugin() {
  const backend = createDevSetupBackend()
  return {
    name: 'dsh-dev-setup-mock',
    // 只在开发服务器里存在；正式构建根本不加载这段，页面照旧打真实宿主。
    apply: 'serve' as const,
    configureServer(server: ViteDevServer) {
      // 状态：先进先出，页面照旧走真实的读写口，只是数据只活在内存里。
      server.middlewares.use('/api/relay/agent/setup-state', async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method === 'GET') return sendJson(res, backend.setupState.get())
        sendJson(res, backend.setupState.set(await readJsonBody(req)))
      })

      server.middlewares.use('/api/relay/agent/setup-regions', async (_req: IncomingMessage, res: ServerResponse) => {
        sendJson(res, backend.regions())
      })

      server.middlewares.use('/api/relay/agent/setup-balance', async (req: IncomingMessage, res: ServerResponse) => {
        const mode = new URL(req.url || '/', 'http://127.0.0.1').searchParams.get('mode')
        // 凭证身份校验和余额查询是两种 mode：真接口 mode=identity 回 identity:true，dev 要对齐。
        sendJson(res, mode === 'identity' ? { ok: true, identity: true } : backend.balance())
      })

      // 部署口：POST 空 body 推进一步，reset 回初始，complete 标记某步，notify 不投递。
      server.middlewares.use('/api/relay/agent/setup-deploy', async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method !== 'POST') return sendJson(res, backend.deploy.get())
        sendJson(res, backend.deploy.post(await readJsonBody(req)))
      })

      // 凭证只做假写入：dev 里绝不碰本机阿里云 CLI 配置。
      server.middlewares.use('/api/relay/agent/aliyun-credential', async (_req: IncomingMessage, res: ServerResponse) => {
        sendJson(res, { ok: true })
      })

      server.middlewares.use('/api/relay/agent/setup-session-archive', async (_req: IncomingMessage, res: ServerResponse) => {
        sendJson(res, { ok: true })
      })

      // 先注册更长的路径：connect 的 use 是前缀匹配，否则会被 setup-frpc 吞掉。
      server.middlewares.use('/api/relay/agent/setup-frpc-check', async (_req: IncomingMessage, res: ServerResponse) => {
        sendJson(res, { ok: true, reachable: true, detail: '隧道已通，那台设备已经接进来了。' })
      })

      // 给其他设备生成 frpc 配置：dev 里发一份假 token 的配置，端口逐个递增。
      let frpcPort = 51888
      server.middlewares.use('/api/relay/agent/setup-frpc', async (_req: IncomingMessage, res: ServerResponse) => {
        if (_req.method === 'POST') frpcPort += 1
        const port = frpcPort
        sendJson(res, {
          ok: true,
          port,
          content: [
            'serverAddr = "203.0.113.10"',
            'serverPort = 7000',
            'auth.method = "token"',
            'auth.token = "dev-mock-token"',
            '',
            '[[proxies]]',
            `name = "dsh-mobile-${port}"`,
            'type = "tcp"',
            'localIP = "127.0.0.1"',
            'localPort = 51887',
            `remotePort = ${port}`,
          ].join('\n'),
          note: '另一台设备上的 DSH 面板要监听 51887。',
          warning: '',
        })
      })

      // 本机环境预取也是假的：dev 里不下载 CLI、不下载镜像。
      server.middlewares.use('/api/relay/agent/setup-prepare', async (_req: IncomingMessage, res: ServerResponse) => {
        sendJson(res, {
          ok: true,
          state: { cli: { status: 'ready', detail: '' }, image: { status: 'ready', detail: '' } },
        })
      })

      // 权限自检也是假的：dev 里六个产品一律算通过。
      server.middlewares.use('/api/relay/agent/setup-permissions', async (_req: IncomingMessage, res: ServerResponse) => {
        sendJson(res, {
          ok: true,
          region: 'cn-chengdu',
          checks: [
            { id: 'ecs', label: '云服务器 ECS', ok: true, detail: '' },
            { id: 'vpc', label: '专有网络 VPC', ok: true, detail: '' },
            { id: 'eip', label: '弹性公网 IP', ok: true, detail: '' },
            { id: 'oss', label: '对象存储 OSS', ok: true, detail: '' },
            { id: 'ram', label: 'RAM 访问控制', ok: true, detail: '' },
            { id: 'bss', label: '费用与成本', ok: true, detail: '' },
          ],
        })
      })

      server.middlewares.use('/api/relay/agent/setup-notify', async (_req: IncomingMessage, res: ServerResponse) => {
        sendJson(res, { ok: true, delivered: false })
      })

      // 盯流程的会话也用假的：不建真实会话，不往真实对话里塞流程提示。
      server.middlewares.use('/api/relay/agent/ai-options', async (_req: IncomingMessage, res: ServerResponse) => {
        sendJson(res, {
          ok: true,
          defaultModel: { provider: 'deepseek', model: 'deepseek-chat' },
          workspaces: [{ workspaceId: 'dev-workspace', title: '开发演示', path: '/tmp/dev-workspace', isDefault: true }],
          models: [{ provider: 'deepseek', displayName: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] }],
        })
      })

      server.middlewares.use('/api/relay/agent/ai-launch', async (_req: IncomingMessage, res: ServerResponse) => {
        sendJson(res, { ok: true, sessionId: `dev-session-${Date.now()}` })
      })

      // 面板首屏会读一次状态：给个已配置好的假宿主，别让它去问真实进程。
      server.middlewares.use('/api/relay/status', async (_req: IncomingMessage, res: ServerResponse) => {
        sendJson(res, { ok: true, onboarded: true, enabled: true, lan: { port: 51887 }, localPort: 51887 })
      })
    },
  }
}

export async function createConfig() {
  const target = await findHostUrl()
  return {
    plugins: [react(), tailwindcss(), devSetupMockPlugin()],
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
