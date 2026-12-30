// 2026-12-31：最终 health 复核通过但 frpc 未运行时，于「全部配置完成」旁显示降级提示与「重试写回」入口。
// 本次改动：反馈 8960:26284 —— 主账号授权停在 error 而后端已被 AI 重启完成时继续轮询恢复，不再必须手动刷新页面。
// 本次改动：反馈 9229 —— 权限检查识别 param-incompatible，给「重试准备」升级 CLI，不再落控制台开通入口或网络重试文案。
// 本次改动：反馈 8795:25798 —— 放弃购买后切到按量付费仍显示「已放弃购买」与「重新下单」，两种计费共用同一入口。
// 2026-12-29：反馈 8396:24606 —— 实名错误码优先映射为实名指引，主账号授权后/实名确认时做只读实名预检，未知不拦人。
// 2026-12-29：反馈 8345:24550（拍板保持默认 Terminate）—— 抢占式回收即释放实例和系统盘，页面在开始部署前写清数据丢失风险。
// 本次改动：反馈 7267:21847 —— 权限检查通知点名 RAM/账号侧服务未开通并合并展示所有未开通服务；RAM 指引补「先到控制台开通服务」，OSS 文案如实说明检查会建临时空桶再删。
// 本次改动：反馈 7265:21840 —— 通用状态回写不再带 region，只在用户明确选地域时单独提交，避免外部改过的新地域被页面旧值反复盖回。
// 本次改动：反馈 6127 —— 本机 OAuth 回调端口被排除/占用时自动切 --no-browser 重试，并在当前页露出贴回回调地址入口。
// 本次改动：按量档整体改为抢占式实例（SpotAsPriceGo），页面文案写清按秒计费与回收风险；余额门槛仍由服务端预检唯一判定。
// 本次改动：反馈 5953 —— 带宽只在还没分配机器（无 allocationId）时由页面回写；第 8→9 步读回云端实际带宽，
// 部署脚本降档开通后页面不再用申请前选的旧值盖回去。
// 本次改动：反馈 5820 —— 付款超时时页面原样显示超时提示（指向账单页、别点重试），不再另劝「重试这一步」。
// 2026-12-19：无浏览器宿主可在第 4 步贴回授权回调地址完成主账号授权。
// 2026-12-19：权限自检失败先按网络类提示重试，不再把本机 CLI 抢网导致的超时报成 CDT 未开通。
// 本次改动：反馈 7349 —— 付款页给「放弃购买」入口，停掉自动下单，云侧取消未付订单并清理本轮临时资源。
// 2026-12-15：一键搭建网络引导页：逐步引导布局，状态读写本机接口，截图点击放大。
// 2026-12-15：失败通知正文固定取 state.notice，重试时状态字样变化不再换错误正文、不再重投。
// 2026-12-15：网络审计修订：序号只回退、截图与走过的步留本机、凭证必填与只读验证、地域失败拦截、正向通知清理、重来二次确认。
// 2026-12-15：全流程审计修订：建会话去重并复用、地域选中与写回对齐、无效凭证与按量余额拦截、回写只带页面字段、付款文案与返回控制台入口。
// 2026-12-17：流量三栏改为整张线路示意图，国内/海外线路与超额计费一图带过。
// 2026-12-17：八步格子改为整张流程图，手动四步与自动四步一图分清。
// 2026-12-17：主账号授权页改用浏览器授权，不再建 RAM 子账号、不再抄 AccessKey。
// 2026-12-18：启动首句的续跑 POST 写清要带 Content-Type: application/json 和 body {}，不再只说「空 body」。
// 2026-12-18：本机部署状态被清空后不再自动开跑，点「继续配置」才重新开始，删掉的文件不被写回。
// 2026-12-19：写回前总开关关着时先提示，并在页面上给「打开远程访问并重试」；不替用户自动打开。
// 2026-12-21：CDT 未开通只提醒、不再锁「下一步」，与手机端同口径；其余权限项仍必过。
import { useEffect, useRef, useState } from 'react'

import { apiGet, apiPost, errorText, panelApiUrl, replyErrorText } from '../lib/api.ts'
import { cdtPending, permissionChecksPass } from '../lib/setup-permissions.ts'
import { SetupRelaySwitchPrompt } from './SetupRelaySwitchPrompt.tsx'

import networkPlans from '../assets/network-plans.jpg'
import aliyunFlow from '../assets/aliyun-flow.jpg'
import billingPlans from '../assets/billing-plans.jpg'
import referralPenguin from '../assets/referral-penguin.gif'
import serverSpec from '../assets/server-spec.jpg'
import serverPitch from '../assets/server-pitch.jpg'
import shotRealName from '../../../../docs/aliyun-setup-assets/18-实名认证概览.jpg'
import shotCdt from '../../../../docs/aliyun-setup-assets/31-CDT升级状态.png'
import shotOss from '../../../../docs/aliyun-setup-assets/32-OSS立即开通.jpg'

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
  /** 云端 EIP 申请号：一旦有了它，实际带宽由部署脚本写回，页面不再拥有这一项。 */
  allocationId?: string
  term: string
  sessionId: string
  done: boolean
  keyFile?: string
  keyPairName?: string
  /** 最终复核时 frpc 未运行但公网入口仍通的降级提示；不占用失败通道 notice。 */
  frpDegraded?: string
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
  '登录或注册',
  '实名与关联',
  '主账号授权',
  '权限检查',
  '选择地域',
  '付款或充值',
  '自动配置',
  '完成',
]

const NEXT_LABELS = [
  '开始配置',
  '开启对话并下一步',
  '下一步',
  '下一步',
  '已完成授权，下一步',
  '权限检查已完成，下一步',
  '下一步',
  '下一步',
  '下一步',
  '',
]

type OAuthReply = { status: string; signInUrl: string; detail: string; logs?: string[] }

/** 只认 CLI 报「没有可用 OAuth 回调端口」这一个 signature，别把其它授权错误也误切成无浏览器模式。 */
const CALLBACK_PORT_ERROR_RE = /no available OAuth callback port/i

const OAUTH_STATUS_LABEL: Record<string, string> = {
  idle: '还没开始授权',
  starting: '正在准备授权…',
  'awaiting-auth': '已打开阿里云授权页，等你登录并同意授权…',
  done: '授权完成，凭证已交给阿里云 CLI 自动管理',
  error: '授权遇到问题',
}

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
const LINK = 'https://www.aliyun.com/?source=5176.29345612&userCode=ze2wkbeo'
const LOGIN_LINK = 'https://account.aliyun.com/login/login.htm'
const BILL_LINK = 'https://billing-cost.console.aliyun.com/order/list'
const RECHARGE_LINK = 'https://billing-cost.console.aliyun.com/recharge'
/** 权限自检失败时按产品给一个控制台入口；只跳转，不在页面里代用户点开通。 */
const CONSOLE_ACTIONS: Record<string, { href: string; label: string }> = {
  ecs: { href: 'https://ecs.console.aliyun.com/', label: '去 ECS 控制台' },
  vpc: { href: 'https://vpc.console.aliyun.com/', label: '去 VPC 控制台' },
  eip: { href: 'https://vpc.console.aliyun.com/eip', label: '去 EIP 控制台' },
  cdt: { href: 'https://cdt.console.aliyun.com/overview', label: '去 CDT 控制台' },
  oss: { href: 'https://oss.console.aliyun.com/overview', label: '去 OSS 控制台开通' },
  ram: { href: 'https://ram.console.aliyun.com/', label: '去 RAM 控制台' },
  bss: { href: 'https://billing-cost.console.aliyun.com/', label: '去费用中心' },
}
const REALNAME_ERROR_RE = /no[_]?real[_]?name[_]?authentication/i
const REALNAME_LINK = 'https://myaccount.console.aliyun.com/overview'
const REALNAME_ACTION = { href: REALNAME_LINK, label: '去阿里云账号中心实名认证' }
const REALNAME_GUIDE: { text: string; shot?: string } = {
  text: '这个主账号还没完成阿里云实名认证，所以 CDT/OSS/RAM 等云产品会连带报未开通或不可用；先完成实名，不用去开通具体云产品。实名后回本页点「我已实名，重新检查」。',
}

/** 权限没通过时，除了控制台入口再给一句「进去以后点哪里」，不让用户对着控制台猜。 */
const PERMISSION_GUIDES: Record<string, { text: string; shot?: string }> = {
  ecs: {
    text: '到 ECS 控制台确认账号已实名、没有欠费；新账号一般默认能开。仍然失败就回上一步，用主账号重新授权。',
  },
  vpc: {
    text: '到 VPC 控制台确认账号已实名、没有欠费；专有网络不需要单独开通。仍然失败就回上一步，用主账号重新授权。',
  },
  eip: {
    text: '进入弹性公网 IP 控制台；如果页面提示开通服务，先点「开通」或「立即开通」，开通本身免费，申请并绑定 IP 后才按量计费。没有开通提示就说明服务已开，回上一步用主账号重新授权再检查。',
  },
  cdt: {
    text: 'CDT 是账号级开通，要主账号本人进 CDT 控制台操作（子账号代办不了）。从「升级总览」→「未升级至CDT产品」→「升级为CDT」，弹窗里 5 项默认全选，点「确定」即可。EIP、ECS 的流量才会走 CDT 免费额度。',
    shot: shotCdt,
  },
  oss: {
    text: 'OSS 也是账号级开通，要主账号本人进 OSS 控制台点「立即开通」，在 ¥0.00 的订单确认页点「立即购买」完成 0 元开通；刚开通时权限状态可能短暂还是未开通，回这页点「我已开通，重新检查」就行。检查时会临时建一个空桶再删掉，不存文件、不产生费用。',
    shot: shotOss,
  },
  ram: {
    text: '账号没开通 RAM 服务时，先到 RAM 控制台开通服务，回来重新检查；主账号默认有 RAM 权限，如果用的是子账号或企业成员账号，回上一步换主账号重新授权。',
  },
  bss: {
    text: '费用与成本默认对主账号开放；如果开了企业财务托管或没有账单权限，回上一步换主账号重新授权。',
  },
}

const DEPLOY_STEPS = [
  '检查参数与库存',
  '准备系统镜像',
  '创建云服务器',
  '绑定公网 IP 与端口',
  '安装并启动 frps',
  '写回插件配置',
]

const POSITIVE_NOTICES = ['已检测到付款', 'AI 接手完成', '全部步骤已完成', '上一次执行中断']

