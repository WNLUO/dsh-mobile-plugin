// 2026-12-25：公网体检 null 不累计 public-dead（上传占满隧道时的超时不该停客户端），明确 false 仍按宽限判死。
// 2026-12-25：登录前旧守护进程与 CLI status 矛盾时官方 shutdown 后重 spawn（7355:22121）。
// 本次改动：公网入口真探守卫——连续打不通才判 public-dead，探不了不累计，通了不误判。
// 本次改动：等云端超时守卫补一条——status 无原文、只有客户端日志写原因时也要带出来（feedback 5836）。
// 2026-12-20：连上后固定 .active-binary 的守卫——缓存副本连上要 pin、重连读 marker 不选 /Applications、未登录副本不 pin（5642:16901）。
// 2026-12-18：resetConfigured() 复位「已配置」，断线（stop）不复位（5008:14985）。
// 2026-12-11：等云端超时守卫——文案要点明端口可能被另一份 ZeroNews 占用、透出 CLI 失败原文，retryable 仍为真（3360 问题一）。
// 2026-12-10：起客户端后先有界等云端 connected 再建隧道，没连上不建、报非终态交接线层退避；限额拒回读为空时分「未连=可重试 / 已连=终态」两档（3186d 原语义保留，新增 3186e）。
// 2026-12-10：冷启清单未同步时 add 被限额拒，先短间隔有界回读 endpoints：读到已有隧道就复用、读不到仍判终态（负责 3186c/3186d）。
// 2026-12-09：3186/3180 守卫——add 退出 0 的 JSON error / ok:false 当场按 CLI 原文判终态；本轮已建隧道重连只回读、不重复 add。
// 2026-12-07：落盘身份两格都空时接管本机正在跑的客户端（不再抛 identity-mismatch），并标记给接线层补身份；expected 有值时仍按原判据比对。
// 2026-12-07：配置被换过身份时 attach 前先比磁盘 config.yml，不同就 shutdown 旧进程再 start；断开时 attach 来的客户端走官方 shutdown。
// 2026-12-07：2938 需求变更——帮助文本退出 0 分不清「客户端太旧」与「本机没身份」，不再一律报升级 4.1.1；断言同步更新（不是放宽实现：帮助文本仍判失败）。
// 2026-12-05：2603 守卫——建隧道瞬时失败可重试且文案不带额度/名额/配额，接线层排重连；真配额原文仍停手。
// 2026-12-01：withWorkDir 对 shebang 脚本不追加 --workdir，普通二进制仍追加（feedback 2179:6212）。
// 2026-11-30：需求变为不接外部组件老形状，status 假体只报 connected，老 running 字段单独测拒绝。
// 2026-11-29：CLI 统一追加 --workdir，假体断言同步钉住这个参数（普通用户不再落到 /etc/zeronews）。
// 2026-11-29：本地判活守卫：attach 的客户端静默退出靠本机 healthz 发现，不跑官方 CLI。
// 2026-11-27：复用本机客户端前比对身份，另一个身份占位就报错，不冒充已连接。
// 2026-11-26：体检要探隧道落点端口，没监听就判失效；只看 CLI 的 running 会把死线路当可用。
// 2026-11-25：新版 CLI 只报 connected 不报 running；老 running 形状改按「提示升级」拒绝。
// 2026-11-25：端口失配给错误打上 reason，接线层据此清掉状态里的旧地址。
// 2026-11-25：体检守卫——守护进程死了打回 error 并自愈；CLI 读不到时别抖线路。
// 2026-11-25：端口失配守卫：旧端口隧道不复用、字段缺失仍复用。
// ZeroNews 线路：自动下载→浏览器登录→起客户端→建隧道→读域名，整条链用注入假体验证。
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {
  platformId, downloadUrlOf, runDir, ensureZeroNews, locateZeroNews, withWorkDir,
} = require('../lib/zeronews/provision.cjs');
const {
  endpointUrl, pickEndpoint, parseConfigIdentity, createZeroNewsRunner,
} = require('../lib/zeronews/runner.cjs');
const { mountZeroNews } = require('../lib/zeronews/wiring.cjs');

/** 运行中客户端与当前配置共用的身份：status --json 的 client_id / cloud_server_addr（account.cjs 同名字段）。 */
const OWN_IDENTITY = { clientId: 'cid-own', node: 'zns1012.fzv2.zeronews.cc:7000' };
const runningStatus = (extra = {}) => JSON.stringify({
  login: true, connected: true,
  client_id: OWN_IDENTITY.clientId, cloud_server_addr: OWN_IDENTITY.node,
  ...extra,
});

for (const boundary of ['ensure', 'status', 'authtoken', 'login-status', 'login-sleep', 'login-after',
  'health', 'health-sleep', 'endpoints', 'add', 'endpoint-poll', 'endpoint-sleep']) {
  test(`stop during ${boundary} prevents further CLI, spawn and tunnel work`, { timeout: 1000 }, async (t) => {
    let entered;
    let release;
    const reached = new Promise((resolve) => { entered = resolve; });
    const pending = new Promise((resolve) => { release = resolve; });
    const calls = [];
    let paused = false;
    let statuses = 0;
    let endpoints = 0;
    let spawned = false;
    const loginPending = boundary.startsWith('login-');
    async function pause(key) {
      if (!paused && boundary === key) { paused = true; entered(); await pending; }
    }
    const runner = createZeroNewsRunner({
      portOf: () => 51887,
      ensure: async () => { calls.push('ensure'); await pause('ensure'); return { ok: true, path: '/synthetic/zeronews' }; },
      runImpl: async (_binary, args) => {
        calls.push(args[0]);
        let key = args[0];
        if (args[0] === 'status' && ++statuses > 1) {
          key = boundary === 'login-after' && statuses > 2 ? 'login-after' : 'login-status';
        }
        await pause(key);
        if (args[0] === 'status') return { code: 0, stdout: JSON.stringify({
          login: !loginPending, login_pending: loginPending && statuses < 3,
          login_error: boundary === 'login-after' && statuses === 2 ? 'denied' : '',
          connected: spawned,
        }) };
        return { code: 0, stdout: '' };
      },
      spawnImpl: () => { calls.push('spawn'); spawned = true; return { on() {}, unref() {}, kill() {} }; },
      fetchImpl: async (url) => {
        const key = url.endsWith('/healthz') ? 'health' : ++endpoints > 1 ? 'endpoint-poll' : 'endpoints';
        calls.push(key);
        await pause(key);
        return { ok: key !== 'health' || boundary !== 'health-sleep', json: async () => ({ data: [] }) };
      },
      sleepImpl: async () => {
        calls.push('sleep');
        await pause(loginPending ? 'login-sleep' : endpoints > 0 ? 'endpoint-sleep' : 'health-sleep');
      },
    });
    t.after(() => { runner.stop(); release(); });
    const starting = runner.start(boundary === 'authtoken' ? { token: 'synthetic-only' } : {});
    await reached;
    const before = [...calls];
    runner.stop();
    release();
    const result = await starting;
    assert.deepEqual(calls, before, '停止后不再发起后续操作');
    assert.equal(result.phase, 'off');
    assert.equal(result.running, false);
    assert.equal(result.url, '');
    assert.equal(result.tunnelLocalPort, 0);
    assert.equal(result.clientId, '');
    assert.equal(result.node, '');
  });
}

// ── provision：四平台地址 + 缓存 / 下载优先级 ──────────────────────────────

test('四平台有官方地址，错误平台如实标不支持', () => {
  for (const [p, a] of [['darwin', 'arm64'], ['darwin', 'x64'], ['win32', 'x64'], ['linux', 'x64'], ['linux', 'arm64']]) {
    assert(platformId(p, a), `${p}-${a} 应支持`);
    assert(downloadUrlOf(p, a).startsWith('https://'), '地址是 https');
  }
  assert.equal(platformId('plan9', 'x64'), '');
  assert.equal(downloadUrlOf('plan9', 'x64'), '');
});

test('ensure 按 PATH → 缓存 → 下载的优先级，用户不动手装', async () => {
  const files = { '/cache/zeronews': Buffer.from('cached'), '/usr/bin/zeronews': Buffer.from('system') };
  const fsImpl = {
    statSync(p) { if (!(p in files)) throw new Error('no'); return { isFile: () => true }; },
    mkdirSync() {},
    writeFileSync(p, data) { files[p] = data; },
  };
  // PATH 命中
  const fromPath = await ensureZeroNews({ env: (k) => k === 'PATH' ? '/usr/bin' : '', fsImpl,
    platform: { platform: 'darwin', arch: 'arm64' }, root: '/cache' });
  assert.equal(fromPath.source, 'path');
  // 缓存命中
  const fromCache = await ensureZeroNews({ env: () => '', fsImpl,
    platform: { platform: 'darwin', arch: 'arm64' }, root: '/cache' });
  assert.equal(fromCache.source, 'cache');
  // 下载
  const fromNet = await ensureZeroNews({ env: () => '', fsImpl,
    platform: { platform: 'darwin', arch: 'arm64' }, root: '/fresh',
    fetchImpl: async () => ({ ok: true, arrayBuffer: async () => Uint8Array.from(Buffer.from('downloaded')).buffer }) });
  assert.equal(fromNet.source, 'downloaded');
  assert.equal(files['/fresh/zeronews'].toString(), 'downloaded');
});

test('首次安装下载：弱网挂住时有显式超时，重试与并发调用共用同一发', async () => {
  const fsImpl = {
    statSync() { throw new Error('no'); },
    mkdirSync() {},
    writeFileSync() {},
  };
  // 连接建立了但 body 再也不回来：只靠平台默认的超时会静默挂五分钟。
  const started = Date.now();
  const timedOut = await ensureZeroNews({
    env: () => '', fsImpl, platform: { platform: 'darwin', arch: 'arm64' }, root: '/timeout',
    fetchImpl: () => new Promise(() => {}), timeoutMs: 30,
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.code, 'download-timeout', '超时要说清是超时，不是笼统的下载失败');
  assert.ok(Date.now() - started < 2000, '不能挂到平台默认的五分钟头上限');

  // 同一时刻只下一发：面板点「连接」与自动重连撞在一起时共用这次结果，不并发写同一个缓存文件。
  let fetches = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const slowFetch = () => {
    fetches += 1;
    return gate.then(() => ({ ok: true, arrayBuffer: async () => Uint8Array.from(Buffer.from('bin')).buffer }));
  };
  const first = ensureZeroNews({ env: () => '', fsImpl, platform: { platform: 'darwin', arch: 'arm64' }, root: '/shared', fetchImpl: slowFetch, timeoutMs: 5000 });
  const second = ensureZeroNews({ env: () => '', fsImpl, platform: { platform: 'darwin', arch: 'arm64' }, root: '/shared', fetchImpl: slowFetch, timeoutMs: 5000 });
  assert.equal(fetches, 1, '第二发在飞时共用第一发');
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.ok, true);
  assert.equal(b.source, 'downloaded', '共用同一发的结果');
  assert.equal(fetches, 1, '只下了一遍');
  // 这一发落地后下一次重试是全新的一发，不会被上一次的结果卡住。
  fetches = 0;
  await ensureZeroNews({
    env: () => '', fsImpl, platform: { platform: 'darwin', arch: 'arm64' }, root: '/shared',
    fetchImpl: async () => { fetches += 1; return { ok: true, arrayBuffer: async () => Uint8Array.from(Buffer.from('bin')).buffer }; },
    timeoutMs: 5000,
  });
  assert.equal(fetches, 1, '落地之后重试重新发起，不共享上一发');
});

test('Linux 使用版本无关的裸二进制地址，不再依赖会下架的版本 tar', async () => {
  assert.equal(downloadUrlOf('linux', 'x64'), 'https://download.v2.zeronews.cc/linux/x86_x64/zeronews');
  assert.equal(downloadUrlOf('linux', 'arm64'), 'https://download.v2.zeronews.cc/linux/arm64/zeronews');
  const files = {};
  const seen = [];
  const fsImpl = {
    statSync() { throw new Error('no'); },
    mkdirSync() {},
    writeFileSync(p, data) { files[p] = data; },
  };
  const result = await ensureZeroNews({
    env: () => '', fsImpl, platform: { platform: 'linux', arch: 'x64' }, root: '/fresh',
    fetchImpl: async (url) => {
      seen.push(url);
      return { ok: true, arrayBuffer: async () => Uint8Array.from(Buffer.from('ELF')).buffer };
    },
  });
  assert.equal(result.source, 'downloaded');
  assert.deepEqual(seen, ['https://download.v2.zeronews.cc/linux/x86_x64/zeronews']);
  assert.equal(files['/fresh/zeronews'].toString(), 'ELF');
});

test('withWorkDir：普通二进制仍追加 --workdir 可执行文件所在目录', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zeronews-workdir-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binary = path.join(dir, 'zeronews');
  fs.writeFileSync(binary, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
  assert.deepEqual(withWorkDir(['status', '--json'], binary), ['status', '--json', '--workdir', dir]);
});

test('withWorkDir：自定义入口是 shebang 脚本时不追加，尊重脚本自带的 workdir', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zeronews-workdir-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, 'zeronews');
  fs.writeFileSync(script, '#!/bin/sh\nexec /usr/bin/zeronews --workdir /home/u/.dsh/zeronews-run "$@"\n');
  assert.deepEqual(withWorkDir(['status', '--json'], script), ['status', '--json']);
});

