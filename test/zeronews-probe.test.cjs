// 2026-12-25：公网体检三态细化——超时 / 传输层异常返回 null 不累计 public-dead，明确非 2xx / 坏包仍返回 false。
// 本次改动：补公网入口真探守卫——只认本插件 health 的 ok/service，404 与未知地址分开。
// 2026-11-30：需求变为不接外部组件老形状，断言改为拒绝老响应并提示升级。
// ZeroNews 本地 API 读取：只认 active 的 HTTPS 隧道，读不到如实说，绝不建隧道/碰账号。
'use strict';

/**
 * 面板「从 ZeroNews 读取」按钮背后的读取层守卫。
 *
 * 不连真网：fetch 全部注入假体。要保证的是各种响应形状（官方 data.items / 裸数组 / endpoints）
 * 都能挑出正确的 https 地址，TCP、非 active、坏地址一律不收；连不上 / 超时 / 业务错误码
 * 各自给出明确结论，不把错误体当隧道清单。
 */

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  DEFAULT_BASE,
  ENDPOINTS_PATH,
  httpsUrlOf,
  extractEndpoints,
  readZeroNewsEndpoints,
  PUBLIC_HEALTH_PATH,
  probePublicHealth,
} = require('../lib/zeronews/probe.cjs');

/** 造一个回固定 JSON 的 fetch 假体，顺带记下被请求的 URL。 */
function fetchJson(payload, status = 200) {
  const calls = [];
  const fn = async (url) => {
    calls.push(url);
    return { ok: status >= 200 && status < 300, status, json: async () => payload };
  };
  fn.calls = calls;
  return fn;
}

test('httpsUrlOf 只认 https 且能解析出主机的地址，去掉尾斜杠', () => {
  assert.equal(httpsUrlOf('https://abc.takin.cc/'), 'https://abc.takin.cc');
  assert.equal(httpsUrlOf(' https://abc.takin.cc '), 'https://abc.takin.cc');
  assert.equal(httpsUrlOf('http://abc.takin.cc'), '');
  assert.equal(httpsUrlOf('not a url'), '');
  assert.equal(httpsUrlOf(''), '');
  assert.equal(httpsUrlOf(null), '');
});

test('extractEndpoints 认官方 data.items 形状', () => {
  const payload = {
    code: 200,
    data: {
      items: [
        { type: 'HTTPS', status: 'active', domain: 'a.takin.cc' },
        { type: 'TCP', status: 'active', domain: 'b.takin.cc' },
        { type: 'HTTPS', status: 'inactive', domain: 'c.takin.cc' },
      ],
    },
  };
  assert.deepEqual(extractEndpoints(payload), ['https://a.takin.cc']);
});

test('需求变为不接外部组件老形状：裸数组与 endpoints / public_url 老字段一律拒绝', () => {
  assert.throws(() => extractEndpoints([
    { type: 'HTTPS', status: 'active', domain: 'a.takin.cc' },
  ]), /升级客户端/);
  assert.throws(() => extractEndpoints({ endpoints: [{ status: 'active', public_url: 'https://d.takin.cc' }] }), /升级客户端/);
  assert.throws(() => extractEndpoints({ code: 200, data: { items: [{ type: 'HTTPS', status: 'active', public_url: 'https://d.takin.cc' }] } }), /升级客户端/);
});

test('需求变为不接外部组件老形状：形状不对就报错，不再回空清单', () => {
  assert.throws(() => extractEndpoints(null), /升级客户端/);
  assert.throws(() => extractEndpoints({}), /升级客户端/);
  assert.throws(() => extractEndpoints({ data: { items: 'not-array' } }), /升级客户端/);
  assert.deepEqual(extractEndpoints({ code: 200, data: { items: [null, 3, 'x'] } }), [], '新版形状里的非对象条目照旧跳过');
});

test('readZeroNewsEndpoints 读到老格式：available=true 但报错提示升级，不当空隧道清单', async () => {
  const res = await readZeroNewsEndpoints({ fetchImpl: fetchJson({ endpoints: [{ status: 'active', domain: 'a.takin.cc' }] }) });
  assert.equal(res.ok, false);
  assert.equal(res.available, true);
  assert.deepEqual(res.urls, []);
  assert.match(res.error, /升级客户端/);
});

test('readZeroNewsEndpoints 从默认地址读，返回可用地址', async () => {
  const fetchImpl = fetchJson({ code: 200, data: { items: [{ type: 'HTTPS', status: 'active', domain: 'ok.takin.cc' }] } });
  const res = await readZeroNewsEndpoints({ fetchImpl });
  assert.equal(res.ok, true);
  assert.equal(res.available, true);
  assert.deepEqual(res.urls, ['https://ok.takin.cc']);
  assert.deepEqual(fetchImpl.calls, [`${DEFAULT_BASE}${ENDPOINTS_PATH}`]);
});

test('readZeroNewsEndpoints 客户端在跑但没有隧道：ok=true、urls 空', async () => {
  const res = await readZeroNewsEndpoints({ fetchImpl: fetchJson({ code: 200, data: { items: [] } }) });
  assert.equal(res.ok, true);
  assert.equal(res.available, true);
  assert.deepEqual(res.urls, []);
});

