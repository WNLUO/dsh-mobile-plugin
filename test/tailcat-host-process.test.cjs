// 2026-12-29：persistence-timeout 后自动退避重拉助手、结束旧 child，ready 成功后退避归零。
// 2026-12-27：启动配置随行下发契约 §3 反向五项，严校验且私钥绝不进日志/错误/诊断。
// 2026-12-12：换代实例 ID 随启动配置下发并进入状态；关闭收净在途等待。
// 2026-11-30：需求变为不接外部组件老形状，助手事件缺 peerKey 丢弃、密钥不齐抛错。
// 身份重启、空状态与单 peer 收尾的真实 IPC 守卫。
// 2026-12-06：助手被系统安全策略拦下时 spawn 的异步 error 要记进状态并重试，不能卡在「正在启动」。
// 2026-12-07：新增助手 EFTYPE spawn 错误必须说成人话的断言。
// 2026-12-27 需求变更：反向 Tailcat 事件/命令（docs/reverse-tailcat-contract.md §3-4），严校验不放宽。
'use strict';

/**
 * 助手进程这条 IPC 的守卫：只盯「报上来的失败原因会不会被丢掉」这一条。
 *
 * 背景：助手起节点失败时会把底层原因（比如取 DERP 地图时 x509 证书校验失败）当 `error`
 * 事件的 code 报上来，这类串很长。插件早先按「code 超过 64 字当脏数据丢掉」，于是真实原因
 * 被吞、界面永远停在「正在启动」。这条把「长原因必须原样传到 onEvent」钉死。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');

const { createTailcatHost, platformId, binaryName, helperVersionAtLeast, resolveBinary } = require('../lib/tailcat/host-process.cjs');

test('npm 平台包版本低于 1.1.17 时跳过去走 GitHub provision', () => {
  assert.equal(helperVersionAtLeast('1.1.14'), false, '冻结期 npm 平台包 1.1.14 缺反向命令，必须跳过');
  assert.equal(helperVersionAtLeast('1.1.15'), false);
  assert.equal(helperVersionAtLeast('1.1.16'), false);
  assert.equal(helperVersionAtLeast('1.1.17'), true);
  assert.equal(helperVersionAtLeast('1.2.0'), true);
  assert.equal(helperVersionAtLeast(undefined), false);
  assert.equal(helperVersionAtLeast('not-a-version'), false);
});

test('resolveBinary 跳过旧 npm 平台包、命中 1.1.17 平台包', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tailcat-ver-'));
  const home = path.join(root, 'home');
  const pkgDir = path.join(root, 'node_modules', 'dsh-mobile-tailcat-darwin-arm64');
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  const candidate = path.join(pkgDir, 'dsh-tailcat-host');
  fs.writeFileSync(candidate, '#!/bin/sh\n');
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'dsh-mobile-tailcat-darwin-arm64', version: '1.1.14' }));
  const old = resolveBinary({ platformId: 'darwin-arm64', paths: [root], home, offline: true });
  assert.notEqual(old, candidate, '1.1.14 旧平台包必须被跳过');
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'dsh-mobile-tailcat-darwin-arm64', version: '1.1.17' }));
  const fresh = resolveBinary({ platformId: 'darwin-arm64', paths: [root], home, offline: true });
  assert.equal(fs.realpathSync(fresh), fs.realpathSync(candidate), '1.1.17 平台包应被采用');
});

/** 造一个假的助手可执行文件：吐一行给定 JSON、然后假装还在跑。 */
function fakeHelper(jsonLine) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tailcat-hp-'));
  const file = path.join(dir, 'helper.sh');
  fs.writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(jsonLine)}'\nsleep 2\n`);
  fs.chmodSync(file, 0o755);
  return file;
}