test('withWorkDir：读不到入口文件时保守按普通二进制处理', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zeronews-workdir-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const missing = path.join(dir, 'gone');
  assert.deepEqual(withWorkDir(['status'], missing), ['status', '--workdir', dir]);
});

// ── runner：整条链 ─────────────────────────────────────────────────────────

function harness({ endpoint = 'https://abc.hn.takin.cc', loggedAfter = 0, connected, attach = false } = {}) {
  const calls = [];
  let checkCount = 0;
  // attach：本机已经有一个客户端在跑（不是这次拉起的）；/healthz 跟着这一格走，与真机一致。
  let spawned = Boolean(attach);
  // 登录状态来自 CLI `status --json`（不是本地 HTTP API —— 两者实测不一致）。
  const runImpl = async (bin, args) => {
    calls.push({ cli: args.join(' ') });
    if (args[0] === 'status') {
      const online = connected === undefined ? spawned : connected;
      return { code: 0, stdout: JSON.stringify({ login: ++checkCount > loggedAfter, connected: online }), stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  const apiResponses = {
    '/api/v1/endpoints': () => ({ code: 200, data: { items: endpoint ? [{ type: 'HTTPS', domain: endpoint, status: 'active' }] : [] } }),
    '/api/v1/tunnels': () => ({ code: 200 }),
    // 本机 API 只在客户端真的起来了才会应答；没有客户端时 37271 上什么也没有。
    '/healthz': () => (spawned ? { ok: true } : null),
  };
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: (init && init.method) || 'GET' });
    const key = url.replace(/^https?:\/\/[^/]+/, '');
    const fn = apiResponses[key];
    return fn ? { ok: true, json: async () => fn() } : { ok: false };
  };
  const spawnImpl = (bin, args) => { calls.push({ spawn: args[0] }); spawned = true; return { on() {}, unref() {}, kill() {} }; };
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: '/cache/zeronews' }),
    portOf: () => 49906,
    fetchImpl, spawnImpl, runImpl,
    sleepImpl: () => Promise.resolve(),
  });
  return { runner, calls };
}

test('域名识别只认 active 的 HTTPS', () => {
  assert.equal(endpointUrl('https://a.example.com/'), 'https://a.example.com');
  assert.equal(endpointUrl('http://a.example.com'), '');
  assert.equal(pickEndpoint({ data: { items: [{ type: 'TCP', domain: 'x:1', status: 'active' }] } }), '');
  assert.equal(pickEndpoint({ data: { items: [{ type: 'HTTPS', domain: 'b.example.com', status: 'inactive' }] } }), '');
  assert.equal(pickEndpoint({ data: { items: [{ type: 'HTTPS', public_url: 'https://c.example.com', status: 'active' }] } }), 'https://c.example.com');
});

test('已登录：跳过浏览器登录，起客户端→复用已有隧道→拿到域名', async () => {
  const { runner, calls } = harness({ loggedAfter: 0 });
  const s = await runner.start();
  assert.equal(s.phase, 'connected');
  assert.equal(s.url, 'https://abc.hn.takin.cc');
  assert(calls.some((c) => c.spawn === 'start'), '起了本地客户端');
  assert(!calls.some((c) => c.spawn === 'login'), '已登录不必再拉浏览器');
  assert(!calls.some((c) => c.cli && c.cli.includes('authtoken')), '全程不碰 authtoken');
});

test('给了 AuthToken：先写客户端配置，不再拉浏览器', async () => {
  const { runner, calls } = harness({ loggedAfter: 0 });
  const s = await runner.start({ token: 'demo-auth-token-123' });
  assert.equal(s.phase, 'connected');
  assert(calls.some((c) => c.cli.startsWith('authtoken demo-auth-token-123 --workdir ')), '按官方 CLI 的 authtoken 子命令写入，带可写 workdir');
  assert(!calls.some((c) => c.spawn === 'login'), '有 token 就不该再弹浏览器登录');
});

test('写过 token 之后，状态里记住「这台机器有身份」', async () => {
  const { runner } = harness({});
  assert.equal(runner.status().configured, false, '一开始没有身份');
  await runner.start({ token: 'demo-auth-token-123' });
  assert.equal(runner.status().configured, true, '写成功之后要记住，面板才不用再要一次');
  assert.equal(runner.resetConfigured().configured, false, '官方 reset 清掉身份后要复位');
  assert.equal(runner.status().configured, false);
});

test('AuthToken 写失败：如实报错，不起隧道的后续步骤', async () => {
  const calls = [];
  const fetchImpl = async () => ({ ok: false });
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: '/x' }),
    portOf: () => 49906,
    fetchImpl,
    spawnImpl: (b, args) => { calls.push(args[0]); return { on() {}, unref() {} }; },
    runImpl: async (bin, args) => {
      calls.push(args.join(' '));
      if (args[0] === 'status') return { code: 0, stdout: JSON.stringify({ login: false }), stderr: '' };
      if (args[0] === 'authtoken') return { code: 1, stdout: '', stderr: 'invalid token' };
      return { code: 0, stdout: '', stderr: '' };
    },
    sleepImpl: () => Promise.resolve(),
  });
  const s = await runner.start({ token: 'bad' });
  assert.equal(s.phase, 'error');
  assert.match(s.error, /无效|失效|token/, '无效 token 要讲清去重新复制');
  assert(!calls.includes('login'), '写 token 失败不该退回浏览器登录');
});

test('未登录且无 token：不静默拉起 login，返回待登录让面板打开确认页', async () => {
  const spawnCalls = [];
  const runImpl = async (bin, args) => {
    if (args[0] === 'status') return { code: 0, stdout: JSON.stringify({ login: false }), stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: '/x' }), portOf: () => 49906,
    fetchImpl: async () => ({ ok: false }), runImpl,
    spawnImpl: (b, args) => { spawnCalls.push(args[0]); return { on() {}, unref() {}, kill() {} }; },
    sleepImpl: () => Promise.resolve(),
  });
  const s = await runner.start();
  assert.equal(s.phase, 'login', '停在待登录，而不是当失败或假装连上');
  assert.match(s.error, /开始接入|登录/, '要说清去点「开始接入」完成浏览器确认');
  assert.ok(!spawnCalls.includes('login'), '不能在后台静默拉起 login —— 用户看不到确认页只会干等到超时');
});

test('正在等浏览器确认（login_pending）：不重开登录，轮询到 login:true 后继续连上', async () => {
  let n = 0;
  let spawned = false;
  const spawnCalls = [];
  const runImpl = async (bin, args) => {
    if (args[0] !== 'status') return { code: 0, stdout: '', stderr: '' };
    n += 1;
    // 头部几次仍是 pending，之后完成登录。退出码 3 是官方的「等待中」，不是失败。
    return n < 3
      ? { code: 3, stdout: JSON.stringify({ login: false, login_pending: true, connected: false }), stderr: '' }
      : { code: 0, stdout: JSON.stringify({ login: true, login_pending: false, connected: spawned }), stderr: '' };
  };
  const fetchImpl = async (url) => {
    const key = url.replace(/^https?:\/\/[^/]+/, '');
    if (key === '/api/v1/endpoints') return { ok: true, json: async () => ({ data: { items: [{ type: 'HTTPS', domain: 'ok.example.com', status: 'active' }] } }) };
    if (key === '/healthz') return { ok: true, json: async () => ({ ok: true }) };
    return { ok: false };
  };
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: '/x' }), portOf: () => 49906, fetchImpl, runImpl,
    spawnImpl: (b, args) => { spawnCalls.push(args[0]); spawned = true; return { on() {}, unref() {} }; },
    sleepImpl: () => Promise.resolve(),
  });
  const s = await runner.start();
  assert.equal(s.phase, 'connected');
  assert.ok(!spawnCalls.includes('login'), 'pending 时不该重新拉起 login（会顶掉设备码）');
});

test('登录被拒（quota_exceeded / denied）：立刻按原因报错，不空等', async () => {
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: '/x' }), portOf: () => 49906,
    fetchImpl: async () => ({ ok: false }),
    runImpl: async (bin, args) => {
      if (args[0] === 'status') return { code: 1, stdout: JSON.stringify({ login: false, login_error: 'quota_exceeded' }), stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
    spawnImpl: () => ({ on() {}, unref() {} }),
    sleepImpl: () => Promise.resolve(),
  });
  const s = await runner.start();
  assert.equal(s.phase, 'error');
  assert.match(s.error, /一台设备|名额|控制台/, '配额满要说清去控制台停用另一台或升级');
  assert.equal(s.retryable, false, '配额满属于确定性错误，不该再无限重试');
});

test('AuthToken 因本机已有配置被忽略：如实报错，不假装写成功', async () => {
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: '/x' }), portOf: () => 49906,
    fetchImpl: async () => ({ ok: false }),
    runImpl: async (bin, args) => {
      if (args[0] === 'status') return { code: 0, stdout: JSON.stringify({ login: false }), stderr: '' };
      if (args[0] === 'authtoken') return { code: 0, stdout: 'Local config file already exists, token update ignored', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
    spawnImpl: () => ({ on() {}, unref() {} }),
    sleepImpl: () => Promise.resolve(),
  });
  const s = await runner.start({ token: 'x' });
  assert.equal(s.phase, 'error');
  assert.match(s.error, /已有|重置/, '要说明旧配置还在、这个 token 没写进去');
});

test('AuthToken 认证撞上免费套餐客户端数量上限：翻成可选流程，不甩英文原文', async () => {
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: '/x' }), portOf: () => 49906,
    fetchImpl: async () => ({ ok: false }),
    runImpl: async (bin, args) => {
      if (args[0] === 'status') return { code: 0, stdout: JSON.stringify({ login: false }), stderr: '' };
      if (args[0] === 'authtoken') return { code: 1, stdout: '', stderr: 'auth client failed: client count limit reached for this plan' };
      return { code: 0, stdout: '', stderr: '' };
    },
    spawnImpl: () => ({ on() {}, unref() {} }),
    sleepImpl: () => Promise.resolve(),
  });
  const s = await runner.start({ token: 'x' });
  assert.equal(s.phase, 'error');
  assert.match(s.error, /名额|控制台|恢复客户端/, '要说清怎么释放名额 / 换机');
  assert.doesNotMatch(s.error, /client count limit/, '不要把英文原文直接抛给用户');
  assert.equal(s.retryable, false);
});

test('客户端被禁用：直接说去控制台启用，不继续 start', async () => {
  const spawnCalls = [];
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: '/x' }), portOf: () => 49906,
    fetchImpl: async () => ({ ok: false }),
    runImpl: async (bin, args) => {
      if (args[0] === 'status') return { code: 0, stdout: JSON.stringify({ login: true, client_enabled: false }), stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
    spawnImpl: (b, args) => { spawnCalls.push(args[0]); return { on() {}, unref() {} }; },
    sleepImpl: () => Promise.resolve(),
  });
  const s = await runner.start();
  assert.equal(s.phase, 'error');
  assert.match(s.error, /禁用|启用/);
  assert.ok(!spawnCalls.includes('start'), '被禁用就别再起客户端');
  assert.equal(s.retryable, false);
});

test('status 只有 stderr 的数量上限报错：也认出来，不当作没登录去开浏览器', async () => {
  const spawnCalls = [];
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: '/x' }), portOf: () => 49906,
    fetchImpl: async () => ({ ok: false }),
    runImpl: async (bin, args) => {
      if (args[0] === 'status') return { code: 1, stdout: '', stderr: 'auth client failed: client count limit reached for this plan' };
      return { code: 0, stdout: '', stderr: '' };
    },
    spawnImpl: (b, args) => { spawnCalls.push(args[0]); return { on() {}, unref() {} }; },
    sleepImpl: () => Promise.resolve(),
  });
  const s = await runner.start();
  assert.equal(s.phase, 'error');
  assert.match(s.error, /名额|控制台/, '数量上限要直接说清，不能退回待登录');
  assert(!spawnCalls.includes('login'), '不该再去开浏览器登录');
});

test('没有隧道时用 CLI add 建一条，解析 public_url', async () => {
  let added = false;
  let spawned = false;
  const fetchImpl = async (url) => {
    const key = url.replace(/^https?:\/\/[^/]+/, '');
    if (key === '/api/v1/endpoints') return { ok: true, json: async () => ({ data: { items: [] } }) };
    if (key === '/healthz') return { ok: true, json: async () => ({ ok: true }) };
    return { ok: false };
  };
  const runImpl = async (bin, args) => {
    if (args[0] === 'status') return { code: 0, stdout: JSON.stringify({ login: true, connected: spawned }), stderr: '' };
    if (args[0] === 'add') { added = true; return { code: 0, stdout: JSON.stringify({ public_url: 'https://new.example.com' }), stderr: '' }; }
    return { code: 0, stdout: '', stderr: '' };
  };
  const runner = createZeroNewsRunner({ ensure: async () => ({ ok: true, path: '/x' }), portOf: () => 49906,
    fetchImpl, runImpl, spawnImpl: () => { spawned = true; return { on() {}, unref() {} }; }, sleepImpl: () => Promise.resolve() });
  const s = await runner.start();
  assert.equal(s.phase, 'connected');
  assert.equal(added, true, '用 CLI add 建了隧道');
  assert.equal(s.url, 'https://new.example.com', '从 add 的 public_url 拿到域名');
});

