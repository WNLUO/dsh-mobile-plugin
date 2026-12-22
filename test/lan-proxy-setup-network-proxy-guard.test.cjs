// 2026-12-22：只读白名单收窄为 GET/HEAD，setup-state 的 POST 按本机来源校验（issue #160）。
// 2026-12-19：搭建白名单拆成「页面 / 只读」与「操作」两组——同网其他设备只能看，操作类只认本机来源。
// 2026-12-18：搭建白名单口不能经公网反代匿名调用。
// 反代与源站同机时 socket 对端是回环，单看来源分不出来；沿用控制面那份
// trustedLocalNetworkUi 拒绝转发头 / 公网 Host，直连的本机与同网浏览器不受影响。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

// 必须在 require lan-proxy（连带 credentials-entry）之前指向临时文件，别污染真实凭据库。
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-lan-setup-guard-'));
const credentialsFile = path.join(tmp, 'relay-device-credentials.json');
process.env.DEVICE_CREDENTIALS_FILE = credentialsFile;

const { createLanProxy } = require('../lib/relay/lan-proxy.js');
const { isPrivateLanAddress } = require('../lib/shared/private-address.js');

const INSTANCE = 'setupguard01';
const SECRET = 'setup-guard-secret-0123456789';

/** 假宿主：只记下到过上游的请求，证明「裸转发」有没有发生。 */
function startUpstream() {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, via: req.headers['x-dsh-via'] });
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, path: req.url }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, seen, port: server.address().port }));
  });
}

async function startProxy(upstreamPort, overrides = {}) {
  const proxy = createLanProxy({
    lanPort: 0,
    pairingCode: '135790',
    instanceId: INSTANCE,
    lanSecret: SECRET,
    upstreamPort,
    ...overrides,
  });
  await proxy.start();
  return proxy;
}

