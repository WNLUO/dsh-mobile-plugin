// 2026-12-17：「我的网络」页。配好之后从这里看服务器、给其他设备生成 frpc 配置、重新走引导。
// 设备配置按需生成：先跑「连接服务器 → 添加隧道配置」，完成后直接在弹窗里给出复制入口，
// 配置默认收起；也可以复制一段带配置的提示词，让另一台设备的 AI 代装。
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

const GEN_STEPS = ['连接服务器', '添加隧道配置']

function openSetupPage() {
  window.location.assign(SETUP_TARGET)
}

function wait(ms: number) {
  return new Promise((resolve) => window.setTimeout(resolve, ms))
}

/** 给另一台设备的 AI 看的提示词：把配置原样塞进去，让它在本机导入。 */
function installPrompt(config: string) {
  return [
    '我有一台设备要接入我的 DSH 一键搭建网络，公网中转服务器已经配好了。请在这台设备上帮我完成接入：',
    '1. 打开 DSH 控制台，找到「导入 frpc 配置」；如果这台设备还没装 DSH，先告诉我需要装什么。',
    '2. 把下面的配置原样导入并启动 frpc，不要改端口和 token。',
    '',
    '导入后告诉我 frpc 有没有启动成功；失败就把报错发我。',
    '',
    '```toml',
    config,
    '```',
  ].join('\n')
}

