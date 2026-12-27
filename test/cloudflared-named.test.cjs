// 2026-12-24：补换代 dispose 守卫——旧 runner 不重拉进程、不撤本代地址（反馈 7065:21233）。
// 2026-12-11：新增命名隧道 QUIC 失败只回落一次 http2、退出原因区分 429/QUIC 的守卫。
// Cloudflare 命名隧道核心守卫：两种凭证模式、凭据隔离、API 路径约束、runner 不泄 token。
// 不真起进程、不联网：fetch/spawn/二进制都注入假体。
// 另钉两件事：tunnel 层 flag 必须在 run 子命令之前；退出/Usage 错误要进 error 且 token 脱敏。
// 2026-12-07：新增命名隧道 EFTYPE spawn 错误必须说成人话的断言。
// 2026-12-16：新增注册成功后必须清掉连接阶段红字（running=true/url 非空/error 为空）、注册后 ERR 仍记录的守卫。
// 2026-12-18：新增多连接按 connIndex 聚合的守卫：单条断开不撤地址、全断才撤、老格式回落、整体信号优先。
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const api = require('../lib/cloudflared-named/api.cjs');
const provision = require('../lib/cloudflared-named/provision.cjs');
const { createNamedRunner } = require('../lib/cloudflared-named/runner.cjs');
const { mountNamedCloudflare } = require('../lib/cloudflared-named/wiring.cjs');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cf-named-'));
}

// ── hostname 与 URL ────────────────────────────────────────────────────────────
test('域名校验：合法 FQDN 过，裸 IP / 短名 / 带路径 / 非 ASCII 拒', () => {
  assert.equal(provision.validateHostname('tunnel.example.com'), true);
  assert.equal(provision.validateHostname('Tunnel.Example.com.'), true);
  assert.equal(provision.validateHostname('1.2.3.4'), false);
  assert.equal(provision.validateHostname('localhost'), false);
  assert.equal(provision.validateHostname('tunnel.example.com/path'), false);
  assert.equal(provision.validateHostname('域名.example.com'), false);
});

test('公网地址由域名拼出，去 scheme / 尾点 / 尾斜杠并转小写', () => {
  assert.equal(provision.urlOf('Tunnel.Example.com.'), 'https://tunnel.example.com');
  assert.equal(provision.urlOf('https://t.example.com/'), 'https://t.example.com');
  assert.equal(provision.urlOf(''), '');
});

test('端口只认 1024–65535 的整数', () => {
  assert.equal(provision.normalizeLocalPort(51887), 51887);
  assert.throws(() => provision.normalizeLocalPort(80), (e) => e.code === 'CF_PORT_INVALID');
  assert.throws(() => provision.normalizeLocalPort(70000), (e) => e.code === 'CF_PORT_INVALID');
  assert.throws(() => provision.normalizeLocalPort('abc'), (e) => e.code === 'CF_PORT_INVALID');
});

// ── 模式 A：粘隧道 token ──────────────────────────────────────────────────────
test('模式 A：粘 token 就建好配置，不调用任何 Cloudflare API', () => {
  let called = false;
  const fakeFetch = () => { called = true; throw new Error('不该调 API'); };
  const r = provision.provisionWithToken({
    tunnelToken: 'eyJhbGciOi', hostname: 'Tunnel.Example.com.', localPort: 51887,
  }, { fetchImpl: fakeFetch });
  assert.equal(called, false);
  assert.equal(r.mode, 'token');
  assert.equal(r.url, 'https://tunnel.example.com');
  assert.equal(r.localPort, 51887);
  assert.equal(r.tunnelToken, 'eyJhbGciOi');
});

test('模式 A：缺 token / 域名不合法都拒', () => {
  assert.throws(() => provision.provisionWithToken({ hostname: 't.example.com', localPort: 51887 }),
    (e) => e.code === 'CF_TUNNEL_TOKEN_MISSING');
  assert.throws(() => provision.provisionWithToken({ tunnelToken: 'x', hostname: 'bad', localPort: 51887 }),
    (e) => e.code === 'CF_HOST_INVALID');
});

// ── 模式 B：API Token 代建 ────────────────────────────────────────────────────
function fakeFetchForApi({ dns = [], createOk = true } = {}) {
  const calls = [];
  const tunnelId = '11111111-2222-3333-4444-555555555555';
  const fetchImpl = async (url, opts) => {
    calls.push({ url, method: opts.method, body: opts.body ? JSON.parse(opts.body) : null, headers: opts.headers });
    if (url.includes('/dns_records?')) {
      return okJson({ result: dns });
    }
    if (url.endsWith('/cfd_tunnel') && opts.method === 'POST') {
      if (!createOk) return errJson(403, 'insufficient permissions');
      return okJson({ result: { id: tunnelId, token: 'eyJhbGciOi' } });
    }
    if (url.includes('/configurations') && opts.method === 'PUT') return okJson({ result: {} });
    if (url.endsWith('/dns_records') && opts.method === 'POST') return okJson({ result: { id: 'dns-1' } });
    if (url.includes('/cfd_tunnel') && opts.method === 'DELETE') return okJson({ result: {} });
    return errJson(404, 'unexpected');
  };
  return { fetchImpl, calls, tunnelId };
}
function okJson(obj) {
  return { ok: true, status: 200, json: async () => ({ success: true, result: obj.result }) };
}
function errJson(status, message) {
  return { ok: false, status, json: async () => ({ success: false, errors: [{ code: 10000, message }] }) };
}