/** 配好之后按「查看我的网络」进的那一页；反代子路径下用 panelApiUrl 保留前缀。 */
const NETWORK_TARGET = import.meta.env.DEV ? '/network' : '/api/relay/panel/network'

/** 宿主默认工作区的标题是英文 default-workspace，界面里显示的是「默认工作区」。 */
function workspaceLabel(title: string, fallback = '') {
  const text = title || fallback
  return text === 'default-workspace' ? '默认工作区' : text
}

/** 部署报错里能认出的一次性开通/授权，给页面一个可点的控制台入口；认不出就交给 AI。 */
function deployAction(text: string, stepLabel = '') {
  const value = String(text || '')
  if (REALNAME_ERROR_RE.test(value)) return REALNAME_ACTION
  if (/OSS|对象存储/i.test(value) && /开通|UserDisable/i.test(value)) return CONSOLE_ACTIONS.oss
  if (/云资源访问授权|AliyunECSImageImportDefaultRole|NoSetRoletoECSServiceAccount|CloudBoxImageImportRoleRequired/i.test(value)) {
    return { href: 'https://ram.console.aliyun.com/', label: '去 RAM 控制台授权' }
  }
  if (/EIP|弹性公网/i.test(value) || /公网 IP|端口/i.test(stepLabel)) return CONSOLE_ACTIONS.eip
  if (/VPC|专有网络|交换机/i.test(value)) return CONSOLE_ACTIONS.vpc
  if (/Forbidden\.RAM/i.test(value)) {
    return /创建云服务器|准备系统镜像/i.test(stepLabel) ? CONSOLE_ACTIONS.ecs : { href: 'https://ram.console.aliyun.com/', label: '去 RAM 控制台' }
  }
  return null
}

/** 付款页与失败态共用的动作：去账单页付款、我已付款重新检查。 */
function PaymentActions({ checking, onCheck }: { checking: boolean; onCheck: () => void }) {
  return (
    <div className="mt-3 flex flex-wrap gap-3">
      <a className="inline-flex items-center justify-center rounded-lg bg-primary px-5 py-2.5 font-medium text-primary-foreground" href={BILL_LINK} target="_blank" rel="noreferrer">去账单页付款</a>
      <button type="button" className="rounded-lg border border-border px-5 py-2.5 text-sm disabled:cursor-not-allowed disabled:opacity-50" onClick={onCheck} disabled={checking}>
        {checking ? '正在检查…' : '我已付款，重新检查'}
      </button>
    </div>
  )
}

const LAUNCH_PROMPT = [
  '你是这条一键搭建流程的盯流程 AI，会话刚建立。第一件事不是等待、也不是回复一句「我会盯着」就结束：立刻用 curl 主动读本机 GET /api/relay/agent/setup-state 和 GET /api/relay/agent/setup-deploy，先判断用户现在走到第几步、自动化跑到哪一步、有没有 error/notice/卡住，再用一两句中文如实回报「看到你在第几步、当前状态」，让用户知道你已经接手并看清进度。',
  '之后按 dsh-mobile-kb 技能里的 aliyun-cn-1g-frp-guide.md 执行，全程盯着流程：不要等用户出问题才来看，主动按下面的判据发现卡住/失败并接手。',
  '状态判据：setup-state 的 step 是页面步数（0 起：1=开对话、2=登录/注册（含实名分支）、3=实名与关联（推广支持）、4=主账号授权、5=权限检查、6=选择地域、7=付款/充值、8=自动配置、9=完成）；setup-deploy 的 status 是 idle/running/awaiting-payment/error/done，steps 是六步进度，error/notice 是失败原因，corrupt 为真是状态文件坏了。读到 running 就盯进度；读到 error/卡住/notice 点名的故障就按 guide 修。',
  '重要：判断「本次是否跑完」必须把 step 和 status 对着看，不能只看 status=done。只有页面 step≥8（已进入自动配置/完成）且 status=done 才是本次真完成，才按收尾要求发反馈并停止。页面 step<8（还在开对话/实名与关联/授权/权限/地域/付款等手动阶段）时，status=done 一定是上一次跑完残留的旧状态，不是本次成果——这时绝对不许收尾、不许发反馈、不许说「可以关掉会话」，也不要去碰部署口；如实告诉用户「脚本显示上次部署已完成，但你现在还在第 N 步的手动阶段，我陪着你往下走，到自动配置再盯」，然后待命等页面推进。',
  '进度是实时推给你的：用户每走到一步，页面会往这条会话发一条「进度更新：用户已走到第 N 步」的消息，这是正常进度、不是故障，不用处理，据此更新你对当前步骤的认知即可；到自动配置步再按 guide 盯部署、失败时会另有通知叫你。',
  '第 1–7 步是用户操作（开对话、登录/注册、实名与关联、主账号授权、权限检查、选地域、付款），这几步先别碰部署口；页面走到自动配置（step 8）后再动手。授权进度看 GET /api/relay/agent/aliyun-oauth 的 status：idle/starting/awaiting-auth/done/error；授权失败页面会通知你，主账号登录一定要本人操作，别索要账号密码或验证码。如果这台电脑没有浏览器、用户在别的设备上完成了授权，让用户把浏览器地址栏里以 http://127.0.0.1:12345/ 开头的完整地址贴进第 4 步的输入框；后端等价动作为 POST {action:"callback", callbackUrl}。',
  '状态与动作：GET /api/relay/agent/setup-state、GET /api/relay/agent/setup-deploy（含 error/notice/logs）。',
  '页面 step 7（第 8 步，付款页）用 POST /api/relay/agent/setup-deploy {action:"order"} 生成未支付订单，{action:"check-payment"} 复核付款；重来是 {action:"reset"}。',
  '部署/重试用带 Content-Type: application/json、body {} 的 POST；只在页面进入自动配置后才真正开跑。手工补完用 {action:"complete",step}，步骤 id 只能是 precheck / image / instance / network / frps / writeback。',
  '失败通知：页面发 {action:"notify",notice}；用户点「叫 AI 看看」会带 manual:true，同一错误也能再提醒。修好后用带 Content-Type: application/json、body {} 的 POST 继续。',
  '设备接入：GET/POST /api/relay/agent/setup-frpc 生成其他设备的 frpc 配置，GET /api/relay/agent/setup-frpc-check?port= 检测隧道；预取看 GET/POST /api/relay/agent/setup-prepare，权限看 GET /api/relay/agent/setup-permissions，实名预检看 GET /api/relay/agent/setup-realname（只读，unknown 不代表未实名）。',
  '付款由页面检测，最多等 30 分钟；超时会通知你，此时提示用户点付款页的「我已付款，重新检查」（不是自动配置页那个「重试这一步」）。',
  '网页是唯一交互入口：每步只回一句短提示，不在对话里提问。凭证由主账号在浏览器授权后交给本机 CLI 自动管理，不要索要账号密码、回显或记录任何凭证；地域与带宽以页面为准。',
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
function localLogLine(line: string) {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})\.\d+Z\s*/.exec(line)
  if (!match) return line
  const at = new Date(`${match[1]}T${match[2]}Z`)
  if (Number.isNaN(at.getTime())) return line
  const clock = [at.getHours(), at.getMinutes(), at.getSeconds()].map((value) => String(value).padStart(2, '0')).join(':')
  return `${clock} ${line.slice(match[0].length)}`
}

function DeployLog({ lines, title = '执行日志', empty = '等待开始…' }: { lines: string[]; title?: string; empty?: string }) {
  const ref = useRef<HTMLDivElement>(null)
  const lastLine = useRef('')
  useEffect(() => {
    const tail = lines[lines.length - 1] || ''
    if (tail === lastLine.current) return
    lastLine.current = tail
    const el = ref.current
    if (el) el.scrollTop = el.scrollHeight
  }, [lines])
  return (
    <div className="rounded-xl border border-border bg-background p-3">
      <div className="mb-2 flex items-center justify-between text-xs text-foreground-muted">
        <span>{title}</span>
        <span>实时刷新</span>
      </div>
      <div ref={ref} className="h-80 overflow-y-auto rounded-lg bg-black/70 p-3 font-mono text-xs leading-5 text-foreground-muted">
        {lines.length === 0 ? <p>{empty}</p> : lines.map((line, index) => (
          <p key={`${index}-${line}`} className="whitespace-pre-wrap break-all">{localLogLine(line)}</p>
        ))}
      </div>
    </div>
  )
}

