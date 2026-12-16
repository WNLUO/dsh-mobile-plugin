// 2026-12-17：「我的网络」页。配好之后从这里看服务器、给其他设备生成 frpc 配置、重新走引导。
// 设备配置按需生成，生成时先展示「连接服务器 → 添加隧道配置 → 放行端口」的过程；
// 配置默认收起。数据只读本机 setup 状态；私钥只显示路径。
import { useEffect, useRef, useState } from 'react'

import { apiGet, apiPost } from '../lib/api.ts'

type Facts = {
  serverIp: string
  region: string
  scope: 'cn' | 'oversea'
  frpPorts: number[]
  instanceId: string
  imageId: string
  keyFile: string
  done: boolean
}

type FrpcReply = { ok: boolean; port?: number; content?: string; note?: string; warning?: string; error?: { message?: string } }

const EMPTY: Facts = { serverIp: '', region: '', scope: 'cn', frpPorts: [], instanceId: '', imageId: '', keyFile: '', done: false }

const SETUP_TARGET = import.meta.env.DEV ? '/setup-network' : '/api/relay/panel/setup-network'

const GEN_STEPS = ['连接服务器', '添加隧道配置', '放行端口']

function openSetupPage() {
  window.location.assign(SETUP_TARGET)
}

function wait(ms: number) {
  return new Promise((resolve) => window.setTimeout(resolve, ms))
}