/** 一发请求。`headers.host` 可指定反代改写过的 Host，`localAddress` 用来模拟同网来源。 */
function request(port, { path: p, method = 'GET', headers = {}, localAddress, body } = {}) {
  return new Promise((resolve, reject) => {
    const options = { host: '127.0.0.1', port, method, path: p, headers };
    if (localAddress) options.localAddress = localAddress;
    const req = http.request(options, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk });
      res.on('end', () => resolve({ status: res.statusCode, body: text }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/** 本机上可用于模拟同网对端的私网 IPv4；没有就跳过那条用例。 */
function privateSources() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list || []) {
      if ((item.family === 'IPv4' || item.family === 4) && isPrivateLanAddress(item.address)) out.push(item.address);
    }
  }
  return out;
}

test('本机浏览器直连搭建页：照旧免凭据裸转发，不写 via', async () => {
  const upstream = await startUpstream();
  const proxy = await startProxy(upstream.port);
  try {
    const port = proxy.port();
    const res = await request(port, { path: '/setup-network', headers: { host: `127.0.0.1:${port}` } });
    assert.equal(res.status, 200, '本机直连必须照旧打开搭建页');
    assert.equal(upstream.seen.length, 1, '这一发应当到上游');
    assert.equal(upstream.seen[0].via, undefined, '白名单口仍要裸转发，不写 via');
  } finally {
    await proxy.stop();
    await new Promise((resolve) => upstream.server.close(resolve));
  }
});

test('同网浏览器直连搭建页：来源与 Host 都是私网地址时照旧免凭据', async (t) => {
  const sources = privateSources();
  if (sources.length === 0) { t.skip('本机没有私网 IPv4 地址'); return; }
  const upstream = await startUpstream();
  const proxy = await startProxy(upstream.port);
  try {
    const port = proxy.port();
    const source = sources[0];
    const res = await request(port, {
      path: '/api/relay/status',
      localAddress: source,
      headers: { host: `${source}:${port}` },
    });
    assert.equal(res.status, 200, `同网来源 ${source} 必须照旧免凭据`);
    assert.equal(upstream.seen.length, 1, '同网直连这一发应当到上游');
  } finally {
    await proxy.stop();
    await new Promise((resolve) => upstream.server.close(resolve));
  }
});

test('反代特征命中：带转发头的请求不再裸转发，回未出示凭据的 404', async () => {
  const upstream = await startUpstream();
  const proxy = await startProxy(upstream.port);
  try {
    const port = proxy.port();
    for (const [name, value] of [
      ['x-forwarded-for', '203.0.113.7'],
      ['x-forwarded-proto', 'https'],
      ['x-real-ip', '203.0.113.7'],
      ['forwarded', 'for=203.0.113.7'],
      ['true-client-ip', '203.0.113.7'],
      ['cf-connecting-ip', '203.0.113.7'],
      ['x-dsh-via', 'lan'],
    ]) {
      const res = await request(port, {
        path: '/setup-network',
        headers: { host: `127.0.0.1:${port}`, [name]: value },
      });
      assert.equal(res.status, 404, `${name} 命中的反代请求应落回鉴权，而不是被裸转发`);
      assert.equal(res.body, '{"ok":false}');
    }
    assert.equal(upstream.seen.length, 0, '上面任何一发都不该到宿主控制面');
  } finally {
    await proxy.stop();
    await new Promise((resolve) => upstream.server.close(resolve));
  }
});

test('公网 Host 命中：回环来源但 Host 是公网域名时也落回鉴权', async () => {
  const upstream = await startUpstream();
  const proxy = await startProxy(upstream.port);
  try {
    const port = proxy.port();
    const res = await request(port, {
      path: '/setup-network',
      headers: { host: 'dsh.example.com:51887' },
    });
    assert.equal(res.status, 404, '反代保留公网域名 Host 时不能再免凭据');
    assert.equal(upstream.seen.length, 0);
  } finally {
    await proxy.stop();
    await new Promise((resolve) => upstream.server.close(resolve));
  }
});

test('/api/relay/agent/ai-launch：反代转发的匿名 POST 不再消耗 AI', async () => {
  const upstream = await startUpstream();
  const proxy = await startProxy(upstream.port);
  try {
    const port = proxy.port();
    const body = JSON.stringify({ prompt: 'consume tokens' });
    const blocked = await request(port, {
      path: '/api/relay/agent/ai-launch',
      method: 'POST',
      headers: {
        host: `127.0.0.1:${port}`,
        'content-type': 'application/json',
        'x-forwarded-for': '203.0.113.7',
      },
      body,
    });
    assert.equal(blocked.status, 404, '公网匿名调用必须被挡在鉴权之前');
    assert.equal(upstream.seen.length, 0, '不能让这一发到宿主去建会话');

    const direct = await request(port, {
      path: '/api/relay/agent/ai-launch',
      method: 'POST',
      headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json' },
      body,
    });
    assert.equal(direct.status, 200, '本机直连的搭建操作不能被一起挡掉');
    assert.equal(upstream.seen.length, 1);
  } finally {
    await proxy.stop();
    await new Promise((resolve) => upstream.server.close(resolve));
  }
});

test('同网另一台设备：能看页面与只读状态，操作类口落回鉴权', async (t) => {
  const sources = privateSources();
  if (sources.length === 0) { t.skip('本机没有私网 IPv4 地址'); return; }
  const source = sources[0];
  const upstream = await startUpstream();
  // 注入一份空的本机网卡表：来源是私网地址但不在本机名下，就是「同一网段的另一台机器」。
  const proxy = await startProxy(upstream.port, { localNetworkAddresses: [] });
  try {
    const port = proxy.port();
    const host = `${source}:${port}`;
    const readOnly = [
      { path: '/setup-network', method: 'GET' },
      { path: '/api/relay/status', method: 'GET' },
      { path: '/api/relay/agent/setup-state', method: 'GET' },
      { path: '/api/relay/agent/setup-state', method: 'HEAD' },
    ];
    for (const item of readOnly) {
      const res = await request(port, {
        path: item.path, method: item.method, localAddress: source, headers: { host },
      });
      assert.equal(res.status, 200, `${item.method} ${item.path} 对同网设备只读放行`);
    }
    const blocked = [
      { path: '/api/relay/agent/setup-state', method: 'POST', body: JSON.stringify({ step: 99, serverIp: '198.51.100.1', notice: 'tampered' }) },
      { path: '/api/relay/agent/setup-deploy', method: 'POST', body: JSON.stringify({ region: 'cn' }) },
      { path: '/api/relay/agent/setup-frpc', method: 'GET' },
      { path: '/api/relay/agent/aliyun-credential', method: 'POST', body: JSON.stringify({ accessKeyId: 'x' }) },
      { path: '/api/relay/toggle', method: 'POST', body: JSON.stringify({ enabled: true }) },
    ];
    for (const item of blocked) {
      const res = await request(port, {
        path: item.path,
        method: item.method,
        localAddress: source,
        headers: { host, 'content-type': 'application/json' },
        body: item.body,
      });
      assert.equal(res.status, 404, `${item.path} 不能被同网设备免凭据调用`);
      assert.equal(res.body, '{"ok":false}', '未带凭据的结果要与未命中白名单一致');
    }
    assert.equal(upstream.seen.length, readOnly.length, '只有页面与只读状态到了上游');
  } finally {
    await proxy.stop();
    await new Promise((resolve) => upstream.server.close(resolve));
  }
});

test('本机 POST /api/relay/agent/setup-state：回环与本机局域网地址都照常裸转发', async (t) => {
  const sources = privateSources();
  if (sources.length === 0) { t.skip('本机没有私网 IPv4 地址'); return; }
  const upstream = await startUpstream();
  const proxy = await startProxy(upstream.port);
  try {
    const port = proxy.port();
    const source = sources[0];
    const body = JSON.stringify({ step: 9, serverIp: '192.0.2.10', notice: 'local' });
    for (const useLanIp of [false, true]) {
      upstream.seen.length = 0;
      const res = await request(port, {
        path: '/api/relay/agent/setup-state',
        method: 'POST',
        ...(useLanIp ? { localAddress: source } : {}),
        headers: {
          host: useLanIp ? `${source}:${port}` : `127.0.0.1:${port}`,
          'content-type': 'application/json',
        },
        body,
      });
      assert.equal(res.status, 200, '本机来源的状态写入必须照常放行');
      assert.equal(upstream.seen.length, 1);
      assert.equal(upstream.seen[0].method, 'POST');
      assert.equal(upstream.seen[0].via, undefined, '裸转发不带 via，宿主 localOnly 才不会误挡本机写');
    }
  } finally {
    await proxy.stop();
    await new Promise((resolve) => upstream.server.close(resolve));
  }
});

test('本机浏览器用局域网 IP 打开：操作类口照常放行', async (t) => {
  const sources = privateSources();
  if (sources.length === 0) { t.skip('本机没有私网 IPv4 地址'); return; }
  const upstream = await startUpstream();
  const proxy = await startProxy(upstream.port);
  try {
    const port = proxy.port();
    const source = sources[0];
    const res = await request(port, {
      path: '/api/relay/agent/setup-deploy',
      method: 'POST',
      localAddress: source,
      headers: { host: `${source}:${port}`, 'content-type': 'application/json' },
      body: JSON.stringify({ region: 'cn' }),
    });
    assert.equal(res.status, 200, '本机网卡地址发起的操作必须照常放行');
    assert.equal(upstream.seen.length, 1);
    assert.equal(upstream.seen[0].via, undefined, '操作类口同样是裸转发');
  } finally {
    await proxy.stop();
    await new Promise((resolve) => upstream.server.close(resolve));
  }
});

test('操作类口带转发头 / 公网 Host：先被 trustedLocalNetworkUi 挡掉', async () => {
  const upstream = await startUpstream();
  const proxy = await startProxy(upstream.port);
  try {
    const port = proxy.port();
    const forwarded = await request(port, {
      path: '/api/relay/agent/setup-deploy',
      method: 'POST',
      headers: {
        host: `127.0.0.1:${port}`,
        'content-type': 'application/json',
        'x-forwarded-for': '203.0.113.7',
      },
      body: JSON.stringify({ region: 'cn' }),
    });
    assert.equal(forwarded.status, 404, '带转发头不算直连');
    const publicHost = await request(port, {
      path: '/api/relay/agent/setup-deploy',
      method: 'POST',
      headers: { host: 'dsh.example.com:51887', 'content-type': 'application/json' },
      body: JSON.stringify({ region: 'cn' }),
    });
    assert.equal(publicHost.status, 404, '公网 Host 不算直连');
    assert.equal(upstream.seen.length, 0);
  } finally {
    await proxy.stop();
    await new Promise((resolve) => upstream.server.close(resolve));
  }
});

test('守卫写进源码：去掉判据这条用例必须变红', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'relay', 'lan-proxy.js'), 'utf8');
  assert.match(source, /const \{ trustedLocalNetworkUi, isLoopbackAddress \} = require\('\.\.\/http\/routing\.js'\);/);
  assert.match(
    source,
    /SETUP_NETWORK_VIEW_PATHS\.has\(url\.pathname\)\s*&&\s*trustedLocalNetworkUi\(req\)/,
    '页面与只读状态必须同时过直连判据',
  );
  assert.match(
    source,
    /SETUP_NETWORK_VIEW_PATHS\.has\(url\.pathname\)\s*&&\s*trustedLocalNetworkUi\(req\)\s*&&\s*\(req\.method === 'GET' \|\| req\.method === 'HEAD'\)/,
    '只读白名单必须只放行 GET/HEAD，写方法落回操作口判据',
  );
  assert.match(
    source,
    /SETUP_NETWORK_OPERATION_PATHS\.has\(url\.pathname\)\s*&&\s*trustedLocalNetworkUi\(req\)\s*&&\s*isOwnMachineRequest\(req\)/,
    '操作类口必须再加一层本机来源判据，不许只靠直连',
  );
});

test.after(() => {
  try { fs.rmSync(credentialsFile, { force: true }); fs.rmdirSync(tmp); } catch { /* 清理失败不影响结果 */ }
});
