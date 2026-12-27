// 下载专用 fetch 替身的守卫：它必须是「fetch 契约」的完整替身，而不只是能拿到 body。
// 2026-12-27：真机上 provision.cjs 报「所有源清单不符」，根因是这份替身只给了 `body`，
// 而清单读取走 `res.text()`、通用下载走 `res.arrayBuffer()` —— 一律 `is not a function`。
// 测试里的假 fetch 恰好两个方法都有，把这个缺口盖住了，所以这里必须**用真的 HTTP 服务**验。
'use strict';
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const test = require('node:test');

const { ipv4FirstFetch } = require('../lib/shared/ipv4-first-fetch.cjs');

/** 起一个只活这一条用例的本机服务，返回 { url, close }。 */
async function serve(handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: (pathname) => `http://127.0.0.1:${port}${pathname}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('响应对象按 fetch 契约提供 text() 与 arrayBuffer()，不只是 body', async () => {
  const payload = Buffer.from('隧道助手清单内容 manifest-bytes', 'utf8');
  const srv = await serve((req, res) => {
    if (req.url === '/text') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(payload); return; }
    if (req.url === '/bytes') { res.writeHead(200, { 'content-type': 'application/octet-stream' }); res.end(payload); return; }
    if (req.url === '/empty') { res.writeHead(200); res.end(); return; }
    res.writeHead(404); res.end('nope');
  });
  try {
    const textRes = await ipv4FirstFetch(srv.url('/text'));
    assert.equal(textRes.ok, true);
    assert.equal(typeof textRes.text, 'function', '必须提供 text()：清单读取靠它');
    assert.equal(typeof textRes.arrayBuffer, 'function', '必须提供 arrayBuffer()：下载层靠它');
    assert.equal(await textRes.text(), payload.toString('utf8'));

    const bytesRes = await ipv4FirstFetch(srv.url('/bytes'));
    const view = await bytesRes.arrayBuffer();
    assert.deepEqual(Buffer.from(view), payload, 'arrayBuffer 给的字节必须与响应体逐字节一致');

    // 空响应体是合法情况（204 风格的清单不存在），不能抛，要给空串 / 0 字节。
    const emptyRes = await ipv4FirstFetch(srv.url('/empty'));
    assert.equal(await emptyRes.text(), '');
    assert.equal((await emptyRes.arrayBuffer()).byteLength, 0);

    const missing = await ipv4FirstFetch(srv.url('/missing'));
    assert.equal(missing.ok, false, '非 2xx 仍交给调用方判断，不在这里抛');
    assert.equal(missing.status, 404);
  } finally {
    await srv.close();
  }
});

test('跟随重定向后仍能读到正文（GitHub Release 资产会 302 到 CDN）', async () => {
  const srv = await serve((req, res) => {
    if (req.url === '/start') { res.writeHead(302, { location: '/final' }); res.end(); return; }
    if (req.url === '/final') { res.writeHead(200); res.end('after-redirect'); return; }
    res.writeHead(404); res.end();
  });
  try {
    const res = await ipv4FirstFetch(srv.url('/start'));
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'after-redirect');
  } finally {
    await srv.close();
  }
});