export function NetworkManagePage() {
  const [facts, setFacts] = useState<Facts | null>(null)
  const [error, setError] = useState('')
  const [restarting, setRestarting] = useState(false)

  const [frpc, setFrpc] = useState<{ port: number; content: string; note: string; warning: string } | null>(null)
  const [configOpen, setConfigOpen] = useState(false)
  const [copied, setCopied] = useState(false)
  const copiedTimer = useRef(0)

  const [genOpen, setGenOpen] = useState(false)
  const [genStep, setGenStep] = useState(0)
  const [genError, setGenError] = useState('')

  useEffect(() => {
    let alive = true
    void apiGet<{ ok: boolean; state?: Partial<Facts> }>('/api/relay/agent/setup-state')
      .then((reply) => {
        if (!alive) return
        if (!reply.ok || !reply.state) { setError('读不到本机网络配置'); return }
        setFacts({ ...EMPTY, ...reply.state })
      })
      .catch(() => { if (alive) setError('连不上本机，请确认 DSH 开着后重试') })
    return () => { alive = false }
  }, [])

  useEffect(() => () => window.clearTimeout(copiedTimer.current), [])

  const configured = Boolean(facts && (facts.done || facts.serverIp))

  const generateFrpc = async () => {
    if (genOpen) return
    setGenOpen(true)
    setGenStep(1)
    setGenError('')
    setConfigOpen(false)
    await wait(400)
    setGenStep(2)
    try {
      const reply = await apiPost<FrpcReply>('/api/relay/agent/setup-frpc', {})
      if (!reply.ok || !reply.content) {
        setGenError(reply.error?.message || '生成失败，稍后再试')
        setGenStep(5)
        return
      }
      setGenStep(3)
      await wait(350)
      setFrpc({ port: reply.port || 0, content: reply.content, note: reply.note || '', warning: reply.warning || '' })
      setGenStep(4)
    } catch {
      setGenError('连不上本机，请确认 DSH 开着后重试')
      setGenStep(5)
    }
  }

  const copyFrpc = async () => {
    if (!frpc) return
    try {
      await navigator.clipboard.writeText(frpc.content)
      setCopied(true)
      window.clearTimeout(copiedTimer.current)
      copiedTimer.current = window.setTimeout(() => setCopied(false), 1500)
    } catch { /* 浏览器不让写剪贴板时文本域仍可手动复制 */ }
  }

  const closeGen = () => {
    setGenOpen(false)
    if (frpc) setConfigOpen(true)
  }

  return (
    <main className="min-h-screen bg-background px-4 py-10 text-sm">
      <div className="mx-auto w-full max-w-5xl space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-lg font-semibold text-foreground-strong">我的网络</h1>
          {configured ? (
            <button type="button" className="rounded-lg border border-border px-4 py-2.5 text-sm" onClick={() => setRestarting(true)}>
              重新配置一台服务器
            </button>
          ) : null}
        </div>

        {error ? (
          <div className="rounded-lg border border-border p-4">
            <p className="text-error">{error}</p>
            <button type="button" className="mt-3 rounded-lg border border-border px-4 py-2" onClick={() => window.location.reload()}>重新载入</button>
          </div>
        ) : null}

        {!error && facts === null ? <p className="text-foreground-muted">正在读取本机配置…</p> : null}

        {!error && facts && !configured ? (
          <div className="rounded-lg border border-border p-8">
            <div className="flex flex-col items-center text-center">
              <p className="font-medium text-foreground-strong">这台机器还没配过网络</p>
              <p className="mt-2 text-foreground-muted">先走一遍一键搭建，配好后这里会显示服务器信息和设备接入方式。</p>
              <button type="button" className="mt-4 rounded-lg bg-primary px-5 py-2.5 font-medium text-primary-foreground" onClick={openSetupPage}>去配置网络</button>
            </div>
          </div>
        ) : null}

        {!error && configured && facts ? (
          <>
            <div className="rounded-lg border border-border p-4">
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <div>
                  <p className="text-xs text-foreground-muted">公网 IP</p>
                  <p className="mt-1 font-medium text-foreground-strong">{facts.serverIp || '-'}</p>
                </div>
                <div>
                  <p className="text-xs text-foreground-muted">地域</p>
                  <p className="mt-1 font-medium text-foreground-strong">{facts.region || '-'}</p>
                </div>
                <div>
                  <p className="text-xs text-foreground-muted">流量</p>
                  <p className="mt-1 font-medium text-foreground-strong">
                    {facts.scope === 'oversea' ? '每月 200G 免费' : '每月 20G 免费'}，超出 0.8 元/G
                  </p>
                </div>
                <div>
                  <p className="text-xs text-foreground-muted">网络类型</p>
                  <p className="mt-1 font-medium text-foreground-strong">{facts.scope === 'oversea' ? '普通线路' : 'BGP 多线'}</p>
                </div>
              </div>
              <div className="mt-4 border-t border-border pt-3 text-xs leading-6 text-foreground-muted">
                <p>SSH：用户 alpine，只认私钥。</p>
                <p className="break-all">私钥：<span className="font-mono">{facts.keyFile || '~/.dsh/mobile-deploy-key.pem'}</span></p>
                <p className="break-all">实例：{facts.instanceId || '-'} · 镜像：{facts.imageId || '-'}</p>
              </div>
            </div>

            <div className="rounded-lg border border-border p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <p className="font-medium text-foreground-strong">为其他设备添加网络</p>
                  <p className="mt-1 text-foreground-muted">给另一台电脑也接进这条隧道：生成配置，在那台电脑的 DSH 里导入就行。</p>
                </div>
                <button type="button" className="rounded-lg bg-primary px-4 py-2.5 font-medium text-primary-foreground" onClick={() => void generateFrpc()}>
                  {frpc ? '再给一台设备' : '生成设备配置'}
                </button>
              </div>

              {frpc ? (
                <div className="mt-4">
                  <button type="button" className="flex w-full items-center justify-between rounded-lg bg-background-muted px-3 py-2.5 text-sm" onClick={() => setConfigOpen((open) => !open)}>
                    <span className="font-medium text-foreground-strong">设备配置已生成</span>
                    <span className="text-xs text-foreground-muted">{configOpen ? '收起' : '展开'}</span>
                  </button>

                  {configOpen ? (
                    <div className="mt-3 space-y-3">
                      <div className="flex items-center justify-end">
                        <button type="button" className="rounded-lg border border-border px-3 py-1.5 text-xs" onClick={() => void copyFrpc()}>{copied ? '已复制' : '复制配置'}</button>
                      </div>
                      <textarea className="h-44 w-full rounded-lg border border-border bg-background p-3 font-mono text-xs leading-5" readOnly value={frpc.content} onFocus={(event) => event.currentTarget.select()} />
                      {frpc.warning ? <p className="text-xs leading-6 text-error">{frpc.warning}</p> : null}
                      <div className="rounded-lg bg-background-muted p-3 text-xs leading-6 text-foreground-muted">
                        <p className="font-medium text-foreground-strong">在另一台电脑上这样接入：</p>
                        <p className="mt-1">1. 打开那台电脑的 DSH 控制台，找到「导入 frpc 配置」，把上面的内容整段贴进去并保存；插件会自动启动 frpc。</p>
                        <p>2. 手机 App 添加设备时，填这台中转服务器的公网 IP 和端口（直连栏填「IP:端口」；iOS 上优先用它，别用 http 明文地址）。</p>
                        <p>3. 那台电脑的 DSH 面板保持监听 51887，配对后就能从手机上连过去。</p>
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          </>
        ) : null}
      </div>

      {genOpen ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-md rounded-2xl border border-border bg-background p-6 shadow-2xl">
            <h2 className="text-lg font-semibold text-foreground-strong">正在为设备生成配置</h2>
            <p className="mt-1 text-sm text-foreground-muted">给这台网络加一条到另一台电脑的隧道。</p>
            <div className="mt-5 space-y-3">
              {GEN_STEPS.map((label, index) => {
                const done = genStep === 4 || (genStep >= 3 && index < 2) || (genStep >= 2 && index < 1)
                const active = genStep === index + 1 && genStep < 4
                return (
                  <div key={label} className="flex items-center gap-3 text-sm">
                    <span className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs ${done ? 'bg-primary text-primary-foreground' : active ? 'border border-primary text-primary' : 'bg-border text-foreground-muted'}`}>
                      {done ? '✓' : index + 1}
                    </span>
                    <span className={done || active ? 'text-foreground-strong' : 'text-foreground-muted'}>{label}</span>
                  </div>
                )
              })}
            </div>
            {genError ? <p className="mt-4 text-sm text-error">{genError}</p> : null}
            {genStep === 4 ? (
              <div className="mt-5 flex justify-end gap-3">
                <button type="button" className="rounded-lg border border-border px-4 py-2.5 text-sm" onClick={() => setGenOpen(false)}>关闭</button>
                <button type="button" className="rounded-lg bg-primary px-5 py-2.5 text-sm font-medium text-primary-foreground" onClick={closeGen}>查看配置</button>
              </div>
            ) : genStep === 5 ? (
              <div className="mt-5 flex justify-end gap-3">
                <button type="button" className="rounded-lg border border-border px-4 py-2.5 text-sm" onClick={() => setGenOpen(false)}>关闭</button>
                <button type="button" className="rounded-lg border border-border px-4 py-2.5 text-sm" onClick={() => void generateFrpc()}>重试</button>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {restarting ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" onClick={() => setRestarting(false)}>
          <div className="w-full max-w-md rounded-2xl border border-border bg-background p-6 shadow-2xl" onClick={(event) => event.stopPropagation()}>
            <h2 className="text-lg font-semibold text-foreground-strong">重新配置一台服务器？</h2>
            <p className="mt-2 text-sm leading-6 text-foreground-muted">会重新走一遍引导，按你选的地区和套餐再开一台机器。现在这台不会被删除，仍会在阿里云继续计费；如果不再需要，记得去控制台退订。</p>
            <p className="mt-2 text-sm leading-6 text-foreground-muted">已经配好的这台仍然可以正常用，不会因为重新配置而断开。</p>
            <div className="mt-5 flex justify-end gap-3">
              <button type="button" className="rounded-lg border border-border px-4 py-2.5 text-sm" onClick={() => setRestarting(false)}>取消</button>
              <button type="button" className="rounded-lg bg-primary px-5 py-2.5 text-sm font-medium text-primary-foreground" onClick={openSetupPage}>确认重新配置</button>
            </div>
          </div>
        </div>
      ) : null}
    </main>
  )
}