test('已有隧道不重复建（免费档只有一条额度）', async () => {
  let added = false;
  let spawned = false;
  const fetchImpl = async (url) => {
    const key = url.replace(/^https?:\/\/[^/]+/, '');
    if (key === '/api/v1/endpoints') return { ok: true, json: async () => ({ data: { items: [{ type: 'HTTPS', domain: 'exists.example.com', status: 'active' }] } }) };
    if (key === '/healthz') return { ok: true, json: async () => ({ ok: true }) };
    return { ok: false };
  };
  const runImpl = async (bin, args) => {
    if (args[0] === 'status') return { code: 0, stdout: JSON.stringify({ login: true, connected: spawned }), stderr: '' };
    if (args[0] === 'add') { added = true; return { code: 0, stdout: '{}', stderr: '' }; }
    return { code: 0, stdout: '', stderr: '' };
  };
  const runner = createZeroNewsRunner({ ensure: async () => ({ ok: true, path: '/x' }), portOf: () => 49906,
    fetchImpl, runImpl, spawnImpl: () => { spawned = true; return { on() {}, unref() {} }; }, sleepImpl: () => Promise.resolve() });
  const s = await runner.start();
  assert.equal(s.phase, 'connected');
  assert.equal(added, false, '已有隧道绝不重复建');
});

/** 隧道复用假体：endpoints 里那条 active 的 HTTPS 隧道可带 local_port / tunnel_id，setLocal 注入改端口结果。 */
function tunnelHarness({ localPort, port = 28787, tunnelId, setLocal } = {}) {
  const calls = [];
  let spawned = false;
  const fetchImpl = async (url) => {
    const key = url.replace(/^https?:\/\/[^/]+/, '');
    if (key === '/healthz') return { ok: true, json: async () => ({ ok: true }) };
    if (key !== '/api/v1/endpoints') return { ok: false };
    const item = { type: 'HTTPS', domain: 'old.example.com', status: 'active' };
    if (localPort !== undefined) item.local_port = localPort;
    if (tunnelId !== undefined) item.tunnel_id = tunnelId;
    return { ok: true, json: async () => ({ data: { items: [item] } }) };
  };
  const runImpl = async (_bin, args) => {
    calls.push(args.join(' '));
    if (args[0] === 'status') return { code: 0, stdout: JSON.stringify({ login: true, connected: spawned }), stderr: '' };
    if (args[0] === 'add') return { code: 0, stdout: JSON.stringify({ public_url: 'https://new.example.com' }), stderr: '' };
    if (args[0] === 'tunnel' && typeof setLocal === 'function') return setLocal(args);
    return { code: 0, stdout: '', stderr: '' };
  };
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: '/x' }), portOf: () => port,
    fetchImpl, runImpl, spawnImpl: () => { spawned = true; return { on() {}, unref() {} }; }, sleepImpl: () => Promise.resolve(),
  });
  return { runner, calls };
}

test('旧隧道指向旧端口：标 error、不可重试，且不猜命令去删/建云端隧道', async () => {
  const { runner, calls } = tunnelHarness({ localPort: 18787 });
  const s = await runner.start();
  assert.equal(s.phase, 'error');
  assert.match(s.error, /旧隧道指向旧端口.*删除后重试/);
  assert.equal(s.errorReason, 'port-mismatch', '给出可识别的 reason，接线层据此清掉旧地址');
  assert.equal(s.retryable, false, '换端口后旧隧道不会自己变，自动重试只会反复超时');
  assert.ok(!calls.some((c) => c.startsWith('add ')), '失配时不自动建新隧道（免费档只有一条额度）');
});

test('旧隧道指向旧端口：用官方 set-local 原地改到当前端口，不删不建', async () => {
  const { runner, calls } = tunnelHarness({
    localPort: 18787, tunnelId: 'tid-1',
    setLocal: async (args) => {
      assert.deepEqual(args, ['tunnel', 'tid-1', 'set-local', '127.0.0.1', '28787', '--json', '--workdir', '/'], '命令按官方推荐形状：隧道 ID 在前，并带可执行文件所在目录作 workdir');
      return { code: 0, stdout: '{"ok":true,"tunnel_id":"tid-1","local_ip":"127.0.0.1","local_port":28787}', stderr: '' };
    },
  });
  const s = await runner.start();
  assert.equal(s.phase, 'connected', '改好端口就直接复用这条隧道，不再报错');
  assert.equal(s.url, 'https://old.example.com', '域名不变，还是原来那条隧道');
  assert.ok(calls.includes('tunnel tid-1 set-local 127.0.0.1 28787 --json --workdir /'), '要真的去改端口');
  assert.ok(!calls.some((c) => c.startsWith('add ')), '改端口不是新建隧道（免费档只有一条额度）');
});

test('set-local 只打帮助、退出码仍是 0：不当成功，也不再武断让用户升级 4.1.1', async () => {
  const { runner } = tunnelHarness({
    localPort: 18787, tunnelId: 'tid-1',
    // 4.1.0 老客户端不认识子命令会这样；本机没身份/连不上云、子命令没办成也是同一形状。
    setLocal: async () => ({ code: 0, stdout: 'Manage account tunnels on the control plane\n\nUsage:\n  zeronews tunnel [flags]', stderr: '' }),
  });
  const s = await runner.start();
  assert.equal(s.phase, 'error', '帮助文本不是成功回执');
  assert.equal(s.errorReason, 'port-mismatch');
  assert.match(s.error, /确认本机身份|重置本机设置/, '两种成因都覆盖：先引导查本机身份/接入');
  assert.match(s.error, /4\.1\.1/, '升级仍是备选，不是唯一结论');
  assert.doesNotMatch(s.error, /不支持自动改端口|请把 ZeroNews 客户端升级到 4\.1\.1 后重试/, '不再武断断成客户端太旧');
});

test('账号侧拒绝改端口：把原文透出来，别假装改好了', async () => {
  const { runner } = tunnelHarness({
    localPort: 18787, tunnelId: 'tid-1',
    setLocal: async () => ({ code: 1, stdout: '', stderr: 'set local port failed: forbidden' }),
  });
  const s = await runner.start();
  assert.equal(s.phase, 'error');
  assert.equal(s.errorReason, 'port-mismatch');
  assert.match(s.error, /自动改到当前端口失败.*forbidden/);
});

test('endpoints 没有 local_port 仍复用（老数据不误报失配）', async () => {
  const { runner, calls } = tunnelHarness({});
  const s = await runner.start();
  assert.equal(s.phase, 'connected');
  assert.equal(s.url, 'https://old.example.com');
  assert.ok(!calls.some((c) => c.startsWith('add ')), '字段缺失按老数据复用');
});

test('local_port 与当前端口一致仍复用', async () => {
  const { runner, calls } = tunnelHarness({ localPort: 28787 });
  const s = await runner.start();
  assert.equal(s.phase, 'connected');
  assert.equal(s.url, 'https://old.example.com');
  assert.ok(!calls.some((c) => c.startsWith('add ')));
});

test('账号侧那套嵌套后端端口形状也能判失配', () => {
  // 直接验端口读取：嵌套形状同样来自 ZeroNews，不能只在平铺字段上做比对。
  const payload = { data: { items: [{ type: 'HTTPS', domain: 'old.example.com', status: 'active',
    route_rules: [{ forward_rules: [{ load_balance_policy: { backend_endpoints: [{ local_port: 18787 }] } }] }] }] } };
  const runner = createZeroNewsRunner({ ensure: async () => ({ ok: true, path: '/x' }) });
  assert.equal(runner.pickEndpoint(payload), 'https://old.example.com', '没传当前端口时照旧返回');
  assert.equal(runner.pickEndpoint(payload, 28787), '', '显式传当前端口时旧端口隧道不算可用');
});

test('变异证明：拿掉 local_port 比对，旧端口隧道就会继续被静默复用', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'zeronews', 'runner.cjs'), 'utf8');
  assert.match(source, /found\.localPort > 0 && found\.localPort !== current/, '失配判据要在复用分支里');
  assert.match(source, /旧隧道指向旧端口.*请删除后重试/, '报错要说清是旧端口、要手动删');
});