test('助手报的失败原因是长串（x509 证书校验）时也要如实抛出来，不能因为超过 64 字被丢掉', async () => {
  const code = 'fetching DERPMap for region -1: Get "https://tailcat.dev/derpmap.json": tls: failed to verify certificate: x509: certificate signed by unknown authority';
  assert.ok(code.length > 64, '前提：这条原因本来就超过 64 字');
  const helper = fakeHelper({ event: 'error', code });
  const events = [];
  const host = createTailcatHost({
    localPort: 12345,
    allowedClients: [`nodekey:${'a'.repeat(64)}`],
    onEvent: (event) => events.push(event),
    resolve: () => helper,
  });
  host.start();
  try {
    for (let i = 0; i < 60 && !events.some((event) => event.event === 'error'); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const err = events.find((event) => event.event === 'error');
    assert.ok(err, '必须收到 error 事件，且不是空的');
    assert.equal(err.code, code, '长错误串要原样传上来（不被 64 字上限吞掉）');
    assert.equal(host.status().ready, false);
  } finally {
    await host.close();
  }
});

/** 起一个假助手，等一类事件出现（最多 3 秒），返回收到的那条。 */
async function firstEvent(jsonLine, kind) {
  const helper = fakeHelper(jsonLine);
  const events = [];
  const host = createTailcatHost({
    localPort: 12345,
    allowedClients: [],
    onEvent: (event) => events.push(event),
    resolve: () => helper,
  });
  host.start();
  try {
    for (let i = 0; i < 60 && !events.some((event) => event.event === kind); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  } finally {
    await host.close();
  }
  return events.find((event) => event.event === kind);
}

test('一台电脑接多台手机之后，事件里的 peerKey 要能穿过来（否则插件分不清是哪台）', async () => {
  // 这一层的白名单是**严格**的：多一个键就整条当脏数据丢掉。多台手机之后助手会在
  // `p2pReady` / `p2pStatus` 里多带一个 `peerKey`（手机公钥），插件据此把状态路由到
  // 对应那台。白名单不认这一格的话，事件在**进程这一层**就被丢了 —— 会话永远收不到，
  // 表现是「手机来会合了、电脑也起来了，面板却一直是空的」。
  const ready = await firstEvent({ event: 'p2pReady', url: 'http://x', candidates: [], peerKey: 'phone-a' }, 'p2pReady');
  assert.ok(ready, '带 peerKey 的 p2pReady 必须穿过来');
  assert.equal(ready.peerKey, 'phone-a');

  const state = await firstEvent({
    event: 'p2pStatus', running: true, url: 'http://x', path: 'direct', active: true, detail: '', candidates: [], peerKey: 'phone-a',
  }, 'p2pStatus');
  assert.ok(state, '带 peerKey 的 p2pStatus 必须穿过来');
  assert.equal(state.peerKey, 'phone-a');
});

test('需求变为不接外部组件老形状：不带 peerKey 的 p2p 事件要丢弃，不再猜落点', async () => {
  // 老助手的事件没有 peerKey，早先退回「最近会合那台 / 匿名槽」。现在缺标识就丢，
  // 插件不会把老助手的状态路由到哪台手机。
  const ready = await firstEvent({ event: 'p2pReady', url: 'http://x', candidates: [] }, 'p2pReady');
  assert.equal(ready, undefined, '缺 peerKey 的 p2pReady 必须丢掉');

  const state = await firstEvent({
    event: 'p2pStatus', running: true, url: 'http://x', path: 'waiting', active: false, detail: '', candidates: [],
  }, 'p2pStatus');
  assert.equal(state, undefined, '缺 peerKey 的 p2pStatus 必须丢掉');

  const stopped = await firstEvent({ event: 'p2pStopped' }, 'p2pStopped');
  assert.equal(stopped, undefined, '缺 peerKey 的 p2pStopped 必须丢掉');
});

test('需求变为不接外部组件老形状：密码学桥缺私钥 / 公钥必须抛错，不写空实现', async () => {
  const host = createTailcatHost({ localPort: 12345, resolve: () => 'helper' });
  assert.throws(() => host.startP2P({ privateKey: `privkey:${'a'.repeat(64)}` }), /公钥或私钥缺失/);
  assert.throws(() => host.startP2P({ peerKey: 'phone-a' }), /公钥或私钥缺失/);
  assert.throws(() => host.stopP2P(), /缺少对端公钥/);
  await host.close();
});

test('给这两个事件开的口子不能变成「什么都收」（别的键照旧算脏数据）', async () => {
  // 放宽成「随便多一个键」的话，这一层用来挡脏数据的作用就没了：stdout 是私有 IPC，
  // 一个多出来的键意味着要么助手的版本与插件对不上、要么有东西在往里写。
  const polluted = await firstEvent({
    event: 'p2pStatus', running: true, url: 'http://x', path: 'direct', active: true, detail: '', candidates: [], peerKey: 'phone-a', extra: 'nope',
  }, 'p2pStatus');
  assert.equal(polluted, undefined, '多出 peerKey 之外的键必须整条丢掉');
});


function processFixture() {
  const proc = new EventEmitter();
  proc.exitCode = null;
  proc.stdout = new PassThrough();
  proc.commands = [];
  proc.stdin = new Writable({ write(chunk, _encoding, done) {
    proc.commands.push(JSON.parse(String(chunk))); done();
  } });
  proc.reply = value => proc.stdout.write(`${JSON.stringify(value)}\n`);
  proc.kill = () => { proc.exitCode = 1; proc.emit('exit', 1); };
  proc.stdin.on('finish', proc.kill);
  return proc;
}

test('助手被系统安全策略拦截：spawn 的异步 error 要记进状态、running 落回假并安排重试', async t => {
  // Windows 智能应用控制 / AppLocker / Defender 拦 CreateProcess：spawn 不抛同步异常，
  // 失败走 libuv 的 error 事件，Node 只发 error/close 不发 exit。早先这里挂的是空处理器，
  // 失败句柄留在 child 上，既不报错也不重拉，面板于是永远停在「正在启动」。
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const children = [];
  const host = createTailcatHost({
    localPort: 12345,
    resolve: () => 'helper',
    onEvent: () => {},
    spawn: () => {
      const proc = processFixture();
      proc.pid = 4242;
      children.push(proc);
      return proc;
    },
  });
  host.start();
  assert.equal(children.length, 1);
  assert.equal(host.status().running, true, '前提：句柄还在且没收到 error 时算运行中');

  children[0].emit('error', Object.assign(new Error('spawn EPERM'), { code: 'EPERM' }));
  const failed = host.status();
  assert.ok(failed.error, 'spawn 失败原因必须进状态，不能停在「正在启动」却没有任何报错');
  assert.match(failed.error, /被系统安全策略拦截/, 'Windows 权限拦截要说成人话');
  assert.equal(failed.running, false, '失败的句柄不能冒充运行中');
  assert.equal(failed.restarts, 1, '失败路径必须安排重试');

  t.mock.timers.tick(1000);
  assert.equal(children.length, 2, '退避到点后要真的重新拉起');
  children[1].exitCode = 1; // 假进程不必走 close 的 3 秒强杀定时器
  await host.close();
});

test('助手 EFTYPE：旧系统不支持二进制格式要说成人话，不给原始 errno', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const children = [];
  const host = createTailcatHost({
    localPort: 12345,
    resolve: () => 'helper',
    onEvent: () => {},
    spawn: () => {
      const proc = processFixture();
      proc.pid = 4242;
      children.push(proc);
      return proc;
    },
  });
  host.start();
  children[0].emit('error', Object.assign(new Error('spawn EFTYPE'), { code: 'EFTYPE' }));
  const failed = host.status();
  assert.match(failed.error, /系统版本|架构/, '要点明是系统版本或架构不支持');
  assert.match(failed.error, /Win10/, '要给「Win10+ 才能跑」这种能照着判断的例子');
  assert.doesNotMatch(failed.error, /^启动助手失败：spawn EFTYPE$/, '不能只剩原始报错');
  assert.equal(failed.running, false);
  children[0].exitCode = 1;
  await host.close();
});

test('重启使用存储当前身份和名单，单peer停止带公钥，老空状态被丢弃', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const children = [];
  const events = [];
  const state = { identity: null, allowed: [] };
  const host = createTailcatHost({ localPort: 19000, state: null, allowedClients: [],
    readState: () => state, resolve: () => 'helper',
    spawn: () => { const proc = processFixture(); children.push(proc); return proc; },
    onEvent: event => { events.push(event); if (event.event === 'persist') host.ack(event.id, true); },
  });
  host.start();
  children[0].reply({ event: 'persist', id: '1', state: 'identity-a', allowedClients: ['old'] });
  state.identity = 'identity-a'; state.allowed = ['new']; host.setAllowed(['new']);
  children[0].kill(); t.mock.timers.tick(1000);
  assert.equal(children.length, 2);
  assert.equal(children[1].commands[0].state, 'identity-a');
  assert.deepEqual(children[1].commands[0].allowedClients, ['new']);
  host.stopP2P('phone-b');
  assert.deepEqual(children[1].commands.at(-1), { command: 'p2pStop', p2pPeerKey: 'phone-b' });
  children[1].reply({ event: 'p2pStopped', peerKey: 'phone-b' });
  // 需求变为不接外部组件老形状：老助手只回 running:false 的空状态不再补齐，整条丢。
  children[1].reply({ event: 'p2pStatus', running: false });
  assert.ok(events.some(event => event.event === 'p2pStopped' && event.peerKey === 'phone-b'));
  // 2026-12-18 改判据：这条就是「空隧道表」（助手一条隧道都没有，没有对端可写 peerKey）。
  // 插件要靠它收回上一代那张表，不能再整条丢掉。
  assert.ok(events.some(event => event.event === 'p2pStatus' && event.running === false), '空表状态必须穿过来');
  await host.close();
});