test('模式 B：完整四步（查 DNS → 建隧道 → 写 ingress → 写 CNAME），步骤与顺序正确', async () => {
  const f = fakeFetchForApi();
  const r = await provision.provisionWithApi({
    apiToken: 'tok', accountId: 'acct', zoneId: 'zone', hostname: 'T.Example.com', localPort: 51887,
  }, { fetchImpl: f.fetchImpl });
  assert.equal(r.mode, 'api');
  assert.equal(r.url, 'https://t.example.com');
  assert.equal(r.tunnelToken, 'eyJhbGciOi');
  const paths = f.calls.map(c => c.url.replace(api.CF_API, ''));
  assert.equal(paths.length, 4);
  assert.match(paths[0], /^\/zones\/zone\/dns_records\?/);
  assert.equal(paths[1], '/accounts/acct/cfd_tunnel');
  assert.match(paths[2], /^\/accounts\/acct\/cfd_tunnel\/.*\/configurations$/);
  assert.equal(paths[3], '/zones/zone/dns_records');
  // ingress 必须有 hostname → 本地端口的 service 和末尾 catch-all
  const ingress = f.calls[2].body.config.ingress;
  assert.equal(ingress[0].hostname, 't.example.com');
  assert.equal(ingress[0].service, 'http://localhost:51887');
  assert.equal(ingress[ingress.length - 1].service, 'http_status:404');
  // CNAME 指向 cfargotunnel.com
  assert.equal(f.calls[3].body.type, 'CNAME');
  assert.match(f.calls[3].body.content, /\.cfargotunnel\.com$/);
});

test('模式 B：域名已有指向别处的记录时拒绝，不建隧道不写 DNS', async () => {
  const f = fakeFetchForApi({ dns: [{ name: 't.example.com', type: 'CNAME', content: 'example.com' }] });
  await assert.rejects(
    provision.provisionWithApi({ apiToken: 'tok', accountId: 'acct', zoneId: 'zone', hostname: 't.example.com', localPort: 51887 }, { fetchImpl: f.fetchImpl }),
    (e) => e.code === 'CF_DNS_CONFLICT',
  );
  assert.equal(f.calls.length, 1); // 只查了一次 DNS，没往下建
});

test('模式 B：同名 CNAME 指向另一条隧道时同样拒绝，不建隧道不写 DNS', async () => {
  const f = fakeFetchForApi({ dns: [{ name: 't.example.com', type: 'CNAME', content: 'old-tunnel-id.cfargotunnel.com' }] });
  await assert.rejects(
    provision.provisionWithApi({ apiToken: 'tok', accountId: 'acct', zoneId: 'zone', hostname: 't.example.com', localPort: 51887 }, { fetchImpl: f.fetchImpl }),
    (e) => e.code === 'CF_DNS_CONFLICT',
  );
  assert.equal(f.calls.length, 1); // 只查了一次 DNS，没往下建隧道/写 DNS
});

test('模式 B：API 调用只打固定官方路径，token 只在 authorization 头、不进 URL/body', async () => {
  const f = fakeFetchForApi();
  await provision.provisionWithApi({ apiToken: 'tok-secret', accountId: 'acct', zoneId: 'zone', hostname: 't.example.com', localPort: 51887 }, { fetchImpl: f.fetchImpl });
  for (const c of f.calls) {
    assert.ok(c.url.startsWith(`${api.CF_API}/`), `路径必须是官方域名固定子路径: ${c.url}`);
    assert.equal(c.headers.authorization, 'Bearer tok-secret');
    assert.ok(!c.url.includes('tok-secret'));
    assert.ok(!JSON.stringify(c.body || {}).includes('tok-secret'));
  }
});

test('模式 B：缺任一字段都拒，不发出请求', async () => {
  let called = false;
  const fakeFetch = () => { called = true; throw new Error('不该发'); };
  const base = { apiToken: 'tok', accountId: 'acct', zoneId: 'zone', hostname: 't.example.com', localPort: 51887 };
  for (const drop of ['apiToken', 'accountId', 'zoneId', 'hostname', 'localPort']) {
    const input = { ...base };
    delete input[drop];
    await assert.rejects(provision.provisionWithApi(input, { fetchImpl: fakeFetch }));
  }
  assert.equal(called, false);
});

test('鉴权失败映射成 CF_AUTH_FAILED，超时映射成 CF_TIMEOUT', async () => {
  const forbidden = { ok: false, status: 403, json: async () => ({ success: false, errors: [{ code: 9109, message: 'forbidden' }] }) };
  await assert.rejects(
    api.cfRequest('tok', '/accounts/x/cfd_tunnel', { method: 'GET', fetchImpl: async () => forbidden }),
    (e) => e.code === 'CF_AUTH_FAILED',
  );
  await assert.rejects(
    api.cfRequest('tok', '/accounts/x/cfd_tunnel', { method: 'GET', fetchImpl: async () => { const e = new Error(); e.name = 'AbortError'; throw e; } }),
    (e) => e.code === 'CF_TIMEOUT',
  );
});

test('api 拒绝对外传进来的完整 URL / 相对路径（只接固定子路径）', async () => {
  await assert.rejects(api.cfRequest('tok', 'https://evil.example.com/x'), (e) => e.code === 'BAD_REQUEST');
  await assert.rejects(api.cfRequest('tok', 'accounts/x'), (e) => e.code === 'BAD_REQUEST');
});

// ── 凭据落盘：对外只读 vs 本机机密 ────────────────────────────────────────────
test('对外标识不含任何 token，本机凭据 0600 落盘', () => {
  const root = tempDir();
  const meta = provision.writeMeta({
    mode: 'api', hostname: 't.example.com', url: 'https://t.example.com', localPort: 51887, tunnelId: 'tid',
  }, root);
  provision.writeCredentials({ apiToken: 'secret-api', tunnelToken: 'secret-tunnel', accountId: 'acct', zoneId: 'zone', tunnelId: 'tid' }, root);
  assert.equal(JSON.stringify(meta).includes('secret'), false);
  assert.equal(JSON.stringify(provision.readMeta(root)).includes('secret'), false);
  const creds = provision.readCredentials(root);
  assert.equal(creds.apiToken, 'secret-api');
  const stat = fs.statSync(provision.namedPaths(root).creds);
  assert.equal(stat.mode & 0o777, 0o600);
  provision.clearAll(root);
  assert.equal(provision.readMeta(root), null);
  fs.rmSync(root, { recursive: true });
});

