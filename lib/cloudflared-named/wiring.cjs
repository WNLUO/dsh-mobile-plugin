// 2026-12-24：runner 接入本代 ctx.effect 释放，自动更新换代时旧 runner 不再重拉、不清本代地址（反馈 7065:21233）。
// Cloudflare 命名隧道接线：把 runner 挂进装配层，连上后把固定地址写进独立字段
// `cloudflareNamedUrl`（与快速隧道的 cloudflareUrl 并列，命名隧道优先），停用/失败时撤回。
// 端口变化经 provision.updateLocalPort 同步远端 ingress（仅模式 B；模式 A 提示用户去后台改）。
'use strict';

const { createNamedRunner } = require('./runner.cjs');
const provision = require('./provision.cjs');
const api = require('./api.cjs');
const { createExternalProbe } = require('./external-probe.cjs');

/**
 * @param {object} options
 * @param {(label: string, fn: Function) => any} options.mount
 * @param {(message: string, ...rest: any[]) => void} options.warn
 * @param {object} options.state relay.json 内存状态（唯一真值）
 * @param {{ update: (patch: object) => Promise<any> }} options.settings
 * @param {() => number} options.portOf 本机落点端口
 * @param {object} options.ctx 插件 ctx（只为 ctx.effect 与 ctx.get）
 * @param {string} options.name 插件名
 * @param {object} [options.externalProbe] 只读探测系统级托管隧道（只给测试注入）
 * @param {object} [options.runnerOptions] createNamedRunner 的额外注入项（只给测试注入）
 */
