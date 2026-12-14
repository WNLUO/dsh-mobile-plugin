// 2026-12-15：一键搭建网络引导页：逐步引导布局，状态读写本机接口，截图点击放大。
import { useEffect, useState } from 'react'

import { apiGet, apiPost, errorText } from '../lib/api.ts'

import shotMenu from '../../../../docs/aliyun-setup-assets/03-控制台头像菜单.jpg'
import shotRam from '../../../../docs/aliyun-setup-assets/04-RAM概览.jpg'
import shotUsers from '../../../../docs/aliyun-setup-assets/05-用户列表.jpg'
import shotUserCreate from '../../../../docs/aliyun-setup-assets/06-创建用户空表.jpg'
import shotUserFilled from '../../../../docs/aliyun-setup-assets/07-创建用户已填.jpg'
import shotVerify from '../../../../docs/aliyun-setup-assets/08-安全验证.jpg'
import shotKey from '../../../../docs/aliyun-setup-assets/09-创建成功-AccessKey.jpg'
import shotPermission from '../../../../docs/aliyun-setup-assets/12-用户详情-权限管理.jpg'
import shotPolicyOne from '../../../../docs/aliyun-setup-assets/13-新增授权-单选.jpg'
import shotPolicyFour from '../../../../docs/aliyun-setup-assets/14-新增授权-四策略.jpg'
import shotPolicyDone from '../../../../docs/aliyun-setup-assets/15-授权完成.jpg'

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
  done: boolean
}

type StateReply = { ok: boolean; state?: Partial<State>; error?: { message?: string } }

const STEPS = [
  '介绍与选择',
  '注册或登录',
  '实名与关联',
  '子账号与终端',
  '选择地域',
  '付款或充值',
  '自动配置',
  '完成',
]

const NEXT_LABELS = [
  '我选好了，下一步',
  '我已登录或注册',
  '我已实名，下一步',
  '凭证已写入，下一步',
  '地域已确认',
  '我已付款或充值',
  '配置已完成',
  '',
]

const SHOTS = [
  ['控制台头像', shotMenu],
  ['RAM 概览', shotRam],
  ['用户列表', shotUsers],
  ['创建用户', shotUserCreate],
  ['填写信息', shotUserFilled],
  ['安全验证', shotVerify],
  ['AccessKey', shotKey],
  ['权限管理', shotPermission],
  ['新增授权', shotPolicyOne],
  ['四个策略', shotPolicyFour],
  ['授权完成', shotPolicyDone],
] as const

const INITIAL: State = {
  step: 0, scope: 'cn', billing: 'five-years', region: '', workspace: '', model: '',
  instanceId: '', orderId: '', imageId: '', serverIp: '', frpPorts: [51887], done: false,
}
const KEY = 'dsh-ai-setup-state'
const LINK = 'https://www.aliyun.com/minisite/goods?userCode=ze2wkbeo'

function Choice({ active, title, detail, onClick }: { active: boolean; title: string; detail: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`rounded-xl border p-4 text-left transition-all ${active ? 'border-accent bg-accent/5 ring-2 ring-accent/20' : 'border-border hover:border-accent hover:bg-accent/5'}`}
    >
      <span className="block text-base font-medium text-foreground-strong">{title}</span>
      <span className="mt-2 block text-sm leading-6 text-foreground-muted">{detail}</span>
    </button>
  )
}

function Field({ label, value, onChange, placeholder }: { label: string; value: string; onChange: (value: string) => void; placeholder: string }) {
  return (
    <label className="block text-sm">
      <span className="mb-2 block text-sm font-medium text-foreground-strong">{label}</span>
      <input className="w-full rounded-lg border border-border bg-background px-4 py-3 text-sm" value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
    </label>
  )
}