// ── runner：不泄 token、地址来自域名不是日志 ──────────────────────────────────
function fakeChild() {
  const handlers = {};
  const stream = () => {
    const h = {};
    return {
      on(ev, cb) { h[ev] = cb; },
      emit(ev, ...args) { if (h[ev]) h[ev](...args); },
      setEncoding() {},
    };
  };
  return {
    pid: 4242, stdout: stream(), stderr: stream(),
    kill() { return true; },
    on(ev, cb) { handlers[ev] = cb; },
    emit(ev, ...args) { if (handlers[ev]) handlers[ev](...args); },
  };
}

test('runner：命名隧道不传 --url，token 在 --token 参数，日志里的 token 被抹掉', async () => {
  const spawns = [];
  const children = [];
  const runner = createNamedRunner({
    tokenOf: () => 'SUPER_SECRET_TOKEN',
    hostnameOf: () => 't.example.com',
    portOf: () => 51887,
    ensureBin: async () => ({ path: '/bin/cloudflared', version: null, source: 'cache' }),
    spawnImpl: (bin, args) => {
      spawns.push({ bin, args });
      const child = fakeChild();
      children.push(child);
      return child;
    },
    ipVersionPolicy: () => 'auto',
  });
  await runner.start();
  await new Promise(r => setImmediate(r));
  assert.equal(spawns.length, 1);
  // provision.ensureBinary 真实形状是 {path,...}：runner 必须取 path，spawn 的 file 不能是空串
  assert.equal(spawns[0].bin, '/bin/cloudflared');
  assert.ok(spawns[0].bin.length > 0);
  assert.deepEqual(spawns[0].args, ['tunnel', '--no-autoupdate', 'run', '--token', 'SUPER_SECRET_TOKEN']);
  assert.ok(!spawns[0].args.some(a => a === '--url' || a.startsWith('--url=')));
  // cloudflared 万一把 token 原样打进日志，对外 error 里不能出现它，原 ERR 捕获路径仍要在
  children[0].stderr.emit('data', 'ERR something SUPER_SECRET_TOKEN leaked\n');
  const st = runner.status();
  assert.match(st.error, /something \[redacted\] leaked/, '原有 ERR 日志捕获路径不能被替换掉');
  assert.ok(!JSON.stringify(st).includes('SUPER_SECRET_TOKEN'));
  assert.equal(st.localPort, 51887);
  runner.dispose();
});

test('runner：spawn EFTYPE 说成人话，不给原始 errno', async () => {
  const children = [];
  const runner = createNamedRunner({
    tokenOf: () => 'TOKEN',
    hostnameOf: () => 't.example.com',
    portOf: () => 51887,
    ensureBin: async () => ({ path: '/bin/cloudflared', version: null, source: 'cache' }),
    spawnImpl: () => { const child = fakeChild(); children.push(child); return child; },
    ipVersionPolicy: () => 'auto',
  });
  await runner.start();
  children[0].emit('error', Object.assign(new Error('spawn EFTYPE'), { code: 'EFTYPE' }));
  const st = runner.status();
  assert.match(st.error, /系统版本|架构/, '要点明是系统版本或架构不支持');
  assert.match(st.error, /Win10/, '要给「Win10+ 才能跑」这种能照着判断的例子');
  assert.doesNotMatch(st.error, /^启动 cloudflared 失败：spawn EFTYPE$/, '不能只剩原始报错');
  runner.dispose();
});

test('runner：--no-autoupdate / --edge-ip-version 都在 run 之前，token 只在 run 的 --token', async () => {
  for (const policy of ['auto', 'ipv4-only']) {
    const spawns = [];
    const runner = createNamedRunner({
      tokenOf: () => 'TOKEN_FROM_CONFIG',
      hostnameOf: () => 't.example.com',
      portOf: () => 51887,
      ensureBin: async () => ({ path: '/bin/cloudflared', version: null, source: 'cache' }),
      spawnImpl: (bin, args) => { spawns.push({ bin, args }); return fakeChild(); },
      ipVersionPolicy: () => policy,
    });
    await runner.start();
    await new Promise(r => setImmediate(r));
    const args = spawns[0].args;
    const runAt = args.indexOf('run');
    assert.ok(runAt > 0, '必须有 run 子命令');
    assert.deepEqual(args.slice(0, runAt), policy === 'auto'
      ? ['tunnel', '--no-autoupdate']
      : ['tunnel', '--no-autoupdate', '--edge-ip-version', '4'], `${policy} 的 tunnel 层 flag 位置/顺序不对`);
    assert.deepEqual(args.slice(runAt), ['run', '--token', 'TOKEN_FROM_CONFIG'], 'token 只能在 run 层的 --token');
    runner.dispose();
  }
});

test('runner：stderr 的 Usage/flag 错写进 error，token 脱敏且不再显示 starting', async () => {
  const children = [];
  const runner = createNamedRunner({
    tokenOf: () => 'SECRET_TOKEN_2343',
    hostnameOf: () => 't.example.com',
    portOf: () => 51887,
    ensureBin: async () => ({ path: '/bin/cloudflared', version: null, source: 'cache' }),
    spawnImpl: () => { const c = fakeChild(); children.push(c); return c; },
  });
  await runner.start();
  await new Promise(r => setImmediate(r));
  children[0].stderr.emit('data', 'Incorrect Usage: flag provided but not defined: -no-autoupdate SECRET_TOKEN_2343\n');
  const st = runner.status();
  assert.match(st.error, /flag provided but not defined/, 'Usage 错误必须进 error 给面板显示');
  assert.ok(st.error.includes('[redacted]'), '错误里的 token 要脱敏');
  assert.ok(!st.error.includes('SECRET_TOKEN_2343'));
  assert.equal(st.starting, false);
  runner.dispose();
});

