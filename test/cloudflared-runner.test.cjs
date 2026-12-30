// 2026-12-30：钉住 2026.11.0 长 CONNECTIVITY PRE-CHECKS 输出下 banner 地址不被 4000 字符 tail 裁掉（反馈 9519:28042）。
// 2026-12-18：钉住秒退/段错误作废缓存重下一次，以及网络类失败仍走退避、不触发重装。
// 2026-12-11：钉住 QUIC 注册失败只回落一次 http2，以及退出原因按 429 / QUIC 分两句文案。
// 2026-12-10：本代没发布过地址时，进程退出 / 连不上放弃也要撤掉从 relay.json 继承的旧地址（反馈 3304:10144）。
// Cloudflare 快速隧道 runner：banner 地址解析、起停状态、崩溃退避重连与用户开关标记回归。
// 钉住进程消失的清理契约：exit 单独到也清状态撤地址重连，exit+close 幂等，spawn error 后能重新起进程。
// 反馈 2348：快隧道必须带独立空 --config，隔离用户本机 /etc/cloudflared/config.yml 的 ingress。
// 反馈 2725：回打超时后日志归于安静也要按退避重探，探通才写回地址；停掉/换代不再重探。
// 2026-12-07：钉住已发布地址连败撤址重建、重探用尽兜底自愈，以及 EFTYPE 的人话提示。
'use strict';