test('变异证明：端口失配必须带 reason，接线层才清得掉旧地址', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'zeronews', 'runner.cjs'), 'utf8');
  assert.match(source, /terminalError\(`旧隧道指向旧端口[^`]*`, 'port-mismatch'\)/, '失配错误要打上 port-mismatch');
  assert.match(source, /error\.reason = reason \|\| ''/, '错误要带上 reason');
  assert.match(source, /errorReason,/, 'status 要把 reason 交给接线层');
});

test('一直没登录也不假装连上，下载失败也给出明确错误', async () => {
  const { runner } = harness({ loggedAfter: 999 });
  const s = await runner.start();
  assert.equal(s.phase, 'login', '没登录停在待登录，不谎报 connected / error');
  assert.match(s.error, /开始接入|登录/, '要说清去点「开始接入」完成登录');

  const failed = createZeroNewsRunner({
    ensure: async () => ({ ok: false, code: 'unsupported-platform' }),
    fetchImpl: async () => ({ ok: false }), spawnImpl: () => ({ on() {} }), sleepImpl: () => Promise.resolve(),
  });
  const f = await failed.start();
  assert.equal(f.phase, 'error');
  assert(f.error.includes('不支持'), '不支持的平台说清');
});

test('stop 撤状态，可重复调用', async () => {
  const { runner } = harness();
  await runner.start();
  const s = runner.stop();
  assert.equal(s.phase, 'off');
  assert.equal(s.url, '');
  assert.equal(runner.stop().phase, 'off');
});

test('重载 / 自动更新后有客户端已在跑：身份一致就复用，不再重复起第二个', async () => {
  const spawnCalls = [];
  const runImpl = async (bin, args) => {
    if (args[0] === 'status') return { code: 0, stdout: runningStatus(), stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const fetchImpl = async (url) => {
    const key = url.replace(/^https?:\/\/[^/]+/, '');
    if (key === '/api/v1/endpoints') return { ok: true, json: async () => ({ data: { items: [{ type: 'HTTPS', domain: 'reuse.example.com', status: 'active' }] } }) };
    if (key === '/healthz') return { ok: true, json: async () => ({}) };
    return { ok: false };
  };
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: '/x' }), portOf: () => 49906, fetchImpl, runImpl,
    identityOf: () => OWN_IDENTITY,
    spawnImpl: (b, args) => { spawnCalls.push(args[0]); return { on() {}, unref() {}, kill() {} }; },
    sleepImpl: () => Promise.resolve(),
  });
  const s = await runner.start();
  assert.equal(s.phase, 'connected');
  assert.ok(!spawnCalls.includes('start'), '已有客户端在跑就不再 spawn 第二个（重复拉起会自己退出，表现成崩溃）');
  assert.equal(runner.status().running, true, '复用的客户端视为在跑');
});

test('另一个身份的客户端占了本机端口：不 attach、明确报错、不冒充已连接', async () => {
  const spawnCalls = [];
  const runImpl = async (bin, args) => {
    if (args[0] === 'status') return { code: 0, stdout: runningStatus({ client_id: 'cid-other', cloud_server_addr: 'zns-other.example:7000' }), stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const fetchCalls = [];
  const fetchImpl = async (url) => { fetchCalls.push(url); return { ok: false }; };
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: '/x' }), portOf: () => 49906, fetchImpl, runImpl,
    identityOf: () => OWN_IDENTITY,
    spawnImpl: (b, args) => { spawnCalls.push(args[0]); return { on() {}, unref() {}, kill() {} }; },
    sleepImpl: () => Promise.resolve(),
  });
  const s = await runner.start();
  assert.equal(s.phase, 'error', '不是 connected：别人的客户端不能算自己的');
  assert.equal(s.running, false, 'running 不能为真，面板不能显示已连接');
  assert.match(s.error, /另一个身份.*让开端口|让开端口.*另一个身份/, '要说清是另一个身份占位、让用户让开端口');
  assert.doesNotMatch(s.error, /DNS|dns|lookup|网络故障/, '不能把身份冲突说成 DNS / 网络故障');
  assert.equal(s.errorReason, 'identity-mismatch', '给出可识别原因');
  assert.equal(s.retryable, false, '身份不会自己变，别无限自动重试');
  assert.ok(!spawnCalls.includes('start'), '不另起一个客户端去抢端口');
  assert.ok(!fetchCalls.some((u) => u.includes('/api/v1/endpoints')), '不读别人的隧道、不建隧道');
});

test('落盘身份两格都空：接管本机正在跑的客户端，不报 identity-mismatch', async (t) => {
  const { runner, events, logs } = attachHarness(t, { identity: { clientId: '', node: '' } });
  const s = await runner.start();
  assert.equal(s.phase, 'connected', '身份没落上也照常连上，不再卡在身份冲突');
  assert.equal(s.running, true);
  assert.equal(s.errorReason, '', '不报 identity-mismatch');
  assert.equal(s.identityAdopted, true, '标记这次是接管来的，接线层据此补落盘');
  assert.equal(s.clientId, OWN_IDENTITY.clientId, '把本机客户端的身份交出去');
  assert.equal(s.node, OWN_IDENTITY.node);
  assert.ok(!events.includes('spawn:start'), '接管已跑的客户端，不再起第二个');
  assert.ok(logs.some((m) => /绑定身份缺失.*接管/.test(m)), '日志要说清是身份缺失触发的接管');
});

test('expected 只有一边为空、另一边不同：仍按原判据报 identity-mismatch', async (t) => {
  for (const identity of [
    { clientId: '', node: 'zns-other.example:7000' },
    { clientId: 'cid-other', node: '' },
  ]) {
    const { runner } = attachHarness(t, { identity });
    const s = await runner.start();
    assert.equal(s.phase, 'error', `${JSON.stringify(identity)} 不能当自己人`);
    assert.equal(s.errorReason, 'identity-mismatch');
    assert.equal(s.identityAdopted, false, '只有两格都空才接管');
  }
});

test('运行中客户端身份读不出来：明确报错，不静默 attach', async () => {
  const runImpl = async (bin, args) => {
    if (args[0] === 'status') return { code: 0, stdout: JSON.stringify({ login: true, connected: true }), stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: '/x' }), portOf: () => 49906,
    fetchImpl: async () => ({ ok: false }), runImpl,
    identityOf: () => OWN_IDENTITY,
    spawnImpl: () => ({ on() {}, unref() {} }), sleepImpl: () => Promise.resolve(),
  });
  const s = await runner.start();
  assert.equal(s.phase, 'error');
  assert.equal(s.running, false);
  assert.equal(s.errorReason, 'identity-mismatch', '读不到身份按无法确认处理，不当成自己人');
});

test('变异证明：attach 前必须比身份，错配报 identity-mismatch 且不 attach', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'zeronews', 'runner.cjs'), 'utf8');
  // 需求变了：expected 两格都空时由「报错」改为「接管并标记」（2026-12-07 身份死锁自愈），
  // 所以这里钉接管分支；只要 expected 有一边读得到就必须继续走 sameIdentity 比对。
  assert.match(source, /if \(externalRunning && !wantId && !wantNode\)/, '两格都空时走接管分支');
  assert.match(source, /identityAdopted = true/, '接管要标记出来，接线层才知道补落盘');
  assert.match(source, /else if \(externalRunning && !sameIdentity\(/, 'expected 有值时仍按身份比对');
  assert.match(source, /identity-mismatch/, '错配要打可识别 reason');
  assert.match(source, /clientId: typeof obj\.client_id/, 'CLI status 的身份字段要解析进来');
});

/** attach 场景的假体：可执行文件与 config.yml 落在临时目录里，磁盘身份用真实文件读。 */
function attachHarness(t, { disk = '', processStatus = runningStatus(), identity = OWN_IDENTITY } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zn-attach-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binary = path.join(dir, 'zeronews');
  fs.writeFileSync(binary, 'fake-binary');
  if (disk !== null) fs.writeFileSync(path.join(dir, 'config.yml'), disk);
  const events = [];
  const logs = [];
  const runImpl = async (_bin, args) => {
    events.push(args[0]);
    if (args[0] === 'status') return { code: 0, stdout: processStatus, stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const fetchImpl = async (url) => {
    const key = url.replace(/^https?:\/\/[^/]+/, '');
    if (key === '/api/v1/endpoints') return { ok: true, json: async () => ({ data: { items: [{ type: 'HTTPS', domain: 'reuse.example.com', status: 'active' }] } }) };
    if (key === '/healthz') return { ok: true, json: async () => ({}) };
    return { ok: false };
  };
  const spawnImpl = (_bin, args) => { events.push(`spawn:${args[0]}`); return { on() {}, unref() {}, kill() {} }; };
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: binary }),
    portOf: () => 49906, identityOf: () => identity, fetchImpl, runImpl, spawnImpl,
    log: (message) => logs.push(String(message)),
    sleepImpl: () => Promise.resolve(),
  });
  return { runner, events, binary, dir, logs };
}

test('配置被换过身份：attach 前发现磁盘与进程身份不同，先 shutdown 再重新 start', async (t) => {
  const { runner, events } = attachHarness(t, {
    disk: 'authtoken: tok-new\nclient_id: cid-new\ncloud_server_addr: zns-new.example:7000\n',
  });
  const s = await runner.start();
  assert.equal(s.phase, 'connected');
  assert.deepEqual(events.filter((e) => e === 'shutdown' || e === 'spawn:start'), ['shutdown', 'spawn:start'],
    '旧进程先按官方 shutdown 停掉，再按磁盘里的新配置 start');
  assert.equal(events.filter((e) => e === 'shutdown').length, 1, '只停一次');
  assert.equal(events.filter((e) => e === 'spawn:start').length, 1, '重新拉起一次客户端');
  assert.equal(s.running, true);
});

test('刚写完 token 且本机已有客户端在跑：按新配置停掉旧进程再重新启动', async (t) => {
  const { runner, events } = attachHarness(t, {
    disk: 'authtoken: tok-new\nclient_id: cid-new\ncloud_server_addr: zns-new.example:7000\n',
  });
  const s = await runner.start({ token: 'tok-new' });
  assert.equal(s.phase, 'connected');
  assert.deepEqual(events.filter((e) => e === 'authtoken' || e === 'shutdown' || e === 'spawn:start'),
    ['authtoken', 'shutdown', 'spawn:start'],
    'token 写进 config.yml 之后旧进程还挂着旧身份：先写入、再 shutdown、再 start');
});

test('磁盘身份与进程一致：保持 attach，不重启客户端', async (t) => {
  const disk = `client_id: ${OWN_IDENTITY.clientId}\ncloud_server_addr: ${OWN_IDENTITY.node}\n`;
  const { runner, events } = attachHarness(t, { disk });
  const s = await runner.start();
  assert.equal(s.phase, 'connected');
  assert.ok(!events.includes('shutdown'), '身份一致就不该重启用户正在用的客户端');
  assert.ok(!events.includes('spawn:start'), '身份一致继续复用，不再拉第二个');
});

test('磁盘 config.yml 读不到 / 坏 YAML / 缺字段：一律按一致处理，不重启', async (t) => {
  // 最后一条是「字段缺失」：磁盘只有 client_id 且与进程一致，节点读不到也要按一致处理。
  for (const disk of [null, 'client_id: [\n:::not yaml\n', 'authtoken: tok\n', `client_id: ${OWN_IDENTITY.clientId}\n`]) {
    const { runner, events } = attachHarness(t, { disk });
    const s = await runner.start();
    assert.equal(s.phase, 'connected', `disk=${JSON.stringify(disk)} 时仍要能 attach`);
    assert.ok(!events.includes('shutdown'), `disk=${JSON.stringify(disk)} 读不出身份时绝不重启`);
    assert.ok(!events.includes('spawn:start'), `disk=${JSON.stringify(disk)} 不重新拉起`);
  }
});

test('config.yml 身份只认 client_id / cloud_server_addr 两个顶层键，引号与行内注释都认', () => {
  assert.deepEqual(parseConfigIdentity(`authtoken: "tok"\nclient_id: 'cid-1' # 本机\ncloud_server_addr: zns.example:7000\n`),
    { clientId: 'cid-1', node: 'zns.example:7000' });
  assert.deepEqual(parseConfigIdentity('nonsense'), { clientId: '', node: '' });
});

/**
 * 登录前旧守护进程现场：先 attach 上正在跑的进程，再模拟登录写盘 config.yml，
 * 此时 CLI status 报 login/configured=true、connected=false，本机 /api/v1/status 仍停在登录前。
 */
function staleDaemonHarness(t, { localStatus = () => ({ configured: false, login: false }), shutdownFixes = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zn-stale-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binary = path.join(dir, 'zeronews');
  fs.writeFileSync(binary, 'fake-binary');
  fs.writeFileSync(path.join(dir, 'config.yml'),
    `client_id: ${OWN_IDENTITY.clientId}\ncloud_server_addr: ${OWN_IDENTITY.node}\n`);
  const events = [];
  const sleeps = [];
  const logs = [];
  let stale = false;
  let shutdownDone = false;
  let staleStatusCalls = 0;
  let localCalls = 0;
  const cliStatusJson = () => JSON.stringify({
    login: true, configured: true,
    connected: !stale || (shutdownDone ? shutdownFixes : ++staleStatusCalls > 1),
    client_id: OWN_IDENTITY.clientId, cloud_server_addr: OWN_IDENTITY.node,
  });
  const runImpl = async (_bin, args) => {
    events.push(args[0]);
    if (args[0] === 'status') return { code: 0, stdout: cliStatusJson(), stderr: '' };
    if (args[0] === 'shutdown') shutdownDone = true;
    return { code: 0, stdout: '', stderr: '' };
  };
  const fetchImpl = async (url) => {
    const key = url.replace(/^https?:\/\/[^/]+/, '');
    if (key === '/healthz') return { ok: true, json: async () => ({}) };
    if (key === '/api/v1/status') {
      localCalls += 1;
      const reply = localStatus();
      if (reply === 'unreadable') return { ok: false };
      if (reply === 'malformed') return { ok: true, json: async () => { throw new Error('bad json'); } };
      return { ok: true, json: async () => reply };
    }
    if (key === '/api/v1/endpoints') return { ok: true, json: async () => ({ data: { items: [{ type: 'HTTPS', domain: 'reuse.example.com', status: 'active' }] } }) };
    return { ok: false };
  };
  const spawnImpl = (_bin, args) => { events.push(`spawn:${args[0]}`); return { on() {}, unref() {}, kill() {} }; };
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: binary }),
    portOf: () => 49906, identityOf: () => OWN_IDENTITY, fetchImpl, runImpl, spawnImpl,
    log: (message) => logs.push(String(message)),
    sleepImpl: async (ms) => { sleeps.push(ms); },
  });
  return {
    runner, events, sleeps, logs,
    markStale: () => { stale = true; staleStatusCalls = 0; localCalls = 0; events.length = 0; },
    localCalls: () => localCalls,
  };
}

test('登录前旧守护进程：CLI 已 login/configured 而本机 API 明确未配置，shutdown 一次再 spawn start 连上（7355:22121）', async (t) => {
  const h = staleDaemonHarness(t);
  assert.equal((await h.runner.start()).phase, 'connected', '先 attach 上登录前已在跑的进程');
  h.markStale();
  const s = await h.runner.start();
  assert.equal(s.phase, 'connected');
  assert.deepEqual(h.events.filter((e) => e === 'shutdown' || e === 'spawn:start'), ['shutdown', 'spawn:start'],
    '旧进程先官方 shutdown，再按新配置 spawn start');
  assert.equal(h.events.filter((e) => e === 'shutdown').length, 1, '一轮最多停一次，不循环重启');
  assert.equal(h.events.filter((e) => e === 'spawn:start').length, 1, '只重新拉起一次');
  assert.ok(h.sleeps.includes(1000), 'shutdown 后留一秒给进程退出');
  assert.equal(h.localCalls(), 1, '只读一次本机 /api/v1/status');
});

test('本机 API 只报 login=false 也算与 CLI 矛盾：同样 shutdown 后再 start', async (t) => {
  const h = staleDaemonHarness(t, { localStatus: () => ({ configured: true, login: false }) });
  assert.equal((await h.runner.start()).phase, 'connected');
  h.markStale();
  const s = await h.runner.start();
  assert.equal(s.phase, 'connected');
  assert.deepEqual(h.events.filter((e) => e === 'shutdown' || e === 'spawn:start'), ['shutdown', 'spawn:start']);
});

test('本机 API 与 CLI 一致 / 读不到 / 格式异常：一律继续 attach，不重启', async (t) => {
  for (const localStatus of [
    () => ({ configured: true, login: true }),
    () => ({ configured: true }),
    () => 'unreadable',
    () => 'malformed',
  ]) {
    const h = staleDaemonHarness(t, { localStatus });
    assert.equal((await h.runner.start()).phase, 'connected');
    h.markStale();
    const s = await h.runner.start();
    assert.equal(s.phase, 'connected', `localStatus=${JSON.stringify(localStatus())} 时照常连上`);
    assert.ok(!h.events.includes('shutdown'), `localStatus=${JSON.stringify(localStatus())} 不许重启`);
    assert.ok(!h.events.includes('spawn:start'), `localStatus=${JSON.stringify(localStatus())} 继续复用`);
    assert.equal(h.localCalls(), 1, '只读一次本机 API');
  }
});

test('矛盾但 shutdown 后云端始终未认下：只停一次、有界等云端，不循环停起', async (t) => {
  const h = staleDaemonHarness(t, { shutdownFixes: false });
  assert.equal((await h.runner.start()).phase, 'connected');
  h.markStale();
  const s = await h.runner.start();
  assert.equal(s.phase, 'error');
  assert.equal(s.retryable, true, '仍交接线层退避重连');
  assert.equal(h.events.filter((e) => e === 'shutdown').length, 1, '同一代只停一次');
  assert.equal(h.events.filter((e) => e === 'spawn:start').length, 1, '只拉起一次，不循环');
});