test('runner：进程非零退出把 stderr 原因写进 error，token 脱敏', async () => {
  const children = [];
  const runner = createNamedRunner({
    tokenOf: () => 'SECRET_EXIT_TOKEN',
    hostnameOf: () => 't.example.com',
    portOf: () => 51887,
    ensureBin: async () => ({ path: '/bin/cloudflared', version: null, source: 'cache' }),
    spawnImpl: () => { const c = fakeChild(); children.push(c); return c; },
  });
  await runner.start();
  await new Promise(r => setImmediate(r));
  children[0].stderr.emit('data', 'Incorrect Usage: flag provided but not defined: -no-autoupdate SECRET_EXIT_TOKEN\n');
  // exit/close 都触发，幂等守卫不该写两份错误或排两次重试
  children[0].emit('exit', 1);
  children[0].emit('close', 1);
  const st = runner.status();
  assert.match(st.error, /退出码 1/, '非零退出要有明确原因');
  assert.match(st.error, /flag provided but not defined/, '退出原因要带 stderr 原文');
  assert.ok(st.error.includes('[redacted]'));
  assert.ok(!JSON.stringify(st).includes('SECRET_EXIT_TOKEN'));
  runner.dispose();
});

test('runner：只有 Registered tunnel connection 才报对外地址，地址来自域名不是 banner', async () => {
  let address = '';
  const children = [];
  const spawns = [];
  const runner = createNamedRunner({
    tokenOf: () => 'tok', hostnameOf: () => 't.example.com', portOf: () => 51887,
    ensureBin: async () => ({ path: '/bin/cloudflared', version: null, source: 'cache' }),
    spawnImpl: (bin) => { spawns.push(bin); const c = fakeChild(); children.push(c); return c; },
    onAddress: (url) => { address = url; },
  });
  await runner.start();
  await new Promise(r => setImmediate(r));
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0], '/bin/cloudflared');
  assert.ok(spawns[0].length > 0);
  // 假 banner 是 quick tunnel 那种随机域名——命名隧道不该从它取地址
  children[0].stdout.emit('data', 'https://random.trycloudflare.com\n');
  assert.equal(address, '');
  children[0].stdout.emit('data', 'Registered tunnel connection connIndex=0\n');
  assert.equal(address, 'https://t.example.com');
  runner.dispose();
});

test('runner：多连接按 connIndex 聚合，单条 Connection terminated 不撤地址', async () => {
  let address = '';
  const gone = [];
  const children = [];
  const runner = createNamedRunner({
    tokenOf: () => 'tok', hostnameOf: () => 't.example.com', portOf: () => 51887,
    ensureBin: async () => ({ path: '/bin/cloudflared' }),
    spawnImpl: () => { const c = fakeChild(); children.push(c); return c; },
    onAddress: (url) => { address = url; },
    onAddressGone: (url) => { gone.push(url); },
  });
  await runner.start();
  await new Promise(r => setImmediate(r));
  children[0].stdout.emit('data', [
    'Registered tunnel connection connIndex=0',
    'Registered tunnel connection connIndex=1',
    'Registered tunnel connection connIndex=2',
    'Registered tunnel connection connIndex=3',
    '',
  ].join('\n'));
  assert.equal(address, 'https://t.example.com', '第一条连接注册就发布地址');
  assert.equal(runner.status().running, true);

  children[0].stdout.emit('data', 'Connection terminated connIndex=1\n');
  const st = runner.status();
  assert.equal(st.running, true, '还有 0/2/3 三条健康连接，不能显示断开');
  assert.equal(st.url, 'https://t.example.com', '地址不能撤回');
  assert.deepEqual(gone, [], '单条断开不能触发地址撤回');
  runner.dispose();
});

test('runner：只有全部 connIndex 都 terminated 才撤地址', async () => {
  let address = '';
  const gone = [];
  const children = [];
  const runner = createNamedRunner({
    tokenOf: () => 'tok', hostnameOf: () => 't.example.com', portOf: () => 51887,
    ensureBin: async () => ({ path: '/bin/cloudflared' }),
    spawnImpl: () => { const c = fakeChild(); children.push(c); return c; },
    onAddress: (url) => { address = url; },
    onAddressGone: (url) => { gone.push(url); },
  });
  await runner.start();
  await new Promise(r => setImmediate(r));
  children[0].stdout.emit('data', [
    'Registered tunnel connection connIndex=0',
    'Registered tunnel connection connIndex=1',
    '',
  ].join('\n'));
  children[0].stdout.emit('data', 'Connection terminated connIndex=0\n');
  assert.deepEqual(gone, [], '还剩一条连接时不动地址');
  children[0].stdout.emit('data', 'Connection terminated connIndex=1\n');
  assert.deepEqual(gone, ['https://t.example.com'], '最后一条断开才撤回地址');
  assert.equal(address, 'https://t.example.com');
  const st = runner.status();
  assert.equal(st.running, false);
  assert.equal(st.url, '');
  runner.dispose();
});

test('runner：没有 connIndex 的老日志退回整体断开，不会永久卡在已连上', async () => {
  const gone = [];
  const children = [];
  const runner = createNamedRunner({
    tokenOf: () => 'tok', hostnameOf: () => 't.example.com', portOf: () => 51887,
    ensureBin: async () => ({ path: '/bin/cloudflared' }),
    spawnImpl: () => { const c = fakeChild(); children.push(c); return c; },
    onAddress: () => {},
    onAddressGone: (url) => { gone.push(url); },
  });
  await runner.start();
  await new Promise(r => setImmediate(r));
  children[0].stdout.emit('data', 'Registered tunnel connection\n');
  assert.equal(runner.status().running, true);
  children[0].stdout.emit('data', 'Connection terminated\n');
  assert.deepEqual(gone, ['https://t.example.com'], '老格式断开行仍要撤地址');
  assert.equal(runner.status().running, false);

  // 老格式注册后收到带 index 的断开行：没有在册连接可删，也必须整体断开。
  children[0].stdout.emit('data', 'Registered tunnel connection\n');
  children[0].stdout.emit('data', 'Connection terminated connIndex=0\n');
  assert.deepEqual(gone, ['https://t.example.com', 'https://t.example.com'], '不能因为拿不到注册 index 就卡住');
  runner.dispose();
});

