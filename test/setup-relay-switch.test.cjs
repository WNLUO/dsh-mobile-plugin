// 2026-12-31：写回新增最终公网 health 复核注入点 finalHealthFn，桩补这一项。
// 2026-12-19：写回前先读插件总开关——关着时给人话并落到 setup 状态，读不到照旧写回，绝不替用户开开关。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-setup-relay-'));
process.env.DSH_HOME = HOME;
const serverPromise = import('../lib/agent/setup-deploy-server.js');
const SETUP_FILE = path.join(HOME, 'mobile-setup-state.json');

function seedWriteback() {
  const dir = path.join(HOME, 'mobile-deploy-frp');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'frp-token'), `${'a'.repeat(48)}\n`);
  fs.writeFileSync(SETUP_FILE, JSON.stringify({ serverIp: '192.0.2.10' }));
}

/** 状态口回一份总开关；写回口记下来，返回成功形状。 */
function fetchWithEnabled(enabled) {
  const posted = [];
  const fetchImpl = async (url, init) => {
    if (String(url).endsWith('/api/relay/status')) {
      return { ok: true, status: 200, json: async () => ({ enabled }) };
    }
    posted.push([String(url), init?.method]);
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };
  return { posted, fetchImpl };
}

test('总开关关着：写回前就报人话，不自动开开关、不动写回口，结论落进 setup 的 notice 格', async () => {
  seedWriteback();
  const { stepWriteback } = await serverPromise;
  const { posted, fetchImpl } = fetchWithEnabled(false);
  const toggleCalls = [];
  await assert.rejects(stepWriteback({
    fetchImpl: async (url, init) => {
      if (String(url).includes('/api/relay/toggle')) toggleCalls.push([String(url), init?.body]);
      return fetchImpl(url, init);
    },
      endpoint: async () => ({ host: '127.0.0.1', port: 58782 }),
      waitLinked: async () => { throw new Error('开关关着不该走到等链路'); },
      waitHealthFn: async () => ({}),
      finalHealthFn: async () => ({ ok: true, service: 'dsh-mobile-plugin' }),
    }), (error) => {
    assert.match(error.message, /「远程访问」总开关/, '要点名是总开关关着');
    assert.match(error.message, /没有可转发的上游/, '要说清缺的是本地上游');
    assert.match(error.message, /不会替你自动打开总开关/, '要明确不替用户开');
    assert.match(error.message, /打开远程访问并重试/, '要指向页面上那颗按钮');
    return true;
  });
  assert.deepEqual(posted, [], '总开关关着时不要再往写回口发配置');
  assert.deepEqual(toggleCalls, [], '后端不许自己调 relay/toggle');
  const state = JSON.parse(fs.readFileSync(SETUP_FILE, 'utf8'));
  assert.match(state.notice, /「远程访问」总开关/);
  assert.ok(Number(state.noticeAt) > 0, 'notice 要带时间，页面刷新后仍看得到');
});

test('总开关关着时抛的消息与 setup notice 是同一句，不两处漂移', async () => {
  seedWriteback();
  const { stepWriteback } = await serverPromise;
  const { fetchImpl } = fetchWithEnabled(false);
  let thrown = '';
  await stepWriteback({
    fetchImpl,
    endpoint: async () => ({ host: '127.0.0.1', port: 58782 }),
    waitLinked: async () => { throw new Error('不该等链路'); },
    finalHealthFn: async () => ({ ok: true, service: 'dsh-mobile-plugin' }),
  }).catch((error) => { thrown = error.message; });
  const state = JSON.parse(fs.readFileSync(SETUP_FILE, 'utf8'));
  assert.equal(state.notice, thrown);
});