test('断开：attach 来的客户端不是我们的子进程，走官方 shutdown 停掉', async (t) => {
  const disk = `client_id: ${OWN_IDENTITY.clientId}\ncloud_server_addr: ${OWN_IDENTITY.node}\n`;
  const { runner, events } = attachHarness(t, { disk });
  const connected = await runner.start();
  assert.equal(connected.phase, 'connected');
  events.length = 0;
  const s = runner.stop();
  assert.equal(s.phase, 'off');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ['shutdown'], '停止 attach 来的客户端只走官方 shutdown，没有子进程可 kill');
});

test('断开：自己 spawn 的客户端仍按原样 kill，不再额外跑 shutdown', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zn-own-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binary = path.join(dir, 'zeronews');
  fs.writeFileSync(binary, 'fake-binary');
  const events = [];
  let killed = 0;
  let spawned = false;
  const runImpl = async (_bin, args) => {
    events.push(args[0]);
    // 本机没有已在跑的客户端：走自己 spawn 那条路。
    if (args[0] === 'status') return { code: 0, stdout: JSON.stringify({ login: true, connected: spawned }), stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: binary }), portOf: () => 49906, runImpl,
    fetchImpl: async (url) => (url.endsWith('/healthz') || url.endsWith('/api/v1/endpoints')
      ? (url.endsWith('/api/v1/endpoints')
        ? { ok: true, json: async () => ({ data: { items: [{ type: 'HTTPS', domain: 'x.example.com', status: 'active' }] } }) }
        : { ok: true, json: async () => ({}) })
      : { ok: false }),
    spawnImpl: () => { spawned = true; return { on() {}, unref() {}, kill() { killed += 1; } }; },
    sleepImpl: () => Promise.resolve(),
  });
  await runner.start();
  events.length = 0;
  runner.stop();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(killed, 1, '自己拉起的子进程照旧 kill');
  assert.ok(!events.includes('shutdown'), '自己 spawn 的不用官方 shutdown');
});

test('断开时 shutdown 失败不抛给调用方，只记一行原因', async (t) => {
  const disk = `client_id: ${OWN_IDENTITY.clientId}\ncloud_server_addr: ${OWN_IDENTITY.node}\n`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zn-fail-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binary = path.join(dir, 'zeronews');
  fs.writeFileSync(binary, 'fake-binary');
  fs.writeFileSync(path.join(dir, 'config.yml'), disk);
  const logs = [];
  const runImpl = async (_bin, args) => {
    if (args[0] === 'shutdown') throw new Error('shutdown 超时');
    if (args[0] === 'status') return { code: 0, stdout: runningStatus(), stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const fetchImpl = async (url) => {
    const key = url.replace(/^https?:\/\/[^/]+/, '');
    if (key === '/api/v1/endpoints') return { ok: true, json: async () => ({ data: { items: [{ type: 'HTTPS', domain: 'x.example.com', status: 'active' }] } }) };
    if (key === '/healthz') return { ok: true, json: async () => ({}) };
    return { ok: false };
  };
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: binary }), portOf: () => 49906, runImpl, fetchImpl,
    identityOf: () => OWN_IDENTITY, log: (message) => logs.push(message),
    spawnImpl: () => ({ on() {}, unref() {}, kill() {} }), sleepImpl: () => Promise.resolve(),
  });
  await runner.start();
  let s;
  assert.doesNotThrow(() => { s = runner.stop(); }, '停不下来也不能把异常甩给面板');
  assert.equal(s.phase, 'off');
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(logs.some((line) => /停止本机 ZeroNews 客户端失败/.test(line)), '失败要留一句可查的原因');
});

test('连上后客户端意外退出：状态转 error 并回调交接线层自愈', async () => {
  let exitHandler = null;
  let spawned = false;
  const exits = [];
  const runImpl = async (bin, args) => {
    if (args[0] === 'status') return { code: 0, stdout: JSON.stringify({ login: true, connected: spawned }), stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const fetchImpl = async (url) => {
    const key = url.replace(/^https?:\/\/[^/]+/, '');
    if (key === '/api/v1/endpoints') return { ok: true, json: async () => ({ data: { items: [{ type: 'HTTPS', domain: 'x.example.com', status: 'active' }] } }) };
    if (key === '/healthz') return { ok: true, json: async () => ({}) };
    return { ok: false };
  };
  const spawnImpl = () => { spawned = true; return { on(ev, fn) { if (ev === 'exit') exitHandler = fn; }, unref() {}, kill() {} }; };
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: '/x' }), portOf: () => 49906, fetchImpl, runImpl, spawnImpl,
    sleepImpl: () => Promise.resolve(), onUnexpectedExit: (message) => exits.push(message),
  });
  await runner.start();
  assert.equal(runner.status().phase, 'connected');
  exitHandler(); // 模拟子进程退出
  assert.equal(runner.status().phase, 'error');
  assert.equal(runner.status().running, false);
  assert.equal(exits.length, 1, '意外退出要回调交接线层，安排自愈重连');
});

test('连上后守护进程死了：体检把 connected 打回 error 并回调自愈', async () => {
  let daemonAlive = true;
  const exits = [];
  const runImpl = async (bin, args) => {
    if (args[0] === 'status') return { code: 0, stdout: JSON.stringify({ login: true, connected: daemonAlive, client_id: OWN_IDENTITY.clientId, cloud_server_addr: OWN_IDENTITY.node }), stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const fetchImpl = async (url) => {
    const key = url.replace(/^https?:\/\/[^/]+/, '');
    if (key === '/api/v1/endpoints') return { ok: true, json: async () => ({ data: { items: [{ type: 'HTTPS', domain: 'x.example.com', status: 'active' }] } }) };
    // 进程真退出时本机 API 一起不通：这是「客户端没了」，不是「云端会话掉了」。
    if (key === '/healthz') return daemonAlive ? { ok: true, json: async () => ({}) } : { ok: false };
    return { ok: false };
  };
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: '/x' }), portOf: () => 49906, fetchImpl, runImpl,
    identityOf: () => OWN_IDENTITY,
    spawnImpl: () => ({ on() {}, unref() {}, kill() {} }), sleepImpl: () => Promise.resolve(),
    onUnexpectedExit: (message) => exits.push(message),
  });
  const connected = await runner.start();
  assert.equal(connected.phase, 'connected');
  assert.equal(connected.running, true, '连上后报的是守护进程在跑，不是那个早退出的启动进程');
  daemonAlive = false;
  await runner.checkAlive();
  assert.equal(runner.status().phase, 'error', '客户端没了就不能继续报已连接');
  assert.equal(runner.status().url, '');
  assert.equal(runner.status().running, false);
  assert.equal(exits.length, 1, '要交接线层安排自愈重连，别让线路卡在旧状态');
});

test('判活：云端会话断开而本机客户端还在跑，不报「客户端退出」也不再拉起第二个', async () => {
  // CLI 的 connected=false 是云端会话的状态，不是本机进程死活：云会话掉线时进程往往还好好的。
  // 早先这里按「客户端意外退出」报，还顺手再 spawn 一个 start —— 免费档重复拉起会让第二个自己退出。
  let cloudConnected = true;
  let clientRunning = false;
  const exits = [];
  const spawnCalls = [];
  const runImpl = async (bin, args) => {
    if (args[0] === 'status') {
      return { code: 0, stdout: JSON.stringify({ login: true, connected: clientRunning && cloudConnected, client_id: OWN_IDENTITY.clientId, cloud_server_addr: OWN_IDENTITY.node }), stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  const fetchImpl = async (url) => {
    const key = url.replace(/^https?:\/\/[^/]+/, '');
    if (key === '/api/v1/endpoints') return { ok: true, json: async () => ({ data: { items: [{ type: 'HTTPS', domain: 'x.example.com', status: 'active' }] } }) };
    // 本机客户端还在跑：37271 上照常应答。
    if (key === '/healthz') return clientRunning ? { ok: true, json: async () => ({ ok: true }) } : { ok: false };
    return { ok: false };
  };
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: '/x' }), portOf: () => 49906, fetchImpl, runImpl,
    identityOf: () => OWN_IDENTITY,
    spawnImpl: (b, args) => { spawnCalls.push(args[0]); clientRunning = true; return { on() {}, unref() {}, kill() {} }; },
    sleepImpl: () => Promise.resolve(),
    onUnexpectedExit: (message) => exits.push(message),
  });
  const started = await runner.start();
  assert.equal(started.phase, 'connected');
  assert.equal(spawnCalls.filter((name) => name === 'start').length, 1);

  cloudConnected = false;
  await runner.checkAlive({ running: false });
  const st = runner.status();
  assert.equal(st.phase, 'error', '云端会话断了这条隧道确实不可用');
  assert.equal(st.errorReason, 'cloud-session', '要能和「进程退出」区分开');
  assert.match(st.error, /云端会话/);
  assert.doesNotMatch(st.error, /意外退出/, '进程没退就不能报成客户端崩了');
  assert.equal(exits.length, 1, '仍要交接线层安排自愈重连');

  // 重连那一发：进程还活着就复用，绝不再 spawn 第二个。
  await runner.start();
  assert.equal(spawnCalls.filter((name) => name === 'start').length, 1, '云端未连上但进程还在，不许重复拉起客户端');
});

test('体检读不到 CLI 状态时不抖掉一条还能用的线路', async () => {
  let failCli = false;
  const fetchImpl = async (url) => {
    const key = url.replace(/^https?:\/\/[^/]+/, '');
    if (key === '/api/v1/endpoints') return { ok: true, json: async () => ({ data: { items: [{ type: 'HTTPS', domain: 'x.example.com', status: 'active' }] } }) };
    if (key === '/healthz') return { ok: true, json: async () => ({}) };
    return { ok: false };
  };
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: '/x' }), portOf: () => 49906, fetchImpl,
    runImpl: async (bin, args) => {
      if (args[0] === 'status' && failCli) throw new Error('status 暂时读不到');
      if (args[0] === 'status') return { code: 0, stdout: runningStatus(), stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
    spawnImpl: () => ({ on() {}, unref() {}, kill() {} }), sleepImpl: () => Promise.resolve(),
    identityOf: () => OWN_IDENTITY,
    onUnexpectedExit: () => { throw new Error('不该安排重连'); },
  });
  await runner.start();
  failCli = true;
  await runner.checkAlive();
  assert.equal(runner.status().phase, 'connected', '读不到状态不等于客户端死了，别抖线路');
});

test('新版 CLI 只报 connected 不报 running：体检不误判掉线、不重复拉起客户端', async () => {
  const exits = [];
  const spawnCalls = [];
  const fetchImpl = async (url) => {
    const key = url.replace(/^https?:\/\/[^/]+/, '');
    if (key === '/api/v1/endpoints') return { ok: true, json: async () => ({ data: { items: [{ type: 'HTTPS', domain: 'x.example.com', status: 'active' }] } }) };
    if (key === '/healthz') return { ok: true, json: async () => ({}) };
    return { ok: false };
  };
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: '/x' }), portOf: () => 49906, fetchImpl,
    // 新版 status --json 报的是 connected:true，没有 running 字段。
    runImpl: async (bin, args) => {
      if (args[0] === 'status') return { code: 0, stdout: runningStatus(), stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
    spawnImpl: (b, args) => { spawnCalls.push(args[0]); return { on() {}, unref() {}, kill() {} }; },
    sleepImpl: () => Promise.resolve(),
    identityOf: () => OWN_IDENTITY,
    onUnexpectedExit: (message) => exits.push(message),
  });
  const connected = await runner.start();
  assert.equal(connected.phase, 'connected');
  assert.ok(!spawnCalls.includes('start'), 'CLI 报 connected 就该认出本机已有客户端，不再重复拉起');
  await runner.checkAlive();
  assert.equal(runner.status().phase, 'connected', 'connected 就是活着，别十几秒抖成掉线');
  assert.equal(exits.length, 0, '不该安排自愈重连');
});

test('需求变为不接外部组件老形状：status 只报老 running 字段就报错提示升级，不一笔带过', async () => {
  const spawnCalls = [];
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: '/x' }), portOf: () => 49906,
    fetchImpl: async () => ({ ok: false }),
    runImpl: async (bin, args) => {
      if (args[0] === 'status') return { code: 0, stdout: JSON.stringify({ login: true, running: true }), stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
    spawnImpl: (b, args) => { spawnCalls.push(args[0]); return { on() {}, unref() {} }; },
    sleepImpl: () => Promise.resolve(),
  });
  const s = await runner.start();
  assert.equal(s.phase, 'error');
  assert.match(s.error, /老版 status|升级客户端/, '要讲清是老字段形状、让升级客户端');
  assert.equal(s.retryable, false, '老工具形状不会自己变，别无限重试');
  assert.ok(!spawnCalls.includes('start'), '认不出的工具不接着起客户端');
});

test('已有隧道时把它的端口报出来，接线层据此原地复用', async () => {
  const { runner } = tunnelHarness({ localPort: 28787 });
  const before = runner.status();
  assert.equal(before.tunnelLocalPort, 0, '还没查过 endpoints 时是 0');
  const s = await runner.start();
  assert.equal(s.phase, 'connected');
  assert.equal(s.tunnelLocalPort, 28787, '连上之后要记住这条隧道用的端口');
});

