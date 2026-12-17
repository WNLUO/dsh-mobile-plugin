// 2026-12-15：一键搭建网络引导页：逐步引导布局，状态读写本机接口，截图点击放大。
// 2026-12-15：失败通知正文固定取 state.notice，重试时状态字样变化不再换错误正文、不再重投。
// 2026-12-15：网络审计修订：序号只回退、截图与走过的步留本机、凭证必填与只读验证、地域失败拦截、正向通知清理、重来二次确认。
// 2026-12-15：全流程审计修订：建会话去重并复用、地域选中与写回对齐、无效凭证与按量余额拦截、回写只带页面字段、付款文案与返回控制台入口。
// 2026-12-17：流量三栏改为整张线路示意图，国内/海外线路与超额计费一图带过。
// 2026-12-17：八步格子改为整张流程图，手动四步与自动四步一图分清。
import { useEffect, useRef, useState } from 'react'
import { Input } from '@appica/ui-react/input'
import { Spinner } from '@appica/ui-react/spinner'

import { apiGet, apiPost, errorText, panelApiUrl, replyErrorText } from '../lib/api.ts'

import networkPlans from '../assets/network-plans.jpg'
import aliyunFlow from '../assets/aliyun-flow.jpg'
import billingPlans from '../assets/billing-plans.jpg'
import referralPenguin from '../assets/referral-penguin.gif'
import serverSpec from '../assets/server-spec.jpg'
import serverPitch from '../assets/server-pitch.jpg'
import shotMenu from '../../../../docs/aliyun-setup-assets/19-头像与访问控制.jpg'
import shotRam from '../../../../docs/aliyun-setup-assets/20-RAM用户-创建用户.jpg'
import shotUsers from '../../../../docs/aliyun-setup-assets/21-填写登录名.jpg'
import shotUserCreate from '../../../../docs/aliyun-setup-assets/22-访问配置-AccessKey.jpg'
import shotUserFilled from '../../../../docs/aliyun-setup-assets/23-安全验证.jpg'
import shotKey from '../../../../docs/aliyun-setup-assets/24-AccessKey保存结果.jpg'
import shotSaved from '../../../../docs/aliyun-setup-assets/25-保存结果.jpg'
import shotReturn from '../../../../docs/aliyun-setup-assets/26-点返回.jpg'
import shotPickUser from '../../../../docs/aliyun-setup-assets/27-点创建的用户.jpg'
import shotAddPolicy from '../../../../docs/aliyun-setup-assets/28-权限管理新增授权.jpg'
import shotSixPolicies from '../../../../docs/aliyun-setup-assets/29-勾选六个策略.jpg'
import shotRealName from '../../../../docs/aliyun-setup-assets/18-实名认证概览.jpg'
import shotDeleteUser from '../../../../docs/aliyun-setup-assets/30-删除RAM用户.jpg'

type State = {
  step: number
  scope: 'cn' | 'oversea'
  billing: 'five-years' | 'payg'
  region: string
  workspace: string
  model: string
  instanceId: string
  orderId: string
  imageId: string
  serverIp: string
  frpPorts: number[]
  bandwidth: number
  term: string
  sessionId: string
  done: boolean
  keyFile?: string
  keyPairName?: string
}

type StateReply = { ok: boolean; state?: Partial<State>; error?: { message?: string } }
type Options = {
  ok: boolean
  defaultModel: { provider: string; model: string } | null
  workspaces?: { workspaceId: string; title: string; path: string; isDefault: boolean }[]
  models?: { provider: string; displayName: string; models: { id: string; name: string }[] }[]
  error?: { message?: string }
}

const STEPS = [
  '开始之前',
  '开启对话',
  '注册或登录',
  '实名与关联',
  '子账号与 AccessKey',
  '选择地域',
  '付款或充值',
  '自动配置',
  '完成',
]

const NEXT_LABELS = [
  '开始配置',
  '开启对话并下一步',
  '我已注册实名，点我下一步',
  '下一步',
  '凭证已写入，下一步',
  '下一步',
  '下一步',
  '下一步',
  '',
]

const SHOTS = [
  ['找到访问控制', shotMenu, '在网页右上角找到头像，点进去找「访问控制」。'],
  ['创建用户', shotRam, '找到「用户」，然后点「创建用户」。'],
  ['填写登录名', shotUsers, '登录名随便填一个，反正用完会删掉；其他地方不用填。'],
  ['访问配置', shotUserCreate, '跟着箭头勾上「使用永久 AccessKey 访问」和「我确认必须创建 AccessKey」，然后点确定。'],
  ['安全验证', shotUserFilled, '点确定后会让你做安全验证，按提示自己验证一下。'],
  ['保存 AccessKey', shotKey, '照截图把两个值依次复制到下面的输入框：上面填 AccessKey ID，下面填 AccessKey Secret，两个都要填。'],
  ['保存结果', shotSaved, '填完之后点「保存结果」，它会下载一个东西，那个不用管。'],
  ['点返回', shotReturn, '下载完之后点「返回」。'],
  ['点创建的用户', shotPickUser, '点击你刚刚创建的用户。'],
  ['新增授权', shotAddPolicy, '点「权限管理」，再点「新增授权」。'],
  ['勾选六个策略', shotSixPolicies, '在左侧权限管理里把下面六个策略都勾上；名字可以点一下复制，去 RAM 控制台逐个搜到勾好，再回来点「下一张」。'],
] as const

const POLICIES = [
  'AliyunECSFullAccess',
  'AliyunOSSFullAccess',
  'AliyunVPCFullAccess',
  'AliyunBSSReadOnlyAccess',
  'AliyunEIPFullAccess',
  'AliyunRAMFullAccess',
]

type RegionPrices = { terms: Record<string, number>; hourly: number | null }
type Region = { id: string; name: string; scope: 'cn' | 'oversea'; note: string; prices?: RegionPrices }
type Catalog = { cn: Record<'PrePaid' | 'PostPaid', Region[]>; oversea: Record<'PrePaid' | 'PostPaid', Region[]> }

const TERMS = [
  { id: '1m', label: '1 个月', months: 1 },
  { id: '1y', label: '1 年', months: 12 },
  { id: '2y', label: '2 年', months: 24 },
  { id: '3y', label: '3 年', months: 36 },
  { id: '5y', label: '5 年', months: 60 },
]

const INITIAL: State = {
  step: 0, scope: 'cn', billing: 'five-years', region: 'cn-chengdu', workspace: '', model: '',
  instanceId: '', orderId: '', imageId: '',
  serverIp: '', frpPorts: [51887], bandwidth: 100, term: '5y', sessionId: '', done: false,
}
const KEY = 'dsh-ai-setup-state'
const MAX_KEY = 'dsh-ai-setup-max-step'
const SHOT_KEY = 'dsh-ai-setup-shot-index'
const LINK = 'https://www.aliyun.com/?source=5176.29345612&userCode=ze2wkbeo'
const LOGIN_LINK = 'https://account.aliyun.com/login/login.htm'
const BILL_LINK = 'https://billing-cost.console.aliyun.com/order/list'
const RECHARGE_LINK = 'https://billing-cost.console.aliyun.com/recharge'

const DEPLOY_STEPS = [
  '检查参数与库存',
  '准备系统镜像',
  '创建云服务器',
  '绑定公网 IP 与端口',
  '安装并启动 frps',
  '写回插件配置',
]

const POSITIVE_NOTICES = ['已检测到付款', 'AI 接手完成', '全部步骤已完成', '上一次执行中断']

/** 配好之后按「已删除了，点我」进的那一页；反代子路径下用 panelApiUrl 保留前缀。 */
const NETWORK_TARGET = import.meta.env.DEV ? '/network' : '/api/relay/panel/network'

/** 宿主默认工作区的标题是英文 default-workspace，界面里显示的是「默认工作区」。 */
function workspaceLabel(title: string, fallback = '') {
  const text = title || fallback
  return text === 'default-workspace' ? '默认工作区' : text
}

/** 开发预览：dev 里凭证预填假值，不用真填也能把流程走完；正式构建是空串，照旧必须填真的。 */
const DEV_CREDENTIAL = import.meta.env.DEV
  ? { id: 'LTAI5tDevPreviewKey', secret: 'dev-preview-secret' }
  : { id: '', secret: '' }

const LAUNCH_PROMPT = [
  '你是这条一键搭建流程的盯流程 AI，会话刚建立。第一件事不是等待、也不是回复一句「我会盯着」就结束：立刻用 curl 主动读本机 GET /api/relay/agent/setup-state 和 GET /api/relay/agent/setup-deploy，先判断用户现在走到第几步、自动化跑到哪一步、有没有 error/notice/卡住，再用一两句中文如实回报「看到你在第几步、当前状态」，让用户知道你已经接手并看清进度。',
  '之后按 dsh-mobile-kb 技能里的 aliyun-cn-1g-frp-guide.md 执行，全程盯着流程：不要等用户出问题才来看，主动按下面的判据发现卡住/失败并接手。',
  '状态判据：setup-state 的 step 是页面步数（0 起，1=开对话、4=填凭证、6=地域/付款、7=自动配置、8=完成）；setup-deploy 的 status 是 idle/running/awaiting-payment/error/done，steps 是六步进度，error/notice 是失败原因，corrupt 为真是状态文件坏了。读到 running 就盯进度；读到 error/卡住/notice 点名的故障就按 guide 修。',
  '重要：判断「本次是否跑完」必须把 step 和 status 对着看，不能只看 status=done。只有页面 step≥7（已进入自动配置/完成）且 status=done 才是本次真完成，才按收尾要求发反馈并停止。页面 step<7（还在开对话/凭证/地域等手动阶段）时，status=done 一定是上一次跑完残留的旧状态，不是本次成果——这时绝对不许收尾、不许发反馈、不许说「可以关掉会话」，也不要去碰部署口；如实告诉用户「脚本显示上次部署已完成，但你现在还在第 N 步的手动阶段，我陪着你往下走，到自动配置再盯」，然后待命等页面推进。',
  '进度是实时推给你的：用户每走到一步，页面会往这条会话发一条「进度更新：用户已走到第 N 步」的消息，这是正常进度、不是故障，不用处理，据此更新你对当前步骤的认知即可；到自动配置步再按 guide 盯部署、失败时会另有通知叫你。',
  '前四步是用户手动操作（注册、实名、RAM 子账号），这几步先别碰部署口；页面走到自动配置后再动手。',
  '状态与动作：GET /api/relay/agent/setup-state、GET /api/relay/agent/setup-deploy（含 error/notice/logs）。',
  '页面第 7 步用 POST /api/relay/agent/setup-deploy {action:"order"} 生成未支付订单，{action:"check-payment"} 复核付款；重来是 {action:"reset"}。',
  '部署/重试用空 body POST；只在页面进入自动配置后才真正开跑。手工补完用 {action:"complete",step}，步骤 id 只能是 precheck / image / instance / network / frps / writeback。',
  '失败通知：页面发 {action:"notify",notice}；用户点「叫 AI 看看」会带 manual:true，同一错误也能再提醒。修好后用空 body POST 继续。',
  '设备接入：GET/POST /api/relay/agent/setup-frpc 生成其他设备的 frpc 配置，GET /api/relay/agent/setup-frpc-check?port= 检测隧道；预取看 GET/POST /api/relay/agent/setup-prepare，权限看 GET /api/relay/agent/setup-permissions。',
  '付款由页面检测，最多等 30 分钟；超时会通知你，此时提示用户点付款页的「我已付款，重新检查」（不是第 8 步那个「重试这一步」）。',
  '网页是唯一交互入口：每步只回一句短提示，不在对话里提问。凭证由页面写入本机 CLI，不要索要、回显或记录 Secret；地域与带宽以页面为准。',
  '本机端口从 GET /api/relay/status 的 localPort 取。流程结束（跑通、修好、没修好、卡住都一样）都要用 dsh_feedback 工具提交一条脱敏反馈，成功也发、失败也发；只写问题和修法，不写 IP、订单号、AccessKey、token、私钥、验证码。',
].join('\n')

