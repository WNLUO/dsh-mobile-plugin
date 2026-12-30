// 本次改动：钉住异步 spawn 失败的人话提示不被随后的 close 覆盖，退出码只追加；普通退出码仍按原样。
// 本次改动：钉住 frpc 启动即退且无输出时只换一次同目录备用名，不重新下载、不无限复制。
// 2026-11-30：需求变为不接外部组件老形状，老 INI / 下划线字段改断言为拒绝并提示换格式。
// FRP 真实端口等待与运行跟随、JSON 配置、有限重试及主动停止取消回归。
// 2026-12-04：反馈 #72 —— 钉住域名型代理上报地址转 https 域名，且 TCP 线路不受影响。
// 2026-12-07：新增 EFTYPE spawn 错误必须说成人话的断言。
// 2026-12-18：反馈 4999 —— 钉住只对齐第一条代理，手加的第二条起 localPort 原样保留。
// 2026-12-18：反馈 4962 —— 钉住晚连通后的慢速补发现；反馈 4955/4957 —— 权限/找不到两档要点名杀软并给排除项动作。
// 2026-12-18：多代理配置下按代理名 / local_addr 认领插件自己那条，别把用户手加的其它服务报成 FRP 线路。
// 2026-12-20：反馈 5647 —— 钉住 close 收到被杀特征码时 status.error 带安全软件加信任/排除项提示，普通退出码不带。
// 2026-12-20：反馈 5794/5795 —— 钉住启动前接管残留 frpc：有 pid 记录先结束再启动，占着端口又无可结束进程时拒绝启动且不落重试。
// 2026-12-25：钉住管理接口自有代理的代理级 status/error（start error / port unavailable）透传到页面写回报错。
// 2026-12-31：UNKNOWN 分支追加智能应用控制（SAC）人话说明，并做删分支变异证明。
// 2026-12-31：SAC 说明限定 win32 或明确 SAC 文本，去掉「加杀软信任名单」自相矛盾；补平台门槛变异证明。
'use strict';

// 2026-11-19：补一条断言——启动同步抛 UNKNOWN 时要翻译成能照着排查的提示，而不是原始 errno。

/**
 * frpc 运行器：本地端口对齐、起停、状态、失败与自动重启判定。
 *
 * 注入假 spawn / 假 ensure，不真起进程、不联网。要钉的是「配置里的 localPort 被改成实际端口」
 * 与「起停状态如实反映」，不是去验 frpc 本身。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const { createFrpcRunner: createRunner, alignLocalPort, withAdminPort, ownProxyOf, pickRemote } = require('../lib/frpc/runner.cjs');
const { alternateBinaryPath } = require('../lib/frpc/provision.cjs');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'frpc-runner-'));
}

function fakeChild() {
  const handlers = {};
  const stream = () => {
    const streamHandlers = {};
    return {
      setEncoding() {},
      on(event, cb) { streamHandlers[event] = cb; },
      emit(event, ...args) { if (streamHandlers[event]) streamHandlers[event](...args); },
    };
  };
  return {
    pid: 4242,
    stdout: stream(),
    stderr: stream(),
    kill() { return true; },
    on(event, cb) { handlers[event] = cb; },
    emit(event, ...args) { if (handlers[event]) handlers[event](...args); },
  };
}

// 测试默认不联网：探管理口一律按「端口空着」处理；要管理接口的用例如常注入 fetchImpl。
function createFrpcRunner(options = {}) {
  return createRunner({
    fetchImpl: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1'); },
    ...options,
  });
}

/**
 * 假管理接口：探端口那一次按连接被拒处理（管理口空着），发现地址照常回。
 * 探端口和发现读同一个地址，靠 runner 传的 probe 标记区分，和真实情况一致。
 */
function adminFetch(respond) {
  return async (...args) => {
    if (args[1] && args[1].probe) throw new Error('connect ECONNREFUSED 127.0.0.1');
    return respond(...args);
  };
}

const CONFIG = ['serverAddr = "1.2.3.4"', 'serverPort = 8000', '[[proxies]]', 'type = "tcp"', 'localIP = "127.0.0.1"', 'localPort = 18787'].join('\n');

const TWO_PROXY_TOML = [
  'serverAddr = "1.2.3.4"', 'serverPort = 8000',
  '[[proxies]]', 'name = "dsh"', 'type = "tcp"', 'localIP = "127.0.0.1"', 'localPort = 18787', 'remotePort = 6000',
  '', '[[proxies]]', 'name = "nas"', 'type = "tcp"', 'localIP = "127.0.0.1"', 'localPort = 5000', 'remotePort = 6001',
].join('\n');

const TWO_PROXY_JSON = JSON.stringify({
  serverAddr: '1.2.3.4', serverPort: 8000,
  proxies: [
    { name: 'dsh', type: 'tcp', localIP: '127.0.0.1', localPort: 18787, remotePort: 6000 },
    { name: 'nas', type: 'tcp', localIP: '127.0.0.1', localPort: 5000, remotePort: 6001 },
  ],
}, null, 2);

function runnerFactory(mutate = (source) => source, platform = process.platform) {
  const file = require.resolve('../lib/frpc/runner.cjs');
  const module = { exports: {} };
  vm.runInNewContext(mutate(fs.readFileSync(file, 'utf8')), {
    module, exports: module.exports, require: createRequire(file),
    process: platform === process.platform ? process
      : Object.defineProperty(Object.create(process), 'platform', { value: platform }),
    Buffer, performance,
    setTimeout, clearTimeout, AbortController,
  });
  return module.exports.createFrpcRunner;
}

async function portFollowContract(create = createFrpcRunner) {
  let port = 0;
  const children = [];
  let kills = 0, writes = 0;
  const runner = create({ root: tempDir(), portOf: () => port,
    fsImpl: { ...fs, writeFileSync(...args) { writes += 1; return fs.writeFileSync(...args); } },
    ensure: async () => ({ ok: true, path: '/fake/frpc' }),
    fetchImpl: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1'); },
    spawnImpl: () => { const child = fakeChild(); child.kill = () => { kills += 1; }; children.push(child); return child; },
  });
  const file = runner.saveConfig(CONFIG);
  try {
    await runner.start();
    assert.equal(children.length, 0, '没有真实监听端口时不能按旧配置启动');
    assert.equal(runner.status().waitingForPort, true);
    port = 23456;
    await Promise.all([runner.syncLocalPort(), runner.syncLocalPort()]);
    assert.equal(children.length, 1);
    assert.match(fs.readFileSync(file, 'utf8'), /localPort = 23456/);
    assert.equal(runner.status().localPort, 23456);
    const stableWrites = writes;
    for (let poll = 0; poll < 6; poll += 1) await runner.syncLocalPort();
    assert.equal(children.length, 1, '相同端口不重复启动');
    assert.equal(writes, stableWrites, '健康轮询重复同步不重写配置');
    port = 0;
    await runner.syncLocalPort();
    assert.equal(kills, 0, '监听重配期间的暂空不拆现有穿透');
    port = 34567;
    await Promise.all([runner.syncLocalPort(), runner.syncLocalPort()]);
    assert.equal(children.length, 2);
    assert.equal(kills, 1);
    assert.match(fs.readFileSync(file, 'utf8'), /localPort = 34567/);
    children[0].emit('close', 0, null);
    assert.equal(runner.status().running, true, '旧进程迟到退出不污染新代');
    await runner.stop();
    port = 45678;
    await runner.syncLocalPort();
    assert.equal(children.length, 2, '主动停止后监听更新不能重新启动');
    assert.equal(runner.status().waitingForPort, false);
  } finally { await runner.clear(); }
}

test('等到真实端口再启动，运行中换号只重建一次，主动停止不复活', () => portFollowContract());

