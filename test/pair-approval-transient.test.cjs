// 2026-12-31：补父进程 RPC 本机 Origin 守卫——桌面核心写闸按 Origin 白名单放行，缺它会把配对审批挡成 cross-origin-write-denied。
// 2026-12-20：补父进程 RPC 超时回归——http 超时只 emit 'timeout'，漏监听会让 sealed 配对永久挂住。
// 2026-12-17：中转旧配对帧（pairRequest / pairConfirm）已删，移除钉住该死路径的断言；局域网那条不变。
// 2026-12-08：补「中转代签已收口」与 pairConfirm 帧不含 token 的契约。
// 2026-11-24：配对被拒要分得清「暂时没答上」和「真被策略拒」，别让内部抖动冒充「电脑拒绝新设备」。
'use strict';

/**
 * 守卫：局域网 / 中转配对的「拒绝」必须能分辨来源。
 *
 * 现场：手机在局域网可扫、电脑「允许配对」也开着，同一张有效二维码却时好时坏——扫三四次才成。
 * 根因是旁车问主进程「放不放行」这一发自己挂了（启动 / 重配那几秒、内部超时）时，旧实现把
 * 它 `catch { approved:false }`，于是和「策略真的拒绝」长得一模一样，手机只会看到那句
 * 「码不对 / 电脑拒绝新设备」，看不出是一台电脑自己的抖动。
 *
 * 约定：内部 RPC 失败要**抛出去**（接入层回 5xx 让手机重试），并把真因写进日志；真正的拒绝
 * 与解票失败各有各的日志。这三样任缺一样，守卫就红。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const crypto = require('node:crypto');

// 必须在 require lan-proxy（连带 credentials-entry）之前指向临时文件，别污染真实凭据库。
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-parent-rpc-timeout-'));
process.env.DEVICE_CREDENTIALS_FILE = path.join(tmp, 'relay-device-credentials.json');
const { createLanProxy } = require('../lib/relay/lan-proxy.js');
const e2ee = require('../lib/shared/e2ee.js');

const read = (...parts) => fs.readFileSync(path.join(__dirname, '..', ...parts), 'utf8');
const WORKER = path.join(__dirname, '..', 'lib', 'sidecar-facade-worker.cjs');

/** 从真源码里按花括号配平截出函数声明：测试跟着实现走，不另抄一份会腐坏的副本。 */
function extractFunction(source, name) {
  const syncStart = source.indexOf(`function ${name}(`);
  const asyncStart = source.indexOf(`async function ${name}(`);
  const start = asyncStart >= 0 && (syncStart < 0 || asyncStart < syncStart) ? asyncStart : syncStart;
  assert.ok(start >= 0, `worker 源码里找不到 ${name}`);
  let depth = 0;
  for (let i = start; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`${name} 的花括号没配平`);
}

/**
 * 载入 parentRequest / parentJson 的真源码，只把 http.request 的超时换成可控短值。
 * 生产里的 10s 不动；这里短到能让「超时后永久 pending」在一个用例周期内现形。
 */
function loadParentRpc(parentPort, timeoutMs, { config = {}, mutate = (source) => source } = {}) {
  const source = mutate(fs.readFileSync(WORKER, 'utf8'));
  const body = [
    extractFunction(source, 'parentRequest'),
    extractFunction(source, 'parentJson'),
    'module.exports = { parentRequest, parentJson };',
  ].join('\n');
  const loaded = { exports: {} };
  const realHttp = require('node:http');
  vm.runInNewContext(body, {
    module: loaded,
    exports: loaded.exports,
    parentPort,
    config,
    token: 'test-token',
    http: { request: (options, cb) => realHttp.request({ ...options, timeout: timeoutMs }, cb) },
  });
  return loaded.exports;
}

/** 给可能永久 pending 的 Promise 一个硬截止：老实现不是 reject 而是挂住，用例要转红而不是挂死。 */
async function settleWithin(promise, ms) {
  return Promise.race([
    promise.then(() => 'resolved', () => 'rejected'),
    new Promise((resolve) => setTimeout(() => resolve('pending'), ms)),
  ]);
}

