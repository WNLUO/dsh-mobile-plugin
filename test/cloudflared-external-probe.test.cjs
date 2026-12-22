// 外部托管（systemd）命名隧道的只读探测：只读、不改 running/url，外部在跑时禁用会动进程/凭据的操作。
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createExternalProbe, parseShow } = require('../lib/cloudflared-named/external-probe.cjs');
const { mountNamedCloudflare } = require('../lib/cloudflared-named/wiring.cjs');
const provision = require('../lib/cloudflared-named/provision.cjs');

function fakeExec(stdout, err) {
  const calls = [];
  const fn = (cmd, args, opts, cb) => {
    calls.push({ cmd, args, opts });
    queueMicrotask(() => cb(err || null, err ? '' : stdout, ''));
  };
  fn.calls = calls;
  return fn;
}

const ACTIVE_OUT = [
  'LoadState=loaded',
  'ActiveState=active',
  'SubState=running',
  'MainPID=945',
  'ActiveEnterTimestamp=@1797580003',
  'ExecMainStartTimestamp=@1797580003',
].join('\n');

test('parseShow：KEY=VALUE 逐行解析，空行与无等号行忽略', () => {
  assert.deepEqual(parseShow('LoadState=loaded\n\nNoEquals\nActiveState=active\n'), { LoadState: 'loaded', ActiveState: 'active' });
});

test('探测：active 单元给出 active/pid/since，只调 systemctl show 只读命令', async () => {
  const exec = fakeExec(ACTIVE_OUT);
  const probe = createExternalProbe({ supported: true, execFile: exec });
  await probe.refresh();
  const snap = probe.snapshot();
  assert.equal(snap.supported, true);
  assert.equal(snap.active, true);
  assert.equal(snap.state, 'active');
  assert.equal(snap.subState, 'running');
  assert.equal(snap.pid, 945);
  assert.equal(snap.since, '@1797580003');
  assert.equal(snap.error, null);
  assert.equal(exec.calls.length, 1);
  assert.equal(exec.calls[0].cmd, 'systemctl');
  assert.deepEqual(exec.calls[0].args.slice(0, 3), ['show', 'cloudflared-mobile', '-p']);
  // 只读命令：不含 start/stop/restart/enable/disable
  assert.equal(exec.calls[0].args.some((a) => /^(start|stop|restart|enable|disable|kill)$/.test(a)), false);
});

test('探测：单元不存在时 active=false、state=unit-missing', async () => {
  const exec = fakeExec('LoadState=not-found\nActiveState=inactive\nSubState=dead\nMainPID=0\n');
  const probe = createExternalProbe({ supported: true, execFile: exec });
  await probe.refresh();
  const snap = probe.snapshot();
  assert.equal(snap.active, false);
  assert.equal(snap.state, 'unit-missing');
  assert.equal(snap.pid, null);
});

test('探测：systemctl 缺失/超时只记 error，不影响 active=false', async () => {
  const cases = [
    [Object.assign(new Error('missing'), { code: 'ENOENT' }), 'no-command'],
    [Object.assign(new Error('killed'), { killed: true }), 'timeout'],
  ];
  for (const [err, code] of cases) {
    const probe = createExternalProbe({ supported: true, execFile: fakeExec('', err) });
    await probe.refresh();
    const snap = probe.snapshot();
    assert.equal(snap.active, false);
    assert.equal(snap.error, code);
  }
});

test('探测：非 systemd 平台 supported=false，不调用 systemctl', async () => {
  const exec = fakeExec(ACTIVE_OUT);
  const probe = createExternalProbe({ supported: false, execFile: exec });
  await probe.refresh();
  assert.equal(probe.snapshot().supported, false);
  assert.equal(probe.snapshot().active, false);
  assert.equal(exec.calls.length, 0);
});