test('空隧道表的两代形状都要穿过来；在跑的状态缺 peerKey 仍丢', async t => {
  // 助手崩溃重拉之后表是空的，它只能发一条 running:false 的状态：没有对端就没有 peerKey。
  // 这是插件收回上一代那张「直连·已打通」的唯一入口，整条丢掉就永远没有回收入口。
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const children = [];
  const events = [];
  const host = createTailcatHost({ localPort: 12345, state: null, allowedClients: [],
    resolve: () => 'helper',
    spawn: () => { const proc = processFixture(); children.push(proc); return proc; },
    onEvent: (event) => { events.push(event); },
  });
  host.start();
  // 新版形状：七格里少 peerKey，其余照报。
  children[0].reply({ event: 'p2pStatus', running: false, url: '', path: 'unknown', active: false, detail: '', candidates: [] });
  // 更老的一代：只报 running:false。
  children[0].reply({ event: 'p2pStatus', running: false });
  assert.equal(events.filter((event) => event.event === 'p2pStatus').length, 2, '两代空表形状都要收');
  // 有对端在跑的状态缺 peerKey 仍要丢：那才是不猜落点的老规矩。
  children[0].reply({ event: 'p2pStatus', running: true, url: 'http://x', path: 'direct', active: true, detail: '', candidates: [] });
  assert.equal(events.filter((event) => event.event === 'p2pStatus').length, 2, '在跑的状态缺 peerKey 必须丢');
  await host.close();
});