test('主进程只监听 ::1 时，配对 RPC 连接宿主下发的地址', async (t) => {
  const parent = http.createServer((req, res) => {
    res.end(JSON.stringify({ data: { path: req.url, auth: req.headers.authorization } }));
  });
  try {
    await new Promise((resolve, reject) => {
      parent.once('error', reject);
      parent.listen(0, '::1', resolve);
    });
  } catch (error) {
    if (['EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes(error.code)) return t.skip('本机不支持 IPv6 回环');
    throw error;
  }
  t.after(() => parent.close());
  const { parentJson } = loadParentRpc(parent.address().port, 1000, { config: { upstreamHost: '::1' } });
  const result = await parentJson('/api/relay/internal/pairing', {});
  assert.equal(result.path, '/api/relay/internal/pairing');
  assert.equal(result.auth, 'Bearer test-token');
});

const TIMEOUT_LISTENER = "req.on('timeout', () => req.destroy(new Error('parent RPC timeout')))";
/** 变异：抹掉新增的 timeout 监听，用来证明下面那条断言真的钉住这个缺陷。 */
const withoutTimeoutListener = (source) => source.replace(TIMEOUT_LISTENER, '');

test('父进程 accept 却不回包：parentRequest / parentJson 超时必须 reject，不是永久挂', async () => {
  const sockets = new Set();
  const hang = http.createServer((_req, _res) => {
    // 真实现场：父进程收下请求，但永远不发 HTTP 响应。
  });
  hang.on('connection', (socket) => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  await new Promise((resolve) => hang.listen(0, '127.0.0.1', resolve));
  try {
    const { parentRequest, parentJson } = loadParentRpc(hang.address().port, 120);
    assert.equal(
      await settleWithin(parentRequest('/api/relay/internal/approval', { device: {} }), 1500),
      'rejected',
      '超时必须把 Promise 打成 reject，否则 onApprove 的 await 永久挂住、手机收不到任何回包',
    );
    await assert.rejects(
      parentRequest('/api/relay/internal/issue-credential', { device: {}, extra: {} }),
      /parent RPC timeout/,
      'reject 的原因要带超时，日志里才查得到真因',
    );
    assert.equal(
      await settleWithin(parentJson('/api/relay/internal/approval', { device: {} }), 1500),
      'rejected',
      'parentJson 这一层也要 reject（onApprove / issue-credential 的实际入口）',
    );
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => hang.close(resolve));
  }
});

test('变异证明：抹掉 timeout 监听后 parentRequest 会挂住，守卫靠这一点转红', async () => {
  const source = fs.readFileSync(WORKER, 'utf8');
  assert.ok(source.includes(TIMEOUT_LISTENER), '超时监听得在真源码里');
  const mutated = withoutTimeoutListener(source);
  assert.ok(!mutated.includes(TIMEOUT_LISTENER), '变异必须真的抹掉监听');
  const sockets = new Set();
  const hang = http.createServer((_req, _res) => { /* accept 但不回 */ });
  hang.on('connection', (socket) => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  await new Promise((resolve) => hang.listen(0, '127.0.0.1', resolve));
  try {
    const { parentRequest } = loadParentRpc(hang.address().port, 120, { mutate: withoutTimeoutListener });
    assert.equal(
      await settleWithin(parentRequest('/api/relay/internal/approval', { device: {} }), 800),
      'pending',
      '没有 timeout 监听就该永久 pending——这正是旧实现让手机干等的形状',
    );
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => hang.close(resolve));
  }
});

const ORIGIN_LINE = "origin: `http://${originHost}:${parentPort}`";

test('父进程 RPC 带本机 Origin：桌面核心写闸按 Origin 放行（含变异证明）', async () => {
  const source = fs.readFileSync(WORKER, 'utf8');
  assert.ok(source.includes(ORIGIN_LINE), 'parentRequest 必须带本机 Origin');
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.headers.origin);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    await loadParentRpc(port, 1000).parentRequest('/api/relay/internal/approval', { device: {} });
    assert.equal(seen.pop(), `http://127.0.0.1:${port}`, 'Origin 要与父进程端口自洽');
    await loadParentRpc(port, 1000, { mutate: (s) => s.replace(ORIGIN_LINE, '') }).parentRequest('/api/relay/internal/approval', { device: {} });
    assert.equal(seen.pop(), undefined, '抹掉 Origin 后必须现形，证明这条断言钉住了该字段');
    // 宿主只监听 ::1 时 Origin 与回连地址同族，写闸一样认。
    const v6 = http.createServer((req, res) => {
      seen.push(req.headers.origin);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    try {
      await new Promise((resolve, reject) => {
        v6.once('error', reject);
        v6.listen(0, '::1', resolve);
      });
    } catch (error) {
      if (!['EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes(error.code)) throw error;
      return;
    }
    try {
      await loadParentRpc(v6.address().port, 1000, { config: { upstreamHost: '::1' } }).parentRequest('/api/relay/internal/approval', { device: {} });
      assert.equal(seen.pop(), `http://[::1]:${v6.address().port}`, 'IPv6 宿主回连时 Origin 要带方括号且与端口自洽');
    } finally {
      await new Promise((resolve) => v6.close(resolve));
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

const INSTANCE = 'rpc-timeout-instance';
const TICKET = crypto.randomBytes(32).toString('base64url');
const SECRET = 'parent-rpc-timeout-secret';

/** 组一份协议 v2 的加密配对请求（模拟手机扫到带票据的二维码）。 */
function sealedPairBody() {
  const key = e2ee.derivePairKey(Buffer.from(TICKET, 'base64url'), INSTANCE);
  const sealed = e2ee.seal(key, Buffer.from(JSON.stringify({
    deviceKey: crypto.randomBytes(32).toString('base64url'),
    keyId: crypto.randomBytes(8).toString('hex'),
    device: { name: '测试手机', platform: 'ios' },
  }), 'utf8'), e2ee.pairAad(INSTANCE));
  return JSON.stringify({ instanceId: INSTANCE, sealed: sealed.toString('base64') });
}

function post(port, requestPath, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: requestPath, headers: { 'content-type': 'application/json' } }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.setTimeout(timeoutMs, () => req.destroy(Object.assign(new Error('测试请求超时'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    req.end(body);
  });
}

test('onApprove 被超时打断后，局域网配对走本机兜底回包，不让手机永久挂', async (t) => {
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push(req.url);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, fromFallback: true }));
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const proxy = createLanProxy({
    lanPort: 0,
    pairingCode: '123456',
    pairingTicket: TICKET,
    instanceId: INSTANCE,
    lanSecret: SECRET,
    upstreamPort: upstream.address().port,
    onApprove: async () => {
      // 旁车 onApprove 在父进程 RPC 超时后抛出的形状。
      const error = new Error('parent RPC timeout');
      error.code = 'approval-unavailable';
      throw error;
    },
  });
  await proxy.start();
  try {
    const res = await post(proxy.port(), '/__lan_pair', sealedPairBody(), 2000);
    assert.equal(res.status, 200, '兜底必须回包，不是 500 也不是永久挂');
    assert.equal(JSON.parse(res.body).fromFallback, true, '应由本机配对接口兜底回包');
    assert.deepEqual(seen, ['/api/mobile/v1/pair'], '兜底走的是宿主本机配对接口');
  } finally {
    await proxy.stop();
    await new Promise((resolve) => upstream.close(resolve));
  }
});

test('旁车局域网配对：问主进程放不放行失败时抛错（5xx 重试），不冒充「拒绝」', () => {
  const worker = read('lib', 'sidecar-facade-worker.cjs');
  // 旧的「内部失败 = 拒绝」写法必须消失：它正是这句误报的来源。
  assert.doesNotMatch(
    worker,
    /catch \{ return \{ approved: false, token: null \} \}/,
    '内部 RPC 失败不许直接 return approved:false（会冒充策略拒绝）',
  );
  assert.match(worker, /lan pair approval RPC failed/, '内部 RPC 失败要写日志，真因可查');
  assert.match(worker, /approval-unavailable/, '失败要抛成可识别的原因，交给接入层回 5xx');
});

test('局域网代理：解票失败 / 真被策略拒各写各的日志，不再混成一句', () => {
  const proxy = read('lib', 'relay', 'lan-proxy.js');
  assert.match(proxy, /lan pair: sealed open failed/, '解票失败要单独记（票据 / 实例号对不上）');
  assert.match(proxy, /lan pair: approval denied by host policy/, '真被策略拒要单独记');
});

test('宿主 /pair：解票失败与策略拒绝各写各的日志', () => {
  const pairing = read('lib', 'mobile', 'pairing.js');
  assert.match(pairing, /pair: sealed open failed/, '解票失败要单独记');
  assert.match(pairing, /pair: approval denied by policy=/, '真被策略拒要单独记');
});

test('局域网配对校验以主进程为准：旁车现取配对码/票据，不再只信自己缓存那份', () => {
  const worker = read('lib', 'sidecar-facade-worker.cjs');
  const proxy = read('lib', 'relay', 'lan-proxy.js');
  const control = read('lib', 'routes', 'control-plane.js');
  assert.match(control, /path: '\/api\/relay\/internal\/pairing'/, '主进程要提供当前配对码 / 票据 / 实例号的内部通道');
  assert.match(worker, /authoritativePairing:/, '旁车要把「现取权威那份」接进去');
  assert.match(worker, /\/api\/relay\/internal\/pairing/, '旁车向主进程现取当前配对');
  assert.match(proxy, /async function resolvePairing\(/, '局域网配对前要现取主进程那份');
  assert.match(proxy, /ticket: pairing\.ticket \|\| ''/, '解票用权威票据，不用旁车缓存');
  assert.match(proxy, /instanceId: pairing\.instanceId/, '实例号也用权威那份');
  // 需求变为不接老配对：六位码入口已停用，不再按码比对；权威配对以票据派生密钥解开。
  assert.doesNotMatch(proxy, /safeEqual\(code, String\(pairing\.code/, '六位码入口已停用，不再按码比对');
});

test('内部环节失手时兜底转本机配对接口，不让用户吃 500', () => {
  const proxy = read('lib', 'relay', 'lan-proxy.js');
  assert.match(proxy, /function forwardPairToUpstream\(req, res, rawBody\)/, '要有「转本机配对接口」的兜底');
  assert.match(proxy, /path: '\/api\/mobile\/v1\/pair'/, '兜底发到电脑本机那条配对接口');
  assert.match(proxy, /approve error（内部通道没答上，改走本机配对接口兜底）/, '内部审批失手要打日志');
  const at = proxy.indexOf('approve error（内部通道没答上');
  assert.ok(at > 0);
  assert.match(proxy.slice(at, at + 500), /forwardPairToUpstream\(req, res, b\)/, '失手后转本机配对接口兜底，而不是回 500');
});

test('兜底撞上「浏览器访问被禁」时换成可区分结果，不冒充策略拒绝', () => {
  const proxy = read('lib', 'relay', 'lan-proxy.js');
  const at = proxy.indexOf('function forwardPairToUpstream');
  assert.ok(at > 0, '兜底转发还在');
  const body = proxy.slice(at, at + 1800);
  assert.match(body, /Browser access is disabled/, '要认出宿主那句浏览器访问被禁');
  assert.match(body, /code: 'approval-unavailable'/, '换成手机能区分的「暂时没准备好」');
  assert.match(body, /res\.writeHead\(503/, '不再是冒充策略拒绝的 403');
  const mutated = body.replace("code: 'approval-unavailable'", "code: 'rejected'");
  assert.doesNotMatch(mutated, /code: 'approval-unavailable'/, '抹掉可区分原因后这条守卫必须转红');
});

test('中转代签已收口：pairConfirm 不带 token，局域网那条也不再签 HMAC', () => {
  const worker = read('lib', 'sidecar-facade-worker.cjs');
  const tunnel = read('lib', 'relay', 'tunnel.js');
  const proxy = read('lib', 'relay', 'lan-proxy.js');
  // 中转 pairRequest 这条只剩决策 + 审计：不再用 lanSecret 签一年期通行证。
  assert.doesNotMatch(worker, /sendPairConfirm\([\s\S]{0,200}signLanToken/, 'pairConfirm 不许再带签名 token');
  assert.doesNotMatch(tunnel, /approved && token \? \{ token \}/, 'pairConfirm 帧里不再有 token 字段');
  // 局域网那条返回的 token 本来就没人用；凭据走 issueCredential 返回的每设备凭据。
  assert.doesNotMatch(proxy, /\.then\(\(\{ approved, token, platform \}\)/, 'onApprove 不再声明没人用的 token');
  assert.doesNotMatch(proxy, /token: result\.approved \? .*signLanToken/, '局域网配对不再另签 HMAC');
});
