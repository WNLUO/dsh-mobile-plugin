// 2026-12-17：网络管理页。一键搭建走完后再进来就是这一页：看服务器信息、加设备、重新走引导；
// 没配过的用户进来会给一条回去配置的入口。数据只读本机 setup 状态，私钥只显示路径。
import { useEffect, useState } from 'react'

import { apiGet } from '../lib/api.ts'

type Facts = {
  serverIp: string
  region: string
  frpPorts: number[]
  instanceId: string
  imageId: string
  keyFile: string
  done: boolean
}

const EMPTY: Facts = { serverIp: '', region: '', frpPorts: [], instanceId: '', imageId: '', keyFile: '', done: false }

/** dev 走 Vite 的预览路由，正式面板走宿主吐同一份 HTML 的那条路由。 */
const SETUP_TARGET = import.meta.env.DEV ? '/setup-network' : '/api/relay/panel/setup-network'

function openSetupPage() {
  window.location.assign(SETUP_TARGET)
}

export function NetworkManagePage() {
  const [facts, setFacts] = useState<Facts | null>(null)
  const [error, setError] = useState('')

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

  return (
    <main className="min-h-screen bg-background px-4 py-10 text-sm">
      <div className="mx-auto w-full max-w-5xl space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-lg font-semibold text-foreground-strong">我的网络</h1>
            <p className="mt-1 text-foreground-muted">已经配置好就到这里看，不用再走一遍引导。</p>
          </div>
          <button type="button" className="rounded-lg border border-border px-4 py-2.5 text-sm" onClick={openSetupPage}>
            {configured ? '重新配置一台服务器' : '去配置网络'}
          </button>
        </div>

        {error ? (
          <div className="rounded-lg border border-border p-4">
            <p className="text-error">{error}</p>
            <button type="button" className="mt-3 rounded-lg border border-border px-4 py-2" onClick={() => window.location.reload()}>重新载入</button>
          </div>
        ) : null}

        {!error && facts === null ? <p className="text-foreground-muted">正在读取本机配置…</p> : null}

        {!error && facts && !configured ? (
          <div className="rounded-lg border border-border p-4">
            <p className="font-medium text-foreground-strong">这台机器还没配过网络</p>
            <p className="mt-1 text-foreground-muted">先走一遍一键搭建，配好后这里会显示服务器信息和设备入口。</p>
            <button type="button" className="mt-3 rounded-lg bg-primary px-5 py-2.5 font-medium text-primary-foreground" onClick={openSetupPage}>去配置网络</button>
          </div>
        ) : null}

        {!error && configured && facts ? (
          <>
            <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
              <div className="space-y-3">
                <div className="rounded-lg border border-border p-4">
                  <p className="font-medium text-foreground-strong">配置已完成</p>
                  <p className="mt-2">服务器 IP：{facts.serverIp || '<公网 IP>'}</p>
                  <p>地域：{facts.region || '-'}</p>
                  <p>frp 端口：{facts.frpPorts.length ? facts.frpPorts.join(' / ') : '-'}</p>
                  <p className="mt-1 text-xs text-foreground-muted">私钥只在本机，不显示在这里。</p>
                </div>
                <div className="rounded-lg border border-border p-4">
                  <button type="button" className="w-full rounded-lg border border-dashed border-border px-4 py-5 text-sm text-foreground-muted transition-colors hover:border-primary hover:text-foreground-strong">
                    为其他设备添加网络
                  </button>
                </div>
              </div>
              <div className="rounded-lg border border-border p-4">
                <p className="font-medium text-foreground-strong">服务器信息</p>
                <div className="mt-2 space-y-1 text-foreground-muted">
                  <p>公网 IP：{facts.serverIp || '-'}</p>
                  <p>地域：{facts.region || '-'}</p>
                  <p>实例 ID：{facts.instanceId || '-'}</p>
                  <p>镜像 ID：{facts.imageId || '-'}</p>
                  <p>frp 端口：{facts.frpPorts.length ? facts.frpPorts.join(' / ') : '-'}</p>
                </div>
                <div className="mt-3 space-y-1 border-t border-border pt-3 text-foreground-muted">
                  <p>SSH 登录：用户 <span className="font-mono text-xs">alpine</span>，端口 22 已放行；只认私钥，不设密码。</p>
                  <p className="break-all">私钥：<span className="font-mono text-xs">{facts.keyFile || '~/.dsh/mobile-deploy-key.pem'}</span></p>
                  <p className="text-xs">私钥只保存在本机，权限 0600，别外传。</p>
                </div>
              </div>
            </div>
          </>
        ) : null}
      </div>
    </main>
  )
}
