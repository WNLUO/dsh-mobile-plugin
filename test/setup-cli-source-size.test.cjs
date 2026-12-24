// 本次改动：反馈 7277:21880 —— 官方 latest 不再套 3.7.0 的固定大小，按探测到的最新包体积下载。
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { cliSources, cliSourceUrls } = require('../lib/agent/setup-prepare.js');
const { downloadFromSources } = require('../lib/shared/mirror-download.cjs');

// 3.7.0 钉版本体积与官方 latest 升到 3.7.4 后的真实体积。
const PINNED_SIZE = 90935175;
const LATEST_SIZE = 90126601;
const WIN_SPEC = {
  size: PINNED_SIZE,
  archive: 'zip',
  names: ['aliyun-cli-windows-3.7.0-amd64.zip', 'aliyun-cli-windows-latest-amd64.zip'],
};

function webResponse(body, { length } = {}) {
  const buffer = Buffer.isBuffer(body) ? body : null;
  return {
    ok: true,
    status: 200,
    headers: { get: (name) => (name.toLowerCase() === 'content-length' ? String(length ?? buffer.length) : null) },
    body: buffer ? new ReadableStream({ start(controller) { controller.enqueue(buffer); controller.close(); } }) : body,
  };
}

function streamOfSize(size) {
  const CHUNK = 1024 * 1024;
  let left = size;
  return new ReadableStream({
    pull(controller) {
      if (left <= 0) return controller.close();
      const n = Math.min(CHUNK, left);
      left -= n;
      controller.enqueue(Buffer.alloc(n, 0x5a));
    },
  });
}

function tempFile() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cli-source-')), 'aliyun.zip');
}

test('CLI 下载源逐个带预期大小：钉版本固定，latest 为 0 交下载器探测', () => {
  const sources = cliSourceUrls(WIN_SPEC);
  assert.equal(sources.length, 8, '固定白名单：官方 2 个 + 三个 GitHub 代理各 2 个');
  assert.ok(sources.every((item) => typeof item === 'object' && typeof item.url === 'string' && Number.isInteger(item.expectedSize)));
  assert.equal(sources[0].url, 'https://aliyuncli.alicdn.com/aliyun-cli-windows-3.7.0-amd64.zip');
  assert.equal(sources[0].expectedSize, PINNED_SIZE, '钉版本源仍带固定大小');
  assert.equal(sources[1].url, 'https://aliyuncli.alicdn.com/aliyun-cli-windows-latest-amd64.zip');
  assert.equal(sources[1].expectedSize, 0, 'latest 源不带钉版本的固定体积');
  assert.equal(sources.filter((item) => item.url.includes('latest')).every((item) => item.expectedSize === 0), true, '所有 latest 源都按现场探测');
  assert.equal(sources.filter((item) => !item.url.includes('latest')).every((item) => item.expectedSize === PINNED_SIZE), true, '所有钉版本源都沿用固定大小');
  const current = cliSources();
  assert.ok(current, '当前平台有 CLI 包');
  const currentSources = cliSourceUrls(current);
  assert.equal(currentSources[0].expectedSize, current.size);
  assert.equal(currentSources[1].expectedSize, 0);
});

test('钉版本源按固定大小否掉网页，latest 源探测到 3.7.4 体积不再被 3.7.0 预期误拒', async () => {
  const file = tempFile();
  const urls = cliSourceUrls(WIN_SPEC).slice(0, 2).map((item) => item.url);
  const tried = [];
  const probed = [];
  const fetchImpl = async (url, options = {}) => {
    tried.push(url);
    if (url.includes('3.7.0')) return webResponse(Buffer.from('<!DOCTYPE html><html>error</html>'));
    if (options.headers?.Range === 'bytes=0-0') {
      probed.push(url);
      return webResponse(Buffer.alloc(0), { length: LATEST_SIZE });
    }
    return webResponse(streamOfSize(LATEST_SIZE), { length: LATEST_SIZE });
  };
  try {
    const result = await downloadFromSources({
      sources: cliSourceUrls(WIN_SPEC).slice(0, 2),
      targetPath: file,
      label: '阿里云 CLI',
      fetchImpl,
    });
    assert.equal(result.ok, true);
    assert.equal(result.url, urls[1], '钉版本源被否掉后落到官方 latest');
    assert.deepEqual(tried, [urls[0], urls[1], urls[1]], '钉版本一次、latest 一次探测加一次下载');
    assert.deepEqual(probed, [urls[1]], '只有 latest 源走 probeSize 现场探测');
    assert.equal(result.bytes, LATEST_SIZE, '3.7.4 的 90,126,601 字节按探测大小通过，不被 3.7.0 的 90,935,175 误拒');
    assert.equal(fs.statSync(file).size, LATEST_SIZE);
    assert.equal(fs.existsSync(`${file}.part`), false);
  } finally {
    try { fs.rmSync(path.dirname(file), { recursive: true, force: true }); } catch { /* 清不掉不影响结果 */ }
  }
});

test('字符串源仍支持调用级 expectedSize，不破坏镜像下载的既有用法', async () => {
  const file = tempFile();
  const content = Buffer.from('IMAGE-BYTES'.repeat(10));
  try {
    const result = await downloadFromSources({
      sources: ['https://mirror.example/img'],
      targetPath: file,
      expectedSize: content.length,
      fetchImpl: async () => webResponse(content),
    });
    assert.equal(result.ok, true);
    assert.equal(fs.readFileSync(file).length, content.length);
  } finally {
    try { fs.rmSync(path.dirname(file), { recursive: true, force: true }); } catch { /* 清不掉不影响结果 */ }
  }
});
