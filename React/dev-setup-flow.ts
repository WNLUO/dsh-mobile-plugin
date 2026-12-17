// 2026-12-17：一键搭建流程的本地演示宿主：把十步要打的 agent 接口全在这里答掉，点「下一步」就能推进，
// 第 9 步的自动化按秒跑完，不碰阿里云、不花钱、不落任何真实凭证。
/**
 * 为什么单独一份配置：`vite.config.ts` 的 `/api` 代理指向真实宿主，走完流程就是真下单。
 * 演示配置（`vite.flow.config.ts`）拆掉代理、换成本文件的假宿主，漏了哪条路由也只会 404，
 * 摸不到正在用的那台机器。正式构建只走 `vite.config.ts`，本文件进不了产物。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ViteDevServer } from 'vite'

const AGENT_PREFIX = '/api/relay/agent/'

/** 与宿主 `lib/agent/setup-regions.js` 的候选地域同一份，价格是演示用的固定值。 */
const REGIONS = [
  { id: 'cn-chengdu', name: '成都', scope: 'cn', note: '示例价 5 年 168 元，每月 20G 流量' },
  { id: 'cn-hangzhou', name: '杭州', scope: 'cn', note: '华东地区常用' },
  { id: 'cn-beijing', name: '北京', scope: 'cn', note: '华北地区常用' },
  { id: 'cn-shanghai', name: '上海', scope: 'cn', note: '华东地区常用' },
  { id: 'cn-hongkong', name: '中国香港', scope: 'oversea', note: '离大陆近，电信线路通常较好' },
  { id: 'ap-southeast-1', name: '新加坡', scope: 'oversea', note: '流量便宜，移动/联通有时更稳' },
  { id: 'ap-northeast-1', name: '日本东京', scope: 'oversea', note: '移动/联通有时更稳' },
]

const TERM_PRICES: Record<string, number> = { '1m': 9, '1y': 71.4, '2y': 120.6, '3y': 140.58, '5y': 168 }
const HOURLY_PRICE = 0.089

const DEPLOY_LABELS = ['检查参数与库存', '准备系统镜像', '创建云服务器', '绑定公网 IP 与端口', '安装并启动 frps', '写回插件配置']

/** 每步模拟耗时：够页面看清「进行中」，又不至于让人干等。 */
const STEP_MS = 700

type DeployStep = { id: string; label: string; status: 'pending' | 'running' | 'done' }
type DeployState = {
  status: 'idle' | 'running' | 'done' | 'error' | 'awaiting-payment'
  step: number
  steps: DeployStep[]
  error: string
  notice: string
  updatedAt: number
}

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8' }