function mountNamedCloudflare(options) {
  const { mount, warn, state, settings, portOf, ctx, name } = options;
  // root 只给测试注入；生产用默认的 dshHome 0600 目录。
  const root = options.root;
  // 只读探测系统级托管的命名隧道（不 spawn/kill、不读 token、不写配置）；externalProbe 只给测试注入。
  const externalProbe = options.externalProbe || createExternalProbe();

  // 从本机 0600 文件读模式 / hostname / token —— 绝不从 relay.json 的对外投影读 token。
  const readCreds = () => {
    const meta = provision.readMeta(root);
    const creds = provision.readCredentials(root);
    return { meta, creds };
  };

  let runner;
  try {
    runner = createNamedRunner({
      tokenOf: () => {
        const { creds } = readCreds();
        return creds && creds.tunnelToken ? creds.tunnelToken : '';
      },
      hostnameOf: () => {
        const { meta } = readCreds();
        return meta && meta.hostname ? meta.hostname : '';
      },
      portOf: () => {
        const { meta } = readCreds();
        return meta && meta.localPort ? meta.localPort : Number(portOf()) || 0;
      },
      ipVersionPolicy: () => state.ipVersionPolicy,
      onAddress: (url) => { void settings.update({ cloudflareNamedUrl: url }).catch(warn); },
      onAddressGone: () => { void settings.update({ cloudflareNamedUrl: '' }).catch(warn); },
      ...options.runnerOptions,
    });
  } catch (error) {
    warn('Cloudflare 命名隧道运行器创建失败：%s', error && error.message ? error.message : error);
    const degraded = () => ({ available: false, running: false, url: '', error: `命名隧道初始化失败：${error && error.message ? error.message : error}`, configured: false });
    return { start: async () => degraded(), stop: async () => degraded(), status: degraded, configure: async () => degraded(), disconnect: async () => degraded(), remove: async () => degraded() };
  }

  /** 面板读状态：对外只报 hostname/url/id 等标识，不含任何 token。 */
  function status() {
    const { meta } = readCreds();
    const base = runner.status();
    const external = externalProbe.snapshot();
    return {
      ...base,
      configured: Boolean(meta && meta.hostname) || external.active,
      mode: meta && meta.mode ? meta.mode : '',
      hostname: meta && meta.hostname ? meta.hostname : '',
      tunnelId: meta && meta.tunnelId ? meta.tunnelId : '',
      external,
    };
  }

  /**
   * 面板配置并连接：按模式建/读凭据、落 0600、起进程。
   * input: { mode:'api'|'token', hostname, localPort, apiToken?, accountId?, zoneId?, tunnelToken? }
   */
  async function configure(input = {}) {
    if (externalProbe.snapshot().active) {
      throw api.cfError('CF_EXTERNAL_ACTIVE', '外部托管的命名隧道正在运行，插件不接管，不能保存配置');
    }
    const mode = input.mode === 'token' ? 'token' : 'api';
    const localPort = Number(input.localPort) || Number(portOf()) || 0;
    const result = mode === 'api'
      ? await provision.provisionWithApi({ ...input, localPort })
      : provision.provisionWithToken({ ...input, localPort });

    // 先停旧进程（避免两条命名隧道并存），再落新凭据与标识，再起。
    runner.stop();
    provision.writeMeta({
      mode: result.mode,
      hostname: result.hostname,
      url: result.url,
      localPort: result.localPort,
      tunnelId: result.id || '',
    }, root);
    provision.writeCredentials({
      ...result.credentials,
      tunnelToken: result.tunnelToken || (result.credentials && result.credentials.tunnelToken) || '',
      tunnelId: result.id || '',
    }, root);
    await runner.start();
    return status();
  }

  async function stop() {
    runner.stop();
    await settings.update({ cloudflareNamedUrl: '' }).catch(warn);
    return status();
  }

  async function start() {
    if (externalProbe.snapshot().active) return status();
    const { meta } = readCreds();
    if (!meta || !meta.hostname) throw api.cfError('CF_NOT_CONFIGURED', '还没配置 Cloudflare 命名隧道');
    await runner.start();
    return status();
  }

  /** 断开：停进程并清对外地址；保留凭据供下次一键重连（和 ZeroNews 的 stop/purge 分开同口径）。 */
  async function disconnect() {
    if (externalProbe.snapshot().active) return status();
    return stop();
  }

  /** 删除：显式二次确认后才删隧道与 DNS，清本机凭据。不可逆，面板必须先确认。 */
  async function remove() {
    if (externalProbe.snapshot().active) return status();
    const { meta, creds } = readCreds();
    if (meta && meta.mode === 'api' && creds && creds.apiToken && creds.accountId && meta.tunnelId) {
      try {
        await api.deleteTunnel(creds.apiToken, creds.accountId, meta.tunnelId);
      } catch (err) {
        // 删云端失败就别清本地凭据：留着用户还能重试，不制造「本地没了云端还在」的孤儿。
        throw err;
      }
    }
    runner.stop();
    await settings.update({ cloudflareNamedUrl: '' }).catch(warn);
    provision.clearAll(root);
    return status();
  }

  /** 本机落点端口变了：模式 B 同步远端 ingress；模式 A 返回 false 让面板提示去后台改。 */
  async function syncLocalPort() {
    const { meta, creds } = readCreds();
    if (!meta || !meta.hostname) return false;
    const port = Number(portOf());
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return false;
    if (meta.localPort === port) return false;
    const changed = await provision.updateLocalPort(meta, creds, port);
    if (changed) {
      provision.writeMeta({ ...meta, localPort: port }, root);
      await runner.reconfigure();
    }
    return changed;
  }

  // 上次运行留下的 URL 属于上一条隧道：本轮进程还没连上之前它就是死链（重启 / 热重载都走这里）。
  // 先撤掉，等这轮真正连上再由地址监听写回来；正在跑的实例不误清。
  if (typeof state.cloudflareNamedUrl === 'string' && state.cloudflareNamedUrl && !status().running) {
    void settings.update({ cloudflareNamedUrl: '' }).catch(warn);
  }

  // 外壳持有 runner 时沿用（换代不重启隧道）；本模块自带 runner 已够用，这里只做挂载标记。
  mount('cloudflareNamed', () => runner);

  // 只读探测系统级（systemd）托管的命名隧道；只在有 ctx.effect 的宿主里启动后台刷新。
  if (ctx && typeof ctx.effect === 'function') {
    mount('cloudflareNamed 隧道进程', () => ctx.effect(() => () => { void runner.dispose(); }, `${name}: cloudflareNamed runner`));
    mount('cloudflareNamed 外部探测', () => ctx.effect(() => {
      externalProbe.start();
      return () => externalProbe.stop();
    }, `${name}: cloudflareNamed external probe`));
  }

  return { start, stop, configure, disconnect, remove, status, syncLocalPort };
}

module.exports = { mountNamedCloudflare };
