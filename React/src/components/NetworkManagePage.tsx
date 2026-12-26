// 2026-12-17：「我的网络」页。配好之后从这里看服务器、给其他设备生成 frpc 配置、重新走引导。
// 设备配置生成完后按「我在旁边自己导入 / 让那台设备的 AI 代装」两条路走；
// 配置正文放进单独的弹窗，复制为主、文字按钮查看。
// 2026-12-21：反馈 6115 —— 服务器连不上的排查提示词只按真实现象说，不再写死 7000/frps。
import { useEffect, useRef, useState } from 'react'

import { apiGet, apiPost, panelApiUrl } from '../lib/api.ts'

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

type FrpcReply = { ok: boolean; code?: string; port?: number; content?: string; note?: string; warning?: string; error?: { message?: string } }

const EMPTY: Facts = { serverIp: '', region: '', scope: 'cn', frpPorts: [], instanceId: '', imageId: '', keyFile: '', done: false }

const SETUP_TARGET = import.meta.env.DEV ? '/setup-network' : '/api/relay/panel/setup-network'

const GEN_STEPS = ['连接服务器', '添加隧道配置']

function openSetupPage() {
  window.location.assign(panelApiUrl(SETUP_TARGET))
}

function wait(ms: number) {
  return new Promise((resolve) => window.setTimeout(resolve, ms))
}

/** 那台设备导入后连不通时，给它的 AI 的排查话术。 */
function troublePrompt(serverIp: string, port: number, detail: string) {
  return [
    '这台的 FRP 接入没连上，请帮我排查并修好。',
    `- 中转服务器：${serverIp}:7000（frps）`,
    `- 这台设备的远程端口：${port}`,
    `- 现象：${detail}`,
    '请检查这台设备的 frpc 是否在运行、配置里的 serverAddr / token 是否正确、端口有没有被防火墙或安全组拦住；直接改好并启动，然后把结果告诉我。',
  ].join('\n')
}

/** 连不上服务器本身时的排查话术。 */
function serverTroublePrompt(serverIp: string, detail: string) {
  return [
    '这台电脑连不上服务器，请帮我排查。',
    `- 服务器：${serverIp}`,
    `- 现象：${detail}`,
    '按上面的现象排查后再告诉我。',
  ].join('\n')
}

