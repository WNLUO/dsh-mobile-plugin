// 2026-12-18：发现关着时端口换号不再被「发布失败」回滚——没有发布这一档，换号照旧生效。
// 2026-12-08：局域网发现只广播一次性随机标签，实例号不进 mDNS；手机配对后按 IP 和端口连接。
// 2026-12-01：主端口占用换号同时兜 EACCES/EPERM，和专属回环入口同一口径（Windows 系统服务 / 保留段）。
// 2026-11-29：端口被占即换号，只有显式固定端口才保留；去掉发现能力拦截。
// 短暂占用先重试原端口；发现重发等待退订结束，失败保留底层原因。
'use strict';
// 只发布已监听入口；发现启用时发布失败就停止换号，现有固定入口仍可使用。

const SERVICE_TYPE = 'dsh-mobile';
// 实例号是到中转注册身份的凭据，不进广播。服务名 / 主机名 / TXT 共用这一枚，进程启动生成一次。
const crypto = require('node:crypto');
const DISCOVERY_LABEL = crypto.randomBytes(6).toString('hex');

function createLanDiscovery({ instanceId, onChange = () => {}, makeBonjour = onError => {
  const { Bonjour } = require('bonjour-service');
  return new Bonjour(undefined, onError);
}, timeoutMs = 5000 } = {}) {
  let client = null;
  let service = null;
  let generation = 0;
  let cancelPending = null;
  let detachErrors = null;
  let stopping = null;
  let view = { state: 'off', error: null };
  const set = (state, error = null) => { view = { state, error }; onChange(); };
  const stop = () => {
    generation += 1;
    cancelPending?.();
    cancelPending = null;
    const oldService = service;
    const oldClient = client;
    const oldDetachErrors = detachErrors;
    service = null;
    client = null;
    detachErrors = null;
    set('off');
    if (stopping) return stopping;
    if (!oldClient && !oldService) return Promise.resolve();
    const closing = new Promise(resolve => {
      let settled = false;
      const timer = setTimeout(finish, 300);
      function finish() {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { oldClient?.destroy(); } catch { /* 已退出 */ }
        oldDetachErrors?.();
        resolve();
      }
      try {
        if (oldService) oldService.stop(finish);
        else finish();
      } catch { finish(); }
    });
    stopping = closing.finally(() => { stopping = null; });
    return stopping;
  };
  const publish = async port => {
    const stopped = stop();
    const own = generation;
    await stopped;
    if (own !== generation) return false;
    set('starting');
    return new Promise(resolve => {
      let settled = false;
      let timer;
      const finish = (ok, error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (own === generation) cancelPending = null;
        if (own === generation) set(ok ? 'ready' : 'error', error || null);
        resolve(ok && own === generation);
      };
      cancelPending = () => finish(false);
      const fail = error => {
        const message = String(error?.message || error);
        if (own !== generation) return finish(false, message);
        if (settled) set('error', message);
        else finish(false, message);
      };
      timer = setTimeout(() => fail(new Error('局域网发现发布超时')), timeoutMs);
      try {
        client = makeBonjour(fail);
        const mdns = client.server?.mdns;
        if (mdns) {
          mdns.on('error', fail);
          detachErrors = () => mdns.removeListener('error', fail);
        }
        service = client.publish({ name: `DSH-${DISCOVERY_LABEL}`, type: SERVICE_TYPE, protocol: 'tcp', host: `dsh-${DISCOVERY_LABEL}.local`, port,
          txt: { id: DISCOVERY_LABEL, v: '1' } });
        service.once('up', () => finish(true));
        service.on('error', fail);
      } catch (error) { fail(error); }
    });
  };
  return { publish, stop, snapshot: () => ({ ...view }) };
}

/** 主端口不可用的三种错误：被占、权限不足、系统策略不允许。三者都让内核另分一次。 */
const PORT_UNAVAILABLE = new Set(['EADDRINUSE', 'EACCES', 'EPERM']);

/**
 * 短暂占用先重试原入口；只有显式固定端口才保留原端口，其余占用即换号。
 *
 * `publishRequired` 是「这一轮有没有发现要发布」：发现关着时调用方给的是发布恒失败的桩，
 * 那不代表换号失败——端口换了就是换了，别把「没有发布这一档」读成「新端口已释放」。
 * 发现启用时语义不变：新端口发布不出去就回滚（手机记着旧端口，静默换号等于把入口弄丢）。
 */
async function bindLanEndpoint({ requestedPort, createProxy, discovery, lockReason = '', isCurrent = () => true, publishRequired = true,
  retryDelays = [250, 750], wait = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  let proxy;
  let changed = false;
  for (let attempt = 0; ; attempt += 1) {
    if (!isCurrent()) throw new Error('局域网配置已更新');
    proxy = createProxy(requestedPort);
    try { await proxy.start(); break; }
    catch (error) {
      await proxy.stop();
      if (!error?.code || !PORT_UNAVAILABLE.has(error.code)) throw error;
      if (attempt < retryDelays.length) { await wait(retryDelays[attempt]); continue; }
      if (lockReason) throw new Error(`端口 ${requestedPort} 已被占用；已开启固定端口，未自动换端口。请释放占用后重试。`);
      if (!isCurrent()) throw new Error('局域网配置已更新');
      proxy = createProxy(0);
      try { await proxy.start(); } catch (retryError) { await proxy.stop(); throw retryError; }
      changed = true;
      break;
    }
  }
  if (!isCurrent()) { await proxy.stop(); throw new Error('局域网配置已更新'); }
  const port = proxy.port();
  const published = await discovery.publish(port);
  if (!isCurrent() || (changed && publishRequired && !published)) {
    const discoveryError = discovery.snapshot?.().error;
    await proxy.stop();
    await discovery.stop();
    throw new Error(changed ? `新端口已释放：局域网发现不可用${discoveryError ? `（${discoveryError}）` : ''}，保留原端口配置，请释放占用后重试。` : '局域网配置已更新');
  }
  return { proxy, port, changed };
}

module.exports = { SERVICE_TYPE, createLanDiscovery, bindLanEndpoint };