function fakeExternal(active) {
  return {
    start() {},
    stop() {},
    refresh() {},
    snapshot: () => ({
      supported: true,
      unit: 'cloudflared-mobile',
      active,
      state: active ? 'active' : 'inactive',
      subState: active ? 'running' : 'dead',
      pid: active ? 945 : null,
      since: null,
      cachedAt: 0,
      error: null,
    }),
  };
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'cf-ext-'));
}

test('wiring：外部托管在跑时 status 带 external，configured=true，start 不拉起 runner', async () => {
  const root = tempDir();
  const state = {};
  const settings = { update: async (patch) => { Object.assign(state, patch); return patch; } };
  let runner;
  const named = mountNamedCloudflare({
    mount: (key, runnerOf) => { if (key === 'cloudflareNamed') runner = runnerOf(); },
    warn: () => {}, state, settings, portOf: () => 34044, ctx: {}, name: 'test', root,
    externalProbe: fakeExternal(true),
  });
  const st = named.status();
  assert.equal(st.external.active, true);
  assert.equal(st.configured, true);
  assert.equal(st.running, false, '外部托管不改 running 语义');
  assert.equal(st.url, '', '外部托管不写 url/cloudflareNamedUrl');
  let started = 0;
  runner.start = async () => { started += 1; return runner.status(); };
  await named.start(); // 没配置 meta 也不该报 CF_NOT_CONFIGURED，更不该起 runner
  assert.equal(started, 0);
  fs.rmSync(root, { recursive: true });
});

test('wiring：外部托管在跑时 disconnect/remove 不动本机凭据', async () => {
  const root = tempDir();
  const state = {};
  const settings = { update: async (patch) => { Object.assign(state, patch); return patch; } };
  const named = mountNamedCloudflare({
    mount: () => {}, warn: () => {}, state, settings, portOf: () => 34044, ctx: {}, name: 'test', root,
    externalProbe: fakeExternal(true),
  });
  provision.writeMeta({ mode: 'token', hostname: 't.example.com', url: 'https://t.example.com', localPort: 34044, tunnelId: 'tid' }, root);
  provision.writeCredentials({ tunnelToken: 'secret' }, root);
  await named.disconnect();
  await named.remove();
  assert.equal(provision.readCredentials(root).tunnelToken, 'secret', '外部托管时不能删凭据');
  assert.equal(provision.readMeta(root).hostname, 't.example.com');
  assert.equal(state.cloudflareNamedUrl, undefined);
  fs.rmSync(root, { recursive: true });
});

test('wiring：外部托管在跑时 configure 拒绝且不动本机凭据', async () => {
  const root = tempDir();
  const state = {};
  const settings = { update: async (patch) => { Object.assign(state, patch); return patch; } };
  const named = mountNamedCloudflare({
    mount: () => {}, warn: () => {}, state, settings, portOf: () => 34044, ctx: {}, name: 'test', root,
    externalProbe: fakeExternal(true),
  });
  provision.writeMeta({ mode: 'token', hostname: 't.example.com', url: 'https://t.example.com', localPort: 34044, tunnelId: 'tid' }, root);
  provision.writeCredentials({ tunnelToken: 'secret' }, root);
  await assert.rejects(
    () => named.configure({ mode: 'token', hostname: 'x.example.com', localPort: 51887, tunnelToken: 'new' }),
    (err) => err && err.code === 'CF_EXTERNAL_ACTIVE',
  );
  assert.equal(provision.readMeta(root).hostname, 't.example.com');
  assert.equal(provision.readCredentials(root).tunnelToken, 'secret');
  fs.rmSync(root, { recursive: true });
});

test('wiring：外部托管没在跑时 start 仍按原逻辑报未配置', async () => {
  const root = tempDir();
  const state = {};
  const settings = { update: async (patch) => { Object.assign(state, patch); return patch; } };
  const named = mountNamedCloudflare({
    mount: () => {}, warn: () => {}, state, settings, portOf: () => 34044, ctx: {}, name: 'test', root,
    externalProbe: fakeExternal(false),
  });
  await assert.rejects(() => named.start(), /还没配置 Cloudflare 命名隧道/);
  fs.rmSync(root, { recursive: true });
});