function sendJson(res: ServerResponse, body: unknown, status = 200): void {
  res.statusCode = status
  for (const [key, value] of Object.entries(JSON_HEADERS)) res.setHeader(key, value)
  res.end(JSON.stringify(body))
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = ''
  for await (const chunk of req) raw += chunk
  try {
    const parsed = JSON.parse(raw || '{}')
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function freshDeploy(): DeployState {
  return {
    status: 'idle',
    step: 0,
    steps: DEPLOY_LABELS.map((label, index) => ({ id: `s${index}`, label, status: 'pending' })),
    error: '',
    notice: '',
    updatedAt: Date.now(),
  }
}

/** 页面回写 setup 状态时只认这几个字段，与宿主白名单一致。 */
const STATE_FIELDS = [
  'step', 'scope', 'billing', 'region', 'workspace', 'model',
  'instanceId', 'orderId', 'imageId', 'serverIp', 'frpPorts', 'bandwidth', 'term',
  'vpcId', 'vSwitchId', 'instanceCreatedAt',
  'sessionId', 'notice', 'noticeAt', 'done',
]

export function setupFlowMockPlugin() {
  return {
    name: 'dsh-dev-setup-flow',
    configureServer(server: ViteDevServer) {
      const state: Record<string, unknown> = {
        step: 0, scope: 'cn', billing: 'five-years', region: 'cn-chengdu',
        workspace: '', model: '', instanceId: '', orderId: '', imageId: '',
        serverIp: '', frpPorts: [51887], bandwidth: 100, term: '5y', sessionId: '', done: false,
      }
      let deploy = freshDeploy()
      let timer: ReturnType<typeof setTimeout> | null = null
      let prepare = {
        cli: { status: 'idle', detail: '' },
        image: { status: 'idle', detail: '' },
      }
      let prepareLogs: string[] = []
      let prepareStarted = false
      let prepareTimers: Array<ReturnType<typeof setTimeout>> = []
      let oauth = { status: 'idle', signInUrl: '', detail: '', logs: [] as string[] }
      let oauthTimers: Array<ReturnType<typeof setTimeout>> = []
      let permAttempts = 0
      /** 假对话：第一次打开时先只有用户那句，几秒后补 AI 的回话；每报一步进度再补一句。 */
      let chatStartedAt = 0
      let chatLog: Array<{ role: 'user' | 'assistant'; text: string; time: number }> = []

      const stopTimer = () => {
        if (timer) clearTimeout(timer)
        timer = null
      }

      const stopPrepare = () => {
        for (const item of prepareTimers) clearTimeout(item)
        prepareTimers = []
      }

      const stopOauth = () => {
        for (const item of oauthTimers) clearTimeout(item)
        oauthTimers = []
      }

      const prepareLine = (text: string) => {
        prepareLogs.push(`${new Date().toISOString()} ${text}`)
        if (prepareLogs.length > 200) prepareLogs.splice(0, prepareLogs.length - 200)
      }

      const oauthLine = (text: string) => {
        oauth.logs.push(`${new Date().toISOString()} ${text}`)
        if (oauth.logs.length > 100) oauth.logs.splice(0, oauth.logs.length - 100)
      }

      /** 演示预取：故意放慢到几秒，走到授权页时能看到下载、安装、镜像校验的记录。 */
      const beginPrepare = () => {
        if (prepareStarted) return
        prepareStarted = true
        prepareLogs = []
        prepare = {
          cli: { status: 'downloading', detail: '' },
          image: { status: 'downloading', detail: '' },
        }
        prepareLine('检查本机阿里云 CLI')
        prepareLine('未找到可用的阿里云 CLI，开始下载')
        prepareLine('检查本机系统镜像')
        prepareLine('开始下载系统镜像')
        prepareTimers.push(setTimeout(() => {
          prepareLine('阿里云 CLI 下载完毕，正在解压')
        }, 900))
        prepareTimers.push(setTimeout(() => {
          prepare.cli = { status: 'ready', detail: '' }
          prepareLine('阿里云 CLI 安装完毕')
        }, 1600))
        prepareTimers.push(setTimeout(() => {
          prepareLine('系统镜像下载完毕，正在校验')
        }, 1200))
        prepareTimers.push(setTimeout(() => {
          prepare.image = { status: 'ready', detail: '' }
          prepareLine('系统镜像校验通过，准备完毕')
        }, 2400))
      }

      /** 演示授权：先进入等待，再自动完成；不真正打开外部授权页。 */
      const beginOauth = () => {
        stopOauth()
        oauth = { status: 'starting', signInUrl: '', detail: '', logs: [] }
        oauthLine('$ aliyun configure --mode OAuth --profile opc-test')
        oauthLine('正在启动本机阿里云 CLI')
        oauthTimers.push(setTimeout(() => {
          oauth.status = 'awaiting-auth'
          oauthLine('已获取授权链接，正在打开浏览器（演示环境不真正打开）')
        }, 800))
        oauthTimers.push(setTimeout(() => {
          oauth.status = 'done'
          oauth.detail = '演示环境：主账号授权已完成'
          oauthLine('授权完成，凭证已交给阿里云 CLI 自动管理')
        }, 4500))
      }

      /** 假对话的快照：第一次要时只有用户那句，几秒后补 AI 的回话；每报一步进度再补一句。 */
      const chatSnapshot = () => {
        const sessionId = typeof state.sessionId === 'string' ? state.sessionId : ''
        if (!sessionId) return { sessionId: '', messages: [] }
        if (!chatStartedAt) {
          chatStartedAt = Date.now()
          chatLog = [{ role: 'user', text: '帮我配一台自己的服务器，全程盯着这一步。', time: chatStartedAt }]
        }
        if (chatLog.length === 1 && Date.now() - chatStartedAt > 2500) {
          chatLog.push({ role: 'assistant', text: '好，我在看着。你按页面步骤登录/注册、实名、用主账号在浏览器里授权，有拿不准的随时回 DSH 对话里问我。', time: Date.now() })
        }
        return { sessionId, messages: chatLog.slice(-6) }
      }

      /** 跑下一步：先把当前步置 running，稍后置 done；最后一步写完云侧字段再收尾。 */
      const runNext = (): DeployState => {
        if (deploy.status === 'running') return deploy
        const next = deploy.steps.find((step) => step.status === 'pending')
        if (!next) {
          deploy.status = 'done'
          deploy.updatedAt = Date.now()
          return deploy
        }
        deploy.status = 'running'
        next.status = 'running'
        deploy.updatedAt = Date.now()
        stopTimer()
        timer = setTimeout(() => {
          next.status = 'done'
          deploy.updatedAt = Date.now()
          if (next.label === '创建云服务器') {
            state.orderId = '202612170000000123456'
            state.instanceId = 'i-2ze8demo0mock123'
          }
          if (next.label === '写回插件配置') {
            state.serverIp = '47.108.55.21'
            state.imageId = 'm-2ze8demo0mock456'
            state.frpPorts = [7000, 51887]
            deploy.status = 'done'
          } else {
            deploy.status = 'idle'
          }
          timer = null
        }, STEP_MS)
        return deploy
      }

      const resetAll = () => {
        stopTimer()
        stopPrepare()
        stopOauth()
        chatStartedAt = 0
        chatLog = []
        deploy = freshDeploy()
        prepare = {
          cli: { status: 'idle', detail: '' },
          image: { status: 'idle', detail: '' },
        }
        prepareLogs = []
        prepareStarted = false
        oauth = { status: 'idle', signInUrl: '', detail: '', logs: [] }
        permAttempts = 0
        Object.assign(state, {
          step: 0, scope: 'cn', billing: 'five-years', region: 'cn-chengdu',
          workspace: '', model: '', instanceId: '', orderId: '', imageId: '',
          serverIp: '', frpPorts: [51887], bandwidth: 100, term: '5y', sessionId: '', done: false,
        })
      }

      server.middlewares.use((req: IncomingMessage, res: ServerResponse, next: () => void) => {
        const pathname = (req.url || '').split('?')[0]
        const method = req.method || 'GET'

        if (pathname === '/api/relay/status') {
          if (method !== 'GET') return next()
          sendJson(res, {
            ok: true,
            enabled: true,
            lan: { port: 51887, requestedPort: 51887, enabled: true, state: 'listening', error: null, adjusted: false },
          })
          return
        }
        if (!pathname.startsWith(AGENT_PREFIX)) return next()

        void (async () => {
          const body = method === 'POST' ? await readBody(req) : {}

          if (pathname === '/api/relay/agent/setup-state') {
            if (method === 'GET') {
              const url = new URL(req.url || '/', 'http://x')
              if (url.searchParams.get('chat') === '1') return sendJson(res, { ok: true, state, chat: chatSnapshot() })
              return sendJson(res, { ok: true, state })
            }
            for (const key of STATE_FIELDS) {
              if (Object.prototype.hasOwnProperty.call(body, key)) state[key] = body[key]
            }
            return sendJson(res, { ok: true, state })
          }

          if (pathname === '/api/relay/agent/ai-options') {
            return sendJson(res, {
              ok: true,
              defaultModel: { provider: 'modelgo', model: 'deepseek-v4.1-flash' },
              workspaces: [{ workspaceId: 'ws-demo', title: '演示工作区', path: '/tmp/demo-workspace', isDefault: true }],
              models: [{ provider: 'modelgo', models: [{ id: 'deepseek-v4.1-flash' }] }],
            })
          }

          if (pathname === '/api/relay/agent/ai-launch') {
            return sendJson(res, { ok: true, sessionId: `mock-session-${Date.now().toString(36)}` })
          }

          if (pathname === '/api/relay/agent/setup-regions') {
            const priced = REGIONS.map((region) => ({ ...region, prices: { terms: TERM_PRICES, hourly: HOURLY_PRICE } }))
            const group = (scope: string) => ({
              PrePaid: priced.filter((region) => region.scope === scope),
              PostPaid: priced.filter((region) => region.scope === scope),
            })
            return sendJson(res, { ok: true, cn: group('cn'), oversea: group('oversea'), checkedAt: Date.now() })
          }

          if (pathname === '/api/relay/agent/setup-balance') {
            const mode = new URL(req.url || '/', 'http://x').searchParams.get('mode')
            return mode === 'identity'
              ? sendJson(res, { ok: true, identity: true })
              : sendJson(res, { ok: true, balance: 126.5, currency: 'CNY' })
          }

          if (pathname === '/api/relay/agent/aliyun-oauth') {
            if (method === 'GET') return sendJson(res, { ok: true, state: oauth })
            if (body.action === 'reset' || body.action === 'cancel') {
              stopOauth()
              oauth = { status: 'idle', signInUrl: '', detail: '', logs: [] }
              return sendJson(res, { ok: true, state: oauth })
            }
            beginOauth()
            return sendJson(res, { ok: true, state: oauth })
          }

          // 权限自检：第一次故意演示 EIP/OSS 未开通，点重新检查后全绿；演示宿主不碰真云账号。
          if (pathname === '/api/relay/agent/setup-permissions') {
            const checks = [
              { id: 'ecs', label: '云服务器 ECS' }, { id: 'vpc', label: '专有网络 VPC' },
              { id: 'eip', label: '弹性公网 IP' }, { id: 'cdt', label: '云数据传输 CDT' },
              { id: 'oss', label: '对象存储 OSS' },
              { id: 'ram', label: 'RAM 访问控制' }, { id: 'bss', label: '费用与成本' },
            ]
            const first = permAttempts === 0
            permAttempts += 1
            const result = checks.map((item) => {
              if (!first) return { ...item, ok: true, detail: '' }
              if (item.id === 'eip') return { ...item, ok: false, code: 'denied', detail: '演示：弹性公网 IP 权限未就绪' }
              if (item.id === 'cdt') return { ...item, ok: false, code: 'cdt-disabled', detail: '演示：CDT 公网流量服务还没升级' }
              if (item.id === 'oss') return { ...item, ok: false, code: 'oss-disabled', detail: '演示：OSS 服务未开通（UserDisable）' }
              return { ...item, ok: true, detail: '' }
            })
            const ok = result.every((item) => item.ok)
            return sendJson(res, { ok, checks: result })
          }
          if (pathname === '/api/relay/agent/setup-prepare') {
            if (method === 'POST') beginPrepare()
            return sendJson(res, { ok: true, state: { ...prepare, logs: prepareLogs } })
          }
          if (pathname === '/api/relay/agent/setup-frpc') {
            return sendJson(res, {
              ok: true, port: 51888,
              content: '# dev 演示配置\nserverAddr = "47.108.55.21"\nremotePort = 51888',
              note: '另一台设备上的 DSH 面板要监听 51887。', warning: '',
            })
          }
          if (pathname === '/api/relay/agent/setup-frpc-check') {
            return sendJson(res, { ok: true, reachable: true, detail: '隧道已通，那台设备已经接进来了。' })
          }

          if (pathname === '/api/relay/agent/aliyun-credential') {
            return sendJson(res, { ok: true })
          }

          if (pathname === '/api/relay/agent/setup-deploy') {
            if (method === 'GET') return sendJson(res, { ok: true, state: deploy, logs: ['[dev] 演示部署进度'] })
            if (body.action === 'reset') {
              resetAll()
              return sendJson(res, { ok: true, state: deploy })
            }
            if (body.action === 'notify') return sendJson(res, { ok: true, delivered: true })
            // 下单直接造好未付款订单和实例，复核付款直接放行，方便前端一路点下去。
            if (body.action === 'order') {
              stopTimer()
              deploy = freshDeploy()
              deploy.steps[0].status = 'done'
              deploy.steps[1].status = 'done'
              deploy.steps[2].status = 'done'
              deploy.status = 'awaiting-payment'
              deploy.updatedAt = Date.now()
              state.orderId = '202612170000000123456'
              state.instanceId = 'i-2ze8demo0mock123'
              return sendJson(res, { ok: true, state: deploy })
            }
            if (body.action === 'check-payment') {
              if (deploy.status === 'awaiting-payment') {
                deploy.status = 'idle'
                deploy.updatedAt = Date.now()
              }
              return sendJson(res, { ok: true, state: deploy })
            }
            return sendJson(res, { ok: true, state: runNext() })
          }

          if (pathname === '/api/relay/agent/setup-notify') {
            if (body.progress === true) {
              if (!chatStartedAt) chatStartedAt = Date.now()
              const stepNo = Number(body.step) + 1
              const label = typeof body.label === 'string' ? body.label : ''
              chatLog.push({ role: 'assistant', text: `第 ${stepNo} 步「${label}」：按页面说明走就行，我这边盯着，卡住了会接手。`, time: Date.now() })
            }
            return sendJson(res, { ok: true, delivered: true })
          }

          if (pathname === '/api/relay/agent/setup-session-archive') {
            return sendJson(res, { ok: true })
          }

          sendJson(res, { ok: false, error: { message: '演示宿主没有这条路由' } }, 404)
        })().catch((error: unknown) => {
          sendJson(res, { ok: false, error: { message: String(error instanceof Error ? error.message : error) } }, 500)
        })
      })

      server.httpServer?.once('close', () => {
        stopTimer()
        stopPrepare()
        stopOauth()
      })
    },
  }
}
