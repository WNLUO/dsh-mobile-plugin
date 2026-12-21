// 2026-12-21：标题探测不再固定读 64KB，补一条「标题落在 64KB 之后仍要读到」的回归，防止再按字节截断。
'use strict';

const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const net = require('node:net');
const { createUpstream, probeHeadDone, PROBE_BODY_LIMIT } = require('../lib/remote/local-upstream.cjs');

// 远端 head 里塞 200KB 注入，标题放在注入之后、</head> 之前——正是 DSH 0.3.0-rc.4 的形态。
const HEAD_FILLER = '<script>void 0</script>'.repeat(4000);
const PAGE = `<html><head>${HEAD_FILLER}<title>远程桌面</title></head><body>正文</body></html>`;

function serve() {
  const server = http.createServer(async (req, res) => {
    if (req.url.startsWith('/?token=')) {
      res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'sid=ok; Path=/' });
      res.end('<html><head><title>login</title></head><body>ok</body></html>');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    // 分块慢发，确保「读到 64KB 就截断」会被真的触发，而不是整页挤在一个数据块里。
    const chunks = PAGE.match(/[\s\S]{1,8192}/g) ?? [];
    res.write(chunks.shift() ?? '');
    for (const chunk of chunks) {
      await new Promise((done) => setTimeout(done, 1));
      res.write(chunk);
    }
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

function upstreamFor(port) {
  return createUpstream({
    connect: async () => ({ stream: net.connect(port, '127.0.0.1'), host: { port, token: 'token' } }),
    active: () => true,
    live: new Set(),
    origin: 'http://127.0.0.1',
    expiresAt: () => Date.now() + 60_000,
  });
}

test('标题落在 64KB 之后也能读到，不再按固定字节数截断', async () => {
  const { server, port } = await serve();
  try {
    assert.ok(HEAD_FILLER.length > 64 * 1024, '假页面要真的超过旧的 64KB 上限');
    const { title } = await upstreamFor(port).probe();
    assert.equal(title, '远程桌面');
  } finally {
    server.close();
  }
});

test('读到 head 结束就收工；没有 head 标记的页面仍受 1MB 上限保护', () => {
  assert.equal(probeHeadDone('<html><head><title>x</title></head><body>y'), true);
  assert.equal(probeHeadDone('<html><head><title>x</title><body class="a">'), true);
  assert.equal(probeHeadDone('<html><head><title>x</title>'), false);
  assert.ok(PROBE_BODY_LIMIT >= 1024 * 1024, '上限要能兜住没有 head 标记的大页面');
});