test('Windows ARM64 有独立平台包，助手文件名按 .exe 走', () => {
  // 平台白名单漏掉 win32-arm64，就会把 ARM64 的 Windows 误判成「没装助手」——P2P/Tailcat
  // 都起不来。这条把平台 id 与文件名钉死：改坏平台表或退回只认 win32-x64 都要红。
  assert.equal(platformId('win32', 'arm64'), 'win32-arm64', 'Win ARM64 必须有自己的平台 id');
  assert.equal(platformId('win32', 'x64'), 'win32-x64');
  assert.equal(platformId('win32', 'ia32'), undefined, '32 位仍不支持');
  assert.equal(binaryName('win32-arm64'), 'dsh-tailcat-host.exe');
  assert.equal(binaryName('win32-x64'), 'dsh-tailcat-host.exe');
  assert.equal(binaryName('linux-arm64'), 'dsh-tailcat-host');
});

test('换代实例 ID 随启动配置下发，同一把身份密钥不随代次重造', () => {
  let proc;
  const host = createTailcatHost({
    localPort: 12345, state: 'persisted-identity', allowedClients: [], instanceId: 'gen-7',
    resolve: () => 'helper',
    spawn: () => {
      proc = processFixture();
      proc.pid = 1234;
      return proc;
    },
  });
  host.start();
  const config = proc.commands[0];
  assert.ok(config, '助手要拿到首行启动配置');
  assert.equal(config.instanceId, 'gen-7', '进程代次随配置下发，助手据此认出是哪一代');
  assert.equal(config.state, 'persisted-identity', '密钥保持持久化那份，不按代次换新');
  assert.equal(host.status().instanceId, 'gen-7');
});