test('变异：跳过端口等待或忽略运行端口变化时，恢复契约必须失败', async () => {
  await assert.rejects(portFollowContract(runnerFactory((source) => source.replaceAll("if (waitingForPort) { error = ''; return; }", ''))), assert.AssertionError);
  await assert.rejects(portFollowContract(runnerFactory((source) => source.replace('if (port === requestedLocalPort && !waitingForPort) return status();', 'if (child) return status();'))), assert.AssertionError);
});

test('获取二进制期间端口变化或停止，只能启动最新仍有效的入口', async () => {
  let port = 18787;
  const releases = [], launched = [];
  const runner = createFrpcRunner({ root: tempDir(), portOf: () => port,
    ensure: () => new Promise((resolve) => releases.push(resolve)),
    spawnImpl: (_binary, args) => { launched.push(fs.readFileSync(args[1], 'utf8')); return fakeChild(); },
  });
  runner.saveConfig(CONFIG);
  const first = runner.start();
  port = 23456;
  const changed = runner.syncLocalPort();
  releases[0]({ ok: true, path: '/fake/frpc' });
  await first;
  assert.equal(launched.length, 0, '迟到的旧启动不能占用入口');
  releases[1]({ ok: true, path: '/fake/frpc' });
  await changed;
  assert.equal(launched.length, 1);
  assert.match(launched[0], /localPort = 23456/);
  await runner.clear();
});

test('需求变为不接外部组件老形状：下划线老字段拒绝并提示换成新格式', () => {
  const out = alignLocalPort(CONFIG, 49906);
  assert.match(out, /localPort = 49906/);
  assert.match(out, /localIP = "127\.0\.0\.1"/);
  assert.match(out, /serverPort = 8000/, 'serverPort 不该被改');
  assert.throws(() => alignLocalPort('local_port = 22', 6000), /老格式|新格式/);
  assert.throws(() => alignLocalPort(JSON.stringify({ proxies: [{ local_port: 22 }] }), 6000), /老格式|新格式/);
});

test('手加第二条代理时只对齐第一条（TOML），第二条 localPort 原样保留', () => {
  const out = alignLocalPort(TWO_PROXY_TOML, 49906);
  assert.equal(out.match(/localPort = 49906/g).length, 1, '只有第一条被对齐');
  assert.match(out, /localPort = 5000/, '第二条代理的 localPort 不该被插件改掉');
  assert.match(out, /remotePort = 6001/);
});

test('手加第二条代理时只对齐第一条（JSON），第二条 localPort 与字段原样保留', () => {
  const out = JSON.parse(alignLocalPort(TWO_PROXY_JSON, 49906));
  assert.equal(out.proxies[0].localPort, 49906);
  assert.deepEqual(out.proxies[1], { name: 'nas', type: 'tcp', localIP: '127.0.0.1', localPort: 5000, remotePort: 6001 });
  assert.throws(() => alignLocalPort(JSON.stringify({ proxies: [{ localPort: 1 }, { local_port: 2 }] }), 6000), /老格式|新格式/, '非首条的旧字段校验照旧');
});

test('多代理配置：管理接口按代理名认领插件自己那条，不把别人的服务写成 FRP 线路', () => {
  const own = ownProxyOf(alignLocalPort(TWO_PROXY_TOML, 49906));
  assert.deepEqual(own, { name: 'dsh', localPort: 49906 }, '自己那条的身份 = 配置里第一条代理');
  // 别的服务在另一个类型组里排前面：按名字认领，别按 payload 顺序取第一条。
  assert.equal(pickRemote({
    http: [{ name: 'nas', local_addr: '127.0.0.1:5000', remote_addr: 'nas.example.com:1111' }],
    tcp: [{ name: 'dsh', local_addr: '127.0.0.1:49906', remote_addr: '103.40.14.14:51543' }],
  }, own), '103.40.14.14:51543', 'http 组里的域名型代理不是这条线路');
  // 同一个类型组里别人排前面也一样。
  assert.equal(pickRemote({
    tcp: [
      { name: 'nas', local_addr: '127.0.0.1:5000', remote_addr: '103.40.14.14:6001' },
      { name: 'dsh', local_addr: '127.0.0.1:49906', remote_addr: '103.40.14.14:51543' },
    ],
  }, own), '103.40.14.14:51543', '同类型组里也要按身份认领');
  // 服务端不报名字时按落点端口认：那是 frps 报的 local_addr，正好是本机端口。
  const byPort = ownProxyOf(alignLocalPort(TWO_PROXY_TOML, 49906));
  byPort.name = '';
  assert.equal(pickRemote({
    tcp: [
      { local_addr: '127.0.0.1:5000', remote_addr: '103.40.14.14:6001' },
      { local_addr: '127.0.0.1:49906', remote_addr: '103.40.14.14:51543' },
    ],
  }, byPort), '103.40.14.14:51543');
  // 认不出来的两条：宁可不报，也不能把别人的地址写成这条线路。
  assert.equal(pickRemote({
    tcp: [
      { name: 'nas', local_addr: '127.0.0.1:5000', remote_addr: '103.40.14.14:6001' },
      { name: 'web', local_addr: '127.0.0.1:8080', remote_addr: '103.40.14.14:6002' },
    ],
  }, own), '');
  // JSON 多代理走同一条判据。
  assert.deepEqual(ownProxyOf(alignLocalPort(TWO_PROXY_JSON, 49906)), { name: 'dsh', localPort: 49906 });
});

test('读管理接口：多代理配置下写回状态的也是插件自己那条', async () => {
  const admin = adminFetch(async () => ({
    ok: true,
    json: async () => ({
      http: [{ name: 'nas', local_addr: '127.0.0.1:5000', remote_addr: 'nas.example.com:1111', status: 'start error', error: 'port unavailable' }],
      tcp: [{ name: 'dsh', local_addr: '127.0.0.1:49906', remote_addr: '103.40.14.14:51543', status: 'running' }],
    }),
  }));
  const runner = createFrpcRunner({
    root: tempDir(), portOf: () => 49906,
    ensure: async () => ({ ok: true, path: '/x' }),
    spawnImpl: () => fakeChild(),
    fetchImpl: admin,
  });
  runner.saveConfig(TWO_PROXY_TOML);
  const published = [];
  runner.setAddressListener(async (addr) => { published.push(addr); });
  await runner.start();
  const addr = await runner.discoverRemoteAddress(2000);
  assert.equal(addr, '103.40.14.14:51543', '报给手机/配对码的必须是插件自己那条');
  assert.equal(runner.status().remoteAddress, '103.40.14.14:51543');
  assert.equal(runner.status().error, '', '别人代理的代理级错误不能算到这条线路上');
  assert.deepEqual(published, ['103.40.14.14:51543'], '写回状态层的也只能是自己那条');
  await runner.clear();
});

test('自有代理报 start error / port unavailable：透传进 status().error，页面报错带出原因不再落「没有给出原因」', async () => {
  const payload = {
    tcp: [
      { name: 'dsh', local_addr: '127.0.0.1:49906', remote_addr: '', status: 'start error', error: 'port unavailable' },
    ],
  };
  const admin = adminFetch(async () => ({ ok: true, json: async () => payload }));
  const runner = createFrpcRunner({
    root: tempDir(), portOf: () => 49906,
    ensure: async () => ({ ok: true, path: '/x' }),
    spawnImpl: () => fakeChild(),
    fetchImpl: admin,
  });
  runner.saveConfig(TWO_PROXY_TOML);
  await runner.start();
  const addr = await runner.discoverRemoteAddress(2000);
  const frp = runner.status();

  assert.equal(addr, '', '自有代理起不来时不能把别人的地址写成这条线路');
  assert.equal(frp.running, true, 'frpc 进程仍在跑');
  assert.match(frp.error, /start error/, '带出代理级 status');
  assert.match(frp.error, /port unavailable/, '带出代理级 error 原文');

  const { waitFrpLinked } = await import('../lib/agent/setup-deploy-server.js');
  await assert.rejects(
    waitFrpLinked('127.0.0.1', 58782, '192.0.2.10', {
      attempts: 2,
      interval: 1,
      pause: async () => {},
      fetchImpl: async (url) => {
        if (String(url).includes('/api/relay/status')) return { ok: true, json: async () => ({ frp }) };
        throw new Error('health timeout');
      },
    }),
    (error) => {
      assert.match(error.message, /port unavailable/, '页面报错要带出代理级原因');
      assert.match(error.message, /附注（原始状态）/, '原始状态附注仍在');
      assert.doesNotMatch(error.message, /没有给出原因/, '不能再落「没有给出原因」');
      return true;
    },
  );
  await runner.clear();
});