test('runner：Unregistered / Lost connection 是整体断开信号，优先于 connIndex 聚合', async () => {
  for (const line of [
    'Unregistered tunnel connection connIndex=0',
    'Lost connection with the edge',
  ]) {
    const gone = [];
    const children = [];
    const runner = createNamedRunner({
      tokenOf: () => 'tok', hostnameOf: () => 't.example.com', portOf: () => 51887,
      ensureBin: async () => ({ path: '/bin/cloudflared' }),
      spawnImpl: () => { const c = fakeChild(); children.push(c); return c; },
      onAddress: () => {},
      onAddressGone: (url) => { gone.push(url); },
    });
    await runner.start();
    await new Promise(r => setImmediate(r));
    children[0].stdout.emit('data', [
      'Registered tunnel connection connIndex=0',
      'Registered tunnel connection connIndex=1',
      '',
    ].join('\n'));
    children[0].stdout.emit('data', `${line}\n`);
    assert.deepEqual(gone, ['https://t.example.com'], `「${line}」必须按整体断开处理`);
    assert.equal(runner.status().running, false);
    runner.dispose();
  }
});

test('runner：注册成功清掉连接阶段旧 ERR，running 不再挂红字；注册后的 ERR 仍记录', async () => {
  const children = [];
  const runner = createNamedRunner({
    tokenOf: () => 'TOK', hostnameOf: () => 't.example.com', portOf: () => 51887,
    ensureBin: async () => ({ path: '/bin/cloudflared' }),
    spawnImpl: () => { const c = fakeChild(); children.push(c); return c; },
  });
  await runner.start();
  await new Promise(r => setImmediate(r));
  // 连接阶段先来一条 ERR（QUIC 重试之类），此时面板挂着红字
  children[0].stderr.emit('data', 'ERR Failed to dial a quic connection error="timeout"\n');
  assert.match(runner.status().error, /quic/, '连接阶段 ERR 要让 error 非空');
  // 注册成功：running=true、url 有值、旧红字必须清掉
  children[0].stdout.emit('data', 'Registered tunnel connection connIndex=0\n');
  const st = runner.status();
  assert.equal(st.running, true, '注册成功必须 running=true');
  assert.equal(st.error, '', '注册成功后不能残留连接阶段的旧 ERR 红字');
  assert.equal(st.url, 'https://t.example.com', '地址来自配置的域名');
  // 运行期真出错仍要记录，别把错误语义一并清没了
  children[0].stderr.emit('data', 'ERR Failed to proxy request: dial tcp connection reset by peer\n');
  assert.match(runner.status().error, /Failed to proxy request/, '注册后的运行期 ERR 仍要进 error');
  runner.dispose();
});

test('runner：进程退出按新退避签名只排一次重启，exit/close 幂等不双开进程', async () => {
  // 捕获注入的定时器，验证退避首档与「只排一次」；不用真实 setTimeout。
  const timers = [];
  let seq = 1;
  const setTimerImpl = (fn, ms) => { const t = { id: seq++, fn, ms, cleared: false }; timers.push(t); return t; };
  const clearTimerImpl = (t) => { if (t) t.cleared = true; };
  const spawns = [];
  const children = [];
  const runner = createNamedRunner({
    tokenOf: () => 'tok', hostnameOf: () => 't.example.com', portOf: () => 51887,
    ensureBin: async () => ({ path: '/bin/cloudflared', version: null, source: 'cache' }),
    spawnImpl: (bin, args) => {
      spawns.push({ bin, args });
      const c = fakeChild();
      children.push(c);
      return c;
    },
    setTimerImpl,
    clearTimerImpl,
    connectTimerImpl: setTimerImpl,
    clearConnectTimerImpl: clearTimerImpl,
  });
  await runner.start();
  await new Promise(r => setImmediate(r));
  assert.equal(spawns.length, 1);

  // 进程退出：exit 与 close 都触发，旧签名在这里同步抛错、直接把宿主带崩。
  assert.doesNotThrow(() => {
    children[0].emit('exit');
    children[0].emit('close');
  });
  const pending = timers.filter(t => !t.cleared);
  assert.equal(pending.length, 1); // 幂等守卫：两个事件只排一个重试 timer（连接 timer 已被清理）
  assert.equal(pending[0].ms, 1000); // 退避首档 1000ms，证明走的是新签名

  // 触发那一个重试 timer：只新起一个进程，幂等守卫没有重复 spawn。
  pending[0].fn();
  await new Promise(r => setImmediate(r));
  assert.equal(spawns.length, 2);
  runner.dispose();
});

test('runner：QUIC 失败只在连接超时回落一次 --protocol http2，且 flag 必须在 run 之前', async () => {
  const timers = [];
  let seq = 1;
  const setTimerImpl = (fn, ms) => { const t = { id: seq++, fn, ms, cleared: false }; timers.push(t); return t; };
  const clearTimerImpl = (t) => { if (t) t.cleared = true; };
  let fireConnect = null;
  const spawns = [];
  const children = [];
  const runner = createNamedRunner({
    tokenOf: () => 'TOK', hostnameOf: () => 't.example.com', portOf: () => 51887,
    ensureBin: async () => ({ path: '/bin/cloudflared' }),
    spawnImpl: (bin, args) => { spawns.push({ bin, args }); const c = fakeChild(); children.push(c); return c; },
    setTimerImpl, clearTimerImpl,
    connectTimerImpl: (fn) => { fireConnect = fn; return 'connect'; },
    clearConnectTimerImpl: () => { fireConnect = null; },
  });
  await runner.start();
  await new Promise(r => setImmediate(r));
  assert.equal(spawns[0].args.includes('--protocol'), false, '首选仍是默认 QUIC');

  children[0].stderr.emit('data', 'ERR Failed to dial a quic connection error="timeout"\n');
  fireConnect();
  const pending = timers.filter(t => !t.cleared);
  assert.equal(pending.length, 1, 'QUIC 失败只排一次回落重启');
  pending[0].fn();
  pending[0].cleared = true; // 这条已被手动触发，后续只数新排的
  await new Promise(r => setImmediate(r));
  assert.equal(spawns.length, 2, '退避到点起了带 http2 的新进程');
  const runAt = spawns[1].args.indexOf('run');
  assert.ok(spawns[1].args.slice(0, runAt).includes('--protocol'));
  assert.ok(spawns[1].args.slice(0, runAt).includes('http2'), '回落 flag 必须在 run 子命令之前');

  // 回落之后再失败：不再换一次协议（别把 http2 也切掉来回折腾）；但连接超时这一发仍要
  // 收掉进程、按退避重试 —— 否则进程一直挂着、重试永远排不上（见下一条用例）。
  children[1].stderr.emit('data', 'ERR Failed to dial a quic connection error="timeout"\n');
  fireConnect();
  const afterSecondTimeout = timers.filter(t => !t.cleared);
  assert.equal(afterSecondTimeout.length, 1, '连接超时要排一次重试，不是干等');
  assert.equal(afterSecondTimeout[0].ms, 2000, '重试沿用当前退避档，不回落成 1 秒热循环');
  assert.equal(spawns.length, 2);
  runner.dispose();
});