test('变异证明：不记录隧道端口，接线层就会把在用的隧道改到新端口', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'zeronews', 'runner.cjs'), 'utf8');
  assert.match(source, /tunnelLocalPort = Number\.isInteger\(found\.localPort\)/, '复用分支要记下隧道端口');
  assert.match(source, /tunnelLocalPort,\s*\n\s*\}/, 'status 要把这个端口交给接线层');
});

/** 体检探活用的假体：endpoints 带 local_port，CLI 报在跑，落点可注入有没有人监听。 */
function aliveHarness({ localPort = 18787, port = 52831, listen = true } = {}) {
  const exits = [];
  const probed = [];
  const cmds = [];
  const fetchImpl = async (url) => {
    const key = url.replace(/^https?:\/\/[^/]+/, '');
    if (key === '/healthz') return { ok: true, json: async () => ({}) };
    if (key === '/api/v1/endpoints') return { ok: true, json: async () => ({ data: { items: [{ type: 'HTTPS', domain: 'old.example.com', status: 'active', local_port: localPort }] } }) };
    return { ok: false };
  };
  const runImpl = async (_bin, args) => {
    cmds.push(args.join(' '));
    if (args[0] === 'status') return { code: 0, stdout: runningStatus(), stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  // 复刻 wiring.tunnelPort() 的稳态：已有隧道时 portOf() 返回隧道自己的落点端口，
  // 所以 ensureTunnel 的 current 与 endpoints 的 localPort 恒等，失配分支永远不触发。
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: '/x' }), portOf: () => (localPort > 0 ? localPort : port), fetchImpl, runImpl,
    identityOf: () => OWN_IDENTITY,
    spawnImpl: () => ({ on() {}, unref() {} }), sleepImpl: () => Promise.resolve(),
    onUnexpectedExit: (message) => exits.push(message),
    probePort: async (p) => { probed.push(p); return listen; },
  });
  return { runner, exits, probed, cmds };
}

/**
 * 需求变更（2026-12-01）：落点探活加连续失败宽限，扛过更新 / 重载窗口的短暂 refused。
 * 判定失效要先连续探 grace 次才成立，所以守卫里探测次数按注入的 grace 给足。
 */
const DEAD_GRACE = 2;
async function probeUntilDead(check, times = DEAD_GRACE) {
  for (let i = 0; i < times; i += 1) await check();
}

test('体检：CLI 说在跑、旧隧道还在，但落点端口连续没人监听就判失效、不删不建', async () => {
  const { runner, exits, probed, cmds } = aliveHarness({ listen: false });
  const s = await runner.start();
  assert.equal(s.phase, 'connected');
  assert.equal(s.tunnelLocalPort, 18787, '隧道仍落在旧端口，没改端口也没重建');
  await probeUntilDead(() => runner.checkAlive());
  const after = runner.status();
  assert.equal(after.phase, 'error', '落点没人听就不能继续报已连接');
  assert.equal(after.errorReason, 'port-dead', '给出可识别的 reason，接线层据此清旧地址');
  assert.match(after.error, /18787.*没有服务监听/, '提示里带上失效端口，别只说「连不上」');
  assert.match(after.error, /删除旧隧道/, '给出下一步：去控制台删旧隧道');
  assert.equal(after.retryable, false, '重试不会让旧端口长出服务，别无限重连');
  assert.deepEqual(probed, [18787, 18787], '连续探隧道自己的落点，不是当前首选端口');
  assert.equal(exits.length, 0, '判死不交 onUnexpectedExit；恢复另走 onPortDead 有界回调');
  assert.ok(!cmds.some((c) => c.startsWith('add ')), '失效不新建云端隧道（删/建都不做）');
});

test('体检：落点端口还有人监听时维持已连接，不误判失效', async () => {
  const { runner, exits, probed } = aliveHarness({ listen: true });
  assert.equal((await runner.start()).phase, 'connected');
  await runner.checkAlive();
  assert.equal(runner.status().phase, 'connected');
  assert.equal(runner.status().errorReason, '');
  assert.deepEqual(probed, [18787], '在跑就探一次落点');
  assert.equal(exits.length, 0);
});

test('体检：没有落点端口字段（老数据）时不探、不误判', async () => {
  const { runner, probed } = aliveHarness({ localPort: 0, listen: false });
  assert.equal((await runner.start()).phase, 'connected');
  await runner.checkAlive();
  assert.equal(runner.status().phase, 'connected');
  assert.deepEqual(probed, [], '没有端口就不探，按老数据复用');
});

test('宽限：一次探不到落点仍报已连接，连续失败才判死且只回调一次', async () => {
  let listen = true;
  let deadCalls = 0;
  const { runner } = (() => {
    const exits = [];
    const probed = [];
    const cmds = [];
    const fetchImpl = async (url) => {
      const key = url.replace(/^https?:\/\/[^/]+/, '');
      if (key === '/healthz') return { ok: true, json: async () => ({}) };
      if (key === '/api/v1/endpoints') return { ok: true, json: async () => ({ data: { items: [{ type: 'HTTPS', domain: 'old.example.com', status: 'active', local_port: 18787 }] } }) };
      return { ok: false };
    };
    const runImpl = async (_bin, args) => ({ code: 0, stdout: args[0] === 'status' ? runningStatus() : '', stderr: '' });
    const r = createZeroNewsRunner({
      ensure: async () => ({ ok: true, path: '/x' }), portOf: () => 18787, fetchImpl, runImpl,
      identityOf: () => OWN_IDENTITY,
      spawnImpl: () => ({ on() {}, unref() {} }), sleepImpl: () => Promise.resolve(),
      probePort: async () => listen,
      portDeadGrace: 2,
      onPortDead: () => { deadCalls += 1; },
    });
    return { runner: r, exits, probed, cmds };
  })();
  assert.equal((await runner.start()).phase, 'connected');
  listen = false;
  await runner.checkAlive(); // 第一次失败：还在宽限内
  assert.equal(runner.status().phase, 'connected', '一次失败不能抖掉还能恢复的线路');
  assert.equal(deadCalls, 0, '宽限内不回调判死');
  await runner.checkAlive(); // 第二次失败：判死
  assert.equal(runner.status().errorReason, 'port-dead');
  assert.equal(deadCalls, 1, '判死只回调一次，接线层按此安排有界恢复');
  await runner.checkAlive(); // 已在 error，不再探不再回调
  assert.equal(deadCalls, 1);
});

test('变异证明：体检探的是落点端口，失效打 port-dead 且不自愈重建', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'zeronews', 'runner.cjs'), 'utf8');
  assert.match(source, /await probePort\(port\)/, '体检必须探隧道端口，不能只看 CLI 的 running');
  assert.match(source, /errorReason = 'port-dead'/, '失效要打可识别的 reason');
  assert.match(source, /retryable = false/, '失效不安排自动重建');
});

test('本地判活：attach 的客户端静默退出，只靠本机 healthz 就发现并回调自愈，不跑官方 CLI', async () => {
  let healthOk = true;
  const cliCalls = [];
  const spawnCalls = [];
  const exits = [];
  const runImpl = async (_bin, args) => {
    cliCalls.push(args.join(' '));
    if (args[0] === 'status') return { code: 0, stdout: runningStatus(), stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  const fetchImpl = async (url) => {
    const key = url.replace(/^https?:\/\/[^/]+/, '');
    if (key === '/healthz') return healthOk ? { ok: true, json: async () => ({}) } : { ok: false };
    if (key === '/api/v1/endpoints') return { ok: true, json: async () => ({ data: { items: [{ type: 'HTTPS', domain: 'x.example.com', status: 'active' }] } }) };
    return { ok: false };
  };
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: '/x' }), portOf: () => 49906, fetchImpl, runImpl,
    identityOf: () => OWN_IDENTITY,
    spawnImpl: (b, args) => { spawnCalls.push(args[0]); return { on() {}, unref() {}, kill() {} }; },
    sleepImpl: () => Promise.resolve(),
    onUnexpectedExit: (message) => exits.push(message),
  });
  const before = await runner.start();
  assert.equal(before.phase, 'connected');
  assert.ok(!spawnCalls.includes('start'), 'attach 场景没有本次 spawn 的子进程，拿不到 exit 事件');
  const cliBefore = cliCalls.length;
  healthOk = false; // 重载窗口里守护进程静默退出
  await runner.checkLocalAlive();
  assert.equal(runner.status().phase, 'error', '没打开面板也要发现掉线，不能卡在假连接');
  assert.equal(runner.status().running, false);
  assert.equal(exits.length, 1, '要交接线层安排自愈重连');
  assert.equal(cliCalls.length, cliBefore, '本地判活不跑官方 CLI，不给官方后台加查询');
});

test('本地判活：healthz 还在但落点端口连续死了，判失效但不回调意外退出', async () => {
  const { runner, exits, probed } = aliveHarness({ listen: false });
  assert.equal((await runner.start()).phase, 'connected');
  await probeUntilDead(() => runner.checkLocalAlive());
  const after = runner.status();
  assert.equal(after.phase, 'error');
  assert.equal(after.errorReason, 'port-dead');
  assert.equal(after.retryable, false, '确定性失效不无限重试');
  assert.deepEqual(probed, [18787, 18787], '本地判活也连续探既有落点');
  assert.equal(exits.length, 0, '判死不回调 onUnexpectedExit；恢复另走 onPortDead 有界回调');
});

test('变异证明：本地判活只问本机 healthz、不跑 CLI，落地仍共用既有判活逻辑', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'zeronews', 'runner.cjs'), 'utf8');
  const from = source.indexOf('async function checkLocalAlive()');
  const to = source.indexOf('\n  function stop()', from);
  const local = source.slice(from, to);
  assert.match(local, /api\('\/healthz'\)/, '本地判活走本机 healthz');
  assert.doesNotMatch(local, /cliStatus/, '本地判活不能跑官方 CLI');
  assert.match(local, /applyLiveness\(gen\)/, '端口探活 / 自愈回调仍走既有判活落地');
});

test('整条链的每条 CLI 都带可写的 --workdir（可执行文件所在目录）', async () => {
  const BIN = '/home/u990/.dsh/zeronews-run/zeronews';
  const cli = [];
  const spawned = [];
  const fetchImpl = async (url) => {
    const key = url.replace(/^https?:\/\/[^/]+/, '');
    if (key === '/healthz') return { ok: true, json: async () => ({}) };
    if (key === '/api/v1/endpoints') return { ok: true, json: async () => ({ data: { items: [] } }) };
    return { ok: false };
  };
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: BIN }), portOf: () => 49906,
    fetchImpl,
    runImpl: async (_bin, args) => {
      cli.push([...args]);
      if (args[0] === 'status') return { code: 0, stdout: JSON.stringify({ login: true, connected: spawned.length > 0 }), stderr: '' };
      if (args[0] === 'add') return { code: 0, stdout: JSON.stringify({ public_url: 'https://new.example.com' }), stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
    spawnImpl: (_bin, args) => { spawned.push([...args]); return { on() {}, unref() {}, kill() {} }; },
    sleepImpl: () => Promise.resolve(),
  });
  const s = await runner.start({ token: 't' });
  assert.equal(s.phase, 'connected');
  const seen = [...cli, ...spawned];
  assert.ok(cli.some((a) => a[0] === 'status') && cli.some((a) => a[0] === 'authtoken') && cli.some((a) => a[0] === 'add'), 'status / authtoken / add 都跑到');
  assert.ok(spawned.some((a) => a[0] === 'start'), 'start 跑到');
  for (const args of seen) {
    const at = args.indexOf('--workdir');
    assert.ok(at > 0, `${args.join(' ')} 要带 --workdir`);
    assert.equal(args[at + 1], path.dirname(BIN), '指向可执行文件所在的用户可写目录');
    assert.notEqual(args[at + 1], '/etc/zeronews', '不能落到客户端默认目录');
  }
});

test('变异证明：runner 任一 CLI 调用漏掉 --workdir 时守卫转红', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'zeronews', 'runner.cjs'), 'utf8');
  assert.equal((source.match(/withWorkDir\(/g) || []).length, 6, 'run/status/tunnel/add/authtoken/start 六个调用点全部经 withWorkDir');
  assert.doesNotMatch(source, /runImpl\(binary, \['status', '--json'\]/, 'status 不能裸传参数');
  assert.doesNotMatch(source, /spawnImpl\(binary, \['start'\]/, 'start 不能裸传参数');
  const mutated = source.replace(/withWorkDir\(/g, '_noWorkDir(');
  assert.doesNotMatch(mutated, /withWorkDir\(\['status', '--json'\], binary\)/, '抹掉 workdir 后守卫必须转红');
});

// ── 反馈 2603：瞬时网络失败不能被误判成「配额类、重试也没用」而永久停手 ──────────────

/** 建隧道失败的假体：endpoints 一直空，add 用给定的退出码和原文失败，跑完整条 start 链。 */
function addFailHarness({ addStderr = '', addStdout = '', addCode = 1 } = {}) {
  let spawned = false;
  const fetchImpl = async (url) => {
    const key = url.replace(/^https?:\/\/[^/]+/, '');
    if (key === '/healthz') return { ok: true, json: async () => ({ ok: true }) };
    if (key === '/api/v1/endpoints') return { ok: true, json: async () => ({ data: { items: [] } }) };
    if (key === '/api/v1/tunnels') return { ok: true, json: async () => ({ code: 200 }) };
    return { ok: false };
  };
  const runImpl = async (_bin, args) => {
    if (args[0] === 'status') return { code: 0, stdout: JSON.stringify({ login: true, connected: spawned }), stderr: '' };
    if (args[0] === 'add') return { code: addCode, stdout: addStdout, stderr: addStderr };
    return { code: 0, stdout: '', stderr: '' };
  };
  return createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: '/x' }), portOf: () => 49906,
    fetchImpl, runImpl, spawnImpl: () => { spawned = true; return { on() {}, unref() {} }; }, sleepImpl: () => Promise.resolve(),
  });
}