test('源码契约：只对齐第一条代理，TOML 只替换第一处', () => {
  const source = fs.readFileSync(require.resolve('../lib/frpc/runner.cjs'), 'utf8');
  assert.equal((source.match(/localPort = value/g) || []).length, 1, 'JSON 分支只给第一条赋 localPort');
  assert.match(source, /config\.proxies\[0\]/);
  const toml = /\/\^\([^\n]*localPort[^\n]*\/([a-z]*),/.exec(source);
  assert.ok(toml, 'TOML localPort 替换正则还在');
  assert.equal(toml[1], 'im', 'TOML 替换不带 g，只改第一处');
});

test('保存配置时把 localPort 对齐到当前实际端口，并记启用', () => {
  const root = tempDir();
  const runner = createFrpcRunner({ root, portOf: () => 49906 });
  runner.saveConfig(CONFIG);
  const saved = fs.readFileSync(path.join(root, 'frpc.toml'), 'utf8');
  assert.match(saved, /localPort = 49906/, '写盘时就要把 localPort 改成实际端口');
  assert.equal(runner.shouldAutoStart(), true);
});

test('start 起进程、status 报运行中；进程退出后报已退出', async () => {
  const root = tempDir();
  const child = fakeChild();
  const runner = createFrpcRunner({
    root,
    portOf: () => 49906,
    ensure: async () => ({ ok: true, path: '/fake/frpc' }),
    spawnImpl: () => child,
  });
  runner.saveConfig(CONFIG);
  const started = await runner.start();
  assert.equal(started.running, true);
  assert.equal(started.pid, 4242);
  child.emit('close', 1, null);
  const after = runner.status();
  assert.equal(after.running, false);
  assert.match(after.error, /退出/);
});

/** 进程起来后由 close 报一个退出码，返回 status.error；create 可注入变异版 runner。 */
async function closeExitError(code, create = createFrpcRunner) {
  const child = fakeChild();
  const runner = create({
    root: tempDir(),
    portOf: () => 49906,
    ensure: async () => ({ ok: true, path: 'C:\\Users\\x\\.dsh\\frpc\\frpc.exe' }),
    fetchImpl: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1'); },
    spawnImpl: () => child,
  });
  runner.saveConfig(CONFIG);
  await runner.start();
  try {
    child.emit('close', code, null);
    return runner.status().error;
  } finally { await runner.clear(); }
}

test('反馈 5647：被安全软件杀掉的退出码补可读提示，普通退出码不带', async () => {
  // 火绒反复隔离 frpc.exe 报 0x40010004；同族访问违规 0xC0000005。number / 十进制串 / 0x 串都要认。
  const killed = [1073807364, 0x40010004, '1073807364', '0x40010004', 3221225477, 0xC0000005, '3221225477', '0xC0000005'];
  for (const code of killed) {
    const error = await closeExitError(code);
    assert.match(error, /安全软件/, `${code}：要点名可能被安全软件拦截/隔离`);
    assert.match(error, /信任|排除/, `${code}：要给出加信任/排除项的动作`);
    assert.match(error, /frpc 已退出/, `${code}：原退出文案要保留，不能整段替换`);
  }
  for (const code of [0, 1, 101, -1]) {
    const error = await closeExitError(code);
    assert.doesNotMatch(error, /安全软件|信任|排除/, `${code}：普通退出码不该带安全软件提示`);
  }
});

test('变异：去掉被杀特征码映射后，close 提示断言必须红', async () => {
  const broken = runnerFactory((source) => {
    const needle = 'const SECURITY_KILL_EXIT_CODES = new Set([0x40010004, 0xC0000005]);';
    assert.ok(source.includes(needle), '变异点必须命中当前实现');
    return source.replace(needle, 'const SECURITY_KILL_EXIT_CODES = new Set([]);');
  });
  await assert.rejects((async () => {
    for (const code of [1073807364, 3221225477]) {
      const error = await closeExitError(code, broken);
      assert.match(error, /安全软件|信任|排除/, `${code}：去掉映射后不该再带提示`);
    }
  })(), (err) => err instanceof assert.AssertionError);
});

/** 进程起来后先报异步 spawn 失败（如 EACCES），再收到 close；返回最终 status.error。 */
async function asyncSpawnFailureError(create = createFrpcRunner) {
  const child = fakeChild();
  const runner = create({
    root: tempDir(),
    portOf: () => 49906,
    ensure: async () => ({ ok: true, path: 'C:\\Users\\x\\.dsh\\frpc\\frpc.exe' }),
    spawnImpl: () => child,
  });
  runner.saveConfig(CONFIG);
  await runner.start();
  try {
    const err = new Error('spawn EACCES');
    err.code = 'EACCES';
    child.emit('error', err);
    child.stderr.emit('data', 'CreateProcess failed: Access is denied\n');
    child.emit('close', 1, null);
    return runner.status().error;
  } finally { await runner.clear(); }
}

async function asyncSpawnFailureContract(create = createFrpcRunner) {
  const error = await asyncSpawnFailureError(create);
  assert.match(error, /杀软|安全软件/, '要点名可能被安全软件拦下');
  assert.match(error, /信任|排除/, '要给出加信任/排除项的动作');
  assert.match(error, /管理员/, '要说明加排除项需要管理员权限');
  assert.match(error, /code=1/, '退出码要附在提示之后');
}

test('异步 spawn 失败：close 不能把加信任/排除项提示盖成一行退出码', async () => {
  await asyncSpawnFailureContract();
});

test('普通退出码沿用原退出文案，不带安全软件提示', async () => {
  const error = await closeExitError(1);
  assert.match(error, /^frpc 已退出（code=1）/, '普通退出码保持原有文案');
  assert.doesNotMatch(error, /安全软件|信任|排除/, '普通退出码不该带安全软件提示');
});

test('变异：close 直接覆盖异步 spawn 失败提示时，断言必须红', async () => {
  const broken = runnerFactory((source) => {
    const needle = '      if (spawnFailure) {';
    assert.ok(source.includes(needle), '变异点必须命中当前实现');
    return source.replace(needle, '      if (false) {');
  });
  await assert.rejects(asyncSpawnFailureContract(broken), (err) => err instanceof assert.AssertionError);
});

/**
 * 缓存里的 frpc 一启动就退、两路都没有输出：应复制成同目录备用名再试一次，
 * 仍失败时把退出码、两路输出与两条路径写进状态，并按原退避继续；全程不重新下载。
 */
async function healContract(create = createFrpcRunner) {
  const root = tempDir();
  const cacheDir = path.join(root, 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const bin = path.join(cacheDir, 'frpc');
  fs.writeFileSync(bin, 'FRPC-BYTES');
  const alt = alternateBinaryPath(bin);
  const clock = retryClock();
  const spawns = [];
  const logs = [];
  let ensures = 0;
  const runner = create({ root: tempDir(), portOf: () => 18787, ...clock,
    log: (...args) => logs.push(args.join(' ')),
    ensure: async () => { ensures += 1; return { ok: true, path: bin, source: 'cache' }; },
    fetchImpl: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1'); },
    spawnImpl: (binPath) => { const child = fakeChild(); spawns.push({ path: binPath, child }); return child; },
  });
  runner.saveConfig(CONFIG);
  await runner.start();
  assert.equal(spawns.length, 1, '正常缓存命中只起原路径');
  assert.equal(spawns[0].path, bin);
  assert.equal(fs.existsSync(alt), false, '没失败就不该生成备用名');
  // 启动即退：frpc 既没写 stdout 也没写 stderr，code=-1（反馈 5752）。
  spawns[0].child.emit('close', -1, null);
  assert.equal(spawns.length, 2, '启动即退要换备用路径重试一次');
  assert.equal(spawns[1].path, alt);
  assert.equal(fs.readFileSync(alt, 'utf8'), 'FRPC-BYTES', '备用名必须是同一份已落盘字节');
  assert.equal(ensures, 1, '自愈只复制，不重新下载');
  assert.equal(runner.status().running, true);
  // 备用名也失败：不再复制、不再起第三个进程，状态与日志写清两条路径。
  spawns[1].child.emit('close', -1, null);
  assert.equal(spawns.length, 2, '备用名也失败时不许无限复制');
  const st = runner.status();
  assert.equal(st.running, false);
  assert.equal(st.exitCode, -1);
  assert.match(st.error, /code=-1/);
  assert.ok(st.error.includes(bin) && st.error.includes(alt), '状态要写清两条路径');
  assert.equal(st.alternateBinaryPath, alt);
  assert.ok(logs.some((line) => line.includes(bin) && line.includes(alt)), '换路径与最终失败要留日志');
  assert.equal([...clock.timers.values()][0].ms, 1000, '按原退避继续');
  await clock.tick();
  assert.equal(spawns.length, 3, '退避到点照旧走原路径');
  spawns[2].child.emit('close', -1, null);
  assert.equal(spawns.length, 3, '同一失败只换一次，不再复制第二份');
  assert.equal(fs.existsSync(alternateBinaryPath(alt)), false, '不允许叠出 frpc-alt-alt');
  await runner.clear();
  assert.deepEqual(fs.readdirSync(cacheDir).sort(), ['frpc', 'frpc-alt'], '缓存目录只多一个固定备用名');
}

test('反馈 5752：缓存 frpc 启动即退且无输出，换同目录备用名重试一次，失败如实报两条路径', async () => {
  await healContract();
});

test('frpc 自己说了原因或正常退出：不当作按映像名拦截，不换路径', async () => {
  for (const [label, fire] of [
    ['stdout 有原因', (child) => { child.stdout.emit('data', 'token in login does not match\n'); child.emit('close', 1, null); }],
    ['stderr 有原因', (child) => { child.stderr.emit('data', 'dial tcp: connection refused\n'); child.emit('close', -1, null); }],
    ['正常退出', (child) => { child.emit('close', 0, null); }],
  ]) {
    const root = tempDir();
    const bin = path.join(root, 'frpc');
    fs.writeFileSync(bin, 'FRPC-BYTES');
    const spawns = [];
    const runner = createFrpcRunner({ root: tempDir(), portOf: () => 18787, log: () => {},
      ensure: async () => ({ ok: true, path: bin }),
      spawnImpl: (binPath) => { const child = fakeChild(); spawns.push({ path: binPath, child }); return child; },
    });
    runner.saveConfig(CONFIG);
    await runner.start();
    fire(spawns[0].child);
    assert.equal(spawns.length, 1, `${label}：不该换备用路径`);
    assert.equal(fs.existsSync(alternateBinaryPath(bin)), false, `${label}：不该复制备用名`);
    await runner.clear();
  }
});

test('变异：去掉启动即退自愈后，换备用名断言必须红', async () => {
  const broken = runnerFactory((source) => source.replace(
    'if (shouldSwapBinary(code, tail, binPath)) {',
    'if (false && shouldSwapBinary(code, tail, binPath)) {',
  ));
  await assert.rejects(healContract(broken), (err) => err instanceof assert.AssertionError);
});

test('变异：去掉「备用名不再换」判据后，无限复制断言必须红', async () => {
  const needle = 'if (!binPath || binPath === alternateBinary) return false;';
  const broken = runnerFactory((source) => {
    assert.ok(source.includes(needle), '变异点必须命中当前实现');
    return source.replace(needle, '');
  });
  await assert.rejects(healContract(broken), (err) => err instanceof assert.AssertionError);
});

test('退出原因取自 stdout：只收 stderr 或太早拼文案都会让这条变红', async () => {
  const root = tempDir();
  const child = fakeChild();
  const runner = createFrpcRunner({
    root,
    portOf: () => 49906,
    ensure: async () => ({ ok: true, path: '/fake/frpc' }),
    spawnImpl: () => child,
  });
  runner.saveConfig(CONFIG);
  await runner.start();
  // 若还监听 exit 并当场拼文案，这一发就会清掉进程、且收不到随后的输出。
  child.emit('exit', 1, null);
  assert.equal(runner.status().running, true, '退出出口已改为 close，exit 不该生效');
  // frpc 的致命原因（这里模拟 token 不匹配）写在 stdout，stderr 是空的。
  child.stdout.emit('data', '2026-11-17 10:00:00 [E] token in login does not match\n');
  child.emit('close', 1, null);
  const after = runner.status();
  assert.equal(after.running, false);
  assert.match(after.error, /token in login does not match/, 'stdout 上的原因必须带进文案');
});

test('stop 关掉进程、清启用标记', async () => {
  const root = tempDir();
  const runner = createFrpcRunner({ root, portOf: () => 49906, ensure: async () => ({ ok: true, path: '/fake/frpc' }), spawnImpl: () => fakeChild() });
  runner.saveConfig(CONFIG);
  await runner.start();
  assert.equal(runner.status().running, true);
  const stopped = await runner.clear();
  assert.equal(stopped.running, false);
  assert.equal(runner.shouldAutoStart(), false);
});

test('拿不到可执行文件：起不来但如实报原因，不抛', async () => {
  const root = tempDir();
  const runner = createFrpcRunner({ root, portOf: () => 49906, ensure: async () => ({ ok: false, message: '下载失败' }), spawnImpl: () => fakeChild() });
  runner.saveConfig(CONFIG);
  const st = await runner.start();
  assert.equal(st.running, false);
  assert.match(st.error, /下载失败/);
});

test('没有配置就启动：报「还没有导入」', async () => {
  const root = tempDir();
  const runner = createFrpcRunner({ root, portOf: () => 49906, ensure: async () => ({ ok: true, path: '/x' }), spawnImpl: () => fakeChild() });
  const st = await runner.start();
  assert.equal(st.running, false);
  assert.match(st.error, /配置/);
});

/** UNKNOWN 的报错文案契约，供真实入口与变异入口共用。 */
async function unknownSpawnContract(create, { sac = true } = {}) {
  const err = new Error('spawn UNKNOWN');
  err.code = 'UNKNOWN';
  const runner = create({
    root: tempDir(),
    portOf: () => 49906,
    ensure: async () => ({ ok: true, path: 'C:\\Users\\x\\.dsh\\frpc\\frpc.exe' }),
    spawnImpl: () => { throw err; },
  });
  runner.saveConfig(CONFIG);
  const st = await runner.start();
  assert.equal(st.running, false);
  assert.match(st.error, /安全软件/, '要点明可能是安全软件拦截');
  assert.match(st.error, /信任名单|放行|匹配/, '要给出接下来能做的动作');
  assert.doesNotMatch(st.error, /^启动 frpc 失败：spawn UNKNOWN$/, '不该只剩原始报错');
  assert.doesNotMatch(st.error, /请把它加入杀毒\/安全软件的信任名单/, '不再一边叫加信任名单、一边说排除无效');
  if (sac) {
    assert.match(st.error, /智能应用控制/, 'Windows / 明确 SAC 文本要补 Windows 智能应用控制说明');
    assert.match(st.error, /Windows 安全中心/, '要点明安全中心里的设置路径');
    assert.match(st.error, /Defender\/杀软排除无效/, '要说清 Defender/杀软排除对 SAC 无效');
  } else {
    assert.doesNotMatch(st.error, /智能应用控制|Windows 安全中心/, '非 Windows 普通 UNKNOWN 不补 Windows SAC 说明');
    assert.doesNotMatch(st.error, /信任名单/, '非 Windows 普通 UNKNOWN 不再叫加杀软信任名单');
  }
}

test('spawn 同步抛 UNKNOWN（win32）：换成能照着排查的话，并补 SAC 说明且不矛盾', async () => {
  await unknownSpawnContract(runnerFactory((source) => source, 'win32'));
});

test('非 Windows 普通 UNKNOWN 不补 SAC，命中明确 SAC 文本仍提示', async () => {
  await unknownSpawnContract(runnerFactory(), { sac: false });
  await unknownSpawnContract(runnerFactory((source) => source, 'linux'), { sac: false });
  const err = Object.assign(new Error('spawn UNKNOWN: Smart App Control blocked this file'), { code: 'UNKNOWN' });
  const runner = createFrpcRunner({
    root: tempDir(), portOf: () => 49906,
    ensure: async () => ({ ok: true, path: '/usr/local/bin/frpc' }),
    spawnImpl: () => { throw err; },
  });
  runner.saveConfig(CONFIG);
  const st = await runner.start();
  assert.equal(st.running, false);
  assert.match(st.error, /智能应用控制|Windows 安全中心/, '明确 SAC 文本跨平台都提示');
});

test('变异：去掉 UNKNOWN 的 SAC 分支或去掉平台门槛时，SAC 断言必须红', async () => {
  const needle = `    const sac = process.platform === 'win32' || SMART_APP_CONTROL_TEXT_RE.test(raw)
      ? \` \${smartAppControlHint}\`
      : '';`;
  const dropped = runnerFactory((source) => {
    const found = source.includes(needle);
    assert.equal(found, true, 'SAC 分支变异点必须命中当前实现（found:true）');
    return source.replace(needle, "    const sac = '';");
  }, 'win32');
  await assert.rejects(unknownSpawnContract(dropped), assert.AssertionError);
  const always = runnerFactory((source) => {
    const found = source.includes(needle);
    assert.equal(found, true, '平台门槛变异点必须命中当前实现（found:true）');
    return source.replace(needle, `    const sac = \` \${smartAppControlHint}\`;`);
  });
  await assert.rejects(unknownSpawnContract(always, { sac: false }), assert.AssertionError);
});

test('spawn EFTYPE：旧系统不支持二进制格式要说成人话，不给原始 errno', async () => {
  const root = tempDir();
  const err = new Error('spawn EFTYPE');
  err.code = 'EFTYPE';
  const runner = createFrpcRunner({
    root,
    portOf: () => 49906,
    ensure: async () => ({ ok: true, path: 'C:\\Users\\x\\.dsh\\frpc\\frpc.exe' }),
    spawnImpl: () => { throw err; },
  });
  runner.saveConfig(CONFIG);
  const st = await runner.start();
  assert.equal(st.running, false);
  assert.match(st.error, /系统版本|架构/, '要点明是系统版本或架构不支持');
  assert.match(st.error, /Win10/, '要给「Win10+ 才能跑」这种能照着判断的例子');
  assert.doesNotMatch(st.error, /^启动 frpc 失败：spawn EFTYPE$/, '不能只剩原始报错');
});

/** 权限被拒 / 找不到文件时，用户实际看到的原因多半是杀软拦下或隔离，必须给出加排除项的动作。 */
async function blockedSpawnContract(create = createFrpcRunner) {
  for (const code of ['EACCES', 'EPERM', 'ENOENT']) {
    const err = new Error(`spawn ${code}`);
    err.code = code;
    const runner = create({
      root: tempDir(),
      portOf: () => 49906,
      ensure: async () => ({ ok: true, path: 'C:\\Users\\x\\.dsh\\frpc\\frpc.exe' }),
      fetchImpl: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1'); },
      spawnImpl: () => { throw err; },
    });
    runner.saveConfig(CONFIG);
    const st = await runner.start();
    try {
      assert.match(st.error, /杀软|Defender/, `${code}：要点名可能被安全软件当风险程序拦下/隔离`);
      assert.match(st.error, /信任|排除/, `${code}：要给出加信任/排除项的动作`);
      assert.match(st.error, /管理员/, `${code}：要说明加排除项需要管理员权限`);
    } finally { await runner.clear(); }
  }
}

test('spawn EACCES/EPERM/ENOENT：说清可能被杀软拦下，并给出加信任/排除项的动作', async () => {
  await blockedSpawnContract();
});

test('变异：权限被拒只说「安全策略拦截」时，新断言必须红', async () => {
  const broken = runnerFactory((source) => {
    const needle = '可能被杀软（如 Windows Defender、腾讯电脑管家、360 安全卫士）判为风险程序拦下，请到安全软件里把该文件加信任 / 排除项（需要管理员权限），再重试。';
    assert.ok(source.includes(needle), '变异点必须命中当前实现');
    return source.replace(needle, '请检查这个文件是否被禁止执行或被安全策略拦截。');
  });
  await assert.rejects(blockedSpawnContract(broken), (err) => err instanceof assert.AssertionError);
});

test('withAdminPort 在 [[proxies]] 前补本机管理接口，已有就不动', () => {
  const out = withAdminPort(CONFIG, 17401);
  assert.match(out, /webServer\.port = 17401/);
  assert.ok(out.indexOf('webServer.port') < out.indexOf('[[proxies]]'), 'webServer 必须在 [[proxies]] 之前当顶层写');
  const existing = withAdminPort('webServer.port = 9000\n[[proxies]]\ntype = "tcp"', 17401);
  assert.match(existing, /9000/, '用户自己配了 webServer 就别覆盖');
});

test('discoverRemoteAddress 从管理接口读出服务端分配的公网地址', async () => {
  const root = tempDir();
  const child = fakeChild();
  const admin = adminFetch(async () => ({ ok: true, json: async () => ({ tcp: [{ name: 'x', status: 'running', remote_addr: '103.40.14.14:51543' }] }) }));
  const runner = createFrpcRunner({ root, portOf: () => 49906, ensure: async () => ({ ok: true, path: '/x' }), spawnImpl: () => child, fetchImpl: admin });
  runner.saveConfig(CONFIG);
  await runner.start();
  const addr = await runner.discoverRemoteAddress(2000);
  assert.equal(addr, '103.40.14.14:51543');
  assert.equal(runner.status().remoteAddress, '103.40.14.14:51543');
});

/** 喂一份假的管理接口回报，返回 runner 最终认下的公网地址。 */
async function addressFrom(payload, create = createFrpcRunner) {
  const admin = adminFetch(async () => ({ ok: true, json: async () => payload }));
  const runner = create({ root: tempDir(), portOf: () => 49906, ensure: async () => ({ ok: true, path: '/x' }),
    spawnImpl: () => fakeChild(),
    fetchImpl: admin });
  runner.saveConfig(CONFIG);
  await runner.start();
  const addr = await runner.discoverRemoteAddress(2000);
  await runner.clear();
  return addr;
}

test('反馈 #72：域名型代理上报的「域名:内部端口」认成 https 域名，TCP 仍原样主机:端口', async () => {
  // 主域名 https://frp.xxx.com、子域名 dsh、内部 http 端口 1111：frp 管理接口报的是
  // dsh.frp.xxx.com:1111，手机真正该拨的是 https://dsh.frp.xxx.com（走 443，外面终结 TLS）。
  assert.equal(await addressFrom({ http: [{ name: 'web', status: 'running', remote_addr: 'dsh.frp.xxx.com:1111' }] }), 'https://dsh.frp.xxx.com');
  assert.equal(await addressFrom({ https: [{ name: 'web', status: 'running', remote_addr: 'dsh.frp.xxx.com:443' }] }), 'https://dsh.frp.xxx.com');
  // customDomains 多个时 frp 用逗号连，取第一个，与面板静态解析同一口径。
  assert.equal(await addressFrom({ http: [{ remote_addr: 'dsh.frp.xxx.com:1111,alt.frp.xxx.com:1111' }] }), 'https://dsh.frp.xxx.com');
  // tcp / udp 组上报的已经是拼好的「主机:端口」，一字不动。
  assert.equal(await addressFrom({ tcp: [{ remote_addr: '103.40.14.14:51543' }] }), '103.40.14.14:51543');
  assert.equal(await addressFrom({ udp: [{ remote_addr: '103.40.14.14:6000' }] }), '103.40.14.14:6000');
});

test('变异：域名地址不转 https（回退成原样上报）时，#72 的断言必须红', async () => {
  const broken = runnerFactory((source) => source.replace(
    "if (type !== 'http' && type !== 'https') return raw;",
    'if (true) return raw;',
  ));
  // 同一条 #72 断言：正常实现下应通过，变异实现下必须失败。
  const assert72 = async (create) => {
    assert.equal(await addressFrom({ http: [{ remote_addr: 'dsh.frp.xxx.com:1111' }] }, create), 'https://dsh.frp.xxx.com');
  };
  await assert72(createFrpcRunner);
  await assert.rejects(assert72(broken), (err) => err instanceof assert.AssertionError);
});

function retryClock() {
  const timers = new Map();
  let id = 0;
  return {
    timers,
    setTimeoutImpl(fn, ms) { timers.set(++id, { fn, ms }); return id; },
    clearTimeoutImpl(key) { timers.delete(key); },
    async tick() {
      const entry = timers.entries().next().value;
      if (!entry) return;
      timers.delete(entry[0]);
      entry[1].fn();
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

/** 宿主异常退出留下的运行记录：和 runner 自己落盘的小文件同一个位置、同一份格式。 */
function writeInstanceRecord(root, pid, adminPort = 17401) {
  fs.writeFileSync(path.join(root, 'frpc.instance.json'), JSON.stringify({ pid, adminPort, startedAt: Date.now() }));
}

/**
 * 反馈 5794/5795 ①：管理口被上一份 frpc 占着，落盘的 pid 还活着 —— 先结束它再启动，
 * 不把旧进程认领成自己的，也不因为「端口被占」落重试。
 */
async function takeoverLiveContract(create = createFrpcRunner) {
  const root = tempDir();
  const clock = retryClock();
  const spawns = [];
  const kills = [];
  const logs = [];
  let occupied = true;
  writeInstanceRecord(root, 9911);
  const runner = create({ root, portOf: () => 18787, ...clock,
    log: (...args) => logs.push(args.join(' ')),
    ensure: async () => ({ ok: true, path: '/fake/frpc' }),
    killImpl: (pid, signal) => { kills.push([pid, signal]); if (signal === 'SIGTERM') occupied = false; },
    fetchImpl: async () => {
      if (occupied) return { ok: true, json: async () => ({}) };
      throw new Error('connect ECONNREFUSED 127.0.0.1');
    },
    spawnImpl: () => { const child = fakeChild(); spawns.push(child); return child; },
  });
  runner.saveConfig(CONFIG);
  const st = await runner.start();
  try {
    assert.equal(spawns.length, 1, '接管旧实例后照常起一份新进程');
    assert.ok(kills.some(([pid, signal]) => pid === 9911 && signal === 'SIGTERM'), '先 SIGTERM 结束落盘的那个 pid');
    assert.equal(kills.filter(([, signal]) => signal !== 0).length, 1, '端口已释放，不该再补 SIGKILL');
    assert.equal(st.running, true);
    assert.equal(st.error, '');
    assert.equal(clock.timers.size, 0, '接管不是失败，不落重试定时器');
    assert.ok(logs.some((line) => /接管旧实例/.test(line)), '日志要写清先结束旧实例');
    const record = JSON.parse(fs.readFileSync(path.join(root, 'frpc.instance.json'), 'utf8'));
    assert.equal(record.pid, 4242, '启动成功后落盘的是新进程');
    assert.equal(record.adminPort, 17401);
  } finally { await runner.clear(); }
  assert.equal(fs.existsSync(path.join(root, 'frpc.instance.json')), false, '主动停止删掉落盘记录');
}

/**
 * ②：管理口被占着，但没有可结束的进程记录（或 pid 已经不在了）—— 不 spawn、不进重试，
 * error 要给出能照做的动作，下一次点启动还能再走一遍这个判断。
 */
async function takeoverBlockedContract(create = createFrpcRunner) {
  for (const withRecord of [false, true]) {
    const root = tempDir();
    if (withRecord) writeInstanceRecord(root, 9912);
    const clock = retryClock();
    const spawns = [];
    const kills = [];
    const runner = create({ root, portOf: () => 18787, ...clock, log: () => {},
      ensure: async () => ({ ok: true, path: '/fake/frpc' }),
      killImpl: (pid, signal) => {
        kills.push([pid, signal]);
        if (signal === 0) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
      },
      fetchImpl: async () => ({ ok: true, json: async () => ({}) }),
      spawnImpl: () => { spawns.push(1); return fakeChild(); },
    });
    runner.saveConfig(CONFIG);
    const st = await runner.start();
    try {
      assert.equal(spawns.length, 0, `${withRecord ? 'pid 已不在' : '没有 pid 记录'}：不能硬起新进程`);
      assert.equal(st.running, false);
      assert.match(st.error, /管理端口 17401/, '要说清是哪个端口被占着');
      assert.match(st.error, /任务管理器|活动监视器/, '要给出到哪结束那个进程');
      assert.match(st.error, /重启/, '要给出重启电脑这条兜底');
      assert.equal(clock.timers.size, 0, '不能落进无限退避重试');
      assert.equal(kills.filter(([, signal]) => signal !== 0).length, 0, '没有可结束的进程时不能乱杀');
    } finally { await runner.clear(); }
  }
}

/** ③：管理口空着时行为与原来完全一致 —— 照常 spawn，不 kill，只多一份可清理的运行记录。 */
async function freeAdminPortContract(create = createFrpcRunner) {
  const root = tempDir();
  const clock = retryClock();
  const spawns = [];
  let kills = 0;
  const runner = create({ root, portOf: () => 18787, ...clock, log: () => {},
    ensure: async () => ({ ok: true, path: '/fake/frpc' }),
    killImpl: () => { kills += 1; },
    fetchImpl: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1'); },
    spawnImpl: () => { const child = fakeChild(); spawns.push(child); return child; },
  });
  runner.saveConfig(CONFIG);
  const st = await runner.start();
  assert.equal(spawns.length, 1);
  assert.equal(kills, 0);
  assert.equal(st.running, true);
  assert.equal(st.error, '');
  assert.equal(clock.timers.size, 0);
  const record = JSON.parse(fs.readFileSync(path.join(root, 'frpc.instance.json'), 'utf8'));
  assert.equal(record.pid, 4242);
  spawns[0].emit('close', 1, null);
  assert.equal(fs.existsSync(path.join(root, 'frpc.instance.json')), false, '进程退出删掉落盘记录');
  await runner.clear();
}

test('反馈 5794/5795：管理口上有 pid 还活着的旧实例，start 先结束它再启动，不落重试', async () => {
  await takeoverLiveContract();
});

test('反馈 5794/5795：管理口被占又没有可结束的 pid 记录，不启动、给人话提示、不进重试', async () => {
  await takeoverBlockedContract();
});

test('反馈 5794/5795：管理口空着时照旧启动，只多一份可清理的运行记录', async () => {
  await freeAdminPortContract();
});

test('变异：去掉启动前接管旧实例，占用管理口的用例必须红', async () => {
  const broken = runnerFactory((source) => {
    const needle = 'if (!(await takeOverStaleInstance(runAdminPort))) return;';
    assert.ok(source.includes(needle), '变异点必须命中当前实现');
    return source.replace(needle, ';');
  });
  await assert.rejects(takeoverLiveContract(broken), (err) => err instanceof assert.AssertionError);
  await assert.rejects(takeoverBlockedContract(broken), (err) => err instanceof assert.AssertionError);
});

test('异常退出按退避重试、封顶后仍继续，主动停用取消待重试且清错误', async () => {
  const clock = retryClock();
  const children = [];
  const runner = createFrpcRunner({ root: tempDir(), portOf: () => 18787, ...clock,
    ensure: async () => ({ ok: true, path: '/fake/frpc' }),
    spawnImpl: () => { const child = fakeChild(); children.push(child); return child; },
  });
  runner.saveConfig(CONFIG);
  await runner.start();
  for (const delay of [1000, 2000, 4000, 8000, 16000]) {
    children.at(-1).emit('close', 1, null);
    assert.equal(runner.status().retrying, true);
    assert.equal([...clock.timers.values()][0].ms, delay);
    await clock.tick();
    assert.equal(runner.status().running, true);
  }
  // 需求变更（2026-11-28）：异常退出不再「退避用尽就永久停」，而是转 60 秒固定档无限重试，
  // 否则一次网络风暴耗光次数后穿透会静默死掉。固定档带 ±20% 抖动。
  children.at(-1).emit('close', 1, null);
  assert.equal(clock.timers.size, 1, '退避用尽后转固定长间隔继续重试，不能永久停');
  const steadyMs = [...clock.timers.values()][0].ms;
  assert.ok(steadyMs >= 48_000 && steadyMs <= 72_000, `固定档应在 60s±20% 内，实际 ${steadyMs}`);
  await clock.tick();
  assert.equal(runner.status().running, true, '固定档到点必须重新拉起');
  children.at(-1).emit('close', 1, null);
  assert.equal(clock.timers.size, 1, '再次异常仍要排下一次重试，不能放弃');
  assert.equal(children.length, 7);
  await runner.clear();
  assert.equal(runner.shouldAutoStart(), false);
  assert.equal(runner.status().error, '');
  assert.equal(runner.status().retrying, false);
});

test('等待重试时 clear/dispose 均取消，clear 后宿主不再自动启动', async () => {
  for (const action of ['clear', 'dispose']) {
    const clock = retryClock();
    const child = fakeChild();
    const runner = createFrpcRunner({ root: tempDir(), portOf: () => 18787, ...clock,
      ensure: async () => ({ ok: true, path: '/fake/frpc' }), spawnImpl: () => child });
    runner.saveConfig(CONFIG);
    await runner.start();
    child.emit('close', 1, null);
    assert.equal(clock.timers.size, 1);
    await runner[action]();
    assert.equal(clock.timers.size, 0);
    assert.equal(runner.status().running, false);
    if (action === 'clear') assert.equal(runner.shouldAutoStart(), false);
  }
});

test('二进制仍在获取时停止，稍后完成也不能重新拉起；并发 start 只起一份', async () => {
  let release;
  let spawns = 0;
  const runner = createFrpcRunner({ root: tempDir(), portOf: () => 18787,
    ensure: () => new Promise((resolve) => { release = resolve; }),
    spawnImpl: () => { spawns += 1; return fakeChild(); },
  });
  runner.saveConfig(CONFIG);
  const first = runner.start();
  const second = runner.start();
  await runner.clear();
  release({ ok: true, path: '/fake/frpc' });
  await Promise.all([first, second]);
  assert.equal(spawns, 0);
  assert.equal(runner.status().running, false);
  assert.equal(runner.status().starting, false);
});

test('INI 不落运行配置和启用标记，JSON 保持格式、端口对齐及管理接口', async () => {
  const root = tempDir();
  const calls = [];
  const runner = createFrpcRunner({ root, portOf: () => 49906,
    ensure: async () => ({ ok: true, path: '/fake/frpc' }),
    spawnImpl: (_bin, args) => { calls.push(args); return fakeChild(); },
  });
  assert.throws(() => runner.saveConfig('[common]\nserver_addr = example.com\n[ssh]\nlocal_port = 22'), /INI.*TOML.*JSON/);
  // 需求变为不接外部组件老形状：只有下划线老字段也按老格式拒绝，提示换新格式。
  assert.throws(() => runner.saveConfig('serverAddr = "example.com"\n[[proxies]]\nlocal_port = 22'), /老格式|TOML|JSON/);
  assert.equal(runner.shouldAutoStart(), false);
  const file = runner.saveConfig(JSON.stringify({ serverAddr: 'example.com', proxies: [{ type: 'tcp', localPort: 22 }] }));
  assert.match(file, /frpc\.json$/);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.proxies[0].localPort, 49906);
  assert.deepEqual(saved.webServer, { addr: '127.0.0.1', port: 17401 });
  await runner.start();
  assert.equal(calls[0][1], file);
  await runner.clear();
});

for (const [kind, config] of [
  ['TOML 点键', 'webServer.port = 9000\n' + CONFIG],
  ['TOML 管理表', 'serverAddr = "example.com"\n[webServer]\naddr = "127.0.0.1"\nport = 9000\n[[proxies]]\nlocalPort = 22'],
  ['JSON', JSON.stringify({ serverAddr: 'example.com', webServer: { addr: '127.0.0.1', port: 9000 }, proxies: [{ localPort: 22 }] })],
]) {
  test(`${kind} 已有管理端口9000用于真实发现，不覆盖用户配置`, async () => {
    const urls = [];
    const admin = adminFetch(async (url) => { urls.push(url); return { ok: true, json: async () => ({ tcp: [{ remote_addr: 'example.com:6000' }] }) }; });
    const runner = createFrpcRunner({ root: tempDir(), portOf: () => 18787, ensure: async () => ({ ok: true, path: '/fake/frpc' }),
      spawnImpl: () => fakeChild(), fetchImpl: admin,
    });
    const file = runner.saveConfig(config);
    await runner.start();
    assert.equal(await runner.discoverRemoteAddress(), 'example.com:6000');
    assert.deepEqual(urls, ['http://127.0.0.1:9000/api/status']);
    assert.match(fs.readFileSync(file, 'utf8'), /9000/);
    await runner.clear();
  });
}

test('每代异常重启重新发现动态地址并同步，停止后迟到的发现不得回写', async () => {
  const clock = retryClock();
  const children = [], published = [], responses = [];
  let address = 'example.com:6000';
  const admin = adminFetch(() => new Promise((resolve) => responses.push(() => resolve({ ok: true, json: async () => ({ tcp: [{ remote_addr: address }] }) }))));
  const runner = createFrpcRunner({ root: tempDir(), portOf: () => 18787, ...clock,
    ensure: async () => ({ ok: true, path: '/fake/frpc' }),
    spawnImpl: () => { const child = fakeChild(); children.push(child); return child; },
    fetchImpl: admin,
    onRemoteAddress: async (value, isCurrent) => { if (isCurrent()) published.push(value); },
  });
  runner.saveConfig(CONFIG);
  await runner.start(); responses.shift()(); await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(published, ['example.com:6000']);
  children[0].emit('close', 1, null);
  address = 'example.com:7000';
  await clock.tick(); responses.shift()(); await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(published, ['example.com:6000', 'example.com:7000']);
  assert.equal(runner.status().remoteAddress, 'example.com:7000');
  children[1].emit('close', 1, null);
  await clock.tick();
  await runner.clear();
  address = 'example.com:8000'; responses.shift()(); await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(published, ['example.com:6000', 'example.com:7000']);
  assert.equal(runner.status().remoteAddress, '');
});

test('frpc 退出与主动停止都撤回写过的公网地址，不只清内存', async () => {
  const children = [], published = [], gone = [], responses = [];
  const admin = adminFetch(() => new Promise((resolve) => responses.push(() => resolve({ ok: true, json: async () => ({ tcp: [{ remote_addr: 'example.com:6000' }] }) }))));
  const runner = createFrpcRunner({
    root: tempDir(), portOf: () => 18787,
    ensure: async () => ({ ok: true, path: '/fake/frpc' }),
    spawnImpl: () => { const child = fakeChild(); children.push(child); return child; },
    fetchImpl: admin,
    onRemoteAddress: (value, isCurrent) => { if (isCurrent()) published.push(value); },
    onAddressGone: (address) => gone.push(address),
  });
  runner.saveConfig(CONFIG);
  await runner.start();
  responses.shift()();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(published, ['example.com:6000']);

  children[0].emit('close', 1, null);
  assert.deepEqual(gone, ['example.com:6000'], '进程退出时通知状态层撤掉死链');

  // 再起一轮：主动 stop 同样只撤这一条，不得凭空清用户手填的其它格。
  responses.push();
  await runner.start();
  responses.shift()();
  await new Promise((resolve) => setImmediate(resolve));
  await runner.stop();
  assert.deepEqual(gone, ['example.com:6000', 'example.com:6000']);
  assert.deepEqual(published, ['example.com:6000', 'example.com:6000']);
});

/** frpc 晚于首次发现窗口才连上：慢速补发现必须自己把地址补回来。 */
async function lateLinkContract(create = createFrpcRunner) {
  const clock = retryClock();
  const published = [];
  let calls = 0;
  const admin = adminFetch(async () => {
    calls += 1;
    // 第一次（启动时那次发现）管理接口还没就绪，之后才报出分配地址。
    if (calls === 1) return { ok: false, json: async () => ({}) };
    return { ok: true, json: async () => ({ tcp: [{ remote_addr: 'example.com:6000' }] }) };
  });
  const runner = create({
    root: tempDir(), portOf: () => 18787, ...clock,
    ensure: async () => ({ ok: true, path: '/fake/frpc' }),
    spawnImpl: () => fakeChild(),
    fetchImpl: admin,
    onRemoteAddress: async (value, isCurrent) => { if (isCurrent()) published.push(value); },
  });
  runner.saveConfig(CONFIG);
  await runner.start();
  try {
    assert.equal(runner.status().remoteAddress, '', '首次发现窗口里还没连上');
    const slow = [...clock.timers.values()].find((entry) => entry.ms === 15000);
    assert.ok(slow, '首次发现没拿到地址时要在 15 秒后补取');
    await clock.tick();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(published, ['example.com:6000'], '晚连通的地址要补上并写回');
    assert.equal(runner.status().remoteAddress, 'example.com:6000');
  } finally { await runner.clear(); }
}

test('frpc 晚连通：15 秒后慢速补发现拿到地址并写回', async () => {
  await lateLinkContract();
});

test('变异：撤掉慢速补发现，晚连通断言必须红', async () => {
  const broken = runnerFactory((source) => {
    assert.ok(source.includes('armSlowRediscover(token);'), '变异点必须命中当前实现');
    return source.replace('armSlowRediscover(token);', ';');
  });
  await assert.rejects(lateLinkContract(broken), (err) => err instanceof assert.AssertionError);
});

test('慢速补发现随进程退出与主动停止撤掉，不在旧代空转', async () => {
  const clock = retryClock();
  const children = [];
  const admin = adminFetch(async () => ({ ok: false, json: async () => ({}) }));
  const runner = createFrpcRunner({
    root: tempDir(), portOf: () => 18787, ...clock,
    ensure: async () => ({ ok: true, path: '/fake/frpc' }),
    spawnImpl: () => { const child = fakeChild(); children.push(child); return child; },
    fetchImpl: admin,
    onRemoteAddress: () => {},
  });
  runner.saveConfig(CONFIG);
  await runner.start();
  assert.ok([...clock.timers.values()].some((entry) => entry.ms === 15000), '启动后先排一拍补发现');
  children[0].emit('close', 0, null);
  assert.equal([...clock.timers.values()].some((entry) => entry.ms === 15000), false, '进程退出要撤掉补发现');
  await runner.stop();
  assert.equal(clock.timers.size, 0, '主动停止不留定时器');
});

test('就地重载后补挂监听：这一次发现落空也排一拍慢速补发现', async () => {
  const clock = retryClock();
  const published = [];
  let calls = 0;
  const admin = adminFetch(async () => {
    calls += 1;
    if (calls === 1) return { ok: false, json: async () => ({}) };
    return { ok: true, json: async () => ({ tcp: [{ remote_addr: 'example.com:7000' }] }) };
  });
  const runner = createFrpcRunner({
    root: tempDir(), portOf: () => 18787, ...clock,
    ensure: async () => ({ ok: true, path: '/fake/frpc' }),
    spawnImpl: () => fakeChild(),
    fetchImpl: admin,
  });
  runner.saveConfig(CONFIG);
  await runner.start();
  assert.equal([...clock.timers.values()].some((entry) => entry.ms === 15000), false, '启动时没监听就不排补发现');
  try {
    runner.setAddressListener(async (value, isCurrent) => { if (isCurrent()) published.push(value); });
    assert.ok([...clock.timers.values()].some((entry) => entry.ms === 15000), '补挂监听后要排补发现');
    await clock.tick();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(published, ['example.com:7000']);
  } finally { await runner.clear(); }
});

// 反馈 3113：慢链路下载二进制时，status 要能看出已下载/总字节。
test('二进制下载进度进入 status', async () => {
  let release;
  let progressSeen = false;
  const ensure = async (opts) => {
    assert.equal(typeof opts.onProgress, 'function', 'runner 必须把进度回调交给 ensure');
    progressSeen = true;
    opts.onProgress({ downloadedBytes: 56, totalBytes: 78 });
    await new Promise((resolve) => { release = resolve; });
    return { ok: true, path: '/fake/frpc' };
  };
  const runner = createFrpcRunner({
    root: tempDir(), portOf: () => 49906, ensure, spawnImpl: () => fakeChild(),
  });
  runner.saveConfig(CONFIG);
  const started = runner.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(progressSeen, true);
  const st = runner.status();
  assert.equal(st.downloadedBytes, 56);
  assert.equal(st.totalBytes, 78);
  release();
  await started;
});

// 2026-12-27：反馈 8091:23841 —— 崩溃/断电会把运行配置整份写成 0x00，启动时要用 .bak 自愈。
test('运行配置被整份写成 NUL 时，从 .bak 恢复并照常启动', async () => {
  const root = tempDir();
  const children = [];
  const runner = createFrpcRunner({
    root, portOf: () => 49906,
    ensure: async () => ({ ok: true, path: '/x' }),
    spawnImpl: () => { const child = fakeChild(); children.push(child); return child; },
  });
  const file = runner.saveConfig(CONFIG);
  const size = fs.statSync(file).size;
  fs.writeFileSync(file, Buffer.alloc(size));
  await runner.start();
  assert.equal(children.length, 1, '损坏的主配置不该拦住启动');
  const restored = fs.readFileSync(file, 'utf8');
  assert.ok(restored.includes('serverAddr'), '恢复后要把干净内容写回主配置');
  assert.equal(restored.includes('\u0000'), false, '写回的配置里不能再有 NUL');
});

test('运行配置被写成 NUL 且没有备份时，给出重提配置的人话而不是原始 TOML 报错', async () => {
  const root = tempDir();
  let spawned = 0;
  const runner = createFrpcRunner({
    root, portOf: () => 49906,
    ensure: async () => ({ ok: true, path: '/x' }),
    spawnImpl: () => { spawned += 1; return fakeChild(); },
  });
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'frpc.toml'), Buffer.alloc(64));
  await runner.start();
  const st = runner.status();
  assert.equal(spawned, 0, '配置坏了不能起进程');
  assert.match(st.error, /运行配置损坏/, '要把「全 NUL」翻成人话');
  assert.match(st.error, /重新提交/, '要给出可照做的下一步');
});