test('换代关闭时收净重拉定时器，不留后台任务', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const children = [];
  const host = createTailcatHost({
    localPort: 12345,
    resolve: () => 'helper',
    onEvent: () => {},
    spawn: () => {
      const proc = processFixture();
      proc.pid = 4242;
      children.push(proc);
      return proc;
    },
  });
  host.start();
  children[0].emit('error', Object.assign(new Error('spawn EPERM'), { code: 'EPERM' }));
  assert.equal(host.status().restarts, 1, '前提：失败已安排重拉');
  await host.close();
  t.mock.timers.tick(1000);
  assert.equal(children.length, 1, '关闭后重拉定时器已收净，不再起新进程');
});

const REVERSE_STATUS = {
  state: 'connected', path: 'relay', relay: '900', epoch: 'epoch-1',
  sessions: 2, streams: 3, error: '',
};

test('反向事件的七格白名单严格穿过来，reverseStopped 允许子集但不许多键', async () => {
  const events = [];
  let proc;
  const host = createTailcatHost({
    localPort: 12345, resolve: () => 'helper', onEvent: event => events.push(event),
    spawn: () => { proc = processFixture(); return proc; },
  });
  host.start();
  proc.reply({ event: 'reverseReady', ...REVERSE_STATUS });
  proc.reply({ event: 'reverseStatus', ...REVERSE_STATUS, state: 'retrying', error: 'derp timeout\u0007' });
  proc.reply({ event: 'reverseStopped', epoch: 'epoch-1' });
  proc.reply({ event: 'reverseStopped' });
  // 脏事件：多键 / 枚举不对 / 计数不是非负整数 / 私钥形状不对，一并丢掉。
  proc.reply({ event: 'reverseReady', ...REVERSE_STATUS, extra: 'nope' });
  proc.reply({ event: 'reverseStatus', ...REVERSE_STATUS, state: 'bogus' });
  proc.reply({ event: 'reverseStatus', ...REVERSE_STATUS, sessions: -1 });
  proc.reply({ event: 'reverseKeys', private: 'privkey:short', public: `nodekey:${'a'.repeat(64)}` });

  assert.equal(events.length, 4, '只放行四条合法反向事件');
  assert.equal(events[0].event, 'reverseReady');
  assert.equal(events[1].state, 'retrying');
  assert.equal(events[1].error, 'derp timeout', '错误串要去掉控制字符');
  assert.equal(events[2].epoch, 'epoch-1');
  assert.equal(events[3].event, 'reverseStopped');
  await host.close();
});

test('反向失败不把正向 ready 打掉，反向恢复后正向 ready 仍在', async () => {
  let proc;
  const events = [];
  const host = createTailcatHost({
    localPort: 12345, resolve: () => 'helper', onEvent: event => events.push(event),
    spawn: () => { proc = processFixture(); proc.pid = 4321; return proc; },
  });
  host.start();
  proc.reply({ event: 'ready', address: `tc${'a'.repeat(64)}` });
  assert.equal(host.status().ready, true, '前提：正向节点已就绪');
  // 助手反向起点失败时先发 reverseStatus(retrying, start-failed)，再发一条没有来源的通用 error。
  proc.reply({ event: 'reverseStatus', state: 'retrying', path: 'unknown', relay: '', epoch: 'e1', sessions: 0, streams: 0, error: 'start-failed' });
  proc.reply({ event: 'error', code: 'start-failed' });
  assert.equal(host.status().ready, true, '反向失败不能把正向 ready 打掉');
  assert.equal(host.status().error, '', '反向失败不写正向错误');
  assert.ok(!events.some(event => event.event === 'error'), '反向 error 不转给会话层（反向现场已由 reverseStatus 报出）');
  proc.reply({ event: 'reverseReady', state: 'connected', path: 'relay', relay: '900', epoch: 'e1', sessions: 1, streams: 1, error: '' });
  assert.equal(host.status().ready, true, '反向恢复后正向 ready 仍在');
  // 真正的正向失败仍要落 ready=false，别为了迁就反向把这条闸放松。
  proc.reply({ event: 'error', code: 'node-failed' });
  assert.equal(host.status().ready, false, '正向自己的失败仍必须落 ready=false');
  await host.close();
});