export function NetworkManagePage() {
  const [facts, setFacts] = useState<Facts | null>(null)
  const [error, setError] = useState('')
  const [restarting, setRestarting] = useState(false)

  const [frpc, setFrpc] = useState<{ port: number; content: string; note: string; warning: string } | null>(null)
  const [configOpen, setConfigOpen] = useState(false)
  const [copied, setCopied] = useState('')
  const [copyFailed, setCopyFailed] = useState(false)
  const copiedTimer = useRef(0)

  const [genOpen, setGenOpen] = useState(false)
  const [genStep, setGenStep] = useState(0)
  const [genError, setGenError] = useState('')
  const genPending = useRef(false)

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

  const copyText = async (text: string, which: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(which)
      setCopyFailed(false)
      window.clearTimeout(copiedTimer.current)
      copiedTimer.current = window.setTimeout(() => setCopied(''), 1500)
    } catch {
      setCopied('')
      setCopyFailed(true)
    }
  }

  const generateFrpc = async () => {
    if (genPending.current) return
    genPending.current = true
    setGenOpen(true)
    setGenStep(1)
    setGenError('')
    setConfigOpen(false)
    await wait(450)
    setGenStep(2)
    try {
      const reply = await apiPost<FrpcReply>('/api/relay/agent/setup-frpc', {})
      if (!reply.ok || !reply.content) {
        setGenError(reply.error?.message || '生成失败，稍后再试')
        setGenStep(4)
        return
      }
      setFrpc({ port: reply.port || 0, content: reply.content, note: reply.note || '', warning: reply.warning || '' })
      setGenStep(3)
    } catch {
      setGenError('连不上本机，请确认 DSH 开着后重试')
      setGenStep(4)
    } finally {
      genPending.current = false
    }
  }

  const closeGenAndShowConfig = () => {
    setGenOpen(false)
    setConfigOpen(true)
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
                  <p className="mt-1 text-foreground-muted">给另一台设备（电脑、服务器都行）也接进这条隧道：生成配置，在那台设备上导入就行。</p>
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
                      <div className="flex flex-wrap justify-end gap-2">
                        <button type="button" className="rounded-lg border border-border px-3 py-1.5 text-xs" onClick={() => void copyText(frpc.content, 'card-config')}>{copied === 'card-config' ? '已复制' : '复制配置'}</button>
                        <button type="button" className="rounded-lg border border-border px-3 py-1.5 text-xs" onClick={() => void copyText(installPrompt(frpc.content), 'card-prompt')}>{copied === 'card-prompt' ? '已复制' : '复制 AI 安装提示词'}</button>
                      </div>
                      <textarea className="h-44 w-full rounded-lg border border-border bg-background p-3 font-mono text-xs leading-5" readOnly value={frpc.content} onFocus={(event) => event.currentTarget.select()} />
                      {copyFailed ? <p className="text-xs leading-6 text-error">浏览器没给剪贴板权限，手动选中上面的配置复制。</p> : null}
                      {frpc.warning ? <p className="text-xs leading-6 text-error">{frpc.warning}</p> : null}
                      <div className="rounded-lg bg-background-muted p-3 text-xs leading-6 text-foreground-muted">
                        <p className="font-medium text-foreground-strong">在那台设备上这样接入：</p>
                        <p className="mt-1">1. 打开那台设备的 DSH 控制台，找到「导入 frpc 配置」，把上面的内容整段贴进去并保存；插件会自动启动 frpc。</p>
                        <p>2. 手机 App 添加设备时，填这台中转服务器的公网 IP 和端口（直连栏填「IP:端口」；iOS 上优先用它，别用 http 明文地址）。</p>
                        <p>3. 那台设备的 DSH 面板保持监听 51887，配对后就能从手机上连过去。</p>
                        <p className="mt-1">不方便去那台设备操作？点「复制 AI 安装提示词」，把提示词发给那台设备上的 AI，让它代你导入。</p>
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
        <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/70 p-4 sm:items-center">
          <div className="relative w-full max-w-lg rounded-2xl border border-border bg-background p-6 shadow-2xl">
            <button type="button" aria-label="关闭" className="absolute end-4 top-4 rounded-md px-2 py-1 text-foreground-muted hover:text-foreground-strong" onClick={() => (frpc ? closeGenAndShowConfig() : setGenOpen(false))}>✕</button>

            {genStep < 3 ? (
              <>
                <h2 className="text-lg font-semibold text-foreground-strong">正在为设备生成配置</h2>
                <p className="mt-1 text-sm text-foreground-muted">给这条网络加一条到另一台设备的隧道。</p>
                <div className="mt-5 space-y-3">
                  {GEN_STEPS.map((label, index) => {
                    const done = genStep > index + 1
                    const active = genStep === index + 1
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
              </>
            ) : genStep === 4 ? (
              <>
                <h2 className="text-lg font-semibold text-foreground-strong">没能生成配置</h2>
                <p className="mt-2 text-sm text-error">{genError}</p>
                <div className="mt-5 flex justify-end gap-3">
                  <button type="button" className="rounded-lg border border-border px-4 py-2.5 text-sm" onClick={() => setGenOpen(false)}>关闭</button>
                  <button type="button" className="rounded-lg border border-border px-4 py-2.5 text-sm" onClick={() => void generateFrpc()}>重试</button>
                </div>
              </>
            ) : (
              <>
                <h2 className="text-lg font-semibold text-foreground-strong">配置已生成</h2>
                <p className="mt-1 text-sm leading-6 text-foreground-muted">把配置复制到另一台设备上导入就能接入；导入入口在那台设备的 DSH 控制台「导入 frpc 配置」里。不方便过去操作的话，也可以把提示词发给那台设备的 AI。</p>

                <div className="mt-4 flex flex-wrap gap-3">
                  <button type="button" className="rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground" onClick={() => void copyText(frpc?.content || '', 'dialog-config')}>
                    {copied === 'dialog-config' ? '已复制' : '复制配置'}
                  </button>
                  <button type="button" className="rounded-lg border border-border px-4 py-2.5 text-sm" onClick={() => void copyText(installPrompt(frpc?.content || ''), 'dialog-prompt')}>
                    {copied === 'dialog-prompt' ? '已复制' : '复制 AI 安装提示词'}
                  </button>
                </div>

                {copyFailed ? <p className="mt-3 text-xs leading-6 text-error">浏览器没给剪贴板权限，展开下面的配置手动选中复制。</p> : null}
                {frpc?.warning ? <p className="mt-3 text-xs leading-6 text-error">{frpc.warning}</p> : null}

                <button type="button" className="mt-4 flex w-full items-center justify-between rounded-lg bg-background-muted px-3 py-2.5 text-sm" onClick={() => setConfigOpen((open) => !open)}>
                  <span className="text-foreground-strong">查看配置</span>
                  <span className="text-xs text-foreground-muted">{configOpen ? '收起' : '展开'}</span>
                </button>
                {configOpen ? (
                  <textarea className="mt-2 h-40 w-full rounded-lg border border-border bg-background p-3 font-mono text-xs leading-5" readOnly value={frpc?.content || ''} onFocus={(event) => event.currentTarget.select()} />
                ) : null}

                <div className="mt-5 flex justify-end">
                  <button type="button" className="rounded-lg border border-border px-4 py-2.5 text-sm" onClick={closeGenAndShowConfig}>完成</button>
                </div>
              </>
            )}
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