/**
 * cloudflared 运行器：不真起进程、不联网。
 *
 * 注入假 spawn / 假 ensure，输出假 banner，钉住「从 stderr 装饰文本里取到 trycloudflare 地址」、
 * 「崩溃只在用户仍开启时有限重连」、「用户 stop 后不复活且清地址」这些契约。
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createCloudflaredRunner, extractTunnelUrl } = require('../lib/cloudflared/runner.cjs');

const BANNER = '2026-11-22T10:00:00Z INF |  https://brave-lamp-trycloudflare.trycloudflare.com  |';
const REGISTERED = '2026-11-22T10:00:02Z INF Registered tunnel connection connIndex=0 connection=abc event=1 ip=198.41.200.13 location=hkg12 protocol=quic';
const DROPPED = '2026-11-22T10:05:00Z ERR Connection terminated error="failed to dial to edge with quic: timeout"';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cloudflared-runner-'));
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

function retryClock() {
  const timers = new Map();
  let id = 0;
  return {
    timers,
    setTimerImpl(fn, ms) { timers.set(++id, { fn, ms }); return id; },
    clearTimerImpl(key) { timers.delete(key); },
    async tick() {
      const entry = timers.entries().next().value;
      if (!entry) return;
      timers.delete(entry[0]);
      entry[1].fn();
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

function harness({ port = 49906, clock = {}, onAddress, onAddressGone, hasStaleAddress, ensure, invalidateBin, probeAddress = () => true } = {}) {
  const root = tempDir();
  const children = [];
  const spawns = [];
  const runner = createCloudflaredRunner({
    root,
    portOf: () => port,
    ensureBin: ensure || (async () => ({ ok: true, path: '/fake/cloudflared' })),
    spawnImpl: (binary, args) => { spawns.push({ binary, args }); const child = fakeChild(); children.push(child); return child; },
    onAddress,
    onAddressGone,
    hasStaleAddress,
    invalidateBin,
    probeAddress,
    ...clock,
  });
  return { runner, children, spawns, root };
}

test('进程秒退且一句输出都没有：作废缓存、重新下载一次再起，第二次不再重装', async (t) => {
  const clock = retryClock();
  let ensures = 0;
  const invalidated = [];
  const { runner, children } = harness({
    port: 18787,
    clock,
    ensure: async () => { ensures += 1; return { path: `/fake/cloudflared-${ensures}`, source: 'download' }; },
    invalidateBin: (target) => invalidated.push(target),
  });
  t.after(() => runner.dispose());
  await runner.start();
  assert.equal(children.length, 1);

  // 刚起就退、没有任何日志：网络失败至少会留下连不上的输出，这种按二进制损坏处理。
  children[0].emit('close', 1, null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(invalidated, ['/fake/cloudflared-1'], '缓存里那份坏二进制要作废');
  assert.equal(ensures, 2, '作废后重新下载一次');
  assert.equal(children.length, 2, '重下后立刻再起，不先等退避');
  assert.deepEqual(clock.timers, new Map(), '自愈这一轮不排退避定时器');

  // 第二份仍然秒退：自愈只做一次，之后回到原有退避，不能无限重装。
  children[1].emit('close', 1, null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(invalidated.length, 1, '只作废一次');
  assert.equal(ensures, 2, '不再重新下载');
  assert.equal(clock.timers.size, 1, '回到原有退避重连');
  assert.equal([...clock.timers.values()][0].ms, 1000);
});

test('段错误退出：即使有输出也按二进制损坏作废缓存并重下', async (t) => {
  const clock = retryClock();
  let ensures = 0;
  const invalidated = [];
  const { runner, children } = harness({
    port: 18787,
    clock,
    ensure: async () => { ensures += 1; return { path: `/fake/cloudflared-${ensures}`, source: 'cache' }; },
    invalidateBin: (target) => invalidated.push(target),
  });
  t.after(() => runner.dispose());
  await runner.start();
  children[0].stderr.emit('data', '2026-12-18T10:00:00Z INF Starting tunnel\n');
  children[0].emit('close', null, 'SIGSEGV');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(invalidated, ['/fake/cloudflared-1']);
  assert.equal(ensures, 2);
  assert.equal(children.length, 2);
  assert.equal(clock.timers.size, 0);
});

test('网络类失败即使秒退也不作废缓存：仍走原退避', async (t) => {
  const clock = retryClock();
  let ensures = 0;
  const invalidated = [];
  const { runner, children } = harness({
    port: 18787,
    clock,
    ensure: async () => { ensures += 1; return { path: '/fake/cloudflared', source: 'cache' }; },
    invalidateBin: (target) => invalidated.push(target),
  });
  t.after(() => runner.dispose());
  await runner.start();
  children[0].stderr.emit('data', '2026-12-18T10:00:00Z ERR Failed to dial a quic connection error="timeout"\n');
  children[0].emit('close', 1, null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(invalidated, [], '有网络类日志的退出不能当二进制坏了');
  assert.equal(ensures, 1, '不能因此重装');
  assert.equal(children.length, 1);
  assert.equal(clock.timers.size, 1, '照原逻辑排退避重连');
  assert.equal([...clock.timers.values()][0].ms, 1000);
});

test('端口未就绪时不启动，status 报 waitingForPort', async () => {
  let port = 0;
  let spawns = 0;
  const runner = createCloudflaredRunner({
    probeAddress: () => true,
    root: tempDir(),
    portOf: () => port,
    ensureBin: async () => { throw new Error('不该取二进制'); },
    spawnImpl: () => { spawns += 1; return fakeChild(); },
  });
  const st = await runner.start();
  assert.equal(st.waitingForPort, true);
  assert.equal(st.running, false);
  assert.equal(st.url, '');
  port = 80;
  await runner.syncLocalPort();
  assert.equal(runner.status().waitingForPort, true, '越界端口同样不启动');
  assert.equal(spawns, 0);
});

test('start 起进程、从 stderr banner 解析地址、spawn 参数正确', async () => {
  const published = [];
  const { runner, children, spawns, root } = harness({ onAddress: async (value, isCurrent) => { if (isCurrent()) published.push(value); } });
  const st = await runner.start();
  assert.equal(st.running, false, '进程起来不等于隧道通，边缘还没连上不能说运行中');
  assert.equal(st.starting, true);
  assert.equal(st.pid, 4242);
  assert.equal(st.url, '');
  assert.equal(spawns.length, 1);
  assert.deepEqual(spawns[0].args, ['tunnel', '--config', path.join(root, 'config.yml'), '--url', 'http://127.0.0.1:49906', '--no-autoupdate']);
  children[0].stderr.emit('data', `${BANNER}\n`);
  assert.equal(runner.status().url, 'https://brave-lamp-trycloudflare.trycloudflare.com');
  assert.deepEqual(published, [], '只有 banner 地址、还没连上边缘：这条地址先不交出去');
  children[0].stderr.emit('data', `${REGISTERED}\n`);
  assert.equal(runner.status().running, true, '连上边缘才算运行中');
  assert.equal(runner.status().starting, false);
  assert.deepEqual(published, ['https://brave-lamp-trycloudflare.trycloudflare.com'], '连上之后才上报地址');
});

test('2026.11.0 长预检输出把地址与 Registered 行拉开超 4000 字节：地址仍解析并上报', async (t) => {
  const published = [];
  const { runner, children } = harness({ onAddress: async (value, isCurrent) => { if (isCurrent()) published.push(value); } });
  t.after(() => runner.dispose());
  await runner.start();
  const precheck = Array.from({ length: 60 }, (_, i) =>
    `2026-12-30T23:24:${String(i % 60).padStart(2, '0')}Z INF CHECK tcp connection to edge ${String(i).padStart(4, '0')} ok, latency=${12 + i}ms, region=hkg12, addr=198.41.200.13:7844, protocol=quic, attempt=1/3, detail="CONNECTIVITY PRE-CHECKS passed"`,
  ).join('\n');
  const chunk = `${BANNER}\n${precheck}\n${REGISTERED}\n`;
  assert.ok(chunk.length - BANNER.length - REGISTERED.length > 4000, '前提：地址与 Registered 行间隔超过 4000 字符');
  assert.equal(extractTunnelUrl(chunk.slice(-4000)), '', '前提：旧 tail 窗口已经裁掉地址');
  children[0].stderr.emit('data', chunk);
  assert.equal(runner.status().url, 'https://brave-lamp-trycloudflare.trycloudflare.com', '单块长输出也必须拿到 banner 地址');
  assert.equal(runner.status().running, true, 'Registered 行照常置运行中');
  assert.deepEqual(published, ['https://brave-lamp-trycloudflare.trycloudflare.com'], '地址照常发布');
});

test('协议族策略 ipv4-only 时 spawn 带 --edge-ip-version 4；auto 不带', async () => {
  for (const [policy, expectEdge] of [['ipv4-only', true], ['auto', false]]) {
    const spawns = [];
    const root = tempDir();
    const runner = createCloudflaredRunner({
      probeAddress: () => true,
      root, portOf: () => 49906,
      ensureBin: async () => ({ ok: true, path: '/fake/cloudflared' }),
      spawnImpl: (binary, args) => { spawns.push(args); return fakeChild(); },
      ipVersionPolicy: () => policy,
    });
    await runner.start();
    const expected = ['tunnel', '--config', path.join(root, 'config.yml'), '--url', 'http://127.0.0.1:49906', '--no-autoupdate'];
    if (expectEdge) expected.push('--edge-ip-version', '4');
    assert.deepEqual(spawns[0], expected, `${policy} 的 spawn 参数不对`);
  }
});

test('快隧道隔离用户本机 cloudflared 配置：--config 指向插件自管空配置，--url 仍在 tunnel 层', async () => {
  // 现场：用户已有自建命名隧道 /etc/cloudflared/config.yml（末条 http_status:404）。cloudflared
  // 默认按 FindDefaultConfigPath() 读到它，那份 ingress 顶掉 --url，域名任意路径全 404，
  // 但 banner 照出地址、Registered 照出现，runner 就发布了一条死链（反馈 2348）。
  // 修法：--config 指向插件自管的空配置。cloudflared 读空文件按「没有 ingress 规则」处理，
  // 仍用 --url 生成指向本机监听端口的单条 ingress，快隧道本身照常工作。
  const root = tempDir();
  const spawns = [];
  const runner = createCloudflaredRunner({
    root, portOf: () => 49906,
    ensureBin: async () => ({ path: '/fake/cloudflared' }),
    spawnImpl: (binary, args) => { spawns.push(args); return fakeChild(); },
  });
  await runner.start();
  const args = spawns[0];
  // --config 是 tunnel 层 flag：紧跟 tunnel、排在 --url 之前（与命名隧道 2343 的层级约定一致）。
  assert.equal(args[0], 'tunnel');
  assert.equal(args[1], '--config');
  assert.equal(args[2], path.join(root, 'config.yml'));
  assert.equal(args[2].startsWith(root), true, '配置必须在插件自管目录，不能是用户的 /etc/cloudflared');
  assert.equal(fs.readFileSync(args[2], 'utf8'), '', '空配置才不带入用户的 ingress');
  assert.deepEqual(args.slice(3), ['--url', 'http://127.0.0.1:49906', '--no-autoupdate'], '--url 与 --no-autoupdate 必须仍在且顺序正确');
  assert.equal(args.includes('/etc/cloudflared/config.yml'), false);
  runner.dispose();
});

test('同一 URL 只回调一次', async () => {
  const published = [];
  const child = fakeChild();
  const runner = createCloudflaredRunner({
    probeAddress: () => true,
    root: tempDir(),
    portOf: () => 49906,
    ensureBin: async () => ({ ok: true, path: '/fake/cloudflared' }),
    spawnImpl: () => child,
    onAddress: async (value, isCurrent) => { if (isCurrent()) published.push(value); },
  });
  await runner.start();
  child.stderr.emit('data', `${BANNER}\n`);
  child.stderr.emit('data', `${REGISTERED}\n`);
  child.stderr.emit('data', `${BANNER}\n`);
  child.stdout.emit('data', `${BANNER}\n`);
  assert.equal(published.length, 1, '相同地址重复出现不重复回调');
  assert.equal(runner.status().url, 'https://brave-lamp-trycloudflare.trycloudflare.com');
});

test('setAddressListener 在已知地址时补发当前地址', async () => {
  const child = fakeChild();
  const runner = createCloudflaredRunner({
    probeAddress: () => true,
    root: tempDir(),
    portOf: () => 49906,
    ensureBin: async () => ({ ok: true, path: '/fake/cloudflared' }),
    spawnImpl: () => child,
  });
  await runner.start();
  child.stderr.emit('data', `${BANNER}\n`);
  child.stderr.emit('data', `${REGISTERED}\n`);
  const got = [];
  runner.setAddressListener(async (value, isCurrent) => { if (isCurrent()) got.push(value); });
  assert.deepEqual(got, ['https://brave-lamp-trycloudflare.trycloudflare.com']);
});

test('崩溃按退避重连（用户仍开启），封顶后转固定间隔继续重试', async () => {
  const clock = retryClock();
  const { runner, children } = harness({ port: 18787, clock });
  await runner.start();
  for (const delay of [1000, 2000, 4000, 8000, 16000]) {
    children.at(-1).emit('close', 1, null);
    assert.equal(runner.status().retrying, true);
    assert.equal([...clock.timers.values()][0].ms, delay);
    await clock.tick();
    assert.equal(runner.status().starting, true, '重连起的是一新进程，连上边缘之前不算运行中');
  }
  // 需求变更（2026-11-28）：封顶后不再永久停，转 60 秒固定档无限重试（带 ±20% 抖动）。
  children.at(-1).emit('close', 1, null);
  assert.equal(clock.timers.size, 1, '退避用尽后转固定长间隔继续重试，不能永久停');
  const steadyMs = [...clock.timers.values()][0].ms;
  assert.ok(steadyMs >= 48_000 && steadyMs <= 72_000, `固定档应在 60s±20% 内，实际 ${steadyMs}`);
  await clock.tick();
  assert.equal(runner.status().starting, true, '固定档到点必须重新拉起');
  children.at(-1).emit('close', 1, null);
  assert.equal(clock.timers.size, 1, '再次异常仍要排下一次重试，不能放弃');
  assert.equal(children.length, 7);
  await runner.stop();
  assert.equal(runner.shouldAutoStart(), false);
  assert.equal(runner.status().error, '');
  assert.equal(runner.status().retrying, false);
});

test('只来 exit 不来 close：清状态、撤地址、按退避重连', async () => {
  const clock = retryClock();
  const published = [];
  const gone = [];
  const { runner, children } = harness({
    port: 18787,
    clock,
    onAddress: async (value, isCurrent) => { if (isCurrent()) published.push(value); },
    onAddressGone: () => gone.push(1),
  });
  await runner.start();
  children[0].stderr.emit('data', `${BANNER}\n${REGISTERED}\n`);
  assert.equal(runner.status().running, true);
  assert.deepEqual(published, ['https://brave-lamp-trycloudflare.trycloudflare.com']);

  // stdio 管道被第三方占住时 close 永远不来，只有 exit 到。
  children[0].emit('exit', 1, null);
  const st = runner.status();
  assert.equal(st.running, false, '进程没了就不能再报运行中');
  assert.equal(st.pid, null);
  assert.equal(st.url, '');
  assert.match(st.error, /cloudflared 已退出/);
  assert.deepEqual(gone, [1], '进程没了要撤回上报过的地址，别让总控继续发死链');
  assert.equal(st.retrying, true, '按退避排一次重连');
  assert.equal([...clock.timers.values()][0].ms, 1000);

  await clock.tick();
  assert.equal(children.length, 2, '退避到点后起的是新进程');
  await runner.stop();
});

test('exit 与 close 都到：清理只做一次，close 补最终退出原因', async () => {
  const clock = retryClock();
  const gone = [];
  const { runner, children } = harness({ port: 18787, clock, onAddressGone: () => gone.push(1) });
  await runner.start();
  children[0].stderr.emit('data', `${BANNER}\n${REGISTERED}\n`);
  children[0].emit('exit', 1, null);
  children[0].emit('close', 7, null);

  assert.deepEqual(gone, [1], '退出+关闭只撤一次地址');
  assert.equal(clock.timers.size, 1, '只排一次重连，不因两个事件重复退避');
  assert.match(runner.status().error, /code=7/, 'close 到得晚，用它补最终退出原因');

  await clock.tick();
  assert.equal(children.length, 2, '一次 tick 只起一个新进程');
  assert.equal(clock.timers.size, 0);
  await runner.stop();
});

test('spawn error 后清掉僵住的 child，再 start 能起新进程', async () => {
  const clock = retryClock();
  const gone = [];
  const { runner, children } = harness({ port: 18787, clock, onAddressGone: () => gone.push(1) });
  await runner.start();
  children[0].stderr.emit('data', `${BANNER}\n${REGISTERED}\n`);

  children[0].emit('error', Object.assign(new Error('系统拒绝运行'), { code: 'UNKNOWN' }));
  assert.equal(runner.status().pid, null, 'error 后必须清掉 child，否则 launch 的 if(child) return 永久卡死');
  assert.equal(runner.status().url, '');
  assert.deepEqual(gone, [1], 'error 也要撤回上报过的地址');
  assert.equal(runner.status().retrying, true, 'error 同样进退避重连');

  const st = await runner.start();
  assert.equal(children.length, 2, '再次 start 真的起了新进程');
  assert.equal(st.pid, 4242);
  await runner.stop();
});

test('spawn EFTYPE：旧系统不支持二进制格式要说成人话，不给原始 errno', async () => {
  const gone = [];
  const { runner, children } = harness({ port: 18789, onAddressGone: () => gone.push(1) });
  await runner.start();
  children[0].stderr.emit('data', `${BANNER}\n${REGISTERED}\n`);
  children[0].emit('error', Object.assign(new Error('spawn EFTYPE'), { code: 'EFTYPE' }));
  const failed = runner.status();
  assert.match(failed.error, /系统版本|架构/, '要点明是系统版本或架构不支持');
  assert.match(failed.error, /Win10/, '要给「Win10+ 才能跑」这种能照着判断的例子');
  assert.doesNotMatch(failed.error, /^启动 cloudflared 失败：spawn EFTYPE$/, '不能只剩原始报错');
  assert.deepEqual(gone, [1], 'EFTYPE 同样要撤回上报过的地址');
  await runner.stop();
});

test('崩溃时用户显式关掉（写了 disabled 标记）则不重连', async () => {
  const clock = retryClock();
  const { runner, children } = harness({ port: 18787, clock });
  await runner.start();
  fs.writeFileSync(runner._paths.disabled, '1');
  children[0].emit('close', 1, null);
  assert.equal(runner.status().retrying, false, '用户关掉就不该自动重连');
  assert.equal(clock.timers.size, 0);
  assert.match(runner.status().error, /cloudflared 已退出/);
});

test('stop 后清地址、写关闭标记、不复活', async () => {
  const clock = retryClock();
  const gone = [];
  const { runner, children } = harness({ port: 18787, clock, onAddressGone: () => gone.push(1) });
  await runner.start();
  children[0].stderr.emit('data', `${BANNER}\n`);
  children[0].stderr.emit('data', `${REGISTERED}\n`);
  assert.equal(runner.status().url, 'https://brave-lamp-trycloudflare.trycloudflare.com');
  const stopped = await runner.stop();
  assert.equal(stopped.running, false);
  assert.equal(stopped.url, '');
  assert.deepEqual(gone, [1], '停用要把上报过的地址撤回，总控不能再拿它发给手机');
  assert.equal(runner.shouldAutoStart(), false);
  children[0].emit('close', 1, null);
  assert.equal(runner.status().retrying, false, '用户 stop 后崩溃不能复活');
  assert.equal(clock.timers.size, 0);
  assert.equal(children.length, 1);
});

test('dispose 杀进程、清地址、解绑监听，不动关闭标记', async () => {
  const clock = retryClock();
  const child = fakeChild();
  let kills = 0;
  child.kill = () => { kills += 1; return true; };
  const got = [];
  const gone = [];
  const runner = createCloudflaredRunner({
    probeAddress: () => true,
    root: tempDir(),
    portOf: () => 49906,
    ensureBin: async () => ({ ok: true, path: '/fake/cloudflared' }),
    spawnImpl: () => child,
    onAddress: async (value, isCurrent) => { if (isCurrent()) got.push(value); },
    onAddressGone: () => gone.push(1),
    ...clock,
  });
  await runner.start();
  child.stderr.emit('data', `${BANNER}\n`);
  child.stderr.emit('data', `${REGISTERED}\n`);
  const st = runner.dispose();
  assert.equal(st.running, false);
  assert.equal(st.url, '');
  assert.equal(kills, 1);
  assert.deepEqual(gone, [1], '卸载时那条地址同样要撤回');
  assert.equal(runner.shouldAutoStart(), true, 'dispose 写不写关闭标记都不影响：没关掉，下次宿主启动照旧自动起');
  child.stderr.emit('data', `${BANNER}\n`);
  assert.equal(runner.status().url, '', '解绑后旧输出不再写地址');
  assert.equal(clock.timers.size, 0);
});

test('shouldAutoStart：默认开，显式关掉才不自动起', async () => {
  const { runner } = harness({});
  assert.equal(runner.shouldAutoStart(), true, '没写过关闭标记按默认开');
  assert.equal(runner.status().enabled, true);
  await runner.start();
  assert.equal(runner.shouldAutoStart(), true);
  await runner.stop();
  assert.equal(runner.shouldAutoStart(), false, '用户显式关掉后重启不再自动起');
  assert.equal(runner.status().enabled, false);
  fs.rmSync(runner._paths.disabled, { force: true });
  assert.equal(runner.shouldAutoStart(), true, '关掉标记没了（例如用户从面板重开）又恢复默认开');
});

test('禁用标记阻止自动 start 下载，默认手动 start 和 restart 仍能重新启用', async (t) => {
  let downloads = 0;
  const { runner, spawns } = harness({ ensure: async () => {
    downloads += 1;
    return { path: '/fake/cloudflared' };
  } });
  t.after(() => runner.dispose());
  await runner.stop();
  const disabled = await runner.start({ userInitiated: false });
  assert.equal(downloads, 0);
  assert.equal(spawns.length, 0);
  assert.equal(disabled.enabled, false);
  assert.equal(fs.existsSync(runner._paths.disabled), true);

  await runner.start();
  assert.equal(downloads, 1);
  assert.equal(runner.status().enabled, true);
  await runner.stop();
  await runner.restart();
  assert.equal(downloads, 2);
  assert.equal(spawns.length, 2);
  assert.equal(runner.status().enabled, true);
});

for (const method of ['syncLocalPort', 'restartForPolicy']) {
  test(`等待端口时禁用，${method} 不下载或启动`, async (t) => {
    let port = 0;
    let downloads = 0;
    let spawns = 0;
    const runner = createCloudflaredRunner({
      probeAddress: () => true,
      root: tempDir(), portOf: () => port,
      ensureBin: async () => { downloads += 1; return { path: '/fake/cloudflared' }; },
      spawnImpl: () => { spawns += 1; return fakeChild(); },
    });
    t.after(() => runner.dispose());
    await runner.start();
    fs.writeFileSync(runner._paths.disabled, '1');
    port = 49906;
    await runner[method]();
    assert.equal(downloads, 0);
    assert.equal(spawns, 0);
    assert.equal(runner.status().enabled, false);
  });
}

test('排队重试触发前禁用，不再下载或启动', async (t) => {
  const clock = retryClock();
  let downloads = 0;
  const { runner, children } = harness({ clock, ensure: async () => {
    downloads += 1;
    return { path: '/fake/cloudflared' };
  } });
  t.after(() => runner.dispose());
  await runner.start();
  children[0].emit('exit', 1, null);
  assert.equal(clock.timers.size, 1);
  fs.writeFileSync(runner._paths.disabled, '1');
  await clock.tick();
  assert.equal(downloads, 1);
  assert.equal(children.length, 1);
  assert.equal(clock.timers.size, 0);
});

for (const retry of [false, true]) {
  test(`${retry ? '重试' : '首次启动'}获取二进制期间禁用，完成后不启动`, async (t) => {
    const clock = retryClock();
    let finish;
    let pending = !retry;
    const { runner, children } = harness({ clock, ensure: () => pending
      ? new Promise(resolve => { finish = resolve; })
      : Promise.resolve({ path: '/fake/cloudflared' }) });
    t.after(() => runner.dispose());
    let started;
    if (retry) {
      await runner.start();
      pending = true;
      children[0].emit('exit', 1, null);
      await clock.tick();
    } else {
      started = runner.start({ userInitiated: false });
    }
    fs.writeFileSync(runner._paths.disabled, '1');
    finish({ path: '/fake/cloudflared' });
    await started;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(children.length, retry ? 1 : 0);
    assert.equal(runner.status().enabled, false);
    assert.equal(runner.status().retrying, false);
  });
}

test('拿不到二进制：起不来但如实报原因，不抛', async () => {
  const { runner, children } = harness({ ensure: async () => ({ ok: false, message: '下载失败' }) });
  const st = await runner.start();
  assert.equal(st.running, false);
  assert.match(st.error, /下载失败/);
  assert.equal(children.length, 0);
  assert.equal(runner.shouldAutoStart(), true, '默认开：没写关闭标记，拿不到二进制也留着稍后重试');
});

test('extractTunnelUrl 只认 trycloudflare 地址，剥掉装饰符与尾斜杠', () => {
  assert.equal(extractTunnelUrl(`${BANNER}\n`), 'https://brave-lamp-trycloudflare.trycloudflare.com');
  assert.equal(extractTunnelUrl('  https://a-b.trycloudflare.com/  \n'), 'https://a-b.trycloudflare.com');
  assert.equal(extractTunnelUrl('https://example.com'), '');
  assert.equal(extractTunnelUrl('nothing here'), '');
});

test('全新机器：available 反映平台能否跑 cloudflared，与二进制是否已下载分开', () => {
  // 面板拿 available 决定开关能不能点。若它只表示「二进制已下载」，全新机器上恒为 false，
  // 开关就永远点不动、下不了首次。所以这里钉住：available = 平台支持（或已有二进制）。
  const { platformId } = require('../lib/cloudflared/provision.cjs');
  const expected = Boolean(platformId());
  const { runner } = harness();
  const st = runner.status();
  assert.equal(st.running, false);
  assert.equal(st.available, expected);
});

test('起进程后迟迟拿不到地址：状态报「连不上 Cloudflare」，不崩、不假装运行中', async () => {
  let fireConnect = null;
  const runner = createCloudflaredRunner({
    probeAddress: () => true,
    root: tempDir(),
    portOf: () => 49906,
    ensureBin: async () => ({ path: '/fake/cloudflared' }),
    spawnImpl: () => fakeChild(),
    connectTimeoutMs: 1000,
    connectTimerImpl: (fn) => { fireConnect = fn; return 111; },
    clearConnectTimerImpl: () => {},
  });
  const st0 = await runner.start();
  assert.equal(st0.starting, true, '进程起了、边缘没连上：停在「正在启动」，不报运行中');
  assert.equal(st0.running, false);
  assert.equal(typeof fireConnect, 'function');
  fireConnect();
  const st = runner.status();
  assert.equal(st.running, false, '进程还在（会自己重试），但不冒充已连上');
  assert.match(st.error, /Cloudflare/, '要把「连不上 Cloudflare」这个真实原因写进状态');
});

test('地址监听同步抛错或异步 reject 都不会反噬进程', async () => {
  for (const onAddress of [() => { throw new Error('boom'); }, async () => { throw new Error('boom'); }]) {
    const { runner, children } = harness({ onAddress });
    await runner.start();
    assert.equal(children.length, 1);
    assert.doesNotThrow(() => children[0].stderr.emit('data', `${BANNER}\n${REGISTERED}\n`), '监听抛错不许从流回调里冒出来把宿主带崩');
    await new Promise((r) => setImmediate(r));
  }
});

test('只有地址、一直没连上边缘：不交地址，超时把真实原因写进状态', async () => {
  let fireConnect = null;
  const published = [];
  const gone = [];
  const { runner, children } = harness({
    port: 18787,
    onAddress: async (value, isCurrent) => { if (isCurrent()) published.push(value); },
    onAddressGone: () => gone.push(1),
    clock: {
      connectTimerImpl: (fn) => { fireConnect = fn; return 111; },
      clearConnectTimerImpl: () => { fireConnect = null; },
    },
  });
  await runner.start();
  children[0].stderr.emit('data', `${BANNER}\n`);
  children[0].stderr.emit('data', '2026-11-22T10:00:05Z ERR Failed to dial a quic connection error="timeout: no recent network activity"\n');
  assert.deepEqual(published, [], '还没连上边缘，不能把这条地址写进总控');
  assert.equal(typeof fireConnect, 'function');
  fireConnect();
  const st = runner.status();
  assert.equal(st.running, false);
  assert.match(st.error, /7844/, '要指出最常见的拦截原因');
  assert.match(st.error, /Failed to dial a quic/, '要把 cloudflared 的原话带出来');
  assert.deepEqual(gone, [], '本来就没上报过地址，没有要撤的');
});

test('QUIC 注册失败只回落一次 http2：新进程带 --protocol，且不再循环切协议', async () => {
  const clock = retryClock();
  const connectFns = [];
  const { runner, children, spawns } = harness({
    port: 18787,
    clock: {
      ...clock,
      connectTimerImpl: (fn) => { connectFns.push(fn); return connectFns.length; },
      clearConnectTimerImpl: () => {},
    },
  });
  await runner.start();
  assert.equal(spawns[0].args.includes('--protocol'), false, '首选仍是默认 QUIC，回落前不带 --protocol');

  children[0].stderr.emit('data', `${BANNER}\n`);
  children[0].stderr.emit('data', '2026-11-22T10:00:05Z ERR Failed to dial a quic connection error="timeout: no recent network activity"\n');
  connectFns[0]();
  assert.match(runner.status().error, /7844/, '回落当时也把 7844/代理这层原因留在状态里');
  assert.equal(clock.timers.size, 1, 'QUIC 失败只排一次回落重连');

  await clock.tick();
  assert.equal(spawns.length, 2, '退避到点真起了新进程');
  const retried = spawns[1].args;
  assert.ok(retried.includes('--protocol') && retried.includes('http2'), '回落进程带 --protocol http2');
  assert.equal(retried[1], '--config');
  assert.equal(fs.readFileSync(retried[2], 'utf8'), '', '回落仍用插件自管空配置，不能绕开 2348 的隔离');

  // 回落之后再来 QUIC 失败：不再排第二次回落，别在 quic/http2 之间来回切。
  children[1].stderr.emit('data', '2026-11-22T10:00:09Z ERR Failed to dial a quic connection error="timeout"\n');
  connectFns[1]();
  assert.equal(clock.timers.size, 0, '只回落一次，第二次 QUIC 失败不再排回落重连');
  assert.equal(spawns.length, 2, '没有多协议状态机，不会反复起进程');
  await runner.stop();
});

test('进程退出原因按最后一行区分 429 与 QUIC/7844，不让原始末行盖掉拦截提示', async () => {
  for (const [line, want, unwanted] of [
    ['2026-11-22T10:00:05Z ERR Too many requests, status 429', /频率限制.*ZeroNews.*节点小宝.*自建中转/, /7844/],
    ['2026-11-22T10:00:05Z ERR Failed to dial a quic connection error="timeout"', /7844|代理/, /频率限制/],
  ]) {
    const { runner, children } = harness({ port: 18787 });
    await runner.start();
    children[0].stderr.emit('data', `${line}\n`);
    children[0].emit('exit', 1, null);
    const message = runner.status().error;
    assert.match(message, /cloudflared 已退出/);
    assert.match(message, want, `末行「${line}」要有对应的人话提示`);
    assert.doesNotMatch(message, unwanted, `末行「${line}」不能串到另一类提示`);
    await runner.stop();
  }
});

test('本代没发布过地址也要撤掉继承来的旧地址：进程退出时撤', async () => {
  let inherited = 'https://inherited.trycloudflare.com';
  const gone = [];
  const { runner, children } = harness({
    port: 18787,
    onAddressGone: () => { gone.push(1); inherited = ''; },
    hasStaleAddress: () => Boolean(inherited),
  });
  await runner.start();
  assert.equal(runner.status().running, false, '本代没连上边缘、没发布过任何地址');
  assert.equal(gone.length, 0, '还在跑就不动状态里那条');
  children[0].emit('exit', 1, null);
  assert.deepEqual(gone, [1], '退出时继承来的旧地址也要撤，别让它留在配置里被出码读走');
  assert.equal(inherited, '');
  await runner.stop();
});

test('本代没发布过地址也要撤掉继承来的旧地址：连不上放弃时撤', async () => {
  let fireConnect = null;
  let inherited = 'https://inherited.trycloudflare.com';
  const gone = [];
  const { runner } = harness({
    port: 18787,
    onAddressGone: () => { gone.push(1); inherited = ''; },
    hasStaleAddress: () => Boolean(inherited),
    clock: {
      connectTimerImpl: (fn) => { fireConnect = fn; return 111; },
      clearConnectTimerImpl: () => { fireConnect = null; },
    },
  });
  await runner.start();
  assert.equal(typeof fireConnect, 'function');
  fireConnect();
  assert.deepEqual(gone, [1], '连不上放弃时也要撤掉继承的旧地址');
  assert.equal(inherited, '');
  assert.match(runner.status().error, /7844/);
  await runner.stop();
});

test('连上后掉线：先回到未连通，重连超时才撤回地址', async () => {
  let fireConnect = null;
  const published = [];
  const gone = [];
  const { runner, children } = harness({
    port: 18787,
    onAddress: async (value, isCurrent) => { if (isCurrent()) published.push(value); },
    onAddressGone: () => gone.push(1),
    clock: {
      connectTimerImpl: (fn) => { fireConnect = fn; return 111; },
      clearConnectTimerImpl: () => { fireConnect = null; },
    },
  });
  await runner.start();
  children[0].stderr.emit('data', `${BANNER}\n${REGISTERED}\n`);
  assert.deepEqual(published, ['https://brave-lamp-trycloudflare.trycloudflare.com']);
  children[0].stderr.emit('data', `${DROPPED}\n`);
  assert.equal(runner.status().running, false, '掉线就不能再报运行中');
  assert.deepEqual(gone, [], '先给它自己重连的余地（同一地址，地址没变）');
  assert.equal(typeof fireConnect, 'function', '掉线后要重新计时');
  fireConnect();
  assert.deepEqual(gone, [1], '重连超时才把地址撤回');
  assert.match(runner.status().error, /7844/);
});

test('回打不通就不写地址：连上边缘也不把死链交给总控', async () => {
  const clock = retryClock();
  const published = [];
  const { runner, children } = harness({
    probeAddress: () => false,
    onAddress: (value, isCurrent) => { if (isCurrent()) published.push(value); },
    clock: { probeTimerImpl: clock.setTimerImpl, clearProbeTimerImpl: clock.clearTimerImpl },
  });
  await runner.start();
  children[0].stderr.emit('data', `${BANNER}\n`);
  children[0].stderr.emit('data', `${REGISTERED}\n`);
  assert.equal(runner.status().running, true, '边缘确实连上了');
  assert.deepEqual(published, [], '公网域名没探通，地址不能写进状态');
  assert.equal(clock.timers.size, 1, '没探通要自己排重探，不等新日志');
  await runner.stop();
});

test('默认回打认服务身份：只有本插件的健康应答才算探通', async () => {
  for (const [service, expect] of [['dsh-mobile-plugin', 1], ['some-other-service', 0]]) {
    const published = [];
    const requests = [];
    const child = fakeChild();
    const runner = createCloudflaredRunner({
      root: tempDir(),
      portOf: () => 49906,
      ensureBin: async () => ({ ok: true, path: '/fake/cloudflared' }),
      spawnImpl: () => child,
      fetchImpl: async (url) => {
        requests.push(url);
        return { ok: true, json: async () => ({ ok: true, service }) };
      },
      onAddress: (value, isCurrent) => { if (isCurrent()) published.push(value); },
    });
    await runner.start();
    child.stderr.emit('data', `${BANNER}\n`);
    child.stderr.emit('data', `${REGISTERED}\n`);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(requests.length, 1, '发布前回打一次地址');
    assert.match(requests[0], /^https:\/\/brave-lamp-trycloudflare\.trycloudflare\.com\/api\/mobile\/v1\/health$/);
    assert.equal(published.length, expect, `服务名 ${service} 的判定`);
    await runner.dispose();
  }
});

const TUNNEL_URL = 'https://brave-lamp-trycloudflare.trycloudflare.com';

function probeClock() {
  const clock = retryClock();
  return {
    clock,
    options: {
      probeTimerImpl: clock.setTimerImpl,
      clearProbeTimerImpl: clock.clearTimerImpl,
      connectTimerImpl: () => 111,
      clearConnectTimerImpl: () => {},
    },
  };
}

test('回打超时后日志归于安静也按退避重探，探通才写回地址', async () => {
  const { clock, options } = probeClock();
  let probeOk = false;
  let probeCalls = 0;
  const published = [];
  const { runner, children } = harness({
    clock: options,
    probeAddress: () => { probeCalls += 1; return probeOk; },
    onAddress: (value, isCurrent) => { if (isCurrent()) published.push(value); },
  });
  await runner.start();
  children[0].stderr.emit('data', `${BANNER}\n`);
  children[0].stderr.emit('data', `${REGISTERED}\n`);
  assert.equal(runner.status().running, true, '边缘确实连上了');
  assert.deepEqual(published, [], '首轮回打没通，地址先不写');
  assert.equal(probeCalls, 1, '注册只回打一次，日志末尾不重复回打');
  assert.equal(clock.timers.size, 1, '没探通就自己排重探，不靠新日志触发');

  // 此后没有新日志行：只有重探定时器在推进。
  await clock.tick();
  assert.equal(probeCalls, 2, '退避到点自动重探');
  assert.deepEqual(published, []);
  assert.equal(clock.timers.size, 1, '还没探通就继续排下一次');
  const secondMs = [...clock.timers.values()][0].ms;
  assert.ok(secondMs > 2000, `退避间隔要拉长，实际 ${secondMs}`);

  probeOk = true;
  await clock.tick();
  assert.equal(probeCalls, 3);
  assert.deepEqual(published, [TUNNEL_URL], '探通后照常写回地址');
  // 需求变更（已发布地址变死仍继续下发）：写回后要留一条低频巡检，不再是不重探。
  assert.equal(clock.timers.size, 1, '写回后排低频巡检，确认地址还活着');
  assert.equal([...clock.timers.values()][0].ms, 30_000, '巡检间隔固定在 30s');
  await runner.stop();
});

test('stop 清掉重探定时器，停掉后不再回打也不写地址', async () => {
  const { clock, options } = probeClock();
  let probeCalls = 0;
  const published = [];
  const { runner, children } = harness({
    clock: options,
    probeAddress: () => { probeCalls += 1; return false; },
    onAddress: (value, isCurrent) => { if (isCurrent()) published.push(value); },
  });
  await runner.start();
  children[0].stderr.emit('data', `${BANNER}\n${REGISTERED}\n`);
  assert.equal(clock.timers.size, 1);
  await runner.stop();
  assert.equal(clock.timers.size, 0, 'stop 必须清掉重探定时器');
  await clock.tick();
  assert.equal(probeCalls, 1, '停掉后定时器即便到点也不再回打');
  assert.deepEqual(published, []);
});

test('换代和进程退出都清掉重探定时器，旧代不再回打或写地址', async () => {
  const { clock, options } = probeClock();
  let probeCalls = 0;
  const published = [];
  const { runner, children } = harness({
    clock: options,
    probeAddress: () => { probeCalls += 1; return false; },
    onAddress: (value, isCurrent) => { if (isCurrent()) published.push(value); },
  });
  await runner.start();
  children[0].stderr.emit('data', `${BANNER}\n${REGISTERED}\n`);
  assert.equal(clock.timers.size, 1);

  const oldRunId = runner.runId;
  await runner.restartForPolicy();
  assert.notEqual(runner.runId, oldRunId, '换代确实发生');
  assert.equal(clock.timers.size, 0, '换代要清掉上一代的重探定时器');
  await clock.tick();
  assert.equal(probeCalls, 1, '旧代定时器到点也不再回打');
  assert.deepEqual(published, []);

  children.at(-1).stderr.emit('data', `${BANNER}\n${REGISTERED}\n`);
  assert.equal(clock.timers.size, 1, '新进程回打失败同样排重探');
  children.at(-1).emit('exit', 1, null);
  assert.equal(clock.timers.size, 0, '进程掉线清理要走重探定时器');
  await clock.tick();
  assert.equal(probeCalls, 2, '进程没了不再回打');
  assert.deepEqual(published, []);
  await runner.stop();
});

test('已发布地址变死：低频巡检连续失败才撤址重建，单次抖动不撤', async () => {
  const clock = retryClock();
  const options = {
    probeTimerImpl: clock.setTimerImpl,
    clearProbeTimerImpl: clock.clearTimerImpl,
    setTimerImpl: clock.setTimerImpl,
    clearTimerImpl: clock.clearTimerImpl,
    connectTimerImpl: () => 111,
    clearConnectTimerImpl: () => {},
  };
  let probeOk = true;
  let probeCalls = 0;
  const published = [];
  const gone = [];
  const { runner, children } = harness({
    clock: options,
    probeAddress: () => { probeCalls += 1; return probeOk; },
    onAddress: (value, isCurrent) => { if (isCurrent()) published.push(value); },
    onAddressGone: () => gone.push(1),
  });
  await runner.start();
  children[0].stderr.emit('data', `${BANNER}\n${REGISTERED}\n`);
  assert.deepEqual(published, [TUNNEL_URL], '前提：地址已写进状态');
  assert.equal(runner.status().running, true);
  assert.equal(clock.timers.size, 1, '发布后要排低频巡检');
  assert.equal([...clock.timers.values()][0].ms, 30_000, '巡检低频，不跟着日志走');

  // 地址已经死了，但 ha_connections=1 时没有掉线日志：只靠巡检发现。
  probeOk = false;
  await clock.tick();
  assert.equal(probeCalls, 2, '巡检多打一次');
  assert.deepEqual(gone, [], '一次失败是抖动，不能撤地址');
  assert.equal(runner.status().running, true, '单次失败不翻状态');
  await clock.tick();
  assert.deepEqual(gone, [], '两次失败仍不撤');
  assert.equal(runner.status().running, true);
  await clock.tick();
  assert.deepEqual(gone, [1], '连续三次回打不通才撤地址');
  assert.equal(runner.status().running, false, '地址判死就不能再报运行中');
  assert.match(runner.status().error, /重建隧道/, '状态要说清为什么在重建');
  assert.equal(runner.status().retrying, true, '撤址后走既有退避重连');
  assert.equal(clock.timers.size, 1, '退避重连定时器已排上');

  await clock.tick();
  assert.equal(children.length, 2, '退避到点真起了新隧道');
  probeOk = true;
  children.at(-1).stderr.emit('data', `${BANNER}\n${REGISTERED}\n`);
  assert.deepEqual(published, [TUNNEL_URL, TUNNEL_URL], '新隧道恢复后把地址写回去');
  assert.equal(runner.status().running, true);
  await runner.stop();
});

test('重探次数用尽仍注册着：保留低频兜底回打，网络恢复后自愈写回地址', async () => {
  const { clock, options } = probeClock();
  let probeOk = false;
  let probeCalls = 0;
  const published = [];
  const { runner, children } = harness({
    clock: options,
    probeAddress: () => { probeCalls += 1; return probeOk; },
    onAddress: (value, isCurrent) => { if (isCurrent()) published.push(value); },
  });
  await runner.start();
  children[0].stderr.emit('data', `${BANNER}\n${REGISTERED}\n`);
  assert.equal(runner.status().running, true, '边缘一直连着');

  for (let i = 0; i < 8; i += 1) {
    assert.equal(clock.timers.size, 1, `第 ${i + 1} 次重探排着`);
    await clock.tick();
  }
  assert.equal(probeCalls, 9, '首探加八次退避重探全部用尽');
  assert.equal(clock.timers.size, 1, '次数用尽也不能停，低频兜底接着探');
  assert.equal([...clock.timers.values()][0].ms, 30_000, '兜底固定 30s，不再加码');
  assert.deepEqual(published, [], '一直没探通就不写地址');
  assert.equal(runner.status().url, TUNNEL_URL, 'banner 地址还在，不是彻底没隧道');

  probeOk = true;
  await clock.tick();
  assert.equal(probeCalls, 10);
  assert.deepEqual(published, [TUNNEL_URL], '网络恢复后把地址写回去，自己好起来');
  assert.equal(runner.status().running, true);
  await runner.stop();
});

// 反馈 3113：慢链路下载二进制时，status 要能看出已下载/总字节。
test('二进制下载进度进入 status', async () => {
  let release;
  let progressSeen = false;
  const ensure = async (opts) => {
    assert.equal(typeof opts.onProgress, 'function', 'runner 必须把进度回调交给 ensure');
    progressSeen = true;
    opts.onProgress({ downloadedBytes: 12, totalBytes: 34 });
    await new Promise((resolve) => { release = resolve; });
    return { ok: true, path: '/fake/cloudflared' };
  };
  const { runner } = harness({ ensure });
  const started = runner.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(progressSeen, true);
  const st = runner.status();
  assert.equal(st.downloadedBytes, 12);
  assert.equal(st.totalBytes, 34);
  release();
  await started;
});

// 反馈 3165：自动重试卡在下载里时，用户把二进制放进缓存再点「启动」不能排在那一轮后面干等。
test('自动重试停在下载中时显式 start：作废在途那轮，立刻用缓存启动', async (t) => {
  const clock = retryClock();
  let calls = 0;
  let releaseSlow;
  const ensure = () => {
    calls += 1;
    if (calls === 1) return Promise.resolve({ path: '/fake/cloudflared' });
    if (calls === 2) return new Promise((resolve) => { releaseSlow = resolve; });
    return Promise.resolve({ path: '/cached/cloudflared' });
  };
  const { runner, children, spawns } = harness({ clock, ensure });
  t.after(() => runner.dispose());
  await runner.start();
  children[0].emit('exit', 1, null);
  await clock.tick();
  assert.equal(calls, 2, '进程没了的退避重试已经起了一轮下载');
  assert.equal(runner.status().starting, true, '这一轮在途时状态停在正在启动');
  const before = runner.status().connectingForMs;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(runner.status().connectingForMs > before, '前提：作废前旧那轮一直在涨「正在连接」');

  const started = runner.start();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(spawns.length, 2, '显式 start 不许再等那一轮下载，要立刻起新进程');
  assert.equal(spawns[1].binary, '/cached/cloudflared', '用的是用户刚放好的缓存');

  releaseSlow({ path: '/slow/cloudflared' });
  await started;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(spawns.length, 2, '被作废的那轮回来之后不许再起进程');
  assert.equal(runner.status().pid, 4242, '状态跟着新进程走');
});

test('拿不到二进制：不残留连接计时与下载进度，只留错误', async (t) => {
  const ensure = async (opts) => {
    opts.onProgress({ downloadedBytes: 12, totalBytes: 34 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { ok: false, message: '下载失败' };
  };
  const { runner } = harness({ ensure });
  t.after(() => runner.dispose());
  const st = await runner.start();
  assert.match(st.error, /下载失败/);
  assert.equal(st.downloadedBytes, 0, '失败后不能留着旧的下载进度');
  assert.equal(st.totalBytes, 0);
  assert.equal(st.connectingForMs, 0, '失败后不再是「正在连接」，计时归零');
  assert.equal(st.starting, false);
});