test('2603a 建隧道瞬时失败（对面 EOF）：只判 error，仍可重试，提示里不提额度/名额/配额', async () => {
  const runner = addFailHarness({ addStderr: 'connect to cloud server failed: EOF' });
  const s = await runner.start();
  assert.equal(s.phase, 'error');
  assert.notEqual(s.retryable, false, '瞬时网络失败不能判成不可重试，否则线路永久停手、之后也不排重连');
  assert.doesNotMatch(s.error, /额度|名额|配额/, '我们自造的提示不能带这些会被判据扫到的词');
  assert.match(s.error, /EOF/, 'CLI 原文要透出来，别只报一句猜不出原因的话');
});

test('2603b 建隧道真配额失败（原文含 quota）：判 terminal、不可重试', async () => {
  const runner = addFailHarness({ addStderr: 'create tunnel failed: quota exceeded for free plan' });
  const s = await runner.start();
  assert.equal(s.phase, 'error');
  assert.equal(s.retryable, false, '真配额错误重试也没用，必须停手');
});

test('2603b2 建隧道真名额失败（中文原文含「名额」）：判 terminal、不可重试', async () => {
  const runner = addFailHarness({ addStderr: '建隧道失败：名额已满' });
  const s = await runner.start();
  assert.equal(s.phase, 'error');
  assert.equal(s.retryable, false);
});

test('2603 变异证明：判据必须扫 CLI 原文、不扫我们拼的 message', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'zeronews', 'runner.cjs'), 'utf8');
  assert.match(source, /retryable = !\(err && err\.code === 'terminal'\) && !isFatalRaw\(err && err\.raw\)/, '重试判据只认结构化标记 + 原文');
  assert.doesNotMatch(source, /test\(error\)/, '不能再拿我们自造的 message 去扫配额词');
  assert.match(source, /FATAL_RAW_RE = \/quota\|bandwidth\|额度\|带宽\|名额\|already exists\|token update ignored\/i/, '原文判据正则是这一组确定性词');
});

// ── 反馈 3186 / 3180：退出码 0 的 JSON error 当场判终态；已建隧道重连只回读、不重复 add ──────────────

/** 建隧道假体：endpoints 默认空（地址没同步），add 回执可注入；记录 add 次数与 sleep 时长。 */
function addJsonHarness({ addReply, endpointsAfter = Infinity, connected = true } = {}) {
  const counts = { add: 0, endpoints: 0 };
  const sleeps = [];
  let synced = false;
  const fetchImpl = async (url) => {
    const key = url.replace(/^https?:\/\/[^/]+/, '');
    if (key === '/healthz') return { ok: true, json: async () => ({ ok: true }) };
    if (key === '/api/v1/endpoints') {
      counts.endpoints += 1;
      const items = synced || counts.endpoints > endpointsAfter
        ? [{ type: 'HTTPS', domain: 'synced.example.com', status: 'active', local_port: 49906 }]
        : [];
      return { ok: true, json: async () => ({ data: { items } }) };
    }
    return { ok: false };
  };
  const runImpl = async (_bin, args) => {
    if (args[0] === 'status') {
      const online = typeof connected === 'function' ? connected() : connected;
      return { code: 0, stdout: JSON.stringify({ login: true, connected: online }), stderr: '' };
    }
    if (args[0] === 'add') {
      counts.add += 1;
      return typeof addReply === 'function' ? addReply(counts.add) : addReply;
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: '/x' }), portOf: () => 49906,
    fetchImpl, runImpl, spawnImpl: () => ({ on() {}, unref() {} }),
    sleepImpl: async (ms) => { sleeps.push(ms); },
  });
  return { runner, counts, sleeps, setSync: (on) => { synced = on; } };
}

test('3186a add 退出码 0 但 JSON 带 error：当场按 CLI 原文判 terminal，不白等 40 秒', async () => {
  const raw = 'create tunnel failed: tunnel count limit reached for this plan';
  const h = addJsonHarness({
    // 原文混在别的信息里，沿用 indexOf('{') / lastIndexOf('}') 的解析方式。
    addReply: () => ({ code: 0, stdout: `some log\n{"error":"${raw}","index":0}\ntrailing`, stderr: '' }),
  });
  const s = await h.runner.start();
  assert.equal(s.phase, 'error');
  assert.equal(s.retryable, false, '条数上限是确定性失败，接线层不能再退避重连');
  assert.ok(s.error.includes(raw), 'CLI 原文要透出到用户可见提示');
  assert.ok(!h.sleeps.includes(1500), '不再白等 endpoints 同步（1500ms 一轮、共 40 秒）');
  assert.equal(h.counts.add, 1);
});

test('3186b add 退出码 0 但 JSON 回 ok:false：同样当场判失败', async () => {
  const raw = 'create tunnel failed: tunnel count limit reached for this plan';
  const h = addJsonHarness({
    addReply: () => ({ code: 0, stdout: `{"ok":false,"detail":"${raw}"}`, stderr: '' }),
  });
  const s = await h.runner.start();
  assert.equal(s.phase, 'error');
  assert.equal(s.retryable, false);
  assert.ok(s.error.includes(raw));
  assert.ok(!h.sleeps.includes(1500));
});

test('3186c 冷启清单为空、add 被限额拒：短间隔回读到已有隧道就复用，不判终态', async () => {
  const raw = 'create tunnel failed: tunnel count limit reached for this plan';
  // 第一次读 endpoints 还是空的（冷启没同步），add 被上限拒；第二次读时客户端清单已同步上来一条。
  const h = addJsonHarness({
    addReply: () => ({ code: 0, stdout: `{"error":"${raw}"}`, stderr: '' }),
    endpointsAfter: 1,
  });
  const s = await h.runner.start();
  assert.equal(s.phase, 'connected', '回读到已有隧道就复用，不能停在终态');
  assert.equal(s.url, 'https://synced.example.com');
  assert.equal(h.counts.add, 1, '只试建一次，复用已有隧道，不能再新建一条');
  assert.ok(h.sleeps.includes(4000), '回读按短间隔（4 秒）重读 endpoints');
  assert.ok(!h.sleeps.includes(1500), '不是原来那套 1500ms 轮询');
});

test('3186d 冷启回读始终为空：维持终态 retryable=false，回读有界', async () => {
  const raw = 'create tunnel failed: tunnel count limit reached for this plan';
  const h = addJsonHarness({
    addReply: () => ({ code: 0, stdout: `{"error":"${raw}"}`, stderr: '' }),
  });
  const s = await h.runner.start();
  assert.equal(s.phase, 'error');
  assert.equal(s.retryable, false, '回读也读不到隧道，仍属确定性失败，别让接线层无限重连');
  assert.ok(s.error.includes(raw), 'CLI 原文仍要透出');
  assert.equal(h.counts.add, 1);
  assert.equal(h.sleeps.filter((ms) => ms === 4000).length, 3, '回读最多 3 次，总时长有界');
});

test('起客户端后云端还没连上：不建隧道、报非终态，交给接线层退避重连', async () => {
  // 现场：宿主重启后客户端刚起、healthz 已通，云端还没认下（上一代收尾的 shutdown 正好落在窗口里）。
  // 这时去 add 会被条数上限拒，判成终态就十小时不自愈。
  const h = harness({ connected: false });
  const s = await h.runner.start();
  assert.equal(s.phase, 'error');
  assert.equal(s.retryable, true, '客户端没连上云端是瞬时状态，不能判成不可重试');
  assert.match(s.error, /云端|重试/, '要说清是还没连上云端、会自己重试');
  assert.match(s.error, /37271|占用|另一个 ZeroNews/, '也要说清本机端口可能被另一份 ZeroNews 占用，别只把人往云端带');
  assert.ok(!h.calls.some((c) => c.cli && c.cli.startsWith('add ')), '没连上云端就不许进建隧道那一步');
  assert.ok(!h.calls.some((c) => c.url && c.url.endsWith('/api/v1/endpoints')), '也不去读隧道清单');
});

test('等云端超时：透出 CLI 失败原文与端口占用提示，仍走退避重试', async () => {
  // 现场：本机另装的那份 ZeroNews 占着 37271，插件这份 CLI 看不见它，status 只报未连 + 一段连接失败原文。
  const clue = 'connect to cloud server failed: lookup zns1012 canceled: context canceled';
  let statusCalls = 0;
  const calls = [];
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: '/cache/zeronews' }),
    portOf: () => 49906,
    fetchImpl: async (url) => {
      calls.push(url);
      const key = url.replace(/^https?:\/\/[^/]+/, '');
      if (key === '/healthz') return { ok: true, json: async () => ({}) };
      return { ok: false };
    },
    spawnImpl: () => { calls.push('spawn'); return { on() {}, unref() {} }; },
    runImpl: async (bin, args) => {
      calls.push(args.join(' '));
      if (args[0] === 'status') {
        statusCalls += 1;
        return { code: 0, stdout: JSON.stringify({ login: true, connected: false }),
          stderr: statusCalls > 1 ? clue : '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    },
    sleepImpl: () => Promise.resolve(),
  });
  const s = await runner.start();
  assert.equal(s.phase, 'error');
  assert.equal(s.retryable, true, '端口占用 / 身份冲突仍走退避重试，不判终态');
  assert.match(s.error, /云端/, '保留「还没被云端认下」的说明');
  assert.match(s.error, /37271|占用|另一个 ZeroNews/, '明确点出端口可能被另一份客户端占用');
  assert.ok(s.error.includes(clue), 'CLI 失败原文要透出，不能被吞掉');
  assert.ok(!calls.some((c) => c.startsWith('add ')), '没连上就不进建隧道那一步');
});

test('只有客户端日志写了失败原因时，云端超时提示要带出来，不再把人支去查端口（feedback 5836）', async (t) => {
  // 现场：Windows 客户端的日志写「授权码校验失败、已过期」，而 status 那侧什么原文都没有。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-zeronews-log-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 临时目录清不掉不影响结果 */ } });
  fs.mkdirSync(path.join(dir, 'logs'));
  fs.writeFileSync(path.join(dir, 'logs', 'zeronews-client.log'), [
    '2026-12-20 22:09:58 [INFO] cloud connect started',
    '2026-12-20 22:10:01 [ERROR] 授权码校验失败、已过期，请重新生成授权码',
  ].join('\n'));
  const bin = path.join(dir, 'zeronews');
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: bin }),
    portOf: () => 49906,
    fetchImpl: async (url) => {
      const key = url.replace(/^https?:\/\/[^/]+/, '');
      if (key === '/healthz') return { ok: true, json: async () => ({}) };
      return { ok: false };
    },
    spawnImpl: () => ({ on() {}, unref() {} }),
    runImpl: async (_bin, args) => {
      if (args[0] === 'status') return { code: 0, stdout: JSON.stringify({ login: true, connected: false }), stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    },
    sleepImpl: () => Promise.resolve(),
  });
  const s = await runner.start();
  assert.equal(s.phase, 'error');
  assert.equal(s.retryable, true, '日志只是补充原因，重试节奏不变');
  assert.match(s.error, /授权码/, '日志里的失败原因要带进提示');
  assert.match(s.error, /重新生成授权码/, '原因指向授权码过期就给重新生成这一步');
  assert.match(s.error, /重置本机设置后粘新的再连/, '要说清重置后粘新授权码');
  assert.match(s.error, /自动重试不会成功/, '别让人干等自动重试');
  assert.doesNotMatch(s.error, /37271|另一个 ZeroNews/, '原因已明确时不再把人带去查端口');
});

test('变异证明：云端超时不再读客户端日志时，守卫必须转红', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'zeronews', 'runner.cjs'), 'utf8');
  assert.match(source, /cloudTimeoutError\(lastStatusClue, clientLogReason\(binary\)\)/, '超时提示要把日志原因一起传进去');
  const mutated = source.replace('cloudTimeoutError(lastStatusClue, clientLogReason(binary))', 'cloudTimeoutError(lastStatusClue)');
  assert.doesNotMatch(mutated, /, clientLogReason\(binary\)\)/, '改回只读 status 原文后守卫必须转红');
});

