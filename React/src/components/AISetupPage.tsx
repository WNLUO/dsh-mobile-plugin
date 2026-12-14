// 2026-12-15：一键搭建网络引导页：一次只显示一步，状态读写本机接口，截图点击放大。
import { useEffect, useState } from 'react'

import { apiGet, apiPost } from '../lib/api.ts'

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
  '我选好了',
  '我已登录或注册',
  '我已实名',
  '子账号和终端已配好',
  '地域确认',
  '我已付款或充值',
  '配置完成',
  '',
]

const SHOTS = [
  ['控制台头像菜单', shotMenu],
  ['RAM 概览', shotRam],
  ['用户列表', shotUsers],
  ['创建用户', shotUserCreate],
  ['填写用户信息', shotUserFilled],
  ['安全验证', shotVerify],
  ['创建成功与 AccessKey', shotKey],
  ['权限管理', shotPermission],
  ['新增授权单选', shotPolicyOne],
  ['四个策略', shotPolicyFour],
  ['授权完成', shotPolicyDone],
] as const

const INITIAL: State = {
  step: 0, scope: 'cn', billing: 'five-years', region: '', workspace: '', model: '',
  instanceId: '', orderId: '', imageId: '', serverIp: '', frpPorts: [51887], done: false,
}
const KEY = 'dsh-ai-setup-state'
const LINK = 'https://www.aliyun.com/minisite/goods?userCode=ze2wkbeo'

export function AISetupPage() {
  const [state, setState] = useState<State>(INITIAL)
  const [zoom, setZoom] = useState<string | null>(null)
  const [deviceConfig, setDeviceConfig] = useState('')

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
      } catch { /* 坏了就从头 */ }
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

  return (
    <main className="mx-auto flex w-full max-w-3xl flex-col gap-3 p-5 text-sm">
      <div className="flex flex-wrap gap-2">
        {STEPS.map((label, i) => (
          <span key={label} className={i === state.step ? 'rounded border border-accent px-2 py-1' : 'rounded border px-2 py-1 opacity-60'}>
            {i + 1}. {label}
          </span>
        ))}
      </div>

      <div className="flex flex-wrap gap-2">
        <input className="rounded border px-2 py-1" placeholder="工作区" value={state.workspace} onChange={(e) => patch({ workspace: e.target.value })} />
        <input className="rounded border px-2 py-1" placeholder="模型" value={state.model} onChange={(e) => patch({ model: e.target.value })} />
      </div>

      <section className="rounded border p-4">
        <p className="mb-2 text-base font-medium">{STEPS[state.step]}</p>

        {state.step === 0 && (
          <div className="space-y-2">
            <p>国内 5 年 168 元，网络好，但每月只有 20GB 免费流量，超出约 0.8 元/GB。</p>
            <p>海外免费流量多，但同规格机器贵，五年是几百元量级，不是 168。</p>
            <p>包 5 年稳定但要自己付款；按量付费灵活但要充值，抢占式可能被回收。</p>
            <div className="flex flex-wrap gap-3">
              <label><input type="radio" checked={state.scope === 'cn'} onChange={() => patch({ scope: 'cn' })} /> 国内</label>
              <label><input type="radio" checked={state.scope === 'oversea'} onChange={() => patch({ scope: 'oversea' })} /> 海外</label>
              <label><input type="radio" checked={state.billing === 'five-years'} onChange={() => patch({ billing: 'five-years' })} /> 包 5 年</label>
              <label><input type="radio" checked={state.billing === 'payg'} onChange={() => patch({ billing: 'payg' })} /> 按量付费</label>
            </div>
          </div>
        )}

        {state.step === 1 && (
          <div className="space-y-2">
            <p>可选：走推广链接注册下单，作者能拿到官方返佣，不影响你的价格；不走也可以直接去控制台。</p>
            <p><a className="underline" href={LINK} target="_blank" rel="noreferrer">打开推广链接</a></p>
          </div>
        )}

        {state.step === 2 && (
          <div className="space-y-2">
            <p>新用户注册完，请再点一次链接；然后在控制台确认或完成实名。</p>
            <p><a className="underline" href={LINK} target="_blank" rel="noreferrer">再次打开推广链接</a></p>
          </div>
        )}

        {state.step === 3 && (
          <div className="space-y-2">
            <p>按截图创建 RAM 子账号，给 ECS、OSS、VPC、BSS 只读、EIP 五个权限。AI 已把终端和 CLI 配置界面打开，把密钥填进去即可。</p>
            <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
              {SHOTS.map(([label, src]) => (
                <button key={label} className="flex flex-col gap-1 text-left" onClick={() => setZoom(src)}>
                  <img className="h-24 w-full rounded border object-cover" src={src} alt={label} />
                  <span className="text-xs">{label}</span>
                </button>
              ))}
            </div>
          </div>
        )}

        {state.step === 4 && (
          <div className="space-y-2">
            <p>AI 会先按 IP 预查一次地区，但代理会导致结果不准，最终由你确认。</p>
            <input className="rounded border px-2 py-1" placeholder="地域 ID，例如 cn-chengdu" value={state.region} onChange={(e) => patch({ region: e.target.value })} />
          </div>
        )}

        {state.step === 5 && (
          <p>{state.billing === 'five-years' ? 'AI 已生成未支付订单，请到阿里云控制台“我的订单”按订单号付款。' : '按量付费需要先保证账户余额足够，付款或充值由你完成。'}</p>
        )}

        {state.step === 6 && <p>AI 正在下载镜像、建机器、绑公网 IP、装 frps，并把配置写回插件。这一步会显示进度。</p>}

        {state.step === 7 && (
          <div className="space-y-2">
            <p>配置完成。服务器 IP：{state.serverIp || '<公网 IP>'}；地域：{state.region || '-'}；frp 端口：{state.frpPorts.join(' / ')}。私钥只在本机，不显示在这里。</p>
            <button className="rounded border px-3 py-1" onClick={addDevice}>为另一台设备生成配置</button>
            {deviceConfig ? (
              <textarea className="mt-1 h-40 w-full rounded border p-2 font-mono text-xs" readOnly value={deviceConfig} onFocus={(e) => e.currentTarget.select()} />
            ) : null}
          </div>
        )}
      </section>

      <div className="flex gap-2">
        {state.step > 0 && <button className="rounded border px-3 py-1" onClick={back}>上一步</button>}
        {state.step < STEPS.length - 1 && <button className="rounded bg-accent px-3 py-1" onClick={next}>{NEXT_LABELS[state.step]}</button>}
      </div>

      {zoom && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-6" onClick={() => setZoom(null)}>
          <img className="max-h-full max-w-full" src={zoom} alt="放大截图" />
          <button className="absolute right-5 top-5 rounded bg-white px-3 py-1 text-black" onClick={() => setZoom(null)}>关闭</button>
        </div>
      )}
    </main>
  )
}
