// 2026-12-17：「我的网络」页。配好之后从这里看服务器、给其他设备生成 frpc 配置、重新走引导。
// 数据只读本机 setup 状态；私钥只显示路径；frpc 配置按需生成，token 只出现在可复制的文本里。
import { useEffect, useState } from 'react'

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

function openSetupPage() {
  window.location.assign(SETUP_TARGET)
}

export function NetworkManagePage() {
  const [facts, setFacts] = useState<Facts | null>(null)
  const [error, setError] = useState('')
  const [restarting, setRestarting] = useState(false)
  const [frpc, setFrpc] = useState<{ port: number; content: string; note: string; warning: string } | null>(null)
  const [frpcLoading, setFrpcLoading] = useState(false)
  const [frpcError, setFrpcError] = useState('')
  const [copied, setCopied] = useState(false)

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

  const configured = Boolean(facts && (facts.done || facts.serverIp))

  const generateFrpc = async () => {
    if (frpcLoading) return
    setFrpcLoading(true)
    setFrpcError('')
    try {
      const reply = await apiPost<FrpcReply>('/api/relay/agent/setup-frpc', {})
      if (reply.ok && reply.content) {
        setFrpc({ port: reply.port || 0, content: reply.content, note: reply.note || '', warning: reply.warning || '' })
        setFacts((current) => (current ? { ...current, frpPorts: [...new Set([...current.frpPorts, reply.port || 0])].sort((a, b) => a - b) } : current))
      } else {
        setFrpcError(reply.error?.message || '生成失败，稍后再试')
      }
    } catch {
      setFrpcError('连不上本机，请确认 DSH 开着后重试')
    } finally {
      setFrpcLoading(false)
    }
  }

  const copyFrpc = async () => {
    if (!frpc) return
    try {
      await navigator.clipboard.writeText(frpc.content)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1500)
    } catch { /* 浏览器不让写剪贴板时文本域仍可手动复制 */ }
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
                  <p className="mt-1 font-medium text-foreground-strong">{facts.scope === 'oversea' ? '每月 200G 免费' : '每月 20G 免费'}</p>
                  <p className="mt-0.5 text-xs text-foreground-muted">超出后 0.8 元/G</p>
                </div>
                <div>
                  <p className="text-xs text-foreground-muted">网络类型</p>
                  <p className="mt-1 font-medium text-foreground-strong">{facts.scope === 'oversea' ? '普通线路' : 'BGP 多线'}</p>
                  <p className="mt-0.5 text-xs text-foreground-muted">{facts.scope === 'oversea' ? '按运营商，线路可能随时变化' : '大厂多线 BGP'}</p>
                </div>
              </div>
              <div className="mt-4 border-t border-border pt-3 text-xs leading-6 text-foreground-muted">
                <p>SSH：用户 alpine，22 端口已放行，只认私钥。</p>
                <p className="break-all">私钥：<span className="font-mono">{facts.keyFile || '~/.dsh/mobile-deploy-key.pem'}</span></p>
                <p className="break-all">实例：{facts.instanceId || '-'} · 镜像：{facts.imageId || '-'}</p>
              </div>
            </div>

            <div className="rounded-lg border border-border p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <p className="font-medium text-foreground-strong">为其他设备添加网络</p>
                  <p className="mt-1 text-foreground-muted">在你另一台电脑上也接进这条隧道。生成一份客户端配置，在那台设备上启动就行。</p>
                </div>
                <button type="button" className="rounded-lg bg-primary px-4 py-2.5 font-medium text-primary-foreground disabled:cursor-not-allowed disabled:opacity-50" onClick={() => void generateFrpc()} disabled={frpcLoading}>
                  {frpcLoading ? '正在生成…' : frpc ? '再生成一个端口' : '生成设备配置'}
                </button>
              </div>

              {frpcError ? <p className="mt-3 text-sm text-error">{frpcError}</p> : null}

              {frpc ? (
                <div className="mt-4 space-y-3">
                  <div className="flex flex-wrap items-center gap-2 text-sm">
                    <span className="rounded-md bg-background-muted px-2 py-1 font-mono text-xs">远程端口 {frpc.port}</span>
                    <button type="button" className="rounded-lg border border-border px-3 py-1.5 text-xs" onClick={() => void copyFrpc()}>{copied ? '已复制' : '复制配置'}</button>
                  </div>
                  <textarea className="h-44 w-full rounded-lg border border-border bg-background p-3 font-mono text-xs leading-5" readOnly value={frpc.content} onFocus={(event) => event.currentTarget.select()} />
                  {frpc.warning ? <p className="text-xs leading-6 text-error">{frpc.warning}</p> : null}
                  {frpc.note ? <p className="text-xs leading-6 text-foreground-muted">{frpc.note}</p> : null}
                  <div className="rounded-lg bg-background-muted p-3 text-xs leading-6 text-foreground-muted">
                    <p className="font-medium text-foreground-strong">在另一台设备上这样用：</p>
                    <p className="mt-1">1. 装好 frp 客户端（frpc），把上面的内容保存成 frpc.toml。</p>
                    <p>2. 端口已经自动在安全组放行；如果上面提示放行失败，先到阿里云手动放行再启动 frpc。</p>
                    <p>3. 那台设备上的 DSH 面板保持监听 51887；然后用手机连它的公网地址和端口。</p>
                  </div>
                </div>
              ) : null}
            </div>
          </>
        ) : null}
      </div>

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