export function AISetupPage() {
  const [state, setState] = useState<State>(INITIAL)
  const [zoom, setZoom] = useState<string | null>(null)
  const [deviceConfig, setDeviceConfig] = useState('')
  const [accessKeyId, setAccessKeyId] = useState('')
  const [accessKeySecret, setAccessKeySecret] = useState('')
  const [credStatus, setCredStatus] = useState('')

  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const reply = await apiGet<StateReply>('/api/relay/agent/setup-state')
        if (alive && reply.ok && reply.state) setState({ ...INITIAL, ...reply.state })
        return
      } catch { /* 接口未挂时用本地状态 */ }
      try {
        const raw = localStorage.getItem(KEY)
        if (alive && raw) setState({ ...INITIAL, ...JSON.parse(raw) })
      } catch { /* 状态坏了就从头 */ }
    })()
    return () => { alive = false }
  }, [])

  useEffect(() => {
    try { localStorage.setItem(KEY, JSON.stringify(state)) } catch { /* 隐私模式 */ }
    void apiPost<StateReply>('/api/relay/agent/setup-state', state).catch(() => {})
  }, [state])

  const patch = (next: Partial<State>) => setState((current) => ({ ...current, ...next }))
  const next = () => {
    if (state.step >= STEPS.length - 1) return
    const step = state.step + 1
    patch({
      step,
      done: step === STEPS.length - 1,
      region: step === 4 && !state.region ? 'cn-chengdu' : state.region,
      serverIp: step === 6 && !state.serverIp ? '<公网 IP>' : state.serverIp,
    })
  }
  const back = () => patch({ step: Math.max(0, state.step - 1), done: false })

  const addDevice = () => {
    const port = Math.max(...state.frpPorts, 51887) + 1
    patch({ frpPorts: [...state.frpPorts, port] })
    setDeviceConfig([
      `serverAddr = "${state.serverIp || '<公网 IP>'}"`,
      'serverPort = 7000',
      'auth.method = "token"',
      'auth.token = "<与服务器相同>"',
      '',
      '[[proxies]]',
      `name = "dsh-mobile-${port}"`,
      'type = "tcp"',
      'localIP = "127.0.0.1"',
      'localPort = 51887',
      `remotePort = ${port}`,
    ].join('\n'))
  }

  const writeCredential = async () => {
    if (!accessKeyId.trim() || !accessKeySecret.trim()) {
      setCredStatus('请先填写 AccessKey ID 和 Secret')
      return
    }
    setCredStatus('写入中…')
    try {
      const reply = await apiPost<{ ok: boolean; error?: { message?: string } }>('/api/relay/agent/aliyun-credential', {
        accessKeyId: accessKeyId.trim(),
        accessKeySecret: accessKeySecret.trim(),
        regionId: state.region || 'cn-chengdu',
        profileName: 'opc-test',
      })
      if (!reply.ok) throw new Error(reply.error?.message || '写入失败')
      setAccessKeySecret('')
      setCredStatus('已写入本机 CLI 配置')
    } catch (error) {
      setCredStatus(`写入失败：${errorText(error)}`)
    }
  }

  return (
    <main className="min-h-screen bg-gradient-to-br from-accent/8 via-background to-background px-4 py-10 text-sm">
      <div className="mx-auto w-full max-w-4xl">
        <div className="mb-8">
          <p className="text-sm font-medium tracking-wide text-accent">DSH · 一键搭建网络</p>
          <h1 className="mt-2 text-3xl font-semibold tracking-tight text-foreground-strong">{STEPS[state.step]}</h1>
          <p className="mt-2 text-sm text-foreground-muted">第 {state.step + 1} / {STEPS.length} 步，按页面提示完成这一步即可。</p>
        </div>

        <div className="mb-6 overflow-hidden rounded-xl border border-border bg-background px-4 py-3">
          <div className="flex items-center justify-between gap-2">
            {STEPS.map((label, i) => (
              <div key={label} className="flex min-w-0 flex-1 items-center gap-2">
                <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-xs font-medium ${i <= state.step ? 'bg-accent text-background' : 'bg-border text-foreground-muted'}`}>
                  {i + 1}
                </span>
                {i < STEPS.length - 1 ? <span className={`hidden h-0.5 flex-1 sm:block ${i < state.step ? 'bg-accent' : 'bg-border'}`} /> : null}
              </div>
            ))}
          </div>
        </div>

        <section className="rounded-2xl border border-border bg-background p-8 shadow-xl">
          <div className="min-h-72 space-y-5 text-base">
            {state.step === 0 && (
              <>
                <p className="text-foreground-muted">先选服务器放在哪、怎么付费。后面所有步骤都按这个选择走。</p>
                <div className="grid gap-3 sm:grid-cols-2">
                  <Choice active={state.scope === 'cn'} title="国内" detail="5 年 168 元，网络好；每月 20GB 免费流量，超出约 0.8 元/GB。" onClick={() => patch({ scope: 'cn' })} />
                  <Choice active={state.scope === 'oversea'} title="海外" detail="免费流量多，但同规格五年是几百元量级，不是 168。" onClick={() => patch({ scope: 'oversea' })} />
                  <Choice active={state.billing === 'five-years'} title="包 5 年" detail="一次付款，长期稳定，适合正式使用。" onClick={() => patch({ billing: 'five-years' })} />
                  <Choice active={state.billing === 'payg'} title="按量付费" detail="按小时扣费，先充值；抢占式可能被回收。" onClick={() => patch({ billing: 'payg' })} />
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="工作区（可选）" value={state.workspace} placeholder="默认工作区" onChange={(workspace) => patch({ workspace })} />
                  <Field label="模型（可选）" value={state.model} placeholder="默认模型" onChange={(model) => patch({ model })} />
                </div>
              </>
            )}

            {state.step === 1 && (
              <>
                <p>没有阿里云账号就先注册；已有账号就直接登录。走推广链接注册下单，作者能拿到官方返佣，不影响你的价格；不想走也可以自己进控制台。</p>
                <a className="inline-block rounded-lg border border-border px-4 py-2.5" href={LINK} target="_blank" rel="noreferrer">打开推广链接</a>
              </>
            )}

            {state.step === 2 && (
              <>
                <p>新用户注册完，请再点一次链接建立关联；然后在控制台确认或完成实名。</p>
                <a className="inline-block rounded-lg border border-border px-4 py-2.5" href={LINK} target="_blank" rel="noreferrer">再次打开推广链接</a>
                <p className="text-xs text-foreground-muted">用手机号加验证码注册，别用支付宝或淘宝第三方登录。</p>
              </>
            )}

            {state.step === 3 && (
              <>
                <p>按截图创建 RAM 子账号，给 ECS、OSS、VPC、BSS 只读、EIP 五个权限。把 AccessKey 填在下面，网页会直接写进本机 CLI 配置，不用再去终端粘贴。</p>
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="AccessKey ID" value={accessKeyId} placeholder="LTAI..." onChange={setAccessKeyId} />
                  <Field label="AccessKey Secret" value={accessKeySecret} placeholder="只填一次，写完即清" onChange={setAccessKeySecret} />
                </div>
                <div className="flex items-center gap-3">
                  <button type="button" className="rounded-lg border border-border px-4 py-2.5" onClick={writeCredential}>写入本机配置</button>
                  {credStatus ? <span className="text-xs text-foreground-muted">{credStatus}</span> : null}
                </div>
                <div className="grid grid-cols-3 gap-3 sm:grid-cols-4">
                  {SHOTS.map(([label, src]) => (
                    <button key={label} type="button" className="flex flex-col gap-1 text-left" onClick={() => setZoom(src)}>
                      <img className="h-20 w-full rounded border border-border object-cover" src={src} alt={label} />
                      <span className="truncate text-xs text-foreground-muted">{label}</span>
                    </button>
                  ))}
                </div>
              </>
            )}

            {state.step === 4 && (
              <>
                <p>AI 会按 IP 预查一次地区，但代理会导致结果不准，最终由你确认。</p>
                <Field label="地域 ID" value={state.region} placeholder="例如 cn-chengdu" onChange={(region) => patch({ region })} />
              </>
            )}

            {state.step === 5 && (
              <p>{state.billing === 'five-years' ? 'AI 已生成未支付订单，请到阿里云控制台「我的订单」按订单号付款。' : '按量付费需要先保证账户余额足够，付款或充值由你完成。'}</p>
            )}

            {state.step === 6 && <p>AI 正在下载镜像、建机器、绑公网 IP、装 frps，并把配置写回插件。这一步会显示进度。</p>}

            {state.step === 7 && (
              <>
                <div className="space-y-2">
                  <p className="text-foreground-strong">配置已完成</p>
                  <p>服务器 IP：{state.serverIp || '<公网 IP>'}</p>
                  <p>地域：{state.region || '-'}</p>
                  <p>frp 端口：{state.frpPorts.join(' / ')}</p>
                  <p className="text-xs text-foreground-muted">私钥只在本机，不显示在这里。</p>
                </div>
                <div className="rounded-lg border border-border p-4 text-sm">
                  <p className="font-medium">最后一步：删除临时子账号</p>
                  <p className="mt-1 text-foreground-muted">配置已经跑完，这个子账号不再需要。删掉后 CLI 里的凭证会失效，但服务器和 frp 隧道不受影响。</p>
                  <a className="mt-2 inline-block rounded-lg border border-border px-4 py-2" href="https://ram.console.aliyun.com/users" target="_blank" rel="noreferrer">去控制台删除</a>
                </div>
                <button type="button" className="rounded-lg border border-border px-4 py-2.5" onClick={addDevice}>为另一台设备生成配置</button>
                {deviceConfig ? (
                  <textarea className="h-40 w-full rounded-md border border-border p-2 font-mono text-xs" readOnly value={deviceConfig} onFocus={(e) => e.currentTarget.select()} />
                ) : null}
              </>
            )}
          </div>

          <div className="mt-8 flex items-center justify-between border-t border-border pt-6">
            {state.step > 0 ? (
              <button type="button" className="rounded-lg border border-border px-5 py-2.5" onClick={back}>上一步</button>
            ) : <span />}
            {state.step < STEPS.length - 1 ? (
              <button type="button" className="rounded-lg bg-accent px-6 py-2.5 font-medium text-background" onClick={next}>{NEXT_LABELS[state.step]}</button>
            ) : null}
          </div>
        </section>
      </div>

      {zoom && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 p-8" onClick={() => setZoom(null)}>
          <img className="max-h-full max-w-full rounded-lg shadow-2xl" src={zoom} alt="放大截图" />
          <button type="button" className="absolute right-8 top-8 rounded-lg bg-white px-4 py-2 text-black" onClick={() => setZoom(null)}>关闭</button>
        </div>
      )}
    </main>
  )
}