test('runner：连接超时没注册要收掉子进程并按退避重试，面板重连真的重来', async () => {
  // 未注册的进程既没连上、也不会自己退出：不收掉它，退避重试永远排不上，而面板看到
  // running=false 会给一个「重新连接」，点下去又被 start() 的「已经在跑」挡住 —— 点了没反应。
  const timers = [];
  const setTimerImpl = (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; };
  const clearTimerImpl = (t) => { if (t) t.cleared = true; };
  const spawned = [];
  const runner = createNamedRunner({
    tokenOf: () => 'TOK', hostnameOf: () => 't.example.com', portOf: () => 51887,
    ensureBin: async () => ({ path: '/bin/cloudflared' }),
    spawnImpl: () => {
      const c = fakeChild();
      c.killed = false;
      c.kill = () => { c.killed = true; return true; };
      spawned.push(c);
      return c;
    },
    setTimerImpl, clearTimerImpl, connectTimerImpl: setTimerImpl, clearConnectTimerImpl: clearTimerImpl,
  });
  await runner.start();
  await new Promise(r => setImmediate(r));
  assert.equal(spawned.length, 1);
  assert.equal(runner.status().running, false);

  // 连接超时到点：收进程 + 排一次退避重试，状态不再画「正在启动」。
  const connectTimer = timers.find(t => !t.cleared && t.ms === 40_000);
  assert.ok(connectTimer, '排了连接超时');
  connectTimer.cleared = true;
  connectTimer.fn();
  assert.equal(spawned[0].killed, true, '未注册的子进程必须收掉，不能挂着空等');
  const retry = timers.filter(t => !t.cleared);
  assert.equal(retry.length, 1, '收掉之后要排一次重试');
  assert.equal(retry[0].ms, 1000, '退避第一档');
  const st = runner.status();
  assert.equal(st.pid, null, '进程已经收掉了');
  assert.equal(st.starting, false, '超时之后不能还画「正在启动」');
  assert.equal(st.retrying, true, '要如实报「正在重试」');
  assert.match(st.error, /还没连上/, '面板要看到连接超时的原因');

  // 到点真的重拉一条新进程，它也会重新计连接超时。
  retry[0].cleared = true;
  retry[0].fn();
  await new Promise(r => setImmediate(r));
  assert.equal(spawned.length, 2, '退避到点要真的再起一条');
  assert.equal(spawned[1].killed, false);

  // 面板「重新连接」：进程在、但一直没注册时也必须真的重来一次。
  await runner.start();
  await new Promise(r => setImmediate(r));
  assert.equal(spawned[1].killed, true, '没注册的旧进程要被收掉');
  assert.equal(spawned.length, 3, '点重连要拉起新一代，不能空响');
  spawned[2].stdout.emit('data', 'Registered tunnel connection connIndex=0\n');
  assert.equal(runner.status().running, true);
  runner.dispose();
});

test('runner：非零退出的原因区分 429 与 QUIC/7844，口径与快隧道一致', async () => {
  for (const [line, want, unwanted] of [
    ['ERR Too many requests, status 429', /频率限制/, /7844/],
    ['ERR Failed to dial a quic connection error="timeout"', /7844|代理/, /频率限制/],
  ]) {
    const children = [];
    const runner = createNamedRunner({
      tokenOf: () => 'TOK', hostnameOf: () => 't.example.com', portOf: () => 51887,
      ensureBin: async () => ({ path: '/bin/cloudflared' }),
      spawnImpl: () => { const c = fakeChild(); children.push(c); return c; },
    });
    await runner.start();
    await new Promise(r => setImmediate(r));
    children[0].stderr.emit('data', `${line}\n`);
    children[0].emit('exit', 1);
    const message = runner.status().error;
    assert.match(message, /退出码 1/);
    assert.match(message, want, `末行「${line}」要有对应的人话提示`);
    assert.doesNotMatch(message, unwanted, `末行「${line}」不能串到另一类提示`);
    runner.dispose();
  }
});