test('readZeroNewsEndpoints 连不上（没装/没起）如实报 available=false', async () => {
  const fetchImpl = async () => ({ ok: false, status: 500, json: async () => ({}) });
  const res = await readZeroNewsEndpoints({ fetchImpl });
  assert.equal(res.ok, false);
  assert.equal(res.available, false);
  assert.deepEqual(res.urls, []);
  assert.match(res.error, /没有回应/);
});

test('readZeroNewsEndpoints 业务错误码不把错误体当隧道清单', async () => {
  const res = await readZeroNewsEndpoints({ fetchImpl: fetchJson({ code: 400, error: 'bad' }) });
  assert.equal(res.ok, false);
  assert.equal(res.available, true);
  assert.deepEqual(res.urls, []);
  assert.match(res.error, /返回了错误/);
});

test('readZeroNewsEndpoints fetch 抛错时给明确结论，不抛回调用方', async () => {
  const fetchImpl = async () => { throw new Error('connection refused'); };
  const res = await readZeroNewsEndpoints({ fetchImpl });
  assert.equal(res.ok, false);
  assert.equal(res.available, false);
  assert.match(res.error, /connection refused/);
});

test('readZeroNewsEndpoints 支持注入 base（换端口场景）', async () => {
  const fetchImpl = fetchJson({ code: 200, data: { items: [] } });
  await readZeroNewsEndpoints({ fetchImpl, base: 'http://127.0.0.1:48080/' });
  assert.deepEqual(fetchImpl.calls, ['http://127.0.0.1:48080/api/v1/endpoints']);
});

test('公网真探：只有本插件 health 的 ok + service 才算通', async () => {
  const ok = fetchJson({ ok: true, service: 'dsh-mobile-plugin' });
  assert.equal(await probePublicHealth('https://zn.example.com/', { fetchImpl: ok }), true);
  assert.deepEqual(ok.calls, [`https://zn.example.com${PUBLIC_HEALTH_PATH}`], '探的是公网入口自己的 health');

  const staticPage = fetchJson({ ok: true, service: 'nginx' });
  assert.equal(await probePublicHealth('https://zn.example.com', { fetchImpl: staticPage }), false,
    '别的站点回 ok:true 也不算通');
  const notFound = fetchJson({ ok: false }, 404);
  assert.equal(await probePublicHealth('https://zn.example.com', { fetchImpl: notFound }), false);
});

test('公网真探：连不上 / 坏地址 / 没有 fetch 分三态，不把「不知道」当失败', async () => {
  const refused = async () => { throw new Error('ECONNREFUSED'); };
  // 需求本身变了：隧道占满导致的 6 秒超时和 ECONNREFUSED 一样是「没法判断」，
  // 不再当明确打不通累计 public-dead，免得把正在上传的客户端停掉；明确拒绝 / 坏包才判 false。
  assert.equal(await probePublicHealth('https://zn.example.com', { fetchImpl: refused }), null);
  assert.equal(await probePublicHealth('not a url', { fetchImpl: async () => ({ ok: true }) }), null);
  assert.equal(await probePublicHealth('', { fetchImpl: async () => ({ ok: true }) }), null);
});

test('公网真探：AbortError / 超时 / 传输层异常返回 null，不把「不知道」算成失败', async () => {
  const aborted = Object.assign(new Error('aborted'), { name: 'AbortError' });
  assert.equal(await probePublicHealth('https://zn.example.com', { fetchImpl: async () => { throw aborted; } }), null);
  const timedOut = Object.assign(new Error('timeout'), { name: 'TimeoutError' });
  assert.equal(await probePublicHealth('https://zn.example.com', {
    fetchImpl: () => new Promise((_resolve, reject) => setTimeout(() => reject(timedOut), 10)),
  }), null);
  // 真超时：fetch 一直挂着，只认 AbortSignal；6 秒超时把隧道占满时就是这一形状。
  const hanging = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(aborted));
  });
  assert.equal(await probePublicHealth('https://zn.example.com', { fetchImpl: hanging, timeoutMs: 20 }), null);
  // 响应头已经 200、读响应体时才被超时掐断，同样没法判断。
  const bodyTimeout = async (_url, init) => ({
    ok: true, status: 200,
    json: () => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(aborted));
    }),
  });
  assert.equal(await probePublicHealth('https://zn.example.com', { fetchImpl: bodyTimeout, timeoutMs: 20 }), null);
  assert.equal(await probePublicHealth('https://zn.example.com', { fetchImpl: async () => undefined }), null);
});

test('公网真探：明确非 2xx 与坏包仍返回 false，不交给「不知道」', async () => {
  const rejection = fetchJson({ ok: true, service: 'dsh-mobile-plugin' }, 503);
  assert.equal(await probePublicHealth('https://zn.example.com', { fetchImpl: rejection }), false,
    '体长得像 health 也不是 2xx，明确判不通');
  const badJson = async () => ({ ok: true, status: 200, json: async () => { throw new Error('bad json'); } });
  assert.equal(await probePublicHealth('https://zn.example.com', { fetchImpl: badJson }), false,
    '响应体不是 health JSON 算坏包，明确判不通');
});
