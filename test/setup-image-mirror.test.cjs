// 2026-12-20：镜像下载换多源 + 续传后，坏源当场换、好源落盘前仍按大小与 sha512 校验。
// 2026-12-21：反馈 6012 —— 镜像下载默认也走 IPv4 优先传输；改回全局 fetch 必须转红。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const { downloadFromSources } = require('../lib/shared/mirror-download.cjs');

const sha512 = (buffer) => crypto.createHash('sha512').update(buffer).digest('hex');

function webResponse(buffer, { status = 200, length } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => (name.toLowerCase() === 'content-length' ? String(length ?? buffer.length) : null) },
    body: new ReadableStream({ start(controller) { controller.enqueue(buffer); controller.close(); } }),
    arrayBuffer: async () => buffer,
  };
}

function tempFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mirror-')), 'image.qcow2');
}

test('第一个源回网页：大小不符当场否掉，换下一个源并校验通过', async () => {
  const file = tempFile();
  const content = Buffer.from('QCOW2-REAL-BYTES'.repeat(50));
  const tried = [];
  const fetchImpl = async (url) => {
    tried.push(url);
    if (tried.length === 1) return webResponse(Buffer.from('<!DOCTYPE html><html>error</html>'));
    return webResponse(content);
  };
  const result = await downloadFromSources({
    sources: ['https://mirror-a.example/img', 'https://mirror-b.example/img'],
    targetPath: file,
    expectedSize: content.length,
    expectedSha512: sha512(content),
    fetchImpl,
  });
  assert.equal(result.ok, true);
  assert.equal(tried.length, 2, '坏源之后要换下一个');
  assert.equal(tried[1], 'https://mirror-b.example/img');
  assert.equal(fs.readFileSync(file).length, content.length);
  assert.equal(fs.existsSync(`${file}.part`), false, '成功后不留暂存');
});

test('所有源大小都不对：不落盘、报出每个源', async () => {
  const file = tempFile();
  const fetchImpl = async () => webResponse(Buffer.from('<html>nope</html>'));
  await assert.rejects(
    downloadFromSources({
      sources: ['https://a.example/img', 'https://b.example/img'],
      targetPath: file,
      expectedSize: 4096,
      fetchImpl,
    }),
    /已试 2 个源/,
  );
  assert.equal(fs.existsSync(file), false);
});

test('sha512 不符：删掉坏包，不当成功', async () => {
  const file = tempFile();
  const content = Buffer.from('CORRUPTED');
  const fetchImpl = async () => webResponse(content);
  await assert.rejects(
    downloadFromSources({
      sources: ['https://a.example/img'],
      targetPath: file,
      expectedSize: content.length,
      expectedSha512: 'f'.repeat(128),
      fetchImpl,
    }),
    /sha512 校验失败/,
  );
  assert.equal(fs.existsSync(file), false);
});

// 反馈 6012：没注入 fetch 时镜像下载同样走 IPv4 优先传输，不退回全局 fetch。
test('镜像下载默认走 IPv4 优先传输', async () => {
  const content = Buffer.from('MIRROR-IPV4-FIRST'.repeat(20));
  const file = tempFile();
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-length': content.length });
    res.end(content);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const realFetch = globalThis.fetch;
  let globalCalls = 0;
  globalThis.fetch = async () => {
    globalCalls += 1;
    throw new Error('下载链路不该退回全局 fetch');
  };
  try {
    const result = await downloadFromSources({
      sources: [`http://127.0.0.1:${port}/img`],
      targetPath: file,
      expectedSize: content.length,
      expectedSha512: sha512(content),
    });
    assert.equal(result.ok, true);
    assert.equal(fs.readFileSync(file).length, content.length);
  } finally {
    globalThis.fetch = realFetch;
    await new Promise((resolve) => server.close(resolve));
  }
  assert.equal(globalCalls, 0, 'IPv4 优先传输必须在镜像下载上生效');
});