test('runner：换端口 reconfigure 必须真的重建进程，面板「重新连接」也不能空响', async () => {
  const timers = [];
  const setTimerImpl = (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; };
  const clearTimerImpl = (t) => { if (t) t.cleared = true; };
  const spawned = [];
  const children = [];
  const gone = [];
  let token = 'TOK-1';
  const runner = createNamedRunner({
    tokenOf: () => token, hostnameOf: () => 't.example.com', portOf: () => 51887,
    ensureBin: async () => ({ path: '/bin/cloudflared' }),
    spawnImpl: (bin, args) => {
      const c = fakeChild();
      children.push(c);
      c.args = args;
      c.killed = false;
      c.kill = () => { c.killed = true; return true; };
      spawned.push(c);
      return c;
    },
    onAddressGone: (url) => { gone.push(url); },
    setTimerImpl, clearTimerImpl, connectTimerImpl: setTimerImpl, clearConnectTimerImpl: clearTimerImpl,
  });
  await runner.start();
  await new Promise(r => setImmediate(r));
  children[0].stdout.emit('data', 'Registered tunnel connection connIndex=0\n');
  assert.equal(runner.status().running, true);

  // 远端 ingress 换成新端口、token 也换了：reconfigure 要杀掉旧进程并按新 token 起新一代。
  token = 'TOK-2';
  await runner.reconfigure();
  await new Promise(r => setImmediate(r));
  assert.equal(children[0].killed, true, '旧进程必须被收掉');
  assert.equal(spawned.length, 2, 'reconfigure 必须真的重建进程，不能是空转');
  assert.ok(spawned[1].args.includes('TOK-2'), '新一代要现读 token');
  assert.deepEqual(gone, ['https://t.example.com'], '旧注册作废，地址先撤');
  const st = runner.status();
  assert.equal(st.running, false, '新一代还没注册，running 必须是假');
  assert.equal(st.url, '', '没注册就不许再报那个域名');
  assert.ok(st.pid, '新一代进程已经在跑、正在等注册，不是干等用户再点一次');
  assert.equal(st.enabled, true, 'desired 不许被 reconfigure 弄丢');

  // 上一代被杀之后不该把它当成「意外退出」排退避；新一代只重新计连接超时。
  const afterReconfigure = timers.filter(t => !t.cleared);
  assert.equal(afterReconfigure.length, 1);
  assert.equal(afterReconfigure[0].ms, 40_000, '换配置不是崩溃，排的是连接超时不是退避重试');
  spawned[1].stdout.emit('data', 'Registered tunnel connection connIndex=0\n');
  assert.equal(runner.status().running, true);

  // 面板「重新连接」在 desired 真、进程不在时空响同样是 bug：先造出那个空档再点。
  spawned[1].emit('exit', null, 'SIGTERM');
  const pending = timers.filter(t => !t.cleared);
  assert.equal(pending.length, 1, '进程被杀要排一次重试');
  runner.stop(); // 断开再连的老路仍要能恢复
  await runner.start();
  await new Promise(r => setImmediate(r));
  assert.equal(spawned.length, 3, '断开再连仍会拉起新一代');
  runner.dispose();
});

test('runner：退避序号只在显式 start 归零，连续退出要走到 2/4/8 秒', async () => {
  const timers = [];
  const setTimerImpl = (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; };
  const clearTimerImpl = (t) => { if (t) t.cleared = true; };
  const spawned = [];
  const runner = createNamedRunner({
    tokenOf: () => 'bad-token', hostnameOf: () => 't.example.com', portOf: () => 51887,
    ensureBin: async () => ({ path: '/bin/cloudflared' }),
    spawnImpl: () => { const c = fakeChild(); spawned.push(c); return c; },
    setTimerImpl, clearTimerImpl, connectTimerImpl: setTimerImpl, clearConnectTimerImpl: clearTimerImpl,
  });
  await runner.start();
  await new Promise(r => setImmediate(r));
  const waits = [];
  for (let i = 0; i < 4; i += 1) {
    spawned[spawned.length - 1].emit('exit', 1);
    const pending = timers.filter(t => !t.cleared);
    assert.equal(pending.length, 1, `第 ${i + 1} 次退出只排一个重试`);
    waits.push(pending[0].ms);
    pending[0].cleared = true;
    pending[0].fn();
    await new Promise(r => setImmediate(r));
  }
  assert.deepEqual(waits, [1000, 2000, 4000, 8000], '自动重试不许把退避序号清零，否则永远是 1 秒');
  assert.equal(runner.status().retrying, true, '等待下一档时状态要报「正在重试」');
  // 显式 start（从没开 → 开）才给一次新的退避机会。
  runner.stop();
  await runner.start();
  await new Promise(r => setImmediate(r));
  spawned[spawned.length - 1].emit('exit', 1);
  const after = timers.filter(t => !t.cleared);
  assert.equal(after.length, 1);
  assert.equal(after[0].ms, 1000, '显式重新连接后回到第一档');
  runner.dispose();
});

// ── wiring：状态对外只有标识、configure 两种模式都接线 ────────────────────────
test('wiring：状态对外只报 hostname/id/url，不含任何 token', () => {
  const root = tempDir();
  const state = {};
  const updates = [];
  const settings = { update: async (patch) => { updates.push(patch); Object.assign(state, patch); return patch; } };
  const mounted = [];
  const named = mountNamedCloudflare({
    mount: (key) => mounted.push(key),
    warn: () => {},
    state,
    settings,
    portOf: () => 51887,
    ctx: {},
    name: 'test',
    root,
  });
  // 用 provision 直接落一份凭据（configure 会真起进程，这里只验证 status 的对外投影）
  provision.writeMeta({ mode: 'token', hostname: 't.example.com', url: 'https://t.example.com', localPort: 51887, tunnelId: 'tid' }, root);
  provision.writeCredentials({ tunnelToken: 'secret' }, root);
  const st = named.status();
  assert.equal(st.hostname, 't.example.com');
  assert.equal(st.configured, true);
  assert.equal(JSON.stringify(st).includes('secret'), false);
  named.stop();
  fs.rmSync(root, { recursive: true });
});