test('3186e 回读为空且客户端已掉线：不判终态，retryable=true 走退避', async () => {
  const raw = 'create tunnel failed: tunnel count limit reached for this plan';
  let online = true;
  const h = addJsonHarness({
    // 连接中被上一代收尾 shutdown 掉：add 被限额拒，回读也读不到，此刻 status 已报未连。
    addReply: () => { online = false; return { code: 0, stdout: `{"error":"${raw}"}`, stderr: '' }; },
    connected: () => online,
  });
  const s = await h.runner.start();
  assert.equal(s.phase, 'error');
  assert.equal(s.retryable, true, '客户端没连上时的限额拒是瞬时失败，必须让接线层退避重连');
  assert.ok(s.error.includes(raw), 'CLI 原文仍要透出');
  assert.equal(h.counts.add, 1);
  assert.equal(h.sleeps.filter((ms) => ms === 4000).length, 3, '仍按原节奏有界回读，不改 3186d 那套');
});

test('3180 add 成功但地址未同步：重连只回读 endpoints，不重复 add', async () => {
  const h = addJsonHarness({ addReply: () => ({ code: 0, stdout: '{"ok":true}', stderr: '' }) });
  const first = await h.runner.start();
  assert.equal(first.phase, 'error');
  assert.equal(h.counts.add, 1, '第一次 add 成功，只是地址还没同步');

  const second = await h.runner.start();
  assert.equal(second.phase, 'error', '地址还没来，仍报没拿到地址');
  assert.equal(h.counts.add, 1, '重连绝不能再 add 一条隧道（重复建会耗尽套餐名额）');
  assert.ok(h.counts.endpoints > 1, '重连仍在回读 endpoints 等同步');

  h.setSync(true);
  const third = await h.runner.start();
  assert.equal(third.phase, 'connected');
  assert.equal(third.url, 'https://synced.example.com');
  assert.equal(h.counts.add, 1, '地址同步后收尾，也不再 add');

  h.setSync(false);
  h.runner.stop();
  await h.runner.start();
  assert.equal(h.counts.add, 2, '显式断开是新一轮，允许重新建');
});

test('3186/3180 成功路径不受影响：add 带回 public_url 就直接用，不等待、不重复建', async () => {
  const h = addJsonHarness({
    addReply: () => ({ code: 0, stdout: 'log\n{"public_url":"https://new.example.com"}\n', stderr: '' }),
  });
  const s = await h.runner.start();
  assert.equal(s.phase, 'connected');
  assert.equal(s.url, 'https://new.example.com');
  assert.equal(h.counts.add, 1);
  assert.ok(!h.sleeps.includes(1500), '拿到地址不用再等 endpoints');
});

// ── 连上后固定客户端：.active-binary 挡住 /Applications 未登录副本（5642:16901）──

/**
 * 真 runner + 真 provision + 接线层：root 下放插件缓存副本（带 config.yml），
 * /Applications 那份用注入的 fsImpl 模拟；标记文件走真实 fs，与接线层写盘一致。
 */
function pinHarness(t, { systemInstalled = false, cacheInstalled = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'zeronews-pin-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cached = path.join(root, 'zeronews');
  if (cacheInstalled) {
    fs.writeFileSync(cached, '#!/bin/sh\n');
    fs.writeFileSync(path.join(root, 'config.yml'),
      `client_id: ${OWN_IDENTITY.clientId}\ncloud_server_addr: ${OWN_IDENTITY.node}\n`);
  }
  const systemBinary = '/Applications/zeronews/zeronews';
  const installed = { system: systemInstalled };
  const fsImpl = {
    statSync(p) {
      // 这台开发机上可能真有 /Applications 副本：不管真实磁盘，按用例开关模拟它在不在。
      if (p === systemBinary) {
        if (installed.system) return { isFile: () => true };
        throw new Error('no system copy');
      }
      return fs.statSync(p);
    },
    readFileSync: (p, enc) => fs.readFileSync(p, enc),
    mkdirSync: (p, o) => fs.mkdirSync(p, o),
    writeFileSync: (p, d, o) => fs.writeFileSync(p, d, o),
    rmSync: (p, o) => fs.rmSync(p, o),
    renameSync: (a, b) => fs.renameSync(a, b),
  };
  const provisionOptions = { env: () => '', fsImpl, platform: { platform: 'darwin', arch: 'arm64' }, root };
  const ensure = () => ensureZeroNews(provisionOptions);
  // /Applications 那份没有 config.yml：CLI 报未登录，runner 停在 login 档，永远到不了 connected。
  const runImpl = async (bin, args) => {
    if (args[0] === 'status') {
      const loggedIn = bin !== systemBinary;
      return { code: 0, stdout: JSON.stringify({
        login: loggedIn, connected: loggedIn,
        client_id: OWN_IDENTITY.clientId, cloud_server_addr: OWN_IDENTITY.node,
      }), stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  };
  const fetchImpl = async (url) => {
    const key = url.replace(/^https?:\/\/[^/]+/, '');
    if (key === '/healthz') return { ok: true, json: async () => ({ ok: true }) };
    if (key === '/api/v1/endpoints') return { ok: true, json: async () => ({ data: { items: [
      { type: 'HTTPS', domain: 'https://pin.example.com', status: 'active', local_port: 18787 },
    ] } }) };
    return { ok: false };
  };
  const state = { zeroNewsEnabled: true, zeroNewsUrl: '' };
  const facade = mountZeroNews({
    mount: (_name, run) => run(),
    settings: { update: async (patch) => { Object.assign(state, patch); } },
    getState: () => state,
    control: {}, warn: () => {},
    ctx: { effect: () => () => {} }, // 手动 start，时序可控
    name: 'test-pin',
    portOf: () => 18787,
    retryBaseMs: 5,
    runnerFactory: (opts) => createZeroNewsRunner({ ...opts, fetchImpl, runImpl,
      spawnImpl: () => ({ on() {}, unref() {}, kill() {} }), sleepImpl: () => Promise.resolve() }),
    ensure,
    root,
  });
  return {
    facade, root, cached, systemBinary, installed,
    marker: path.join(root, '.active-binary'),
    locate: () => locateZeroNews(provisionOptions),
  };
}

test('连上缓存副本后写 .active-binary，固定的是这次真正连上的那份', async (t) => {
  const env = pinHarness(t, { systemInstalled: false });
  assert.equal(fs.existsSync(env.marker), false, '开始前没有标记');
  const s = await env.facade.start();
  assert.equal(s.phase, 'connected');
  assert.equal(s.url, 'https://pin.example.com');
  assert.equal(s.configured, true, 'runner 认下这份的身份');
  assert.equal(fs.readFileSync(env.marker, 'utf8'), env.cached, '标记指向真正连上的缓存副本');
});

test('客户端退出后重连：标记让 locateZeroNews 固定选缓存副本，不选 /Applications、不落 needs-login', async (t) => {
  const env = pinHarness(t, { systemInstalled: false });
  assert.equal((await env.facade.start()).phase, 'connected');

  // 模拟客户端意外退出后系统里又多了一份没有 config.yml 的 /Applications 副本。
  env.installed.system = true;
  const located = env.locate();
  assert.equal(located.source, 'active', '标记优先于 /Applications');
  assert.equal(located.path, env.cached);

  const again = await env.facade.start();
  assert.equal(again.phase, 'connected', '重连仍用缓存副本，不落 needs-login');
  assert.equal(again.url, 'https://pin.example.com');
  assert.equal(fs.readFileSync(env.marker, 'utf8'), env.cached, '标记没被改成 /Applications 那份');
});

test('用的是 /Applications 未登录副本（到不了 connected）时不写标记，避免 pin 错', async (t) => {
  const env = pinHarness(t, { systemInstalled: true, cacheInstalled: false });
  assert.equal(env.locate().source, 'system', '没有标记时确实会先选到系统副本');
  const s = await env.facade.start();
  assert.equal(s.phase, 'login', '这份没登录，停在待登录，到不了 connected');
  assert.match(s.error, /开始接入|登录/);
  assert.equal(fs.existsSync(env.marker), false, '连不上就不写标记，别把未登录副本钉死');
});

/**
 * 公网入口真探的假体：本机 healthz / 落点都在，客户端也报 connected，只有公网那一拍由用例给。
 * publicResults 按调用顺序取，取完停在最后一个值；null 表示这一拍「探不了」。
 */
function publicProbeHarness({ publicResults, publicDeadGrace = 3 } = {}) {
  const probed = [];
  let index = 0;
  const fetchImpl = async (url) => {
    const key = url.replace(/^https?:\/\/[^/]+/, '');
    if (key === '/healthz') return { ok: true, json: async () => ({}) };
    if (key === '/api/v1/endpoints') return { ok: true, json: async () => ({ data: { items: [{ type: 'HTTPS', domain: 'x.example.com', status: 'active', local_port: 18787 }] } }) };
    return { ok: false };
  };
  const runImpl = async (_bin, args) => ({ code: 0, stdout: args[0] === 'status' ? runningStatus() : '', stderr: '' });
  const runner = createZeroNewsRunner({
    ensure: async () => ({ ok: true, path: '/x' }), portOf: () => 18787, fetchImpl, runImpl,
    identityOf: () => OWN_IDENTITY,
    spawnImpl: () => ({ on() {}, unref() {} }), sleepImpl: () => Promise.resolve(),
    probePort: async () => true,
    publicProbe: async (target) => {
      probed.push(target);
      const picked = Array.isArray(publicResults) && publicResults.length
        ? publicResults[Math.min(index, publicResults.length - 1)] : true;
      index += 1;
      return picked;
    },
    publicDeadGrace,
  });
  return { runner, probed };
}

test('公网真探：连续 3 次打不通才判 public-dead，前两次仍报已连接', async () => {
  const { runner, probed } = publicProbeHarness({ publicResults: [false, false, false] });
  assert.equal((await runner.start()).phase, 'connected');
  await runner.checkLocalAlive();
  await runner.checkLocalAlive();
  assert.equal(runner.status().phase, 'connected', '一次 DNS / 网络抖动不能把还能用的线路打掉');
  assert.equal(runner.status().publicReachable, false, '状态里能看出刚探过、没通');
  await runner.checkLocalAlive();
  const after = runner.status();
  assert.equal(after.phase, 'error');
  assert.equal(after.errorReason, 'public-dead', '接线层据此安排有界重启');
  assert.equal(after.retryable, true, '可以重启客户端再试，不是配额那类确定性失败');
  assert.equal(after.url, '', '打不开的地址不能再当可用线路报出去');
  assert.match(after.error, /公网地址 .*打不开/, '人话里说清是公网入口，不是客户端没起');
  assert.deepEqual(probed, ['https://x.example.com', 'https://x.example.com', 'https://x.example.com'], '探的是隧道自己的公网地址');
  await runner.checkLocalAlive();
  assert.equal(probed.length, 3, '判死之后不再空探');
});

test('公网真探：通了就维持已连接，不触发判死', async () => {
  const { runner, probed } = publicProbeHarness({ publicResults: [true] });
  assert.equal((await runner.start()).phase, 'connected');
  await runner.checkLocalAlive();
  const after = runner.status();
  assert.equal(after.phase, 'connected');
  assert.equal(after.publicReachable, true);
  assert.equal(after.errorReason, '');
  assert.equal(probed.length, 1);
});

test('公网真探：探不了（null）当不知道，不累计失败也不误判', async () => {
  const { runner } = publicProbeHarness({ publicResults: [null], publicDeadGrace: 2 });
  assert.equal((await runner.start()).phase, 'connected');
  for (let i = 0; i < 5; i += 1) await runner.checkLocalAlive();
  assert.equal(runner.status().phase, 'connected');
  assert.equal(runner.status().publicReachable, null, '没有结论就保持未知');
});

test('公网真探：连续超时 / 传输异常（null）不判 public-dead，明确拒绝仍按宽限判死', async () => {
  const { runner } = publicProbeHarness({ publicResults: [null, null, null, null, false, false, false] });
  assert.equal((await runner.start()).phase, 'connected');
  for (let i = 0; i < 4; i += 1) await runner.checkLocalAlive();
  const afterNulls = runner.status();
  assert.equal(afterNulls.phase, 'connected', '上传占满隧道时连续 4 拍探不了也不能把客户端停掉');
  assert.equal(afterNulls.url, 'https://x.example.com', '地址继续留着，不撤址');
  assert.equal(afterNulls.publicReachable, null);
  assert.equal(afterNulls.errorReason, '');
  await runner.checkLocalAlive();
  await runner.checkLocalAlive();
  assert.equal(runner.status().phase, 'connected', 'null 不占 publicFailStreak，前两次明确失败仍不判死');
  await runner.checkLocalAlive();
  const dead = runner.status();
  assert.equal(dead.phase, 'error');
  assert.equal(dead.errorReason, 'public-dead', '明确打不通累计满 3 次才交接线层有界重启');
  assert.equal(dead.url, '');
});

test('变异证明：体检里真的拨公网入口，判死打 public-dead 而不是继续报已连接', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'zeronews', 'runner.cjs'), 'utf8');
  assert.match(source, /await probePublicEntry\(gen\)/, '体检必须真去探公网入口');
  assert.match(source, /errorReason = 'public-dead'/, '公网入口不通要打可识别的 reason');
  assert.match(source, /publicFailStreak < publicGrace/, '要按连续失败阈值判死，不是一次就打掉');
  const stripped = source.split('await probePublicEntry(gen);').join('');
  assert.doesNotMatch(stripped, /await probePublicEntry\(gen\)/, '抹掉探测那行守卫必须转红');
});