/** 第 7/8 步共用的流程项：左侧编号、勾或进行中。 */
function FlowItem({ index, title, detail, ok, active }: { index: number; title: string; detail?: string; ok?: boolean; active?: boolean }) {
  return (
    <div className="flex items-start gap-3 text-sm">
      <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs ${ok ? 'bg-primary text-primary-foreground' : active ? 'border border-primary text-primary' : 'bg-border text-foreground-muted'}`}>
        {ok ? '✓' : index}
      </span>
      <div className="min-w-0">
        <p className={ok || active ? 'text-foreground-strong' : 'text-foreground-muted'}>{title}</p>
        {detail ? <p className="mt-1 text-xs leading-5 text-foreground-muted">{detail}</p> : null}
      </div>
    </div>
  )
}

/** 类终端输出：只读展示后端写下的部署日志，自动滚到底。 */
function DeployLog({ lines }: { lines: string[] }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = ref.current
    if (el) el.scrollTop = el.scrollHeight
  }, [lines])
  return (
    <div className="rounded-xl border border-border bg-background p-3">
      <div className="mb-2 flex items-center justify-between text-xs text-foreground-muted">
        <span>执行日志</span>
        <span>实时刷新</span>
      </div>
      <div ref={ref} className="h-80 overflow-y-auto rounded-lg bg-black/70 p-3 font-mono text-xs leading-5 text-foreground-muted">
        {lines.length === 0 ? <p>等待开始…</p> : lines.map((line, index) => (
          <p key={`${index}-${line}`} className="whitespace-pre-wrap break-all">{line.replace(/^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})\.\d+Z\s*/, '$2 ')}</p>
        ))}
      </div>
    </div>
  )
}

function Field({ label, value, onChange, placeholder, secret = false }: { label: string; value: string; onChange: (value: string) => void; placeholder: string; secret?: boolean }) {
  const [revealed, setRevealed] = useState(false)
  return (
    <label className="block text-sm">
      <span className="mb-2 block text-sm font-medium text-foreground-strong">{label}</span>
      <Input
        inputSize="lg"
        type={secret && !revealed ? 'password' : 'text'}
        value={value}
        placeholder={placeholder}
        autoComplete={secret ? 'off' : undefined}
        autoCapitalize={secret ? 'off' : undefined}
        autoCorrect={secret ? 'off' : undefined}
        spellCheck={secret ? false : undefined}
        onChange={(e) => onChange(e.target.value)}
        endSlot={secret ? (
          <button
            type="button"
            aria-label={revealed ? '隐藏 AccessKey Secret' : '显示 AccessKey Secret'}
            className="h-7 shrink-0 rounded-md px-2 text-xs text-foreground-muted hover:text-foreground-strong"
            onClick={() => setRevealed((value) => !value)}
          >
            {revealed ? '隐藏' : '显示'}
          </button>
        ) : undefined}
      />
    </label>
  )
}

export function AISetupPage() {
  const [state, setState] = useState<State>(INITIAL)
  const [zoom, setZoom] = useState<string | null>(null)
  const [accessKeyId, setAccessKeyId] = useState(DEV_CREDENTIAL.id)
  const [accessKeySecret, setAccessKeySecret] = useState(DEV_CREDENTIAL.secret)
  const [credStatus, setCredStatus] = useState('')
  const [credTone, setCredTone] = useState<'info' | 'success' | 'error'>('info')
  const [options, setOptions] = useState<Options | null>(null)
  const [optionsLoading, setOptionsLoading] = useState(true)
  const [launchError, setLaunchError] = useState('')
  const [introExpanded, setIntroExpanded] = useState(false)
  const [realNameDialog, setRealNameDialog] = useState(false)
  const [shotIndex, setShotIndex] = useState(0)
  const [credChecking, setCredChecking] = useState(false)
  const [prepareHint, setPrepareHint] = useState({ text: '', failed: false })
  const [permChecking, setPermChecking] = useState(false)
  const [permChecks, setPermChecks] = useState<{ id: string; label: string; ok: boolean; code?: string; detail: string }[]>([])
  // 右下角状态三态：连接中 / 在线 / 未连接（含掉线）。连接中由建会话请求在途驱动，
  // 不能从 sessionId 推——建会话是异步的，那段时间 sessionId 还没写回，必须单列一态。
  const [aiConnecting, setAiConnecting] = useState(false)
  const autoAdvance = useRef('')
  const [selectedWorkspace, setSelectedWorkspace] = useState('')
  const [selectedModel, setSelectedModel] = useState('')
  const [catalog, setCatalog] = useState<Catalog | null>(null)
  const [regionsLoading, setRegionsLoading] = useState(false)
  const [catalogError, setCatalogError] = useState('')
  const [planDialog, setPlanDialog] = useState(false)
  const [balance, setBalance] = useState<number | null>(null)
  const [balanceCode, setBalanceCode] = useState('')
  const [balanceChecked, setBalanceChecked] = useState(false)
  const [lanPort, setLanPort] = useState<number | null>(null)
  const [deployState, setDeployState] = useState<{ status: string; steps: { id: string; label: string; status: string }[]; error: string; notice: string } | null>(null)
  const [deploying, setDeploying] = useState(false)
  const [notifyStatus, setNotifyStatus] = useState('')
  const [aiLost, setAiLost] = useState(false)
  const [relaunching, setRelaunching] = useState(false)
  const [maxStep, setMaxStep] = useState(0)
  const [deployPollError, setDeployPollError] = useState('')
  const [deployLogs, setDeployLogs] = useState<string[]>([])
  const [orderRunning, setOrderRunning] = useState(false)
  const [paymentChecking, setPaymentChecking] = useState(false)
  const [credInvalid, setCredInvalid] = useState(false)
  const [copiedPolicy, setCopiedPolicy] = useState('')
  const [restartDialog, setRestartDialog] = useState(false)
  const lastDeployNotice = useRef('')
  const autoContinue = useRef(false)
  const restored = useRef(false)
  const devSkipWrite = useRef(false)
  const maxStepRef = useRef(0)
  const launching = useRef(false)
  // 填凭证页是否已主动触发过一次预取：防止每 5 秒轮询重复 POST，也允许重试时重新触发。
  const prepareKicked = useRef(false)
  // 本次盯流程是否已经自动重建过一次会话：失败只自动救一次，避免通知失败互相递归。
  const autoRelaunched = useRef(false)
  // 已经向盯流程会话报过进度的步数：同一 step 只报一次，避免轮询/回退重复打扰会话。
  const reportedStep = useRef(-1)
  // 上一次自动续推下单的时间：付款页 idle 未完成时自愈，10 秒内不重复触发。
  const lastAutoOrderKick = useRef(0)
  // 只认本轮页面自己建起来的会话。从 setup-state 恢复的旧 sessionId 不能算——否则流程停在
  // 第二步又带着上次残留的会话时，点「开启对话并下一步」会直接复用旧会话、根本不建新的，
  // 用户推进到第三步后工作区里看不到任何新对话。
  const sessionCreatedHere = useRef(false)
  const deployingRef = useRef(false)
  const credVerified = useRef(false)
  const orderStarted = useRef(false)
  const orderRequested = useRef(false)
  const stepRef = useRef(state.step)
  stepRef.current = state.step

  // 只在 dev 支持 ?step=N 直接落到第 N 步（1 起），方便前端走流程；正式构建里 DEV 恒 false，
  // 这段被摇掉，不带这个入口，也不用事后清 mock。跳步时只覆盖 step，其余字段仍读本机状态。
  const devStep = import.meta.env.DEV ? Number(new URLSearchParams(window.location.search).get('step')) : NaN

  // 第二步必须真把会话开起来；读不到工作区 / 模型就停在这一步，绝不空跑过去。
  const loadOptions = async () => {
    setOptionsLoading(true)
    try {
      const reply = await apiGet<Options>('/api/relay/agent/ai-options')
      if (!reply.ok) throw new Error(reply.error?.message || '宿主没有返回可用选项')
      const workspace = reply.workspaces?.find((w) => w.isDefault) || reply.workspaces?.[0]
      const workspaceId = workspace ? (workspace.workspaceId || workspace.path || workspace.title) : ''
      const firstGroup = reply.models?.[0]
      const firstModel = reply.models?.flatMap((g) => g.models.map((m) => ({ provider: g.provider, id: m.id })))[0]
      const wanted = reply.defaultModel || (firstGroup && firstModel ? { provider: firstModel.provider, model: firstModel.id } : null)
      const modelId = wanted ? `${wanted.provider}/${wanted.model}` : ''
      if (!workspaceId || !modelId) throw new Error('宿主还没有可用的工作区或模型')
      setOptions(reply)
      setSelectedWorkspace(workspaceId)
      setSelectedModel(modelId)
      setLaunchError('')
      return { workspaceId, modelId }
    } catch (error) {
      setLaunchError(`读不到工作区或模型：${errorText(error)}`)
      return null
    } finally {
      setOptionsLoading(false)
    }
  }

  useEffect(() => {
    let alive = true
    const normalize = (raw: Partial<State>): State => {
      const step = Number(raw.step)
      return { ...INITIAL, ...raw, step: Number.isInteger(step) && step >= 0 && step < STEPS.length ? step : 0 }
    }
    void loadOptions()
    void (async () => {
      let current: State = INITIAL
      try {
        const reply = await apiGet<StateReply>('/api/relay/agent/setup-state')
        if (alive && reply.ok && reply.state) {
          current = normalize(reply.state)
          setState(current)
        }
      } catch { /* 接口未挂时用本地状态 */ }
      if (current === INITIAL) {
        try {
          const raw = localStorage.getItem(KEY)
          if (alive && raw) { current = normalize(JSON.parse(raw)); setState(current) }
        } catch { /* 状态坏了就从头 */ }
      }
      if (Number.isInteger(devStep) && devStep >= 1 && devStep <= STEPS.length) {
        current = { ...current, step: devStep - 1 }
        setState(current)
        devSkipWrite.current = true
      }
      if (!alive) return
      // 走过的最大步数只留本机，不进 State、不随状态回写后端；恢复时用存下来的 step 兜底。
      const rawMax = localStorage.getItem(MAX_KEY)
      const storedMax = rawMax === null ? NaN : Number(rawMax)
      const initialMax = Number.isInteger(storedMax) && storedMax >= 0 && storedMax < STEPS.length
        ? Math.max(storedMax, current.step) : current.step
      maxStepRef.current = initialMax
      setMaxStep(initialMax)
      const rawShot = localStorage.getItem(SHOT_KEY)
      const storedShot = rawShot === null ? NaN : Number(rawShot)
      if (Number.isInteger(storedShot) && storedShot >= 0 && storedShot < SHOTS.length) setShotIndex(storedShot)
      restored.current = true
    })()
    return () => { alive = false }
  }, [])

  // 隧道固定连 51887；本机面板实际监听的端口要是变了，部署完手机也连不上，先在这里说清楚。
  useEffect(() => {
    let alive = true
    void apiGet<{ lan?: { port?: number } }>('/api/relay/status', { timeoutMs: 5000 })
      .then((status) => {
        if (!alive) return
        const port = status?.lan?.port
        if (typeof port === 'number' && Number.isInteger(port) && port > 0) setLanPort(port)
      })
      .catch(() => {})
    return () => { alive = false }
  }, [])

  // 悬浮状态三态：请求在途=连接中；会话失联（通知发不出去）或还没建好=未连接；
  // 只有本轮建好的会话且页面已过开会话那步才算在线，不拿状态文件里的旧 id 冒充在线。
  const aiHasSession = Boolean(state.sessionId) && state.step >= 2
  const aiStatus: 'connecting' | 'online' | 'offline' = aiConnecting
    ? 'connecting'
    : (aiHasSession && !aiLost ? 'online' : 'offline')

  // 第 7 步做完自动进第 8 步：包年包月等付款确认，按量等余额检查通过。
  useEffect(() => {
    if (state.step !== 6) return
    const ready = state.billing === 'five-years'
      ? (deployState?.status === 'idle' && Boolean(state.orderId))
      : (balanceChecked && (balance !== null ? balance >= 100 : balanceCode === 'network'))
    if (!ready || autoAdvance.current === 'order') return
    autoAdvance.current = 'order'
    patch({ step: 7 })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.step, state.billing, deployState?.status, state.orderId, balanceChecked, balance, balanceCode])

  // 第 8 步配置完成自动进第 9 步，不再让用户点下一步。
  useEffect(() => {
    if (state.step !== 7 || deployState?.status !== 'done') return
    if (autoAdvance.current === 'done') return
    autoAdvance.current = 'done'
    patch({ step: 8 })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.step, deployState?.status])

  // 进第二步就代表用户准备把流程走完：后台先把本机 CLI 与系统镜像备好。
  // 接口只触发、立刻返回；失败由它自己写状态并通知盯流程的 AI，这里不拦用户。
  useEffect(() => {
    if (state.step !== 1) return
    void apiPost('/api/relay/agent/setup-prepare', {}, { timeoutMs: 5000 }).catch(() => {})
  }, [state.step])

  useEffect(() => {
    // 恢复完成前不要写，否则首次渲染的初始值会先把已存的进度覆盖掉。
    if (!restored.current) return
    if (devSkipWrite.current) return
    try { localStorage.setItem(KEY, JSON.stringify(state)) } catch { /* 隐私模式 */ }
    // 只回写页面自己拥有的字段：订单号 / 实例 / 镜像 / IP / 端口由部署脚本写，
    // 整份回写会把后端刚落下的值用页面里的旧空值盖掉。第八步展示的云侧值本就来自后端，才一起带回。
    const payload: Record<string, unknown> = {
      step: state.step,
      scope: state.scope,
      billing: state.billing,
      region: state.region,
      workspace: state.workspace,
      model: state.model,
      bandwidth: state.bandwidth,
      term: state.term,
      sessionId: state.sessionId,
      done: state.done,
    }
    void apiPost<StateReply>('/api/relay/agent/setup-state', payload as Partial<State>).catch(() => {})
  }, [state])

  // 用户每走到一步就主动报给盯流程会话：AI 不用等失败通知、也不用轮询，就能实时知道进度。
  // 只在本轮真建过会话、且往前推进到新步时报；同一 step 只报一次，失败通知走另一通道不混。
  useEffect(() => {
    if (!restored.current || devSkipWrite.current) return
    if (!sessionCreatedHere.current || !state.sessionId) return
    if (state.step < 2) return
    if (reportedStep.current >= state.step) return
    reportedStep.current = state.step
    void apiPost('/api/relay/agent/setup-deploy', {
      action: 'progress', step: state.step, label: STEPS[state.step] || '',
    }, { timeoutMs: 5000 }).catch(() => {})
  }, [state.step, state.sessionId])

  // 序号只认走过的最大步：这里只推进本机游标，前进仍由原来的按钮与校验决定。
  useEffect(() => {
    if (!restored.current || devSkipWrite.current) return
    if (state.step <= maxStepRef.current) return
    maxStepRef.current = state.step
    setMaxStep(state.step)
    try { localStorage.setItem(MAX_KEY, String(state.step)) } catch { /* 隐私模式 */ }
  }, [state.step])

  useEffect(() => {
    if (!restored.current || devSkipWrite.current) return
    try { localStorage.setItem(SHOT_KEY, String(shotIndex)) } catch { /* 隐私模式 */ }
  }, [shotIndex])

  useEffect(() => {
    if (!zoom) return
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape') setZoom(null) }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [zoom])

  const patch = (next: Partial<State>) => setState((current) => ({ ...current, ...next }))

  const chargeType = state.billing === 'payg' ? 'PostPaid' : 'PrePaid'
  const currentRegions = catalog?.[state.scope]?.[chargeType]
  const selectedWorkspaceTitle = workspaceLabel(
    options?.workspaces?.find((workspace) => (workspace.workspaceId || workspace.path || workspace.title) === selectedWorkspace)?.title || '',
    selectedWorkspace,
  )
  const selectedRegion = currentRegions?.find((r) => r.id === state.region) || currentRegions?.[0]
  const selectedPrices = selectedRegion?.prices
  const termPrice = selectedPrices?.terms?.[state.term]
  const hourlyPrice = selectedPrices?.hourly
  const paygBalanceOk = balanceChecked && (balance !== null ? balance >= 100 : balanceCode === 'network')
  const noRegions = !regionsLoading && catalog !== null && (!currentRegions || currentRegions.length === 0)
  const awaitingPayment = deployState?.status === 'awaiting-payment'
  const doneCount = deployState?.steps?.filter((step) => step.status === 'done').length || 0
  const stepCount = deployState?.steps?.length || DEPLOY_STEPS.length
  const failedStepLabel = deployState?.steps?.find((step) => step.status === 'error')?.label || ''
  const priceMissing = !!selectedRegion && (state.billing === 'payg' ? hourlyPrice == null : termPrice == null)
  const planBlocked = !selectedRegion || regionsLoading || priceMissing
  const credToneClass = credTone === 'success' ? 'text-success' : credTone === 'error' ? 'text-error' : 'text-foreground-muted'

  useEffect(() => {
    // 目录到达或切换线路 / 计费方式后，当前地域若不在可选列表里，高亮会落到第一项，
    // 但 state.region 还是旧值；这里把真正选中的那项写回，避免弹窗与后端读到两个地域。
    if (!currentRegions?.length) return
    if (currentRegions.some((r) => r.id === state.region)) return
    patch({ region: currentRegions[0].id })
  // patch 每次渲染都是新函数，这里只按目录与选中地域对齐。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentRegions, state.region])

  useEffect(() => {
    if (state.step !== 5) return
    let alive = true
    setRegionsLoading(true)
    setCatalogError('')
    void apiGet<{ ok: boolean; error?: unknown; cn?: Catalog['cn']; oversea?: Catalog['oversea'] }>('/api/relay/agent/setup-regions')
      .then((reply) => {
        if (!alive) return
        if (reply.ok && reply.cn && reply.oversea) {
          setCatalog({ cn: reply.cn, oversea: reply.oversea })
          return
        }
        setCatalogError(replyErrorText(reply, '地域和价格没取到，请重试'))
        setCatalog({ cn: { PrePaid: [], PostPaid: [] }, oversea: { PrePaid: [], PostPaid: [] } })
      })
      .catch(() => { if (alive) { setCatalogError('读不到本机地域查询口，请确认 DSH 开着后重试'); setCatalog({ cn: { PrePaid: [], PostPaid: [] }, oversea: { PrePaid: [], PostPaid: [] } }) } })
      .finally(() => { if (alive) setRegionsLoading(false) })
    return () => { alive = false }
  }, [state.step])

  const loadRegions = async () => {
    setRegionsLoading(true)
    setCatalogError('')
    try {
      const reply = await apiGet<{ ok: boolean; error?: unknown; cn?: Catalog['cn']; oversea?: Catalog['oversea'] }>('/api/relay/agent/setup-regions')
      if (reply.ok && reply.cn && reply.oversea) setCatalog({ cn: reply.cn, oversea: reply.oversea })
      else {
        setCatalogError(replyErrorText(reply, '地域和价格没取到，请重试'))
        setCatalog({ cn: { PrePaid: [], PostPaid: [] }, oversea: { PrePaid: [], PostPaid: [] } })
      }
    } catch {
      setCatalogError('读不到本机地域查询口，请确认 DSH 开着后重试')
      setCatalog({ cn: { PrePaid: [], PostPaid: [] }, oversea: { PrePaid: [], PostPaid: [] } })
    } finally {
      setRegionsLoading(false)
    }
  }

  const runBillingFlow = () => {
    setBalanceChecked(false)
    if (state.billing !== 'payg') { setBalanceChecked(true); return }
    void apiGet<{ ok: boolean; balance?: number; code?: string }>('/api/relay/agent/setup-balance')
      .then((reply) => {
        if (reply.ok && typeof reply.balance === 'number') { setBalance(reply.balance); setBalanceCode('') }
        else { setBalance(null); setBalanceCode(reply.code || 'network') }
      })
      .catch(() => { setBalance(null); setBalanceCode('network') })
      .finally(() => setBalanceChecked(true))
  }

  useEffect(() => {
    if (state.step === 6) {
      runBillingFlow()
      // 回第六步展示订单号时，页面自己没写过云侧字段，得从 setup-state 读后端真实值。
      void apiGet<StateReply>('/api/relay/agent/setup-state')
        .then((reply) => {
          if (!reply.ok || !reply.state) return
          const saved = reply.state
          patch({
            orderId: saved.orderId || '',
            instanceId: saved.instanceId || '',
            imageId: saved.imageId || '',
            serverIp: saved.serverIp || '',
            frpPorts: saved.frpPorts || state.frpPorts,
          })
        })
        .catch(() => {})
    }
  // 只在进入第 7 步时跑一次，模式变化由用户点「重新检查」触发。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.step])

  useEffect(() => {
    if (state.step !== 6 && state.step !== 7) return
    let alive = true
    let timer = 0
    let inFlight = false
    const fetchState = async () => {
      if (!alive || inFlight) return ''
      inFlight = true
      let status = ''
      try {
        const reply = await apiGet<{ ok: boolean; state?: typeof deployState; logs?: string[] }>('/api/relay/agent/setup-deploy', { timeoutMs: 8000 })
        if (!alive) return ''
        if (reply.ok && reply.state) {
          setDeployState(reply.state)
          setDeployLogs(Array.isArray(reply.logs) ? reply.logs : [])
          setDeployPollError('')
          status = reply.state.status
          // 自愈：付款页包年包月，部署停在 idle 但 instance 还没建（如自动下单只跑了一半），
          // 没有报错时就再推一次下单，别让流程卡在「日志停住、订单没生成」。10 秒防抖，
          // 且不在下单进行中（orderRequested）时才推。
          if (state.step === 6 && state.billing === 'five-years' && status === 'idle'
            && !reply.state.error && !reply.state.notice
            && !reply.state.steps?.find((s: { id: string; status: string }) => s.id === 'instance' && s.status === 'done')
            && !orderRequested.current && Date.now() - lastAutoOrderKick.current > 10_000) {
            lastAutoOrderKick.current = Date.now()
            void startOrder()
          }
        } else {
          setDeployPollError('连不上本机，请确认 DSH 开着后重试')
        }
      } catch {
        if (alive) setDeployPollError('连不上本机，请确认 DSH 开着后重试')
      } finally {
        inFlight = false
      }
      return status
    }
    const tick = async () => {
      if (!alive) return
      await fetchState()
      if (!alive) return
      // 状态口只读；等付款的阿里云查询交给后台每分钟一次和「我已付款」的 POST。后台标签页仍降频。
      const delay = document.hidden ? 30_000 : 2_000
      timer = window.setTimeout(() => { void tick() }, delay)
    }
    void tick()
    return () => { alive = false; window.clearTimeout(timer) }
  }, [state.step])

  // 填凭证那张图盯着本机预取：CLI 没准备好时先别让人白填，失败给重试入口。
  // 进这张图时若 CLI 还没就绪，主动触发一次预取 —— 覆盖「刷新后恢复到第五步」「dev 跳步」，
  // 这些路径不会经过第二步那次触发，否则用户会在这一页无限等一个永远不会开始的下载。
  useEffect(() => {
    if (state.step !== 4 || shotIndex !== 5) { setPrepareHint({ text: '', failed: false }); return }
    let alive = true
    const load = async () => {
      try {
        const reply = await apiGet<{ ok: boolean; state?: { cli?: { status?: string; detail?: string } } }>('/api/relay/agent/setup-prepare', { timeoutMs: 5000 })
        if (!alive || !reply.state?.cli) return
        const cli = reply.state.cli
        if (cli.status === 'downloading') setPrepareHint({ text: '本机 CLI 正在后台准备，稍等几秒再点「下一张」。', failed: false })
        else if (cli.status === 'failed') setPrepareHint({ text: `本机 CLI 准备失败：${cli.detail || '未知原因'}`, failed: true })
        else if (cli.status === 'idle') {
          // 从没开始过：这一页主动启动，别等第二步那次（刷新恢复时不会重放）。
          if (!prepareKicked.current) {
            prepareKicked.current = true
            void apiPost('/api/relay/agent/setup-prepare', {}, { timeoutMs: 5000 }).catch(() => {})
          }
          setPrepareHint({ text: '正在后台准备本机 CLI，稍等几秒。', failed: false })
        }
        else setPrepareHint({ text: '', failed: false })
      } catch { /* 读不到预取状态就不提示 */ }
    }
    void load()
    const timer = window.setInterval(() => { void load() }, 5000)
    return () => { alive = false; window.clearInterval(timer) }
  }, [state.step, shotIndex])

  const retryPrepare = () => {
    prepareKicked.current = false
    void apiPost('/api/relay/agent/setup-prepare', {}, { timeoutMs: 5000 }).catch(() => {})
    setPrepareHint({ text: '已重新开始准备本机环境，稍等几秒。', failed: false })
  }

  // 订单号由后端写进 setup 状态，下单完成后拉一次补到页面上。
  useEffect(() => {
    if (state.step !== 6 || state.billing !== 'five-years') return
    if (!deployState || !['idle', 'awaiting-payment', 'done'].includes(deployState.status)) return
    void apiGet<StateReply>('/api/relay/agent/setup-state')
      .then((reply) => {
        const orderId = reply.ok ? reply.state?.orderId : ''
        if (orderId && stepRef.current === 6) patch({ orderId })
      })
      .catch(() => {})
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.step, state.billing, deployState?.status])

  // 包年包月进这一页就自动生成未支付订单；按量付费不生成订单。
  useEffect(() => {
    if (state.step !== 6 || state.billing !== 'five-years') return
    if (orderStarted.current) return
    orderStarted.current = true
    void startOrder()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.step, state.billing])

  useEffect(() => {
    if (state.step !== 7 || !deployState) return
    const done = deployState.steps?.filter((s) => s.status === 'done').length || 0
    const key = `${deployState.status}:${done}:${deployState.error}:${deployState.notice}`
    if (key === lastDeployNotice.current) return
    lastDeployNotice.current = key
    const positiveNotice = POSITIVE_NOTICES.some((prefix) => (deployState.notice || '').startsWith(prefix))
    const cleanDone = deployState.status === 'done' && !deployState.error
    const cleanIdle = deployState.status === 'idle' && !deployState.error && !deployState.notice
    if (positiveNotice || cleanDone || cleanIdle) setNotifyStatus('')
    // 还没开跑（idle 且干净）不是卡住：直接返回，别把「开始部署」之前的状态当成故障通知 AI。
    if (cleanIdle) return
    if (deployState.status === 'done') {
      void apiGet<StateReply>('/api/relay/agent/setup-state')
        .then((reply) => {
          if (!reply.ok || !reply.state) return
          // 用户可能已经点下一步或重新走一遍，迟到的响应不能再把人拉回这一步。
          if (stepRef.current !== 7) return
          const saved = reply.state
          patch({ step: 7, region: saved.region, billing: saved.billing, scope: saved.scope, bandwidth: saved.bandwidth, term: saved.term, serverIp: saved.serverIp, frpPorts: saved.frpPorts, sessionId: saved.sessionId })
        })
        .catch(() => {})
      if (cleanDone) return
    } else if (positiveNotice) {
      return
    }
    // 后端在失败/长等待时已直接通知 AI；这里只补页面独家看到的卡住形态，同一段错误不重复打扰。
    if (deployState.status === 'running' && !deployState.notice) return
    // 失败后重试会把 error 清掉、保留 notice；只取 notice 才能让同一段错误在 error→running 时正文不变。
    const detail = deployState.notice || deployState.error
    const message = detail
      ? `第八步自动化更新（已完成 ${done}/${deployState.steps?.length || 6} 步，状态 ${deployState.status}）：${detail}。详情里的 IP / 订单号只用于修复，不要复述进对话或反馈。`
      : `第八步自动化卡住（已完成 ${done}/${deployState.steps?.length || 6} 步，状态 ${deployState.status}），请看一眼。`
    void notifyFailure(message)
  // notifyFailure 每次渲染都是新函数，这里只在关键字段变化时通知。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.step, deployState?.status, deployState?.steps?.filter((s) => s.status === 'done').length, deployState?.error, deployState?.notice])

  // 进第 8 步就自动开跑：按量付费没有任何已完成步骤，也必须自动开始，不能等用户点。
  useEffect(() => {
    if (state.step !== 7 || !deployState || deployState.status !== 'idle') return
    if (!deployState.steps?.some((s) => s.status === 'pending')) return
    if (deployingRef.current) return
    if (autoContinue.current) return
    autoContinue.current = true
    deployingRef.current = true
    void apiPost<{ ok: boolean; state?: typeof deployState }>('/api/relay/agent/setup-deploy', {}, { timeoutMs: 30 * 60_000 })
      .then((reply) => { if (reply.ok && reply.state) setDeployState(reply.state) })
      .catch(() => {})
      .finally(() => { autoContinue.current = false; deployingRef.current = false })
  }, [state.step, deployState?.status, deployState?.steps?.map((s) => s.status).join(',')])

  /** 第 7 步「生成订单」：后端只跑到下单就停，包年包月会停在等待付款。 */
  const startOrder = async () => {
    if (orderRequested.current) return
    orderRequested.current = true
    setOrderRunning(true)
    try {
      // 页面可能重走到付款这步，而部署状态还留着上一次的「全部完成」；那种旧 done 会让下单口
      // 直接返回旧状态、orderId 一直是空，按钮看着没反应。下单前自己判：部署说完成、但这次
      // 一个机器/IP/订单产物都没有，就是旧账，先 reset 清掉再下单（reset 是老接口，一直都有）。
      let stale = false
      try {
        const [deployReply, setupReply] = await Promise.all([
          apiGet<{ ok: boolean; state?: { status?: string } }>('/api/relay/agent/setup-deploy', { timeoutMs: 5000 }),
          apiGet<{ ok: boolean; state?: { instanceId?: string; serverIp?: string; orderId?: string } }>('/api/relay/agent/setup-state', { timeoutMs: 5000 }),
        ])
        const s = setupReply.state || {}
        stale = deployReply.state?.status === 'done'
          && !s.instanceId && !s.serverIp && !s.orderId
      } catch { /* 读不到就不猜，照常下单 */ }
      if (stale) {
        const reset = await apiPost<{ ok: boolean; state?: typeof deployState }>(
          '/api/relay/agent/setup-deploy', { action: 'reset' }, { timeoutMs: 10000 },
        )
        if (reset.ok && reset.state) setDeployState(reset.state)
      }
      const reply = await apiPost<{ ok: boolean; state?: typeof deployState }>(
        '/api/relay/agent/setup-deploy', { action: 'order' }, { timeoutMs: 20 * 60_000 },
      )
      if (reply.ok && reply.state) setDeployState(reply.state)
    } catch {
      setDeployPollError('生成订单的请求中断了；进度会自动刷新，一直不动就点「重新生成订单」。')
    } finally {
      orderRequested.current = false
      setOrderRunning(false)
    }
  }

  const retryOrder = () => {
    orderStarted.current = true
    void startOrder()
  }

  /** 用户点了「我已付款」：让后端复核一次订单状态。 */
  const checkPayment = async () => {
    if (paymentChecking) return
    setPaymentChecking(true)
    try {
      const reply = await apiPost<{ ok: boolean; state?: typeof deployState }>(
        '/api/relay/agent/setup-deploy', { action: 'check-payment' }, { timeoutMs: 60_000 },
      )
      if (reply.ok && reply.state) setDeployState(reply.state)
    } catch { /* 轮询会补上最新状态 */ } finally {
      setPaymentChecking(false)
    }
  }

  const deployNext = async () => {
    if (deployingRef.current) return
    deployingRef.current = true
    setDeploying(true)
    try {
      const reply = await apiPost<{ ok: boolean; state?: typeof deployState }>('/api/relay/agent/setup-deploy', {})
      if (reply.ok && reply.state) {
        setDeployState(reply.state)
      }
    } catch (error) {
      notifyFailure(`触发自动化部署失败：${errorText(error)}`)
    } finally {
      deployingRef.current = false
      setDeploying(false)
    }
  }

  const retryDeployPoll = async () => {
    try {
      const reply = await apiGet<{ ok: boolean; state?: typeof deployState }>('/api/relay/agent/setup-deploy', { timeoutMs: 8000 })
      if (reply.ok && reply.state) { setDeployState(reply.state); setDeployPollError('') }
      else setDeployPollError('连不上本机，请确认 DSH 开着后重试')
    } catch {
      setDeployPollError('连不上本机，请确认 DSH 开着后重试')
    }
  }

  const notifyFailure = async (message: string, manual = false) => {
    // 部署口是已验证可达的本机口，先走它；旧通知口只在热重载残留时作兜底。
    // 只看 delivered，不看 ok——没有盯流程会话时后端也会回 ok:true。
    // duplicate 不能当成送达：它只表示「这段正文通知过」，可那条会话可能已经被删/失效。
    // 会话失效时同一错误重发会一直撞 duplicate，页面却以为 AI 收到了，无人接手。
    // 这里用 manual=true 补投一次（后端手动呼救不受正文去重限制），确保能叫醒当前会话。
    try {
      const reply = await apiPost<{ ok: boolean; delivered?: boolean; reason?: string }>('/api/relay/agent/setup-deploy', { action: 'notify', notice: message, manual })
      if (reply.ok && reply.delivered) {
        setNotifyStatus('已把情况发给 AI。回 DSH 工作区里那条一键搭建对话看原因和处理，页面会自动刷新进度。')
        setAiLost(false)
        return
      }
      if (reply.ok && reply.reason === 'duplicate' && !manual) {
        const repush = await apiPost<{ ok: boolean; delivered?: boolean; reason?: string }>('/api/relay/agent/setup-deploy', { action: 'notify', notice: message, manual: true })
        if (repush.ok && repush.delivered) {
          setNotifyStatus('已把情况发给 AI。回 DSH 工作区里那条一键搭建对话看原因和处理，页面会自动刷新进度。')
          setAiLost(false)
          return
        }
        setNotifyStatus('AI 当前不在。回 DSH 工作区打开（或重新开启）那条一键搭建对话，再点一次「叫 AI 看看」。')
        await recoverAiLink(message)
        return
      }
      const fallback = await apiPost<{ ok: boolean; delivered?: boolean }>('/api/relay/agent/setup-notify', { notice: message })
      if (fallback.ok && fallback.delivered) {
        setNotifyStatus('已把情况发给 AI。回 DSH 工作区里那条一键搭建对话看原因和处理，页面会自动刷新进度。')
        setAiLost(false)
        return
      }
      await recoverAiLink(message)
    } catch {
      await recoverAiLink(message)
    }
  }

  // 通知发不出去（会话被删/失效）：自动重建一次会话并补发，尽量不让用户回来点两次。
  // launchConversation(true) 只建会话发首句、不会再调 notifyFailure，所以不会递归。
  const recoverAiLink = async (message: string) => {
    if (autoRelaunched.current) {
      setNotifyStatus('AI 当前不在。回 DSH 工作区打开（或重新开启）那条一键搭建对话，再点一次「叫 AI 看看」。')
      setAiLost(true)
      return
    }
    autoRelaunched.current = true
    setNotifyStatus('盯流程会话没连上，正在自动重建并补发…')
    try {
      const ok = await launchConversation(true)
      if (ok) {
        const again = await apiPost<{ ok: boolean; delivered?: boolean }>('/api/relay/agent/setup-deploy', { action: 'notify', notice: message, manual: true })
        if (again.ok && again.delivered) {
          setNotifyStatus('已自动重建盯流程会话并把情况发给 AI，回 DSH 工作区那条一键搭建对话看处理。')
          setAiLost(false)
          return
        }
      }
    } catch { /* 落到下面的手动提示 */ }
    setNotifyStatus('自动重建会话也没成功。回 DSH 工作区手动开一条一键搭建对话，再点一次「叫 AI 看看」。')
    setAiLost(true)
  }

  const launchConversation = async (force = false) => {
    // 双击第一步或从后面回退再点时，已有会话就复用；并发中的那一发也不再另建会话。
    if (launching.current) return false
    if (!force && sessionCreatedHere.current && state.sessionId) return true
    launching.current = true
    setAiConnecting(true)
    try {
      const ids = selectedWorkspace && selectedModel
        ? { workspaceId: selectedWorkspace, modelId: selectedModel }
        : await loadOptions()
      if (!ids) return false
      const [provider, ...rest] = ids.modelId.split('/')
      const reply = await apiPost<{ ok: boolean; sessionId?: string; error?: { message?: string } }>('/api/relay/agent/ai-launch', {
        workspaceId: ids.workspaceId,
        provider,
        model: rest.join('/'),
        prompt: LAUNCH_PROMPT,
      })
      if (!reply.ok || !reply.sessionId) {
        setLaunchError(`开启盯流程的对话失败：${reply.error?.message || '启动失败'}`)
        return false
      }
      patch({ sessionId: reply.sessionId })
      sessionCreatedHere.current = true
      setLaunchError('')
      return true
    } catch (error) {
      setLaunchError(`开启盯流程的对话失败：${errorText(error)}`)
      return false
    } finally {
      launching.current = false
      setAiConnecting(false)
    }
  }

  const relaunchSession = async () => {
    if (relaunching) return
    setRelaunching(true)
    setNotifyStatus('正在重新开启对话…')
    try {
      const ok = await launchConversation(true)
      if (!ok) {
        setNotifyStatus('重新开启对话失败，请回 DSH 手动开一条')
        return
      }
      setAiLost(false)
      setNotifyStatus('已重新开启对话，再点一次「叫 AI 看看」')
    } finally {
      setRelaunching(false)
    }
  }

  const advance = (regionOverride?: string) => {
    if (state.step >= STEPS.length - 1) return
    if (state.step === 5 && catalogError) return
    if (state.step === 1) {
      void launchConversation().then((started) => {
        if (!started) return
        patch({ step: 2 })
      })
      return
    }
    const step = state.step + 1
    patch({
      step,
      done: step === STEPS.length - 1,
      region: regionOverride || (step === 5 && !state.region ? 'cn-chengdu' : state.region),
    })
  }
  const next = () => {
    if (state.step === 4 && shotIndex < SHOTS.length) {
      if (shotIndex === 5) {
        if (!accessKeyId.trim() || !accessKeySecret.trim()) {
          setCredStatus('请先填写 AccessKey ID 和 Secret')
          setCredTone('error')
          return
        }
        void checkCredentialAndAdvance()
        return
      }
      if (shotIndex === SHOTS.length - 1) {
        // 凭证在第 6 张已经验过；这里验的是刚勾完的六个策略，不是再验一遍凭证。
        if (!credVerified.current) {
          setShotIndex(5)
          setCredStatus('请先把这一页的 AccessKey 填好并完成检测，再回来继续')
          setCredTone('error')
          return
        }
        void checkPermissionsAndAdvance()
        return
      }
      setShotIndex((index) => index + 1)
      return
    }
    if (state.step === 2) {
      setRealNameDialog(true)
      return
    }
    if (state.step === 5) {
      if (catalogError || regionsLoading || noRegions) return
      setPlanDialog(true)
      return
    }
    if (state.step === 6 && state.billing === 'payg' && !paygBalanceOk) return
    advance()
  }

  const prevShot = () => setShotIndex((index) => Math.max(0, index - 1))

  const goBackTo = (index: number) => {
    if (index >= state.step || index > maxStep) return
    patch({ step: index, done: false })
    if (index === 4) setShotIndex(5)
  }

  const backToCredential = () => {
    setShotIndex(5)
    patch({ step: 4, done: false })
    setCredStatus('把新的 AccessKey ID 和 Secret 重新贴进来，再点「下一张」。')
    setCredTone('info')
  }

  const restart = async () => {
    // 先结束上一轮盯流程的会话；归档口不可用（旧宿主）时也不能挡住重置。
    try { await apiPost('/api/relay/agent/setup-session-archive', {}, { timeoutMs: 5000 }) } catch { /* 尽力而为 */ }
    setShotIndex(0)
    setAccessKeyId(DEV_CREDENTIAL.id)
    setAccessKeySecret(DEV_CREDENTIAL.secret)
    setCredStatus('')
    setCredTone('info')
    setCredInvalid(false)
    credVerified.current = false
    setPermChecks([])
    orderStarted.current = false
    orderRequested.current = false
    autoAdvance.current = ''
    sessionCreatedHere.current = false
    reportedStep.current = -1
    setLaunchError('')
    setAiLost(false)
    setNotifyStatus('')
    setDeployPollError('')
    lastDeployNotice.current = ''
    autoContinue.current = false
    maxStepRef.current = 0
    setMaxStep(0)
    try { localStorage.setItem(MAX_KEY, '0') } catch { /* 隐私模式 */ }
    setIntroExpanded(false)
    patch({ step: 0, done: false, instanceId: '', orderId: '', imageId: '', serverIp: '', sessionId: '' })
    void apiPost<{ ok: boolean; state?: typeof deployState; error?: { message?: string } }>('/api/relay/agent/setup-deploy', { action: 'reset' })
      .then((reply) => {
        if (reply.ok && reply.state) { setDeployState(reply.state); return }
        // 有步骤正在跑时后端会拒绝重置：如实告诉用户，别让界面假装已重来、后台却还在跑旧的。
        setNotifyStatus(`重置没成功：${reply.error?.message || '可能有步骤还在执行，稍等它结束再点重新走一遍。'}`)
      })
      .catch(() => { setNotifyStatus('重置没成功：连不上本机，请确认 DSH 开着后重试。') })
  }

  const writeCredential = async (): Promise<boolean> => {
    if (!accessKeyId.trim() || !accessKeySecret.trim()) {
      setCredStatus('请先填写 AccessKey ID 和 Secret')
      setCredTone('error')
      return false
    }
    setCredInvalid(false)
    setCredStatus('写入中…')
    setCredTone('info')
    try {
      const reply = await apiPost<{ ok: boolean; error?: { message?: string } }>('/api/relay/agent/aliyun-credential', {
        accessKeyId: accessKeyId.trim(),
        accessKeySecret: accessKeySecret.trim(),
        regionId: state.region || 'cn-chengdu',
        profileName: 'opc-test',
      }, { timeoutMs: 30_000 })
      if (!reply.ok) throw new Error(reply.error?.message || '写入失败')
      setCredStatus('已写入本机 CLI 配置')
      setCredTone('success')
      return true
    } catch (error) {
      const message = `写入阿里云 CLI 凭证失败：${errorText(error)}`
      setCredStatus(message)
      setCredTone('error')
      notifyFailure(message)
      return false
    }
  }

  const verifyCredential = async (): Promise<boolean> => {
    setCredStatus('正在验证凭证…')
    setCredTone('info')
    setCredInvalid(false)
    try {
      // 只验凭证本身：GetCallerIdentity 不需要业务权限，新建子账号也能过；余额留给后面。
      const reply = await apiGet<{ ok: boolean; identity?: boolean; code?: string; error?: { message?: string } }>('/api/relay/agent/setup-balance?mode=identity', { timeoutMs: 30_000 })
      if (reply.ok && reply.identity) {
        setCredStatus('凭证可用')
        setCredTone('success')
        return true
      }
      const detail = reply.error?.message || '凭证暂时没能验证'
      if (reply.code === 'cli-missing') {
        // 真的是 CLI 跑不起来：当场重新触发后台准备，让它自己下载，不让人干等或退回第二步。
        prepareKicked.current = false
        void apiPost('/api/relay/agent/setup-prepare', {}, { timeoutMs: 5000 }).catch(() => {})
        setPrepareHint({ text: '本机 CLI 没就绪，已重新开始准备；等它就绪后再点「下一张」。', failed: false })
        setCredStatus(`本机 CLI 还没准备好：${detail}`)
        setCredTone('error')
        return false
      }
      if (reply.code === 'invalid-credential') {
        setCredStatus(`凭证无效：${detail}`)
        setCredTone('error')
        setCredInvalid(true)
        return false
      }
      if (reply.code === 'forbidden') {
        setCredStatus(`凭证已写入，但缺少查询余额的权限：${detail}。按图把 BSS 只读权限补上再继续。`)
        setCredTone('error')
        return true
      }
      setCredStatus(`暂时没验证成功（${detail}），可以先继续，不影响流程。`)
      setCredTone('info')
      return true
    } catch (error) {
      setCredStatus(`暂时连不上验证口（${errorText(error)}），可以先继续，不影响流程。`)
      setCredTone('info')
      return true
    }
  }

  /** 填完凭证点「下一张」：当场写进本机 CLI 并做只读验证，过了才往下翻。 */
  const checkCredentialAndAdvance = async () => {
    if (credChecking) return
    setCredChecking(true)
    setCredInvalid(false)
    setCredStatus('正在检测凭证…')
    setCredTone('info')
    try {
      if (!(await writeCredential())) return
      if (!(await verifyCredential())) return
      setAccessKeySecret('')
      credVerified.current = true
      setShotIndex((index) => index + 1)
    } finally {
      setCredChecking(false)
    }
  }

  /** 勾完策略点「下一步」：用只读请求把六个产品权限验一遍，缺了停在这页列出来。 */
  const checkPermissionsAndAdvance = async () => {
    if (permChecking) return
    setPermChecking(true)
    setPermChecks([])
    try {
      const reply = await apiGet<{ ok: boolean; checks?: { id: string; label: string; ok: boolean; code?: string; detail: string }[] }>(
        `/api/relay/agent/setup-permissions?region=${encodeURIComponent(state.region || 'cn-chengdu')}`,
        { timeoutMs: 30_000 },
      )
      const checks = reply.checks || []
      setPermChecks(checks)
      if (reply.ok) { advance(); return }
      const missing = checks.filter((check) => !check.ok)
      const denied = missing.filter((check) => check.code === 'denied')
      const oss = missing.filter((check) => check.code === 'oss-disabled')
      const cliMissing = missing.filter((check) => check.code === 'cli-missing')
      const reason = denied.length
        ? `缺权限：${denied.map((check) => check.label).join('、')}`
        : oss.length
          ? 'OSS 服务还没开通'
          : cliMissing.length
            ? '本机 CLI 还没装好，正在后台准备，稍等再点下一步'
            : '网络不通，先重试一次'
      void notifyFailure(`第 4 步权限自检没通过（${reason}）。`, true)
    } catch {
      setPermChecks([{ id: 'network', label: '权限检查', ok: false, detail: '连不上本机检查口，稍后重试' }])
    } finally {
      setPermChecking(false)
    }
  }

  return (
    <main className="min-h-screen bg-background px-4 py-10 text-sm">
      <div className="mx-auto w-full max-w-6xl">
        {aiLost ? (
          <div className="mb-6 rounded-xl border border-error bg-background p-4 text-sm">
            <p className="text-error">故障通知没送到 AI（对话可能被删了，或 DSH 暂时没响应）。</p>
            <button
              type="button"
              disabled={relaunching}
              onClick={() => { void relaunchSession() }}
              className="mt-3 rounded-lg border border-border px-4 py-2 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {relaunching ? '正在开启…' : '重新开启对话'}
            </button>
          </div>
        ) : null}

        <div className="mb-6 overflow-hidden rounded-xl border border-border bg-background px-4 py-3">
          <div className="flex items-center justify-between gap-2">
            {STEPS.map((_, i) => {
              const clickable = i < state.step && i <= maxStep
              return (
                <div key={i} className="flex min-w-0 flex-1 items-center gap-2">
                  <button
                    type="button"
                    disabled={!clickable}
                    onClick={() => goBackTo(i)}
                    aria-label={`回到第 ${i + 1} 步：${STEPS[i]}`}
                    className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs font-medium ${i <= state.step ? 'bg-primary text-primary-foreground' : 'bg-border text-foreground-muted'} ${clickable ? 'cursor-pointer hover:opacity-80' : 'cursor-default'}`}
                  >
                    {i + 1}
                  </button>
                  {i < STEPS.length - 1 ? <span className={`hidden h-0.5 flex-1 sm:block ${i < state.step ? 'bg-primary' : 'bg-border'}`} /> : null}
                </div>
              )
            })}
          </div>
        </div>

        <section className="rounded-2xl border border-border bg-background p-8 shadow-xl">
          <div className="min-h-72 space-y-5 text-base">
            {state.step === 0 && (
              <>
                <div className="space-y-5">
                  <button
                    type="button"
                    onClick={() => setIntroExpanded((expanded) => !expanded)}
                    className="relative flex w-full items-center justify-center rounded-t-2xl bg-background-muted pt-6 pb-3 text-foreground-muted transition-colors hover:text-foreground-strong"
                  >
                    <span className="absolute inset-x-0 top-0 mx-auto h-4 w-40 rounded-b-2xl border-x border-b border-border bg-background" />
                    <span className="text-sm font-semibold text-error">{introExpanded ? '点击收起说明' : '想了解更多，建议你点我'}</span>
                  </button>
                  {introExpanded && (
                    <div className="space-y-5">
                <div className="overflow-hidden rounded-lg border border-border">
                  <img src={serverPitch} alt="为什么要配置一台自己的服务器：阿里云服务器归你所有，价格实惠，5 年 168 元；每月免费 20G 流量，超出 8 毛/G；大厂 BGP 网络，至高 200Mbps；带宽 1Mbps 往上可选" className="block w-full" />
                </div>
                <div className="rounded-xl border border-border p-4 text-left">
                  <span className="block text-base font-medium text-foreground-strong">关于服务器</span>
                  <div className="mt-3 overflow-hidden rounded-lg border border-border">
                    <img src={serverSpec} alt="2 核 0.5G 内存、1G ESSD 硬盘、至高 200Mbps 带宽；服务器只给你一个人用，整个流程都在你自己的账号下操作，密钥只留在本机" className="block w-full" />
                  </div>
                </div>
                <div className="rounded-xl border border-border p-4 text-left">
                  <p className="text-base font-medium text-foreground-strong">
                    关于费用<span className="font-semibold text-error">（钱都交给阿里云，我们一分不收）</span>
                  </p>
                  <div className="mt-3 overflow-hidden rounded-lg border border-border">
                    <img src={billingPlans} alt="包年包月：1 个月 9 元、1 年 71.4 元、2 年 120.6 元、3 年 140.58 元、5 年 168 元；按量付费需预充值 100 元，余额可提现、不用可退款；不满意可在阿里云「费用与成本 - 资源退订」申请退款" className="block w-full" />
                  </div>
                </div>
                <div className="rounded-xl border border-border p-4 text-left">
                  <p className="text-base font-medium text-foreground-strong">
                    流量<span className="font-semibold">（在配置流程中你可以选择国内或者海外的服务器，流量超出计费都一样，都是 0.8 元/G）</span>
                  </p>
                  <div className="mt-3 overflow-hidden rounded-lg border border-border">
                    <img src={networkPlans} alt="国内线路每月免费 20G、海外线路每月免费 200G、超额流量 0.8 元/GB" className="block w-full" />
                  </div>
                  <p className="mt-3 text-xs text-foreground-muted">用得越多单价越低，超出部分按阶梯计费，流量大的话会更便宜。</p>
                </div>
                    </div>
                  )}
                </div>
                <div className="rounded-xl border border-border p-4 text-left">
                  <p className="text-base font-medium text-foreground-strong">接下来要做的</p>
                  <div className="mt-4 overflow-hidden rounded-lg border border-border">
                    <img src={aliyunFlow} alt="1 注册账号、2 实名认证、3 建临时子账号、4 付款由用户手动完成；5 选地域、6 建机器、7 装服务、8 专属线路由网页与 AI 自动完成" className="block w-full" />
                  </div>
                  <p className="mt-3 text-xs leading-6 text-foreground-muted">前四步由你点一下，后四步由网页和 AI 完成；临时子账号用完就删。先看清楚，再决定要不要往下走。</p>
                </div>
              </>
            )}

            {state.step === 1 && (
              <>
                <p className="leading-7 text-foreground-muted">请选择一个工作区和模型，让你的 AI 全程盯着这次配置。</p>
                {optionsLoading ? <p className="text-sm text-foreground-muted">正在读取工作区和模型…</p> : null}
                {launchError ? (
                  <div className="rounded-lg border border-error p-3 text-sm text-error">
                    <p>{launchError}</p>
                    <button type="button" className="mt-2 rounded-lg border border-border px-4 py-2" onClick={() => { void loadOptions() }}>重新读取</button>
                  </div>
                ) : null}
                <div className="grid gap-4 sm:grid-cols-2">
                  <label className="block rounded-lg border border-border p-4 text-sm">
                    <span className="mb-2 block font-medium text-foreground-strong">工作区</span>
                    <select
                      className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm"
                      value={selectedWorkspace}
                      onChange={(event) => setSelectedWorkspace(event.target.value)}
                    >
                      {!options?.workspaces?.length ? <option value="">暂无可用工作区</option> : null}
                      {options?.workspaces?.map((workspace) => {
                        const key = workspace.workspaceId || workspace.path || workspace.title
                        return <option key={key} value={key}>{workspaceLabel(workspace.title || '', workspace.path || key)}</option>
                      })}
                    </select>
                  </label>
                  <label className="block rounded-lg border border-border p-4 text-sm">
                    <span className="mb-2 block font-medium text-foreground-strong">模型</span>
                    <select
                      className="w-full rounded-lg border border-border bg-background px-3 py-2 text-sm"
                      value={selectedModel}
                      onChange={(event) => setSelectedModel(event.target.value)}
                    >
                      {!options?.models?.length ? <option value="">暂无可用模型</option> : null}
                      {options?.models?.flatMap((group) => group.models.map((item) => (
                        <option key={`${group.provider}/${item.id}`} value={`${group.provider}/${item.id}`}>
                          {group.displayName} · {item.name}
                        </option>
                      )))}
                    </select>
                  </label>
                </div>
                <p className="text-sm text-foreground-muted">点「开启对话并下一步」会把对话建在「{selectedWorkspaceTitle || '所选工作区'}」；如果那边没看到，先刷新一下 DSH 的会话列表。</p>
              </>
            )}

            {state.step === 2 && (
              <>
                {state.sessionId ? (
                  <p className="rounded-lg bg-background-muted p-3 text-sm text-foreground-muted">跟踪对话已创建，在「{selectedWorkspaceTitle || '所选工作区'}」工作区里查看。</p>
                ) : null}
                <p>这一步需要你打开并进入阿里云网站。如果还没有注册，就先去注册并完成实名；如果已经注册过，就直接登录，然后回到这个页面。</p>
                <div className="flex justify-center py-2">
                  <a className="inline-flex items-center justify-center rounded-lg bg-primary px-10 py-4 text-base font-medium text-primary-foreground" href={LOGIN_LINK} target="_blank" rel="noreferrer">点我跳转阿里云</a>
                </div>
              </>
            )}

            {state.step === 3 && (
              <>
                <div className="flex justify-center pt-2">
                  <img className="h-40 w-40 object-contain" src={referralPenguin} alt="戴着礼帽和墨镜、比心感谢的企鹅" />
                </div>
                <p className="pt-3 leading-7 text-foreground-muted">如果方便的话，想麻烦你再帮我点一下下面这个链接。点不点都完全可以，由你自己决定。如果你点了，阿里云那边会把你和我算作推广关系，你之后在阿里云的消费，我能拿到一点点分成；对你这边不会有任何影响，价格、功能都一样，也不会多花钱。</p>
                <div className="flex justify-center py-2">
                  <a className="inline-flex items-center justify-center rounded-lg bg-primary px-10 py-4 text-base font-medium text-primary-foreground" href={LINK} target="_blank" rel="noreferrer">点一下我然后再回来</a>
                </div>
              </>
            )}

            {state.step === 4 && (
              <>
                {shotIndex < SHOTS.length && (
                  <>
                    <div className="flex items-center justify-between gap-3">
                      <p className="text-base font-medium text-foreground-strong">{SHOTS[shotIndex][0]}</p>
                      <span className="text-xs text-foreground-muted">{shotIndex + 1} / {SHOTS.length}</span>
                    </div>
                    <button type="button" aria-label="点击放大截图" className="block w-full cursor-zoom-in" onClick={() => setZoom(SHOTS[shotIndex][1])}>
                      <img className="mx-auto block max-w-full rounded-lg border border-border object-contain" src={SHOTS[shotIndex][1]} alt={SHOTS[shotIndex][0]} />
                    </button>
                    {SHOTS[shotIndex][2] ? <p className="leading-7 text-foreground-muted">{SHOTS[shotIndex][2]}</p> : null}
                  </>
                )}
                {shotIndex === 5 && (
                  <>
                    {prepareHint.text ? (
                      <div className="rounded-lg border border-border p-3 text-sm">
                        <p className={prepareHint.failed ? 'text-error' : 'text-foreground-muted'}>{prepareHint.text}</p>
                        {prepareHint.failed ? (
                          <button type="button" className="mt-2 rounded-lg border border-border px-4 py-2 text-sm" onClick={retryPrepare}>重试准备</button>
                        ) : null}
                      </div>
                    ) : null}
                    <div className="grid gap-3 sm:grid-cols-2">
                      <Field label="AccessKey ID" value={accessKeyId} placeholder="粘贴 AccessKey ID" onChange={setAccessKeyId} />
                      <Field label="AccessKey Secret" value={accessKeySecret} placeholder="粘贴 AccessKey Secret" onChange={setAccessKeySecret} secret />
                    </div>
                    {credStatus ? <p className={`mt-2 text-sm ${credToneClass}`}>{credStatus}</p> : null}
                    {credInvalid ? <button type="button" className="mt-2 rounded-lg border border-border px-4 py-2" onClick={backToCredential}>回去重填凭证</button> : null}
                  </>
                )}
                {shotIndex === SHOTS.length - 1 && (
                  <div className="rounded-lg border border-border p-4">
                    <div className="space-y-2">
                      {POLICIES.map((policy) => (
                        <button
                          key={policy}
                          type="button"
                          className="flex w-full cursor-pointer items-center rounded border border-border px-3 py-2 text-left text-sm hover:border-primary"
                          onClick={() => {
                            const copied = navigator.clipboard?.writeText(policy)
                            if (!copied) return
                            void copied.then(() => setCopiedPolicy(policy), () => setCopiedPolicy(''))
                          }}
                        >
                          <span className="font-mono text-xs">{policy}</span>{' '}
                          <span className="text-xs text-foreground-muted">{copiedPolicy === policy ? '已复制' : '点击复制'}</span>
                        </button>
                      ))}
                    </div>
                    {permChecks.length > 0 ? (
                      <div className="space-y-1 border-t border-border pt-3 text-sm">
                        {permChecks.map((check) => (
                          <p key={check.id} className={check.ok ? 'text-foreground-muted' : 'text-error'}>
                            {check.ok ? '✓' : '✗'} {check.label}{check.ok ? '' : `：${check.detail || '没有权限'}`}
                          </p>
                        ))}
                        {permChecks.some((check) => !check.ok) ? (
                          <p className="pt-1 text-xs text-foreground-muted">
                            {permChecks.some((check) => !check.ok && check.code === 'oss-disabled')
                              ? 'OSS 服务还没开通：让主账号到 OSS 控制台开通后再点下一步。'
                              : permChecks.some((check) => !check.ok && check.code === 'cli-missing')
                                ? '本机 CLI 还没装好，正在后台准备，稍等它就绪再点下一步；一直不行就回 DSH 让 AI 看看。'
                              : permChecks.some((check) => !check.ok && check.code === 'denied')
                                ? '回 RAM 控制台把缺的策略挂给这个子账号，再点下一步。'
                                : '这次是网络没通，稍等一会儿再点下一步；也可以回 DSH 让 AI 看看。'}
                          </p>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                )}
                {shotIndex < SHOTS.length && (
                  <div className="flex justify-end gap-3 pt-2">
                    <button type="button" className="rounded-lg border border-border px-6 py-2.5 text-sm" onClick={prevShot} disabled={shotIndex === 0}>上一张</button>
                    <button type="button" className="flex items-center gap-2 rounded-lg bg-primary px-6 py-2.5 text-sm font-medium text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50" onClick={next} disabled={credChecking || permChecking}>
                      {permChecking ? (<><Spinner />正在检查权限…</>) : credChecking ? (<><Spinner />正在检测…</>) : (shotIndex < SHOTS.length - 1 ? '下一张' : '下一步')}
                    </button>
                  </div>
                )}
              </>
            )}

            {state.step === 5 && (
              <>
                <p className="text-foreground-muted">这一步就开始选套餐了，自己选好然后下一步</p>
                <div className="flex gap-2 border-b border-border">
                  {([
                    ['cn', '国内'],
                    ['oversea', '海外'],
                  ] as const).map(([scope, label]) => (
                    <button
                      key={scope}
                      type="button"
                      onClick={() => {
                        // 地域要不要跟着切，由上面的对齐 effect 按到达的目录决定；目录没到就不动 region。
                        patch({ scope, bandwidth: scope === 'cn' ? Math.min(state.bandwidth, 200) : state.bandwidth })
                      }}
                      className={`-mb-px border-b-2 px-4 py-2 text-sm transition-all ${state.scope === scope ? 'border-foreground-strong font-semibold text-foreground-strong' : 'border-transparent text-foreground-muted hover:text-foreground-strong'}`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                {state.scope === 'oversea' ? (
                  <p className="text-xs leading-6 text-error">海外地域走哪家运营商更快只是网上测评参考，线路随时会变：电信通常走香港更好，移动和联通有时日本、新加坡更稳。以你实测为准。</p>
                ) : null}

                <div className="overflow-hidden rounded-xl border border-border">
                  <div className="grid grid-cols-1 gap-px bg-border sm:grid-cols-4">
                    <div className="bg-background p-4">
                      <p className="mb-3 text-sm font-medium text-foreground-strong">选择模式</p>
                      <div className="space-y-2">
                        <button
                          type="button"
                          onClick={() => patch({ billing: 'five-years' })}
                          className={`w-full rounded-lg border px-3 py-3 text-left text-sm transition-colors ${state.billing === 'five-years' ? 'border-primary bg-primary text-primary-foreground' : 'border-border hover:border-primary'}`}
                        >
                          <span className="block font-medium">包年包月</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => patch({ billing: 'payg' })}
                          className={`w-full rounded-lg border px-3 py-3 text-left text-sm transition-colors ${state.billing === 'payg' ? 'border-primary bg-primary text-primary-foreground' : 'border-border hover:border-primary'}`}
                        >
                          <span className="block font-medium">按量付费</span>
                        </button>
                      </div>
                    </div>

                    <div className="bg-background p-4">
                      <p className="mb-3 text-sm font-medium text-foreground-strong">选择地区</p>
                      {catalogError ? (
                        <div className="mb-3 rounded-lg border border-border p-3 text-sm">
                          <p className="text-error">{catalogError}</p>
                          <button type="button" className="mt-2 rounded-lg border border-border px-4 py-2" onClick={() => void loadRegions()}>重试查询</button>
                        </div>
                      ) : null}
                      {!catalogError && noRegions ? (
                        <div className="mb-3 rounded-lg border border-border p-3 text-sm">
                          <p className="text-error">当前没有可开的地区（可能库存不足，或这个账号还没开通）。换个计费方式，或稍后重试。</p>
                          <button type="button" className="mt-2 rounded-lg border border-border px-4 py-2" onClick={() => void loadRegions()}>重新查询</button>
                        </div>
                      ) : null}
                      {regionsLoading ? (
                        <div className="space-y-2">
                          <div className="h-12 animate-pulse rounded-lg bg-background-muted" />
                          <div className="h-12 animate-pulse rounded-lg bg-background-muted" />
                          <div className="h-12 animate-pulse rounded-lg bg-background-muted" />
                        </div>
                      ) : (
                        <div className="space-y-2">
                          {(currentRegions || []).map((region) => (
                            <button
                              key={region.id}
                              type="button"
                              onClick={() => patch({ region: region.id })}
                              className={`w-full rounded-lg border px-3 py-2.5 text-center text-sm transition-colors ${state.region === region.id ? 'border-primary bg-primary text-primary-foreground' : 'border-border hover:border-primary'}`}
                            >
                              <span className="block font-medium">{region.name}</span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>

                    {state.billing !== 'payg' ? <div className="bg-background p-4">
                      <p className="mb-3 text-sm font-medium text-foreground-strong">选择时长</p>
                      <div className="space-y-2">
                        {TERMS.map((term) => (
                          <button
                            key={term.id}
                            type="button"
                            onClick={() => patch({ term: term.id })}
                            className={`w-full rounded-lg border px-3 py-2 text-left text-sm transition-colors ${state.term === term.id ? 'border-primary bg-primary text-primary-foreground' : 'border-border hover:border-primary'}`}
                          >
                            <span className="block">{term.label}</span>
                          </button>
                        ))}
                      </div>
                    </div> : null}

                    <div className={`bg-background p-4 ${state.billing === 'payg' ? 'sm:col-span-2' : ''}`}>
                      <p className="mb-3 text-sm font-medium text-foreground-strong">套餐</p>
                      {regionsLoading ? (
                        <div className="space-y-2 rounded-lg bg-background-muted p-3">
                          <div className="h-3 w-20 animate-pulse rounded bg-border" />
                          <div className="h-8 w-28 animate-pulse rounded bg-border" />
                          <div className="h-3 w-24 animate-pulse rounded bg-border" />
                        </div>
                      ) : (
                        <div className="rounded-lg bg-background-muted p-3">
                          <p className="text-xs text-foreground-muted">这套配置算下来</p>
                          <p className="mt-1 text-2xl font-semibold text-foreground-strong">
                            {state.billing === 'payg'
                              ? (hourlyPrice ? `${hourlyPrice.toFixed(4)} 元/小时` : '价格查询中')
                              : (termPrice ? `${termPrice} 元` : '价格查询中')}
                          </p>
                          <p className="mt-1 text-xs text-foreground-muted">
                            {state.billing === 'payg'
                              ? '按实际用量计费，先充 100 元'
                              : `${TERMS.find((t) => t.id === state.term)?.label || '1 个月'} · 一次性付清`}
                          </p>
                        </div>
                      )}
                      <div className="mt-3">
                        <p className="text-xs text-foreground-muted">带宽 {state.bandwidth} Mbps</p>
                        <input type="range" min={1} max={state.scope === 'cn' ? 200 : 2000} value={state.bandwidth} onChange={(event) => patch({ bandwidth: Number(event.target.value) })} className="mt-2 w-full accent-primary" />
                        {state.bandwidth > 100 ? <p className="mt-2 text-xs leading-6 text-error">带宽超过 100Mbps，你的账号不一定能开得出来；开不出时会按这个账号能开的最高带宽给你开，实际可能低于这里选的值。</p> : null}
                      </div>
                    </div>
                  </div>
                </div>
                <p className="text-xs text-foreground-muted">{state.scope === 'cn' ? '大厂 BGP 网络，每月 20G 流量，超出后 8 毛 1G。' : '每月 200G 流量，线路因运营商而异。'}</p>
              </>
            )}

            {state.step === 6 && (
              <>
                <p className="text-foreground-muted">
                  {state.billing === 'five-years'
                    ? '这一页会按刚才选的地区和套餐真实生成一笔未支付订单；付完款再进下一步开始配置。'
                    : '按量付费不生成订单，开机器时直接从账户余额扣钱；先确认余额够用，再进下一步开始配置。'}
                </p>
                <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
                  <div className="space-y-4">
                    <FlowItem
                      index={1}
                      title="确认地域与套餐"
                      ok
                      detail={`${selectedRegion?.name || state.region || '待选'} · ${state.billing === 'payg' ? '按量付费' : (TERMS.find((t) => t.id === state.term)?.label || '1 个月')} · ${state.bandwidth} Mbps`}
                    />
                    {state.billing === 'five-years' ? (
                      <>
                        <FlowItem
                          index={2}
                          title="生成未支付订单"
                          ok={Boolean(state.orderId)}
                          active={orderRunning || deploying || deployState?.status === 'running'}
                          detail={state.orderId ? `订单号：${state.orderId}` : orderRunning ? '正在准备镜像并创建订单，右边日志实时输出。' : '进入这一步会自动开始。'}
                        />
                        <FlowItem
                          index={3}
                          title="去账单页付款"
                          ok={Boolean(state.orderId) && !awaitingPayment}
                          active={awaitingPayment}
                          detail={awaitingPayment ? '订单已生成，去阿里云付款；页面会自动检测。' : Boolean(state.orderId) ? '已付款。' : '订单生成后这里会给付款入口。'}
                        />
                        <FlowItem
                          index={4}
                          title="确认付款"
                          ok={Boolean(state.orderId) && !awaitingPayment}
                          detail={awaitingPayment ? '付款后页面自动检测，也可以手动检查。' : Boolean(state.orderId) ? '可以进下一步了。' : ''}
                        />
                      </>
                    ) : (
                      <FlowItem
                        index={2}
                        title="检查账户余额"
                        ok={balance !== null && balance >= 100}
                        active={!balanceChecked}
                        detail={!balanceChecked ? '正在查询…' : balance === null ? '余额查询失败，稍后重试。' : `当前余额 ${balance} 元${balance < 100 ? '，不够开按量付费的机器。' : '，可以继续。'}`}
                      />
                    )}
                  </div>
                  <DeployLog lines={deployLogs} />
                </div>

                {state.billing === 'five-years' ? (
                  <div className="rounded-lg border border-border p-4 text-sm">
                    {deployState?.status === 'error' ? (
                      <>
                        <p className="font-semibold text-error">订单流程报错：{deployState.error || deployState.notice || '未知原因'}</p>
                        <p className="mt-1 text-foreground-muted">
                          {state.orderId ? `订单已生成（${state.orderId}）。如果已经付款，点「我已付款，重新检查」；没付款就重新生成订单。` : '可以重新生成订单；也可以回 DSH 工作区让 AI 看日志排查。'}
                        </p>
                        <div className="mt-3 flex flex-wrap gap-3">
                          <button type="button" className="rounded-lg border border-border px-5 py-2.5 text-sm disabled:cursor-not-allowed disabled:opacity-50" onClick={retryOrder} disabled={orderRunning}>重新生成订单</button>
                          {state.orderId ? (
                            <button type="button" className="rounded-lg border border-border px-5 py-2.5 text-sm disabled:cursor-not-allowed disabled:opacity-50" onClick={() => void checkPayment()} disabled={paymentChecking}>
                              {paymentChecking ? '正在检查…' : '我已付款，重新检查'}
                            </button>
                          ) : null}
                          <button type="button" className="rounded-lg border border-border px-5 py-2.5 text-sm" onClick={() => void notifyFailure(`第七步订单流程失败：${deployState?.error || deployState?.notice || '未知原因'}`, true)}>叫 AI 看看</button>
                        </div>
                      </>
                    ) : awaitingPayment ? (
                      <>
                        <p className="font-medium text-foreground-strong">等待付款</p>
                        <p className="mt-1 text-foreground-muted">未支付订单已创建，去阿里云账单页付款。页面会自动检测，也可以手动检查。</p>
                        {state.orderId ? <p className="mt-2 text-foreground-strong">订单号：{state.orderId}</p> : null}
                        <div className="mt-3 flex flex-wrap gap-3">
                          <a className="inline-flex items-center justify-center rounded-lg bg-primary px-5 py-2.5 font-medium text-primary-foreground" href={BILL_LINK} target="_blank" rel="noreferrer">去账单页付款</a>
                          <button type="button" className="rounded-lg border border-border px-5 py-2.5 text-sm disabled:cursor-not-allowed disabled:opacity-50" onClick={() => void checkPayment()} disabled={paymentChecking}>
                            {paymentChecking ? '正在检查…' : '我已付款，重新检查'}
                          </button>
                        </div>
                      </>
                    ) : Boolean(state.orderId) ? (
                      <p className="font-medium text-foreground-strong">订单已就绪，点「下一步」开始配置。</p>
                    ) : (
                      <>
                        <p className="text-foreground-muted">{orderRunning || deployState?.status === 'running' ? '正在准备镜像并创建订单，请稍等；上面的日志会实时更新。' : '订单还没生成。'}</p>
                        {!orderRunning && deployState?.status !== 'running' ? (
                          <div className="mt-3">
                            <button type="button" className="rounded-lg bg-primary px-5 py-2.5 text-sm font-medium text-primary-foreground" onClick={() => void startOrder()}>生成订单</button>
                          </div>
                        ) : null}
                      </>
                    )}
                    {notifyStatus ? <p className="mt-3 text-sm text-foreground-muted">{notifyStatus}</p> : null}
                    {deployPollError ? (
                      <div className="mt-3 rounded-lg border border-border p-3">
                        <p className="text-error">{deployPollError}</p>
                        <button type="button" className="mt-2 rounded-lg border border-border px-4 py-2 text-sm" onClick={() => void retryDeployPoll()}>重试</button>
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <div className="rounded-lg border border-border p-4 text-sm">
                    {!balanceChecked ? (
                      <p className="text-foreground-muted">正在检查账户余额…</p>
                    ) : balance === null ? (
                      <>
                        <p className="font-semibold text-error">
                          {balanceCode === 'invalid-credential'
                            ? '阿里云凭证无效或已删除，回第 5 步重新填一份。'
                            : balanceCode === 'forbidden'
                              ? '凭证能登录，但没有查询余额的权限（缺 AliyunBSSReadOnlyAccess）。'
                              : balanceCode === 'cli-missing'
                                ? '本机 CLI 还没准备好，稍等几秒再试。'
                                : '余额暂时查不到（网络或阿里云异常），可以先继续，开机器时再确认。'}
                        </p>
                        <div className="mt-3 flex flex-wrap gap-3">
                          <button type="button" className="rounded-lg border border-border px-5 py-2.5" onClick={runBillingFlow}>重新检查</button>
                          {balanceCode === 'invalid-credential' ? (
                            <button type="button" className="rounded-lg border border-border px-5 py-2.5" onClick={backToCredential}>回第 5 步重填凭证</button>
                          ) : null}
                        </div>
                      </>
                    ) : balance < 100 ? (
                      <>
                        <p className="font-semibold text-error">当前余额 {balance} 元，不够开按量付费的机器。请先去阿里云充值，充完回来重新检查，再从这一步继续。</p>
                        <div className="mt-3 flex flex-wrap gap-3">
                          <a className="inline-flex items-center justify-center rounded-lg bg-primary px-5 py-2.5 font-medium text-primary-foreground" href={RECHARGE_LINK} target="_blank" rel="noreferrer">去阿里云充值</a>
                          <button type="button" className="rounded-lg border border-border px-5 py-2.5" onClick={runBillingFlow}>充好了，重新检查</button>
                        </div>
                      </>
                    ) : (
                      <>
                        <p className="font-medium text-foreground-strong">余额充足（{balance} 元），可以继续了。</p>
                        <p className="mt-1 text-foreground-muted">按量付费不用先付款，下一步会直接开机器，按实际用量扣费。</p>
                      </>
                    )}
                  </div>
                )}
              </>
            )}

            {state.step === 7 && (
              <>
                <p className="text-foreground-muted">接下来是自动化流程：脚本会把服务器、公网 IP、frps 和插件配置一次做完；出问题会通知 AI 处理。这一步会真实创建云资源、产生费用。</p>
                {lanPort && lanPort !== 51887 ? (
                  <div className="rounded-lg border border-error p-4 text-sm">
                    <p className="text-error">本机面板现在监听 {lanPort}，一键搭建的隧道固定连 51887；先把控制台里的局域网端口改回 51887，再点开始配置，否则装完手机也连不上。</p>
                  </div>
                ) : null}
                <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
                  <div className="space-y-3">
                    {(deployState?.steps || DEPLOY_STEPS.map((label) => ({ label, status: 'pending' }))).map((step, index) => (
                      <FlowItem
                        key={step.label}
                        index={index + 1}
                        title={step.label}
                        ok={step.status === 'done'}
                        active={step.status === 'running'}
                        detail={step.status === 'error' ? '失败，等待处理' : undefined}
                      />
                    ))}
                  </div>
                  <DeployLog lines={deployLogs} />
                </div>

                {deployState?.status === 'error' ? (
                  <div className="rounded-lg border border-error p-4 text-sm">
                    <p className="text-error">流程卡在「{failedStepLabel || '某一步'}」：{deployState.error || deployState.notice || '未知原因'}</p>
                    <p className="mt-1 text-foreground-muted">已经通知 AI。回 DSH 工作区里那条一键搭建对话看原因和处理进度，这里会自动刷新。也可以点下面「重试这一步」，或让 AI 修好后再继续。</p>
                    <div className="mt-3">
                      <button type="button" className="rounded-lg border border-border px-4 py-2 text-sm" onClick={() => void notifyFailure(`请 AI 看一下第八步：卡在「${failedStepLabel || '未知步骤'}」，${deployState.error || deployState.notice || ''}`, true)}>再叫一次 AI</button>
                    </div>
                  </div>
                ) : null}

                {deployState?.status === 'running' || deployState?.status === 'awaiting-payment' ? (
                  <p className="text-sm text-foreground-muted">某一步超过 5 分钟没进展会自动通知 AI；等待付款最多等 30 分钟，超时也会通知。付款需要你去账单页操作。</p>
                ) : null}
                {deployPollError ? (
                  <div className="rounded-lg border border-border p-3 text-sm">
                    <p className="text-error">{deployPollError}</p>
                    <button type="button" className="mt-2 rounded-lg border border-border px-4 py-2" onClick={() => void retryDeployPoll()}>重试</button>
                  </div>
                ) : null}
                {deployState?.status === 'done' ? (
                  <p className="rounded-lg border border-border p-4 text-sm text-foreground-strong">全部配置完成，点下面的「下一步」看结果。</p>
                ) : deployState?.status === 'awaiting-payment' ? (
                  <div className="rounded-lg border border-border p-4 text-sm">
                    <p className="font-medium text-foreground-strong">等待付款</p>
                    <p className="mt-1 text-foreground-muted">未支付订单已创建，去阿里云账单页付款；页面会自动检测。</p>
                    <div className="mt-3 flex flex-wrap gap-3">
                      <a className="inline-flex items-center justify-center rounded-lg bg-primary px-5 py-2.5 font-medium text-primary-foreground" href={BILL_LINK} target="_blank" rel="noreferrer">去账单页付款</a>
                      <button type="button" className="rounded-lg border border-border px-5 py-2.5 text-sm disabled:cursor-not-allowed disabled:opacity-50" onClick={() => void checkPayment()} disabled={paymentChecking}>{paymentChecking ? '正在检查…' : '我已付款，重新检查'}</button>
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-wrap justify-end gap-3">
                    <button type="button" className="rounded-lg border border-border px-5 py-2.5 text-sm" onClick={() => void notifyFailure(`请 AI 看一下第八步：当前状态 ${deployState?.status || '未知'}，${doneCount}/${stepCount} 步完成。${deployState?.error || deployState?.notice || ''}`, true)}>叫 AI 看看</button>
                    <button type="button" className="rounded-lg bg-primary px-6 py-2.5 text-sm font-medium text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50" onClick={deployNext} disabled={deploying || deployState?.status === 'running'}>
                      {deploying || deployState?.status === 'running' ? '正在执行…' : deployState?.status === 'error' ? '重试这一步' : '继续配置'}
                    </button>
                  </div>
                )}
                {notifyStatus ? <p className="text-sm text-foreground-muted">{notifyStatus}</p> : null}
              </>
            )}

            {state.step === 8 && !state.serverIp ? (
              <div className="rounded-lg border border-border p-6 text-center text-sm">
                <p className="font-medium text-foreground-strong">配置状态还没同步过来</p>
                <p className="mt-2 text-foreground-muted">先别急着删子账号：本机还没读到服务器信息，可能是部署刚结束或状态文件异常。</p>
                <div className="mt-4 flex flex-wrap justify-center gap-3">
                  <button type="button" className="rounded-lg border border-border px-4 py-2" onClick={() => window.location.reload()}>重新读取</button>
                  <button type="button" className="rounded-lg border border-border px-4 py-2" onClick={() => void notifyFailure('第 9 步读不到服务器信息，请检查 setup 状态和部署结果。', true)}>叫 AI 看看</button>
                </div>
              </div>
            ) : null}

            {state.step === 8 && state.serverIp ? (
              <div className="rounded-lg border border-border p-4 text-sm">
                <p className="font-medium">最后一步：删除临时子账号</p>
                <p className="mt-1 text-foreground-muted">配置已经跑完，这个子账号不再需要。删掉后 CLI 里的凭证会失效，服务器和 frp 隧道不受影响；但之后再给其他设备加网络、重新配置都需要新子账号，所以先加完设备再删。</p>
                <button type="button" aria-label="点击放大截图" className="mx-auto mt-3 block cursor-zoom-in" onClick={() => setZoom(shotDeleteUser)}>
                  <img className="max-w-full rounded-lg border border-border" src={shotDeleteUser} alt="在 RAM 用户列表删除临时子账号" />
                </button>
                <div className="mt-3 flex flex-wrap justify-center gap-3">
                  <a className="inline-block rounded-lg border border-border px-4 py-2" href="https://ram.console.aliyun.com/users" target="_blank" rel="noreferrer">去控制台删除</a>
                  <button type="button" className="rounded-lg border border-border px-4 py-2" onClick={() => window.location.assign(`${panelApiUrl(NETWORK_TARGET)}?welcome=1`)}>已删除了，点我</button>
                </div>
              </div>
            ) : null}
          </div>

          <div className="mt-8 flex items-center justify-between border-t border-border pt-6">
            {state.step === STEPS.length - 1 ? (
              <button type="button" className="rounded-lg border border-border px-5 py-2.5" onClick={() => setRestartDialog(true)}>
                重新走一遍
              </button>
            ) : <span />}
            {state.step < STEPS.length - 1 && !(state.step === 4 && shotIndex < SHOTS.length) && !(state.step === 7 && deployState?.status !== 'done') ? (
              <button type="button" className="min-w-36 rounded-lg bg-primary px-6 py-3 text-base font-medium text-primary-foreground shadow-lg disabled:cursor-not-allowed disabled:opacity-50" onClick={next} disabled={(state.step === 1 && optionsLoading) || (state.step === 5 && (!!catalogError || regionsLoading || noRegions || (state.billing !== 'payg' ? !termPrice : !hourlyPrice))) || (state.step === 6 && state.billing === 'payg' && !paygBalanceOk) || (state.step === 6 && state.billing === 'five-years' && !state.orderId)}>{NEXT_LABELS[state.step]}</button>
            ) : (
              state.step === STEPS.length - 1 ? <span className="text-sm text-foreground-muted">全部完成</span> : null
            )}
          </div>
        </section>
      </div>

      {zoom && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-8" onClick={() => setZoom(null)}>
          <img className="max-h-full max-w-full rounded-lg shadow-2xl" src={zoom} alt="放大截图" />
          <button type="button" className="absolute right-8 top-8 rounded-lg bg-white px-4 py-2 text-black" onClick={() => setZoom(null)}>关闭</button>
        </div>
      )}

      {realNameDialog && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" onClick={() => setRealNameDialog(false)}>
          <div className="w-full max-w-lg rounded-2xl border border-border bg-background p-6 shadow-2xl" onClick={(event) => event.stopPropagation()}>
            <h2 className="text-xl font-semibold text-foreground-strong">请确认您已在阿里云实名。</h2>
            <p className="mt-2 text-sm leading-6 text-foreground-muted">实名后，阿里云账号中心的「我的主体」会显示你的主体信息，就像下面这样：</p>
            <img className="mt-4 w-full rounded-lg border border-border" src={shotRealName} alt="阿里云实名后的账号中心概览" />
            <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
              <a className="rounded-lg border border-border px-4 py-2.5 text-sm text-foreground-strong" href="https://myaccount.console.aliyun.com/overview" target="_blank" rel="noreferrer">我还没有实名 点我去实名认证</a>
              <div className="flex items-center gap-2">
                <button type="button" className="rounded-lg border border-border px-4 py-2.5 text-sm" onClick={() => setRealNameDialog(false)}>返回</button>
                <button type="button" className="rounded-lg bg-primary px-5 py-2.5 text-sm font-medium text-primary-foreground" onClick={() => { setRealNameDialog(false); patch({ step: 3 }) }}>我已实名，继续</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {planDialog && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" onClick={() => setPlanDialog(false)}>
          <div className="w-full max-w-md rounded-2xl border border-border bg-background p-6 shadow-2xl" onClick={(event) => event.stopPropagation()}>
            <h2 className="text-xl font-semibold text-foreground-strong">请确认你所选的套餐。</h2>
            <div className="mt-4 rounded-lg bg-background-muted p-4 text-sm leading-7">
              <p>地区：{selectedRegion?.name || '-'}</p>
              <p>线路：{state.scope === 'cn' ? '国内' : '海外'}</p>
              <p>模式：{state.billing === 'payg' ? '按量付费' : '包年包月'}</p>
              {state.billing !== 'payg' ? <p>时长：{TERMS.find((t) => t.id === state.term)?.label || '-'}</p> : null}
              <p>带宽：{state.bandwidth} Mbps</p>
              <p>价格：{state.billing === 'payg' ? (hourlyPrice ? `${hourlyPrice.toFixed(4)} 元/小时` : '按量计费') : (termPrice ? `${termPrice} 元` : '价格查询中')}</p>
            </div>
            {!selectedRegion ? (
              <p className="mt-4 text-sm text-error">地区还没选好，先回去选一个再继续。</p>
            ) : null}
            {selectedRegion && priceMissing ? (
              <div className="mt-4 rounded-lg border border-border p-3 text-sm">
                <p className="text-error">价格还没查到，先确认价格再继续。</p>
                <button type="button" className="mt-2 rounded-lg border border-border px-4 py-2" onClick={() => void loadRegions()}>重新查询</button>
              </div>
            ) : null}
            {state.scope === 'cn' ? (
              <p className="mt-4 text-sm leading-6 text-foreground-muted">请确认该地区和你的地理位置相近，这样可以保证更低的延迟。</p>
            ) : (
              <p className="mt-4 text-sm font-semibold leading-6 text-error">海外线路绝对没有国内的好，虽然它给的流量多，但并不代表你的网络体验会好，建议慎重选择。</p>
            )}
            <div className="mt-6 flex justify-end gap-3">
              <button type="button" className="rounded-lg border border-border px-5 py-2.5 text-sm" onClick={() => setPlanDialog(false)}>我再想想</button>
              <button type="button" className="rounded-lg bg-primary px-5 py-2.5 text-sm font-medium text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50" onClick={() => { if (planBlocked) return; setPlanDialog(false); advance(selectedRegion?.id) }} disabled={planBlocked}>确认下一步</button>
            </div>
          </div>
        </div>
      )}

      {restartDialog && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" onClick={() => setRestartDialog(false)}>
          <div className="w-full max-w-md rounded-2xl border border-border bg-background p-6 shadow-2xl" onClick={(event) => event.stopPropagation()}>
            <h2 className="text-xl font-semibold text-foreground-strong">确定重新走一遍？</h2>
            <p className="mt-2 text-sm leading-6 text-foreground-muted">已有服务器不会被删除，重来会再创建一台、继续计费。</p>
            <div className="mt-6 flex justify-end gap-3">
              <button type="button" className="rounded-lg border border-border px-5 py-2.5 text-sm" onClick={() => setRestartDialog(false)}>取消</button>
              <button type="button" className="rounded-lg bg-primary px-5 py-2.5 text-sm font-medium text-primary-foreground" onClick={() => { setRestartDialog(false); restart() }}>确认重来</button>
            </div>
          </div>
        </div>
      )}
      {state.step >= 1 ? (
        <div className="fixed bottom-5 end-5 z-40 inline-flex items-center gap-2 rounded-full border border-border bg-background px-4 py-2 text-xs text-foreground-muted shadow-lg">
          <span className={`h-2 w-2 rounded-full ${aiStatus === 'online' ? 'bg-green-500' : 'bg-orange-500'}`} />
          {aiStatus === 'connecting' ? 'AI 正在连接…'
            : aiStatus === 'offline' ? 'AI 未连接，开对话后可找它'
            : 'AI在线，有问题请回到DSH'}
        </div>
      ) : null}
    </main>
  )
}