export function AISetupPage() {
  const [state, setState] = useState<State>(INITIAL)
  const [zoom, setZoom] = useState<string | null>(null)
  const [oauth, setOauth] = useState<OAuthReply | null>(null)
  const [oauthBusy, setOauthBusy] = useState(false)
  const [callbackUrl, setCallbackUrl] = useState('')
  const [callbackBusy, setCallbackBusy] = useState(false)
  const [callbackError, setCallbackError] = useState('')
  const [noBrowserFallback, setNoBrowserFallback] = useState(false)
  const callbackPortRetried = useRef(false)
  const oauthStarted = useRef(false)
  const [credStatus, setCredStatus] = useState('')
  const [credTone, setCredTone] = useState<'info' | 'success' | 'error'>('info')
  const [options, setOptions] = useState<Options | null>(null)
  const [optionsLoading, setOptionsLoading] = useState(true)
  const [launchError, setLaunchError] = useState('')
  const [introExpanded, setIntroExpanded] = useState(false)
  const [realNameDialog, setRealNameDialog] = useState(false)
  const [realnameChecking, setRealnameChecking] = useState(false)
  const [realnameBlock, setRealnameBlock] = useState('')
  const [realnameNotice, setRealnameNotice] = useState('')
  const [accountMode, setAccountMode] = useState<'existing' | 'new' | ''>('')
  const [prepareHint, setPrepareHint] = useState({ text: '', failed: false })
  const [prepareLogs, setPrepareLogs] = useState<string[]>([])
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
  const [deployState, setDeployState] = useState<{ status: string; steps: { id: string; label: string; status: string }[]; error: string; notice: string; generation?: number; abandoned?: boolean } | null>(null)
  const [deploying, setDeploying] = useState(false)
  const [notifyStatus, setNotifyStatus] = useState('')
  const [aiLost, setAiLost] = useState(false)
  const [relaunching, setRelaunching] = useState(false)
  const [maxStep, setMaxStep] = useState(0)
  const [deployPollError, setDeployPollError] = useState('')
  const [deployLogs, setDeployLogs] = useState<string[]>([])
  // 第八步盯着总开关：关着时写回一定失败，先提示并给一键打开（不自动开）的入口。
  const [relayOff, setRelayOff] = useState(false)
  const [relayEnabling, setRelayEnabling] = useState(false)
  const [relaySwitchError, setRelaySwitchError] = useState('')
  const [orderRunning, setOrderRunning] = useState(false)
  const [paymentChecking, setPaymentChecking] = useState(false)
  const [abandoned, setAbandoned] = useState(false)
  const [abandonRunning, setAbandonRunning] = useState(false)
  const [restartDialog, setRestartDialog] = useState(false)
  const lastDeployNotice = useRef('')
  const autoContinue = useRef(false)
  // 本轮见过非空部署态后，又收到干净空态，说明本机状态文件被清掉了；此时不再自动开跑。
  const deploySeenLiveRef = useRef(false)
  const deployCleanedRef = useRef(false)
  const restored = useRef(false)
  const devSkipWrite = useRef(false)
  const maxStepRef = useRef(0)
  const launching = useRef(false)
  // 授权页是否已主动触发过一次预取：防止每 5 秒轮询重复 POST，也允许重试时重新触发。
  const prepareKicked = useRef(false)
  // 进流程前段是否已经触发过预取：同一轮刷新里不要每切一步都重跑一遍检查，日志会被重复行淹掉。
  const prepareStartedHere = useRef(false)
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
  const orderStarted = useRef(false)
  const orderRequested = useRef(false)
  const abandonedRef = useRef(false)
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

  // 第 7 步做完自动进第 8 步：包年包月等付款确认，按量等余额查询结束即可（余额够不够由服务端预检判定）。
  useEffect(() => {
    if (state.step !== 7) return
    const ready = state.billing === 'five-years'
      ? (Boolean(state.orderId) && Boolean(deployState) && !['awaiting-payment', 'error'].includes(deployState?.status || ''))
      : (balanceChecked && (balance !== null || balanceCode === 'network'))
    if (!ready || autoAdvance.current === 'order') return
    autoAdvance.current = 'order'
    patch({ step: 8 })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.step, state.billing, deployState?.status, state.orderId, balanceChecked, balance, balanceCode])

  // 第 8 步配置完成自动进第 9 步，不再让用户点下一步。
  // 进完成页前把本机 setup 状态里的服务器地址一并读回来：部署结束后页面手里的还是旧值，
  // 不读就会先闪一下「配置状态还没同步过来」，逼用户手动刷新。
  useEffect(() => {
    if (state.step !== 8 || deployState?.status !== 'done') return
    if (autoAdvance.current === 'done') return
    autoAdvance.current = 'done'
    void apiGet<StateReply>('/api/relay/agent/setup-state')
      .then((reply) => {
        if (stepRef.current !== 8) return
        const saved = reply.ok && reply.state ? reply.state : {}
        patch({
          step: 9, done: true,
          serverIp: saved.serverIp || state.serverIp,
          frpPorts: saved.frpPorts || state.frpPorts,
          // 带宽可能被部署脚本降档开出来，以云端实际值为准，页面手里的申请前旧值不再用。
          bandwidth: saved.bandwidth || state.bandwidth,
          allocationId: saved.allocationId || state.allocationId,
        })
      })
      .catch(() => { if (stepRef.current === 8) patch({ step: 9, done: true }) })
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.step, deployState?.status])

  // 完成页兜底：用户手快先点了下一步，或者直接恢复到完成页时，服务器地址还没读回来；
  // 这里再读一次本机状态，别让完成页停在一句「还没同步」上。
  useEffect(() => {
    if (state.step !== 9 || state.serverIp) return
    let alive = true
    void apiGet<StateReply>('/api/relay/agent/setup-state')
      .then((reply) => {
        if (!alive || !reply.ok || !reply.state?.serverIp) return
        patch({
          serverIp: reply.state.serverIp,
          frpPorts: reply.state.frpPorts || state.frpPorts,
          bandwidth: reply.state.bandwidth || state.bandwidth,
          allocationId: reply.state.allocationId || state.allocationId,
        })
      })
      .catch(() => {})
    return () => { alive = false }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.step, state.serverIp])

  // 进第二步就代表用户准备把流程走完：后台先把本机 CLI 与系统镜像备好。
  // 刷新后停在第 2–4 步（登录 / 推广）同样补一次触发，避免预取被刷新打断后没人再拉起。
  // 接口只触发、立刻返回；失败由它自己写状态并通知盯流程的 AI，这里不拦用户。
  useEffect(() => {
    if (state.step < 1 || state.step > 3 || prepareStartedHere.current) return
    prepareStartedHere.current = true
    void apiPost('/api/relay/agent/setup-prepare', {}, { timeoutMs: 5000 }).catch(() => {})
  }, [state.step])

  useEffect(() => {
    // 恢复完成前不要写，否则首次渲染的初始值会先把已存的进度覆盖掉。
    if (!restored.current) return
    if (devSkipWrite.current) return
    // 本机状态被清理过（用户取消后删了文件）：停止页面回写，别把它又写回来。
    if (deployCleanedRef.current) return
    try { localStorage.setItem(KEY, JSON.stringify(state)) } catch { /* 隐私模式 */ }
    // 只回写页面自己拥有的字段：订单号 / 实例 / 镜像 / IP / 端口由部署脚本写，地域只在用户明确选定时单独提交；
    // 整份回写会把后端刚落下的值用页面里的旧值盖掉，挂载后 GET 没回读的旧地域也不能反复盖回去。
    const payload: Record<string, unknown> = {
      step: state.step,
      scope: state.scope,
      billing: state.billing,
      workspace: state.workspace,
      model: state.model,
      term: state.term,
      sessionId: state.sessionId,
      done: state.done,
    }
    // 带宽只在还没分配机器时归页面：EIP 一旦申请下来，实际开出的带宽由部署脚本写回
    // （账号开不出所选值时脚本会降档），页面手里的可能还是申请前选的旧值，回写会把它盖掉。
    if (!state.allocationId) payload.bandwidth = state.bandwidth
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
    if (!zoom) return
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === 'Escape') setZoom(null) }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [zoom])

  const patch = (next: Partial<State>) => setState((current) => ({ ...current, ...next }))
  // 地域只在明确选定时单独提交，通用回写不带它：外部改过的新地域不被页面旧值盖回。
  const submitRegion = (value: string) => {
    void apiPost<StateReply>('/api/relay/agent/setup-state', { region: value }).catch(() => {})
  }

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
  const noRegions = !regionsLoading && catalog !== null && (!currentRegions || currentRegions.length === 0)
  const awaitingPayment = deployState?.status === 'awaiting-payment'
  const doneCount = deployState?.steps?.filter((step) => step.status === 'done').length || 0
  const stepCount = deployState?.steps?.length || DEPLOY_STEPS.length
  const failedStepLabel = deployState?.steps?.find((step) => step.status === 'error')?.label || ''
  const paymentTimedOut = deployState?.status === 'error' && /等待付款超时/.test(deployState?.error || '')
  const failedAction = deployAction(`${deployState?.error || ''} ${deployState?.notice || ''}`, failedStepLabel)
  const priceMissing = !!selectedRegion && (state.billing === 'payg' ? hourlyPrice == null : termPrice == null)
  const planBlocked = !selectedRegion || regionsLoading || priceMissing
  const credToneClass = credTone === 'success' ? 'text-success' : credTone === 'error' ? 'text-error' : 'text-foreground-muted'
  // CDT 未开通 / 未升级只影响流量计费，不再作为进下一步的门槛；其余项仍要全绿。
  const permissionsOk = permissionChecksPass(permChecks)
  const cdtStillPending = cdtPending(permChecks)
  const realnamePending = permChecks.some((check) => !check.ok && check.code === 'realname-required')
  const authLogs = [...prepareLogs, ...(oauth?.logs || [])].sort((a, b) => a.localeCompare(b))
  // 预取没完成或失败时先别让「开始授权」白点：失败会顺带通知 AI，提示音会变成噪音。
  const prepareBlocked = Boolean(prepareHint.text)
  // 包年包月只认已付款：订单号生成但还停在 awaiting-payment 时，不能拿「下一步」绕过付款。
  // 抢占式不按余额数字硬拦：门槛由服务端预检判定；查询失败里只有 network 放行，其余先按提示处理。
  const paymentReady = state.billing === 'payg'
    ? (balanceChecked && (balance !== null || balanceCode === 'network'))
    : Boolean(state.orderId) && Boolean(deployState) && !['awaiting-payment', 'error'].includes(deployState?.status || '')
  const nextLabel = state.step === 7 && !paymentReady
    ? (state.billing === 'payg'
      ? (balanceChecked ? '先处理提示' : '检查余额…')
      : (deployState?.status === 'awaiting-payment' ? '等待付款' : deployState?.status === 'error' ? '订单异常' : '准备订单…'))
    : NEXT_LABELS[state.step]

  useEffect(() => {
    // 目录到达或切换线路 / 计费方式后，当前地域若不在可选列表里，高亮会落到第一项，
    // 但 state.region 还是旧值；这里把真正选中的那项写回，避免弹窗与后端读到两个地域。
    if (!currentRegions?.length) return
    if (currentRegions.some((r) => r.id === state.region)) return
    const aligned = currentRegions[0].id
    patch({ region: aligned })
    submitRegion(aligned)
  // patch 每次渲染都是新函数，这里只按目录与选中地域对齐。
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentRegions, state.region])

  useEffect(() => {
    if (state.step !== 6) return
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
    if (state.step === 7) {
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
    if (state.step !== 7 && state.step !== 8) return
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
          if (reply.state.abandoned) {
            abandonedRef.current = true
            orderStarted.current = true
            setAbandoned(true)
          }
          // 用户删掉本机 setup / deploy 状态文件后，轮询会读回一份干净空态。见过非空态之后
          // 再读到它，就认定本机是被清理过的：别再自动开跑，也别把空态当「还没开始」。
          const steps = reply.state.steps || []
          const empty = status === 'idle' && !reply.state.error && !reply.state.notice
            && (Number(reply.state.generation) || 0) === 0
            && steps.length > 0 && steps.every((step) => step.status === 'pending')
          if (empty) {
            if (deploySeenLiveRef.current) deployCleanedRef.current = true
          } else {
            deploySeenLiveRef.current = true
            deployCleanedRef.current = false
          }
          // 自愈：付款页包年包月，部署停在 idle 但 instance 还没建（如自动下单只跑了一半），
          // 没有报错时就再推一次下单，别让流程卡在「日志停住、订单没生成」。10 秒防抖，
          // 且不在下单进行中（orderRequested）时才推。
          // 需求变更（7349）：用户主动放弃购买后，自动下单与自愈一律停手，点「重新下单」才恢复。
          if (state.step === 7 && state.billing === 'five-years' && status === 'idle'
            && !reply.state.error && !reply.state.notice
            && !reply.state.steps?.find((s: { id: string; status: string }) => s.id === 'instance' && s.status === 'done')
            && !orderRequested.current && !abandonedRef.current && !reply.state.abandoned
            && Date.now() - lastAutoOrderKick.current > 10_000) {
            lastAutoOrderKick.current = Date.now()
            void startOrder(true)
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
      // 状态口只读；等付款的阿里云查询交给后台（前 2 分钟 5 秒、之后 15 秒）和「我已付款」的 POST。
      const delay = document.hidden ? 30_000 : 2_000
      timer = window.setTimeout(() => { void tick() }, delay)
    }
    void tick()
    return () => { alive = false; window.clearTimeout(timer) }
  }, [state.step])

  // 第八步盯着总开关：关着时局域网监听不起、隧道没有本地上游，写回会卡在这上面。
  // 只读状态，不替用户改开关；打开由下面那颗按钮触发。
  useEffect(() => {
    if (state.step !== 8) { setRelayOff(false); return }
    let alive = true
    const load = async () => {
      try {
        const view = await apiGet<{ enabled?: boolean }>('/api/relay/status', { timeoutMs: 5000 })
        if (alive) setRelayOff(view.enabled === false)
      } catch { /* 读不到就按开着处理，不挡原来的流程 */ }
    }
    void load()
    const timer = window.setInterval(() => { void load() }, 5000)
    return () => { alive = false; window.clearInterval(timer) }
  }, [state.step])

  // 授权页盯着本机预取：CLI 没准备好时先别让人白等，失败给重试入口。
  // 进这张图时若 CLI 还没就绪，主动触发一次预取 —— 覆盖「刷新后恢复到第五步」「dev 跳步」，
  // 这些路径不会经过第二步那次触发，否则用户会在这一页无限等一个永远不会开始的下载。
  useEffect(() => {
    if (state.step !== 4) { setPrepareHint({ text: '', failed: false }); return }
    let alive = true
    const load = async () => {
      try {
        const reply = await apiGet<{ ok: boolean; state?: { cli?: { status?: string; detail?: string; downloadedBytes?: number; totalBytes?: number }; image?: { status?: string; downloadedBytes?: number; totalBytes?: number }; logs?: string[] } }>('/api/relay/agent/setup-prepare', { timeoutMs: 5000 })
        if (alive && Array.isArray(reply.state?.logs)) setPrepareLogs(reply.state.logs)
        if (!alive || !reply.state?.cli) return
        const cli = reply.state.cli
        const image = reply.state.image
        const imageText = image?.status === 'downloading' && image.totalBytes
          ? `系统镜像已下载 ${Math.min(99, Math.round(((image.downloadedBytes || 0) / image.totalBytes) * 100))}%`
          : ''
        if (cli.status === 'downloading') {
          setPrepareHint({ text: `本机 CLI 正在后台准备，稍等几秒再开始授权。${imageText ? `（${imageText}）` : ''}`, failed: false })
        }
        else if (cli.status === 'failed') setPrepareHint({ text: `本机 CLI 准备失败：${cli.detail || '未知原因'}`, failed: true })
        else if (cli.status === 'idle') {
          // 从没开始过：这一页主动启动，别等第二步那次（刷新恢复时不会重放）。
          if (!prepareKicked.current) {
            prepareKicked.current = true
            void apiPost('/api/relay/agent/setup-prepare', {}, { timeoutMs: 5000 }).catch(() => {})
          }
          setPrepareHint({ text: '正在后台准备本机 CLI，稍等几秒。', failed: false })
        }
        else setPrepareHint({ text: imageText ? `后台在准备系统镜像（${imageText}），不挡你继续下一步。` : '', failed: false })
      } catch { /* 读不到预取状态就不提示 */ }
    }
    void load()
    const timer = window.setInterval(() => { void load() }, 5000)
    return () => { alive = false; window.clearInterval(timer) }
  }, [state.step])

  const retryPrepare = () => {
    prepareKicked.current = false
    void apiPost('/api/relay/agent/setup-prepare', {}, { timeoutMs: 5000 }).catch(() => {})
    setPrepareHint({ text: '已重新开始准备本机环境，稍等几秒。', failed: false })
  }

  // 订单号由后端写进 setup 状态，下单完成后拉一次补到页面上。
  useEffect(() => {
    if (state.step !== 7 || state.billing !== 'five-years') return
    if (!deployState || !['idle', 'awaiting-payment', 'done'].includes(deployState.status)) return
    void apiGet<StateReply>('/api/relay/agent/setup-state')
      .then((reply) => {
        const orderId = reply.ok ? reply.state?.orderId : ''
        if (orderId && stepRef.current === 7) patch({ orderId })
      })
      .catch(() => {})
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.step, state.billing, deployState?.status])

  // 包年包月进这一页就自动生成未支付订单；抢占式不生成订单。
  useEffect(() => {
    if (state.step !== 7 || state.billing !== 'five-years') return
    if (abandonedRef.current || deployState?.abandoned) return
    if (orderStarted.current) return
    orderStarted.current = true
    void startOrder(true)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.step, state.billing])

  useEffect(() => {
    if (state.step !== 8 || !deployState) return
    const done = deployState.steps?.filter((s) => s.status === 'done').length || 0
    const key = `${deployState.status}:${done}:${deployState.error}:${deployState.notice}`
    if (key === lastDeployNotice.current) return
    lastDeployNotice.current = key
    const positiveNotice = POSITIVE_NOTICES.some((prefix) => (deployState.notice || '').startsWith(prefix))
    const cleanDone = deployState.status === 'done' && !deployState.error
    const cleanIdle = deployState.status === 'idle' && !deployState.error && !deployState.notice
    if (positiveNotice || cleanDone || cleanIdle) setNotifyStatus('')
    // 还没开跑（idle 且干净）不是卡住：直接返回，别把「开始部署」之前的状态当成故障通知 AI。
    if (cleanIdle || cleanDone) return
    if (positiveNotice) return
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

  // 进第 8 步就自动开跑：抢占式没有任何已完成步骤，也必须自动开始，不能等用户点。
  useEffect(() => {
    if (abandonedRef.current || deployState?.abandoned) return
    if (deployCleanedRef.current) return
    if (state.step !== 8 || !deployState || deployState.status !== 'idle') return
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

  /** 第 7 步「生成订单」：后端只跑到下单就停，包年包月会停在等待付款。auto=true 是进页/自愈触发。 */
  const startOrder = async (auto = false) => {
    if (abandonedRef.current) return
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
        '/api/relay/agent/setup-deploy', { action: 'order', explicit: !auto }, { timeoutMs: 20 * 60_000 },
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
    abandonedRef.current = false
    setAbandoned(false)
    setDeployState((prev) => prev && prev.abandoned ? { ...prev, abandoned: false, notice: '' } : prev)
    orderStarted.current = true
    void startOrder()
  }

  /** 用户主动放弃购买：停掉自动下单，云侧取消未付订单并清理本轮临时资源。 */
  const abandonPurchase = async () => {
    if (!window.confirm('放弃购买？会取消未支付订单，并清理本轮导入镜像、临时 OSS 桶、密钥对与安全组；已付款的订单不会被取消。')) return
    if (abandonRunning || orderRunning) return
    abandonedRef.current = true
    setAbandoned(true)
    setAbandonRunning(true)
    try {
      const reply = await apiPost<{ ok: boolean; state?: typeof deployState; error?: { message?: string } }>(
        '/api/relay/agent/setup-deploy', { action: 'abandon' }, { timeoutMs: 5 * 60_000 },
      )
      if (reply.ok && reply.state) {
        setDeployState(reply.state)
        setDeployLogs([])
      } else {
        setDeployPollError(reply.error?.message || '放弃购买没执行完，请看一眼日志再试。')
      }
    } catch {
      setDeployPollError('连接本机失败，放弃购买没执行完，请确认 DSH 开着后再试。')
    } finally {
      setAbandonRunning(false)
    }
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
    // 用户主动点「继续配置」才算重新开始：清掉「本机已被清理」的标记，允许重新写状态。
    deployCleanedRef.current = false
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

  /** 总开关关着时用户点的「打开远程访问并重试」：开开关，再直接重跑写回这一步。 */
  const enableRelayAndRetry = async () => {
    if (relayEnabling) return
    setRelayEnabling(true)
    setRelaySwitchError('')
    try {
      await apiPost('/api/relay/toggle', { enabled: true }, { timeoutMs: 30_000 })
      setRelayOff(false)
      // 开关打开到局域网真的在听还有几秒（写回读的是那一刻的状态），等它在听再重跑；
      // 最多等 20 秒，超时也照常重试，让后端的报错把原因说清楚。
      const startedAt = Date.now()
      while (Date.now() - startedAt < 20_000) {
        try {
          const view = await apiGet<{ enabled?: boolean; lan?: { state?: string } }>('/api/relay/status', { timeoutMs: 5000 })
          if (view.enabled === false) break
          if (view.lan?.state === 'listening') break
        } catch { /* 读不到就下一轮再看 */ }
        await new Promise((resolve) => window.setTimeout(resolve, 1500))
      }
      await deployNext()
    } catch (error) {
      setRelaySwitchError(errorText(error))
    } finally {
      setRelayEnabling(false)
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
    if (state.step === 6 && catalogError) return
    if (state.step === 1) {
      void launchConversation().then((started) => {
        if (!started) return
        patch({ step: 2 })
      })
      return
    }
    const step = state.step + 1
    const chosenRegion = regionOverride || (step === 6 && !state.region ? 'cn-chengdu' : '')
    patch({
      step,
      done: step === STEPS.length - 1,
      ...(chosenRegion ? { region: chosenRegion } : {}),
    })
    if (chosenRegion) submitRegion(chosenRegion)
  }
  /** 只读实名预检：只有明确 certified=false 才拦；接口不可用/权限不足/网络失败都按未知放行。 */
  const checkRealName = async (): Promise<'ok' | 'required' | 'unknown'> => {
    setRealnameChecking(true)
    try {
      const reply = await apiGet<{ certified?: boolean | null }>('/api/relay/agent/setup-realname', { timeoutMs: 9000 })
      if (reply.certified === false) {
        setRealnameBlock('阿里云返回这个主账号还没完成实名认证，请先到阿里云账号中心完成实名，再点「我已实名，继续」。')
        return 'required'
      }
      if (reply.certified === true) {
        setRealnameBlock('')
        setRealnameNotice('')
        return 'ok'
      }
      setRealnameBlock('')
      setRealnameNotice('实名状态没能自动预检（接口不可用或网络问题），已先放行；请以阿里云账号中心「我的主体」显示为准。')
      return 'unknown'
    } catch {
      setRealnameBlock('')
      setRealnameNotice('实名状态没能自动预检（连不上本机检查口），已先放行；请以阿里云账号中心「我的主体」显示为准。')
      return 'unknown'
    } finally {
      setRealnameChecking(false)
    }
  }
  const confirmRealName = async () => {
    if (realnameChecking) return
    const result = await checkRealName()
    if (result === 'required') return
    setRealNameDialog(false)
    setRealnameBlock('')
    patch({ step: 3 })
  }
  const next = () => {
    if (state.step === 4) {
      // 授权这一步的「下一步」只放行到权限检查页，授权本身由本页按钮驱动。
      if (oauth?.status !== 'done') {
        setCredStatus('请先在浏览器里完成主账号授权，再点下一步。')
        setCredTone('error')
        return
      }
      if (realnameChecking) return
      void (async () => {
        const result = await checkRealName()
        if (result === 'required') return
        advance()
      })()
      return
    }
    if (state.step === 2) {
      if (!accountMode) return
      setRealNameDialog(true)
      return
    }
    if (state.step === 5) {
      if (!permissionsOk || permChecking) return
      advance()
      return
    }
    if (state.step === 6) {
      if (catalogError || regionsLoading || noRegions) return
      setPlanDialog(true)
      return
    }
    if (state.step === 7 && !paymentReady) return
    advance()
  }

  const goBackTo = (index: number) => {
    if (index >= state.step || index > maxStep) return
    patch({ step: index, done: false })
  }

  const restart = async () => {
    // 先结束上一轮盯流程的会话；归档口不可用（旧宿主）时也不能挡住重置。
    try { await apiPost('/api/relay/agent/setup-session-archive', {}, { timeoutMs: 5000 }) } catch { /* 尽力而为 */ }
    try { await apiPost('/api/relay/agent/aliyun-oauth', { action: 'reset' }, { timeoutMs: 5000 }) } catch { /* 尽力而为 */ }
    setOauth(null)
    setCallbackUrl('')
    setCallbackError('')
    oauthStarted.current = false
    setCredStatus('')
    setCredTone('info')
    setPermChecks([])
    orderStarted.current = false
    orderRequested.current = false
    abandonedRef.current = false
    setAbandoned(false)
    setAbandonRunning(false)
    autoAdvance.current = ''
    sessionCreatedHere.current = false
    reportedStep.current = -1
    setLaunchError('')
    setAiLost(false)
    setNotifyStatus('')
    setDeployPollError('')
    lastDeployNotice.current = ''
    autoContinue.current = false
    deploySeenLiveRef.current = false
    deployCleanedRef.current = false
    autoRelaunched.current = false
    prepareKicked.current = false
    prepareStartedHere.current = false
    setPrepareLogs([])
    setPrepareHint({ text: '', failed: false })
    lastAutoOrderKick.current = 0
    setDeployLogs([])
    maxStepRef.current = 0
    setMaxStep(0)
    try { localStorage.setItem(MAX_KEY, '0') } catch { /* 隐私模式 */ }
    setIntroExpanded(false)
    setAccountMode('')
    patch({ step: 0, done: false, instanceId: '', orderId: '', imageId: '', serverIp: '', sessionId: '', allocationId: '' })
    void apiPost<{ ok: boolean; state?: typeof deployState; error?: { message?: string } }>('/api/relay/agent/setup-deploy', { action: 'reset' })
      .then((reply) => {
        if (reply.ok && reply.state) { setDeployState(reply.state); return }
        // 有步骤正在跑时后端会拒绝重置：如实告诉用户，别让界面假装已重来、后台却还在跑旧的。
        setNotifyStatus(`重置没成功：${reply.error?.message || '可能有步骤还在执行，稍等它结束再点重新走一遍。'}`)
      })
      .catch(() => { setNotifyStatus('重置没成功：连不上本机，请确认 DSH 开着后重试。') })
  }

  const applyOAuthState = (next: OAuthReply) => {
    setOauth(next)
    setCredStatus(next.detail || OAUTH_STATUS_LABEL[next.status] || '')
    setCredTone(next.status === 'error' ? 'error' : next.status === 'done' ? 'success' : 'info')
  }

  /** start 请求单独抽出：端口错误自动重试时复用，同一次忙碌窗口内顺序发起，不受 oauthBusy 状态阻挡。 */
  const requestStart = async (noBrowser: boolean) => {
    const reply = await apiPost<{ ok: boolean; state?: OAuthReply; error?: { message?: string } }>(
      '/api/relay/agent/aliyun-oauth', { action: 'start', noBrowser }, { timeoutMs: 30_000 },
    )
    if (!reply.ok || !reply.state) throw new Error(reply.error?.message || '授权没能启动')
    return reply.state
  }

  /** 点「开始授权」：本机拉起 CLI 的浏览器授权，返回状态后立即转轮询。
   *  noBrowser：本机回环端口绑不上时改走无浏览器模式，回调由用户贴回。 */
  const startOAuth = async (noBrowser = false) => {
    if (oauthBusy) return
    callbackPortRetried.current = noBrowser
    setNoBrowserFallback(noBrowser)
    oauthStarted.current = true
    setOauthBusy(true)
    setCredStatus('正在准备授权…')
    setCredTone('info')
    setPermChecks([])
    try {
      let next = await requestStart(noBrowser)
      const portBlocked = !noBrowser && CALLBACK_PORT_ERROR_RE.test(next.detail || '')
      if (portBlocked) {
        // CLI 在启动阶段就因回环端口绑不上退出、状态直接到 error：当场切 --no-browser 重来，不等轮询。
        callbackPortRetried.current = true
        setNoBrowserFallback(true)
        next = await requestStart(true)
      }
      applyOAuthState(next)
      if (portBlocked) setCredStatus('本机回调端口被系统占用，已改用无浏览器授权：打开授权页后把回调地址贴回来。')
    } catch (error) {
      const message = `没能启动授权：${errorText(error)}`
      setCredStatus(message)
      setCredTone('error')
      void notifyFailure(message, true)
    } finally {
      setOauthBusy(false)
    }
  }

  /** 浏览器没自动弹出时，给用户一个手动点开的入口（授权链接仍由本机 CLI 生成）。 */
  const openAuthUrl = () => {
    if (oauth?.signInUrl) window.open(oauth.signInUrl, '_blank', 'noreferrer')
  }

  const retryOAuth = async () => {
    try { await apiPost('/api/relay/agent/aliyun-oauth', { action: 'reset' }, { timeoutMs: 5000 }) } catch { /* 尽力而为 */ }
    setOauth(null)
    setCallbackUrl('')
    setCallbackError('')
    await startOAuth()
  }

  /** 没有图形浏览器的机器（NAS、远程主机）：在别的设备完成授权后，把回调地址贴回来交给本机 CLI。 */
  const submitCallbackUrl = async () => {
    const value = callbackUrl.trim()
    if (!value || callbackBusy) return
    setCallbackBusy(true)
    setCallbackError('')
    try {
      const reply = await apiPost<{ ok: boolean; state?: OAuthReply; error?: { message?: string } }>(
        '/api/relay/agent/aliyun-oauth', { action: 'callback', callbackUrl: value }, { timeoutMs: 20_000 },
      )
      if (reply.state) applyOAuthState(reply.state)
      if (!reply.ok || !reply.state) throw new Error(reply.error?.message || '这条地址没能交上去')
      if (reply.state.status === 'done') setCallbackUrl('')
      else setCallbackError('地址已交给本机，但还没确认授权成功；确认粘贴的链接带着 code 和 state，稍等几秒看状态，或重新点开始授权再来一次。')
    } catch (error) {
      setCallbackError(errorText(error))
    } finally {
      setCallbackBusy(false)
    }
  }

  /** 刷新页面或从后面步骤回退到授权页时，oauth 内存态丢了，先从后端读回来，
   *  否则明明已授权完成却显示「开始授权」、下一步又被 next() 拦住，用户卡死。 */
  useEffect(() => {
    if (state.step !== 4 || oauth !== null) return
    let alive = true
    void apiGet<{ ok: boolean; state?: OAuthReply }>('/api/relay/agent/aliyun-oauth', { timeoutMs: 5000 })
      // 恢复 GET 在途时用户可能已点「开始授权」；那以后到的旧响应不能覆盖新一轮状态。
      .then((reply) => { if (alive && !oauthStarted.current && reply.ok && reply.state) applyOAuthState(reply.state) })
      .catch(() => { /* 读不到就留空，用户可点开始授权 */ })
    return () => { alive = false }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.step, oauth])

  /** 授权页开着时每 3 秒读一次本机状态：完成要停；失败态也继续看后端（AI 可能已重启授权），
   *  但后端仍是同一个 error 时不覆盖本地提示、也不反复叫 AI，只在状态变了时才处理。 */
  useEffect(() => {
    if (state.step !== 4 || !oauth || !['starting', 'awaiting-auth', 'error'].includes(oauth.status)) return
    let alive = true
    const poll = async () => {
      try {
        const reply = await apiGet<{ ok: boolean; state?: OAuthReply }>('/api/relay/agent/aliyun-oauth', { timeoutMs: 5000 })
        if (!alive || !reply.ok || !reply.state) return
        if (oauth.status === 'error' && reply.state.status === 'error') return
        applyOAuthState(reply.state)
        if (reply.state.status === 'error') {
          if (CALLBACK_PORT_ERROR_RE.test(reply.state.detail || '') && !callbackPortRetried.current) {
            // 端口错误在轮询里才到：自动切无浏览器模式重来，并露出贴回回调入口。
            void startOAuth(true)
            return
          }
          void notifyFailure(`主账号授权失败：${reply.state.detail || '未知原因'}`, true)
        }
      } catch { /* 轮询失败下一次再来，不打断用户授权 */ }
    }
    const timer = window.setInterval(() => { void poll() }, 3000)
    return () => { alive = false; window.clearInterval(timer) }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.step, oauth?.status])

  /** 权限检查页：用只读请求把七个产品权限验一遍，缺了按项给入口，不自动放行。 */
  const runPermissionCheck = async () => {
    if (permChecking) return
    setPermChecking(true)
    try {
      const reply = await apiGet<{ ok: boolean; checks?: { id: string; label: string; ok: boolean; code?: string; detail: string }[]; error?: { message?: string } }>(
        `/api/relay/agent/setup-permissions?region=${encodeURIComponent(state.region || 'cn-chengdu')}`,
        { timeoutMs: 30_000 },
      )
      const checks = reply.checks || []
      if (!checks.length) {
        const detail = reply.error?.message || '检查没返回结果，稍后重试'
        setPermChecks([{ id: 'network', label: '权限检查', ok: false, detail }])
        void notifyFailure(`权限检查页没拿到结果（${detail}）。`, true)
        return
      }
      setPermChecks(checks)
      // 只有 CDT 没过时不发失败通知：页面上那一行提醒和开通入口就够了。
      const blocking = checks.filter((check) => !check.ok && check.code !== 'cdt-disabled')
      if (reply.ok || blocking.length === 0) return
      const denied = blocking.filter((check) => check.code === 'denied')
      // OSS 的 UserDisable 与 RAM 等服务的 Inactive 都是账号侧服务未开通，连同 CDT 一起合并点名，别只报 OSS 或落网络兜底。
      const disabled = checks.filter((check) =>
        !check.ok && (check.code === 'oss-disabled' || check.code === 'account-inactive' || check.code === 'cdt-disabled'))
      const cliMissing = blocking.filter((check) => check.code === 'cli-missing')
      const paramIncompatible = blocking.filter((check) => check.code === 'param-incompatible')
      const network = blocking.filter((check) => check.code === 'network')
      const realname = blocking.filter((check) => check.code === 'realname-required')
      // 明确未实名优先：不能把人引去开通具体云产品；网络类失败仍先让人重试，别误报成服务未开通。
      const reason = realname.length
        ? '账号还没完成实名认证：先去阿里云账号中心完成实名，再回来点「我已实名，重新检查」'
        : paramIncompatible.length
          ? '本机 CLI 版本太低，点重试准备升级后再检查'
        : network.length
          ? '网络不通，先重试一次'
          : disabled.length
          ? `${disabled.map((check) => check.label).join('、')}还没开通：先到对应控制台开通服务，回来点「我已开通，重新检查」`
          : cliMissing.length
            ? '本机 CLI 还没装好，正在后台准备，稍等再点下一步'
            : denied.length
              ? `当前授权账号缺权限：${denied.map((check) => check.label).join('、')}，换有权限的主账号重新授权`
              : '网络不通，先重试一次'
      void notifyFailure(`权限检查页没通过（${reason}）。`, true)
    } catch {
      setPermChecks([{ id: 'network', label: '权限检查', ok: false, detail: '连不上本机检查口，稍后重试' }])
    } finally {
      setPermChecking(false)
    }
  }

  useEffect(() => {
    if (state.step !== 5) return
    void runPermissionCheck()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.step])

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
                    <img src={billingPlans} alt="包年包月：1 个月 9 元、1 年 71.4 元、2 年 120.6 元、3 年 140.58 元、5 年 168 元；按量档采用抢占式实例，按秒计费、需预充值 100 元，可能被阿里云回收，回收后实例和系统盘数据会被释放、无法找回，余额可提现、不用可退款；不满意可在阿里云「费用与成本 - 资源退订」申请退款" className="block w-full" />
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
                    <img src={aliyunFlow} alt="1 注册账号、2 实名认证、3 主账号授权、4 选择地域、5 付款/充值由用户手动完成；6 建机器、7 装服务、8 专属线路由网页与 AI 自动完成" className="block w-full" />
                  </div>
                  <p className="mt-3 text-xs leading-6 text-foreground-muted">注册、实名、授权、选地域和付款由你操作，建机器、装服务和专属线路由网页与 AI 完成；授权后凭证自动续期，不用建子账号、不用抄密钥。先看清楚，再决定要不要往下走。</p>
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
                <p className="leading-7 text-foreground-muted">先确认一下：你手上有没有阿里云账号？</p>
                <div className="grid gap-4 sm:grid-cols-2">
                  <button
                    type="button"
                    onClick={() => setAccountMode('existing')}
                    className={`rounded-xl border p-4 text-left text-sm transition-colors ${accountMode === 'existing' ? 'border-primary bg-background-muted' : 'border-border hover:border-primary'}`}
                  >
                    <span className="block font-medium text-foreground-strong">已有阿里云账号</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setAccountMode('new')}
                    className={`rounded-xl border p-4 text-left text-sm transition-colors ${accountMode === 'new' ? 'border-primary bg-background-muted' : 'border-border hover:border-primary'}`}
                  >
                    <span className="block font-medium text-foreground-strong">还没有阿里云账号</span>
                  </button>
                </div>
                {accountMode === 'new' ? (
                  <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border p-4">
                    <a className="inline-flex items-center justify-center rounded-lg bg-primary px-8 py-3 text-base font-medium text-primary-foreground" href={LOGIN_LINK} target="_blank" rel="noreferrer">我注册</a>
                    <p className="text-xs leading-6 text-foreground-muted">先去注册，回来点下一步。</p>
                  </div>
                ) : null}
              </>
            )}

            {state.step === 4 && (
              <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
                <div className="space-y-4">
                  <p className="leading-7 text-foreground-muted">这一步用你自己的阿里云主账号在浏览器里登录授权，不用再建子账号、也不用抄密钥。授权后凭证交给本机命令行自动管理、会自动续期，后面加设备、重配都不用再授权。</p>
                  <p className="text-xs leading-6 text-foreground-muted">阿里云登录页默认可能先给「RAM 子账号」方式，这套流程要用主账号：点输入框下面的主账号登录入口，再照常登录。</p>
                  <p className="text-xs leading-6 text-foreground-muted">如果授权时报「未被授权」，先用主账号到阿里云 RAM 控制台 → 集成管理 → 第三方应用 → 安装官方应用 → official-cli，再回来点重新授权。这一步每个阿里云账号只需做一次。</p>
                  {prepareHint.text ? (
                    <div className="rounded-lg border border-border p-3 text-sm">
                      <p className={prepareHint.failed ? 'text-error' : 'text-foreground-muted'}>{prepareHint.text}</p>
                      {prepareHint.failed ? (
                        <button type="button" className="mt-2 rounded-lg border border-border px-4 py-2 text-sm" onClick={retryPrepare}>重试准备</button>
                      ) : null}
                    </div>
                  ) : null}
                  <div className="rounded-lg border border-border p-4 text-sm">
                    <div className="flex flex-wrap items-center gap-3">
                      <button
                        type="button"
                        className="rounded-lg bg-primary px-6 py-2.5 text-sm font-medium text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50"
                        onClick={() => { void startOAuth() }}
                        disabled={oauthBusy || prepareBlocked || oauth?.status === 'done' || oauth?.status === 'awaiting-auth' || oauth?.status === 'starting'}
                      >
                        {oauthBusy ? '正在准备…' : oauth?.status === 'done' ? '已完成授权' : prepareHint.failed ? '先重试准备' : prepareBlocked ? '本机准备中…' : oauth?.status === 'awaiting-auth' ? '等待你授权' : '开始授权'}
                      </button>
                      {(oauth?.status === 'error' || oauth?.status === 'done') ? (
                        <button type="button" className="rounded-lg border border-border px-4 py-2" onClick={() => { void retryOAuth() }}>重新授权</button>
                      ) : null}
                    </div>
                    {credStatus ? <p className={`mt-3 text-sm ${credToneClass}`}>{credStatus}</p> : null}
                    {realnameBlock ? (
                      <div className="mt-2 text-sm">
                        <p className="text-error">{realnameBlock}</p>
                        <a className="mt-2 inline-flex items-center justify-center rounded-lg border border-border px-4 py-2 text-sm" href={REALNAME_LINK} target="_blank" rel="noreferrer">去阿里云账号中心实名认证</a>
                      </div>
                    ) : null}
                    {oauth?.status === 'done' ? <p className="mt-2 text-sm font-medium text-success">已完成授权，可以点下一步。</p> : null}
                    {oauth?.status === 'error' ? (
                      <div className="mt-2 flex flex-wrap gap-2">
                        <button type="button" className="rounded-lg border border-border px-4 py-2 text-sm" onClick={() => void notifyFailure('主账号浏览器授权失败，请 AI 看看。', true)}>叫 AI 看看</button>
                        {/未被授权|not allowed/i.test(oauth.detail || '') ? (
                          <a className="inline-flex items-center justify-center rounded-lg border border-border px-4 py-2 text-sm" href="https://ram.console.aliyun.com/" target="_blank" rel="noreferrer">去 RAM 控制台安装官方 CLI 应用</a>
                        ) : null}
                      </div>
                    ) : null}
                    {oauth?.status === 'awaiting-auth' ? (
                      <div className="mt-3 space-y-2 text-xs text-foreground-muted">
                        <p>授权页已打开，用你的主账号登录并点同意，浏览器能在这台机器上打开时，它会把回调自动交给本机。若授权页没弹出，点下面的按钮重新打开。</p>
                        {oauth.signInUrl ? (
                          <button type="button" className="rounded-lg bg-primary px-4 py-2 text-xs text-primary-foreground" onClick={openAuthUrl}>重新打开授权页</button>
                        ) : null}
                        <button type="button" className="ml-2 rounded-lg border border-border px-3 py-2 text-xs" onClick={() => { void retryOAuth() }}>等太久、没反应？重新授权</button>
                      </div>
                    ) : null}
                    {(oauth?.status === 'awaiting-auth' || noBrowserFallback) ? (
                      <div className="mt-3 border-t border-border pt-3 text-xs text-foreground-muted">
                        <p>这台机器没有浏览器、或者你是从别的电脑上点开的授权页：同意完之后，把浏览器地址栏里那条以 http://127.0.0.1:12345/ 开头的链接复制下来，贴到这里。链接里要带着 code 和 state 才能用。</p>
                        <div className="mt-2 flex flex-wrap items-center gap-2">
                          <input
                            type="url"
                            inputMode="url"
                            aria-label="粘贴授权回调地址"
                            spellCheck={false}
                            autoComplete="off"
                            className="min-w-0 flex-1 rounded-lg border border-border bg-background px-3 py-2 text-xs text-foreground-strong"
                            placeholder="http://127.0.0.1:12345/cli/callback?code=..."
                            value={callbackUrl}
                            onChange={(event) => { setCallbackUrl(event.target.value); setCallbackError('') }}
                            onKeyDown={(event) => { if (event.key === 'Enter' && callbackUrl.trim() && !callbackBusy) { event.preventDefault(); void submitCallbackUrl() } }}
                            disabled={callbackBusy}
                          />
                          <button
                            type="button"
                            className="rounded-lg border border-border px-3 py-2 text-xs disabled:cursor-not-allowed disabled:opacity-50"
                            onClick={() => { void submitCallbackUrl() }}
                            disabled={callbackBusy || !callbackUrl.trim()}
                          >
                            {callbackBusy ? '提交中…' : '用这条地址完成授权'}
                          </button>
                        </div>
                        {callbackError ? <p className="mt-2 text-xs text-error">{callbackError}</p> : null}
                      </div>
                    ) : null}
                  </div>
                </div>
                <DeployLog lines={authLogs} title="准备与授权日志" empty="进第二步后会在后台自动准备，日志会显示在这里。" />
              </div>
            )}

            {state.step === 3 && (
              <>
                <div className="flex justify-center pt-2">
                  <img className="h-40 w-40 object-contain" src={referralPenguin} alt="戴着礼帽和墨镜、比心感谢的企鹅" />
                </div>
                <p className="pt-3 leading-7 text-foreground-muted">如果方便的话，想麻烦你再帮我点一下下面这个链接。点不点都完全可以，由你自己决定。如果你点了，阿里云那边会把你和我算作推广关系，你之后在阿里云的消费，我能拿到一点点分成；对你这边不会有任何影响，价格、功能都一样，也不会多花钱。</p>
                {realnameNotice ? <p className="text-xs leading-6 text-foreground-muted">{realnameNotice}</p> : null}
                <div className="flex justify-center py-2">
                  <a className="inline-flex items-center justify-center rounded-lg bg-primary px-10 py-4 text-base font-medium text-primary-foreground" href={LINK} target="_blank" rel="noreferrer">点一下我然后再回来</a>
                </div>
              </>
            )}

            {state.step === 5 && (
              <>
                <p className="leading-7 text-foreground-muted">部署会用到下面这些云产品权限。页面会自动检查；除 CDT 外的项目没通过时按提示去开通或授权，回来点「我已开通，重新检查」。CDT 没开通或没升级不影响进下一步，可以之后再去开通。</p>
                <p className="text-xs leading-6 text-foreground-muted">如果提示账号还没实名，先到阿里云账号中心完成实名认证，不用去开通云产品。</p>
                {realnameNotice ? <p className="text-xs leading-6 text-foreground-muted">{realnameNotice}</p> : null}
                <div className="rounded-lg border border-border p-4">
                  {permChecks.length === 0 ? (
                    <p className="text-sm text-foreground-muted">{permChecking ? '正在检查权限…' : '还没拿到检查结果，点下面重新检查。'}</p>
                  ) : (
                    <div className="space-y-3 text-sm">
                      {permChecks.map((check) => {
                        // 网络类失败只是没查成，先让人重试，别把人引去产品控制台开通。
                        const realnameRequired = !check.ok && check.code === 'realname-required'
                        const paramIncompatible = !check.ok && check.code === 'param-incompatible'
                        const action = realnameRequired
                          ? REALNAME_ACTION
                          : (!check.ok && check.code !== 'network' && !paramIncompatible ? CONSOLE_ACTIONS[check.id] : undefined)
                        const guide = realnameRequired
                          ? REALNAME_GUIDE
                          : (!check.ok && check.code !== 'network' && check.code !== 'cli-missing' && !paramIncompatible
                            ? PERMISSION_GUIDES[check.id]
                            : undefined)
                        return (
                          <div key={check.id} className={check.ok ? '' : 'rounded-lg border border-border p-3'}>
                            <div className="flex flex-wrap items-center gap-2">
                              <span className={check.ok ? 'text-foreground-muted' : 'text-error'}>
                                {check.ok ? '✓' : '✗'} {check.label}{check.ok ? '' : `：${check.detail || '没有权限'}`}
                              </span>
                              {!check.ok && action ? (
                                <a className="inline-flex items-center justify-center rounded-lg border border-border px-3 py-1.5 text-xs text-foreground-strong" href={action.href} target="_blank" rel="noreferrer">{action.label}</a>
                              ) : null}
                              {!check.ok && (check.code === 'cli-missing' || paramIncompatible) ? (
                                <button type="button" className="rounded-lg border border-border px-3 py-1.5 text-xs" onClick={retryPrepare}>重试准备</button>
                              ) : null}
                            </div>
                            {guide ? (
                              <div className="mt-2 text-xs leading-6 text-foreground-muted">
                                <p>{guide.text}</p>
                                {guide.shot ? (
                                  <button type="button" className="mt-2 block max-w-md overflow-hidden rounded-lg border border-border" onClick={() => setZoom(guide.shot || null)}>
                                    <img src={guide.shot} alt={`${check.label} 开通示意`} className="block w-full" />
                                  </button>
                                ) : null}
                              </div>
                            ) : null}
                          </div>
                        )
                      })}
                    </div>
                  )}
                  <div className="flex flex-wrap items-center gap-2 pt-3">
                    {permissionsOk ? (
                      cdtStillPending ? (
                        <p className="text-sm text-success">其余权限都通过了，可以进下一步；CDT 还没开通，之后补上即可。</p>
                      ) : (
                        <p className="text-sm text-success">全部通过，可以进下一步。</p>
                      )
                    ) : (
                      <>
                        {permChecks.length > 0 ? (
                          <p className="text-xs text-foreground-muted">没通过的按上面的提示完成实名、开通或授权；处理完点重新检查。</p>
                        ) : null}
                        <button
                          type="button"
                          className="rounded-lg border border-border px-4 py-2 text-sm disabled:cursor-not-allowed disabled:opacity-50"
                          onClick={() => void runPermissionCheck()}
                          disabled={permChecking}
                        >
                          {permChecking ? '正在检查…' : realnamePending ? '我已实名，重新检查' : '我已开通，重新检查'}
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </>
            )}

            {state.step === 6 && (
              <>
                <p className="text-foreground-muted">这一步就开始选套餐了，自己选好然后下一步</p>
                <p className="text-xs leading-6 text-foreground-muted">机器配置固定为 2 核 0.5G 内存、1G 系统盘；这里选地区、计费方式、时长和带宽，价格按这套配置算。</p>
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
                          <span className="block font-medium">抢占式</span>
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
                              onClick={() => { patch({ region: region.id }); submitRegion(region.id) }}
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
                              ? '抢占式市场价按秒计费，先充 100 元'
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

            {state.step === 7 && (
              <>
                <p className="text-foreground-muted">
                  {state.billing === 'five-years'
                    ? '这一页会按刚才选的地区和套餐真实生成一笔未支付订单；付完款再进下一步开始配置。'
                    : '抢占式不生成订单，开机器时按市场价从账户余额按秒扣钱；阿里云可能随时回收，回收后实例和系统盘数据会被释放、无法找回。先确认余额够用；想避免数据丢失，请回上一步改选包年包月。'}
                </p>
                <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
                  <div className="space-y-4">
                    <FlowItem
                      index={1}
                      title="确认地域与套餐"
                      ok
                      detail={`${selectedRegion?.name || state.region || '待选'} · ${state.billing === 'payg' ? '抢占式' : (TERMS.find((t) => t.id === state.term)?.label || '1 个月')} · ${state.bandwidth} Mbps`}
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
                        detail={!balanceChecked ? '正在查询…' : balance === null ? '余额查询失败，稍后重试。' : `当前余额 ${balance} 元${balance < 100 ? '，不够开抢占式的机器。' : '，可以继续。'}`}
                      />
                    )}
                  </div>
                  <DeployLog lines={deployLogs} />
                </div>

                {abandoned ? (
                  <div className="rounded-lg border border-border p-4 text-sm">
                    <p className="font-medium text-foreground-strong">已放弃购买</p>
                    <p className="mt-1 text-foreground-muted">{deployState?.notice || '自动下单已停止，本轮云侧临时资源已清理。'}</p>
                    <div className="mt-3">
                      <button type="button" className="rounded-lg border border-border px-5 py-2.5 text-sm" onClick={retryOrder} disabled={orderRunning}>重新下单</button>
                    </div>
                  </div>
                ) : state.billing === 'five-years' ? (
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
                          {failedAction ? (
                            <a className="inline-flex items-center justify-center rounded-lg border border-border px-5 py-2.5 text-sm" href={failedAction.href} target="_blank" rel="noreferrer">{failedAction.label}</a>
                          ) : null}
                        </div>
                      </>
                    ) : awaitingPayment ? (
                      <>
                        <p className="font-medium text-foreground-strong">等待付款</p>
                        <p className="mt-1 text-foreground-muted">未支付订单已创建，去阿里云账单页付款。页面会自动检测，也可以手动检查。</p>
                        {state.orderId ? <p className="mt-2 text-foreground-strong">订单号：{state.orderId}</p> : null}
                        <PaymentActions checking={paymentChecking} onCheck={() => void checkPayment()} />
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
                    {!abandoned && deployState?.status !== 'done' ? (
                      <div className="mt-3">
                        <button type="button" className="rounded-lg border border-border px-5 py-2.5 text-sm disabled:cursor-not-allowed disabled:opacity-50" onClick={() => void abandonPurchase()} disabled={abandonRunning || orderRunning || deployState?.status === 'running'}>
                          {abandonRunning ? '正在取消并清理…' : '放弃购买'}
                        </button>
                      </div>
                    ) : null}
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
                            ? '阿里云授权已失效，回第 5 步重新用主账号授权一次。'
                            : balanceCode === 'forbidden'
                              ? '这个账号没有查询余额的权限，换个有权限的主账号重新授权。'
                              : balanceCode === 'cli-missing'
                                ? '本机 CLI 还没准备好，稍等几秒再试。'
                                : '余额暂时查不到（网络或阿里云异常），可以先继续，开机器时再确认。'}
                        </p>
                        <div className="mt-3 flex flex-wrap gap-3">
                          <button type="button" className="rounded-lg border border-border px-5 py-2.5" onClick={runBillingFlow}>重新检查</button>
                          {(balanceCode === 'invalid-credential' || balanceCode === 'forbidden') ? (
                            <button type="button" className="rounded-lg border border-border px-5 py-2.5" onClick={() => goBackTo(4)}>回第 5 步重新授权</button>
                          ) : null}
                        </div>
                      </>
                    ) : balance < 100 ? (
                      <>
                        <p className="font-semibold text-error">当前余额 {balance} 元，不够开抢占式的机器。可以先去阿里云充值，再到下一步；余额不足时自动配置的预检会直接拦下，不会创建任何资源，充值后点「重试这一步」接着来。</p>
                        <div className="mt-3 flex flex-wrap gap-3">
                          <a className="inline-flex items-center justify-center rounded-lg bg-primary px-5 py-2.5 font-medium text-primary-foreground" href={RECHARGE_LINK} target="_blank" rel="noreferrer">去阿里云充值</a>
                          <button type="button" className="rounded-lg border border-border px-5 py-2.5" onClick={runBillingFlow}>充好了，重新检查</button>
                        </div>
                      </>
                    ) : (
                      <>
                        <p className="font-medium text-foreground-strong">余额充足（{balance} 元），可以继续了。</p>
                        <p className="mt-1 text-foreground-muted">抢占式不用先付款，下一步会按市场价开机器、按秒扣费；阿里云可能随时回收实例，回收后实例和系统盘数据会被释放、无法找回，想避免就回上一步改选包年包月。</p>
                      </>
                    )}
                  </div>
                )}
              </>
            )}

            {state.step === 8 && (
              <>
                <p className="text-foreground-muted">接下来是自动化流程：脚本会把服务器、公网 IP、frps 和插件配置一次做完；出问题会通知 AI 处理。这一步会真实创建云资源、产生费用。</p>
                {state.billing === 'payg' ? (
                  <p className="text-sm leading-6 text-error">当前按量档是抢占式实例：阿里云可能随时回收，回收后实例和系统盘数据会被释放、无法找回；需要长期保留请改选包年包月。</p>
                ) : null}
                <p className="text-foreground-muted">脚本会在这台电脑上下载 frps、frpc 和阿里云命令行工具，再装到你自己的服务器上。Windows 的杀毒软件可能把它们误报成风险、甚至直接删掉，这是误报；真遇到不用自己删文件、也不要去关防护，回盯流程的对话说一声，AI 会接手处理。</p>
                {lanPort && lanPort !== 51887 ? (
                  <div className="rounded-lg border border-error p-4 text-sm">
                    <p className="text-error">本机面板现在监听 {lanPort}，一键搭建的隧道固定连 51887；先把控制台里的局域网端口改回 51887，再点开始配置，否则装完手机也连不上。</p>
                  </div>
                ) : null}
                {relayOff && deployState?.status !== 'done' ? (
                  <SetupRelaySwitchPrompt
                    busy={relayEnabling}
                    error={relaySwitchError}
                    onEnable={() => { void enableRelayAndRetry() }}
                  />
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
                    <p className="text-error">流程卡在「{failedStepLabel || '某一步'}」：{paymentTimedOut ? (deployState.notice || deployState.error) : (deployState.error || deployState.notice || '未知原因')}</p>
                    <p className="mt-1 text-foreground-muted">{paymentTimedOut ? '已经通知 AI。按上面的超时提示处理，这里会自动刷新。' : '已经通知 AI。回 DSH 工作区里那条一键搭建对话看原因和处理进度，这里会自动刷新。也可以点下面「重试这一步」，或让 AI 修好后再继续。'}</p>
                    {paymentTimedOut ? (
                      <PaymentActions checking={paymentChecking} onCheck={() => void checkPayment()} />
                    ) : null}
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button type="button" className="rounded-lg border border-border px-4 py-2 text-sm" onClick={() => void notifyFailure(`请 AI 看一下第八步：卡在「${failedStepLabel || '未知步骤'}」，${deployState.error || deployState.notice || ''}`, true)}>再叫一次 AI</button>
                      {failedAction ? (
                        <a className="inline-flex items-center justify-center rounded-lg border border-border px-4 py-2 text-sm" href={failedAction.href} target="_blank" rel="noreferrer">{failedAction.label}</a>
                      ) : null}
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
                  <div>
                    <p className="rounded-lg border border-border p-4 text-sm text-foreground-strong">全部配置完成，点下面的「下一步」看结果。</p>
                    {state.frpDegraded ? (
                      <div className="rounded-lg border border-border p-4 text-sm">
                        <p className="text-foreground-muted">{state.frpDegraded}</p>
                        <button type="button" className="mt-2 rounded-lg border border-border px-4 py-2 text-sm" onClick={() => {
                          setDeploying(true)
                          void apiPost<{ ok: boolean; state?: typeof deployState }>('/api/relay/agent/setup-deploy', { action: 'retry-writeback' })
                            .then((reply) => { if (reply.ok && reply.state) setDeployState(reply.state) })
                            .finally(() => setDeploying(false))
                        }} disabled={deploying}>重试写回</button>
                      </div>
                    ) : null}
                  </div>
                ) : deployState?.status === 'awaiting-payment' ? (
                  <div className="rounded-lg border border-border p-4 text-sm">
                    <p className="font-medium text-foreground-strong">等待付款</p>
                    <p className="mt-1 text-foreground-muted">未支付订单已创建，去阿里云账单页付款；页面会自动检测。</p>
                    <PaymentActions checking={paymentChecking} onCheck={() => void checkPayment()} />
                  </div>
                ) : (
                  <div className="flex flex-wrap justify-end gap-3">
                    <button type="button" className="rounded-lg border border-border px-5 py-2.5 text-sm" onClick={() => void notifyFailure(`请 AI 看一下第八步：当前状态 ${deployState?.status || '未知'}，${doneCount}/${stepCount} 步完成。${deployState?.error || deployState?.notice || ''}`, true)}>叫 AI 看看</button>
                    <button type="button" className="rounded-lg bg-primary px-6 py-2.5 text-sm font-medium text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50" onClick={deployNext} disabled={deploying || deployState?.status === 'running'}>
                      {deploying || deployState?.status === 'running' ? '正在执行…' : deployState?.status === 'error' ? '重试这一步' : '继续配置'}
                    </button>
                  </div>
                )}
                {deployCleanedRef.current ? (
                  <p className="text-sm text-foreground-muted">本机状态已被清理，点「继续配置」才会重新开始。</p>
                ) : null}
                {notifyStatus ? <p className="text-sm text-foreground-muted">{notifyStatus}</p> : null}
              </>
            )}

            {state.step === 9 && !state.serverIp ? (
              <div className="rounded-lg border border-border p-6 text-center text-sm">
                <p className="font-medium text-foreground-strong">配置状态还没同步过来</p>
                <p className="mt-2 text-foreground-muted">本机还没读到服务器信息，可能是部署刚结束或状态文件异常，稍等再读取一次。</p>
                <div className="mt-4 flex flex-wrap justify-center gap-3">
                  <button type="button" className="rounded-lg border border-border px-4 py-2" onClick={() => window.location.reload()}>重新读取</button>
                  <button type="button" className="rounded-lg border border-border px-4 py-2" onClick={() => void notifyFailure('第 9 步读不到服务器信息，请检查 setup 状态和部署结果。', true)}>叫 AI 看看</button>
                </div>
              </div>
            ) : null}

            {state.step === 9 && state.serverIp ? (
              <div className="rounded-lg border border-border p-4 text-sm">
                <p className="font-medium">全部配置完成</p>
                <p className="mt-1 text-foreground-muted">服务器和专属隧道已经就绪。已经配过对的手机会靠心跳自动收到这条线路，不用重新扫码；第一次配对的手机请在隧道就绪后回 App 点「重新扫」，扫面板上的最新二维码。凭证由阿里云 CLI 自动管理并续期，不用再手动维护。</p>
                <div className="mt-3 flex flex-wrap justify-center gap-3">
                  <button type="button" className="rounded-lg bg-primary px-5 py-2.5 text-primary-foreground" onClick={() => window.location.assign(`${panelApiUrl(NETWORK_TARGET)}?welcome=1`)}>查看我的网络</button>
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
            {state.step < STEPS.length - 1 && !(state.step === 8 && deployState?.status !== 'done') && !(state.step === 4 && oauth?.status !== 'done') ? (
              <button type="button" className="min-w-36 rounded-lg bg-primary px-6 py-3 text-base font-medium text-primary-foreground shadow-lg disabled:cursor-not-allowed disabled:opacity-50" onClick={next} disabled={(state.step === 1 && optionsLoading) || (state.step === 2 && !accountMode) || (state.step === 5 && (!permissionsOk || permChecking)) || (state.step === 6 && (!!catalogError || regionsLoading || noRegions || (state.billing !== 'payg' ? !termPrice : !hourlyPrice))) || (state.step === 7 && !paymentReady)}>{nextLabel}</button>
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
            {realnameBlock ? <p className="mt-3 text-sm leading-6 text-error">{realnameBlock}</p> : null}
            <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
              <a className="rounded-lg border border-border px-4 py-2.5 text-sm text-foreground-strong" href="https://myaccount.console.aliyun.com/overview" target="_blank" rel="noreferrer">我还没有实名 点我去实名认证</a>
              <div className="flex items-center gap-2">
                <button type="button" className="rounded-lg border border-border px-4 py-2.5 text-sm" onClick={() => setRealNameDialog(false)}>返回</button>
                <button type="button" className="rounded-lg bg-primary px-5 py-2.5 text-sm font-medium text-primary-foreground" disabled={realnameChecking} onClick={() => { void confirmRealName() }}>{realnameChecking ? '正在检查实名状态…' : '我已实名，继续'}</button>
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
              <p>模式：{state.billing === 'payg' ? '抢占式' : '包年包月'}</p>
              {state.billing !== 'payg' ? <p>时长：{TERMS.find((t) => t.id === state.term)?.label || '-'}</p> : null}
              <p>带宽：{state.bandwidth} Mbps</p>
              <p>价格：{state.billing === 'payg' ? (hourlyPrice ? `${hourlyPrice.toFixed(4)} 元/小时（抢占式市场价，按秒计费）` : '抢占式价格查询中') : (termPrice ? `${termPrice} 元` : '价格查询中')}</p>
            </div>
            {state.billing === 'payg' ? (
              <p className="mt-4 text-sm leading-6 text-error">按量档是抢占式实例，阿里云可能随时回收；回收后实例和系统盘数据会被释放、无法找回。想避免请改选包年包月。</p>
            ) : null}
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