/** 给另一台设备的 AI 看的提示词：把配置原样塞进去，让它在本机导入。 */
function installPrompt(config: string) {
  return [
    '当前电脑装着 DSH 移动端插件。请把下面这份 FRP 配置添加到它的网络里，不要改端口和 token。',
    '',
    '完成后告诉我 frpc 有没有启动成功；失败就把报错发我。',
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
  const [resetting, setResetting] = useState(false)
  const [welcome, setWelcome] = useState(new URLSearchParams(window.location.search).get('welcome') === '1')

  const [frpc, setFrpc] = useState<{ port: number; content: string; note: string; warning: string } | null>(null)
  const [viewOpen, setViewOpen] = useState(false)
  const [copied, setCopied] = useState('')
  const [copyFailed, setCopyFailed] = useState(false)
  const copiedTimer = useRef(0)

  const [genOpen, setGenOpen] = useState(false)
  const [genStep, setGenStep] = useState(0)
  const [genError, setGenError] = useState('')
  const [genCode, setGenCode] = useState('')
  const [checking, setChecking] = useState(false)
  const [checkResult, setCheckResult] = useState<{ reachable: boolean; detail: string } | null>(null)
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

  useEffect(() => {
    if (!viewOpen && !genOpen) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (viewOpen) { setViewOpen(false); return }
      if (genOpen) setGenOpen(false)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [viewOpen, genOpen])

  const configured = Boolean(facts && (facts.done || facts.serverIp))

  const resetAndReconfigure = async () => {
    if (resetting) return
    setResetting(true)
    try {
      await apiPost('/api/relay/agent/setup-deploy', { action: 'reset' }, { timeoutMs: 20_000 })
    } catch { /* 重置失败也去引导页，页面会重新读本机状态 */ }
    window.location.assign(panelApiUrl(SETUP_TARGET))
  }

  const copyText = async (text: string, which: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(which)
      setCopyFailed(false)
      window.clearTimeout(copiedTimer.current)
      copiedTimer.current = window.setTimeout(() => setCopied(''), 2000)
    } catch {
      setCopied('')
      setCopyFailed(true)
    }
  }

  const checkConnection = async () => {
    if (!frpc || checking) return
    setChecking(true)
    setCheckResult(null)
    try {
      const reply = await apiGet<{ ok: boolean; reachable?: boolean; detail?: string; error?: { message?: string } }>(
        `/api/relay/agent/setup-frpc-check?port=${frpc.port}`,
      )
      if (reply.ok) setCheckResult({ reachable: reply.reachable === true, detail: reply.detail || '' })
      else setCheckResult({ reachable: false, detail: reply.error?.message || '检测失败' })
    } catch {
      setCheckResult({ reachable: false, detail: '连不上本机，请确认 DSH 开着后重试' })
    } finally {
      setChecking(false)
    }
  }

  const generateFrpc = async () => {
    if (genPending.current) return
    genPending.current = true
    setGenOpen(true)
    setGenStep(1)
    setGenError('')
    setGenCode('')
    setCheckResult(null)
    await wait(450)
    setGenStep(2)
    try {
      const reply = await apiPost<FrpcReply>('/api/relay/agent/setup-frpc', {})
      if (!reply.ok || !reply.content) {
        setGenError(reply.error?.message || '生成失败，稍后再试')
        setGenCode(reply.code || '')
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
                <p className="break-all">私钥：<span className="font-mono">{facts.keyFile || '$DSH_HOME/mobile-deploy-key.pem'}</span></p>
                <p className="break-all">实例：{facts.instanceId || '-'} · 镜像：{facts.imageId || '-'}</p>
              </div>
            </div>

            <div className="rounded-lg border border-border p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <p className="font-medium text-foreground-strong">为其他设备添加网络</p>
                  <p className="mt-1 text-foreground-muted">给另一台设备（电脑、服务器都行）也接进这条隧道。</p>
                </div>
                <button type="button" className="rounded-lg bg-primary px-4 py-2.5 font-medium text-primary-foreground" onClick={() => void generateFrpc()}>
                  {frpc ? '再给一台设备' : '生成设备配置'}
                </button>
              </div>

              {frpc ? (
                <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-lg bg-background-muted px-3 py-2.5">
                  <p className="text-sm font-medium text-foreground-strong">设备配置已生成</p>
                  <div className="flex flex-wrap items-center gap-3">
                    <button type="button" className="text-xs text-foreground-muted hover:text-foreground-strong" onClick={() => setViewOpen(true)}>查看配置</button>
                    <button type="button" className="rounded-lg border border-border px-3 py-1.5 text-xs" onClick={() => void copyText(frpc.content, 'card-config')}>{copied === 'card-config' ? '已复制' : '复制配置'}</button>
                  </div>
                </div>
              ) : null}
              {copyFailed ? <p className="mt-2 text-xs text-error">浏览器没给剪贴板权限，点「查看配置」手动选中复制。</p> : null}
            </div>
          </>
        ) : null}
      </div>

      {genOpen ? (
        <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/70 p-4 sm:items-center">
          <div className="relative w-full max-w-lg rounded-2xl border border-border bg-background p-6 shadow-2xl">
            {genStep >= 3 ? (
              <button type="button" aria-label="关闭" className="absolute end-4 top-4 rounded-md px-2 py-1 text-foreground-muted hover:text-foreground-strong" onClick={() => setGenOpen(false)}>✕</button>
            ) : null}

            {genStep < 3 ? (
              <>
                <h2 className="text-lg font-semibold text-foreground-strong">正在为设备生成配置</h2>
                <p className="mt-1 text-sm text-foreground-muted">给这条网络加一条到另一台设备的隧道，通常几秒钟。失败会告诉你原因，可以重试。</p>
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
                {genCode === 'server-unreachable' ? (
                  <div className="mt-3 rounded-lg border border-error p-3 text-xs leading-6 text-error">
                    <p>把服务器的情况交给 AI 排查：</p>
                    <button type="button" className="mt-1 text-sm text-error hover:text-foreground-strong" onClick={() => void copyText(serverTroublePrompt(facts?.serverIp || '', genError), 'server-trouble')}>
                      {copied === 'server-trouble' ? '已复制' : '复制排查提示词'}
                    </button>
                  </div>
                ) : null}
                <div className="mt-5 flex justify-end gap-3">
                  <button type="button" className="rounded-lg border border-border px-4 py-2.5 text-sm" onClick={() => setGenOpen(false)}>关闭</button>
                  <button type="button" className="rounded-lg border border-border px-4 py-2.5 text-sm" onClick={() => void generateFrpc()}>重试</button>
                </div>
              </>
            ) : (
              <>
                <h2 className="text-lg font-semibold text-foreground-strong">配置已生成</h2>
                <p className="mt-1 text-sm text-foreground-muted">选择一种方式，把这台设备接进网络。</p>

                <div className="mt-4 space-y-3">
                  <div className="rounded-xl border border-border p-4">
                    <p className="font-medium text-foreground-strong">我能进入那台设备的插件面板</p>
                    <p className="mt-1 text-sm leading-6 text-foreground-muted">打开那台设备的 DSH 控制台，往下找到「网络配置」里的「FRP」一栏，点「导入」，把配置粘进去保存。</p>
                    <div className="mt-3 flex justify-end">
                      <button type="button" className="rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground" onClick={() => void copyText(frpc?.content || '', 'dialog-config')}>
                        {copied === 'dialog-config' ? '已复制' : '复制配置'}
                      </button>
                    </div>
                    {copied === 'dialog-config' ? <p className="mt-2 text-xs text-foreground-muted">已复制。去那台设备的 DSH 控制台 → 网络配置 → FRP → 导入，粘贴保存。</p> : null}
                  </div>

                  <div className="rounded-xl border border-border p-4">
                    <p className="font-medium text-foreground-strong">我只能通过 App 或 AI 操作它</p>
                    <p className="mt-1 text-sm leading-6 text-foreground-muted">打开 App，给那台设备发一条新对话，把下面的提示词发给它，它就能帮你导入。提示词里带着这条配置的 token，导入后别再外传。</p>
                    <div className="mt-3 flex justify-end">
                      <button type="button" className="rounded-lg border border-border px-4 py-2.5 text-sm" onClick={() => void copyText(installPrompt(frpc?.content || ''), 'dialog-prompt')}>
                        {copied === 'dialog-prompt' ? '已复制' : '复制 AI 提示词'}
                      </button>
                    </div>
                    {copied === 'dialog-prompt' ? <p className="mt-2 text-xs text-foreground-muted">已复制。发给那条对话里的 AI，它会帮你导入并告诉你结果。</p> : null}
                  </div>
                </div>

                {copyFailed ? <p className="mt-3 text-xs text-error">浏览器没给剪贴板权限，点「查看配置」手动选中复制。</p> : null}
                {frpc?.warning ? (
                  <div className="mt-3 rounded-lg border border-error p-3 text-xs leading-6 text-error">
                    <p>{frpc.warning}</p>
                    <button type="button" className="mt-1 underline underline-offset-4" onClick={() => void generateFrpc()}>重新生成一次会自动重试放行</button>
                  </div>
                ) : null}

                {checkResult ? (
                  checkResult.reachable ? (
                    <p className="mt-3 text-xs text-foreground-strong">{checkResult.detail}</p>
                  ) : (
                    <div className="mt-3 rounded-lg border border-error p-3 text-xs leading-6 text-error">
                      <p>{checkResult.detail}</p>
                      <button type="button" className="mt-1 text-sm text-error hover:text-foreground-strong" onClick={() => void copyText(troublePrompt(facts?.serverIp || '', frpc?.port || 0, checkResult.detail), 'trouble')}>
                        {copied === 'trouble' ? '已复制' : '复制排查提示词'}
                      </button>
                    </div>
                  )
                ) : null}

                <div className="mt-5 flex items-center justify-between gap-3">
                  <div className="flex items-center gap-4">
                    <button type="button" className="text-sm text-foreground-muted hover:text-foreground-strong" onClick={() => setViewOpen(true)}>查看配置</button>
                    <button type="button" className="text-sm text-foreground-muted hover:text-foreground-strong disabled:cursor-not-allowed disabled:opacity-50" onClick={() => void checkConnection()} disabled={checking}>
                      {checking ? '检测中…' : '检测连接'}
                    </button>
                  </div>
                  <button type="button" className="rounded-lg border border-border px-4 py-2.5 text-sm" onClick={() => setGenOpen(false)}>完成</button>
                </div>
              </>
            )}
          </div>
        </div>
      ) : null}

      {viewOpen && frpc ? (
        <div className="fixed inset-0 z-[60] flex items-start justify-center overflow-y-auto bg-black/85 p-4 sm:items-center" onClick={() => setViewOpen(false)}>
          <div className="w-full max-w-lg rounded-2xl border border-border bg-background p-6 shadow-2xl" onClick={(event) => event.stopPropagation()}>
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-lg font-semibold text-foreground-strong">设备配置</h2>
              <button type="button" aria-label="关闭" className="rounded-md px-2 py-1 text-foreground-muted hover:text-foreground-strong" onClick={() => setViewOpen(false)}>✕</button>
            </div>
            <p className="mt-1 text-sm text-foreground-muted">复制这段配置，到那台设备的 DSH 控制台 → 网络配置 → FRP → 导入，粘贴保存。</p>
            <textarea className="mt-3 h-56 w-full rounded-lg border border-border bg-background-muted p-3 font-mono text-xs leading-5" readOnly value={frpc.content} onFocus={(event) => event.currentTarget.select()} />
            {copyFailed ? <p className="mt-2 text-xs text-error">浏览器没给剪贴板权限，请手动选中上面的内容复制。</p> : null}
            <div className="mt-4 flex justify-end">
              <button type="button" className="rounded-lg bg-primary px-4 py-2.5 text-sm font-medium text-primary-foreground" onClick={() => void copyText(frpc.content, 'view-config')}>
                {copied === 'view-config' ? '已复制' : '复制配置'}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {welcome ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4">
          <div className="w-full max-w-md rounded-2xl border border-border bg-background p-6 shadow-2xl">
            <h2 className="text-lg font-semibold text-foreground-strong">恭喜，你的网络配置完成了！</h2>
            <p className="mt-2 text-sm leading-6 text-foreground-muted">
              打开手机 App，找到「设置 &gt; 设备管理 &gt; 网络」，看一下有没有 FRP。如果没有，可以重启一下 App，等它连上设备获取线路后会自动把这条网络线路加上。
            </p>
            <div className="mt-5 flex justify-end">
              <button
                type="button"
                className="rounded-lg bg-primary px-5 py-2.5 text-sm font-medium text-primary-foreground"
                onClick={() => {
                  setWelcome(false)
                  const url = new URL(window.location.href)
                  url.searchParams.delete('welcome')
                  window.history.replaceState(null, '', url.toString())
                }}
              >
                知道了
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {restarting ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4" onClick={() => setRestarting(false)}>
          <div className="w-full max-w-md rounded-2xl border border-border bg-background p-6 shadow-2xl" onClick={(event) => event.stopPropagation()}>
            <h2 className="text-lg font-semibold text-foreground-strong">重新配置一台服务器？</h2>
            <p className="mt-2 text-sm leading-6 text-foreground-muted">会重新走一遍引导，按你选的地区和套餐再开一台机器。现在这台不会被删除，仍会在阿里云继续计费；如果不再需要，记得去控制台退订。</p>
            <p className="mt-2 text-sm leading-6 text-foreground-muted">已经配好的这台仍然可以正常用，不会因为重新配置而断开。确认后本机会清掉这台服务器的配置记录，再带你重新走一遍。</p>
            <div className="mt-5 flex justify-end gap-3">
              <button type="button" className="rounded-lg border border-border px-4 py-2.5 text-sm" onClick={() => setRestarting(false)} disabled={resetting}>取消</button>
              <button type="button" className="rounded-lg bg-primary px-5 py-2.5 text-sm font-medium text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50" onClick={() => void resetAndReconfigure()} disabled={resetting}>
                {resetting ? '正在清理本机记录…' : '确认重新配置'}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </main>
  )
}