test('persistence-timeout 后自动退避重拉并结束旧 child，ready 成功后下一次退避归零', async t => {
  // 2026-12-29：助手等持久化回执超时会报 persistence-timeout，早先这里只置 ready=false，
  // 不重拉也不结束旧 child，隧道一直停在无地址的假活，只能手动关→开。
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const children = [];
  const events = [];
  const host = createTailcatHost({
    localPort: 12345, resolve: () => 'helper', onEvent: event => events.push(event),
    spawn: () => { const proc = processFixture(); proc.pid = 4500; children.push(proc); return proc; },
  });
  host.start();
  assert.equal(children.length, 1);
  children[0].reply({ event: 'ready', address: `tc${'a'.repeat(64)}` });
  assert.equal(host.status().ready, true, '前提：先就绪一次');
  assert.equal(host.status().restarts, 0);

  children[0].reply({ event: 'error', code: 'persistence-timeout' });
  assert.equal(host.status().ready, false, 'persistence-timeout 后不能继续冒充就绪');
  assert.equal(host.status().restarts, 1, '要像手动关→开一样安排一次重拉');
  assert.notEqual(children[0].exitCode, null, '当前 child 必须真的结束，别让旧助手留在那里当假活');
  assert.ok(events.some(event => event.event === 'error' && event.code === 'persistence-timeout'), '错误仍要如实交给会话层');

  t.mock.timers.tick(999);
  assert.equal(children.length, 1, '退避没到不能立刻拉起新助手');
  t.mock.timers.tick(1);
  assert.equal(children.length, 2, '退避到点后要真的重新拉起');
  assert.equal(host.status().restarts, 1, '旧 child 的退出不能再重复安排一次重拉');
  assert.equal(host.status().running, true, '新 child 要在跑');

  // ready 成功要把 backoffIndex 归零：下一次 persistence-timeout 仍从 1s 起退避，而不是 2s。
  children[1].reply({ event: 'ready', address: `tc${'a'.repeat(64)}` });
  assert.equal(host.status().ready, true, '新 child 就绪');
  children[1].reply({ event: 'error', code: 'persistence-timeout' });
  assert.equal(host.status().restarts, 2, '就绪后再超时要再安排一次重拉');
  t.mock.timers.tick(1000);
  assert.equal(children.length, 3, 'ready 成功后下一次退避回到 1s');
  children[2].exitCode = 1; // 假进程不必走 close 的 3 秒强杀定时器
  await host.close();
});

test('反向命令沿用 ADDRESS / PRIVATE_KEY 严校验，不齐直接抛错、合法才写 stdin', async () => {
  let proc;
  const host = createTailcatHost({
    localPort: 12345, resolve: () => 'helper',
    spawn: () => { proc = processFixture(); return proc; },
  });
  host.start();
  const address = `tc${'a'.repeat(64)}`;
  const privateKey = `privkey:${'b'.repeat(64)}`;
  assert.throws(() => host.startReverse({ address: 'http://evil', privateKey, epoch: 'e1' }), /反向隧道地址/);
  assert.throws(() => host.startReverse({ address, privateKey: 'privkey:short', epoch: 'e1' }), /反向隧道地址/);
  assert.throws(() => host.startReverse({ address, privateKey, epoch: '' }), /反向隧道地址/);
  assert.deepEqual(proc.commands.slice(1), [], '非法参数绝不写进助手 stdin');

  host.startReverse({ address, privateKey, epoch: 'e1' });
  host.statusReverse();
  host.stopReverse();
  host.newKeysReverse();
  assert.deepEqual(proc.commands.slice(1), [
    { command: 'reverseStart', reverseAddress: address, reverseClientKey: privateKey, reverseEpoch: 'e1', reverseRemotePort: 48941 },
    { command: 'reverseStatus' },
    { command: 'reverseStop' },
    { command: 'reverseKeys' },
  ]);
  await host.close();
});