test('wiring：configure 落盘凭据后必须调 start 拉起进程，不能只 reconfigure', async () => {
  const root = tempDir();
  const state = {};
  const settings = { update: async (patch) => { Object.assign(state, patch); return patch; } };
  let capturedRunner;
  const named = mountNamedCloudflare({
    mount: (key, runnerOf) => { capturedRunner = runnerOf(); },
    warn: () => {},
    state,
    settings,
    portOf: () => 51887,
    ctx: {},
    name: 'test',
    root,
  });
  // configure 经 runner 起进程；把 start/reconfigure 换成假体只记调用，避免真起进程/联网。
  const calls = [];
  capturedRunner.start = () => { calls.push('start'); return Promise.resolve(capturedRunner.status()); };
  capturedRunner.reconfigure = () => { calls.push('reconfigure'); return Promise.resolve(capturedRunner.status()); };
  await named.configure({ mode: 'token', tunnelToken: 'tok', hostname: 't.example.com', localPort: 51887 });
  // 凭据确实落盘，证明走的是完整 configure 路径。
  assert.equal(provision.readMeta(root).hostname, 't.example.com');
  // stop() 已把 desired 清掉：只有 start() 会重新置 desired 并 spawn，reconfigure() 是空转。
  assert.deepEqual(calls, ['start']);
  fs.rmSync(root, { recursive: true });
});

test('wiring：重载时先撤掉上次留下的命名隧道地址，正在跑的不误清', async () => {
  const root = tempDir();
  const state = { cloudflareNamedUrl: 'https://old.example.com' };
  const updates = [];
  const settings = { update: async (patch) => { updates.push(patch); Object.assign(state, patch); return patch; } };
  mountNamedCloudflare({
    mount: () => {},
    warn: () => {},
    state,
    settings,
    portOf: () => 51887,
    ctx: {},
    name: 'test',
    root,
  });
  assert.deepEqual(updates, [{ cloudflareNamedUrl: '' }], '没连上时先把死链撤掉');
  fs.rmSync(root, { recursive: true });
});

test('wiring：换代 dispose 后旧 runner 不重拉进程，也不清本代地址', async () => {
  const root = tempDir();
  provision.writeMeta({ mode: 'token', hostname: 't.example.com', url: 'https://t.example.com', localPort: 51887, tunnelId: 'tid' }, root);
  provision.writeCredentials({ tunnelToken: 'TOKEN' }, root);
  const state = {};
  const updates = [];
  const settings = { update: async (patch) => { updates.push(patch); Object.assign(state, patch); return patch; } };
  const timers = [];
  const children = [];
  const setTimerImpl = (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; };
  const clearTimerImpl = (t) => { if (t) t.cleared = true; };
  const runnerOptions = {
    ensureBin: async () => ({ path: '/bin/cloudflared' }),
    spawnImpl: () => {
      const child = fakeChild();
      child.killed = false;
      child.kill = () => { child.killed = true; return true; };
      children.push(child);
      return child;
    },
    setTimerImpl, clearTimerImpl, connectTimerImpl: setTimerImpl, clearConnectTimerImpl: clearTimerImpl,
  };
  const effects = [];
  const ctx = { effect: (fn, label) => { const dispose = fn(); effects.push({ label, dispose }); return dispose; } };
  let oldRunner;
  const old = mountNamedCloudflare({
    mount: (key, fn) => { const value = fn(); if (key === 'cloudflareNamed') oldRunner = value; },
    warn: () => {}, state, settings, portOf: () => 51887, ctx, name: 'old', root, runnerOptions,
  });
  await old.start();
  await new Promise(r => setImmediate(r));
  children[0].stdout.emit('data', 'Registered tunnel connection connIndex=0\n');
  assert.equal(state.cloudflareNamedUrl, 'https://t.example.com');

  // 新代挂载撤掉继承的死链，再由本代写入地址；旧代 effect 在换代收尾才释放。
  mountNamedCloudflare({
    mount: () => {}, warn: () => {}, state, settings, portOf: () => 51887, ctx: {}, name: 'new', root, runnerOptions,
  });
  await settings.update({ cloudflareNamedUrl: 'https://t.example.com' });
  const beforeDispose = updates.length;
  assert.equal(state.cloudflareNamedUrl, 'https://t.example.com');

  for (const { dispose } of effects.slice().reverse()) dispose();
  children[0].emit('exit', 1);
  for (const t of timers.filter(t => !t.cleared)) t.fn();
  await new Promise(r => setImmediate(r));

  assert.equal(children[0].killed, true, '旧进程必须被收掉');
  assert.equal(children.length, 1, '旧 runner 不许按退避再拉 cloudflared');
  assert.deepEqual(timers.filter(t => !t.cleared), [], '旧退避定时器必须清掉');
  assert.deepEqual(updates.slice(beforeDispose), [], '旧 runner 不许撤本代地址');
  assert.equal(state.cloudflareNamedUrl, 'https://t.example.com');
  assert.equal(oldRunner.status().running, false);
  fs.rmSync(root, { recursive: true });
});


// 2026-12-27：反馈 8121:23927 —— 已注册后手机断开 SSE 产生的单条请求流取消 ERR，不能一直挂在 error 上；连接级 ERR 照旧记录。
test('runner：已注册后单条请求流取消的 ERR 不进 error，连接级 ERR 仍记录', async () => {
  const children = [];
  const runner = createNamedRunner({
    tokenOf: () => 'TOK', hostnameOf: () => 't.example.com', portOf: () => 51887,
    ensureBin: async () => ({ path: '/bin/cloudflared' }),
    spawnImpl: () => { const c = fakeChild(); children.push(c); return c; },
  });
  await runner.start();
  await new Promise(r => setImmediate(r));
  children[0].stdout.emit('data', 'Registered tunnel connection connIndex=0\n');
  assert.equal(runner.status().error, '');
  children[0].stderr.emit('data', 'ERR Request failed error="stream 7 canceled by remote with error code 0" connIndex=0 dest=https://t.example.com/api/mobile/v1/events/stream\n');
  const st = runner.status();
  assert.equal(st.error, '', '单条请求流取消不能挂成隧道错误');
  assert.equal(st.running, true, '隧道仍可用，不能因这条日志断开');
  assert.equal(st.url, 'https://t.example.com');
  // 连接级 / 代理失败这类真 ERR 不能一起被吞掉
  children[0].stderr.emit('data', 'ERR Failed to proxy request: dial tcp connection reset by peer\n');
  assert.match(runner.status().error, /Failed to proxy request/, '注册后真错误仍要进 error');
  runner.dispose();
});