test('读不到状态（请求抛错 / 非 2xx / 没有 enabled 字段）照旧写回，不因探测失败中断', async () => {
  const cases = [
    { label: 'fetch 抛错', fetchImpl: async (url) => {
      if (String(url).endsWith('/api/relay/status')) throw new Error('connect ECONNREFUSED');
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    } },
    { label: '状态口 500', fetchImpl: async (url) => {
      if (String(url).endsWith('/api/relay/status')) return { ok: false, status: 500, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    } },
    { label: '老宿主没有 enabled', fetchImpl: async (url) => {
      if (String(url).endsWith('/api/relay/status')) return { ok: true, status: 200, json: async () => ({ relayUrl: '' }) };
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    } },
  ];
  for (const item of cases) {
    seedWriteback();
    const { stepWriteback } = await serverPromise;
    let posted = 0;
    const result = await stepWriteback({
      fetchImpl: async (url, init) => {
        if (!String(url).endsWith('/api/relay/status')) posted += 1;
        return item.fetchImpl(url, init);
      },
      endpoint: async () => ({ host: '127.0.0.1', port: 58782 }),
      waitLinked: async (_host, _port, ip) => ({ remote: `${ip}:51887`, health: { apiVersion: '1.2.3' } }),
      waitHealthFn: async () => { throw new Error('状态口已给出 health 时不该再探外网'); },
      finalHealthFn: async () => ({ ok: true, service: 'dsh-mobile-plugin' }),
    });
    assert.equal(posted, 1, `${item.label}：状态读不到时仍要写回一次`);
    assert.equal(result.remote, '192.0.2.10:51887');
  }
});


test('上一次「总开关关着」的告警在写回成功后被清掉，别的 notice 不动', async () => {
  const { stepWriteback } = await serverPromise
  // 先造一条我们自己的过期告警，确认成功后会被清掉。
  seedWriteback()
  fs.writeFileSync(SETUP_FILE, JSON.stringify({
    serverIp: '192.0.2.10',
    notice: '本机插件的「远程访问」总开关现在是关的，局域网监听没有起来。',
    noticeAt: 123,
  }))
  const { fetchImpl } = fetchWithEnabled(true)
  const result = await stepWriteback({
    fetchImpl,
    endpoint: async () => ({ host: '127.0.0.1', port: 58782 }),
    waitLinked: async (_host, _port, ip) => ({ remote: `${ip}:51887`, health: { apiVersion: '1.0.0' } }),
    finalHealthFn: async () => ({ ok: true, service: 'dsh-mobile-plugin' }),
  })
  assert.equal(result.remote, '192.0.2.10:51887')
  const cleared = JSON.parse(fs.readFileSync(SETUP_FILE, 'utf8'))
  assert.equal(cleared.notice, '', '过期告警要清空')
  assert.equal(cleared.noticeAt, 0)

  // 页面自己写的、与总开关无关的 notice 要留着：清错等于吞掉用户/AI 该看到的信息。
  seedWriteback()
  fs.writeFileSync(SETUP_FILE, JSON.stringify({ serverIp: '192.0.2.10', notice: '付款后还需去控制台确认', noticeAt: 456 }))
  const second = await stepWriteback({
    fetchImpl: fetchWithEnabled(true).fetchImpl,
    endpoint: async () => ({ host: '127.0.0.1', port: 58782 }),
    waitLinked: async (_host, _port, ip) => ({ remote: `${ip}:51887`, health: { apiVersion: '1.0.0' } }),
    finalHealthFn: async () => ({ ok: true, service: 'dsh-mobile-plugin' }),
  })
  assert.equal(second.remote, '192.0.2.10:51887')
  const kept = JSON.parse(fs.readFileSync(SETUP_FILE, 'utf8'))
  assert.equal(kept.notice, '付款后还需去控制台确认', '与总开关无关的 notice 不能清')
})

test('总开关开着时照常写回，不误拦', async () => {
  seedWriteback();
  const { stepWriteback } = await serverPromise;
  const { posted, fetchImpl } = fetchWithEnabled(true);
  const result = await stepWriteback({
    fetchImpl,
    endpoint: async () => ({ host: '127.0.0.1', port: 58782 }),
      waitLinked: async (_host, _port, ip) => ({ remote: `${ip}:51887`, health: { apiVersion: '9.9.9' } }),
      finalHealthFn: async () => ({ ok: true, service: 'dsh-mobile-plugin' }),
    });
  assert.equal(posted.length, 1);
  assert.equal(result.health.apiVersion, '9.9.9');
});