test('启动配置随行下发契约 §3 反向五项，取值与 reverseStart 同口径且密钥不进状态/日志', async () => {
  const address = `tc${'a'.repeat(64)}`;
  const privateKey = `privkey:${'b'.repeat(64)}`;
  const readState = () => ({
    identity: 'identity-a',
    allowed: [],
    reverseTailcatEnabled: true,
    reverseTailcatClientKey: privateKey,
    reverseTailcatServerAddress: address,
    reverseTailcatEpoch: 'epoch-9',
  });
  const logs = [];
  let proc;
  const host = createTailcatHost({
    localPort: 12345,
    readState,
    resolve: () => 'helper',
    log: message => logs.push(message),
    spawn: () => { proc = processFixture(); return proc; },
  });
  host.start();
  const config = proc.commands[0];
  assert.deepEqual(config, {
    version: 1,
    localPort: 12345,
    name: config.name,
    state: 'identity-a',
    allowedClients: [],
    instanceId: '',
    reverseEnabled: true,
    reverseAddress: address,
    reverseClientKey: privateKey,
    reverseRemotePort: 48941,
    reverseEpoch: 'epoch-9',
  }, '五项随启动配置下发给 tailcat-host/main.go 的 config');
  assert.equal(config.reverseRemotePort, 48941, '端口固定为契约里的 48941');
  assert.doesNotMatch(JSON.stringify(host.status()), /privkey:/, '私钥不进 status/诊断');
  assert.doesNotMatch(logs.join('\n'), /privkey:/, '私钥不进日志');
  await host.close();
});

test('启动配置反向五项严校验：材料不齐或开关关闭时绝不下发半截密钥', async () => {
  const address = `tc${'a'.repeat(64)}`;
  const privateKey = `privkey:${'b'.repeat(64)}`;
  const cases = [
    { reverseTailcatEnabled: false, reverseTailcatClientKey: privateKey, reverseTailcatServerAddress: address, reverseTailcatEpoch: 'e1' },
    { reverseTailcatEnabled: true, reverseTailcatClientKey: privateKey, reverseTailcatServerAddress: 'http://evil', reverseTailcatEpoch: 'e1' },
    { reverseTailcatEnabled: true, reverseTailcatClientKey: 'privkey:short', reverseTailcatServerAddress: address, reverseTailcatEpoch: 'e1' },
    { reverseTailcatEnabled: true, reverseTailcatClientKey: privateKey, reverseTailcatServerAddress: address, reverseTailcatEpoch: '' },
  ];
  for (const patch of cases) {
    let proc;
    const host = createTailcatHost({
      localPort: 12345,
      readState: () => patch,
      resolve: () => 'helper',
      spawn: () => { proc = processFixture(); return proc; },
    });
    host.start();
    const config = proc.commands[0];
    assert.equal(config.reverseEnabled, false, '非法/关闭的反向配置不许让助手自启');
    assert.equal(config.reverseAddress, undefined);
    assert.equal(config.reverseClientKey, undefined);
    assert.equal(config.reverseRemotePort, undefined);
    assert.equal(config.reverseEpoch, undefined);
    assert.doesNotMatch(JSON.stringify(config), /privkey:/, '非法配置绝不把私钥写进 stdin');
    await host.close();
  }
});

test('生产装配把 relay.json 状态取值器接到助手启动配置（否则五项恒为 false）', () => {
  const dir = path.join(__dirname, '..', 'lib', 'tailcat');
  const wiring = fs.readFileSync(path.join(dir, 'wiring.cjs'), 'utf8');
  const session = fs.readFileSync(path.join(dir, 'session.cjs'), 'utf8');
  assert.match(wiring, /reverseStatus:\s*readState/, 'wiring 必须把 relay.json 的唯一真值传给会话');
  assert.match(session, /reverseStatus:\s*options\.reverseStatus/, '会话必须把取值器转发给 createTailcatHost');
});
